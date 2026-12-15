// A paper track record (issue 1772; analytics requirements section 5.8): a
// dated list of sleeve weights turned into a daily value series from 100 and
// its statistics, through simulatePortfolio and periodStats (D57 keeps the
// portfolio math here).
//
// Each sleeve is valued by the proxy the model portfolio inventory names
// (inventory/model-portfolio.json): Conservative DeFi Yield is cash at the
// 3-month T-bill rate (fred:DTB3, discount basis), Protocol Tokens is BTC and
// ETH half each, Real World Assets is the S&P 500 and Hard Assets is gold
// (GLD). A trade costs 10 bps of one-sided turnover. A weight change known at
// the close of its date trades no earlier than the next day's close
// (lagSessions 1), so no value reads a weight or a price from after its date.
//
// Pure: no fs, env or network (scripts/tests/unit/analyst-sdk-purity.test.ts).
import type { Point } from "../types.ts";
import { dateAxis } from "./backtest-portfolio.ts";
import { periodStats, simulatePortfolio, type Schedule, type Weights } from "./backtest.ts";

/** The method version every track-record figure is served under. */
export const TRACK_RECORD_METHOD_VERSION = "track-record-v1";

/** The first day of every track record: sessions dated before it are left out (section 5.8). */
export const TRACK_RECORD_START = "2026-11-04";

/** Cost per trade in basis points of one-sided turnover (BACKTEST_COST_PER_REBALANCE, D94 item 7). */
export const TRACK_RECORD_COST_BPS = 10;

/** The value every track record starts at, on its first day. */
export const TRACK_RECORD_BASE = 100;

/** Each sleeve id to the simulator holdings one unit of the sleeve buys. */
export const SLEEVE_PROXIES: Readonly<Record<string, Readonly<Weights>>> = Object.freeze({
  conservative_defi_yield: { cash: 1 },
  protocol_tokens: { btc: 0.5, eth: 0.5 },
  real_world_assets: { sp500: 1 },
  hard_assets: { gld: 1 },
});

/** The four priced holdings and the cash rate (DTB3 discount quotes, percent). */
export interface TrackRecordPrices {
  btc: readonly Point[];
  eth: readonly Point[];
  sp500: readonly Point[];
  gld: readonly Point[];
  cash: readonly Point[];
}

/** Sleeve id to weight as a fraction. */
export type SleeveWeights = Record<string, number>;

/** A weight change known at the close of `date`. */
export interface SleeveChange {
  date: string;
  weights: SleeveWeights;
}

export interface TrackRecordFigures {
  /** One value per calendar day from the start to the as-of day, the first being 100. Empty when the as-of day is before the start. */
  values: Point[];
  cumulativeReturn: number | null;
  annualisedVolatility: number | null;
  maxDrawdown: number | null;
  sharpe: number | null;
  /** Summed one-sided turnover of every rebalance. */
  turnover: number;
  rebalances: number;
}

/**
 * The simulator holdings of a sleeve weight vector, normalised to sum to 1.
 * Null when a sleeve with a positive weight has no proxy, or nothing is
 * weighted: such a vector cannot be valued.
 */
export function sleeveHoldings(weights: SleeveWeights): Weights | null {
  let total = 0;
  for (const [sleeve, w] of Object.entries(weights)) {
    if (typeof w !== "number" || !Number.isFinite(w) || w < 0) return null;
    if (w > 0 && !Object.hasOwn(SLEEVE_PROXIES, sleeve)) return null;
    total += w;
  }
  if (!(total > 0)) return null;
  const out: Weights = { cash: 0, btc: 0, eth: 0, sp500: 0, gld: 0 };
  for (const [sleeve, w] of Object.entries(weights)) {
    if (!(w > 0)) continue;
    for (const [holding, share] of Object.entries(SLEEVE_PROXIES[sleeve]!)) out[holding] = out[holding]! + (w / total) * share;
  }
  // The summed parts may miss 1 by rounding; the cash leg takes the remainder.
  const sum = out.cash! + out.btc! + out.eth! + out.sp500! + out.gld!;
  out.cash = out.cash! + (1 - sum);
  if (out.cash! < 0 && out.cash! > -1e-12) out.cash = 0;
  return out;
}

const dayBefore = (iso: string): string => new Date(Date.parse(`${iso}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/**
 * Value a portfolio that holds `initial` from `start` and moves to each change
 * in `changes` (oldest first; a change dated before `start` or after `asof` is
 * left out), from 100 on `start` to `asof`. Throws when `initial` or a change
 * cannot be valued (sleeveHoldings is null).
 */
export function trackRecordSeries(initial: SleeveWeights, changes: readonly SleeveChange[], prices: TrackRecordPrices, window: { start: string; asof: string }): TrackRecordFigures {
  const { start, asof } = window;
  if (asof < start) return { values: [], cumulativeReturn: null, annualisedVolatility: null, maxDrawdown: null, sharpe: null, turnover: 0, rebalances: 0 };
  const first = sleeveHoldings(initial);
  if (!first) throw new RangeError(`the initial weights ${JSON.stringify(initial)} name a sleeve with no proxy`);
  // The axis opens the day before the start, holding the initial weights, so
  // with the one-day lag they are held from the start's close.
  const axis = dateAxis(dayBefore(start), asof);
  const byDay = new Map<string, Weights>();
  for (const c of changes) {
    if (c.date < start || c.date > asof) continue;
    const h = sleeveHoldings(c.weights);
    if (!h) throw new RangeError(`the change of ${c.date} names a sleeve with no proxy`);
    byDay.set(c.date, h);
  }
  const schedule: Schedule = [];
  let held = first;
  for (const day of axis) {
    held = byDay.get(day) ?? held;
    schedule.push(held);
  }
  const series = { btc: [...prices.btc], eth: [...prices.eth], sp500: [...prices.sp500], gld: [...prices.gld] };
  const sim = simulatePortfolio(axis, schedule, series, [...prices.cash], { costBps: TRACK_RECORD_COST_BPS, lagSessions: 1 });
  const values = sim.values.filter((p) => p.date >= start).map((p) => ({ date: p.date, value: p.value * TRACK_RECORD_BASE }));
  if (values.length === 0) return { values, cumulativeReturn: null, annualisedVolatility: null, maxDrawdown: null, sharpe: null, turnover: 0, rebalances: 0 };
  const stats = periodStats(sim.values, start, asof, { returns: sim.returns, excess: sim.excess, trades: sim.trades });
  const daily: number[] = [];
  for (let i = 1; i < values.length; i++) daily.push(values[i]!.value / values[i - 1]!.value - 1);
  let vol: number | null = null;
  if (daily.length >= 2) {
    const mean = daily.reduce((s, r) => s + r, 0) / daily.length;
    const variance = daily.reduce((s, r) => s + (r - mean) ** 2, 0) / (daily.length - 1);
    vol = Math.sqrt(variance) * Math.sqrt(365);
  }
  const trades = sim.trades.filter((t) => t.date > start && t.date <= asof);
  return {
    values,
    cumulativeReturn: stats.final_value == null ? null : stats.final_value - 1,
    annualisedVolatility: vol,
    maxDrawdown: stats.max_drawdown,
    sharpe: stats.sharpe,
    turnover: trades.reduce((s, t) => s + t.turnover, 0),
    rebalances: trades.length,
  };
}

// ── The targets in force and their benchmarks (issue 1812) ──────────────────

/**
 * How often the book trades back to its targets: every day. simulatePortfolio
 * holds the target weights each day (no drift between rebalances) and charges
 * the cost only when the targets change.
 */
export const TRACK_RECORD_REBALANCE_FREQUENCY = "daily";

/** Cumulative returns over trailing windows ending on a series' last day. Fractions: 0.05 is 5%. */
export interface WindowReturns {
  /** Over one calendar month; null when the series opens after the month's first day. */
  oneMonth: number | null;
  /** Over three calendar months; null when the series opens after their first day. */
  threeMonths: number | null;
  /** From the series' first day (the start); null with no value. */
  sinceStart: number | null;
}

/** The figures of the targets in force: TrackRecordFigures plus their window returns. */
export interface TargetsInForceFigures extends TrackRecordFigures {
  returns: WindowReturns;
}

/** A benchmark held from 100 on the start: its daily values and window returns. */
export interface BenchmarkFigures {
  values: Point[];
  returns: WindowReturns;
}

/**
 * The day `months` calendar months before `iso`, the day of the month clamped
 * to the earlier month's length (31 Mar less one month is 28 or 29 Feb).
 */
export function monthsBefore(iso: string, months: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) - months;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(d, last))).toISOString().slice(0, 10);
}

/**
 * The cumulative return over one month, three months and since the first value
 * of a daily series, each ending on its last value. A window whose first day
 * is before the series' first day is null: the series cannot cover it.
 */
export function windowReturns(values: readonly Point[]): WindowReturns {
  if (values.length === 0) return { oneMonth: null, threeMonths: null, sinceStart: null };
  const last = values[values.length - 1]!;
  const over = (months: number): number | null => {
    const from = monthsBefore(last.date, months);
    if (from < values[0]!.date) return null;
    const open = values.filter((p) => p.date <= from).pop()!;
    return last.value / open.value - 1;
  };
  return { oneMonth: over(1), threeMonths: over(3), sinceStart: last.value / values[0]!.value - 1 };
}

/**
 * The targets in force from 100 on `start`: held from the start's close, and
 * moved to each applied change from the close of the day it takes effect
 * (`date` is the effective date). A change is known on its effective day, so
 * the book trades to it at that day's close and the next day's value is the
 * first on the new targets; every earlier value is on the old targets. A
 * change effective on or before the start, or after the as-of day, is left
 * out. Throws when the initial weights or a change cannot be valued.
 */
export function targetsInForceSeries(initial: SleeveWeights, changes: readonly SleeveChange[], prices: TrackRecordPrices, window: { start: string; asof: string }): TargetsInForceFigures {
  // trackRecordSeries trades a change the day after its date, so a change is
  // passed dated the day before it takes effect.
  const kept = changes.filter((c) => c.date > window.start && c.date <= window.asof).map((c) => ({ date: dayBefore(c.date), weights: c.weights }));
  const figures = trackRecordSeries(initial, kept, prices, window);
  return { ...figures, returns: windowReturns(figures.values) };
}

/**
 * The two benchmarks over the same days as the track record, each held from
 * 100 on `start`: the S&P 500 (the Real World Assets proxy) and 3-month
 * T-bills (cash at fred:DTB3 on the discount basis, the Conservative DeFi
 * Yield proxy).
 */
export function trackRecordBenchmarks(prices: TrackRecordPrices, window: { start: string; asof: string }): { sp500: BenchmarkFigures; tbills: BenchmarkFigures } {
  const held = (weights: SleeveWeights): BenchmarkFigures => {
    const { values } = trackRecordSeries(weights, [], prices, window);
    return { values, returns: windowReturns(values) };
  };
  return { sp500: held({ real_world_assets: 1 }), tbills: held({ conservative_defi_yield: 1 }) };
}
