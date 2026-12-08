// How a weight and a change in weight read, wherever one weight is set against
// another: /allocation's "What changed" ledger and a session's outcome. One
// implementation, so the same move cannot be written two ways on two pages.
//
// Weights are percentages (0 to 100). A change is in percentage points.

// A weight at one decimal with a trailing ".0" trimmed: 95%, 14.3%.
/** @param {unknown} v */
export function fmtPctTrimBare(v) {
  if (v == null || !Number.isFinite(Number(v))) return "–";
  return Number(v).toFixed(1).replace(/\.0$/, "");
}
/** @param {unknown} v */
export function fmtPctTrim(v) {
  const bare = fmtPctTrimBare(v);
  return bare === "–" ? bare : `${bare}%`;
}

// A change in a weight is in PERCENTAGE POINTS, at one decimal: 5% to 3% is
// "−2.0%", the same on every page (RM-224); a missing or flat one is "–". Each
// page defines it once as percentage points (Lex could not read "pp", 26 Nov;
// RM-224 dropped it). It printed "▼ −2.00%", which reads as a relative change (a 2% cut)
// of what was in fact a 40% cut of that sleeve (David, 2026-09-19). No arrow:
// an arrow over a percentage reads as a rate of change, and the sign already
// carries direction through greyscale and forced-colors. Colour is second, as
// ever: up takes Pool green and down --color-warn (.alp__mv in views.css).
/** @param {number | null} d */
export function changeLabel(d) {
  if (d == null || !Number.isFinite(d) || Math.round(Math.abs(d) * 10) === 0) return "–";
  const pts = Math.abs(Number(d)).toFixed(1);
  return `${d > 0 ? "+" : "−"}${pts}%`;
}
/** @param {number | null} d */
export function changeClass(d) {
  if (d == null || !Number.isFinite(d) || Math.round(Math.abs(d) * 10) === 0) return "flat";
  return d > 0 ? "up" : "down";
}
// A comparison of two mixes is a table of signed differences, and the
// difference is also drawn: a strip either side of a zero tick, green up and
// --color-warn down, its length on one scale for the whole table so the rows
// compare (David, 8 Dec 2026: the industry's form, State Street's "Change
// since last trade" and the FT's deviation chart; two stacked bars made every
// segment after the first start somewhere else). The strip is 4px, a line by
// the covenant's measure, so a warm one never becomes a mass.
const DIFF_STEPS = [1, 2, 3, 5, 10, 15, 20, 25, 50, 100];
// The scale a table's strips share: the largest move in it, rounded up to a
// step, so a +2.6% beside a -2.1% reads at its true proportion.
/** @param {Array<number | null | undefined>} values */
export function diffScale(values) {
  const max = Math.max(0, ...values.filter((v) => v != null && Number.isFinite(Number(v))).map((v) => Math.abs(Number(v))));
  return DIFF_STEPS.find((s) => s >= max) ?? max;
}
// The strip's half-width as a fraction of its half of the track, as a style.
/** @param {number | null | undefined} d @param {number} scale */
export function diffBarStyle(d, scale) {
  if (d == null || !Number.isFinite(Number(d)) || !scale) return "--dw:0";
  return `--dw:${Math.min(1, Math.abs(Number(d)) / scale).toFixed(3)}`;
}

// The change between two weights, rounded to the hundredth of a point the
// label prints at most, so a float residue (97 - 95 = 2.0000000000000018) can never
// read as a move of its own and "flat" means the label says "–".
/** @param {number | null} now @param {number | null} was */
export function weightDelta(now, was) {
  if (now == null || was == null || !Number.isFinite(now) || !Number.isFinite(was)) return null;
  return Math.round((now - was) * 100) / 100;
}
