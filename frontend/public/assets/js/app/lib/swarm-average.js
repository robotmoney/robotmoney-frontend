// The swarm recommendation, session by session: the figures the model portfolio's
// subject page (/swarm/subjects/robotmoney-allocation, RM-224) reads off a
// subject's published sessions. Pure functions over plain rows, no fetching,
// so a unit test can pin every rule the page states.
//
// Weights here are percentages (0 to 100), keyed by the framework's bucket id
// (conservative_defi_yield, ...). A change is in percentage points.
import { BUCKET_ORDER, bucketRank, weightEntries } from "./session-summary.js";

/** @typedef {Record<string, number>} WeightMap */

// A recommendation's or a take's weights as { bucket id: percent }, whichever
// shape they arrive in (the live array or the v0 archive's map) and however
// the bucket is spelled. null when nothing in it is a number.
/** @param {unknown} weights @returns {WeightMap | null} */
export function weightMap(weights) {
  /** @type {WeightMap} */
  const out = {};
  for (const [k, v] of weightEntries(weights)) {
    const rank = bucketRank(k);
    const n = Number(v);
    if (v === null || v === "" || !Number.isFinite(n)) continue;
    const key = rank < BUCKET_ORDER.length ? BUCKET_ORDER[rank] : String(k);
    // Rounded past any float residue (0.14 * 100 is 14.000000000000002).
    out[key] = Math.round(n * 1e8) / 1e6;
  }
  return Object.keys(out).length ? out : null;
}

// Each value to a tenth, the tenths summing to the rounded total: the largest
// remainders take the spare tenths. Rounding each alone printed a swarm
// recommendation of 51.0 + 5.7 + 24.7 + 18.7 = 100.1%. Equal remainders (a
// float's noise aside) go in the published order, never the order the API
// happened to list the sleeves in: 88.25 and 8.75 read 88.3 and 8.7 however
// the weights arrive.
/** @param {Record<string, number>} values @returns {Record<string, number>} */
export function tenthsKeepingTotal(values) {
  const keys = Object.keys(values);
  const want = Math.round(keys.reduce((t, k) => t + values[k] * 10, 0));
  const floors = keys.map((k) => ({ k, f: Math.floor(values[k] * 10 + 1e-9), r: values[k] * 10 - Math.floor(values[k] * 10 + 1e-9) }));
  let spare = want - floors.reduce((t, x) => t + x.f, 0);
  floors.slice()
    .sort((a, b) => Math.round(b.r * 1e6) - Math.round(a.r * 1e6) || bucketRank(a.k) - bucketRank(b.k))
    .forEach((x) => { if (spare > 0) { x.f += 1; spare -= 1; } });
  /** @type {Record<string, number>} */
  const out = {};
  for (const x of floors) out[x.k] = x.f / 10;
  return out;
}

// A session's swarm recommendation, or the mean of the views filed so far,
// as every page prints it (David, 8 Dec 2026): each sleeve to a tenth, the
// tenths keeping the total. One rounding, so a sleeve reads the same figure
// on /swarm, /model-portfolio, the subject page, the session page and a
// view's page (Crypto on 6 Dec is 4.8%, never 4.9% on one page and 4.8% on
// another), and every difference beside it is of these tenths. An analyst's
// own filed weights are printed as filed, never through this.
/** @param {WeightMap | null | undefined} map @returns {WeightMap | null} */
export function recommendationTenths(map) {
  return map && Object.keys(map).length ? tenthsKeepingTotal(map) : null;
}

/** Whether the judges' scores weighted a published recommendation. @param {any} rec */
export const isWeighted = (rec) => rec?.consensus_rule === "reputation-weighted-v1";

// The mean of the views filed so far, as the swarm recommendation is printed:
// each view counts the same, a sleeve a view leaves out counts 0 there, and
// the result is in tenths keeping its total. The session page's "So far" and
// the subject page's live lead both read it. null with no view.
/** @param {Array<WeightMap | null | undefined>} views @returns {WeightMap | null} */
export function meanOfViews(views) {
  const ws = /** @type {WeightMap[]} */ (views.filter(Boolean));
  if (!ws.length) return null;
  return recommendationTenths(Object.fromEntries(bucketKeys(ws).map((k) => [k, ws.reduce((sum, w) => sum + (w[k] ?? 0), 0) / ws.length])));
}

// The bucket ids two or more maps carry between them, in the published order,
// unknown buckets last.
/** @param {Array<WeightMap | null | undefined>} maps @returns {string[]} */
export function bucketKeys(maps) {
  const keys = new Set();
  for (const m of maps) for (const k of Object.keys(m || {})) keys.add(k);
  return [...keys].sort((a, b) => bucketRank(a) - bucketRank(b) || a.localeCompare(b));
}

// The share of the portfolio that would trade to move from one mix to the
// other: half the sum of the absolute differences, sleeve by sleeve. A sleeve
// one side does not carry counts as 0 there. null without both mixes.
/** @param {WeightMap | null | undefined} from @param {WeightMap | null | undefined} to @returns {number | null} */
export function turnover(from, to) {
  if (!from || !to) return null;
  let sum = 0;
  for (const k of bucketKeys([from, to])) sum += Math.abs((to[k] ?? 0) - (from[k] ?? 0));
  return Math.round((sum / 2) * 100) / 100;
}

// Each sleeve's move from one mix to the next, largest rise first and largest
// cut last; a sleeve that did not move is left out. `was` is null for a sleeve
// the earlier mix did not carry.
/** @param {WeightMap | null | undefined} from @param {WeightMap | null | undefined} to */
export function sleeveMoves(from, to) {
  if (!from || !to) return [];
  return bucketKeys([from, to])
    .map((key) => {
      const was = from[key] ?? null;
      const now = to[key] ?? 0;
      return { key, was, now, d: Math.round((now - (was ?? 0)) * 100) / 100 };
    })
    .filter((m) => m.d !== 0)
    .sort((a, b) => b.d - a.d);
}

// The one sleeve that moved most, either way. Ties go to the published order.
/** @param {WeightMap | null | undefined} from @param {WeightMap | null | undefined} to */
export function largestMove(from, to) {
  const moves = sleeveMoves(from, to);
  if (!moves.length) return null;
  return moves.reduce((best, m) => (Math.abs(m.d) > Math.abs(best.d)
    || (Math.abs(m.d) === Math.abs(best.d) && bucketRank(m.key) < bucketRank(best.key)) ? m : best));
}

/**
 * The sessions where the swarm recommendation moved most. `points` are the sessions
 * that published weights, oldest first, each with its mix as `w` and its day
 * as `when`; a session's move is its turnover() against the one before it in
 * that list. Returns up to `count` indexes into `points`, oldest first,
 * skipping the first session (it has nothing to move from) and any session
 * whose move is zero. `from` limits the pick to points at or after that index
 * (a timeframe), while each move is still measured against the session
 * before, in or out of range. Picked largest first, a session within
 * `minDays` of one already picked is passed over, so two marks never sit on
 * top of each other.
 * @param {Array<{ w: WeightMap | null, when?: string }>} points
 * @param {number} count
 * @param {number} [from]
 * @param {number} [minDays]
 * @returns {number[]}
 */
export function biggestMoves(points, count, from = 0, minDays = 0) {
  /** @type {Array<{ i: number, t: number }>} */
  const scored = [];
  for (let i = Math.max(1, from); i < points.length; i++) {
    const t = turnover(points[i - 1]?.w, points[i]?.w);
    if (t != null && t > 0) scored.push({ i, t });
  }
  const day = (/** @type {number} */ i) => Date.parse(`${String(points[i]?.when ?? "").slice(0, 10)}T00:00:00Z`) / 86_400_000;
  /** @type {number[]} */
  const picked = [];
  for (const s of scored.sort((a, b) => b.t - a.t || b.i - a.i)) {
    if (picked.length >= count) break;
    const d = day(s.i);
    if (minDays > 0 && Number.isFinite(d) && picked.some((p) => Math.abs(day(p) - d) < minDays)) continue;
    picked.push(s.i);
  }
  return picked.sort((a, b) => a - b);
}

/**
 * Where the signed views disagree most: the sleeve whose weights spread
 * widest across the views, with the target in force for it when known. null
 * with fewer than two views carrying weights, or when no sleeve spreads by a
 * full percentage point. `side` reads the spread against the target:
 * "both" when the views run either side of it, "below" or "above" when all of
 * them sit on one side, "none" without a target.
 * @param {Array<WeightMap | null | undefined>} views
 * @param {WeightMap | null | undefined} [target]
 */
export function widestSpread(views, target) {
  const withWeights = views.filter(Boolean);
  if (withWeights.length < 2) return null;
  /** @type {{ key: string, min: number, max: number, n: number, target: number | null, side: string } | null} */
  let best = null;
  for (const key of bucketKeys(withWeights)) {
    const vals = withWeights.map((m) => /** @type {WeightMap} */ (m)[key] ?? 0);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const spread = Math.round((max - min) * 100) / 100;
    if (spread < 1) continue;
    // A tie goes to the sleeve first in the published order.
    if (best && spread <= Math.round((best.max - best.min) * 100) / 100) continue;
    const t = target && Number.isFinite(target[key]) ? target[key] : null;
    const side = t == null ? "none" : min < t && max > t ? "both" : max <= t ? "below" : "above";
    best = { key, min, max, n: withWeights.length, target: t, side };
  }
  return best;
}

/**
 * Runs of published sessions that set no weights, between two that did:
 * where the swarm recommendation holds at the earlier session's mix. `rows` are every
 * published session, oldest first, each with `w` (its mix or null) and a
 * `date`. A run shorter than `min` sessions is left out.
 * @template {{ w: WeightMap | null, date: string }} R
 * @param {R[]} rows
 * @param {number} [min]
 * @returns {Array<{ held: R, first: R, last: R, next: R, n: number }>}
 */
export function weightlessRuns(rows, min = 3) {
  const out = [];
  let held = null;
  /** @type {R[]} */
  let run = [];
  for (const r of rows) {
    if (r.w) {
      if (held && run.length >= min) out.push({ held, first: run[0], last: run[run.length - 1], next: r, n: run.length });
      held = r;
      run = [];
    } else if (held) {
      run.push(r);
    }
  }
  return out;
}
