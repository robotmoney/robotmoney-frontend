// THE REPUTATION-WEIGHTED RESULT (issue 1839, decision D104 items 5 to 7,
// docs/technical/house-swarm-seats-spec.md section 11).
//
// Every on-time judge scores every final take for honesty. weightedConsensus,
// at finalize and in the draw's transaction, turns the scores into take
// weights (min(c, (c + r) / 2)), each judge's portfolio (Σ w × take shares /
// Σ w) and the result (the mean of the portfolios, rule
// reputation-weighted-v1). The plain mean stays beside it. Every session here
// runs the real ladder (tests/support/scored-session.ts); the expected numbers
// are worked out in this file from the spec's formulas, not by the code under
// test.
import { expect, test } from "bun:test";
import { CONSENSUS_RULE_PLAIN, CONSENSUS_RULE_WEIGHTED, computeWeightedConsensus, REPUTATION_START_E8 } from "@robotmoney/contract";
import { sql } from "../src/db/client.ts";
import { finalizeEpoch } from "../src/swarm/domain.ts";
import { JUDGE_SCORES_REQUIRED_FROM } from "../src/swarm/judge.ts";
import { NO_PORTFOLIO_CONCERN, setJudgeScoresTodayForTests } from "../src/swarm/weighted-consensus.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { analyst, frozenOf, judge, judgeAnswer, recOf, scoredSession, sharesOf, SLEEVES } from "./support/scored-session.ts";
import { requestJudgingFor, seatJudge, submitSigned } from "./support/stub-judge.ts";
import { MODEL_PORTFOLIO_SUBJECT, allocationSubject } from "./support/model-portfolio-session.ts";

useCleanDatabasePerTest(import.meta.file);

const VECTORS = [
  [60, 10, 20, 10],
  [20, 30, 30, 20],
  [10, 10, 70, 10],
];

/** Σ w × shares / Σ w, in SLEEVES order; null when Σ w is 0. */
function portfolio(weights: number[], vectors: number[][]): number[] | null {
  const total = weights.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  return SLEEVES.map((_, b) => weights.reduce((acc, w, k) => acc + w * sharesOf(vectors[k]!)[b]!, 0) / total);
}
const mean = (ps: number[][]) => SLEEVES.map((_, b) => ps.reduce((acc, p) => acc + p[b]!, 0) / ps.length);
const bySleeve = (entries: { bucket: string; weight: number }[]) => SLEEVES.map((s) => entries.find((e) => e.bucket === s)!.weight);
const closeTo = (a: number[], b: number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 7));
const e8 = (v: number) => Math.round(v * 1e8);
const reputationAfter = (r: number, s: number) => (s < r ? r - 0.5 * (r - s) : s > r ? r + 0.1 * (s - r) : r);

test("for a fixture session, take weights are min(c, (c + r) / 2), each judge's portfolio is Σ w × weights / Σ w, a judge whose weights sum to 0 has none, and the result is the rounded mean of the portfolios under reputation-weighted-v1", async () => {
  const analysts = [await analyst("a0"), await analyst("a1"), await analyst("a2")];
  const judges = [await judge("j_one"), await judge("j_zero"), await judge("j_flat")];
  const takes = analysts.map((a, i) => ({ analyst: a, weights: VECTORS[i]! }));

  // Session 1: every pair starts at reputation 1, so each take weight is its score.
  const s1Scores = [[1, 0.5, 0.2], [0, 0, 0], [0.8, 0.8, 0.8]];
  const s1 = await scoredSession({ takes, judges: judges.map((j, i) => ({ judge: j, scores: s1Scores[i]! })) });
  const f1 = (await frozenOf(s1.sessionId))!;
  expect(f1.rule).toBe(CONSENSUS_RULE_WEIGHTED);
  const p1 = s1Scores.map((sc) => portfolio(sc, VECTORS));
  expect(p1[1]).toBeNull();
  expect(f1.judges[1].portfolio).toBeNull();
  for (const [j, frozen] of f1.judges.entries()) {
    expect(frozen.member_id).toBe(judges[j]!.id);
    expect(frozen.takes.map((t: any) => t.reputation_before_e8)).toEqual([REPUTATION_START_E8, REPUTATION_START_E8, REPUTATION_START_E8]);
    // Ordered by member id; map back to the analysts' order.
    const w = analysts.map((a) => frozen.takes.find((t: any) => t.member_id === a.id).take_weight_e8);
    expect(w).toEqual(s1Scores[j]!.map((c) => e8(Math.min(c, (c + 1) / 2))));
    if (p1[j]) closeTo(bySleeve(frozen.portfolio), p1[j]!);
  }
  const r1 = mean([p1[0]!, p1[2]!]);
  const rec1 = await recOf(s1.sessionId);
  expect(rec1.consensus_rule).toBe(CONSENSUS_RULE_WEIGHTED);
  closeTo(bySleeve(rec1.weights), r1);
  expect(rec1.weights.reduce((a: number, e: any) => a + Math.round(e.weight * 1e8), 0)).toBe(1e8);
  expect(rec1.weights.map((e: any) => e.bucket)).toEqual([...SLEEVES].sort((a, b) => a.localeCompare(b)));
  expect(f1.result).toEqual(rec1.weights);
  // The plain mean is kept beside it, and differs.
  closeTo(bySleeve(rec1.plain_mean), mean(VECTORS.map(sharesOf)));
  expect(f1.plain_mean).toEqual(rec1.plain_mean);

  // Session 2: reputation moved in session 1, so take weights now read it.
  const s2Scores = [[0.9, 0.9, 0.9], [1, 1, 1], [0.5, 1, 0.8]];
  const s2 = await scoredSession({ takes, judges: judges.map((j, i) => ({ judge: j, scores: s2Scores[i]! })) });
  const f2 = (await frozenOf(s2.sessionId))!;
  const p2: number[][] = [];
  for (const [j, frozen] of f2.judges.entries()) {
    const r = s1Scores[j]!.map((s) => reputationAfter(1, s));
    expect(analysts.map((a) => frozen.takes.find((t: any) => t.member_id === a.id).reputation_before_e8)).toEqual(r.map(e8));
    const w = s2Scores[j]!.map((c, k) => Math.min(c, (c + r[k]!) / 2));
    expect(analysts.map((a) => frozen.takes.find((t: any) => t.member_id === a.id).take_weight_e8)).toEqual(w.map(e8));
    const p = portfolio(w, VECTORS)!;
    closeTo(bySleeve(frozen.portfolio), p);
    p2.push(p);
  }
  closeTo(bySleeve((await recOf(s2.sessionId)).weights), mean(p2));
});

test("the pure rule: a judge whose take weights sum to 0 contributes no portfolio, and with no portfolio at all there is no result", () => {
  const takes = [{ member_id: "a", weights: [{ bucket: "x", weight: 1 }] }, { member_id: "b", weights: [{ bucket: "x", weight: 1 }] }];
  const none = computeWeightedConsensus({
    takes,
    judges: [{ judgement_id: 1, member_id: "j", scores: [{ member_id: "a", confidence: 0 }, { member_id: "b", confidence: 0 }] }],
    reputationBefore: () => REPUTATION_START_E8,
  });
  expect(none).toMatchObject({ rule: CONSENSUS_RULE_WEIGHTED, result: null, noPortfolio: true });
  expect(none.judges[0]!.portfolio).toBeNull();
  const unscored = computeWeightedConsensus({ takes, judges: [{ judgement_id: 1, member_id: "j", scores: null }], reputationBefore: () => REPUTATION_START_E8 });
  expect(unscored).toMatchObject({ rule: CONSENSUS_RULE_PLAIN, result: null, noPortfolio: false });
});

test("weightedConsensus writes inside the finalize transaction: a finalize rolled back writes neither the result nor the frozen record, and plainMean is stored beside the result", async () => {
  const analysts = [await analyst("rb0"), await analyst("rb1")];
  const j = await judge("j_rollback");
  // Run the ladder to `judging` with one scored answer, then make the publish fail.
  await fixtureDb.unsafe(`
    CREATE OR REPLACE FUNCTION rm_test_refuse_publish() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.state = 'published' AND OLD.state <> 'published' THEN RAISE EXCEPTION 'test: publish refused'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER rm_test_refuse_publish BEFORE UPDATE ON swarm_sessions FOR EACH ROW EXECUTE FUNCTION rm_test_refuse_publish();`);
  let sessionId = "";
  const subjectId = `rollback_${crypto.randomUUID().slice(0, 8)}`;
  try {
    await expect(scoredSession({
      subjectId,
      takes: analysts.map((a, i) => ({ analyst: a, weights: VECTORS[i]! })),
      judges: [{ judge: j, scores: [1, 0.3] }],
    })).rejects.toThrow("test: publish refused");
    const row = (await sql`SELECT id, state FROM swarm_sessions WHERE subject_id = ${subjectId}`)[0]!;
    expect(row.state).toBe("judging");
    sessionId = String(row.id);
    const rec = await recOf(sessionId);
    expect(rec.consensus_rule).toBeUndefined();
    expect(rec.plain_mean).toBeUndefined();
    closeTo(bySleeve(rec.weights), mean(VECTORS.slice(0, 2).map(sharesOf)));
    expect(await frozenOf(sessionId)).toBeUndefined();
  } finally {
    await fixtureDb.unsafe(`DROP TRIGGER rm_test_refuse_publish ON swarm_sessions; DROP FUNCTION rm_test_refuse_publish();`);
  }
  // With the publish allowed, the same finalize writes both, the plain mean beside the result.
  expect(await finalizeEpoch(sessionId)).toMatchObject({ ok: true, state: "published", outcome: "judged" });
  const rec = await recOf(sessionId);
  const frozen = (await frozenOf(sessionId))!;
  expect(rec.consensus_rule).toBe(CONSENSUS_RULE_WEIGHTED);
  closeTo(bySleeve(rec.plain_mean), mean(VECTORS.slice(0, 2).map(sharesOf)));
  closeTo(bySleeve(rec.weights), portfolio([1, 0.3], VECTORS.slice(0, 2))!);
  expect(frozen.result).toEqual(rec.weights);
  expect(frozen.plain_mean).toEqual(rec.plain_mean);
});

test("with no judge portfolio the advice is hold and no result publishes; with no on-time judge the outcome is no_consensus and the targets stand; a held session publishes no result and its scores move reputation", async () => {
  const analysts = [await analyst("np0"), await analyst("np1")];
  const takes = analysts.map((a, i) => ({ analyst: a, weights: VECTORS[i]! }));
  const zero = await judge("j_all_zero");

  // Every scoring judge's weights sum to 0: hold, whatever the drawn judge said.
  const np = await scoredSession({ takes, judges: [{ judge: zero, scores: [0, 0], release: "safe" }] });
  const rec = await recOf(np.sessionId);
  expect(rec.release_safety.release).toBe("hold");
  expect(rec.release_safety.concerns[0]).toEqual({ text: NO_PORTFOLIO_CONCERN, about: "session" });
  expect(rec.weights).toBeUndefined();
  expect(rec.plain_mean.length).toBe(4);
  expect((await frozenOf(np.sessionId))!).toMatchObject({ no_portfolio: true, result: null });

  // No on-time judge on the model portfolio: no_consensus, no result, targets stand.
  await allocationSubject();
  const targetsBefore = (await sql`SELECT buckets, asof FROM allocation_framework WHERE id = 1`)[0];
  const nc = await scoredSession({ subjectId: MODEL_PORTFOLIO_SUBJECT, takes, judges: [] });
  expect(nc.finalized).toMatchObject({ outcome: "no_consensus" });
  const ncRec = await recOf(nc.sessionId);
  // No result is published under any rule: the stored mean stays the session's
  // own math, as before issue 1839, and nothing applies it.
  expect(ncRec.consensus_rule).toBeNull();
  expect(ncRec.weights).toEqual(ncRec.plain_mean);
  expect(ncRec.plain_mean).not.toBeNull();
  expect(await frozenOf(nc.sessionId)).toBeUndefined();
  expect((await sql`SELECT buckets, asof FROM allocation_framework WHERE id = 1`)[0]).toEqual(targetsBefore);

  // Held (one take against a minimum of 2): no result, but its scores still move reputation.
  const scorer = await judge("j_held");
  const held = await scoredSession({ takes: takes.slice(0, 1), judges: [{ judge: scorer, scores: [0.4] }], minTakes: 2 });
  const heldRec = await recOf(held.sessionId);
  expect(heldRec.held).toEqual({ submitted: 1, minimum: 2 });
  expect(heldRec.weights).toBeUndefined();
  expect((await frozenOf(held.sessionId))!).toMatchObject({ held: true, result: null });
  const next = await scoredSession({ takes: takes.slice(0, 1), judges: [{ judge: scorer, scores: [1] }], minTakes: 1 });
  const before = (await frozenOf(next.sessionId))!.judges[0].takes[0];
  expect(before.reputation_before_e8).toBe(70_000_000); // 1 - 0.5 x (1 - 0.4)
});

test("with judging off the result is the plain mean under plain-mean-v1 and no reputation moves; an outside judge with no scores is accepted and drawable before the grace date, the result is the plain mean when no candidate scored, and from the grace date it is refused scores_missing", async () => {
  const analysts = [await analyst("off0"), await analyst("off1")];
  const takes = analysts.map((a, i) => ({ analyst: a, weights: VECTORS[i]! }));

  const off = await scoredSession({ takes, judges: [], mode: "off" });
  expect(off.finalized).toMatchObject({ outcome: "not_judged" });
  const offRec = await recOf(off.sessionId);
  expect(offRec.consensus_rule).toBe(CONSENSUS_RULE_PLAIN);
  expect(offRec.weights).toEqual(offRec.plain_mean);
  expect((await frozenOf(off.sessionId))!).toMatchObject({ rule: CONSENSUS_RULE_PLAIN, judges: [], candidate_judgement_ids: [] });

  // An outside judge that sends no scores, before the grace date: accepted, drawn, plain mean.
  await sql`UPDATE swarm_judge_config SET third_party_enabled = true WHERE id = 1`;
  const outside = await seatJudge({ prefix: "outside_judge", operator: "someone-else" });
  setJudgeScoresTodayForTests("2027-01-31");
  try {
    const unscored = await scoredSession({ takes, judges: [{ judge: outside, scores: null }] });
    expect(unscored.finalized).toMatchObject({ outcome: "judged" });
    const rec = await recOf(unscored.sessionId);
    expect(rec.judge.judged_by_member_id).toBe(outside.id);
    expect(rec.consensus_rule).toBe(CONSENSUS_RULE_PLAIN);
    expect(rec.weights).toEqual(rec.plain_mean);
    expect((await frozenOf(unscored.sessionId))!.judges).toEqual([
      expect.objectContaining({ member_id: outside.id, scored: false, portfolio: null }),
    ]);

    // Judging off moved no reputation, and neither did the unscored judge: a later
    // scoring judge still reads 1 for every pair.
    const scorer = await judge("j_after_off");
    const later = await scoredSession({ takes, judges: [{ judge: scorer, scores: [0.6, 0.6] }] });
    expect((await frozenOf(later.sessionId))!.judges[0].takes.map((t: any) => t.reputation_before_e8)).toEqual([REPUTATION_START_E8, REPUTATION_START_E8]);

    // From the grace date the same answer is refused scores_missing, and nothing is written.
    setJudgeScoresTodayForTests(JUDGE_SCORES_REQUIRED_FROM);
    const { sessionId } = await openJudging(takes);
    const refused = await submitSigned(outside, sessionId, judgeAnswer(null));
    expect(refused).toEqual({ ok: false, status: 422, error: "judgement_refused:scores_missing" });
    expect(Number((await sql`SELECT count(*)::int AS n FROM swarm_session_judgements WHERE session_id = ${sessionId}`)[0]!.n)).toBe(0);
  } finally {
    setJudgeScoresTodayForTests(null);
  }
});

/** A bucket_weights session waiting in `judging`, for a refusal test. */
async function openJudging(takes: { analyst: Awaited<ReturnType<typeof analyst>>; weights: number[] }[]) {
  const { canonicalizeSubmission } = await import("@robotmoney/contract");
  const ic = await import("../src/swarm/domain.ts");
  const verbs = await import("./support/session-verbs.ts");
  const { signMessage } = await import("../src/lib/signing.ts");
  const subjectId = `grace_${crypto.randomUUID().slice(0, 8)}`;
  await ic.ensureSubject(subjectId, subjectId);
  await sql`UPDATE swarm_subjects SET recommendation_type = 'bucket_weights' WHERE id = ${subjectId}`;
  const session = await ic.openSession(subjectId);
  await ic.publishBrief(session.id, 60);
  const date = session.date instanceof Date ? session.date.toISOString().slice(0, 10) : String(session.date).slice(0, 10);
  for (const t of takes) {
    const sub = { memberId: t.analyst.id, date, subjectId, nonce: `n_${crypto.randomUUID()}`, stance: "neutral", confidence: 0.5, body: "a take", weights: SLEEVES.map((bucket, i) => ({ bucket, weight: t.weights[i]! })) };
    const res = await ic.submitRecommendation(t.analyst.token, { ...sub, signature: await signMessage(canonicalizeSubmission(sub), t.analyst.privateKey) });
    if (res.status !== 201) throw new Error(`submit: ${JSON.stringify(res)}`);
  }
  await verbs.closeSessionAdmin(session.id, undefined);
  await verbs.aggregateSessionAdmin(session.id, undefined);
  await requestJudgingFor(String(session.id));
  return { sessionId: String(session.id) };
}
