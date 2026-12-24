// The PER-TAKE one-shot runner (smoke-production-spec.md §6.2, issue #1026
// W3.2). The types and the idempotency argument below are the design; the
// bodies implement it.
//
// ── A TAKE IS A PROCESS, NOT A CONTAINER ────────────────────────────────────
// Say it plainly because the predecessor got it wrong. Issue #1014 ran each
// judge in a short-lived CONTAINER started through an `agent-launcher` service
// that mounted `/var/run/docker.sock`. The spec forbids the socket anywhere
// (§6.2). A standing participant container cannot start containers, and does
// not need to: the isolation a take needs is a fresh working directory, a
// wall-clock timeout, and a process group that can be killed as one. All three
// are available to an ordinary child process, and none of them requires root
// on the host.
//
// ── WHY FRESH PER TAKE ──────────────────────────────────────────────────────
// A model-authoring run writes into its working directory — transcripts,
// caches, scratch files. Reusing one directory across takes lets one session's
// residue reach the next session's authoring call, which is both a correctness
// problem (a take influenced by a prior subject) and an unbounded disk growth
// problem in a container that is supposed to run for weeks. A fresh directory
// per take, removed once the take is settled, makes both impossible by
// construction rather than by a cleanup routine somebody has to remember.
//
// ── WHY A PROCESS GROUP ─────────────────────────────────────────────────────
// The authoring CLI spawns children. Killing the direct child on timeout
// leaves its grandchildren holding the workspace and the model credential. The
// one-shot therefore runs in its own process group and the timeout kills the
// GROUP. Without that, a hung take leaks a process per occurrence into a
// container that never restarts, until the container runs out of memory hours
// later and the restart looks unrelated to the take that caused it.
//
// ── A RETRY IS IDENTIFIED BY ITS SIGNED NONCE (§6.2, D51, D52) ──────────────
// A take's identity is its signed `nonce`. The rules, in the spec's order:
//
//   1. The participant writes its SIGNED submission — the exact request bytes,
//      nonce included — into its workspace BEFORE sending it.
//   2. A crash-restart RESENDS those bytes. It never authors the take again
//      and never mints a new nonce for it.
//   3. The server answers a nonce it has already recorded for this member and
//      session with the EXISTING record (`alreadySubmitted: true`), and the
//      participant treats that as success.
//   4. A NEW nonce is an intentional amendment, allowed while the window is
//      open: its own signed row, marked final, unsetting the member's previous
//      one (D51). A partial unique index on `(session, member) WHERE final`
//      makes two final takes impossible.
//
// What that closes:
//
//   - CRASH AFTER SUBMIT. The container dies between the server committing the
//     submission and the participant learning that it did. The workspace
//     still holds the signed bytes, so the restarted container resends them;
//     the server returns the row it already has. ONE row.
//   - OLD/NEW CONTAINER OVERLAP DURING A ROSTER CHANGE. Both may author, each
//     with its own nonce. That is an amendment, never a second FINAL take.
//
// So the workspace is disposed only when the take is SETTLED: the server
// confirmed it (`submitted` or `alreadySubmitted: true`), refused it with a
// VERDICT on the bytes (400/403/404/409/410/422 — resending the same bytes
// would be refused the same way), or it never produced a signed submission at
// all (a timeout, a crash, a draft that did not parse). A transport failure, a
// 5xx, or a 4xx that is not a verdict (401 during a token rotation, 408, 429)
// after the bytes were written leaves the workspace in place, and the loop
// resends it.
//
// ── GOVERNING SPEC SECTIONS ─────────────────────────────────────────────────
// §6.2 (one-shot per take, fresh workspace, timeout, process-group cleanup,
// idempotent submission, one take in flight), §10 W3 ("Participant crash after
// submit: one take"; "Roster change with overlapping containers: one take"),
// D51 (amendments, newest final), D52 (a retry is identified by its nonce).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { ROUTES } from "@robotmoney/contract";
import type { ParticipantConfig, PendingWork } from "./main.ts";
import { egressRunProxyUrl, readFetchLog } from "./egress-proxy.ts";
import { LOST_SLOT, timeLeftFor, MIN_RUN_MS, takeSlot, type Slot } from "./harness-slot.ts";
import { cutWords } from "./harness-failure.ts";
import { assertPublishable, loggable, publishedText } from "./model-key.ts";
import { DEFAULT_PUBLIC_ORIGINS, runFinalGate, type GateContext, type GateResult } from "./final-gate.ts";
import { ownTake } from "./take-fields.ts";
import { SECTION_PROBLEMS_FIELD } from "./take-sections.ts";
import { assertRunCannotWrite, refreshArchive } from "./archive-refresh.ts";
import { assertPrivateWorkspace, endRunUser, handOverWorkspace, reclaimWorkspace, spawnIdentity, type RunAs } from "./run-as.ts";

/**
 * The environment name the one-shot's argv is injected under (spec §6.2: a
 * container inherits nothing). `readParticipantConfig` reads it into
 * `ParticipantConfig.takeCommand`; an agent entry without one refuses at boot
 * rather than guessing a binary to run as the member.
 */
export const TAKE_COMMAND_ENV = "RM_TAKE_COMMAND";

/**
 * The environment name this participant's OWN model key is injected under,
 * from the `modelKey` field of its D52 credential-file entry. The container
 * reads it into `ParticipantConfig.modelKey` and forwards it, under the SAME
 * name, to the one-shot that authors a take — and to nothing else. The name
 * carries `KEY`, so `redact` keeps the value out of captured output.
 *
 * The name says INFERENCE, not MODEL, on purpose: this is a credential, not a
 * model selector, and every env name containing MODEL is reserved for the one
 * selection signal (scripts/tests/unit/model-selection-single-signal.test.ts).
 */
export const INFERENCE_KEY_ENV = "RM_INFERENCE_KEY";

/**
 * Where an agent's one-shot sends its model call, and the model it asks for as
 * that endpoint spells it (no `opencode/` prefix). Neither is a secret and
 * neither is a selection: the boot resolved the model once, from the single
 * selection signal, and hands every participant the result. Forwarded to the
 * one-shot beside the key, under the same names.
 */
export const INFERENCE_URL_ENV = "RM_INFERENCE_URL";
export const INFERENCE_WIRE_ID_ENV = "RM_INFERENCE_WIRE_ID";

/** The single stdout tag the one-shot prints its authored draft on. */
export const TAKE_DRAFT_TAG = "RM_TAKE_DRAFT";

/**
 * The stdout tag a one-shot prints its run's spend on (issue 1913): `{ model,
 * inputTokens, outputTokens, totalTokens, costUsd?, toolCalls }`. The agent
 * harness reports it for every run; today's one-shot reports its model call's.
 */
export const TAKE_USAGE_TAG = "RM_TAKE_USAGE";

/**
 * The file, inside a take's workspace, that holds its signed submission. It is
 * written BEFORE the submission is sent, and its presence is what makes a
 * workspace a pending submission rather than residue.
 */
export const SIGNED_SUBMISSION_FILE = "signed-submission.json";

/** Output is a label, not a payload: enough to read, bounded against a flood. */
const OUTPUT_MAX = 64 * 1024;

/** `mkdtemp` appends exactly six characters to its prefix. */
const MKDTEMP_SUFFIX_LENGTH = 6;

/**
 * A take's working directory. `dispose()` removes it and everything in it; the
 * runner calls it once the take is settled (see the header).
 */
export interface TakeWorkspace {
  /** Absolute path, unique to this (session, member) attempt. */
  path: string;
  dispose(): void;
}

/** The workspace directory-name prefix for one (session, member). */
function workspacePrefix(sessionId: string, memberId: string): string {
  return `take-${sessionId}-${memberId}-`;
}

/**
 * Whether a directory name is a workspace of EXACTLY this (session, member).
 * The length check keeps member `m-a` from claiming member `m-a-b`'s workspace.
 */
function isWorkspaceOf(dirName: string, sessionId: string, memberId: string): boolean {
  const prefix = workspacePrefix(sessionId, memberId);
  return dirName.startsWith(prefix) && dirName.length === prefix.length + MKDTEMP_SUFFIX_LENGTH;
}

function workspaceAt(path: string): TakeWorkspace {
  return {
    path,
    dispose(): void {
      rmSync(path, { recursive: true, force: true });
    },
  };
}

/**
 * Create the fresh per-take workspace.
 *
 * Inputs: the root directory from the container configuration, and the session
 * and member the workspace belongs to (so a leaked directory can be traced to
 * the take that made it). Output: a `TakeWorkspace`.
 *
 * Refusals: an unwritable root throws — the container is misconfigured, and
 * authoring into an unknown directory is worse than failing the take.
 */
export function createTakeWorkspace(
  root: string,
  sessionId: string,
  memberId: string,
): TakeWorkspace {
  // An unwritable root throws: authoring into an unknown directory is worse
  // than failing the take, and the error names the root that was configured.
  mkdirSync(root, { recursive: true });
  // `mkdtemp` is what makes two attempts at the SAME (session, member) two
  // directories: a retry never inherits the previous attempt's residue.
  return workspaceAt(mkdtempSync(join(root, workspacePrefix(sessionId, memberId))));
}

/**
 * How the one-shot ended. `timeout` and `crashed` are distinct because they
 * call for different operator responses: a timeout means the take budget or
 * the model is too slow, a crash means the shim or its inputs are broken.
 */
export type OneShotStatus = "ok" | "timeout" | "crashed";

/** The result of running the one-shot process for a single take. */
export interface OneShotResult {
  status: OneShotStatus;
  exitCode: number | null;
  /** Bounded, redacted stdout — the model credential never appears in it. */
  stdout: string;
  /** Bounded, redacted stderr. */
  stderr: string;
  durationMs: number;
}

/**
 * Run the one-shot process for one take, in its own process group, under a
 * wall-clock timeout.
 *
 * Inputs: the workspace, the argv to run, the environment to inject (a child
 * inherits only what is passed), and the timeout in milliseconds. Output: a
 * `OneShotResult`.
 *
 * On timeout the whole process GROUP is killed — SIGTERM, then SIGKILL after a
 * grace period — and the status is `timeout`. Both pipes are drained
 * throughout: a child that fills a pipe buffer while nobody reads it blocks
 * forever and turns every timeout into the maximum timeout.
 *
 * Refusals: none; a failure is a returned status, not a throw, because the
 * caller must always reach its cleanup.
 */
/** Where this participant started (the image's /app): the root a relative script path in the take command means. */
const START_DIR = process.cwd();

/**
 * The one-shot's argv with a relative script path made absolute against the
 * participant's start directory. The one-shot runs with `cwd` set to the take's
 * FRESH WORKSPACE (§6.2), so `["bun", "run", "scripts/agent/participant/author-take.ts"]`
 * — the argv every rendered agent carries — resolved nothing there: on stage-2
 * (2026-10-05, b35459bd) all eight seats crashed every take with "Module not
 * found", filed nothing, and the twin looked like a swarm with nothing to say.
 * Only arguments that name an existing file under the start directory are
 * rewritten; the command itself and everything else pass through untouched.
 */
export function resolveOneShotArgv(argv: readonly string[], startDir: string, fileExists: (p: string) => boolean = existsSync): string[] {
  return argv.map((a, i) => (i > 0 && !isAbsolute(a) && fileExists(join(startDir, a)) ? join(startDir, a) : a));
}

export async function runOneShot(
  workspace: TakeWorkspace,
  argvAsGiven: readonly string[],
  env: Record<string, string>,
  timeoutMs: number,
  runAs?: RunAs,
  /** Aborted when the run loses its harness slot: the group is stopped at once, and killed 2 s later. */
  signal?: AbortSignal,
): Promise<OneShotResult> {
  const started = Date.now();
  const [command, ...args] = resolveOneShotArgv(argvAsGiven, START_DIR);
  if (!command) {
    return { status: "crashed", exitCode: null, stdout: "", stderr: "no command given", durationMs: 0 };
  }
  return new Promise<OneShotResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let status: OneShotStatus = "ok";
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(command, args, {
      cwd: workspace.path,
      // A child inherits ONLY what is passed: no ambient credential, no
      // DOCKER_HOST, nothing from the container's own environment.
      env,
      // Its OWN process group, so the timeout can kill the group rather than
      // leaving grandchildren holding the workspace and the model credential.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      // Its OWN uid (run-as.ts): a run as the participant's uid could read the
      // bearer and the signing key out of /proc/<participant>/environ.
      ...spawnIdentity(runAs),
    });

    // Both pipes are drained throughout: a child that fills a pipe buffer
    // while nobody reads it blocks forever.
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < OUTPUT_MAX) stdout += redact(chunk, env);
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < OUTPUT_MAX) stderr += redact(chunk, env);
    });

    const timer = setTimeout(() => {
      status = "timeout";
      killGroup(child.pid, "SIGTERM");
      // A grace period, then the group dies for certain.
      killTimer = setTimeout(() => {
        killGroup(child.pid, "SIGKILL");
        endRunUser(runAs);
      }, 2_000);
    }, timeoutMs);

    const lost = (): void => {
      status = "crashed";
      stderr += `\n${LOST_SLOT}`;
      // The harness stops its agent at once on SIGTERM and prints what the run spent; the daily cap counts it.
      killGroup(child.pid, "SIGTERM");
      killTimer = setTimeout(() => {
        killGroup(child.pid, "SIGKILL");
        endRunUser(runAs);
      }, 2_000);
    };
    if (signal?.aborted) lost();
    else signal?.addEventListener("abort", lost, { once: true });

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", lost);
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      // The group is killed on every exit path, not only on timeout: a child
      // that exits while a grandchild lives would leak one per take.
      killGroup(child.pid, "SIGKILL");
      resolve({ status, exitCode, stdout, stderr, durationMs: Date.now() - started });
    };

    child.on("error", (err: Error) => {
      // A failure is a returned STATUS, never a throw: the caller must always
      // reach its cleanup.
      stderr += err.message;
      if (status === "ok") status = "crashed";
      finish(null);
    });
    child.on("close", (code: number | null) => {
      if (status === "ok" && code !== 0) status = "crashed";
      finish(code);
    });
  });
}

/** Signal the whole process GROUP, tolerating a group that is already gone. */
function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already dead: nothing to clean up.
    }
  }
}

/** Keep an injected credential out of the captured output. */
function redact(text: string, env: Record<string, string>): string {
  let out = text;
  for (const [key, value] of Object.entries(env)) {
    if (!value || value.length < 8) continue;
    if (!/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|JWK|PROXY/i.test(key)) continue;
    out = out.split(value).join("[redacted]");
  }
  return out;
}

/**
 * The outcome of the submission call.
 *
 * - `submitted`         — the server recorded this nonce as a new row.
 * - `already_submitted` — the server already held this nonce for this member
 *                         and answered with that row: a retry, and SUCCESS.
 * - `refused`           — a definitive VERDICT on these bytes
 *                         (`REFUSAL_VERDICT_STATUSES`: a bad signature or
 *                         shape, a member not on the roster, a closed window),
 *                         carrying the reason. Resending the same bytes would
 *                         be refused the same way.
 * - `unconfirmed`       — the signed bytes are in the workspace but the server
 *                         has not settled them: a transport failure, a 5xx, or
 *                         a 4xx that is not a verdict on the bytes (401 during
 *                         a token rotation, 408, 429, …), or a 2xx this client
 *                         cannot read. They are resent as they are.
 */
export type SubmissionStatus = "submitted" | "already_submitted" | "refused" | "unconfirmed";

/**
 * The 4xx statuses that are a VERDICT on the submitted bytes, per the submit
 * handler (backend/src/swarm/domain.ts `submitRecommendation`): 400 malformed
 * or bad signature, 403 not this member / not on the roster / excused / judge
 * role, 404 no session for the subject, 409 window closed / date or snapshot
 * mismatch / nonce conflict, 410 gone, 422 unprocessable. Every OTHER 4xx
 * (401, 408, 425, 429, …) says nothing about the bytes, so the workspace is
 * kept and they are resent.
 */
export const REFUSAL_VERDICT_STATUSES: ReadonlySet<number> = new Set([400, 403, 404, 409, 410, 422]);

export interface SubmissionResult {
  status: SubmissionStatus;
  /** The server's record for this nonce — new or pre-existing. */
  takeId: string | null;
  /** True only when the server verified this submission's signature. */
  verified: boolean;
  /** Present for `refused`: the server's reason, bounded. */
  reason?: string;
}

/**
 * What the workspace holds between signing and confirmation: the exact bytes
 * of the submission request, and the coordinates that identify it. `bytes` is
 * sent verbatim on every attempt, so a retry is byte-identical to the first
 * send and carries the same nonce.
 */
export interface PersistedSubmission {
  sessionId: string;
  memberId: string;
  nonce: string;
  /** The submission request body, exactly as it is POSTed. */
  bytes: string;
}

/**
 * Write the signed submission into its workspace, durably, BEFORE it is sent.
 *
 * Written to a temporary name, flushed to disk, renamed, and the directory
 * flushed so the rename itself is durable: a crash leaves
 * either no file (the take was never sent, so re-authoring it is safe) or the
 * whole file (the take may have been sent, so it is resent), never half of one.
 */
export function persistSignedSubmission(workspace: TakeWorkspace, record: PersistedSubmission): void {
  const target = join(workspace.path, SIGNED_SUBMISSION_FILE);
  const temp = `${target}.tmp`;
  // A name the run left behind (a link to elsewhere, say) is removed, and the
  // temp file is created fresh: `wx` never follows a link or reuses a file.
  rmSync(temp, { force: true });
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(record));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, target);
  // The rename lives in the DIRECTORY: until the directory is flushed, a host
  // crash or power loss can lose it after the POST went out, and the restart
  // would re-author with a new nonce. Flush it before anything is sent.
  const dirFd = openSync(workspace.path, "r");
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

/** The persisted submission in a workspace, or `null` when there is none. */
function readPersistedSubmission(workspacePath: string): PersistedSubmission | null {
  const file = join(workspacePath, SIGNED_SUBMISSION_FILE);
  if (!existsSync(file)) return null;
  try {
    // Only a regular file this participant wrote is a submission it can vouch
    // for: a link, or a file a run left behind as its own uid, is not.
    const st = lstatSync(file);
    const self = process.getuid?.();
    if (!st.isFile() || (self !== undefined && st.uid !== self)) return null;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PersistedSubmission>;
    if (
      typeof parsed.sessionId === "string"
      && typeof parsed.memberId === "string"
      && typeof parsed.nonce === "string"
      && typeof parsed.bytes === "string"
      && parsed.bytes !== ""
    ) {
      return parsed as PersistedSubmission;
    }
  } catch {
    // Unreadable: the rename makes a torn file impossible, so this was not
    // written by the runner and is not a submission it can vouch for.
  }
  return null;
}

/**
 * Every workspace under `root` holding a signed, unconfirmed submission for
 * `memberId`, optionally narrowed to one session.
 */
export function findPersistedSubmissions(
  root: string,
  memberId: string,
  sessionId?: string,
): { workspace: TakeWorkspace; record: PersistedSubmission }[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const found: { workspace: TakeWorkspace; record: PersistedSubmission }[] = [];
  for (const name of names.sort()) {
    const path = join(root, name);
    const record = readPersistedSubmission(path);
    if (!record || record.memberId !== memberId) continue;
    if (sessionId !== undefined && record.sessionId !== sessionId) continue;
    if (!isWorkspaceOf(name, record.sessionId, record.memberId)) continue;
    found.push({ workspace: workspaceAt(path), record });
  }
  return found;
}

/**
 * Submit the authored take: mint its nonce, sign the canonical bytes the API
 * returns, PERSIST the signed request into the workspace, then send it.
 *
 * Inputs: the participant configuration (for the bearer and the key), the work
 * coordinates, the authored draft, and the take's workspace. Output: a
 * `SubmissionResult`.
 *
 * The nonce is the draft's own when it carries one, and a fresh UUID when it
 * does not. It is minted ONCE, here, before signing: every later attempt at
 * this take resends the persisted bytes and so carries the same nonce.
 *
 * The canonical bytes are FETCHED from the signing-payload endpoint and signed
 * exactly as returned — never reconstructed locally. A locally reconstructed
 * payload that drifts by a byte produces a valid signature over the wrong
 * message.
 *
 * Refusals: `refused` when the signing-payload endpoint returns no canonical
 * bytes (nothing was persisted or sent, so the next poll may author again). A
 * key this container cannot import THROWS before anything is written. After
 * the bytes are persisted, see `sendSignedSubmission`.
 *
 * Gates (spec §10 W3): "Participant crash after submit: one take"; "Roster
 * change with overlapping containers: one take."
 */
export async function submitTake(
  config: ParticipantConfig,
  work: PendingWork,
  draft: Record<string, unknown>,
  workspace: TakeWorkspace,
  usage?: TakeUsageRecord,
): Promise<SubmissionResult> {
  const nonce = typeof draft.nonce === "string" && draft.nonce.trim() !== "" ? draft.nonce : randomUUID();
  const unsigned = { ...draft, nonce };
  // FETCHED, never reconstructed: a locally rebuilt payload that drifts by a
  // byte produces a valid signature over the wrong message. A transport error
  // here throws before anything is persisted, so the next poll authors again.
  const payloadRes = await fetch(`${config.apiUrl}${ROUTES.swarm.signingPayload}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
    body: JSON.stringify(unsigned),
  });
  const payloadBody = (await readJson(payloadRes)) as { canonical?: unknown } | null;
  const canonical = typeof payloadBody?.canonical === "string" ? payloadBody.canonical : "";
  if (!payloadRes.ok || canonical === "") {
    return {
      status: "refused",
      takeId: null,
      verified: false,
      reason: `${ROUTES.swarm.signingPayload} returned HTTP ${payloadRes.status} without canonical bytes`,
    };
  }

  const signature = await signCanonical(canonical, config);
  // The usage record rides beside the signed take, outside the signed bytes
  // (issue 1913, as a judgement's spend does, D55): the signing payload above
  // never saw it.
  const bytes = JSON.stringify({ ...unsigned, signature, ...(usage === undefined ? {} : { usage }) });
  // ON DISK BEFORE ON THE WIRE (D52): from here on this take is resent, never
  // re-authored, until the server settles it.
  persistSignedSubmission(workspace, { sessionId: work.sessionId, memberId: config.memberId, nonce, bytes });
  return sendSignedSubmission(config, bytes);
}

/**
 * POST a signed submission's exact bytes and read the server's answer.
 *
 * Input: the configuration and the persisted request body. Output: a
 * `SubmissionResult` — `submitted`, `already_submitted` (the server holds this
 * nonce already and returns that row: SUCCESS, with no retry and no second
 * authoring), `refused` for a verdict status (`REFUSAL_VERDICT_STATUSES`),
 * which is exactly what a superseded spoof-keys generation produces (spec
 * §6.4), or `unconfirmed` for a 4xx that is not a verdict on the bytes (a 401
 * during a token rotation, a 408, a 429) and for a 2xx this client cannot
 * read. `unconfirmed` keeps the workspace, and the bytes are resent.
 *
 * The existing record is the authority, not the wire status: a body carrying
 * `alreadySubmitted: true` is success whatever the status code.
 *
 * Refusals: a transport error or a 5xx THROWS. The bytes stay in the workspace
 * and are resent as they are, so the outcome is bounded to one row per nonce.
 */
export async function sendSignedSubmission(
  config: ParticipantConfig,
  bytes: string,
): Promise<SubmissionResult> {
  const submitRes = await fetch(`${config.apiUrl}${ROUTES.swarm.submit}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
    body: bytes,
  });
  const body = (await readJson(submitRes)) as
    | { ok?: unknown; alreadySubmitted?: unknown; recommendationId?: unknown; verified?: unknown; error?: unknown }
    | null;
  const takeId = typeof body?.recommendationId === "string" ? body.recommendationId : null;

  // The EXISTING record is the authority, not the wire status: a crash after
  // submit lands here and is SUCCESS.
  if (body?.alreadySubmitted === true) {
    return { status: "already_submitted", takeId, verified: body.verified === true };
  }
  if (submitRes.ok && body?.ok === true) {
    return { status: "submitted", takeId, verified: body.verified === true };
  }
  if (submitRes.status >= 500) {
    // The server did not answer the question. The bytes are resent.
    throw new Error(`${ROUTES.swarm.submit} answered HTTP ${submitRes.status}; the signed submission is resent as it is`);
  }
  const reason = typeof body?.error === "string" ? body.error.slice(0, 400) : `HTTP ${submitRes.status}`;
  if (!REFUSAL_VERDICT_STATUSES.has(submitRes.status)) {
    // Not a verdict on these bytes (a token rotation, a rate limit, a timeout,
    // a 2xx this client cannot read): deleting them would force a re-author
    // with a new nonce, which D52 forbids. Keep them and resend.
    return {
      status: "unconfirmed",
      takeId,
      verified: false,
      reason: `HTTP ${submitRes.status} is not a verdict on the signed submission; it is resent as it is: ${reason}`,
    };
  }
  return { status: "refused", takeId, verified: false, reason };
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Sign the canonical bytes with THIS participant's own key, or THROW.
 *
 * A KEY THIS CONTAINER CANNOT IMPORT IS A REFUSAL, NOT AN EMPTY SIGNATURE.
 *
 * An earlier version of this function returned `""` on an unusable key and let
 * the submission go out unsigned, on the reasoning that the server's
 * verification would refuse it anyway. That reasoning is wrong in the same way
 * the judge's removed fallback was wrong. Nothing bad reached the database
 * either way — but the participant reported the take as `submitted`, which
 * claims an authorship it could not produce. `a42d6c5a` settled this one layer
 * up ("a judgement is a model's opinion or it does not exist"); the same rule
 * holds here: A TAKE IS SIGNED BY ITS MEMBER, OR IT DOES NOT EXIST.
 *
 * So an unusable key fails the attempt BEFORE the POST, with a reason naming
 * the key rather than a server-side signature complaint the operator would have
 * to work backwards from. The distinct case this must not be confused with is a
 * key that imports fine and simply is not the member's current one — a
 * superseded --spoof-keys generation (spec §6.4). That one DOES go out, the
 * server refuses it, and `refused` is the honest outcome, because the
 * participant really did sign what it sent.
 */
async function signCanonical(canonical: string, config: ParticipantConfig): Promise<string> {
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "jwk",
      config.identity.privateJwk as JsonWebKey,
      { name: "Ed25519" },
      false,
      ["sign"],
    );
  } catch (err) {
    throw new Error(
      `participant ${config.kind} "${config.name}" cannot import its own signing key from credential.json — ` +
        `a take is signed by its member or it is not submitted at all: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(canonical));
  return Buffer.from(new Uint8Array(signature)).toString("base64");
}

/** What one take attempt reports back to the poll loop. */
export interface TakeOutcome {
  sessionId: string;
  memberId: string;
  /** How the one-shot ended, or `null` when none ran (a persisted take was resent). */
  oneShot: OneShotStatus | null;
  submission: SubmissionStatus | null;
  /** The nonce the submission carried, once one was signed. */
  nonce?: string;
  durationMs: number;
  /** Bounded operator-facing reason when the take did not submit. */
  reason?: string;
  /** The runner refused the draft or its sections (issue 1974): the seat is absent for this session and starts no other take. */
  final?: true;
  /** What the run reported it spent (issue 1913): the spend cap counts it whether or not a take was filed. */
  usage?: TakeUsageRecord;
}

/**
 * The unsigned usage record a take carries (issue 1913; house swarm seats spec
 * §15): the model the run used, its tokens and tool calls, the wall time, the
 * persona version and the URLs the egress proxy logged for the run. The tools
 * feature fills `optimizer`, `recheck` and `gate`.
 */
export interface TakeUsageRecord {
  model?: string;
  /** Issue 1914: the optimizer the take ran and the parameters it ran with (not signed). */
  optimizer?: { key: string; params: Record<string, number> };
  /** Issue 1914: the regime recheck result the take states (`profile.recheck`). */
  recheck?: Record<string, unknown>;
  /** Issue 1914: the final gate's result and whether it refused once first. */
  gate?: { result: string; retry: boolean };
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  wallMs?: number;
  toolCalls?: number;
  personaVersion?: number;
  fetchLog?: string[];
  refusals?: string[];
}

/** The run's spend off the one-shot's LAST `RM_TAKE_USAGE` line; a torn or absent line is none. */
export function parseUsageLine(stdout: string): TakeUsageRecord | null {
  let found: TakeUsageRecord | null = null;
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith(`${TAKE_USAGE_TAG} `)) continue;
    try {
      const parsed = JSON.parse(line.slice(TAKE_USAGE_TAG.length + 1)) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const out: TakeUsageRecord = {};
      if (typeof parsed.model === "string" && parsed.model.trim() !== "") out.model = parsed.model.trim();
      for (const k of ["inputTokens", "outputTokens", "totalTokens", "toolCalls"] as const) {
        const v = parsed[k];
        if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) out[k] = v;
      }
      if (typeof parsed.costUsd === "number" && Number.isFinite(parsed.costUsd) && parsed.costUsd >= 0) out.costUsd = parsed.costUsd;
      if (out.totalTokens === undefined && (out.inputTokens !== undefined || out.outputTokens !== undefined)) {
        out.totalTokens = (out.inputTokens ?? 0) + (out.outputTokens ?? 0);
      }
      found = out;
    } catch {
      // Half a line reports nothing.
    }
  }
  return found;
}

/**
 * Post the take's body as this member's memo, with the participant's own
 * bearer, and return its url. The one-shot holds no bearer (issue 1913), so the
 * long-running participant posts it, before it signs: production posts the
 * memo before it submits, and a memo that cannot be posted fails the take.
 */
export async function postTakeMemo(config: ParticipantConfig, work: PendingWork, body: string): Promise<string | undefined> {
  const res = await fetch(`${config.apiUrl}${ROUTES.swarm.memos}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
    body: JSON.stringify({ sessionId: work.sessionId, title: `${config.name}'s analysis of ${work.subjectId}`, body }),
  });
  const parsed = (await res.json().catch(() => null)) as { ok?: boolean; url?: string; error?: unknown } | null;
  if (!res.ok) throw new Error(`${ROUTES.swarm.memos} failed with HTTP ${res.status}${parsed?.error ? `: ${String(parsed.error)}` : ""}`);
  return parsed?.ok ? parsed.url : undefined;
}

/** A settled submission: the workspace can go. `unconfirmed` keeps it. */
function isSettled(status: SubmissionStatus): boolean {
  return status !== "unconfirmed";
}

/**
 * Resend one persisted submission and settle its workspace.
 *
 * The workspace is disposed when the server settles the take (confirmed, or
 * refused with a verdict status) and kept, for the next resend, when it does
 * not answer or answers with a 4xx that is not a verdict on the bytes.
 */
async function resendPersisted(
  config: ParticipantConfig,
  pending: { workspace: TakeWorkspace; record: PersistedSubmission },
): Promise<TakeOutcome> {
  const started = Date.now();
  const base = {
    sessionId: pending.record.sessionId,
    memberId: pending.record.memberId,
    oneShot: null,
    nonce: pending.record.nonce,
  };
  let result: SubmissionResult;
  try {
    result = await sendSignedSubmission(config, pending.record.bytes);
  } catch (err) {
    return { ...base, submission: "unconfirmed", durationMs: Date.now() - started, reason: errorText(err).slice(0, 400) };
  }
  if (isSettled(result.status)) disposeQuietly(pending.workspace);
  return {
    ...base,
    submission: result.status,
    durationMs: Date.now() - started,
    ...(result.reason === undefined ? {} : { reason: result.reason.slice(0, 400) }),
  };
}

/**
 * Resend EVERY signed submission this participant persisted and the server has
 * not confirmed, whatever session it belongs to.
 *
 * Input: the configuration. Output: one outcome per persisted submission.
 *
 * The poll loop calls this before each poll. It is what makes a crash-restart
 * safe when the server DID record the take before the crash: that session is no
 * longer offered as pending work, so only this sweep ever resends it, and the
 * server's `alreadySubmitted` answer is what lets the workspace go.
 *
 * Refusals: none propagate; a failed resend is an `unconfirmed` outcome.
 */
export async function resendPendingSubmissions(config: ParticipantConfig): Promise<TakeOutcome[]> {
  const outcomes: TakeOutcome[] = [];
  for (const pending of findPersistedSubmissions(config.workspaceRoot, config.memberId)) {
    outcomes.push(await resendPersisted(config, pending));
  }
  return outcomes;
}

/**
 * Remove this (session, member)'s workspaces that hold no signed submission:
 * the residue of an attempt that died while authoring. Nothing in them was
 * sent, so nothing in them is owed to the server.
 */
function disposeAuthoringResidue(root: string, sessionId: string, memberId: string): void {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (!isWorkspaceOf(name, sessionId, memberId)) continue;
    const path = join(root, name);
    if (readPersistedSubmission(path) === null) disposeQuietly(workspaceAt(path));
  }
}

function disposeQuietly(workspace: TakeWorkspace): void {
  try {
    workspace.dispose();
  } catch {
    // A workspace that will not delete is not a reason to lose the outcome.
  }
}

/**
 * Run one complete take: resend a persisted one, or fresh workspace →
 * one-shot → sign → persist → send → dispose.
 *
 * Inputs: the participant configuration and the work item. Output: a
 * `TakeOutcome` the loop logs.
 *
 * A signed submission already persisted for this (session, member) is RESENT
 * and nothing is authored (D52). Otherwise the workspace is disposed once the
 * take is settled: on a timeout, a crash, a draft that did not parse, or a
 * settled submission. It survives only an unconfirmed send, for the resend.
 *
 * Refusals: none propagate — a take that fails is a reported outcome, because
 * one bad session must not take down a container that has weeks of later
 * sessions to serve. The one exception is an authentication failure, which the
 * loop treats as terminal (see main.ts `pollForWork`).
 */
export async function runTake(
  config: ParticipantConfig,
  work: PendingWork,
): Promise<TakeOutcome> {
  const outcome = await attemptTake(config, work);
  // The loop logs the outcome, and an unfiled one quotes what the run printed or drafted: it is checked for the model key too.
  if (config.egress === undefined || outcome.submission !== null || outcome.oneShot === null) return outcome;
  const quoted = { reason: outcome.reason, gate: outcome.usage?.gate, refusals: outcome.usage?.refusals };
  if ((outcome.reason ?? "") === "" || outcome.reason!.startsWith("key_check_unavailable") || outcome.reason!.startsWith("model_key_in_text") || outcome.reason!.startsWith("no harness slot")) return withoutQuotes(outcome, outcome.reason);
  const said = publishedText(quoted);
  const kept = await loggable(config.egress, said);
  return kept === said ? outcome : withoutQuotes(outcome, kept);
}

/** The outcome with a given reason and none of the run's own words. */
function withoutQuotes(outcome: TakeOutcome, reason: string | undefined): TakeOutcome {
  const { gate: _gate, refusals: _refusals, fetchLog: _fetchLog, ...usage } = outcome.usage ?? {};
  return { ...outcome, ...(reason === undefined ? {} : { reason }), ...(outcome.usage === undefined ? {} : { usage }) };
}

async function attemptTake(
  config: ParticipantConfig,
  work: PendingWork,
): Promise<TakeOutcome> {
  const persisted = findPersistedSubmissions(config.workspaceRoot, config.memberId, work.sessionId);
  if (persisted[0]) return resendPersisted(config, persisted[0]);

  const started = Date.now();
  const base = { sessionId: work.sessionId, memberId: config.memberId };
  const report = (
    oneShot: OneShotStatus | null,
    submission: SubmissionStatus | null,
    extra: { reason?: string; nonce?: string; usage?: TakeUsageRecord; final?: true } = {},
  ): TakeOutcome => ({
    ...base,
    oneShot,
    submission,
    ...(extra.nonce === undefined ? {} : { nonce: extra.nonce }),
    durationMs: Date.now() - started,
    ...(extra.reason === undefined ? {} : { reason: cutWords(extra.reason, REASON_MAX) }),
    ...(extra.final === undefined ? {} : { final: extra.final }),
    ...(extra.usage === undefined ? {} : { usage: extra.usage }),
  });

  if (config.takeCommand.length === 0) {
    return report("crashed", null, { reason: `${TAKE_COMMAND_ENV} was not injected into this participant container` });
  }
  disposeAuthoringResidue(config.workspaceRoot, work.sessionId, config.memberId);
  let workspace: TakeWorkspace;
  try {
    workspace = createTakeWorkspace(config.workspaceRoot, work.sessionId, config.memberId);
    try {
      // Refused before it waits for a slot; `handOverWorkspace` checks again before each run.
      if (config.runAs !== undefined) assertPrivateWorkspace(workspace.path, config.runAs);
    } catch (err) {
      disposeQuietly(workspace);
      throw err;
    }
  } catch (err) {
    return report("crashed", null, { reason: `workspace unusable: ${errorText(err)}` });
  }
  let oneShotStatus: OneShotStatus = "crashed";
  // The seat's harness slot, held from before the first run until the take is done.
  let slot: Slot | undefined;
  // Set only when signed bytes are on disk and the server has not settled them.
  let keepForResend = false;
  let usage: TakeUsageRecord | undefined;
  // A house analyst's draft goes through the runner's final gate (issue 1914).
  const house = config.harness === true && config.persona?.role === "analyst" && config.persona.optimizers !== undefined && config.persona.limitPp !== undefined;
  try {
    if (house && config.archivePath !== undefined) {
      // The copy the run reads, refreshed by the participant (spec section 5.1). A failed
      // refresh is not a failed take: the recheck then reports what the copy holds.
      if (config.runAs !== undefined) assertRunCannotWrite(config.archivePath, config.runAs);
      const refreshed = await refreshArchive({ archivePath: config.archivePath, apiUrl: config.apiUrl, ...(config.csvbCommand === undefined ? {} : { command: config.csvbCommand }) });
      if (config.runAs !== undefined) assertRunCannotWrite(config.archivePath, config.runAs);
      if (!refreshed.ok) console.warn(`[participant] ${config.name}: ${refreshed.reason ?? "the archive refresh failed"}`);
    }
    // One attempt: the one-shot in the fresh workspace, then its usage. The run
    // owns its workspace while it runs, and loses it the moment it ends: every
    // process of the run user is killed and the tree comes back to the
    // participant before it signs or writes anything there. Each attempt has its
    // own run id: the egress proxy keys a run's fetch log by it.
    // A house seat's run holds a harness slot (harness-slot.ts) from before its
    // timer starts until its processes are gone, so waiting costs no take time.
    // It keeps that slot until the take is done: the gate and its retry need no second wait.
    const closesMs = Date.parse(work.windowClosesAt ?? "");
    if (config.harness && config.egress !== undefined) {
      slot = await takeSlot({
        ...config.egress,
        ...(Number.isFinite(closesMs) ? { maxWaitMs: closesMs - Date.now() } : {}),
        onWait: () => console.log(`[participant] ${config.name}: waiting for a harness slot for ${work.sessionId}`),
      });
    }
    const signal = slot?.signal;
    // One deadline for the whole take, set when its first run starts: the epoch pays for two runs (twin-accelerate.ts).
    const takeEndsMs = Date.now() + 2 * config.takeTimeoutMs;
    let notTakenBack: string | null = null;
    const attempt = async (refusal?: string): Promise<{ oneShot: OneShotResult; usage: TakeUsageRecord | undefined }> => {
      const runId = randomUUID().replace(/-/g, "").slice(0, 24);
      const timeoutMs = config.harness ? timeLeftFor(runTimeLeft(config.takeTimeoutMs, takeEndsMs), closesMs) : config.takeTimeoutMs;
      if (notTakenBack !== null) throw new Error(`no second run: the workspace was not fully taken back: ${notTakenBack}`);
      if (config.runAs !== undefined) handOverWorkspace(workspace.path, config.runAs);
      let oneShot: OneShotResult;
      try {
        oneShot = await runOneShot(workspace, config.takeCommand, oneShotEnv(config, work, workspace, runId, refusal, timeoutMs), timeoutMs, config.runAs, signal);
        if (config.harness && oneShot.status === "crashed" && oneShot.exitCode === HARNESS_TIMEOUT_EXIT) oneShot = { ...oneShot, status: "timeout" };
      } finally {
        if (config.runAs !== undefined) notTakenBack = reclaimWorkspace(workspace.path, config.runAs);
      }
      oneShotStatus = oneShot.status;
      return { oneShot, usage: await runUsage(config, oneShot, runId) };
    };
    // With no archive copy the runner states the recheck result, whatever the draft claims.
    // A house take's identity, session and nonce are the runner's, never the model's (take-fields.ts).
    const readDraft = (stdout: string): Record<string, unknown> | null => {
      const printed = parseDraftLine(stdout);
      if (!house || printed === null) return printed;
      const own = ownTake(printed, config.memberId, work);
      return config.archivePath === undefined ? withoutRecheck(own) : own;
    };
    const first = await attempt();
    const oneShot = first.oneShot;
    usage = first.usage;
    const withUsage = (extra: { reason?: string; nonce?: string; final?: true }) => ({ ...extra, ...(usage === undefined ? {} : { usage }) });
    if (oneShot.status !== "ok") {
      return report(oneShot.status, null, withUsage({ reason: oneShot.stderr || `one-shot exited ${oneShot.exitCode}` }));
    }
    // A harness run that made no tool call is a failed run (issue 1913): the
    // model answered from memory, not from the API, the archive or the SDK.
    if (config.harness && (usage?.toolCalls ?? 0) === 0) {
      return report("crashed", null, withUsage({ reason: "the agent harness made no tool call; nothing is filed" }));
    }
    const parsed = readDraft(oneShot.stdout);
    if (!parsed) return report("ok", null, withUsage({ reason: `the one-shot printed no ${TAKE_DRAFT_TAG} line` }));

    let submitted: Record<string, unknown> = parsed;
    if (house) {
      // THE FINAL GATE (issue 1914, spec section 9): the runner checks the draft before it signs it.
      // The /optimizers answer is read once per take: both gate passes read that same answer.
      const facts = await loadGateFacts(config, work);
      const gateOf = (draft: Record<string, unknown>, fetchLog: readonly string[]): GateResult => runFinalGate(draft, { ...facts, persona: config.persona!, fetchLog, apiOrigin: new URL(config.apiUrl).origin });
      let result = gateOf(parsed, usage?.fetchLog ?? []);
      let retried = false;
      let firstRefusal: string | undefined;
      // Sections that are not right had their one rewrite inside the run (agent-harness.ts): such a take gets no second run.
      if (!result.ok && parsed[SECTION_PROBLEMS_FIELD] === undefined) {
        // ONE retry carrying the refusal text, in an EMPTY workspace. A draft left there would be read as
        // the agent's answer, and the first run's links stopped the second before its first model call (issue 1974).
        retried = true;
        firstRefusal = result.refusal!;
        for (const name of readdirSync(workspace.path)) rmSync(join(workspace.path, name), { recursive: true, force: true });
        const second = await attempt(firstRefusal);
        usage = mergeUsage(usage, second.usage);
        if (second.oneShot.status !== "ok") {
          return report(second.oneShot.status, null, withUsage({ reason: `${cutWords(firstRefusal, 150)}; the retry then ${second.oneShot.stderr.trim() || `exited ${second.oneShot.exitCode}`}` }));
        }
        const parsed2 = readDraft(second.oneShot.stdout);
        if (!parsed2) return report("ok", null, withUsage({ final: true, reason: `${firstRefusal}; the retry printed no ${TAKE_DRAFT_TAG} line` }));
        result = gateOf(parsed2, usage?.fetchLog ?? []);
      }
      if (!result.ok) {
        // A last failure files nothing and the seat is absent: no templated or fallback take (D53).
        usage = { ...(usage ?? {}), gate: { result: result.refusal!.slice(0, 3_900), retry: retried } };
        return report("ok", null, withUsage({ final: true, reason: `${result.refusal} (${retried ? "the second refusal" : "sections get no second run"}: nothing is filed)` }));
      }
      // What the gate learned rides the unsigned usage record; the signed draft carries no optimizer parameter.
      const key = (result.signed.optimizer as { key: string }).key;
      const recheck = (result.signed.profile as { recheck?: Record<string, unknown> } | undefined)?.recheck;
      usage = {
        ...(usage ?? {}),
        optimizer: { key, params: result.optimizerParams },
        ...(recheck === undefined ? {} : { recheck }),
        gate: { result: "pass", retry: retried },
        ...(firstRefusal === undefined ? {} : { refusals: [...(usage?.refusals ?? []), firstRefusal.slice(0, 500)].slice(0, 50) }),
      };
      // The report id is the brief's, never the model's: the same brief read the gate checked against.
      submitted = facts.reportSnapshotId === undefined ? result.signed : { ...result.signed, reportSnapshotId: facts.reportSnapshotId };
    }

    // Nothing that holds the model key is published, and an unanswered check publishes nothing (issue 1974).
    await assertPublishable(config.egress, "take", { draft: submitted, usage });

    // The memo is the participant's to post (issue 1913): the one-shot holds no bearer.
    const memoUrl = typeof submitted.body === "string" && submitted.body !== "" ? await postTakeMemo(config, work, submitted.body) : undefined;
    const draft = memoUrl === undefined ? submitted : { ...submitted, memoUrl };
    const submission = await submitTake(config, work, draft, workspace, usage);
    const nonce = readPersistedSubmission(workspace.path)?.nonce;
    keepForResend = !isSettled(submission.status);
    return report("ok", submission.status, withUsage({
      ...(submission.reason === undefined ? {} : { reason: submission.reason }),
      ...(nonce === undefined ? {} : { nonce }),
    }));
  } catch (err) {
    // A take that fails is a REPORTED OUTCOME: one bad session must not take
    // down a container that has weeks of later sessions to serve. When the
    // signed bytes were already persisted, the send is merely unconfirmed.
    const persistedNow = readPersistedSubmission(workspace.path);
    const spent = usage === undefined ? {} : { usage };
    if (persistedNow) {
      keepForResend = true;
      return report(oneShotStatus, "unconfirmed", { reason: errorText(err), nonce: persistedNow.nonce, ...spent });
    }
    return report(oneShotStatus, null, { reason: errorText(err), ...spent });
  } finally {
    slot?.release();
    // Settled takes leave nothing behind. An unconfirmed signed submission
    // stays, because it is resent as it is.
    if (!keepForResend) disposeQuietly(workspace);
  }
}

/** Why a seat with no archive copy rechecks nothing: the publication holds only days that have ended (issue 1974). */
export const RECHECK_UNAVAILABLE = "The served run is not in the published archive yet.";

/** PURE. The draft with its recheck set to `not_rechecked`: a seat with no archive copy cannot claim another result. */
export function withoutRecheck(draft: Record<string, unknown> | null): Record<string, unknown> | null {
  const profile = draft?.profile;
  if (draft === null || profile === null || typeof profile !== "object" || Array.isArray(profile)) return draft;
  return { ...draft, profile: { ...profile, recheck: { result: "not_rechecked", reason: RECHECK_UNAVAILABLE } } };
}

/**
 * Two runs' usage as one: the spend cap counts both (issue 1914). Tokens, cost,
 * tool calls and wall time add; the fetch logs join (a retry may cite what its
 * first run fetched); the refusals follow in order.
 */
export function mergeUsage(a: TakeUsageRecord | undefined, b: TakeUsageRecord | undefined): TakeUsageRecord | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const out: TakeUsageRecord = { ...a };
  for (const k of ["inputTokens", "outputTokens", "totalTokens", "toolCalls", "wallMs"] as const) {
    if (a[k] !== undefined || b[k] !== undefined) out[k] = (a[k] ?? 0) + (b[k] ?? 0);
  }
  if (a.costUsd !== undefined || b.costUsd !== undefined) out.costUsd = Number(((a.costUsd ?? 0) + (b.costUsd ?? 0)).toFixed(8));
  if (a.fetchLog !== undefined || b.fetchLog !== undefined) out.fetchLog = [...new Set([...(a.fetchLog ?? []), ...(b.fetchLog ?? [])])].slice(0, 500);
  if (a.refusals !== undefined || b.refusals !== undefined) out.refusals = [...(a.refusals ?? []), ...(b.refusals ?? [])].slice(0, 50);
  return out;
}

/** An unfiled take's reason: the start of a gate refusal, and one harness failure in full (harness-failure.ts). */
const REASON_MAX = 600;

/** What the final gate reads off the API for a session (the brief's facts and the served optimizers answer). */
export type GateFacts = Pick<GateContext, "bucketOrder" | "regimeLabel" | "optimizers" | "publicOrigins"> & {
  /** The report the session's brief is bound to: the API refuses a take that names another, or any on an unbound brief. */
  reportSnapshotId?: string;
};

/**
 * Read the brief and the /optimizers answer the gate checks against. The runner
 * recomputes the mix on the SAME answer the agent was served, so a failed read
 * throws: the take is not gated on a guess and not filed.
 */
export async function loadGateFacts(config: Pick<ParticipantConfig, "apiUrl">, work: PendingWork, fetchImpl: typeof fetch = fetch): Promise<GateFacts> {
  const get = async (path: string): Promise<unknown> => {
    const res = await fetchImpl(`${config.apiUrl}${path}`);
    if (!res.ok) throw new Error(`the final gate could not read ${path.split("?")[0]}: HTTP ${res.status}`);
    return res.json();
  };
  const brief = (await get(`${ROUTES.swarm.brief}?session=${encodeURIComponent(work.sessionId)}`)) as { body?: { regime?: { regime?: unknown } | null; takeSchema?: { optimizer?: { mix?: { buckets?: unknown } } } }; reportSnapshotId?: unknown } | null;
  const buckets = brief?.body?.takeSchema?.optimizer?.mix?.buckets;
  if (!Array.isArray(buckets) || buckets.length === 0) throw new Error("the final gate found no sleeves in the session's brief (takeSchema.optimizer.mix.buckets)");
  const label = brief?.body?.regime?.regime;
  const reportSnapshotId = brief?.reportSnapshotId;
  const publicOrigins = (process.env.RM_PUBLIC_ORIGINS ?? "").split(",").map((o) => o.trim()).filter((o) => o !== "");
  return {
    bucketOrder: buckets.map(String),
    regimeLabel: typeof label === "string" ? label : null,
    optimizers: await get(ROUTES.dashboards.optimizers),
    publicOrigins: publicOrigins.length > 0 ? publicOrigins : DEFAULT_PUBLIC_ORIGINS,
    ...(typeof reportSnapshotId === "string" && reportSnapshotId !== "" ? { reportSnapshotId } : {}),
  };
}

/**
 * The run's usage record: what the one-shot reported, the wall time, the
 * persona version, and the URLs the egress proxy logged for this run. A proxy
 * that cannot be read leaves the log out rather than inventing an empty one.
 */
async function runUsage(config: ParticipantConfig, oneShot: OneShotResult, runId: string): Promise<TakeUsageRecord | undefined> {
  const reported = parseUsageLine(oneShot.stdout);
  const out: TakeUsageRecord = { ...(reported ?? {}) };
  if (out.model === undefined && config.inferenceWireId !== undefined) out.model = config.inferenceWireId;
  out.wallMs = oneShot.durationMs;
  if (config.persona !== undefined) out.personaVersion = config.persona.version;
  if (config.egress !== undefined) {
    try {
      const log = await readFetchLog(config.egress.url, config.egress.token, runId);
      // The server's own bounds (backend/src/swarm/usage.ts): 500 URLs of at most 2048 characters, 50 refusals.
      out.fetchLog = log.urls.filter((u) => u.length <= 2048).slice(0, 500);
      if (log.refused.length > 0) out.refusals = log.refused.slice(0, 50).map((r) => `${r.url} (${r.reason})`.slice(0, 500));
    } catch {
      // No log read is not an empty log.
    }
  }
  return out;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Exactly what the one-shot is given: its coordinates, and nothing ambient
 * (house swarm seats spec §5.4; issue 1913). No bearer and no signing key:
 * every route it reads is public, and the long-running participant posts the
 * memo, signs and submits. A house seat behind the egress proxy reaches the
 * network only through it, under this run's own id.
 */
export function oneShotEnv(
  config: ParticipantConfig,
  work: PendingWork,
  workspace: TakeWorkspace,
  runId: string = randomUUID().replace(/-/g, "").slice(0, 24),
  gateRefusal?: string,
  timeoutMs: number = config.takeTimeoutMs,
): Record<string, string> {
  const proxy = config.egress === undefined
    ? undefined
    // The run's OWN credential (HMAC of the seat token and this run id): the
    // seat token itself never reaches a child.
    : egressRunProxyUrl(config.egress.url, config.egress.token, runId);
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: workspace.path,
    RM_API_URL: config.apiUrl,
    RM_MEMBER_ID: config.memberId,
    RM_MEMBER_NAME: config.name,
    // The member's OWN model key: the one-shot authors on it, or cannot author.
    ...(config.modelKey === "" ? {} : { [INFERENCE_KEY_ENV]: config.modelKey }),
    // …and where to spend it: the endpoint and the model as it spells it.
    ...(config.inferenceUrl === undefined ? {} : { [INFERENCE_URL_ENV]: config.inferenceUrl }),
    ...(config.inferenceWireId === undefined ? {} : { [INFERENCE_WIRE_ID_ENV]: config.inferenceWireId }),
    ...(config.persona === undefined ? {} : { RM_PERSONA: config.persona.handle }),
    ...(config.skillsPath === undefined ? {} : { [SKILLS_PATH_ENV]: config.skillsPath }),
    ...(config.archivePath === undefined ? {} : { [ARCHIVE_PATH_ENV]: config.archivePath }),
    ...(proxy === undefined ? {} : { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy }),
    // The harness ends its run before this runner would, so a timed-out run still reports its spend.
    ...(config.harness ? { RM_HARNESS_TIMEOUT_MS: String(harnessTimeoutMs(timeoutMs)) } : {}),
    // The retry of the final gate (issue 1914): the refusal text of the first draft.
    ...(gateRefusal === undefined ? {} : { [GATE_REFUSAL_ENV]: gateRefusal.slice(0, GATE_REFUSAL_MAX_CHARS) }),
    RM_SESSION_ID: work.sessionId,
    RM_SUBJECT_ID: work.subjectId,
    RM_SESSION_DATE: work.date,
    RM_WORKSPACE: workspace.path,
  };
}

/** PURE. A run's timeout inside the take's own deadline. Throws when too little of it is left for a useful run. */
export function runTimeLeft(timeoutMs: number, takeEndsMs: number, now: number = Date.now()): number {
  const left = takeEndsMs - now;
  if (left < Math.min(MIN_RUN_MS, timeoutMs / 2)) throw new Error(`too_late: ${Math.max(0, Math.round(left / 1000))} s are left of this take's time, too few for a useful run; the run did not start`);
  return Math.min(timeoutMs, left);
}

/** The env name the final gate's refusal text reaches the retry run under (issue 1914). */
export const GATE_REFUSAL_ENV = "RM_GATE_REFUSAL";
/** The refusal text is bounded: a retry prompt, not a log. */
export const GATE_REFUSAL_MAX_CHARS = 6_000;

/** The exit code of a harness run that its own timeout ended (agent-harness.ts). */
export const HARNESS_TIMEOUT_EXIT = 6;

/** PURE. The harness's own timeout: 5 s before the runner's (it needs up to 2 s to stop OpenCode), or half of a very short one. */
export function harnessTimeoutMs(runnerMs: number): number {
  return Math.max(1, runnerMs >= 10_000 ? runnerMs - 5_000 : Math.floor(runnerMs / 2));
}

/** Where a harness seat's read-only skill directories are mounted (one directory per skill). */
export const SKILLS_PATH_ENV = "RM_SKILLS_PATH";
/** The read-only local copy of the public archive, when the participant keeps one (spec §5.1). */
export const ARCHIVE_PATH_ENV = "RM_ARCHIVE_PATH";

/**
 * The authored draft, read off the one-shot's LAST tagged line.
 *
 * Last wins, and a torn line is not a draft — the same rule the judge's answer
 * line follows, for the same reason: a container killed mid-flush must not
 * have its half-written output submitted as a take.
 */
export function parseDraftLine(stdout: string): Record<string, unknown> | null {
  let found: Record<string, unknown> | null = null;
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith(`${TAKE_DRAFT_TAG} `)) continue;
    try {
      const parsed = JSON.parse(line.slice(TAKE_DRAFT_TAG.length + 1)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        found = parsed as Record<string, unknown>;
      }
    } catch {
      // Half a line is not a draft.
    }
  }
  return found;
}
