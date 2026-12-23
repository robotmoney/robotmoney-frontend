// A session's record, as the 30 Nov swarm handoff draws it (RM-225): the
// outcome against the targets the session was handed, where the signed views
// agree and differ, each analyst's view in a row, and the briefing. Pure
// helpers first, so the page's rules can be unit-tested without a browser;
// then sessionRecord(), the mixin swarmSessionDetail spreads in.
//
// Sources, and nothing else:
//   targets   the session's own brief (allocation: asof, buckets, items): what
//             the analysts were handed. The live brief carries it for the
//             model portfolio; a portfolio review's brief does not.
//   average   swarmRecommendation.weights: the signed views' weights,
//             each view counted by the judges' scores (D104), or their
//             plain mean when no judge scored them.
//   views     takes[]: stance, confidence, weights, body, verified.
//   advice    swarmRecommendation.release_safety ("safe" reads Update).
//   previous  the subject's published session before this one, read once.
import { partHelpers } from "./parts.js";
import { BUCKET_ORDER, bucketHue, bucketLabel, bucketRank, assetLabel, briefLabel } from "./session-summary.js";
import { holdsLine, holdsList, fmtDay, fmtDayShort, fmtDayTime, modelSession, targetRecord, lastChangeLink } from "./model-portfolio.js";
import { weightMap, turnover, recommendationTenths, meanOfViews } from "./swarm-average.js";
import { mixRows } from "./mix-bars.js";
import { weightDelta, changeLabel, changeClass, fmtPctTrim, diffScale, diffBarStyle } from "./weight-change.js";
import { ADVICE_TIP, adviceCall, adviceOf, analystSeats, concernText, concernsAbout, heldOf, isJudge, sessionSeats } from "./judgements.js";
import { SWARM_VIEW_TIP, ANALYST_STANCE_TIP } from "./stance.js";
import { operatorName } from "./operator.js";
import { quoteOf } from "./view-sections.js";
import { regimeShare, yearlySwing, riskOnShare as viewRiskOn, loadRiskModel } from "./view-risk.js";
import { sessionPhase } from "./session-phase.js";
import { factorIn } from "./session-brief.js";
import { timeLeft } from "./relative-time.js";
import { api, ROUTES, path } from "./api.js";
// The column definitions, one sentence each (RM-225), and the count words
// and possessive they and this record are worded with.
import * as tips from "./column-tips.js";
import { numberWord, possessive } from "./column-tips.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// The regime note on every briefing (RM-225, canvas of 1 Dec): the rule
// that sets the regime, and nothing else. The composite is defined once, in
// its tooltip (compositeTip below), never again in the note.
// Before v5 the label was cut on the composite itself, at the contract's
// fixed 0.33 / 0.67 (contract/src/regime.js), not on its rank.
export const REGIME_NOTE = "The composite's own cuts set the regime.";
export const REGIME_NOTE_RANK = "The rank since 2018 sets the regime: risk-off below 0.33, risk-on above 0.67.";
// The composite, defined once for the session and take pages, as the regime
// page's method states it: (macro + on-chain + equity factor) / 3. Equity
// factor is in from 21 Nov 2026 (v0.10.0, #1709), in every ranked (v5)
// reading and in every v0 one; a live reading before averaged macro and
// on-chain only. Both pages decide with lib/session-brief.js factorIn().
/** @param {boolean} withFactor */
export function compositeTip(withFactor) {
  return withFactor ? "The mean of the macro, on-chain and equity factor indices, 0 to 1." : "The mean of the macro and on-chain indices, 0 to 1.";
}

/** "Six". @param {number} n */
export const NumberWord = (n) => { const w = numberWord(n); return w[0].toUpperCase() + w.slice(1); };

/** "Athena", "Athena and Woon", "Athena, Woon and Noop". @param {string[]} names */
export function listNames(names) {
  const n = names.filter(Boolean);
  return n.length < 2 ? n.join("") : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
}

/** "Nov 26, 12:52 UTC": a moment the page's date already places in its year. @param {unknown} iso */
export function dayTime(iso) {
  const t = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${hh}:${mm} UTC`;
}
/** "12:52 UTC". @param {unknown} iso */
export function clockTime(iso) {
  const t = Date.parse(String(iso ?? ""));
  return Number.isFinite(t) ? `${new Date(t).toISOString().slice(11, 16)} UTC` : "";
}

/** A weight at one decimal, as every swarm page prints one: "54.0%", "5.5%". @param {number | null | undefined} v */
const pct = (v) => (v == null || !Number.isFinite(v) ? "–" : `${Number(v).toFixed(1)}%`);
/** @param {number} v */
const tenth = (v) => Math.round(v * 10) / 10;
// Each session page's one read of the session before, so a second list
// naming it waits on the first read rather than starting another.
/** @type {WeakMap<object, Promise<void>>} */
const prevReads = new WeakMap();

// ── the targets the session was handed ──────────────────────────────────────

/**
 * @typedef {{ bucket: string, name: string, served?: string, hue: string, target: number,
 *   items: { label: string, pct: number }[], holds: string }} HandedRow
 */

// The targets in the session's own brief, in the published order, as
// percentages, with what each sleeve holds. null when the brief carries none
// (a portfolio review, or a brief that did not load).
/** @param {any} brief @returns {{ asOf: string | null, rows: HandedRow[] } | null} */
export function handedTargets(brief) {
  const body = brief?.body || brief;
  const buckets = body?.allocation?.buckets;
  if (!Array.isArray(buckets) || !buckets.length) return null;
  /** @type {HandedRow[]} */
  const rows = [];
  buckets.forEach((/** @type {any} */ b, /** @type {number} */ i) => {
    const w = Number(b?.target_weight ?? b?.targetWeight);
    if (!Number.isFinite(w)) return;
    const served = b.id || b.name;
    const rank = bucketRank(served);
    const bucket = rank < BUCKET_ORDER.length ? BUCKET_ORDER[rank] : String(served);
    const items = (Array.isArray(b.items) ? b.items : [])
      .map((/** @type {any} */ it) => ({ label: assetLabel(it?.name || it?.id), pct: Math.round(Number(it?.target_weight ?? it?.targetWeight) * 1e6) / 1e4 }))
      .filter((/** @type {{ pct: number }} */ it) => Number.isFinite(it.pct));
    rows.push({ bucket, name: bucketLabel(b.name || b.id), served: String(b.name || b.id || ""), hue: bucketHue(served, i), target: Math.round(w * 1e6) / 1e4, items, holds: holdsLine(bucket, items) });
  });
  if (!rows.length) return null;
  rows.sort((a, b) => bucketRank(a.bucket) - bucketRank(b.bucket));
  const al = body.allocation;
  return { asOf: al.asof ?? al.asOf ?? null, rows };
}

/** "50 / 7 / 29 / 14". @param {{ target: number }[]} rows */
export const slashes = (rows) => rows.map((r) => fmtPctTrim(r.target).replace("%", "")).join(" / ");


// ── where the views agree and differ ────────────────────────────────────────

/** @typedef {{ name: string, w: Record<string, number> }} View */

// One row per sleeve: the target, the range across the views, what most of
// them did with it, and who did otherwise. A view within half a point of the
// target holds it.
/** @param {HandedRow[]} rows @param {View[]} views */
export function agreementRows(rows, views) {
  const n = views.length;
  return rows.map((r) => {
    const vals = views.map((v) => ({ name: v.name, w: v.w[r.bucket] ?? 0 }));
    const ws = vals.map((v) => v.w);
    const min = Math.min(...ws);
    const max = Math.max(...ws);
    /** @param {number} w */
    const dirOf = (w) => (Math.abs(w - r.target) < 0.5 ? "hold" : w > r.target ? "up" : "down");
    /** @type {Record<string, { name: string, w: number }[]>} */
    const by = { up: [], down: [], hold: [] };
    for (const v of vals) by[dirOf(v.w)].push(v);
    const order = /** @type {const} */ (["hold", "down", "up"]);
    const top = Math.max(...order.map((d) => by[d].length));
    const leaders = order.filter((d) => by[d].length === top);
    const t = pct(r.target);
    /** @param {string} dir @param {{ w: number }[]} group */
    const what = (dir, group) => {
      const one = group.length === 1;
      if (dir === "hold") return `${one ? "holds" : "hold"} it at ${t}`;
      const distinct = [...new Set(group.map((g) => tenth(g.w)))].sort((a, b) => a - b);
      const verb = dir === "up" ? (one ? "lifts it" : "lift it") : (one ? "cuts it" : "cut it");
      if (distinct.length === 1) return `${verb} to ${pct(distinct[0])}`;
      if (distinct.length === 2) return `${verb} to ${pct(distinct[0])} or ${pct(distinct[1])}`;
      return `${verb} ${dir === "up" ? "above" : "below"} ${t}`;
    };
    let most;
    /** @type {string[]} */
    let apart = [];
    let rest = 0;
    if (n === 1) {
      // One view is not a majority: it is that view's own weight.
      /** @type {Record<string, string>} */
      const one = { up: "lifts it to", down: "cuts it to", hold: "holds it at" };
      most = `${vals[0].name} ${one[dirOf(vals[0].w)]} ${pct(vals[0].w)}`;
    } else if (leaders.length > 1) {
      // No majority: each side, and nobody is apart from a majority there is not.
      // A side of one is that analyst, by name.
      most = order.filter((d) => by[d].length).map((d, i) => {
        const who = by[d].length === 1 ? by[d][0].name : i ? numberWord(by[d].length) : NumberWord(by[d].length);
        return `${who} ${what(d, by[d])}`;
      }).join("; ");
    } else {
      const dir = leaders[0];
      const k = by[dir].length;
      most = `${k === n ? `All ${numberWord(n)}` : `${NumberWord(k)} of ${numberWord(n)}`} ${what(dir, by[dir])}`;
      // Who stood apart, farthest from the target first, so the largest
      // dissent always leads; analysts at the same weight (or holding the
      // target) read as one group: "DualMint lifts it to 35.0%; Athena and
      // Woon hold it at 29.0%".
      /** @type {Map<string, { dir: string, w: number, names: string[] }>} */
      const groups = new Map();
      for (const v of vals.filter((x) => dirOf(x.w) !== dir)) {
        const d = dirOf(v.w);
        const w = d === "hold" ? r.target : tenth(v.w);
        const g = groups.get(`${d}:${w}`) || { dir: d, w, names: [] };
        g.names.push(v.name);
        groups.set(`${d}:${w}`, g);
      }
      const ordered = [...groups.values()].sort((a, b) => Math.abs(b.w - r.target) - Math.abs(a.w - r.target));
      /** @type {Record<string, [string, string]>} */
      const verb = { up: ["lifts it to", "lift it to"], down: ["cuts it to", "cut it to"], hold: ["holds it at", "hold it at"] };
      apart = ordered.slice(0, 3).map((g) => `${listNames(g.names)} ${verb[g.dir][g.names.length === 1 ? 0 : 1]} ${pct(g.w)}`);
      rest = ordered.slice(3).reduce((s, g) => s + g.names.length, 0);
    }
    const apartText = apart.length ? `${apart.join("; ")}${rest ? `; ${numberWord(rest)} more ${rest === 1 ? "sits" : "sit"} nearer it` : ""}` : "None";
    return {
      key: r.bucket, name: r.name, hue: r.hue, target: r.target,
      range: n ? (tenth(min) === tenth(max) ? pct(min) : `${pct(min)} to ${pct(max)}`) : "–",
      most: n ? most : "–",
      apart: n > 1 ? apartText : "–",
    };
  });
}

// ── what moved since the previous session ───────────────────────────────────

// Each sleeve's move in the swarm recommendation, largest first, said through the
// analysts who filed both times and moved it by half a point or more; then who
// filed the same weights, and whether the same analysts filed. When the
// session before has no view with weights (a v0 session's archived record,
// Aug 3), there is nobody to compare: each line is the sleeve and its move,
// and `noPrior` has the note say why.
/**
 * @param {HandedRow[]} rows
 * @param {Record<string, number>} avg @param {Record<string, number>} prevAvg
 * @param {Array<View & { id: string }>} views @param {Array<View & { id: string }>} prevViews
 */
export function movesSince(rows, avg, prevAvg, views, prevViews) {
  const prevById = new Map(prevViews.map((v) => [v.id, v]));
  const both = views.filter((v) => prevById.has(v.id));
  const keys = [...new Set([...rows.map((r) => r.bucket), ...Object.keys(avg), ...Object.keys(prevAvg)])]
    .sort((a, b) => bucketRank(a) - bucketRank(b));
  const lines = keys.map((key) => {
    const d = weightDelta(tenth(avg[key] ?? 0), tenth(prevAvg[key] ?? 0));
    const name = rows.find((r) => r.bucket === key)?.name || bucketLabel(key);
    const movers = both
      .map((v) => ({ name: v.name, was: /** @type {View} */ (prevById.get(v.id)).w[key] ?? 0, now: v.w[key] ?? 0 }))
      .filter((m) => Math.abs(m.now - m.was) >= 0.5)
      .sort((a, b) => Math.abs(b.now - b.was) - Math.abs(a.now - a.was));
    const shown = movers.slice(0, 3);
    /** @type {{ verb: string, parts: string[] }[]} */
    const groups = [];
    for (const m of shown) {
      const verb = m.now > m.was ? "lifts it" : "cuts it";
      const last = groups[groups.length - 1];
      const phrase = `from ${pct(m.was)} to ${pct(m.now)}`;
      if (last && last.verb === verb) last.parts.push(`${m.name} ${phrase}`);
      else groups.push({ verb, parts: [`${m.name} ${verb} ${phrase}`] });
    }
    let text = groups.map((g) => listNames(g.parts)).join("; ");
    const more = movers.length - shown.length;
    if (more) text += `; ${numberWord(more)} more ${more === 1 ? "moves" : "move"} it less`;
    if (!text && prevViews.length) {
      text = both.length ? "No analyst who filed both times moves it; the change comes from who filed" : "No analyst filed both times; the change comes from who filed";
    }
    return { key, name, d, text: text ? `${text}.`.replace(/\.\.$/, ".") : "" };
  }).filter((l) => l.d != null && Math.round(Math.abs(l.d) * 10) > 0)
    .sort((a, b) => Math.abs(/** @type {number} */ (b.d)) - Math.abs(/** @type {number} */ (a.d)));
  const same = both.filter((v) => {
    const was = /** @type {View} */ (prevById.get(v.id)).w;
    const ks = new Set([...Object.keys(was), ...Object.keys(v.w)]);
    return [...ks].every((k) => Math.abs((was[k] ?? 0) - (v.w[k] ?? 0)) < 0.05);
  }).map((v) => v.name);
  const ids = new Set(views.map((v) => v.id));
  const joined = views.filter((v) => !prevById.has(v.id)).map((v) => v.name);
  const left = prevViews.filter((v) => !ids.has(v.id)).map((v) => v.name);
  return { lines, same, joined, left, sameRoster: !joined.length && !left.length, count: views.length, noPrior: !prevViews.length };
}

// The sessions to read for "Since", from a subject's published list (newest
// first), nearest first: each one before this, up to the nearest the list
// names with weights, as the subject page's history walks back. A row the
// list names with no weights is passed over; one it says nothing of (the
// archive's index) is read to find out.
/** @param {any[]} list @param {number} at this session's place in it */
export function earlierWithWeights(list, at) {
  const out = [];
  for (let i = at + 1; i < list.length; i += 1) {
    const w = list[i]?.weights;
    if (w === undefined) { out.push(list[i]); continue; }
    if (weightMap(w)) { out.push(list[i]); break; }
  }
  return out;
}

/** Two mixes the same to the tenth, sleeve by sleeve. @param {Record<string, number>} a @param {Record<string, number>} b */
export function sameTenths(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => Math.abs(tenth(a[k] ?? 0) - tenth(b[k] ?? 0)) < 0.05);
}

// The change in the targets that set this session's swarm recommendation in
// force, else null. No served record names the session a change came from
// (#1786), so a change is this session's only when it set this session's
// printed recommendation, to the tenth, and could have followed it: on or
// after the day it was published, and no later than the day the next
// published session's own recommendation was. A change that sets the targets
// this session was handed is what it was briefed with, never its doing. A
// change is dated by its day alone, so on the day the next session's
// recommendation was published, a change that set that one too could be
// either's: it is not claimed for this one (the next session's page claims
// it), so one change never reads Updated on two sessions. Where both were
// published the same day the times say which came first, and with the next
// one published first this session has no window at all.
/**
 * @param {Array<{ date: string, weights: Record<string, number> }>} changes oldest first (model-portfolio targetRecord, the served record)
 * @param {{ day: string, at?: string | null }} self this session: its day (published, else convened) and publication moment
 * @param {{ day: string, at?: string | null, rec?: Record<string, number> | null } | null} next the next published session, likewise, with its recommendation when the list carries it
 * @param {Record<string, number>} rec @param {Record<string, number> | null} [handed]
 */
export function appliedChange(changes, self, next, rec, handed = null) {
  const t = (/** @type {unknown} */ v) => Date.parse(String(v ?? ""));
  if (next && next.day === self.day && Number.isFinite(t(next.at)) && Number.isFinite(t(self.at)) && t(next.at) <= t(self.at)) return null;
  return changes.find((c) => c.date >= self.day && (!next || c.date <= next.day)
    && sameTenths(c.weights, rec) && !(handed && sameTenths(c.weights, handed))
    && !(next?.rec && c.date === next.day && sameTenths(c.weights, next.rec))) || null;
}

// ── a view in its own words ─────────────────────────────────────────────────

// A line of a view as the page quotes it: no list marker, no Markdown emphasis.
/** @param {unknown} s */
export function cleanLine(s) {
  return String(s || "")
    .replace(/^([-*•]|\d+[.)])\s+/, "").replace(/\*\*|__/g, "")
    .replace(/(^|\s)[*_](\S[^*_]*\S)[*_](?=\s|$|[.,;:])/g, "$1$2").trim();
}

// What to quote from a view (lib/view-sections.js, the one parser every page
// reads sections with): the first line of the first section named, else of its
// ALLOCATION, else its opening line. Never empty when the view has text, so no
// view is left out for how its analyst formats it. `part` names what was
// quoted, so a view with no sections reads as its own opening words.
/** @param {string} body @param {string[]} keys */
export function quoteLine(body, keys) {
  const q = quoteOf(body, keys, 1);
  const line = cleanLine(q.lines[0]);
  const part = q.key ? q.key[0] + q.key.slice(1).toLowerCase() : "Opening";
  return { line, part };
}

// ── the wallets ─────────────────────────────────────────────────────────────

/** @param {unknown} v */
const dayOf = (v) => String(v ?? "").slice(0, 10);

// The newest genuine reading taken in the `days` before the session, else
// null: an older one is not the session's book.
/** @param {any[]} readings @param {string} date @param {number} days */
export function readingWithin(readings, date, days) {
  const day = dayOf(date);
  const t = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(t)) return null;
  const from = new Date(t - days * 86_400_000).toISOString().slice(0, 10);
  const pool = (readings || []).filter((r) => { const d = dayOf(r?.date); return d && d <= day && d >= from; });
  return pool.length ? pool.reduce((a, b) => (dayOf(a.date) >= dayOf(b.date) ? a : b)) : null;
}

// The day of the newest genuine reading on or before the session, else null.
/** @param {any[]} readings @param {string} date */
export function lastReadingOn(readings, date) {
  const day = dayOf(date);
  const days = (readings || []).map((r) => dayOf(r?.date)).filter((d) => d && d <= day).sort();
  return days.length ? days[days.length - 1] : null;
}

// ── the mixin ───────────────────────────────────────────────────────────────

/** The session page's record, spread into swarmSessionDetail (static-views.js). */
export function sessionRecord() {
  return {
    adviceTip: ADVICE_TIP,
    swarmViewTip: SWARM_VIEW_TIP,
    analystStanceTip: ANALYST_STANCE_TIP,
    confidenceTip: tips.CONFIDENCE_TIP,
    tradeTip: "Share of the portfolio that would trade to reach these weights: half the summed sleeve differences.",
    // The composite's definition, for the reading this session was handed,
    // by the one rule the take page keeps too (lib/session-brief.js factorIn).
    compositeDef() {
      const self = /** @type {any} */ (this);
      return compositeTip(factorIn({ v0: self.readingIsV0(self.session), rank: this.regimeRead()?.rank ?? null, date: self.session?.date }));
    },
    // The Regime fact's source (regimeRead): the brief when it carries the
    // reading, else the session's record. Never /regime's reading of the day
    // today, which a later method rewrites (RM-235).
    regimeTip() {
      const self = /** @type {any} */ (this);
      const r = (self.brief?.body || self.brief)?.regime;
      return r && (r.regime || r.composite != null) ? "The regime in the session's brief." : "The regime in the session's own record.";
    },
    /** The subject's published session before this one, with its views. @type {any} */
    previous: null,
    /** That session as the subject's list names it, before its own record loads. @type {any} */
    prevRef: null,
    /** Its recommendation as the list carries it, in printed tenths, when the list names it for sure. @type {Record<string, number> | null} */
    prevListAvg: null,
    /** The subject's published sessions, newest first, as the longest list read so far names them. @type {any[]} */
    subjectList: [],
    // Whether that list is the whole index, not a page of it.
    subjectListWhole: false,
    // Until the subject's list and the session before have been read, the
    // outcome table keeps a column for "Since" (it reads "–"), so the columns
    // never reflow when it lands; it goes only once there is known to be none.
    prevPending: true,
    /** The day of the newest genuine reading of the wallets on or before the session. @type {string | null} */
    lastRead: null,
    /** The covariance for the swings (lib/view-risk.js): null until asked,
     *  false while read, undefined when it could not be. @type {any} */
    riskModel: null,
    /** The subject's session collecting after this one, when this is its newest published. @type {any} */
    liveNext: null,

    // ── the head ─────────────────────────────────────────────────────────
    kindWord() {
      const t = /** @type {any} */ (this).subject?.source?.type;
      return t === "framework" ? "Model portfolio" : t === "vault_tvl" ? "Vault" : "Portfolio";
    },
    phaseNow() { const s = /** @type {any} */ (this).session; return s ? sessionPhase(s, /** @type {any} */ (this).now) : null; },
    isPublished() { return /** @type {any} */ (this).session?.state === "published"; },
    // The line under the title, as the live site's session page has it
    // (David, 9 Dec 2026): the day it opened in full and the time, "December 7,
    // 2026 · 12:52 UTC". When it published is the record's to say.
    whenShort() {
      const self = /** @type {any} */ (this);
      const s = self.session;
      if (!s) return "";
      const at = s.openedAt || s.publishedAt || s.date;
      const t = Date.parse(String(at || ""));
      const day = Number.isFinite(t) ? new Date(t).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }) : "";
      return [day, self.sessionTime?.() || ""].filter(Boolean).join(" · ");
    },
    // Judges, as the strip counts them (David, 9 Dec 2026). No judge is
    // assigned: every seated judge is asked, each may answer once before the
    // deadline, and one on-time answer is drawn at random to be the session's
    // judgement (docs/architecture/investment-swarm.md §9.7, D71). Published:
    // the answers drawn from, of the judges seated ("1/3"); before the draw,
    // the judges seated. Nothing when the record holds no draw.
    // The facts strip, as the facts part draws it (views/_parts.html):
    // views filed, the window while it is open, judges, and the reading the
    // session was handed (its brief; the session's own record only when no
    // brief was served, never the two mixed), the regime with its composite
    // (David, 9 Dec 2026). The rank stays the briefing's.
    stripFacts() {
      const self = /** @type {any} */ (this);
      /** @type {any[]} */
      // Every strip fact explains itself on hover (David, 9 Dec 2026).
      const out = [{ k: this.viewsWord(), tip: partHelpers.tips.signedViews, v: this.viewsFiled() }];
      const w = this.windowFact();
      if (w && !this.isPublished()) out.push({ k: w.k, v: w.v, title: w.title || null });
      const j = this.judgesFact();
      if (j) out.push({ k: "Judges", tip: this.judgesTip(), v: j });
      const r = self.regimeRead();
      if (r?.regime) out.push({ k: "Regime", tip: this.regimeTip(), dot: partHelpers.regimeColor(r.regime), v: this.regimeWord(r.regime) });
      if (r?.composite != null) out.push({ k: "Composite", tip: this.compositeDef(), v: self.fmtNum(r.composite, 3) });
      return out;
    },
    judgesSeated() {
      const self = /** @type {any} */ (this);
      return (self.members || []).filter((/** @type {any} */ m) => isJudge(m) && (m.status ?? "active") === "active").length;
    },
    judgesFact() {
      const self = /** @type {any} */ (this);
      const seated = this.judgesSeated();
      if (!this.isPublished()) return seated ? String(seated) : "";
      const drawn = self.session?.swarmRecommendation?.judge?.draw?.candidate_member_ids;
      if (!Array.isArray(drawn)) return "";
      return `${drawn.length}/${Math.max(seated, drawn.length)}`;
    },
    judgesTip() {
      return this.isPublished()
        ? "Judges that answered before the deadline, of the judges seated. Every judge is asked; one answer is drawn at random to be the session's judgement."
        : "Every seated judge is asked to judge the session. One answer sent before the deadline is drawn at random to be its judgement.";
    },
    // "6 of 9": views filed, of the analysts seated for it. An open window
    // counts against the analysts seated now.
    viewsFiled() {
      const n = (/** @type {any} */ (this).takes || []).length;
      const seats = this.seatCount();
      return seats ? `${n}/${seats}` : String(n);
    },
    // While it collects, the seats the session itself names (#1802), else
    // the analysts active now.
    seatCount() {
      const self = /** @type {any} */ (this);
      if (this.isPublished()) return analystSeats(self.session?.swarmRecommendation, self.members);
      const seats = sessionSeats(self.session);
      if (seats) return Math.max(seats.seated.length, (self.takes || []).length);
      return (self.members || []).filter((/** @type {any} */ m) => !isJudge(m) && (m.status ?? "active") === "active").length;
    },
    // The analysts seated on the session who have not filed yet, while it
    // collects (#1802): each a way to its member page.
    stillToFile() {
      const self = /** @type {any} */ (this);
      if (this.isPublished()) return [];
      return (sessionSeats(self.session)?.still || [])
        .map((m) => ({ key: m.handle, name: m.name, href: `/swarm/members/${encodeURIComponent(m.handle)}` }));
    },
    // The seal for the views together: verified when every one checks out.
    sealOk() { return (/** @type {any} */ (this).takes || []).every((/** @type {any} */ t) => t.verified); },
    sealArchival() { const t = /** @type {any} */ (this).takes || []; return t.length > 0 && t.every((/** @type {any} */ x) => x.archival); },
    sealLabel() {
      const t = /** @type {any} */ (this).takes || [];
      if (this.sealArchival() || this.sealOk()) return /** @type {any} */ (this).verifyLabel(this.sealOk(), this.sealArchival());
      return `${t.filter((/** @type {any} */ x) => x.verified).length} of ${t.length} verified`;
    },
    windowFact() {
      const self = /** @type {any} */ (this);
      const at = self.session?.windowClosesAt;
      if (!at) return null;
      if (this.phaseNow()?.isOpen) return { k: "Window closes in", v: timeLeft(at, self.now), title: dayTime(at) };
      return { k: "Window closed", v: dayTime(at), title: "" };
    },
    // The reading the session was handed: its brief's, else its own record's.
    // The briefing's note under the regime. With a served rank (v5 on), the
    // rank sets the regime; before it (v4), the composite's own cuts do, so
    // the note never claims a rule the session did not run under.
    regimeNote(/** @type {number | null | undefined} */ rank) { return rank != null ? REGIME_NOTE_RANK : REGIME_NOTE; },
    regimeRead() {
      const self = /** @type {any} */ (this);
      const r = (self.brief?.body || self.brief)?.regime;
      const num = (/** @type {unknown} */ v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
      // What the analysts were handed, as it was handed (David, 11 Dec 2026,
      // RM-235): the brief's reading, else the session's own record. This
      // reverses 8 Dec, when /regime's reading of the day won (Dec 2's brief
      // read Neutral on the old method, /regime now reads Risk-off).
      if (r && (r.regime || r.composite != null)) {
        return {
          regime: r.regime || null, composite: num(r.composite), rank: num(r.composite_rank ?? r.compositeRank),
          panels: [["Macro", r.macro_regime], ["On-chain", r.onchain_regime], ["Equity factor", r.factor_regime]]
            .filter(([, v]) => v).map(([label, v]) => ({ label, regime: v })),
        };
      }
      const b = self.backdrop;
      if (!b) return null;
      return {
        regime: b.regime || null, composite: b.composite ?? null, rank: b.compositeRank ?? null,
        panels: [["Macro", b.macroRegime], ["On-chain", b.onchainRegime], ["Equity factor", b.factorRegime]]
          .filter(([, v]) => v).map(([label, v]) => ({ label, regime: v })),
      };
    },
    /** "Risk-off". @param {string} r */
    regimeWord(r) { const t = String(r || "").replace(/_/g, "-"); return t ? t[0].toUpperCase() + t.slice(1) : "–"; },

    // ── the outcome ──────────────────────────────────────────────────────
    hasWeights() { return !!weightMap(/** @type {any} */ (this).session?.swarmRecommendation?.weights); },
    // A subject whose sessions are about weights: the model portfolio, or a
    // subject declared bucket_weights.
    isWeightsSubject() { return /** @type {any} */ (this).weightsSubject(); },
    // The targets the session was handed: its brief's, else the targets the
    // page measured the old ring against (the published framework), dated.
    /** @returns {{ asOf?: any, rows: { bucket: string, name: string, hue: string, target: number, items: any[], holds: string }[] } | null} */
    handed() {
      const self = /** @type {any} */ (this);
      const fromBrief = handedTargets(self.brief);
      if (fromBrief) return fromBrief;
      // Never a target published after the session: a later edit would
      // rewrite this session's verdict (the published framework has no history).
      if (self.targetPostdatesSession && self.targetPostdatesSession()) return null;
      const rows = self.bucketWeights().filter((/** @type {any} */ b) => b.target != null);
      if (!rows.length) return null;
      return {
        asOf: self.allocationAsOf ? self.allocationAsOf() : null,
        rows: rows.map((/** @type {any} */ b) => {
          const rank = bucketRank(b.id || b.name);
          return { bucket: rank < BUCKET_ORDER.length ? BUCKET_ORDER[rank] : String(b.id), name: b.name, hue: b.hue, target: b.target * 100, items: [], holds: "" };
        }),
      };
    },
    // The swarm recommendation in tenths keeping its total, the one rounding
    // every page prints it in (lib/swarm-average.js recommendationTenths).
    avgMap() { return recommendationTenths(weightMap(/** @type {any} */ (this).session?.swarmRecommendation?.weights)); },
    // While the window is open, the mean of the views filed so far stands in
    // for the swarm recommendation the session has not published: each view
    // counts the same, and a sleeve a view leaves out counts 0 there, as the
    // subject page's live ring has it. null once published, or with no view
    // that carries weights.
    soFarMap() {
      if (this.isPublished() || !this.isWeightsSubject()) return null;
      return meanOfViews(this.viewList().map((v) => v.w));
    },
    // The mix the outcome draws: the swarm recommendation once published, the
    // mean so far while the session collects.
    shownMix() { return this.isPublished() ? this.avgMap() : this.soFarMap(); },
    // The ring and the table, one explorer (lib/sleeve-explorer.js): the
    // targets handed and the mix the session draws, each row's `pct` the
    // ring's. The breakdown shows the swarm's split inside a sleeve when the
    // record carries one (a v0 session), else what the targets hold there.
    explorerRows() {
      const self = /** @type {any} */ (this);
      const h = this.handed();
      const avg = this.shownMix();
      if (!h || !avg) return [];
      const within = new Map((self.withinBucketWeights() || []).map((/** @type {any} */ w) => [String(w.bucket).toLowerCase().replace(/[^a-z0-9]/g, ""), w]));
      const rows = mixRows(h.rows, avg).map((row) => {
        // A sleeve the session published no weight for has none: never a
        // move to zero the swarm did not make.
        const r = { ...(row.key in avg ? row : { ...row, other: null, d: null }), pct: row.key in avg ? row.other ?? 0 : 0 };
        const w = within.get(r.key.replace(/[^a-z0-9]/g, "")) || within.get(String(r.label).toLowerCase().replace(/[^a-z0-9]/g, ""));
        if (!w?.items?.length) return r;
        return {
          ...r,
          split: true,
          assets: w.items.map((/** @type {any} */ it) => ({
            key: it.name, label: it.label, colour: it.colour,
            ofSleeve: it.weight * 100, ofAllocation: r.other == null ? null : it.weight * r.other,
          })),
        };
      });
      // A sleeve the previous recommendation held that neither this one nor
      // the targets hold keeps a row, so "Since" closes it and the column nets
      // to zero, as the subject page's opened row does: "–" where it has no
      // weight, and nothing to break down. Built from the recommendation the
      // list carries, so the row is there as soon as a list names the session
      // before, not when its record lands (it pushed the table and all under
      // it down 51px on Nov 4).
      const prev = this.isPublished() ? this.prevAvg() : null;
      if (!prev) return rows;
      const closed = Object.keys(prev).filter((k) => tenth(prev[k]) > 0 && !rows.some((r) => r.key === k))
        .map((k) => ({ key: k, label: bucketLabel(k), hue: bucketHue(k), target: null, other: k in avg ? avg[k] : null, d: null, pct: 0, assets: [] }));
      return closed.length ? [...rows, ...closed].sort((a, b) => bucketRank(a.key) - bucketRank(b.key)) : rows;
    },
    // The views table's footer, a cell per column its head draws: the swarm
    // recommendation on each sleeve the targets handed carry.
    footRows() {
      const avg = this.shownMix() || {};
      return (this.handed()?.rows || []).map((r) => ({ key: r.bucket, v: r.bucket in avg ? avg[r.bucket] : null }));
    },
    // The footer shows (the swarm recommendation's weights, a cell a sleeve):
    // the views carry weights against targets the session was handed,
    // and the swarm recommendation is published, or the mean so far stands
    // in for it while the window is open (as the model portfolio's page has it).
    tradeInFooter() {
      if (!this.showWeightCols() || !(/** @type {any} */ (this).takes || []).length) return false;
      return this.isPublished() ? this.hasWeights() : !!this.soFarMap();
    },
    // The drawer's last column by row: a v0 sleeve's figures are the swarm's
    // own split of its recommendation; any other, the targets this session
    // was handed.
    drawerBasis(/** @type {any} */ row) {
      return row?.split
        ? { head: "% of recommendation", tip: "Share of the swarm recommendation." }
        : { head: "% of weights", tip: tips.targetsShareTip(!this.handedIsLive()) };
    },
    hasBook() { return false; },
    /** @param {number | null | undefined} v */
    pctOf(v) { return v == null ? "–" : `${Number(v).toFixed(1)}%`; },
    // The outcome table: each sleeve's target, the swarm recommendation, the
    // difference, and the move since the previous session's average.
    outcomeRows() {
      const prev = this.prevKnown() ? this.prevAvg() : null;
      return this.explorerRows().map((r) => ({
        ...r,
        since: prev ? weightDelta(tenth(r.other ?? 0), tenth(prev[r.key] ?? 0)) : null,
        // Until the session before is known the cell holds its place blank:
        // "–" here would read as "no change".
        sinceWait: !prev,
      }));
    },
    // The explorer, as the explorer part draws it on every page
    // (views/_parts.html): the session's swarm recommendation against the
    // weights it was handed, and what each sleeve holds.
    explorerPart() {
      const self = /** @type {any} */ (this);
      return {
        mixCls: "sn__mix", drawer: true,
        ring: { svg: this.mixRingSvg(), aria: this.mixRingLabel(), total: "", centre: "" },
        cols: [{ label: "Current weights", tip: this.currentTip() }, { label: "Swarm recommendation", tip: partHelpers.recTip(this.isPublished() ? self.avgTip() : this.soFarTip()) }],
        rows: this.explorerRows().map((/** @type {any} */ r) => {
          const b = this.drawerBasis(r);
          return {
            key: r.key, label: r.label, hue: r.hue, pctText: this.pctOf(r.other ?? 0), note: this.sleeveNote(r.key), basisHead: b.head, basisTip: b.tip,
            // Where its holdings' shares sit: a v0 sleeve the swarm split itself
            // reads as a share of the recommendation, any other of the weights.
            basisCol: r.split ? 1 : 0,
            assets: (r.assets || []).map((/** @type {any} */ a) => ({ key: a.key, label: a.label, colour: a.colour, sleeve: this.pctOf(a.ofSleeve), whole: this.pctOf(a.ofAllocation) })),
            cells: [partHelpers.curCell(r.target), partHelpers.recCell(r.other, r.target, r.d)],
          };
        }),
      };
    },
    // One scale for the Difference column's strips (lib/weight-change.js).
    diffScaleOf() { return diffScale(this.outcomeRows().map((r) => r.d)); },
    diffBarStyle,
    // The ring: the session's one mix, the swarm recommendation (the mean so
    // far while it collects), keyed by sleeve as the table's rows are. With no
    // targets to set it against, the recommendation alone.
    ringRows() {
      const rows = this.explorerRows();
      return (rows.length ? rows : this.avgOnlyRows()).map((r) => ({ key: r.key, label: r.label, hue: r.hue, pct: r.other ?? 0 }));
    },
    /** @param {string | null} key */
    ringRow(key) { return key ? this.ringRows().find((r) => r.key === key) || null : null; },
    mixRingSvg() { return /** @type {any} */ (this).ringSvg(this.ringRows().map((r) => ({ key: r.key, label: r.label, pct: r.pct, colour: r.hue }))); },
    mixRingLabel() {
      const what = "Swarm recommendation";
      return `${what}: ${this.ringRows().filter((r) => r.pct > 0).map((r) => `${r.label} ${pct(r.pct)}`).join(", ")}`;
    },
    // The centre at rest: the ring's whole, and which mix it is.
    ringTotal() { return pct(this.ringRows().reduce((s, r) => s + r.pct, 0)).replace(".0%", "%"); },
    ringCentre() { return "Recommendation"; },
    // The running mean's name, collecting or published (David, 9 Dec 2026:
    // no "so far"; the live strip says the session is still collecting).
    recName() { return "Swarm recommendation"; },
    // The column a collecting session's table sets against the targets.
    soFarTip() {
      const vw = this.viewList();
      return tips.recommendationTip(null, vw.length, { soFar: true, only: vw.length === 1 ? vw[0].name : null });
    },
    // The lead table's Current and Difference, worded as every page words
    // them (lib/column-tips.js).
    // Targets no longer in force are the ones this session was handed.
    currentTip() { return tips.currentTip(/** @type {any} */ (this).handed()?.asOf, { handed: !this.handedIsLive() }); },
    diffTip() { return tips.differenceTip(this.isPublished() ? undefined : "The mean so far", { handed: !this.handedIsLive() }); },
    // The swarm recommendation "Since" and the closed rows are measured
    // against: the session before's record once read, else its weights as
    // the list names them.
    prevAvg() { return this.previous?.avg || this.prevListAvg || null; },
    // Whether the head can name the session before for good: its day, and
    // its time when the subject convened twice that day. The list tells that
    // once it names the session listed after it (older), or is whole.
    prevDayKnown() {
      const s = this.previous?.session || this.prevRef;
      if (!s) return false;
      if (this.subjectListWhole || !this.prevPending) return true;
      const j = this.subjectList.findIndex((r) => r.id === s.id);
      return j >= 0 && j + 1 < this.subjectList.length;
    },
    // The column's figures and its head land together, once both are known.
    prevKnown() { return !!this.prevAvg() && this.prevDayKnown(); },
    // The session "Since" and "Why it moved" are measured from: its day, and
    // its time when the subject convened twice that day, as the subject
    // page's rows read ("Oct 9, 02:13 UTC"). Empty until that is decided, so
    // the head never changes once it names one.
    prevDate() {
      const self = /** @type {any} */ (this);
      const s = this.previous?.session || this.prevRef;
      if (!s || !this.prevDayKnown()) return "";
      const day = fmtDayShort(self.whenOf(s));
      const twice = this.subjectList.filter((r) => r.date === s.date).length > 1;
      const at = twice ? self.rowTime(s) : "";
      return at ? `${day}, ${at}` : day;
    },
    // The "Since" column: shown once the session before is known, and held
    // open while it may still come (a published weights session read from the
    // API, its neighbours not yet read).
    sinceShown() {
      const self = /** @type {any} */ (this);
      return this.prevKnown() || !!this.previous || (this.prevPending && self.source === "api" && this.isPublished() && this.hasWeights());
    },
    sinceHead() { const d = this.prevKnown() ? this.prevDate() : ""; return d ? `Since ${d}` : "Since"; },
    sinceTip: tips.SINCE_TIP,
    // "Why it moved" mounts once, when its lines are known: the session
    // before's record is read and the head can name it for good. It never
    // holds a frame, and never mounts with nothing to list.
    movesShown() { return this.isPublished() && this.prevDayKnown() && !!this.moves()?.lines.length; },
    // Whether the targets have changed since this session: the published
    // targets are dated after it and differ from what it was handed.
    changedSince() {
      const self = /** @type {any} */ (this);
      const h = this.handed();
      const asOf = self.allocation?.asOf ? String(self.allocation.asOf).slice(0, 10) : null;
      const day = String(self.session?.date || "").slice(0, 10);
      // A change on the session's own day counts: an Update that applied
      // itself (#1813) sets the targets the day it is advised.
      if (!h || !asOf || asOf < day) return null;
      const now = new Map((self.allocation?.strategy || []).map((/** @type {any} */ s) => {
        const rank = bucketRank(s.label);
        return [rank < BUCKET_ORDER.length ? BUCKET_ORDER[rank] : s.label, Number(s.targetPct)];
      }));
      const same = h.rows.every((r) => Math.abs((now.get(r.bucket) ?? 0) - r.target) < 0.05);
      return same ? null : asOf;
    },
    // The changes in the targets on record: the record the allocation route
    // serves (lib/model-portfolio.js targetRecord, #1786). A change another
    // session applied is never this one's.
    targetChanges() {
      const self = /** @type {any} */ (this);
      const id = self.session?.id ? String(self.session.id) : null;
      return targetRecord(self.allocation).filter((c) => !c.sessionId || c.sessionId === id);
    },
    // The day this session's swarm recommendation became the targets in
    // force (appliedChange), else null. Claimed only once the subject's list
    // is read: until then the next session, which bounds it, is not known.
    appliedOn() {
      const self = /** @type {any} */ (this);
      const avg = this.avgMap();
      const h = this.handed();
      if (!this.isPublished() || !avg || !h) return null;
      if (this.outcomeUndecided()) return null;
      /** @param {any} s */
      const when = (s) => ({ day: String(s?.publishedAt || s?.date || "").slice(0, 10), at: s?.publishedAt || null });
      const nx = self.neighbours?.newer || null;
      const next = nx?.date ? { ...when(nx), rec: nx.weights ? recommendationTenths(weightMap(nx.weights)) : null } : null;
      const handedW = Object.fromEntries(h.rows.map((r) => [r.bucket, tenth(r.target)]));
      // The record names the session a change applied: that is this one's.
      const own = this.targetChanges().find((c) => c.sessionId);
      if (own) return own.date;
      return appliedChange(this.targetChanges(), when(self.session), next, avg, handedW)?.date ?? null;
    },
    // Until the subject's list is read, the next session, which bounds the
    // claim, is not known: the word waits.
    outcomeUndecided() {
      const self = /** @type {any} */ (this);
      return this.isPublished() && self.source === "api" && this.prevPending;
    },
    // The session's own outcome (David, 8 Dec): Updated only when its swarm
    // recommendation became the targets in force; Pending while it collects.
    // A later change it did not make is the line under it, never this word.
    // Blank, never a guess, while it is undecided. A session past its window
    // and never published states the closure and promises nothing.
    outcomeWord() {
      // A session past its window and never published changed nothing: the
      // phase chip and the right column state the closure.
      if (!this.isPublished()) return this.phaseNow()?.key === "closed" ? "Unchanged" : "Pending";
      if (this.outcomeUndecided()) return "";
      return this.appliedOn() ? "Updated" : "Unchanged";
    },
    // The right column of a session not published.
    unpublishedWord() { return this.phaseNow()?.key === "closed" ? "Not published" : "Not published yet"; },
    // The judge's call on this session, Update or Hold; null without one.
    // The advice the page shows: the judgement it names, else the one the
    // recommendation carries.
    adviceRs() {
      const self = /** @type {any} */ (this);
      return self.judge()?.rs || self.session?.swarmRecommendation?.release_safety || null;
    },
    judgeCall() { return adviceCall(this.adviceRs()); },
    // The judge's reasons, as recorded: the count when support was thin, and
    // its concerns, each once.
    judgeReasons() {
      const self = /** @type {any} */ (this);
      const rs = this.adviceRs();
      if (!rs) return { line: "", concerns: [], thin: false };
      if (rs.release === "hold") {
        const a = adviceOf(rs);
        const n = Number(rs.take_count ?? rs.takeCount);
        const min = Number(rs.min_takes ?? rs.minTakes);
        // Thin support is the first reason, in the page's words; the backend's
        // own sentence for it is not listed again (adviceOf drops it).
        if (a && Number.isFinite(n) && Number.isFinite(min) && (rs.thinly_supported === true || n < min)) {
          return { line: `${n} signed ${n === 1 ? "view" : "views"}, below the minimum of ${min}.`, concerns: a.concerns, thin: true };
        }
        const one = a?.reason && !a.concerns.length ? a.reason : "";
        return { line: "", concerns: one ? [one] : (a?.concerns || []), thin: false };
      }
      const concerns = (Array.isArray(rs.concerns) ? rs.concerns : []).map(concernText).filter(Boolean);
      return { line: "", concerns, thin: false };
    },
    concernsLead() {
      const r = this.judgeReasons();
      const n = r.concerns.length;
      if (!n) return "";
      const what = `${n === 1 ? "concern" : "concerns"}:`;
      if (this.judgeCall()?.key !== "hold") return `With ${numberWord(n)} ${what}`;
      return r.thin ? `${NumberWord(n)} more ${what}` : `Set by ${numberWord(n)} ${what}`;
    },

    // ── where they agree ─────────────────────────────────────────────────
    /** @returns {View[]} */
    viewList() {
      const self = /** @type {any} */ (this);
      return (self.takes || [])
        .map((/** @type {any} */ t) => ({ id: t.memberId || t.id, name: t.memberName || t.memberId, w: weightMap(t.weights) || {} }))
        .filter((/** @type {View} */ v) => Object.keys(v.w).length);
    },
    agreement() {
      const h = this.handed();
      const views = this.viewList();
      return h && views.length ? agreementRows(h.rows, views) : [];
    },
    // The judge's questions, each with what would settle it, as it wrote them.
    judgeQuestions() {
      return (/** @type {any} */ (this).judge()?.disagreements || [])
        .map((/** @type {any} */ d, /** @type {number} */ i) => ({ key: `q${i}`, topic: String(d?.topic || "").trim(), settles: String(d?.what_settles || d?.whatSettles || "").trim() }))
        .filter((/** @type {any} */ q) => q.topic);
    },
    // The swarm recommendation alone, when the session has no targets to measure it
    // against: none were recorded, or the only ones published came after it.
    avgOnlyRows() {
      const avg = this.avgMap();
      if (!avg || this.handed()) return [];
      return Object.keys(avg).sort((a, b) => bucketRank(a) - bucketRank(b))
        .map((key) => ({ key, label: bucketLabel(key), hue: bucketHue(key), other: avg[key] }));
    },
    // The recommendation alone, as the explorer part draws it: one column,
    // and the line saying why nothing stands beside it.
    avgOnlyPart() {
      const self = /** @type {any} */ (this);
      return {
        mixCls: "sn__mix",
        ring: { svg: this.mixRingSvg(), aria: this.mixRingLabel(), total: "", centre: "" },
        cols: [{ label: "Swarm recommendation", tip: self.avgTip() }], note: this.avgOnlyNote(),
        rows: this.avgOnlyRows().map((r) => ({ key: r.key, label: r.label, hue: r.hue, pctText: this.pctOf(r.other), cells: [{ v: this.pctOf(r.other), strong: true }] })),
      };
    },
    avgOnlyNote() {
      const self = /** @type {any} */ (this);
      const asOf = self.allocationAsOf ? self.allocationAsOf() : null;
      return self.targetPostdatesSession && self.targetPostdatesSession() && asOf
        ? `The weights published on ${fmtDay(asOf)} came after this session, so it is not measured against them.`
        : "No weights were recorded for this session, so it is not measured against any.";
    },

    // ── what moved since the previous session ────────────────────────────
    // Read once, whichever list names it first (loadEvidence asks two):
    // `cands` nearest first (earlierWithWeights), each read until one carries
    // weights, the head naming the one being read.
    async loadPrevious(/** @type {any[]} */ cands) {
      const self = /** @type {any} */ (this);
      if (!cands?.length || self.source !== "api" || !this.isPublished() || !this.hasWeights()) return;
      if (prevReads.has(this)) return prevReads.get(this);
      const read = (async () => {
        for (const ref of cands) {
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(ref?.id))) continue;
          this.prevRef = ref;
          await this.readPrevious(ref);
          if (this.previous) return;
        }
        // None read: the list's own recommendation, when it named one, still
        // stands for "Since"; with none, there is no session before to name.
        if (!this.prevListAvg) this.prevRef = null;
      })();
      prevReads.set(this, read);
      return read;
    },
    // The list's turn: this session's place in a subject's published list
    // (newest first), and the sessions before it to read. A list that may
    // still page on waits until it names one with weights. Returns the read.
    /** @param {any[]} list @param {number} at @param {boolean} final */
    previousFrom(list, at, final) {
      if (list.length >= this.subjectList.length) this.subjectList = list;
      if (final) this.subjectListWhole = true;
      if (prevReads.has(this)) return prevReads.get(this);
      if (at < 0) return undefined;
      const cands = earlierWithWeights(list, at);
      if (!final && !cands.some((c) => c.weights !== undefined)) return undefined;
      this.prevRef = cands.find((c) => c.weights !== undefined) || cands[0] || null;
      // The nearest earlier session the list says set weights, with nothing
      // unknown before it: its recommendation, before its record is read.
      const sure = cands[0]?.weights !== undefined ? recommendationTenths(weightMap(cands[0].weights)) : null;
      if (sure && this.isPublished() && /** @type {any} */ (this).source === "api") this.prevListAvg = sure;
      return this.loadPrevious(cands);
    },
    async readPrevious(/** @type {any} */ ref) {
      try {
        const d = await api.get(path(ROUTES.swarm.sessionById, { id: ref.id }));
        const avg = recommendationTenths(weightMap(d?.session?.swarmRecommendation?.weights ?? d?.session?.swarm_recommendation?.weights));
        if (!avg) return;
        const takes = d?.takes || [];
        const views = takes
          .map((/** @type {any} */ t) => ({ id: t.memberId || t.member_id || t.id, name: t.memberName || t.member_name || t.memberId, w: weightMap(t.weights) || {} }))
          .filter((/** @type {View} */ v) => Object.keys(v.w).length);
        // Its views were archived from the pre-launch record (v0), never signed.
        const archival = takes.length > 0 && takes.every((/** @type {any} */ t) => t.archival === true);
        this.previous = { session: { ...ref, ...(d?.session || {}) }, avg, views, archival };
      } catch (_) { /* the column and the moves stay out */ }
    },
    moves() {
      const h = this.handed();
      const avg = this.avgMap();
      if (!h || !avg || !this.previous) return null;
      return movesSince(h.rows, avg, this.previous.avg, /** @type {any} */ (this.viewList()), this.previous.views);
    },
    movesNote() {
      const m = this.moves();
      if (!m) return "";
      const d = this.prevDate();
      // Nobody to compare: the session before published no view with weights.
      if (m.noPrior) {
        const vw = this.viewList();
        if (!vw.length) {
          return this.previous?.archival && this.sealArchival()
            ? `No view on ${d} or in this session carries weights: both recommendations come from the archived record.`
            : `No view on ${d} or in this session carries weights.`;
        }
        const was = this.previous?.archival ? `No view on ${d} carries weights: its recommendation comes from the archived record.` : `No view on ${d} carries weights.`;
        const now = vw.length === 1 ? `This one is ${possessive(vw[0].name)} weights alone.` : `This one comes from ${numberWord(vw.length)} views' weights.`;
        return `${was} ${now}`;
      }
      const parts = [];
      if (m.same.length) parts.push(`${listNames(m.same)} filed the same weights as on ${d}.`);
      if (m.sameRoster) parts.push(`The same ${numberWord(m.count)} analysts filed both times.`);
      else {
        if (m.joined.length) parts.push(`${listNames(m.joined)} filed this time and not on ${d}.`);
        if (m.left.length) parts.push(`${listNames(m.left)} filed on ${d} and not this time.`);
      }
      return parts.join(" ");
    },

    // One view's row: keyed by the template on the member (issue #573), so a
    // revision never adds a second row for the same member.
    // The analysts' signed views, as the views part draws them on every page
    // (views/_parts.html): a column a sleeve when the views carry weights
    // against targets the session was handed, the swarm recommendation as
    // the footer once it stands.
    viewsTable() {
      const self = /** @type {any} */ (this);
      const cols = this.showWeightCols() ? (this.handed()?.rows || []).map((/** @type {any} */ r) => ({ key: r.bucket, label: r.name, hue: r.hue })) : [];
      const rows = (self.takes || []).map((/** @type {any} */ t) => {
        const v = this.viewRowOf(t);
        const m = self.memberById(t.memberId);
        return {
          key: v.key, name: v.name, href: self.memberHref(t.memberId),
          mark: self.memberMark(t.memberKeyFingerprint || t.memberId, v.name, 24, m?.avatar?.path, m?.handle),
          stance: v.stance, confidence: v.confidence,
          weights: cols.length ? v.weights.map((/** @type {any} */ w) => ({ key: w.key, v: w.v, text: self.pctOf(w.v) })) : [],
          // Whether the view filed weights at all: an empty bar says so even
          // where no view did and the table has no sleeve columns (Aug 3).
          filed: Object.keys(weightMap(t.weights) || {}).length > 0,
          // The judge's concerns that name this view (#1803).
          concerns: concernsAbout(this.adviceRs()?.concerns, t.memberId),
          seal: partHelpers.seal(t, self, v.href || null), view: v.href ? { href: v.href } : null,
          // A still-collecting session serves another analyst's view sealed
          // (issue 1921): the row says it was filed, and when, and nothing more.
          sealed: t.sealed ? `Filed ${fmtDayTime(t.receivedAt)}. Its content shows when the window closes.` : "",
        };
      });
      const foot = this.tradeInFooter()
        ? { label: this.recName(), weights: this.footRows().map((/** @type {any} */ r) => ({ key: r.key, v: r.v, text: self.pctOf(r.v) })) }
        : null;
      return { cols, rows, foot, empty: self.noViewsText(), concernCol: rows.some((/** @type {any} */ r) => r.concerns.length > 0) };
    },
    // The risk each view takes, as the spread part draws it (the deck's
    // slide 12, David 11 Dec 2026): each view's expected yearly swing against
    // the current weights', the swarm recommendation's once published, and
    // each view's risk-on share with the reason it gave.
    // The swings are the session's own, as of its day (David, 11 Dec 2026,
    // RM-235): a session page reads the same in two months as on its day.
    // The session carries them once published (#1834). A session published
    // before that has none stored, and they are computed here, but only while the covariance /optimizers serves
    // is still the session's own: dated from the session's day to the day it
    // published (today, while it is open). Those are the figures it would
    // store. Past that window there are none, and the section is not drawn,
    // so a figure never drifts.
    storedRisk() {
      const self = /** @type {any} */ (this);
      // The session's stored swings (#1834) first. They are the figures as of
      // its day, so the page is the same in two months. A stored record with
      // no covariance date has no figures: the section is not drawn.
      const stored = self.session?.viewSwing;
      if (stored && typeof stored === "object") {
        const asOf = String(stored.covarianceDate || "").slice(0, 10);
        if (!asOf) return null;
        return {
          asOf,
          current: Number.isFinite(stored.current) ? stored.current : null,
          recommendation: Number.isFinite(stored.recommendation) ? stored.recommendation : null,
          views: stored.views && typeof stored.views === "object" ? stored.views : {},
        };
      }
      if (self.riskModel === null) { self.riskModel = false; loadRiskModel().then((m) => { self.riskModel = m || undefined; }); }
      const model = self.riskModel || null;
      const h = this.handed();
      if (!model?.asof || !h) return null;
      const asOf = String(model.asof).slice(0, 10);
      const from = String(self.session?.date || "").slice(0, 10);
      const until = String(self.session?.publishedAt || new Date().toISOString()).slice(0, 10);
      if (!from || asOf < from || asOf > until) return null;
      /** @type {Record<string, number>} */
      const views = {};
      for (const t of self.takes || []) { const v = yearlySwing(t.weights, model); if (v != null) views[t.id] = v; }
      // The swarm recommendation once published; while it collects, the mean
      // of the views filed so far, as the views table's last row has it.
      const avg = this.isPublished() ? this.avgMap() : this.soFarMap();
      return {
        asOf,
        current: yearlySwing(Object.fromEntries(h.rows.map((/** @type {any} */ r) => [r.bucket, r.target])), model),
        recommendation: avg ? yearlySwing(avg, model) : null,
        views,
      };
    },
    // HOW THE JUDGES SCORED EACH VIEW (issue 1839, D104): the session read's
    // `scoring`, as finalize froze it. Each judge's score of each view, the
    // pair's reputation before the session and the view's weight under that
    // judge, the judge's portfolio, then the plain mean beside the result.
    // Null on a session with no frozen record.
    scoringPart() {
      const self = /** @type {any} */ (this);
      const sc = self.session?.scoring;
      if (!sc || !Array.isArray(sc.judges)) return null;
      const weighted = sc.rule === "reputation-weighted-v1";
      const two = (/** @type {number} */ v) => (Number.isFinite(Number(v)) ? Number(v).toFixed(2) : "–");
      const share = (/** @type {any} */ list) => /** @type {Record<string, number>} */ (Object.fromEntries((list || []).map((/** @type {any} */ e) => [e.bucket, Number(e.weight)])));
      const plain = share(sc.plainMean);
      const result = share(sc.result);
      const buckets = [...new Set([...Object.keys(plain), ...Object.keys(result)])].sort((a, b) => bucketRank(a) - bucketRank(b));
      const nameOf = (/** @type {string} */ id) => self.memberById(id)?.name || (self.takes || []).find((/** @type {any} */ t) => t.memberId === id)?.memberName || id;
      const ruleLine = !weighted
        ? "No judge scored the views, so the result is the plain mean of the views."
        : sc.noPortfolio
        ? "Every judge gave the views no weight, so the session publishes no result and holds."
        : sc.held
        ? "The session was held, so it publishes no result. Its scores still count toward each judge's trust in each analyst."
        : "Each judge scored every view for honesty. A view's weight is the lower of its score and the average of its score and the judge's trust in that analyst. The result is the average of the judges' portfolios.";
      return {
        weighted,
        ruleLine,
        mix: buckets.map((b) => ({ bucket: b, label: bucketLabel(b), plain: b in plain ? pct(plain[b] * 100) : "–", result: b in result ? pct(result[b] * 100) : "–" })),
        judges: sc.judges.map((/** @type {any} */ j) => ({
          judgementId: j.judgementId,
          memberId: j.memberId,
          title: `Scored by ${nameOf(j.memberId)}`,
          scored: j.scored,
          takes: (j.takes || []).map((/** @type {any} */ t) => ({
            memberId: t.memberId,
            name: nameOf(t.memberId),
            score: two(t.confidence),
            rep: two(t.reputationBefore),
            weight: two(t.takeWeight),
            why: t.confidence < 1 ? [...(t.signals || []), t.evidence, t.figure].filter(Boolean).join(". ") : "",
          })),
          portfolioLine: !j.scored
            ? "This judge sent no scores."
            : j.portfolio
            ? `Portfolio: ${j.portfolio.slice().sort((/** @type {any} */ a, /** @type {any} */ b) => bucketRank(a.bucket) - bucketRank(b.bucket)).map((/** @type {any} */ e) => `${bucketLabel(e.bucket)} ${pct(e.weight * 100)}`).join(", ")}`
            : "No portfolio: this judge gave every view a weight of 0.",
        })),
      };
    },
    spreadPart() {
      const self = /** @type {any} */ (this);
      const risk = /** @type {any} */ (this.storedRisk());
      if (!risk || risk.current == null || !this.isWeightsSubject() || !this.showWeightCols()) return null;
      /** @type {Record<string, string>} */
      const said = Object.fromEntries(self.inTheirWords().map((/** @type {any} */ x) => [x.key, x.line]));
      const rows = (self.takes || []).map((/** @type {any} */ t) => {
        const v = risk.views?.[t.id];
        if (v == null) return null;
        const r = this.viewRowOf(t);
        // The whole of its Allocation section, each line cleaned as the
        // first is, for the row opened (David, 11 Dec 2026).
        const lines = quoteOf(t.body, ["ALLOCATION"]).lines.map(cleanLine).filter(Boolean);
        return { key: r.key, name: r.name, href: self.memberHref(t.memberId), mark: this.viewMark(t),
          v, share: viewRiskOn(t.weights), quote: said[`w-${t.memberId || t.id}`] || "", lines, view: self.takeHref(t) };
      }).filter(Boolean);
      if (!rows.length) return null;
      const tip = risk.asOf ? `How much these weights would have swung in the year to ${fmtDay(risk.asOf)}. Risk-off counts as cash.` : tips.SWING_TIP;
      return { ...partHelpers.spread({ ref: risk.current, rec: risk.recommendation ?? null, rows }), tip, refLabel: "Current weights", recLabel: this.recName() };
    },
    viewRowOf(/** @type {any} */ t) {
      const self = /** @type {any} */ (this);
      const h = this.handed();
      {
        const w = weightMap(t.weights);
        const m = self.memberById(t.memberId);
        return {
          t,
          key: t.memberId || t.id,
          name: t.memberName || t.memberId,
          // "Not stated" when the roster names nobody, as /swarm and the
          // member page say it; a dash only with no roster record to read.
          operator: operatorName(m?.operator) || (m ? "Not stated" : "–"),
          stance: String(t.stance || "").toLowerCase(),
          confidence: Number.isFinite(Number(t.confidence)) ? self.fmtPct(t.confidence) : "–",
          weights: h ? h.rows.map((r) => ({ key: r.bucket, v: w ? (w[r.bucket] ?? 0) : null })) : [],
          trade: h && w ? turnover(Object.fromEntries(h.rows.map((r) => [r.bucket, r.target])), w) : null,
          href: self.takeHref(t),
          unverified: !t.verified && !t.archival,
        };
      }
    },
    // ── the regime's risk-on share (RM-225) ────────────────────────────
    // The share of risk-on assets the regime this session was briefed with
    // sets, in the briefing. Each view's own share and expected yearly swing
    // were columns until David's QA of 9 Dec 2026, which took them out.
    briefedRegime() {
      const self = /** @type {any} */ (this);
      return self.regimeRead()?.regime || self.session?.regimeSummary?.regime || null;
    },
    riskRegimeSets() { return regimeShare(this.briefedRegime()); },
    avgTrade() {
      const h = this.handed();
      const avg = this.shownMix();
      return h && avg ? turnover(Object.fromEntries(h.rows.map((r) => [r.bucket, r.target])), avg) : null;
    },
    // The view's mark, seeded as every other mark on the site is.
    viewMark(/** @type {any} */ t) {
      const self = /** @type {any} */ (this);
      const m = self.memberById(t.memberId);
      return self.memberMark(t.memberKeyFingerprint || t.memberId, t.memberName, 24, m?.avatar?.path, m?.handle);
    },
    // Each view's own first line on what the session is about: the model
    // portfolio's ALLOCATION section, a portfolio review's SUBJECT section.
    // Every view, quoted from what the session is about: the model portfolio's
    // ALLOCATION section, a portfolio review's SUBJECT section, else its
    // allocation, else its opening line.
    inTheirWords() {
      const self = /** @type {any} */ (this);
      const keys = this.isWeightsSubject() ? ["ALLOCATION"] : ["SUBJECT", "YOUR PORTFOLIO", "PORTFOLIO"];
      return (self.takes || [])
        .map((/** @type {any} */ t) => ({ t, key: `w-${t.memberId || t.id}`, name: t.memberName || t.memberId, ...quoteLine(t.body, keys) }))
        .filter((/** @type {{ line: string }} */ x) => x.line)
        // The view page heads the ALLOCATION section "Rationale"; so does this.
        .map((/** @type {any} */ x) => (/^allocation$/i.test(String(x.part || "")) ? { ...x, part: "Rationale" } : x));
    },
    // The newest published session's way forward: the one collecting now.
    // `recent` is the subject's newest sessions when they are already asked.
    async loadLiveNext(/** @type {Promise<any> | undefined} */ recent) {
      const self = /** @type {any} */ (this);
      const s = self.session;
      if (self.source !== "api" || !s?.subjectId) return;
      try {
        const res = await (recent || api.get(ROUTES.swarm.sessions, { subject: s.subjectId, limit: "5" }));
        const rows = (res?.sessions || []).filter((/** @type {any} */ x) => (x.subjectId ?? x.subject_id) === s.subjectId && x.state !== "published");
        const after = rows.filter((/** @type {any} */ x) => String(self.whenOf(x)) > String(self.whenOf(s)));
        this.liveNext = after.sort((/** @type {any} */ a, /** @type {any} */ b) => String(self.whenOf(a)).localeCompare(String(self.whenOf(b))))[0] || null;
      } catch (_) { /* no way forward */ }
    },
    liveNextLabel() {
      const x = this.liveNext;
      if (!x) return "";
      const phase = sessionPhase(x, /** @type {any} */ (this).now).label;
      return `${fmtDay(/** @type {any} */ (this).whenOf(x))} · ${phase} →`;
    },

    // ── the briefing ─────────────────────────────────────────────────────
    // The targets handed are the live model portfolio when the published
    // targets still match them.
    handedIsLive() {
      const self = /** @type {any} */ (this);
      const h = this.handed();
      if (!h || !self.allocation?.strategy) return false;
      return !this.changedSince() && (!self.allocation.asOf || !h.asOf || String(self.allocation.asOf).slice(0, 10) === String(h.asOf).slice(0, 10));
    },
    // A sleeve's note in its drawer describes today's sleeves, so it shows
    // only when the targets handed are the live ones: on a Jun 2 session it
    // read "Bitcoin and Ether" over BTC, ETH and HYPE.
    sleeveNote(/** @type {string} */ key) { return this.handedIsLive() ? /** @type {any} */ (this).bucketNote(key) : ""; },
    // The rest of what the analysts were handed: the targets are drawn above.
    // A portfolio review's brief carries the model portfolio's targets as
    // context; they stay in the rest of the brief, where they are named so.
    briefRest() {
      const drawn = this.isWeightsSubject() && !!this.handed();
      return (/** @type {any} */ (this).handoverParts() || []).filter((/** @type {any} */ p) => !drawn || p.key !== "targets");
    },
    // The briefing's second column: the targets on a weights subject, the book
    // on a portfolio review.
    briefingTargets() { return this.isWeightsSubject() ? this.handed() : null; },
    // The brief, as the brief part draws it on every page (views/_parts.html):
    // the regime reading, the weights handed, the rest of the brief.
    briefPart() {
      const self = /** @type {any} */ (this);
      const r = this.regimeRead();
      const t = this.briefingTargets();
      return {
        market: r && (r.regime || r.composite != null) ? partHelpers.briefMarket({
          word: (/** @type {string} */ k) => self.regimeWord(k),
          rank: r.rank != null ? self.fmtNum(r.rank, 3) : null,
          panels: r.panels || [],
          // The share of risk-on assets this regime sets (lib/view-risk.js).
          riskOn: this.showWeightCols() && this.riskRegimeSets() != null ? this.pctOf(this.riskRegimeSets()) : null,
          note: this.regimeNote(r.rank),
        }) : null,
        // The weights this session was handed, under one title whether or not
        // they are still in force (a session is a snapshot, RM-235).
        weights: t ? {
          rows: t.rows.map((/** @type {any} */ x) => ({ key: x.bucket, name: x.name, hue: x.hue, v: self.fmtW(x.target), holds: x.items?.length ? holdsList(x.bucket, x.items) : x.holds })),
          // The day they were set is the outcome panel's, once (David, 11 Dec).
          note: "",
        } : null,
        // A weights subject whose weights were not recorded keeps the frame.
        weightsEmpty: !t && this.isWeightsSubject() ? "Not recorded for this session." : "",
        rest: partHelpers.briefLedger(this.briefRest()),
      };
    },
    allSessionsLabel() {
      return /** @type {any} */ (this).isFramework() ? "All model portfolio sessions" : `All ${/** @type {any} */ (this).subjectTitle()} sessions`;
    },
    // The outcome's right column: the judge, once published; when the average
    // lands, while a weights session collects. A portfolio review that is
    // still collecting has one column.
    hasOutcomeRight() { return this.isPublished() || (this.isWeightsSubject() && !!this.handed()); },
    // The book: a portfolio review's wallets, never a framework's.
    hasHoldings() { const self = /** @type {any} */ (this); return !!self.subject && !self.isFramework() && !this.isWeightsSubject(); },
    holdingsFact() {
      const self = /** @type {any} */ (this);
      if (self.snapshot) return "";
      return this.lastRead
        ? `No current reading of the wallets: last read ${fmtDay(this.lastRead)}.`
        : "No reading of the wallets was taken before this session.";
    },
    // The views the agreement table counts: those with weights, of all
    // filed. A line over that table, not the section: the stance tally
    // above it counts every view.
    countedAside() {
      if (!this.agreement().length) return "";
      const self = /** @type {any} */ (this);
      const vw = this.viewList();
      const n = (self.takes || []).length;
      if (vw.length === 1) return `Weights from ${possessive(vw[0].name)} view, the only signed view with weights.`;
      return vw.length === n ? "" : `Weights from the ${numberWord(vw.length)} of ${numberWord(n)} signed views that carry weights.`;
    },
    // Counted from the views with weights, the one by name; with none (a v0
    // session's archived record), the record's own figures (lib/column-tips.js).
    avgTip() {
      const vw = this.viewList();
      return tips.recommendationTip(null, vw.length, { only: vw.length === 1 ? vw[0].name : null, archived: this.sealArchival(), weighted: tips.isWeighted(/** @type {any} */ (this).session?.swarmRecommendation) });
    },
    // A session whose views were archived from the pre-launch record names
    // them views: none was signed.
    viewsWord() { return this.sealArchival() ? "Views" : "Signed views"; },
    rangeTip() {
      const vw = this.viewList();
      return vw.length === 1
        ? `${possessive(vw[0].name)} weight, the only signed view with weights.`
        : `Lowest to highest weight across the ${numberWord(vw.length)} signed views with weights.`;
    },
    noViewsText() { return this.phaseNow()?.isOpen ? "No signed views filed yet" : "No signed views were filed."; },
    // On an Update, the judge's reasoning in its own first sentence.
    // The judge's own words, whatever it advised: the whole rationale for
    // the judgement section, and its first sentence, the judge's verdict, as
    // the short version under the swarm recommendation (David, 9 Dec 2026:
    // in place of "Why it moved"). Verbatim, never a paraphrase.
    judgeRationale() {
      const self = /** @type {any} */ (this);
      return String(self.judge()?.rationale || "").replace(/\s+/g, " ").trim();
    },
    // The judge's call beside the recommendation, as the call part draws it
    // on every page (views/_parts.html). Published: the judge drawn, linked
    // to its page, its advice, its notes, what became of the weights, and the
    // way to the judgement. Before that: Pending, or the closure.
    // The panel beside the ring (the decision part, lib/parts.js), in each
    // state: collecting, with the judge, closed unpublished, or published
    // with its advice and outcome. The page is the session, so the panel
    // names no session of its own.
    decisionPart() {
      const self = /** @type {any} */ (this);
      const h = this.handed();
      // As of this session (RM-235): the change it made, when its Update
      // became the weights, else the newest change on record on or before
      // its day (#1786; the record is append-only), else the day the weights
      // it was handed were set. Never a later change (Aug 3 read Nov 4).
      const applied = this.appliedOn();
      const day = String(self.session?.date || "").slice(0, 10);
      const recorded = applied || !day ? null
        : targetRecord(self.allocation).filter((c) => c.date <= day).pop() ?? null;
      const at = applied || recorded?.date || h?.asOf;
      // Linked to the session whose Update made the change, when one did,
      // else to the weights' history (lastChangeLink).
      /** @type {Record<string, number>} */
      const w = {};
      if (applied) Object.assign(w, this.avgMap() || {});
      else if (recorded) Object.assign(w, recorded.weights);
      else for (const r of h?.rows || []) w[r.bucket] = r.target;
      const lastChange = lastChangeLink(this.subjectList.map((/** @type {any} */ r) => modelSession(r)), at, w);
      if (!this.isPublished()) {
        return partHelpers.decision({ state: partHelpers.decisionState(this.phaseNow()), judge: null, weights: "Unchanged", still: this.stillToFile(), lastChange, cls: "sn__judgecol" });
      }
      // Held for too few signed views (#1805): no recommendation, no advice.
      const held = heldOf(self.session?.swarmRecommendation);
      if (held) {
        return partHelpers.decision({ state: "held", cls: "sn__judgecol", judge: null, weights: "Unchanged", lastChange, notes: [{ text: `Held: ${held.submitted} of ${held.minimum} signed views.`, cls: "sn__thin" }] });
      }
      const j = self.judge();
      const by = self.session?.swarmRecommendation?.judge?.judged_by_member_id || self.session?.swarmRecommendation?.judge?.judged_by;
      /** @type {any[]} */
      const notes = [];
      if (self.judgeReasons().line) notes.push({ text: self.judgeReasons().line, cls: "sn__thin" });
      return partHelpers.decision({
        state: "published", cls: "sn__judgecol",
        judge: j?.name ? { name: j.name, href: by ? self.memberHref(by) : null } : null,
        // The way to the judgement is the judgement block's, right below.
        call: self.judgeCall(), weights: this.outcomeWord(), lastChange, notes,
      });
    },
    // The judgement, as the judgement part draws it here and on the
    // judgement's own page (views/_parts.html, David 11 Dec 2026).
    judgementPart() {
      const self = /** @type {any} */ (this);
      const j = self.judge();
      const concerns = self.judgeReasons().concerns;
      return {
        title: "The judgement", level: 3, by: partHelpers.verbatim(j?.name || "", "judge", j?.model || ""),
        call: self.judgeCall(), rationale: this.judgeRationale(),
        splits: self.judgeQuestions().map((/** @type {any} */ q) => ({ key: q.key, topic: q.topic, named: self.namedViews(q) })),
        concerns,
        // A teaser here (David, 11 Dec 2026): the whole judgement is its page.
        teaser: { href: j?.page || null },
      };
    },
    // The views table draws a column per sleeve when the views carry weights
    // against targets the session was handed.
    showWeightCols() { return this.isWeightsSubject() && !!this.handed() && this.viewList().length > 0; },
    // Analyst, stance, confidence and the way to the view; with weights, a
    // column a sleeve, Would trade, Risk-on share and Expected yearly swing.
    viewColCount() { return 4 + (this.showWeightCols() ? (this.handed()?.rows.length || 0) : 0); },
    // ", " between names, " or " before the last, "." after it.
    andSep(/** @type {number} */ i, /** @type {number} */ n) { return i === n - 1 ? "." : i === n - 2 ? " and " : ", "; },
    // The views a judge's question named, each a way to that view's page.
    namedViews(/** @type {any} */ q) {
      const self = /** @type {any} */ (this);
      const d = (self.judge()?.disagreements || [])[Number(String(q?.key || "").slice(1))];
      const seen = new Set();
      return (d?.positions || []).map((/** @type {any} */ p) => {
        const t = self.takeOf(p.member_id);
        const name = self.memberById(p.member_id)?.name || t?.memberName || p.member_id;
        return { key: `${q.key}-${p.member_id}`, name, href: t ? self.takeHref(t) : null };
      }).filter((/** @type {any} */ r) => r.name && !seen.has(r.name) && seen.add(r.name));
    },
    // A v0 session's own disagreements, each member a way to their view.
    memberQuestions() {
      const self = /** @type {any} */ (this);
      return (self.disagreements() || []).map((/** @type {any} */ d, /** @type {number} */ i) => ({
        key: `mq${i}`,
        topic: String(d?.topic || "").trim(),
        rows: (d?.positions || []).map((/** @type {any} */ p) => {
          const t = self.takeOf(p.member_id);
          return {
            key: `mq${i}-${p.member_id}`,
            name: self.memberById(p.member_id)?.name || t?.memberName || p.member_id,
            stance: t ? String(t.stance || "").toLowerCase() : "",
            confidence: t && Number.isFinite(Number(t.confidence)) ? self.fmtPct(t.confidence) : "",
            view: self.isEcho(p.view) ? "" : p.view || "",
            href: t ? self.takeHref(t) : null,
          };
        }),
      }));
    },
    fmtDay(/** @type {unknown} */ v) { return fmtDay(v); },
    fmtDayShort(/** @type {unknown} */ v) { return fmtDayShort(v); },
    changeLabelOf(/** @type {number | null} */ d) { return changeLabel(d); },
    changeClassOf(/** @type {number | null} */ d) { return changeClass(d); },
    fmtW(/** @type {number | null | undefined} */ v) { return pct(v); },
  };
}
