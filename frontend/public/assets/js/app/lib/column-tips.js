// One definition per column, on every page that prints the column (RM-225,
// 8 Dec 2026). Current, Difference, Swarm recommendation, the two risk
// columns and confidence were each defined in different words on the hub,
// the subject page, the session, a view, a member and /model-portfolio. Each
// is one sentence here; a page varies only the date and the count it passes,
// and on a session or a view whether the targets it was handed are still the
// ones in force. Counts are spelled as words ("the six signed views"), as the
// session page always spelled them.
import { fmtDay, REGIME_RISK_ON } from "./model-portfolio.js";
import { weightMap } from "./swarm-average.js";
export { isWeighted } from "./swarm-average.js";

const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
/** "six". @param {number} n */
export const numberWord = (n) => WORDS[n] ?? String(n);
/** "Athena's", "Themis'". @param {string} name */
export const possessive = (name) => (/s$/i.test(String(name)) ? `${name}'` : `${name}'s`);

// Current: the targets the mix is set against. A session or a view whose
// targets are no longer the ones in force (every session briefed with the
// Jun 2 targets) names them as the targets it was handed: "in force" there
// read as today's, two lines above "The targets in force changed on Nov 4".
/** @param {unknown} [asOf] the day they were set @param {{ handed?: boolean }} [opts] */
export function currentTip(asOf, opts = {}) {
  const what = opts.handed ? "The weights this session was handed" : "The weights in force";
  return asOf ? `${what}, set ${fmtDay(asOf)}.` : `${what}.`;
}
// A drawer's "% of targets": the same targets, in the same verb.
/** @param {boolean} [handed] */
export function targetsShareTip(handed) {
  return handed ? "Share of the weights this session was handed." : "Share of the current weights.";
}

/**
 * Difference: the mix beside Current, minus Current. The mix is the swarm
 * recommendation unless a page sets an analyst's weight or the mean so far
 * against the targets.
 * @param {string} [mix]
 * @param {{ handed?: boolean }} [opts]
 */
export function differenceTip(mix = "The swarm recommendation", opts = {}) {
  return `${mix} minus ${opts.handed ? "the weights this session was handed" : "the current weights"}, sleeve by sleeve.`;
}
export const DIFFERENCE_TIP = differenceTip();
export const SO_FAR_DIFFERENCE_TIP = differenceTip("The mean so far");

/**
 * Swarm recommendation (and "So far" while a session collects): made from the
 * signed views' weights, counting only the views that carry weights. The judges'
 * scores weight the views when the session's `consensus_rule` says so (D104);
 * else, and so far, it is their plain mean. With
 * one, that view's own weights, by name when the page has it. With none
 * counted (a v0 session's archived record, or views not read yet), the
 * record's own figures: never the mean without its count.
 * @param {unknown} [date] the session's day
 * @param {number | null} [count] the views with weights
 * @param {{ soFar?: boolean, only?: string | null, archived?: boolean, weighted?: boolean }} [opts]
 */
export function recommendationTip(date, count, opts = {}) {
  const on = date ? ` from the session of ${fmtDay(date)}` : "";
  const tail = opts.soFar ? " so far" : on;
  if (count === 1) {
    return opts.only
      ? `${possessive(opts.only)} weights, the only signed view with weights${tail}.`
      : `The weights of the one signed view with weights${tail}.`;
  }
  if (!(Number.isFinite(count) && Number(count) > 1)) {
    if (opts.soFar) return "No signed view with weights has been filed yet.";
    if (opts.archived) return "The swarm recommendation as the session's archived record states it.";
    return `The swarm recommendation as the session${date ? ` of ${fmtDay(date)}` : ""} published it.`;
  }
  if (opts.weighted && !opts.soFar) return `The ${numberWord(Number(count))} signed views' weights${on}, combined sleeve by sleeve. The judges' honesty scores set how much each view counts.`;
  return `${opts.soFar ? "So far, the" : "The"} mean of the ${numberWord(Number(count))} signed views' weights${on}, sleeve by sleeve. Each view counts the same.`;
}

/**
 * Why a collecting session draws no mix: nothing filed, or views filed and
 * sealed until the window closes (issue 1921), which carry no weights yet.
 * @param {number} filed the views filed so far
 */
export function noMixYet(filed) {
  if (!(filed > 0)) return "No signed view filed yet in this session.";
  return filed === 1 ? "One signed view filed. Its weights show when the window closes." : `${filed} signed views filed. Their weights show when the window closes.`;
}

/**
 * The views a recommendation is made from: those that carry weights, and the
 * analyst's name when there is one.
 * @param {any[]} takes @param {(t: any) => unknown} [weightsOf]
 * @returns {{ count: number, only: string | null }}
 */
export function viewsWithWeights(takes, weightsOf = (t) => weightMap(t?.weights)) {
  const w = (takes || []).filter((t) => weightsOf(t));
  const only = w.length === 1 ? String(w[0]?.memberName || w[0]?.member_name || w[0]?.memberHandle || "") || null : null;
  return { count: w.length, only };
}

// "Since": the session the column's head names, which is the nearest earlier
// one that published weights, not always the session just before.
export const SINCE_TIP = "Change from the swarm recommendation of the nearest earlier session that published one.";

// Signed views: the count a session row prints, "6/9". One sentence on the
// hub, the subject page and every subject's sessions table; a column that
// also prints the share says so.
export const SIGNED_VIEWS_TIP = "Analysts who filed a signed view, of the seats active in the session.";
export const SIGNED_VIEWS_SHARE_TIP = "Analysts who filed a signed view, of the seats active in the session.";

// Latest session: what a member last did, dated on one clock for both roles
// (David, 8 Dec 2026), the day of the session it filed in, as its own page
// lists it. A judgement written on the 7th for the 6th's session reads Dec 6.
export const LATEST_SESSION_TIP = "The day of the latest session it filed in: a signed view for an analyst, a judgement for a judge.";

// When the targets change, in one sentence wherever the rule is stated: the
// hub's steps, the subject page, /model-portfolio and the home page.
export const TARGETS_RULE = "When an Update is applied, the swarm recommendation becomes the weights in force.";

/** Self-rated confidence. */
export const CONFIDENCE_TIP = "How sure the analyst says it is, 0 to 100%. Its own rating, not a probability we measure.";

const shares = [REGIME_RISK_ON.risk_off, REGIME_RISK_ON.neutral, REGIME_RISK_ON.risk_on].map((v) => `${v}%`);
/** Risk-on share. */
export const RISK_ON_TIP = `The weights outside the risk-off sleeve. The day's regime sets ${shares[0]}, ${shares[1]} or ${shares[2]}.`;
/** Expected yearly swing. */
export const SWING_TIP = "The yearly swing these weights would have had over the past year. The risk-off sleeve counts as cash.";
