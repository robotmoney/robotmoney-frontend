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
//     (`GET https://fred.stlouisfed.org/... HTTP/1.1`) are checked and
//     forwarded with TLS originated here; the full URL is logged;
//   - CONNECT host:443 tunnels are checked by host only. The path inside a
//     tunnel is encrypted, so a CONNECT is logged as `https://<host>/` and the
//     route rules (GET only, own takes, no score reads) cannot apply to it.
//     That is why the API is reached over plain http on the compose network,
//     and why a seat's SDK fetches should use the absolute-form https request
//     when a citation needs its full URL.
//
// ── WHO IS ASKING ───────────────────────────────────────────────────────────
// Every request carries `Proxy-Authorization: Basic base64("<user>:<token>")`.
// The token is a per-seat secret: the proxy's config maps it to the seat's
// member id and role, so a seat can only ever speak as itself. The user is
// `participant` for the long-running participant process (its own submit,
// memo, judgement and health calls, and a judge's model call) or
// `run-<runId>` for one one-shot run, whose fetches are logged under that run.
// No token, or an unknown one, answers 407.
//
// ── IT FAILS CLOSED ─────────────────────────────────────────────────────────
// A refused request answers 403 with a short reason. An upstream that cannot
// be reached answers 502. Nothing is ever sent around the proxy: with the
// proxy down, a seat on the internal network reaches nothing, and the run
// files nothing.
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, type Socket } from "node:net";
import { ROUTES } from "@robotmoney/contract";

/** The seat roles the rules know. */
export type EgressRole = "analyst" | "judge";

/** One seat, as the proxy knows it from its token. */
export interface EgressSeat {
  memberId: string;
  role: EgressRole;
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
  /** Seat token → seat. */
  seats: Readonly<Record<string, EgressSeat>>;
  /** The SDK source hosts. Default: `SDK_SOURCE_HOSTS`. */
  sourceHosts?: readonly string[];
  /**
   * Where a request for `host:port` actually goes. Default: the host itself
   * (real DNS). Tests map an allowlisted https host to a local stub.
   */
  resolveUpstream?: (host: string, port: number) => { host: string; port: number; tls: boolean };
  /** Fetch-log bounds. */
  maxRuns?: number;
  maxEntriesPerRun?: number;
}

/** The analyst SDK's own source hosts (packages/analyst-sdk extract/yahoo.ts, extract/fred.ts). */
export const SDK_SOURCE_HOSTS: readonly string[] = Object.freeze([
  "query2.finance.yahoo.com",
  "fred.stlouisfed.org",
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

/** A judge may read no score or reputation route (spec §5.2, §11). */
export const JUDGE_FORBIDDEN_SEGMENT = /score|reputation/i;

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

  if (identity.user.kind === "participant") {
    if (isApi || isInference) return { allow: true };
    return { allow: false, reason: `the participant reaches only the API and the inference provider, not ${host}:${req.port}` };
  }

  if (isInference || isSource) return { allow: true };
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
  if (identity.seat.role === "judge" && pathname.split("/").some((seg) => JUDGE_FORBIDDEN_SEGMENT.test(seg))) {
    return { allow: false, reason: "a judge seat reads no score or reputation route" };
  }
  for (const route of RUN_API_ROUTES) {
    const hit = route.match(req.pathname);
    if (!hit) continue;
    if (hit.memberId !== undefined && identity.seat.role === "analyst" && hit.memberId !== identity.seat.memberId) {
      return { allow: false, reason: "an analyst reads only its own takes" };
    }
    return { allow: true };
  }
  return { allow: false, reason: `${req.pathname} is not an API route a house seat may read` };
}

/** Parse `Proxy-Authorization` (or `Authorization`) Basic credentials into an identity. */
export function identityFromAuthorization(config: EgressConfig, header: string | undefined): EgressIdentity | null {
  if (!header) return null;
  const m = /^Basic\s+(.+)$/i.exec(header.trim());
  if (!m) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(m[1]!, "base64").toString("utf8");
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  const user = decodeURIComponent(decoded.slice(0, colon));
  const token = decodeURIComponent(decoded.slice(colon + 1));
  const seat = Object.prototype.hasOwnProperty.call(config.seats, token) ? config.seats[token] : undefined;
  if (!seat) return null;
  if (user === EGRESS_PARTICIPANT_USER) return { seat, user: { kind: "participant" } };
  if (user.startsWith(EGRESS_RUN_USER_PREFIX)) {
    const runId = user.slice(EGRESS_RUN_USER_PREFIX.length);
    if (RUN_ID_PATTERN.test(runId)) return { seat, user: { kind: "run", runId } };
  }
  return null;
}

function tokenOf(config: EgressConfig, header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Basic\s+(.+)$/i.exec(header.trim());
  if (!m) return null;
  const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  const token = decodeURIComponent(decoded.slice(colon + 1));
  return Object.prototype.hasOwnProperty.call(config.seats, token) ? token : null;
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
  const record = (identity: EgressIdentity, token: string, url: string, refusal?: string): void => {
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

  const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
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
        const header = req.headers["proxy-authorization"] ?? req.headers.authorization;
        const identity = identityFromAuthorization(config, header);
        const token = tokenOf(config, header);
        if (!identity || !token || identity.user.kind !== "participant") return deny(res, 407, "the fetch log is read by the seat's participant");
        const runId = u.searchParams.get("run") ?? "";
        if (!RUN_ID_PATTERN.test(runId)) return deny(res, 400, "run must be [A-Za-z0-9_-]{1,64}");
        const log = logs.get(`${token}\u0000${runId}`) ?? { urls: [], refused: [] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(log));
        return;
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
    const identity = identityFromAuthorization(config, req.headers["proxy-authorization"]);
    const token = tokenOf(config, req.headers["proxy-authorization"]);
    if (!identity || !token) return deny(res, 407, "no seat credential");
    const scheme = url.protocol === "https:" ? "https" : "http";
    const portNum = url.port === "" ? defaultPort(scheme) : Number(url.port);
    const decision = egressDecision(config, identity, { method: req.method ?? "GET", scheme, host: url.hostname, port: portNum, pathname: url.pathname });
    const logged = url.toString();
    if (!decision.allow) {
      record(identity, token, logged, decision.reason);
      return deny(res, 403, decision.reason);
    }
    record(identity, token, logged);
    const upstream = resolve(url.hostname, portNum);
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP_HEADERS.has(k.toLowerCase())) continue;
      headers[k] = v;
    }
    headers.host = url.host;
    const send = upstream.tls ? httpsRequest : httpRequest;
    const out = send(
      {
        host: upstream.host,
        port: upstream.port,
        method: req.method,
        path: `${url.pathname}${url.search}`,
        headers,
        ...(upstream.tls ? { servername: url.hostname } : {}),
      },
      (up) => {
        const back: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(up.headers)) {
          if (v === undefined || HOP_HEADERS.has(k.toLowerCase())) continue;
          back[k] = v;
        }
        res.writeHead(up.statusCode ?? 502, back);
        up.pipe(res);
      },
    );
    out.on("error", (err) => {
      if (!res.headersSent) deny(res, 502, `upstream ${url.host} unreachable: ${err.message}`);
      else res.destroy();
    });
    req.pipe(out);
  };

  const onConnect = (req: IncomingMessage, client: Socket, head: Buffer): void => {
    const refuse = (status: number, reason: string): void => {
      const extra = status === 407 ? 'Proxy-Authenticate: Basic realm="house-seat-egress"\r\n' : "";
      client.end(`HTTP/1.1 ${status} ${status === 407 ? "Proxy Authentication Required" : "Forbidden"}\r\n${extra}Content-Type: text/plain\r\nConnection: close\r\n\r\n${reason}`);
    };
    const [hostPart = "", portPart = "443"] = (req.url ?? "").split(":");
    const portNum = Number(portPart);
    const identity = identityFromAuthorization(config, req.headers["proxy-authorization"]);
    const token = tokenOf(config, req.headers["proxy-authorization"]);
    if (!identity || !token) return refuse(407, "no seat credential");
    // The path inside a tunnel is encrypted: the log can only say the host.
    const logged = `https://${hostPart}/`;
    const decision = egressDecision(config, identity, { method: "CONNECT", scheme: "https", host: hostPart, port: portNum, pathname: null });
    if (!decision.allow) {
      record(identity, token, logged, decision.reason);
      return refuse(403, decision.reason);
    }
    record(identity, token, logged);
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

/** `http://<user>:<token>@host:port` for a proxy base like `http://egress-proxy:3128`. */
export function egressProxyUrl(proxyBase: string, user: string, token: string): string {
  const u = new URL(proxyBase);
  u.username = encodeURIComponent(user);
  u.password = encodeURIComponent(token);
  return u.toString().replace(/\/$/, "");
}

/** The fetch log of one run of this seat, read by its participant. Throws on any non-200. */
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
  } catch (err) {
    throw new Error(`RM_EGRESS_SEATS is not JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!seatsRaw || typeof seatsRaw !== "object" || Array.isArray(seatsRaw)) throw new Error("RM_EGRESS_SEATS must be a JSON object");
  const seats: Record<string, EgressSeat> = {};
  for (const [token, seat] of Object.entries(seatsRaw as Record<string, unknown>)) {
    const s = seat as Partial<EgressSeat> | null;
    if (!s || typeof s.memberId !== "string" || s.memberId === "" || (s.role !== "analyst" && s.role !== "judge")) {
      throw new Error("RM_EGRESS_SEATS holds a seat without a memberId and an analyst or judge role");
    }
    seats[token] = { memberId: s.memberId, role: s.role };
  }
  const port = Number.parseInt((env.RM_EGRESS_PORT ?? "").trim(), 10);
  return { config: { apiOrigin, inferenceHosts, seats }, port: Number.isFinite(port) && port > 0 ? port : 3128 };
}

if (import.meta.main) {
  try {
    const { config, port } = readEgressConfig(process.env);
    const proxy = await createEgressProxy(config, port);
    console.log(`[egress-proxy] listening on ${proxy.port} for ${Object.keys(config.seats).length} seat(s)`);
    for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void proxy.close().then(() => process.exit(0)));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
