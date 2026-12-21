// THE SESSION READ SERVES THE SCORES (issue 1839, decision D104 item 8). A
// published session's read carries, per on-time judge, its score of each take
// (confidence, deductions, signals, evidence, figure), each pair's reputation
// before the session and the take's weight, the judge's portfolio, the plain
// mean and the published weighted result. Driven through the public route.
import { expect, test } from "bun:test";
import { ROUTES, type SwarmSession } from "@robotmoney/contract";
import { handleSwarm } from "../src/api/routes/swarm.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { analyst, judge, recOf, scoredSession } from "./support/scored-session.ts";

useCleanDatabasePerTest(import.meta.file);

const read = async (id: string): Promise<SwarmSession> => {
  const url = new URL(`http://localhost${ROUTES.swarm.sessionById.replace(":id", id)}`);
  const res = (await handleSwarm(new Request(url), url)) as { status: number; body: { session: SwarmSession } };
  expect(res.status).toBe(200);
  return res.body.session;
};

test("the session read serves scores per judge, reputation before and take weight per pair, each judge's portfolio, the plain mean and the weighted result", async () => {
  const [a0, a1] = [await analyst("read_a0"), await analyst("read_a1")];
  const [j0, j1] = [await judge("read_j0"), await judge("read_j1")];
  const takes = [{ analyst: a0, weights: [60, 20, 10, 10] }, { analyst: a1, weights: [20, 20, 40, 20] }];
  // One session first, so reputation has moved before the session read below.
  await scoredSession({ takes, judges: [{ judge: j0, scores: [0.5, 1] }] });
  const s = await scoredSession({ takes, judges: [{ judge: j0, scores: [1, 0.8] }, { judge: j1, scores: [0.4, 1] }] });

  const session = await read(s.sessionId);
  const scoring = session.scoring!;
  expect(scoring.rule).toBe("reputation-weighted-v1");
  expect(scoring.held).toBe(false);
  expect(scoring.noPortfolio).toBe(false);
  const rec = await recOf(s.sessionId);
  expect(scoring.plainMean).toEqual(rec.plain_mean);
  expect(scoring.result).toEqual(rec.weights);
  expect(session.swarmRecommendation!.weights as unknown).toEqual(scoring.result);
  expect(scoring.result).not.toEqual(scoring.plainMean);

  expect(scoring.judges.map((j) => j.memberId)).toEqual([j0.id, j1.id]);
  const first = scoring.judges[0]!;
  expect(first.scored).toBe(true);
  const t0 = first.takes.find((t) => t.memberId === a0.id)!;
  // j0 scored a0 0.5 last session: reputation 0.75 now; today's score 1 gives min(1, 0.875).
  expect(t0).toMatchObject({ confidence: 1, deductions: { honesty: 0, soundness: 0 }, signals: [], evidence: "", figure: null, reputationBefore: 0.75, takeWeight: 0.875 });
  const t1 = first.takes.find((t) => t.memberId === a1.id)!;
  expect(t1).toMatchObject({ confidence: 0.8, reputationBefore: 1, takeWeight: 0.8 });
  expect(t1.deductions.honesty).toBeCloseTo(0.2, 9);
  expect(t1.signals).toEqual(["reasoning does not support the weights"]);
  expect(t1.evidence).toBe("the body argues one way and the weights another");
  expect(first.portfolio!.reduce((a, e) => a + Math.round(e.weight * 1e8), 0)).toBe(1e8);
  const second = scoring.judges[1]!;
  expect(second.takes.find((t) => t.memberId === a0.id)).toMatchObject({ confidence: 0.4, reputationBefore: 1, takeWeight: 0.4 });

  // A session under judging off freezes the plain rule and no judge.
  const pending = await read((await scoredSession({ takes, judges: [], mode: "off" })).sessionId);
  expect(pending.scoring?.rule).toBe("plain-mean-v1");
  expect(pending.scoring?.judges).toEqual([]);
});
