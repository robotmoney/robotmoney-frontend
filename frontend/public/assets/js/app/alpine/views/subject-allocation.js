// /swarm/subjects/robotmoney-allocation: the model portfolio as the swarm
// reviews it (RM-224, board SubjectModelFinal, approved 30 Nov 2026). The
// page is about the swarm: the latest session with each analyst's signed
// weights and the judge's concerns as recorded, the swarm recommendation session by
// session, and every session. No performance; the targets and their record
// live on /model-portfolio.
//
// Every figure is read from the API the site already serves:
//   - the sessions list, paged by nextCursor, for the history chart, the
//     table and the first session's date;
//   - the latest published session's detail, for its signed views (and the
//     same for a session still collecting);
//   - the public roster, for the names of the analysts who did not file;
//   - the allocation dashboard, for the targets in force and the day they
//     were set, the one target change on record.
// With no API (the preview's fixtures, a checkout with no backend) the
// sessions come from the shipped static archive instead.
import { partHelpers } from "../../lib/parts.js";
import { api, ROUTES, path } from "../../lib/api.js";
import { helpers, camelSession, camelTake, loadArchiveSession, takeHref } from "../static-views.js";
import { sessionSummary, bucketHue, bucketLabel, bucketRank, isRetiredBucket, BUCKET_ORDER } from "../../lib/session-summary.js";
import { sessionTakes } from "../../lib/session-takes.js";
import { stanceColor, ANALYST_STANCE_TIP } from "../../lib/stance.js";
import { ADVICE_TIP, NO_JUDGEMENT_TIP, adviceCall, analystSeats, concernText, heldOf, isJudge, judgeHref, judgeName, loadRoster, sessionSeats } from "../../lib/judgements.js";
import { shareChartSvg, shareChartXs, nearestReading } from "../../lib/share-chart.js";
import { RANGES, rangeAdds, rangeStart } from "../../lib/timeframe.js";
import { changeClass, changeLabel, diffBarStyle, diffScale, fmtPctTrim, weightDelta } from "../../lib/weight-change.js";
import { timeLeft } from "../../lib/relative-time.js";
import { weightMap, bucketKeys, biggestMoves, largestMove, weightlessRuns, recommendationTenths, meanOfViews } from "../../lib/swarm-average.js";
import { dateTicks, fmtDayTime, lastChangeLink, modelSession, signerLabel, targetRecord } from "../../lib/model-portfolio.js";
import * as tips from "../../lib/column-tips.js";
import { trackLines, trackSvg, trackYTicks, trackXTicks, trackEnds, trackRows } from "../../lib/track-record.js";

const SUBJECT_ID = "robotmoney-allocation";
// The list's own ceiling per page; a runaway cursor stops here.
const PAGE_LIMIT = "100";
const MAX_PAGES = 30;
// How many of the biggest moves the history marks, per timeframe.
const MOVE_COUNT = 6;
// Two marks sit at least this share of the shown span apart, and never
// closer than MARK_PX on screen (a date tab, "NOV 28", is about 60px wide),
// so a phone's narrow plot does not stack them.
const MARK_APART = 0.03;
const MARK_PX = 68;
/** @type {ResizeObserver | null} */
let marksRO = null;
// The track record's lines, built once per response.
/** @type {{ res: any, m: any } | null} */
let trackMemo = null;
/** @param {any} res */
function memoTrack(res) {
  if (!res) return null;
  if (trackMemo?.res !== res) trackMemo = { res, m: trackLines(res) };
  return trackMemo.m;
}
// A run of weightless sessions shorter than this is not bracketed.
const RUN_MIN = 3;
// Rows the sessions table shows at first, and adds per "Show earlier".
const TABLE_STEP = 12;
// A session publishes no swarm recommendation below this many signed views; the
// judge's record names the figure when it has one (min_takes).
const MIN_VIEWS = 3;
// Bullish first, as the record pages order a stance tally in a row.
const STANCES = ["bullish", "constructive", "neutral", "cautious", "bearish"];
// A stance's place bullish to bearish; one this page does not know goes last.
/** @param {string} s */
const stanceRank = (s) => (STANCES.includes(s) ? STANCES.indexOf(s) : STANCES.length);
/** @param {string} s */
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
/** @param {unknown} v */
const dayOf = (v) => String(v || "").slice(0, 10);
/** @param {unknown} iso */
const stamp = (iso) => Date.parse(`${dayOf(iso)}T00:00:00Z`);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// "Nov 26, 2026", in UTC, with three-letter months, month first (the site's one date form).
/** @param {unknown} iso @param {boolean} year */
const fmt = (iso, year) => {
  const s = String(iso || "");
  if (!s) return "";
  const d = new Date(s.includes("T") ? s : `${s}T00:00:00Z`);
  if (!Number.isFinite(d.getTime())) return s;
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}${year ? `, ${d.getUTCFullYear()}` : ""}`;
};
/** "Nov 26, 2026" @param {unknown} iso */
const fmtDay = (iso) => fmt(iso, true);
/** "26 Nov" @param {unknown} iso */
const fmtShort = (iso) => fmt(iso, false);
/** "27 Nov, 13:07 UTC" @param {unknown} iso */
const fmtInstant = (iso) => {
  const s = String(iso || "");
  if (!s.includes("T") || !Number.isFinite(Date.parse(s))) return fmtShort(s);
  return `${fmtShort(s)}, ${new Date(s).toISOString().slice(11, 16)} UTC`;
};
/** "51.8%" @param {number | null | undefined} pct */
// An en dash where there is no figure (the house blank; never an em dash).
const NONE = "–";
const pct1 = (pct) => (pct == null || !Number.isFinite(pct) ? NONE : `${pct.toFixed(1)}%`);
/** A change rounded to the tenth of a point the page prints. @param {number} d */
const tenth = (d) => Math.round(d * 10) / 10;

/** A sessions-list or detail row as the page reads it. @param {any} raw */
function rowOf(raw) {
  const s = camelSession(raw);
  const rec = s?.swarmRecommendation || null;
  const served = rec?.type === "bucket_weights" ? weightMap(rec.weights) : null;
  return {
    ...s,
    takeCount: Number.isFinite(raw?.takeCount) ? raw.takeCount : null,
    // The swarm recommendation as every page prints it: tenths keeping the
    // total (recommendationTenths), so the lead, the rows, an opened row and
    // the chart's readout agree with /swarm and the session page.
    w: recommendationTenths(served),
    // As served, for the download alone: the CSV is the data, at two decimals.
    wServed: served,
    when: helpers.whenOf(s),
  };
}

// The local preview's fixtures mode (frontend/preview/index.html marks its
// wrapper with data-preview-api). Its goldens hold no session on this
// subject, so there, and only there, the shipped archive stands in.
function previewFixtures() {
  try {
    return window.parent !== window && window.parent.document.documentElement.dataset.previewApi === "fixtures";
  } catch (_) {
    return false;
  }
}

// Newest first, a subject convening twice in a day ordered by when it opened.
/** @param {any} a @param {any} b */
const newestFirst = (a, b) => String(b.date).localeCompare(String(a.date))
  || String(b.openedAt || b.generatedAt || "").localeCompare(String(a.openedAt || a.generatedAt || ""));

export function registerSubjectAllocation(Alpine) {
  Alpine.data("subjectAllocation", () => ({
    ...helpers,
    ...sessionSummary,
    ...sessionTakes(),
    loading: true,
    error: "",
    missingPart() {
      return {
        crumbs: [{ label: "Swarm", href: "/swarm" }, { label: "Model portfolio" }],
        title: "Model portfolio unavailable",
        line: "Its sessions could not be loaded. Try again in a moment.",
        retry: () => location.reload(),
        acts: [{ label: "See weights and performance", href: "/model-portfolio" }, { label: "See the swarm", href: "/swarm" }],
      };
    },
    // The sessions list could not be read (or read empty): the page says so
    // and offers to try again, rather than standing anything else in for it.
    readError: false,
    // A later page of the list failed: the sessions read so far stand, the
    // table says the earlier ones could not be read.
    readPartial: false,
    // Every session on the subject, newest first; `complete` once the list
    // has been read to its end, so the first session's date is a fact.
    rows: /** @type {any[]} */ ([]),
    complete: false,
    // The published sessions that set weights, oldest first: the history.
    pts: /** @type {any[]} */ ([]),
    roster: /** @type {any[]} */ ([]),
    // The targets in force, as { bucket: percent }, the order they are
    // published in, and the day they were set.
    targets: /** @type {Record<string, number> | null} */ (null),
    targetOrder: /** @type {string[]} */ ([]),
    targetsAsOf: "",
    // The record of applied target changes the allocation route serves,
    // oldest first (#1786, lib/model-portfolio.js targetRecord).
    targetChanges: /** @type {any[]} */ ([]),
    latestRow: /** @type {any} */ (null),
    // A session's signed views, and whether they could not be read.
    latestTakes: /** @type {any[]} */ ([]),
    latestTakesFailed: false,
    liveRow: /** @type {any} */ (null),
    liveTakes: /** @type {any[]} */ ([]),
    liveTakesFailed: false,
    // The history opens on the last month (David, 4 Dec); the chips widen it.
    range: "1m",
    chartAt: /** @type {number | null} */ (null),
    // The session open under its row in All sessions (a chart mark or the row
    // opens it; nothing is open at first, as /model-portfolio's changes).
    openId: /** @type {string | null} */ (null),
    // The session just closed, while it folds away (lib/fold.js).
    tableShown: TABLE_STEP,
    csvUrl: "",
    // The marks lane's width on screen, in px (0 until measured).
    marksW: 0,
    // The paper track record (#1772): the served response, null until read,
    // false when the read failed.
    track: /** @type {any} */ (null),

    async init() {
      const routeAtEntry = location.pathname;
      await this.load();
      if (!this.error && location.pathname === routeAtEntry) document.title = "Model portfolio: Robot Money Investment Swarm";
    },
    destroy() { marksRO?.disconnect(); marksRO = null; },
    /** @param {HTMLElement} el */
    watchMarks(el) {
      marksRO?.disconnect();
      if (!("ResizeObserver" in globalThis)) return;
      marksRO = new ResizeObserver((entries) => { this.marksW = entries[0]?.contentRect.width || 0; });
      marksRO.observe(el);
    },
    // The paper track record, read on its own: a slow or failed read never
    // holds the rest of the page.
    async loadTrack() {
      try {
        this.track = await api.get(path(ROUTES.swarm.subjectTrackRecord, { id: SUBJECT_ID }));
      } catch (_) { this.track = false; }
    },
    trackModel() { return memoTrack(this.track); },
    trackSvg() { return trackSvg(this.trackModel()); },
    trackYTicks() { return trackYTicks(this.trackModel()); },
    trackXTicks() { return trackXTicks(this.trackModel()); },
    trackEnds() { return trackEnds(this.trackModel()); },
    trackRows() { return trackRows(this.trackModel()); },
    trackLabel() {
      const rows = this.trackRows();
      return rows.length ? `Growth of $100: ${rows.map((r) => `${r.label} ${r.ret}`).join(", ")}` : "";
    },
    trackEmpty() {
      if (this.track === null) return "";
      return this.track === false ? "The track record could not be read just now." : "Not enough days valued yet.";
    },
    trackSpan() {
      const t = this.track;
      return t && t.start && t.asof ? `${fmtDay(t.start)} to ${fmtDay(t.asof)}, net of ${Number(t.costBps) / 100}% a trade` : "";
    },
    // Try again, after a read that failed.
    async retry() {
      this.loading = true;
      await this.load();
    },
    async load() {
      this.loadTrack();
      this.readError = false;
      this.readPartial = false;
      this.complete = false;
      this.liveRow = null;
      try {
        const [rows, roster, alloc] = await Promise.all([
          this.loadSessions(),
          loadRoster().catch(() => []),
          api.get(ROUTES.dashboards.allocation).catch(() => null),
        ]);
        this.roster = Array.isArray(roster) ? roster : [];
        this.readTargets(alloc);
        this.rows = rows;
        this.readError = !rows.length;
        const published = rows.filter((r) => r.state === "published");
        this.pts = published.filter((r) => r.w).slice().reverse();
        this.latestRow = published[0] || null;
        const newest = rows[0];
        if (newest && newest.state !== "published" && newest.state !== "cancelled"
          && (!this.latestRow || newestFirst(newest, this.latestRow) <= 0)) this.liveRow = newest;
        const [latestTakes, liveTakes] = await Promise.all([this.takesOf(this.latestRow), this.takesOf(this.liveRow)]);
        this.latestTakes = latestTakes || [];
        this.latestTakesFailed = latestTakes === null;
        this.liveTakes = liveTakes || [];
        this.liveTakesFailed = liveTakes === null;
        this.csvUrl = this.buildCsv();
      } catch (_) {
        this.readError = true;
      } finally {
        this.loading = false;
      }
    },

    // ── loading ─────────────────────────────────────────────────────────
    // Every session the list serves on this subject, page by page. A backend
    // that ignores `subject` answers every subject's rows, so the rows are
    // filtered here too. A failed first page, or an empty list, is a read
    // that failed (readError). Only the local preview's fixtures, whose
    // goldens hold no session on this subject, read the shipped archive.
    async loadSessions() {
      const out = [];
      let cursor = null;
      try {
        for (let pages = 0; pages < MAX_PAGES; pages += 1) {
          /** @type {Record<string, string>} */
          const query = { subject: SUBJECT_ID, limit: PAGE_LIMIT };
          if (cursor) query.cursor = cursor;
          const res = await api.get(ROUTES.swarm.sessions, query);
          out.push(...(Array.isArray(res?.sessions) ? res.sessions : []).filter((s) => (s?.subjectId ?? s?.subject_id) === SUBJECT_ID));
          cursor = typeof res?.nextCursor === "string" && res.nextCursor ? res.nextCursor : null;
          if (!cursor) break;
        }
      } catch (_) {
        // A page after the first failed: what was read stands.
        if (out.length) this.readPartial = true;
      }
      if (out.length) {
        this.complete = !cursor && !this.readPartial;
        // A row listed twice across pages is one session.
        const seen = new Set();
        return out.filter((s) => (seen.has(s.id) ? false : seen.add(s.id))).map(rowOf).sort(newestFirst);
      }
      return previewFixtures() ? this.loadArchive() : [];
    },
    // The shipped static archive: v0's sessions, each file whole.
    async loadArchive() {
      try {
        const res = await fetch("/data/swarm/sessions/index.json", { headers: { Accept: "application/json" } });
        if (!res.ok) return [];
        const index = await res.json();
        const dates = (index.sessions || [])
          .filter((s) => (s.subjectId ?? s.subject_id) === SUBJECT_ID)
          .map((s) => s.date);
        const files = await Promise.all(dates.map((d) => loadArchiveSession(d, SUBJECT_ID).catch(() => null)));
        this.complete = true;
        return files.filter(Boolean).map((f) => ({ ...rowOf(f.session), state: "published", archiveTakes: f.takes })).sort(newestFirst);
      } catch (_) {
        return [];
      }
    },
    // A session's signed views, in the order they were filed; null when
    // they could not be read, which is not the same as none.
    /** @param {any} row */
    async takesOf(row) {
      if (!row) return [];
      if (Array.isArray(row.archiveTakes)) return row.archiveTakes;
      try {
        const d = await api.get(path(ROUTES.swarm.sessionById, { id: row.id }));
        // The seats a collecting session names (#1802).
        row.seats = sessionSeats(d);
        return (Array.isArray(d?.takes) ? d.takes : []).map(camelTake)
          .sort((a, b) => String(a.receivedAt || "").localeCompare(String(b.receivedAt || "")));
      } catch (_) {
        return null;
      }
    },
    /** @param {any} alloc */
    readTargets(alloc) {
      const rows = Array.isArray(alloc?.strategy) ? alloc.strategy : [];
      /** @type {Record<string, number>} */
      const out = {};
      const order = [];
      for (const r of rows) {
        const rank = bucketRank(r?.label);
        const n = Number(r?.targetPct);
        if (rank >= BUCKET_ORDER.length || !Number.isFinite(n)) continue;
        const key = BUCKET_ORDER[rank];
        out[key] = n;
        order.push(key);
      }
      this.targets = order.length ? out : null;
      this.targetOrder = order;
      this.targetsAsOf = dayOf(alloc?.asOf);
      this.targetChanges = targetRecord(alloc);
    },

    // ── shared formatting ───────────────────────────────────────────────
    fmtDay, fmtShort, fmtInstant, pct1, changeClass, changeLabel, diffBarStyle,
    stanceColor(/** @type {string} */ s) { return stanceColor(s); },
    // The session page's stance and confidence tips, word for word.
    analystStanceTip: ANALYST_STANCE_TIP,
    confidenceTip: tips.CONFIDENCE_TIP,
    adviceTip(/** @type {any} */ call) { return call ? ADVICE_TIP : ""; },
    noJudgementTip() { return NO_JUDGEMENT_TIP; },
    // One sentence each, as every page words them (lib/column-tips.js).
    signedViewsTip: tips.SIGNED_VIEWS_SHARE_TIP,
    targetsRule: tips.TARGETS_RULE,
    regimeName(/** @type {string} */ r) { return r ? cap(this.regimeLabel(r)) : ""; },
    takeHref(/** @type {any} */ t) { return takeHref(t); },
    // "Read view by Athena, session of Nov 29, 2026": each Read view link
    // names whose view and which session.
    viewLabel(/** @type {any} */ t, /** @type {any} */ row) {
      return `Read view by ${t?.memberName || t?.memberHandle || "the analyst"}, session of ${fmtDay(row?.when)}`;
    },
    memberHref(/** @type {any} */ t) {
      const ref = t?.memberHandle || t?.memberId || t?.handle || t?.id;
      return ref ? `/swarm/members/${encodeURIComponent(ref)}` : "";
    },
    // "50 / 7 / 29 / 14", in the order the targets are published.
    targetsLine() { return this.targetOrder.map((k) => fmtPctTrim(this.targets?.[k]).replace(/%$/, "")).join(" / "); },
    // The targets a session was measured against, when they were already in
    // force on its day: the one target change on record is the dashboard's.
    /** @param {any} row */
    targetsFor(row) {
      return this.targets && this.targetsAsOf && dayOf(row?.when || row?.date) >= this.targetsAsOf ? this.targets : null;
    },
    firstSession() {
      if (!this.complete) return "";
      const published = this.rows.filter((r) => r.state === "published");
      return published.length ? published[published.length - 1].when : "";
    },

    // ── a session's facts ───────────────────────────────────────────────
    /** @param {any} row */
    rec(row) { return row?.swarmRecommendation || null; },
    /** @param {any} row */
    advice(row) { return adviceCall(this.rec(row)?.release_safety); },
    // The judge's concerns exactly as it recorded them: nothing dropped,
    // nothing reworded.
    /** @param {any} row */
    concerns(row) {
      const c = this.rec(row)?.release_safety?.concerns;
      return (Array.isArray(c) ? c : []).map(concernText).filter(Boolean);
    },
    /** @param {any} row */
    judgeName(row) { return judgeName(this.rec(row)?.judge, this.roster); },
    /** @param {any} row */
    judgeHref(row) { return judgeHref(this.rec(row)?.judge, this.roster); },
    /** @param {any} row */
    judgementHref(row) {
      const id = this.rec(row)?.judge?.judgement_id;
      return id != null ? `/swarm/judgements/${encodeURIComponent(id)}` : this.sessionHref(row);
    },
    // How many signed views a session collected.
    /** @param {any} row @param {any[]} [takes] */
    viewCount(row, takes) {
      const q = Number(this.rec(row)?.quorum?.submitted);
      if (Number.isFinite(q)) return q;
      if (takes?.length) return takes.length;
      if (row?.archiveTakes?.length) return row.archiveTakes.length;
      if (Number.isFinite(row?.takeCount)) return row.takeCount;
      return this.voteTotal(row);
    },
    // The seats a view could fill, for a session with no record of them yet:
    // the roster's analysts.
    /** @param {any} live @param {any[]} takes */
    liveViewsText(live, takes) {
      const seats = live?.seats?.seated.length || this.analystSeatsNow();
      return seats ? `${takes.length}/${Math.max(seats, takes.length)}` : String(takes.length);
    },
    analystSeatsNow() { return this.roster.filter((m) => !isJudge(m) && (m.status ?? "active") === "active").length; },
    // Stance dots, bullish first, from the takes when in hand, else the tally.
    /** @param {any} row @param {any[]} [takes] */
    stanceDots(row, takes) {
      takes = takes?.length ? takes : row?.archiveTakes;
      if (takes?.length) {
        return takes.map((t) => String(t.stance || "").toLowerCase()).sort((a, b) => stanceRank(a) - stanceRank(b));
      }
      const c = this.rec(row)?.stances || {};
      return STANCES.flatMap((s) => Array.from({ length: Number(c[s]) || 0 }, () => s));
    },
    /** @param {string[]} dots */
    dotsText(dots) {
      const n = /** @type {Record<string, number>} */ ({});
      for (const s of dots) n[s] = (n[s] || 0) + 1;
      return Object.entries(n).map(([s, k]) => `${k} ${s}`).join(", ");
    },
    /** @param {any} row @param {any[]} takes */
    meanConfidence(row, takes) {
      const c = Number(this.rec(row)?.meanConfidence);
      if (Number.isFinite(c)) return `${Math.round(c * 100)}%`;
      const vals = (takes || []).map((t) => Number(t.confidence)).filter(Number.isFinite);
      return vals.length ? `${Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100)}%` : "";
    },
    // The lean of the room, the swarm stance, in one word.
    /** @param {any} row @param {any[]} takes */
    swarmLean(row, takes) {
      const l = this.lean({ ...row, takeRows: takes });
      return l ? cap(l.label) : "";
    },
    // Each view's risk-on share and expected yearly swing were columns of
    // the views table until David's QA of 9 Dec 2026, which took them out.
    // The model portfolio's next session, as /swarm's strip states it: a
    // session opens as the one before it closes, so the next opens when the
    // one collecting closes. None collecting, no date.
    nextSessionAt() {
      const at = this.liveRow?.windowClosesAt;
      return at && Date.parse(at) > Date.now() ? at : null;
    },
    fmtDayTime(v) { return fmtDayTime(v); },
    // The judge's call beside the recommendation, as the call part draws it
    // on every page (views/_parts.html): Pending while the session collects,
    // the closure when too few views were filed, else the judge, its advice,
    // its first concern in its words, how the swarm stood, and the way to
    // the judgement.
    // The panel beside the ring (the decision part, lib/parts.js), in each
    // state: the session collecting or with the judge, held for too few
    // views, or published with its advice and outcome.
    decisionPart() {
      const live = this.liveRow;
      const r = live || this.latestRow;
      if (!r) return null;
      const takes = live ? this.liveTakes : this.latestTakes;
      const lastChange = this.targetsAsOf && this.targets ? lastChangeLink(this.published().map((x) => modelSession(x)), this.targetsAsOf, this.targets) : null;
      const base = {
        session: { date: fmtDay(r.when || r.date), href: this.sessionHref(r), live: !!live },
        stance: partHelpers.swarmStance({ ...r, takeRows: takes }),
        // While it collects, of the seats the session names (#1802), else
        // of the analysts active now.
        views: live ? this.liveViewsText(live, takes) : this.participation(r, takes).text,
        lastChange,
      };
      if (live) {
        const still = (live.seats?.still || []).map((m) => ({ key: m.handle, name: m.name, href: `/swarm/members/${encodeURIComponent(m.handle)}` }));
        return partHelpers.decision({ ...base, state: partHelpers.decisionState(this.phaseOf(live)), still, weights: "Unchanged" });
      }
      if (this.isHeld(r, takes)) {
        const h = heldOf(this.rec(r));
        return partHelpers.decision({ ...base, state: "held", judge: null, weights: "Unchanged", notes: [{ text: h ? `Held: ${h.submitted} of ${h.minimum} signed views.` : `A session needs at least ${this.minViews(r)} signed views; the weights in force stay as they are.` }] });
      }
      const name = this.judgeName(r);
      const call = this.advice(r);
      const day = dayOf(r.when || r.date);
      const c = this.concerns(r);
      return partHelpers.decision({
        ...base, state: "published",
        judge: name ? { name, href: this.judgeHref(r) } : null, call,
        weights: call?.key === "update" && this.targetsAsOf && this.targetsAsOf >= day ? "Updated" : "Unchanged",
        said: c.length ? { title: partHelpers.inWords(name), by: partHelpers.verbatim(name, "judge"), text: c[0], cls: "sn__saidbox" } : null,
        judgementHref: call ? this.judgementHref(r) : null,
      });
    },
    // The live banner, as the live part draws it on every page (views/_parts.html).
    liveBanner() {
      const r = this.liveRow;
      if (!r) return null;
      // The views filed are the panel's "Signed views", right below (David,
      // 11 Dec 2026): never said twice.
      /** @type {any[]} */
      const facts = [];
      const left = this.windowLeft(r);
      if (left) facts.push({ k: "Window closes in", v: left, title: fmtInstant(r.windowClosesAt) });
      else if (r.windowClosesAt) facts.push({ k: "Window closed", v: fmtInstant(r.windowClosesAt) });
      return { phase: { cls: this.phaseClass(r), label: this.phaseLabel(r) }, facts, href: this.sessionHref(r), cls: "sma__live" };
    },
    // The strip, as the facts part draws it on every page (views/_parts.html):
    // the regime with its composite, the weights' last change, the sessions.
    stripFacts() {
      /** @type {any[]} */
      const out = [];
      if (this.latestRow) this.loadBriefRegimes([this.latestRow]);
      const rs = this.regimeOfRow(this.latestRow);
      if (rs?.regime) out.push({ k: "Regime", dot: partHelpers.regimeColor(rs.regime), v: this.regimeName(rs.regime) });
      if (rs?.composite != null && Number.isFinite(Number(rs.composite))) out.push({ k: "Composite", v: Number(rs.composite).toFixed(3) });
      if (this.published().length) out.push({ k: "Sessions", v: String(this.published().length) });
      const first = this.firstSession();
      if (first) out.push({ k: "First session", v: fmtDay(first) });
      const next = this.nextSessionAt();
      if (next) out.push({ k: "Next session", v: fmtDayTime(next), cls: "rr-meta__i--wide" });
      return out;
    },
    // A session held for too few views: published, and no swarm recommendation.
    /** @param {any} row @param {any[]} takes */
    isHeld(row, takes) {
      if (!row) return false;
      // The record says so (#1805); before the rule, too few views did.
      if (heldOf(this.rec(row))) return true;
      if (row.w) return false;
      return this.viewCount(row, takes) < this.minViews(row);
    },
    /** @param {any} row */
    minViews(row) {
      const m = heldOf(this.rec(row))?.minimum ?? Number(this.rec(row)?.release_safety?.min_takes);
      return Number.isFinite(m) && m > 0 ? m : MIN_VIEWS;
    },
    // The signed views table: one column per sleeve the views or the average
    // carry, in the published order.
    /** @param {any} row @param {any[]} takes */
    viewCols(row, takes) {
      const keys = bucketKeys([row?.w, ...takes.map((t) => weightMap(t.weights))]);
      const cols = keys.length ? keys : this.targetOrder;
      return cols.map((key) => ({ key, label: bucketLabel(key), hue: bucketHue(key) }));
    },
    /** @param {any} t @param {string} key */
    takeWeight(t, key) {
      const w = weightMap(t.weights);
      return w && key in w ? pct1(w[key]) : NONE;
    },
    /** @param {any} row @param {string} key */
    avgWeight(row, key) { return row?.w && key in row.w ? pct1(row.w[key]) : NONE; },
    /** @param {any} row @param {string} key */
    targetWeight(row, key) {
      const t = this.targetsFor(row);
      return t && t[key] != null ? pct1(t[key]) : NONE;
    },
    /** @param {any} row */
    windowLeft(row) { return timeLeft(row?.windowClosesAt); },

    // ── the latest session, the page's lead (David, 4 Dec) ───────────────
    // The session still collecting when there is one, else the latest
    // published: one section, never two "latest".
    leadRow() { return this.liveRow || this.latestRow; },
    leadTakes() { return this.liveRow ? this.liveTakes : this.latestTakes; },
    // Its weights: the swarm recommendation once published; while collecting, the
    // mean of the views filed so far (a sleeve a view leaves out counts 0).
    leadW() {
      if (!this.liveRow) return this.latestRow?.w || null;
      return meanOfViews(this.liveTakes.map((t) => weightMap(t.weights)));
    },
    /** @param {string} key */
    // The analysts' signed views, as the views part draws them on every page
    // (views/_parts.html), the session page's table to the column.
    viewsTable() {
      const cols = this.viewCols(this.leadRow(), this.leadTakes()).map((/** @type {any} */ c) => ({ key: c.key, label: c.label, hue: c.hue }));
      const rows = this.leadTakes().map((/** @type {any} */ t) => {
        const name = t.memberName || t.memberHandle || t.memberId;
        const m = this.roster.find((/** @type {any} */ x) => x?.id === t.memberId || x?.handle === t.memberHandle);
        const href = this.takeHref(t);
        return {
          key: t.id, name, href: this.memberHref(t),
          mark: helpers.memberMark(t.memberKeyFingerprint || t.memberId, name, 24, m?.avatar?.path, m?.handle),
          stance: String(t.stance || "").toLowerCase(), confidence: helpers.fmtPct(t.confidence),
          weights: cols.map((c) => { const w = weightMap(t.weights); return { key: c.key, v: w && c.key in w ? w[c.key] : null, text: this.takeWeight(t, c.key) }; }),
          seal: partHelpers.seal(t, helpers, href || null), view: href ? { href, aria: this.viewLabel(t, this.leadRow()) } : null,
        };
      });
      const lw = this.leadW();
      const foot = lw ? { label: "Swarm recommendation", weights: cols.map((c) => ({ key: c.key, v: c.key in lw ? lw[c.key] : null, text: this.leadWeight(c.key) })) } : null;
      const failed = this.liveRow ? this.liveTakesFailed : this.latestTakesFailed;
      return { cols, rows, foot, empty: failed ? "The signed views could not be read just now" : (this.liveRow ? "No signed views yet" : "No signed views on the record") };
    },
    leadWeight(key) { const w = this.leadW(); return w && key in w ? pct1(w[key]) : NONE; },
    // The lead's ring and table, one explorer (lib/sleeve-explorer.js reads
    // explorerRows by name, keyed by sleeve as the ring's arcs are): a row
    // a sleeve the targets in force or the recommendation carries, in the
    // published order. `other` is the recommendation (the ring's `pct`),
    // `target` the target in force, `d` the one minus the other. A sleeve
    // the recommendation leaves out has no weight there, never a move to
    // zero the swarm did not make; with no targets read, nothing to set it
    // against. Before any view has weights, the targets alone keep the frame.
    explorerRows() {
      const w = this.leadW();
      const t = this.targets;
      return bucketKeys([t, w]).map((key) => {
        const other = w && key in w ? w[key] : null;
        const target = t ? t[key] ?? 0 : null;
        return {
          key,
          label: bucketLabel(key),
          hue: bucketHue(key),
          pct: other ?? 0,
          target,
          other,
          d: other == null || target == null ? null : weightDelta(tenth(other), tenth(target)),
        };
      });
    },
    // The explorer, as the explorer part draws it on every page
    // (views/_parts.html): the swarm recommendation against the current
    // weights; with no view with weights filed yet, the current weights alone.
    explorerPart() {
      const rows = this.explorerRows();
      const rec = !this.noViewYet();
      /** @type {any[]} */
      const cols = [{ label: "Current weights", tip: this.currentTip() }];
      if (rec) cols.push({ label: "Swarm recommendation", tip: partHelpers.recTip(this.leadTip()) });
      return {
        mixCls: "sma__mix", ring: { svg: this.leadRingSvg(), aria: this.leadRingLabel(), total: "", centre: "" },
        cols, note: this.noViewYet() && rows.length ? tips.noMixYet(this.liveTakesFailed ? this.liveRow?.takeCount || 0 : this.liveTakes.length) : "",
        rows: rows.map((r) => ({
          key: r.key, label: r.label, hue: r.hue, pctText: pct1(r.other ?? 0),
          cells: rec ? [partHelpers.curCell(r.target), partHelpers.recCell(r.other, r.target, r.d)] : [partHelpers.curCell(r.target)],
        })),
      };
    },
    // One scale for the Difference column's strips (lib/weight-change.js).
    diffScaleOf() { return diffScale(this.explorerRows().map((r) => r.d)); },
    leadRingSvg() {
      return sessionSummary.ringSvg(this.explorerRows().map((r) => ({ key: r.key, label: r.label, pct: r.pct, colour: r.hue })));
    },
    leadRingLabel() {
      const w = this.leadW();
      const what = "Swarm recommendation";
      return w ? `${what}: ${bucketKeys([w]).map((k) => `${bucketLabel(k)} ${pct1(w[k])}`).join(", ")}` : `${what}: none yet`;
    },
    // The ring's centre at rest: its whole, or a blank before any weights.
    leadTotal() {
      const w = this.leadW();
      return w ? pct1(Object.values(w).reduce((s, v) => s + v, 0)).replace(".0%", "%") : NONE;
    },
    // The columns' definitions, each a header's tooltip.
    currentTip() { return tips.currentTip(this.targets ? this.targetsAsOf : null); },
    diffTip() { return this.liveRow ? tips.SO_FAR_DIFFERENCE_TIP : tips.DIFFERENCE_TIP; },
    // A session open with no weights to read (none filed, or all sealed):
    // nothing to average, so the lead keeps the targets and says so in a line.
    noViewYet() { return !!this.liveRow && !this.leadW(); },
    // Counted from the views with weights, published or so far, never the
    // quorum (which counts every view filed); none counted while the
    // published session's views have not been read.
    leadTip() {
      const v = tips.viewsWithWeights(this.leadTakes());
      const read = this.liveRow || this.latestTakes.length > 0;
      return tips.recommendationTip(null, read ? v.count : null, { soFar: !!this.liveRow, only: v.only, weighted: tips.isWeighted(this.latestRow?.swarmRecommendation) });
    },

    // ── the history chart ───────────────────────────────────────────────
    ranges() {
      if (this.pts.length < 2) return [];
      const first = this.pts[0].when;
      const last = this.pts[this.pts.length - 1].when;
      return RANGES.filter((r) => rangeAdds(r.key, dayOf(last), dayOf(first)));
    },
    setRange(/** @type {string} */ key) {
      this.range = key;
      this.chartAt = null;
    },
    // The first index of the history the timeframe shows.
    fromIdx() {
      if (!this.pts.length) return 0;
      const start = rangeStart(this.range, dayOf(this.pts[this.pts.length - 1].when), dayOf(this.pts[0].when));
      const i = this.pts.findIndex((p) => dayOf(p.when) >= start);
      return i < 0 ? 0 : i;
    },
    shown() { return this.pts.slice(this.fromIdx()); },
    xs() { return shareChartXs(this.shown().map((p) => dayOf(p.when))); },
    hasChart() { return this.shown().length >= 2; },
    // Where a day falls on the plot, 0 to 100, or null outside it.
    /** @param {string} day */
    leftOf(day) {
      const s = this.shown();
      if (s.length < 2) return null;
      const a = stamp(s[0].when);
      const b = stamp(s[s.length - 1].when);
      const t = stamp(day);
      if (!(b > a) || !Number.isFinite(t) || t < a || t > b) return null;
      return ((t - a) / (b - a)) * 100;
    },
    // The sleeves the shown sessions weigh, bottom band first.
    bands() {
      const keys = bucketKeys(this.shown().map((p) => p.w)).filter((k) => this.shown().some((p) => (p.w[k] ?? 0) > 0));
      return keys.map((key) => {
        let label = bucketLabel(key);
        // A closed sleeve the targets in force no longer carry: until the day
        // they were set, or its last session's when that came later.
        if (isRetiredBucket(key) && this.targets && !(key in this.targets)) {
          const lastSeen = [...this.pts].reverse().find((p) => (p.w[key] ?? 0) > 0)?.when;
          const until = this.targetsAsOf && this.targetsAsOf >= dayOf(lastSeen) ? this.targetsAsOf : lastSeen;
          void until; // the bands show where it ends; the legend names it plainly (David, 4 Dec)
        }
        return { key, label, hue: bucketHue(key) };
      });
    },
    // Stepped, not sloped: a weight holds until the next session sets
    // another, so each reading is drawn twice, at its own x and at the next.
    chartSvg() {
      const pts = this.shown();
      const xs = this.xs();
      if (pts.length < 2) return "";
      /** @type {number[]} */
      const sx = [];
      /** @type {number[]} */
      const at = [];
      pts.forEach((_, i) => {
        if (i > 0) { sx.push(xs[i]); at.push(i - 1); }
        sx.push(xs[i]);
        at.push(i);
      });
      const series = this.bands().map((b) => ({
        token: b.key,
        color: b.hue,
        mark: "series",
        gaps: true,
        shares: at.map((i) => (pts[i].w[b.key] ?? 0) / 100),
      }));
      // As /model-portfolio's target history draws its bands.
      return shareChartSvg({ xs: sx, series, fillOpacity: 0.8, edges: false });
    },
    chartLabel() {
      const s = this.shown();
      if (s.length < 2) return "";
      const last = s[s.length - 1];
      const mix = this.bands().map((b) => `${b.label} ${pct1(last.w[b.key] ?? 0)}`).join(", ");
      return `Each sleeve's weight in the swarm recommendation, session by session, stacked to 100%, ${fmtDay(s[0].when)} to ${fmtDay(last.when)}. Latest session: ${mix}. Use the arrow keys to step through the sessions where it moved most.`;
    },
    // /model-portfolio's date axis: weekly over two months or less, else monthly.
    xTicks() {
      const s = this.shown();
      return s.length < 2 ? [] : dateTicks(dayOf(s[0].when), dayOf(s[s.length - 1].when));
    },
    /** @param {PointerEvent} ev */
    chartMove(ev) { this.chartAt = nearestReading(this.xs(), /** @type {any} */ (ev)); },
    chartTip() {
      const s = this.shown();
      const i = this.chartAt;
      if (i == null || !s[i]) return null;
      const p = s[i];
      return {
        left: this.xs()[i] / 10,
        date: fmtDay(p.when),
        items: this.bands().filter((b) => b.key in p.w).map((b) => ({ key: b.key, label: bucketLabel(b.key), hue: b.hue, pct: pct1(p.w[b.key]) })),
        kind: this.adviceKind(p),
        advice: `Judge: ${this.adviceText(this.adviceKind(p))}`,
      };
    },
    // ── the judge's lane: a point a session, as /model-portfolio's ──────
    /** @param {any} p */
    adviceKind(p) { const k = this.advice(p)?.key; return k === "update" || k === "hold" ? k : "none"; },
    adviceText(/** @type {string} */ kind) { return kind === "update" ? "Update" : kind === "hold" ? "Hold" : "No judgement"; },
    laneDots() {
      const xs = this.xs();
      return this.shown().map((p, i) => ({ key: p.id, left: xs[i] / 10, kind: this.adviceKind(p), on: this.chartAt === i }));
    },
    laneKeys() { const d = this.laneDots(); return ["update", "hold", "none"].filter((k) => d.some((x) => x.kind === k)); },
    laneLabel() {
      const d = this.laneDots();
      const up = d.filter((x) => x.kind === "update").length;
      const hold = d.filter((x) => x.kind === "hold").length;
      return `The judge's advice on ${d.length} sessions: Update on ${up}, Hold on ${hold}.`;
    },
    // Stretches with no new weights, where the average holds.
    brackets() {
      const published = this.rows.filter((r) => r.state === "published").slice().reverse();
      return weightlessRuns(published, RUN_MIN).map((r) => {
        const a = this.leftOf(dayOf(r.held.when));
        const b = this.leftOf(dayOf(r.next.when));
        if (a == null || b == null) return null;
        return {
          key: r.first.id,
          left: a,
          width: b - a,
          text: `${fmtShort(r.first.when)} to ${fmtShort(r.last.when)}: no new weights, held at ${fmtShort(r.held.when)}`,
        };
      }).filter(Boolean);
    },
    hasLane() { return this.brackets().length > 0 || this.targetMarks().length > 0; },
    // Each applied change to the targets in force inside the shown span, with
    // who signed it: a rule through the bands and its line in the lane.
    targetMarks() {
      return this.targetChanges.map((c, i) => {
        const left = this.leftOf(c.date);
        if (left == null) return null;
        const signer = signerLabel(c.signer);
        return { key: `t-${c.date}-${i}`, left, signer, short: fmtShort(c.date), label: `Targets ${c.from ? "changed" : "set"} ${fmtDay(c.date)}, signed by ${signer}` };
      }).filter(Boolean);
    },

    // ── the biggest moves ───────────────────────────────────────────────
    // The sessions where the swarm recommendation moved most, within the timeframe:
    // the share of the portfolio that would trade to go from the session
    // before to this one (half the sum of the sleeve-by-sleeve differences).
    markIdx() {
      const s = this.shown();
      const span = s.length > 1 ? (stamp(s[s.length - 1].when) - stamp(s[0].when)) / 86_400_000 : 0;
      const apart = Math.max(MARK_APART, this.marksW > 0 ? MARK_PX / this.marksW : 0);
      return biggestMoves(this.pts, MOVE_COUNT, this.fromIdx(), Math.max(1, span * apart));
    },
    marks() {
      const from = this.fromIdx();
      const xs = this.xs();
      return this.markIdx().map((i) => ({
        i,
        left: xs[i - from] / 10,
        on: this.openId != null && this.pts[i]?.id === this.openId,
        label: fmtDay(this.pts[i].when),
        short: fmtShort(this.pts[i].when),
      }));
    },
    // A mark opens its session under its row in All sessions, paging the
    // table on to it and bringing it into view; the same mark closes it.
    pick(/** @type {number} */ i) { const row = this.pts[i]; if (row) this.openRow(row, true); },
    /** @param {any} row @param {boolean} [reveal] */
    openRow(row, reveal = false) {
      if (this.openId === row.id) { this.openId = null; return; }
      this.openId = row.id;
      const at = this.published().indexOf(row);
      if (at >= this.tableShown) this.tableShown = Math.ceil((at + 1) / TABLE_STEP) * TABLE_STEP;
      if (!reveal) return;
      /** @type {any} */ (this).$nextTick(() => {
        const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        document.getElementById(`sess-${row.id}`)?.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "nearest" });
      });
    },
    /** @param {MouseEvent} ev @param {any} row */
    rowClick(ev, row) {
      if (/** @type {HTMLElement} */ (ev.target).closest("a, button")) return;
      this.openRow(row);
    },
    closeMove() { this.openId = null; },
    /** @param {number} dir */
    stepMove(dir) {
      const marks = this.markIdx();
      if (!marks.length) return;
      const at = marks.findIndex((i) => this.pts[i]?.id === this.openId);
      const next = at < 0 ? (dir > 0 ? 0 : marks.length - 1) : Math.max(0, Math.min(marks.length - 1, at + dir));
      const row = this.pts[marks[next]];
      if (row && row.id !== this.openId) this.openRow(row, true);
    },
    /** @param {KeyboardEvent} ev */
    plotKey(ev) {
      if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
        ev.preventDefault();
        this.stepMove(ev.key === "ArrowLeft" ? -1 : 1);
      } else if (ev.key === "Home" || ev.key === "End") {
        ev.preventDefault();
        const m = this.markIdx();
        const row = m.length ? this.pts[ev.key === "Home" ? m[0] : m[m.length - 1]] : null;
        if (row && row.id !== this.openId) this.openRow(row, true);
      } else if (ev.key === "Escape") {
        this.closeMove();
      }
    },
    // The analysts who filed of the seats active in the session, and that
    // share: "6/9", "67%". Dots by stance stop reading past a dozen.
    /** @param {any} row @param {any[]} [takes] */
    participation(row, takes) {
      const n = this.viewCount(row, takes);
      const seats = analystSeats(this.rec(row), this.roster);
      if (seats == null || seats <= 0) return { text: String(n), share: "" };
      return { text: `${n}/${Math.max(seats, n)}`, share: `${Math.round((n / seats) * 100)}%` };
    },
    // ── every session ───────────────────────────────────────────────────
    published() { return this.rows.filter((r) => r.state === "published"); },
    tableRows() {
      const rows = this.published().slice(0, this.tableShown);
      this.loadBriefRegimes(rows);
      return rows;
    },
    // Each session's regime as its brief handed it (David, 11 Dec 2026: the
    // briefing's reading on every page), read once per session on screen;
    // the session's record until then, or when it has no brief.
    /** @type {Record<string, any>} */
    briefRegimes: {},
    /** @type {Set<string>} */
    briefAsked: new Set(),
    /** @param {any[]} rows */
    loadBriefRegimes(rows) {
      for (const r of rows) {
        const id = r?.id;
        if (!id || this.briefAsked.has(id) || !/^[0-9a-f]{8}-/i.test(String(id))) continue;
        this.briefAsked.add(id);
        api.get(ROUTES.swarm.brief, { session: id }).then((b) => {
          const reg = (b?.body || b)?.regime;
          if (reg && (reg.regime || reg.composite != null)) this.briefRegimes = { ...this.briefRegimes, [id]: reg };
        }).catch(() => {});
      }
    },
    /** @param {any} r */
    regimeOfRow(r) { return (r?.id && this.briefRegimes[r.id]) || r?.regimeSummary || null; },
    // A column per sleeve the rows on screen weigh, so a closed sleeve keeps
    // its column while its sessions show.
    tableCols() {
      const keys = bucketKeys(this.tableRows().map((r) => r.w));
      const cols = keys.length ? keys : this.targetOrder;
      return cols.map((key) => ({ key, label: bucketLabel(key), hue: bucketHue(key) }));
    },
    // The session before this one that set weights: what its move is against.
    /** @param {any} row */
    prevWeights(row) {
      const i = this.pts.indexOf(row);
      return i > 0 ? this.pts[i - 1] : null;
    },
    // The sleeve that moved most since the session before, from the printed
    // tenths, so the download agrees with the Change its opened row prints
    // (rowDetail). The weight columns stay at served precision.
    /** @param {any} row */
    largest(row) {
      if (!row.w) return null;
      const prev = this.prevWeights(row);
      const m = prev ? largestMove(prev.w, row.w) : null;
      return m ? { label: bucketLabel(m.key), d: tenth(m.d) } : null;
    },
    /** @param {any} row */
    rowState(row) {
      if (row.w) return "";
      return this.isHeld(row, []) ? "Held: too few views" : "No weights published";
    },
    /** @param {any} row */
    rowTimeIfTwice(row) {
      const same = this.rows.filter((r) => r.date === row.date && r.state === "published").length > 1;
      return same ? this.rowTime(row) : "";
    },
    tableStatus() {
      const total = this.published().length;
      return `1–${Math.min(this.tableShown, total)} of ${total}`;
    },
    showEarlier() { this.tableShown += TABLE_STEP; },
    buildCsv() {
      const rows = this.published();
      if (!rows.length) return "";
      const keys = bucketKeys(rows.map((r) => r.wServed));
      const q = (/** @type {unknown} */ v) => {
        const s = String(v ?? "");
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const head = ["Session date", "Session id", "Signed views", "Stances", ...keys.map((k) => `${bucketLabel(k)} (%)`), "Largest change", "Largest change (percentage points)", "Judge advised"];
      const lines = rows.map((r) => {
        const l = this.largest(r);
        return [
          dayOf(r.when), r.id, this.viewCount(r), this.dotsText(this.stanceDots(r)),
          ...keys.map((k) => (r.wServed && k in r.wServed ? r.wServed[k].toFixed(2) : "")),
          l ? l.label : "", l ? l.d.toFixed(1) : "", this.advice(r)?.label || "",
        ].map(q).join(",");
      });
      return `data:text/csv;charset=utf-8,${encodeURIComponent([head.map(q).join(","), ...lines].join("\n"))}`;
    },
  }));
}
