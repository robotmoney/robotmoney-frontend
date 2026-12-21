// REPUTATION (issue 1839, decision D104 item 5, docs/technical/house-swarm-
// seats-spec.md section 11). Each judge and analyst pair starts at 1. After a
// published session the pair's reputation moves 50% of the way toward a lower
// score and 10% of the way toward a higher one. An analyst with no final take,
// or a judge with no on-time answer, leaves the pair unchanged. Nothing stores
// reputation: it is a fold over the stored scores in publication order, so
// replaying them reproduces it. Every session runs the real ladder.
import { expect, test } from "bun:test";
import { foldReputation, nextReputationE8, REPUTATION_START_E8, reputationKey, scoreToE8 } from "@robotmoney/contract";
import { sql } from "../src/db/client.ts";
import { reputationBefore } from "../src/swarm/weighted-consensus.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { analyst, frozenOf, judge, scoredSession } from "./support/scored-session.ts";

useCleanDatabasePerTest(import.meta.file);

const V = [[40, 20, 20, 20], [10, 30, 30, 30], [25, 25, 25, 25]];
const e8 = (v: number) => Math.round(v * 1e8);
const after = (r: number, s: number) => (s < r ? r - 0.5 * (r - s) : s > r ? r + 0.1 * (s - r) : r);

test("the pure rule: start at 1, half the way down, a tenth of the way up, unchanged on an equal score", () => {
  expect(REPUTATION_START_E8).toBe(100_000_000);
  expect(nextReputationE8(REPUTATION_START_E8, scoreToE8(0.4))).toBe(e8(0.7));
  expect(nextReputationE8(e8(0.7), scoreToE8(1))).toBe(e8(0.73));
  expect(nextReputationE8(e8(0.73), scoreToE8(0.73))).toBe(e8(0.73));
  expect(nextReputationE8(e8(0.5), scoreToE8(0))).toBe(e8(0.25));
  const folded = foldReputation([
    { judge_member_id: "j", analyst_member_id: "a", confidence_e8: scoreToE8(0.4) },
    { judge_member_id: "j", analyst_member_id: "a", confidence_e8: scoreToE8(1) },
    { judge_member_id: "k", analyst_member_id: "a", confidence_e8: scoreToE8(0) },
  ]);
  expect(folded.get(reputationKey("j", "a"))).toBe(e8(0.73));
  expect(folded.get(reputationKey("k", "a"))).toBe(e8(0.5));
  expect(folded.get(reputationKey("j", "b"))).toBeUndefined();
});

test("reputation starts at 1, moves 50% toward a lower score and 10% toward a higher one, is unchanged for an absent analyst or a judge with no on-time answer, and replaying stored scores in publication order reproduces it", async () => {
  const [a0, a1, a2] = [await analyst("rep_a0"), await analyst("rep_a1"), await analyst("rep_a2")];
  const [jOn, jLate] = [await judge("rep_on"), await judge("rep_late")];

  // Session 1: all three analysts file. jOn answers on time; jLate answers after the deadline.
  const s1 = await scoredSession({
    takes: [a0, a1, a2].map((a, i) => ({ analyst: a, weights: V[i]! })),
    judges: [{ judge: jOn, scores: [0.4, 1, 0.9] }, { judge: jLate, scores: [0, 0, 0], late: true }],
  });
  const f1 = (await frozenOf(s1.sessionId))!;
  expect(f1.judges.map((j: any) => j.member_id)).toEqual([jOn.id]);
  expect(f1.judges[0].takes.every((t: any) => t.reputation_before_e8 === REPUTATION_START_E8)).toBe(true);

  // Session 2: a2 is absent. jOn and jLate both answer on time.
  const s2 = await scoredSession({
    takes: [a0, a1].map((a, i) => ({ analyst: a, weights: V[i]! })),
    judges: [{ judge: jOn, scores: [1, 0.6] }, { judge: jLate, scores: [0.8, 0.8] }],
  });
  const f2 = (await frozenOf(s2.sessionId))!;
  const before2 = (j: string, a: string) => f2.judges.find((x: any) => x.member_id === j).takes.find((t: any) => t.member_id === a).reputation_before_e8;
  expect(before2(jOn.id, a0.id)).toBe(e8(after(1, 0.4)));
  expect(before2(jOn.id, a1.id)).toBe(e8(1));
  // The late answer moved nothing: jLate reads 1 for every pair.
  expect(before2(jLate.id, a0.id)).toBe(REPUTATION_START_E8);
  expect(before2(jLate.id, a1.id)).toBe(REPUTATION_START_E8);

  // Session 3: everyone files again.
  const s3 = await scoredSession({
    takes: [a0, a1, a2].map((a, i) => ({ analyst: a, weights: V[i]! })),
    judges: [{ judge: jOn, scores: [1, 1, 1] }],
  });
  const f3 = (await frozenOf(s3.sessionId))!;
  const before3 = (a: string) => f3.judges[0].takes.find((t: any) => t.member_id === a).reputation_before_e8;
  expect(before3(a0.id)).toBe(e8(after(after(1, 0.4), 1)));
  expect(before3(a1.id)).toBe(e8(after(1, 0.6)));
  // a2 was absent from session 2, so its pair moved only in session 1.
  expect(before3(a2.id)).toBe(e8(after(1, 0.9)));

  // Replay: the stored scores of the on-time candidates, in publication order,
  // fold to the same reputations the backend reads.
  const rows = await sql`
    SELECT j.judged_by_member_id AS judge_member_id, sc.member_id AS analyst_member_id, sc.confidence
      FROM swarm_sessions ss
      JOIN swarm_session_weighted_consensus w ON w.session_id = ss.id
      JOIN swarm_judgement_scores sc ON sc.judgement_id = ANY (w.candidate_judgement_ids)
      JOIN swarm_session_judgements j ON j.id = sc.judgement_id
     WHERE ss.state = 'published'
     ORDER BY ss.published_at, ss.id, sc.judgement_id, sc.member_id`;
  const replayed = foldReputation(rows.map((r: any) => ({ judge_member_id: r.judge_member_id, analyst_member_id: r.analyst_member_id, confidence_e8: scoreToE8(Number(r.confidence)) })));
  const live = await reputationBefore(sql, "00000000-0000-0000-0000-000000000000");
  for (const j of [jOn, jLate]) {
    for (const a of [a0, a1, a2]) {
      expect(live(j.id, a.id), `${j.id}/${a.id}`).toBe(replayed.get(reputationKey(j.id, a.id)) ?? REPUTATION_START_E8);
    }
  }
  expect(live(jOn.id, a0.id)).toBe(e8(after(after(after(1, 0.4), 1), 1)));
  expect(live(jLate.id, a0.id)).toBe(e8(after(1, 0.8)));
  // The late answer's own scores are stored, but are not in the replay.
  expect(Number((await sql`SELECT count(*)::int AS n FROM swarm_judgement_scores sc JOIN swarm_session_judgements j ON j.id = sc.judgement_id WHERE j.judged_by_member_id = ${jLate.id}`)[0]!.n)).toBe(5);
  expect(rows.filter((r: any) => r.judge_member_id === jLate.id).length).toBe(2);
});
