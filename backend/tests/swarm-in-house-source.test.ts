// In-house is one column, `swarm_members.in_house` (issue 1913; house swarm
// seats spec; D52 re-keyed). Every reader of "is this seat in-house" reads it:
// the third-party gate on submitJudgement, the judge feed, a judge's pending
// list, a judge's missed-session count, and the draw's candidates. The column
// is written only by migrations and the roster seed, never by a member.
//
// What each block proves:
//   - No source file under src/ keeps its own list of in-house handles.
//   - The column, not the operator text, decides: a judge whose operator reads
//     `robotmoney` with in_house false is an outside seat everywhere; a judge
//     with in_house true is in-house everywhere, whatever its operator says.
//   - The seeded roster leaves no active `robotmoney` seat outside the house,
//     and the invariant query this file runs names any that is.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { canonicalizeSubmission } from "@robotmoney/contract";
import { sql } from "../src/db/client.ts";
import * as ic from "../src/swarm/domain.ts";
import { readSeatSilence } from "../src/swarm/dormancy.ts";
import { seedLiveRoster } from "../src/swarm/roster-seed.ts";
import { generateKeyPair, signMessage } from "../src/lib/signing.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { ensureProseSubject } from "./support/prose-subject.ts";
import { drawNow, enforceJudging, requestJudgingFor, seatJudge, signedJudgement, type TestJudge } from "./support/stub-judge.ts";

useCleanDatabasePerTest(import.meta.file);

const rid = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;

/** Active `robotmoney` seats that are not in-house: must always be empty. */
const OUTSIDE_HOUSE_SEATS = async (): Promise<string[]> =>
  (await fixtureDb<{ handle: string }[]>`
    SELECT handle FROM swarm_members
     WHERE status = 'active' AND lower(trim(operator)) = 'robotmoney' AND NOT in_house
     ORDER BY handle`).map((r) => r.handle);

async function voter() {
  const id = rid("voter");
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const r = await ic.registerMember({ memberId: id, name: id, publicKey: publicKeyB64 });
  if (!("token" in r) || !r.token) throw new Error(`registerMember failed: ${JSON.stringify(r)}`);
  return { id, token: r.token, privateKey };
}

/** An aggregated session in `judging`, with one signed take on file. */
async function judging(prefix: string): Promise<string> {
  const subjectId = rid(prefix);
  await ensureProseSubject(subjectId, subjectId);
  const opened = await ic.openSession(subjectId);
  await ic.publishBrief(opened.id, 60);
  const date = opened.date instanceof Date ? opened.date.toISOString().slice(0, 10) : String(opened.date).slice(0, 10);
  const v = await voter();
  const payload = { memberId: v.id, date, subjectId, nonce: rid("n"), stance: "neutral", confidence: 0.5, body: "signed take" };
  const took = await ic.submitRecommendation(v.token, { ...payload, signature: await signMessage(canonicalizeSubmission(payload), v.privateKey) });
  expect(took.status).toBe(201);
  await enforceJudging();
  await ic.closeWindow(opened.id);
  await ic.aggregateSession(opened.id);
  await requestJudgingFor(opened.id);
  return opened.id as string;
}

/** A judge seat with the in_house column and operator text set independently. */
async function judgeWith(inHouse: boolean, operator: string): Promise<TestJudge> {
  const j = await seatJudge({ prefix: inHouse ? "house" : "outside", operator: null });
  await fixtureDb`UPDATE swarm_members SET in_house = ${inHouse}, operator = ${operator} WHERE id = ${j.id}`;
  return j;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? sourceFiles(p) : p.endsWith(".ts") ? [p] : [];
  });
}

test("no source file keeps its own list of in-house handles", () => {
  const offenders = sourceFiles(join(import.meta.dir, "..", "src")).filter((f) => {
    const text = readFileSync(f, "utf8");
    return /IN_HOUSE_SEAT_HANDLES|IN_HOUSE_HANDLES/.test(text)
      || /["']athena["']\s*,\s*["']noop-analyst["']/.test(text);
  });
  expect(offenders).toEqual([]);
});

test("the column decides the gate, the feed and the pending list, never the operator text", async () => {
  const sessionId = await judging("gate");
  const pretender = await judgeWith(false, "robotmoney");
  const house = await judgeWith(true, "someone else");

  // Outside judging is off by default: the pretender is an outside seat.
  expect((await ic.judgeFeedFor(pretender.id)).judging).toBe("outside_judging_disabled");
  expect(await ic.pendingJudgingFor(pretender.id)).toEqual([]);
  const refused = await ic.submitJudgement(pretender.token, await signedJudgement(pretender, sessionId));
  expect(refused.ok).toBe(false);

  const feed = await ic.judgeFeedFor(house.id);
  expect(feed.judging).toBe("enabled");
  expect(feed.pending.map((p) => p.sessionId)).toContain(sessionId);
  expect((await ic.pendingJudgingFor(house.id)).map((p) => p.sessionId)).toContain(sessionId);
  const accepted = await ic.submitJudgement(house.token, await signedJudgement(house, sessionId));
  expect(accepted.ok, JSON.stringify(accepted)).toBe(true);
});

test("the column decides a judge's missed-session count and the draw's candidates", async () => {
  const missed = await judging("dormancy");
  const pretender = await judgeWith(false, "robotmoney");
  const house = await judgeWith(true, "someone else");
  // Count from before both seats existed, then let the session's deadline pass unanswered.
  await fixtureDb`UPDATE swarm_dormancy_baseline SET counted_from = now() - interval '3 days'`;
  await fixtureDb`UPDATE swarm_members SET activated_at = now() - interval '2 days' WHERE id IN (${pretender.id}, ${house.id})`;
  await fixtureDb`UPDATE swarm_sessions SET judging_deadline_at = now() - interval '1 minute' WHERE id = ${missed}`;
  const silence = new Map((await readSeatSilence(null, sql)).map((r) => [r.memberId, r.silentSessions]));
  expect(silence.get(house.id)).toBe(1);
  // An outside seat while outside judging is off is never asked, so never counted missing.
  expect(silence.get(pretender.id)).toBe(0);

  const drawn = await judging("draw");
  const answered = await ic.submitJudgement(house.token, await signedJudgement(house, drawn));
  expect(answered.ok).toBe(true);
  expect(await drawNow(drawn)).toMatchObject({ ok: true, outcome: "judged" });
  const drawnBy = async (id: string) =>
    ((await fixtureDb<{ who: string | null }[]>`
      SELECT swarm_recommendation->'judge'->>'judged_by_member_id' AS who FROM swarm_sessions WHERE id = ${id}`)[0]!).who;
  expect(await drawnBy(drawn)).toBe(house.id);

  // The same answer from a seat taken out of the house is no longer a candidate.
  const second = await judging("draw_out");
  expect((await ic.submitJudgement(house.token, await signedJudgement(house, second))).ok).toBe(true);
  await fixtureDb`UPDATE swarm_members SET in_house = false WHERE id = ${house.id}`;
  const out = await drawNow(second);
  expect(out).toMatchObject({ ok: true });
  expect((out as { outcome?: string }).outcome).not.toBe("judged");
  expect(await drawnBy(second)).toBeNull();
});

test("the seeded roster leaves no active robotmoney seat outside the house, and the invariant names one that is", async () => {
  await seedLiveRoster();
  const house = await fixtureDb<{ handle: string }[]>`
    SELECT handle FROM swarm_members WHERE in_house AND lower(trim(operator)) = 'robotmoney' ORDER BY handle`;
  expect(house.length).toBeGreaterThan(0);
  expect(await OUTSIDE_HOUSE_SEATS()).toEqual([]);

  const victim = house[0]!.handle;
  await fixtureDb`UPDATE swarm_members SET status = 'active', in_house = false WHERE handle = ${victim}`;
  expect(await OUTSIDE_HOUSE_SEATS()).toEqual([victim]);
  // Reseeding repairs it: the seed owns the column for the roster it writes.
  await seedLiveRoster();
  expect(await OUTSIDE_HOUSE_SEATS()).toEqual([]);
});
