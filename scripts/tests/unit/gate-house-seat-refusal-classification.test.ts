// The lines a house seat logs when the runner refuses its model's work (issue 1976): a final gate or section refusal,
// a judge's `answer_refused` or `inputs_unread`, and the `gave up on` line after each. None is a platform fault, so
// none fails the gate, and the report still lists each with its count.
// The lines come from the participant's own loops, so a changed line fails here before it fails a release.
// RED CONTROLS: a report id refusal, a crash, a seat that kept failing and an unknown line stay unclassified and fail.
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROUTES } from "@robotmoney/contract";
import type { HarnessRunResult } from "../../agent/participant/agent-harness.ts";
import { runJudgeClient, type JudgeClientConfig, type PendingJudging } from "../../agent/participant/judge-client.ts";
import { runParticipantLoop, type ParticipantConfig } from "../../agent/participant/main.ts";
import { MIN_JUDGE_RUN_MS, timeLeftFor } from "../../agent/participant/harness-slot.ts";
import { SpendCap } from "../../agent/participant/spend-cap.ts";
import type { TakeOutcome } from "../../agent/participant/take-runner.ts";
import { classify, inventory, inventoryVerdict, renderInventory, validateRules } from "../../lib/gate/log-inventory.ts";
import { readsEverything } from "../support/judge-reads.ts";

const read = (path: string) => readFileSync(join(import.meta.dir, "../..", path), "utf8");
const rules = validateRules(JSON.parse(read("lib/gate/log-classifications.json")));
const AGENT = "rm_smoke_stack_d8f827cd30-participant-agent-evenfold-1";
const JUDGE = "rm_smoke_stack_d8f827cd30-participant-judge-ledgerlaw-1";
const SESSION = "ef458289-2d59-4dd7-9f9b-2649bd996245";
const MEMBER = "32303794-fa94-4405-a77e-35aaa1e9f3bf";
const groupsOf = (lines: readonly string[], source: string) => classify(inventory(source, lines.map((text) => ({ ts: null, text }))), rules);
const idsOf = (lines: readonly string[], source: string) => groupsOf(lines, source).map((g) => g.rule?.id ?? null);
const failuresOf = (lines: readonly string[], source: string) => {
  const per = (["baseline", "post-release"] as const).map((mode) => inventoryVerdict(groupsOf(lines, source), mode, "v0.14.0").failures.length);
  expect(per[0]).toBe(per[1]!);
  return per[0]!;
};

/** What the agent loop logs when each take of one session ends as `outcomes` say, keys in the order take-runner.ts `report` writes them. */
async function agentLines(...outcomes: Partial<TakeOutcome>[]): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "rm-gate-seat-"));
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((m: unknown) => { lines.push(String(m)); });
  const ctl = new AbortController();
  let runs = 0;
  let polls = 0;
  try {
    await runParticipantLoop({ apiUrl: "http://api:8787", name: "evenfold", kind: "agent", memberId: MEMBER, token: "t", harness: true, pollIntervalMs: 1, takeTimeoutMs: 1, takeCommand: ["true"], workspaceRoot: dir } as unknown as ParticipantConfig, ctl.signal, {
      diagnose: async () => ({ apiReachable: true, tokenValid: true, serverMemberId: MEMBER, identityMatchesRoster: true }),
      resend: async () => [],
      poll: async () => { if (++polls > 8) ctl.abort(); return { sessionId: SESSION, subjectId: "robotmoney-allocation", date: "2026-12-23" }; },
      runTake: async () => ({ sessionId: SESSION, memberId: MEMBER, oneShot: "ok", submission: null, durationMs: 412345, ...outcomes[Math.min(runs++, outcomes.length - 1)] }) as TakeOutcome,
      sleep: async () => {},
      spendCap: new SpendCap({ cap: 1_000_000, log: () => {} }),
    });
  } finally {
    spy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
  return lines;
}

// final-gate.ts writes the start of every refusal; a take with section problems is refused as check `sections`.
const GATE = "final gate refused the draft: check 9 (limits): gapPp 31.2 is over the persona's limitPp 30 (the second refusal: nothing is filed)";
const SECTIONS = `final gate refused the draft: check 11 (sections): ${"risks.md is 1400 characters, over its limit of 1000; ".repeat(9)}`.slice(0, 400);
const REPORT_ID = "reportSnapshotId does not match this session's brief (expected 1787)";
const GATE_RULE = "external-house-take-gate-refused";
const GAVE_UP_RULE = "external-house-take-gave-up";

describe("a house analyst's take refused by the runner", () => {
  test("the fixtures start as final-gate.ts starts every refusal", () => {
    expect(read("agent/participant/final-gate.ts")).toContain("`final gate refused the draft: ${failing.map((c) => `check ${c.n} (${c.name}): ${c.reason}`)");
  });

  for (const [name, reason] of [["final gate", GATE], ["section", SECTIONS]] as const) {
    test(`a ${name} refusal and its give-up line are classified and do not fail`, async () => {
      const lines = await agentLines({ reason, final: true, usage: { model: "deepseek/v4-flash", totalTokens: 900_000 } as TakeOutcome["usage"] });
      expect(lines).toHaveLength(2);
      expect(idsOf(lines, AGENT).sort()).toEqual([GATE_RULE, GAVE_UP_RULE]);
      expect(failuresOf(lines, AGENT)).toBe(0);
    });
  }

  test("ten refused seats stay visible: the report lists each line with its count", async () => {
    const lines = await agentLines({ reason: GATE, final: true });
    const report = renderInventory(groupsOf(Array(10).fill(lines).flat(), AGENT)).join("\n");
    for (const id of [GATE_RULE, GAVE_UP_RULE]) expect(report).toMatch(new RegExp(`\\| ERROR \\| 10 \\|.*external: \`${id}\``));
  });

  test("a refusal after an earlier timeout is classified too", async () => {
    const lines = await agentLines({ oneShot: "timeout", reason: "no answer" }, { reason: GATE, final: true });
    expect(lines.at(-1)).toContain("after 2 failed attempt(s)");
    expect(failuresOf(lines, AGENT)).toBe(0);
  });

  test("RED CONTROL: a report id refusal stays unclassified and fails, though its give-up line is known", async () => {
    const lines = await agentLines({ submission: "refused", reason: REPORT_ID });
    expect(idsOf(lines, AGENT).sort()).toEqual([GAVE_UP_RULE, null]);
    expect(groupsOf(lines, AGENT).find((g) => g.rule === null)!.sample).toContain("reportSnapshotId");
    expect(failuresOf(lines, AGENT)).toBe(1);
    // Beside a gate refusal it keeps its own group, in either order.
    const gate = await agentLines({ reason: GATE, final: true });
    for (const both of [[...gate, ...lines], [...lines, ...gate]]) expect(failuresOf(both, AGENT)).toBe(1);
  });

  test("RED CONTROL: a crash, a crashed retry, a seat that failed five times and an unknown line fail", async () => {
    expect(failuresOf(await agentLines({ oneShot: "crashed", reason: `${GATE}; the retry then exited 1` }), AGENT)).toBeGreaterThan(0);
    const five = (await agentLines({ oneShot: "timeout", reason: "no answer" })).filter((l) => l.includes("gave up on"));
    expect(five[0]).toContain("after 5 failed attempt(s)");
    expect(idsOf(five, AGENT)).toEqual([null]);
    const one = (await agentLines({ reason: GATE, final: true })).filter((l) => l.includes("gave up on"));
    for (const both of [[...five, ...one], [...one, ...five]]) expect(failuresOf(both, AGENT)).toBe(1);
    expect(failuresOf(["[agent:evenfold] an error nobody has seen before"], AGENT)).toBe(1);
  });

  test("RED CONTROL: the same lines from another container fail", async () => {
    expect(failuresOf(await agentLines({ reason: GATE, final: true }), "rm_smoke_stack_d8f827cd30-api-1")).toBe(2);
  });
});

/** What a persona judge's client logs over eight frames of one session, each answer read or not read in full. */
async function judgeLines(o: { reads: boolean; status?: number }): Promise<string[]> {
  const input = { takes: [{ member_id: "m-a", body: "a take" }] } as unknown as PendingJudging["input"];
  const deadline = Date.parse("2026-12-23T13:07:00Z");
  const item = { sessionId: SESSION, judgingDeadlineAt: new Date(deadline).toISOString(), input, model: "kimi-k3" } as unknown as PendingJudging;
  const config = { apiUrl: "http://api:8787", name: "ledgerlaw", token: "t", memberId: MEMBER, seatModel: "kimi-k3", skillsPath: "/skills", persona: { handle: "ledgerlaw", version: 1, role: "judge", judgeBlock: "block" }, retryBaseMs: 1, reconnectMs: 1 } as unknown as JudgeClientConfig;
  const lines: string[] = [];
  const ctl = new AbortController();
  let t = deadline - 600_000;
  await runJudgeClient(config, ctl.signal, {
    fetchImpl: (async (url: string | URL | Request) => new URL(String(url)).pathname === ROUTES.swarm.participants.judgeSubscribe
      ? new Response(`event: pending\ndata: ${JSON.stringify({ pending: [item] })}\n\n`.repeat(8), { status: o.status ?? 200 })
      : Response.json({ ok: true })) as unknown as typeof fetch,
    now: () => (t += 5_000),
    log: (m) => { lines.push(`[judge:ledgerlaw] ${m}`); if (m === "subscription closed") ctl.abort(); },
    runHarnessImpl: async (h) => ({ status: "ok", exitCode: 0, stderr: "", durationMs: 1, report: { toolCalls: 2, inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0, steps: 1, texts: ["no"], toolOutputs: o.reads ? readsEverything(h.workspace) : [] } }) as HarnessRunResult,
  });
  return lines.filter((l) => /refused/.test(l));
}

describe("a house judge's answer refused before it is sent", () => {
  for (const [reason, reads] of [["answer_refused", true], ["inputs_unread", false]] as const) {
    test(`${reason} and its give-up line are classified and do not fail`, async () => {
      const lines = await judgeLines({ reads });
      expect(lines).toHaveLength(3);
      expect(lines[0]).toContain(`"reason":"${reason}"`);
      expect(groupsOf(lines, JUDGE).map((g) => [g.rule?.id, g.count])).toEqual([["external-house-judge-answer-refused", 2], ["external-house-judge-gave-up", 1]]);
      expect(failuresOf(lines, JUDGE)).toBe(0);
    });
  }

  test("a judge with too little time left starts no run: classified. RED CONTROL: a harness that did not start for another reason fails", () => {
    const late = (() => { try { timeLeftFor(780_000, 77_000, 0, MIN_JUDGE_RUN_MS); return ""; } catch (err) { return (err as Error).message; } })();
    expect(late).toStartWith("too_late: 77 s are left");
    const line = (why: string) => `[judge:ledgerlaw] ${JSON.stringify({ kind: "refused", sessionId: SESSION, reason: "runner", detail: `the agent harness did not start: ${why}` })}`;
    expect(idsOf([line(late)], JUDGE)).toEqual(["external-house-judge-too-late"]);
    expect(failuresOf([line(late)], JUDGE)).toBe(0);
    expect(failuresOf([line("spawn opencode ENOENT")], JUDGE)).toBe(1);
    expect(failuresOf([line(late), line(late).replace("did not start: too_late: 77 s are left before the deadline, too few for a useful run", "exited 1: the model's context ran over")], JUDGE)).toBe(1);
  });

  test("RED CONTROL: another refusal, five failed attempts and another container fail", async () => {
    const lines = await judgeLines({ reads: true });
    for (const other of ["runner", "credential_rejected", "model_disallowed"]) expect(failuresOf([lines[0]!.replace("answer_refused", other)], JUDGE)).toBe(1);
    const gaveUp = lines.at(-1)!;
    const kept = gaveUp.replace("2 attempts (2 refused", "5 attempts (0 refused");
    expect(kept).not.toBe(gaveUp);
    for (const both of [[gaveUp, kept], [kept, gaveUp]]) expect(failuresOf(both, JUDGE)).toBe(1);
    expect(failuresOf(lines, AGENT)).toBe(2);
  });
});
