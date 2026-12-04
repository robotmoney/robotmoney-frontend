// The portfolio backtests a regime run freezes, and the /optimizers response
// shaped from them (issue 1767; analytics requirements section 5.6). Pure: the
// backend computes the curves and figures with labelStrategyCurves and
// computePortfolioWeighting, stores portfolioBacktestsArtifact's element, and
// serves shapeOptimizers of it. The served shapes are declared here because the
// SDK installs alone; a backend test asserts they and the contract package's
// shapes are assignable both ways.
import type { Point } from "../types.ts";
import type { CurveGroup, EquityCurve } from "../analyze/equity-curves.ts";
import { storesCompositeRank } from "./regime-snapshots.ts";
import { WEIGHTING_RULE_KEYS, type RuleShares, type WeightingFigures, type WeightingRuleKey } from "../allocate/weighting-rules.ts";

/** The four curve groups: the label strategies on each market, and the weighting rules with their benchmarks. */
export interface PortfolioBacktests {
  eth: CurveGroup;
  sp500: CurveGroup;
  mixed: CurveGroup;
  portfolio_weighting_rules: CurveGroup;
}

/** One dated composite label. */
export interface DatedState {
  date: string;
  state: string | null;
}

/** The one element of a `portfolio_backtests` artifact. */
export interface PortfolioBacktestsElement {
  /** the run's as-of day, the last axis day */
  asof: string;
  /** the methodology version of the run */
  methodology: string;
  backtest: PortfolioBacktests;
  optimizers: WeightingFigures;
  /** the composite label on each date of the naive rule's sampled curve */
  regime: DatedState[];
  /**
   * the as-of day's composite label and the series it is cut on: under v5 the
   * stored `composite` is compositeRank (issue 1798; shapeOptimizers serves it
   * as compositeRank beside the panel mean)
   */
  regime_model: { date: string; state: string | null; composite: number | null };
}

export interface PortfolioBacktestsInput {
  asof: string;
  methodology: string;
  /** the run's axis: a full daily calendar ending on `asof` */
  dateAxis: readonly string[];
  /** the composite labels the curves traded on (carried forward), one per axis day */
  labels: readonly (string | null)[];
  /** the series the labels are cut on, on each axis day (labelSeries: compositeRank under v5, issue 1798) */
  composite: readonly number[];
  /** labelStrategyCurves: eth, sp500 and mixed */
  markets: Readonly<Record<string, CurveGroup>>;
  /** computePortfolioWeighting's figures and curves */
  weighting: { figures: WeightingFigures; curves: CurveGroup };
}

const MARKETS = ["eth", "sp500", "mixed"] as const;

/**
 * The stored element: the four curve groups, the weighting figures, the
 * composite label on each date of the naive rule's sampled curve (its first
 * day, each sampled day and its last day), and the as-of day's label and
 * composite. A RangeError names a missing group, the naive curve or a sampled
 * date off the axis.
 */
export function portfolioBacktestsArtifact(input: PortfolioBacktestsInput): PortfolioBacktestsElement {
  const { dateAxis, labels } = input;
  if (labels.length !== dateAxis.length || input.composite.length !== dateAxis.length) throw new RangeError(`portfolioBacktestsArtifact: ${labels.length} labels and ${input.composite.length} composite values for ${dateAxis.length} axis days`);
  if (dateAxis[dateAxis.length - 1] !== input.asof) throw new RangeError(`portfolioBacktestsArtifact: the axis ends on ${dateAxis[dateAxis.length - 1]}, not on the as-of day ${input.asof}`);
  for (const m of MARKETS) if (input.markets[m] === undefined) throw new RangeError(`portfolioBacktestsArtifact: no ${m} label strategy group`);
  const naive = input.weighting.curves.naive;
  if (naive === undefined) throw new RangeError("portfolioBacktestsArtifact: no naive curve");
  const at = new Map(dateAxis.map((d, i) => [d, i]));
  const stateOn = (date: string): string | null => {
    const i = at.get(date);
    if (i === undefined) throw new RangeError(`portfolioBacktestsArtifact: the naive curve's date ${date} is not an axis day`);
    return labels[i] ?? null;
  };
  const last = dateAxis.length - 1;
  const composite = input.composite[last];
  return {
    asof: input.asof,
    methodology: input.methodology,
    backtest: { eth: input.markets.eth!, sp500: input.markets.sp500!, mixed: input.markets.mixed!, portfolio_weighting_rules: input.weighting.curves },
    optimizers: input.weighting.figures,
    regime: naive.equity_curve.map((p) => ({ date: p.date, state: stateOn(p.date) })),
    regime_model: { date: input.asof, state: labels[last] ?? null, composite: typeof composite === "number" && Number.isFinite(composite) ? composite : null },
  };
}

/** A curve's since-inception figures, under Lex's keys. */
export interface OptimizerStats {
  final_value: number;
  cagr: number;
  sharpe: number;
  max_drawdown: number;
  start_date: string;
  end_date: string;
}

/** One weighting rule as the page reads it. */
export interface OptimizerEngine {
  key: WeightingRuleKey;
  money: Record<string, number>;
  risk: Record<string, number>;
  stats: OptimizerStats;
  curve: Point[];
}

/** One benchmark as the page reads it: cash, sp500 or eth. */
export interface OptimizerBenchmark {
  key: "cash" | "sp500" | "eth";
  stats: OptimizerStats;
  curve: Point[];
}

/** Where a served snapshot was frozen. */
export interface OptimizersRun {
  runId: string;
  artifactId: string;
  vintageId: string | null;
  methodology: string;
}

/** The served /optimizers snapshot: the shape of Lex's reference-optimizers.json, plus the run it was frozen by. */
export interface OptimizersSnapshot {
  asof: string;
  rebalance_date: string;
  /** the first 12 hex digits of the artifact checksum */
  snapshot_id: string;
  cost_bps: number;
  label_share: Readonly<Record<string, number>>;
  assets: string[];
  volatility_1y: Record<string, number>;
  covariance_1y: number[][];
  covariance_full: number[][];
  expected_return: Readonly<Record<string, number>>;
  cash_rate: number;
  /** composite: the 1/n panel mean on `date`; compositeRank: its rank since inception (v5), null under v3 and v4 (issue 1798) */
  regime_model: { name: string; source: string; date: string; state: string | null; composite: number | null; compositeRank: number | null };
  regime: DatedState[];
  benchmarks: OptimizerBenchmark[];
  engines: OptimizerEngine[];
  run: OptimizersRun;
  /** every group and every curve with all its windows, with ?include=backtests */
  backtests?: PortfolioBacktests;
}

/** Lex's benchmark keys, in his order, and the weighting group's curve each reads. */
export const OPTIMIZER_BENCHMARKS: readonly (readonly [OptimizerBenchmark["key"], string])[] = Object.freeze([
  ["cash", "stables_only"],
  ["sp500", "sp500_hodl"],
  ["eth", "eth_hodl"],
] as const);

const statsOf = (c: EquityCurve): OptimizerStats => {
  const w = c.windows.since_inception;
  return { final_value: w.final_value, cagr: w.cagr, sharpe: w.sharpe, max_drawdown: w.max_drawdown, start_date: w.first_day, end_date: w.last_day };
};

export interface ShapeOptimizersOptions {
  /** the artifact's SHA-256, hex */
  checksum: string;
  run: OptimizersRun;
  /** add every group and every curve with all its windows */
  includeBacktests?: boolean;
  /**
   * The served composite of the stored regime row of the element's methodology
   * on regime_model.date (servedComposite, issue 1798). Read only when that
   * methodology stores the rank (v5); absent there, the composite is served null.
   */
  composite?: number | null;
}

/**
 * The served snapshot of one stored element: Lex's keys and order, the six
 * rules (naive, inverse_vol, equal_risk, risk_budget, min_variance, markowitz)
 * with their money and risk shares, and the benchmarks cash, sp500 and eth
 * (stables_only, sp500_hodl and eth_hodl). stats is each curve's since-inception
 * window. Numbers are served at full precision.
 */
export function shapeOptimizers(element: PortfolioBacktestsElement, options: ShapeOptimizersOptions): OptimizersSnapshot {
  const f = element.optimizers;
  const curves = element.backtest.portfolio_weighting_rules;
  const curveOf = (name: string): EquityCurve => {
    const c = curves[name];
    if (c === undefined) throw new RangeError(`shapeOptimizers: no ${name} curve`);
    return c;
  };
  const engines = WEIGHTING_RULE_KEYS.map((key): OptimizerEngine => {
    const shares: RuleShares | undefined = f.engines[key];
    if (shares === undefined) throw new RangeError(`shapeOptimizers: no ${key} figures`);
    const c = curveOf(key);
    return { key, money: shares.money, risk: shares.risk, stats: statsOf(c), curve: c.equity_curve };
  });
  const benchmarks = OPTIMIZER_BENCHMARKS.map(([key, name]): OptimizerBenchmark => {
    const c = curveOf(name);
    return { key, stats: statsOf(c), curve: c.equity_curve };
  });
  const m = element.regime_model;
  // Under v5 the stored figure is compositeRank (issue 1798); the composite is the caller's panel mean.
  const ranked = storesCompositeRank(element.methodology);
  const composite = ranked ? (options.composite ?? null) : m.composite;
  const compositeRank = ranked ? m.composite : null;
  return {
    asof: f.asof,
    rebalance_date: f.rebalance_date,
    snapshot_id: options.checksum.slice(0, 12),
    cost_bps: f.cost_bps,
    label_share: f.label_share,
    assets: f.assets,
    volatility_1y: f.volatility_1y,
    covariance_1y: f.covariance_1y,
    covariance_full: f.covariance_full,
    expected_return: f.expected_return,
    cash_rate: f.cash_rate,
    regime_model: { name: element.methodology, source: `ledger run ${options.run.runId}`, date: m.date, state: m.state, composite, compositeRank },
    regime: element.regime,
    benchmarks,
    engines,
    run: options.run,
    ...(options.includeBacktests ? { backtests: element.backtest } : {}),
  };
}
