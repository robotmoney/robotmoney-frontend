// The reputation-weighted result (issue 1839, decision D104 items 5 to 7,
// docs/technical/house-swarm-seats-spec.md section 11). PURE: no database, no
// clock, no environment. One definition, read by three callers that must agree
// to the last digit:
//
//   - `weightedConsensus` (backend/src/swarm/weighted-consensus.ts, re-exported
//     by domain.ts), the only writer of a session's result, at finalize;
//   - `judge-replay.ts`, which recomputes a published result from the takes
//     and the stored scores;
//   - the consensus receipt verifier (`receiptSemanticErrors`, schema 1.1),
//     which recomputes it from the receipt alone.
//
// A JUDGE AUTHORS NO WEIGHT. It scores each final take for honesty, 0 to 1.
// This file turns those scores into weights:
//
//   reputation, per judge and analyst, starts at 1. After each published
//   session, for each on-time candidate judge and each analyst it scored:
//     score < reputation:  reputation <- reputation - 0.5 x (reputation - score)
//     score > reputation:  reputation <- reputation + 0.1 x (score - reputation)
//   take weight = min(c, (c + r) / 2), c today's score, r the reputation before
//   judge portfolio = sum(w x take shares) / sum(w), over takes with a vector;
//                     no portfolio when the weights sum to 0
//   result = the mean of the judges' portfolios, normalized and rounded as
//            meanTakeWeights rounds (8 decimals, the last bucket takes the
//            remainder). Rule id `reputation-weighted-v1`.
//
// INTEGERS FOR EVERY SCORE, REPUTATION AND TAKE WEIGHT. They are carried in
// units of 1e-8 (`*_e8`), so a reputation folded over a hundred sessions is the
// same integer in every process, and a receipt (whose numbers are all integers)
// can carry them exactly. Each half or tenth step rounds half up on integers.

/** The published rule id of the reputation-weighted result. */
export const CONSENSUS_RULE_WEIGHTED = "reputation-weighted-v1";
/** The rule id of the plain mean, published under judging `off` or when no candidate scored. */
export const CONSENSUS_RULE_PLAIN = "plain-mean-v1";
/** One whole unit (a score or reputation of 1) in the integer scale. */
export const SCORE_SCALE = 100_000_000;
/** Every pair's reputation before its first published score. */
export const REPUTATION_START_E8 = SCORE_SCALE;

/** A score in [0, 1] as an integer in units of 1e-8, clamped into range. */
export function scoreToE8(value) {
  const n = Math.round(Number(value) * SCORE_SCALE);
  if (!Number.isFinite(n)) throw new RangeError(`scoreToE8: ${value} is not a number`);
  return Math.min(SCORE_SCALE, Math.max(0, n));
}

/** round-half-up(a / b) for integers a >= 0, b > 0, on integers only. */
function roundDiv(a, b) {
  return Math.floor((2 * a + b) / (2 * b));
}

/** The reputation after one published score: 50% of the way down, 10% of the way up. */
export function nextReputationE8(reputationE8, scoreE8) {
  if (scoreE8 < reputationE8) return reputationE8 - roundDiv(reputationE8 - scoreE8, 2);
  if (scoreE8 > reputationE8) return reputationE8 + roundDiv(scoreE8 - reputationE8, 10);
  return reputationE8;
}

/** min(c, (c + r) / 2), on the integer scale. */
export function takeWeightE8(confidenceE8, reputationBeforeE8) {
  return Math.min(confidenceE8, roundDiv(confidenceE8 + reputationBeforeE8, 2));
}

/** The map key of one judge and analyst pair. */
export function reputationKey(judgeMemberId, analystMemberId) {
  return `${judgeMemberId}\u0000${analystMemberId}`;
}

/**
 * Fold a score history, in publication order, into each pair's reputation.
 * `history` holds one entry per published score of an on-time candidate:
 * `{ judge_member_id, analyst_member_id, confidence_e8 }`. A pair never scored
 * is absent from the map and reads REPUTATION_START_E8.
 */
export function foldReputation(history) {
  const out = new Map();
  for (const h of history) {
    const key = reputationKey(h.judge_member_id, h.analyst_member_id);
    out.set(key, nextReputationE8(out.get(key) ?? REPUTATION_START_E8, h.confidence_e8));
  }
  return out;
}

/** A take's vector as shares that sum to 1, or null when it is not a valid vector (as normalizedTakeWeights). */
export function normalizedShares(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const seen = new Set();
  const entries = [];
  let total = 0;
  for (const candidate of value) {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const { bucket, weight } = candidate;
    if (typeof bucket !== "string" || bucket.trim() === "" || seen.has(bucket) ||
        typeof weight !== "number" || !Number.isFinite(weight) || weight < 0) return null;
    seen.add(bucket);
    entries.push({ bucket, weight });
    total += weight;
  }
  if (!(total > 0) || !Number.isFinite(total)) return null;
  return entries.map(({ bucket, weight }) => ({ bucket, weight: weight / total }));
}

const round8 = (v) => Math.round(v * 1e8) / 1e8;

/**
 * Weighted shares, normalized and rounded as meanTakeWeights rounds: buckets in
 * localeCompare order, each to 8 decimals, the last taking the remainder so the
 * result sums to exactly 1. `parts` is `[{ weight, shares }]` with `weight` > 0.
 */
function roundedMix(parts) {
  const totals = new Map();
  let weightTotal = 0;
  for (const { weight, shares } of parts) {
    weightTotal += weight;
    for (const s of shares) totals.set(s.bucket, (totals.get(s.bucket) ?? 0) + weight * s.weight);
  }
  const averaged = [...totals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bucket, total]) => ({ bucket, weight: total / weightTotal }));
  const averageTotal = averaged.reduce((sum, e) => sum + e.weight, 0);
  const result = averaged.map(({ bucket, weight }) => ({ bucket, weight: round8(weight / averageTotal) }));
  const last = result.length - 1;
  const prefix = result.slice(0, last).reduce((sum, e) => sum + e.weight, 0);
  result[last].weight = round8(1 - prefix);
  return result;
}

const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The whole computation for one session.
 *
 * @param {{
 *   takes: { member_id: string; weights: unknown }[];
 *   judges: { judgement_id: number; member_id: string; scores: { member_id: string; confidence: number }[] | null }[];
 *   reputationBefore: (judgeMemberId: string, analystMemberId: string) => number;
 * }} input
 *   `takes` are the session's final takes; `judges` the on-time candidates, a
 *   judge that sent no scores with `scores: null`; `reputationBefore` each
 *   pair's reputation before today, on the integer scale.
 * @returns the rule, each judge's per-take figures and portfolio, and the
 *   result: null when the rule is weighted and no judge has a portfolio, and
 *   null under `plain-mean-v1` (the caller publishes the plain mean it already has).
 */
export function computeWeightedConsensus(input) {
  const takes = [...input.takes].sort((a, b) => byCodePoint(a.member_id, b.member_id));
  const shares = new Map(takes.map((t) => [t.member_id, normalizedShares(t.weights)]));
  const judges = [...input.judges].sort((a, b) => a.judgement_id - b.judgement_id).map((j) => {
    if (j.scores == null) return { judgement_id: j.judgement_id, member_id: j.member_id, scored: false, takes: [], portfolio: null };
    const scoreOf = new Map(j.scores.map((s) => [s.member_id, s.confidence]));
    const rows = takes.map((t) => {
      const confidence_e8 = scoreToE8(scoreOf.get(t.member_id) ?? 0);
      const reputation_before_e8 = input.reputationBefore(j.member_id, t.member_id);
      return { member_id: t.member_id, confidence_e8, reputation_before_e8, take_weight_e8: takeWeightE8(confidence_e8, reputation_before_e8) };
    });
    const parts = rows
      .filter((r) => r.take_weight_e8 > 0 && shares.get(r.member_id) != null)
      .map((r) => ({ weight: r.take_weight_e8, shares: shares.get(r.member_id) }));
    return { judgement_id: j.judgement_id, member_id: j.member_id, scored: true, takes: rows, portfolio: parts.length ? roundedMix(parts) : null };
  });
  const anyScored = judges.some((j) => j.scored);
  if (!anyScored) return { rule: CONSENSUS_RULE_PLAIN, judges, result: null, noPortfolio: false };
  const portfolios = judges.map((j) => j.portfolio).filter((p) => p !== null);
  const result = portfolios.length ? roundedMix(portfolios.map((p) => ({ weight: 1, shares: p }))) : null;
  return { rule: CONSENSUS_RULE_WEIGHTED, judges, result, noPortfolio: result === null };
}
