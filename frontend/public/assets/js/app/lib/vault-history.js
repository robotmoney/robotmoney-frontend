// @ts-check
// The Robot Money Vault's daily history (#1788): one reading a day from its
// first deposit, a missing day served as missing. Read once, by /vault, for
// the Performance chart and figures and for Holdings over time.
//
// The route is not served yet (#1788 is open), so its shape here is
// PROVISIONAL and read in one place, readHistory(): when the route lands, only
// that function and HISTORY_PATH change. Until then the read fails and /vault
// draws its empty states, as it always has.
//   GET /api/public/flow/vault/history
//   { schemaVersion: 1, days: [{ date: "2026-11-20", price: 1.0001,
//     nav: 2999.34, weights: { "0": 2500, ..., "idle": 30 } }] }
// price is USDC per share, nav USDC, weights basis points of net assets keyed
// by the vault feed's holding index, plus "idle" for cash.

export const HISTORY_PATH = "/api/public/flow/vault/history";
const DAY = 86_400_000;

/** @typedef {{ date: string, price: number | null, nav: number | null, weights: Record<string, number> | null }} Reading */

const num = (/** @type {unknown} */ v) => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const stamp = (/** @type {string} */ d) => Date.parse(`${d}T00:00:00Z`);

/**
 * The history as the page uses it: one reading a day, oldest first, every
 * calendar day present (a day the API left out is a reading of nulls, so a
 * chart breaks there rather than bridging it). Anything unreadable is dropped.
 * @param {any} r the route's answer
 * @returns {Reading[]}
 */
export function readHistory(r) {
  const raw = Array.isArray(r?.days) ? r.days : [];
  /** @type {Map<string, Reading>} */
  const byDate = new Map();
  for (const d of raw) {
    const date = String(d?.date ?? "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(stamp(date))) continue;
    const price = num(d?.price);
    /** @type {Record<string, number> | null} */
    let weights = null;
    if (d?.weights && typeof d.weights === "object") {
      weights = {};
      for (const [k, v] of Object.entries(d.weights)) { const n = num(v); if (n != null && n >= 0) weights[k] = n; }
    }
    byDate.set(date, { date, price: price != null && price > 0 ? price : null, nav: num(d?.nav), weights });
  }
  const dates = [...byDate.keys()].sort();
  if (!dates.length) return [];
  /** @type {Reading[]} */
  const out = [];
  for (let t = stamp(dates[0]), end = stamp(dates[dates.length - 1]); t <= end; t += DAY) {
    const date = new Date(t).toISOString().slice(0, 10);
    out.push(byDate.get(date) ?? { date, price: null, nav: null, weights: null });
  }
  return out;
}

export const HISTORY_RANGES = [
  { key: "1m", label: "1M", days: 30 },
  { key: "3m", label: "3M", days: 91 },
  { key: "ytd", label: "YTD", days: null },
  { key: "all", label: "Since inception", days: null },
];

/**
 * The readings a range covers, ending on the last day.
 * @param {Reading[]} days @param {string} key
 */
export function rangeOf(days, key) {
  if (days.length < 2) return days;
  const last = days[days.length - 1].date;
  if (key === "all") return days;
  const from = key === "ytd" ? `${last.slice(0, 4)}-01-01` : new Date(stamp(last) - ((HISTORY_RANGES.find((r) => r.key === key)?.days ?? 0) * DAY)).toISOString().slice(0, 10);
  const cut = days.filter((d) => d.date >= from);
  return cut.length >= 2 ? cut : days.slice(-2);
}

/** The ranges worth offering: one longer than the record says nothing new. @param {Reading[]} days */
export function rangesFor(days) {
  const span = days.length;
  return HISTORY_RANGES.filter((r) => r.key === "all" || (r.days != null ? span > r.days : true));
}

/**
 * The price on a day: that day's reading, or the last one before it.
 * @param {Reading[]} days @param {string} date
 */
function priceOn(days, date) {
  for (let i = days.length - 1; i >= 0; i--) if (days[i].date <= date && days[i].price != null) return days[i].price;
  return null;
}
const back = (/** @type {string} */ date, /** @type {number} */ n) => new Date(stamp(date) - n * DAY).toISOString().slice(0, 10);

/**
 * The page's return figures, from the share price (so net of fees), as
 * fractions; null where the record is too short to say. A window reaching
 * before the first reading is not computed from a partial window.
 * @param {Reading[]} days
 */
export function returnsOf(days) {
  const priced = days.filter((d) => d.price != null);
  const none = { m1: null, m3: null, ytd: null, si: null, siAnnual: null, apy7: null, apy30: null };
  if (priced.length < 2) return none;
  const first = priced[0], last = priced[priced.length - 1];
  const now = /** @type {number} */ (last.price);
  const over = (/** @type {number} */ n) => (back(last.date, n) >= first.date ? (() => { const p = priceOn(days, back(last.date, n)); return p ? now / p - 1 : null; })() : null);
  const jan1 = `${last.date.slice(0, 4)}-01-01`;
  const ytdBase = first.date >= jan1 ? first.price : priceOn(days, back(jan1, 1));
  const si = now / /** @type {number} */ (first.price) - 1;
  const spanDays = (stamp(last.date) - stamp(first.date)) / DAY;
  const apy = (/** @type {number} */ n) => { const r = over(n); return r == null ? null : r * (365 / n); };
  return {
    m1: over(30),
    m3: over(91),
    ytd: ytdBase ? now / ytdBase - 1 : null,
    si,
    siAnnual: spanDays >= 365 ? (1 + si) ** (365 / spanDays) - 1 : null,
    apy7: apy(7),
    apy30: apy(30),
  };
}

/**
 * Round ticks over [min, max]: steps of 1, 2, 2.5 or 5 times a power of ten,
 * about `count` of them, inside the range.
 * @param {number} min @param {number} max @param {number} [count]
 */
export function niceTicks(min, max, count = 4) {
  const span = max - min;
  if (!(span > 0)) return [min];
  const raw = span / count;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p;
  const out = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

/** A fraction as a signed percent, glyph first: "+3.8%", "−1.2%". @param {number | null} v */
export function signedPct(v) {
  if (v == null || !Number.isFinite(v)) return "–";
  const s = (Math.abs(v) * 100).toFixed(1);
  if (s === "0.0") return "0.0%";
  return `${v > 0 ? "+" : "−"}${s}%`;
}
