// A final take of a still-collecting session is served only to its author
// until the window closes (issue 1921; house swarm seats spec section 5.2 and
// section 17 item 2).
//
// WHAT THIS FILE PROTECTS. While a session still accepts takes, any public read
// that served another member's take content would let a member copy it before
// filing its own. So every public read of a take of that session (the member
// takes route, both session reads, the take receipt) returns it sealed, and so
// does the memo route and the receipt's embedded memo. The author's own member
// bearer reads its own take and memo in full. No other bearer does, the
// operator's included. Once the window closes by the database clock every read
// is exactly as before, and the reads judging, aggregation and the consensus
// receipt use never see a seal.
import { expect, test } from "bun:test";
import { canonicalizeSubmission, path as routePath, ROUTES } from "@robotmoney/contract";
import * as ic from "../src/swarm/domain.ts";
import { handleSwarm } from "../src/api/routes/swarm.ts";
import { sql } from "../src/db/client.ts";
import { generateKeyPair, signMessage } from "../src/lib/signing.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { ensureProseSubject } from "./support/prose-subject.ts";
import { bearerHeaders, everyHeader, provisionOperatorToken } from "./support/automation-auth.ts";

useCleanDatabase(import.meta.file);

const rid = (p: string) => `${p}_${crypto.randomUUID().slice(0, 8)}`;
const sessionDate = (s: Record<string, unknown>): string =>
  s.date instanceof Date ? s.date.toISOString().slice(0, 10) : String(s.date).slice(0, 10);

// Every field a sealed take must not carry.
const TAKE_CONTENT_KEYS = ["stance", "confidence", "body", "memoUrl", "payload", "weights", "cites", "view", "signature", "verified", "archival"];

async function activeMember() {
  const id = rid("m");
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const r = await ic.registerMember({ memberId: id, name: id, publicKey: publicKeyB64 });
  if (!("token" in r) || !r.token) throw new Error(`registerMember failed for ${id}: ${JSON.stringify(r)}`);
  return { id, token: r.token, privateKey };
}
type Member = Awaited<ReturnType<typeof activeMember>>;

/** Two members file into one collecting session, each with a hosted memo. */
async function fixture() {
  const subj = rid("seal");
  await ensureProseSubject(subj, "Seal subject");
  const session = await ic.openSession(subj);
  await ic.publishBrief(session.id, 60);
  const date = sessionDate(session);
  const a = await activeMember();
  const b = await activeMember();
  const file = async (m: Member, stance: string, body: string) => {
    const memo = await ic.postMemo(m.token, { sessionId: session.id, title: `${m.id} memo`, body: `${m.id} memo body` });
    if (!("url" in memo) || !memo.url) throw new Error(`postMemo failed: ${JSON.stringify(memo)}`);
    const sub = { memberId: m.id, date, subjectId: subj, nonce: rid("n"), stance, confidence: 0.7, body, memoUrl: memo.url };
    const signature = await signMessage(canonicalizeSubmission(sub), m.privateKey);
    const res = await ic.submitRecommendation(m.token, { ...sub, signature });
    if (!("recommendationId" in res) || res.status !== 201) throw new Error(`submit failed: ${JSON.stringify(res)}`);
    return { takeId: res.recommendationId as string, memoId: Number(memo.id) };
  };
  const filedA = await file(a, "bullish", "a's own read of the brief");
  const filedB = await file(b, "bearish", "b's own read of the brief");
  return { subj, date, sessionId: session.id as string, a, b, filedA, filedB };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function get(path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const req = new Request(`http://localhost${path}`, { headers });
  const res = await handleSwarm(req, new URL(req.url));
  if (!res || res instanceof Response) throw new Error(`no JSON answer for ${path}`);
  return res;
}

/** a's take as each of the four public take reads serves it, under `headers`. */
async function readsOfA(f: Fixture, headers: Record<string, string> = {}) {
  const byDate = await get(routePath(ROUTES.swarm.session, { date: f.date, subject: f.subj }), headers);
  const byId = await get(routePath(ROUTES.swarm.sessionById, { id: f.sessionId }), headers);
  const memberTakes = await get(routePath(ROUTES.swarm.memberTakes, { id: f.a.id }), headers);
  const receipt = await get(routePath(ROUTES.swarm.take, { id: f.filedA.takeId }), headers);
  for (const r of [byDate, byId, memberTakes, receipt]) expect(r.status).toBe(200);
  return {
    sessionByDate: byDate.body.takes.find((t: any) => t.memberId === f.a.id),
    sessionById: byId.body.takes.find((t: any) => t.memberId === f.a.id),
    memberTakes: memberTakes.body.takes.find((row: any) => row.subjectId === f.subj).take,
    receipt: receipt.body.take,
    receiptMemo: receipt.body.memo,
  };
}

async function memoOfA(f: Fixture, headers: Record<string, string> = {}) {
  const r = await get(routePath(ROUTES.swarm.memo, { id: f.filedA.memoId }), headers);
  expect(r.status).toBe(200);
  return r.body;
}

function expectSealedTake(take: any, m: Member) {
  expect(take.sealed).toBe(true);
  expect(take.memberId).toBe(m.id);
  expect(typeof take.memberHandle).toBe("string");
  expect(typeof take.receivedAt).toBe("string");
  expect(take.receivedAt.length).toBeGreaterThan(0);
  expect(take.revision).toBe(1);
  for (const key of TAKE_CONTENT_KEYS) expect(key in take, `sealed take carries ${key}`).toBe(false);
}

function expectFullTake(take: any) {
  expect("sealed" in take).toBe(false);
  expect(take.stance).toBe("bullish");
  expect(take.body).toBe("a's own read of the brief");
  expect(take.confidence).toBe(0.7);
  expect(typeof take.memoUrl).toBe("string");
  expect(take.verified).toBe(true);
}

function expectSealedMemo(memo: any, f: Fixture) {
  expect(memo.sealed).toBe(true);
  expect(String(memo.id)).toBe(String(f.filedA.memoId));
  expect(memo.memberId).toBe(f.a.id);
  expect(memo.sessionId).toBe(f.sessionId);
  expect(typeof memo.createdAt).toBe("string");
  expect("title" in memo).toBe(false);
  expect("body" in memo).toBe(false);
}

function expectFullMemo(memo: any, f: Fixture) {
  expect("sealed" in memo).toBe(false);
  expect(memo.title).toBe(`${f.a.id} memo`);
  expect(memo.body).toBe(`${f.a.id} memo body`);
}

test("before the window closes, an unauthenticated read seals another member's take on every take route, and its memo on the memo route and the receipt", async () => {
  const f = await fixture();
  const reads = await readsOfA(f);
  expectSealedTake(reads.sessionByDate, f.a);
  expectSealedTake(reads.sessionById, f.a);
  expectSealedTake(reads.memberTakes, f.a);
  expectSealedTake(reads.receipt, f.a);
  // The receipt's embedded memo follows the memo rule.
  expectSealedMemo(reads.receiptMemo, f);
  expectSealedMemo(await memoOfA(f), f);
  // The take's existence and time stay public: both filers are listed.
  const session = await get(routePath(ROUTES.swarm.sessionById, { id: f.sessionId }));
  expect(session.body.takes.map((t: any) => t.memberId).sort()).toEqual([f.a.id, f.b.id].sort());
});

test("the author's own bearer reads its take and memo in full; another member's bearer and the operator token read them sealed", async () => {
  const f = await fixture();

  const own = await readsOfA(f, bearerHeaders(f.a.token));
  expectFullTake(own.sessionByDate);
  expectFullTake(own.sessionById);
  expectFullTake(own.memberTakes);
  expectFullTake(own.receipt);
  expectFullMemo(own.receiptMemo, f);
  expectFullMemo(await memoOfA(f, bearerHeaders(f.a.token)), f);
  // The author's bearer unseals only its own take: b's stays sealed to it.
  const asA = await get(routePath(ROUTES.swarm.sessionById, { id: f.sessionId }), bearerHeaders(f.a.token));
  expectSealedTake(asA.body.takes.find((t: any) => t.memberId === f.b.id), f.b);

  const other = await readsOfA(f, bearerHeaders(f.b.token));
  for (const take of [other.sessionByDate, other.sessionById, other.memberTakes, other.receipt]) expectSealedTake(take, f.a);
  expectSealedMemo(other.receiptMemo, f);
  expectSealedMemo(await memoOfA(f, bearerHeaders(f.b.token)), f);

  // The operator's service token, presented in every header any credential is read from.
  const operator = everyHeader(await provisionOperatorToken());
  const asOperator = await readsOfA(f, operator);
  for (const take of [asOperator.sessionByDate, asOperator.sessionById, asOperator.memberTakes, asOperator.receipt]) {
    expectSealedTake(take, f.a);
  }
  expectSealedMemo(asOperator.receiptMemo, f);
  expectSealedMemo(await memoOfA(f, operator), f);
});

test("after window_closes_at by the database clock, every route serves the take and its memo exactly as the author read them before", async () => {
  const f = await fixture();
  const before = await readsOfA(f, bearerHeaders(f.a.token));
  const memoBefore = await memoOfA(f, bearerHeaders(f.a.token));

  // The stored close is what the database clock is compared against; state is
  // still `collecting`, so this proves the clock, not the state, lifts the seal.
  await sql`UPDATE swarm_sessions SET window_closes_at = clock_timestamp() - interval '1 second' WHERE id = ${f.sessionId}`;

  const after = await readsOfA(f);
  expect(after.sessionByDate).toEqual(before.sessionByDate);
  expect(after.sessionById).toEqual(before.sessionById);
  expect(after.memberTakes).toEqual(before.memberTakes);
  expect(after.receipt).toEqual(before.receipt);
  expect(after.receiptMemo).toEqual(before.receiptMemo);
  expect(await memoOfA(f)).toEqual(memoBefore);
  expectFullTake(after.receipt);
  expectFullMemo(after.receiptMemo, f);

  // And through the lifecycle: closed and aggregated reads are unchanged too.
  await ic.closeWindow(f.sessionId);
  await ic.aggregateSession(f.sessionId);
  const aggregated = await readsOfA(f);
  expect(aggregated.sessionById).toEqual(before.sessionById);
  expect(aggregated.receipt).toEqual(before.receipt);
});

test("judging inputs and aggregation read every final take in full, even while the session still collects", async () => {
  const f = await fixture();
  // The frozen take set is the one read judging, the consensus receipt and
  // aggregation share (consensus-receipt.ts, judge-replay.ts, aggregateSession).
  const frozen = await ic.loadFrozenTakeSet(f.sessionId);
  const bodies = new Map(frozen!.takes.map((t: any) => [String(t.member_id), t]));
  expect(bodies.get(f.a.id)).toMatchObject({ stance: "bullish", body: "a's own read of the brief" });
  expect(bodies.get(f.b.id)).toMatchObject({ stance: "bearish", body: "b's own read of the brief" });
  expect(bodies.get(f.a.id).signature).toEqual(expect.any(String));

  const judgeInput = await ic.judgeInputFromFrozen(frozen!, 1);
  expect(judgeInput.takes.map((t) => t.body).sort()).toEqual(["a's own read of the brief", "b's own read of the brief"]);
  expect(judgeInput.takes.map((t) => t.stance).sort()).toEqual(["bearish", "bullish"]);

  await ic.closeWindow(f.sessionId);
  const rollup = await ic.aggregateSession(f.sessionId);
  expect(rollup.stances).toEqual({ bullish: 1, bearish: 1 });
});
