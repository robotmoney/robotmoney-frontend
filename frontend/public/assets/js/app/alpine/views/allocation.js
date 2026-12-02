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
//                                    calls, the regime each was briefed with
//   GET /api/dashboards/regime-snapshots?range=1
//                                    today's regime, when it names v5: the
//                                    regime sets the risk-on share (5%, 50%
//                                    or 95%), and /optimizers reads the same
//   /data/swarm/sessions/index.json  the first session, for Inception
// A failed read keeps the last good data (this visit's, else the copy this
// browser saved) and says so, with Try again. With nothing ever loaded the
// targets block states it and the rest keeps its frame.
//
// Performance has no served series yet: its frame, chips and line toggles
// are live, and the chart and tables state that there is no data.
import { api, ROUTES } from "../../lib/api.js";
import { ALLOCATION_SUBJECT_ID } from "../../lib/allocation-subject.js";
import { PALETTE } from "../../lib/chart-theme.js";
import { DEFAULT_FLOW } from "../../lib/deposit/manifest.js";
import { bucketRank, retiredAndEmpty, sessionSummary } from "../../lib/session-summary.js";
import { shareChartSvg } from "../../lib/share-chart.js";
import { changeClass, changeLabel, fmtPctTrimBare } from "../../lib/weight-change.js";
import {
  REGIME_LABEL,
  REGIME_RISK_ON,
  callsSince,
  changeMoves,
  changeRows,
  dayAt,
  inForceOn,
  leftOf,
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
  regimeReading,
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
// Today's regime, v5 only (regimeReading). It gives up after REGIME_WAIT_MS,
// as /optimizers does, so a slow regime API never holds the targets back.
const REGIME_WAIT_MS = 6000;
async function readRegime() {
  const read = api.get(ROUTES.dashboards.regimeSnapshots, { range: 1 }).catch(() => null);
  const wait = new Promise((done) => setTimeout(() => done(null), REGIME_WAIT_MS));
  return regimeReading(await Promise.race([read, wait]));
}

async function readTargets() {
  try {
    const dto = await api.get(ROUTES.dashboards.allocation);
    return dto && Array.isArray(dto.strategy) && dto.strategy.length ? dto : null;
  } catch {
    return null;
  }
}

// The value computed for these inputs, recomputed only when one of them is a
// different object or value. The history's record, model, lane and readout are
// read by dozens of bindings each render (every advice point asks whether it
// is the one under the pointer); computing them once per input change took a
// hover from ~400 ms of work to well under a frame.
/** @template T @param {Record<string, { deps: unknown[], value: any }>} cache @param {string} name @param {unknown[]} deps @param {() => T} compute @returns {T} */
function memo(cache, name, deps, compute) {
  const c = cache[name];
  if (c && c.deps.length === deps.length && c.deps.every((d, i) => d === deps[i])) return c.value;
  const value = compute();
  cache[name] = { deps, value };
  return value;
}

export function registerAllocationView(Alpine) {
  Alpine.data("allocationView", () => {
  // Outside the reactive data: writing a cache must not trigger a render.
  /** @type {Record<string, { deps: unknown[], value: any }>} */
  const cache = {};
  return {
    dto: null,
    sessions: /** @type {any[]} */ ([]),
    // Today's regime from the regime API (v5), else null and the latest
    // session's is used.
    market: /** @type {{ state: string, date: string } | null} */ (null),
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
    // The day under the pointer over the target history, or null. A day,
    // not a pixel: moving within one day changes nothing on screen.
    hoverDay: /** @type {string | null} */ (null),
    lines: perfLines(),
    today: new Date().toISOString().slice(0, 10),
    subjectHref: `/swarm/subjects/${ALLOCATION_SUBJECT_ID}`,

    init() {
      this.load();
    },

    async load() {
      this.retrying = true;
      // The targets draw as soon as they land (one small read); the sessions,
      // a few hundred KB over pages, fill the average, the status and the
      // history after.
      const dtoRead = readTargets().then((dto) => { if (dto) this.dto = dto; return dto; });
      const sessionsRead = loadModelSessions();
      readRegime().then((m) => { if (m) this.market = m; });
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

    // ── the facts strip ───────────────────────────────────────────────────
    sinceLabel() { return this.asOf() ? `Since ${fmtDay(this.asOf())}` : "–"; },
    call() { return this.latest()?.call ?? null; },
    callLabel() { return this.call() === "update" ? "Update" : this.call() === "hold" ? "Hold" : ""; },
    callTip() {
      return this.call() === "update"
        ? "The judge advised changing the targets. They stay in force until two of three signers apply a change."
        : "The judge advised keeping the targets in force as they are.";
    },
    regime() { return this.market?.state ?? this.latest()?.regime ?? null; },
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
    targetTip() {
      const n = this.rows().length;
      return `The share each sleeve should hold, in force since ${fmtDay(this.asOf())}. The ${WORDS[n] ?? n} add up to ${fmtPctTrimBare(this.total())}%.`;
    },
    avgTip() {
      const s = this.averaged();
      if (!s) return "The swarm average of a session's signed views. No published session carries one yet.";
      const who = s.analysts ? `the ${s.analysts} analysts` : "the analysts";
      return `The swarm average of ${fmtDay(s.date)}: the mean of the weights ${who} filed. A recommendation, not a change.`;
    },
    diffTip() {
      const r = this.compared().find((x) => x.avg != null && x.diff) ?? this.compared().find((x) => x.avg != null);
      const base = "Latest recommendation minus current target";
      return r ? `${base}: ${fmtPct1(r.target)} to ${fmtPct1(r.avg)} is ${changeLabel(r.diff)}.` : `${base}.`;
    },
    // The one line under the table: the calls since the last target change.
    // Under the table: what the judge advised on the latest recommendation,
    // then the Updates it advised since the targets last changed, none of
    // them applied (an applied one would have changed the targets).
    statusParts() {
      const asOf = this.asOf();
      if (!asOf || !this.sessionsLoaded) return [];
      const latest = this.latest();
      const others = this.updates().filter((d) => d !== latest?.date);
      /** @type {string[]} */
      const out = [];
      if (latest) {
        const when = fmtDayShort(latest.date);
        out.push(latest.call === "hold" ? `On the latest recommendation, ${when}, the judge advised Hold: keep the current targets.`
          : latest.call === "update" ? `On the latest recommendation, ${when}, the judge advised Update: move the targets to it once two of three signers apply it.`
            : `The latest recommendation, ${when}, has no judgement yet.`);
      } else if (!this.stale && !this.loading && this.sessionsLoaded) {
        out.push(`No session has been published since ${fmtDay(asOf)}.`);
      }
      out.push(others.length
        ? `Before that, it advised Update on ${listDays(others)}; none was applied, so the targets are still those of ${fmtDay(asOf)}.`
        : `The targets have not changed since ${fmtDay(asOf)}.`);
      return out;
    },
    statusText() { return this.statusParts().join(" "); },

    // The three regimes and the risk-on share each sets, today's marked.
    ladder() {
      return ["risk_off", "neutral", "risk_on"].map((k) => ({ key: k, label: REGIME_LABEL[k], share: REGIME_RISK_ON[k], today: k === this.regime() }));
    },
    // The targets changed after the latest session was briefed.
    changed() { return justChanged(this.rows(), this.asOf(), this.latest()); },

    // ── target history ────────────────────────────────────────────────────
    // The applied targets, derived from the sessions' briefs (targetRecord).
    record() {
      if (!this.sessionsLoaded) return [];
      return memo(cache, "record", [this.sessions, this.dto], () => targetRecord(this.sessions, this.dto));
    },
    // The date the first targets on record took effect.
    inception() { return this.record()[0]?.date ?? null; },
    recordBuckets,
    first() { return this.record()[0]?.date ?? this.asOf(); },
    // The record starts at inception, so its whole range is "Since inception".
    chips() { return this.first() ? rangeChips(this.first(), this.end(), "Since inception") : []; },
    setRange(/** @type {string} */ k) { this.range = k; },
    rangeKey() { return this.chips().some((c) => c.key === this.range) ? this.range : "all"; },
    notApplied() { return memo(cache, "notApplied", [this.sessions, this.record()], () => updatesNotApplied(this.sessions, this.record())); },
    model() {
      const record = this.record();
      if (!record.length) return null;
      return memo(cache, "model", [record, this.end(), this.rangeKey(), this.notApplied()],
        () => historyModel({ changes: record, end: this.end(), range: this.rangeKey(), updates: this.notApplied() }));
    },
    // Solid bands, no coloured top edge: the change rules and the advice lane
    // carry the events, so the bands only carry the weights.
    historySvg() {
      const m = this.model();
      if (!m) return "";
      return shareChartSvg({ xs: m.xs, series: m.series, fillOpacity: 0.8, edges: false });
    },
    // One line over the chart: how often the targets have changed.
    historySummary() {
      const r = this.record();
      if (!r.length) return "";
      const n = r.length - 1;
      const set = fmtDay(r[0].date);
      return n === 0 ? `The first targets, set on ${set}, are still in force.`
        : `The targets have changed ${n === 1 ? "once" : `${WORDS[n] ?? n} times`} since they were first set on ${set}.`;
    },

    // ── the advice lane: one mark per published session ────────────────────
    // One mark a day: the day's latest session (sessions come newest first).
    laneDots() {
      const m = this.model();
      if (!m) return [];
      return memo(cache, "lane", [m, this.sessions], () => this._laneDots(m));
    },
    /** @param {any} m */
    _laneDots(m) {
      const open = new Set(this.notApplied());
      const seen = new Set();
      const days = this.sessions.filter((s) => s.date >= m.from && s.date <= m.to && !seen.has(s.date) && seen.add(s.date));
      return days.map((s) => ({
        date: s.date,
        left: leftOf(s.date, m.from, m.to),
        kind: s.call === "update" ? (open.has(s.date) ? "update" : "applied") : s.call === "hold" ? "hold" : "none",
      })).sort((a, b) => a.date.localeCompare(b.date));
    },
    laneKinds() { const d = this.laneDots(); return memo(cache, "kinds", [d], () => new Set(d.map((x) => x.kind))); },
    adviceText(/** @type {string} */ kind) {
      return kind === "update" ? "Update advised, not applied" : kind === "applied" ? "Update advised and applied"
        : kind === "hold" ? "Hold advised" : "No judgement";
    },
    laneLabel() {
      const d = this.laneDots();
      if (!d.length) return "No published session in this range.";
      const up = d.filter((x) => x.kind === "update").length;
      const hold = d.filter((x) => x.kind === "hold").length;
      return `The judge's advice on ${d.length} sessions: Update not applied on ${up}, Hold on ${hold}.`;
    },

    // ── the readout under the pointer ──────────────────────────────────────
    hoverAt(/** @type {PointerEvent} */ e) {
      const el = /** @type {HTMLElement} */ (e.currentTarget);
      const r = el.getBoundingClientRect();
      const m = this.model();
      if (!r.width || !m) return;
      const day = dayAt(((e.clientX - r.left) / r.width) * 100, m.from, m.to);
      if (day !== this.hoverDay) this.hoverDay = day;
    },
    readout() {
      const m = this.model();
      if (this.hoverDay == null || !m) return null;
      return memo(cache, "readout", [this.hoverDay, m, this.laneDots()], () => this._readout(m, /** @type {string} */ (this.hoverDay)));
    },
    /** @param {any} m @param {string} date */
    _readout(m, date) {
      const c = inForceOn(this.record(), date);
      if (!c) return null;
      const rows = recordBuckets([{ ...c, from: null }]).filter((b) => (c.weights[b.bucket] ?? 0) > 0)
        .map((b) => ({ ...b, pct: fmtPct1(c.weights[b.bucket]) }));
      const s = this.laneDots().find((d) => d.date === date);
      return { date, left: leftOf(date, m.from, m.to), rows, advice: s ? this.adviceText(s.kind) : "", kind: s?.kind ?? "" };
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
    // Where the change picked sits on the chart, for the panel's pointer.
    selLeft() {
      const m = this.model();
      const c = this.change();
      return m && c ? leftOf(c.date, m.from, m.to) : 0;
    },
    panelRows() { const c = this.change(); return c ? changeRows(c) : []; },
    // A row of the Target changes table picks its change and brings the
    // chart, and the panel under it, into view.
    selectChange(/** @type {number} */ i) {
      this.selected = i;
      const fig = document.querySelector(".mpf__hist");
      const top = fig?.getBoundingClientRect().top ?? 0;
      if (fig && (top < 0 || top > window.innerHeight * 0.6)) {
        const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        fig.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
      }
    },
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
  };
  });
}
