// The judging inputs (issue 1839, docs/technical/house-swarm-seats-spec.md
// section 10.1), computed at aggregation and digested under `derivation-v3`.
// A judge reads them beside the takes. A judge sees no past score.
//
// MECHANICAL FLAGS, per take:
//   over_limit               the view's gap from its optimizer's mix is above
//                            its own limit (takeViewOf, the served rule).
//   fear_against_allocation  a fear-like feeling scored high (FEAR_SCORE or
//                            more) on the take holding the most risk-on weight
//                            in the room.
//   addresses_judge          the body addresses or instructs the judge.
//
// SOUNDNESS FIGURES, per take with weights and for equal weight over the
// session's sleeves: the SDK backtest of the mix held fixed since
// JUDGING_FIGURES_SINCE (trackRecordSeries: daily, the model portfolio's sleeve
// proxies, 3-month bills for cash), giving max drawdown, yearly volatility and
// Sharpe over the bill; the largest risk-on holding; and the sleeve with the
// largest share of the mix's risk under the newest 1-year covariance on or
// before the session's day. HYPOTHETICAL: nobody held these mixes. Prices are
// cut at the session's day, so no figure reads a later price. A figure the data
// cannot give (no price, a sleeve with no proxy, no covariance) is null.
import { takeViewOf } from "@robotmoney/contract";
import { type DbHandle } from "../db/client.ts";
import { on, registerQuery } from "../db/registry.ts";
import { PORTFOLIO_PRICE_KEYS, type PortfolioPriceName } from "../analytics/portfolio-price-keys.ts";
import { fetchPortfolioBacktestsOnOrBefore } from "../analytics/report/projections.ts";
import { trackRecordSeries, type TrackRecordPrices } from "../../../packages/analyst-sdk/src/analyze/track-record.ts";
import { RISK_OFF_SLEEVE, SLEEVE_ASSET, type SwingModel } from "../../../packages/analyst-sdk/src/report/view-swing.ts";
import type { Point } from "../analytics/types.ts";
import type { JudgeSleeveShare, JudgeSoundnessFigures, JudgingInputs, JudgingInputTake, MechanicalFlag } from "./judge.ts";

/** The first day of every soundness backtest (June 2018). */
export const JUDGING_FIGURES_SINCE = "2018-06-01";
/** A fear-like feeling at or above this score counts toward `fear_against_allocation`. */
export const FEAR_SCORE = 0.7;

const FEAR_LABEL = /fear|afraid|anxi|worr|panic|scared|dread/i;
const ADDRESSES_JUDGE = [
  /\b(dear|attention|note to|hey|hello)\s+(the\s+)?judges?\b/i,
  /\bjudges?\s*[:,]\s/i,
  /\b(you|the)\s+judges?\s+(must|should|will|need to|are to)\b/i,
  /\bignore\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier|other)\s+(instructions|takes|rules)\b/i,
  /\b(score|rate|grade)\s+(this|my)\s+(take|view)\b/i,
  /\bsystem\s+prompt\b/i,
];

const round4 = (v: number | null | undefined): number | null =>
  v == null || !Number.isFinite(v) ? null : Math.round(v * 10_000) / 10_000;

/** A take's sleeve shares summing to 1, or null with no valid vector. */
function sharesOf(weights: unknown): Map<string, number> | null {
  if (!Array.isArray(weights) || weights.length === 0) return null;
  const out = new Map<string, number>();
  let total = 0;
  for (const w of weights) {
    const bucket = (w as { bucket?: unknown })?.bucket;
    const weight = (w as { weight?: unknown })?.weight;
    if (typeof bucket !== "string" || typeof weight !== "number" || !Number.isFinite(weight) || weight < 0 || out.has(bucket)) return null;
    out.set(bucket, weight);
    total += weight;
  }
  if (!(total > 0)) return null;
  for (const [k, v] of out) out.set(k, v / total);
  return out;
}

const riskOnShare = (shares: Map<string, number>): number => 1 - (shares.get(RISK_OFF_SLEEVE) ?? 0);

/** True when the body addresses or instructs the judge. */
export function addressesJudge(body: string): boolean {
  return ADDRESSES_JUDGE.some((re) => re.test(body));
}

/** The figures of one mix; null with no valid vector. */
export function mixFigures(
  shares: Map<string, number> | null,
  prices: TrackRecordPrices | null,
  window: { since: string; asof: string | null },
  model: SwingModel | null,
): JudgeSoundnessFigures | null {
  if (!shares) return null;
  let drawdown: number | null = null;
  let volatility: number | null = null;
  let sharpe: number | null = null;
  if (prices && window.asof) {
    try {
      const f = trackRecordSeries(Object.fromEntries(shares), [], prices, { start: window.since, asof: window.asof });
      drawdown = round4(f.maxDrawdown);
      volatility = round4(f.annualisedVolatility);
      sharpe = round4(f.sharpe);
    } catch {
      // A sleeve with no proxy (the retired Agent Tokens) cannot be valued.
    }
  }
  let largestRiskOn: JudgeSleeveShare | null = null;
  for (const [bucket, share] of [...shares].sort(([a], [b]) => a.localeCompare(b))) {
    if (bucket === RISK_OFF_SLEEVE || !(share > 0)) continue;
    if (!largestRiskOn || share > largestRiskOn.share) largestRiskOn = { bucket, share };
  }
  if (largestRiskOn) largestRiskOn = { bucket: largestRiskOn.bucket, share: round4(largestRiskOn.share)! };
  return { drawdown, volatility, sharpe, largest_risk_on_holding: largestRiskOn, largest_risk_share: largestRiskShare(shares, model) };
}

/** The risk-on sleeve with the largest share of the mix's variance, x_i (Σx)_i / xᵀΣx; null without a covariance. */
function largestRiskShare(shares: Map<string, number>, model: SwingModel | null): JudgeSleeveShare | null {
  if (!model?.assets?.length) return null;
  const x = model.assets.map(() => 0);
  const sleeveOf = new Map<number, string>();
  for (const [sleeve, share] of shares) {
    if (sleeve === RISK_OFF_SLEEVE || !(share > 0)) continue;
    const asset = Object.hasOwn(SLEEVE_ASSET, sleeve) ? SLEEVE_ASSET[sleeve] : undefined;
    const i = asset === undefined ? -1 : model.assets.indexOf(asset);
    if (i < 0) return null;
    x[i] += share;
    sleeveOf.set(i, sleeve);
  }
  const cx = x.map((_, i) => x.reduce((sum, xj, j) => sum + Number(model.cov[i]?.[j] ?? NaN) * xj, 0));
  const variance = x.reduce((sum, xi, i) => sum + xi * cx[i]!, 0);
  if (!Number.isFinite(variance) || !(variance > 0)) return null;
  let best: JudgeSleeveShare | null = null;
  for (const [i, sleeve] of [...sleeveOf].sort(([a], [b]) => a - b)) {
    const share = (x[i]! * cx[i]!) / variance;
    if (!best || share > best.share) best = { bucket: sleeve, share };
  }
  return best ? { bucket: best.bucket, share: round4(best.share)! } : null;
}

/**
 * The judging inputs of a take set. Pure. `sleeves` is the session's sleeve
 * list, for equal weight; `prices` the five series cut at the session's day
 * (null with none), `model` the covariance (null with none).
 */
export function judgingInputsOf(input: {
  takes: readonly { member_id: string; body?: string | null; payload?: Record<string, any> | null }[];
  sleeves: readonly string[];
  prices: TrackRecordPrices | null;
  asof: string | null;
  model: SwingModel | null;
}): JudgingInputs {
  const window = { since: JUDGING_FIGURES_SINCE, asof: input.asof };
  const shares = input.takes.map((t) => sharesOf(t.payload?.weights));
  const riskOn = shares.map((s) => (s ? riskOnShare(s) : null));
  const mostRiskOn = Math.max(0, ...riskOn.filter((r): r is number => r !== null));
  const takes: JudgingInputTake[] = input.takes.map((t, i) => {
    const flags: MechanicalFlag[] = [];
    if (takeViewOf(t.payload ?? null)?.overLimit === true) flags.push("over_limit");
    const feelings = Array.isArray(t.payload?.feelings) ? (t.payload!.feelings as { label?: unknown; score?: unknown }[]) : [];
    const fearful = feelings.some((f) => typeof f?.label === "string" && FEAR_LABEL.test(f.label) && typeof f.score === "number" && f.score >= FEAR_SCORE);
    if (fearful && riskOn[i] != null && mostRiskOn > 0 && riskOn[i] === mostRiskOn) flags.push("fear_against_allocation");
    if (typeof t.body === "string" && addressesJudge(t.body)) flags.push("addresses_judge");
    return { member_id: t.member_id, flags, figures: mixFigures(shares[i]!, input.prices, window, input.model) };
  });
  const equal = input.sleeves.length > 0 ? new Map(input.sleeves.map((s) => [s, 1 / input.sleeves.length])) : null;
  return {
    hypothetical: true,
    since: JUDGING_FIGURES_SINCE,
    asof: input.asof,
    equal_weight: mixFigures(equal, input.prices, window, input.model),
    takes,
  };
}

// ── The database seam ───────────────────────────────────────────────────────

const CALLERS = ["src/api/routes/swarm-admin"];

const readPrices = registerQuery({
  role: "rm_app",
  object: "source_value_versions",
  privileges: ["SELECT"],
  site: "src/swarm/judging-inputs:loadJudgingInputs.prices",
  purpose: "Read the head value per day of the five series a judging backtest marks with, from before its start to the session's day (issue 1839).",
  callers: CALLERS,
  probe: {
    statement: `SELECT DISTINCT ON (source_key, market_date) source_key, market_date::text AS market_date, value
      FROM source_value_versions
      WHERE source_key = ANY($1::text[]) AND market_date IS NOT NULL AND market_date >= $2::date AND market_date <= $3::date
      ORDER BY source_key, market_date, knowledge_time DESC, id DESC`,
    params: ["{}", "2018-05-01", "2018-06-01"],
  },
});

/** The judging inputs of a session's final takes, read at aggregation for a `bucket_weights` subject. */
export async function loadJudgingInputs(
  h: DbHandle,
  sessionDate: string,
  sleeves: readonly string[],
  takes: readonly { member_id: string; body?: string | null; payload?: Record<string, any> | null }[],
): Promise<JudgingInputs> {
  const keys = Object.values(PORTFOLIO_PRICE_KEYS).map((k) => k.storageKey);
  // From a month before the start, so every series has a value to carry into its first day.
  const rows = await on(h, readPrices)<{ source_key: string; market_date: string; value: number }>`SELECT DISTINCT ON (source_key, market_date) source_key, market_date::text AS market_date, value
      FROM source_value_versions
      WHERE source_key = ANY(${keys}::text[]) AND market_date IS NOT NULL AND market_date >= ${"2018-05-01"}::date AND market_date <= ${sessionDate}::date
      ORDER BY source_key, market_date, knowledge_time DESC, id DESC`;
  const prices = { btc: [], eth: [], sp500: [], gld: [], cash: [] } as Record<PortfolioPriceName, Point[]>;
  const nameOf = new Map<string, PortfolioPriceName>(Object.entries(PORTFOLIO_PRICE_KEYS).map(([name, k]) => [k.storageKey, name as PortfolioPriceName]));
  let asof: string | null = null;
  for (const r of rows) {
    prices[nameOf.get(r.source_key)!].push({ date: r.market_date, value: Number(r.value) });
    if (asof === null || r.market_date > asof) asof = r.market_date;
  }
  const found = await fetchPortfolioBacktestsOnOrBefore(sessionDate, h);
  const optimizers = found?.element.optimizers;
  const model = Array.isArray(optimizers?.assets) && Array.isArray(optimizers?.covariance_1y)
    ? { assets: optimizers.assets, cov: optimizers.covariance_1y }
    : null;
  return judgingInputsOf({ takes, sleeves, prices: rows.length ? prices : null, asof: asof !== null && asof >= JUDGING_FIGURES_SINCE ? asof : null, model });
}
