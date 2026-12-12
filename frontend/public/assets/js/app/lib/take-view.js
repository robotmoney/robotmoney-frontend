// How a signed view was built (issue 1811, take schema 2.1), as the signed
// view page and the session page draw it: the optimizer it started from and
// that optimizer's mix, its own limit and its gap from the mix (`gapPp` and
// `overLimit`, which the API works out at read time), how much each part of
// its reasoning counted, its feelings scores and its findings with citations.
// A view filed without the fields has no `view`, and every function here then
// gives nothing to draw, so its pages read as they always did.
import { ENGINE_LABEL } from "./optimizer-engines.js";
import { bucketLabel } from "./session-summary.js";

/** The four parts of a view's reasoning, in their signed order. */
export const REASONING_PARTS = [
  { key: "data", label: "Data" },
  { key: "preferences", label: "Preferences" },
  { key: "context", label: "Context" },
  { key: "feelings", label: "Feelings" },
];

/** The words a view over its own limit is flagged with, on every page. */
export const OVER_LIMIT = "over its own limit";

/**
 * A member-supplied citation, linked only when it is an https:// address: a
 * javascript:, data: or plain http: URL bound to href is never a link.
 * @param {unknown} u
 * @returns {string}
 */
export function citationHref(u) {
  if (typeof u !== "string") return "";
  const v = u.trim();
  if (!/^https:\/\/[^\s/?#]+[^\s]*$/i.test(v)) return "";
  try {
    return new URL(v).protocol === "https:" ? v : "";
  } catch {
    return "";
  }
}

const pct = (/** @type {unknown} */ v) => `${Math.round((Number(v) || 0) * 1000) / 10}%`;
const pp = (/** @type {unknown} */ v) => `${Math.round((Number(v) || 0) * 100) / 100} pp`;

/** An optimizer's name as /optimizers gives it. */
export function optimizerName(/** @type {unknown} */ key) {
  return ENGINE_LABEL[String(key)] || String(key || "");
}

/**
 * Everything the signed view page draws from a take's `view`, or null when it
 * has none.
 * @param {any} take
 */
export function takeViewParts(take) {
  const v = take?.view;
  if (!v || typeof v !== "object" || !v.optimizer) return null;
  const mix = Array.isArray(v.optimizer.mix) ? v.optimizer.mix : [];
  const mixTotal = mix.reduce((/** @type {number} */ a, /** @type {any} */ e) => a + (Number(e?.weight) || 0), 0) || 1;
  return {
    optimizer: { key: v.optimizer.key, name: optimizerName(v.optimizer.key), riskOnShare: v.optimizer.riskOnShare },
    mix: mix.map((/** @type {any} */ e) => ({ bucket: e.bucket, label: bucketLabel(e.bucket), text: pct((Number(e.weight) || 0) / mixTotal) })),
    mixLine: mix.map((/** @type {any} */ e) => `${bucketLabel(e.bucket)} ${pct((Number(e.weight) || 0) / mixTotal)}`).join(" / "),
    limitText: pp(v.limitPp),
    gapText: `${pp(v.gapPp)} from its mix`,
    overLimit: v.overLimit === true,
    reasoning: REASONING_PARTS.map((r) => ({ key: r.key, label: r.label, text: pct(v.reasoningWeights?.[r.key]) })),
    feelings: (Array.isArray(v.feelings) ? v.feelings : []).map((/** @type {any} */ f) => ({ label: String(f?.label ?? ""), text: pct(f?.score) })),
    findings: (Array.isArray(v.findings) ? v.findings : []).map((/** @type {any} */ f, /** @type {number} */ i) => ({
      key: i,
      claim: String(f?.claim ?? ""),
      citations: (Array.isArray(f?.citations) ? f.citations : []).map((/** @type {unknown} */ c, /** @type {number} */ j) => ({ key: j, text: String(c ?? ""), href: citationHref(c) })),
    })),
  };
}

/**
 * The session page's line for each view that says how it was built: its
 * name, its optimizer, and its gap against its limit. Views without the
 * fields are left out.
 * @param {any[]} takes
 */
export function sessionViewLines(takes) {
  return (Array.isArray(takes) ? takes : [])
    .filter((t) => t?.view?.optimizer)
    .map((t) => ({
      key: t.memberId || t.id,
      name: t.memberName || t.memberId || "",
      href: t.id ? `/swarm/takes/${encodeURIComponent(t.id)}` : "",
      optimizer: optimizerName(t.view.optimizer.key),
      gapText: `${pp(t.view.gapPp)} from its mix, limit ${pp(t.view.limitPp)}`,
      overLimit: t.view.overLimit === true,
    }));
}
