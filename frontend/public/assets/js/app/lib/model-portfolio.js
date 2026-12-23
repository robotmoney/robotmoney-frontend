// /model-portfolio (RM-224): the targets in force, the swarm's latest average
// against them, and what is known of their history. Pure helpers plus the one
// read of the allocation subject's sessions, so the page's rules (what a
// marker means, which line may be switched off, when a state shows) can be
// unit-tested without a browser.
//
// Sources, and nothing else:
//   targets   GET /api/dashboards/allocation: strategy[] targetPct, buckets[]
//             constituents, asOf (the day the targets in force were set).
//   sessions  GET /api/swarm/sessions for robotmoney-allocation, published:
//             swarmRecommendation.weights (the swarm recommendation),
//             release_safety.release (the judge's call), regimeSummary.regime,
//             quorum.submitted, referenceAllocation (the targets the session
//             was briefed with).
//   record    GET /api/dashboards/allocation `changes`: every applied
//             change to the targets in force, oldest first, with its signer
//             and the session it applied (#1786, targetRecord).
//   inception the date the first targets on record took effect (the first
//             change in targetRecord).
//   regime    GET /api/dashboards/regime-snapshots?range=1, used only when it
//             names methodology v5 (as /optimizers does): latest.regime and
//             latest.date, the regime the targets' risk-on share follows.
//             Else the latest session's regimeSummary.regime.
//
// The record of target changes is the served one (#1786), never derived from
// the sessions' briefs: a brief says what a session was handed, not when the
// targets changed or who changed them.
import { api, ROUTES } from "./api.js";
import { ALLOCATION_SUBJECT_ID } from "./allocation-subject.js";
import { BUCKET_ORDER, bucketHue, bucketLabel, bucketRank, retiredAndEmpty, assetLabel, assetList } from "./session-summary.js";
import { recommendationFromSession } from "./vault-source.js";
import { adviceCall } from "./judgements.js";
import { REGIME } from "./chart-theme.js";
import { SLEEVE_HOLDS_PREFIX } from "./sleeve-notes.js";
import { RANGES, rangeAdds, rangeStart } from "./timeframe.js";
import { weightDelta } from "./weight-change.js";
import { isWeighted, weightMap, recommendationTenths, tenthsKeepingTotal } from "./swarm-average.js";

const DAY = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** @param {unknown} iso */
const dayMs = (iso) => Date.parse(`${String(iso ?? "").slice(0, 10)}T00:00:00Z`);
/** @param {number} t */
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);

// "Nov 4, 2026", the site's one date form, month first (David, 4 Dec). "–"
// (the site's empty cell) for anything unreadable.
/** @param {unknown} iso */
export function fmtDay(iso) {
  const t = dayMs(iso);
  if (!Number.isFinite(t)) return "–";
  const d = new Date(t);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}
// "Nov 4", for a date whose year the page already states.
/** @param {unknown} iso */
export function fmtDayShort(iso) {
  const t = dayMs(iso);
  if (!Number.isFinite(t)) return "–";
  const d = new Date(t);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}
// "Nov 30, 2026, 13:07 UTC".
/** @param {unknown} iso */
export function fmtDayTime(iso) {
  const t = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(t)) return "–";
  const d = new Date(t);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${fmtDay(d.toISOString())}, ${hh}:${mm} UTC`;
}
// Days as a reader lists them, by month: "Nov 18, 21 and 22", "Oct 30 and
// Nov 18", "Oct 24 and 30, and Nov 18".
/** @param {string[]} dates ascending ISO days */
export function listDays(dates) {
  /** @type {{ key: string, days: number[], label: string }[]} */
  const groups = [];
  for (const iso of dates) {
    const t = dayMs(iso);
    if (!Number.isFinite(t)) continue;
    const d = new Date(t);
    const key = `${d.getUTCFullYear()}-${d.getUTCMonth()}`;
    let g = groups[groups.length - 1];
    if (!g || g.key !== key) {
      g = { key, days: [], label: MONTHS[d.getUTCMonth()] };
      groups.push(g);
    }
    g.days.push(d.getUTCDate());
  }
  /** @param {string[]} parts */
  const and = (parts) => (parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`);
  const parts = groups.map((g) => `${g.label} ${and(g.days.map(String))}`);
  if (parts.length < 3 && groups.every((g) => g.days.length === 1)) return and(parts);
  return parts.length < 2 ? parts[0] ?? "" : `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

// A weight at one decimal, always: "50.0%". The targets table reads in tenths.
/** @param {number | null | undefined} v */
export function fmtPct1(v) {
  return v == null || !Number.isFinite(v) ? "–" : `${Number(v).toFixed(1)}%`;
}
/** @param {number} v */
const tenth = (v) => Math.round(v * 10) / 10;

// The one rounding of a swarm recommendation lives in lib/swarm-average.js;
// it is re-exported here for the callers that have always read it here.
export { tenthsKeepingTotal };

// ── the targets in force ────────────────────────────────────────────────────

/**
 * @typedef {{ bucket: string, key: string, name: string, hue: string, target: number,
 *   items: { label: string, pct: number }[], holds: string }} TargetRow
 */

// One row per sleeve in the published order, its name and hue through the one
// display map every page uses (bucketLabel, bucketHue). A closed sleeve the
// policy still lists at 0% is not part of it.
/** @param {any} dto @returns {TargetRow[]} */
export function targetRows(dto) {
  const buckets = Array.isArray(dto?.buckets) ? dto.buckets : [];
  const strategy = Array.isArray(dto?.strategy) ? dto.strategy : [];
  const n = Math.max(buckets.length, strategy.length);
  /** @type {TargetRow[]} */
  const rows = [];
  for (let i = 0; i < n; i++) {
    const b = buckets[i] || {};
    const served = b.label || strategy[i]?.label || b.key || "";
    const raw = Number(strategy[i]?.targetPct);
    const target = Number.isFinite(raw) ? raw : null;
    if (retiredAndEmpty(served, target)) continue;
    const rank = bucketRank(served);
    const bucket = rank < BUCKET_ORDER.length ? BUCKET_ORDER[rank] : String(b.key || served);
    const items = (Array.isArray(b.items) ? b.items : []).map((/** @type {any} */ it) => ({
      label: assetLabel(it?.label),
      pct: Number(it?.targetPct) || 0,
    }));
    rows.push({
      bucket,
      key: String(b.key || bucket),
      name: bucketLabel(served),
      hue: bucketHue(served, i),
      target: target ?? 0,
      items,
      holds: holdsLine(bucket, items),
    });
  }
  return rows;
}

// What a sleeve holds, in one line, from its constituents: "BTC and ETH, half
// each", "Gold", or the sleeve's own kind of holding before its venues.
/** @param {string} bucket @param {{ label: string, pct: number }[]} items */
export function holdsLine(bucket, items) {
  const names = items.map((it) => it.label).filter(Boolean);
  if (!names.length) return "";
  const prefix = SLEEVE_HOLDS_PREFIX[bucket];
  // Mid-line, a label that opens with "The" takes a small letter
  // (lib/session-summary.js assetList): "S&P 500 and the gold price (GLD)".
  if (prefix) return `${prefix} ${assetList(names).replace(/^The /, "the ")}`;
  if (names.length === 1) return names[0];
  const equal = items.every((it) => Math.abs(it.pct - items[0].pct) < 0.01);
  if (names.length === 2) return equal ? `${assetList(names, " and ")}, half each` : assetList(items.map((it) => `${it.label} ${it.pct}%`));
  return equal ? `${assetList(names)}, in equal parts` : assetList(items.map((it) => `${it.label} ${it.pct}%`));
}

// What a sleeve holds, as the briefing lists it (David, 11 Dec 2026): the
// names alone, "BTC, ETH"; the risk-off sleeve keeps its venues' line.
/** @param {string} bucket @param {{ label: string, pct: number }[]} items */
export function holdsList(bucket, items) {
  if (SLEEVE_HOLDS_PREFIX[bucket]) return holdsLine(bucket, items);
  return items.map((it) => it.label).filter(Boolean).join(", ");
}

// The share of the targets in risk-on assets: everything but the risk-off
// sleeve.
/** @param {TargetRow[]} rows */
export function riskOnShare(rows) {
  if (!rows.length) return null;
  const off = rows.find((r) => r.bucket === BUCKET_ORDER[0]);
  return tenth(rows.reduce((s, r) => s + r.target, 0) - (off ? off.target : 0));
}

// The risk-on share each regime sets, as /optimizers states it ("The regime
// label sets the risk-on share at 5%, 50% or 95%").
/** @type {Record<string, number>} */
export const REGIME_RISK_ON = { risk_off: 5, neutral: 50, risk_on: 95 };
/** @type {Record<string, string>} */
export const REGIME_LABEL = { risk_off: "Risk-off", neutral: "Neutral", risk_on: "Risk-on" };

// Today's regime from the regime API, only when it names methodology v5: the
// model the risk-on shares and /optimizers come from. An API that names no
// methodology serves v4 by default, and a v4 label would contradict both.
/** @param {any} snap @returns {{ state: string, date: string } | null} */
export function regimeReading(snap) {
  const l = snap?.latest;
  return snap?.methodology === "v5" && l && REGIME_RISK_ON[l.regime] != null && l.date
    ? { state: String(l.regime), date: String(l.date).slice(0, 10) }
    : null;
}
/** @param {string | null} key */
export const regimeHue = (key) => (key && REGIME[/** @type {keyof typeof REGIME} */ (key)]) || null;

// ── sessions ────────────────────────────────────────────────────────────────

/**
 * @typedef {{ id: string | null, date: string, publishedAt: string | null, href: string | null,
 *   regime: string | null, call: "update" | "hold" | null, analysts: number | null,
 *   avg: Record<string, number> | null, weighted?: boolean, ref: { asOf: string | null, weights: Record<string, number> } | null }} ModelSession
 */

// A published allocation session, reduced to what this page reads, so the
// page and its saved copy hold the same small shape.
/** @param {any} s @returns {ModelSession | null} */
export function modelSession(s) {
  if (!s || !s.date) return null;
  const rec = s.swarmRecommendation ?? s.swarm_recommendation ?? null;
  const rs = rec?.release_safety ?? rec?.releaseSafety ?? null;
  // The recommendation in the one rounding every page prints it in
  // (recommendationTenths), read from the weights as served.
  const avg = recommendationFromSession(s) ? recommendationTenths(weightMap(rec?.weights)) : null;
  const ra = s.referenceAllocation ?? s.reference_allocation ?? null;
  /** @type {Record<string, number>} */
  const refWeights = {};
  for (const b of Array.isArray(ra?.buckets) ? ra.buckets : []) {
    const rank = bucketRank(b?.id);
    const w = Number(b?.target_weight);
    if (rank < BUCKET_ORDER.length && Number.isFinite(w)) refWeights[BUCKET_ORDER[rank]] = tenth(w * 100);
  }
  const id = s.id ? String(s.id) : null;
  const submitted = Number(rec?.quorum?.submitted);
  return {
    id,
    date: String(s.date).slice(0, 10),
    publishedAt: s.publishedAt ?? s.published_at ?? null,
    href: id && /^[0-9a-f]{8}-/i.test(id) ? `/swarm/sessions/${id}` : `/swarm/${String(s.date).slice(0, 10)}/${ALLOCATION_SUBJECT_ID}`,
    regime: s.regimeSummary?.regime ?? s.backdrop?.regime ?? null,
    call: adviceCall(rs)?.key ?? null,
    analysts: Number.isFinite(submitted) && submitted > 0 ? submitted : null,
    avg,
    weighted: isWeighted(rec),
    ref: ra ? { asOf: ra.asof ?? ra.asOf ?? null, weights: refWeights } : null,
  };
}

const isAllocationPublished = (/** @type {any} */ s) =>
  (s?.subjectId ?? s?.subject_id) === ALLOCATION_SUBJECT_ID && s?.state === "published";

// The allocation's published sessions, newest first, every page: the target
// record needs the first session's brief. Rows are 100 a page (the API's
// most), about 200 KB a page compressed; each is reduced to modelSession()
// as it arrives.
/**
 * @param {{ maxPages?: number }} [opts]
 * @returns {Promise<{ sessions: ModelSession[], error: boolean }>}
 */
export async function loadModelSessions({ maxPages = 20 } = {}) {
  /** @type {ModelSession[]} */
  const out = [];
  /** @type {string | null} */
  let cursor = null;
  for (let page = 0; page < maxPages; page++) {
    /** @type {Record<string, string>} */
    const query = { subject: ALLOCATION_SUBJECT_ID, state: "published", limit: "100" };
    if (cursor) query.cursor = cursor;
    /** @type {any} */
    let res;
    try {
      res = await api.get(ROUTES.swarm.sessions, query);
    } catch {
      return { sessions: out, error: true };
    }
    const rows = Array.isArray(res?.sessions) ? res.sessions : Array.isArray(res) ? res : [];
    for (const r of rows) {
      if (!isAllocationPublished(r)) continue;
      const m = modelSession(r);
      if (m) out.push(m);
    }
    cursor = res?.nextCursor || null;
    if (!cursor || !rows.length) break;
  }
  out.sort((a, b) => String(b.publishedAt ?? b.date).localeCompare(String(a.publishedAt ?? a.date)));
  return { sessions: out, error: false };
}

// The newest session that carries a swarm recommendation.
/** @param {ModelSession[]} sessions */
export function latestWithAverage(sessions) {
  return sessions.find((s) => s.avg) ?? null;
}

// The judge's calls since the targets in force were set, oldest first.
/** @param {ModelSession[]} sessions @param {string | null} asOf */
export function callsSince(sessions, asOf) {
  if (!asOf) return [];
  return sessions
    .filter((s) => s.date >= String(asOf).slice(0, 10))
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date));
}

// Since when the latest regime has read the same: the oldest session of the
// newest unbroken run.
/** @param {ModelSession[]} sessions newest first */
export function regimeSince(sessions) {
  const key = sessions[0]?.regime;
  if (!key) return null;
  let since = sessions[0].date;
  for (const s of sessions) {
    if (s.regime !== key) break;
    since = s.date;
  }
  return since;
}

// The swarm recommendation against the targets: each sleeve's average and its
// difference, rounded to the tenth the table prints, so the difference is
// the difference of the two figures beside it.
/** @param {TargetRow[]} rows @param {ModelSession | null} session */
export function compareRows(rows, session) {
  return rows.map((r) => {
    const avg = session?.avg ? session.avg[r.bucket] ?? 0 : null;
    return { ...r, avg, diff: avg == null ? null : weightDelta(tenth(avg), tenth(r.target)) };
  });
}

// The targets before and after a change the latest session was not briefed
// on: its reference allocation is older than the targets in force.
/** @param {TargetRow[]} rows @param {string | null} asOf @param {ModelSession | null} latest */
export function justChanged(rows, asOf, latest) {
  const ref = latest?.ref;
  if (!asOf || !ref?.asOf || String(ref.asOf).slice(0, 10) >= String(asOf).slice(0, 10)) return null;
  const buckets = [...new Set([...rows.map((r) => r.bucket), ...Object.keys(ref.weights)])]
    .sort((a, b) => bucketRank(a) - bucketRank(b));
  return {
    from: String(ref.asOf).slice(0, 10),
    rows: buckets.map((b) => {
      const now = rows.find((r) => r.bucket === b)?.target ?? 0;
      const was = ref.weights[b] ?? 0;
      return { bucket: b, name: bucketLabel(b), hue: bucketHue(b), was, now, diff: weightDelta(now, was) };
    }),
  };
}

// ── timeframes ──────────────────────────────────────────────────────────────

// The chips a record from `first` to `end` offers: each range that adds
// something, and the whole record, which reads "Since 4 Nov" because that is
// where the record starts.
/** @param {string} first @param {string} end @param {string} [allLabel] */
export function rangeChips(first, end, allLabel) {
  return RANGES.filter((r) => rangeAdds(r.key, end, first))
    .map((r) => (r.key === "all" ? { key: "all", label: allLabel || `Since ${fmtDayShort(first)}` } : r));
}

// ── the target record ───────────────────────────────────────────────────────

/**
 * @typedef {{ date: string, source: "asof" | "record", weights: Record<string, number>,
 *   from: Record<string, number> | null, session: { date: string, href: string | null } | null,
 *   signer?: string, sessionId?: string | null }} TargetChange
 */

/** @param {Record<string, number>} a @param {Record<string, number>} b */
export function sameWeights(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if (Math.abs((a[k] ?? 0) - (b[k] ?? 0)) >= 0.05) return false;
  return true;
}

// The session whose Update set the weights in force, when one did (David,
// 9 Dec 2026: the weights' last change links to its session): the newest
// session that advised Update, published on or before the change, whose swarm
// recommendation is those weights to the tenth. Null when no session made the
// change: the four sleeves were set on 4 Nov 2026 by hand, and that day's
// session advised Hold.
/** @param {(ModelSession | null)[]} sessions any order @param {string | null | undefined} asOf
 *  @param {Record<string, number> | null | undefined} weights the weights in force, by sleeve */
export function changeSession(sessions, asOf, weights) {
  if (!asOf || !weights || !Object.keys(weights).length) return null;
  const day = String(asOf).slice(0, 10);
  return /** @type {ModelSession[]} */ (sessions.filter(Boolean))
    .filter((s) => s.call === "update" && s.avg && s.date <= day && String(s.publishedAt ?? s.date).slice(0, 10) <= day && sameWeights(s.avg, weights))
    .sort((a, b) => b.date.localeCompare(a.date))[0] ?? null;
}

// The weights' last change as a link: to the session that made it, else to
// the weights' history (`fallback`, null for none).
/** @param {(ModelSession | null)[]} sessions @param {string | null | undefined} asOf
 *  @param {Record<string, number> | null | undefined} weights @param {string | null} [fallback] */
export function lastChangeLink(sessions, asOf, weights, fallback = "/model-portfolio#history") {
  if (!asOf) return null;
  const s = changeSession(sessions, asOf, weights);
  return { date: fmtDay(asOf), href: s?.href ?? fallback };
}

// The weights in force by sleeve, from the framework DTO.
/** @param {any} dto */
export function weightsInForce(dto) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const r of targetRows(dto)) out[r.bucket] = r.target;
  return out;
}

// The served route's sleeve keys (backend chain/allocation-framework.ts
// BUCKET_KEYS) by the sleeve each names.
/** @type {Record<string, string>} */
const SERVED_SLEEVE = {
  "defi-yield": "conservative_defi_yield",
  "agent-tokens": "agent_tokens",
  "protocol-tokens": "protocol_tokens",
  rwa: "real_world_assets",
  "hard-assets": "hard_assets",
};

// A served weights map, keyed by the page's sleeve ids.
/** @param {unknown} w @returns {Record<string, number> | null} */
function recordWeights(w) {
  if (!w || typeof w !== "object") return null;
  /** @type {Record<string, number>} */
  const out = {};
  for (const [k, v] of Object.entries(w)) {
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    const rank = bucketRank(SERVED_SLEEVE[k] ?? k);
    out[rank < BUCKET_ORDER.length ? BUCKET_ORDER[rank] : k] = n;
  }
  return out;
}

// The applied targets over time, oldest first: the record the allocation
// route serves as `changes` (#1786). Each entry is the day the change took
// effect, its weights and the weights it replaced, who signed it, and the
// session it applied when one did. No record served is no record: the
// sessions' briefs are never read for it.
/** @param {any} dto @returns {TargetChange[]} */
export function targetRecord(dto) {
  const changes = Array.isArray(dto?.changes) ? dto.changes : [];
  /** @type {TargetChange[]} */
  const out = [];
  for (const c of changes) {
    const weights = recordWeights(c?.weights);
    const date = c?.effectiveDate ? String(c.effectiveDate).slice(0, 10) : "";
    if (!weights || !date) continue;
    const sessionId = c.sessionId ? String(c.sessionId) : null;
    out.push({
      date,
      source: "record",
      weights,
      from: recordWeights(c.from),
      signer: c.signer ? String(c.signer) : "",
      sessionId,
      session: sessionId ? { date, href: `/swarm/sessions/${sessionId}` } : null,
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// Who made a change, as the page words it: the migration or the seed that
// set the targets, else an applied Update.
/** @param {string | null | undefined} signer */
export function signerLabel(signer) {
  const s = String(signer ?? "").trim();
  if (!s) return "–";
  if (s === "swarm-update") return "Swarm Update";
  if (s === "seed") return "Seed";
  const m = /^migration (\d+)$/.exec(s);
  return m ? `Migration ${m[1]}` : s;
}

// ── the history's geometry ──────────────────────────────────────────────────

// Where a day sits across a range, 0 to 100, and the day at a point: the
// chart, its change rules, the advice lane and the readout share one scale.
/** @param {string} iso @param {string} from @param {string} to */
export function leftOf(iso, from, to) {
  const t0 = dayMs(from);
  const span = Math.max(DAY, dayMs(to) - t0);
  return Math.max(0, Math.min(100, ((dayMs(iso) - t0) / span) * 100));
}
/** @param {number} pct @param {string} from @param {string} to */
export function dayAt(pct, from, to) {
  const t0 = dayMs(from);
  const span = Math.max(DAY, dayMs(to) - t0);
  const p = Math.max(0, Math.min(100, pct));
  return isoDay(t0 + Math.round(((p / 100) * span) / DAY) * DAY);
}
// The targets in force on a day: the last change on or before it.
/** @template {{ date: string }} C @param {C[]} changes @param {string} iso @returns {C | null} */
export function inForceOn(changes, iso) {
  /** @type {C | null} */
  let on = null;
  for (const c of changes) if (c.date <= iso) on = c;
  return on;
}
// Every sleeve a change held before or after it, in the published order, with
// the weight it moved from, the weight it moved to, the move, and "new" or
// "removed" for a sleeve that opened or closed with it. A side that does not
// hold the sleeve has no weight there: null, printed "–" as the record's row
// prints it, and the move is still the sleeve's whole weight. `was` is null
// throughout when the targets were first set.
/** @param {any} c */
export function changeRows(c) {
  const from = c.from ?? null;
  const moved = new Map(changeMoves(c).map((m) => [m.bucket, m]));
  const keys = [...new Set([...Object.keys(c.weights), ...Object.keys(from ?? {})])]
    .filter((k) => (c.weights[k] ?? 0) > 0 || (from?.[k] ?? 0) > 0)
    .sort((a, b) => bucketRank(a) - bucketRank(b));
  return keys.map((k) => ({ bucket: k, name: bucketLabel(k), hue: bucketHue(k) })).map((b) => {
    const was = from && b.bucket in from ? from[b.bucket] : null;
    const now = b.bucket in c.weights ? c.weights[b.bucket] : null;
    const m = moved.get(b.bucket);
    return { ...b, was, now, diff: m ? m.diff : 0, note: m ? m.note : "" };
  });
}

// Every sleeve the record holds, in the published order: a closed sleeve
// keeps its own name and hue, and is never folded into another.
/** @param {TargetChange[]} changes */
export function recordBuckets(changes) {
  const set = new Set(changes.flatMap((c) => Object.keys(c.weights).filter((k) => (c.weights[k] ?? 0) > 0 || (c.from?.[k] ?? 0) > 0)));
  return [...set].sort((a, b) => bucketRank(a) - bucketRank(b))
    .map((b) => ({ bucket: b, name: bucketLabel(b), hue: bucketHue(b) }));
}

// A change's moves, largest rise first, then largest fall: each sleeve's
// weight before and after.
/** @param {TargetChange} c */
export function changeMoves(c) {
  if (!c.from) return [];
  const from = c.from;
  const keys = [...new Set([...Object.keys(from), ...Object.keys(c.weights)])];
  const moves = keys.map((b) => {
    const was = from[b] ?? 0;
    const now = c.weights[b] ?? 0;
    const note = !(b in from) ? "new" : !(b in c.weights) ? "removed" : "";
    return { bucket: b, name: bucketLabel(b), hue: bucketHue(b), was, now, diff: weightDelta(now, was) ?? 0, note };
  }).filter((m) => m.diff !== 0);
  const up = moves.filter((m) => m.diff > 0).sort((a, b) => b.diff - a.diff);
  const down = moves.filter((m) => m.diff < 0).sort((a, b) => a.diff - b.diff);
  return [...up, ...down];
}

// The judge's Update calls the targets did not follow: no change took effect
// on the session's day or after it, by the next one (or by today, for the
// latest). The same day counts: once an Update sets the targets itself
// (#1813), the change carries the session's own date.
/** @param {ModelSession[]} sessions @param {TargetChange[]} changes */
export function updatesNotApplied(sessions, changes) {
  const asc = sessions.slice().sort((a, b) => a.date.localeCompare(b.date));
  return asc.flatMap((s, i) => {
    if (s.call !== "update") return [];
    const next = asc[i + 1]?.date ?? "9999-12-31";
    return changes.some((c) => c.date >= s.date && c.date <= next) ? [] : [s.date];
  });
}

// ── target history ──────────────────────────────────────────────────────────

// The date axis under a chart from `from` to `last` (ISO days): weekly ticks
// over two months or less, else the first of each month (every second or
// third month over a long record), clear of the ends. /model-portfolio's
// target history and the model portfolio's swarm page share it.
/**
 * @param {string} from @param {string} last
 * @returns {{ key: string, left: number, label: string, cls: string }[]}
 */
export function dateTicks(from, last) {
  const t0 = dayMs(from);
  const span = Math.max(DAY, dayMs(last) - t0);
  const at = (/** @type {string} */ iso) => Math.max(0, Math.min(100, ((dayMs(iso) - t0) / span) * 100));
  /** @type {{ key: string, left: number, label: string, cls: string }[]} */
  const ticks = [{ key: from, left: 0, label: fmtDayShort(from), cls: "is-first" }];
  const tEnd = dayMs(last);
  const clear = (/** @type {number} */ t) => t - t0 > span * 0.06 && tEnd - t > span * 0.06;
  if (span <= 60 * DAY) {
    for (let t = t0 + 7 * DAY; t < tEnd; t += 7 * DAY) if (clear(t)) ticks.push({ key: isoDay(t), left: at(isoDay(t)), label: fmtDayShort(isoDay(t)), cls: "is-mid" });
  } else {
    const every = span > 730 * DAY ? 3 : span > 365 * DAY ? 2 : 1;
    const d0 = new Date(t0);
    let year = d0.getUTCFullYear();
    for (let m = d0.getUTCMonth() + 1, y = year, k = 0; ; m++, k++) {
      if (m > 11) { m = 0; y++; }
      const t = Date.UTC(y, m, 1);
      if (t >= tEnd) break;
      if (k % every !== 0 || !clear(t)) continue;
      // A tick in a new year names it: "2027" on January, "Mar 2027" otherwise.
      const label = y === year ? MONTHS[m] : m === 0 ? String(y) : `${MONTHS[m]} ${y}`;
      year = y;
      ticks.push({ key: isoDay(t), left: at(isoDay(t)), label, cls: "is-mid" });
    }
  }
  ticks.push({ key: last, left: 100, label: fmtDayShort(last), cls: "is-last" });
  return ticks;
}

// The targets in force over the range picked: steps that hold flat between
// changes. The bands (x in the 1000-unit box), where each change and each
// Update not applied sit on the x axis (0 to 100), and the ticks.
/**
 * @param {{ changes: TargetChange[], end: string, range?: string, updates?: string[] }} m
 */
export function historyModel({ changes, end, range = "all", updates = [] }) {
  const first = changes[0]?.date ?? String(end).slice(0, 10);
  const last = String(end).slice(0, 10) > first ? String(end).slice(0, 10) : first;
  const from = rangeStart(range, last, first);
  const t0 = dayMs(from);
  const span = Math.max(DAY, dayMs(last) - t0);
  const at = (/** @type {string} */ iso) => Math.max(0, Math.min(100, ((dayMs(iso) - t0) / span) * 100));
  const inside = (/** @type {string} */ iso) => iso >= from && iso <= last;
  // The steps in the range: what was in force at its start, then each change.
  const before = changes.filter((c) => c.date <= from);
  /** @type {{ start: string, weights: Record<string, number> }[]} */
  const steps = [];
  if (before.length) steps.push({ start: from, weights: before[before.length - 1].weights });
  for (const c of changes) if (c.date > from && c.date <= last) steps.push({ start: c.date, weights: c.weights });
  /** @type {number[]} */
  const xs = [];
  /** @type {Record<string, number>[]} */
  const ws = [];
  steps.forEach((st, i) => {
    const stop = steps[i + 1]?.start ?? last;
    xs.push(at(st.start) * 10, at(stop) * 10);
    ws.push(st.weights, st.weights);
  });
  const shown = recordBuckets(steps.map((st) => ({ date: st.start, source: "asof", weights: st.weights, from: null, session: null })));
  const series = shown.map((b) => ({ token: b.bucket, color: b.hue, shares: ws.map((w) => (w[b.bucket] ?? 0) / 100), mark: "series" }));
  const ticks = dateTicks(from, last);
  return {
    from,
    to: last,
    xs,
    series,
    buckets: shown,
    changes: changes.map((c, i) => ({ i, date: c.date, left: at(c.date) })).filter((c) => inside(c.date)),
    updates: updates.filter(inside).map((d) => ({ date: d, left: at(d) })),
    ticks,
  };
}

// Stepping between changes: the next index in `dir`, clamped; from nothing
// selected, the latest change.
/** @param {number | null} at @param {number} dir @param {number} count */
export function stepChange(at, dir, count) {
  if (count <= 0) return null;
  if (at == null) return count - 1;
  return Math.max(0, Math.min(count - 1, at + dir));
}

// ── performance lines ───────────────────────────────────────────────────────

/** @typedef {{ key: string, label: string, on: boolean, locked?: boolean }} Line */

// The lines Growth of $100 can show. The model portfolio's is locked on.
/** @returns {Line[]} */
export function perfLines() {
  return [
    { key: "model", label: "Model portfolio", on: true, locked: true },
    { key: "sp500", label: "S&P 500, held", on: true },
    { key: "tbills", label: "3-month T-bills", on: true },
  ];
}

// A line switched: a locked line stays on, and the last line on stays on.
/** @param {Line[]} lines @param {string} key @returns {Line[]} */
export function toggleLine(lines, key) {
  const line = lines.find((l) => l.key === key);
  if (!line || line.locked) return lines;
  if (line.on && lines.filter((l) => l.on).length <= 1) return lines;
  return lines.map((l) => (l.key === key ? { ...l, on: !l.on } : l));
}
