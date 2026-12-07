// Weights against the targets in force, as two bars (RM-225, the 30 Nov swarm
// handoff): the targets, and a set of weights to compare (the swarm average,
// or one analyst's view) drawn at 40% so it reads as the same thing, not
// applied. The bars replace the ring and keep its explorer
// (lib/sleeve-explorer.js): hovering or focusing a sleeve recedes the others in
// both bars and opens what it holds; a click keeps it open.
//
// explorerRows() for the explorer, one row per sleeve in the published order:
//   { key, label, hue, target, other, d, assets: [{ key, label, colour,
//     ofSleeve, ofAllocation }] }
// `other` is null when there is nothing to compare; `d` is other minus target.
import { CATEGORICAL } from "./chart-theme.js";
import { bucketHue, bucketLabel, bucketRank } from "./session-summary.js";
import { fmtPct1 } from "./model-portfolio.js";
import { weightDelta } from "./weight-change.js";

/** @param {number} v */
const tenth = (v) => Math.round(v * 10) / 10;

/**
 * @param {Array<{ bucket: string, name: string, hue: string, target: number, items: { label: string, pct: number }[] }>} rows targetRows()
 * @param {Record<string, number> | null} other the compared weights, in percent, by bucket
 */
export function mixRows(rows, other) {
  const keys = [...rows.map((r) => r.bucket)];
  // A sleeve only the compared weights hold joins in its own place and hue.
  for (const [b, v] of Object.entries(other || {})) if (!keys.includes(b) && v > 0) keys.push(b);
  keys.sort((a, b) => bucketRank(a) - bucketRank(b));
  return keys.map((key) => {
    const t = rows.find((r) => r.bucket === key);
    const target = t?.target ?? 0;
    const cmp = other ? other[key] ?? 0 : null;
    return {
      key,
      label: t?.name || bucketLabel(key),
      hue: t?.hue || bucketHue(key),
      target,
      other: cmp,
      d: cmp == null ? null : weightDelta(tenth(cmp), tenth(target)),
      // What the sleeve holds in the targets, each asset in its published
      // place's colour, as the ring's breakdown drew it.
      assets: (t?.items || []).map((it, i) => ({
        key: `${it.label}-${i}`,
        label: it.label,
        colour: CATEGORICAL[i % CATEGORICAL.length],
        ofSleeve: it.pct,
        ofAllocation: (target * it.pct) / 100,
      })),
    };
  });
}

// A segment names its weight when there is room to read it: from 5% on a
// desktop bar (Crypto's 7% is 71px at 1440 and was left blank at 10%). A
// segment under 12% is also marked small (segClass), and a narrow bar hides
// small segments' figures (views.css, a container query on .rm-mix__bar), so
// a phone never shows a figure cut in half. The bar's accessible name and the
// drawer carry every figure.
/** @param {number | null | undefined} pct */
export const segLabel = (pct) => (pct != null && pct >= 5 ? fmtPct1(pct) : "");
/** @param {number | null | undefined} pct */
export const segClass = (pct) => (pct != null && pct < 12 ? "rm-mix__seg--sm" : "");

// A bar's accessible name: every sleeve it holds, with its weight.
/** @param {Array<{ label: string }>} rows @param {"target" | "other"} field */
export function barLabel(rows, field) {
  return rows
    .filter((/** @type {any} */ r) => (r[field] ?? 0) > 0)
    .map((/** @type {any} */ r) => `${r.label} ${fmtPct1(r[field])}`)
    .join(", ");
}
