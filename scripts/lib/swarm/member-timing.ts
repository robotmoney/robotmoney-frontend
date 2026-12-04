// Per-member session timing (issue 1814). The harness sees every line a member
// container prints, each stamped on arrival; the container's own RM_TELEMETRY
// milestones carry the in-container clock (the same runner host). This module
// folds those into one record per member and one log line, so a failing CI run
// answers from its log alone: did the model reply arrive late, or never, and
// what closed the member's run?
//
// Pure: no I/O, no clock. scripts/tests/unit/swarm-member-timing.test.ts pins it.

/** The subset of an OnboardingEvent this module reads. */
export interface MemberTimingEvent {
  timestamp: string;
  source: string;
  stream: string;
  message: string;
}

/** What ended a member's run, most specific first. */
export type MemberCloseReason =
  | "submitted" // a verified submission
  | "provider-error" // the provider refused the primary stream in its own words
  | "opencode-timeout" // OPENCODE_TIMEOUT_MS fired inside the container
  | "container-deadline" // the harness's container ceiling fired
  | "window-closed" // the reply arrived, the session window had already closed
  | "no-container" // no container was ever observed
  | "container-exit"; // the container exited for some other reason

/** Did the model's reply arrive, and when, against the session window? */
export type ReplyVerdict = "never" | "in-window" | "after-window-close" | "no-window";

export interface MemberTiming {
  memberId: string;
  containerStart: string | null;
  adopted: string | null;
  promptSent: string | null;
  streamStart: string | null;
  firstByte: string | null;
  firstEventType: string | null;
  firstToken: string | null;
  toolCalls: string[];
  submitted: string | null;
  exited: string | null;
  exitCode: number | null;
  windowClosesAt: string | null;
  timeoutMs: number | null;
  attempts: number;
  closeReason: MemberCloseReason;
  reply: ReplyVerdict;
  /** Every provider error line, in full (already redacted in the container). */
  providerErrors: string[];
}

export interface MemberRunOutcome {
  exitCode: number | null;
  timedOut: boolean;
}

function clientRecord(tag: string, line: string): any | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith(`${tag} `)) return null;
  try {
    return JSON.parse(trimmed.slice(tag.length + 1));
  } catch {
    return null;
  }
}

const ms = (iso: string | null): number => (iso ? Date.parse(iso) : NaN);

/** Fold one member's events into its timing record and close reason. */
export function summarizeMemberTiming(
  memberId: string,
  events: readonly MemberTimingEvent[],
  outcome: MemberRunOutcome,
  windowClosesAt: string | null = null,
): MemberTiming {
  let spawned: string | null = null;
  let observed: string | null = null;
  const t: MemberTiming = {
    memberId,
    containerStart: null,
    adopted: null,
    promptSent: null,
    streamStart: null,
    firstByte: null,
    firstEventType: null,
    firstToken: null,
    toolCalls: [],
    submitted: null,
    exited: null,
    exitCode: outcome.exitCode,
    windowClosesAt,
    timeoutMs: null,
    attempts: 0,
    closeReason: "container-exit",
    reply: "never",
    providerErrors: [],
  };
  let timeoutReached = false;
  let providerError = false;
  let verified = false;

  for (const ev of events) {
    if (ev.source !== "agent") continue;
    if (ev.stream === "event") {
      if (ev.message === "member-agent process spawned") spawned ??= ev.timestamp;
      else if (ev.message === "member-agent container observed") observed ??= ev.timestamp;
      else if (ev.message.startsWith("member-agent process exited")) t.exited ??= ev.timestamp;
      continue;
    }
    if (ev.stream !== "stdout") continue;
    const stage = clientRecord("RM_STAGE", ev.message);
    if (stage) {
      if (stage.stage === "connect") t.adopted ??= ev.timestamp;
      continue;
    }
    const result = clientRecord("RM_RESULT", ev.message);
    if (result) {
      if (result.verified === true) {
        verified = true;
        t.submitted ??= ev.timestamp;
      }
      continue;
    }
    const m = clientRecord("RM_TELEMETRY", ev.message);
    if (!m || typeof m.milestone !== "string") continue;
    const at = typeof m.timestamp === "string" ? m.timestamp : ev.timestamp;
    if (typeof m.timeoutMs === "number") t.timeoutMs = m.timeoutMs;
    switch (m.milestone) {
      case "inference_requested":
        t.attempts += 1;
        t.promptSent ??= at;
        break;
      case "provider_stream_requested":
        t.streamStart ??= at;
        break;
      case "first_ndjson_event":
        if (!t.firstByte) {
          t.firstByte = at;
          t.firstEventType = String(m.detail ?? "").replace(/^type=/, "") || null;
        }
        break;
      case "first_assistant_text_part":
        t.firstToken ??= at;
        break;
      case "tool_call":
        t.toolCalls.push(at);
        break;
      case "primary_provider_error":
        providerError = true;
        break;
      case "provider_error_raw":
        if (typeof m.detail === "string") t.providerErrors.push(m.detail);
        break;
      case "timeout_reached":
        timeoutReached = true;
        break;
    }
  }
  t.containerStart = observed ?? spawned;

  // The reply is the first assistant TEXT. OpenCode's step_start (firstByte)
  // only says the provider stream opened; run 47004624164 showed it arriving
  // 2 s in on members whose text never came.
  const replyAt = t.firstToken;
  if (!replyAt) t.reply = "never";
  else if (!windowClosesAt) t.reply = "no-window";
  else t.reply = ms(replyAt) > ms(windowClosesAt) ? "after-window-close" : "in-window";

  t.closeReason = classifyCloseReason({
    verified,
    providerError,
    timeoutReached,
    timedOut: outcome.timedOut,
    containerStarted: t.containerStart !== null,
    replied: replyAt !== null,
    exitedAfterWindow: windowClosesAt !== null && t.exited !== null && ms(t.exited) > ms(windowClosesAt),
  });
  return t;
}

/** Precedence: success, then the provider's own words, then the clocks. */
export function classifyCloseReason(f: {
  verified: boolean;
  providerError: boolean;
  timeoutReached: boolean;
  timedOut: boolean;
  containerStarted: boolean;
  replied: boolean;
  exitedAfterWindow: boolean;
}): MemberCloseReason {
  if (f.verified) return "submitted";
  if (f.providerError) return "provider-error";
  if (f.timeoutReached) return "opencode-timeout";
  if (f.timedOut) return "container-deadline";
  if (f.replied && f.exitedAfterWindow) return "window-closed";
  if (!f.containerStarted) return "no-container";
  return "container-exit";
}

function seconds(from: string | null, to: string | null): string {
  const a = ms(from);
  const b = ms(to);
  return Number.isFinite(a) && Number.isFinite(b) ? `${((b - a) / 1000).toFixed(1)}s` : "-";
}

/** The one-line job-log summary. Absolute UTC instants, then the deltas that matter. */
export function formatMemberTiming(t: MemberTiming): string {
  const v = (x: string | null) => x ?? "-";
  return [
    `[member-timing] ${t.memberId}`,
    `close=${t.closeReason}`,
    `reply=${t.reply}`,
    `exitCode=${t.exitCode ?? "-"}`,
    `container=${v(t.containerStart)}`,
    `adopted=${v(t.adopted)}`,
    `prompt=${v(t.promptSent)}`,
    `stream=${v(t.streamStart)}`,
    `firstByte=${v(t.firstByte)}${t.firstEventType ? `(${t.firstEventType})` : ""}`,
    `firstToken=${v(t.firstToken)}`,
    `tools=${t.toolCalls.length}`,
    `submitted=${v(t.submitted)}`,
    `exited=${v(t.exited)}`,
    `window=${v(t.windowClosesAt)}`,
    `timeoutMs=${t.timeoutMs ?? "-"}`,
    `attempts=${t.attempts}`,
    `streamToFirstToken=${seconds(t.streamStart, t.firstToken)}`,
    `streamToExit=${seconds(t.streamStart, t.exited)}`,
    `windowLeftAtPrompt=${seconds(t.promptSent, t.windowClosesAt)}`,
  ].join(" ");
}
