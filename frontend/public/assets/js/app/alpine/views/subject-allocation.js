// /swarm/subjects/robotmoney-allocation: the model portfolio as the swarm
// reviews it (RM-224, board SubjectModelFinal, approved 30 Nov 2026). The
// page is about the swarm: the latest session with each analyst's signed
// weights and the judge's concerns as recorded, the swarm average session by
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
import { api, ROUTES, path } from "../../lib/api.js";
import { helpers, camelSession, camelTake, loadArchiveSession, takeHref } from "../static-views.js";
import { sessionSummary, bucketHue, bucketLabel, bucketRank, isRetiredBucket, BUCKET_ORDER } from "../../lib/session-summary.js";
import { sessionTakes } from "../../lib/session-takes.js";
import { stanceColor } from "../../lib/stance.js";
import { adviceCall, analystAbsent, analystSeats, isJudge, judgeHref, judgeName, loadRoster } from "../../lib/judgements.js";
import { shareChartSvg, shareChartXs, nearestReading } from "../../lib/share-chart.js";
import { RANGES, rangeAdds, rangeStart } from "../../lib/timeframe.js";
import { changeClass, changeLabel, fmtPctTrim } from "../../lib/weight-change.js";
import { timeLeft } from "../../lib/relative-time.js";
import { weightMap, bucketKeys, biggestMoves, sleeveMoves, largestMove, widestSpread, weightlessRuns } from "../../lib/swarm-average.js";
import { REGIME_RISK_ON } from "../../lib/model-portfolio.js";
import { barLabel, segClass, segLabel } from "../../lib/mix-bars.js";

const SUBJECT_ID = "robotmoney-allocation";
// The list's own ceiling per page; a runaway cursor stops here.
const PAGE_LIMIT = "100";
const MAX_PAGES = 30;
// How many of the biggest moves the history marks, per timeframe.
const MOVE_COUNT = 6;
// Two marks sit at least this share of the shown span apart, and never
// closer than MARK_PX on screen (a mark is 28px wide), so a phone's narrow
// plot does not stack them.
const MARK_APART = 0.03;
const MARK_PX = 36;
/** @type {ResizeObserver | null} */
let marksRO = null;
// A run of weightless sessions shorter than this is not bracketed.
const RUN_MIN = 3;
// Rows the sessions table shows at first, and adds per "Show earlier".
const TABLE_STEP = 12;
// A session publishes no swarm average below this many signed views; the
// judge's record names the figure when it has one (min_takes).
const MIN_VIEWS = 3;
// Bullish first, as the record pages order a stance tally in a row.
const STANCES = ["bullish", "constructive", "neutral", "cautious", "bearish"];
const NUM_WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];

/** @param {number} n */
const words = (n) => NUM_WORDS[n] ?? String(n);
// A stance's place bullish to bearish; one this page does not know goes last.
/** @param {string} s */
const stanceRank = (s) => (STANCES.includes(s) ? STANCES.indexOf(s) : STANCES.length);
// "a", "a and b", "a, b and c".
/** @param {string[]} xs */
const listJoin = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}` : xs.join(""));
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

const STANCE_TIP = "the analyst's own call on the model portfolio, one of five from bearish to bullish.";
const ADVICE_TIP = {
  hold: "The judge advises keeping the targets in force. The swarm average stays on the record as advice.",
  update: "The judge advises adopting this swarm average as the targets. They move only once it is applied.",
};

/** A sessions-list or detail row as the page reads it. @param {any} raw */
function rowOf(raw) {
  const s = camelSession(raw);
  const rec = s?.swarmRecommendation || null;
  return {
    ...s,
    takeCount: Number.isFinite(raw?.takeCount) ? raw.takeCount : null,
    w: rec?.type === "bucket_weights" ? weightMap(rec.weights) : null,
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
    tableShown: TABLE_STEP,
    csvUrl: "",
    // The marks lane's width on screen, in px (0 until measured).
    marksW: 0,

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
    // Try again, after a read that failed.
    async retry() {
      this.loading = true;
      await this.load();
    },
    async load() {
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
    },

    // ── shared formatting ───────────────────────────────────────────────
    fmtDay, fmtShort, fmtInstant, pct1, changeClass, barLabel, segClass, segLabel,
    /** @param {number} d */
    changeText(d) { return changeLabel(tenth(d)); },
    pctTrim(/** @type {number} */ v) { return fmtPctTrim(v); },
    bucketLabel(/** @type {string} */ k) { return bucketLabel(k); },
    bucketHue(/** @type {string} */ k) { return bucketHue(k); },
    stanceColor(/** @type {string} */ s) { return stanceColor(s); },
    stanceTip(/** @type {string} */ s) { return `${cap(String(s || "neutral"))}: ${STANCE_TIP}`; },
    adviceTip(/** @type {any} */ call) { return call ? ADVICE_TIP[call.key] || "" : ""; },
    regimeName(/** @type {string} */ r) { return r ? cap(this.regimeLabel(r)) : ""; },
    takeHref(/** @type {any} */ t) { return takeHref(t); },
    // "View Athena's signed view, session of 29 Nov 2026": each View link
    // names whose view and which session.
    viewLabel(/** @type {any} */ t, /** @type {any} */ row) {
      return `View ${t?.memberName || t?.memberHandle || "the analyst"}'s signed view, session of ${fmtDay(row?.when)}`;
    },
    memberHref(/** @type {any} */ t) {
      const ref = t?.memberHandle || t?.memberId || t?.handle || t?.id;
      return ref ? `/swarm/members/${encodeURIComponent(ref)}` : "";
    },
    // "50 / 7 / 29 / 14", in the order the targets are published.
    targetsLine() { return this.targetOrder.map((k) => fmtPctTrim(this.targets?.[k]).replace(/%$/, "")).join(" / "); },
    // "four", from the targets in force.
    sleeveCount() { return this.targetOrder.length ? words(this.targetOrder.length) : ""; },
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
      return (Array.isArray(c) ? c : []).map((x) => String(x ?? "").trim()).filter(Boolean);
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
    // "6 of 9": out of the seats a view could fill, judges left out.
    /** @param {any} row @param {any[]} [takes] */
    viewsText(row, takes) {
      const n = this.viewCount(row, takes);
      const seats = analystSeats(this.rec(row), this.roster);
      return seats != null ? `${n} of ${seats}` : String(n);
    },
    // The seats a view could fill, for a session with no record of them yet:
    // the roster's analysts.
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
    // Signatures: how many of the views check out against their member's key.
    /** @param {any[]} takes */
    verifyFacts(takes) {
      if (!takes.length) return null;
      const archived = takes.filter((t) => t.archival).length;
      if (archived === takes.length) return { state: "archived", label: "archived", tip: this.verifyTip(false, true), ok: false, archival: true };
      const ok = takes.filter((t) => t.verified === true).length;
      const all = ok === takes.length;
      return {
        state: all ? "verified" : "unverified",
        label: `${ok} of ${takes.length} verified`,
        tip: this.verifyTip(all, false),
        ok: all,
        archival: false,
      };
    },
    // The lean of the room, as the swarm view's one word.
    /** @param {any} row @param {any[]} takes */
    swarmLean(row, takes) {
      const l = this.lean({ ...row, takeRows: takes });
      return l ? cap(l.label) : "";
    },
    // The swarm average's share in risk-on assets (everything but the risk-off
    // sleeve), against the share the regime it was briefed with sets.
    /** @param {any} row */
    riskOnLine(row) {
      if (!row?.w) return "";
      const off = row.w[BUCKET_ORDER[0]];
      const total = Object.values(row.w).reduce((/** @type {number} */ t, /** @type {any} */ v) => t + (Number(v) || 0), 0);
      if (off == null || !total) return "";
      const lead = `The swarm average holds ${pct1(total - off)} in risk-on assets`;
      const k = row.regimeSummary?.regime;
      const sets = k ? REGIME_RISK_ON[/** @type {keyof typeof REGIME_RISK_ON} */ (k)] : undefined;
      return sets == null ? `${lead}.` : `${lead}; the regime it was briefed with, ${this.regimeName(k)}, sets ${sets}%.`;
    },
    // Where the signed views spread widest, in one sentence.
    /** @param {any} row @param {any[]} takes */
    disagreement(row, takes) {
      const views = takes.map((t) => weightMap(t.weights)).filter(Boolean);
      if (views.length < 2) return "";
      const s = widestSpread(views, this.targetsFor(row));
      if (!s) return "The views agree within a percentage point on every sleeve.";
      const label = bucketLabel(s.key);
      const runs = `the ${words(s.n)} views run from ${fmtPctTrim(s.min)} to ${fmtPctTrim(s.max)}`;
      const against = s.target == null ? "" : `, against a target of ${fmtPctTrim(s.target)}`;
      const lead = s.side === "both" ? `Whether to cut or add to ${label}`
        : s.side === "below" ? `How far to cut ${label}`
          : s.side === "above" ? `How far to add to ${label}`
            : `How much to hold in ${label}`;
      return `${lead}: ${runs}${against}.`;
    },
    // The seated analysts who filed nothing, by name, each linked.
    /** @param {any} row */
    absentees(row) {
      return analystAbsent(this.rec(row), this.roster).map((id) => {
        const m = this.roster.find((x) => x?.id === id || x?.handle === id);
        return { id, name: m?.name || "", href: `/swarm/members/${encodeURIComponent(m?.handle || id)}` };
      }).filter((a) => a.name);
    },
    // Analysts yet to file in a session still collecting.
    stillToFile() {
      const filed = new Set(this.liveTakes.flatMap((t) => [t.memberId, t.memberHandle]).filter(Boolean));
      return this.roster
        .filter((m) => !isJudge(m) && (m.status ?? "active") === "active" && !filed.has(m.id) && !filed.has(m.handle))
        .map((m) => ({ id: m.id, name: m.name || m.handle || m.id, href: `/swarm/members/${encodeURIComponent(m.handle || m.id)}` }));
    },
    // A session held for too few views: published, and no swarm average.
    /** @param {any} row @param {any[]} takes */
    isHeld(row, takes) {
      if (!row || row.w) return false;
      return this.viewCount(row, takes) < this.minViews(row);
    },
    /** @param {any} row */
    minViews(row) {
      const m = Number(this.rec(row)?.release_safety?.min_takes);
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
    // Its weights: the swarm average once published; while collecting, the
    // mean of the views filed so far (a sleeve a view leaves out counts 0).
    leadW() {
      if (!this.liveRow) return this.latestRow?.w || null;
      const views = this.liveTakes.map((t) => weightMap(t.weights)).filter(Boolean);
      if (!views.length) return null;
      const keys = bucketKeys(views);
      return Object.fromEntries(keys.map((k) => [k, views.reduce((sum, w) => sum + (w[k] ?? 0), 0) / views.length]));
    },
    /** @param {string} key */
    leadWeight(key) { const w = this.leadW(); return w && key in w ? pct1(w[key]) : NONE; },
    leadLegend() {
      const w = this.leadW();
      if (!w) return [];
      return bucketKeys([w]).map((k) => ({ key: k, label: bucketLabel(k), hue: bucketHue(k), pct: pct1(w[k]) }));
    },
    leadRingSvg() {
      const w = this.leadW();
      return w ? sessionSummary.ringSvg(bucketKeys([w]).map((k) => ({ key: k, label: bucketLabel(k), pct: w[k], colour: bucketHue(k) }))) : sessionSummary.ringSvg([]);
    },
    leadRingLabel() {
      const w = this.leadW();
      const what = this.liveRow ? "Average of the signed views so far" : "Swarm average";
      return w ? `${what}: ${bucketKeys([w]).map((k) => `${bucketLabel(k)} ${pct1(w[k])}`).join(", ")}` : `${what}: none yet`;
    },
    leadRingValue() {
      if (this.liveRow) { const n = this.liveTakes.length, seats = this.analystSeatsNow(); return seats ? `${n} of ${seats}` : String(n); }
      return this.latestRow ? fmtShort(this.latestRow.when) : "";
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
      const left = this.targetsAsOf ? this.leftOf(this.targetsAsOf) : null;
      const overlay = left == null ? ""
        : `<line x1="${(left * 10).toFixed(1)}" x2="${(left * 10).toFixed(1)}" y1="0" y2="100" stroke="#f2f4f9" stroke-opacity="0.7" stroke-width="1" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>`;
      return shareChartSvg({ xs: sx, series, overlay });
    },
    chartLabel() {
      const s = this.shown();
      if (s.length < 2) return "";
      const last = s[s.length - 1];
      const mix = this.bands().map((b) => `${b.label} ${pct1(last.w[b.key] ?? 0)}`).join(", ");
      return `Each sleeve's weight in the swarm average, session by session, stacked to 100%, ${fmtDay(s[0].when)} to ${fmtDay(last.when)}. Latest session: ${mix}. Use the arrow keys to step through the sessions where it moved most.`;
    },
    xTicks() {
      const s = this.shown();
      if (s.length < 2) return [];
      const first = s[0].when;
      const last = s[s.length - 1].when;
      const ticks = [{ key: "first", left: 0, label: fmtShort(first), cls: "is-first" }];
      const end = new Date(stamp(last));
      let d = new Date(stamp(first));
      d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
      while (d < end) {
        const left = this.leftOf(d.toISOString().slice(0, 10));
        if (left != null && left > 7 && left < 93) {
          ticks.push({ key: d.toISOString(), left, label: MONTHS[d.getUTCMonth()], cls: "is-mid" });
        }
        d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
      }
      ticks.push({ key: "last", left: 100, label: fmtShort(last), cls: "is-last" });
      return ticks;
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
      };
    },
    // The one change in the targets on record, where it falls on the plot:
    // the sleeves it swapped, read off the sessions either side of it, and
    // the targets it set.
    flag() {
      if (!this.targetsAsOf || !this.targets) return null;
      const left = this.leftOf(this.targetsAsOf);
      if (left == null) return null;
      const before = [...this.pts].reverse().find((p) => dayOf(p.when) < this.targetsAsOf);
      const after = this.pts.find((p) => dayOf(p.when) >= this.targetsAsOf);
      let swap = "";
      if (before && after) {
        const gone = Object.keys(before.w).filter((k) => !(k in after.w));
        const added = Object.keys(after.w).filter((k) => !(k in before.w));
        if (gone.length === 1 && added.length === 1) swap = `${bucketLabel(added[0])} replaces ${bucketLabel(gone[0])}; `;
      }
      return { left, flip: left < 50, text: `${fmtShort(this.targetsAsOf)}: ${swap}targets ${this.targetsLine()} in force` };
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
    hasLane() { return !!this.flag() || this.brackets().length > 0; },

    // ── the biggest moves ───────────────────────────────────────────────
    // The sessions where the swarm average moved most, within the timeframe:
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
    // A session as it opens under its row: the session before and this one
    // as the same bar twice, each sleeve's change, its regime and its view.
    /** @param {any} p */
    rowDetail(p) {
      const i = this.pts.indexOf(p);
      const prev = i > 0 ? this.pts[i - 1] : null;
      const base = { regime: this.regimeLine(p), view: this.viewLine(p), href: this.sessionHref(p), label: `Session of ${fmtShort(p.when)}` };
      if (!p.w) return { ...base, bars: [], rows: [], prevHref: null, prevLabel: "" };
      const keys = bucketKeys(prev ? [prev.w, p.w] : [p.w]);
      /** @param {Record<string, number>} w */
      const bar = (w) => keys.filter((k) => (w[k] ?? 0) > 0).map((k) => ({ key: k, label: bucketLabel(k), hue: bucketHue(k), pct: tenth(w[k]) }));
      if (!prev) return { ...base, bars: [{ k: fmtShort(p.when), rows: bar(p.w) }], rows: [], prevHref: null, prevLabel: "" };
      const moved = new Map(sleeveMoves(prev.w, p.w).map((m) => [m.key, m]));
      return {
        ...base,
        bars: [{ k: fmtShort(prev.when), rows: bar(prev.w) }, { k: fmtShort(p.when), rows: bar(p.w) }],
        rows: keys.map((k) => ({ key: k, label: bucketLabel(k), hue: bucketHue(k), d: tenth(moved.get(k)?.d ?? 0) })),
        prevHref: this.sessionHref(prev),
        prevLabel: `Session before, ${fmtShort(prev.when)}`,
      };
    },
    // "Neutral. Macro risk-off; on-chain and equity factor neutral."
    /** @param {any} p */
    regimeLine(p) {
      const rs = p?.regimeSummary;
      if (!rs?.regime) return "No regime reading recorded.";
      const panels = [["Macro", rs.macroRegime], ["on-chain", rs.onchainRegime], ["equity factor", rs.factorRegime]].filter(([, v]) => v);
      /** @type {Array<{ names: string[], v: string }>} */
      const groups = [];
      for (const [name, v] of panels) {
        const g = groups.find((x) => x.v === v);
        if (g) g.names.push(String(name)); else groups.push({ names: [String(name)], v: String(v) });
      }
      // "Macro: risk-off; on-chain and equity factor: neutral."
      const parts = groups.map((g) => `${listJoin(g.names)}: ${this.regimeLabel(g.v)}`);
      const tail = parts.length ? ` ${cap(parts.join("; "))}.` : "";
      return `${this.regimeName(rs.regime)}.${tail}`;
    },
    // "6 of 9 analysts filed: all cautious. The judge advised Hold."
    /** @param {any} p */
    viewLine(p) {
      const dots = this.stanceDots(p);
      const n = this.viewCount(p);
      const seats = analystSeats(this.rec(p), this.roster);
      const who = seats != null ? `${n} of ${seats} analysts filed` : `${n} ${n === 1 ? "analyst" : "analysts"} filed`;
      const counts = /** @type {Record<string, number>} */ ({});
      for (const s of dots) counts[s] = (counts[s] || 0) + 1;
      const kinds = Object.entries(counts);
      const lean = kinds.length === 1 && dots.length === n ? `all ${kinds[0][0]}` : listJoin(kinds.map(([s, k]) => `${k} ${s}`));
      const call = this.advice(p);
      const judged = call ? ` The judge advised ${call.label}.` : " No judgement recorded.";
      return `${who}${lean ? `: ${lean}` : ""}.${judged}`;
    },

    // ── every session ───────────────────────────────────────────────────
    published() { return this.rows.filter((r) => r.state === "published"); },
    tableRows() { return this.published().slice(0, this.tableShown); },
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
      const keys = bucketKeys(rows.map((r) => r.w));
      const q = (/** @type {unknown} */ v) => {
        const s = String(v ?? "");
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const head = ["Session date", "Session id", "Signed views", "Stances", ...keys.map((k) => `${bucketLabel(k)} (%)`), "Largest change", "Largest change (percentage points)", "Judge advised"];
      const lines = rows.map((r) => {
        const l = this.largest(r);
        return [
          dayOf(r.when), r.id, this.viewCount(r), this.dotsText(this.stanceDots(r)),
          ...keys.map((k) => (r.w && k in r.w ? r.w[k].toFixed(2) : "")),
          l ? l.label : "", l ? l.d.toFixed(1) : "", this.advice(r)?.label || "",
        ].map(q).join(",");
      });
      return `data:text/csv;charset=utf-8,${encodeURIComponent([head.map(q).join(","), ...lines].join("\n"))}`;
    },
  }));
}
