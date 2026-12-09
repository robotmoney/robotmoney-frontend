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
import { CONFIDENCE_TIP } from "./column-tips.js";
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
export const partHelpers = {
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
  /** The views table's column definitions, one sentence each. */
  tips: {
    stance: ANALYST_STANCE_TIP,
    confidence: CONFIDENCE_TIP,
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
  /** A regime's dot colour, the one regime palette. @param {string | null | undefined} regime */
  regimeColor(regime) {
    const key = String(regime || "").replace(/-/g, "_");
    return /** @type {Record<string, string>} */ (REGIME)[key] || REGIME.neutral;
  },
  /** The tooltip under an advice badge, by its key. @param {string | null | undefined} key */
  adviceTip(key) {
    if (key === "pending") return "The judge reads every signed view once the window closes, then advises Update or Hold.";
    if (key === "none") return NO_JUDGEMENT_TIP;
    return ADVICE_TIP;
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
  /** An analyst's own stance, as the stance part draws it. @param {string} stance */
  analystStance(stance) {
    return { label: String(stance || ""), style: stanceStyle(stance), dot: stanceColor(stance), tip: ANALYST_STANCE_TIP };
  },
  /** The swarm's stance on a session, the most common among its views, or
   *  "split". Null when it has none. @param {any} session @param {boolean} [end] */
  swarmStance(session, end = false) {
    const lean = sessionSummary.lean(session);
    if (!lean) return null;
    return {
      label: lean.label, style: lean.stance ? stanceStyle(lean.stance) : "", dot: lean.stance ? stanceColor(lean.stance) : null, end,
      tip: lean.stance ? SWARM_VIEW_TIP : "No single stance led: the signed views split between two or more.",
    };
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
