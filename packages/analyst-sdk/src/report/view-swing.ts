// A set of sleeve weights' expected yearly swing (issue 1834, RM-235): the
// figure a published session stores for each view, for the weights in force
// and for the swarm recommendation. Pure, so the backend stores exactly what
// the session page's yearlySwing (frontend/public/assets/js/app/lib/view-risk.js)
// works out from the same weights and covariance.
//
//   yearly swing    sqrt(wᵀΣw), in percent to a tenth: the standard deviation
//                   of a year's return the weights would have had, Σ the
//                   annualised covariance of the past year's daily returns of
//                   crypto, US equities and gold (a portfolio_backtests
//                   artifact's covariance_1y over its assets). The weights are
//                   read as shares of what they total. The risk-off sleeve is
//                   counted as cash, which does not swing.
//
// No figure (null) without a covariance, without weights, or when the weights
// hold a risk-on sleeve the covariance has no asset for (the retired Agent
// Tokens): another asset never stands in for it.

/** The sleeve that is not risk-on, counted as cash. */
export const RISK_OFF_SLEEVE = "conservative_defi_yield";

/** Each risk-on sleeve's asset in the covariance. */
export const SLEEVE_ASSET: Readonly<Record<string, string>> = Object.freeze({
  protocol_tokens: "crypto",
  real_world_assets: "us_equities",
  hard_assets: "gold",
});

/** A covariance over named assets: `cov[i][j]` pairs `assets[i]` with `assets[j]`. */
export interface SwingModel {
  assets: readonly string[];
  cov: readonly (readonly number[])[];
}

/** Weights keyed by sleeve id, or the stored `{ bucket, weight }` entries. */
export type SleeveWeightsInput = Readonly<Record<string, unknown>> | readonly { bucket?: unknown; weight?: unknown }[];

const tenth = (v: number): number => Math.round(v * 10) / 10;

// Sleeve id → weight, skipping an entry that is not a finite number.
function weightsOf(weights: SleeveWeightsInput | null | undefined): Map<string, number> | null {
  const out = new Map<string, number>();
  const entries: [unknown, unknown][] = Array.isArray(weights)
    ? weights.filter((w) => w && typeof w === "object").map((w) => [w.bucket, w.weight])
    : weights && typeof weights === "object" ? Object.entries(weights) : [];
  for (const [k, v] of entries) {
    if (typeof k !== "string" || v === null || v === "" || typeof v === "boolean") continue;
    const n = Number(v);
    if (Number.isFinite(n)) out.set(k, n);
  }
  return out.size ? out : null;
}

/**
 * The expected yearly swing of `weights`, in percent to a tenth; null with no
 * model, no weights that total more than nothing, or a risk-on sleeve held
 * with no asset in the model.
 */
export function yearlySwing(weights: SleeveWeightsInput | null | undefined, model: SwingModel | null | undefined): number | null {
  const w = weightsOf(weights);
  if (!w || !model?.assets?.length || !Array.isArray(model.cov)) return null;
  let total = 0;
  for (const v of w.values()) total += v;
  if (!(total > 0)) return null;
  const x = model.assets.map(() => 0);
  for (const [sleeve, share] of w) {
    if (sleeve === RISK_OFF_SLEEVE || !share) continue;
    const asset = Object.prototype.hasOwnProperty.call(SLEEVE_ASSET, sleeve) ? SLEEVE_ASSET[sleeve] : undefined;
    const i = asset === undefined ? -1 : model.assets.indexOf(asset);
    if (i < 0) return null;
    x[i] += share / total;
  }
  let v = 0;
  for (let i = 0; i < x.length; i++) {
    for (let j = 0; j < x.length; j++) v += x[i]! * x[j]! * Number(model.cov[i]?.[j] ?? NaN);
  }
  return Number.isFinite(v) && v >= 0 ? tenth(Math.sqrt(v) * 100) : null;
}
