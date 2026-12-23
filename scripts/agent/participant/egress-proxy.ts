#!/usr/bin/env bun
// THE HOUSE SEAT EGRESS PROXY (house-swarm-seats-spec.md §5.3, D104 item 4,
// issue 1913).
//
// ── WHAT IT IS ──────────────────────────────────────────────────────────────
// A house seat's container sits on an internal network whose only way out is
// this proxy. One proxy runs per stack, shared by every house seat, from the
// participant image (`bun run scripts/agent/participant/egress-proxy.ts`). It
// is a plain HTTP forward proxy:
//
//   - absolute-form http requests (`GET http://api:8787/api/... HTTP/1.1`) are
//     checked against the rules and forwarded; the full URL is logged;
//   - absolute-form https requests sent to the proxy over plain http
//     (`GET https://alfred.stlouisfed.org/... HTTP/1.1`) are checked and
//     forwarded with TLS originated here; the full URL is logged;
//   - CONNECT host:443 tunnels are checked by host only. The path inside a
//     tunnel is encrypted, so a CONNECT is logged as `https://<host>/` and the
//     route rules (GET only, own takes) cannot apply to it. A judge seat takes the
//     same egress decision as an analyst seat.
//     That is why the API is reached over plain http on the compose network,
//     and why a seat's SDK fetches should use the absolute-form https request
//     when a citation needs its full URL.
//
// ── WHO IS ASKING ───────────────────────────────────────────────────────────
// Every request carries `Proxy-Authorization: Basic base64("<user>:<secret>")`,
// and the SECRET alone decides who is asking; the user name only has to match
// it. Each credential is bound to exactly one principal:
//
//   - `participant:<seat token>` is the long-running participant (its own
//     submit, memo, judgement, key check and health calls). The
//     seat token is a per-seat secret the proxy's config maps to the seat's
//     member id and role, so a seat can only ever speak as itself. It is never
//     handed to a child process.
//   - `run-<runId>:<run token>` is one one-shot run, whose fetches are logged
//     under that run. The run token is HMAC-SHA256(seat token, runId)
//     (`egressRunToken`): the participant mints one per run and the proxy
//     checks it against every seat. A run token is valid only for its own run
//     id, never as `participant`, and the seat token is never valid as a run.
//
// A run therefore cannot claim the participant's rule by renaming itself: its
// credential holds no seat token, and a run token sent as `participant`
// answers 407. No credential, or an unknown one, answers 407.
//
// ── THE MODEL KEY IS HERE AND NOWHERE ELSE IN A SEAT'S REACH ────────────────
// A seat's model call is an absolute-form http request for the inference host
// on port 443 (`POST http://opencode.ai:443/zen/v1/...`). The proxy drops the
// caller's key headers, adds the seat's own key and originates TLS. It takes
// only the two model paths, by POST. A CONNECT to the inference host is
// refused, because the proxy could not add the key inside it.
// A call may name only its seat's own model. So the proxy holds the request
// body, within MODEL_BODY_MAX_BYTES, until it has ended, and sends its own
// serialization of what it checked: a known set of fields, no query string,
// at most MODEL_BODY_MAX_TOKENS parts and MODEL_BODY_MAX_DEPTH levels. The answer is streamed, a call is never
// retried, and it is cancelled when the caller goes.
// The key is taken out of every answer, and no log line or error holds it.
//
// ── EVERY REQUEST IS LOGGED ─────────────────────────────────────────────────
// Each request, allowed or refused, writes one JSON line to the proxy's
// stdout naming the member, the principal, the method and the URL. A run's
// requests are also kept in its fetch log, which the participant reads back.
//
// ── IT FAILS CLOSED ─────────────────────────────────────────────────────────
// A refused request answers 403 with a short reason. An upstream that cannot
// be reached answers 502. Nothing is ever sent around the proxy: with the
// proxy down, a seat on the internal network reaches nothing, and the run
// files nothing.
import { Agent as HttpAgent, createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { connect as netConnect, type Socket } from "node:net";
import { createHmac, timingSafeEqual } from "node:crypto";
import { ROUTES } from "@robotmoney/contract";
import { EGRESS_SLOT_PATH, HARNESS_SLOTS, HarnessSlots, SLOT_BEAT_MS } from "./harness-slot.ts";
import { EGRESS_KEY_CHECK_PATH, holdsKey, KEY_CHECK_MAX_BYTES, MIN_KEY_CHARS, redactKeyStream } from "./model-key.ts";

/** The seat roles the rules know. */
export type EgressRole = "analyst" | "judge";

/** One seat, as the proxy knows it from its token. */
export interface EgressSeat {
  memberId: string;
  role: EgressRole;
  /** The seat's own model key (D52). Without one its model calls are refused. */
  modelKey?: string;
  /** The one model its calls may name, as the provider spells it (`deepseek-v4.1-flash`). Without one they are refused. */
  model?: string;
}

/** Who made a request: the seat (from its token) and which user of it. */
export interface EgressIdentity {
  seat: EgressSeat;
  /** `participant`, or `run` with the run id. */
  user: { kind: "participant" } | { kind: "run"; runId: string };
}

/** The proxy's configuration. Rules are code; only the hosts and seats are config. */
export interface EgressConfig {
  /** The API origin seats reach, e.g. `http://api:8787`. */
  apiOrigin: string;
  /** The inference provider's hostnames. */
  inferenceHosts: readonly string[];
  /** The provider's base path, e.g. `/zen/v1`. Default `/v1`. */
  inferenceBasePath?: string;
  /** Seat token → seat. */
  seats: Readonly<Record<string, EgressSeat>>;
  /** The SDK source hosts. Default: `SDK_SOURCE_HOSTS`. */
  sourceHosts?: readonly string[];
  /**
   * Where a request for `host:port` actually goes. Default: the host itself
   * (real DNS). Tests map an allowlisted https host to a local stub.
   */
  resolveUpstream?: (host: string, port: number) => { host: string; port: number; tls: boolean };
  /** Where the one line per request goes. Default: stdout. */
  onLog?: (line: string) => void;
  /** Fetch-log bounds. */
  maxRuns?: number;
  /** The most harness runs at once (harness-slot.ts), and how many of them only a judge may take. */
  harnessSlots?: number;
  harnessJudgeSlots?: number;
  /** How often an open slot connection is written to. Default SLOT_BEAT_MS. */
  slotBeatMs?: number;
  /** How long a model call's body may take to arrive. Default MODEL_BODY_WAIT_MS. */
  modelBodyWaitMs?: number;
  maxEntriesPerRun?: number;
}

/** The analyst SDK's own source hosts (packages/analyst-sdk extract/yahoo.ts, extract/fred.ts). */
export const SDK_SOURCE_HOSTS: readonly string[] = Object.freeze([
  "query2.finance.yahoo.com",
  "alfred.stlouisfed.org",
]);

/** The user a long-running participant authenticates as. */
export const EGRESS_PARTICIPANT_USER = "participant";
/** A one-shot run's user prefix: `run-<runId>`. */
export const EGRESS_RUN_USER_PREFIX = "run-";
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Control paths answered by the proxy itself (origin-form requests). */
export const EGRESS_HEALTH_PATH = "/__egress/health";
export const EGRESS_FETCH_LOG_PATH = "/__egress/fetch-log";

/**
 * The API reads a one-shot may make (spec §5.1), GET only. Each entry is a
 * predicate on the pathname; `takes` carries the member id so the own-takes
 * rule (§5.2) can apply.
 */
export const RUN_API_ROUTES: readonly { name: string; match: (pathname: string) => { memberId?: string } | null }[] = Object.freeze([
  { name: "brief", match: exact(ROUTES.swarm.brief) },
  { name: "regime-snapshots", match: exact(ROUTES.dashboards.regimeSnapshots) },
  { name: "optimizers", match: exact(ROUTES.dashboards.optimizers) },
  {
    name: "member-takes",
    match: (p: string) => {
      const m = /^\/api\/swarm\/members\/([^/]+)\/takes\/?$/.exec(p);
      return m ? { memberId: decodeURIComponent(m[1]!) } : null;
    },
  },
  // Every seat, judge or analyst, gets the same routes (spec §5.2).
  { name: "sessions", match: exact(ROUTES.swarm.sessions) },
  {
    name: "session",
    match: (p: string) => (/^\/api\/swarm\/sessions\/\d{4}-\d{2}-\d{2}\/[^/]+\/?$/.test(p) ? {} : null),
  },
  { name: "public-analytics", match: (p: string) => (p.startsWith("/api/public/analytics/") ? {} : null) },
]);

function exact(route: string): (pathname: string) => {} | null {
  return (p: string) => (p === route || p === `${route}/` ? {} : null);
}

/** The model paths under the provider's base path, and the header each reads the key from (measured on Zen). */
const MODEL_PATHS: Readonly<Record<string, (key: string) => Record<string, string>>> = Object.freeze({
  "/chat/completions": (key: string) => ({ authorization: `Bearer ${key}` }),
  "/messages": (key: string) => ({ "x-api-key": key }),
});
/** Every header a client may name a key in: dropped from a model call. */
const KEY_HEADERS = new Set(["authorization", "x-api-key", "api-key"]);
/** Headers about the caller's body: dropped from a model call, whose body the proxy writes itself. */
const BODY_HEADERS = new Set(["content-length", "content-encoding", "content-type", "expect"]);

/** The largest body of one model call, and the most that one seat's calls hold open together, its runs and participant included. */
export const MODEL_BODY_MAX_BYTES = 16 * 1024 * 1024;
/** How long a model call's body may take to arrive. */
export const MODEL_BODY_WAIT_MS = 60_000;
/** The most `[`, `{` and `,` a model call's body may hold outside its strings: they bound what parsing it costs in memory. */
export const MODEL_BODY_MAX_TOKENS = 200_000;
/** The deepest a model call's body may nest, its outer object included: serializing a deeper one can hold up every seat. */
export const MODEL_BODY_MAX_DEPTH = 200;
/** The only top-level fields a model call may carry: those the pinned OpenCode and the one-shot runners send. */
export const MODEL_BODY_FIELDS: ReadonlySet<string> = new Set([
  "model", "messages", "system", "max_tokens", "temperature", "reasoning_effort", "tools", "tool_choice", "stream", "stream_options", "thinking", "output_config",
]);

/**
 * PURE. Whether `body` holds more than `most` of `[`, `{` and `,`, or nests deeper than `deepest`, outside its strings. An
 * extra closing bracket never takes the depth below zero. It reads each byte once and copies none.
 */
function tooCostlyToParse(body: Buffer, most: number, deepest: number): boolean {
  let count = 0;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i]!;
    if (c === 0x22) quoted = !quoted;
    else if (quoted) {
      if (c === 0x5c) i += 1;
    } else if (c === 0x5b || c === 0x7b) {
      if ((count += 1) > most || (depth += 1) > deepest) return true;
    } else if (c === 0x5d || c === 0x7d) depth = Math.max(0, depth - 1);
    else if (c === 0x2c && (count += 1) > most) return true;
  }
  return false;
}

/**
 * PURE. The body to send for a model call, or the refusal. It is the proxy's own serialization of the checked value, so a
 * name given twice reaches the provider once, with the value that was checked. No refusal quotes the body or a field name.
 */
export function checkedModelBody(body: Buffer, model: string): { payload: Buffer } | { status: number; reason: string } {
  if (tooCostlyToParse(body, MODEL_BODY_MAX_TOKENS, MODEL_BODY_MAX_DEPTH)) return { status: 413, reason: "the model call's body has too many parts or nests too deep" };
  let value: unknown;
  let text: string;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    text = JSON.stringify(value);
  } catch {
    return { status: 400, reason: "the model call's body is not JSON" };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { status: 400, reason: "the model call's body is not a JSON object" };
  if (!Object.hasOwn(value, "model") || (value as { model: unknown }).model !== model) return { status: 403, reason: "the model call does not name this seat's own model" };
  if (!Object.keys(value).every((field) => MODEL_BODY_FIELDS.has(field))) return { status: 403, reason: "the model call carries a field no house seat sends" };
  return { payload: Buffer.from(text, "utf8") };
}

function modelPathOf(config: EgressConfig, pathname: string): string | null {
  const base = (config.inferenceBasePath ?? "/v1").replace(/\/+$/, "");
  const rest = pathname.startsWith(`${base}/`) ? pathname.slice(base.length) : "";
  return Object.hasOwn(MODEL_PATHS, rest) ? rest : null;
}

/** One request as the rules see it. */
export interface EgressRequest {
  method: string;
  /** `http` or `https`; a CONNECT is `https` with no path. */
  scheme: "http" | "https";
  host: string;
  port: number;
  /** Pathname, or null for a CONNECT tunnel. */
  pathname: string | null;
}

export type EgressDecision = { allow: true } | { allow: false; reason: string };

function defaultPort(scheme: "http" | "https"): number {
  return scheme === "https" ? 443 : 80;
}

/**
 * The rules, pure. Returns whether `identity` may make `req` and, if not, why.
 */
export function egressDecision(config: EgressConfig, identity: EgressIdentity, req: EgressRequest): EgressDecision {
  const api = new URL(config.apiOrigin);
  const apiScheme = api.protocol === "https:" ? "https" : "http";
  const apiPort = api.port === "" ? defaultPort(apiScheme) : Number(api.port);
  const host = req.host.toLowerCase();
  const isApi = host === api.hostname.toLowerCase() && req.port === apiPort;
  const isInference = config.inferenceHosts.some((h) => h.toLowerCase() === host) && req.port === 443;
  const isSource = (config.sourceHosts ?? SDK_SOURCE_HOSTS).some((h) => h.toLowerCase() === host) && req.port === 443;

  if (isInference) {
    if (req.pathname === null) return { allow: false, reason: "a tunnel to the inference provider carries no key; use a plain http request" };
    if (req.method.toUpperCase() !== "POST" || modelPathOf(config, req.pathname) === null) return { allow: false, reason: `${req.method.toUpperCase()} ${req.pathname} is not a model call` };
    return { allow: true };
  }

  if (identity.user.kind === "participant") {
    if (isApi) return { allow: true };
    return { allow: false, reason: `the participant reaches only the API and the inference provider, not ${host}:${req.port}` };
  }

  if (isSource) return { allow: true };
  if (!isApi) return { allow: false, reason: `${host}:${req.port} is not on the house seat allowlist` };
  if (req.pathname === null) return { allow: false, reason: "a tunnel to the API hides the route; use a plain http request" };
  if (req.method.toUpperCase() !== "GET") return { allow: false, reason: `a one-shot may only GET the API, not ${req.method.toUpperCase()}` };
  let pathname: string;
  try {
    pathname = decodeURIComponent(req.pathname);
  } catch {
    return { allow: false, reason: "the path does not decode" };
  }
  if (pathname.split("/").some((seg) => seg === "..")) return { allow: false, reason: "the path climbs out of its route" };
  for (const route of RUN_API_ROUTES) {
    const hit = route.match(req.pathname);
    if (!hit) continue;
    if (hit.memberId !== undefined && hit.memberId !== identity.seat.memberId) {
      return { allow: false, reason: "a seat reads only its own takes" };
    }
    return { allow: true };
  }
  return { allow: false, reason: `${req.pathname} is not an API route a house seat may read` };
}

/**
 * The secret a run of `runId` presents: HMAC-SHA256 keyed by the seat token.
 * The participant mints it per run; the proxy recomputes it. Holding a run
 * token reveals nothing of the seat token and is valid for that run id only.
 */
export function egressRunToken(seatToken: string, runId: string): string {
  return createHmac("sha256", seatToken).update(`rm-egress-run:${runId}`, "utf8").digest("hex");
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Who presented `header`, and the seat token that identity belongs to. The
 * secret decides the principal: a seat token is the participant and only the
 * participant; a run token is its own run and only that run.
 */
function authenticate(config: EgressConfig, header: string | undefined): { identity: EgressIdentity; seatToken: string } | null {
  if (!header) return null;
  const m = /^Basic\s+(.+)$/i.exec(header.trim());
  if (!m) return null;
  let user: string;
  let secret: string;
  try {
    const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon < 0) return null;
    user = decodeURIComponent(decoded.slice(0, colon));
    secret = decodeURIComponent(decoded.slice(colon + 1));
  } catch {
    return null;
  }
  if (secret === "") return null;
  if (user === EGRESS_PARTICIPANT_USER) {
    for (const [seatToken, seat] of Object.entries(config.seats)) {
      if (sameSecret(secret, seatToken)) return { identity: { seat, user: { kind: "participant" } }, seatToken };
    }
    return null;
  }
  if (!user.startsWith(EGRESS_RUN_USER_PREFIX)) return null;
  const runId = user.slice(EGRESS_RUN_USER_PREFIX.length);
  if (!RUN_ID_PATTERN.test(runId)) return null;
  for (const [seatToken, seat] of Object.entries(config.seats)) {
    if (sameSecret(secret, egressRunToken(seatToken, runId))) return { identity: { seat, user: { kind: "run", runId } }, seatToken };
  }
  return null;
}

/** Parse `Proxy-Authorization` (or `Authorization`) Basic credentials into an identity. */
export function identityFromAuthorization(config: EgressConfig, header: string | undefined): EgressIdentity | null {
  return authenticate(config, header)?.identity ?? null;
}

/** One model call, from the moment it is sent. */
interface ModelCall {
  answered(status: number): void;
  piece(bytes: number): void;
  ended(how: string): void;
}

/** What one run fetched and was refused. */
export interface FetchLog {
  urls: string[];
  refused: { url: string; reason: string }[];
}

/** A running proxy. */
export interface EgressProxy {
  port: number;
  close(): Promise<void>;
  fetchLog(token: string, runId: string): FetchLog;
}

const HOP_HEADERS = new Set(["proxy-authorization", "proxy-connection", "connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade"]);

/**
 * Start the proxy on `port` (0 picks a free one). Resolves once it listens.
 */
export async function createEgressProxy(config: EgressConfig, port = 0, hostname = "0.0.0.0"): Promise<EgressProxy> {
  const maxRuns = config.maxRuns ?? 500;
  const maxEntries = config.maxEntriesPerRun ?? 2_000;
  const logs = new Map<string, FetchLog>();
  const slots = new HarnessSlots(config.harnessSlots ?? HARNESS_SLOTS, config.harnessJudgeSlots ?? 0);
  const resolve = config.resolveUpstream ?? ((host: string, p: number) => ({ host, port: p, tls: p === 443 }));

  const logFor = (token: string, runId: string): FetchLog => {
    const key = `${token}\u0000${runId}`;
    let log = logs.get(key);
    if (!log) {
      log = { urls: [], refused: [] };
      logs.set(key, log);
      // Oldest run goes first when the bound is reached.
      while (logs.size > maxRuns) logs.delete(logs.keys().next().value as string);
    }
    return log;
  };
  const emit = config.onLog ?? ((line: string) => console.log(line));
  const record = (identity: EgressIdentity, token: string, method: string, url: string, refusal?: string): void => {
    // Every request, whoever made it, is one log line (allowed or refused).
    emit(JSON.stringify({
      egress: refusal === undefined ? "allow" : "refuse",
      member: identity.seat.memberId,
      principal: identity.user.kind === "run" ? `${EGRESS_RUN_USER_PREFIX}${identity.user.runId}` : EGRESS_PARTICIPANT_USER,
      method,
      url,
      ...(refusal === undefined ? {} : { reason: refusal }),
    }));
    if (identity.user.kind !== "run") return;
    const log = logFor(token, identity.user.runId);
    if (refusal === undefined) {
      if (log.urls.length < maxEntries) log.urls.push(url);
    } else if (log.refused.length < maxEntries) {
      log.refused.push({ url, reason: refusal });
    }
  };

  const deny = (res: ServerResponse, status: number, reason: string): void => {
    const body = JSON.stringify({ error: reason });
    const headers: Record<string, string> = { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) };
    if (status === 407) headers["proxy-authenticate"] = 'Basic realm="house-seat-egress"';
    res.writeHead(status, headers);
    res.end(body);
  };

  /** Hold one slot connection open (harness-slot.ts): beats while it waits, `granted` once, and free when it closes. */
  const holdSlot = (seat: EgressSeat, token: string, res: ServerResponse): void => {
    const note = (slot: string): void => emit(JSON.stringify({ slot, member: seat.memberId, held: slots.held(), waiting: slots.waiting() }));
    res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
    let granted = false;
    const leave = slots.enter(token, seat.role === "judge", () => {
      granted = true;
      res.write("granted\n");
      note("granted");
    }, () => res.destroy());
    if (!granted) {
      res.write("wait\n");
      note("waiting");
    }
    const beat = setInterval(() => res.write(granted ? "held\n" : "wait\n"), config.slotBeatMs ?? SLOT_BEAT_MS);
    const free = (): void => {
      clearInterval(beat);
      leave();
    };
    res.on("error", free);
    res.on("close", () => {
      free();
      note("released");
    });
  };

  const seatKeys = new Set(Object.values(config.seats).map((s) => s.modelKey).filter((k): k is string => k !== undefined));

  /** Answer whether the posted text holds a model key (model-key.ts). The answer is only yes or no. */
  const answerKeyCheck = (req: IncomingMessage, res: ServerResponse): void => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= KEY_CHECK_MAX_BYTES) chunks.push(c);
    });
    req.on("end", () => {
      if (size > KEY_CHECK_MAX_BYTES) return deny(res, 413, "the text is too long to check");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ holds: holdsKey(Buffer.concat(chunks).toString("utf8"), seatKeys) }));
    });
  };

  /** Body bytes each seat's model calls hold, by seat token. */
  const heldBytes = new Map<string, number>();

  /**
   * Read a model call's whole body and hand it to `accept` once it has ended, or answer the refusal. `free` gives the
   * seat its bytes back, once however often it is called. A caller that leaves first is neither answered nor forwarded.
   */
  const readModelBody = (req: IncomingMessage, res: ServerResponse, token: string, refused: (reason: string) => void, accept: (body: Buffer, free: () => void) => void): void => {
    let chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    const free = (): void => {
      const left = (heldBytes.get(token) ?? 0) - size;
      size = 0;
      if (left > 0) heldBytes.set(token, left);
      else heldBytes.delete(token);
    };
    /** End the reading. True the first time only. */
    const finish = (): boolean => {
      if (over) return false;
      over = true;
      clearTimeout(timer);
      return true;
    };
    const refuse = (status: number, reason: string): void => {
      if (!finish()) return;
      chunks = [];
      free();
      refused(reason);
      // The rest of the body is dropped as it comes, for as long as a body may take, so the caller can read the answer.
      res.setHeader("connection", "close");
      deny(res, status, reason);
      const drain = setTimeout(() => req.destroy(), config.modelBodyWaitMs ?? MODEL_BODY_WAIT_MS);
      for (const done of ["end", "close"]) req.on(done, () => clearTimeout(drain));
    };
    const timer = setTimeout(() => refuse(408, "the model call's body did not arrive in time"), config.modelBodyWaitMs ?? MODEL_BODY_WAIT_MS);
    const left = (): void => {
      if (!finish()) return;
      chunks = [];
      free();
      refused("the caller left before its body ended");
    };
    req.on("aborted", left);
    req.on("error", left);
    res.on("close", left);
    if (Number(req.headers["content-length"] ?? 0) > MODEL_BODY_MAX_BYTES) refuse(413, "the model call's body is too large");
    req.on("data", (c: Buffer) => {
      if (over) return;
      const held = heldBytes.get(token) ?? 0;
      if (size + c.length > MODEL_BODY_MAX_BYTES) return refuse(413, "the model call's body is too large");
      if (held + c.length > MODEL_BODY_MAX_BYTES) return refuse(413, "this seat's open model calls are too large together");
      size += c.length;
      heldBytes.set(token, held + c.length);
      chunks.push(c);
    });
    req.on("end", () => {
      if (!finish()) return;
      const body = Buffer.concat(chunks);
      chunks = [];
      accept(body, free);
    });
  };

  // No request may end this process: the slots and every seat depend on it.
  const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
    req.on("error", () => res.destroy());
    res.on("error", () => res.destroy());
    try {
      serve(req, res);
    } catch {
      if (res.headersSent) res.destroy();
      else deny(res, 400, "the request is malformed");
    }
  };

  const serve = (req: IncomingMessage, res: ServerResponse): void => {
    const target = req.url ?? "/";
    // Origin-form: the proxy's own control paths.
    if (target.startsWith("/")) {
      const u = new URL(target, "http://egress.invalid");
      if (u.pathname === EGRESS_HEALTH_PATH) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (u.pathname === EGRESS_FETCH_LOG_PATH && req.method === "GET") {
        const auth = authenticate(config, req.headers["proxy-authorization"] ?? req.headers.authorization);
        if (!auth || auth.identity.user.kind !== "participant") return deny(res, 407, "the fetch log is read by the seat's participant");
        const token = auth.seatToken;
        const runId = u.searchParams.get("run") ?? "";
        if (!RUN_ID_PATTERN.test(runId)) return deny(res, 400, "run must be [A-Za-z0-9_-]{1,64}");
        const log = logs.get(`${token}\u0000${runId}`) ?? { urls: [], refused: [] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(log));
        return;
      }
      if (u.pathname === EGRESS_SLOT_PATH && req.method === "GET") {
        const auth = authenticate(config, req.headers["proxy-authorization"] ?? req.headers.authorization);
        if (!auth || auth.identity.user.kind !== "participant") return deny(res, 407, "a harness slot is taken by the seat's participant");
        return holdSlot(auth.identity.seat, auth.seatToken, res);
      }
      if (u.pathname === EGRESS_KEY_CHECK_PATH && req.method === "POST") {
        const auth = authenticate(config, req.headers["proxy-authorization"] ?? req.headers.authorization);
        if (!auth || auth.identity.user.kind !== "participant") return deny(res, 407, "the key check is asked by the seat's participant");
        return answerKeyCheck(req, res);
      }
      return deny(res, 404, "not a proxy control path");
    }
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return deny(res, 400, "the request target is not an absolute URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return deny(res, 400, "only http and https are proxied");
    const toInference = config.inferenceHosts.some((h) => h.toLowerCase() === url.hostname.toLowerCase());
    // A model call has no query, so a request to that host is logged without one.
    const logged = toInference ? `${url.origin}${url.pathname}` : url.toString();
    const auth = authenticate(config, req.headers["proxy-authorization"]);
    if (!auth) {
      emit(JSON.stringify({ egress: "refuse", principal: null, method: req.method ?? "GET", url: toInference ? logged : target, reason: "no seat credential" }));
      return deny(res, 407, "no seat credential");
    }
    const { identity, seatToken: token } = auth;
    const scheme = url.protocol === "https:" ? "https" : "http";
    const portNum = url.port === "" ? defaultPort(scheme) : Number(url.port);
    const decision = egressDecision(config, identity, { method: req.method ?? "GET", scheme, host: url.hostname, port: portNum, pathname: url.pathname });
    if (!decision.allow) {
      record(identity, token, req.method ?? "GET", logged, decision.reason);
      return deny(res, 403, decision.reason);
    }
    const modelPath = toInference && portNum === 443 ? modelPathOf(config, url.pathname) : null;
    if (modelPath === null) {
      record(identity, token, req.method ?? "GET", logged);
      return forward(req, res, url, portNum, null);
    }
    const refused = (reason: string): void => record(identity, token, req.method ?? "GET", logged, reason);
    if (target.includes("?")) {
      const reason = "a model call carries no query string";
      refused(reason);
      return deny(res, 403, reason);
    }
    const { modelKey: key, model } = identity.seat;
    if (key === undefined || model === undefined) {
      const reason = `the egress proxy holds no ${key === undefined ? "model key" : "model"} for this seat`;
      refused(reason);
      return deny(res, 503, reason);
    }
    readModelBody(req, res, token, refused, (body, free) => {
      const checked = checkedModelBody(body, model);
      if ("reason" in checked) {
        free();
        refused(checked.reason);
        return deny(res, checked.status, checked.reason);
      }
      record(identity, token, req.method ?? "GET", logged);
      const end = followCall(identity);
      try {
        forward(req, res, url, portNum, { path: modelPath, key, payload: checked.payload, written: free, end });
      } catch {
        free();
        end.ended("not_sent");
        if (res.headersSent) res.destroy();
        else deny(res, 400, "the request is malformed");
      }
    });
  };

  /**
   * One line when an allowed model call is over (issue 1976): its request line is logged when it is sent, so a call that
   * died looked like one that answered. Exactly one per call: the first end told wins. Numbers carry their unit and words
   * are chosen so that the release log gates read no fault in it (log-inventory.ts): the runner's refusal is the fault line.
   */
  const followCall = (identity: EgressIdentity): ModelCall => {
    const began = Date.now();
    let first: number | undefined;
    let last = began;
    let longest = 0;
    let bytes = 0;
    let status = "none";
    let over = false;
    return {
      answered: (code) => { status = `http_${code}`; },
      piece: (size) => {
        const at = Date.now();
        first ??= at;
        longest = Math.max(longest, at - last);
        last = at;
        bytes += size;
      },
      ended: (how) => {
        if (over) return;
        over = true;
        const at = Date.now();
        emit(JSON.stringify({
          egress: "end",
          member: identity.seat.memberId,
          principal: identity.user.kind === "run" ? `${EGRESS_RUN_USER_PREFIX}${identity.user.runId}` : EGRESS_PARTICIPANT_USER,
          status,
          how,
          took: `${at - began}ms`,
          firstByte: first === undefined ? "none" : `${first - began}ms`,
          longestSilence: `${Math.max(longest, at - last)}ms`,
          sinceLastByte: first === undefined ? "none" : `${at - last}ms`,
          bytes: `${bytes}b`,
        }));
      },
    };
  };

  /** Send an allowed request on. A model call carries the body the proxy checked, and `written` is told when it is out. */
  const forward = (req: IncomingMessage, res: ServerResponse, url: URL, portNum: number, call: { path: string; key: string; payload: Buffer; written: () => void; end: ModelCall } | null): void => {
    const key = call?.key;
    const upstream = resolve(url.hostname, portNum);
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP_HEADERS.has(k.toLowerCase())) continue;
      if (call !== null && (KEY_HEADERS.has(k.toLowerCase()) || BODY_HEADERS.has(k.toLowerCase()) || k.toLowerCase() === "accept-encoding")) continue;
      headers[k] = v;
    }
    headers.host = url.host;
    if (call !== null) {
      Object.assign(headers, MODEL_PATHS[call.path]!(call.key), { "content-type": "application/json", "content-length": String(call.payload.length) });
      // The answer is read for the key, so it must come uncompressed.
      headers["accept-encoding"] = "identity";
    }
    const send = upstream.tls ? httpsRequest : httpRequest;
    let answered = false;
    const out = send(
      {
        host: upstream.host,
        port: upstream.port,
        method: req.method,
        path: `${url.pathname}${url.search}`,
        headers,
        ...(upstream.tls ? { servername: url.hostname } : {}),
        // A model call gets its own connection: a client that finds a kept one closed may send the call again.
        ...(call === null ? {} : { agent: upstream.tls ? new HttpsAgent({ keepAlive: false }) : new HttpAgent({ keepAlive: false }) }),
      },
      (up) => {
        answered = true;
        call?.end.answered(up.statusCode ?? 0);
        const broke = (): void => {
          call?.end.ended("upstream_closed");
          res.destroy();
        };
        up.on("error", broke);
        up.on("aborted", broke);
        const back: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(up.headers)) {
          if (v === undefined || HOP_HEADERS.has(k.toLowerCase())) continue;
          back[k] = v;
        }
        if (key === undefined) {
          res.writeHead(up.statusCode ?? 502, back);
          up.pipe(res);
          return;
        }
        if (!["", "identity"].includes(String(back["content-encoding"] ?? "").toLowerCase())) {
          call?.end.ended("upstream_encoding");
          out.destroy();
          return deny(res, 502, "the inference provider answered in an encoding the proxy cannot read");
        }
        delete back["content-length"];
        for (const [k, v] of Object.entries(back)) back[k] = Array.isArray(v) ? v.map((x) => x.split(key).join("[redacted]")) : v.split(key).join("[redacted]");
        res.writeHead(up.statusCode ?? 502, back);
        const clean = redactKeyStream(key);
        clean.on("error", () => res.destroy());
        up.on("data", (c: Buffer) => call?.end.piece(c.length));
        up.pipe(clean).pipe(res);
      },
    );
    out.on("error", (err: NodeJS.ErrnoException) => {
      call?.end.ended(`${answered ? "upstream_closed" : "upstream_unreachable"}:${/^[A-Z0-9_]{1,40}$/.test(err.code ?? "") ? err.code : "unnamed"}`);
      if (res.destroyed) return;
      // The error's code, not its text: a client library may quote the request.
      if (!res.headersSent) deny(res, 502, `upstream ${url.host} unreachable: ${err.code ?? err.name}`);
      else res.destroy();
    });
    // A caller that goes away ends its upstream call: a killed run stops spending.
    res.on("close", () => {
      call?.end.ended(res.writableFinished ? "complete" : "client_gone");
      if (!res.writableFinished) out.destroy();
    });
    if (call === null) {
      req.pipe(out);
      return;
    }
    out.on("finish", call.written);
    out.on("close", call.written);
    out.on("error", call.written);
    out.end(call.payload);
  };

  const onConnect = (req: IncomingMessage, client: Socket, head: Buffer): void => {
    client.on("error", () => client.destroy());
    try {
      tunnel(req, client, head);
    } catch {
      client.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    }
  };

  const tunnel = (req: IncomingMessage, client: Socket, head: Buffer): void => {
    const refuse = (status: number, reason: string): void => {
      const extra = status === 407 ? 'Proxy-Authenticate: Basic realm="house-seat-egress"\r\n' : "";
      client.end(`HTTP/1.1 ${status} ${status === 407 ? "Proxy Authentication Required" : "Forbidden"}\r\n${extra}Content-Type: text/plain\r\nConnection: close\r\n\r\n${reason}`);
    };
    const [hostPart = "", portPart = "443"] = (req.url ?? "").split(":");
    const portNum = Number(portPart);
    const auth = authenticate(config, req.headers["proxy-authorization"]);
    if (!auth) {
      emit(JSON.stringify({ egress: "refuse", principal: null, method: "CONNECT", url: req.url ?? "", reason: "no seat credential" }));
      return refuse(407, "no seat credential");
    }
    const { identity, seatToken: token } = auth;
    // The path inside a tunnel is encrypted: the log can only say the host.
    const logged = `https://${hostPart}/`;
    const decision = egressDecision(config, identity, { method: "CONNECT", scheme: "https", host: hostPart, port: portNum, pathname: null });
    if (!decision.allow) {
      record(identity, token, "CONNECT", logged, decision.reason);
      return refuse(403, decision.reason);
    }
    record(identity, token, "CONNECT", logged);
    const upstream = resolve(hostPart, portNum);
    const server = netConnect(upstream.port, upstream.host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) server.write(head);
      server.pipe(client);
      client.pipe(server);
    });
    server.on("error", () => {
      if (client.writable) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });
    client.on("error", () => server.destroy());
  };

  const server: Server = createServer(onRequest);
  server.on("connect", onConnect);
  server.on("clientError", (_err: Error, socket: Socket) => {
    socket.on("error", () => socket.destroy());
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(port, hostname, () => done());
  });
  const address = server.address();
  const boundPort = typeof address === "object" && address ? address.port : port;
  return {
    port: boundPort,
    close: () => new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    }),
    fetchLog: (token, runId) => {
      const log = logs.get(`${token}\u0000${runId}`);
      return log ? { urls: [...log.urls], refused: [...log.refused] } : { urls: [], refused: [] };
    },
  };
}

/** `http://<user>:<secret>@host:port` for a proxy base like `http://egress-proxy:3128`. */
export function egressProxyUrl(proxyBase: string, user: string, token: string): string {
  const u = new URL(proxyBase);
  u.username = encodeURIComponent(user);
  u.password = encodeURIComponent(token);
  return u.toString().replace(/\/$/, "");
}

/** The fetch log of one run of this seat, read by its participant. Throws on any non-200. */
/** The proxy URL one run is handed: its own user and its own run token, never the seat token. */
export function egressRunProxyUrl(proxyBase: string, seatToken: string, runId: string): string {
  return egressProxyUrl(proxyBase, `${EGRESS_RUN_USER_PREFIX}${runId}`, egressRunToken(seatToken, runId));
}

export async function readFetchLog(
  proxyBase: string,
  token: string,
  runId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<FetchLog> {
  const base = new URL(proxyBase);
  base.username = "";
  base.password = "";
  const auth = `Basic ${Buffer.from(`${EGRESS_PARTICIPANT_USER}:${token}`).toString("base64")}`;
  const res = await fetchImpl(`${base.origin}${EGRESS_FETCH_LOG_PATH}?run=${encodeURIComponent(runId)}`, {
    headers: { authorization: auth },
  });
  if (!res.ok) throw new Error(`the egress proxy's fetch log answered HTTP ${res.status}`);
  const body = (await res.json()) as Partial<FetchLog>;
  return { urls: Array.isArray(body.urls) ? body.urls : [], refused: Array.isArray(body.refused) ? body.refused : [] };
}

/** Read the proxy's configuration from its env, refusing by name. */
export function readEgressConfig(env: Record<string, string | undefined>): { config: EgressConfig; port: number } {
  const apiOrigin = (env.RM_EGRESS_API_ORIGIN ?? "").trim();
  if (apiOrigin === "") throw new Error("RM_EGRESS_API_ORIGIN was not injected into the egress proxy");
  new URL(apiOrigin);
  const inferenceHosts = (env.RM_EGRESS_INFERENCE_HOSTS ?? "").split(",").map((h) => h.trim()).filter((h) => h !== "");
  let seatsRaw: unknown;
  try {
    seatsRaw = JSON.parse(env.RM_EGRESS_SEATS ?? "{}");
  } catch {
    // The parser's own message can quote the value, which holds keys.
    throw new Error("RM_EGRESS_SEATS is not JSON");
  }
  if (!seatsRaw || typeof seatsRaw !== "object" || Array.isArray(seatsRaw)) throw new Error("RM_EGRESS_SEATS must be a JSON object");
  const seats: Record<string, EgressSeat> = {};
  for (const [token, seat] of Object.entries(seatsRaw as Record<string, unknown>)) {
    const s = seat as Partial<EgressSeat> | null;
    if (!s || typeof s.memberId !== "string" || s.memberId === "" || (s.role !== "analyst" && s.role !== "judge")) {
      throw new Error("RM_EGRESS_SEATS holds a seat without a memberId and an analyst or judge role");
    }
    // One seat with no usable key or no model loses its model calls (503), not the whole proxy.
    const usable = typeof s.modelKey === "string" && s.modelKey.length >= MIN_KEY_CHARS;
    const model = typeof s.model === "string" ? s.model.trim() : "";
    seats[token] = { memberId: s.memberId, role: s.role, ...(usable ? { modelKey: s.modelKey } : {}), ...(model === "" ? {} : { model }) };
  }
  const port = Number.parseInt((env.RM_EGRESS_PORT ?? "").trim(), 10);
  const harnessSlots = Number((env.RM_EGRESS_HARNESS_SLOTS ?? "").trim() || HARNESS_SLOTS);
  const harnessJudgeSlots = Number((env.RM_EGRESS_HARNESS_JUDGE_SLOTS ?? "").trim() || 0);
  if (!Number.isSafeInteger(harnessSlots) || harnessSlots < 1) throw new Error("RM_EGRESS_HARNESS_SLOTS is not a positive integer");
  if (!Number.isSafeInteger(harnessJudgeSlots) || harnessJudgeSlots < 0 || harnessJudgeSlots >= harnessSlots) throw new Error("RM_EGRESS_HARNESS_JUDGE_SLOTS must leave the analysts a slot");
  const inferenceBasePath = (env.RM_EGRESS_INFERENCE_BASE_PATH ?? "").trim();
  if (inferenceHosts.length > 0 && !inferenceBasePath.startsWith("/")) throw new Error("RM_EGRESS_INFERENCE_BASE_PATH was not injected into the egress proxy");
  return { config: { apiOrigin, inferenceHosts, inferenceBasePath, seats, harnessSlots, harnessJudgeSlots }, port: Number.isFinite(port) && port > 0 ? port : 3128 };
}

if (import.meta.main) {
  try {
    // The last guard behind the request handlers. Only the error's code is printed.
    const survive = (err: unknown): void => console.error(`[egress-proxy] an unhandled error was dropped: ${(err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? "unknown"}`);
    const { config, port } = readEgressConfig(process.env);
    const proxy = await createEgressProxy(config, port);
    process.on("uncaughtException", survive);
    process.on("unhandledRejection", survive);
    for (const seat of Object.values(config.seats)) {
      if (seat.modelKey === undefined) console.error(`[egress-proxy] no usable model key for member ${seat.memberId}; its model calls answer 503`);
      else if (seat.model === undefined) console.error(`[egress-proxy] no model for member ${seat.memberId}; its model calls answer 503`);
    }
    console.log(`[egress-proxy] listening on ${proxy.port} for ${Object.keys(config.seats).length} seat(s)`);
    for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void proxy.close().then(() => process.exit(0)));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
