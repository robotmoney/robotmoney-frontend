// The market regime under the home page's model portfolio (Lex: the portfolio,
// then the regime it is read against): the dial with the regime beside it, and
// the last year on the site's chart. The composite is the 1/n mean of the
// panel indices; under v5 (issue 1791) the API's label is cut on its rank since
// inception (compositeRank, issue 1798). The dial's dot and its cuts read the
// label series (the rank, lib/regime-dial.js dialModelOf), so they agree with the
// label, and the bowl prints that same rank. The year chart and its last dot read the
// composite itself, with the label as background bands and no cut lines: the
// cuts are levels of the rank, not of the composite (owner, 2026-12-01). An older
// API sends no rank, and its composite is the label series: the chart then
// keeps its cuts, as before. One read of the
// regime snapshots, made as the section nears the viewport: a visitor who never
// scrolls this far never pays for it.
import { api, ROUTES } from "../../lib/api.js";
import { dialModelOf, rankWords, regimeDialValid } from "../../lib/regime-dial.js";
import { bandRuns, dateTicks, denseDays, lineChartSvg, nearestSample, stepAt } from "../../lib/line-chart.js";
import { REGIME } from "../../lib/chart-theme.js";
import { COMPOSITE_AREA, REGIME_BAND_BG, REGIME_BG_LEGEND, compositeDotColor } from "./shared.js";

const YEAR_DAYS = 365;
// A little past the year, so the run the regime is in can start before it.
const FETCH_DAYS = 400;
const NEAR_VIEWPORT = "800px 0px";
const LABEL = { risk_off: "Risk-off", neutral: "Neutral", risk_on: "Risk-on" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** @param {string} d an ISO date */
const short = (d) => { const [y, m, day] = d.split("-").map(Number); return `${MONTHS[m - 1]} ${day}, ${y}`; };
/** @param {string | null | undefined} r @returns {keyof typeof LABEL | ""} */
const keyOf = (r) => /** @type {any} */ (String(r || "").replace(/-/g, "_"));

/**
 * The last year as the chart draws it: one unit per calendar day, a gap in the
 * readings keeping its width, or null with fewer than two readings to draw.
 * The line is the composite; the grid marks the cuts only when the composite is
 * the label series (`cuts` given, an older API with no rank).
 * @param {any[]} rows sorted by date @param {{ riskOff: number, riskOn: number } | null} cuts
 */
function yearModel(rows, cuts) {
  if (!rows.length) return null;
  const end = Date.parse(`${rows[rows.length - 1].date}T00:00:00Z`);
  const first = new Date(end - (YEAR_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  const inYear = rows.filter((r) => r.date >= first);
  const days = denseDays(inYear.map((r) => r.date));
  const byDate = new Map(inYear.map((r) => [r.date, r]));
  const values = days.map((d) => { const v = byDate.get(d)?.composite; return v == null || !Number.isFinite(+v) ? null : +v; });
  if (values.filter((v) => v != null).length < 2) return null;
  const n = days.length;
  const regimes = days.map((d) => keyOf(byDate.get(d)?.regime) || null);
  return {
    n, days, values, regimes,
    idx: days.map((_, i) => i),
    ticks: dateTicks(days),
    bands: bandRuns(regimes).map((b) => ({ ...b, bg: REGIME_BAND_BG[/** @type {keyof typeof REGIME_BAND_BG} */ (b.state)] || "transparent" })),
    svg: lineChartSvg({
      n, y: (v) => v, grid: cuts ? [cuts.riskOff, cuts.riskOn] : [0.5],
      series: [{ token: "composite", color: REGIME.neutral, width: 1.5, area: COMPOSITE_AREA, points: values.map((v, i) => ({ i, v })) }],
    }),
  };
}

/** @param {import("alpinejs").Alpine} Alpine */
export function registerHomeRegime(Alpine) {
  Alpine.data("homeRegime", () => {
    // Read once and never changed, so kept out of Alpine's proxies.
    /** @type {any[]} */ let rows = [];
    /** @type {ReturnType<typeof yearModel>} */ let year = null;
    /** @type {IntersectionObserver | null} */ let near = null;
    return {
      /** @type {{ regime: string, composite: number | null, compositeRank?: number | null, bucketThresholds?: Record<string, number> | null } | null} */
      latest: null,
      regimeLoaded: false,
      regimeFailed: false,
      /** @type {number | null} */ yearAt: null,

      init() {
        if (!("IntersectionObserver" in globalThis)) { this.loadRegime(); return; }
        near = new IntersectionObserver((entries) => {
          if (!entries.some((e) => e.isIntersecting)) return;
          near?.disconnect();
          this.loadRegime();
        }, { rootMargin: NEAR_VIEWPORT });
        near.observe(this.$el);
      },
      destroy() { near?.disconnect(); },
      async loadRegime() {
        try {
          const data = await api.get(ROUTES.dashboards.regimeSnapshots, { range: FETCH_DAYS });
          const l = data.latest;
          this.latest = l ? { regime: l.regime, composite: l.composite ?? null, compositeRank: l.compositeRank, bucketThresholds: l.bucketThresholds } : null;
          rows = (data.history || []).slice().sort((a, b) => (a.date < b.date ? -1 : 1));
          year = yearModel(rows, this.ranked() ? null : this.cuts());
        } catch { this.regimeFailed = true; }
        this.regimeLoaded = true;
      },

      cuts() {
        const t = this.latest?.bucketThresholds || {};
        return { riskOff: t.risk_off ?? 0.33, riskOn: t.risk_on ?? 0.67 };
      },
      dialModel() {
        const l = this.latest;
        if (!l) return null;
        const m = dialModelOf(l, { regime: l.regime, ...this.cuts() });
        return regimeDialValid(m) ? m : null;
      },
      regimeReady() { return !!this.dialModel(); },
      regimeLabel() { return LABEL[/** @type {keyof typeof LABEL} */ (keyOf(this.latest?.regime))] || "—"; },
      regimeColour() { return REGIME[/** @type {keyof typeof REGIME} */ (keyOf(this.latest?.regime))] || REGIME.neutral; },
      // The first day of the run the regime is in now.
      regimeSince() {
        const now = keyOf(this.latest?.regime);
        if (!rows.length || !now) return "";
        let i = rows.length - 1;
        while (i > 0 && keyOf(rows[i - 1].regime) === now) i--;
        return short(rows[i].date);
      },
      // Four or five lines under the label at most (David, 4 Dec): when the
      // run began, and where the composite of the three panels stands, by its
      // rank since 2018 when the API sends it. /regime carries the method.
      regimeSentence() {
        const since = this.regimeSince();
        const rank = this.latest?.compositeRank;
        const where = rank != null ? `is ${rankWords(rank)}` : "runs from 0 to 1";
        return `${since ? `Since ${since}. ` : ""}The composite of the macro, on-chain and equity factor panels ${where}.`;
      },
      ranked() { return this.latest?.compositeRank != null; },

      // ── The last year ──
      yearReady() { return this.regimeLoaded && !!year; },
      yearSvg() { return year?.svg || ""; },
      yearBands() { return year?.bands || []; },
      yearXTicks() { return year?.ticks || []; },
      // The composite's axis, 0 to 1. It is marked at the regime's cuts only
      // when the composite is the label series (an older API, no rank); under v5
      // the cuts are levels of the rank, which the dial shows.
      yearYTicks() {
        if (this.ranked()) return [1, 0.5, 0].map((v) => ({ key: v, top: (1 - v) * 100, label: v.toFixed(2), cut: false }));
        const { riskOff: lo, riskOn: hi } = this.cuts();
        return [1, hi, 0.5, lo, 0].map((v) => ({ key: v, top: (1 - v) * 100, label: v.toFixed(2), cut: v === lo || v === hi }));
      },
      bgLegend() { return REGIME_BG_LEGEND; },
      // The latest composite, the chart's own dot on the line.
      yearLast() {
        if (!year) return null;
        let k = year.n - 1;
        while (k > 0 && year.values[k] == null) k--;
        const v = year.values[k];
        const { riskOff, riskOn } = this.cuts();
        return v == null ? null : { left: (k / Math.max(1, year.n - 1)) * 100, top: (1 - v) * 100, color: compositeDotColor(v, riskOff, riskOn) };
      },
      yearLabel() {
        if (!year) return "";
        const now = this.latest?.composite;
        return `The composite, on a scale of 0 to 1, ${short(year.days[0])} to ${short(year.days[year.n - 1])}. Latest: ${this.regimeLabel()}${now == null ? "" : `, ${(+now).toFixed(2)}`}. Use the arrow keys to step through the readings.`;
      },
      yearMove(/** @type {PointerEvent} */ ev) { if (year) this.yearAt = nearestSample(year.idx, year.n, ev); },
      yearKey(/** @type {KeyboardEvent} */ ev) { if (year) this.yearAt = stepAt(ev, this.yearAt, year.n); },
      yearPoint() {
        const k = this.yearAt;
        if (!year || k == null) return null;
        const v = year.values[k], regime = year.regimes[k];
        return {
          left: (k / Math.max(1, year.n - 1)) * 100,
          date: short(year.days[k]),
          regime: regime ? LABEL[regime] : "",
          regimeColor: regime ? REGIME[regime] : REGIME.neutral,
          label: "Composite",
          value: v == null ? "—" : v.toFixed(2),
          // The dot takes the band the composite sits in; the line and fill split at the median.
          color: compositeDotColor(v, this.cuts().riskOff, this.cuts().riskOn),
        };
      },
    };
  });
}
