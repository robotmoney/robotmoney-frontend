// v0.14.0 version check `house-seats` (issue 1918, D103, D104; scripts/release/version-checks/v0.14.0/house-seats.ts).
// Its logic is a pure function of an Observation, tested here with CONSTRUCTED TEST DATA: the take payload is
// scripts/tests/fixtures/house-take/constructed-draft.json (labelled constructed, not model output), the usage records
// are built by hand from the fields the participant records, and the receipt is the contract's own 1.1 fixture. No model
// service runs. That a real model fills these records, and that three real daily sessions pass, is the release's stage
// run (issue 1912), not this file. Each requirement has a passing case and a red control that names the seat and the date.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgentModel } from "../../lib/model-registry.ts";
import type { VersionCheckContext } from "../../release/version-check.ts";
import houseSeats, {
  DEFAULT_SESSIONS, PREDATING, decide, nextDay, receiptProblems, recheckOf, sessionsAsked, sizing, usageProblems, viewProblems,
  type JudgementObs, type Observation, type SessionObs, type TakeObs,
} from "../../release/version-checks/v0.14.0/house-seats.ts";

const root = join(import.meta.dir, "..", "..", "..");
const read = (p: string) => JSON.parse(readFileSync(join(root, p), "utf8"));
const DRAFT = read("scripts/tests/fixtures/house-take/constructed-draft.json").draft as Record<string, unknown>;
const RECEIPT = read("contract/src/__fixtures__/consensus-receipt.valid-1.1.json");
const model = (selector: string) => resolveAgentModel({ AGENT_MODEL: selector });
const M = { deepseek: model("deepseek/v4-flash"), kimi: model("kimi/k2.7-code"), claude: model("claude/sonnet-5") };
const ANALYSTS = Array.from({ length: 10 }, (_, i) => `house-a${i + 1}`);
const JUDGES = ["house-j1", "house-j2", "themis"];
const DATES = ["2026-12-20", "2026-12-21", "2026-12-22"];
const sid = (date: string) => `00000000-0000-4000-8000-${date.replaceAll("-", "").padStart(12, "0")}`;
const FRAMEWORK = "2026-12-01";
// Four, four and two analysts per family; the judges on three different families.
const analystModel = (i: number) => (i < 4 ? M.deepseek : i < 8 ? M.kimi : M.claude);
const judgeModel: Record<string, string> = { "house-j1": M.claude, "house-j2": M.kimi, themis: M.deepseek };

const usageOf = (id: string, date: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  model: M.deepseek, inputTokens: 600_000, outputTokens: 100_000, totalTokens: 700_000, wallMs: 240_000, toolCalls: 12, personaVersion: 1,
  recheck: { result: "agree" }, gate: { result: "pass", retry: false },
  fetchLog: [`https://stage.example/api/swarm/brief?session=${id}`, "https://stage.example/api/dashboards/optimizers?include=backtests"],
  ...over,
});
const takeOf = (handle: string, i: number, id: string, date: string, usage: Record<string, unknown> | null = usageOf(id, date, { model: analystModel(i) }), payload: unknown = DRAFT): TakeObs => ({ handle, payload, usage });
const judgementOf = (handle: string, n: number, takes: readonly string[], over: Partial<JudgementObs> = {}): JudgementObs => ({
  id: n, handle, model: judgeModel[handle]!, totalTokens: 400_000, wallMs: 120_000, toolCalls: 4, onTime: true, scored: takes, ...over,
});
const sessionOf = (date: string, over: Partial<SessionObs> = {}): SessionObs => {
  const id = sid(date);
  const n = Number(date.slice(-2)) * 10;
  return {
    id, date, state: "published", drawnJudgementId: n,
    takes: ANALYSTS.map((h, i) => takeOf(h, i, id, date)),
    judgements: JUDGES.map((h, k) => judgementOf(h, n + k, ANALYSTS)),
    rule: "reputation-weighted-v1",
    receipt: { status: 200, text: JSON.stringify({ receipt: RECEIPT, verified: true, schemaVersion: "1.1" }) },
    ...over,
  };
};
const BASE: Observation = {
  seats: [
    ...PREDATING.filter((h) => h !== "themis").map((h) => ({ handle: h, role: "analyst" as const, memberId: `m-${h}` })),
    ...ANALYSTS.map((h) => ({ handle: h, role: "analyst" as const, memberId: `m-${h}` })),
    ...JUDGES.map((h) => ({ handle: h, role: "judge" as const, memberId: `m-${h}` })),
  ],
  sessions: DATES.map((d) => sessionOf(d)),
  dayTokens: [...ANALYSTS, "house-j1", "house-j2"].flatMap((h) => DATES.map((day) => ({ handle: h, day, tokens: 900_000 }))),
  credential: Object.fromEntries([...ANALYSTS, "house-j1", "house-j2"].map((h) => [h, { dailyTokenCap: 3_000_000, takeTimeoutMs: 900_000 }])),
  frameworkAsOf: FRAMEWORK,
};
const withSession = (date: string, over: Partial<SessionObs>): Observation => ({ ...BASE, sessions: BASE.sessions.map((s) => (s.date === date ? { ...s, ...over } : s)) });
const withTake = (date: string, handle: string, edit: (t: TakeObs) => TakeObs | null): Observation => {
  const s = BASE.sessions.find((x) => x.date === date)!;
  return withSession(date, { takes: s.takes.flatMap((t) => (t.handle === handle ? (edit(t) === null ? [] : [edit(t)!]) : [t])) });
};
const problems = (obs: Observation, asked = 3) => decide(obs, asked).problems;

describe("the passing case", () => {
  test("three consecutive published sessions meeting all eleven requirements: no problem", () => {
    expect(problems(BASE)).toEqual([]);
  });
  test("--sessions 1 needs one session; the default is three", () => {
    expect(sessionsAsked([])).toBe(DEFAULT_SESSIONS);
    expect(sessionsAsked(["--sessions", "1"])).toBe(1);
    expect(() => sessionsAsked(["--sessions", "0"])).toThrow();
    expect(problems({ ...BASE, sessions: [BASE.sessions[2]!] }, 1)).toEqual([]);
  });
  test("with fewer sessions than asked it reports how many it found", () => {
    expect(problems({ ...BASE, sessions: BASE.sessions.slice(1) })).toContain("found 2 of the 3 daily model portfolio sessions asked for");
    expect(problems({ ...BASE, sessions: [] })).toContain("found 0 of the 3 daily model portfolio sessions asked for");
  });
});

describe("red controls name the seat and the session date", () => {
  test("1: a session not published, and no drawn judgement", () => {
    expect(problems(withSession("2026-12-21", { state: "collecting" }))).toContain("session 2026-12-21: state is collecting, not published");
    expect(problems(withSession("2026-12-21", { drawnJudgementId: null }))).toContain("session 2026-12-21: no drawn judgement");
  });
  test("2: a gap in the dates", () => {
    const obs = { ...BASE, sessions: [BASE.sessions[0]!, BASE.sessions[2]!] };
    expect(problems(obs, 2).join("\n")).toContain("session 2026-12-22: not the day after 2026-12-20");
    expect(nextDay("2026-12-31")).toBe("2027-01-01");
  });
  test("3: an analyst with no accepted take", () => {
    expect(problems(withTake("2026-12-21", "house-a4", () => null))).toContain("house-a4 2026-12-21: no accepted final take");
  });
  test("4: a missing view field, and an over-limit take", () => {
    const { feelings: _f, ...noFeelings } = DRAFT;
    expect(problems(withTake("2026-12-20", "house-a2", (t) => ({ ...t, payload: noFeelings })))).toContain("house-a2 2026-12-20: the view lacks feelings");
    const over = { ...DRAFT, limitPp: 5 };
    expect(problems(withTake("2026-12-22", "house-a9", (t) => ({ ...t, payload: over }))).join("\n")).toMatch(/house-a9 2026-12-22: the served view is over its limit/);
    expect(viewProblems({ stance: "neutral" })).toEqual(["the take carries no view (no optimizer)"]);
    expect(viewProblems(DRAFT)).toEqual([]);
  });
  test("5: no tool call, no brief read, no optimizers read, no recheck, a failed gate, no usage record", () => {
    const id = sid("2026-12-20");
    const bad = (over: Record<string, unknown>) => problems(withTake("2026-12-20", "house-a1", (t) => ({ ...t, usage: usageOf(id, "2026-12-20", { model: M.deepseek, ...over }) })));
    expect(bad({ toolCalls: 0 })).toContain("house-a1 2026-12-20: the run made no tool call");
    expect(bad({ fetchLog: ["https://stage.example/api/dashboards/optimizers"] })).toContain("house-a1 2026-12-20: the fetch log holds no read of the session's brief");
    expect(bad({ fetchLog: [`https://stage.example/api/swarm/brief?session=${id}`] })).toContain("house-a1 2026-12-20: the fetch log holds no read of /optimizers");
    expect(bad({ fetchLog: [`https://stage.example/api/swarm/brief?session=${sid("2026-12-21")}`, "https://stage.example/api/dashboards/optimizers"] })).toContain("house-a1 2026-12-20: the fetch log holds no read of the session's brief");
    expect(bad({ recheck: undefined })).toContain("house-a1 2026-12-20: the usage record has no regime recheck result");
    expect(bad({ gate: { result: "the weights do not sum to 1", retry: true } })).toContain("house-a1 2026-12-20: the usage record does not show a passed final gate");
    expect(problems(withTake("2026-12-20", "house-a1", (t) => ({ ...t, usage: null })))).toContain("house-a1 2026-12-20: the take has no usage record");
    expect(usageProblems(usageOf(id, "2026-12-20"), id, "2026-12-20")).toEqual([]);
    expect(recheckOf({ recheck: "differ" })).toBe("differ");
  });
  test("6: every recheck not_rechecked in one session", () => {
    const id = sid("2026-12-21");
    const s = BASE.sessions[1]!;
    const takes = s.takes.map((t, i) => takeOf(t.handle, i, id, "2026-12-21", usageOf(id, "2026-12-21", { model: analystModel(i), recheck: { result: "not_rechecked", reason: "no run key" } })));
    expect(problems(withSession("2026-12-21", { takes }))).toContain("session 2026-12-21: every analyst's recheck is not_rechecked or missing");
    // One agree among them is enough: single not_rechecked results are not failures.
    const one = takes.map((t, i) => (i === 0 ? takeOf(t.handle, i, id, "2026-12-21") : t));
    expect(problems(withSession("2026-12-21", { takes: one }))).toEqual([]);
  });
  test("7: a missing or late judgement, and one that leaves a take unscored, from J1, J2 and Themis", () => {
    const s = BASE.sessions[0]!;
    expect(problems(withSession("2026-12-20", { judgements: s.judgements.filter((j) => j.handle !== "house-j1") }))).toContain("house-j1 2026-12-20: no judgement");
    expect(problems(withSession("2026-12-20", { judgements: s.judgements.map((j) => (j.handle === "themis" ? { ...j, onTime: false } : j)) }))).toContain("themis 2026-12-20: no on-time judgement");
    expect(problems(withSession("2026-12-20", { judgements: s.judgements.map((j) => (j.handle === "house-j2" ? { ...j, scored: ANALYSTS.slice(1) } : j)) }))).toContain("house-j2 2026-12-20: the judgement leaves house-a1 unscored");
  });
  test("8: two of J1, J2 and Themis on one family, and five analysts on one family", () => {
    const s = BASE.sessions[1]!;
    const same = s.judgements.map((j) => (j.handle === "house-j2" ? { ...j, model: M.claude } : j));
    expect(problems(withSession("2026-12-21", { judgements: same })).join("\n")).toMatch(/house-j2 2026-12-21: runs on the claude family, the same as house-j1/);
    const id = sid("2026-12-21");
    const five = s.takes.map((t, i) => (i === 4 ? takeOf(t.handle, i, id, "2026-12-21", usageOf(id, "2026-12-21", { model: M.deepseek })) : t));
    expect(problems(withSession("2026-12-21", { takes: five })).join("\n")).toMatch(/session 2026-12-21: 5 analysts ran on the deepseek family/);
  });
  test("9: a result not under reputation-weighted-v1, and a receipt that does not verify or recompute", () => {
    expect(problems(withSession("2026-12-22", { rule: "plain-mean-v1" }))).toContain('session 2026-12-22: the result is under "plain-mean-v1", not reputation-weighted-v1');
    const tampered = structuredClone(RECEIPT);
    tampered.weights[0].weight_bps += 1;
    tampered.weights[1].weight_bps -= 1;
    const served = (receipt: unknown, verified = true) => ({ status: 200, text: JSON.stringify({ receipt, verified }) });
    expect(receiptProblems(served(RECEIPT), FRAMEWORK)).toEqual([]);
    expect(receiptProblems(served(tampered), FRAMEWORK).join("\n")).toContain("the receipt does not recompute");
    expect(receiptProblems(served(RECEIPT, false), FRAMEWORK)).toContain("the served receipt does not verify (verified is not true)");
    expect(receiptProblems(served({ ...RECEIPT, schema_version: "1.0" }), FRAMEWORK).join("\n")).toContain("not 1.1");
    expect(receiptProblems({ status: 404, text: "" }, FRAMEWORK)).toEqual(["the consensus receipt answered 404, not 200"]);
    expect(problems(withSession("2026-12-22", { receipt: { status: 500, text: "" } }))).toContain("session 2026-12-22: the consensus receipt answered 500, not 200");
  });
  test("10: a take or judgement with no model, tokens or wall time", () => {
    const id = sid("2026-12-20");
    const bad = (over: Record<string, unknown>) => problems(withTake("2026-12-20", "house-a3", (t) => ({ ...t, usage: usageOf(id, "2026-12-20", { model: M.deepseek, ...over }) })));
    expect(bad({ model: undefined })).toContain("house-a3 2026-12-20: the take records no model");
    expect(bad({ totalTokens: undefined })).toContain("house-a3 2026-12-20: the take records no tokens");
    expect(bad({ wallMs: undefined })).toContain("house-a3 2026-12-20: the take records no wall time");
    const s = BASE.sessions[0]!;
    const j = (over: Partial<JudgementObs>) => problems(withSession("2026-12-20", { judgements: s.judgements.map((x) => (x.handle === "house-j1" ? { ...x, ...over } : x)) }));
    expect(j({ totalTokens: null })).toContain("house-j1 2026-12-20: the judgement records no tokens");
    expect(j({ wallMs: null })).toContain("house-j1 2026-12-20: the judgement records no wall time");
    expect(j({ model: null }).join("\n")).toContain("house-j1 2026-12-20: the judgement records no model");
  });
  test("11: a seat over its daily cap, and a seat with no cap in credential.json", () => {
    const over = { ...BASE, dayTokens: BASE.dayTokens.map((d) => (d.handle === "house-a6" && d.day === "2026-12-21" ? { ...d, tokens: 3_000_001 } : d)) };
    expect(problems(over)).toContain("house-a6 2026-12-21: recorded 3000001 tokens, over its dailyTokenCap 3000000");
    const { "house-a7": _cap, ...rest } = BASE.credential;
    expect(problems({ ...BASE, credential: rest })).toContain("house-a7: credential.json holds no dailyTokenCap for the seat");
  });
  test("the seats the database holds: ten analysts and two new judges", () => {
    expect(problems({ ...BASE, seats: BASE.seats.filter((s) => s.handle !== "house-a10") })).toContain("the database holds 9 house analysts, not 10");
  });
});

describe("the receipt holds the measured run", () => {
  test("per seat and session the model, tokens, wall time, tool calls, retries and recheck, and per seat the suggested cap and timeout", () => {
    const { found } = decide(BASE, 3);
    const f = found as { runs: { handle: string; session: string; model: string; tokens: number; wallMs: number; toolCalls: number; retries: number; recheck: string }[]; perSeat: ReturnType<typeof sizing>[]; sessionsPerDay: number };
    expect(f.runs.filter((r) => r.handle === "house-a1")).toHaveLength(3);
    expect(f.runs.find((r) => r.handle === "house-a1" && r.session === "2026-12-20")).toEqual({ handle: "house-a1", session: "2026-12-20", model: M.deepseek, tokens: 700_000, wallMs: 240_000, toolCalls: 12, retries: 0, recheck: "agree" });
    expect(f.runs.find((r) => r.handle === "house-j1")).toMatchObject({ model: M.claude, tokens: 400_000, wallMs: 120_000 });
    expect(f.perSeat).toHaveLength(12);
    expect(f.perSeat.find((s) => s.handle === "house-a1")).toEqual({ handle: "house-a1", largestRunTokens: 700_000, largestRunWallMs: 240_000, suggestedDailyTokenCap: 1_050_000, suggestedTakeTimeoutMs: 360_000 });
  });
  test("the cap is 1.5 x the largest run x sessions per day, the timeout 1.5 x the largest wall time in whole seconds", () => {
    const run = (tokens: number, wallMs: number) => ({ handle: "x", session: "d", model: null, tokens, wallMs, toolCalls: null, retries: null, recheck: null });
    expect(sizing("x", [run(100, 1000), run(1_000_001, 2001)])).toEqual({ handle: "x", largestRunTokens: 1_000_001, largestRunWallMs: 2001, suggestedDailyTokenCap: 1_500_002, suggestedTakeTimeoutMs: 4000 });
    expect(sizing("x", [])).toEqual({ handle: "x", largestRunTokens: null, largestRunWallMs: null, suggestedDailyTokenCap: null, suggestedTakeTimeoutMs: null });
  });
  test("it holds no key, bearer or private key", () => {
    const text = JSON.stringify(decide(BASE, 3).found);
    expect(text).not.toMatch(/bearer|privateJwk|modelKey|publicKey|sk-|unbound-/);
  });
});

describe("the check reads only and decides on what it read", () => {
  test("a stopped analyst: no take in the session, and the check names that seat", () => {
    const obs = withTake("2026-12-22", "house-a8", () => null);
    const { problems: p } = decide(obs, 3);
    expect(p.some((x) => x.startsWith("house-a8 2026-12-22:"))).toBe(true);
  });
  test("it opens the database read-only and the run issues only SELECTs", async () => {
    const queries: string[] = [];
    // An empty HOME holds no credential.json, so the run ends at that read, after its database reads.
    const home = mkdtempSync(join(tmpdir(), "house-seats-home-"));
    const saved = process.env.HOME;
    process.env.HOME = home;
    const ctx = {
      release: "v0.14.0", instance: "stage_target", origin: "https://stage.example", runTs: "t", args: ["--sessions", "1"],
      db: async () => ({ target: "t", close: async () => {}, query: async (text: string) => { queries.push(text); return []; } }),
      http: async () => ({ status: 404, text: "" }),
    } as unknown as VersionCheckContext;
    // credential.json is read from the host; with none the check cannot run and says so, having issued reads only.
    try {
      await expect(houseSeats(ctx)).rejects.toThrow();
    } finally {
      process.env.HOME = saved;
    }
    expect(queries.length).toBeGreaterThan(0);
    for (const q of queries) expect(q.trim()).toMatch(/^SELECT/i);
  });
});
