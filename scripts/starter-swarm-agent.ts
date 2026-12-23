#!/usr/bin/env bun
/**
 * Runnable, model-free starter for one Robot Money swarm member.
 *
 * Import `runStarterSwarmAgent` and provide your own `AuthorTake` callback
 * to connect an inference runtime. The CLI deliberately defaults to a
 * deterministic author so the signing and transport path can be exercised
 * without a model, API key, or hidden fallback.
 */
import { canonicalizeSubmission, path as routePath, RECEIPT_HARD_ASSETS_BUCKET_ORDER, ROUTES } from "@robotmoney/contract";
import type { SwarmBrief, SwarmSession, SwarmTake } from "@robotmoney/contract";
import { requireOperatorToken } from "./lib/operator-token.ts";

// D21 retired the MCP transport (docs/decisions.md D21); REST is the only
// transport. The type is kept (single-valued) so the exported signing helpers
// and their unit tests keep a stable shape.
export type StarterTransport = "rest";

export interface StarterSession extends Omit<SwarmSession, "id"> {
  id: string | number;
}

export interface AuthorTakeInput {
  session: StarterSession;
  brief: SwarmBrief;
}

export interface TakeWeight {
  bucket: string;
  weight: number;
}

export interface AuthoredTake {
  stance: "bearish" | "cautious" | "neutral" | "constructive" | "bullish";
  confidence: number;
  body: string;
  /**
   * The allocation vector. REQUIRED, and rejected with a 400 by the API if it
   * is missing or is not exactly the canonical four, whenever the session's
   * subject is `bucket_weights` — which the brief states on
   * `takeSchema.weights.optional` (false) and `subject.recommendationType`.
   * `briefRequiresWeights()` below reads that, and `assertAuthoredTake` refuses
   * to sign a take the session cannot use.
   */
  weights?: TakeWeight[];
}

export type AuthorTake = (input: AuthorTakeInput) => AuthoredTake | Promise<AuthoredTake>;

export interface SubmissionDraft extends AuthoredTake {
  memberId: string;
  date: string;
  subjectId: string;
  nonce: string;
  memoUrl?: string;
  // Issue #978 AC6. Naming the report snapshot this session's brief is bound
  // to is what makes the submission schema 2.0: the contract canonicalizer
  // appends it to the signed bytes, and the API refuses (409) any take that
  // names a different one than the brief carries. OMITTED — never null, never
  // empty — when the brief has no binding, so a pre-#978 brief keeps signing
  // and verifying as schema 1.0.
  reportSnapshotId?: string;
}

export interface StarterCredentials {
  memberId: string;
  memberToken: string;
  privateKey: CryptoKey;
}

export interface StarterOptions extends StarterCredentials {
  transport: StarterTransport;
  backendUrl: string;
  authorTake?: AuthorTake;
  /**
   * Take part in the collecting epoch of THIS subject. Omitted, every
   * collecting session on the stack (GET open-sessions) gets one take. The e2e exercise names its own
   * subject, because the newest session may belong to another run's roster.
   */
  subjectId?: string;
}

export interface StarterResult {
  transport: StarterTransport;
  draft: SubmissionDraft;
  canonical: string;
  signature: string;
  take: SwarmTake;
}

/**
 * TRUE when this session asks for an allocation as well as prose.
 *
 * Read off the brief the member already fetched — `takeSchema.weights.optional`
 * is false exactly for a `bucket_weights` subject — with the subject's own
 * `recommendationType` as the second witness, so a brief from an older backend
 * that predates the `optional` flag still answers correctly.
 */
export function briefRequiresWeights(brief: SwarmBrief): boolean {
  const body = brief.body as
    | { subject?: { recommendationType?: string | null } | null; takeSchema?: { weights?: { optional?: boolean } } }
    | null;
  if (body?.takeSchema?.weights?.optional === false) return true;
  return body?.subject?.recommendationType === "bucket_weights";
}

/**
 * An EVEN split across the canonical four. Model-free by design, like the
 * deterministic body beside it: it exists so the signing and transport path can
 * be exercised end to end on a `bucket_weights` session without a model. A real
 * agent replaces it along with `deterministicAuthorTake`.
 */
export function evenCanonicalWeights(): TakeWeight[] {
  const share = 1 / RECEIPT_HARD_ASSETS_BUCKET_ORDER.length;
  return [...RECEIPT_HARD_ASSETS_BUCKET_ORDER].map((bucket) => ({ bucket, weight: share }));
}

/** A stable, model-free default. Replace this callback in a real agent. */
export const deterministicAuthorTake: AuthorTake = ({ session, brief }) => ({
  stance: "neutral",
  confidence: 0.5,
  body:
    `Deterministic starter take for ${session.subjectId} on ${session.date}. ` +
    `Brief ${brief.id} was read successfully; replace deterministicAuthorTake with your model callback.`,
  ...(briefRequiresWeights(brief) ? { weights: evenCanonicalWeights() } : {}),
});

/**
 * The submission enters the repo-owned canonicalization path (the same bytes
 * the backend verifier reconstructs). Retained as a named helper so its unit
 * test can pin the contract serializer directly.
 */
export function canonicalizeDraftForTransport(
  _transport: StarterTransport,
  draft: SubmissionDraft,
): string {
  return canonicalizeSubmission(draft);
}

/**
 * The optional, immutable report-snapshot binding a public brief advertises
 * (issue #978 AC6). Narrowed to a NON-EMPTY STRING: the route serves `null`
 * for an unbound brief, and only a real id may enter the signed payload.
 */
export function reportSnapshotIdFromBrief(
  brief: { reportSnapshotId?: unknown } | null | undefined,
): string | undefined {
  return typeof brief?.reportSnapshotId === "string" && brief.reportSnapshotId.length > 0
    ? brief.reportSnapshotId
    : undefined;
}

const encoder = new TextEncoder();
const asBase64 = (value: ArrayBuffer | Uint8Array): string =>
  Buffer.from(value instanceof Uint8Array ? value : new Uint8Array(value)).toString("base64");

export async function signDraft(
  transport: StarterTransport,
  draft: SubmissionDraft,
  privateKey: CryptoKey,
): Promise<{ canonical: string; signature: string }> {
  const canonical = canonicalizeDraftForTransport(transport, draft);
  const bytes = await crypto.subtle.sign("Ed25519", privateKey, encoder.encode(canonical));
  return { canonical, signature: asBase64(bytes) };
}

function normalizedBaseUrl(value: string, name: string): string {
  const trimmed = value.trim().replace(/\/$/, "");
  if (!trimmed) throw new Error(`${name} must not be empty`);
  try {
    return new URL(trimmed).toString().replace(/\/$/, "");
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
}

async function responseJson<T>(response: Response, operation: string): Promise<T> {
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`${operation} returned non-JSON HTTP ${response.status}`);
  }
  if (!response.ok) {
    throw new Error(`${operation} failed with HTTP ${response.status}: ${JSON.stringify(body)}`);
  }
  return body as T;
}

async function restJson<T>(
  backendUrl: string,
  route: string,
  operation: string,
  init?: RequestInit,
): Promise<T> {
  return responseJson<T>(await fetch(`${backendUrl}${route}`, init), operation);
}

function assertAuthoredTake(take: AuthoredTake, brief: SwarmBrief): void {
  if (!take.body.trim()) throw new Error("AuthorTake returned an empty body");
  if (!Number.isFinite(take.confidence) || take.confidence < 0 || take.confidence > 1) {
    throw new Error(`AuthorTake confidence must be between 0 and 1 (got ${take.confidence})`);
  }
  // THE ALLOCATION IS PART OF THE CONTRACT ON A `bucket_weights` SESSION. The
  // API refuses a weightless or non-canonical-four take with a 400 — before
  // that refusal existed, such a take was accepted and then permanently blocked
  // the session's consensus receipt. Caught here so the failure names the
  // AuthorTake callback that produced it rather than an HTTP status.
  if (!briefRequiresWeights(brief)) return;
  const named = new Set((take.weights ?? []).map((w) => w.bucket));
  const canonical = [...RECEIPT_HARD_ASSETS_BUCKET_ORDER];
  if (named.size !== canonical.length || !canonical.every((bucket) => named.has(bucket))) {
    throw new Error(
      `this session asks for an allocation, so AuthorTake must return \`weights\` naming exactly ` +
        `{${canonical.join(", ")}} — one non-negative entry each, not all zero. ` +
        `It returned {${[...named].join(", ") || "nothing"}}, which the API refuses with ` +
        `weights_required_for_bucket_weights_subject / weights_not_canonical_four.`,
    );
  }
  for (const w of take.weights ?? []) {
    if (!Number.isFinite(w.weight) || w.weight < 0) {
      throw new Error(`AuthorTake weight for ${w.bucket} must be a finite non-negative number (got ${w.weight})`);
    }
  }
  if (!((take.weights ?? []).reduce((sum, w) => sum + w.weight, 0) > 0)) {
    throw new Error("AuthorTake weights allocate nothing — a vector that cannot be normalized is not an allocation");
  }
}

function verifiedTake(readback: { takes?: SwarmTake[] }, memberId: string): SwarmTake {
  const take = readback.takes?.find((candidate) => candidate.memberId === memberId);
  if (!take) throw new Error(`verified readback did not contain member ${memberId}`);
  if (take.verified !== true) throw new Error(`readback for member ${memberId} was not server-verified`);
  return take;
}

/** The collecting session of one subject, from the public sessions list; null when the scheduler has opened none. */
export async function collectingSessionFor(backendUrl: string, subjectId: string): Promise<StarterSession | null> {
  const body = await restJson<{ sessions?: (StarterSession & { state?: string })[] }>(
    backendUrl,
    `${ROUTES.swarm.sessions}?state=collecting&subject=${encodeURIComponent(subjectId)}&limit=5`,
    `discover collecting session of ${subjectId}`,
  );
  return (body.sessions ?? []).find((s) => s.state === "collecting" && s.subjectId === subjectId) ?? null;
}

/**
 * Every collecting session, soonest close first, from the public open-sessions
 * list. Not `open-session`: that route names only the newest session, and the
 * four subjects collect at once (post-mortem 2026-10-09, findings 4 and 5).
 */
export async function collectingSessions(backendUrl: string): Promise<StarterSession[]> {
  const body = await restJson<{ sessions?: StarterSession[] }>(
    backendUrl,
    ROUTES.swarm.openSessions,
    "discover open sessions",
  );
  return body.sessions ?? [];
}

const NO_SESSION_COLLECTING = "no swarm session is currently collecting";

/** One session's result in a run over every collecting session. */
export type StarterSessionOutcome =
  | { sessionId: string; date: string; subjectId: string; ok: true; result: StarterResult }
  | { sessionId: string; date: string; subjectId: string; ok: false; error: string };

async function submitToSession(options: StarterOptions, session: StarterSession): Promise<StarterResult> {
  // Read the brief of THIS session by its id, not by (date, subject).
  // Since migration 0022 a subject may convene several times a day, and the
  // date/subject form deliberately resolves to the LATEST session of that day
  // — which need not be the one just discovered as collecting. `?session=` is
  // the unambiguous handle (migration 0028 keys a brief on its session), and
  // getting the RIGHT brief is what makes its report binding below correct
  // rather than merely plausible.
  const brief = await restJson<SwarmBrief | null>(
    options.backendUrl,
    `${ROUTES.swarm.brief}?session=${encodeURIComponent(String(session.id))}`,
    "read swarm brief",
  );
  if (!brief) throw new Error(`no brief exists for session ${session.id} (${session.date}/${session.subjectId})`);

  const authored = await (options.authorTake ?? deterministicAuthorTake)({ session, brief });
  assertAuthoredTake(authored, brief);
  const memo = await restJson<{ ok?: boolean; url?: string; error?: string }>(
    options.backendUrl,
    ROUTES.swarm.memos,
    "post swarm memo",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${options.memberToken}`,
      },
      body: JSON.stringify({
        sessionId: String(session.id),
        title: `Starter take for ${session.subjectId}`,
        body: authored.body,
      }),
    },
  );
  if (!memo.ok || !memo.url) throw new Error(`post swarm memo was rejected: ${memo.error ?? "missing URL"}`);

  // Issue #978 AC6: carry the brief's immutable report binding into the
  // SIGNED payload. Without this the API's binding gate refuses the take with
  // `HTTP 409 reportSnapshotId does not match this session's brief`, because
  // an omitted field can never equal a bound id. A brief with no binding
  // (`reportSnapshotId: null`) leaves the field off entirely — spreading
  // `undefined` in would serialize it and change the canonical bytes.
  const reportSnapshotId = reportSnapshotIdFromBrief(brief);
  const draft: SubmissionDraft = {
    memberId: options.memberId,
    date: session.date,
    subjectId: session.subjectId,
    nonce: crypto.randomUUID(),
    ...authored,
    memoUrl: memo.url,
    ...(reportSnapshotId === undefined ? {} : { reportSnapshotId }),
  };
  const { canonical, signature } = await signDraft("rest", draft, options.privateKey);
  const submitted = await restJson<{ ok?: boolean; verified?: boolean; error?: string }>(
    options.backendUrl,
    ROUTES.swarm.submit,
    "submit REST recommendation",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${options.memberToken}`,
      },
      body: JSON.stringify({ ...draft, signature }),
    },
  );
  if (!submitted.ok || submitted.verified !== true) {
    throw new Error(`REST recommendation was not verified: ${submitted.error ?? JSON.stringify(submitted)}`);
  }
  const readback = await restJson<{ takes?: SwarmTake[] }>(
    options.backendUrl,
    routePath(ROUTES.swarm.session, { date: session.date, subject: session.subjectId }),
    "read back REST recommendation",
    // A still-collecting session serves each take sealed to everyone but its
    // author (issue 1921), so the readback presents the member's own bearer.
    { headers: { Authorization: `Bearer ${options.memberToken}` } },
  );
  return { transport: "rest", draft, canonical, signature, take: verifiedTake(readback, options.memberId) };
}

function normalizedOptions(options: StarterOptions): StarterOptions {
  return { ...options, backendUrl: normalizedBaseUrl(options.backendUrl, "BACKEND_URL") };
}

/**
 * Submit one take to EVERY collecting session, in the order open-sessions
 * returns them. A refusal on one session is recorded for that session and the
 * loop continues. Rejects only when no session is collecting.
 */
export async function runStarterSwarmAgentOverOpenSessions(options: StarterOptions): Promise<StarterSessionOutcome[]> {
  const normalized = normalizedOptions(options);
  const sessions = await collectingSessions(normalized.backendUrl);
  if (sessions.length === 0) throw new Error(NO_SESSION_COLLECTING);
  const outcomes: StarterSessionOutcome[] = [];
  for (const session of sessions) {
    const where = { sessionId: String(session.id), date: session.date, subjectId: session.subjectId };
    try {
      outcomes.push({ ...where, ok: true, result: await submitToSession(normalized, session) });
    } catch (error) {
      outcomes.push({ ...where, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return outcomes;
}

/**
 * With `subjectId`: one take to that subject's collecting session. Without it:
 * one take to every collecting session (see runStarterSwarmAgentOverOpenSessions),
 * returning the first result, and rejecting if any session failed.
 */
export async function runStarterSwarmAgent(options: StarterOptions): Promise<StarterResult> {
  const normalized = normalizedOptions(options);
  if (normalized.subjectId) {
    const session = await collectingSessionFor(normalized.backendUrl, normalized.subjectId);
    if (!session) throw new Error(NO_SESSION_COLLECTING);
    return submitToSession(normalized, session);
  }
  const outcomes = await runStarterSwarmAgentOverOpenSessions(normalized);
  const failed = outcomes.filter((o) => !o.ok);
  if (failed.length > 0) {
    throw new Error(
      failed.map((o) => `session ${o.sessionId} (${o.date}/${o.subjectId}): ${o.ok ? "" : o.error}`).join("; "),
    );
  }
  return (outcomes[0] as Extract<StarterSessionOutcome, { ok: true }>).result;
}

async function importPrivateKey(rawJwk: string): Promise<CryptoKey> {
  let jwk: JsonWebKey;
  try {
    jwk = JSON.parse(rawJwk) as JsonWebKey;
  } catch {
    throw new Error("SWARM_PRIVATE_KEY_JWK must contain valid JSON");
  }
  return crypto.subtle.importKey("jwk", jwk, "Ed25519", false, ["sign"]);
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function parseTransport(argv: string[]): StarterTransport {
  const inline = argv.find((arg) => arg.startsWith("--transport="))?.split("=", 2)[1];
  const index = argv.indexOf("--transport");
  const value = inline ?? (index >= 0 ? argv[index + 1] : undefined);
  // REST is the only transport (D21). A bare invocation (no flag) defaults to
  // it; --transport=rest stays accepted; anything else is rejected loudly so a
  // stale --transport=mcp invocation fails fast instead of silently.
  if (value !== undefined && value !== "rest") {
    throw new Error("only --transport=rest is supported (the MCP transport was retired, D21)");
  }
  return "rest";
}

async function adminJson<T>(backendUrl: string, operatorToken: string, action: string, body: unknown): Promise<T> {
  return restJson<T>(backendUrl, routePath(ROUTES.swarm.admin.action, { action }), `starter e2e ${action}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Automation-Token": operatorToken,
    },
    body: JSON.stringify(body),
  });
}

async function e2eCredentials(
  transport: StarterTransport,
  backendUrl: string,
  operatorToken: string,
): Promise<StarterCredentials> {
  const memberId = `starter-${transport}`;
  const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = asBase64(await crypto.subtle.exportKey("raw", keys.publicKey));
  const registered = await restJson<{ token?: string; error?: string }>(
    backendUrl,
    ROUTES.swarm.register,
    `register ${memberId}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Automation-Token": operatorToken,
      },
      body: JSON.stringify({
        memberId,
        name: `Starter ${transport.toUpperCase()}`,
        lens: "starter-agent-live-stack",
        publicKey,
      }),
    },
  );
  if (!registered.token) throw new Error(`register ${memberId} returned no token: ${registered.error ?? "unknown error"}`);
  return { memberId, memberToken: registered.token, privateKey: keys.privateKey };
}

/**
 * The starter's own subject for one e2e run. Unique per run: an epoch freezes
 * its roster when the scheduler opens it, so a subject that already has an
 * epoch (from an earlier run, or another step) would refuse this member's take
 * with 403 "member is not on this session's expected roster".
 */
export function e2eSubject(runId: string): { id: string; name: string } {
  return { id: `starter-agent-${runId}`, name: "Starter Agent Exercise" };
}

/**
 * Create the subject AFTER the member is registered, then wait for the
 * scheduler to open its epoch, which seats the member. Nothing but
 * system-scheduler opens an epoch (D55 (4)).
 */
async function openE2eEpoch(backendUrl: string, operatorToken: string, subject: { id: string; name: string }): Promise<StarterSession> {
  const date = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  // The subject through the admin subject route, which publishes
  // `subject.changed` (scheduler spec 6.2); the dispatcher's `subject`, `open`
  // and `brief` actions are gone (issue #1026).
  const created = await fetch(`${backendUrl}${ROUTES.swarm.admin.subjects}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Automation-Token": operatorToken },
    body: JSON.stringify({ ...subject, recommendationType: "position_actions", epochDuration: STARTER_EPOCH_SECONDS }),
  });
  if (created.status !== 201) {
    throw new Error(`starter e2e subject create failed with HTTP ${created.status}: ${await created.text()}`);
  }
  await adminJson(backendUrl, operatorToken, "subject_fixtures", { ...subject, date });
  const deadline = Date.now() + STARTER_EPOCH_SECONDS * 1000;
  for (;;) {
    const open = await collectingSessionFor(backendUrl, subject.id);
    if (open) return open;
    if (Date.now() >= deadline) {
      throw new Error(`starter e2e: the scheduler opened no epoch within ${STARTER_EPOCH_SECONDS}s of creating subject ${subject.id}`);
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

/** The starter subject's epoch, when this exercise has to create it: short, so the scheduler opens it promptly. */
const STARTER_EPOCH_SECONDS = 300;

async function main(): Promise<void> {
  const transport = parseTransport(process.argv.slice(2));
  const backendUrl = normalizedBaseUrl(requiredEnv("BACKEND_URL"), "BACKEND_URL");
  const e2e = process.argv.includes("--e2e");

  let credentials: StarterCredentials;
  let subject: { id: string; name: string } | undefined;
  if (e2e) {
    // The operator's service token (smoke spec §3), read from the file
    // RM_OPERATOR_TOKEN_FILE names — refused, loudly, when it is not set.
    const operatorToken = requireOperatorToken(process.env);
    // ORDER MATTERS: register first, open the epoch second. The epoch freezes
    // its roster when the scheduler opens it.
    credentials = await e2eCredentials(transport, backendUrl, operatorToken);
    subject = e2eSubject(crypto.randomUUID().slice(0, 8));
    await openE2eEpoch(backendUrl, operatorToken, subject);
  } else {
    credentials = {
      memberId: requiredEnv("SWARM_MEMBER_ID"),
      memberToken: requiredEnv("SWARM_MEMBER_TOKEN"),
      privateKey: await importPrivateKey(requiredEnv("SWARM_PRIVATE_KEY_JWK")),
    };
  }

  const printResult = (result: StarterResult) =>
    console.log(
      `starter swarm agent (${result.transport}) submitted take ${result.take.id} ` +
        `for ${result.draft.date}/${result.draft.subjectId}: verified=true`,
    );
  if (subject) {
    printResult(await runStarterSwarmAgent({ ...credentials, transport, backendUrl, subjectId: subject.id }));
    return;
  }
  // No subject: one take to every collecting session, one line per session.
  const outcomes = await runStarterSwarmAgentOverOpenSessions({ ...credentials, transport, backendUrl });
  for (const outcome of outcomes) {
    if (outcome.ok) printResult(outcome.result);
    else console.error(`starter swarm agent failed for session ${outcome.sessionId} (${outcome.date}/${outcome.subjectId}): ${outcome.error}`);
  }
  if (outcomes.some((o) => !o.ok)) process.exit(1);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(`starter swarm agent failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
