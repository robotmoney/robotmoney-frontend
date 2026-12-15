// Shared parts (RM-225, David, 9 Dec 2026): markup the swarm and model
// portfolio pages repeat, written once in views/_parts.html and stamped where
// a page asks for it, so a fix lands on every page at once and each part is
// tested once.
//
// A page writes a host element with the part's name and the data it draws:
//
//   <span x-part:advice="judgeCall()"></span>
//
// The directive puts the part's markup inside the host and binds `it` to the
// expression, read again on every render, so the part stays reactive. The
// expression is evaluated in the host's own scope (its factory, any x-for
// variable), as any other binding there would be. The host takes
// `display: contents` (views.css .rr-part), so it adds no box of its own.
//
// Parts that need shared helpers (a badge's tooltip, a stance's colours) call
// them through $parts, registered here, never through a page's factory: the
// part then reads the same on every page.

import { ADVICE_TIP, NO_JUDGEMENT_TIP } from "./judgements.js";
import { stanceColor, stanceStyle, ANALYST_STANCE_TIP, SWARM_VIEW_TIP } from "./stance.js";
import { sessionSummary } from "./session-summary.js";
import { REGIME } from "./chart-theme.js";
import { CONFIDENCE_TIP, SIGNED_VIEWS_TIP } from "./column-tips.js";
import { changeClass, changeLabel, weightDelta } from "./weight-change.js";

const PARTS_FILE = "/views/_parts.html";

/** @type {Map<string, string>} */
const parts = new Map();
/** @type {Promise<void> | null} */
let ready = null;

// The parts file, read once per page load. The router waits on it before it
// mounts a view, so a part is always there when Alpine walks the view.
export function loadParts() {
  if (!ready) {
    ready = fetch(PARTS_FILE, { headers: { Accept: "text/html" } })
      .then((res) => (res.ok ? res.text() : ""))
      .then((html) => {
        const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
        doc.querySelectorAll("template[data-part]").forEach((t) => {
          parts.set(String(/** @type {HTMLElement} */ (t).dataset.part), t.innerHTML.trim());
        });
      })
      // A failed read leaves every part empty rather than the page unmounted.
      .catch(() => {});
  }
  return ready;
}

/** @param {string} name */
export function partHtml(name) { return parts.get(name) || ""; }

/** "51.8%", "–" for none. @param {number | null | undefined} v */
const pct1 = (v) => (v == null || !Number.isFinite(Number(v)) ? "–" : `${Number(v).toFixed(1)}%`);

// The helpers every part may call, as $parts.
// One order for a facts strip on every page (David, 11 Dec 2026): a fact two
// strips share sits in the same place on both. The market first, then the
// record's own facts, its people, its history, and who runs it. A label not
// listed keeps its place after the one before it.
const FACT_ORDER = [
  "Regime", "Composite", "Last weights change", "Session",
  "Stance", "Self-rated confidence", "Signature", "Active",
  "Analysts", "Signed views", "Views", "Views read", "Views filed", "Signed & verified", "Mean self-rated confidence", "Sessions judged", "Advised Update",
  "Judges", "Sessions", "First session", "Latest session", "Judge advised", "Current weights", "Inception", "Next session",
  "Value", "Last read", "Operator", "Referral code",
];

export const partHelpers = {
  // Opens or shuts a block with its height eased both ways (David, 11 Dec
  // 2026: the spread's rows dropped open and snapped shut). `change` flips
  // the state; the block's height before and after is measured and the
  // difference animated. Nothing moves under reduced motion.
  /** @param {HTMLElement | null} el @param {() => void} change */
  fold(el, change) {
    const h0 = el ? el.getBoundingClientRect().height : 0;
    change();
    if (!el || typeof el.animate !== "function" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    /** @type {any} */ (window).Alpine?.nextTick(() => {
      const h1 = el.getBoundingClientRect().height;
      if (Math.abs(h1 - h0) < 1) return;
      el.style.overflow = "hidden";
      const run = el.animate([{ height: `${h0}px` }, { height: `${h1}px` }], { duration: 340, easing: "cubic-bezier(0.65, 0, 0.35, 1)" });
      const done = () => { el.style.overflow = ""; };
      run.onfinish = done; run.oncancel = done;
    });
  },
  /** A facts strip's items in FACT_ORDER; an unlisted label stays after the
   *  item before it. @param {any[]} items @returns {any[]} */
  ordered(items) {
    if (!Array.isArray(items)) return [];
    let last = -1;
    const ranked = items.map((f, i) => {
      const at = FACT_ORDER.indexOf(String(f?.k ?? ""));
      if (at >= 0) last = at;
      return { f, i, r: at >= 0 ? at : last + 0.5 };
    });
    return ranked.sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.f);
  },
  pct1,
  /** The explorer's current weight cell. @param {number | null | undefined} v */
  curCell(v) { return { v: pct1(v) }; },
  /** A recommendation's cell: its weight, and beside it its change against
   *  the current weight (the change given, or worked out on the printed
   *  tenths). @param {number | null | undefined} v @param {number | null | undefined} current @param {number | null} [d] */
  recCell(v, current, d) {
    const delta = d !== undefined ? d : weightDelta(v == null ? null : Math.round(Number(v) * 10) / 10, current == null ? null : Math.round(Number(current) * 10) / 10);
    return { v: pct1(v), d: current == null ? "" : changeLabel(delta), dCls: changeClass(delta), strong: true };
  },
  /** A recommendation column's tip, as written: tooltips keep to two lines
   *  (the signed change beside each weight reads for itself). @param {string} tip */
  recTip(tip) { return tip; },
  /** The one sentence each label explains itself with. A badge under a
   *  label is plain: the label carries the tip (David, 9 Dec 2026), since a
   *  badge's tip would say the same thing for every row. */
  tips: {
    stance: ANALYST_STANCE_TIP,
    swarmStance: SWARM_VIEW_TIP,
    advice: ADVICE_TIP,
    pending: "The judge has not yet advised Update or Hold.",
    confidence: CONFIDENCE_TIP,
    signedViews: SIGNED_VIEWS_TIP,
    stillToFile: "Analysts seated on this session who have not filed a signed view yet.",
    concern: "A concern the judge raised about this view.",
    judge: "Every eligible judge answers; one answer filed on time is drawn at random.",
    currentWeights: "Whether this session changed the weights in force.",
    lastChange: "The day the weights in force were set.",
    latestSession: "The newest session whose outcome is published.",
    closed: "The window closed and no outcome was published, so the session carries no advice.",
    liveSession: "The session collecting signed views now. Its outcome is published once the judge advises.",
    signedWeights: "The weights each analyst recommends for the model portfolio's sleeves, signed on its own machine. One bar a view.",
    signature: "Each view is signed on its analyst's own machine. The mark says whether the signature checks out against the analyst's public key.",
  },
  /** A view's seal, as the views table draws it, from the page's own
   *  verify helpers (the one wording, alpine/static-views.js helpers).
   *  @param {any} t @param {{ verifyLabel: Function, verifyTip: Function, verifyPath: Function }} h @param {string | null} href */
  seal(t, h, href) {
    const ok = !!t?.verified;
    const arch = !!t?.archival;
    return { state: h.verifyLabel(ok, arch), tip: h.verifyTip(ok, arch), path: h.verifyPath(ok, arch), bad: !ok && !arch, arch, takeId: t?.id, href };
  },
  /** A mix as one bar (the views part, after the deck's slide 10): a
   *  segment a sleeve in its hue, in the published order. Its weight prints
   *  inside only where the segment is wide enough (views.css, a container
   *  query), so no figure is ever cut; every weight stays in the segment's tip
   *  and the bar's label (mixLabel).
   *  @param {{ key: string, label: string, hue: string }[]} cols
   *  @param {{ key: string, v?: number | null, text: string }[] | null | undefined} weights */
  mix(cols, weights) {
    /** @type {Record<string, any>} */
    const by = Object.fromEntries((weights || []).map((w) => [w.key, w]));
    return (cols || []).map((c) => {
      const w = by[c.key];
      const v = Number(w?.v);
      if (!Number.isFinite(v) || v <= 0) return null;
      const text = String(w?.text ?? "");
      return { key: c.key, hue: c.hue, v, label: text, tip: `${c.label} ${text}` };
    }).filter(Boolean);
  },
  /** The bar's words: every sleeve and its weight. @param {{ key: string, label: string }[]} cols @param {{ key: string, text: string }[] | null | undefined} weights */
  mixLabel(cols, weights) {
    /** @type {Record<string, any>} */
    const by = Object.fromEntries((weights || []).map((w) => [w.key, w]));
    return (cols || []).map((c) => `${c.label} ${by[c.key]?.text ?? "–"}`).join(", ");
  },
  /** The spread part's model, the deck's slide 12 (David, 11 Dec 2026):
   *  each view's expected yearly swing against the current weights', on an
   *  axis from 0% in steps of 10 (5 under 20%), sorted from most risk to
   *  least; each with its risk-on share and its reason beside it.
   *  @param {{ ref: number, rec?: number | null, rows: { key: string, name: string, v: number, share: number | null }[] }} o */
  spread(o) {
    const top = Math.max(o.ref, o.rec ?? 0, ...o.rows.map((r) => r.v));
    const step = top + 1 <= 20 ? 5 : 10;
    const hi = Math.max(step * 2, Math.ceil((top + 1) / step) * step);
    const x = (/** @type {number} */ v) => (v / hi) * 100;
    const fmt = (/** @type {number} */ v) => `${Math.round(v * 10) / 10}%`;
    /** @type {{ x: number, label: string }[]} */
    const ticks = [];
    for (let t = 0; t <= hi; t += step) ticks.push({ x: x(t), label: `${t}%` });
    const rows = o.rows.slice().sort((a, b) => b.v - a.v).map((r) => {
      const d = r.v - o.ref;
      const dir = d > 0.05 ? "more" : d < -0.05 ? "less" : "same";
      // The figure sits by the filed dot it states, on its far side from
      // the current weights' hollow one (David, 11 Dec 2026): left of a
      // view that takes less risk, right of one that takes more or the same.
      return { ...r, dir, side: dir === "less" ? "left" : "right", x: x(r.v), lx: x(r.v), l: Math.min(x(r.v), x(o.ref)), w: Math.abs(x(r.v) - x(o.ref)), text: fmt(r.v),
        shareText: r.share == null ? "–" : fmt(r.share),
        aria: `${r.name}: an expected swing of ${fmt(r.v)} a year${dir === "same" ? ", as the current weights" : `, ${dir} than the current weights' ${fmt(o.ref)}`}` };
    });
    return { ticks, ref: { x: x(o.ref), text: fmt(o.ref) }, rec: o.rec != null ? { x: x(o.rec), text: fmt(o.rec) } : null, rows };
  },
  // The briefing's market anchor (Option A, David, 11 Dec 2026): one row of
  // the rank since 2018, the panels and the risk-on share the regime sets.
  // The regime and composite are the strip's, right above, never said twice
  // (David, 11 Dec). A figure the reading lacks is not drawn.
  /** @param {{ word: (k: string) => string, rank?: string | null, panels?: { label: string, regime: string }[],
   *    riskOn?: string | null, note?: string }} o */
  briefMarket(o) {
    /** @type {{ k: string, v: string, hue?: string, num?: boolean, cls?: string, dim?: boolean }[]} */
    const cells = [];
    if (o.rank) cells.push({ k: "Rank since 2018", v: o.rank, num: true });
    // The three panels always keep their cells, "–" for one the reading
    // lacks (David, 11 Dec 2026: no cell drops out unannounced).
    const byLabel = new Map((o.panels || []).filter((p) => p.regime).map((p) => [p.label, p.regime]));
    for (const label of ["Macro", "On-chain", "Equity factor"]) {
      const r = byLabel.get(label);
      cells.push(r ? { k: label, v: o.word(r), hue: partHelpers.regimeColor(r) } : { k: label, v: "–", dim: true });
    }
    // Named for the regime: the risk chart's "Filed risk-on share" is each
    // analyst's (David, 11 Dec 2026).
    if (o.riskOn) cells.push({ k: "Regime's risk-on share", v: o.riskOn, num: true, cls: "sn__sets" });
    return { cells, note: o.note || "" };
  },
  // The briefing's ledger, the task first, then the context (Option A).
  /** @param {{ key: string }[]} parts */
  briefLedger(parts) {
    const order = ["instruction", "returns", "notes", "research", "recent"];
    const at = (/** @type {string} */ k) => { const i = order.indexOf(k.replace(/-.*$/, "")); return i < 0 ? order.length : i; };
    return (parts || []).slice().sort((a, b) => at(a.key) - at(b.key));
  },
  /** A regime's dot colour, the one regime palette. @param {string | null | undefined} regime */
  regimeColor(regime) {
    const key = String(regime || "").replace(/-/g, "_");
    return /** @type {Record<string, string>} */ (REGIME)[key] || REGIME.neutral;
  },
  /** A badge that stands alone explains its own value, never all of them
   *  (David, 9 Dec 2026: a tip naming both Update and Hold is generic). A
   *  badge under a label is plain, the label explaining.
   *  @param {string | null | undefined} key */
  adviceTip(key) {
    if (key === "update") return "The judge advised adopting this session's swarm recommendation as the weights.";
    if (key === "hold") return "The judge advised keeping the weights in force.";
    if (key === "pending") return partHelpers.tips.pending;
    return NO_JUDGEMENT_TIP;
  },
  /** "In Themis' words", "In Athena's words". @param {string} name */
  inWords(name) {
    const n = String(name || "").trim();
    return n ? `In ${/s$/i.test(n) ? `${n}'` : `${n}'s`} words` : "In its words";
  },
  /** "Verbatim from Themis, an AI judge running deepseek". @param {string} name @param {"judge" | "analyst"} role @param {string} [model] */
  verbatim(name, role, model) {
    return `Verbatim from ${name || `the ${role}`}, an AI ${role}${model ? ` running ${model}` : ""}`;
  },
  /** An analyst's own stance, as the stance part draws it: plain, as under
   *  a label; `tip` true when it stands alone. @param {string} stance @param {boolean} [tip] */
  analystStance(stance, tip = false) {
    return { label: String(stance || ""), style: stanceStyle(stance), dot: stanceColor(stance), tip: tip ? ANALYST_STANCE_TIP : "" };
  },
  /** The swarm's stance on a session, the most common among its views, or
   *  "split". Null when it has none. @param {any} session @param {boolean} [end] */
  swarmStance(session, end = false, tip = false) {
    const lean = sessionSummary.lean(session);
    if (!lean) return null;
    return {
      label: lean.label, style: lean.stance ? stanceStyle(lean.stance) : "", dot: lean.stance ? stanceColor(lean.stance) : null, end,
      tip: !tip ? "" : lean.stance ? SWARM_VIEW_TIP : "No single stance led: the signed views split between two or more.",
    };
  },
  /** A session's state for the decision panel, from its phase
   *  (lib/session-phase.js). @param {{ key?: string } | null | undefined} phase */
  decisionState(phase) {
    const k = phase?.key;
    return k === "open" || k === "scheduled" ? "collecting" : k === "aggregating" ? "judging" : k === "closed" ? "closed" : "published";
  },
  /** The panel beside a ring and its table (the decision part): what a
   *  session decided, or where it stands, in labelled rows, every label with
   *  its tip and every page in the same order. One builder, so the states
   *  read alike everywhere:
   *    collecting / judging  advice Pending, no weights outcome yet
   *    published            the advice (or "No judgement"), the outcome
   *    held                 too few signed views: no recommendation, no advice
   *    closed               the window closed and the session was never published
   *  @param {{ session?: { date: string, href: string | null, live?: boolean } | null,
   *            state: "collecting" | "judging" | "published" | "held" | "closed",
   *            judge?: { name: string, href: string | null } | null,
   *            call?: { key: string, label: string } | null,
   *            stance?: any, views?: string, still?: { key: string, name: string, href: string }[], weights?: string | null,
   *            lastChange?: { date: string, href: string | null } | null,
   *            notes?: { text: string, cls?: string }[], said?: any,
   *            judgementHref?: string | null, cls?: string }} o */
  decision(o) {
    const t = partHelpers.tips;
    const pending = o.state === "collecting" || o.state === "judging";
    /** @type {any[]} */
    const rows = [];
    if (o.session) rows.push({ k: o.session.live ? "Session in progress" : "Latest published session", tip: o.session.live ? t.liveSession : t.latestSession, v: o.session.date, href: o.session.href });
    // While a session collects or is judged, the rows still to come keep
    // their place, empty (David, 11 Dec 2026): no sentence saying when.
    // A caller that tracks the judge passes `judge` (null for none): the row
    // keeps its place, "–" with no judge (David, 11 Dec 2026).
    if (o.judge?.name) rows.push({ k: "Judge", tip: t.judge, v: o.judge.name, href: o.judge.href });
    else if (pending || o.judge === null) rows.push({ k: "Judge", tip: t.judge, v: "–", dim: true });
    if (pending) rows.push({ k: "Judge advised", tip: t.pending, advice: { key: "pending", label: "Pending" } });
    else if (o.state === "held") rows.push({ k: "Judge advised", tip: NO_JUDGEMENT_TIP, v: "–", dim: true });
    else if (o.state === "closed") rows.push({ k: "Judge advised", tip: t.closed, v: "Not published", dim: true });
    else rows.push({ k: "Judge advised", tip: o.call ? t.advice : NO_JUDGEMENT_TIP, advice: o.call || null });
    if (o.stance) rows.push({ k: "Swarm stance", tip: t.swarmStance, stance: o.stance });
    if (o.views) rows.push({ k: "Signed views", tip: t.signedViews, v: o.views, num: true });
    // While it collects, who is seated and has not filed (#1802).
    if (pending && o.still?.length) rows.push({ k: "Still to file", tip: t.stillToFile, names: o.still });
    // "" keeps the row, blank, while the outcome is still to be known.
    if (o.weights != null) rows.push({ k: "Current weights", tip: t.currentWeights, v: pending ? "–" : o.weights, dim: pending });
    if (o.lastChange) rows.push({ k: "Last weights change", tip: t.lastChange, v: o.lastChange.date, href: o.lastChange.href });
    return { cls: o.cls || "", rows, notes: o.notes || [], said: o.said || null, link: o.judgementHref ? { href: o.judgementHref, label: "Read judgement" } : null };
  },
};

/** @param {any} Alpine */
export function registerParts(Alpine) {
  Alpine.magic("parts", () => partHelpers);
  // x-part:<name>="<expression>". Runs after x-data and x-if on the host
  // (Alpine orders custom directives after both), then Alpine walks the
  // markup put inside it, binding `it` on the part's root.
  Alpine.directive("part", (/** @type {HTMLElement} */ el, /** @type {{ value: string, expression: string }} */ { value, expression }) => {
    const html = partHtml(value);
    el.classList.add("rr-part");
    el.innerHTML = html;
    const root = el.firstElementChild;
    if (!root) return;
    root.setAttribute("x-data", `{ get it() { return (${expression || "null"}); } }`);
    // Alpine runs directive handlers after it has walked the tree, so it has
    // already passed the markup just put here: start it now. Alpine marks an
    // element it has started (_x_marker) and never starts it twice.
    Alpine.initTree(root);
  });
}
