// A set of weights' risk, worked out from the weights themselves (RM-225, 2 Dec):
// a signed view's, or the swarm recommendation's. Nothing here is served per view.
// It is arithmetic on the filed weights and the covariance /optimizers
// publishes, so any page can state it today.
//
//   risk-on share   every sleeve but the risk-off one, set against the share
//                   the session's briefed regime gives risk-on assets (5%, 50%
//                   or 95%: REGIME_RISK_ON, as /optimizers states it).
//   yearly swing    sqrt(wᵀΣw): the standard deviation of a year's return
//                   the weights would have had, Σ the covariance of the past
//                   year's daily returns of crypto, US equities and gold
//                   (/optimizers' covariance_1y, annualised). The risk-off
//                   sleeve is counted as cash, which does not swing.
//
// A view that weights a sleeve the covariance does not cover (the retired
// Small Cap Tokens) has no swing: the page leaves the figure out rather than
// stand another asset in for it.
import { REGIME_RISK_ON } from "./model-portfolio.js";
import { weightMap } from "./swarm-average.js";
import { api, ROUTES } from "./api.js";

/** The sleeve that is not risk-on. */
export const RISK_OFF_SLEEVE = "conservative_defi_yield";
/** Each risk-on sleeve's asset in /optimizers' covariance. */
/** @type {Record<string, string>} */
export const SLEEVE_ASSET = { protocol_tokens: "crypto", real_world_assets: "us_equities", hard_assets: "gold" };

const tenth = (/** @type {number} */ v) => Math.round(v * 10) / 10;

// The share of the weights in risk-on sleeves, in percent of what the weights
// total, so a view that sums to 99.9 is not read as holding cash it did not
// file. null for no weights.
/** @param {unknown} weights */
export function riskOnShare(weights) {
  const w = weightMap(weights);
  if (!w) return null;
  const total = Object.values(w).reduce((a, b) => a + b, 0);
  if (!(total > 0)) return null;
  const off = w[RISK_OFF_SLEEVE] ?? 0;
  return tenth(((total - off) / total) * 100);
}

// The risk-on share a regime sets, in percent; null for an unknown regime.
/** @param {unknown} regime */
export function regimeShare(regime) {
  const k = String(regime ?? "").toLowerCase().replace(/-/g, "_");
  return Object.prototype.hasOwnProperty.call(REGIME_RISK_ON, k) ? REGIME_RISK_ON[k] : null;
}

/**
 * The expected yearly swing of the weights, in percent: sqrt(wᵀΣw) over
 * /optimizers' assets. null without a model, without weights, or when a
 * risk-on sleeve the weights hold has no asset in the model.
 * @param {unknown} weights
 * @param {{ assets: string[], cov: number[][] } | null | undefined} model
 */
export function yearlySwing(weights, model) {
  const w = weightMap(weights);
  if (!w || !model?.assets?.length || !Array.isArray(model.cov)) return null;
  const total = Object.values(w).reduce((a, b) => a + b, 0);
  if (!(total > 0)) return null;
  const x = model.assets.map(() => 0);
  for (const [sleeve, pct] of Object.entries(w)) {
    if (sleeve === RISK_OFF_SLEEVE || !pct) continue;
    const i = model.assets.indexOf(SLEEVE_ASSET[sleeve]);
    if (i < 0) return null;
    x[i] += pct / total;
  }
  let v = 0;
  for (let i = 0; i < x.length; i++) {
    for (let j = 0; j < x.length; j++) v += x[i] * x[j] * Number(model.cov[i]?.[j] ?? NaN);
  }
  return Number.isFinite(v) && v >= 0 ? tenth(Math.sqrt(v) * 100) : null;
}

/**
 * True when the weights will have a swing once the covariance lands: they
 * total more than nothing and every risk-on sleeve they hold has an asset
 * in SLEEVE_ASSET. Known before the model loads, so a page can hold the
 * swing's place from its first paint.
 * @param {unknown} weights
 */
export function swingCovered(weights) {
  const w = weightMap(weights);
  if (!w) return false;
  const total = Object.values(w).reduce((a, b) => a + b, 0);
  if (!(total > 0)) return false;
  return Object.entries(w).every(([sleeve, pct]) => sleeve === RISK_OFF_SLEEVE || !pct
    || Object.prototype.hasOwnProperty.call(SLEEVE_ASSET, sleeve));
}

/**
 * Both figures for one set of weights, and the regime's share beside them.
 * @param {unknown} weights @param {unknown} regime
 * @param {{ assets: string[], cov: number[][] } | null | undefined} model
 */
export function viewRisk(weights, regime, model) {
  const riskOn = riskOnShare(weights);
  const set = regimeShare(regime);
  return { riskOn, regimeSets: set, gap: riskOn == null || set == null ? null : tenth(riskOn - set), swing: yearlySwing(weights, model) };
}

// The covariance, read once per page load: the served v5 snapshot when the
// API has it (the route 404s on production until the release ships), else
// the committed data file /optimizers reads. 51 KB compressed, so only pages
// that draw a swing call this.
/** @type {Promise<{ assets: string[], cov: number[][], asof: string | null } | null> | null} */
let modelOnce = null;
/** @param {any} d */
const modelFrom = (d) => (Array.isArray(d?.assets) && Array.isArray(d?.covariance_1y)
  ? { assets: d.assets.map(String), cov: d.covariance_1y, asof: d.asof ?? null } : null);
export function loadRiskModel() {
  if (!modelOnce) {
    modelOnce = (async () => {
      try {
        const snap = /** @type {any} */ (await api.get(ROUTES.dashboards.optimizers));
        const served = snap?.methodology === "v5" ? modelFrom(snap.latest) : null;
        if (served) return served;
      } catch (_) { /* the data file below */ }
      try {
        const res = await fetch("/data/optimizers.json", { headers: { Accept: "application/json" } });
        return res.ok ? modelFrom(await res.json()) : null;
      } catch (_) { return null; }
    })();
  }
  return modelOnce;
}
