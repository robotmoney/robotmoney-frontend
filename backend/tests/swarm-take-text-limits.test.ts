// Issue 1974: a text the API cannot store is refused with a 400 that says why.
// It used to be dropped: the take was accepted with an empty text, and the
// signature still verified, because the signed bytes left the text out too.
import { expect, test } from "bun:test";
import { canonicalizeSubmission, ROUTES, TAKE_BODY_MAX_CHARS, TAKE_MEMO_URL_MAX_CHARS, type SwarmSubmitDryRunResult } from "@robotmoney/contract";
import * as ic from "../src/swarm/domain.ts";
import { handleSwarm } from "../src/api/routes/swarm.ts";
import { validateSigningDraft, validateSubmission } from "../src/api/validation.ts";
import { sql } from "../src/db/client.ts";
import { signMessage } from "../src/lib/signing.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { activeMember, activeSubject, rid, sessionDate } from "./support/epoch-fixtures.ts";

useCleanDatabasePerTest(import.meta.file);

async function post(path: string, token: string, body: unknown): Promise<{ status: number; body: any }> {
  const url = `http://localhost${path}`;
  const res = await handleSwarm(
    new Request(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) }),
    new URL(url),
  );
  if (!res || res instanceof Response) throw new Error(`${path} was not handled`);
  return res as { status: number; body: any };
}

async function opened() {
  const m = await activeMember();
  const subjectId = await activeSubject("take_text");
  const epoch = await ic.openEpoch(subjectId);
  if (!epoch.ok) throw new Error(`openEpoch: ${JSON.stringify(epoch)}`);
  const [row] = await sql`SELECT id, date FROM swarm_sessions WHERE id = ${epoch.sessionId}`;
  const draft = (over: Record<string, unknown>) => ({ memberId: m.id, date: sessionDate(row!), subjectId, sessionId: epoch.sessionId, nonce: rid("n"), stance: "neutral", confidence: 0.5, body: "a take", ...over });
  const stored = async () => [...(await sql<{ body: string | null; memo_url: string | null }[]>`SELECT body, memo_url FROM swarm_recommendations WHERE session_id = ${epoch.sessionId}`)].map((r) => ({ ...r }));
  return { m, draft, stored };
}

const longest = `${"An honest view. ".repeat(700)}`.slice(0, TAKE_BODY_MAX_CHARS - 1) + ".";
const longestUrl = `https://example.test/${"m".repeat(TAKE_MEMO_URL_MAX_CHARS - 21)}`;

test("the limit is 10,000 characters, and a text and a memo link at their limits are stored in full", async () => {
  expect(TAKE_BODY_MAX_CHARS).toBe(10_000);
  expect([longest.length, longestUrl.length]).toEqual([TAKE_BODY_MAX_CHARS, TAKE_MEMO_URL_MAX_CHARS]);
  const { m, draft, stored } = await opened();
  // Measured after the trim, so the spaces around it do not count.
  const take = draft({ body: `  ${longest}\n`, memoUrl: longestUrl });
  const signing = await post(ROUTES.swarm.signingPayload, m.token, take);
  expect(signing.status).toBe(200);
  expect(JSON.parse(signing.body.canonical).body).toBe(longest);
  const signed = { ...take, signature: await signMessage(signing.body.canonical, m.privateKey) };
  expect((await post(ROUTES.swarm.submitDryRun, m.token, signed)).body.wouldAcceptNow).toBe(true);
  expect((await post(ROUTES.swarm.submit, m.token, signed)).status).toBe(201);
  expect(await stored()).toEqual([{ body: longest, memo_url: longestUrl }]);
}, 60_000);

test("one character over, or a value that is not a string, is refused on all three routes with the field, the length and the limit, and nothing is stored", async () => {
  const { m, draft, stored } = await opened();
  for (const [over, error] of [
    [{ body: `${longest}x` }, "body is 10001 characters; the limit is 10000"],
    [{ memoUrl: `${longestUrl}x` }, "memoUrl is 2001 characters; the limit is 2000"],
    [{ body: { text: "a take" } }, "body must be a string of at most 10000 characters, or omitted"],
    [{ body: 7 }, "body must be a string of at most 10000 characters, or omitted"],
    [{ memoUrl: ["https://example.test"] }, "memoUrl must be a string of at most 2000 characters, or omitted"],
  ] as const) {
    const take = draft(over);
    expect(await post(ROUTES.swarm.signingPayload, m.token, take)).toEqual({ status: 400, body: { error } });
    // Signed as a member would have signed the bytes the API used to serve: with the field left out.
    const signature = await signMessage(canonicalizeSubmission({ ...take, body: undefined, memoUrl: undefined } as any), m.privateKey);
    expect(await post(ROUTES.swarm.submit, m.token, { ...take, signature })).toEqual({ status: 400, body: { error } });
    // The dry run answers 200 with submit's own refusal as its `fields` check.
    const dry = (await post(ROUTES.swarm.submitDryRun, m.token, { ...take, signature })).body as SwarmSubmitDryRunResult;
    expect(dry.checks).toEqual([{ check: "fields", ok: false, status: 400, error }]);
  }
  expect(await stored()).toEqual([]);
}, 60_000);

test("a text left out, null or blank is still no text: a take without one stays valid", () => {
  const base = { memberId: "m", date: "2026-12-23", subjectId: "s", nonce: "n", stance: "neutral", confidence: 0.5 };
  for (const none of [undefined, null, "", " \n "]) {
    const signing = validateSigningDraft({ ...base, body: none, memoUrl: none });
    const submit = validateSubmission({ ...base, body: none, memoUrl: none, signature: "x" });
    if (!signing.ok || !submit.ok) throw new Error(JSON.stringify({ none, signing, submit }));
    for (const data of [signing.data, submit.data]) expect([data.body, data.memoUrl]).toEqual([undefined, undefined]);
  }
});
