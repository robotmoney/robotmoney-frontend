// Issue 1814: the per-member timing line must answer "did the reply arrive
// late, or never, and what closed the run?" from the job log alone.
import { describe, expect, test } from "bun:test";
import {
  classifyCloseReason,
  formatMemberTiming,
  summarizeMemberTiming,
  type MemberTimingEvent,
} from "../../lib/swarm/member-timing.ts";

const ev = (timestamp: string, stream: string, message: string): MemberTimingEvent =>
  ({ timestamp, source: "agent", stream, message });
const tel = (hostAt: string, milestone: string, at: string, detail?: string) =>
  ev(hostAt, "stdout", `RM_TELEMETRY ${JSON.stringify({ version: 1, milestone, timestamp: at, timeoutMs: 120000, ...(detail ? { detail } : {}) })}`);

// The shape of the 2026-12-02 failure (run 46994526082): the stream request
// goes out, nothing comes back, the in-container bound fires.
const stalled: MemberTimingEvent[] = [
  ev("2026-12-02T23:42:36.000Z", "event", "member-agent process spawned"),
  ev("2026-12-02T23:42:37.000Z", "event", "member-agent container observed"),
  ev("2026-12-02T23:42:39.000Z", "stdout", 'RM_STAGE {"stage":"connect"}'),
  tel("2026-12-02T23:42:40.100Z", "inference_requested", "2026-12-02T23:42:40.000Z"),
  tel("2026-12-02T23:42:42.400Z", "provider_stream_requested", "2026-12-02T23:42:42.297Z"),
  tel("2026-12-02T23:44:40.100Z", "timeout_reached", "2026-12-02T23:44:40.000Z"),
  ev("2026-12-02T23:44:41.000Z", "stderr", "member-session-client failed: ... cause=timed-out"),
  ev("2026-12-02T23:44:41.500Z", "event", "member-agent process exited (code 1)"),
];

describe("summarizeMemberTiming", () => {
  test("a stalled stream reads reply=never and close=opencode-timeout, with every instant placed", () => {
    const t = summarizeMemberTiming("athena", stalled, { exitCode: 1, timedOut: false }, "2026-12-02T23:44:00.000Z");
    expect(t.closeReason).toBe("opencode-timeout");
    expect(t.reply).toBe("never");
    expect(t.containerStart).toBe("2026-12-02T23:42:37.000Z");
    expect(t.adopted).toBe("2026-12-02T23:42:39.000Z");
    expect(t.promptSent).toBe("2026-12-02T23:42:40.000Z");
    expect(t.streamStart).toBe("2026-12-02T23:42:42.297Z");
    expect(t.firstToken).toBeNull();
    expect(t.exited).toBe("2026-12-02T23:44:41.500Z");
    const line = formatMemberTiming(t);
    expect(line).toContain("[member-timing] athena close=opencode-timeout reply=never exitCode=1");
    expect(line).toContain("firstToken=-");
    expect(line).toContain("windowLeftAtPrompt=80.0s");
    expect(line).toContain("streamToExit=119.2s");
  });

  test("a late reply is told apart from no reply: after-window-close and window-closed", () => {
    const late = [
      ...stalled.slice(0, 5),
      tel("2026-12-02T23:44:10.100Z", "first_ndjson_event", "2026-12-02T23:44:10.000Z", "type=step_start"),
      tel("2026-12-02T23:44:20.100Z", "first_assistant_text_part", "2026-12-02T23:44:20.000Z"),
      tel("2026-12-02T23:44:21.100Z", "tool_call", "2026-12-02T23:44:21.000Z", "tool=bash"),
      ev("2026-12-02T23:44:30.000Z", "event", "member-agent process exited (code 1)"),
    ];
    const t = summarizeMemberTiming("boreas", late, { exitCode: 1, timedOut: false }, "2026-12-02T23:44:00.000Z");
    expect(t.reply).toBe("after-window-close");
    expect(t.closeReason).toBe("window-closed");
    expect(t.firstEventType).toBe("step_start");
    expect(t.toolCalls).toEqual(["2026-12-02T23:44:21.000Z"]);
    expect(formatMemberTiming(t)).toContain("streamToFirstToken=97.7s");
  });

  test("a verified submission is submitted and reply=in-window", () => {
    const ok = [
      ...stalled.slice(0, 5),
      tel("2026-12-02T23:43:00.100Z", "first_assistant_text_part", "2026-12-02T23:43:00.000Z"),
      ev("2026-12-02T23:43:05.000Z", "stdout", 'RM_RESULT {"memberId":"cygnus","verified":true}'),
      ev("2026-12-02T23:43:06.000Z", "event", "member-agent process exited (code 0)"),
    ];
    const t = summarizeMemberTiming("cygnus", ok, { exitCode: 0, timedOut: false }, "2026-12-02T23:44:00.000Z");
    expect(t.closeReason).toBe("submitted");
    expect(t.reply).toBe("in-window");
    expect(t.submitted).toBe("2026-12-02T23:43:05.000Z");
  });

  test("red control: an opened stream with no text is reply=never, not in-window", () => {
    const opened = [
      ...stalled.slice(0, 5),
      tel("2026-12-02T23:42:44.100Z", "first_ndjson_event", "2026-12-02T23:42:44.000Z", "type=step_start"),
      ...stalled.slice(5),
    ];
    const t = summarizeMemberTiming("athena", opened, { exitCode: 1, timedOut: false }, "2026-12-02T23:44:00.000Z");
    expect(t.firstEventType).toBe("step_start");
    expect(t.reply).toBe("never");
    expect(t.closeReason).toBe("opencode-timeout");
  });

  test("the provider's error line is kept whole and outranks the clock", () => {
    const body = "level=ERROR message=\"stream error\" error.error=\"UnknownError: Unexpected server error\" " + "x".repeat(2000);
    const t = summarizeMemberTiming("draco", [
      ...stalled.slice(0, 5),
      tel("2026-12-02T23:43:10.100Z", "primary_provider_error", "2026-12-02T23:43:10.000Z", "UnknownError: Unexpected server error"),
      tel("2026-12-02T23:43:10.100Z", "provider_error_raw", "2026-12-02T23:43:10.000Z", body),
      tel("2026-12-02T23:44:40.100Z", "timeout_reached", "2026-12-02T23:44:40.000Z"),
    ], { exitCode: 1, timedOut: false });
    expect(t.closeReason).toBe("provider-error");
    expect(t.providerErrors).toEqual([body]);
    expect(t.reply).toBe("never");
  });

  test("red control: the classifier does not call a stall a window close, nor a harness kill an OpenCode timeout", () => {
    const base = {
      verified: false, providerError: false, timeoutReached: false, timedOut: false,
      containerStarted: true, replied: false, exitedAfterWindow: true,
    };
    // Exited after the window with NO reply: a stall, not a window close.
    expect(classifyCloseReason(base)).toBe("container-exit");
    expect(classifyCloseReason({ ...base, timedOut: true })).toBe("container-deadline");
    expect(classifyCloseReason({ ...base, timeoutReached: true, timedOut: true })).toBe("opencode-timeout");
    expect(classifyCloseReason({ ...base, containerStarted: false, exitedAfterWindow: false })).toBe("no-container");
    // Malformed client lines are ignored rather than read as milestones.
    const t = summarizeMemberTiming("themis", [ev("2026-12-02T23:42:39.000Z", "stdout", "RM_TELEMETRY {not json")], { exitCode: 1, timedOut: false });
    expect(t.promptSent).toBeNull();
    expect(t.closeReason).toBe("no-container");
  });
});
