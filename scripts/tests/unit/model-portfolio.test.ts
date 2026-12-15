import { describe, expect, test } from "bun:test";
import {
  callsSince,
  changeSession,
  lastChangeLink,
  changeMoves,
  compareRows,
  fmtDay,
  historyModel,
  holdsLine,
  justChanged,
  listDays,
  modelSession,
  perfLines,
  rangeChips,
  recordBuckets,
  signerLabel,
  regimeReading,
  regimeSince,
  riskOnShare,
  stepChange,
  targetRecord,
  targetRows,
  tenthsKeepingTotal,
  toggleLine,
  updatesNotApplied,
} from "../../../frontend/public/assets/js/app/lib/model-portfolio.js";
import { perfModel, perfReturns, perfRisk } from "../../../frontend/public/assets/js/app/lib/track-record.js";

// The allocation DTO as production served it on 30 Nov 2026.
const DTO = {
  strategy: [
    { label: "Conservative DeFi Yield", targetPct: 50 },
    { label: "Protocol Tokens", targetPct: 7 },
    { label: "Real World Assets", targetPct: 29 },
    { label: "Hard Assets", targetPct: 14 },
  ],
  buckets: [
    { key: "defi-yield", label: "Conservative DeFi Yield", items: [{ label: "Aave", targetPct: 25 }, { label: "Morpho", targetPct: 25 }, { label: "Compound", targetPct: 25 }, { label: "Sky", targetPct: 25 }] },
    { key: "protocol-tokens", label: "Protocol Tokens", items: [{ label: "BTC", targetPct: 50 }, { label: "ETH", targetPct: 50 }] },
    { key: "rwa", label: "Real World Assets", items: [{ label: "SPY", targetPct: 100 }] },
    { key: "hard-assets", label: "Hard Assets", items: [{ label: "Gold", targetPct: 100 }] },
  ],
  asOf: "2026-11-04",
};

const session = (date: string, release: string | null, regime = "neutral", extra: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-0000000000${date.slice(-2)}`,
  date,
  subjectId: "robotmoney-allocation",
  state: "published",
  publishedAt: `${date}T13:07:20.000Z`,
  regimeSummary: { regime },
  swarmRecommendation: {
    type: "bucket_weights",
    quorum: { submitted: 6 },
    weights: [
      { bucket: "conservative_defi_yield", weight: 0.54333333 },
      { bucket: "hard_assets", weight: 0.17666667 },
      { bucket: "protocol_tokens", weight: 0.05 },
      { bucket: "real_world_assets", weight: 0.23 },
    ],
    release_safety: release ? { release } : undefined,
  },
  referenceAllocation: { asof: "2026-11-04", buckets: [{ id: "conservative_defi_yield", target_weight: 0.5 }, { id: "protocol_tokens", target_weight: 0.07 }, { id: "real_world_assets", target_weight: 0.29 }, { id: "hard_assets", target_weight: 0.14 }] },
  ...extra,
});

describe("model portfolio targets (RM-224)", () => {
  test("rows carry the site's sleeve names and hues, in the published order", () => {
    const rows = targetRows(DTO);
    expect(rows.map((r) => r.name)).toEqual(["Risk-off assets", "Crypto", "US equities", "Gold"]);
    expect(rows.map((r) => r.target)).toEqual([50, 7, 29, 14]);
    expect(rows.map((r) => r.hue)).toEqual(["#5fb3a1", "#b5e05a", "#9b7bf0", "#f0dca0"]);
    expect(rows.map((r) => r.holds)).toEqual([
      "USDC lent on Aave, Morpho, Compound, Sky",
      "BTC and ETH, half each",
      "SPY",
      "Gold",
    ]);
    expect(riskOnShare(rows)).toBe(50);
  });


  test("a closed sleeve at 0% is left out", () => {
    const rows = targetRows({ strategy: [{ label: "Conservative DeFi Yield", targetPct: 100 }, { label: "Agent Tokens", targetPct: 0 }], buckets: [] });
    expect(rows.map((r) => r.name)).toEqual(["Risk-off assets"]);
  });

  test("holdsLine states unequal parts", () => {
    expect(holdsLine("protocol_tokens", [{ label: "BTC", pct: 60 }, { label: "ETH", pct: 40 }])).toBe("BTC 60%, ETH 40%");
    expect(holdsLine("x", [])).toBe("");
  });
});

describe("sessions against the targets", () => {
  test("a session reduces to its average, call, regime and analysts", () => {
    const m = modelSession(session("2026-11-29", "hold"))!;
    expect(m.avg).toEqual({ conservative_defi_yield: 54.3, protocol_tokens: 5, real_world_assets: 23, hard_assets: 17.7 });
    expect(m.call).toBe("hold");
    expect(m.regime).toBe("neutral");
    expect(m.analysts).toBe(6);
    expect(m.href).toBe("/swarm/sessions/00000000-0000-4000-8000-000000000029");
    expect(modelSession(session("2026-11-22", "safe"))!.call).toBe("update");
    expect(modelSession(session("2026-11-07", null))!.call).toBeNull();
  });

  test("the difference is of the two printed tenths", () => {
    const rows = compareRows(targetRows(DTO), modelSession(session("2026-11-29", "hold")));
    expect(rows.map((r) => [r.avg, r.diff])).toEqual([[54.3, 4.3], [5, -2], [23, -6], [17.7, 3.7]]);
    expect(compareRows(targetRows(DTO), null)[0].avg).toBeNull();
  });

  test("calls since the targets were set, oldest first", () => {
    const sessions = ["2026-11-29", "2026-11-22", "2026-11-03"].map((d) => modelSession(session(d, d === "2026-11-22" ? "safe" : "hold"))!);
    expect(callsSince(sessions, "2026-11-04").map((s) => s.date)).toEqual(["2026-11-22", "2026-11-29"]);
    expect(callsSince(sessions, null)).toEqual([]);
  });

  test("the regime's run", () => {
    const s = [["2026-11-29", "neutral"], ["2026-11-21", "neutral"], ["2026-11-20", "risk_off"]].map(([d, r]) => modelSession(session(d, "hold", r))!);
    expect(regimeSince(s)).toBe("2026-11-21");
  });

  test("targets newer than the latest session's brief read as just changed", () => {
    const latest = modelSession(session("2026-11-29", "hold"))!;
    expect(justChanged(targetRows(DTO), "2026-11-04", latest)).toBeNull();
    const older = modelSession(session("2026-11-03", "hold", "neutral", {
      referenceAllocation: { asof: "2026-06-02", buckets: [{ id: "conservative_defi_yield", target_weight: 0.95 }, { id: "agent_tokens", target_weight: 0.05 }] },
    }))!;
    const c = justChanged(targetRows(DTO), "2026-11-04", older)!;
    expect(c.from).toBe("2026-06-02");
    expect(c.rows.map((r) => [r.name, r.was, r.now, r.diff])).toEqual([
      ["Risk-off assets", 95, 50, -45],
      ["Small Cap Tokens", 5, 0, -5],
      ["Crypto", 0, 7, 7],
      ["US equities", 0, 29, 29],
      ["Gold", 0, 14, 14],
    ]);
  });
});

// Sessions as production briefs them: 95/5/0/0 (as of 2 Jun) from 13 Jun, a
// session with no brief on record, then 50/7/29/14 (as of 4 Nov).
const OLD_REF = { asof: "2026-06-02", buckets: [{ id: "conservative_defi_yield", target_weight: 0.95 }, { id: "agent_tokens", target_weight: 0.05 }, { id: "protocol_tokens", target_weight: 0 }, { id: "real_world_assets", target_weight: 0 }] };
const BRIEFED = () => [
  session("2026-06-05", null, "risk_off", { referenceAllocation: null }),
  session("2026-06-13", "hold", "risk_off", { referenceAllocation: OLD_REF }),
  session("2026-08-10", "hold", "risk_off", { referenceAllocation: null }),
  session("2026-10-30", "safe", "risk_off", { referenceAllocation: OLD_REF }),
  session("2026-10-31", "hold", "risk_off", { referenceAllocation: OLD_REF }),
  session("2026-11-04", "hold"),
  session("2026-11-18", "safe"),
  session("2026-11-29", "hold"),
].map((s) => modelSession(s)!);
// The record the allocation route serves as `changes` (#1786), oldest first:
// 95/5/0/0 from 2 Jun, then 50/7/29/14 from 4 Nov, keyed by the route's
// sleeve keys and in targetPct.
const CHANGES = [
  { effectiveDate: "2026-06-02", weights: { "defi-yield": 95, "agent-tokens": 5, "protocol-tokens": 0, rwa: 0 }, from: null, signer: "seed", sessionId: null },
  {
    effectiveDate: "2026-11-04",
    weights: { "defi-yield": 50, "protocol-tokens": 7, rwa: 29, "hard-assets": 14 },
    from: { "defi-yield": 95, "agent-tokens": 5, "protocol-tokens": 0, rwa: 0 },
    signer: "migration 0129",
    sessionId: null,
  },
];
const RECORD = () => targetRecord({ ...DTO, changes: CHANGES });

describe("the target record, from the served `changes` (#1786)", () => {
  test("each served entry is a change, oldest first, keyed by the page's sleeves, with its signer", () => {
    const r = RECORD();
    expect(r.map((c) => [c.date, c.source, c.signer, c.sessionId, c.session])).toEqual([
      ["2026-06-02", "record", "seed", null, null],
      ["2026-11-04", "record", "migration 0129", null, null],
    ]);
    expect(r[0].from).toBeNull();
    expect(r[1].from).toEqual({ conservative_defi_yield: 95, agent_tokens: 5, protocol_tokens: 0, real_world_assets: 0 });
    expect(r[1].weights).toEqual({ conservative_defi_yield: 50, protocol_tokens: 7, real_world_assets: 29, hard_assets: 14 });
    // Served out of order, it still reads oldest first.
    expect(targetRecord({ changes: [...CHANGES].reverse() }).map((c) => c.date)).toEqual(["2026-06-02", "2026-11-04"]);
  });

  test("a change a session applied links to that session; signers read as the page words them", () => {
    const id = "11111111-2222-4333-8444-555555555555";
    const applied = { effectiveDate: "2026-12-01", weights: { "defi-yield": 55, "protocol-tokens": 7, rwa: 29, "hard-assets": 9 }, from: CHANGES[1].weights, signer: "swarm-update", sessionId: id };
    const r = targetRecord({ changes: [...CHANGES, applied] });
    expect(r[2].session).toEqual({ date: "2026-12-01", href: `/swarm/sessions/${id}` });
    expect(r.map((c) => signerLabel(c.signer))).toEqual(["Seed", "Migration 0129", "Swarm Update"]);
    expect(signerLabel("")).toBe("–");
  });

  test("the record is built from `changes` alone: the sessions' briefs (referenceAllocation) are never read", () => {
    // No record served is no record, whatever the sessions were briefed with.
    expect(targetRecord(DTO)).toEqual([]);
    expect(targetRecord({ ...DTO, referenceAllocation: OLD_REF, sessions: BRIEFED() })).toEqual([]);
    expect(targetRecord(null)).toEqual([]);
    expect(String(targetRecord)).not.toContain("referenceAllocation");
    expect(String(targetRecord)).not.toContain(".ref");
  });

  test("a closed sleeve keeps its own name and hue, and its move reads as removed", () => {
    expect(recordBuckets(RECORD()).map((b) => [b.name, b.hue])).toEqual([
      ["Risk-off assets", "#5fb3a1"], ["Small Cap Tokens", "#e8a640"], ["Crypto", "#b5e05a"], ["US equities", "#9b7bf0"], ["Gold", "#f0dca0"],
    ]);
    expect(changeMoves(RECORD()[1]).map((m) => [m.name, m.was, m.now, m.diff, m.note])).toEqual([
      ["US equities", 0, 29, 29, ""],
      ["Gold", 0, 14, 14, "new"],
      ["Crypto", 0, 7, 7, ""],
      ["Risk-off assets", 95, 50, -45, ""],
      ["Small Cap Tokens", 5, 0, -5, "removed"],
    ]);
    expect(changeMoves(RECORD()[0])).toEqual([]);
  });

  test("an Update is not applied when no change took effect before the next session", () => {
    expect(updatesNotApplied(BRIEFED(), RECORD())).toEqual(["2026-10-30", "2026-11-18"]);
    // A change the day after an Update reads as following it.
    const followed = [...BRIEFED().filter((s) => s.date !== "2026-10-31")];
    expect(updatesNotApplied(followed, RECORD())).toEqual(["2026-11-18"]);
    // An Update that sets the targets itself (#1813) changes them on its own day.
    const sameDay = [...RECORD(), { date: "2026-11-18", source: "record" as const, weights: { conservative_defi_yield: 48, protocol_tokens: 8, real_world_assets: 28, hard_assets: 16 }, from: RECORD()[1].weights, session: null }];
    expect(updatesNotApplied(BRIEFED(), sameDay)).toEqual(["2026-10-30"]);
  });
});

describe("target history and timeframes", () => {
  test("a record shorter than a month offers one chip, named for its start", () => {
    expect(rangeChips("2026-11-04", "2026-11-30")).toEqual([{ key: "all", label: "Since Nov 4" }]);
    expect(rangeChips("2026-11-04", "2027-03-01").map((c) => c.label)).toEqual(["1M", "3M", "YTD", "Since Nov 4"]);
    expect(rangeChips("2026-06-02", "2026-11-30", "Since inception").map((c) => c.label)).toEqual(["1M", "3M", "Since inception"]);
  });

  test("the bands hold flat between changes, with each change and each Update not applied on the axis", () => {
    const m = historyModel({ changes: RECORD(), end: "2026-11-30", updates: ["2026-10-30", "2026-11-18"] });
    expect(m.from).toBe("2026-06-02");
    expect(m.xs.map((x) => Math.round(x))).toEqual([0, 856, 856, 1000]);
    expect(m.series.map((s) => [s.token, s.shares])).toEqual([
      ["conservative_defi_yield", [0.95, 0.95, 0.5, 0.5]],
      ["agent_tokens", [0.05, 0.05, 0, 0]],
      ["protocol_tokens", [0, 0, 0.07, 0.07]],
      ["real_world_assets", [0, 0, 0.29, 0.29]],
      ["hard_assets", [0, 0, 0.14, 0.14]],
    ]);
    expect(m.changes.map((c) => [c.i, c.date])).toEqual([[0, "2026-06-02"], [1, "2026-11-04"]]);
    expect(m.updates.map((u) => u.date)).toEqual(["2026-10-30", "2026-11-18"]);
    expect(m.ticks.map((t) => t.label)).toEqual(["Jun 2", "Jul", "Aug", "Sep", "Oct", "Nov", "Nov 30"]);
  });

  test("a range opens on the targets in force at its start", () => {
    const m = historyModel({ changes: RECORD(), end: "2026-11-30", range: "1m" });
    expect(m.from).toBe("2026-10-31");
    expect(m.changes.map((c) => c.i)).toEqual([1]);
    expect(m.series.find((s) => s.token === "conservative_defi_yield")!.shares).toEqual([0.95, 0.95, 0.5, 0.5]);
  });

  test("markers step and clamp", () => {
    expect(stepChange(null, -1, 1)).toBe(0);
    expect(stepChange(0, 1, 1)).toBe(0);
    expect(stepChange(1, -1, 3)).toBe(0);
    expect(stepChange(null, 1, 0)).toBeNull();
  });

  test("days list as a reader says them", () => {
    expect(listDays(["2026-11-18", "2026-11-21", "2026-11-22"])).toBe("Nov 18, 21 and 22");
    expect(listDays(["2026-10-30", "2026-11-18"])).toBe("Oct 30 and Nov 18");
    expect(listDays(["2026-11-18"])).toBe("Nov 18");
    expect(listDays(["2026-10-30", "2026-11-18", "2026-11-21", "2026-11-22"])).toBe("Oct 30, and Nov 18, 21 and 22");
    expect(listDays(["2026-09-01", "2026-10-02", "2026-11-03"])).toBe("Sep 1, Oct 2, and Nov 3");
    expect(fmtDay("2026-11-04")).toBe("Nov 4, 2026");
  });
});

describe("performance line toggles", () => {
  test("the model portfolio's line cannot be switched off", () => {
    const lines = perfLines();
    expect(toggleLine(lines, "model")).toBe(lines);
  });

  test("at least one line stays on", () => {
    let lines = perfLines();
    lines = toggleLine(lines, "sp500");
    lines = toggleLine(lines, "tbills");
    expect(lines.filter((l) => l.on).map((l) => l.key)).toEqual(["model"]);
    lines = toggleLine(lines, "sp500");
    expect(lines.find((l) => l.key === "sp500")!.on).toBe(true);
    const unlocked = lines.map((l) => ({ ...l, locked: false, on: l.key === "tbills" }));
    expect(toggleLine(unlocked, "tbills")).toBe(unlocked);
  });
});

describe("the swarm average, to a tenth (RM-224)", () => {
  test("the tenths sum to the rounded total: three views of 100 never print 100.1%", () => {
    // The spare tenths go to the largest remainders. Equal thirds rounded
    // alone (5.7, 24.7, 18.7 beside 51.0) printed a total of 100.1%.
    const t = tenthsKeepingTotal({ a: 51, b: 5.68, c: 24.64, d: 18.68 });
    expect(Object.values(t).reduce((x, y) => x + y, 0)).toBeCloseTo(100, 9);
    expect(t).toEqual({ a: 51, b: 5.7, c: 24.6, d: 18.7 });
    const thirds = tenthsKeepingTotal({ a: 51, b: 17 / 3, c: 74 / 3, d: 56 / 3 });
    expect(Object.values(thirds).reduce((x, y) => x + y, 0)).toBeCloseTo(100, 9);
  });

  test("values already in tenths are left as they are", () => {
    expect(tenthsKeepingTotal({ a: 50, b: 7, c: 29, d: 14 })).toEqual({ a: 50, b: 7, c: 29, d: 14 });
  });
});

describe("today's regime (RM-224)", () => {
  test("read only from an answer that names v5", () => {
    expect(regimeReading({ methodology: "v5", latest: { regime: "risk_off", date: "2026-12-02T00:00:00Z" } })).toEqual({ state: "risk_off", date: "2026-12-02" });
    // An API before v5 names no methodology: its label would contradict /optimizers.
    expect(regimeReading({ latest: { regime: "neutral", date: "2026-12-02" } })).toBeNull();
    expect(regimeReading({ methodology: "v5", latest: { regime: "unknown", date: "2026-12-02" } })).toBeNull();
    expect(regimeReading(null)).toBeNull();
  });
});

// The weights' last change links to the session whose Update made it, when
// one did (David, 9 Dec 2026), else to the weights' history.
describe("changeSession / lastChangeLink", () => {
  const s = (date: string, call: "update" | "hold" | null, avg: Record<string, number> | null) =>
    ({ id: null, date, publishedAt: `${date}T13:00:00Z`, href: `/swarm/${date}/robotmoney-allocation`, regime: null, call, analysts: null, avg, ref: null });
  const now = { conservative_defi_yield: 50, directional_crypto: 7, opportunistic: 29, hard_assets: 14 };
  test("an Update whose recommendation became the weights is the change's session", () => {
    const sessions = [s("2026-11-20", "update", { ...now }), s("2026-11-21", "hold", { ...now, opportunistic: 28, hard_assets: 15 })];
    expect(changeSession(sessions, "2026-11-20", now)?.date).toBe("2026-11-20");
    expect(lastChangeLink(sessions, "2026-11-20", now)).toEqual({ date: "Nov 20, 2026", href: "/swarm/2026-11-20/robotmoney-allocation" });
  });
  test("a Hold, other weights, or a session after the change never claim it", () => {
    expect(changeSession([s("2026-11-04", "hold", { ...now })], "2026-11-04", now)).toBeNull();
    expect(changeSession([s("2026-11-04", "update", { ...now, hard_assets: 15 })], "2026-11-04", now)).toBeNull();
    expect(changeSession([s("2026-11-05", "update", { ...now })], "2026-11-04", now)).toBeNull();
  });
  test("with no session, the history, or no link at all", () => {
    expect(lastChangeLink([s("2026-11-04", "hold", { ...now })], "2026-11-04", now)).toEqual({ date: "Nov 4, 2026", href: "/model-portfolio#history" });
    expect(lastChangeLink([], "2026-11-04", now, null)).toEqual({ date: "Nov 4, 2026", href: null });
    expect(lastChangeLink([], null, now)).toBeNull();
  });
});

describe("the model portfolio's performance (#1812)", () => {
  const series = (end: number) => Array.from({ length: 40 }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 4 + i)).toISOString().slice(0, 10), value: 100 + (end - 100) * (i / 39) }));
  const res = {
    targetsInForce: { values: series(104), cumulativeReturn: 0.04, annualisedVolatility: 0.1, maxDrawdown: -0.02, sharpe: null,
      returns: { oneMonth: 0.03, threeMonths: null, sinceStart: 0.04 } },
    benchmarks: { sp500: { values: series(102), returns: { oneMonth: 0, threeMonths: null, sinceStart: 0.02 } }, tbills: { values: series(100.5), returns: { oneMonth: 0.004, threeMonths: null, sinceStart: 0.005 } } },
  };
  test("three lines, each from 100, and a range re-bases them", () => {
    const all = perfModel(res)!;
    expect(all.lines.map((l) => l.key)).toEqual(["model", "sp500", "tbills"]);
    expect(all.lines.every((l) => l.values[0] === 100)).toBe(true);
    const month = perfModel(res, { range: "1m" })!;
    expect(month.lines[0].values[0]).toBe(100);
    expect(month.days.length).toBeLessThan(all.days.length);
  });
  test("a line switched off leaves; nothing served is null", () => {
    expect(perfModel(res, { on: ["model", "tbills"] })!.lines.map((l) => l.key)).toEqual(["model", "tbills"]);
    expect(perfModel({})).toBeNull();
    expect(perfModel({ targetsInForce: { values: [{ date: "2026-11-04", value: 100 }] } })).toBeNull();
  });
  test("a null window is a dash, a zero is a figure", () => {
    const rows = perfReturns(res);
    expect(rows.map((r) => [r.m1, r.m3, r.all])).toEqual([["+3.0%", "–", "+4.0%"], ["0.0%", "–", "+2.0%"], ["+0.4%", "–", "+0.5%"]]);
    expect(perfReturns(null).flatMap((r) => [r.m1, r.m3, r.all])).toEqual(Array(9).fill("–"));
    expect(perfRisk(res).map((r) => r.v)).toEqual(["10.0%", "−2.0%", "–"]);
    expect(perfRisk(null).map((r) => r.v)).toEqual(["–", "–", "–"]);
  });
});
