// A DRAWN SAFE MOVES THE TARGETS TO THE WEIGHTED RESULT (issue 1839, decision
// D104 item 7, docs/technical/house-swarm-seats-spec.md section 11). On the
// model portfolio subject the published result, not the plain mean, becomes
// the targets in force, rounded to whole percents by largest remainder. The
// session runs the real ladder: real takes, a real scoring judge, the real
// draw and finalize.
import { expect, test } from "bun:test";
import { CONSENSUS_RULE_WEIGHTED } from "@robotmoney/contract";
import { sql } from "../src/db/client.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { allocationSubject, MODEL_PORTFOLIO_SUBJECT } from "./support/model-portfolio-session.ts";
import { analyst, judge, recOf, scoredSession } from "./support/scored-session.ts";

useCleanDatabasePerTest(import.meta.file);

type FrameworkRow = { asof: string; buckets: { id: string; target_weight: number }[] };
const framework = async (): Promise<FrameworkRow> =>
  (await sql<FrameworkRow[]>`SELECT asof::text AS asof, buckets FROM allocation_framework WHERE id = 1`)[0]!;
const targets = (row: FrameworkRow) => Object.fromEntries(row.buckets.map((b) => [b.id, b.target_weight]));

test("a drawn safe moves the model portfolio targets to the weighted result with whole-percent rounding", async () => {
  await allocationSubject();
  const [a0, a1] = [await analyst("mp_a0"), await analyst("mp_a1")];
  const scorer = await judge("mp_judge");
  // The judge trusts a0 fully and a1 not at all, so its portfolio, and the
  // result, is a0's vector: 45.6 / 10.4 / 30 / 14 (defi, hard assets,
  // protocol, rwa). The plain mean would be 35.3 / 17.7 / 27.5 / 19.5.
  const s = await scoredSession({
    subjectId: MODEL_PORTFOLIO_SUBJECT,
    takes: [{ analyst: a0, weights: [45.6, 10.4, 30, 14] }, { analyst: a1, weights: [25, 25, 25, 25] }],
    judges: [{ judge: scorer, scores: [1, 0], release: "safe" }],
  });
  expect(s.finalized).toMatchObject({ outcome: "judged" });
  const rec = await recOf(s.sessionId);
  expect(rec.consensus_rule).toBe(CONSENSUS_RULE_WEIGHTED);
  expect(rec.release_safety.release).toBe("safe");
  expect(Object.fromEntries(rec.weights.map((e: any) => [e.bucket, e.weight]))).toEqual({
    conservative_defi_yield: 0.456, hard_assets: 0.104, protocol_tokens: 0.3, real_world_assets: 0.14,
  });

  // Floors 45 / 10 / 30 / 14 leave one point; the largest remainder (0.6, defi) takes it.
  const after = await framework();
  expect(after.asof).toBe(s.date);
  expect(targets(after)).toEqual({ conservative_defi_yield: 0.46, hard_assets: 0.1, protocol_tokens: 0.3, real_world_assets: 0.14 });
  expect(after.buckets.reduce((a, b) => a + Math.round(b.target_weight * 100), 0)).toBe(100);
  // Not the plain mean's targets.
  expect(targets(after).conservative_defi_yield).not.toBe(0.35);
  const [entry] = await sql`SELECT signer, session_id::text AS session_id FROM allocation_target_changes ORDER BY id DESC LIMIT 1`;
  expect(entry).toEqual({ signer: "swarm-update", session_id: s.sessionId });
});

test("a drawn safe with no judge portfolio is forced to hold and leaves the targets standing", async () => {
  await allocationSubject();
  const before = await framework();
  const [a0, a1] = [await analyst("mp_np0"), await analyst("mp_np1")];
  const s = await scoredSession({
    subjectId: MODEL_PORTFOLIO_SUBJECT,
    takes: [{ analyst: a0, weights: [40, 20, 20, 20] }, { analyst: a1, weights: [25, 25, 25, 25] }],
    judges: [{ judge: await judge("mp_zero"), scores: [0, 0], release: "safe" }],
  });
  expect((await recOf(s.sessionId)).release_safety.release).toBe("hold");
  expect(await framework()).toEqual(before);
});
