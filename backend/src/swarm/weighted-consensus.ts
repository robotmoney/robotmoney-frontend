// Judges' scores, reputation and the reputation-weighted result (issue 1839,
// decision D104 items 5 to 7, docs/technical/house-swarm-seats-spec.md
// sections 10 and 11). The arithmetic is the contract's
// (`computeWeightedConsensus` in contract/src/weighted-consensus.js), shared
// with the receipt verifier and judge-replay.ts; this module is its database
// seam.
//
//   recordJudgeScores   writes a judge's scores, in the transaction that
//                       records its judgement (domain.submitJudgement).
//   weightedConsensus   THE ONLY WRITER OF A SESSION'S RESULT. Called once, by
//                       epoch.finalizeEpoch, in the transaction of the draw
//                       and the publication, from the on-time candidates. It
//                       writes the result (or withholds it), keeps the plain
//                       mean beside it as `plain_mean`, applies the D101
//                       `no judge portfolio` hold, holds a thin session
//                       (domain.holdThinSession) and freezes the per-session
//                       record. A rolled-back finalize writes none of it.
//   reputationBefore    each judge and analyst pair's reputation before a
//                       session, folded from the stored scores of every
//                       earlier published session in publication order.
//   sessionScoring      the frozen record and the scores, for the session read.
//
// domain.ts re-exports `weightedConsensus`, so the result's author is named
// where the plain mean (`meanTakeWeights`) lives. This module reads domain.ts
// only at call time, never at load, so the import cycle carries no risk.
import {
  CONSENSUS_RULE_PLAIN,
  CONSENSUS_RULE_WEIGHTED,
  REPUTATION_START_E8,
  SCORE_SCALE,
  computeWeightedConsensus,
  foldReputation,
  reputationKey,
  scoreToE8,
  type ConsensusRule,
  type ShareEntry,
  type WeightedConsensusJudge,
} from "@robotmoney/contract";
import { type DbHandle, sql } from "../db/client.ts";
import { on, registerQuery } from "../db/registry.ts";
import { holdThinSession, loadFrozenTakeSet, type SessionHeld } from "./domain.ts";
import type { JudgeScore } from "./judge.ts";

const ADMIN_ROUTE = "src/api/routes/swarm-admin";
const JUDGE_ROUTE = "src/api/routes/swarm-judge-participant";
const SWARM_ROUTE = "src/api/routes/swarm";
const SAMPLE_UUID = "00000000-0000-0000-0000-000000000000";

// ── Test seam: the date the scores grace is judged on ───────────────────────

let scoresToday: string | null = null;
/** A test's clock for the scores grace date; null restores the database clock. */
export function setJudgeScoresTodayForTests(d: string | null): void {
  scoresToday = d;
}
/** The UTC date the grace date is compared with: the test clock, or the day of `present`. */
export function judgeScoresToday(present: string): string {
  return scoresToday ?? String(present).slice(0, 10);
}

// ── Writing a judge's scores ────────────────────────────────────────────────

const insertScore = registerQuery({
  role: "rm_app",
  object: "swarm_judgement_scores",
  privileges: ["INSERT"],
  site: "src/swarm/weighted-consensus:recordJudgeScores",
  purpose: "Record a judge's honesty score for one final take, in the transaction that records its judgement (issue 1839).",
  callers: [JUDGE_ROUTE],
  probe: {
    statement: `INSERT INTO swarm_judgement_scores
        (judgement_id, session_id, member_id, confidence, honesty, soundness, signals, evidence, figure)
      SELECT $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9 WHERE false`,
    params: [1, SAMPLE_UUID, "probe", 1, 0, 0, "[]", "", null],
  },
});

/** Write one judgement's scores. Call inside submitJudgement's transaction, after the judgement row. */
export async function recordJudgeScores(tx: DbHandle, judgementId: number, sessionId: string, scores: readonly JudgeScore[]): Promise<void> {
  for (const s of scores) {
    await on(tx, insertScore)`INSERT INTO swarm_judgement_scores
        (judgement_id, session_id, member_id, confidence, honesty, soundness, signals, evidence, figure)
      VALUES (${judgementId}, ${sessionId}, ${s.member_id}, ${s.confidence}, ${s.deductions.honesty}, ${s.deductions.soundness},
              ${sql.json(s.signals as never)}::jsonb, ${s.evidence}, ${s.figure})`;
  }
}

// ── Reputation ──────────────────────────────────────────────────────────────

const HISTORY_PROBE = {
  statement: `SELECT j.judged_by_member_id AS judge_member_id, sc.member_id AS analyst_member_id, sc.confidence
      FROM swarm_session_weighted_consensus w
      JOIN swarm_sessions ss ON ss.id = w.session_id
      JOIN swarm_judgement_scores sc ON sc.judgement_id = ANY (w.candidate_judgement_ids)
      JOIN swarm_session_judgements j ON j.id = sc.judgement_id
      LEFT JOIN swarm_sessions tgt ON tgt.id = $1
     WHERE ss.state = 'published' AND w.session_id <> $1
       AND (tgt.published_at IS NULL OR (ss.published_at, ss.id) < (tgt.published_at, tgt.id))
     ORDER BY ss.published_at, ss.id, sc.judgement_id, sc.member_id`,
  params: [SAMPLE_UUID],
} as const;
const historyFrozen = registerQuery({
  role: "rm_app",
  object: "swarm_session_weighted_consensus",
  privileges: ["SELECT"],
  site: "src/swarm/weighted-consensus:reputationHistory.frozen",
  purpose: "Read every earlier published session's on-time candidates, for each judge and analyst pair's reputation (issue 1839).",
  callers: [ADMIN_ROUTE, SWARM_ROUTE],
  probe: HISTORY_PROBE,
});
const historySessions = registerQuery({
  role: "rm_app",
  object: "swarm_sessions",
  privileges: ["SELECT"],
  site: "src/swarm/weighted-consensus:reputationHistory.sessions",
  purpose: "Order the score history by publication, published sessions before the target only (issue 1839).",
  callers: [ADMIN_ROUTE, SWARM_ROUTE],
  probe: HISTORY_PROBE,
});
const historyScores = registerQuery({
  role: "rm_app",
  object: "swarm_judgement_scores",
  privileges: ["SELECT"],
  site: "src/swarm/weighted-consensus:reputationHistory.scores",
  purpose: "Read the stored scores reputation is folded from (issue 1839).",
  callers: [ADMIN_ROUTE, SWARM_ROUTE],
  probe: HISTORY_PROBE,
});
const historyJudgements = registerQuery({
  role: "rm_app",
  object: "swarm_session_judgements",
  privileges: ["SELECT"],
  site: "src/swarm/weighted-consensus:reputationHistory.judgements",
  purpose: "Name the judge of each stored score (issue 1839).",
  callers: [ADMIN_ROUTE, SWARM_ROUTE],
  probe: HISTORY_PROBE,
});

/** One stored score in publication order, as reputation folds it. */
export interface ScoreHistoryEntry { judge_member_id: string; analyst_member_id: string; confidence_e8: number }

/**
 * The score history of every session published BEFORE `sessionId`, in
 * publication order: each on-time candidate's score of each final take. At
 * finalize the target is not yet published (`published_at` is NULL), so every
 * published session is earlier. On replay the target is published, so only
 * sessions strictly before it in the fold order `(published_at, id)` count, and
 * a session published later never changes an older session's reputations. A
 * judge with no on-time answer has no entry, and neither does an absent
 * analyst, so neither moves a reputation. Judging `off` sessions freeze no
 * candidates and so move none.
 */
export async function reputationHistory(h: DbHandle, sessionId: string): Promise<ScoreHistoryEntry[]> {
  const rows = await on(h, historyFrozen, historySessions, historyScores, historyJudgements)<{ judge_member_id: string; analyst_member_id: string; confidence: number }>`
    SELECT j.judged_by_member_id AS judge_member_id, sc.member_id AS analyst_member_id, sc.confidence
      FROM swarm_session_weighted_consensus w
      JOIN swarm_sessions ss ON ss.id = w.session_id
      JOIN swarm_judgement_scores sc ON sc.judgement_id = ANY (w.candidate_judgement_ids)
      JOIN swarm_session_judgements j ON j.id = sc.judgement_id
      LEFT JOIN swarm_sessions tgt ON tgt.id = ${sessionId}
     WHERE ss.state = 'published' AND w.session_id <> ${sessionId}
       AND (tgt.published_at IS NULL OR (ss.published_at, ss.id) < (tgt.published_at, tgt.id))
     ORDER BY ss.published_at, ss.id, sc.judgement_id, sc.member_id`;
  return rows.map((r) => ({ judge_member_id: r.judge_member_id, analyst_member_id: r.analyst_member_id, confidence_e8: scoreToE8(Number(r.confidence)) }));
}

/** Each pair's reputation before `sessionId`, as a lookup on the integer scale. */
export async function reputationBefore(h: DbHandle, sessionId: string): Promise<(judge: string, analyst: string) => number> {
  const folded = foldReputation(await reputationHistory(h, sessionId));
  return (judge, analyst) => folded.get(reputationKey(judge, analyst)) ?? REPUTATION_START_E8;
}

// ── The result, at finalize ─────────────────────────────────────────────────

const readSession = registerQuery({
  role: "rm_app",
  object: "swarm_sessions",
  privileges: ["SELECT", "UPDATE"],
  site: "src/swarm/weighted-consensus:weightedConsensus.session",
  purpose: "Lock the publishing session and read its mode and recommendation before its result is written (issue 1839).",
  callers: [ADMIN_ROUTE],
  probe: { statement: "SELECT judge_mode, swarm_recommendation FROM swarm_sessions WHERE id = $1 FOR UPDATE", params: [SAMPLE_UUID] },
});
const readCandidates = registerQuery({
  role: "rm_app",
  object: "swarm_session_judgements",
  privileges: ["SELECT"],
  site: "src/swarm/weighted-consensus:weightedConsensus.candidates",
  purpose: "Read the on-time candidate judgements' judges, in judgement order (issue 1839).",
  callers: [ADMIN_ROUTE],
  probe: { statement: "SELECT id, judged_by_member_id FROM swarm_session_judgements WHERE id = ANY ($1::bigint[]) ORDER BY id", params: ["{}"] },
});
const readScores = registerQuery({
  role: "rm_app",
  object: "swarm_judgement_scores",
  privileges: ["SELECT"],
  site: "src/swarm/weighted-consensus:weightedConsensus.scores",
  purpose: "Read the candidates' scores the result is computed from (issue 1839).",
  callers: [ADMIN_ROUTE, SWARM_ROUTE],
  probe: {
    statement: "SELECT judgement_id, member_id, confidence, honesty, soundness, signals, evidence, figure FROM swarm_judgement_scores WHERE judgement_id = ANY ($1::bigint[]) ORDER BY judgement_id, member_id",
    params: ["{}"],
  },
});
const writeRecommendation = registerQuery({
  role: "rm_app",
  object: "swarm_sessions",
  privileges: ["UPDATE", "SELECT"],
  site: "src/swarm/weighted-consensus:weightedConsensus.write",
  purpose: "Write the session's result, its rule and the plain mean beside it, before finalize publishes it (issue 1839).",
  callers: [ADMIN_ROUTE],
  probe: {
    statement: `UPDATE swarm_sessions SET swarm_recommendation = $1::jsonb
    WHERE id = $2 AND state <> 'published'
    RETURNING id`,
    params: ["{}", SAMPLE_UUID],
  },
});
const freezeRecord = registerQuery({
  role: "rm_app",
  object: "swarm_session_weighted_consensus",
  privileges: ["INSERT"],
  site: "src/swarm/weighted-consensus:weightedConsensus.freeze",
  purpose: "Freeze the session's rule, candidates, reputations before, take weights, portfolios, plain mean and result (issue 1839).",
  callers: [ADMIN_ROUTE],
  probe: {
    statement: `INSERT INTO swarm_session_weighted_consensus
        (session_id, rule, candidate_judgement_ids, judges, plain_mean, result, no_portfolio, held)
      SELECT $1, $2, $3::bigint[], $4::jsonb, $5::jsonb, $6::jsonb, $7, $8 WHERE false`,
    params: [SAMPLE_UUID, CONSENSUS_RULE_PLAIN, "{}", "[]", null, null, false, false],
  },
});

/** The concern a `no judge portfolio` hold carries (D101's second override). */
export const NO_PORTFOLIO_CONCERN = "No judge portfolio: every scoring judge's take weights sum to 0, so the session publishes no result.";

/** What finalize learns from weightedConsensus. */
export interface WeightedConsensusOutcome {
  /** The rule the result was published under; null for `no_consensus` (no result). */
  rule: ConsensusRule | null;
  /** The published result; null when withheld (no consensus, no portfolio, held, or no weights). */
  result: ShareEntry[] | null;
  plainMean: ShareEntry[] | null;
  noPortfolio: boolean;
  held: SessionHeld | null;
  judges: WeightedConsensusJudge[];
}

/**
 * Write the session's result at finalize, in the caller's transaction, after
 * the draw. `outcome` is finalize's outcome; `candidateJudgementIds` the
 * on-time candidates the draw listed (empty when no draw ran).
 *
 *   no_consensus         no on-time judge: no result under any rule, the
 *                        targets stand, nothing frozen. The stored mean stays
 *                        on the recommendation as before (it is the session's
 *                        own math, never applied).
 *   judging off          the plain mean under plain-mean-v1; no reputation moves.
 *   no candidate scored  the plain mean under plain-mean-v1 (an outside judge
 *                        before the grace date sends no scores).
 *   otherwise            the reputation-weighted result, rule
 *                        reputation-weighted-v1; with no judge portfolio, no
 *                        result and the advice forced to `hold`.
 *
 * A thin session is then held (domain.holdThinSession) and publishes no
 * result, and its scores still move reputation: the frozen record carries its
 * candidates. A subject with no weights (position_actions) publishes no result
 * whatever the rule, and its scores still move reputation.
 */
export async function weightedConsensus(
  tx: DbHandle,
  sessionId: string,
  opts: { outcome: string; candidateJudgementIds: readonly number[] },
): Promise<WeightedConsensusOutcome> {
  const [s] = await on(tx, readSession)<{ judge_mode: string | null; swarm_recommendation: Record<string, unknown> | null }>`
    SELECT judge_mode, swarm_recommendation FROM swarm_sessions WHERE id = ${sessionId} FOR UPDATE`;
  if (!s) throw new Error(`weightedConsensus: no session ${sessionId}`);
  const rec = { ...(s.swarm_recommendation ?? {}) } as Record<string, unknown>;
  // The plain mean meanTakeWeights wrote at aggregation, kept beside the result.
  const plainMean = Array.isArray(rec.weights) && rec.weights.length > 0 ? (rec.weights as ShareEntry[]) : null;
  const weighted = rec.type === "bucket_weights";

  let rule: ConsensusRule | null;
  let result: ShareEntry[] | null;
  let judges: WeightedConsensusJudge[] = [];
  let noPortfolio = false;
  if (opts.outcome === "no_consensus") {
    rule = null;
    result = null;
  } else if (s.judge_mode === "off" || opts.candidateJudgementIds.length === 0) {
    rule = CONSENSUS_RULE_PLAIN;
    result = plainMean;
  } else {
    const computed = await computeFromStore(tx, sessionId, opts.candidateJudgementIds);
    rule = computed.rule;
    judges = computed.judges;
    if (computed.rule === CONSENSUS_RULE_WEIGHTED) {
      result = weighted ? computed.result : null;
      noPortfolio = weighted && computed.noPortfolio;
    } else {
      result = plainMean;
    }
  }

  rec.plain_mean = plainMean;
  rec.consensus_rule = rule;
  if (result) rec.weights = result;
  else if (rule !== null) delete rec.weights;
  if (noPortfolio) {
    // D101 stands, with one more program override: no judge portfolio is a hold.
    const rs = (rec.release_safety ?? {}) as Record<string, unknown>;
    const concerns = Array.isArray(rs.concerns) ? rs.concerns : [];
    rec.release_safety = { ...rs, release: "hold", concerns: [{ text: NO_PORTFOLIO_CONCERN, about: "session" }, ...concerns] };
  }
  await on(tx, writeRecommendation)`
    UPDATE swarm_sessions SET swarm_recommendation = ${sql.json(rec as never)}
    WHERE id = ${sessionId} AND state <> 'published'
    RETURNING id`;

  // HELD (issue 1805) after the result is written, so a held session withholds
  // the result it would have published, and its frozen record says so.
  const held = await holdThinSession(tx, sessionId);
  const published = held ? null : result;
  if (rule !== null) {
    await on(tx, freezeRecord)`INSERT INTO swarm_session_weighted_consensus
        (session_id, rule, candidate_judgement_ids, judges, plain_mean, result, no_portfolio, held)
      VALUES (${sessionId}, ${rule}, ${[...opts.candidateJudgementIds]}::bigint[], ${sql.json(judges as never)}::jsonb,
              ${plainMean === null ? null : sql.json(plainMean as never)}::jsonb, ${published === null ? null : sql.json(published as never)}::jsonb,
              ${noPortfolio}, ${held !== null})`;
  }
  return { rule, result: published, plainMean, noPortfolio, held, judges };
}

/**
 * The computation over what is stored: the session's frozen takes, its
 * candidates' stored scores and each pair's reputation folded from every
 * other published session. Read only. Shared by the writer above and the
 * replay audit, so the two can never compute the result two ways.
 */
async function computeFromStore(h: DbHandle, sessionId: string, candidateJudgementIds: readonly number[]) {
  const frozen = await loadFrozenTakeSet(sessionId, h);
  const takes = (frozen?.takes ?? []).map((t: any) => ({ member_id: String(t.member_id), weights: t.payload?.weights ?? null }));
  const ids = [...candidateJudgementIds];
  const candidates = await on(h, readCandidates)<{ id: string; judged_by_member_id: string }>`
    SELECT id, judged_by_member_id FROM swarm_session_judgements WHERE id = ANY (${ids}::bigint[]) ORDER BY id`;
  const scoreRows = await on(h, readScores)<{ judgement_id: string; member_id: string; confidence: number }>`
    SELECT judgement_id, member_id, confidence, honesty, soundness, signals, evidence, figure FROM swarm_judgement_scores WHERE judgement_id = ANY (${ids}::bigint[]) ORDER BY judgement_id, member_id`;
  const byJudgement = new Map<string, { member_id: string; confidence: number }[]>();
  for (const r of scoreRows) {
    const list = byJudgement.get(String(r.judgement_id)) ?? [];
    list.push({ member_id: r.member_id, confidence: Number(r.confidence) });
    byJudgement.set(String(r.judgement_id), list);
  }
  return computeWeightedConsensus({
    takes,
    judges: candidates.map((c) => ({ judgement_id: Number(c.id), member_id: c.judged_by_member_id, scores: byJudgement.get(String(c.id)) ?? null })),
    reputationBefore: await reputationBefore(h, sessionId),
  });
}

const readFrozenForReplay = registerQuery({
  role: "rm_app",
  object: "swarm_session_weighted_consensus",
  privileges: ["SELECT"],
  site: "src/swarm/weighted-consensus:replayWeightedResult.frozen",
  purpose: "Read a published session's frozen rule and candidates for the read-only replay audit (issue 1839).",
  callers: [ADMIN_ROUTE],
  probe: { statement: "SELECT rule, candidate_judgement_ids, held FROM swarm_session_weighted_consensus WHERE session_id = $1", params: [SAMPLE_UUID] },
});

/**
 * THE REPLAY'S RECOMPUTATION (read only). For a session finalize froze under
 * reputation-weighted-v1: the result recomputed from the stored scores and the
 * folded reputations. Null for a session with no frozen record (published
 * before issue 1839) or frozen under plain-mean-v1, whose published vector is
 * the plain mean.
 */
export async function replayWeightedResult(
  sessionId: string,
  h: DbHandle = sql,
): Promise<{ rule: ConsensusRule; result: ShareEntry[] | null; held: boolean } | null> {
  const [row] = await on(h, readFrozenForReplay)<{ rule: ConsensusRule; candidate_judgement_ids: (string | number)[]; held: boolean }>`
    SELECT rule, candidate_judgement_ids, held FROM swarm_session_weighted_consensus WHERE session_id = ${sessionId}`;
  if (!row || row.rule !== CONSENSUS_RULE_WEIGHTED) return null;
  const computed = await computeFromStore(h, sessionId, (row.candidate_judgement_ids ?? []).map(Number));
  return { rule: row.rule, result: computed.result, held: row.held };
}

// ── The session read ────────────────────────────────────────────────────────

const readFrozen = registerQuery({
  role: "rm_app",
  object: "swarm_session_weighted_consensus",
  privileges: ["SELECT"],
  site: "src/swarm/weighted-consensus:sessionScoring.frozen",
  purpose: "Read a published session's frozen weighted result for the session read (issue 1839).",
  callers: [SWARM_ROUTE, ADMIN_ROUTE],
  probe: {
    statement: "SELECT rule, candidate_judgement_ids, judges, plain_mean, result, no_portfolio, held FROM swarm_session_weighted_consensus WHERE session_id = $1",
    params: [SAMPLE_UUID],
  },
});

/** One judge's score of one take, with the take's reputation before and weight under that judge. */
export interface SessionScoringTake {
  memberId: string;
  confidence: number;
  deductions: { honesty: number; soundness: number };
  signals: string[];
  evidence: string;
  figure: string | null;
  reputationBefore: number;
  takeWeight: number;
}

export interface SessionScoringJudge {
  judgementId: number;
  memberId: string;
  scored: boolean;
  takes: SessionScoringTake[];
  portfolio: ShareEntry[] | null;
}

export interface SessionScoring {
  rule: ConsensusRule;
  plainMean: ShareEntry[] | null;
  result: ShareEntry[] | null;
  noPortfolio: boolean;
  held: boolean;
  judges: SessionScoringJudge[];
}

/** The frozen record of a session and its candidates' scores, or null for a session published before it existed. */
export async function sessionScoring(sessionId: string, h: DbHandle = sql): Promise<SessionScoring | null> {
  const [row] = await on(h, readFrozen)<{
    rule: ConsensusRule; candidate_judgement_ids: (string | number)[]; judges: WeightedConsensusJudge[];
    plain_mean: ShareEntry[] | null; result: ShareEntry[] | null; no_portfolio: boolean; held: boolean;
  }>`SELECT rule, candidate_judgement_ids, judges, plain_mean, result, no_portfolio, held FROM swarm_session_weighted_consensus WHERE session_id = ${sessionId}`;
  if (!row) return null;
  const ids = (row.candidate_judgement_ids ?? []).map(Number);
  const scoreRows = ids.length === 0 ? [] : await on(h, readScores)<{
    judgement_id: string; member_id: string; confidence: number; honesty: number; soundness: number; signals: string[]; evidence: string; figure: string | null;
  }>`
      SELECT judgement_id, member_id, confidence, honesty, soundness, signals, evidence, figure FROM swarm_judgement_scores WHERE judgement_id = ANY (${ids}::bigint[]) ORDER BY judgement_id, member_id`;
  const scoreOf = new Map(scoreRows.map((r) => [`${r.judgement_id}:${r.member_id}`, r]));
  const judges: SessionScoringJudge[] = (row.judges ?? []).map((j) => ({
    judgementId: Number(j.judgement_id),
    memberId: j.member_id,
    scored: j.scored === true,
    portfolio: j.portfolio ?? null,
    takes: (j.takes ?? []).map((t) => {
      const sc = scoreOf.get(`${j.judgement_id}:${t.member_id}`);
      return {
        memberId: t.member_id,
        confidence: sc ? Number(sc.confidence) : t.confidence_e8 / SCORE_SCALE,
        deductions: { honesty: sc ? Number(sc.honesty) : 0, soundness: sc ? Number(sc.soundness) : 0 },
        signals: Array.isArray(sc?.signals) ? sc!.signals : [],
        evidence: sc?.evidence ?? "",
        figure: sc?.figure ?? null,
        reputationBefore: t.reputation_before_e8 / SCORE_SCALE,
        takeWeight: t.take_weight_e8 / SCORE_SCALE,
      };
    }),
  }));
  return { rule: row.rule, plainMean: row.plain_mean, result: row.result, noPortfolio: row.no_portfolio, held: row.held, judges };
}
