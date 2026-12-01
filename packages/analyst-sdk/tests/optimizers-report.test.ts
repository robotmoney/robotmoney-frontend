// Issue 1767: the portfolio backtests' report functions on hand-built values.
// portfolioBacktestsArtifact assembles the stored element; shapeOptimizers
// shapes the served /optimizers snapshot from it: Lex's engine order, his
// benchmark keys (cash, sp500 and eth for stables_only, sp500_hodl and
// eth_hodl), stats from the since-inception window, and the regime bands on
// the naive curve's dates. Also the v5 series mapping of the two prices only
// the portfolio backtests read.
import { describe, expect, test } from "bun:test";
import { OPTIMIZER_BENCHMARKS, portfolioBacktestsArtifact, shapeOptimizers } from "../src/report/optimizers.ts";
import { WEIGHTING_RULE_KEYS, type WeightingFigures } from "../src/allocate/weighting-rules.ts";
import type { CurveGroup, EquityCurve, Window } from "../src/analyze/equity-curves.ts";
import { SERIES_MAPPING, V5_SERIES_MAPPING, inputHistoryFromStorage, readKeysOf } from "../src/series-ids.ts";
import { seriesMappingFor } from "../src/model/preset-series.ts";

const AXIS = ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04", "2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09"];

const win = (first: string, last: string, k: number): Window => ({ first_day: first, last_day: last, final_value: 1 + k / 10, cagr: k / 100, sharpe: k / 7, max_drawdown: -k / 50, trades: k, n_days: 8 });

/** A curve whose since-inception figures are distinct per `k`, and whose trailing window differs from them. */
function curve(k: number, kind: EquityCurve["kind"] = "strategy", dates = ["2026-01-02", "2026-01-09"]): EquityCurve {
  return {
    kind,
    first_day: dates[0]!,
    last_day: dates[dates.length - 1]!,
    final_value: 1 + k / 10,
    windows: { since_inception: win(dates[0]!, dates[dates.length - 1]!, k), trailing_12m: win("2026-01-05", "2026-01-09", k + 100) },
    equity_curve: dates.map((date, i) => ({ date, value: i === 0 ? 1 : 1 + k / 10 })),
  };
}

const NAIVE_DATES = ["2026-01-02", "2026-01-03", "2026-01-09"];
function weightingGroup(): CurveGroup {
  // Built in reverse of Lex's order, so his order is the function's, not the input's.
  const g: CurveGroup = {};
  for (const [i, key] of [...WEIGHTING_RULE_KEYS].reverse().entries()) g[key] = curve(10 + i);
  g.naive = curve(1, "strategy", NAIVE_DATES);
  g.eth_hodl = curve(21, "buy_and_hold_benchmark");
  g.sp500_hodl = curve(22, "buy_and_hold_benchmark");
  g.stables_only = curve(23, "cash");
  return g;
}

function figures(): WeightingFigures {
  const engines = {} as WeightingFigures["engines"];
  for (const [i, key] of WEIGHTING_RULE_KEYS.entries()) engines[key] = { money: { crypto: i / 10, us_equities: 0.5, gold: 0.5 - i / 10 }, risk: { crypto: 0.2, us_equities: 0.3, gold: 0.5 + i }, target: null };
  return {
    asof: "2026-01-09", rebalance_date: "2026-01-01", cost_bps: 10, label_share: { risk_off: 0.05, neutral: 0.5, risk_on: 0.95 }, assets: ["crypto", "us_equities", "gold"],
    volatility_1y: { crypto: 0.5, us_equities: 0.1, gold: 0.2 }, covariance_1y: [[0.25, 0, 0], [0, 0.01, 0], [0, 0, 0.04]], covariance_full: [[0.3, 0, 0], [0, 0.02, 0], [0, 0, 0.05]],
    expected_return: { crypto: 0.234, us_equities: 0.075, gold: 0.055 }, cash_rate: 0.04, engines,
  };
}

const LABELS = ["risk_off", "risk_off", "neutral", "neutral", "neutral", "risk_on", "risk_on", "risk_on", "risk_off"];
const COMPOSITE = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.09];

function element() {
  return portfolioBacktestsArtifact({
    asof: "2026-01-09", methodology: "v5", dateAxis: AXIS, labels: LABELS, composite: COMPOSITE,
    markets: { eth: { composite: curve(31) }, sp500: { composite: curve(32) }, mixed: { composite: curve(33) } },
    weighting: { figures: figures(), curves: weightingGroup() },
  });
}

describe("portfolioBacktestsArtifact (issue 1767)", () => {
  test("holds the four groups, the figures, the label on each of the naive curve's dates and the as-of day's label and composite", () => {
    const e = element();
    expect(Object.keys(e.backtest)).toEqual(["eth", "sp500", "mixed", "portfolio_weighting_rules"]);
    expect(e.backtest.eth.composite!.final_value).toBe(1 + 31 / 10);
    expect(e.optimizers.cash_rate).toBe(0.04);
    expect(e.regime).toEqual([{ date: "2026-01-02", state: "risk_off" }, { date: "2026-01-03", state: "neutral" }, { date: "2026-01-09", state: "risk_off" }]);
    expect(e.regime_model).toEqual({ date: "2026-01-09", state: "risk_off", composite: 0.09 });
    expect({ asof: e.asof, methodology: e.methodology }).toEqual({ asof: "2026-01-09", methodology: "v5" });
  });
  test("refuses a missing group, a missing naive curve and an axis that does not end on the as-of day", () => {
    const base = { asof: "2026-01-09", methodology: "v5", dateAxis: AXIS, labels: LABELS, composite: COMPOSITE, weighting: { figures: figures(), curves: weightingGroup() } };
    expect(() => portfolioBacktestsArtifact({ ...base, markets: { eth: {}, sp500: {} } })).toThrow(/no mixed/);
    const noNaive = weightingGroup();
    delete noNaive.naive;
    expect(() => portfolioBacktestsArtifact({ ...base, markets: { eth: {}, sp500: {}, mixed: {} }, weighting: { figures: figures(), curves: noNaive } })).toThrow(/no naive/);
    expect(() => portfolioBacktestsArtifact({ ...base, asof: "2026-01-08", markets: { eth: {}, sp500: {}, mixed: {} } })).toThrow(/not on the as-of day/);
  });
});

describe("shapeOptimizers (issue 1767)", () => {
  const run = { runId: "42", artifactId: "7", vintageId: "9", methodology: "v5" };
  const checksum = "ab".repeat(32);
  const snap = shapeOptimizers(element(), { checksum, run });

  test("keeps Lex's engine order and maps stables_only, sp500_hodl and eth_hodl to cash, sp500 and eth", () => {
    expect(snap.engines.map((e) => e.key)).toEqual(["naive", "inverse_vol", "equal_risk", "risk_budget", "min_variance", "markowitz"]);
    expect(snap.benchmarks.map((b) => b.key)).toEqual(["cash", "sp500", "eth"]);
    expect(OPTIMIZER_BENCHMARKS).toEqual([["cash", "stables_only"], ["sp500", "sp500_hodl"], ["eth", "eth_hodl"]]);
    expect(snap.benchmarks.map((b) => b.stats.final_value)).toEqual([1 + 23 / 10, 1 + 22 / 10, 1 + 21 / 10]);
    expect(snap.engines[1]!.money).toEqual(figures().engines.inverse_vol.money);
    expect(snap.engines[5]!.risk).toEqual(figures().engines.markowitz.risk);
  });

  test("takes stats from since_inception, never from a trailing window, and the curve from the sampled equity curve", () => {
    const naive = snap.engines[0]!;
    expect(naive.stats).toEqual({ final_value: 1.1, cagr: 0.01, sharpe: 1 / 7, max_drawdown: -1 / 50, start_date: "2026-01-02", end_date: "2026-01-09" });
    expect(naive.curve.map((p) => p.date)).toEqual(NAIVE_DATES);
    const markowitz = snap.engines[5]!;
    expect(markowitz.stats.sharpe).toBe(10 / 7); // markowitz is the first curve built (k = 10); its trailing window has k = 110
  });

  test("takes regime from the naive curve's dates, names the run, and serves the figures and the snapshot id", () => {
    expect(snap.regime.map((r) => r.date)).toEqual(NAIVE_DATES);
    // Issue 1798: a v5 element stores the rank; the composite is the caller's panel mean, null when none is given.
    expect(snap.regime_model).toEqual({ name: "v5", source: "ledger run 42", date: "2026-01-09", state: "risk_off", composite: null, compositeRank: 0.09 });
    expect(shapeOptimizers(element(), { checksum, run, composite: 0.32 }).regime_model).toEqual({ name: "v5", source: "ledger run 42", date: "2026-01-09", state: "risk_off", composite: 0.32, compositeRank: 0.09 });
    expect(shapeOptimizers({ ...element(), methodology: "v4" }, { checksum, run, composite: 0.32 }).regime_model).toEqual({ name: "v4", source: "ledger run 42", date: "2026-01-09", state: "risk_off", composite: 0.09, compositeRank: null });
    expect(snap.snapshot_id).toBe(checksum.slice(0, 12));
    expect(snap.run).toEqual(run);
    expect(snap.cash_rate).toBe(0.04);
    expect(snap.covariance_full).toEqual(figures().covariance_full);
    expect(Object.keys(snap)).toEqual([
      "asof", "rebalance_date", "snapshot_id", "cost_bps", "label_share", "assets", "volatility_1y", "covariance_1y", "covariance_full", "expected_return", "cash_rate",
      "regime_model", "regime", "benchmarks", "engines", "run",
    ]);
  });

  test("includeBacktests adds the four groups with every window; without it there is no backtests key", () => {
    expect("backtests" in snap).toBe(false);
    const full = shapeOptimizers(element(), { checksum, run, includeBacktests: true });
    expect(Object.keys(full.backtests!)).toEqual(["eth", "sp500", "mixed", "portfolio_weighting_rules"]);
    expect(full.backtests!.portfolio_weighting_rules.naive!.windows.trailing_12m!.sharpe).toBe(101 / 7);
  });
});

describe("the v5 series mapping of the portfolio backtests' prices (issue 1767)", () => {
  test("maps research:BTC-USD to BTC and yahoo:GLD to GLD under the portfolio consumer", () => {
    const rows = [
      { sourceKey: "research:BTC-USD", marketDate: "2026-01-02", value: 90_000 },
      { sourceKey: "yahoo:GLD", marketDate: "2026-01-02", value: 250 },
    ];
    expect(inputHistoryFromStorage(rows, V5_SERIES_MAPPING)).toEqual({ BTC: [{ date: "2026-01-02", value: 90_000 }], GLD: [{ date: "2026-01-02", value: 250 }] });
    expect(V5_SERIES_MAPPING.filter((m) => m.consumer === "portfolio").map((m) => [m.storageKey, m.inputId])).toEqual([["research:BTC-USD", "BTC"], ["yahoo:GLD", "GLD"]]);
    expect(readKeysOf(seriesMappingFor("v5"))).toEqual(expect.arrayContaining(["research:BTC-USD", "yahoo:GLD", "backtest:ETH-USD", "backtest:^GSPC", "backtest:DTB3"]));
  });
  test("the main-line SERIES_MAPPING maps neither", () => {
    expect(SERIES_MAPPING.some((m) => m.storageKey === "research:BTC-USD" || m.storageKey === "yahoo:GLD")).toBe(false);
    expect(SERIES_MAPPING.some((m) => m.inputId === "BTC" || m.inputId === "GLD")).toBe(false);
    expect(inputHistoryFromStorage([{ sourceKey: "research:BTC-USD", marketDate: "2026-01-02", value: 1 }, { sourceKey: "yahoo:GLD", marketDate: "2026-01-02", value: 1 }])).toEqual({});
  });
});
