// Weights against the targets in force, one row per sleeve (RM-225): the
// targets, a set of weights to compare (the swarm recommendation, or one
// analyst's view) and the difference. The paired stacked bars this file once
// drew are retired (David, 8 Dec 2026): a comparison is the ring beside a
// table of signed changes, one explorer (lib/sleeve-explorer.js), and these
// rows feed both, with what each sleeve holds for the explorer's drawer.
//
// mixRows() for the explorer, one row per sleeve in the published order:
//   { key, label, hue, target, other, d, assets: [{ key, label, colour,
//     ofSleeve, ofAllocation }] }
// `other` is null when there is nothing to compare; `d` is other minus target.
import { CATEGORICAL } from "./chart-theme.js";
import { bucketHue, bucketLabel, bucketRank } from "./session-summary.js";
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
