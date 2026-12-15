// The model portfolio's paper track record (#1772, served by #1857): two
// daily portfolios from $100, one that moves to every published swarm
// recommendation and one that moves only when the judge advised Update, with
// their figures. Geometry is lib/line-chart.js's; this module turns the served
// series into lines, ticks and table rows, and nothing else.
import { dateTicks, denseDays, lineChartSvg, yScale } from "./line-chart.js";
import { PALETTE } from "./chart-theme.js";
import { rangeStart } from "./timeframe.js";

/** The portfolios, in the order they are drawn and listed. */
export const TRACK_PORTFOLIOS = [
  { id: "swarm-average", label: "Swarm recommendation", colour: PALETTE.text, width: 1.75 },
  { id: "swarm-average-on-update", label: "Swarm recommendation, on Update", colour: PALETTE.textMuted, width: 1.5 },
];

/** @param {number | null | undefined} v @param {number} [dp] */
const pct = (v, dp = 1) => (v == null || !Number.isFinite(v) ? "–" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v * 100).toFixed(dp)}%`);
/** @param {number | null | undefined} v */
const plainPct = (v) => (v == null || !Number.isFinite(v) ? "–" : `${(v * 100).toFixed(1)}%`);
/** @param {number | null | undefined} v */
const ratio = (v) => (v == null || !Number.isFinite(v) ? "–" : `${v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}`);

/**
 * The served response as lines over one daily axis. null when it carries no
 * portfolio with at least two values: a single day is no line.
 * @param {any} res SwarmTrackRecordResponse
 */
export function trackLines(res) {
  const served = new Map((Array.isArray(res?.portfolios) ? res.portfolios : []).map((/** @type {any} */ p) => [p?.id, p]));
  const lines = TRACK_PORTFOLIOS.map((def) => ({ def, p: served.get(def.id) }))
    .filter((x) => Array.isArray(x.p?.values) && x.p.values.length > 1);
  if (!lines.length) return null;
  const dates = [...new Set(lines.flatMap((x) => x.p.values.map((/** @type {any} */ v) => String(v?.date || "").slice(0, 10))).filter(Boolean))].sort();
  const days = denseDays(dates);
  const index = new Map(days.map((d, i) => [d, i]));
  return {
    days,
    lines: lines.map(({ def, p }) => {
      const at = new Map(p.values.map((/** @type {any} */ v) => [String(v.date).slice(0, 10), Number(v.value)]));
      const values = days.map((d) => (at.has(d) && Number.isFinite(at.get(d)) ? /** @type {number} */ (at.get(d)) : null));
      const last = [...values].reverse().find((v) => v != null) ?? null;
      return { key: def.id, label: def.label, colour: def.colour, width: def.width, dash: /** @type {any} */ (def).dash ?? null, values, last, p, start: index.get(String(p.values[0]?.date).slice(0, 10)) ?? 0 };
    }),
  };
}

/**
 * The y axis for the lines: a little either side of their range, ticks at
 * round dollars.
 * @param {{ values: (number | null)[] }[]} lines
 */
export function trackAxis(lines) {
  const flat = /** @type {number[]} */ (lines.flatMap((l) => l.values).filter((v) => v != null && Number.isFinite(v)));
  const lo = flat.length ? Math.min(...flat) : 95, hi = flat.length ? Math.max(...flat) : 105;
  const pad = Math.max(1, (hi - lo) * 0.15);
  const min = Math.floor(lo - pad), max = Math.ceil(hi + pad);
  const step = [1, 2, 5, 10, 20, 50].find((s) => (max - min) / s <= 5) ?? 100;
  const ticks = [];
  for (let v = Math.ceil(min / step) * step; v <= max; v += step) ticks.push(v);
  return { f: yScale({ min, max }), ticks };
}

/** The chart's svg. @param {ReturnType<typeof trackLines>} m */
export function trackSvg(m) {
  if (!m) return "";
  const ax = trackAxis(m.lines);
  return lineChartSvg({
    n: m.days.length, y: ax.f, grid: ax.ticks.map(ax.f),
    series: m.lines.map((l) => ({ token: l.key, color: l.colour, width: l.width, dash: l.dash ?? null, points: l.values.map((v, i) => ({ i, v })) })),
  });
}

/** The y labels. @param {ReturnType<typeof trackLines>} m */
export function trackYTicks(m) {
  if (!m) return [];
  const ax = trackAxis(m.lines);
  return ax.ticks.map((v) => ({ key: v, top: (1 - ax.f(v)) * 100, label: `$${v}` }));
}

/** The x labels. @param {ReturnType<typeof trackLines>} m */
export function trackXTicks(m) { return m ? dateTicks(m.days) : []; }

/**
 * Each line's name and value at its right end, highest first, nudged apart.
 * @param {ReturnType<typeof trackLines>} m
 */
export function trackEnds(m) {
  if (!m) return [];
  const ax = trackAxis(m.lines);
  const rows = m.lines.filter((l) => l.last != null)
    .map((l) => ({ key: l.key, label: l.label, colour: l.colour, value: `$${/** @type {number} */ (l.last).toFixed(2)}`, top: (1 - ax.f(/** @type {number} */ (l.last))) * 100 }))
    .sort((a, b) => a.top - b.top);
  for (let i = 1; i < rows.length; i++) if (rows[i].top - rows[i - 1].top < 9) rows[i].top = rows[i - 1].top + 9;
  return rows;
}

/**
 * The figures table: one row a portfolio, "–" for a figure the series is too
 * short to give.
 * @param {ReturnType<typeof trackLines>} m
 */
export function trackRows(m) {
  if (!m) return [];
  return m.lines.map((l) => ({
    key: l.key, label: l.label, colour: l.colour,
    ret: pct(l.p.cumulativeReturn), vol: plainPct(l.p.annualisedVolatility), dd: pct(l.p.maxDrawdown),
    sharpe: ratio(l.p.sharpe), rebalances: Number.isFinite(Number(l.p.rebalances)) ? String(l.p.rebalances) : "–",
  }));
}

// ── the model portfolio's Performance (#1812) ───────────────────────────────
// The targets in force as a paper portfolio against two held benchmarks, all
// from 100 on the same first day. A window the series is too short for is
// null, and every figure of it reads "–", never 0.

/** The lines of Growth of $100, in the order they are drawn and listed. */
export const PERF_DEFS = [
  { id: "model", label: "Model portfolio", colour: PALETTE.text, width: 1.75 },
  { id: "sp500", label: "S&P 500, held", colour: PALETTE.warm, width: 1.5 },
  { id: "tbills", label: "3-month T-bills", colour: PALETTE.textMuted, width: 1.5, dash: [4, 3] },
];

/** @param {any} res the served track record @param {string} id */
function perfSeries(res, id) {
  const s = id === "model" ? res?.targetsInForce : res?.benchmarks?.[id];
  return Array.isArray(s?.values) && s.values.length > 1 ? s : null;
}

/**
 * The served response as the Performance section's lines. null when the
 * route serves no targets in force with at least two days.
 * `on` is the line keys shown. `range` is a lib/timeframe.js key: a range
 * re-bases each line to 100 on its first day, so it reads as growth of $100
 * over that range.
 * @param {any} res
 * @param {{ on?: string[], range?: string }} [opt]
 */
export function perfModel(res, { on, range = "all" } = {}) {
  const model = perfSeries(res, "model");
  if (!model) return null;
  const defs = PERF_DEFS.filter((d) => (!on || on.includes(d.id)) && perfSeries(res, d.id));
  if (!defs.length) return null;
  const all = defs.map((d) => ({ d, s: perfSeries(res, d.id) }));
  const first = String(model.values[0].date).slice(0, 10);
  const end = String(model.values[model.values.length - 1].date).slice(0, 10);
  const from = rangeStart(range, end, first);
  const mapped = all.map(({ d, s }) => {
    const pts = s.values.map((/** @type {any} */ v) => ({ date: String(v.date).slice(0, 10), value: Number(v.value) }))
      .filter((/** @type {any} */ v) => v.date >= from && Number.isFinite(v.value));
    const base = pts[0]?.value;
    return { d, s, values: pts.map((/** @type {any} */ v) => ({ date: v.date, value: base ? (v.value / base) * 100 : v.value })) };
  }).filter((x) => x.values.length > 1);
  if (!mapped.length) return null;
  const dates = [...new Set(mapped.flatMap((x) => x.values.map((/** @type {any} */ v) => v.date)))].sort();
  const days = denseDays(dates);
  const index = new Map(days.map((d, i) => [d, i]));
  return {
    days,
    lines: mapped.map(({ d, s, values }) => {
      const at = new Map(values.map((/** @type {any} */ v) => [v.date, v.value]));
      const vs = days.map((day) => (at.has(day) ? /** @type {number} */ (at.get(day)) : null));
      const last = [...vs].reverse().find((v) => v != null) ?? null;
      return { key: d.id, label: d.label, colour: d.colour, width: d.width, dash: /** @type {any} */ (d).dash ?? null, values: vs, last, p: s, start: index.get(values[0].date) ?? 0 };
    }),
  };
}

/**
 * Every line's returns by window, from the served figures. One row for each
 * of the three lines whether or not it is shown; a null window is "–".
 * @param {any} res
 */
export function perfReturns(res) {
  return PERF_DEFS.map((d) => {
    const r = (d.id === "model" ? res?.targetsInForce : res?.benchmarks?.[d.id])?.returns;
    return { key: d.id, label: d.label, m1: pct(r?.oneMonth), m3: pct(r?.threeMonths), all: pct(r?.sinceStart) };
  });
}

/** The model portfolio's risk figures, "–" for one the series is too short to give. @param {any} res */
export function perfRisk(res) {
  const t = perfSeries(res, "model") ? res.targetsInForce : null;
  return [
    { key: "vol", label: "Volatility, annualized", v: plainPct(t?.annualisedVolatility) },
    { key: "dd", label: "Max drawdown", v: pct(t?.maxDrawdown) },
    { key: "sharpe", label: "Sharpe ratio", v: ratio(t?.sharpe) },
  ];
}
