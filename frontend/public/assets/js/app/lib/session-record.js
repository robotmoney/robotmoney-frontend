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
//   average   swarmRecommendation.weights: the plain mean of the signed views'
//             weights, each view counting the same.
//   views     takes[]: stance, confidence, weights, body, verified.
//   advice    swarmRecommendation.release_safety ("safe" reads Update).
//   previous  the subject's published session before this one, read once.
import { BUCKET_ORDER, bucketHue, bucketLabel, bucketRank, assetLabel } from "./session-summary.js";
import { holdsLine, fmtDay, fmtDayShort } from "./model-portfolio.js";
import { weightMap, turnover } from "./swarm-average.js";
import { mixRows, segLabel, segClass, barLabel } from "./mix-bars.js";
import { weightDelta, changeLabel, changeClass, fmtPctTrim } from "./weight-change.js";
import { ADVICE_TIP, adviceCall, adviceOf, analystAbsent, analystSeats, isJudge, seatsToFile } from "./judgements.js";
import { SWARM_VIEW_TIP, ANALYST_STANCE_TIP } from "./stance.js";
import { operatorName, isHouseOperator, HOUSE_OPERATOR } from "./operator.js";
import { quoteOf } from "./view-sections.js";
import { viewRisk, loadRiskModel } from "./view-risk.js";
import { sessionPhase } from "./session-phase.js";
import { timeLeft } from "./relative-time.js";
import { api, ROUTES, path } from "./api.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];

/** "six", "twelve", "14". @param {number} n */
// The regime note on every briefing (RM-225, canvas of 1 Dec).
export const REGIME_NOTE = "Composite and panels on a 0 to 1 scale: each index is a weighted mean of its indicators' percentile ranks. As handed to this session.";
export const REGIME_NOTE_RANK = "The composite averages the three panels, each a weighted mean of its indicators' percentile ranks, 0 to 1. Its rank among every day since 2018 sets the regime: risk-off below 0.33, risk-on above 0.67. As handed to this session.";

export const numberWord = (n) => WORDS[n] ?? String(n);
/** "Six". @param {number} n */
export const NumberWord = (n) => { const w = numberWord(n); return w[0].toUpperCase() + w.slice(1); };

/** "Athena", "Athena and Woon", "Athena, Woon and Noop". @param {string[]} names */
export function listNames(names) {
  const n = names.filter(Boolean);
  return n.length < 2 ? n.join("") : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
}

/** "Woon's", "Minds by Animoca Brands'". @param {string} name */
export const possessive = (name) => (/s$/i.test(String(name)) ? `${name}'` : `${name}'s`);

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

// ── the targets the session was handed ──────────────────────────────────────

/**
 * @typedef {{ bucket: string, name: string, hue: string, target: number,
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
    rows.push({ bucket, name: bucketLabel(b.name || b.id), hue: bucketHue(served, i), target: Math.round(w * 1e6) / 1e4, items, holds: holdsLine(bucket, items) });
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
    let apart = [];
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
      /** @type {Record<string, string>} */
      const verb = { up: "raises it to", down: "cuts it to", hold: "holds it at" };
      apart = vals.filter((v) => dirOf(v.w) !== dir).map((v) => `${v.name} ${verb[dirOf(v.w)]} ${pct(v.w)}`);
    }
    const shown = apart.length > 2 ? [...apart.slice(0, 2), `${numberWord(apart.length - 2)} more`] : apart;
    return {
      key: r.bucket, name: r.name, hue: r.hue, target: r.target,
      range: n ? (tenth(min) === tenth(max) ? pct(min) : `${pct(min)} to ${pct(max)}`) : "–",
      most: n ? most : "–",
      apart: n > 1 ? (shown.length ? listNames(shown) : "None") : "–",
    };
  });
}

// ── what moved since the previous session ───────────────────────────────────

// Each sleeve's move in the swarm average, largest first, said through the
// analysts who filed both times and moved it by half a point or more; then who
// filed the same weights, and whether the same analysts filed.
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
    const groups = [];
    for (const m of shown) {
      const verb = m.now > m.was ? "lifted it" : "cut it";
      const last = groups[groups.length - 1];
      const phrase = `from ${pct(m.was)} to ${pct(m.now)}`;
      if (last && last.verb === verb) last.parts.push(`${m.name} ${phrase}`);
      else groups.push({ verb, parts: [`${m.name} ${verb} ${phrase}`] });
    }
    let text = groups.map((g) => listNames(g.parts)).join("; ");
    if (movers.length > shown.length) text += `; ${numberWord(movers.length - shown.length)} more moved it less`;
    if (!text) text = "No analyst who filed both times moved it; who filed did.";
    return { key, name, d, text: `${text}.`.replace(/\.\.$/, ".") };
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
  return { lines, same, joined, left, sameRoster: !joined.length && !left.length, count: views.length };
}

// ── a view in its own words ─────────────────────────────────────────────────

// What to quote from a view (lib/view-sections.js, the one parser every page
// reads sections with): the first line of the first section named, else of its
// ALLOCATION, else its opening line. Never empty when the view has text, so no
// view is left out for how its analyst formats it. `part` names what was
// quoted, so a view with no sections reads as its own opening words.
/** @param {string} body @param {string[]} keys */
export function quoteLine(body, keys) {
  const q = quoteOf(body, keys, 1);
  const line = String(q.lines[0] || "")
    .replace(/^([-*•]|\d+[.)])\s+/, "").replace(/\*\*|__/g, "")
    .replace(/(^|\s)[*_](\S[^*_]*\S)[*_](?=\s|$|[.,;:])/g, "$1$2").trim();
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
    confidenceTip: "How sure the analyst says it is, 0 to 100%. Its own rating, not a probability we measure.",
    tradeTip: "Share of the portfolio that would trade to reach these weights: half the summed sleeve differences.",
    compositeTip: "The mean of the macro, on-chain and equity factor indices, 0 to 1, as this session recorded it.",
    /** The subject's published session before this one, with its views. @type {any} */
    previous: null,
    /** The day of the newest genuine reading of the wallets on or before the session. @type {string | null} */
    lastRead: null,
    /** Names the roster no longer holds, read from the member route; null for a former member. @type {Record<string, any>} */
    extraNames: {},
    /** The subject's session collecting after this one, when this is its newest published. @type {any} */
    liveNext: null,

    // ── the head ─────────────────────────────────────────────────────────
    kindWord() {
      const t = /** @type {any} */ (this).subject?.source?.type;
      return t === "framework" ? "Model portfolio" : t === "vault_tvl" ? "Vault" : "Portfolio";
    },
    phaseNow() { const s = /** @type {any} */ (this).session; return s ? sessionPhase(s, /** @type {any} */ (this).now) : null; },
    isPublished() { return /** @type {any} */ (this).session?.state === "published"; },
    // "25 Nov 2026 · opened 12:52 UTC · published 26 Nov, 13:07 UTC".
    whenLine() {
      const self = /** @type {any} */ (this);
      const s = self.session;
      if (!s) return "";
      // The day it opened (issue 1081), else the day it published, else its
      // date; never the day its row was created.
      const parts = [fmtDay(self.whenOf(s))];
      if (s.openedAt && self.source === "api") parts.push(`opened ${clockTime(s.openedAt)}`);
      // The window's close is the facts row's, stated once there.
      if (s.publishedAt) parts.push(`published ${dayTime(s.publishedAt)}`);
      return parts.join(" · ");
    },
    // "6 of 9": views filed, of the analysts seated for it. An open window
    // counts against the analysts seated now.
    viewsFiled() {
      const n = (/** @type {any} */ (this).takes || []).length;
      const seats = this.seatCount();
      return seats ? `${n}/${seats}` : String(n);
    },
    seatCount() {
      const self = /** @type {any} */ (this);
      return this.isPublished()
        ? analystSeats(self.session?.swarmRecommendation, self.members)
        : (self.members || []).filter((/** @type {any} */ m) => !isJudge(m) && (m.status ?? "active") === "active").length;
    },
    // While the window is open, the seats with no view yet, as a count
    // (lib/judgements.js seatsToFile: names wait on #1802).
    seatsOpenLine() {
      if (this.isPublished() || !this.phaseNow()?.isOpen) return "";
      return seatsToFile((this.seatCount() || 0) - (/** @type {any} */ (this).takes || []).length);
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
    avgMap() { return weightMap(/** @type {any} */ (this).session?.swarmRecommendation?.weights); },
    // The bars and the explorer: the targets handed and the swarm average. The
    // breakdown shows the swarm's split inside a sleeve when the record carries
    // one (a v0 session), else what the targets hold there.
    explorerRows() {
      const self = /** @type {any} */ (this);
      const h = this.handed();
      const avg = this.avgMap();
      if (!h || !avg) return [];
      const within = new Map((self.withinBucketWeights() || []).map((/** @type {any} */ w) => [String(w.bucket).toLowerCase().replace(/[^a-z0-9]/g, ""), w]));
      return mixRows(h.rows, avg).map((row) => {
        // A sleeve the session published no weight for has none: never a
        // move to zero the swarm did not make.
        const r = row.key in avg ? row : { ...row, other: null, d: null };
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
    },
    hasBook() { return false; },
    segLabel(/** @type {number} */ v) { return segLabel(v); },
    segClass(/** @type {number | null} */ v) { return segClass(v); },
    barLabel(/** @type {any[]} */ rows, /** @type {"target" | "other"} */ f) { return barLabel(rows, f); },
    /** @param {number | null | undefined} v */
    pctOf(v) { return v == null ? "–" : `${Number(v).toFixed(1)}%`; },
    // The outcome table: each sleeve's target, the swarm average, the
    // difference, and the move since the previous session's average.
    outcomeRows() {
      const prev = this.previous?.avg || null;
      return this.explorerRows().map((r) => ({
        ...r,
        since: prev ? weightDelta(tenth(r.other ?? 0), tenth(prev[r.key] ?? 0)) : null,
      }));
    },
    prevDate() { return this.previous ? fmtDayShort(/** @type {any} */ (this).whenOf(this.previous.session)) : ""; },
    tradeLine() {
      const h = this.handed();
      const avg = this.avgMap();
      if (!h || !avg) return "";
      const share = turnover(Object.fromEntries(h.rows.map((r) => [r.bucket, r.target])), avg);
      if (share == null) return "";
      return share < 0.05 ? "The swarm average matches them." : `Moving to the swarm average would trade ${pct(share)} of the portfolio.`;
    },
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
    outcomeLead() {
      const self = /** @type {any} */ (this);
      const h = this.handed();
      if (!h) return "";
      if (!this.isPublished()) return `The targets in force stay at ${slashes(h.rows)} while this session collects.`;
      const changed = this.changedSince();
      const set = h.asOf ? `, set ${fmtDay(h.asOf)}` : "";
      if (changed) return `This session was handed ${slashes(h.rows)}${set}. The targets in force changed on ${fmtDay(changed)}.`;
      return [
        `The targets in force stay at ${slashes(h.rows)}${set}.`,
        this.tradeLine(),
      ].filter(Boolean).join(" ");
    },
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
      const concerns = (Array.isArray(rs.concerns) ? rs.concerns : []).map((/** @type {unknown} */ c) => String(c ?? "").trim()).filter(Boolean);
      return { line: "", concerns, thin: false };
    },
    concernsLead() {
      const r = this.judgeReasons();
      const n = r.concerns.length;
      if (!n) return "";
      const what = `${n === 1 ? "concern" : "concerns"}, as recorded:`;
      if (this.judgeCall()?.key !== "hold") return `With ${numberWord(n)} ${what}`;
      return r.thin ? `${NumberWord(n)} more ${what}` : `Set by ${numberWord(n)} ${what}`;
    },
    // No judgement on a published session: not yet, or never.
    noJudgementLine() {
      const self = /** @type {any} */ (this);
      const at = Date.parse(self.session?.publishedAt || "");
      const recent = Number.isFinite(at) && self.now - at < 24 * 3600 * 1000;
      const what = this.hasWeights() ? "The swarm average is published without advice." : "The session is published without advice.";
      return recent ? `The judgement for this session has not been recorded yet. ${what}` : "No judge advised on this session.";
    },

    // ── where they agree ─────────────────────────────────────────────────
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
    // Only with something to show: a heading over nothing reads as a failure.
    hasAgreement() {
      const self = /** @type {any} */ (this);
      return this.isPublished() && (this.agreement().length > 0 || this.judgeQuestions().length > 0
        || self.consensusItems().length > 0 || self.disagreements().length > 0 || self.showSynthesis());
    },
    // The swarm average alone, when the session has no targets to measure it
    // against: none were recorded, or the only ones published came after it.
    avgOnlyRows() {
      const avg = this.avgMap();
      if (!avg || this.handed()) return [];
      return Object.keys(avg).sort((a, b) => bucketRank(a) - bucketRank(b))
        .map((key) => ({ key, label: bucketLabel(key), hue: bucketHue(key), other: avg[key] }));
    },
    avgOnlyNote() {
      const self = /** @type {any} */ (this);
      const asOf = self.allocationAsOf ? self.allocationAsOf() : null;
      return self.targetPostdatesSession && self.targetPostdatesSession() && asOf
        ? `The targets published on ${fmtDay(asOf)} came after this session, so it is not measured against them.`
        : "No targets were recorded for this session, so it is not measured against any.";
    },

    // ── what moved since the previous session ────────────────────────────
    async loadPrevious(/** @type {any} */ ref) {
      const self = /** @type {any} */ (this);
      if (!ref?.id || self.source !== "api" || !this.isPublished() || !this.hasWeights()) return;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(ref.id))) return;
      try {
        const d = await api.get(path(ROUTES.swarm.sessionById, { id: ref.id }));
        const avg = weightMap(d?.session?.swarmRecommendation?.weights ?? d?.session?.swarm_recommendation?.weights);
        if (!avg) return;
        const views = (d?.takes || [])
          .map((/** @type {any} */ t) => ({ id: t.memberId || t.member_id || t.id, name: t.memberName || t.member_name || t.memberId, w: weightMap(t.weights) || {} }))
          .filter((/** @type {View} */ v) => Object.keys(v.w).length);
        this.previous = { session: { ...ref, ...(d?.session || {}) }, avg, views };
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
      const parts = [];
      if (m.same.length) parts.push(`${listNames(m.same)} filed the same weights as on ${d}.`);
      if (m.sameRoster) parts.push(`The same ${numberWord(m.count)} analysts filed both times.`);
      else {
        if (m.joined.length) parts.push(`${listNames(m.joined)} filed this time and not on ${d}.`);
        if (m.left.length) parts.push(`${listNames(m.left)} filed on ${d} and not this time.`);
      }
      return parts.join(" ");
    },

    // ── the analysts' views ──────────────────────────────────────────────
    viewRowsAll() { return (/** @type {any} */ (this).takes || []).map((/** @type {any} */ t) => this.viewRowOf(t)); },
    // One view's row: keyed by the template on the member (issue #573), so a
    // revision never adds a second row for the same member.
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
          operator: operatorName(m?.operator) || "–",
          stance: String(t.stance || "").toLowerCase(),
          confidence: Number.isFinite(Number(t.confidence)) ? self.fmtPct(t.confidence) : "–",
          weights: h ? h.rows.map((r) => ({ key: r.bucket, v: w ? (w[r.bucket] ?? 0) : null })) : [],
          trade: h && w ? turnover(Object.fromEntries(h.rows.map((r) => [r.bucket, r.target])), w) : null,
          href: self.takeHref(t),
          unverified: !t.verified && !t.archival,
        };
      }
    },
    // ── risk against the recommendation (RM-225, 2 Dec) ─────────────────
    // Each signed view's risk-on share, against the share the regime it was
    // briefed with sets, and its expected yearly swing, worked out from its
    // weights (lib/view-risk.js). The covariance is read only here.
    /** @type {{ assets: string[], cov: number[][], asof: string | null } | null} */
    riskModel: null,
    /** @type {string | null} */
    riskFocus: null,
    riskOnTip: "The weights outside the risk-off sleeve. The briefed regime sets 5%, 50% or 95%.",
    swingTip: "The yearly swing these weights would have had over the past year. The risk-off sleeve counts as cash.",
    async loadRisk() {
      const self = /** @type {any} */ (this);
      if (!self.riskModel) self.riskModel = await loadRiskModel();
    },
    briefedRegime() {
      const self = /** @type {any} */ (this);
      return self.regimeRead()?.regime || self.session?.regimeSummary?.regime || null;
    },
    riskRows() {
      const self = /** @type {any} */ (this);
      const reg = this.briefedRegime();
      return this.viewList().map((v) => ({ key: v.id, name: v.name, ...viewRisk(v.w, reg, self.riskModel) }));
    },
    riskAvg() {
      const self = /** @type {any} */ (this);
      return viewRisk(this.avgMap(), this.briefedRegime(), self.riskModel);
    },
    riskRegimeSets() { return this.riskAvg().regimeSets; },
    // The swing axis: to the next 5% past the widest swing, 10% at least.
    riskScale() {
      const all = [...this.riskRows().map((r) => r.swing), this.riskAvg().swing].filter((v) => v != null);
      return Math.max(10, Math.ceil((Math.max(0, ...all) + 0.5) / 5) * 5);
    },
    riskAt(/** @type {number | null} */ swing) { return swing == null ? 0 : Math.min(100, (swing / this.riskScale()) * 100); },
    // Dots that would touch step into lanes above and below the track, so no
    // view hides another: 3.5% apart at least, a 12px dot on a phone's track.
    // { key: vertical offset in px } for one track.
    riskLanes(/** @type {"riskOn" | "swing"} */ field) {
      const pos = this.riskRows().filter((r) => r[field] != null)
        .map((r) => ({ key: r.key, x: field === "swing" ? this.riskAt(r.swing) : Number(r.riskOn) }))
        .sort((a, b) => a.x - b.x);
      const OFFSETS = [0, -14, 14, -28, 28, -42, 42];
      /** @type {number[]} */
      const ends = [];
      /** @type {Record<string, number>} */
      const out = {};
      for (const p of pos) {
        let lane = ends.findIndex((end) => p.x - end >= 3.5);
        if (lane < 0) { lane = ends.length; ends.push(p.x); } else ends[lane] = p.x;
        out[p.key] = OFFSETS[Math.min(lane, OFFSETS.length - 1)];
      }
      return out;
    },
    // The track's height: its dots' lanes, and room for the regime's label.
    riskTrackH(/** @type {"riskOn" | "swing"} */ field) {
      const lanes = Object.values(this.riskLanes(field)).map((v) => Math.abs(v));
      return 32 + 2 * Math.max(0, ...lanes);
    },

    riskReadout() {
      const rows = this.riskRows();
      const self = /** @type {any} */ (this);
      const f = rows.find((r) => r.key === self.riskFocus);
      const r = f || this.riskAvg();
      const parts = [f ? f.name : "Swarm average"];
      if (r.riskOn != null) parts.push(`${this.pctOf(r.riskOn)} risk-on`);
      if (r.swing != null) parts.push(`${this.pctOf(r.swing)} expected yearly swing`);
      return parts.join(" · ");
    },
    avgTrade() {
      const h = this.handed();
      const avg = this.avgMap();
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
    wordsHead() { return "In their words · the first line of each view, as filed"; },
    // Every view, quoted from what the session is about: the model portfolio's
    // ALLOCATION section, a portfolio review's SUBJECT section, else its
    // allocation, else its opening line.
    inTheirWords() {
      const self = /** @type {any} */ (this);
      const keys = this.isWeightsSubject() ? ["ALLOCATION"] : ["SUBJECT", "YOUR PORTFOLIO", "PORTFOLIO"];
      return (self.takes || [])
        .map((/** @type {any} */ t) => ({ t, key: `w-${t.memberId || t.id}`, name: t.memberName || t.memberId, ...quoteLine(t.body, keys) }))
        .filter((/** @type {{ line: string }} */ x) => x.line);
    },
    // Ours, among the views, and the seated analysts who filed none.
    ownNames() {
      const self = /** @type {any} */ (this);
      return (self.takes || []).filter((/** @type {any} */ t) => isHouseOperator(self.memberById(t.memberId)?.operator)).map((/** @type {any} */ t) => t.memberName || t.memberId);
    },
    viewsNote() {
      const self = /** @type {any} */ (this);
      const n = (self.takes || []).length;
      if (!n) return "";
      const own = this.ownNames();
      if (!this.isPublished()) {
        return `Each view is public as soon as it is filed.${own.length ? ` ${NumberWord(own.length)} of the ${numberWord(n)} so far ${own.length === 1 ? "comes" : "come"} from ${possessive(HOUSE_OPERATOR)} own analysts.` : ""}`;
      }
      if (!own.length) return "";
      const share = own.length === n ? (n === 1 ? "The one view" : `All ${numberWord(n)} views`) : `${NumberWord(own.length)} of ${numberWord(n)} views`;
      return `${share} came from ${possessive(HOUSE_OPERATOR)} own analysts: ${listNames(own)}.`;
    },
    // Who could have filed and did not: by roster name, else by the member
    // route's, else as a former member. Never a raw id.
    absentRefs() {
      const self = /** @type {any} */ (this);
      if (!this.isPublished()) return [];
      const ids = analystAbsent(self.session?.swarmRecommendation, self.members);
      const named = [];
      let former = 0;
      for (const id of ids) {
        const m = self.memberById(id);
        const x = this.extraNames[id];
        if (m) named.push({ id, name: m.name || id, href: self.memberHref(id) });
        else if (x) named.push({ id, name: x.name, href: `/swarm/members/${encodeURIComponent(x.handle || id)}` });
        // Still being looked up: left out until the member route answers.
        else if (x === null || self.source !== "api") former += 1;
      }
      if (former) named.push({ id: "former", name: former === 1 ? "a former member" : `${numberWord(former)} former members`, href: null });
      return named;
    },
    async loadAbsentNames() {
      const self = /** @type {any} */ (this);
      if (self.source !== "api") return;
      const ids = analystAbsent(self.session?.swarmRecommendation, self.members).filter((/** @type {string} */ id) => !self.memberById(id));
      if (!ids.length) return;
      const out = { ...this.extraNames };
      await Promise.all(ids.map(async (/** @type {string} */ id) => {
        try {
          const r = await api.get(path(ROUTES.swarm.member, { id }));
          const m = r?.member || r;
          out[id] = m?.name ? { name: m.name, handle: m.handle || null } : null;
        } catch (_) { out[id] = null; }
      }));
      this.extraNames = out;
    },
    // The newest published session's way forward: the one collecting now.
    async loadLiveNext() {
      const self = /** @type {any} */ (this);
      const s = self.session;
      if (self.source !== "api" || !s?.subjectId) return;
      try {
        const res = await api.get(ROUTES.swarm.sessions, { subject: s.subjectId, limit: "5" });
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
    handedNote() {
      const h = this.handed();
      if (!h) return "";
      const set = h.asOf ? `Set ${fmtDay(h.asOf)}.` : "";
      const live = this.handedIsLive() ? " The live model portfolio." : "";
      return `${set}${live} In the brief and in the analysts' own words these sleeves are Conservative DeFi Yield, Protocol Tokens, Real World Assets and Hard Assets.`.trim();
    },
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
    // The views the agreement counts: those with weights, of all filed.
    countedAside() {
      if (!this.agreement().length) return "";
      const self = /** @type {any} */ (this);
      const vw = this.viewList();
      const n = (self.takes || []).length;
      if (vw.length === 1) return `Counted from ${possessive(vw[0].name)} view, the only one with weights`;
      return vw.length === n ? `Counted from the ${numberWord(n)} views` : `Counted from the ${numberWord(vw.length)} views with weights, of ${numberWord(n)}`;
    },
    avgTip() {
      const vw = this.viewList();
      return vw.length === 1
        ? `${possessive(vw[0].name)} weights, the only view with weights.`
        // No views read yet (or none with weights): no count, never "the no signed views".
        : `The mean of the ${vw.length ? `${numberWord(vw.length)} ` : ""}signed views' weights, sleeve by sleeve. Each view counts the same.`;
    },
    rangeTip() {
      const vw = this.viewList();
      return vw.length === 1
        ? `${possessive(vw[0].name)} weight, the only view with weights.`
        : `Lowest to highest weight across the ${numberWord(vw.length)} signed views with weights.`;
    },
    noViewsText() { return this.phaseNow()?.isOpen ? "No signed views filed yet" : "No signed views were filed."; },
    // On an Update, the judge's reasoning in its own first sentence.
    updateQuote() {
      const self = /** @type {any} */ (this);
      if (this.judgeCall()?.key !== "update") return "";
      const text = String(self.judge()?.rationale || "").replace(/\s+/g, " ").trim();
      if (!text) return "";
      const m = text.match(/^(.+?[.!?])(\s|$)/);
      return (m ? m[1] : text).trim();
    },
    // A view's weights as one line, for a phone: "Risk-off assets 54.0% · Crypto 6.0%".
    weightsLine(/** @type {{ key: string, v: number | null }[]} */ ws) {
      const rows = this.handed()?.rows || [];
      // Each sleeve and its weight hold together on one line; the line wraps between them.
      return (ws || []).map((w) => `${rows.find((r) => r.bucket === w.key)?.name || bucketLabel(w.key)} ${pct(w.v)}`.replace(/ /g, "\u00a0")).join(" · ");
    },
    // An Update with nothing against it says so, beside the way to the judgement.
    noConcernLine() {
      if (this.judgeCall()?.key !== "update" || this.judgeReasons().concerns.length) return "";
      const n = (/** @type {any} */ (this).takes || []).length;
      return n === 1 ? "No concern was recorded about the one view." : `No concern was recorded about any of the ${numberWord(n)} views.`;
    },
    // What the outcome is about: the model portfolio, the vault, the targets.
    outcomeKicker() {
      const t = /** @type {any} */ (this).subject?.source?.type;
      return t === "framework" ? "The model portfolio" : t === "vault_tvl" ? "The vault" : "The targets";
    },
    // The views table draws a column per sleeve when the views carry weights
    // against targets the session was handed.
    showWeightCols() { return this.isWeightsSubject() && !!this.handed() && this.viewList().length > 0; },
    viewColCount() { return 5 + (this.showWeightCols() ? (this.handed()?.rows.length || 0) + 1 : 0); },
    // ", " between names, " or " before the last, "." after it.
    orSep(/** @type {number} */ i, /** @type {number} */ n) { return i === n - 1 ? "." : i === n - 2 ? " or " : ", "; },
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
    // A lean as a word with a capital: "Cautious", "Split".
    leanWord() {
      const self = /** @type {any} */ (this);
      const l = self.leanLabel(self.reviewRow());
      return l ? l[0].toUpperCase() + l.slice(1) : "–";
    },
    fmtDay(/** @type {unknown} */ v) { return fmtDay(v); },
    fmtDayShort(/** @type {unknown} */ v) { return fmtDayShort(v); },
    dayTimeOf(/** @type {unknown} */ v) { return dayTime(v); },
    numberWordOf(/** @type {number} */ n) { return numberWord(n); },
    changeLabelOf(/** @type {number | null} */ d) { return changeLabel(d); },
    changeClassOf(/** @type {number | null} */ d) { return changeClass(d); },
    fmtW(/** @type {number | null | undefined} */ v) { return pct(v); },
  };
}
