// A take's unsigned usage record, the judgement usage additions and the seat's
// recorded spend for the UTC day (issue 1913; house swarm seats spec §§14-15;
// D55 (3)).
//
// What each block proves:
//   - `POST /api/swarm/submit` stores every listed `usage` field with the take,
//     in its own column, never in the signed payload; the stored take verifies
//     the same with and without it; the signing-payload route ignores it.
//   - An unknown or malformed field refuses the take 400 naming the field, and
//     nothing is written. A take with no usage is accepted exactly as before.
//   - A judgement's usage gains wallMs, toolCalls, personaVersion and fetchLog,
//     each stored in its column and refused by name when malformed.
//   - The seat's health answer carries `usageToday`: the tokens its takes and
//     judgements recorded on the current UTC day, the spend cap's seed.
// Every take goes through the real route (handleSwarm), as a participant sends it.
import { expect, test } from "bun:test";
import { canonicalizeSubmission, ROUTES } from "@robotmoney/contract";
import { sql } from "../src/db/client.ts";
import * as ic from "../src/swarm/domain.ts";
import { handleSwarm } from "../src/api/routes/swarm.ts";
import { handleJudgeParticipant } from "../src/api/routes/swarm-judge-participant.ts";
import { generateKeyPair, signMessage, verifySubmissionSignature } from "../src/lib/signing.ts";
import { parseTakeUsage, USAGE_RECORD_MAX_BYTES } from "../src/swarm/usage.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { activeSubject, rid, sessionDate, sessionRow, setJudgeMode } from "./support/epoch-fixtures.ts";
import { seatJudge, signedJudgement } from "./support/stub-judge.ts";

useCleanDatabasePerTest(import.meta.file);

const FULL_USAGE = {
  model: "deepseek-v4.1-flash",
  inputTokens: 120_000,
  outputTokens: 8_000,
  totalTokens: 128_000,
  costUsd: 0.1462,
  wallMs: 412_345,
  toolCalls: 37,
  personaVersion: 3,
  optimizer: { key: "risk_budget", params: { crypto: 0.9 } },
  recheck: { result: "agree", run: "run-2026-12-16" },
  gate: { result: "pass", retry: false },
  fetchLog: ["http://api:8787/api/swarm/brief?session=x", "https://fred.stlouisfed.org/series/DGS3MO"],
  refusals: ["check 6: gapPp 31 > limitPp 30"],
};

async function member() {
  const memberId = rid("m");
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const r = await ic.registerMember({ memberId, name: memberId, publicKey: publicKeyB64 });
  if (!("token" in r) || !r.token) throw new Error(`registerMember failed: ${JSON.stringify(r)}`);
  return { memberId, token: r.token, privateKey, publicKey: publicKeyB64 };
}

async function openEpoch(prefix: string) {
  const subjectId = await activeSubject(prefix, 3600);
  const opened = await ic.openEpoch(subjectId);
  if (!opened.ok) throw new Error(`openEpoch: ${JSON.stringify(opened)}`);
  return { subjectId, sessionId: opened.sessionId, date: sessionDate(await sessionRow(opened.sessionId)) };
}

async function signed(m: Awaited<ReturnType<typeof member>>, date: string, subjectId: string) {
  const sub = { memberId: m.memberId, date, subjectId, nonce: rid("n"), stance: "neutral", confidence: 0.5, body: "a signed take" };
  return { ...sub, signature: await signMessage(canonicalizeSubmission(sub), m.privateKey) };
}

async function post(p: string, token: string | null, body: unknown): Promise<{ status: number; body: any }> {
  const res = await handleSwarm(
    new Request(`http://localhost${p}`, {
      method: "POST",
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    new URL(`http://localhost${p}`),
  );
  if (!res || res instanceof Response) throw new Error(`${p} did not answer with an envelope`);
  return res as { status: number; body: any };
}

const takeRow = async (id: string) =>
  (await sql<{ payload: any; signature: string; usage: any }[]>`
    SELECT payload, signature, usage FROM swarm_recommendations WHERE id = ${id}`)[0]!;

test("a take's usage is stored with every listed field, outside the signed payload, and the take verifies the same with and without it", async () => {
  const withUsage = await member();
  const without = await member();
  const { subjectId, date } = await openEpoch("usage_full");

  const a = await signed(withUsage, date, subjectId);
  const sentA = await post(ROUTES.swarm.submit, withUsage.token, { ...a, usage: FULL_USAGE });
  expect(sentA.status).toBe(201);
  expect(sentA.body.verified).toBe(true);
  const b = await signed(without, date, subjectId);
  const sentB = await post(ROUTES.swarm.submit, without.token, b);
  expect(sentB.status).toBe(201);

  const rowA = await takeRow(sentA.body.recommendationId);
  expect(rowA.usage).toEqual(FULL_USAGE);
  expect(Object.keys(rowA.payload)).not.toContain("usage");
  expect(await verifySubmissionSignature(rowA.payload, rowA.signature, withUsage.publicKey)).toBe(true);
  const rowB = await takeRow(sentB.body.recommendationId);
  expect(rowB.usage).toBeNull();
  expect(await verifySubmissionSignature(rowB.payload, rowB.signature, without.publicKey)).toBe(true);

  // The signing payload is the same bytes whether or not a usage record rides along.
  const { signature: _sig, ...unsigned } = a;
  const plain = await post(ROUTES.swarm.signingPayload, withUsage.token, unsigned);
  const withRecord = await post(ROUTES.swarm.signingPayload, withUsage.token, { ...unsigned, usage: FULL_USAGE });
  expect(plain.status).toBe(200);
  expect(withRecord.body.canonical).toBe(plain.body.canonical);
  expect(plain.body.canonical).toBe(canonicalizeSubmission(unsigned));
});

test("an unknown or malformed usage field refuses the take 400 naming the field, and nothing is written", async () => {
  const m = await member();
  const { subjectId, sessionId, date } = await openEpoch("usage_bad");
  const cases: [Record<string, unknown> | unknown, string][] = [
    [{ ...FULL_USAGE, colour: "blue" }, "usage_malformed:unknown_field:colour"],
    [{ totalTokens: -1 }, "usage_malformed:totalTokens"],
    [{ inputTokens: 1.5 }, "usage_malformed:inputTokens"],
    [{ costUsd: "free" }, "usage_malformed:costUsd"],
    [{ wallMs: -3 }, "usage_malformed:wallMs"],
    [{ toolCalls: "many" }, "usage_malformed:toolCalls"],
    [{ personaVersion: 0 }, "usage_malformed:personaVersion"],
    [{ model: "" }, "usage_malformed:model"],
    [{ optimizer: { key: "naive", extra: 1 } }, "usage_malformed:optimizer"],
    [{ recheck: 7 }, "usage_malformed:recheck"],
    [{ gate: { result: "pass" } }, "usage_malformed:gate"],
    [{ fetchLog: ["not a url"] }, "usage_malformed:fetchLog"],
    [{ fetchLog: Array.from({ length: 501 }, (_, i) => `https://x.test/${i}`) }, "usage_malformed:fetchLog"],
    [{ refusals: [42] }, "usage_malformed:refusals"],
    [["an", "array"], "usage_malformed:not_an_object"],
  ];
  for (const [usage, error] of cases) {
    const res = await post(ROUTES.swarm.submit, m.token, { ...(await signed(m, date, subjectId)), usage });
    expect({ usage, status: res.status, error: res.body.error }).toEqual({ usage, status: 400, error });
  }
  expect((await sql`SELECT count(*)::int AS n FROM swarm_recommendations WHERE session_id = ${sessionId}`)[0]!.n).toBe(0);
  // A null usage is no usage: accepted exactly as a take without one.
  const accepted = await post(ROUTES.swarm.submit, m.token, { ...(await signed(m, date, subjectId)), usage: null });
  expect(accepted.status).toBe(201);
  expect((await takeRow(accepted.body.recommendationId)).usage).toBeNull();
});

test("parseTakeUsage: absent is null, every field optional, null fields count as absent", () => {
  expect(parseTakeUsage(undefined)).toEqual({ ok: true, usage: null });
  expect(parseTakeUsage({})).toEqual({ ok: true, usage: {} });
  expect(parseTakeUsage({ totalTokens: 5, model: null })).toEqual({ ok: true, usage: { totalTokens: 5 } });
  expect(parseTakeUsage({ optimizer: { key: "naive" } })).toEqual({ ok: true, usage: { optimizer: { key: "naive", params: {} } } });
  expect(parseTakeUsage({ recheck: "not_rechecked: no run key" })).toEqual({ ok: true, usage: { recheck: "not_rechecked: no run key" } });
});

/** A session in `judging` with one signed take on file. */
async function judgingSession(prefix: string) {
  await setJudgeMode("enforce");
  const author = await member();
  const { subjectId, sessionId, date } = await openEpoch(prefix);
  const take = await post(ROUTES.swarm.submit, author.token, { ...(await signed(author, date, subjectId)), usage: { totalTokens: 1_000 } });
  if (take.status !== 201) throw new Error(`take failed: ${JSON.stringify(take)}`);
  const turned = await ic.turnOverEpoch(subjectId, sessionId);
  if (!turned.ok) throw new Error("turnOverEpoch failed");
  await ic.aggregateEpoch(turned.closedSessionId);
  const requested = await ic.requestJudging(turned.closedSessionId);
  if (!requested.ok) throw new Error("requestJudging failed");
  return { sessionId: turned.closedSessionId, author };
}

test("a judgement's usage stores wallMs, toolCalls, personaVersion and fetchLog, and refuses each malformed by name", async () => {
  const { sessionId } = await judgingSession("judge_usage");
  const judge = await seatJudge({ prefix: "usage_judge" });
  for (const [usage, error] of [
    [{ wallMs: -1 }, "usage_malformed:wallMs"],
    [{ toolCalls: 0.5 }, "usage_malformed:toolCalls"],
    [{ personaVersion: 0 }, "usage_malformed:personaVersion"],
    [{ fetchLog: "https://x.test" }, "usage_malformed:fetchLog"],
    [{ colour: 1 }, "usage_malformed:unknown_field:colour"],
  ] as const) {
    const r = await ic.submitJudgement(judge.token, { ...(await signedJudgement(judge, sessionId)), usage });
    expect({ usage, r }).toEqual({ usage, r: { ok: false, status: 400, error } });
  }
  const usage = { inputTokens: 900, outputTokens: 100, totalTokens: 1_000, costUsd: 0.01, wallMs: 61_000, toolCalls: 4, personaVersion: 2, fetchLog: ["http://api:8787/api/swarm/sessions"] };
  const ok = await ic.submitJudgement(judge.token, { ...(await signedJudgement(judge, sessionId)), usage });
  expect(ok.ok, JSON.stringify(ok)).toBe(true);
  const [row] = await sql<any[]>`
    SELECT usage_total_tokens, usage_wall_ms, usage_tool_calls, usage_persona_version, usage_fetch_log
      FROM swarm_session_judgements WHERE judged_by_member_id = ${judge.id}`;
  expect(row).toEqual({ usage_total_tokens: 1_000, usage_wall_ms: 61_000, usage_tool_calls: 4, usage_persona_version: 2, usage_fetch_log: ["http://api:8787/api/swarm/sessions"] });
});

test("the seat's health carries usageToday: its takes' and judgements' tokens on the current UTC day", async () => {
  const { sessionId, author } = await judgingSession("usage_today");
  const getHealth = async (token: string) =>
    (await handleJudgeParticipant(
      new Request("http://test/api/swarm/participants/health", { headers: { Authorization: `Bearer ${token}` } }),
      new URL("http://test/api/swarm/participants/health"),
    )) as { status: number; body: any };
  const today = new Date().toISOString().slice(0, 10);

  const memberHealth = await getHealth(author.token);
  expect(memberHealth.status).toBe(200);
  expect(memberHealth.body.usageToday).toEqual({ day: today, totalTokens: 1_000 });

  const judge = await seatJudge({ prefix: "today_judge" });
  expect((await getHealth(judge.token)).body.usageToday).toEqual({ day: today, totalTokens: 0 });
  const ok = await ic.submitJudgement(judge.token, { ...(await signedJudgement(judge, sessionId)), usage: { totalTokens: 2_500 } });
  expect(ok.ok).toBe(true);
  expect((await getHealth(judge.token)).body.usageToday).toEqual({ day: today, totalTokens: 2_500 });

  // Yesterday's spend is not today's.
  await fixtureDb`UPDATE swarm_session_judgements SET created_at = created_at - interval '1 day' WHERE judged_by_member_id = ${judge.id}`;
  expect((await getHealth(judge.token)).body.usageToday).toEqual({ day: today, totalTokens: 0 });
});

test("parseTakeUsage: the whole record is capped at 64 KiB of JSON (issue 1944)", () => {
  // 50 refusals of 1300 chars, then one more padded to hit an exact byte size.
  const recordOf = (bytes: number) => {
    const refusals = Array.from({ length: 50 }, () => "x".repeat(1300));
    const base = Buffer.byteLength(JSON.stringify({ refusals }), "utf8");
    refusals[0] += "y".repeat(bytes - base);
    const rec = { refusals };
    expect(Buffer.byteLength(JSON.stringify(rec), "utf8")).toBe(bytes);
    return rec;
  };
  expect(parseTakeUsage(recordOf(USAGE_RECORD_MAX_BYTES)).ok).toBe(true);
  expect(parseTakeUsage(recordOf(USAGE_RECORD_MAX_BYTES + 1))).toEqual({ ok: false, error: "usage_malformed:record" });
});

test("parseTakeUsage: a record at the old per-field maxima is refused whole", () => {
  const fetchLog = Array.from({ length: 500 }, () => "https://example.com/" + "a".repeat(2048 - 20));
  const refusals = Array.from({ length: 50 }, () => "r".repeat(2000));
  expect(parseTakeUsage({ fetchLog, refusals })).toEqual({ ok: false, error: "usage_malformed:record" });
});
