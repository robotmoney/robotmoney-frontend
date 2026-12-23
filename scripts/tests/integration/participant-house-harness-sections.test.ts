// Issue 1974: a house take written in sections, through the real runTake and
// the real harness entrypoint on a stub OpenCode.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { runTakeHarness } from "../../agent/participant/agent-harness.ts";
import { takeSlot } from "../../agent/participant/harness-slot.ts";
import { runTake, runTimeLeft } from "../../agent/participant/take-runner.ts";
import { analysts, cleanup as closeProxies, proxy } from "../support/harness-slot-proxy.ts";
import { api, authors, cleanup, dir, events, goodDraft, houseConfig, joined, sectionFiles, stubOpenCode, work } from "../support/house-harness.ts";

afterEach(cleanup);
afterEach(closeProxies);

const LONG = "x".repeat(300); // 09-limit.txt takes 250
const LONG_TIME = { takeTimeoutMs: 120_000 };

describe("a house take in sections", () => {
  test("the ten files are joined in order, and a text in draft.json is not used", async () => {
    const a = api();
    const { bin, calls } = stubOpenCode([authors({ ...goodDraft(), body: "the draft's own text" })]);
    const out = await runTake(houseConfig(bin), work);
    expect(out).toMatchObject({ submission: "submitted", usage: { totalTokens: 1_000, gate: { result: "pass", retry: false } } });
    expect(a.submits[0]!.body).toBe(joined());
    expect(a.memos[0]!.body).toBe(joined());
    expect(calls()).toHaveLength(1);
  }, 30_000);

  test("one section too long: only it is rewritten, once, in the same session; the draft and the other nine are what the first run wrote", async () => {
    const a = api();
    const { bin, calls } = stubOpenCode([
      authors(goodDraft(), sectionFiles({ "09-limit.txt": LONG })),
      // The rewrite also tries to change what it must not.
      `[ -e sections/09-limit.txt ] && exit 9\n${authors({ ...goodDraft(), stance: "bullish" }, { "09-limit.txt": "10 pp, inside.", "02-research.txt": "changed" }, 300)}`,
    ]);
    const out = await runTake(houseConfig(bin, LONG_TIME), work);
    expect(out.reason).toBeUndefined();
    // Both runs are counted, each once.
    expect(out).toMatchObject({ submission: "submitted", usage: { totalTokens: 1_300, toolCalls: 2, gate: { retry: false } } });
    expect(a.submits[0]!.body).toBe(joined(sectionFiles({ "09-limit.txt": "## Limit\n10 pp, inside." })));
    expect(a.submits[0]!.stance).toBe(goodDraft().stance);
    const [first, second] = calls();
    expect(calls()).toHaveLength(2);
    expect(first).not.toContain("--session");
    expect(second!.slice(second!.indexOf("--session"), second!.indexOf("--session") + 2)).toEqual(["--session", "ses_stub"]);
    expect(second!.at(-1)).toContain("./sections/09-limit.txt (## Limit) is 309 characters; its limit is 250, heading included");
    expect(second!.at(-1)).not.toContain("02-research.txt");
  }, 30_000);

  test("a section still wrong after its one rewrite ends the take: no gate retry, no third run, and the seat says which and why", async () => {
    const a = api();
    const { bin, calls } = stubOpenCode([authors({ ...goodDraft(), limitPp: 40 }, sectionFiles({ "09-limit.txt": LONG, "10-challenge.txt": null }))]);
    const out = await runTake(houseConfig(bin, LONG_TIME), work);
    // The rewrite wrote the same long limit section, and the constructed run never writes the tenth.
    expect(out).toMatchObject({ oneShot: "ok", submission: null, usage: { totalTokens: 2_000, gate: { retry: false } } });
    expect(out.usage!.gate!.result).toContain("## Limit (09-limit.txt) is 309 characters; its limit is 250, heading included; ## Challenge (10-challenge.txt) is missing");
    expect(a.submits).toHaveLength(0);
    expect(a.memos).toHaveLength(0);
    expect(calls().map((c) => c.includes("--session"))).toEqual([false, true]);
  }, 40_000);

  test("good sections and a draft the gate refuses: the retry runs, and its own bad sections get no rewrite", async () => {
    const a = api();
    const { bin, calls } = stubOpenCode([authors({ ...goodDraft(), limitPp: 40 }), authors(goodDraft(), sectionFiles({ "09-limit.txt": LONG }))]);
    const out = await runTake(houseConfig(bin, LONG_TIME), work);
    expect(out).toMatchObject({ submission: null, usage: { totalTokens: 2_000, gate: { retry: true } } });
    expect(out.reason).toContain("check 13 (sections)");
    expect(a.submits).toHaveLength(0);
    expect(calls().map((c) => c.includes("--session"))).toEqual([false, false]);
  }, 40_000);

  test("one slot for the whole take: another seat gets it only after the rewrite, the gate and the retry", async () => {
    const a = api();
    const { url } = await proxy({ harnessSlots: 1, harnessJudgeSlots: 0 });
    const { bin, calls } = stubOpenCode([
      authors({ ...goodDraft(), limitPp: 40 }, sectionFiles({ "09-limit.txt": LONG })),
      `sleep 1\n${authors(goodDraft(), { "09-limit.txt": "10 pp." })}`,
      `sleep 1\n${authors(goodDraft())}`,
    ]);
    const taking = runTake(houseConfig(bin, { ...LONG_TIME, egress: { url, token: analysts[0]! } }), work);
    for (let i = 0; i < 400 && calls().length === 0; i += 1) await Bun.sleep(25);
    let filed = -1;
    const other = takeSlot({ url, token: analysts[1]! }).then((s) => { filed = a.submits.length; s.release(); });
    const out = await taking;
    await other;
    expect(out.submission).toBe("submitted");
    expect(calls()).toHaveLength(3);
    expect(filed).toBe(1);
  }, 40_000);
});

describe("the harness alone", () => {
  const run = async (bin: string, timeoutMs: number, minRewriteMs: number) => {
    const cfg = houseConfig(bin);
    const out: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = (...x: unknown[]) => void out.push(x.join(" "));
    console.error = () => {};
    try {
      const ws = join(dir(), "ws");
      mkdirSync(ws);
      const code = await runTakeHarness({
        RM_WORKSPACE: ws, RM_PERSONA: "athena", RM_INFERENCE_WIRE_ID: "kimi-k3", RM_INFERENCE_KEY: "k", RM_MEMBER_ID: "m", RM_SESSION_ID: "s", RM_SUBJECT_ID: "x", RM_SESSION_DATE: "2026-12-22",
        RM_SKILLS_PATH: cfg.skillsPath, RM_HARNESS_TIMEOUT_MS: String(timeoutMs),
      }, bin, minRewriteMs);
      const last = (tag: string) => JSON.parse(out.filter((l) => l.startsWith(`${tag} `)).at(-1)!.slice(tag.length + 1));
      return { code, usage: last("RM_TAKE_USAGE"), draft: last("RM_TAKE_DRAFT") };
    } finally {
      [console.log, console.error] = [log, error];
    }
  };

  test("a rewrite that times out is stopped inside the run's own time, its spend is counted, and the gate is told what is still wrong", async () => {
    const started = Date.now();
    const { bin } = stubOpenCode([authors(goodDraft(), sectionFiles({ "09-limit.txt": LONG })), `${events(300)}\nexec sleep 30`]);
    const r = await run(bin, 3_000, 500);
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(r.code).toBe(0);
    expect(r.usage.totalTokens).toBe(1_300);
    // The failed rewrite comes first, because the take's reason is cut at its end.
    expect(r.draft.sectionProblems).toEqual([expect.stringMatching(/^the rewrite timed out: /), "## Limit (09-limit.txt) is missing"]);
    expect(r.draft).not.toHaveProperty("body");
  }, 20_000);

  test("with too little time left no rewrite starts", async () => {
    const { bin, calls } = stubOpenCode([authors(goodDraft(), sectionFiles({ "09-limit.txt": LONG }))]);
    const r = await run(bin, 30_000, 60_000);
    expect(calls()).toHaveLength(1);
    expect(r.draft.sectionProblems[0]).toContain("is 309 characters");
  }, 20_000);
});

test("no run outlives the take's one deadline, and none gets more than its own timeout", () => {
  const at = 1_000_000;
  expect(runTimeLeft(900_000, at + 1_800_000, at)).toBe(900_000);
  expect(runTimeLeft(900_000, at + 700_000, at)).toBe(700_000);
  expect(() => runTimeLeft(900_000, at + 29_999, at)).toThrow("too_late: 30 s are left of this take's time");
});
