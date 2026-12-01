// Alpine factory for /model-portfolio (RM-224): the page about the TARGETS.
// Targets in force, Target history, Target changes, Performance, How the
// weights are set. The swarm's latest session appears as one line under the
// targets table; the sessions themselves are the subject page's
// (/swarm/subjects/robotmoney-allocation), the vault is /vault's.
//
// It never reads wallet-balances or wallet-sleeves: those are the protocol's
// own prop wallets, a different pot of money (RM-103), and adding them to the
// vault once put a $229 vault inside a "Total AUM" figure.
//
// Reads (lib/model-portfolio.js says what each field is):
//   GET /api/dashboards/allocation   the targets in force and their asOf
//   GET /api/swarm/sessions          the allocation's published sessions,
//                                    back to asOf: swarm average, the judge's
//                                    calls, the regime
//   /data/swarm/sessions/index.json  the first session, for Inception
// A failed read keeps the last good data (this visit's, else the copy this
// browser saved) and says so, with Try again. With nothing ever loaded the
// targets block states it and the rest keeps its frame.
//
// Performance has no served series yet: its frame, chips and line toggles
// are live, and the chart and tables state that there is no data.
import { api, ROUTES } from "../../lib/api.js";
import { ALLOCATION_SUBJECT_ID } from "../../lib/allocation-subject.js";
import { PALETTE, SERIES } from "../../lib/chart-theme.js";
import { DEFAULT_FLOW } from "../../lib/deposit/manifest.js";
import { bucketRank, retiredAndEmpty, sessionSummary } from "../../lib/session-summary.js";
import { shareChartSvg } from "../../lib/share-chart.js";
import { changeClass, changeLabel, fmtPctTrimBare } from "../../lib/weight-change.js";
import {
  REGIME_LABEL,
  REGIME_RISK_ON,
  callsSince,
  changeMoves,
  compareRows,
  fmtDay,
  fmtDayShort,
  fmtDayTime,
  fmtPct1,
  historyModel,
  justChanged,
  latestWithAverage,
  listDays,
  loadModelSessions,
  perfLines,
  rangeChips,
  recordBuckets,
  regimeHue,
  regimeSince,
  riskOnShare,
  stepChange,
  targetRecord,
  targetRows,
  toggleLine,
  updatesNotApplied,
} from "../../lib/model-portfolio.js";

const SAVED_KEY = "rm.model-portfolio.v1";
const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** @returns {any} */
function readSaved() {
  try {
    const raw = localStorage.getItem(SAVED_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
/** @param {any} v */
function writeSaved(v) {
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify(v));
  } catch {
    /* a private window: the page still works without the copy */
  }
}

// The targets, as the API serves them. The shipped June manifest that
// loadAllocationDto() falls back to on a local host is not a read of the
// targets in force, so it is not used here.
async function readTargets() {
  try {
    const dto = await api.get(ROUTES.dashboards.allocation);
    return dto && Array.isArray(dto.strategy) && dto.strategy.length ? dto : null;
  } catch {
    return null;
  }
}

// The hero's slabs, one per sleeve and sized by its target, largest first.
// Cyan is a line on this site, never a mass, so the crypto slab is drawn as
// its outline. Static line work around them; Beacon is one point.
/** @param {{ bucket: string, hue: string, target: number }[]} rows */
function heroSvg(rows) {
  const SLOTS = [
    { cx: 1154, cy: 286, h: 72, op: 0.55 },
    { cx: 1135, cy: 203, h: 26, op: 0.7 },
    { cx: 1211, cy: 159, h: 18, op: 0.75 },
    { cx: 1265, cy: 125, h: 10, op: 0.8 },
  ];
  const slabs = rows
    .filter((r) => r.target > 0)
    .slice()
    .sort((a, b) => b.target - a.target)
    .slice(0, SLOTS.length)
    .map((r, i) => {
      const s = SLOTS[i];
      const w = Math.max(8, r.target * 6);
      const geo = `x="${(s.cx - w / 2).toFixed(1)}" y="${(s.cy - s.h / 2).toFixed(1)}" width="${w.toFixed(1)}" height="${s.h}" transform="rotate(-33 ${s.cx} ${s.cy})"`;
      return r.hue.toLowerCase() === PALETTE.accent
        ? `<rect data-mark="series" ${geo} fill="none" stroke="${r.hue}" stroke-width="1.5"></rect>`
        : `<rect data-mark="series" ${geo} fill="${r.hue}" fill-opacity="${s.op}"></rect>`;
    })
    .join("");
  return `<svg viewBox="0 0 1440 480" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">`
    + `<g fill="none" stroke="${PALETTE.accent}" stroke-opacity="0.55" stroke-width="1">`
    + `<line x1="760" y1="470" x2="1380" y2="70"></line><line x1="820" y1="480" x2="1440" y2="120"></line>`
    + `<circle cx="1150" cy="230" r="150"></circle><circle cx="1150" cy="230" r="96" stroke-opacity="0.25"></circle></g>`
    + `<g>${slabs}</g>`
    + `<circle cx="1318" cy="96" r="5" fill="${SERIES.beacon}"></circle></svg>`;
}

export function registerAllocationView(Alpine) {
  Alpine.data("allocationView", () => ({
    dto: null,
    sessions: /** @type {any[]} */ ([]),
    // The sessions answered once (this visit, or the copy saved in this
    // browser). The target record is derived from them, never from the
    // targets alone: a partial record would read as the whole history.
    sessionsLoaded: false,
    loading: true,
    retrying: false,
    // Showing saved data because a read failed: { at } is when that data is from.
    stale: /** @type {{ at: string } | null} */ (null),
    range: "all",
    perfRange: "all",
    selected: /** @type {number | null} */ (null),
    lines: perfLines(),
    today: new Date().toISOString().slice(0, 10),
    subjectHref: `/swarm/subjects/${ALLOCATION_SUBJECT_ID}`,

    init() {
      this.load();
    },

    async load() {
      this.retrying = true;
      const dtoRead = readTargets();
      const sessionsRead = loadModelSessions();
      const [dto, read] = await Promise.all([dtoRead, sessionsRead]);
      const saved = readSaved();
      let fromSaved = false;
      if (dto) this.dto = dto;
      else if (!this.dto && saved?.dto) { this.dto = saved.dto; fromSaved = true; }
      if (!read.error) { this.sessions = read.sessions; this.sessionsLoaded = true; }
      else if (!this.sessionsLoaded && Array.isArray(saved?.sessions)) { this.sessions = saved.sessions; this.sessionsLoaded = true; fromSaved = true; }
      const failed = !dto || read.error;
      if (failed && this.dto) {
        const at = this.sessions[0]?.publishedAt || (fromSaved ? saved?.savedAt : null) || this.stale?.at || null;
        this.stale = { at: at || "" };
      } else {
        this.stale = null;
      }
      if (dto && !read.error) writeSaved({ dto, sessions: read.sessions, savedAt: new Date().toISOString() });
      if (this.selected == null && this.record().length) this.selected = this.record().length - 1;
      this.loading = false;
      this.retrying = false;
    },

    // ── what is known ─────────────────────────────────────────────────────
    ready() { return !!this.dto; },
    failed() { return !this.loading && !this.dto; },
    asOf() { return this.dto?.asOf ? String(this.dto.asOf).slice(0, 10) : null; },
    rows() { return targetRows(this.dto); },
    latest() { return this.sessions[0] ?? null; },
    averaged() { return latestWithAverage(this.sessions); },
    compared() { return compareRows(this.rows(), this.averaged()); },
    since() { return callsSince(this.sessions, this.asOf()); },
    updates() { return this.since().filter((s) => s.call === "update").map((s) => s.date); },
    end() {
      const a = this.asOf();
      return a && this.today > a ? this.today : a || this.today;
    },
    fmtDay,
    fmtDayShort,
    fmtPct1,
    // Every weight change on the page: one decimal, glyph first, "–" when
    // flat or missing (lib/weight-change.js).
    changeClass,
    changeLabel,
    weightsLine() { return this.rows().map((r) => fmtPctTrimBare(r.target)).join(" / "); },
    riskOn() { return fmtPctTrimBare(riskOnShare(this.rows())); },
    heroSvg() { return heroSvg(this.rows()); },

    // ── the facts strip ───────────────────────────────────────────────────
    sinceLabel() { return this.asOf() ? `Since ${fmtDay(this.asOf())}` : "–"; },
    call() { return this.latest()?.call ?? null; },
    callLabel() { return this.call() === "update" ? "Update" : this.call() === "hold" ? "Hold" : ""; },
    callTip() {
      return this.call() === "update"
        ? "The judge advised changing the targets. They stay in force until the admin multisig applies a change."
        : "The judge advised keeping the targets in force as they are.";
    },
    regime() { return this.latest()?.regime ?? null; },
    regimeLabel() { return REGIME_LABEL[this.regime() ?? ""] ?? "–"; },
    regimeDot() { return regimeHue(this.regime()); },

    // ── targets in force ──────────────────────────────────────────────────
    ringSvg() { return sessionSummary.ringSvg(this.rows().map((r) => ({ key: r.bucket, label: r.name, pct: r.target, colour: r.hue }))); },
    ringLabel() { return `Target weights: ${this.rows().map((r) => `${r.name} ${fmtPctTrimBare(r.target)}%`).join(", ")}`; },
    total() { return this.rows().reduce((s, r) => s + r.target, 0); },
    avgTotal() {
      const rows = this.compared();
      return rows.some((r) => r.avg != null) ? rows.reduce((s, r) => s + (r.avg ?? 0), 0) : null;
    },
    avgHead() { return this.averaged() ? `Swarm average, ${fmtDayShort(this.averaged().date)}` : "Swarm average"; },
    targetTip() {
      const n = this.rows().length;
      return `The share of the portfolio each sleeve should hold, in force since ${fmtDay(this.asOf())}. The ${WORDS[n] ?? n} add up to ${fmtPctTrimBare(this.total())}%.`;
    },
    avgTip() {
      const s = this.averaged();
      if (!s) return "The mean of the weights the analysts file in a session. No published session carries one yet.";
      const who = s.analysts ? `the ${s.analysts} analysts` : "the analysts";
      return `The mean of the weights ${who} filed in the session of ${fmtDay(s.date)}. A proposal, not a change.`;
    },
    diffTip() {
      const r = this.compared().find((x) => x.avg != null && x.diff) ?? this.compared().find((x) => x.avg != null);
      const base = "Swarm average minus target weight, in percentage points";
      return r ? `${base}: ${fmtPct1(r.target)} to ${fmtPct1(r.avg)} is ${changeLabel(r.diff)}.` : `${base}.`;
    },
    // The one line under the table: the calls since the last target change.
    statusParts() {
      const asOf = this.asOf();
      if (!asOf) return [];
      const latest = this.latest();
      const others = this.updates().filter((d) => d !== latest?.date);
      const out = [`The targets last changed on ${fmtDay(asOf)}${others.length ? `; since then ${listDays(others)} advised Update` : ""}.`];
      if (!latest) {
        if (!this.stale && !this.loading && this.sessionsLoaded) out.push("No session has been published since.");
        return out;
      }
      const when = fmtDayShort(latest.date);
      out.push(latest.call
        ? `The latest session, ${when}, advised ${latest.call === "update" ? "Update" : "Hold"}.`
        : `The latest session, ${when}, has no judgement yet.`);
      return out;
    },
    statusText() { return this.statusParts().join(" "); },

    // The regime has moved to a risk-on share the targets do not hold.
    regimeGap() {
      const key = this.regime();
      const want = key ? REGIME_RISK_ON[key] : null;
      const held = riskOnShare(this.rows());
      if (want == null || held == null || Math.abs(want - held) < 0.5) return null;
      return { label: REGIME_LABEL[key], since: regimeSince(this.sessions), want, held };
    },
    regimeGapText() {
      const g = this.regimeGap();
      if (!g) return "";
      const since = g.since ? ` since ${fmtDay(g.since)}` : "";
      return `The regime has read ${g.label}${since}. The targets in force hold ${fmtPctTrimBare(g.held)}% in risk-on assets.`;
    },
    // The targets changed after the latest session was briefed.
    changed() { return justChanged(this.rows(), this.asOf(), this.latest()); },

    // ── target history ────────────────────────────────────────────────────
    // The applied targets, derived from the sessions' briefs (targetRecord).
    record() { return this.sessionsLoaded ? targetRecord(this.sessions, this.dto) : []; },
    // The date the first targets on record took effect.
    inception() { return this.record()[0]?.date ?? null; },
    recordBuckets,
    first() { return this.record()[0]?.date ?? this.asOf(); },
    // The record starts at inception, so its whole range is "Since inception".
    chips() { return this.first() ? rangeChips(this.first(), this.end(), "Since inception") : []; },
    setRange(/** @type {string} */ k) { this.range = k; },
    rangeKey() { return this.chips().some((c) => c.key === this.range) ? this.range : "all"; },
    notApplied() { return updatesNotApplied(this.sessions, this.record()); },
    model() {
      if (!this.record().length) return null;
      return historyModel({ changes: this.record(), end: this.end(), range: this.rangeKey(), updates: this.notApplied() });
    },
    historySvg() {
      const m = this.model();
      if (!m) return "";
      const overlay = m.updates.map((u) => `<line x1="${(u.left * 10).toFixed(1)}" x2="${(u.left * 10).toFixed(1)}" y1="0" y2="100"`
        + ` stroke="${PALETTE.text}" stroke-opacity="0.5" stroke-width="1" stroke-dasharray="2 3" vector-effect="non-scaling-stroke"></line>`).join("");
      return shareChartSvg({ xs: m.xs, series: m.series, overlay });
    },
    historyLabel() {
      const m = this.model();
      if (!m) return "";
      const inRange = m.changes.map((c) => this.record()[c.i]);
      const parts = [`Target weights in force, stacked to 100%, ${fmtDay(m.from)} to ${fmtDay(m.to)}.`];
      for (const c of inRange) parts.push(`From ${fmtDay(c.date)}: ${this.weightsText(c.weights)}.`);
      if (m.updates.length) parts.push(`The judge advised Update on ${m.updates.length} ${m.updates.length === 1 ? "day" : "days"} the targets did not change.`);
      if (m.changes.length) parts.push("Use the arrow keys to step through the changes.");
      return parts.join(" ");
    },
    // A set of weights in words and in the "50 / 7 / 29 / 14" form, in the
    // published order, closed sleeves by their own names.
    weightsText(/** @type {Record<string, number>} */ w) {
      return recordBuckets([{ date: "", source: "asof", weights: w, from: null, session: null }]).map((b) => `${b.name} ${fmtPctTrimBare(w[b.bucket])}%`).join(", ");
    },
    weightsSlash(/** @type {Record<string, number>} */ w) {
      return Object.keys(w).sort((a, b) => bucketRank(a) - bucketRank(b)).filter((k) => !retiredAndEmpty(k, w[k])).map((k) => fmtPctTrimBare(w[k])).join(" / ");
    },
    // The changes drawn in the range picked, each with its index in the record.
    changes() { return this.model()?.changes ?? []; },
    change() { return this.selected == null ? null : this.record()[this.selected] ?? null; },
    pick(/** @type {number} */ i) { this.selected = this.selected === i ? null : i; },
    step(/** @type {number} */ dir) {
      const shown = this.changes();
      const at = shown.findIndex((c) => c.i === this.selected);
      const next = stepChange(at < 0 ? null : at, dir, shown.length);
      this.selected = next == null ? null : shown[next].i;
    },
    canStep(/** @type {number} */ dir) {
      const shown = this.changes();
      const at = shown.findIndex((c) => c.i === this.selected);
      if (!shown.length) return false;
      if (at < 0) return true;
      return dir < 0 ? at > 0 : at < shown.length - 1;
    },
    // On a marker, focus moves with the selection; on the plot it stays put.
    keyStep(/** @type {KeyboardEvent} */ e) {
      const shown = this.changes();
      const before = this.selected;
      if (e.key === "ArrowLeft" || e.key === "ArrowDown") { e.preventDefault(); this.step(-1); }
      else if (e.key === "ArrowRight" || e.key === "ArrowUp") { e.preventDefault(); this.step(1); }
      else if (e.key === "Home") { e.preventDefault(); this.selected = shown.length ? shown[0].i : null; }
      else if (e.key === "End") { e.preventDefault(); this.selected = shown.length ? shown[shown.length - 1].i : null; }
      else if (e.key === "Escape") { this.selected = null; return; }
      else return;
      const onMark = /** @type {HTMLElement} */ (e.currentTarget)?.classList?.contains("mpf__mark");
      if (onMark && this.selected != null && this.selected !== before) {
        const i = this.selected;
        this.$nextTick(() => /** @type {HTMLElement | null} */ (document.querySelector(`.mpf [data-change="${i}"]`))?.focus());
      }
    },
    // One tab stop for the markers: the selected one, else the latest.
    markTab(/** @type {number} */ i) {
      const shown = this.changes();
      const on = shown.some((c) => c.i === this.selected) ? this.selected : shown[shown.length - 1]?.i;
      return i === on ? 0 : -1;
    },
    closeCard() {
      const i = this.selected;
      this.selected = null;
      this.$nextTick(() => /** @type {HTMLElement | null} */ (document.querySelector(`.mpf [data-change="${i}"]`))?.focus());
    },
    moves() { const c = this.change(); return c ? changeMoves(c) : []; },
    moveSub(/** @type {any} */ m) {
      const span = `${fmtPctTrimBare(m.was)}% to ${fmtPctTrimBare(m.now)}%`;
      return m.note ? `${m.note}, ${span}` : span;
    },
    // The Target changes table: newest first, each with its largest move.
    tableBuckets() { return recordBuckets(this.record()); },
    tableRows() {
      return this.record().map((c, i) => {
        const top = changeMoves(c).slice().sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))[0] ?? null;
        return { i, c, top };
      }).reverse();
    },
    // The label under the plot: the change picked. The Updates not applied
    // are the legend's, with their dates in its tip.
    flags() {
      const m = this.model();
      if (!m) return [];
      /** @type {{ key: string, left: number, text: string, top: string, side: string }[]} */
      const out = [];
      const shown = m.changes.find((c) => c.i === this.selected) ?? m.changes[m.changes.length - 1];
      if (shown) {
        const c = this.record()[shown.i];
        out.push({ key: `c-${c.date}`, left: shown.left, text: `${fmtDayShort(c.date)}: targets ${this.weightsSlash(c.weights)} in force`, top: "0.5rem", side: shown.left < 50 ? "is-right" : "" });
      }
      return out;
    },
    updatesTip() {
      const days = this.model()?.updates.map((u) => u.date) ?? [];
      if (!days.length) return "";
      const listed = `On ${listDays(days)}; the targets did not change.`;
      return listed.length <= 105 ? listed : `On ${days.length} days from ${fmtDay(days[0])} to ${fmtDay(days[days.length - 1])}; the targets did not change.`;
    },
    // A sleeve the targets no longer hold is named with the day it left.
    legendName(/** @type {{ bucket: string, name: string }} */ b) {
      if (this.rows().some((r) => r.bucket === b.bucket && r.target > 0)) return b.name;
      const gone = this.record().find((c) => (c.from?.[b.bucket] ?? 0) > 0 && !(c.weights[b.bucket] > 0));
      return gone ? `${b.name} (until ${fmtDayShort(gone.date)})` : b.name;
    },
    // The effective date, and where it comes from.
    sourceNote(/** @type {any} */ c) {
      if (!c) return "";
      const on = `In force from ${fmtDay(c.date)}`;
      return c.source === "session" ? `${on}, the first session briefed with them.` : `${on}, the date the targets carry.`;
    },

    // ── performance ───────────────────────────────────────────────────────
    perfChips() { return this.asOf() ? rangeChips(this.asOf(), this.end()) : [{ key: "all", label: "Since inception" }]; },
    // No served series yet: the lines cannot be switched until one lands.
    perfData: null,
    lineDisabled(/** @type {{ locked?: boolean }} */ l) { return !!l.locked || !this.perfData; },
    perfRangeKey() { return this.perfChips().some((c) => c.key === this.perfRange) ? this.perfRange : "all"; },
    perfCols() {
      const a = this.asOf();
      return [{ key: "1m", label: "1 month" }, { key: "3m", label: "3 months" }, { key: "all", label: a ? `Since ${fmtDayShort(a)}` : "Since inception" }];
    },
    flip(/** @type {string} */ key) {
      const l = this.lines.find((x) => x.key === key);
      if (l && !this.lineDisabled(l)) this.lines = toggleLine(this.lines, key);
    },
    lineSwatch(/** @type {string} */ key) {
      if (key === "model") return `background:${PALETTE.text}`;
      if (key === "tbills") return "background:none;height:0;border-top:2px dashed var(--color-text-muted)";
      return "background:var(--color-text-muted)";
    },

    // ── ways to use it ────────────────────────────────────────────────────
    // How often deposit and redemption requests fill, from the vault's own
    // flow settings (lib/deposit/manifest.js).
    batchLine() {
      const s = Number(DEFAULT_FLOW.epochLength);
      if (s === 3600) return "Deposits and redemptions fill in hourly batches.";
      if (s % 3600 === 0) return `Deposits and redemptions fill in batches every ${s / 3600} hours.`;
      return "";
    },
    inceptionLabel() { return this.inception() ? fmtDay(this.inception()) : "–"; },
    staleText() {
      const at = this.stale?.at;
      return at ? `The latest data could not be loaded. Showing the update of ${fmtDayTime(at)}.` : "The latest data could not be loaded.";
    },
  }));
}
