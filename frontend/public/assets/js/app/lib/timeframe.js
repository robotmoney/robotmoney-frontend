// The timeframe chips every dated chart shares (1M, 3M, YTD, Since inception),
// and the rebase that makes a chosen range read as a return: each line starts
// the range at the same value, so its end value IS the return over the range
// (RM-224). One implementation for /model-portfolio, the subject pages and
// /vault, so a range cannot mean two things on two pages.

/** @typedef {{ key: string, label: string }} Range */

/** @type {Range[]} */
export const RANGES = [
  { key: "1m", label: "1M" },
  { key: "3m", label: "3M" },
  { key: "ytd", label: "YTD" },
  { key: "all", label: "Since inception" },
];

const DAY = 86_400_000;
/** @param {string} iso */
const ms = (iso) => Date.parse(String(iso).slice(0, 10) + "T00:00:00Z");
/** @param {number} t */
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);

// The first day a range covers, ending on `endIso`. "all" (and an unknown key)
// is the first day of the record. A range never starts before the record does.
/** @param {string} key @param {string} endIso @param {string} firstIso @returns {string} */
export function rangeStart(key, endIso, firstIso) {
  const end = ms(endIso);
  const first = ms(firstIso);
  let start = first;
  if (key === "1m") start = end - 30 * DAY;
  else if (key === "3m") start = end - 91 * DAY;
  else if (key === "ytd") start = Date.UTC(new Date(end).getUTCFullYear(), 0, 1);
  return isoDay(Math.max(start, first));
}

// Whether a chip has anything to add: a range as long as the whole record, or
// longer, shows the same chart as "all". The "all" chip is always offered.
/** @param {string} key @param {string} endIso @param {string} firstIso */
export function rangeAdds(key, endIso, firstIso) {
  if (key === "all") return true;
  return rangeStart(key, endIso, firstIso) > String(firstIso).slice(0, 10);
}

// The points that fall in the range, by their `date` (YYYY-MM-DD or ISO).
/**
 * @template {{ date: string }} T
 * @param {T[]} points sorted oldest first
 * @param {string} key
 * @returns {T[]}
 */
export function inRange(points, key) {
  if (!points.length) return [];
  const first = points[0].date;
  const end = points[points.length - 1].date;
  const from = rangeStart(key, end, first);
  return points.filter((p) => String(p.date).slice(0, 10) >= from);
}

// A series rebased so its first finite, positive value reads `base` (100 for
// growth of $100, 1 for a share price). Missing values stay missing.
/** @param {Array<number | null | undefined>} values @param {number} [base] @returns {Array<number | null>} */
export function rebase(values, base = 100) {
  const first = values.find((v) => v != null && Number.isFinite(v) && v > 0);
  if (first == null) return values.map(() => null);
  return values.map((v) => (v == null || !Number.isFinite(v) ? null : (v / first) * base));
}

// The return over a series, first finite value to last: 0.0273 for +2.73%.
/** @param {Array<number | null | undefined>} values @returns {number | null} */
export function periodReturn(values) {
  const ok = values.filter((v) => v != null && Number.isFinite(v) && v > 0);
  if (ok.length < 2) return null;
  return /** @type {number} */ (ok[ok.length - 1]) / /** @type {number} */ (ok[0]) - 1;
}
