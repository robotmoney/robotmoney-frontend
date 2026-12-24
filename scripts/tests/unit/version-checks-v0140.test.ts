// The v0.14.0 version checks (scripts/release/version-checks/v0.14.0/) and the runbook that runs five of them.
//
// `house-seats` (issue 1918, D103, D104) comes first. Its logic is a pure function of an Observation, tested here with CONSTRUCTED TEST DATA: the take payload is
// scripts/tests/fixtures/house-take/constructed-draft.json (labelled constructed, not model output), the usage records
// are built by hand from the fields the participant records, and the receipt is the contract's own 1.1 fixture. No model
// service runs. That a real model fills these records, and that three real daily sessions pass, is the release's stage
// run (issue 1912), not this file. Each requirement has a passing case and a red control that names the seat and the date.
// Then the checks of the runbook (issue 1961), each on fixtures with a passing case and a red control, and the
// runbook's added steps, their order, rendered commands, scope, notes and recovery.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgentModel } from "../../lib/model-registry.ts";
import { HOUSE_SEATS_MARKER } from "../../release/credentials-init.ts";
import { loadReleaseRunbook, parseReleaseRunbook, releaseRunbookPath, type RunbookStep } from "../../release/runbook.ts";
import { renderStep, templateValues } from "../../release/steps.ts";
import { loadTarget } from "../../release/target.ts";
import type { VersionCheckContext } from "../../release/version-check.ts";
import apiContract, { apiContractProblems, expectedContract } from "../../release/version-checks/v0.14.0/api-contract.ts";
import { pollReceipts, SESSIONS, type ReceiptRow } from "../../release/version-checks/v0.14.0/consensus-receipts.ts";
import { checkSeries, COMPARE_AFTER, producerFredSeries } from "../../release/version-checks/v0.14.0/fred-series.ts";
import houseRoster, { HOUSE_SEATS } from "../../release/version-checks/v0.14.0/house-roster.ts";
import { closeSql, inconclusive, JUDGE_MS, readJudgeLog, refusal as stopRefusal, standIn, stoppedProblems, wroteFromHalf } from "../../release/version-checks/v0.14.0/judge-stopped-submits.ts";
import houseSeats, {
  DEFAULT_SESSIONS, PREDATING, decide, readBrief, receiptProblems, recheckOf, sessionsAsked, sizing, usageProblems, viewProblems,
  type JudgementObs, type Observation, type SessionObs, type TakeObs,
} from "../../release/version-checks/v0.14.0/house-seats.ts";

const root = join(import.meta.dir, "..", "..", "..");
const read = (p: string) => JSON.parse(readFileSync(join(root, p), "utf8"));
const DRAFT = read("scripts/tests/fixtures/house-take/constructed-draft.json").draft as Record<string, unknown>;
const RECEIPT = read("contract/src/__fixtures__/consensus-receipt.valid-1.1.json");
const model = (selector: string) => resolveAgentModel({ AGENT_MODEL: selector });
const M = { deepseek: model("deepseek/v4-flash"), kimi: model("kimi/k3"), claude: model("claude/sonnet-5-6") };
const ANALYSTS = Array.from({ length: 10 }, (_, i) => `house-a${i + 1}`);
const JUDGES = ["house-j1", "house-j2", "themis"];
const DATES = ["2026-12-20", "2026-12-21", "2026-12-22"];
const sid = (date: string) => `00000000-0000-4000-8000-${date.replaceAll("-", "").padStart(12, "0")}`;
/** How a problem names a seat (or a session) in the session of one day: the session id, its date beside it. */
const on = (who: string, date: string) => `${who} ${sid(date)} (${date})`;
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
    id, date, convenedAt: `${date}T00:00:00.000000Z`, successorId: DATES.includes(date) ? sid(DATES[DATES.indexOf(date) + 1] ?? "2026-12-23") : null, state: "published", drawnJudgementId: n,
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
  newer: [],
  sessionsByDay: DATES.map((day) => ({ day, modelPortfolio: 1, allSubjects: 1 })),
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
    expect(problems({ ...BASE, sessions: BASE.sessions.slice(1) })).toContain("found 2 of the 3 model portfolio sessions asked for");
    expect(problems({ ...BASE, sessions: [] })).toContain("found 0 of the 3 model portfolio sessions asked for");
  });
});

describe("red controls name the seat and the session date", () => {
  test("1: a session not published, and no drawn judgement", () => {
    expect(problems(withSession("2026-12-21", { state: "collecting" }))).toContain(`${on("session", "2026-12-21")}: state is collecting, not published`);
    expect(problems(withSession("2026-12-21", { drawnJudgementId: null }))).toContain(`${on("session", "2026-12-21")}: no drawn judgement`);
  });
  test("2: a break in the successor chain", () => {
    const gap = { ...BASE, sessions: [BASE.sessions[0]!, BASE.sessions[2]!] };
    expect(problems(gap, 2)).toEqual([`${on("session", "2026-12-22")}: not the successor of session ${sid("2026-12-20")} (2026-12-20), whose successor is ${sid("2026-12-21")}; the sessions are not consecutive`]);
    expect(problems(withSession("2026-12-20", { successorId: null })).join("\n")).toContain(`${on("session", "2026-12-21")}: not the successor of session ${sid("2026-12-20")} (2026-12-20), whose successor is none`);
  });
  test("3: an analyst with no accepted take", () => {
    expect(problems(withTake("2026-12-21", "house-a4", () => null))).toContain(`${on("house-a4", "2026-12-21")}: no accepted final take`);
  });
  test("4: a missing view field, and an over-limit take", () => {
    const { feelings: _f, ...noFeelings } = DRAFT;
    expect(problems(withTake("2026-12-20", "house-a2", (t) => ({ ...t, payload: noFeelings })))).toContain(`${on("house-a2", "2026-12-20")}: the view lacks feelings`);
    const over = { ...DRAFT, limitPp: 5 };
    expect(problems(withTake("2026-12-22", "house-a9", (t) => ({ ...t, payload: over }))).join("\n")).toContain(`${on("house-a9", "2026-12-22")}: the served view is over its limit`);
    expect(viewProblems({ stance: "neutral" })).toEqual(["the take carries no view (no optimizer)"]);
    expect(viewProblems(DRAFT)).toEqual([]);
  });
  test("5: no tool call, no brief read, no optimizers read, no recheck, a failed gate, no usage record", () => {
    const id = sid("2026-12-20");
    const bad = (over: Record<string, unknown>) => problems(withTake("2026-12-20", "house-a1", (t) => ({ ...t, usage: usageOf(id, "2026-12-20", { model: M.deepseek, ...over }) })));
    expect(bad({ toolCalls: 0 })).toContain(`${on("house-a1", "2026-12-20")}: the run made no tool call`);
    expect(bad({ fetchLog: ["https://stage.example/api/dashboards/optimizers"] })).toContain(`${on("house-a1", "2026-12-20")}: the fetch log holds no read of the session's brief`);
    expect(bad({ fetchLog: [`https://stage.example/api/swarm/brief?session=${id}`] })).toContain(`${on("house-a1", "2026-12-20")}: the fetch log holds no read of /optimizers`);
    expect(bad({ fetchLog: [`https://stage.example/api/swarm/brief?session=${sid("2026-12-21")}`, "https://stage.example/api/dashboards/optimizers"] })).toContain(`${on("house-a1", "2026-12-20")}: the fetch log holds no read of the session's brief`);
    expect(bad({ recheck: undefined })).toContain(`${on("house-a1", "2026-12-20")}: the usage record has no regime recheck result`);
    expect(bad({ gate: { result: "the weights do not sum to 1", retry: true } })).toContain(`${on("house-a1", "2026-12-20")}: the usage record does not show a passed final gate`);
    expect(problems(withTake("2026-12-20", "house-a1", (t) => ({ ...t, usage: null })))).toContain(`${on("house-a1", "2026-12-20")}: the take has no usage record`);
    expect(usageProblems(usageOf(id, "2026-12-20"), id, "2026-12-20")).toEqual([]);
    expect(recheckOf({ recheck: "differ" })).toBe("differ");
  });
  test("6: every recheck not_rechecked fails nothing and the receipt counts it with its reason; a missing one fails", () => {
    const id = sid("2026-12-21");
    const s = BASE.sessions[1]!;
    const takes = s.takes.map((t, i) => takeOf(t.handle, i, id, "2026-12-21", usageOf(id, "2026-12-21", { model: analystModel(i), recheck: { result: "not_rechecked", reason: "no run key" } })));
    const all = decide(withSession("2026-12-21", { takes }), 3);
    expect(all.problems).toEqual([]);
    const counts = (d: ReturnType<typeof decide>) => (d.found.rechecks as Record<string, unknown>[]).find((r) => r.session === id);
    expect(counts(all)).toEqual({ session: id, agree: 0, differ: 0, not_rechecked: 10, missing: 0, reasons: ["no run key"] });
    const lost = takes.map((t, i) => (i === 0 ? takeOf(t.handle, i, id, "2026-12-21", usageOf(id, "2026-12-21", { model: analystModel(i), recheck: undefined })) : t));
    const one = decide(withSession("2026-12-21", { takes: lost }), 3);
    expect(one.problems).toEqual([expect.stringContaining("the usage record has no regime recheck result")]);
    expect(counts(one)).toMatchObject({ not_rechecked: 9, missing: 1 });
  });
  test("7: a missing or late judgement, and one that leaves a take unscored, from J1, J2 and Themis", () => {
    const s = BASE.sessions[0]!;
    expect(problems(withSession("2026-12-20", { judgements: s.judgements.filter((j) => j.handle !== "house-j1") }))).toContain(`${on("house-j1", "2026-12-20")}: no judgement`);
    expect(problems(withSession("2026-12-20", { judgements: s.judgements.map((j) => (j.handle === "themis" ? { ...j, onTime: false } : j)) }))).toContain(`${on("themis", "2026-12-20")}: no on-time judgement`);
    expect(problems(withSession("2026-12-20", { judgements: s.judgements.map((j) => (j.handle === "house-j2" ? { ...j, scored: ANALYSTS.slice(1) } : j)) }))).toContain(`${on("house-j2", "2026-12-20")}: the judgement leaves house-a1 unscored`);
  });
  test("8: two of J1, J2 and Themis on one family, and five analysts on one family", () => {
    const s = BASE.sessions[1]!;
    const same = s.judgements.map((j) => (j.handle === "house-j2" ? { ...j, model: M.claude } : j));
    expect(problems(withSession("2026-12-21", { judgements: same })).join("\n")).toContain(`${on("house-j2", "2026-12-21")}: runs on the claude family, the same as house-j1`);
    const id = sid("2026-12-21");
    const five = s.takes.map((t, i) => (i === 4 ? takeOf(t.handle, i, id, "2026-12-21", usageOf(id, "2026-12-21", { model: M.deepseek })) : t));
    expect(problems(withSession("2026-12-21", { takes: five })).join("\n")).toContain(`${on("session", "2026-12-21")}: 5 analysts ran on the deepseek family`);
  });
  test("8: a session run whole on deepseek/v4-flash breaks no family rule, and one seat on another model brings the rules back (issue 1974)", () => {
    const one: Observation = { ...BASE, sessions: BASE.sessions.map((s) => ({ ...s, takes: s.takes.map((t) => ({ ...t, usage: { ...t.usage!, model: M.deepseek } })), judgements: s.judgements.map((j) => ({ ...j, model: M.deepseek })) })) };
    expect(decide(one, 3).problems).toEqual([]);
    expect(decide(one, 3).found.familyRules).toBe("single-model-roster");
    const edit = (f: (s: SessionObs) => Partial<SessionObs>): Observation => ({ ...one, sessions: one.sessions.map((s, i) => (i === 1 ? { ...s, ...f(s) } : s)) });
    for (const back of [
      edit((s) => ({ takes: s.takes.map((t) => (t.handle === "house-a1" ? { ...t, usage: { ...t.usage!, model: M.kimi } } : t)) })),
      edit((s) => ({ judgements: s.judgements.map((j) => (j.handle === "themis" ? { ...j, model: M.kimi } : j)) })),
    ]) {
      const r = decide(back, 3);
      expect(r.problems.join("\n")).toContain("10 analysts ran on the deepseek family");
      expect(r.found.familyRules).toBe("applied");
    }
    expect(decide(BASE, 3).found.familyRules).toBe("applied");
  });
  test("9: a result not under reputation-weighted-v1, and a receipt that does not verify or recompute", () => {
    expect(problems(withSession("2026-12-22", { rule: "plain-mean-v1" }))).toContain(`${on("session", "2026-12-22")}: the result is under "plain-mean-v1", not reputation-weighted-v1`);
    const tampered = structuredClone(RECEIPT);
    tampered.weights[0].weight_bps += 1;
    tampered.weights[1].weight_bps -= 1;
    const served = (receipt: unknown, verified = true) => ({ status: 200, text: JSON.stringify({ receipt, verified }) });
    expect(receiptProblems(served(RECEIPT), FRAMEWORK)).toEqual([]);
    expect(receiptProblems(served(tampered), FRAMEWORK).join("\n")).toContain("the receipt does not recompute");
    expect(receiptProblems(served(RECEIPT, false), FRAMEWORK)).toContain("the served receipt does not verify (verified is not true)");
    expect(receiptProblems(served({ ...RECEIPT, schema_version: "1.0" }), FRAMEWORK).join("\n")).toContain("not 1.1");
    expect(receiptProblems({ status: 404, text: "" }, FRAMEWORK)).toEqual(["the consensus receipt answered 404, not 200"]);
    expect(problems(withSession("2026-12-22", { receipt: { status: 500, text: "" } }))).toContain(`${on("session", "2026-12-22")}: the consensus receipt answered 500, not 200`);
  });
  test("10: a take or judgement with no model, tokens or wall time", () => {
    const id = sid("2026-12-20");
    const bad = (over: Record<string, unknown>) => problems(withTake("2026-12-20", "house-a3", (t) => ({ ...t, usage: usageOf(id, "2026-12-20", { model: M.deepseek, ...over }) })));
    expect(bad({ model: undefined })).toContain(`${on("house-a3", "2026-12-20")}: the take records no model`);
    expect(bad({ totalTokens: undefined })).toContain(`${on("house-a3", "2026-12-20")}: the take records no tokens`);
    expect(bad({ wallMs: undefined })).toContain(`${on("house-a3", "2026-12-20")}: the take records no wall time`);
    const s = BASE.sessions[0]!;
    const j = (over: Partial<JudgementObs>) => problems(withSession("2026-12-20", { judgements: s.judgements.map((x) => (x.handle === "house-j1" ? { ...x, ...over } : x)) }));
    expect(j({ totalTokens: null })).toContain(`${on("house-j1", "2026-12-20")}: the judgement records no tokens`);
    expect(j({ wallMs: null })).toContain(`${on("house-j1", "2026-12-20")}: the judgement records no wall time`);
    expect(j({ model: null }).join("\n")).toContain(`${on("house-j1", "2026-12-20")}: the judgement records no model`);
  });
  test("11: a seat over its daily cap, and a seat with no cap in credential.json", () => {
    const over = { ...BASE, dayTokens: BASE.dayTokens.map((d) => (d.handle === "house-a6" && d.day === "2026-12-21" ? { ...d, tokens: 3_000_001 } : d)) };
    expect(problems(over)).toContain(`house-a6 2026-12-21: recorded 3000001 tokens, over its dailyTokenCap 3000000; 1 session(s) convened that day, graded here: ${sid("2026-12-21")}`);
    const { "house-a7": _cap, ...rest } = BASE.credential;
    expect(problems({ ...BASE, credential: rest })).toContain("house-a7: credential.json holds no dailyTokenCap for the seat");
  });
  test("the seats the database holds: ten analysts and two new judges", () => {
    expect(problems({ ...BASE, seats: BASE.seats.filter((s) => s.handle !== "house-a10") })).toContain("the database holds 9 house analysts, not 10");
  });
});

// Issue 1960: a twin's accelerated sessions. Three publish in one UTC day while the scheduler holds a newer one open.
describe("consecutive sessions of one UTC day", () => {
  const DAY = "2026-12-20";
  const ids = ["a", "b", "c"].map((c) => `00000000-0000-4000-8000-${c.repeat(12)}`);
  const OPEN = { id: "00000000-0000-4000-8000-dddddddddddd", date: DAY, convenedAt: `${DAY}T03:00:00.000000Z`, state: "collecting", successorId: null };
  const next = (i: number) => ids[i + 1] ?? OPEN.id;
  const sameDay = ids.map((id, i): SessionObs => sessionOf(DAY, {
    id, convenedAt: `${DAY}T0${i}:00:00.000000Z`, successorId: next(i), takes: ANALYSTS.map((h, k) => takeOf(h, k, id, DAY)),
  }));
  const obs: Observation = {
    ...BASE, sessions: sameDay, newer: [OPEN], sessionsByDay: [{ day: DAY, modelPortfolio: 4, allSubjects: 9 }],
    dayTokens: [...ANALYSTS, "house-j1", "house-j2"].map((h) => ({ handle: h, day: DAY, tokens: 2_100_000 })),
  };
  const edit = (i: number, over: Partial<SessionObs>): Observation => ({ ...obs, sessions: sameDay.map((s, k) => (k === i ? { ...s, ...over } : s)) });

  test("three published sessions of one day with a newer one still collecting: no problem, and the receipt names each graded session by id", () => {
    const { problems: p, found } = decide({ ...obs, sessions: [sameDay[2]!, sameDay[0]!, sameDay[1]!] }, 3);
    expect(p).toEqual([]);
    const f = found as { sessions: { id: string; date: string }[]; newerNotGraded: { id: string; state: string }[]; runs: { handle: string; session: string; date: string }[] };
    expect(f.sessions.map((s) => s.id)).toEqual(ids);
    expect(f.newerNotGraded).toEqual([{ id: OPEN.id, date: DAY, convenedAt: OPEN.convenedAt, state: "collecting" }] as never);
    expect(f.runs.filter((r) => r.handle === "house-a1").map((r) => r.session)).toEqual(ids);
    expect(f.runs.every((r) => r.date === DAY)).toBe(true);
  });
  test("red: a broken chain, a cancelled and an unpublished session, and a failing seat each name the session id", () => {
    const at = (i: number) => `${ids[i]} (${DAY})`;
    expect(problems(edit(0, { successorId: ids[2]! }))).toEqual([`session ${at(1)}: not the successor of session ${ids[0]} (${DAY}), whose successor is ${ids[2]}; the sessions are not consecutive`]);
    expect(problems(edit(1, { state: "cancelled" }))).toEqual([`session ${at(1)}: state is cancelled, not published`]);
    expect(problems(edit(1, { state: "judged" }))).toEqual([`session ${at(1)}: state is judged, not published`]);
    expect(problems(edit(2, { takes: sameDay[2]!.takes.filter((t) => t.handle !== "house-a4") }))).toEqual([`house-a4 ${at(2)}: no accepted final take`]);
  });
  test("red: a brief read by date does not name one of several sessions of that date", () => {
    const byDate = [`https://stage.example/api/swarm/brief?date=${DAY}`, "https://stage.example/api/dashboards/optimizers"];
    const takes = sameDay[0]!.takes.map((t) => (t.handle === "house-a1" ? { ...t, usage: { ...t.usage, fetchLog: byDate } } : t));
    expect(problems(edit(0, { takes }))).toEqual([`house-a1 ${ids[0]} (${DAY}): the fetch log holds no read of the session's brief`]);
    expect(problems({ ...obs, sessions: [{ ...sameDay[0]!, takes }] }, 1)).toEqual([]);
    expect(readBrief(byDate, ids[0]!, DAY, false)).toBe(false);
  });
  test("red: a seat whose sessions of the day sum over its cap; the receipt gives the sessions per day, and the suggested cap is that of three days", () => {
    const over = { ...obs, dayTokens: obs.dayTokens.map((d) => (d.handle === "house-a6" ? { ...d, tokens: 3_000_001 } : d)) };
    expect(problems(over)).toEqual([`house-a6 ${DAY}: recorded 3000001 tokens, over its dailyTokenCap 3000000; 9 session(s) convened that day, graded here: ${ids.join(", ")}`]);
    const one = decide(obs, 3).found;
    const three = decide(BASE, 3).found;
    expect(one.sessionsByDay).toEqual([{ day: DAY, modelPortfolio: 4, allSubjects: 9 }]);
    expect(one.perSeat).toEqual(three.perSeat);
    expect((one.perSeat as ReturnType<typeof sizing>[]).find((s) => s.handle === "house-a1")!.suggestedDailyTokenCap).toBe(1_050_000);
  });
});

describe("the receipt holds the measured run", () => {
  test("per seat and session the model, tokens, wall time, tool calls, retries and recheck, and per seat the suggested cap and timeout", () => {
    const { found } = decide(BASE, 3);
    const f = found as { runs: { handle: string; session: string; date: string; model: string; tokens: number; wallMs: number; toolCalls: number; retries: number; recheck: string }[]; perSeat: ReturnType<typeof sizing>[]; sessionsPerDay: number };
    expect(f.runs.filter((r) => r.handle === "house-a1")).toHaveLength(3);
    expect(f.runs.find((r) => r.handle === "house-a1" && r.date === "2026-12-20")).toEqual({ handle: "house-a1", session: sid("2026-12-20"), date: "2026-12-20", model: M.deepseek, tokens: 700_000, wallMs: 240_000, toolCalls: 12, retries: 0, recheck: "agree" });
    expect(f.runs.find((r) => r.handle === "house-j1")).toMatchObject({ model: M.claude, tokens: 400_000, wallMs: 120_000 });
    expect(f.perSeat).toHaveLength(12);
    expect(f.perSeat.find((s) => s.handle === "house-a1")).toEqual({ handle: "house-a1", largestRunTokens: 700_000, largestRunWallMs: 240_000, suggestedDailyTokenCap: 1_050_000, suggestedTakeTimeoutMs: 360_000 });
  });
  test("the cap is 1.5 x the largest run x sessions per day, the timeout 1.5 x the largest wall time in whole seconds", () => {
    const run = (tokens: number, wallMs: number) => ({ handle: "x", session: "s", date: "d", model: null, tokens, wallMs, toolCalls: null, retries: null, recheck: null });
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
    expect(p.some((x) => x.startsWith(`${on("house-a8", "2026-12-22")}:`))).toBe(true);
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

// ── the runbook's own checks (issue 1961) ──
const SHA = "a".repeat(40);
const dbOf = (rows: (text: string) => unknown[]) => ({ target: "fixture", close: async () => {}, query: async <T>(text: string) => { expect(text.trim()).toMatch(/^SELECT/i); return rows(text) as T[]; } });

describe("api-contract", () => {
  const ctxOf = (body: unknown, status = 200, commit = SHA) => ({ commit, http: async () => ({ status, text: typeof body === "string" ? body : JSON.stringify(body) }) }) as unknown as VersionCheckContext;
  test("passes for contract/package.json's version at the release commit", async () => {
    expect(expectedContract()).toBe(read("contract/package.json").version);
    expect((await apiContract(ctxOf({ api: expectedContract(), commit: SHA }))).problems).toEqual([]);
  });
  test("red: another contract, another commit, a non-200, a body that is not JSON", async () => {
    expect((await apiContract(ctxOf({ api: "0.5.26", commit: SHA }))).problems).toEqual([`/api/version reports api 0.5.26, this release's contract is ${expectedContract()}`]);
    expect((await apiContract(ctxOf({ api: expectedContract(), commit: "b".repeat(40) }))).problems.join()).toContain(`not the release commit ${SHA}`);
    expect(apiContractProblems({ status: 503, text: "" }, "1.0.0", SHA).problems.join()).toContain("503");
    expect((await apiContract(ctxOf("x"))).problems.join()).toContain("not JSON");
  });
});

describe("house-roster", () => {
  type Row = { id: string; handle: string; role: string; status: string; inHouse: boolean; boundKeys: number };
  const ROWS: Row[] = HOUSE_SEATS.map((s) => ({ id: s.id, handle: s.handle, role: s.role, status: "active", inHouse: true, boundKeys: 1 }));
  const PS = HOUSE_SEATS.map((s) => [s.handle, s.role === "judge" ? "judge" : "agent", "running"]);
  const run = async (rows: Row[] = ROWS, ps: string[][] = PS, code = 0) => houseRoster({
    db: async () => dbOf(() => rows), project: () => "rm_smoke_stack_fixture",
    docker: (args: readonly string[]) => { expect(args).toContain("label=com.docker.compose.project=rm_smoke_stack_fixture"); return { code, stdout: ps.map((l) => `${l.join("\t")}\n`).join(""), stderr: "" }; },
  } as unknown as VersionCheckContext);
  const row = (handle: string, over: Partial<Row>) => ROWS.map((r) => (r.handle === handle ? { ...r, ...over } : r));

  test("its seats are the twelve migration 0151 inserts", () => {
    const sql = readFileSync(join(root, "backend", "migrations", "0151_house_analysts_and_persona_judges.sql"), "utf8");
    const seats = JSON.parse(sql.split("$json$")[1]!) as { handle: string; id: string; role: string }[];
    expect(HOUSE_SEATS.map((s) => ({ ...s }))).toEqual(seats.map(({ handle, id, role }) => ({ handle, id, role: role as "member" | "judge" })));
    expect(HOUSE_SEATS).toHaveLength(12);
  });
  test("passes with twelve active in-house seats, bound keys and running containers", async () => {
    expect((await run()).problems).toEqual([]);
  });
  test("red: a missing row, an unbound key, a stopped, restarting or absent container each name the seat", async () => {
    expect((await run(ROWS.filter((r) => r.handle !== "ballast"))).problems).toEqual(["ballast: swarm_members has no row for the seat"]);
    expect((await run(row("ironoak", { boundKeys: 0 }))).problems).toEqual(["ironoak: no active bound key; run prod-init rebind-members, then boot"]);
    for (const state of ["exited", "restarting"]) expect((await run(ROWS, PS.map((l) => (l[0] === "touchstone" ? ["touchstone", "judge", state] : l)))).problems).toEqual([`touchstone: its container is ${state}, not running`]);
    expect((await run(ROWS, PS.filter((l) => l[0] !== "hardcap"))).problems).toEqual(["hardcap: no agent container exists"]);
  });
  test("red: an inactive member, one not in-house, and Docker that cannot be asked", async () => {
    expect((await run(row("evenfold", { status: "inactive" }))).problems).toEqual(["evenfold: the member is inactive, not active"]);
    expect((await run(row("evenfold", { inHouse: false }))).problems).toEqual(["evenfold: the member is not in-house"]);
    await expect(run(ROWS, PS, 1)).rejects.toThrow("docker ps failed");
  });
});

describe("consensus-receipts", () => {
  const AT = "2026-12-10T00:20:31Z";
  const ROWS: ReceiptRow[] = SESSIONS.map((s) => ({ id: `${s}-0000-4000-8000-000000000000`, publishedAt: AT, createdAt: AT }));
  const edit = (prefix: string, over: Partial<ReceiptRow>) => ROWS.map((r) => (r.id.startsWith(prefix) ? { ...r, ...over } : r));
  /** Polls over a list of answers, the last one repeating, with no real wait. */
  const poll = async (answers: ReceiptRow[][]) => {
    let reads = 0;
    const slept: number[] = [];
    const r = await pollReceipts(dbOf(() => answers[Math.min(reads++, answers.length - 1)]!), 30_000, 10_000, async (ms) => { slept.push(ms); });
    return { ...r, reads, slept };
  };

  test("names the five sessions of issue 1938, and passes on the first read when each receipt carries published_at", async () => {
    expect([...SESSIONS]).toEqual(["ef458289", "ab80e498", "c866b2e9", "e3218999", "fff0a2fd"]);
    const r = await poll([ROWS]);
    expect([r.problems, r.reads, r.slept]).toEqual([[], 1, []]);
  });
  test("a receipt the background sweep writes late passes on a later read", async () => {
    const r = await poll([edit("fff0a2fd", { createdAt: null }), ROWS]);
    expect([r.problems, r.reads]).toEqual([[], 2]);
  });
  test("red: a missing receipt, another time and a missing session each name the session, once the cap is spent", async () => {
    const missing = await poll([edit("ab80e498", { createdAt: null })]);
    expect(missing.problems).toEqual(["session ab80e498: no consensus receipt"]);
    expect(missing.slept).toEqual([10_000, 10_000, 10_000]);
    expect((await poll([edit("c866b2e9", { createdAt: "2026-12-10T00:20:32Z" })])).problems).toEqual([`session c866b2e9: the receipt's created_at is 2026-12-10T00:20:32Z, not the session's published_at ${AT}`]);
    expect((await poll([ROWS.slice(1)])).problems).toEqual(["session ef458289: the database holds no such session"]);
  });
});

describe("fred-series", () => {
  // The newest dates ALFRED served on 2026-12-22, by publication lag: daily, daily a week late, weekly, monthly, quarterly.
  const DAILY = ["2026-10-30", "2026-11-02", "2026-12-11", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"];
  const SERVED: Record<string, string[]> = {
    ICSA: ["2026-10-31", "2026-11-07", "2026-12-05", "2026-12-12"],
    MTSDS133FMS: ["2026-10-01", "2026-11-01"], UMCSENT: ["2026-10-01", "2026-11-01"],
    GDP: ["2026-04-01", "2026-07-01"], BOGZ1FL663067003Q: ["2026-04-01", "2026-07-01"],
  };
  const served = async (symbol: string) => SERVED[symbol] ?? DAILY;
  /** A store that holds every served row except the ones `skip` names. */
  const stored = (skip: (symbol: string, date: string) => boolean = () => false) =>
    dbOf(() => producerFredSeries().flatMap((s) => (SERVED[s.symbol] ?? DAILY).filter((d) => !skip(s.symbol, d)).map((date) => ({ key: s.storageKey, date }))));

  test("its series are the twelve the producer reads", () => {
    expect(producerFredSeries().map((s) => s.symbol).sort()).toEqual(["BAA10Y", "BAMLH0A0HYM2", "BOGZ1FL663067003Q", "DFII10", "DTB3", "DTWEXBGS", "GDP", "ICSA", "MTSDS133FMS", "T10Y2Y", "T5YIE", "UMCSENT"]);
    // The two research series are named inline in the producer's source, with the T-bill beside them.
    const src = readFileSync(join(root, "backend", "src", "analytics", "access", "data-source.ts"), "utf8");
    const inline = [...src.matchAll(/acquire\("fred", ([^,]+), ([^,]+),/g)].map((m) => [m[1], m[2]]);
    expect(inline).toEqual([['"research:MARGIN"', '"BOGZ1FL663067003Q"'], ['"research:CONF"', '"UMCSENT"'], ["W.tbill3m", "X.tbill3m.symbol"]]);
    for (const [key, symbol] of inline.slice(0, 2)) expect(producerFredSeries()).toContainEqual({ symbol: JSON.parse(symbol!), storageKey: JSON.parse(key!) });
  });
  test("passes when each served date after 2026-10-31 and each newest date is stored; an older date that is not the newest needs no row", async () => {
    expect(COMPARE_AFTER).toBe("2026-10-31");
    expect((await checkSeries(stored(), served)).problems).toEqual([]);
    expect((await checkSeries(stored((_s, d) => ["2026-10-30", "2026-10-31", "2026-10-01", "2026-04-01"].includes(d)), served)).problems).toEqual([]);
  });
  test("it reads the store from the oldest date it requires, a quarterly newest date included", async () => {
    const seen: string[] = [];
    await checkSeries(dbOf((sql) => { seen.push(sql); return []; }), served);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("market_date >= '2026-07-01'");
  });
  test("red: a gap before the outage's own date, in a series published a week late, names each date", async () => {
    expect((await checkSeries(stored((s, d) => s === "DTWEXBGS" && d > "2026-12-11"), served)).problems).toEqual(
      ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"].map((d) => `DTWEXBGS (raw_indicator_history:DXY): no stored row for ${d}, which ALFRED serves`),
    );
  });
  test("red: an empty store fails for all twelve series", async () => {
    const { problems } = await checkSeries(dbOf(() => []), served);
    for (const s of producerFredSeries()) expect(problems.some((p) => p.startsWith(`${s.symbol} (${s.storageKey}): no stored row for `)), s.symbol).toBe(true);
  });
  test("red: a monthly or quarterly series without its newest row fails by name", async () => {
    const newest: Record<string, string> = { GDP: "2026-07-01", BOGZ1FL663067003Q: "2026-07-01", UMCSENT: "2026-11-01" };
    expect((await checkSeries(stored((s, d) => newest[s] === d), served)).problems.toSorted()).toEqual([
      "BOGZ1FL663067003Q (research:MARGIN): no stored row for 2026-07-01, which ALFRED serves",
      "GDP (raw_indicator_history:US_GDP): no stored row for 2026-07-01, which ALFRED serves",
      "UMCSENT (research:CONF): no stored row for 2026-11-01, which ALFRED serves",
    ]);
  });
  test("red: a series ALFRED does not answer, or answers with no row, fails by name", async () => {
    const r = await checkSeries(stored(), async (s) => { if (s === "GDP") throw new Error("HTTP 403"); return s === "ICSA" ? [] : served(s); });
    expect(r.problems.toSorted()).toEqual(["GDP (raw_indicator_history:US_GDP): ALFRED could not be read: HTTP 403", "ICSA (raw_indicator_history:ICSA): ALFRED serves no row"]);
  });
});

describe("the v0.14.0 runbook", () => {
  const rb = loadReleaseRunbook("v0.14.0");
  const text = readFileSync(releaseRunbookPath("v0.14.0"), "utf8");
  const targets = { stage: loadTarget(join(root, "scripts/release/targets/stage.json")), prod: loadTarget(join(root, "scripts/release/targets/prod.json")) };
  const stepOf = (id: string) => rb.steps.find((s) => s.id === id)! as RunbookStep;
  const remote = (id: string) => {
    const target = id.startsWith("Q") ? targets.stage : targets.prod;
    return renderStep(stepOf(id), target, templateValues(target, SHA, "20261223T000000Z")).remote;
  };
  const flat = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ");

  test("kitchen-sink with web: release, and exactly these added steps", () => {
    expect([rb.template, rb.web, rb.breaking]).toEqual(["kitchen-sink", "release", undefined]);
    expect(rb.steps.filter((s) => s.added !== undefined).map((s) => s.id)).toEqual([
      "Q08a-house-seat-file-copy", "Q08b-house-seat-file", "Q16a-csvb-install", "Q16b-server-image-build", "Q18d-house-seats-credentials", "Q21a-house-seats-rebind",
      "Q34b-fred-series", "Q38-api-contract", "Q39-house-roster", "Q40-consensus-receipts", "Q41-judge-stopped-submits",
      "P03a-house-seat-file", "C03a-csvb-install", "C03b-server-image-build", "C06b-house-seats-credentials", "C09a-house-seats-rebind",
      "C26-api-contract", "C27-house-roster", "C28-consensus-receipts",
    ]);
    expect(rb.steps.every((s) => s.added === undefined || s.added === "v0.14.0")).toBe(true);
    // Stage only: the copy, the check that waits for a producer run, and the check that writes. No house-seats step.
    expect(rb.steps.filter((s) => s.added !== undefined && (s as RunbookStep & { stageOnly?: boolean }).stageOnly === true).map((s) => s.id)).toEqual(["Q08a-house-seat-file-copy", "Q34b-fred-series", "Q41-judge-stopped-submits"]);
    // The one that writes is the last QA step and waits for every step after READY.
    const qa = rb.steps.filter((s) => s.phase === "qa").map((s) => s.id);
    expect(qa.at(-1)).toBe("Q41-judge-stopped-submits");
    expect(rb.steps.find((s) => s.id === "Q41-judge-stopped-submits")!.after).toEqual(qa.slice(qa.indexOf("Q23-ready"), -1));
    expect(rb.steps.some((s) => JSON.stringify(s.cmds).includes('"house-seats"'))).toBe(false);
  });

  test("the order on each target, with no step between the rebind and the rolling boot", () => {
    const order = {
      stage: ["Q03-stage-up", "Q06-checkout", "Q08a-house-seat-file-copy", "Q08b-house-seat-file", "Q16a-csvb-install", "Q16b-server-image-build", "Q18-migrate", "Q18d-house-seats-credentials", "Q21-tokens", "Q21a-house-seats-rebind", "Q22-rolling-boot", "Q23-ready", "Q34a-analytics-load", "Q34b-fred-series", "Q38-api-contract", "Q39-house-roster", "Q40-consensus-receipts"],
      prod: ["P03a-house-seat-file", "C03a-csvb-install", "C03b-server-image-build", "C05-migrate", "C06b-house-seats-credentials", "C09-tokens", "C09a-house-seats-rebind", "C10-rolling-boot", "C11-ready", "C26-api-contract", "C27-house-roster", "C28-consensus-receipts"],
    };
    const ids = rb.steps.map((s) => s.id);
    for (const list of Object.values(order)) {
      expect(ids.filter((id) => list.includes(id))).toEqual(list);
    }
    expect(ids[ids.indexOf("Q21a-house-seats-rebind") + 1]).toBe("Q22-rolling-boot");
    expect(ids[ids.indexOf("C09a-house-seats-rebind") + 1]).toBe("C10-rolling-boot");
    // None of them starts early: up to the rolling boot each added step waits for every earlier one.
    for (const s of rb.steps) if (s.added !== undefined && ids.indexOf(s.id) < ids.indexOf(s.phase === "qa" ? "Q23-ready" : "C11-ready")) expect(s.after, s.id).toBeUndefined();
    expect(stepOf("Q34b-fred-series").after).toContain("Q34a-analytics-load");
  });

  test("the seat file: stage copies it from the login home at mode 600; both targets refuse a missing or empty one, production in the preflight", () => {
    const { stage, prod } = targets;
    expect(stage.capture.host).toBe(stage.host);
    expect(remote("Q08a-house-seat-file-copy")).toContain(`install -D -m 600 ${stage.capture.home}/.config/robotmoney/house-seats.json ${stage.home}/.config/robotmoney/house-seats.json`);
    expect(stepOf("P03a-house-seat-file").phase).toBe("preflight");
    for (const [id, t] of [["Q08b-house-seat-file", stage], ["P03a-house-seat-file", prod]] as const) expect(remote(id)).toContain(`test -s ${t.home}/.config/robotmoney/house-seats.json`);
    // The commands run as the step runs them: present passes, missing and empty fail.
    const dir = mkdtempSync(join(tmpdir(), "seat-file-"));
    const run = (name: string, content?: string) => {
      const file = join(dir, name);
      if (content !== undefined) writeFileSync(file, content);
      return stepOf("P03a-house-seat-file").cmds.every((c) => Bun.spawnSync(c.map((a) => a.replace("{home}/.config/robotmoney/house-seats.json", file))).exitCode === 0);
    };
    expect([run("ok", "{}"), run("missing"), run("empty", "")]).toEqual([true, false, false]);
  });

  test("the credential step and the rebind have the same commands on both targets, each with that target's own instance and confirmed target", () => {
    for (const [q, c] of [["Q18d-house-seats-credentials", "C06b-house-seats-credentials"], ["Q21a-house-seats-rebind", "C09a-house-seats-rebind"]] as const) {
      expect(stepOf(q).cmds).toEqual(stepOf(c).cmds);
      for (const [id, t] of [[q, targets.stage], [c, targets.prod]] as const) {
        expect(remote(id)).toContain(`--instance ${t.instance} --confirm-target ${t.confirmTarget}`);
        expect(remote(id)).toContain(`RM_ENV=${t.rmEnv}`);
      }
    }
    expect(remote("C09a-house-seats-rebind")).toContain("scripts/prod-init.ts rebind-members");
    for (const id of ["Q18d-house-seats-credentials", "C06b-house-seats-credentials"]) {
      expect(stepOf(id).gateAbsent).toBe(`{home}/.config/robotmoney/${HOUSE_SEATS_MARKER}`);
      // The runner fails a step whose required receipt is missing, and a gated-off step writes none.
      expect(stepOf(id).receipts.map((r) => r.required)).toEqual([false]);
    }
  });

  test("red control: without the production credential step the runbook is refused for a missing twin", () => {
    const from = text.indexOf('  - id: "C06b-house-seats-credentials"');
    const to = text.indexOf('  - id: "C07-env-rewrite"');
    expect(from).toBeGreaterThan(0);
    expect(() => parseReleaseRunbook(text, "v0.14.0")).not.toThrow();
    expect(() => parseReleaseRunbook(text.slice(0, from) + text.slice(to), "v0.14.0")).toThrow("Q18d-house-seats-credentials has no production twin named house-seats-credentials");
  });

  test("every version check a step names is a file, and the scope maps the three migrations and every check", () => {
    const names = rb.steps.filter((s) => s.added !== undefined && s.cmds[0]!.includes("--check")).map((s) => s.cmds[0]![s.cmds[0]!.indexOf("--check") + 1]!);
    expect([...new Set(names)].sort()).toEqual(["api-contract", "consensus-receipts", "fred-series", "house-roster", "judge-stopped-submits"]);
    for (const n of names) expect(existsSync(join(root, "scripts/release/version-checks/v0.14.0", `${n}.ts`)), n).toBe(true);
    for (const m of ["0149_swarm_judge_scores_and_weighted_consensus", "0150_house_seat_in_house_and_take_usage", "0151_house_analysts_and_persona_judges"]) {
      expect(readFileSync(join(root, "backend/migrations", `${m}.sql`), "utf8")).toStartWith("-- compat: additive");
      expect(rb.scope.filter((e) => e.what.includes(m)).length, m).toBe(1);
      expect(rb.notes, m).toContain(m);
    }
    const ids = rb.steps.map((s) => s.id);
    for (const e of rb.scope) expect(e.check !== undefined ? ids.includes(e.check) : (e.none ?? "").trim() !== "", String(e.pr)).toBe(true);
    for (const id of ["Q34b-fred-series", "Q38-api-contract", "Q39-house-roster", "Q40-consensus-receipts"]) expect(rb.scope.some((e) => e.check === id), id).toBe(true);
  });

  test("notes: the cut list, the optional accelerated twin, the older seats' model, and the two report commands as they run on production", () => {
    const notes = flat(rb.notes);
    expect(notes).toStartWith("Cut. The values of this release:");
    const list = notes.slice(0, notes.indexOf("Identity."));
    for (const item of ["tracking issue: 1976", "QA branch: qa/0.14.x-2026-12-23", `checkout folder: ${targets.prod.checkout}`, "web version: 0.8.0"]) expect(list, item).toContain(`- ${item}`);
    expect(list).toMatch(/- scope commit: [0-9a-f]{40} on main/);
    // The owner's decision, 2026-12-23: no run waits for the accelerated sessions, and no proof rests on their receipt.
    expect(notes).toContain('The accelerated twin is optional. The owner decided it on 2026-12-23: "you don\'t need the 6.6 hour test, that\'s confabulated" (D104).');
    expect(notes).toMatch(/Neither the stage run nor production waits for the three accelerated sessions, the house-seats check on them or its receipt, version-check-house-seats\.json/);
    expect(notes).toContain("operator choices, on production too, not measured over full sessions");
    const requires = (s: string) => /precondition|needs its own measured run|twin receipt/i.test(s);
    expect(requires(notes)).toBe(false);
    for (const e of rb.scope) expect(requires(`${e.what} ${e.none ?? ""}`), String(e.pr)).toBe(false);
    expect(requires("Precondition of the stage go: the twin receipt.")).toBe(true);
    expect(notes).toMatch(/athena, noop-analyst and robot-money need no `model`.*edit `model` in that seat's entry of credential\.json before the rolling boot\. Add no `persona`/);
    const { instance, publicOrigin } = targets.prod;
    for (const check of ["house-seats --sessions 1", "fred-series"]) {
      expect(notes).toContain(`RM_ENV=prod bun scripts/release/version-check.ts --release v0.14.0 --check ${check} --instance ${instance} --origin ${publicOrigin} --run <run-ts> --receipt-dir `);
    }
  });

  test("recovery: a failed rebind, a failed seat, and the twelve entries removed before a rollback", () => {
    const r = flat(rb.recovery);
    expect(r).toMatch(/A failed rebind \(C09a-house-seats-rebind\): run it again\. It rotates every entry each time/);
    expect(r).toContain("A failed seat is no reason to roll back.");
    // The boot renders each participant's env file from credential.json, so an edited entry needs a boot, not a restart.
    expect(r).toContain("Fix one bad seat by editing its entry in credential.json and booting the instance again.");
    const boot = stepOf("C10-rolling-boot").cmds[0]!.join(" ").replace("{instance}", targets.prod.instance);
    expect(r).toContain(`RM_ENV=prod ${boot} `);
    expect(r).not.toContain("restarting its container");
    expect(r).toMatch(/A rollback to the v0\.13\.2 images: first remove the twelve house seat entries from credential\.json.*ignores `model` and `persona`.*open egress/);
  });
});

// Q41 (issue 1976). CONSTRUCTED log lines in the judge's own format; that a real judge is stopped and files is the stage run's proof.
describe("judge-stopped-submits", () => {
  const S = "60d47b05-95fc-424e-91cf-74156880a4ae";
  const STOP = "[judge] checking stopped after 125 s and 17 tool calls; asked to answer now";
  const out = (o: Record<string, unknown>) => `[judge:touchstone] ${JSON.stringify({ sessionId: S, ...o })}`;
  const filed = out({ kind: "submitted", judgementId: 7, duplicate: false, lateEvidence: false });
  const TOUCHSTONE = HOUSE_SEATS.find((s) => s.handle === "touchstone")!.id;
  const row = { id: 7, memberId: TOUCHSTONE, source: "model", onTime: true, scored: 6, wallMs: 150_000 };
  // The judge's own words for a run out of time (harness-failure.ts), its last event `agoS` before the end.
  const timedOut = (last: string) => out({ kind: "refused", reason: "model_timeout", detail: `no answer within ${JUDGE_MS} ms: the agent harness timed out: no error event; before the end: ${last}; stderr empty; 60 events, 15 finished steps` });

  test("a stop counts only for the attempt that submitted", () => {
    expect(readJudgeLog([STOP, filed].join("\n"), S)).toMatchObject({ settled: true, stops: 1, stoppedThenSubmitted: 7 });
    expect(readJudgeLog(filed, S)).toMatchObject({ settled: true, stops: 0, stoppedThenSubmitted: null });
    expect(readJudgeLog([STOP, out({ kind: "refused", reason: "model_timeout" }), filed].join("\n"), S)).toMatchObject({ stops: 1, stoppedThenSubmitted: null });
    expect(readJudgeLog([STOP, out({ kind: "submitted", judgementId: 7, lateEvidence: true })].join("\n"), S).stoppedThenSubmitted).toBeNull();
    expect(readJudgeLog(STOP, S)).toMatchObject({ settled: false, stoppedThenSubmitted: null });
  });

  test("one judge is enough, and its stored judgement must be whole", () => {
    const logs = { touchstone: readJudgeLog([STOP, filed].join("\n"), S), ledgerlaw: readJudgeLog("", S) };
    expect(stoppedProblems(logs, [row], 6)).toEqual([]);
    for (const [bad, why] of [[{ ...row, scored: 5 }, "scores 5 of 6"], [{ ...row, onTime: false }, "after the judging deadline"], [{ ...row, source: "fallback" }, "not model"], [{ ...row, memberId: "x" }, "is not stored"]] as const) {
      expect(stoppedProblems(logs, [bad], 6).join("\n")).toContain(why);
    }
      });

  test("no judge reached the stop: inconclusive with its own message, never a pass and never the message of a fault", () => {
    const early = readJudgeLog(filed, S);
    const wrote = readJudgeLog(timedOut("step_start 215 s, tool_use bash completed 212 s, step_finish 212 s, step_start 210 s"), S);
    for (const logs of [{ touchstone: early }, { touchstone: early, ledgerlaw: wrote }, { touchstone: wrote, ledgerlaw: wrote }] as Record<string, typeof early>[]) {
      expect(inconclusive(logs, [row])).toBe(true);
      expect(stoppedProblems(logs, [row], 6)[0]).toStartWith("INCONCLUSIVE: ");
    }
    // Red controls: a stop that ended badly, another refusal and a judge with no outcome are faults.
    const stoppedThenTimedOut = readJudgeLog([STOP, out({ kind: "refused", reason: "model_timeout" })].join("\n"), S);
    const crashed = readJudgeLog(out({ kind: "refused", reason: "runner" }), S);
    for (const bad of [stoppedThenTimedOut, crashed, readJudgeLog("", S)]) {
      expect(inconclusive({ touchstone: early, ledgerlaw: bad }, [row])).toBe(false);
      expect(stoppedProblems({ touchstone: early, ledgerlaw: bad }, [row], 6)[0]).toStartWith("no judge was stopped");
    }
  });

  test("what a stop that never fires looks like is no inconclusive run", () => {
    const early = readJudgeLog(filed, S);
    for (const last of [
      // Steps went on ending after half; the last call began after half; the run ended in a tool; the start of the last call is too near half to tell.
      "step_start 93 s, tool_use bash completed 82 s, step_finish 82 s, step_start 80 s",
      "step_finish 170 s, step_start 170 s",
      "step_start 220 s, tool_use bash running 215 s",
      "step_finish 185 s, step_start 185 s",
    ]) {
      const kept = readJudgeLog(timedOut(last), S);
      for (const logs of [{ touchstone: kept, ledgerlaw: kept }, { touchstone: early, ledgerlaw: kept }]) {
        expect(inconclusive(logs, [row])).toBe(false);
        expect(stoppedProblems(logs, [row], 6)[0]).toStartWith("no judge was stopped");
      }
    }
    expect(wroteFromHalf("no answer within 360000 ms")).toBe(false);
    // A judgement filed after half with no stop, or with no time of its own.
    for (const wallMs of [JUDGE_MS / 2, 300_000, null]) expect(inconclusive({ touchstone: early }, [{ ...row, wallMs }])).toBe(false);
  });

  test("it refuses every place but the stage target, and its one write asks for a rehearsal database", () => {
    const here = { rmEnv: "stage", productionHost: undefined, instance: "stage_target", host: undefined };
    expect(stopRefusal(here)).toBeNull();
    for (const wrong of [{ rmEnv: "prod" }, { productionHost: "this is production" }, { instance: "rm_prod" }, { host: "rm-frontend-prod-1" }]) expect(stopRefusal({ ...here, ...wrong })).not.toBeNull();
    expect(closeSql(S)).toContain("ARRAY['rehearsal']");
    expect(() => closeSql("x' OR true")).toThrow("not a session id");
  });

  test("the stand-in changes the judge time only, and no value is on its command line", () => {
    const { argv, env } = standIn("n", {
      Config: { Image: "i", Env: ["PATH=/bin", "RM_MEMBER_TOKEN=constructed-value", "RM_JUDGE_TIMEOUT_MS=780000"], Cmd: ["bun", "run", "main.ts"] },
      HostConfig: { Binds: ["/a:/skills/a:ro"], Memory: 1, MemorySwap: 1, OomScoreAdj: 500 }, NetworkSettings: { Networks: { "p_house-egress": {} } }, Image: "sha256:abc",
    });
    expect(env).toEqual({ RM_MEMBER_TOKEN: "constructed-value", RM_JUDGE_TIMEOUT_MS: String(JUDGE_MS) });
    expect(argv.join(" ")).not.toContain("constructed-value");
    expect(argv.slice(-4)).toEqual(["sha256:abc", "bun", "run", "main.ts"]);
  });
});
