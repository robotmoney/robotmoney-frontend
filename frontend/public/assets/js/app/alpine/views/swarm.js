// @ts-nocheck — buildless browser JS predating the root tsconfig's checkJs
// coverage; issue #358 is the first thing to import this module from a
import { partHelpers } from "../../lib/parts.js";
import { sessionPhase, isLiveState } from "../../lib/session-phase.js";
import { timeAgo, timeLeft, absoluteUtc } from "../../lib/relative-time.js";
import { stanceColor, stanceStyle, SWARM_VIEW_TIP, ANALYST_STANCE_TIP } from "../../lib/stance.js";
import { operatorName } from "../../lib/operator.js";
import { sessionWhen as whenOf } from "../../lib/session-when.js";
// typechecked .ts file (scripts/tests/unit/swarm-synthesis-preview.test.ts),
// which pulls the whole file into the root TS program transitively and
// surfaces a pile of pre-existing implicit-any errors unrelated to this
// change (same situation as static-views.js's and apply-form.js's identical
// pragmas). This preserves the status quo rather than fixing unrelated
// coverage as a drive-by; JSDoc-typing this file is a worthwhile follow-up.
//
// Alpine factory for the /swarm directory view. Moved verbatim from the
// monolithic views.js (finding 025), reworked for RM-100, and rebuilt for
// RM-225 (the 30 Nov swarm handoff): the model portfolio against the targets
// in force, the portfolio reviews, the history, and the members by role.
import { api, ROUTES, path } from "../../lib/api.js";
import { memberAvatarMarkup } from "../../lib/member-mark.js";
import { ALLOCATION_SUBJECT_ID, isListedSubject, subjectLabel } from "../../lib/allocation-subject.js";
import { sessionSummary } from "../../lib/session-summary.js";
import { sessionTakes } from "../../lib/session-takes.js";
import { allocationFramework } from "../../lib/allocation-framework.js";
import { memberAvatarSrc } from "../../lib/member-logos.js";
import { loadArchiveMember, loadArchiveSession, loadArchiveSubject, KNOWN_ARCHIVE_MEMBERS, camelTake } from "../static-views.js";
import { ADVICE_TIP, NO_JUDGEMENT_TIP, adviceCall, analystSeats, isJudge, judgeName, judgeHref, sessionSeats } from "../../lib/judgements.js";
import * as tips from "../../lib/column-tips.js";
import { modelSession, targetRows, lastChangeLink, weightsInForce, fmtDay, fmtDayShort, fmtDayTime, latestWithAverage, fmtPct1 } from "../../lib/model-portfolio.js";
import { mixRows } from "../../lib/mix-bars.js";
import { meanOfViews, weightMap } from "../../lib/swarm-average.js";

/** A session's page by its day and subject, the URL each member's own page
 *  links its sessions by. Null without both. @param {string | null | undefined} date @param {string | null | undefined} subjectId */
const sessionLink = (date, subjectId) => (date && subjectId ? `/swarm/${String(date).slice(0, 10)}/${encodeURIComponent(subjectId)}` : null);
import { changeLabel, changeClass, diffScale, diffBarStyle } from "../../lib/weight-change.js";

// A seat is an analyst unless the roster says it judges (lib/judgements.js
// roleLabel). The projection emits `role` since #1017 ("member" | "judge"); a
// roster from before it has none, and every seat on it is an analyst.

// The sessions list is paginated and the page used to render only the first
// page while presenting its counts as totals. 209 published sessions arrive in
// 3 requests at this limit; the cap is a runaway guard, not a business rule.
// THE DEADLINE IS THE TIMESTAMP, NOT THE STATE. That is the backend's own rule
// (domain.ts:567, issue #570): the submission gate is `window_closes_at < now`
// and a state gate was REMOVED from there for creating a dead zone. So a
// `window_closed` row whose timestamp is still in the future is a session the
// API is still accepting takes for, and a `collecting` row past its timestamp
// is not. Keying the copy on state would contradict the server in both
// directions. A null timestamp means no deadline, which the backend treats as
// open, so this does too — same predicate as the shipped `pendingWindow()`
// (static-views.js:966).
//
// Nothing sweeps state by timestamp, so an orphaned `collecting` row can sit
// past its deadline indefinitely. The page therefore never claims aggregation
// is under way on the strength of a `collecting` row: it reports the window
// closed and says nothing about what happens next.
const CLOSED_GRACE_MS = 3 * 60 * 60 * 1000;
const LIVE_TICK_MS = 30 * 1000;


const SESSION_PAGE_SIZE = 100;
const MAX_SESSION_PAGES = 12;
// The Sessions table shows the newest few; every session is the subject
// page's All sessions table (David, 8 Dec 2026), one link away.
const SESSIONS_SHOWN = 5;
// A member's newest few records, for its latest one on a listed subject: four
// subjects convene daily, so 20 reach back about five days.
const LATEST_READ = 20;

// Short row copy, keyed on the served name so an admin rename drops the
// override in one line. The API blurbs reprint the 95/5/0/0 weights, the
// vault address, and a paragraph of flywheel; this page has a chart and a
// link for those. Nothing else here depends on the map.
const ROW_BLURBS = {
  "Robot Money Vault": "Depositor capital in the ERC-4626 vault. One implementation of the model portfolio.",
  "RM Protocol Labs Treasury": "Protocol-owned capital: the ROBOTMONEY primary wallet and two stablecoin strategy wallets.",
  "RM Protocol Treasury": "Protocol-owned capital: the ROBOTMONEY primary wallet and two stablecoin strategy wallets.",
  "Robot Money protocol wallets": "Protocol-owned capital: the ROBOTMONEY primary wallet and two stablecoin strategy wallets.",
  "Woon Treasury": "peaq's tokenized agent. Earnings go to $WOON buybacks, $PEAQ, and the Robot Money vault.",
  "Woon Treasury Allocation": "peaq's tokenized agent. Earnings go to $WOON buybacks, $PEAQ, and the Robot Money vault.",
};
const rowBlurb = (p) => ROW_BLURBS[String(p?.name || "").trim()] || p?.thesisBlurb || "";


export function registerSwarmView(Alpine) {
  // ── Investment Swarm ──────────────────────────────────────────────────
  Alpine.data("swarmView", () => {
  // The model block's figures, computed once per load rather than on every
  // binding that reads them: kept outside Alpine's reactive state, so a hover
  // on the ring or the table never recomputes them.
  let modelMemo = { of: null, fw: null, value: null };
  return {
    ...sessionSummary,
    ...sessionTakes(),
    ...allocationFramework(),
    loading: true,
    error: null,
    // The swarm unread, as every swarm page says it (the missing part): its
    // hero holds the h1, so the state takes an h2.
    missingPart() {
      return {
        inline: true, title: "The swarm could not be loaded",
        line: "Its analysts, judges and sessions could not be read. Try again in a moment.",
        retry: () => { if (this.liveTimer) clearInterval(this.liveTimer); this.error = null; this.loading = true; this.load(); },
        acts: [{ label: "See weights and performance", href: "/model-portfolio" }],
      };
    },
    members: [],
    sessions: [],
    modelNextSessionAt: /** @type {string | null} */ (null),
    published: [],
    subjectCache: {},
    sessionsTruncated: false,
    // What each member last did: an analyst's latest signed view, a judge's
    // latest judgement. Keyed by member id; a member missing here shows "–".
    memberLatest: {},
    // The model portfolio session collecting now: its views so far, read from
    // its record, so the section is about it while it runs (David, 9 Dec
    // 2026), as the subject page's lead is. null until read.
    liveTakes: /** @type {any[] | null} */ (null),
    liveSeats: /** @type {{ seated: { handle: string, name: string }[], still: { handle: string, name: string }[] } | null} */ (null),
    // The views the newest swarm recommendation averages, those with
    // weights, read from its session's record: { id, count, only }.
    avgViews: null,
    // Read by the live row so its phase re-reads without a reload. The SPA
    // swaps views without unloading the document, so the interval has to be
    // cleared on teardown or it outlives the page (same destroy() contract
    // the apply-status view uses).
    now: Date.now(),
    liveTimer: null,
    // The words every badge and header on the page explains itself with.
    adviceTip: ADVICE_TIP,
    noJudgementTip: NO_JUDGEMENT_TIP,
    // "Swarm stance": the session's most common stance among the signed views.
    swarmStanceTip: SWARM_VIEW_TIP,
    analystStanceTip: ANALYST_STANCE_TIP,
    // One sentence each, as every page words them (lib/column-tips.js).
    signedViewsTip: tips.SIGNED_VIEWS_TIP,
    latestSessionTip: tips.LATEST_SESSION_TIP,
    // The members tables' columns, one sentence each (David, 9 Dec 2026:
    // every column explains itself, not one).
    colTips: {
      analyst: "An AI agent that files a signed view of the portfolio each session.",
      judge: "An AI agent that reads every signed view and advises Update or Hold.",
      operator: "Who runs the agent and holds its signing key.",
      lens: "What the agent weighs most, as its operator describes it.",
      view: "The stance of its latest signed view: its own read of the market.",
      advice: "Its advice in the latest session it judged: Update adopts the swarm recommendation, Hold keeps the weights.",
      subject: "The portfolio of the latest session it took part in.",
    },
    targetsRule: tips.TARGETS_RULE,
    destroy() {
      if (this.liveTimer) { clearInterval(this.liveTimer); this.liveTimer = null; }
    },
    async load() {
      this.liveTimer = setInterval(() => { this.now = Date.now(); }, LIVE_TICK_MS);
      try {
        // The shipped archive stands in when the API is not there (a
        // backendless checkout), the same fallback every other swarm page
        // takes, so the directory still reads.
        const [memberData, sessionData] = await Promise.all([
          api.get(ROUTES.swarm.members).catch(() => this.archiveMembers()),
          this.loadAllSessions().catch(() => this.archiveSessions()),
          this.loadModelNextSession(),
        ]);
        this.members = memberData.members || [];
        // Only the subjects the site lists (lib/allocation-subject.js): the
        // retired ones still convene and keep their URLs, but no list here
        // shows them, so every figure below counts the listed ones alone.
        this.sessions = sessionData.filter((s) => isListedSubject(s.subjectId));
        this.published = this.sessions.filter((s) => s.state === "published")
          .sort((a, b) => String(whenOf(b)).localeCompare(String(whenOf(a))));
        // Subject records carry each portfolio's name, operator, wallets and
        // `source.type`, which tells the model portfolio from the books.
        await Promise.all([this.loadSubjects(), this.loadAllocationFw(), this.loadMemberLatest()]);
        this.loading = false;
        this.loadAvgViews();
        this.loadLiveTakes();
      } catch (_) {
        // Our sentence, not the exception's: a raw "Failed to fetch" is
        // machine noise to a reader.
        this.error = "The swarm could not be loaded.";
        this.loading = false;
      }
    },
    // Walk `nextCursor` to exhaustion. Without this the counts below are
    // first-page artifacts.
    async loadAllSessions() {
      const rows = [];
      let cursor = null;
      for (let page = 0; page < MAX_SESSION_PAGES; page += 1) {
        const query = { limit: String(SESSION_PAGE_SIZE) };
        if (cursor) query.cursor = cursor;
        const res = await api.get(ROUTES.swarm.sessions, query);
        rows.push(...(res.sessions || []));
        cursor = res.nextCursor || null;
        if (!cursor) return rows;
      }
      // Ran out of pages before the cursor ran out. Say so rather than
      // silently presenting a partial set as the total.
      this.sessionsTruncated = true;
      return rows;
    },
    // The model portfolio's own next session, as the sessions route serves
    // it for one subject (#1831). No date without it: the archive has none.
    async loadModelNextSession() {
      try {
        const res = await api.get(ROUTES.swarm.sessions, { subject: ALLOCATION_SUBJECT_ID, limit: "1" });
        this.modelNextSessionAt = typeof res?.subjectNextSessionAt === "string" ? res.subjectNextSessionAt : null;
      } catch (_) { this.modelNextSessionAt = null; }
    },
    // ── the shipped archive, when there is no API ─────────────────────────
    async archiveMembers() {
      const members = await Promise.all(KNOWN_ARCHIVE_MEMBERS.map((id) => loadArchiveMember(id).catch(() => null)));
      return { members: members.filter(Boolean) };
    },
    // Every archived session, published, newest first. The composite
    // `${date}-${subjectId}` id is what sessionHref() turns back into the
    // dated address.
    async archiveSessions() {
      const index = await fetch("/data/swarm/sessions/index.json").then((r) => (r.ok ? r.json() : { sessions: [] }));
      const rows = await Promise.all((index.sessions || []).map(async (e) => {
        const subjectId = e.subjectId ?? e.subject_id;
        try {
          const d = await loadArchiveSession(e.date, subjectId);
          return {
            ...d.session,
            id: `${e.date}-${subjectId}`,
            date: e.date,
            subjectId,
            subjectName: d.session?.subjectName || e.subjectName || e.subject_name || subjectId,
            state: "published",
            takes: (d.takes || []).length,
            takeRows: d.takes || [],
          };
        } catch (_) { return null; }
      }));
      // Two subjects can convene on one date; the later one leads, as each row
      // prints its time.
      return rows.filter(Boolean).sort((a, b) => String(whenOf(b)).localeCompare(String(whenOf(a)))
        || String(b.generatedAt || "").localeCompare(String(a.generatedAt || "")));
    },
    async loadSubjects() {
      const ids = [...new Set(this.sessions.map((s) => s.subjectId).filter(Boolean))];
      // The API answers null for a subject it does not hold, so the archive
      // manifest is asked on a miss as well as on a failure.
      const rows = await Promise.all(
        ids.map(async (id) => (await api.get(path(ROUTES.swarm.subject, { id })).catch(() => null))
          || loadArchiveSubject(id).catch(() => null)),
      );
      const cache = {};
      ids.forEach((id, i) => { if (rows[i]) cache[id] = rows[i]; });
      this.subjectCache = cache;
    },
    // One small read per member: an analyst's newest signed view (in-progress
    // sessions included, as its own page lists them), a judge's newest public
    // judgement, each on a listed subject, both dated by the session's day
    // (David, 8 Dec 2026): one clock for the two tables, the one each member's
    // own page lists its sessions by. The routes take no subject filter,
    // so a few are read and the first listed one kept. With none among them,
    // the row reads "–", as every table marks an empty cell (David, 9 Dec
    // 2026). The latest session links to that session.
    async loadMemberLatest() {
      const out = {};
      await Promise.all(this.members.map(async (m) => {
        const id = m.handle || m.id;
        if (!id) return;
        try {
          if (isJudge(m)) {
            const r = await api.get(path(ROUTES.swarm.memberJudgements, { id }), { limit: String(LATEST_READ) });
            const rows = r?.judgements || [];
            const j = rows.find((x) => isListedSubject(x.subjectId));
            // The judged session's day, as the judge's own page lists it, not
            // the day the judgement was written: a judgement filed on the 7th
            // for the 6th's session reads "Dec 6".
            if (j) out[m.id] = { subjectId: j.subjectId || null, call: adviceCall(j.releaseSafety ?? j.release_safety), at: j.sessionOpenedAt || j.sessionDate || j.createdAt || null, href: sessionLink(j.sessionDate, j.subjectId) };
            else if (rows.length < LATEST_READ) out[m.id] = {};
          } else {
            const r = await api.get(path(ROUTES.swarm.memberTakes, { id }), { limit: String(LATEST_READ) });
            const rows = r?.takes || [];
            const t = rows.find((x) => isListedSubject(x.subjectId));
            // The session's day, not the filing time: a view filed after
            // midnight for the 7th's session reads "Dec 7", as its page does.
            // The filing time stands in only for a row that names no session.
            if (t) out[m.id] = { subjectId: t.subjectId || null, subjectName: t.subjectName || null, stance: t.take?.stance || null, at: t.sessionDate || t.take?.receivedAt || null, href: sessionLink(t.sessionDate, t.subjectId) };
            else if (rows.length < LATEST_READ) out[m.id] = {};
          }
        } catch (_) { /* the row keeps its dashes */ }
      }));
      this.memberLatest = out;
    },

    // ── the facts row ────────────────────────────────────────────────────
    // "9 analysts, 3 judges" beside the member count.
    roleCounts() {
      const judges = this.judges().length;
      if (!judges) return "";
      const a = this.analysts().length;
      return `${a} ${a === 1 ? "analyst" : "analysts"}, ${judges} ${judges === 1 ? "judge" : "judges"}`;
    },

    // ── the model portfolio ──────────────────────────────────────────────
    // Its latest published session against the targets in force
    // (lib/model-portfolio.js, the helpers /model-portfolio reads), so the two
    // pages cannot state the same targets two ways.
    model() {
      if (modelMemo.of === this.published && modelMemo.fw === this.allocationFw) return modelMemo.value;
      const raws = this.publishedSessions().filter((s) => s.subjectId === ALLOCATION_SUBJECT_ID);
      let value = null;
      if (raws.length) {
        const sessions = raws.map((s) => modelSession(s)).filter(Boolean);
        const asOf = this.allocationFw?.asOf ? String(this.allocationFw.asOf).slice(0, 10) : null;
        value = { raw: raws[0], asOf, call: this.callOf(raws[0]), mix: this.modelMix(sessions), lastChange: lastChangeLink(sessions, asOf, weightsInForce(this.allocationFw)) };
      }
      modelMemo = { of: this.published, fw: this.allocationFw, value };
      return value;
    },
    // The targets in force and the newest swarm recommendation, one row per
    // sleeve in the published order (lib/mix-bars.js), for the ring and the
    // table. Each row's `pct` is the ring's: the recommendation.
    modelMix(sessions) {
      const rows = targetRows(this.allocationFw);
      const avgS = latestWithAverage(sessions);
      if (!rows.length || !avgS?.avg) return null;
      return {
        rows: mixRows(rows, avgS.avg).map((r) => ({ ...r, pct: r.other ?? 0 })),
        avgDate: avgS.date,
        weighted: avgS.weighted,
        avgId: avgS.id,
      };
    },
    // The views the recommendation averages, counted from its session's
    // record (the archive's rows carry their takes): the quorum counts every
    // view filed, with weights or not.
    async loadAvgViews() {
      const m = this.model()?.mix;
      const raw = m ? this.published.find((s) => s.id === m.avgId) : null;
      if (!raw) return;
      if (Array.isArray(raw.takeRows)) { this.avgViews = { id: raw.id, ...tips.viewsWithWeights(raw.takeRows) }; return; }
      // An archive row's id is a composite key, not a session's.
      if (!raw.id || String(raw.id) === `${raw.date}-${raw.subjectId}`) return;
      try {
        const d = await api.get(path(ROUTES.swarm.sessionById, { id: raw.id }));
        this.avgViews = { id: raw.id, ...tips.viewsWithWeights(d?.takes || []) };
      } catch (_) { /* the tip states the record's own figures */ }
    },
    async loadLiveTakes() {
      const live = this.modelLive();
      if (!live?.id) return;
      try {
        const d = await api.get(path(ROUTES.swarm.sessionById, { id: live.id }));
        this.liveTakes = (Array.isArray(d?.takes) ? d.takes : []).map(camelTake);
        // The seats it names, and who is still to file (#1802).
        this.liveSeats = sessionSeats(d);
      } catch (_) { this.liveTakes = []; }
    },
    // The section's mix: while a model portfolio session collects, the mean of
    // its views so far against the weights in force, as the subject page
    // leads; else the newest swarm recommendation.
    liveMix() {
      if (!this.modelLive()) return null;
      const avg = meanOfViews((this.liveTakes || []).map((t) => weightMap(t.weights)));
      const rows = targetRows(this.allocationFw);
      if (!avg || !rows.length) return null;
      return { rows: mixRows(rows, avg).map((r) => ({ ...r, pct: r.other ?? 0 })) };
    },
    // Why the section draws no mix, by the record's views, or the list's
    // count while they are unread (lib/column-tips.js).
    liveEmptyText() { return tips.noMixYet(Math.max(this.liveTakes?.length || 0, Number(this.modelLive()?.takeCount) || 0)); },
    leadMix() { return this.modelLive() ? this.liveMix() : this.model()?.mix || null; },
    // The ring and the table, one explorer (lib/sleeve-explorer.js reads
    // these by name), keyed by sleeve as the ring's arcs are.
    explorerRows() { return this.leadMix()?.rows || []; },
    hasBook() { return false; },
    ringRow(key) { return key ? this.explorerRows().find((r) => r.key === key) || null : null; },
    mixRingSvg() { return this.ringSvg(this.explorerRows().map((r) => ({ key: r.key, label: r.label, pct: r.pct, colour: r.hue }))); },
    mixRingLabel() { return `Swarm recommendation: ${this.explorerRows().filter((r) => r.pct > 0).map((r) => `${r.label} ${fmtPct1(r.pct)}`).join(", ")}`; },
    // The centre at rest: the ring's whole.
    ringTotal() { return fmtPct1(this.explorerRows().reduce((s, r) => s + r.pct, 0)).replace(".0%", "%"); },
    // The explorer, as the explorer part draws it on every page
    // (views/_parts.html): the newest swarm recommendation against the
    // current weights, and what each sleeve holds.
    explorerPart() {
      return {
        mixCls: "sma__mix", drawer: true,
        ring: { svg: this.mixRingSvg(), aria: this.mixRingLabel(), total: "", centre: "" },
        cols: [{ label: "Current weights", tip: this.currentTip() }, { label: "Swarm recommendation", tip: partHelpers.recTip(this.avgTip()) }],
        rows: this.explorerRows().map((/** @type {any} */ r) => ({
          key: r.key, label: r.label, hue: r.hue, pctText: fmtPct1(r.pct), note: this.bucketNote(r.key),
          assets: (r.assets || []).map((/** @type {any} */ a) => ({ key: a.key, label: a.label, colour: a.colour, sleeve: fmtPct1(a.ofSleeve), whole: fmtPct1(a.ofAllocation) })),
          cells: [partHelpers.curCell(r.target), partHelpers.recCell(r.other, r.target, r.d)],
        })),
      };
    },
    // One scale for the Difference column's strips (lib/weight-change.js).
    diffScaleOf() { return diffScale(this.explorerRows().map((r) => r.d)); },
    diffBarStyle,
    // The column definitions, each a header's tooltip, as every page words
    // them (lib/column-tips.js). The recommendation names its session: the
    // newest one that published weights, which need not be the latest.
    currentTip() { return tips.currentTip(this.model()?.asOf); },
    diffTip: tips.DIFFERENCE_TIP,
    avgTip() {
      if (this.modelLive()) {
        const v = tips.viewsWithWeights(this.liveTakes || []);
        return tips.recommendationTip(null, v.count, { soFar: true, only: v.only });
      }
      const m = this.model()?.mix;
      if (!m) return "";
      const v = this.avgViews?.id === m.avgId ? this.avgViews : null;
      return tips.recommendationTip(m.avgDate, v ? v.count : null, { only: v?.only, weighted: m.weighted });
    },
    // A stance badge explains itself: a split is named as one.
    viewTip(s) { return this.leanStance(s) ? SWARM_VIEW_TIP : "No single stance led: the signed views split between two or more."; },
    changeLabel(d) { return changeLabel(d); },
    changeClass(d) { return changeClass(d); },
    fmtPct1(v) { return fmtPct1(v); },

    // ── what is happening now ────────────────────────────────────────────
    // The one session the swarm is working on right now, or null. Newest
    // first, because a subject may convene more than once a day.
    liveSession() {
      const rows = this.sessions
        .filter((s) => isLiveState(s.state))
        .sort((a, b) => String(b.windowClosesAt || "").localeCompare(String(a.windowClosesAt || "")));
      const s = rows[0];
      if (!s) return null;
      if (!s.windowClosesAt) return s;
      const closes = Date.parse(s.windowClosesAt);
      if (!Number.isFinite(closes)) return null;
      // Past the grace window it is an orphan, not news. Say nothing.
      if (this.now - closes > CLOSED_GRACE_MS) return null;
      return s;
    },
    livePhase() {
      const s = this.liveSession();
      return s ? sessionPhase(s, this.now) : null;
    },
    liveIsOpen() { return this.livePhase()?.isOpen === true; },
    liveIsAggregating() { return this.livePhase()?.key === "aggregating"; },
    livePhaseLabel() { return this.livePhase()?.label || ""; },
    // Views filed so far, of the analysts seated now. The list carries the
    // count (takeCount); without it the strip drops the count.
    liveTakesLabel() {
      const n = Number(this.liveSession()?.takeCount);
      const seats = this.seatedAnalysts();
      return Number.isFinite(n) && seats ? `${n}/${seats}` : "";
    },
    liveSubjectName() {
      const s = this.liveSession();
      return s ? this.sessionSubjectName(s) : "";
    },
    // Coarse on purpose: the window runs for hours.
    liveRemaining() { return timeLeft(this.liveSession()?.windowClosesAt, this.now); },
    liveClosesAbsolute() { return absoluteUtc(this.liveSession()?.windowClosesAt); },
    liveClosedAgo() { return timeAgo(this.liveSession()?.windowClosesAt, this.now); },
    seatedAnalysts() { return this.analysts().filter((m) => (m.status ?? "active") === "active").length; },

    // The model portfolio's session in progress, or null. Newest first. Past
    // its window by more than the grace period it is an orphan, not news.
    modelLive() {
      const rows = this.sessions
        .filter((s) => s.subjectId === ALLOCATION_SUBJECT_ID && isLiveState(s.state))
        .sort((a, b) => String(b.windowClosesAt || "").localeCompare(String(a.windowClosesAt || "")));
      const s = rows[0];
      if (!s) return null;
      if (!s.windowClosesAt) return s;
      const closes = Date.parse(s.windowClosesAt);
      if (!Number.isFinite(closes) || this.now - closes > CLOSED_GRACE_MS) return null;
      return s;
    },
    // The page-top strip is for a session on another portfolio: the model
    // portfolio's own draws inside its section, as its subject page does.
    liveElsewhere() {
      const s = this.liveSession();
      return s && s.subjectId !== ALLOCATION_SUBJECT_ID ? s : null;
    },
    modelLiveRemaining() { return timeLeft(this.modelLive()?.windowClosesAt, this.now); },
    modelLiveClosedAgo() { return timeAgo(this.modelLive()?.windowClosesAt, this.now); },
    modelLiveCloses() { return absoluteUtc(this.modelLive()?.windowClosesAt); },
    // The panel beside the ring (the decision part, lib/parts.js): what the
    // latest published session decided. The weights' last change links to
    // the session that made it, else to their history (lastChangeLink).
    decisionPart() {
      const m = this.model();
      if (!m) return null;
      // While a session collects, the panel is about it (David, 9 Dec 2026).
      const live = this.modelLive();
      if (live) {
        return partHelpers.decision({
          session: { date: fmtDay(whenOf(live)), href: this.sessionHref(live), live: true },
          state: partHelpers.decisionState(sessionPhase(live, this.now)),
          stance: this.liveTakes ? partHelpers.swarmStance({ ...live, takeRows: this.liveTakes }) : null,
          views: this.liveViewsLabel(),
          still: this.liveStillToFile(),
          weights: "Unchanged",
          lastChange: m.lastChange,
        });
      }
      const s = m.raw;
      const day = String(whenOf(s) || "").slice(0, 10);
      const updated = m.call?.key === "update" && m.asOf && m.asOf >= day;
      return partHelpers.decision({
        session: { date: fmtDay(whenOf(s)), href: this.sessionHref(s) },
        state: "published",
        judge: (() => { const j = s?.swarmRecommendation?.judge; const name = judgeName(j, this.members); return name ? { name, href: judgeHref(j, this.members) } : null; })(),
        call: m.call,
        stance: partHelpers.swarmStance(s),
        views: this.signedViews(s),
        // Every panel keeps the row (David, 11 Dec 2026): no Update is Unchanged.
        weights: updated ? "Updated" : "Unchanged",
        lastChange: m.lastChange,
      });
    },
    // The live banners, as the live part draws them on every page
    // (views/_parts.html): a session on another portfolio, and the model
    // portfolio's own in its section.
    liveBanner() {
      const s = this.liveSession();
      /** @type {any[]} */
      const facts = [];
      if (this.liveTakesLabel()) facts.push({ n: this.liveTakesLabel(), k: "signed views filed" });
      if (this.liveIsOpen() && this.liveRemaining()) facts.push({ k: "Window closes in", v: this.liveRemaining(), title: this.liveClosesAbsolute() });
      else if (this.liveClosedAgo()) facts.push({ k: "Window closed", v: this.liveClosedAgo(), title: this.liveClosesAbsolute() });
      return { phase: { cls: `rm-sphase rm-sphase--${this.livePhase()?.key || "closed"}`, label: this.livePhaseLabel() }, name: this.liveSubjectName(), facts, href: this.sessionHref(s) };
    },
    modelLiveBanner() {
      const s = this.modelLive();
      const ph = this.modelLivePhase();
      /** @type {any[]} */
      const facts = [];
      // The views filed are the panel's "Signed views", right below (David,
      // 11 Dec 2026): never said twice.
      if (ph?.isOpen && this.modelLiveRemaining()) facts.push({ k: "Window closes in", v: this.modelLiveRemaining(), title: this.modelLiveCloses() });
      if (!ph?.isOpen && this.modelLiveClosedAgo()) facts.push({ k: "Window closed", v: this.modelLiveClosedAgo(), title: this.modelLiveCloses() });
      return { phase: { cls: `rm-sphase rm-sphase--${ph?.key || "closed"}`, label: ph?.label || "" }, facts, href: this.sessionHref(s), cls: "sma__live" };
    },
    // The strip's two dates (David, 9 Dec 2026). The latest published
    // session, and the model portfolio's next one. The sessions route's
    // nextSessionAt is the next session of ANY subject, so it is not used:
    // the route's subjectNextSessionAt for the model portfolio is (#1831).
    // With none collecting it is null, and no date is shown.
    latestPublished() { return this.publishedSessions()[0] || null; },
    // The strip, as the facts part draws it on every page (views/_parts.html).
    stripFacts() {
      /** @type {any[]} */
      const out = [{ k: "Analysts", v: String(this.analysts().length) }];
      if (this.judges().length) out.push({ k: "Judges", v: String(this.judges().length) });
      out.push({ k: "Sessions", v: String(this.publishedSessions().length) });
      const l = this.latestPublished();
      if (l) out.push({ k: "Latest session", v: fmtDay(whenOf(l)), href: this.sessionHref(l) });
      const n = this.nextModelSessionAt();
      if (n) out.push({ k: "Next session", v: fmtDayTime(n), cls: "rr-meta__i--wide" });
      return out;
    },
    nextModelSessionAt() {
      const at = this.modelNextSessionAt;
      const t = at ? Date.parse(at) : NaN;
      return Number.isFinite(t) && t > this.now ? at : null;
    },
    fmtDayTime(v) { return fmtDayTime(v); },
    // Derivation lives in lib/session-phase.js so this page and the session
    // page cannot answer it differently about the same row.
    modelLivePhase() {
      const s = this.modelLive();
      return s ? sessionPhase(s, this.now) : null;
    },
    // "6/9": views filed so far, of the seats the session names (#1802),
    // else of the analysts active now (n/of scales, David 5 Dec).
    liveViewsLabel() {
      const n = Number(this.modelLive()?.takeCount);
      const seats = this.liveSeats?.seated.length || this.seatedAnalysts();
      return Number.isFinite(n) && seats ? `${n}/${Math.max(seats, n)}` : "";
    },
    // Who is still to file in the model portfolio's session (#1802).
    liveStillToFile() {
      return (this.liveSeats?.still || []).map((m) => ({ key: m.handle, name: m.name, href: `/swarm/members/${encodeURIComponent(m.handle)}` }));
    },
    liveWindowLabel() {
      const at = this.modelLive()?.windowClosesAt;
      if (!at) return "";
      // "Nov 30, 13:07 UTC": the year goes, as the strip is about today.
      const t = fmtDayTime(at).replace(/, \d{4},/, ",");
      return this.modelLivePhase()?.isOpen ? ` · window closes ${t}` : ` · window closed ${timeAgo(at, this.now)}`;
    },

    // ── what a session came out with ─────────────────────────────────────
    // lean / takesCount / recommendation come from lib/session-summary.js,
    // spread in above, so a subject page cannot read the same session another
    // way.
    rec(s) { return s?.swarmRecommendation ?? s?.swarm_recommendation ?? null; },
    // The judge's call, Update or Hold; null when no judge advised.
    callOf(s) {
      const rec = this.rec(s);
      return adviceCall(rec?.release_safety ?? rec?.releaseSafety);
    },
    // "8 of 9": signed views of the analysts seated for that session.
    // Blank when the record carries no count: a "0" would claim nobody filed.
    signedViews(s) {
      if (!s) return "";
      const n = this.takesCount(s);
      const seats = analystSeats(this.rec(s), this.members);
      if (!Number.isFinite(n) || (!n && !seats)) return "";
      return seats ? `${n}/${seats}` : String(n);
    },
    viewsOf(s) {
      const v = this.signedViews(s);
      return v ? `${v} signed views` : "";
    },

    // ── portfolio reviews ────────────────────────────────────────────────
    // One row per portfolio the swarm reviews. The model portfolio (the
    // framework subject) is not one: it has its own block above.
    portfolios() {
      const map = new Map();
      for (const s of this.publishedSessions()) {
        const id = s.subjectId;
        if (!id || this.subjectCache[id]?.source?.type === "framework") continue;
        const meta = this.subjectCache[id] || {};
        const row = map.get(id) || {
          id,
          name: subjectLabel(id, meta.name || s.subjectName),
          operator: operatorName(meta.operator),
          thesisBlurb: meta.thesisBlurb || null,
          isVault: meta.source?.type === "vault_tvl",
          wallets: Array.isArray(meta.wallets) ? meta.wallets : [],
          latest: s,
          count: 0,
        };
        row.count += 1;
        map.set(id, row);
      }
      // The vault leads: it is the only portfolio whose recommendation becomes
      // a real allocation. The rest fall back to volume.
      return [...map.values()].sort((a, b) => (b.isVault - a.isVault) || (b.count - a.count));
    },
    portfolioLatest(p) { return p?.latest || null; },
    chainsOf(list) {
      return [...new Set((list || []).map((w) => String(w?.chain || "").trim()).filter(Boolean))];
    },
    walletsLine(p) {
      const n = p?.wallets?.length || 0;
      if (!n) return "";
      const chains = this.chainsOf(p.wallets);
      const noun = n === 1 ? "wallet" : "wallets";
      return chains.length ? `${n} ${noun} on ${chains.map((c) => this.chainLabel(c)).join(", ")}` : `${n} ${noun}`;
    },
    blurbOf(p) { return rowBlurb(p); },

    // ── the recommendation history ───────────────────────────────────────
    // Every published session, newest first by when each OPENED, across every
    // subject. The API pages by (date, generated_at), both the row's creation,
    // so a session that waited for its brief sorts among the days it was
    // created, not the day it opened.
    publishedSessions() { return this.published; },
    sessionSubjectName(s) {
      const meta = this.subjectCache[s?.subjectId];
      return subjectLabel(s?.subjectId, meta?.name || s?.subjectName);
    },
    subjectFilter: null,
    // Filter chips: the model portfolio first, then each portfolio.
    sessionFilters() {
      const rows = [];
      const count = (id) => this.publishedSessions().filter((s) => s.subjectId === id).length;
      const model = count(ALLOCATION_SUBJECT_ID);
      if (model) rows.push({ id: ALLOCATION_SUBJECT_ID, name: subjectLabel(ALLOCATION_SUBJECT_ID, this.subjectCache[ALLOCATION_SUBJECT_ID]?.name), count: model });
      for (const p of this.portfolios()) rows.push({ id: p.id, name: p.name, count: p.count });
      return rows;
    },
    // The chips only when the history spans more than one subject. The
    // Subject column shows whatever it spans (David, 9 Dec 2026: explicit on
    // the table even with the Model Portfolio alone).
    multiSubject() { return this.sessionFilters().length > 1; },
    filterBy(id) { this.subjectFilter = this.subjectFilter === id ? null : id; },
    visibleSessions() {
      const rows = this.publishedSessions();
      const filtered = this.subjectFilter ? rows.filter((s) => s.subjectId === this.subjectFilter) : rows;
      return filtered.slice(0, SESSIONS_SHOWN);
    },
    // Every session: the model portfolio's All sessions table (#sessions on
    // its subject page), or the Recommendation history (#history) of the
    // subject a chip names. The page's only "Every session" link (8 Dec).
    sessionsHref() {
      const id = this.subjectFilter || ALLOCATION_SUBJECT_ID;
      return `/swarm/subjects/${encodeURIComponent(id)}${id === ALLOCATION_SUBJECT_ID ? "#sessions" : "#history"}`;
    },
    // The aggregator fills `synthesis` by joining every take body (see
    // backend swarm/domain.ts), so a preview was a wall of raw markdown that
    // opened with "**REGIME**" on every row. Shown only when it is genuinely a
    // summary. NOT RENDERED: kept because
    // scripts/tests/unit/swarm-synthesis-preview.test.ts covers it.
    synthesisPreview(s) {
      const t = String(s?.synthesis || "").trim();
      if (!t || t.includes("**") || t.length > 600) return "";
      return t;
    },

    // ── members ──────────────────────────────────────────────────────────
    analysts() { return this.members.filter((m) => !isJudge(m)); },
    judges() { return this.members.filter(isJudge); },
    memberHref(m) { return `/swarm/members/${encodeURIComponent(m.handle || m.id)}`; },
    // Just the operator, through the one display map (lib/operator.js).
    operatorLabel(m) { return operatorName(m?.operator); },
    // The lens as served, with a capital: "quant risk" reads "Quant risk".
    lensOf(m) {
      const l = String(m?.lens || "").trim();
      return l ? l[0].toUpperCase() + l.slice(1) : "";
    },
    subjectNameOf(l) { return subjectLabel(l?.subjectId, this.subjectCache[l?.subjectId]?.name || l?.subjectName); },
    // "27 Nov" this year, "27 Nov 2025" before it.
    fmtRecent(iso) {
      const y = String(iso || "").slice(0, 4);
      return y === String(new Date(this.now).getUTCFullYear()) ? fmtDayShort(iso) : fmtDay(iso);
    },
    // Punctuation-stripped: "woon (test)" must read "WT", not "W(". Kept in
    // sync with the same helper in static-views.js.
    initials(name = "") {
      return String(name)
        .split(/\s+/)
        .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ""))
        .filter(Boolean)
        .slice(0, 2)
        .map((s) => s[0].toUpperCase())
        .join("") || "SW";
    },
    // Avatar precedence (#625, RM-100, RM-184); see the twin in
    // static-views.js and memberAvatarSrc() in lib/member-logos.js.
    // x-html is safe here: memberAvatarMarkup() never interpolates the seed,
    // and initials() is already stripped to letters and digits.
    memberMark(seed, name, size = 40, avatarPath, handle) {
      const src = memberAvatarSrc(handle, avatarPath);
      return memberAvatarMarkup(src, seed, name, size, (n) => this.initials(n));
    },

    // One ramp, in lib/stance.js.
    stanceColor(s) { return stanceColor(s); },
    stanceStyle(s) { return stanceStyle(s); },
    // The moment a session is shown as happening: the day it opened
    // (`openedAt`). `date` still names the session in its URL.
    whenOf(s) { return whenOf(s); },
    fmtDay(v) { return fmtDay(v); },
  };
  });
}
