// THE JUDGE CONTAINER'S CALLER — issue #1026 W4, part 3.
//
// AUTHORITY: docs/technical/smoke-production-spec.md §6.1, §6.2 and §6.3, and
// docs/technical/system-scheduler-spec.md §1, §4.4 and §7.
//
//   smoke §6.2 (as amended by scheduler spec §12): "agents poll; judges
//    subscribe and are served pending `judging` requests on every connect."
//
//   scheduler §1: participants "do the work that needs a model: takes and
//    judgements." §7: the model key is "delivered to those containers only".
//
// ─────────────────────────────────────────────────────────────────────────────
// WHAT THIS IS, AND WHAT IT REPLACES
// ─────────────────────────────────────────────────────────────────────────────
//
// The judge model used to run INLINE, in two processes that hold a database
// credential: the `swarm.judge` queue handler inside `worker-swarm`, and the
// admin route's `judge` verb inside the API. Both are gone, and the backend
// judge they called is deleted (D53 point 4). What remains is this: a standing
// container, holding a judge's own signing identity and its own model key and
// nothing else, that learns of work by subscribing and reports it by POSTing a
// SIGNED judgement.
//
// The server side: `judgeSubscribe` serves STATE — every session in `judging`
// this judge has not submitted and may, on every connect, each with the frozen
// input it is to read — and `judgement` verifies the signature, re-checks the
// digest and parses the answer before anything is written (domain.ts
// `submitJudgement`).
//
// ─────────────────────────────────────────────────────────────────────────────
// A JUDGE REFUSES RATHER THAN FAKES
// ─────────────────────────────────────────────────────────────────────────────
//
// There is no fallback branch in this file and there is not going to be one.
// When the model cannot be reached, or answers a status, or times out, this
// client SUBMITS NOTHING and logs why, by the D-A7 name (judge-reasons.ts). The
// session then reaches its deadline with no eligible consensus and the API
// publishes it `no_consensus`, with no certificate and nothing invented
// (scheduler spec §4.4).
//
// That is the correct outcome and it is strictly better than the alternative:
// a templated opinion submitted under a judge's signing key is indistinguishable
// downstream from one the judge actually formed. `no_consensus` says what
// happened; a placeholder lies about it. The absence of the branch is asserted
// by `scripts/tests/unit/no-inline-judge.test.ts`, which greps this file.
//
// ─────────────────────────────────────────────────────────────────────────────
// WHY THE SUBSCRIPTION NEEDS NO CURSOR AND NO RECOVERY
// ─────────────────────────────────────────────────────────────────────────────
//
// It carries none of the scheduler's machinery, deliberately. The scheduler
// holds timers and must prove it missed nothing, so it has a cursor, a
// sequence, a gap rule and a rebuild. A judge holds nothing: the request is
// STATE, so every connect is the same query and a judge that was down while the
// request was created gets it by coming back. A dropped connection is answered
// by reconnecting, and there is nothing to replay.
import { canonicalizeJudgement, ROUTES } from "@robotmoney/contract";
import { notJsonMessage } from "../../../backend/src/lib/named-json.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
// THE JUDGE'S PROMPT AND DIGEST ARE THE SERVER'S, imported rather than copied.
// `judge.ts` is the pure half of the judge — no database, no environment —
// and the API recomputes `inputsDigest` over the same function at submission,
// so a second spelling of it here would be a second chance to disagree.
import {
  inputsDigest,
  JUDGE_PROMPT_HASH,
  JudgeResponseError,
  noDrops,
  parseJudgeResponse,
  type JudgeInput,
  type JudgeScore,
} from "../../../backend/src/swarm/judge.ts";
import type { InferencePathOptions } from "../../../backend/src/acceptance-path.ts";
import { assertJudgeModelAllowed } from "../../../backend/src/swarm/judge-model-policy.ts";
import type { PersonaIdentity } from "../../lib/swarm/credential-file.ts";
import { DEFAULT_JUDGE_TIMEOUT_MS, runJudge, type JudgeAnswer, type JudgeUsage } from "./judge-runner.ts";
import { INFERENCE_KEY_ENV } from "./take-runner.ts";
import { assertPublishable, EGRESS_HELD_KEY, loggable } from "./model-key.ts";
import { DEFAULT_SDK_PATH, HARNESS_SKILLS, addReports, runHarness, type HarnessRunOptions, type HarnessRunResult } from "./agent-harness.ts";
import { egressRunProxyUrl, readFetchLog } from "./egress-proxy.ts";
import { MIN_JUDGE_RUN_MS, MIN_RUN_MS, timeLeftFor, withSlot } from "./harness-slot.ts";
import { assertPrivateWorkspace, workspaceRootOf, type RunAs } from "./run-as.ts";
import type { HousePersona } from "./personas.ts";
import { cutWords, harnessFailure } from "./harness-failure.ts";
import type { SpendCap } from "./spend-cap.ts";
import { INPUTS_DIR, INPUTS_MANIFEST, JudgeInputTooLargeError, SESSION_DATA_FILE, unreadFiles, writeJudgeFiles, type JudgeFile } from "./judge-files.ts";
import {
  ANSWER_REFUSED,
  INPUTS_UNREAD,
  failureCodeForAnswer,
  RUNNER_FAULT,
  type JudgeFailureCode,
  type JudgeRefusalReason,
} from "./judge-reasons.ts";

/** One outstanding judging request, as the subscription serves it. */
export interface PendingJudging {
  sessionId: string;
  subjectId: string;
  date: string;
  judgingDeadlineAt: string;
  judgingRequestedAt: string | null;
  /**
   * The model to run, as `swarm_judge_config.model` named it when the API built
   * this frame (issue 1118). The only source of the judge's model: there is no
   * boot-time value to fall back on, so the admin surface never names a model
   * the judge is not using. Absent or blank means none is configured.
   */
  model?: string | null;
  /** The frozen take set, brief and rollup facts this judge is to read — and the digest's subject. */
  input: JudgeInput;
}

export interface JudgeClientConfig {
  apiUrl: string;
  /** The judge's own member bearer. Not the scheduler's automation token (§7). */
  token: string;
  memberId: string;
  name: string;
  /** This judge's own signing key, from its `credential.json` entry (§6.1). */
  identity: PersonaIdentity;
  endpoint: string;
  apiKey: string;
  timeoutMs: number;
  /** The private root under which each judge run gets a fresh workspace (run-as.ts). Never the shared temp directory. */
  workspaceRoot: string;
  /** Backoff after a dropped subscription, in milliseconds. */
  reconnectMs: number;
  /** First retry delay for a refused item; doubles per attempt up to `RETRY_MAX_MS`. */
  retryBaseMs?: number;
  /**
   * This judge seat's own model (issue 1913; D104 item 8), as the endpoint
   * spells it, from its `credential.json` entry. It replaces the served
   * `swarm_judge_config.model` and passes the per-seat allowlist.
   */
  seatModel?: string;
  /** This judge's persona. One with a `judgeBlock` is prompted with it and judges in the agent harness. */
  persona?: HousePersona;
  /** Where the judge's read-only skills are mounted (a harness judge only). */
  skillsPath?: string;
  /** The egress proxy a house judge reaches the network through. */
  egress?: { url: string; token: string };
  /** The uid and gid a harness run starts as (run-as.ts), never the participant's own. */
  runAs?: RunAs;
  /** The seat's daily token cap (issue 1913). */
  spendCap?: SpendCap | null;
}

// The persona judge's instruction text and prompt hash (issue 1913) live in
// judge-prompt.ts, re-exported here for the judge's callers.
export { judgeInstruction, judgePromptFor, judgePromptHash } from "./judge-prompt.ts";
import { judgePromptFor, judgePromptHash } from "./judge-prompt.ts";

/**
 * A configuration this judge cannot run under. `reason` is the D-A7 name when
 * the gap is one the taxonomy names (no model, no key, a disallowed model), so
 * the crash-loop an operator sees says which of them it is.
 */
export class JudgeClientConfigError extends Error {
  readonly reason: JudgeRefusalReason | null;
  constructor(message: string, reason: JudgeRefusalReason | null = null) {
    super(reason ? `${reason}: ${message}` : message);
    this.name = "JudgeClientConfigError";
    this.reason = reason;
  }
}

/**
 * Env names a judge participant's container receives (scripts/lib/
 * participant-compose.ts renders them from the judge's `credential.json`
 * entry). The model credential is the judge's OWN model key, under the same
 * name every participant gets it (D52): no judge reads a host-wide key.
 */
export const JUDGE_CLIENT_ENV = {
  apiUrl: "RM_API_URL",
  token: "RM_MEMBER_TOKEN",
  memberId: "RM_MEMBER_ID",
  name: "RM_MEMBER_NAME",
  identity: "RM_MEMBER_IDENTITY",
  endpoint: "RM_JUDGE_BASE_URL",
  apiKey: INFERENCE_KEY_ENV,
  timeoutMs: "RM_JUDGE_TIMEOUT_MS",
} as const;

export function readJudgeClientConfig(env: Record<string, string | undefined> = process.env): JudgeClientConfig {
  const need = (key: string, reason: JudgeRefusalReason | null = null): string => {
    const v = (env[key] ?? "").trim();
    if (!v) throw new JudgeClientConfigError(`${key} was not injected`, reason);
    return v;
  };
  // The credential is REQUIRED and its gap refuses by its D-A7 name. A judge
  // container without it would connect, receive work and refuse every item —
  // visibly, but only after a deadline had passed. Refusing at startup puts
  // the misconfiguration in front of the operator immediately, and the
  // container crash-loops under `restart: unless-stopped`.
  //
  // THE MODEL IS NOT READ HERE (issue 1118). It is `swarm_judge_config.model`,
  // served with each judging request and checked per request in `judgeOne`.
  // Behind the egress proxy the proxy holds the key (model-key.ts).
  const apiKey = (env.RM_EGRESS_URL ?? "").trim() === "" ? need(JUDGE_CLIENT_ENV.apiKey, "credential_unconfigured") : EGRESS_HELD_KEY;
  const timeout = Number.parseInt(env[JUDGE_CLIENT_ENV.timeoutMs] ?? "", 10);
  return {
    apiUrl: need(JUDGE_CLIENT_ENV.apiUrl).replace(/\/$/, ""),
    token: need(JUDGE_CLIENT_ENV.token),
    memberId: need(JUDGE_CLIENT_ENV.memberId),
    name: need(JUDGE_CLIENT_ENV.name),
    identity: readIdentity(need(JUDGE_CLIENT_ENV.identity)),
    endpoint: need(JUDGE_CLIENT_ENV.endpoint),
    apiKey,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_JUDGE_TIMEOUT_MS,
    workspaceRoot: workspaceRootOf(env),
    reconnectMs: 5_000,
  };
}

/** The judge's signing identity. A key it cannot sign with is not a key. */
function readIdentity(raw: string): PersonaIdentity {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new JudgeClientConfigError(notJsonMessage(JUDGE_CLIENT_ENV.identity));
  }
  const identity = parsed as Partial<PersonaIdentity> | null;
  if (!identity || typeof identity.publicKeyB64 !== "string" || identity.publicKeyB64 === "") {
    throw new JudgeClientConfigError(`${JUDGE_CLIENT_ENV.identity} carries no publicKeyB64`);
  }
  if (!identity.privateJwk || typeof identity.privateJwk !== "object") {
    throw new JudgeClientConfigError(`${JUDGE_CLIENT_ENV.identity} carries no privateJwk`);
  }
  return { publicKeyB64: identity.publicKeyB64, privateJwk: identity.privateJwk };
}

// ─────────────────────────────────────────────────────────────────────────────
// One judging
// ─────────────────────────────────────────────────────────────────────────────

export type JudgeOutcome =
  | { kind: "submitted"; sessionId: string; judgementId: number; duplicate: boolean; lateEvidence: boolean }
  /**
   * Nothing was submitted. `reason` is the D-A7 code, or `runner` for this
   * container's own fault; `detail` is a bounded label for the log, never
   * parsed by anything.
   */
  | { kind: "refused"; sessionId: string; reason: JudgeFailureCode; detail: string }
  | { kind: "submit_failed"; sessionId: string; status: number; error: string };

/** A detail is a label, not a payload. */
const DETAIL_MAX = 400;

function detailOf(answer: JudgeAnswer): string {
  switch (answer.kind) {
    case "ok":
      return "";
    case "model_status":
      return `HTTP ${answer.status}: ${answer.body}`.slice(0, DETAIL_MAX);
    case "timeout":
      return cutWords(`no answer within ${answer.timeoutMs} ms${answer.why === undefined ? "" : `: the agent harness ${answer.why}`}`, DETAIL_MAX);
    case "stream_failed":
    case "runner":
      return cutWords(answer.message, DETAIL_MAX);
  }
}

/**
 * Judge one session and submit, or refuse and submit nothing.
 *
 * THE INPUT IS THE ONE THE SUBSCRIPTION SERVED. The prompt is rendered from it
 * and the signed `inputsDigest` is computed over it, so the API's recomputation
 * at submission is over the same object and a judgement can never claim to
 * have read a take set it did not.
 *
 * The prompt goes to the model through a FILE, not argv or an environment
 * variable: a session's full record blows past `MAX_ARG_STRLEN`, and the
 * failure mode is an E2BIG at spawn rather than a legible error.
 */
export async function judgeOne(
  config: JudgeClientConfig,
  pending: PendingJudging,
  deps: {
    fetchImpl?: typeof globalThis.fetch;
    runJudgeImpl?: typeof runJudge;
    /** Injected so a persona judge's harness run is testable without OpenCode. */
    runHarnessImpl?: typeof runHarness;
    /**
     * Which path the model policy judges by. A participant container knows
     * nothing about its stack, so the default is the acceptance path (only the
     * pinned model). Tests state `development` to use stub model ids.
     */
    modelPath?: InferencePathOptions;
    /** Why this judge's last answer for the session was refused: the harness run is told, once. */
    refusedBefore?: string;
    /** An earlier try for this session failed. */
    retry?: boolean;
    now?: () => number;
  } = {},
): Promise<JudgeOutcome> {
  const doFetch = deps.fetchImpl ?? fetch;
  const run = deps.runJudgeImpl ?? runJudge;

  // THE MODEL IS THE SEAT'S OWN when its entry names one (issue 1913), else
  // the one the API served (issue 1118): `swarm_judge_config.model` at the
  // moment the frame was built. None configured, or one this environment may
  // not use, refuses by its D-A7 name and submits nothing.
  const seatModel = config.seatModel?.trim() || undefined;
  const model = seatModel ?? (typeof pending.model === "string" ? pending.model.trim() : "");
  if (model === "") {
    return { kind: "refused", sessionId: pending.sessionId, reason: "model_unconfigured", detail: "swarm_judge_config.model is not set" };
  }
  try {
    // WHICH model, not merely some model (AC-MODEL-01): a keyless model
    // everywhere; a seat model must be verified for tool calling (the per-seat
    // allowlist, D104 item 8); and a judge with no entry model runs only the
    // pinned model on an acceptance path.
    assertJudgeModelAllowed(model, { ...(deps.modelPath ?? {}), ...(seatModel === undefined ? {} : { seatModel: true }) });
  } catch (err) {
    const detail = (err instanceof Error ? err.message : String(err)).slice(0, DETAIL_MAX);
    return { kind: "refused", sessionId: pending.sessionId, reason: "model_disallowed", detail };
  }

  if (!pending.input || !Array.isArray(pending.input.takes)) {
    // A frame with no input is a protocol fault between this container and the
    // API — not a vendor verdict, and no model is asked.
    return { kind: "refused", sessionId: pending.sessionId, reason: RUNNER_FAULT, detail: "the subscription served no input for this session" };
  }

  const judgeBlock = config.persona?.judgeBlock;
  let callMs = config.timeoutMs;
  if (judgeBlock === undefined) {
    // One call, never past the judging window. A first try takes whatever is left; a second one is paid for only when it can be expected to finish.
    try {
      callMs = timeLeftFor(config.timeoutMs, Date.parse(pending.judgingDeadlineAt), (deps.now ?? Date.now)(), deps.retry === true ? MIN_CALL_RETRY_MS : 1);
    } catch (err) {
      return { kind: "refused", sessionId: pending.sessionId, reason: RUNNER_FAULT, detail: `${CALL_NOT_STARTED}${err instanceof Error ? err.message : String(err)}` };
    }
  }
  let dir: string;
  try {
    dir = await createJudgeWorkspace(config);
  } catch (err) {
    return { kind: "refused", sessionId: pending.sessionId, reason: RUNNER_FAULT, detail: `workspace unusable: ${err instanceof Error ? err.message : String(err)}`.slice(0, DETAIL_MAX) };
  }
  const promptFile = join(dir, "prompt.txt");
  let answer: JudgeAnswer & { unread?: string[] };
  try {
    const prompt = judgePromptFor(pending.input, judgeBlock);
    await writeFile(promptFile, prompt, "utf8");
    const files = judgeBlock === undefined ? [] : writeJudgeFiles(dir, pending.input, prompt);
    answer = judgeBlock === undefined
      ? await run({
        promptFile,
        endpoint: config.endpoint,
        model,
        apiKey: config.apiKey,
        timeoutMs: callMs,
      })
      : await judgeInHarness(config, pending, model, files, dir, deps.runHarnessImpl ?? runHarness, deps.refusedBefore);
  } catch (err) {
    // No model was asked: the inputs are more than a judge can read.
    if (!(err instanceof JudgeInputTooLargeError)) throw err;
    return { kind: "refused", sessionId: pending.sessionId, reason: RUNNER_FAULT, detail: err.message };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // A plain judge's call counts toward its cap here; a harness run counted itself.
  if (judgeBlock === undefined && (answer.kind === "ok" || answer.kind === "stream_failed")) {
    config.spendCap?.add(answer.usage?.totalTokens);
    const u = answer.usage;
    console.log(`[judge] the model call used ${u === undefined ? "tokens the provider did not report" : `${u.inputTokens ?? "?"} input and ${u.outputTokens ?? "?"} output tokens`}`);
  }
  const failure = failureCodeForAnswer(answer);
  if (failure !== null || answer.kind !== "ok") {
    // THE ONLY BRANCH THERE IS. Each failure keeps its own D-A7 name, because
    // an operator topping up an account, fixing a key, fixing a model id and
    // debugging this container are looking for different things — but none of
    // them produces a judgement.
    return { kind: "refused", sessionId: pending.sessionId, reason: failure ?? RUNNER_FAULT, detail: await loggable(config.egress, detailOf(answer)) };
  }

  // Nothing that holds the model key is published, and an unanswered check publishes nothing (issue 1974).
  try {
    await assertPublishable(config.egress, "judgement", { opinion: answer.body, usage: answer.usage });
  } catch (err) {
    return { kind: "refused", sessionId: pending.sessionId, reason: RUNNER_FAULT, detail: err instanceof Error ? err.message : String(err) };
  }

  // A judge that was not shown every take has not judged the session. Paths and line numbers only, never a take's words.
  if (answer.unread !== undefined && answer.unread.length > 0) {
    const detail = `you were not shown ${answer.unread.length} of your input files in full. Read each to its END line, with the read tool, not the shell: ${answer.unread.join(", ")}`;
    return { kind: "refused", sessionId: pending.sessionId, reason: INPUTS_UNREAD, detail: await loggable(config.egress, detail.slice(0, DETAIL_MAX)) };
  }

  // A persona judge's answer the API would refuse is not signed or sent (issue 1974). It is never repaired.
  const problem = judgeBlock === undefined ? null : answerProblem(answer.body, pending.input);
  if (problem !== null) {
    return { kind: "refused", sessionId: pending.sessionId, reason: ANSWER_REFUSED, detail: await loggable(config.egress, problem.slice(0, DETAIL_MAX)) };
  }

  // The call's spend goes with the judgement it paid for (D55 (3)); a vendor
  // that reported none sends none, and the API stores NULL rather than 0.
  return submitJudgement(config, pending, answer.body, doFetch, answer.usage, model, judgePromptHash(judgeBlock));
}

/**
 * A judge run's fresh workspace under the judge's private root (issue 1971).
 * Throws, with the directory gone, when the run user could write above it: the
 * run is refused before it waits for a slot or asks a model.
 */
async function createJudgeWorkspace(config: JudgeClientConfig): Promise<string> {
  await mkdir(config.workspaceRoot, { recursive: true });
  const dir = await mkdtemp(join(config.workspaceRoot, "judge-"));
  try {
    if (config.runAs !== undefined) assertPrivateWorkspace(dir, config.runAs);
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
  return dir;
}

/** PURE. Why the server's own parser refuses `text`, or null. A house judge scores every final take. */
function answerProblem(text: string, input: JudgeInput): string | null {
  const scored: { scores: JudgeScore[] | null } = { scores: null };
  try {
    parseJudgeResponse(text, input, noDrops(), scored);
  } catch (err) {
    if (err instanceof JudgeResponseError) return err.reason;
    // Anything else thrown is a refusal too: a throw from here would leave the paid run uncounted.
    return `parser_error: ${err instanceof Error ? err.message : String(err)}`;
  }
  return scored.scores === null ? "scores_missing" : null;
}

/**
 * A persona judge judges in the agent harness (issue 1913): OpenCode on the
 * seat's model in a fresh workspace, the prompt in a file it reads, its skills
 * read-only, the analyst SDK linked at ./analyst-sdk (issue 1959), its egress
 * through the proxy under this run's id. A run that made no tool call, failed or
 * timed out is a refusal and submits nothing (D53). The answer is the run's last
 * assistant text, raw.
 */
/**
 * A judge weighs every take in one answer. On the v0.14.0 stage run (issue 1976) a judge of 13 takes ran 230 s on its
 * last answer, about OpenCode's 32,000 at the 130 tokens a second measured there, and answered no text. 64,000 is about
 * 8 minutes: inside the seat's 13 minute timeout and the 15 minute judging deadline.
 */
export const JUDGE_ANSWER_MAX_TOKENS = 64_000;
/** Not part of the hashed instruction. */
export const ANSWER_NOW_PROMPT = "Your time for checking is over. Call no more tools. Answer now, from what you have read and checked, with exactly the JSON that ./prompt.txt asks for, the scores block with every take included, and nothing else. A claim you did not get to check is no reason to deduct.";

/**
 * Half of a judge's time is for reading and checking, half for its answer. On stage (session 60d47b05, issue 1976) a
 * judge checked claims in 32 model calls for all of its 780 s and filed nothing. So once half is used, a judge that was
 * shown every file is stopped at the end of its step, and its session goes on with one request: answer now. The answer
 * has all the rest of the time, and an answer already being written is never cut. The two runs are reported as one.
 */
async function judgeInTime(harness: typeof runHarness, options: HarnessRunOptions, files: readonly JudgeFile[]): Promise<HarnessRunResult & { continuationFailed?: string }> {
  const first = await harness({
    ...options,
    stopAfterStep: (elapsedMs, report) => elapsedMs >= options.timeoutMs / 2 && unreadFiles(files, report().toolOutputs, options.workspace).length === 0,
  });
  if (first.status !== "stopped") return first;
  if (first.notTakenBack !== undefined) return { ...first, continuationFailed: `the workspace was not fully taken back: ${first.notTakenBack}` };
  console.log(`[judge] checking stopped after ${Math.round(first.durationMs / 1000)} s and ${first.report.toolCalls} tool calls; asked to answer now`);
  let second: HarnessRunResult;
  try {
    second = await harness({ ...options, prompt: ANSWER_NOW_PROMPT, resumeSession: first.report.sessionId!, timeoutMs: Math.max(1, options.timeoutMs - first.durationMs) });
  } catch (err) {
    // The first run was paid for: it is returned, so that its spend counts.
    return { ...first, continuationFailed: err instanceof Error ? err.message : String(err) };
  }
  const trail = first.trail === undefined || second.trail === undefined
    ? second.trail
    : { ...second.trail, events: first.trail.events + second.trail.events, finishedSteps: first.trail.finishedSteps + second.trail.finishedSteps };
  return { ...second, trail, report: { ...addReports(first.report, second.report), texts: second.report.texts }, durationMs: first.durationMs + second.durationMs };
}

/** How the detail of a run that never started begins, and of a single model call that never did. */
const NOT_STARTED = "the agent harness did not start: ";
const CALL_NOT_STARTED = "the model call did not start: ";
/**
 * The least time a second try of a judge's single call needs. On the current session size the calls that finished took
 * 209 to 413 s (2026-12-23 and 24), so with less than 240 s the try is most likely paid for and lost.
 */
export const MIN_CALL_RETRY_MS = 240_000;

async function judgeInHarness(
  config: JudgeClientConfig,
  pending: PendingJudging,
  model: string,
  files: readonly JudgeFile[],
  workspace: string,
  harness: typeof runHarness,
  refusedBefore?: string,
): Promise<JudgeAnswer & { unread?: string[] }> {
  const skillsPath = config.skillsPath;
  if (skillsPath === undefined) return { kind: "runner", message: "a harness judge has no skills mounted" };
  const runId = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
  const proxy = config.egress === undefined ? undefined : egressRunProxyUrl(config.egress.url, config.egress.token, runId);
  let result: Awaited<ReturnType<typeof judgeInTime>>;
  let timeoutMs = config.timeoutMs;
  try {
    // A judge waits for its harness slot no longer than the judging deadline;
    // the wait is outside the run's own timeout (harness-slot.ts).
    const deadline = Date.parse(pending.judgingDeadlineAt);
    // A timeout configured shorter than a judge's minimum is a short epoch or a test: the general minimum holds there.
    const minRunMs = config.timeoutMs < MIN_JUDGE_RUN_MS ? MIN_RUN_MS : MIN_JUDGE_RUN_MS;
    const timeLeft = (): number => timeLeftFor(config.timeoutMs, config.egress === undefined ? Number.NaN : deadline, Date.now(), minRunMs);
    // Before a slot is asked for, and again once it is held: the wait may have used the time up.
    if (minRunMs === MIN_JUDGE_RUN_MS) timeLeft();
    result = await withSlot(config.egress, Number.isFinite(deadline) ? { maxWaitMs: deadline - Date.now() } : {}, (signal) => judgeInTime(harness, {
      // Cut to what is left once the slot is held.
      timeoutMs: (timeoutMs = timeLeft()),
      ...(signal === undefined ? {} : { signal }),
      workspace,
      model,
      apiKey: config.apiKey,
      baseUrl: config.endpoint,
      // Not part of the hashed instruction (judge-prompt.ts).
      prompt: `Your judging instructions are in ./prompt.txt. Read it. Its last part holds the session's frozen inputs as one line, which your read tool cuts: do not judge from it. The same inputs are in ./${INPUTS_DIR}/ as files your read tool shows whole. Read ./${INPUTS_DIR}/${INPUTS_MANIFEST}, then every file it lists as session or take, each to its END line, before you score. Use the read tool for them, not the shell. Long data series are shortened there: the full ones are in ./${INPUTS_DIR}/${SESSION_DATA_FILE}, which you parse with code when a claim needs one and never open with the read tool. A number missing from a shortened series is not thereby false: check the full one before you call a claim wrong. The runner checks that you were shown every file in full, and sends no judgement without it. `
        + "Follow the skill house-judge-scoring to score every take. Use your tools to test what the takes claim: the analyst SDK is linked at ./analyst-sdk, and the skill analyst-sdk names its commands. Answer with exactly the JSON the instructions ask for, and nothing else."
        + (refusedBefore === undefined ? "" : ` YOUR PREVIOUS ANSWER WAS REFUSED and was not filed: ${refusedBefore}. This is your one retry.`),
      skillsPath,
      skills: HARNESS_SKILLS.judge,
      keepContext: true,
      answerMaxTokens: JUDGE_ANSWER_MAX_TOKENS,
      sdkPath: DEFAULT_SDK_PATH,
      ...(config.runAs === undefined ? {} : { runAs: config.runAs }),
      passEnv: {
        RM_API_URL: config.apiUrl,
        RM_SESSION_ID: pending.sessionId,
        RM_SUBJECT_ID: pending.subjectId,
        RM_SESSION_DATE: pending.date,
        RM_WORKSPACE: workspace,
        ...(proxy === undefined ? {} : { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy }),
      },
    }, files));
  } catch (err) {
    return { kind: "runner", message: `${NOT_STARTED}${err instanceof Error ? err.message : String(err)}` };
  }
  const report = result.report;
  const usage: JudgeUsage = {
    inputTokens: report.inputTokens,
    outputTokens: report.outputTokens,
    totalTokens: report.totalTokens,
    ...(report.costUsd > 0 ? { costUsd: report.costUsd } : {}),
    wallMs: result.durationMs,
    toolCalls: report.toolCalls,
    ...(config.persona === undefined ? {} : { personaVersion: config.persona.version }),
  };
  if (config.egress !== undefined) {
    try {
      usage.fetchLog = (await readFetchLog(config.egress.url, config.egress.token, runId)).urls.slice(0, 500);
    } catch {
      // No log read is not an empty log.
    }
  }
  config.spendCap?.add(usage.totalTokens);
  if (result.continuationFailed !== undefined) return { kind: "runner", message: `the agent harness was stopped to answer, and its continuation failed: ${result.continuationFailed}` };
  if (result.status === "timeout") return { kind: "timeout", timeoutMs, why: harnessFailure(result, DETAIL_MAX - 60) };
  if (result.status !== "ok") return { kind: "runner", message: `the agent harness ${harnessFailure(result, DETAIL_MAX - 20)}` };
  if (report.toolCalls === 0) return { kind: "runner", message: "the agent harness made no tool call; nothing is submitted" };
  const body = report.texts.at(-1)?.trim() ?? "";
  if (body === "") return { kind: "runner", message: "the agent harness answered no text" };
  return { kind: "ok", body, usage, unread: unreadFiles(files, report.toolOutputs, workspace) };
}

/**
 * Sign the judgement with THIS judge's own key, or THROW.
 *
 * A key this container cannot import is a refusal, not an empty signature: a
 * judgement is signed by its judge or it does not exist (the same rule
 * take-runner.ts states for a take).
 */
async function signJudgement(canonical: string, config: JudgeClientConfig): Promise<string> {
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey("jwk", config.identity.privateJwk as JsonWebKey, { name: "Ed25519" }, false, ["sign"]);
  } catch (err) {
    throw new JudgeClientConfigError(
      `judge "${config.name}" cannot import its own signing key — a judgement is signed by its judge or it is not ` +
        `submitted at all: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(canonical));
  return Buffer.from(new Uint8Array(signature)).toString("base64");
}

/**
 * POST the model's raw answer, signed, under this judge's own bearer.
 *
 * WHAT IS SIGNED: `canonicalizeJudgement` (@robotmoney/contract) over this
 * member's id, the session, a fresh nonce, the model, the prompt hash, the
 * digest of the served input, and the answer text exactly as the model gave
 * it. The API verifies it against this member's ACTIVE key before anything is
 * written.
 *
 * A REDELIVERY IS A SUCCESS. The server answers the original row with
 * `duplicate: true` when this judge already submitted for this session, and a
 * client that treated that as a failure would retry for ever against a server
 * behaving exactly as designed. A submission after finalize comes back
 * `lateEvidence: true` and is likewise a success — it was recorded, it simply
 * decides nothing (§4.4).
 *
 * THE SPEND RIDES ALONGSIDE, UNSIGNED (D55 (3)). `usage` is what the model call
 * cost, as the vendor reported it; the API writes it into the judge spend
 * columns in the judgement's own transaction. It is accounting about the call,
 * not part of what the judge attests, so it sits outside the signed bytes, and
 * it is left out entirely when the vendor reported nothing.
 */
export async function submitJudgement(
  config: JudgeClientConfig,
  pending: PendingJudging,
  opinion: string,
  fetchImpl: typeof globalThis.fetch = fetch,
  usage?: JudgeUsage,
  model: string = (pending.model ?? "").trim(),
  promptHash: string = JUDGE_PROMPT_HASH,
): Promise<JudgeOutcome> {
  const sessionId = pending.sessionId;
  const body = {
    sessionId,
    opinion,
    model,
    promptHash,
    inputsDigest: inputsDigest(pending.input),
    nonce: crypto.randomUUID(),
  };
  const signature = await signJudgement(canonicalizeJudgement({ ...body, memberId: config.memberId }), config);
  let res: Response;
  try {
    res = await fetchImpl(`${config.apiUrl}${ROUTES.swarm.participants.judgement}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, signature, ...(usage === undefined ? {} : { usage }) }),
    });
  } catch (err) {
    return { kind: "submit_failed", sessionId, status: 0, error: String((err as Error)?.message ?? err) };
  }
  let answer: Record<string, unknown> = {};
  try {
    answer = (await res.json()) as Record<string, unknown>;
  } catch {
    answer = {};
  }
  if (!res.ok) {
    return { kind: "submit_failed", sessionId, status: res.status, error: String(answer.error ?? `http_${res.status}`) };
  }
  return {
    kind: "submitted",
    sessionId,
    judgementId: Number(answer.judgementId ?? 0),
    duplicate: answer.duplicate === true,
    lateEvidence: answer.lateEvidence === true,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// The subscription
// ─────────────────────────────────────────────────────────────────────────────

/** Parse the judge stream's `pending` frames out of an SSE body. */
export async function* readPendingFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<PendingJudging[]> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let split = buffer.indexOf("\n\n");
    while (split !== -1) {
      const chunk = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      split = buffer.indexOf("\n\n");
      let event = "";
      const data: string[] = [];
      for (const line of chunk.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trim());
      }
      if (event !== "pending") continue; // a keepalive carries no work
      try {
        const parsed = JSON.parse(data.join("\n") || "{}") as { pending?: PendingJudging[] };
        if (Array.isArray(parsed.pending)) yield parsed.pending;
      } catch {
        // A frame that will not parse is dropped. The set is STATE, so the
        // next frame — or the next connect — carries the whole thing again.
      }
    }
  }
}

/** PURE. The parser's code alone (`score_missing`, not the member id after it): the model wrote the rest, and the retry's prompt carries none of its words. */
export function refusalCode(detail: string): string {
  return /^[a-z_]{1,60}/.exec(detail.replace(/^judgement_refused:/, ""))?.[0] ?? "refused";
}

/** Refused answers a persona judge pays for in one session: the first, and one more run (issue 1974). */
export const MAX_REFUSED_ANSWERS = 2;
/** Attempts per session, whatever each one failed on: some of them are paid runs. */
export const MAX_JUDGE_ATTEMPTS = 5;

const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = 300_000;

/** Delay after n failed attempts: base, 2x, 4x ... capped. */
export function backoffMs(attempts: number, base: number = RETRY_BASE_MS): number {
  return Math.min(RETRY_MAX_MS, base * 2 ** Math.max(0, attempts - 1));
}

/**
 * Tell the API a judgement was refused, so the admin overview can say why.
 * Best effort and decision-free: the server decides no outcome from it, and a
 * failure to send changes nothing about the retry.
 */
async function reportRefusal(
  config: JudgeClientConfig,
  outcome: Extract<JudgeOutcome, { kind: "refused" }>,
  attempt: number,
  fetchImpl: typeof globalThis.fetch,
): Promise<void> {
  await fetchImpl(`${config.apiUrl}${ROUTES.swarm.participants.judgeRefusal}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: outcome.sessionId, reason: outcome.reason, detail: outcome.detail, attempt }),
  });
}

/**
 * The container's whole life: connect, judge what arrives, reconnect.
 *
 * ONE AT A TIME. A judge that ran every pending session concurrently would hold
 * several model calls open under one credential and finish none of them if the
 * container were stopped. Sequential is also what makes the "already submitted"
 * answer meaningful: the second attempt at a session is always a redelivery,
 * never a race with this process's own first attempt.
 */
export async function runJudgeClient(
  config: JudgeClientConfig,
  signal?: AbortSignal,
  deps: {
    fetchImpl?: typeof globalThis.fetch;
    log?: (m: string) => void;
    /** Injected so the loop is testable without a model credential or a network. */
    runJudgeImpl?: typeof runJudge;
    /** The same, for a persona judge's harness run. */
    runHarnessImpl?: typeof runHarness;
    /** Injected so backoff and the deadline are testable without waiting. */
    now?: () => number;
  } = {},
): Promise<void> {
  const doFetch = deps.fetchImpl ?? fetch;
  const log = deps.log ?? ((m: string) => console.log(`[judge:${config.name}] ${m}`));
  const done = new Set<string>();
  const retries = new Map<string, { attempts: number; nextAt: number }>();
  /** Per session: how many answers were refused, and why the last one was. */
  const refusedAnswers = new Map<string, { count: number; reason: string }>();
  const now = deps.now ?? Date.now;

  while (!signal?.aborted) {
    try {
      const res = await doFetch(`${config.apiUrl}${ROUTES.swarm.participants.judgeSubscribe}`, {
        headers: { Authorization: `Bearer ${config.token}`, Accept: "text/event-stream" },
        signal,
      });
      if (res.status === 401 || res.status === 403) {
        // Terminal. The token was revoked or this member is not a judge; a
        // container that keeps reconnecting on a 403 hides the fact.
        throw new JudgeClientConfigError(`judge subscription refused with HTTP ${res.status}`);
      }
      if (!res.ok || !res.body) throw new Error(`judge subscription failed: HTTP ${res.status}`);
      log("subscribed");

      for await (const pending of readPendingFrames(res.body)) {
        for (const item of pending) {
          if (signal?.aborted) return;
          if (done.has(item.sessionId)) continue;
          const t = now();
          // NEVER RETRY AFTER THE DEADLINE (scheduler spec §4.4). Past it the
          // session is finalized from stored instants, and a judgement that
          // lands now is late evidence only. An attempt already under way may
          // still land late; a fresh attempt is not started.
          const deadline = Date.parse(item.judgingDeadlineAt);
          if (Number.isFinite(deadline) && t >= deadline) {
            if (retries.delete(item.sessionId)) {
              log(`session ${item.sessionId} is past its judging deadline; not retrying`);
            }
            continue;
          }
          const state = retries.get(item.sessionId);
          if (state && t < state.nextAt) continue; // still backing off
          // At the seat's daily token cap no judging starts until the next UTC
          // day (issue 1913); the session publishes without this judge.
          if (config.spendCap?.reached()) continue;
          const outcome = await judgeOne(config, item, {
            fetchImpl: doFetch,
            runJudgeImpl: deps.runJudgeImpl,
            runHarnessImpl: deps.runHarnessImpl,
            refusedBefore: refusedAnswers.get(item.sessionId)?.reason,
            retry: state !== undefined,
            now,
          });
          log(JSON.stringify(outcome));
          if (outcome.kind === "submitted") {
            done.add(item.sessionId);
            retries.delete(item.sessionId);
            continue;
          }
          // A refusal or a failed submit is NOT remembered as done. The server
          // re-sends the pending set on a timer, and each re-send is a new
          // chance once the backoff has passed, until the deadline.
          const attempts = (state?.attempts ?? 0) + 1;
          retries.set(item.sessionId, { attempts, nextAt: now() + backoffMs(attempts, config.retryBaseMs) });
          if (outcome.kind === "refused") {
            await reportRefusal(config, outcome, attempts, doFetch).catch(() => undefined);
          }
          // An answer the parser refuses, here or at the API, or one given without reading every take, was paid for: one more run, which is told why, and then never again for this session.
          const why = outcome.kind === "refused"
            ? (outcome.reason === ANSWER_REFUSED ? refusalCode(outcome.detail) : outcome.reason === INPUTS_UNREAD ? outcome.detail : null)
            : (config.persona?.judgeBlock !== undefined && outcome.status === 422 ? refusalCode(outcome.error) : null);
          if (why !== null) refusedAnswers.set(item.sessionId, { count: (refusedAnswers.get(item.sessionId)?.count ?? 0) + 1, reason: why });
          const refused = refusedAnswers.get(item.sessionId)?.count ?? 0;
          // Later there is only less time.
          if (outcome.kind === "refused" && [NOT_STARTED, CALL_NOT_STARTED].some((p) => outcome.detail.startsWith(`${p}too_late:`))) {
            done.add(item.sessionId);
            continue;
          }
          if (refused >= MAX_REFUSED_ANSWERS || attempts >= MAX_JUDGE_ATTEMPTS) {
            done.add(item.sessionId);
            log(`gave up on ${item.sessionId} after ${attempts} attempts (${refused} refused answers): no further inference spend for this session`);
          }
        }
      }
      log("subscription closed");
    } catch (err) {
      if (err instanceof JudgeClientConfigError) throw err;
      if (signal?.aborted) return;
      log(`subscription error: ${String((err as Error)?.message ?? err)}`);
    }
    await sleep(config.reconnectMs, signal);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

if (import.meta.main) {
  const controller = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => controller.abort());
  try {
    await runJudgeClient(readJudgeClientConfig(process.env), controller.signal);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
