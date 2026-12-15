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
//   GET /api/dashboards/allocation   the targets in force, their asOf, and
//                                    `changes`: the record of every applied
//                                    change, its signer and its session (#1786)
//   GET /api/swarm/sessions          the allocation's published sessions,
//                                    back to asOf: swarm recommendation, the judge's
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
// Performance reads GET /api/swarm/subjects/robotmoney-allocation/track-record:
// `targetsInForce` and `benchmarks` (#1812). Until it serves them, or when the
// read fails, the chart states that there is no data and every figure is "–".
import { partHelpers } from "../../lib/parts.js";
import { api, ROUTES, path } from "../../lib/api.js";
import { ALLOCATION_SUBJECT_ID } from "../../lib/allocation-subject.js";
import { PALETTE } from "../../lib/chart-theme.js";
import { DEFAULT_FLOW } from "../../lib/deposit/manifest.js";
import { sessionSummary } from "../../lib/session-summary.js";
import { perfModel, perfReturns, perfRisk, trackSvg, trackXTicks, trackYTicks } from "../../lib/track-record.js";
import { shareChartSvg } from "../../lib/share-chart.js";
import { changeClass, changeLabel, diffBarStyle, diffScale, fmtPctTrimBare } from "../../lib/weight-change.js";
import { ADVICE_TIP } from "../../lib/judgements.js";
import * as tips from "../../lib/column-tips.js";
import {
  REGIME_LABEL,
  REGIME_RISK_ON,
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
  changeSession,
  lastChangeLink,
  latestWithAverage,
  loadModelSessions,
  perfLines,
  rangeChips,
  recordBuckets,
  regimeHue,
  regimeReading,
  signerLabel,
  stepChange,
  targetRecord,
  targetRows,
  toggleLine,
  weightsInForce,
} from "../../lib/model-portfolio.js";

const SAVED_KEY = "rm.model-portfolio.v1";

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
  const snap = await Promise.race([read, wait]);
  const r = regimeReading(snap);
  // The composite beside the regime, wherever the regime is stated (David, 9 Dec 2026).
  const c = Number(/** @type {any} */ (snap)?.latest?.composite);
  return r ? { ...r, composite: snap?.latest?.composite != null && Number.isFinite(c) ? c : null } : null;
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
    market: /** @type {{ state: string, date: string, composite: number | null } | null} */ (null),
    // The sessions answered once (this visit, or the copy saved in this
    // browser): the swarm recommendation, the judge's calls and the regime.
    // The target record is the allocation route's own (record()).
    sessionsLoaded: false,
    // The views the newest swarm recommendation averages, those with
    // weights, read from its session's record: { id, count, only }.
    avgViews: /** @type {{ id: string, count: number, only: string | null } | null} */ (null),
    loading: true,
    retrying: false,
    // Showing saved data because a read failed: { at } is when that data is from.
    stale: /** @type {{ at: string } | null} */ (null),
    // The history opens on the last month (David, 4 Dec); the chips widen it.
    range: "1m",
    perfRange: "all",
    selected: /** @type {number | null} */ (null),
    // The day under the pointer over the target history, or null. A day,
    // not a pixel: moving within one day changes nothing on screen.
    hoverDay: /** @type {string | null} */ (null),
    lines: perfLines(),
    today: new Date().toISOString().slice(0, 10),
    subjectHref: `/swarm/subjects/${ALLOCATION_SUBJECT_ID}`,
    // When the targets change, as every page states it (lib/column-tips.js).
    targetsRule: tips.TARGETS_RULE,

    init() {
      this.loadPerf();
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
      this.loading = false;
      this.retrying = false;
      this.loadAvgViews();
    },

    // ── what is known ─────────────────────────────────────────────────────
    ready() { return !!this.dto; },
    failed() { return !this.loading && !this.dto; },
    // The day the targets in force took effect: the record's latest change,
    // else the served asOf.
    asOf() {
      const r = this.record();
      const last = r.length ? r[r.length - 1].date : null;
      return last ?? (this.dto?.asOf ? String(this.dto.asOf).slice(0, 10) : null);
    },
    rows() { return targetRows(this.dto); },
    latest() { return this.sessions[0] ?? null; },
    averaged() { return latestWithAverage(this.sessions); },
    compared() { return compareRows(this.rows(), this.averaged()); },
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
    diffBarStyle,
    // One scale for the Target weights table's strips.
    diffScaleOf() { return diffScale(this.compared().map((r) => r.diff)); },

    // ── the facts strip ───────────────────────────────────────────────────
    call() { return this.latest()?.call ?? null; },
    callLabel() { return this.call() === "update" ? "Update" : this.call() === "hold" ? "Hold" : ""; },
    // The advice's one definition, as every swarm page words it.
    callTip() { return ADVICE_TIP; },
    regime() { return this.market?.state ?? this.latest()?.regime ?? null; },
    regimeLabel() { return REGIME_LABEL[this.regime() ?? ""] ?? "–"; },
    regimeDot() { return regimeHue(this.regime()); },
    composite() { const c = /** @type {any} */ (this.market)?.composite; return c == null ? "" : Number(c).toFixed(3); },
    // The strip, as the facts part draws it on every page (views/_parts.html).
    // Regime and Composite lead, as on the model portfolio's swarm page: a
    // fact two strips share keeps one place (David, 11 Dec).
    stripFacts() {
      const l = this.latest();
      /** @type {any[]} */
      const out = [this.regime() ? { k: "Regime", dot: this.regimeDot(), v: this.regimeLabel(), href: "/regime" } : { k: "Regime", v: "–" }];
      // Always there, "–" until read: a fact that arrives late moves the page.
      out.push({ k: "Composite", v: this.composite() || "–" });
      // Linked to the session whose Update made it, when one did (David,
      // 9 Dec 2026); the history is on this page, so otherwise plain.
      const lc = lastChangeLink(this.sessions, this.asOf(), weightsInForce(this.dto), null);
      out.push(lc?.href ? { k: "Last weights change", v: lc.date, href: lc.href } : { k: "Last weights change", v: this.asOf() ? fmtDay(this.asOf()) : "–" });
      out.push(l ? { k: "Latest session", v: fmtDay(l.date), href: l.href } : { k: "Latest session", v: "–" });
      out.push(this.call() ? { k: "Judge advised", tip: partHelpers.tips.advice, cls: "mpf__advice", advice: { key: this.call(), label: this.callLabel() } } : { k: "Judge advised", v: l ? "No judgement yet" : "–" });
      out.push({ k: "Inception", v: this.inceptionLabel() });
      return out;
    },

    // The regime recorded by the session that made a change, as it was on
    // its day: the session the record names (#1786), else the Update whose
    // recommendation the change matches; "–" for a change no session made.
    // Never /regime's reading of the day today, which a later method
    // rewrites (RM-235).
    regimeOn(/** @type {any} */ c) {
      const named = c?.sessionId ? this.sessions.find((/** @type {any} */ s) => s?.id === c.sessionId) : null;
      return (named ?? changeSession(this.sessions, c?.date, c?.weights))?.regime ?? null;
    },
    // The column only when some change carries a recorded regime: a change
    // made outside a session has none to show.
    changesHaveRegime() { return this.record().some((/** @type {any} */ c) => this.regimeOn(c)); },
    regimeName(/** @type {string | null} */ key) { return REGIME_LABEL[key ?? ""] ?? "–"; },
    regimeHue,

    // ── targets in force ──────────────────────────────────────────────────
    // The ring and the table as one explorer (lib/sleeve-explorer.js reads
    // these by name), keyed by sleeve as the ring's arcs are.
    explorerRows() { return this.rows().map((r) => ({ key: r.bucket, label: r.name, hue: r.hue, pct: r.target })); },
    explorerSvg() { return this.ringSvg(); },
    explorerCenter() { return { value: "", label: "" }; },
    ringSvg() { return sessionSummary.ringSvg(this.rows().map((r) => ({ key: r.bucket, label: r.name, pct: r.target, colour: r.hue }))); },
    ringLabel() { return `Current weights: ${this.rows().map((r) => `${r.name} ${fmtPctTrimBare(r.target)}%`).join(", ")}`; },
    // The explorer, as the explorer part draws it on every page
    // (views/_parts.html, David 9 Dec 2026): the current weights, what each
    // sleeve holds, and the swarm recommendation with its change against them.
    explorerPart() {
      const loaded = this.sessionsLoaded;
      return {
        // A click on a sleeve opens its holdings under it (David, 9 Dec 2026).
        mixCls: "mpf__mixpage", drawer: true,
        ring: { svg: this.ringSvg(), aria: this.ringLabel(), total: "", centre: "" },
        cols: [{ label: "Current weights", tip: this.targetTip() }, { label: "Swarm recommendation", tip: partHelpers.recTip(this.avgTip()) }],
        rows: this.compared().map((/** @type {any} */ r) => ({
          key: r.bucket, label: r.name, hue: r.hue, pctText: fmtPct1(r.target), holds: r.holds,
          assets: (r.items || []).map((/** @type {any} */ it, /** @type {number} */ i) => ({ key: `${it.label}-${i}`, label: it.label, sleeve: fmtPct1(it.pct), whole: fmtPct1((r.target * it.pct) / 100) })),
          cells: [partHelpers.curCell(r.target), loaded ? partHelpers.recCell(r.avg, r.target, r.diff) : { v: "" }],
        })),
        foot: { label: "Total", cells: [{ v: fmtPct1(this.total()) }, { v: loaded ? fmtPct1(this.avgTotal()) : "" }] },
        link: this.subjectHref ? { href: this.subjectHref, label: "See all sessions" } : null,
      };
    },
    total() { return this.rows().reduce((s, r) => s + r.target, 0); },
    avgTotal() {
      const rows = this.compared();
      return rows.some((r) => r.avg != null) ? rows.reduce((s, r) => s + (r.avg ?? 0), 0) : null;
    },
    // The column definitions, as every page words them (lib/column-tips.js).
    targetTip() { return tips.currentTip(this.asOf()); },
    // Counted from the session's record: the quorum counts every view
    // filed, with weights or not (lib/column-tips.js).
    avgTip() {
      const s = this.averaged();
      const v = s && this.avgViews?.id === s.id ? this.avgViews : null;
      return tips.recommendationTip(s?.date ?? null, v ? v.count : null, { only: v?.only });
    },
    async loadAvgViews() {
      const id = this.averaged()?.id;
      // An archive row's id is a composite key, not a session's.
      if (!id || id === `${this.averaged()?.date}-${ALLOCATION_SUBJECT_ID}` || this.avgViews?.id === id) return;
      try {
        const d = await api.get(path(ROUTES.swarm.sessionById, { id }));
        this.avgViews = { id, ...tips.viewsWithWeights(d?.takes || []) };
      } catch (_) { /* the tip states the record's own figures */ }
    },
    diffTip() { return tips.DIFFERENCE_TIP; },

    // The risk-on share each regime sets, in one line.
    sharesLine() {
      const [off, mid, on] = ["risk_off", "neutral", "risk_on"].map((k) => REGIME_RISK_ON[k]);
      return `Risk-off puts ${off}% in risk-on assets, Neutral ${mid}%, Risk-on ${on}%.`;
    },
    // The targets changed after the latest session was briefed.
    changed() { return justChanged(this.rows(), this.asOf(), this.latest()); },
    // One scale for that change's strips, as an opened change's (changeScale).
    changedScale() { return diffScale((this.changed()?.rows ?? []).map((r) => r.diff)); },

    // ── target history ────────────────────────────────────────────────────
    // The applied targets: the record the allocation route serves (targetRecord).
    record() {
      if (!this.dto) return [];
      return memo(cache, "record", [this.dto], () => targetRecord(this.dto));
    },
    // Who signed a change, as the page words it.
    signerOf(/** @type {any} */ c) { return signerLabel(c?.signer); },
    // The date the first targets on record took effect.
    inception() { return this.record()[0]?.date ?? null; },
    recordBuckets,
    first() { return this.record()[0]?.date ?? this.asOf(); },
    // The record starts at inception, so its whole range is "Since inception".
    chips() { return this.first() ? rangeChips(this.first(), this.end(), "Since inception") : []; },
    setRange(/** @type {string} */ k) { this.range = k; },
    rangeKey() { return this.chips().some((c) => c.key === this.range) ? this.range : "all"; },
    model() {
      const record = this.record();
      if (!record.length) return null;
      return memo(cache, "model", [record, this.end(), this.rangeKey()],
        () => historyModel({ changes: record, end: this.end(), range: this.rangeKey() }));
    },
    // Solid bands, no coloured top edge: the change rules and the advice lane
    // carry the events, so the bands only carry the weights.
    historySvg() {
      const m = this.model();
      if (!m) return "";
      return shareChartSvg({ xs: m.xs, series: m.series, fillOpacity: 0.8, edges: false });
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
      const seen = new Set();
      const days = this.sessions.filter((s) => s.date >= m.from && s.date <= m.to && !seen.has(s.date) && seen.add(s.date));
      return days.map((s) => ({
        date: s.date,
        left: leftOf(s.date, m.from, m.to),
        kind: s.call === "update" || s.call === "hold" ? s.call : "none",
      })).sort((a, b) => a.date.localeCompare(b.date));
    },
    // The advice the lane shows, in a fixed order, for its legend.
    laneKeys() {
      const d = this.laneDots();
      return memo(cache, "keys", [d], () => ["update", "hold", "none"].filter((k) => d.some((x) => x.kind === k)));
    },
    adviceText(/** @type {string} */ kind) {
      return kind === "update" ? "Update" : kind === "hold" ? "Hold" : "No judgement";
    },
    laneLabel() {
      const d = this.laneDots();
      if (!d.length) return "No published session in this range.";
      const up = d.filter((x) => x.kind === "update").length;
      const hold = d.filter((x) => x.kind === "hold").length;
      return `The judge's advice on ${d.length} sessions: Update on ${up}, Hold on ${hold}.`;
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
      return { date, left: leftOf(date, m.from, m.to), rows, advice: s ? `Judge: ${this.adviceText(s.kind)}` : "", kind: s?.kind ?? "" };
    },
    historyLabel() {
      const m = this.model();
      if (!m) return "";
      const inRange = m.changes.map((c) => this.record()[c.i]);
      const parts = [`Weights in force, stacked to 100%, ${fmtDay(m.from)} to ${fmtDay(m.to)}.`];
      for (const c of inRange) parts.push(`From ${fmtDay(c.date)}: ${this.weightsText(c.weights)}.`);
      if (m.changes.length) parts.push("Use the arrow keys to step through the changes.");
      return parts.join(" ");
    },
    // A set of weights in words and in the "50 / 7 / 29 / 14" form, in the
    // published order, closed sleeves by their own names.
    weightsText(/** @type {Record<string, number>} */ w) {
      return recordBuckets([{ date: "", source: "asof", weights: w, from: null, session: null }]).map((b) => `${b.name} ${fmtPctTrimBare(w[b.bucket])}%`).join(", ");
    },
    // The changes drawn in the range picked, each with its index in the record.
    changes() { return this.model()?.changes ?? []; },
    // An opened change as a table: every sleeve the targets held before or
    // after it, in the published order, its weight before and after and the
    // change; the first targets on record are one column.
    changeRows,
    // One scale for an opened change's strips (lib/weight-change.js).
    changeScale(/** @type {any} */ c) { return diffScale(changeRows(c).map((r) => r.diff)); },
    // A row of the changes table marks its change on the chart; a second
    // click clears it. A click on the row's link goes where it points.
    selectChange(/** @type {number} */ i) { this.selected = this.selected === i ? null : i; },
    rowClick(/** @type {MouseEvent} */ e, /** @type {number} */ i) {
      if (/** @type {HTMLElement} */ (e.target).closest("a, button")) return;
      this.selectChange(i);
    },
    // A date tab opens its change in the Target changes table, and shows it.
    pick(/** @type {number} */ i) {
      this.selected = this.selected === i ? null : i;
      if (this.selected != null) this.reveal(this.selected);
    },
    reveal(/** @type {number} */ i) {
      this.$nextTick(() => {
        const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        document.getElementById(`chg-${i}`)?.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "nearest" });
      });
    },
    step(/** @type {number} */ dir) {
      const shown = this.changes();
      const at = shown.findIndex((c) => c.i === this.selected);
      const next = stepChange(at < 0 ? null : at, dir, shown.length);
      this.selected = next == null ? null : shown[next].i;
    },
    // On a marker, focus moves with the selection; on the plot it stays put.
    keyStep(/** @type {KeyboardEvent} */ e) {
      const shown = this.changes();
      const onTab = /** @type {HTMLElement} */ (e.currentTarget)?.classList?.contains("mpf__mark");
      if (this.selected == null && onTab && ["ArrowLeft", "ArrowDown", "ArrowRight", "ArrowUp"].includes(e.key)) {
        this.selected = Number(/** @type {HTMLElement} */ (e.currentTarget).dataset.change);
      }
      const before = this.selected;
      if (e.key === "ArrowLeft" || e.key === "ArrowDown") { e.preventDefault(); this.step(-1); }
      else if (e.key === "ArrowRight" || e.key === "ArrowUp") { e.preventDefault(); this.step(1); }
      else if (e.key === "Home") { e.preventDefault(); this.selected = shown.length ? shown[0].i : null; }
      else if (e.key === "End") { e.preventDefault(); this.selected = shown.length ? shown[shown.length - 1].i : null; }
      else if (e.key === "Escape") { this.selected = null; return; }
      else return;
      if (onTab && this.selected != null && this.selected !== before) {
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
    // Where a change is shown in full: the session the record says applied
    // it. None for a change no session made.
    changeHref(/** @type {any} */ c) {
      return c?.session?.href ?? null;
    },
    // The changes table: newest first.
    tableBuckets() { return recordBuckets(this.record()); },
    tableRows() { return this.record().map((c, i) => ({ i, c })).reverse(); },

    // ── performance ───────────────────────────────────────────────────────
    perfChips() { const from = this.perfData?.start || this.asOf(); return from ? rangeChips(from, this.perfData?.asof || this.end()) : [{ key: "all", label: "Since inception" }]; },
    // No served series yet: the lines cannot be switched until one lands.
    // The served track record: null until read, false when the read failed.
    perfData: /** @type {any} */ (null),
    async loadPerf() {
      try {
        this.perfData = await api.get(path(ROUTES.swarm.subjectTrackRecord, { id: ALLOCATION_SUBJECT_ID }));
      } catch (_) { this.perfData = false; }
    },
    perfServed() { return (this.perfData?.targetsInForce?.values?.length ?? 0) > 1; },
    perfView() {
      const on = this.lines.filter((l) => l.on).map((l) => l.key);
      return memo(cache, "perf", [this.perfData, on.join(), this.perfRangeKey()], () => perfModel(this.perfData, { on, range: this.perfRangeKey() }));
    },
    perfSvg() { return trackSvg(this.perfView()); },
    perfYTicks() { return trackYTicks(this.perfView()); },
    perfXTicks() { return trackXTicks(this.perfView()); },
    perfRows() { return this.perfServed() ? perfReturns(this.perfData) : []; },
    // Always the three lines: a dash for every window until it is served.
    perfTable() {
      const rows = this.perfRows();
      return rows.length ? rows : perfReturns(null);
    },
    perfRisk() { return perfRisk(this.perfData); },
    perfLabel() {
      const rows = this.perfRows();
      return this.perfServed() ? `Growth of $100: ${rows.map((r) => `${r.label} ${r.all}`).join(", ")}` : "";
    },
    // The frame's one fact until the route serves the series (or when its read fails).
    perfEmpty() {
      return this.asOf() ? `Weights in force since ${fmtDay(this.asOf())}` : "No record of the weights in force";
    },
    lineDisabled(/** @type {{ locked?: boolean }} */ l) { return !!l.locked || !this.perfServed(); },
    perfRangeKey() { return this.perfChips().some((c) => c.key === this.perfRange) ? this.perfRange : "all"; },
    perfCols() {
      const a = this.perfData?.start || this.asOf();
      return [{ key: "1m", label: "1 month" }, { key: "3m", label: "3 months" }, { key: "all", label: a ? `Since ${fmtDayShort(a)}` : "Since inception" }];
    },
    flip(/** @type {string} */ key) {
      const l = this.lines.find((x) => x.key === key);
      if (l && !this.lineDisabled(l)) this.lines = toggleLine(this.lines, key);
    },
    lineSwatch(/** @type {string} */ key) {
      if (key === "model") return `background:${PALETTE.text}`;
      if (key === "sp500") return `background:${PALETTE.warm}`;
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
