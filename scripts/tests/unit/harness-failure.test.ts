// Issue 1976: a failed harness run says why, for an analyst's take, its gate retry,
// its rewrite and a judge. On stage a judge run said "the agent harness exited 1: ".
// The error event is one the pinned OpenCode 1.18.1 printed for a refused model call.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROUTES } from "@robotmoney/contract";
import { buildHarnessConfig, runHarness } from "../../agent/participant/agent-harness.ts";
import { cutWords, FAILURE_MAX, harnessFailure, TrailReader } from "../../agent/participant/harness-failure.ts";
import { judgeOne, runJudgeClient, type JudgeClientConfig, type PendingJudging } from "../../agent/participant/judge-client.ts";
import { runTake } from "../../agent/participant/take-runner.ts";
import { classify, inventory, inventoryVerdict, validateRules } from "../../lib/gate/log-inventory.ts";
import { api, authors, cleanup, goodDraft, houseConfig, sectionFiles, stubOpenCode, work } from "../support/house-harness.ts";

afterEach(cleanup);
/** Where the judges of this file run. */
const ROOT = mkdtempSync(join(tmpdir(), "judge-root-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const LEAK = "constructed-take-text";
const errorEvent = (data: Record<string, unknown> = {}, name = "APIError") => JSON.stringify({ type: "error", timestamp: 1, sessionID: "ses_x", error: { name, data: { message: `Provider said ${LEAK}: the socket connection was closed`, statusCode: 502, isRetryable: false, responseBody: JSON.stringify({ error: { message: LEAK, type: "server_error" } }), ...data } } });
const tool = (name: string, status: string) => JSON.stringify({ type: "tool_use", part: { type: "tool", tool: name, state: { status, input: { filePath: LEAK }, output: LEAK } } });
const step = JSON.stringify({ type: "step_finish", part: { tokens: { input: 1, output: 1 } } });
const WHY = "exited 1: error event APIError HTTP 502 (server_error), message of 69 characters: socket connection was closed; before the end: tool_use read completed 0 s, step_finish 0 s, error 0 s; stderr empty; 3 events, 1 finished steps";
/** Shell of a run that prints two events and an error, and exits 1 with an empty stderr. */
const fails = [tool("read", "completed"), step, errorEvent()].map((e) => `cat <<'EV'\n${e}\nEV`).join("\n") + "\nexit 1";

describe("the line", () => {
  test("times and tool states come from the last four events, and the totals from all", () => {
    let t = 0;
    const r = new TrailReader(() => t);
    r.push(`${step}\n${step}\n${tool("bash", "error")}\n${tool("read", "completed")}\n{"type":"step_`);
    t = 10_000;
    r.push(`start"}\n`);
    t = 190_000;
    r.push(errorEvent({ statusCode: undefined, responseBody: undefined, message: "strange" }, "UnknownError"));
    t = 191_000;
    expect(harnessFailure({ status: "crashed", exitCode: 1, stderr: "", trail: r.end() })).toBe("exited 1: error event UnknownError, message of 7 characters with no known phrase; before the end: tool_use bash error 191 s, tool_use read completed 191 s, step_start 181 s, error 0 s; stderr empty; 6 events, 5 finished steps".replace("5 finished", "2 finished"));
  });

  test("the absence of an error event, a signal, a timeout and a run with no event are said", () => {
    const none = new TrailReader().end();
    expect(harnessFailure({ status: "crashed", exitCode: null, signal: "SIGKILL", stderr: " oh no\n", trail: none })).toBe("was killed by SIGKILL: no error event; no event at all; stderr: oh no; 0 events, 0 finished steps");
    expect(harnessFailure({ status: "timeout", exitCode: null, signal: "SIGTERM", stderr: "", trail: none })).toStartWith("timed out: no error event");
  });

  test("a context overflow is named even when the run went on and ended on another error", () => {
    const r = new TrailReader();
    r.push(`${errorEvent({ message: "This model's maximum context length is 1048576 tokens", statusCode: 400, responseBody: undefined }, "ContextOverflowError")}\n${step}\n${errorEvent({ message: "compaction", statusCode: undefined, responseBody: undefined }, "UnknownError")}\n`);
    expect(harnessFailure({ status: "crashed", exitCode: 1, stderr: "", trail: r.end() })).toStartWith("exited 1: the model's context ran over; first error event ContextOverflowError HTTP 400, message of 53 characters: context length, maximum context; last error event UnknownError, message of 10 characters with no known phrase; before the end:");
  });

  test("names and codes of another shape are not carried, and the line is bounded", () => {
    const r = new TrailReader();
    r.push(`${errorEvent({ code: `x ${LEAK}`, message: LEAK.repeat(9_000) }, `bad ${LEAK}`)}\n`);
    const line = harnessFailure({ status: "crashed", exitCode: 1, stderr: "word ".repeat(5_000), trail: r.end() });
    expect(line).toContain("error event with no name");
    expect(line).not.toContain(LEAK);
    expect(line.length).toBeLessThanOrEqual(FAILURE_MAX);
  });

  test("a cut drops the word it goes through, so no part of a key is left", () => {
    const key = "sk-constructed-0123456789";
    for (let max = 1; max < 40; max++) for (const keep of ["start", "end"] as const) {
      const cut = cutWords(keep === "start" ? `ten chars ${key} tail` : `head ${key} ten chars`, max, keep);
      expect(cut.length).toBeLessThanOrEqual(max);
      if (!cut.includes(key)) expect(cut).not.toMatch(/sk-|6789/);
    }
  });
});

test("the error event is kept from a run whose output is over the 8 MiB the report reads, and the key is redacted across two writes", async () => {
  const ws = mkdtempSync(join(tmpdir(), "fail-"));
  try {
    const { bin } = stubOpenCode([`head -c 9000000 /dev/zero | tr '\\0' 'x'; echo\nprintf 'key stub-' >&2; sleep 0.2; printf 'key-123 end' >&2\n${fails}`]);
    const r = await runHarness({ workspace: ws, model: "kimi-k3", apiKey: "stub-key-123", prompt: "p", skillsPath: ws, skills: [], timeoutMs: 20_000, executable: bin });
    expect(r.stderr).toBe("key [redacted] end");
    expect(harnessFailure(r)).toContain("error event APIError HTTP 502");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}, 30_000);

test("a run that exits 0 after a context overflow is a failed run", async () => {
  const ws = mkdtempSync(join(tmpdir(), "over-"));
  try {
    const { bin } = stubOpenCode([`cat <<'EV'\n${errorEvent({ message: "maximum context length" }, "ContextOverflowError")}\n${step}\nEV`]);
    const r = await runHarness({ workspace: ws, model: "kimi-k3", apiKey: "stub-key-123", prompt: "p", skillsPath: ws, skills: [], timeoutMs: 20_000, executable: bin });
    expect(r).toMatchObject({ status: "crashed", exitCode: 0 });
    expect(harnessFailure(r)).toStartWith("exited 0: the model's context ran over; error event ContextOverflowError");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

describe("where it is said", () => {
  test("a take, and a gate retry that fails after its refusal", async () => {
    api();
    const first = await runTake(houseConfig(stubOpenCode([fails]).bin), work);
    expect(first).toMatchObject({ oneShot: "crashed", submission: null });
    expect(first.reason).toContain(`the agent harness ${WHY}`);
    const retry = await runTake(houseConfig(stubOpenCode([authors({ ...goodDraft(), limitPp: 40 }), fails]).bin), work);
    expect(retry.reason).toStartWith("final gate refused the draft: check 5 (limit_pp)");
    expect(retry.reason).toContain(`the retry then the agent harness ${WHY}`);
    expect(first.reason! + retry.reason!).not.toContain(LEAK);
  }, 30_000);

  test("a rewrite of sections", async () => {
    api();
    const { bin } = stubOpenCode([authors(goodDraft(), sectionFiles({ "09-limit.txt": "x".repeat(300) })), fails]);
    const out = await runTake(houseConfig(bin, { takeTimeoutMs: 120_000 }), work);
    expect(out.final).toBe(true);
    expect(out.reason).toContain("check 13 (sections): the rewrite exited 1: error event APIError HTTP 502");
    expect(out.reason).not.toContain(LEAK);
  }, 30_000);

  const SESSION = "0f33fd61-0899-4e66-a7ce-06f5914959c4";
  const input = { sessionId: SESSION, date: "2026-12-23", subjectId: "s", brief: {}, takes: [{ member_id: "m-a", revision: 1, stance: "neutral", confidence: 0.5, body: LEAK, weights: null }] } as unknown as PendingJudging["input"];
  const item = (ms: number) => ({ sessionId: SESSION, subjectId: "s", date: "2026-12-23", judgingDeadlineAt: new Date(Date.now() + ms).toISOString(), input, model: "kimi-k3" }) as unknown as PendingJudging;
  const config = { workspaceRoot: ROOT, apiUrl: "http://api.test", name: "ledgerlaw", token: "t", memberId: "m", apiKey: "stub-key-123", endpoint: "http://models.test/v1", timeoutMs: 20_000, seatModel: "kimi-k3", skillsPath: join(import.meta.dir, "../../../frontend/public/skills"), persona: { handle: "ledgerlaw", version: 1, role: "judge", judgeBlock: "block" }, retryBaseMs: 1, reconnectMs: 1 } as unknown as JudgeClientConfig;

  test("a judge, and one stopped by its timeout", async () => {
    const run = (shell: string, timeoutMs: number) => judgeOne({ ...config, timeoutMs }, item(600_000), { runHarnessImpl: (o) => runHarness({ ...o, executable: stubOpenCode([shell]).bin }) });
    expect(await run(fails, 20_000)).toMatchObject({ kind: "refused", reason: "runner", detail: `the agent harness ${WHY}` });
    const late = await run(`echo '${step}'; sleep 30`, 1_000);
    expect(late).toMatchObject({ reason: "model_timeout" });
    expect((late as { detail: string }).detail).toMatch(/^no answer within 1000 ms: the agent harness timed out: no error event; before the end: step_finish [01] s; stderr empty; 1 events, 1 finished steps$/);
  }, 30_000);

  test("a judge's run never summarises its conversation and may answer at length, and an analyst's keeps the defaults", async () => {
    let judges: unknown = "no run";
    let cap = "";
    await judgeOne(config, item(600_000), { runHarnessImpl: async (o) => {
      const r = await runHarness({ ...o, executable: stubOpenCode(['echo "$OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX" > answer-cap; exit 1']).bin });
      cap = readFileSync(join(o.workspace, "answer-cap"), "utf8").trim();
      judges = JSON.parse(readFileSync(join(o.workspace, ".opencode-seat.json"), "utf8")).compaction;
      return r;
    } });
    expect(judges).toEqual({ auto: false, prune: false });
    // OpenCode's own cap of 32,000 left a judge no room for its text.
    expect(cap).toBe("64000");
    expect(buildHarnessConfig({ model: "kimi-k3" }).compaction).toBeUndefined();
  });

  test("none of it reaches the judge's next prompt, and the release log gates count the refusal once, as before", async () => {
    const prompts: string[] = [];
    const lines: string[] = [];
    const ctl = new AbortController();
    let t = Date.now();
    await runJudgeClient(config, ctl.signal, {
      fetchImpl: (async (url: string | URL | Request) => new URL(String(url)).pathname === ROUTES.swarm.participants.judgeSubscribe
        ? new Response(`event: pending\ndata: ${JSON.stringify({ pending: [item(600_000)] })}\n\n`.repeat(3)) : Response.json({ ok: true })) as unknown as typeof fetch,
      now: () => (t += 5_000),
      log: (m) => { lines.push(`[judge:ledgerlaw] ${m}`); if (m === "subscription closed") ctl.abort(); },
      runHarnessImpl: async (o) => { prompts.push(o.prompt); return runHarness({ ...o, executable: stubOpenCode([fails]).bin }); },
    });
    expect(prompts.length).toBeGreaterThan(1);
    expect(new Set(prompts).size).toBe(1);
    const refused = lines.filter((l) => l.includes('"kind":"refused"'));
    expect(refused[0]).toContain("error event APIError");
    const rules = validateRules(JSON.parse(readFileSync(join(import.meta.dir, "../../lib/gate/log-classifications.json"), "utf8")));
    const grade = (texts: string[], source: string) => classify(inventory(source, texts.map((text) => ({ ts: null, text }))), rules);
    const old = `[judge:ledgerlaw] {"kind":"refused","sessionId":"${SESSION}","reason":"runner","detail":"the agent harness exited 1: "}`;
    for (const texts of [[old], refused]) {
      const groups = grade(texts, "x-participant-judge-ledgerlaw-1");
      expect(groups.map((g) => [g.level, g.rule])).toEqual([["ERROR", null]]);
      expect(inventoryVerdict(groups, "post-release", "v0.14.0").failures).toHaveLength(1);
    }
    // A failed rewrite is inside a section refusal, which the gates know.
    const seat = `[agent:athena] {"sessionId":"${SESSION}","memberId":"${SESSION}","oneShot":"ok","submission":null,"durationMs":5,"reason":"final gate refused the draft: check 13 (sections): the rewrite ${WHY}"}`;
    expect(grade([seat], "x-participant-agent-athena-1").map((g) => g.rule?.id)).toEqual(["external-house-take-gate-refused"]);
  }, 30_000);
});
