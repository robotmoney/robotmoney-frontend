// THE BOOT RECEIPT SWEEP (issue 1938).
//
// Five production sessions were published `judged` with no consensus receipt,
// because the 1.0 `release_safety` rule refused a drawn `safe` beside a concern
// (issue 1885). This file seeds that exact state through the real lifecycle:
// members sign takes, the session closes and aggregates, an in-house judge
// submits a signed judgement, and finalize draws and publishes. The scheduler's
// receipt call is NOT made, which is what the pre-fix refusal left behind.
// Then the api's boot sweep runs, twice.
//
// NOTHING IS MOCKED. Each test gets its own clean database cloned from the
// migrated template; if Postgres is unavailable the suite fails loudly.
import { expect, test } from "bun:test";
import { ROUTES, canonicalizeSubmission, path } from "@robotmoney/contract";
import * as admin from "../src/swarm/admin.ts";
import * as verbs from "./support/session-verbs.ts";
import * as ic from "../src/swarm/domain.ts";
import { handleSwarm } from "../src/api/routes/swarm.ts";
import { sql } from "../src/db/client.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { generateKeyPair, signMessage } from "../src/lib/signing.ts";
import { setJudgeConfig } from "../src/swarm/judge-config.ts";
import { assembleConsensusReceipt, loadAssemblyInput } from "../src/swarm/consensus-receipt.ts";
import { sweepMissingReceipts } from "../src/swarm/receipt-backfill.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { drawNow, inHouseJudge, requestJudgingFor, STUB_JUDGE_MODEL, submitSigned } from "./support/stub-judge.ts";

useCleanDatabasePerTest(import.meta.file);

const rid = (p: string) => `${p}_${crypto.randomUUID().slice(0, 8)}`;
const CANONICAL_FOUR = ["conservative_defi_yield", "hard_assets", "protocol_tokens", "real_world_assets"];
const get = (p: string) => handleSwarm(new Request(`http://localhost${p}`), new URL(`http://localhost${p}`));
const quiet = () => {};

/** The D101 case: the drawn judge says `safe` and lists a concern, at or above min_takes. */
const SAFE_WITH_CONCERN = JSON.stringify({
  rationale: "Both takes favour stable yield; one analyst's sources could not be checked.",
  disagreements: [],
  release_safety: { release: "safe", concerns: [{ text: "One analyst's sources could not be checked.", about: "session" }] },
});

async function member() {
  const id = rid("m");
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const r = await ic.registerMember({ memberId: id, name: id, publicKey: publicKeyB64 });
  if (!("token" in r) || !r.token) throw new Error(`member() failed: ${JSON.stringify(r)}`);
  return { id, token: r.token, privateKey };
}

/**
 * A session published `judged` through finalize, with no receipt call after
 * it: the state a refused receipt left in production.
 */
async function judgedWithoutReceipt(prefix: string): Promise<string> {
  const subjectId = rid(prefix);
  await ic.ensureSubject(subjectId, `${prefix} subject`);
  await sql`UPDATE swarm_subjects SET recommendation_type = 'bucket_weights' WHERE id = ${subjectId}`;
  await setJudgeConfig({ mode: "enforce", minTakes: 2, model: STUB_JUDGE_MODEL });
  const session = await ic.openSession(subjectId);
  await ic.publishBrief(session.id, 60);
  const date = session.date instanceof Date ? session.date.toISOString().slice(0, 10) : String(session.date).slice(0, 10);
  for (const weights of [[0.55, 0.15, 0.2, 0.1], [0.65, 0.1, 0.15, 0.1]]) {
    const m = await member();
    const sub = {
      memberId: m.id, date, subjectId, nonce: rid("n"), stance: "neutral", confidence: 0.5, body: `${m.id} take`,
      weights: CANONICAL_FOUR.map((bucket, i) => ({ bucket, weight: weights[i]! })),
    };
    const signature = await signMessage(canonicalizeSubmission(sub), m.privateKey);
    const res = await ic.submitRecommendation(m.token, { ...sub, signature });
    if (res.status !== 201) throw new Error(`submit failed: ${JSON.stringify(res)}`);
  }
  expect((await verbs.closeSessionAdmin(session.id, undefined)).ok).toBe(true);
  expect((await verbs.aggregateSessionAdmin(session.id, undefined)).ok).toBe(true);
  await requestJudgingFor(session.id);
  const judged = await submitSigned(await inHouseJudge(), session.id, SAFE_WITH_CONCERN);
  if (!judged.ok) throw new Error(`judgement refused: ${JSON.stringify(judged)}`);
  const drawn = await drawNow(session.id);
  expect(drawn.ok).toBe(true);
  expect((drawn as any).outcome).toBe("judged");
  return session.id;
}

const receiptRows = async (sessionId: string) =>
  (await sql`SELECT canonical_bytes, receipt FROM swarm_consensus_receipts WHERE session_id = ${sessionId}`) as unknown as {
    canonical_bytes: string; receipt: Record<string, unknown>;
  }[];

const auditRows = async (sessionId: string, action: string) =>
  (await sql`SELECT actor, scope FROM audit_log WHERE action = ${action} AND scope->>'sessionId' = ${sessionId}`) as unknown as {
    actor: string; scope: Record<string, unknown>;
  }[];

const publishedAtOf = async (sessionId: string): Promise<Date> =>
  ((await sql`SELECT published_at FROM swarm_sessions WHERE id = ${sessionId}`)[0] as { published_at: Date }).published_at;

test("the sweep writes the D101 session's receipt, byte-identical to the fixed publish path at published_at", async () => {
  const sessionId = await judgedWithoutReceipt("sweep1885");
  expect(await receiptRows(sessionId)).toEqual([]);

  const run = await sweepMissingReceipts(sql, 200, quiet);
  expect(run.healed).toEqual([sessionId]);
  expect(run.refused).toEqual([]);
  expect(run.remaining).toBe(0);

  const rows = await receiptRows(sessionId);
  expect(rows.length).toBe(1);
  const publishedAt = await publishedAtOf(sessionId);
  const expected = assembleConsensusReceipt(await loadAssemblyInput(sessionId, publishedAt));
  expect(rows[0]!.canonical_bytes).toBe(expected.canonicalBytes);

  // created_at is the session's own publish instant, seconds-precision UTC.
  expect(rows[0]!.receipt.created_at).toBe(`${publishedAt.toISOString().slice(0, 19)}Z`);

  // The served receipt verifies with nothing unverified.
  const res = (await get(path(ROUTES.swarm.sessionConsensusReceipt, { id: sessionId }))) as { status: number; body: any };
  expect(res.status).toBe(200);
  expect(res.body.unverifiedReasons).toEqual([]);
  expect(res.body.verified).toBe(true);
  expect(res.body.receipt.judge.release_safety.release).toBe("safe");

  // One published audit row, as the scheduler's own publish writes it.
  const published = await auditRows(sessionId, "consensus_receipt_published");
  expect(published.length).toBe(1);
  expect(published[0]!.actor).toBe("system-scheduler");
  expect(await auditRows(sessionId, "consensus_receipt_refused")).toEqual([]);
});

test("a second sweep writes no receipt and no audit row, and leaves the bytes unchanged", async () => {
  const sessionId = await judgedWithoutReceipt("sweeptwice");
  const first = await sweepMissingReceipts(sql, 200, quiet);
  expect(first.healed).toEqual([sessionId]);
  const bytes = (await receiptRows(sessionId))[0]!.canonical_bytes;
  const auditBefore = (await sql`SELECT count(*)::int AS n FROM audit_log WHERE scope->>'sessionId' = ${sessionId}`)[0] as { n: number };

  const second = await sweepMissingReceipts(sql, 200, quiet);
  expect(second).toEqual({ scanned: 0, healed: [], refused: [], remaining: 0 });
  const rows = await receiptRows(sessionId);
  expect(rows.length).toBe(1);
  expect(rows[0]!.canonical_bytes).toBe(bytes);
  const auditAfter = (await sql`SELECT count(*)::int AS n FROM audit_log WHERE scope->>'sessionId' = ${sessionId}`)[0] as { n: number };
  expect(auditAfter.n).toBe(auditBefore.n);
});

test("a sweep racing the scheduler's own publish files one receipt and one published audit row", async () => {
  const sessionId = await judgedWithoutReceipt("sweeprace");
  const [run, direct] = await Promise.all([
    sweepMissingReceipts(sql, 200, quiet),
    admin.publishConsensusReceiptAdmin(sessionId, "system-scheduler"),
  ]);
  expect(direct.ok).toBe(true);
  // Whichever call lost the insert returns the winner's row and audits nothing.
  expect(run.refused).toEqual([]);
  expect((await receiptRows(sessionId)).length).toBe(1);
  expect((await auditRows(sessionId, "consensus_receipt_published")).length).toBe(1);
});

test("a judged session the verifier still refuses (thin, not a hold) gets no receipt and a refused audit row", async () => {
  const sessionId = await judgedWithoutReceipt("sweepthin");
  // Thin support recorded beside a `safe` release: the drawn judgement and the
  // session's copy of it say one take against a minimum of two. The verifier
  // forces a thin session to `hold`, so the receipt is refused.
  await fixtureDb`
    UPDATE swarm_session_judgements
       SET opinion = jsonb_set(opinion, '{release_safety,take_count}', '1')
     WHERE session_id = ${sessionId}`;
  await fixtureDb`
    UPDATE swarm_sessions
       SET swarm_recommendation = jsonb_set(swarm_recommendation, '{release_safety,take_count}', '1')
     WHERE id = ${sessionId}`;

  const lines: string[] = [];
  const run = await sweepMissingReceipts(sql, 200, (line) => lines.push(line));
  expect(run.healed).toEqual([]);
  expect(run.refused.length).toBe(1);
  expect(run.refused[0]!.sessionId).toBe(sessionId);
  expect(run.refused[0]!.reason).toBe("semantics_invalid");
  expect(await receiptRows(sessionId)).toEqual([]);
  expect(lines.some((l) => l.includes(sessionId) && l.includes("semantics_invalid"))).toBe(true);

  const refused = await auditRows(sessionId, "consensus_receipt_refused");
  expect(refused.length).toBe(1);
  expect(refused[0]!.actor).toBe("system-scheduler");
  expect(refused[0]!.scope.reason).toBe("semantics_invalid");
  expect(await auditRows(sessionId, "consensus_receipt_published")).toEqual([]);
});

test("held, no_consensus, not_judged, unpublished and already-receipted sessions are never selected", async () => {
  const owed = await judgedWithoutReceipt("sweepowed");
  const held = await judgedWithoutReceipt("sweepheld");
  const noConsensus = await judgedWithoutReceipt("sweepnoc");
  const notJudged = await judgedWithoutReceipt("sweepnj");
  const unpublished = await judgedWithoutReceipt("sweepunpub");
  const receipted = await judgedWithoutReceipt("sweeprec");

  await fixtureDb`UPDATE swarm_sessions SET swarm_recommendation = jsonb_set(swarm_recommendation, '{held}', '{"reason":"thin"}') WHERE id = ${held}`;
  await fixtureDb`UPDATE swarm_sessions SET judging_outcome = 'no_consensus' WHERE id = ${noConsensus}`;
  await fixtureDb`UPDATE swarm_sessions SET judging_outcome = 'not_judged' WHERE id = ${notJudged}`;
  await fixtureDb`UPDATE swarm_sessions SET state = 'aggregated' WHERE id = ${unpublished}`;
  expect((await admin.publishConsensusReceiptAdmin(receipted, "system-scheduler")).ok).toBe(true);

  const run = await sweepMissingReceipts(sql, 200, quiet);
  expect(run.scanned).toBe(1);
  expect(run.healed).toEqual([owed]);
  for (const id of [held, noConsensus, notJudged, unpublished]) {
    expect(await receiptRows(id)).toEqual([]);
    expect(await auditRows(id, "consensus_receipt_refused")).toEqual([]);
  }
  expect((await auditRows(receipted, "consensus_receipt_published")).length).toBe(1);
});

test("the sweep takes at most its limit, oldest published_at first, and counts what it left", async () => {
  const older = await judgedWithoutReceipt("sweepold");
  const newer = await judgedWithoutReceipt("sweepnew");
  await fixtureDb`UPDATE swarm_sessions SET published_at = published_at - interval '30 days' WHERE id = ${older}`;

  const run = await sweepMissingReceipts(sql, 1, quiet);
  expect(run.healed).toEqual([older]);
  expect(run.remaining).toBe(1);
  // No lookback window: a 30-day-old session is healed, at its own instant.
  const publishedAt = await publishedAtOf(older);
  expect((await receiptRows(older))[0]!.receipt.created_at).toBe(`${publishedAt.toISOString().slice(0, 19)}Z`);

  const next = await sweepMissingReceipts(sql, 1, quiet);
  expect(next.healed).toEqual([newer]);
  expect(next.remaining).toBe(0);
});

/** Thin support beside a `safe` release: the verifier refuses the receipt (semantics_invalid). */
async function makeThin(sessionId: string, takeCount: number) {
  await fixtureDb`
    UPDATE swarm_session_judgements
       SET opinion = jsonb_set(opinion, '{release_safety,take_count}', to_jsonb(${takeCount}::int))
     WHERE session_id = ${sessionId}`;
  await fixtureDb`
    UPDATE swarm_sessions
       SET swarm_recommendation = jsonb_set(swarm_recommendation, '{release_safety,take_count}', to_jsonb(${takeCount}::int))
     WHERE id = ${sessionId}`;
}

test("two sweeps over a refused session leave one refused audit row, and a changed reason audits again (issue 1946)", async () => {
  const sessionId = await judgedWithoutReceipt("sweepaudit");
  await makeThin(sessionId, 1);
  await sweepMissingReceipts(sql, 200, quiet);
  const second = await sweepMissingReceipts(sql, 200, quiet);
  expect(second.refused.length).toBe(1);
  expect((await auditRows(sessionId, "consensus_receipt_refused")).length).toBe(1);

  // A different recorded reason for the same session does not suppress this one.
  const other = await judgedWithoutReceipt("sweepreason");
  await makeThin(other, 1);
  await fixtureDb`INSERT INTO audit_log (actor, action, scope)
    VALUES ('system-scheduler', 'consensus_receipt_refused', ${fixtureDb.json({ sessionId: other, reason: "some_older_reason" })})`;
  await sweepMissingReceipts(sql, 200, quiet);
  const rows = await auditRows(other, "consensus_receipt_refused");
  expect(rows.map((r) => r.scope.reason).sort()).toEqual(["semantics_invalid", "some_older_reason"]);
});

test("refused sessions older than a healable one do not crowd it out of a limit-2 sweep (issue 1946)", async () => {
  const r1 = await judgedWithoutReceipt("crowd1");
  const r2 = await judgedWithoutReceipt("crowd2");
  const healable = await judgedWithoutReceipt("crowdok");
  await makeThin(r1, 1);
  await makeThin(r2, 1);
  await fixtureDb`UPDATE swarm_sessions SET published_at = published_at - interval '40 days' WHERE id = ${r1}`;
  await fixtureDb`UPDATE swarm_sessions SET published_at = published_at - interval '30 days' WHERE id = ${r2}`;

  const first = await sweepMissingReceipts(sql, 2, quiet);
  expect(first.healed).toEqual([]);
  expect(first.refused.length).toBe(2);
  const second = await sweepMissingReceipts(sql, 2, quiet);
  expect(second.healed).toEqual([healable]);
  expect((await receiptRows(healable)).length).toBe(1);
});

test("a refused session whose cause is fixed is healed by a later sweep with room (issue 1946)", async () => {
  const sessionId = await judgedWithoutReceipt("fixlater");
  await makeThin(sessionId, 1);
  expect((await sweepMissingReceipts(sql, 200, quiet)).refused.length).toBe(1);
  await makeThin(sessionId, 2);
  const run = await sweepMissingReceipts(sql, 200, quiet);
  expect(run.healed).toEqual([sessionId]);
  expect((await receiptRows(sessionId)).length).toBe(1);
});
