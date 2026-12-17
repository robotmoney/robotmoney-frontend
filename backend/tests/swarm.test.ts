import { test, expect, beforeEach } from "bun:test";
import * as ic from "../src/swarm/domain.ts";
import { generateKeyPair, signMessage } from "../src/lib/signing.ts";
import { canonicalizeApplication, canonicalizeSubmission, RECEIPT_HARD_ASSETS_BUCKET_ORDER, REGIME_METHOD, SWARM_ROSTER_CAP, path as routePath, ROUTES } from "@robotmoney/contract";
import { sql } from "../src/db/client.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { handleSwarm } from "../src/api/routes/swarm.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import {
  FORGED_SIGNATURE_B64,
  LOW_ORDER_ED25519_PUBLIC_KEYS_B64,
} from "./support/low-order-ed25519.ts";
import { ensureProseSubject } from "./support/prose-subject.ts";

// A session's date is whatever the DATABASE derived from convened_at
// (migration 0022). postgres returns it as a Date; normalise to the YYYY-MM-DD
// the API and the signing payload use. Tests read this — they never choose it.
const sessionDate = (s: Record<string, unknown>): string =>
  s.date instanceof Date ? s.date.toISOString().slice(0, 10) : String(s.date).slice(0, 10);

const rid = (p: string) => `${p}_${crypto.randomUUID().slice(0, 8)}`;

// §11 R6 — build a validly-signed apply payload the way an rmpc-equipped agent
// would: generate a keypair, sign the canonical application payload with it.
// The server mints the memberId; the caller never supplies one.
async function signedApply(fields: { name: string; contact: string; lens?: string }) {
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const application = { name: fields.name, contact: fields.contact, lens: fields.lens, publicKey: publicKeyB64 };
  const signature = await signMessage(canonicalizeApplication(application), privateKey);
  return { publicKeyB64, privateKey, signature, body: { ...fields, publicKey: publicKeyB64, signature } };
}

// Own database per TEST, cloned from the migrated template. Per-test, not
// per-file: countActiveMembers() is global and SWARM_ROSTER_CAP is enforced on
// every transition-to-active, so members seated by one test would make the
// next test's admission a spurious 409. Unique ids cannot fix that; a clean
// database can.
useCleanDatabasePerTest(import.meta.file);

// Store-issued, like the real credential (smoke spec §3, D52 (1)); there is no
// env token and no insecure mode to fall back on. Per test, because each test
// gets its own database (the clone hook above runs first).
let OPERATOR = "";
beforeEach(async () => {
  OPERATOR = await provisionOperatorToken();
});

async function activeMember() {
  const id = rid("m");
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const r = await ic.registerMember({ memberId: id, name: id, publicKey: publicKeyB64 });
  // registerMember returns {ok:false, status, error} (not a token) when the
  // roster cap is hit — fail loudly here instead of returning a bogus member
  // whose id was never actually inserted (a caller then hits a confusing FK
  // violation far away from the real cause).
  if (!("token" in r) || !r.token) {
    throw new Error(`activeMember(): registerMember failed for ${id}: ${JSON.stringify(r)}`);
  }
  return { id, token: r.token, privateKey };
}

test("signed apply mints a server-side UUID; re-applying with the SAME key refreshes the pending record", async () => {
  const first = await signedApply({ name: "A", contact: `${rid("a")}@example.test` });
  const applied1 = await ic.applyMember(first.body as any);
  expect(applied1.status).toBe(201);
  const memberId = (applied1 as any).memberId as string;
  expect(memberId).toMatch(/^[0-9a-f-]{36}$/); // server-minted UUID, not client-supplied

  // Same key, second apply (e.g. resubmitting after a stale prompt) refreshes
  // the SAME pending application rather than forking a new identity. The
  // resubmission must be re-signed — a signature is over the exact bytes
  // submitted, so changing `name` without re-signing must NOT verify.
  const renamedApplication = { name: "A renamed", contact: first.body.contact, publicKey: first.publicKeyB64 };
  const renamedSignature = await signMessage(canonicalizeApplication(renamedApplication), first.privateKey);
  const refreshed = await ic.applyMember({ ...renamedApplication, signature: renamedSignature } as any);
  expect(refreshed.status).toBe(201);
  expect((refreshed as any).memberId).toBe(memberId);
  const row = (await sql`SELECT name FROM swarm_members WHERE id = ${memberId}`)[0] as { name: string };
  expect(row.name).toBe("A renamed");

  // Once admitted, the SAME key can never re-apply and overwrite the active
  // member (that's an admin operation — key rotation).
  await ic.activateMember(memberId);
  const afterActivate = await ic.applyMember(first.body as any);
  expect(afterActivate.status).toBe(409);
});

test("POST /api/swarm/apply rejects malformed Ed25519 keys and an invalid signature; accepts a validly-signed application", async () => {
  const callApply = async (body: Record<string, unknown>) => {
    const req = new Request("http://test/api/swarm/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return handleSwarm(req, new URL(req.url));
  };
  const base = { name: "Route Applicant", contact: "route-applicant@example.test" };
  const keyError =
    "publicKey must be canonical base64 for a 32-byte raw Ed25519 public key, " +
    "and must not be a low-order point";
  const bad = await callApply({ ...base, publicKey: Buffer.alloc(31, 1).toString("base64"), signature: "sig" });
  expect(bad?.status).toBe(400);
  expect((bad?.body as { error: string }).error).toBe(keyError);

  // Issue #789 — the API boundary refuses every low-order point encoding, and
  // records nothing. WebCrypto imports all 14 of them, and for any of them the
  // public constant `0x01 || 0x00*63` verifies as a signature over any message,
  // so admitting one would make every later signature check from that member
  // vacuous. Registration is where it has to stop.
  expect(LOW_ORDER_ED25519_PUBLIC_KEYS_B64).toHaveLength(14);
  for (const lowOrderKey of LOW_ORDER_ED25519_PUBLIC_KEYS_B64) {
    const refused = await callApply({ ...base, publicKey: lowOrderKey, signature: FORGED_SIGNATURE_B64 });
    expect(refused?.status).toBe(400);
    expect((refused?.body as { error: string }).error).toBe(keyError);
    expect(await sql`SELECT id FROM swarm_member_keys WHERE public_key = ${lowOrderKey}`).toHaveLength(0);
  }

  // A well-formed key with a signature over the WRONG bytes (or from the
  // wrong key) is rejected — nothing is recorded.
  const { publicKeyB64 } = await generateKeyPair();
  const wrongBytesSig = await signMessage("not the canonical payload", (await generateKeyPair()).privateKey);
  const badSig = await callApply({ ...base, publicKey: publicKeyB64, signature: wrongBytesSig });
  expect(badSig?.status).toBe(400);
  // Nothing recorded — no member/key row was ever created for this key.
  expect(await sql`SELECT id FROM swarm_member_keys WHERE public_key = ${publicKeyB64}`).toHaveLength(0);

  const good = await signedApply({ name: "Route Applicant", contact: "route-applicant2@example.test" });
  const goodRes = await callApply(good.body);
  expect(goodRes?.status).toBe(201);
  expect((goodRes?.body as { memberId: string }).memberId).toBeString();
});

// #848: applying is deliberately not a role-claim path. The public parser
// admits only the signed application fields, and a client-supplied role cannot
// change the database default. Judge/Validator assignment remains on the
// privileged admin review/role routes (admin-swarm.test.ts).
test("POST /api/swarm/apply cannot self-assign the judge role", async () => {
  const applied = await signedApply({ name: "No Self-Assigned Judge", contact: `${rid("judge")}@example.test` });
  const req = new Request("http://test/api/swarm/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // `role` is intentionally outside the canonical signed application shape.
    body: JSON.stringify({ ...applied.body, role: "judge" }),
  });

  const result = await handleSwarm(req, new URL(req.url));
  expect(result?.status).toBe(201);
  const memberId = (result!.body as { memberId: string }).memberId;
  const member = (await sql<{ role: string; status: string }[]>`
    SELECT role, status FROM swarm_members WHERE id = ${memberId}`)[0];
  expect(member).toEqual({ role: "member", status: "applied" });
});

// Issue #789, second half. `canonicalPublicKeyBytes()` gates every path that
// USES a key; the finding on PR #792 was that it did not gate the three paths
// that STORE one — POST /api/swarm/register (which checked `length >= 16`),
// POST /api/swarm/admin/members (which checked "a string, at most 1000 chars")
// and POST /api/swarm/admin/members/:id/rotate-key (which only trimmed for
// emptiness). None of them is a forgery: all three are privileged. Two things
// made it worth closing anyway. An operator pasting an applicant-supplied key
// into the admin form seated a member whose every take is refused at submit and
// whose publicKeyFingerprint renders null, with NO 400 saying why. And while
// they stayed open, §11 R3's "can never be registered in swarm_member_keys" was
// false as written, so a CLEAN result from scripts/scan-low-order-keys.ts could
// not stay clean — the table could acquire a new low-order row after the gate
// shipped.
//
// ROW COUNT, not just status. A 400 with a row written would be the worst of
// both: the operator is told no and the forgeable key is registered anyway.
test("the three key-STORING paths refuse every low-order encoding with an explanatory 400 and write no swarm_member_keys row", async () => {
  const post = async (path: string, body: Record<string, unknown>) => {
    const req = new Request(`http://test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": OPERATOR },
      body: JSON.stringify(body),
    });
    return handleSwarm(req, new URL(req.url));
  };
  const keyError =
    "publicKey must be canonical base64 for a 32-byte raw Ed25519 public key, " +
    "and must not be a low-order point";
  // The same sentence the public apply route answers with — an operator hitting
  // this on the admin form and an agent hitting it on apply are being told the
  // same thing, and neither is left guessing.
  const errorOf = (res: { body: unknown } | null | undefined) => (res?.body as { error?: string })?.error;

  // A real member with a real key, so rotate-key has something to rotate.
  const victim = await activeMember();
  const rotatePath = routePath(ROUTES.swarm.admin.memberRotateKey, { id: victim.id });

  expect(LOW_ORDER_ED25519_PUBLIC_KEYS_B64).toHaveLength(14);
  let refusals = 0;
  for (const lowOrderKey of LOW_ORDER_ED25519_PUBLIC_KEYS_B64) {
    // 1. POST /api/swarm/register — the privileged apply+activate shortcut.
    const registered = await post(ROUTES.swarm.register, {
      memberId: rid("lo"),
      name: rid("lo"),
      publicKey: lowOrderKey,
    });
    expect(registered?.status).toBe(400);
    expect(errorOf(registered)).toBe(keyError);

    // 2. POST /api/swarm/admin/members — the admin manual add.
    const added = await post(ROUTES.swarm.admin.members, { name: rid("Low Order"), publicKey: lowOrderKey });
    expect(added?.status).toBe(400);
    expect(errorOf(added)).toBe(keyError);

    // 3. POST /api/swarm/admin/members/:id/rotate-key — rotation with a key.
    const rotated = await post(rotatePath, { publicKey: lowOrderKey });
    expect(rotated?.status).toBe(400);
    expect(errorOf(rotated)).toBe(keyError);

    // The point of the test: nothing was written by any of the three.
    expect(await sql`SELECT id FROM swarm_member_keys WHERE public_key = ${lowOrderKey}`).toHaveLength(0);
    refusals += 3;
  }
  // Loud-skip guard: 14 encodings x 3 paths. A silently-empty fixture would
  // otherwise let this test "pass" having asserted nothing.
  expect(refusals).toBe(42);

  // The whole table, not just the 14 strings: no low-order row exists anywhere
  // after 42 attempts to create one.
  const everyKey = await sql<{ public_key: string }[]>`SELECT public_key FROM swarm_member_keys`;
  expect(everyKey.length).toBeGreaterThan(0);
  for (const row of everyKey) {
    expect(LOW_ORDER_ED25519_PUBLIC_KEYS_B64).not.toContain(row.public_key);
  }

  // AND NOTHING HONEST IS REFUSED. The gate is worthless if it costs a real
  // key, so all three paths are exercised with freshly generated ones.
  const honestRegister = (await generateKeyPair()).publicKeyB64;
  const registeredOk = await post(ROUTES.swarm.register, {
    memberId: rid("ok"),
    name: rid("ok"),
    publicKey: honestRegister,
  });
  expect(registeredOk?.status).toBe(201);
  expect(await sql`SELECT id FROM swarm_member_keys WHERE public_key = ${honestRegister}`).toHaveLength(1);

  const honestAdd = (await generateKeyPair()).publicKeyB64;
  const addedOk = await post(ROUTES.swarm.admin.members, { name: rid("Honest"), publicKey: honestAdd });
  expect(addedOk?.status).toBe(201);
  expect(await sql`SELECT id FROM swarm_member_keys WHERE public_key = ${honestAdd}`).toHaveLength(1);

  const honestRotate = (await generateKeyPair()).publicKeyB64;
  const rotatedOk = await post(rotatePath, { publicKey: honestRotate });
  expect(rotatedOk?.status).toBe(200);
  expect(
    await sql`SELECT id FROM swarm_member_keys WHERE public_key = ${honestRotate} AND active = true`,
  ).toHaveLength(1);

  // A key-less rotation still works: it carries the member's on-file key
  // forward, and that key passed the same gate when it was first stored.
  const rotatedNoKey = await post(rotatePath, {});
  expect(rotatedNoKey?.status).toBe(200);
});

test("apply → activate approves without minting; re-activate finds no pending key", async () => {
  const { body } = await signedApply({ name: "B", contact: `${rid("b")}@example.test` });
  const applied = await ic.applyMember(body as any);
  const id = (applied as any).memberId as string;
  const act = await ic.activateMember(id);
  expect(act.status).toBe(200);
  expect(act).not.toHaveProperty("token");
  expect((act as any).claimRequired).toBe(true);
  expect((await ic.activateMember(id)).status).toBe(409);
});

test("submit: signature verify/reject, window, duplicate", async () => {
  const subj = rid("s");
  await ensureProseSubject(subj, "S");
  const session = await ic.openSession(subj);
  // The DATABASE dates the session (migration 0022) — read it back rather
  // than asserting a date this test chose.
  const date = sessionDate(session);
  await ic.publishBrief(session.id, 60);

  const m = await activeMember();
  const memo = await ic.postMemo(m.token, { sessionId: session.id, title: "Signed memo", body: "memo evidence" });
  if (!("url" in memo)) throw new Error(`memo creation failed: ${JSON.stringify(memo)}`);
  const base = {
    memberId: m.id,
    date,
    subjectId: subj,
    stance: "bullish",
    confidence: 0.9,
    body: "x",
    memoUrl: memo.url,
  };
  const signed = async (nonce: string) => {
    const sub = { ...base, nonce };
    return { ...sub, signature: await signMessage(canonicalizeSubmission(sub), m.privateKey) };
  };

  const ok = await ic.submitRecommendation(m.token, await signed("n1"));
  expect(ok.status).toBe(201);
  expect(ok.verified).toBe(true);
  // Read as the author: the session still collects (issue 1921).
  const detail = await ic.getSession(date, subj, m.id);
  expect(detail?.session.subjectId).toBe(subj);
  expect(detail?.session).not.toHaveProperty("subject_id");
  expect(detail?.takes[0].memberId).toBe(m.id);
  expect(detail?.takes[0]).not.toHaveProperty("member_id");
  expect(detail?.takes[0].verified).toBe(true);

  if (!("recommendationId" in ok)) throw new Error(`submission failed: ${JSON.stringify(ok)}`);
  const receiptPath = routePath(ROUTES.swarm.take, { id: ok.recommendationId });
  const asAuthor = { headers: { Authorization: `Bearer ${m.token}` } };
  const receiptResult = await handleSwarm(new Request(`http://localhost${receiptPath}`, asAuthor), new URL(`http://localhost${receiptPath}`));
  expect(receiptResult?.status).toBe(200);
  const receipt = receiptResult?.body as any;
  expect(receipt.take.verified).toBe(true);
  expect(receipt.take.body).toBe("x");
  expect(receipt.memo.body).toBe("memo evidence");
  expect(receipt.signer).toEqual(expect.objectContaining({ id: m.id, name: m.id }));
  expect(receipt.signer.publicKeyFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(JSON.stringify(receipt.signer)).not.toContain("publicKeyB64");

  // Required negative control: the stored submit-time flag stays true, but a
  // changed persisted payload must make both public read surfaces report false.
  await fixtureDb`UPDATE swarm_recommendations
            SET payload = jsonb_set(payload, '{body}', to_jsonb(${"tampered after insert"}::text)),
                verified = true
            WHERE id = ${ok.recommendationId}`;
  const tamperedSessionPath = routePath(ROUTES.swarm.session, { date, subject: subj });
  const tamperedSessionResult = await handleSwarm(
    new Request(`http://localhost${tamperedSessionPath}`, asAuthor),
    new URL(`http://localhost${tamperedSessionPath}`),
  );
  expect(tamperedSessionResult?.status).toBe(200);
  const tamperedSession = tamperedSessionResult?.body as any;
  expect(tamperedSession.takes[0].body).toBe("tampered after insert");
  expect(tamperedSession.takes[0].verified).toBe(false);

  const tamperedReceiptResult = await handleSwarm(
    new Request(`http://localhost${receiptPath}`, asAuthor),
    new URL(`http://localhost${receiptPath}`),
  );
  expect((tamperedReceiptResult?.body as any).take.verified).toBe(false);

  // Same member, same session, FRESH nonce → 201, not 409 (issue #573). This
  // line used to read "same member, same session → 409 (one take per member)".
  // A member may now amend; the assertions that this is an APPEND (not an edit)
  // and that reads collapse to the latest live in
  // backend/tests/swarm-take-revisions.test.ts.
  expect((await ic.submitRecommendation(m.token, await signed("n2"))).status).toBe(201);
  // Resending the SAME signed bytes is a retry (D52, smoke spec §6.2): 200 with
  // the existing record, no second row. Reusing the nonce under DIFFERENT bytes
  // is still a replay and still refused — the constraint that did NOT move.
  const resent = await ic.submitRecommendation(m.token, await signed("n2"));
  expect(resent.status).toBe(200);
  expect((resent as { alreadySubmitted?: boolean }).alreadySubmitted).toBe(true);
  const reusedNonce = { memberId: m.id, date, subjectId: subj, nonce: "n2", stance: "bearish", confidence: 0.5, body: "other bytes" };
  const reusedSig = await signMessage(canonicalizeSubmission(reusedNonce), m.privateKey);
  expect((await ic.submitRecommendation(m.token, { ...reusedNonce, signature: reusedSig })).status).toBe(409);

  // tampered signature → 400 (fresh member to avoid the per-member dup guard)
  const m2 = await activeMember();
  const s2 = { memberId: m2.id, date, subjectId: subj, nonce: "n3", stance: "bullish", confidence: 0.5, body: "y" };
  const wrongSig = await signMessage(canonicalizeSubmission({ ...s2, stance: "bearish" }), m2.privateKey);
  expect((await ic.submitRecommendation(m2.token, { ...s2, signature: wrongSig })).status).toBe(400);

  // WINDOW ELAPSED → 409. This used to read "window closed → 409" and simply
  // called closeWindow, which was a tautology with respect to issue #570: the
  // driver closed a 60-minute window three minutes in, and this asserted that
  // the close it had just performed took effect. The deadline is the timestamp
  // now, so elapsing it is what makes the take late — and closing early does
  // NOT make it late (backend/tests/swarm-submission-window.test.ts pins that
  // direction). Rewriting the stored deadline is the suite's only honest lever:
  // it is compared against Postgres now(), so no fake clock can move it.
  await ic.closeWindow(session.id);
  await sql`UPDATE swarm_sessions SET window_closes_at = now() - interval '1 second' WHERE id = ${session.id}`;
  const m3 = await activeMember();
  const s3 = { memberId: m3.id, date, subjectId: subj, nonce: "n4", stance: "neutral", confidence: 0.5, body: "z" };
  const sig3 = await signMessage(canonicalizeSubmission(s3), m3.privateKey);
  const late = await ic.submitRecommendation(m3.token, { ...s3, signature: sig3 });
  expect(late.status).toBe(409);
  expect((late as { error: string }).error).toBe("submission window closed");
});

// A representative 3-section memo body (what the MCP agent's buildMemo produces).
const memoBody = (subj: string) => [
  "**REGIME**",
  `- Composite 0.544 at the 56th percentile — risk-on by label, drifting toward neutral.`,
  "- Three-panel read: macro 74th, on-chain 10th, factor 92nd — the spread is the signal.",
  "",
  "**ALLOCATION**",
  "- Targets stay 95/5/0/0 across Conservative DeFi Yield / Agent Tokens / Protocol / RWA.",
  "- Fund the 5% Agent Tokens sleeve via rmUSDC before any tilt.",
  "",
  "**SUBJECT**",
  `- ${subj} carries most of its book on a single revenue stream.`,
  "- First move: route the next stable tranche into rmUSDC to clear the 5% floor.",
].join("\n");

test("full open→brief→submit→aggregate cycle enriches the session (regime_summary, recommendation, synthesis, memo body)", async () => {
  const subj = rid("sub");
  await ic.ensureSmokeSubjectFixtures(subj, "Woon Treasury", "2026-07-05");
  const session = await ic.openSession(subj);
  // The DATABASE dates the session (migration 0022) — read it back rather
  // than asserting a date this test chose.
  const date = sessionDate(session);
  const publishedBrief = await ic.publishBrief(session.id, 60);
  const brief = await ic.getBrief(date, subj);
  expect(brief?.body?.prompt.system).toContain("Author only your own analysis");
  expect(brief?.body?.prompt.user).toContain("Woon Treasury");
  expect(brief?.body?.takeSchema.stance.enum).toEqual(["bearish", "cautious", "neutral", "constructive", "bullish"]);
  expect(brief?.body?.takeSchema.confidence).toEqual({ type: "number", minimum: 0, maximum: 1 });
  expect(brief?.body?.takeSchema.body).toEqual({ type: "string" });
  expect(brief?.body?.takeSchema.weights.optional).toBe(true);
  expect(brief?.body?.windowClosesAt).toBe(publishedBrief.windowClosesAt);
  expect(brief?.body?.windowClosesAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  expect(new Date(brief!.body!.windowClosesAt).toISOString()).toBe(brief!.body!.windowClosesAt);
  expect((brief?.body?.regime as any)?.method).toBe("v5");

  // Two members with DISTINCT stances so a disagreement is synthesized.

  const submit = async (stance: string, confidence: number) => {
    const m = await activeMember();
    const sub = {
      memberId: m.id,
      date,
      subjectId: subj,
      nonce: rid("n"),
      stance,
      confidence,
      body: memoBody(subj),
      // A CANONICAL bucket: since T17 the validator refuses any other name
      // outright. The assertion this feeds is unchanged — a position_actions
      // session must not aggregate a vector into its recommendation, whatever
      // buckets the take named.
      weights: [{ bucket: "hard_assets", weight: 1 }],
    };
    const signature = await signMessage(canonicalizeSubmission(sub), m.privateKey);
    const res = await ic.submitRecommendation(m.token, { ...sub, signature });
    expect(res.status).toBe(201);
    return m.id;
  };
  await submit("bullish", 0.8);
  await submit("cautious", 0.7);

  await ic.closeWindow(session.id);
  await ic.aggregateSession(session.id);

  const detail = await ic.getSession(date, subj);
  expect(detail).not.toBeNull();
  const s = detail!.session;

  // regime_summary is the reference OBJECT shape with a >= 8-point sparkline history.
  const rs: any = s.regimeSummary;
  expect(rs).toBeTruthy();
  expect(typeof rs.composite).toBe("number");
  expect(Array.isArray(rs.history)).toBe(true);
  expect(rs.history.length).toBeGreaterThanOrEqual(8);
  expect(typeof rs.history[0].composite).toBe("number");
  expect(rs).toHaveProperty("macro_percentile");
  expect(rs).toHaveProperty("onchain_regime");
  expect(rs.method).toBe(REGIME_METHOD.id);

  // subject snapshot total flowed onto the session.
  expect(s.subjectSnapshotTotalValueUsd).toBeGreaterThan(0);

  // Recommendation keeps the rollup fields AND carries rich reference fields.
  const rec: any = s.swarmRecommendation;
  expect(rec.quorum).toBeTruthy();
  expect(rec.stances).toBeTruthy();
  expect(Array.isArray(rec.consensus)).toBe(true);
  expect(rec.consensus.length).toBeGreaterThan(0);
  expect(Array.isArray(rec.disagreements)).toBe(true);
  expect(rec.disagreements.length).toBeGreaterThanOrEqual(1);
  expect(rec.disagreements[0]).toHaveProperty("what_settles");
  expect(["position_actions", "bucket_weights"]).toContain(rec.type);
  expect(rec.type).toBe("position_actions");
  expect(rec.weights).toBeUndefined();

  // Synthesis is prose, not a one-liner rollup.
  expect(typeof s.synthesis).toBe("string");
  expect(s.synthesis!.length).toBeGreaterThan(60);

  // Issue #323: the aggregator must not fill these five slots with verbatim
  // take bodies. Cheap check per the issue: rationale !== synthesis, and no
  // consensus entry is anywhere near a full take body's length.
  const takeBodies: string[] = detail!.takes.map((t: any) => t.body ?? "");
  expect(rec.rationale).not.toBe(s.synthesis);
  for (const point of rec.consensus) {
    expect(point.length).toBeLessThan(300);
    expect(takeBodies).not.toContain(point);
  }
  expect(s.synthesis).not.toContain(takeBodies[0]);
  // Disagreement topic names the actual stances in conflict, not the
  // "Submitted views on <subject>" placeholder, and what_settles is a real,
  // non-empty objective test rather than "".
  expect(rec.disagreements[0].topic).not.toMatch(/^Submitted views on/);
  expect(rec.disagreements[0].what_settles).not.toBe("");
  expect(String(rec.disagreements[0].what_settles).length).toBeGreaterThan(0);

  // A submitted take body carries all three memo section headers.
  const body = detail!.takes[0].body ?? "";
  expect(body).toContain("**REGIME**");
  expect(body).toContain("**ALLOCATION**");
  expect(body).toContain("**SUBJECT**");
});

// EVERY TAKE CARRIES THE CANONICAL FOUR (T17). The vectors used to be
// heterogeneous partial ones (alpha/beta/gamma), which a `bucket_weights`
// subject now refuses at submission — and `meanTakeWeights()`'s behaviour over
// ragged input is unit-tested directly in swarm-consensus-weights.test.ts. What
// this test is for survives intact: three takes whose vectors have DIFFERENT
// totals (6, 5, 2), so the published mean is right only if each take was
// normalized before averaging.
const canonical = (shares: number[]) =>
  [...RECEIPT_HARD_ASSETS_BUCKET_ORDER].map((bucket, i) => ({ bucket, weight: shares[i]! }));

test("bucket aggregation computes the normalized unweighted mean and attributes only stored non-empty bodies", async () => {
  const subjectId = rid("weighted");
  await ic.ensureSubject(subjectId, "Weighted Subject");
  const members = await Promise.all([activeMember(), activeMember(), activeMember()]);
  const session = await ic.openSession(subjectId);
  // The DATABASE dates the session (migration 0022) — read it back rather
  // than asserting a date this test chose.
  const date = sessionDate(session);
  for (const member of members) {
    await sql`INSERT INTO swarm_session_members (session_id, member_id, member_name, status)
              VALUES (${session.id}, ${member.id}, ${member.id}, 'expected')`;
  }
  await ic.publishBrief(session.id, 60);

  const fixtures = [
    {
      stance: "bullish",
      confidence: 0.9,
      body: "Member one supports the submitted allocation because liquidity is observable.",
      weights: canonical([2, 1, 0, 0]),
      cites: ["signal_a"],
    },
    {
      stance: "cautious",
      confidence: 0.6,
      body: "Member two prefers a larger beta sleeve until volatility settles.",
      weights: canonical([1, 3, 1, 0]),
      cites: ["signal_a", "signal_b"],
    },
    {
      stance: "neutral",
      confidence: 0.3,
      body: "",
      weights: canonical([0, 1, 1, 0]),
      cites: ["signal_b", "signal_c"],
    },
  ];
  for (let index = 0; index < fixtures.length; index++) {
    const submission = {
      memberId: members[index].id,
      date,
      subjectId,
      nonce: rid("weight_nonce"),
      ...fixtures[index],
    };
    const signature = await signMessage(canonicalizeSubmission(submission), members[index].privateKey);
    expect((await ic.submitRecommendation(members[index].token, { ...submission, signature })).status).toBe(201);
  }

  await ic.closeWindow(session.id);
  await ic.aggregateSession(session.id);
  const detail = await ic.getSession(date, subjectId);
  const recommendation: any = detail?.session.swarmRecommendation;

  const bucketNames = [...new Set(fixtures.flatMap((fixture) => fixture.weights.map((entry) => entry.bucket)))].sort();
  const expected = bucketNames.map((bucket) => {
    const mean = fixtures.reduce((sum, fixture) => {
      const total = fixture.weights.reduce((inner, entry) => inner + entry.weight, 0);
      return sum + (fixture.weights.find((entry) => entry.bucket === bucket)?.weight ?? 0) / total;
    }, 0) / fixtures.length;
    return { bucket, weight: mean };
  });
  const expectedTotal = expected.reduce((sum, entry) => sum + entry.weight, 0);
  const expectedRounded = expected.map((entry) => ({ ...entry, weight: Math.round((entry.weight / expectedTotal) * 1e8) / 1e8 }));
  expectedRounded[expectedRounded.length - 1].weight = Math.round((1 - expectedRounded.slice(0, -1).reduce((sum, entry) => sum + entry.weight, 0)) * 1e8) / 1e8;

  expect(recommendation.weights).toEqual(expectedRounded);
  expect(recommendation.weights).not.toEqual([
    { bucket: "conservative_defi_yield", weight: 0.95 },
    { bucket: "hard_assets", weight: 0.05 },
    { bucket: "protocol_tokens", weight: 0 },
    { bucket: "real_world_assets", weight: 0 },
  ]);
  const storedBodyByMember = new Map(detail!.takes.map((take) => [take.memberId, take.body ?? ""]));
  for (const disagreement of recommendation.disagreements) {
    for (const position of disagreement.positions) {
      expect(storedBodyByMember.get(position.member_id)).toContain(position.view);
      expect(position.member_id).not.toBe(members[2].id);
    }
  }
  // Issue #323: rationale/synthesis must be derived prose, never the
  // concatenated take bodies, and must not equal each other.
  expect(recommendation.rationale).toBeDefined();
  expect(recommendation.rationale).not.toBe(`${fixtures[0].body}\n\n${fixtures[1].body}`);
  expect(recommendation.rationale).not.toContain(fixtures[0].body);
  expect(detail?.session.synthesis).not.toBe(`${fixtures[0].body}\n\n${fixtures[1].body}`);
  expect(detail?.session.synthesis).not.toContain(fixtures[0].body);
  expect(recommendation.rationale).not.toBe(detail?.session.synthesis);
  expect(recommendation.disagreements[0].topic).not.toMatch(/^Submitted views on/);
  expect(recommendation.disagreements[0].what_settles).not.toBe("");
  expect(recommendation.stances.neutral).toBe(1);
  expect(detail?.takes[2].weights).toEqual([
    { bucket: "conservative_defi_yield", weight: 0 },
    { bucket: "hard_assets", weight: 0.5 },
    { bucket: "protocol_tokens", weight: 0.5 },
    { bucket: "real_world_assets", weight: 0 },
  ]);
  expect(recommendation.citedSignals).toEqual({ signal_a: 2, signal_b: 2, signal_c: 1 });
});

test("aggregation omits invented prose and weights when no eligible body or valid weighted take exists", async () => {
  const subjectId = rid("empty");
  await ensureProseSubject(subjectId, "Empty Body Subject");
  const member = await activeMember();
  const session = await ic.openSession(subjectId);
  // The DATABASE dates the session (migration 0022) — read it back rather
  // than asserting a date this test chose.
  const date = sessionDate(session);
  await sql`INSERT INTO swarm_session_members (session_id, member_id, member_name, status)
            VALUES (${session.id}, ${member.id}, ${member.id}, 'expected')`;
  await ic.publishBrief(session.id, 60);
  const submission = { memberId: member.id, date, subjectId, nonce: rid("empty_nonce"), stance: "neutral", confidence: 0.5, body: "" };
  const signature = await signMessage(canonicalizeSubmission(submission), member.privateKey);
  expect((await ic.submitRecommendation(member.token, { ...submission, signature })).status).toBe(201);
  await ic.closeWindow(session.id);
  await ic.aggregateSession(session.id);

  const detail = await ic.getSession(date, subjectId);
  const recommendation: any = detail?.session.swarmRecommendation;
  expect(recommendation.weights).toBeUndefined();
  expect(recommendation.disagreements).toEqual([]);
  expect(recommendation.rationale).toBeUndefined();
  expect(recommendation.stances).toEqual({ neutral: 1 });
  expect(detail?.session.synthesis).toBeNull();
});

test("restart-safety (issue #208): re-opening the same session is idempotent (one row); a REPLAYED member take returns the existing record with exactly one recommendation row", async () => {
  const subj = rid("restart");
  await ensureProseSubject(subj, "Restart Subject");

  // A worker restart (or an at-most-once cron retry) may call openSession twice
  // for the same (date, subject_id) — this must never create a second session row.
  const first = await ic.openSession(subj);
  const second = await ic.openSession(subj);
  // The DATABASE dates the session (migration 0022) — read it back rather than
  // asserting a date this test chose.
  const date = sessionDate(first);
  expect(second.id).toBe(first.id);
  const sessionRows = await sql`SELECT id FROM swarm_sessions WHERE date = ${date} AND subject_id = ${subj}`;
  expect(sessionRows.length).toBe(1);

  await ic.publishBrief(first.id, 60);
  const m = await activeMember();
  const sub = { memberId: m.id, date, subjectId: subj, nonce: rid("n"), stance: "neutral", confidence: 0.5, body: "one take per member" };
  const sign = async (nonce: string) => {
    const s = { ...sub, nonce };
    return { ...s, signature: await signMessage(canonicalizeSubmission(s), m.privateKey) };
  };
  const nonce = rid("n");
  const ok = await ic.submitRecommendation(m.token, await sign(nonce));
  expect(ok.status).toBe(201);
  // THE RETRY THIS TEST IS ABOUT. A restarted worker (or an at-most-once cron
  // retry) replays the SAME signed submission, nonce included — that is what a
  // retry is. It must not produce a second row.
  //
  // This used to retry with a FRESH nonce and assert 409, on the strength of
  // the `UNIQUE (session_id, member_id)` constraint. Issue #573 relaxed that
  // constraint so a member can amend, and a fresh nonce is exactly how an
  // amendment is expressed — so the old form now describes an amendment, not a
  // retry, and asserting 409 on it would pin the feature shut. Replay
  // protection on `(member_id, nonce)` is untouched and is what actually makes
  // a retry idempotent.
  //
  // A retry now answers with the EXISTING record (D52, smoke spec §6.2): 200,
  // `alreadySubmitted`, the same id — so a restarted participant treats it as
  // the success it is instead of a refusal it cannot act on.
  const replay = await ic.submitRecommendation(m.token, await sign(nonce));
  expect(replay.status).toBe(200);
  expect((replay as { alreadySubmitted?: boolean }).alreadySubmitted).toBe(true);
  expect((replay as { recommendationId?: string }).recommendationId).toBe((ok as { recommendationId?: string }).recommendationId);
  const recRows = await sql`SELECT id FROM swarm_recommendations WHERE session_id = ${first.id} AND member_id = ${m.id}`;
  expect(recRows.length).toBe(1);
});

// ── Issue #243: paginate /api/swarm/sessions + drop the member-profile N+1 ─

// Walks every page of GET /api/swarm/sessions for the given query,
// following nextCursor until it's null, and returns the union (id -> row).
// Also asserts the core paging invariants along the way: every page obeys the
// requested limit, and no id is EVER repeated across pages (a cursor bug would
// either loop forever — caught by the iteration cap — or skip/duplicate rows).
async function walkSessionsPages(
  query: Record<string, string>,
  limit: number,
  maxPages = 200,
): Promise<Map<string, any>> {
  const byId = new Map<string, any>();
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const qs = new URLSearchParams({ ...query, limit: String(limit), ...(cursor ? { cursor } : {}) });
    const req = new Request(`http://test/api/swarm/sessions?${qs}`);
    const res = await handleSwarm(req, new URL(req.url));
    expect(res?.status).toBe(200);
    const body = res!.body as { sessions: any[]; nextCursor: string | null };
    expect(body.sessions.length).toBeLessThanOrEqual(limit);
    for (const s of body.sessions) {
      expect(byId.has(s.id)).toBe(false); // no duplicate across pages
      byId.set(s.id, s);
    }
    if (!body.nextCursor) return byId;
    cursor = body.nextCursor;
  }
  throw new Error(`walkSessionsPages: exceeded ${maxPages} pages — cursor likely never terminates`);
}

test("GET /api/swarm/sessions default: light-projected + cursor-paginated (no big fields, no dupes/gaps across pages)", async () => {
  const n = 5;
  const created: { id: string; date: string; subjectId: string }[] = [];
  for (let i = 0; i < n; i++) {
    const subj = rid(`pagsubj${i}`);
    await ensureProseSubject(subj, `Pagination Subject ${i}`);
    // Distinct SUBJECTS, one session each, all dated by the database — the old
    // spread of invented 2031 dates is no longer expressible (and never needed
    // to be: the cursor invariant under test is about rows, not calendars).
    const row = await ic.openSession(subj); // leaves state = 'scheduled'
    created.push({ id: row.id, date: sessionDate(row), subjectId: subj });
  }

  // Put these rows at the front of today's scheduled bucket with distinct
  // PostgreSQL microseconds inside one JavaScript millisecond.  A cursor that
  // round-trips generated_at through Date loses that distinction and skips
  // the rows after the first page.  One transaction keeps now() identical for
  // every update, making this a deterministic precision regression test.
  await sql.begin(async (tx) => {
    for (let i = 0; i < created.length; i++) {
      await tx`
        UPDATE swarm_sessions
        SET generated_at = date_trunc('second', now()) + interval '1 hour'
          + ${i + 1} * interval '100 microseconds'
        WHERE id = ${created[i].id}`;
    }
  });

  // The `scheduled` bucket is shared with other test files against the one
  // ephemeral Postgres, so page counts/totals can't be asserted exactly — the
  // invariant that DOES hold regardless of what else is in that bucket: a
  // small-limit multi-page traversal (limit=2) must collect the EXACT same
  // row set as one big-limit traversal (limit=100), proving the cursor
  // neither drops nor duplicates rows as it walks.
  const smallLimitPages = await walkSessionsPages({ state: "scheduled" }, 2);
  const bigLimitPages = await walkSessionsPages({ state: "scheduled" }, 100);
  expect([...smallLimitPages.keys()].sort()).toEqual([...bigLimitPages.keys()].sort());

  for (const c of created) {
    expect(smallLimitPages.has(c.id)).toBe(true);
    const s = smallLimitPages.get(c.id);
    expect(s.state).toBe("scheduled");
    // Light projection: subjectSnapshotTotalValueUsd is absent entirely (not
    // just null) — it never rides along. regimeSummary (issue #357) and
    // synthesis (issue #358) DO ride along, but a freshly-opened (never
    // aggregated) session has no regime_summary/synthesis yet, so both
    // project to null rather than being dropped as keys.
    expect(s.regimeSummary).toBeNull();
    expect("synthesis" in s).toBe(true);
    expect(s.synthesis).toBeNull();
    expect("subjectSnapshotTotalValueUsd" in s).toBe(false);
    // Everything a list consumer (swarm.js / swarm-overview.js) reads is kept.
    expect(s.id).toBe(c.id);
    expect(s.date).toBe(c.date);
    expect(s.subjectId).toBe(c.subjectId);
    expect("swarmRecommendation" in s).toBe(true);
    expect(typeof s.generatedAt).toBe("string");
  }
});

test("GET /api/swarm/sessions?full=1 reproduces the pre-#243 unpaginated/unprojected shape; the light default carries both regimeSummary (issue #357) and synthesis (issue #358)", async () => {
  const subj = rid("fullproj");
  await ic.ensureSmokeSubjectFixtures(subj, "Full Projection Subject", "2026-07-05");
  const session = await ic.openSession(subj);
  const date = sessionDate(session);
  await ic.publishBrief(session.id, 60);
  const m = await activeMember();
  const sub = {
    memberId: m.id, date, subjectId: subj, nonce: rid("n"), stance: "bullish", confidence: 0.6,
    body: "x".repeat(80),
  };
  const signature = await signMessage(canonicalizeSubmission(sub), m.privateKey);
  expect((await ic.submitRecommendation(m.token, { ...sub, signature })).status).toBe(201);
  await ic.closeWindow(session.id);
  await ic.aggregateSession(session.id);
  await ic.publishSession(session.id);

  const fullReq = new Request("http://test/api/swarm/sessions?full=1");
  const fullRes = await handleSwarm(fullReq, new URL(fullReq.url));
  expect(fullRes?.status).toBe(200);
  const fullBody = fullRes!.body as { sessions: any[]; nextCursor: string | null };
  expect(fullBody.nextCursor).toBeNull(); // full=1 is never paginated
  const fullItem = fullBody.sessions.find((s: any) => s.id === session.id);
  expect(fullItem).toBeTruthy();
  expect(fullItem.regimeSummary).toBeTruthy();
  expect(Array.isArray(fullItem.regimeSummary.history)).toBe(true);
  expect(fullItem.regimeSummary.history.length).toBeGreaterThan(0);
  expect(typeof fullItem.synthesis).toBe("string");
  expect(fullItem.synthesis.length).toBeGreaterThan(0);

  // The light default (paged through until this session's id is found or the
  // cursor is exhausted) carries the same id/state/swarmRecommendation,
  // and now carries BOTH a regimeSummary (issue #357, minus the trailing
  // history array) AND a synthesis value (issue #358, identical to the full
  // projection's — it's short enough post-#323 to no longer need dropping
  // from the light row).
  let lightItem: any = null;
  let cursor: string | undefined;
  for (let page = 0; page < 50 && !lightItem; page++) {
    const qs = new URLSearchParams({ state: "published", limit: "100", ...(cursor ? { cursor } : {}) });
    const req = new Request(`http://test/api/swarm/sessions?${qs}`);
    const res = await handleSwarm(req, new URL(req.url));
    const body = res!.body as { sessions: any[]; nextCursor: string | null };
    lightItem = body.sessions.find((s: any) => s.id === session.id) ?? null;
    if (!body.nextCursor) break;
    cursor = body.nextCursor;
  }
  expect(lightItem).toBeTruthy();
  expect(lightItem.state).toBe("published");
  expect(lightItem.swarmRecommendation).toBeTruthy();

  // issue #358 AC/test-plan: non-empty synthesis on the list row, identical to
  // the full projection's value (well under the 500-char bound so no
  // truncation applies here), and — the echo regression guard — never
  // byte-identical to swarmRecommendation.rationale.
  expect(typeof lightItem.synthesis).toBe("string");
  expect(lightItem.synthesis.length).toBeGreaterThan(0);
  expect(lightItem.synthesis).toBe(fullItem.synthesis);
  expect(lightItem.synthesis).not.toBe(lightItem.swarmRecommendation.rationale);

  // regimeSummary AC (issue #357): the list's regimeSummary carries the same
  // regime/composite (and every other field) the detail endpoint serializes
  // for this exact session, EXCEPT the 14-day history array, which stays
  // detail-only to bound the list payload.
  expect(lightItem.regimeSummary).toBeTruthy();
  expect(lightItem.regimeSummary.regime).toBe(fullItem.regimeSummary.regime);
  expect(lightItem.regimeSummary.composite).toBe(fullItem.regimeSummary.composite);
  const { history: _fullHistory, ...fullRegimeSummaryWithoutHistory } = fullItem.regimeSummary;
  expect(lightItem.regimeSummary).toEqual(fullRegimeSummaryWithoutHistory);
  expect("history" in lightItem.regimeSummary).toBe(false);
});

test("GET /api/swarm/sessions: malformed cursor and out-of-range limit are 400s (never a 500 or a silent fallback)", async () => {
  const badCursor = Buffer.from("not json", "utf8").toString("base64url");
  const cases = [
    `http://test/api/swarm/sessions?cursor=${badCursor}`,
    "http://test/api/swarm/sessions?limit=0",
    "http://test/api/swarm/sessions?limit=101",
    "http://test/api/swarm/sessions?limit=abc",
  ];
  for (const url of cases) {
    const req = new Request(url);
    const res = await handleSwarm(req, new URL(req.url));
    expect(res?.status).toBe(400);
    expect((res!.body as { error?: string }).error).toBeTruthy();
  }
});

// Issue 1266: the docs promise a plain GET returns SESSIONS_LIST_DEFAULT_LIMIT
// rows and a cursor to the rest. Hold the server to that promise.
test("GET /api/swarm/sessions with no limit returns exactly the default page and a cursor that reaches the rest without overlap", async () => {
  const created: string[] = [];
  for (let i = 0; i < ic.SESSIONS_LIST_DEFAULT_LIMIT + 5; i++) {
    const subj = rid(`defpage${i}`);
    await ensureProseSubject(subj, `Default Page Subject ${i}`);
    created.push((await ic.openSession(subj)).id);
  }
  expect(ic.SESSIONS_LIST_DEFAULT_LIMIT).toBe(20);
  expect(ic.SESSIONS_LIST_MAX_LIMIT).toBe(100);

  const firstReq = new Request("http://test/api/swarm/sessions");
  const firstRes = await handleSwarm(firstReq, new URL(firstReq.url));
  expect(firstRes?.status).toBe(200);
  const first = firstRes!.body as { sessions: { id: string }[]; nextCursor: string | null };
  expect(first.sessions.length).toBe(ic.SESSIONS_LIST_DEFAULT_LIMIT);
  expect(first.nextCursor).not.toBeNull();

  const seen = new Set(first.sessions.map((s) => s.id));
  expect(seen.size).toBe(first.sessions.length);
  let cursor: string | null = first.nextCursor;
  for (let page = 0; cursor && page < 50; page++) {
    const req = new Request(`http://test/api/swarm/sessions?cursor=${encodeURIComponent(cursor)}`);
    const res = await handleSwarm(req, new URL(req.url));
    expect(res?.status).toBe(200);
    const body = res!.body as { sessions: { id: string }[]; nextCursor: string | null };
    expect(body.sessions.length).toBeLessThanOrEqual(ic.SESSIONS_LIST_DEFAULT_LIMIT);
    for (const s of body.sessions) {
      expect(seen.has(s.id)).toBe(false); // no overlap with any earlier page
      seen.add(s.id);
    }
    cursor = body.nextCursor;
  }
  expect(cursor).toBeNull();
  for (const id of created) expect(seen.has(id)).toBe(true);
});

// ── Issue #783: nextSessionAt on the sessions envelope ──────────────────────
//
// RE-SOURCED FROM THE EPOCH MODEL (issue #1026 W4). The field used to report
// the enabled session-opening cron row's `next_run_at`; those rows are
// retired, and the epoch model answers the same question exactly rather than
// approximately. Scheduler spec §2.1: epochs run back to back, so the instant
// the current window closes IS the instant the next session opens. The field's
// NAME, SHAPE and NULL semantics are unchanged, because it is a published
// contract (scripts/lib/agent-endpoints.ts documents it to outside agents).

test("GET /api/swarm/sessions: nextSessionAt is null when no subject has an open window", async () => {
  await sql`UPDATE swarm_sessions SET state = 'window_closed' WHERE state = 'collecting'`;
  const req = new Request("http://test/api/swarm/sessions");
  const res = await handleSwarm(req, new URL(req.url));
  expect(res?.status).toBe(200);
  const body = res!.body as { nextSessionAt: string | null };
  expect("nextSessionAt" in body).toBe(true); // never omitted, so a caller can tell "none open" apart from "older API"
  expect(body.nextSessionAt).toBeNull();
});

test("GET /api/swarm/sessions: nextSessionAt is the EARLIEST open window's close instant, on both the default page and ?full=1", async () => {
  await sql`UPDATE swarm_sessions SET state = 'window_closed' WHERE state = 'collecting'`;
  const soon = new Date(Date.now() + 60 * 60 * 1000);
  const later = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const a = rid("nextA");
  const b = rid("nextB");
  await ensureProseSubject(a, "Next A");
  await ensureProseSubject(b, "Next B");
  // The question is about the swarm, not one subject, so the earliest boundary
  // across every open window is the answer.
  await sql`INSERT INTO swarm_sessions (subject_id, subject_name, state, window_closes_at)
            VALUES (${b}, ${b}, 'collecting', ${later})`;
  await sql`INSERT INTO swarm_sessions (subject_id, subject_name, state, window_closes_at)
            VALUES (${a}, ${a}, 'collecting', ${soon})`;

  const req = new Request("http://test/api/swarm/sessions");
  const res = await handleSwarm(req, new URL(req.url));
  expect(res?.status).toBe(200);
  const body = res!.body as { nextSessionAt: string | null };
  expect(body.nextSessionAt).toBe(soon.toISOString());

  // ?full=1 is a different response branch in listSessions() — assert it
  // carries the identical value rather than dropping it like it drops
  // nextCursor's meaning.
  const fullReq = new Request("http://test/api/swarm/sessions?full=1");
  const fullRes = await handleSwarm(fullReq, new URL(fullReq.url));
  const fullBody = fullRes!.body as { nextSessionAt: string | null };
  expect(fullBody.nextSessionAt).toBe(soon.toISOString());
});

test("GET /api/swarm/sessions: a collecting session with no advertised instant does not answer for the swarm", async () => {
  await sql`UPDATE swarm_sessions SET state = 'window_closed' WHERE state = 'collecting'`;
  const subjectId = rid("nextNull");
  await ensureProseSubject(subjectId, "Next Null");
  await sql`INSERT INTO swarm_sessions (subject_id, subject_name, state, window_closes_at)
            VALUES (${subjectId}, ${subjectId}, 'collecting', NULL)`;
  const req = new Request("http://test/api/swarm/sessions");
  const res = await handleSwarm(req, new URL(req.url));
  const body = res!.body as { nextSessionAt: string | null };
  expect(body.nextSessionAt).toBeNull();
});

test("GET /api/swarm/members/:id/takes (#243B): collapses list+N-detail into one call — newest first, in-progress states included, doesn't collide with the plain member-detail route", async () => {
  const subjOlder = rid("takesA");
  const subjNewer = rid("takesB");
  await ensureProseSubject(subjOlder, "Takes Subject A");
  await ensureProseSubject(subjNewer, "Takes Subject B");
  const m = await activeMember();

  // No date parameter: the caller cannot choose one any more. The two sessions
  // are told apart by SUBJECT and by lifecycle state, which is what this test
  // actually cares about (older published, newer still collecting).
  const submitOnce = async (subjectId: string, stance: string) => {
    const session = await ic.openSession(subjectId);
    const date = sessionDate(session);
    await ic.publishBrief(session.id, 60);
    const sub = { memberId: m.id, date, subjectId, nonce: rid("n"), stance, confidence: 0.5, body: "y".repeat(80) };
    const signature = await signMessage(canonicalizeSubmission(sub), m.privateKey);
    expect((await ic.submitRecommendation(m.token, { ...sub, signature })).status).toBe(201);
    return session;
  };

  // Older session goes all the way to published; newer stays "collecting"
  // (in-progress) — the member-takes endpoint must surface BOTH.
  const olderSession = await submitOnce(subjOlder, "bearish");
  await ic.closeWindow(olderSession.id);
  await ic.aggregateSession(olderSession.id);
  await ic.publishSession(olderSession.id);
  const newerSession = await submitOnce(subjNewer, "bullish"); // left in "collecting"

  // Route disambiguation: the plain member-detail route must still resolve —
  // /members/:id/takes must never be swallowed by /members/:id's `.startsWith`.
  const memberReq = new Request(`http://test${routePath(ROUTES.swarm.member, { id: m.id })}`);
  const memberRes = await handleSwarm(memberReq, new URL(memberReq.url));
  expect(memberRes?.status).toBe(200);
  expect((memberRes!.body as { id: string }).id).toBe(m.id);

  const takesReq = new Request(`http://test${routePath(ROUTES.swarm.memberTakes, { id: m.id })}?limit=10`);
  const takesRes = await handleSwarm(takesReq, new URL(takesReq.url));
  expect(takesRes?.status).toBe(200);
  const body = takesRes!.body as { takes: any[] };
  const mine = body.takes.filter((t) => [subjOlder, subjNewer].includes(t.subjectId));
  expect(mine.length).toBe(2);

  // Newest session first.
  expect(mine[0].subjectId).toBe(subjNewer);
  expect(mine[0].sessionDate).toBe(sessionDate(newerSession));
  expect(mine[0].sessionState).toBe("collecting"); // in-progress, included
  // ...sealed to a public read until the window closes (issue 1921)...
  expect(mine[0].take.sealed).toBe(true);
  expect(mine[0].take.stance).toBeUndefined();
  expect(mine[0].take.memberId).toBe(m.id);
  // ...and in full for the member's own bearer.
  const ownReq = new Request(takesReq.url, { headers: { Authorization: `Bearer ${m.token}` } });
  const own = ((await handleSwarm(ownReq, new URL(ownReq.url)))!.body as { takes: any[] }).takes
    .find((t) => t.subjectId === subjNewer);
  expect(own.take.stance).toBe("bullish");
  expect(own.take.verified).toBe(true);

  expect(mine[1].subjectId).toBe(subjOlder);
  expect(mine[1].sessionDate).toBe(sessionDate(olderSession));
  expect(mine[1].sessionState).toBe("published");
  expect(mine[1].take.stance).toBe("bearish");
  expect(mine[1].take.verified).toBe(true);
});

test("GET /api/swarm/members/:id/takes: an unknown/never-submitted member gets an empty list, not an error", async () => {
  const req = new Request(`http://test${routePath(ROUTES.swarm.memberTakes, { id: rid("ghost") })}`);
  const res = await handleSwarm(req, new URL(req.url));
  expect(res?.status).toBe(200);
  expect((res!.body as { takes: any[] }).takes).toEqual([]);
});
test("GET /api/swarm/members exposes rosterCap, seatsFilled, and seatsAvailable, updating on activate/deactivate", async () => {
  const getMembersRoute = async () => {
    const req = new Request(`http://test${ROUTES.swarm.members}`);
    const res = await handleSwarm(req, new URL(req.url));
    expect(res?.status).toBe(200);
    return res!.body as { members: any[]; rosterCap: number; seatsFilled: number; seatsAvailable: number };
  };

  const initial = await getMembersRoute();
  expect(initial.members).toEqual([]);
  expect(initial.rosterCap).toBe(ic.SWARM_ROSTER_CAP);
  expect(initial.seatsFilled).toBe(0);
  expect(initial.seatsAvailable).toBe(ic.SWARM_ROSTER_CAP);

  // Apply a new applicant (status = 'applied') — should not consume a seat
  const applicant = await signedApply({ name: "Roster Applicant", contact: "roster-applicant@example.test" });
  const appliedRes = await ic.applyMember(applicant.body as any);
  expect(appliedRes.status).toBe(201);
  const memberId = (appliedRes as any).memberId as string;

  const afterApply = await getMembersRoute();
  expect(afterApply.seatsFilled).toBe(0);
  expect(afterApply.seatsAvailable).toBe(ic.SWARM_ROSTER_CAP);

  // Activate the applicant (status = 'active') — consumes 1 seat
  const actRes = await ic.activateMember(memberId);
  expect(actRes.status).toBe(200);

  const afterActivate = await getMembersRoute();
  expect(afterActivate.members.length).toBe(1);
  expect(afterActivate.rosterCap).toBe(ic.SWARM_ROSTER_CAP);
  expect(afterActivate.seatsFilled).toBe(1);
  expect(afterActivate.seatsAvailable).toBe(ic.SWARM_ROSTER_CAP - 1);

  // Deactivate member (status = 'inactive') — frees 1 seat
  await sql`UPDATE swarm_members SET status = 'inactive' WHERE id = ${memberId}`;

  const afterDeactivate = await getMembersRoute();
  expect(afterDeactivate.members.length).toBe(0);
  expect(afterDeactivate.seatsFilled).toBe(0);
  expect(afterDeactivate.seatsAvailable).toBe(ic.SWARM_ROSTER_CAP);
});

test("GET /api/swarm/members exposes lastTakeAt (#782): null until a member's first take, then the newest received_at across revisions — not status:'active' or the session's convened_at", async () => {
  const getMembersRoute = async () => {
    const req = new Request(`http://test${ROUTES.swarm.members}`);
    const res = await handleSwarm(req, new URL(req.url));
    expect(res?.status).toBe(200);
    return (res!.body as { members: any[] }).members;
  };

  const subj = rid("lastTake");
  await ensureProseSubject(subj, "Last Take Subject");
  const m = await activeMember();

  // A live seat with zero takes must not be confused with a participating one.
  const before = (await getMembersRoute()).find((x) => x.id === m.id);
  expect(before.status).toBe("active");
  expect(before.lastTakeAt).toBeNull();

  const session = await ic.openSession(subj);
  const date = sessionDate(session);
  await ic.publishBrief(session.id, 60);
  const first = { memberId: m.id, date, subjectId: subj, nonce: rid("n"), stance: "neutral", confidence: 0.5, body: "x".repeat(80) };
  const firstSig = await signMessage(canonicalizeSubmission(first), m.privateKey);
  expect((await ic.submitRecommendation(m.token, { ...first, signature: firstSig })).status).toBe(201);

  const firstReceivedAt = (
    await sql<{ t: Date }[]>`SELECT max(received_at) AS t FROM swarm_recommendations WHERE member_id = ${m.id}`
  )[0].t;
  const afterFirst = (await getMembersRoute()).find((x) => x.id === m.id);
  expect(afterFirst.lastTakeAt).toBe(firstReceivedAt.toISOString());

  // An amendment (issue #573 revision, same session) is a NEW row with its own
  // received_at — lastTakeAt must track the newest one, not the first.
  const amendment = { ...first, nonce: rid("n2"), stance: "bullish" };
  const amendmentSig = await signMessage(canonicalizeSubmission(amendment), m.privateKey);
  expect((await ic.submitRecommendation(m.token, { ...amendment, signature: amendmentSig })).status).toBe(201);

  const latestReceivedAt = (
    await sql<{ t: Date }[]>`SELECT max(received_at) AS t FROM swarm_recommendations WHERE member_id = ${m.id}`
  )[0].t;
  expect(latestReceivedAt.getTime()).toBeGreaterThan(firstReceivedAt.getTime());
  const afterAmendment = (await getMembersRoute()).find((x) => x.id === m.id);
  expect(afterAmendment.lastTakeAt).toBe(latestReceivedAt.toISOString());
});

// Issue #782 follow-up (review finding DATA_STALE_DERIVED_STATE-1): getMembers()'s
// LEFT JOIN LATERAL only ever ran on the roster-list query. getMember() (via
// resolveMemberRow) and updateMemberProfile()'s UPDATE...RETURNING never
// selected last_take_at at all, so instant(undefined) silently produced
// lastTakeAt: null for every single-member read regardless of real take
// history — indistinguishable from "never took a position". This exercises
// both call sites, over the real routes, the same way the getMembers test
// above exercises that one.
test("GET /api/swarm/members/:id and the profile-update RETURNING path also expose a real lastTakeAt (#782 follow-up), not just getMembers()", async () => {
  const subj = rid("lastTakeSingle");
  await ensureProseSubject(subj, "Last Take Single Subject");
  const m = await activeMember();

  // Before any take, both single-member paths agree with getMembers(): null.
  const beforeGet = await ic.getMember(m.id);
  expect(beforeGet?.lastTakeAt).toBeNull();
  const beforeRoute = await handleSwarm(
    new Request(`http://test${routePath(ROUTES.swarm.member, { id: m.id })}`),
    new URL(`http://test${routePath(ROUTES.swarm.member, { id: m.id })}`),
  );
  expect(beforeRoute?.status).toBe(200);
  expect((beforeRoute!.body as any).lastTakeAt).toBeNull();

  const session = await ic.openSession(subj);
  const date = sessionDate(session);
  await ic.publishBrief(session.id, 60);
  const take = { memberId: m.id, date, subjectId: subj, nonce: rid("n"), stance: "neutral", confidence: 0.5, body: "x".repeat(80) };
  const sig = await signMessage(canonicalizeSubmission(take), m.privateKey);
  expect((await ic.submitRecommendation(m.token, { ...take, signature: sig })).status).toBe(201);

  const receivedAt = (
    await sql<{ t: Date }[]>`SELECT max(received_at) AS t FROM swarm_recommendations WHERE member_id = ${m.id}`
  )[0].t;

  // getMember() / GET /api/swarm/members/:id — resolveMemberRow's join.
  const afterGet = await ic.getMember(m.id);
  expect(afterGet?.lastTakeAt).toBe(receivedAt.toISOString());
  const afterRoute = await handleSwarm(
    new Request(`http://test${routePath(ROUTES.swarm.member, { id: m.id })}`),
    new URL(`http://test${routePath(ROUTES.swarm.member, { id: m.id })}`),
  );
  expect((afterRoute!.body as any).lastTakeAt).toBe(receivedAt.toISOString());

  // updateMemberProfile()'s UPDATE...RETURNING path — a disjoint FROM-subquery
  // join, not the resolveMemberRow one above, so it needs its own assertion.
  const updated = await ic.updateMemberProfile(m.token, m.id, { tagline: "still taking positions" });
  expect(updated.status).toBe(200);
  expect((updated as any).member.lastTakeAt).toBe(receivedAt.toISOString());
});

test("POST /api/swarm/signing-payload and submit reject unknown stances and unknown top-level fields with 400 and clear error string", async () => {
  const m = await activeMember();

  // signing-payload with unknown key `summary`
  const reqUnknownKey = new Request(`http://test${ROUTES.swarm.signingPayload}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberId: m.id, date: "2026-09-25", subjectId: "woon", nonce: "n1",
      summary: "my analysis", stance: "bullish", confidence: 0.7,
    }),
  });
  const resUnknownKey = await handleSwarm(reqUnknownKey, new URL(reqUnknownKey.url));
  expect(resUnknownKey?.status).toBe(400);
  expect((resUnknownKey?.body as { error: string }).error).toBe("unknown field: summary");

  // signing-payload with unknown stance `wildly-bullish`
  const reqUnknownStance = new Request(`http://test${ROUTES.swarm.signingPayload}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberId: m.id, date: "2026-09-25", subjectId: "woon", nonce: "n1",
      body: "my analysis", stance: "wildly-bullish", confidence: 0.7,
    }),
  });
  const resUnknownStance = await handleSwarm(reqUnknownStance, new URL(reqUnknownStance.url));
  expect(resUnknownStance?.status).toBe(400);
  expect((resUnknownStance?.body as { error: string }).error).toBe(
    "stance must be one of bearish, cautious, neutral, constructive, bullish",
  );

  // submit with unknown key `summary`
  const reqSubmitUnknownKey = new Request(`http://test${ROUTES.swarm.submit}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${m.token}`,
    },
    body: JSON.stringify({
      memberId: m.id, date: "2026-09-25", subjectId: "woon", nonce: "n1",
      summary: "my analysis", stance: "bullish", confidence: 0.7, signature: "sig",
    }),
  });
  const resSubmitUnknownKey = await handleSwarm(reqSubmitUnknownKey, new URL(reqSubmitUnknownKey.url));
  expect(resSubmitUnknownKey?.status).toBe(400);
  expect((resSubmitUnknownKey?.body as { error: string }).error).toBe("unknown field: summary");

  // submit with unknown stance `wildly-bullish`
  const reqSubmitUnknownStance = new Request(`http://test${ROUTES.swarm.submit}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${m.token}`,
    },
    body: JSON.stringify({
      memberId: m.id, date: "2026-09-25", subjectId: "woon", nonce: "n1",
      body: "my analysis", stance: "wildly-bullish", confidence: 0.7, signature: "sig",
    }),
  });
  const resSubmitUnknownStance = await handleSwarm(reqSubmitUnknownStance, new URL(reqSubmitUnknownStance.url));
  expect(resSubmitUnknownStance?.status).toBe(400);
  expect((resSubmitUnknownStance?.body as { error: string }).error).toBe(
    "stance must be one of bearish, cautious, neutral, constructive, bullish",
  );
});

// ── Addressing a session by its own id (post-0022) ──────────────────────────
// A subject may convene more than once a day, so (date, subject) addresses only
// the LATEST session of that day and every earlier one is unreachable through
// it. The id route is the unambiguous handle the session lists link by.
test("two sessions for one subject on one day: the dated route returns the LATEST, the id route returns each", async () => {
  const subj = rid("twice");
  await ensureProseSubject(subj, "Twice In A Day");

  const first = await ic.openSession(subj);
  // Publishing is what frees the subject to convene again — openSession is
  // idempotent while a session is still scheduled/collecting.
  await ic.publishBrief(first.id, 60);
  await ic.closeWindow(first.id);
  await ic.aggregateSession(first.id);
  await ic.publishSession(first.id);
  const second = await ic.openSession(subj);

  expect(second.id).not.toBe(first.id);
  const date = sessionDate(first);
  // Same calendar day — the whole point. If this ever fails the run straddled
  // midnight UTC, not a regression in the code under test.
  expect(sessionDate(second)).toBe(date);

  // Dated route: the later session wins.
  const dated = await ic.getSession(date, subj);
  expect(dated?.session.id).toBe(second.id);

  // Id route: each session is reachable, exactly.
  expect((await ic.getSessionById(first.id))?.session.id).toBe(first.id);
  expect((await ic.getSessionById(second.id))?.session.id).toBe(second.id);

  // …and over HTTP, including the not-found shapes that must never 500.
  const get = async (p: string) => await handleSwarm(new Request(`http://test${p}`), new URL(`http://test${p}`));
  expect((await get(routePath(ROUTES.swarm.sessionById, { id: first.id })))?.status).toBe(200);
  expect((await get(routePath(ROUTES.swarm.sessionById, { id: crypto.randomUUID() })))?.status).toBe(404);
  // A non-uuid segment must 404 rather than reaching Postgres and throwing.
  expect((await get("/api/swarm/sessions/not-a-uuid"))?.status).toBe(404);
  // The two-segment dated form still resolves — one route never shadows the other.
  expect((await get(routePath(ROUTES.swarm.session, { date, subject: subj })))?.status).toBe(200);
});

// ── A brief belongs to its SESSION, not to its day (issue #574, migration 0028)
//
// THE DEFECT THIS TEST EXISTS FOR. swarm_briefs was born `UNIQUE (date,
// subject_id)` and publishBrief() upserted `ON CONFLICT (date, subject_id) DO
// UPDATE SET body = EXCLUDED.body`. Migration 0022 moved SESSIONS off the day
// key, so at the production cadence a subject convenes many times a day — and
// every one of those sessions overwrote the previous session's brief row. The
// body carries `windowClosesAt`: the deadline that session had already
// advertised to its members. One row per day meant only the last session's
// deadline survived, and every earlier session's record of what it promised was
// destroyed. Nothing asserted otherwise, which is why it shipped.
//
// RED CONTROL: restore publishBrief()'s `ON CONFLICT (date, subject_id)` upsert
// and this test fails on the brief-row count (1, not 2) and on the first
// session's windowClosesAt (the second session's value, not its own).
test("two sessions for one subject on one day: BOTH briefs survive, each keeping its own windowClosesAt", async () => {
  const subj = rid("twobriefs");
  await ensureProseSubject(subj, "Twice-Briefed Subject");

  // Session 1: a 30-minute window. Publishing is what frees the subject to
  // convene again — openSession is idempotent while a session is still
  // scheduled/collecting.
  const first = await ic.openSession(subj);
  const firstPublished = await ic.publishBrief(first.id, 30);
  await ic.closeWindow(first.id);
  await ic.aggregateSession(first.id);
  await ic.publishSession(first.id);

  // Session 2, same subject, same day: a 90-minute window, so the two
  // deadlines cannot coincide by accident.
  const second = await ic.openSession(subj);
  const secondPublished = await ic.publishBrief(second.id, 90);

  expect(second.id).not.toBe(first.id);
  const date = sessionDate(first);
  // Same calendar day — the whole point. If this ever fails the run straddled
  // midnight UTC, not a regression in the code under test.
  expect(sessionDate(second)).toBe(date);
  expect(secondPublished.windowClosesAt).not.toBe(firstPublished.windowClosesAt);

  // TWO brief rows for the day, one per session — not one collapsed row.
  const rows = await sql<{ session_id: string }[]>`
    SELECT session_id FROM swarm_briefs
    WHERE subject_id = ${subj} AND date = ${date} ORDER BY created_at`;
  expect(rows.length).toBe(2);
  expect(rows.map((r) => r.session_id).sort()).toEqual([first.id, second.id].sort());

  // Each session's brief still advertises the deadline THAT session promised.
  const firstBrief = await ic.getBriefBySession(first.id);
  const secondBrief = await ic.getBriefBySession(second.id);
  expect(firstBrief?.sessionId).toBe(first.id);
  expect(secondBrief?.sessionId).toBe(second.id);
  expect(firstBrief?.body?.windowClosesAt).toBe(firstPublished.windowClosesAt);
  expect(secondBrief?.body?.windowClosesAt).toBe(secondPublished.windowClosesAt);

  // The day-scoped read resolves to the LATEST session's brief — the same rule
  // getSession(date, subject) has followed since 0022 — so every published
  // member client keeps getting the brief that is actually current.
  const dated = await ic.getBrief(date, subj);
  expect(dated?.sessionId).toBe(second.id);
  expect(dated?.body?.windowClosesAt).toBe(secondPublished.windowClosesAt);

  // Re-publishing the SAME session (a retried brief publication) still
  // updates in place — no third row — and must not touch session 1's brief.
  const republished = await ic.publishBrief(second.id, 45);
  const afterRepublish = await sql`SELECT id FROM swarm_briefs WHERE subject_id = ${subj} AND date = ${date}`;
  expect(afterRepublish.length).toBe(2);
  expect((await ic.getBriefBySession(second.id))?.body?.windowClosesAt).toBe(republished.windowClosesAt);
  expect((await ic.getBriefBySession(first.id))?.body?.windowClosesAt).toBe(firstPublished.windowClosesAt);

  // …and over HTTP, where the public route gained `?session=` as the
  // unambiguous handle while `?date=&subject=` kept its meaning.
  const get = async (p: string) => await handleSwarm(new Request(`http://test${p}`), new URL(`http://test${p}`));
  const byFirst = await get(`${ROUTES.swarm.brief}?session=${first.id}`);
  expect(byFirst?.status).toBe(200);
  expect((byFirst?.body as { sessionId: string; body: { windowClosesAt: string } }).sessionId).toBe(first.id);
  expect((byFirst?.body as { body: { windowClosesAt: string } }).body.windowClosesAt).toBe(firstPublished.windowClosesAt);

  const byDate = await get(`${ROUTES.swarm.brief}?date=${date}&subject=${subj}`);
  expect(byDate?.status).toBe(200);
  expect((byDate?.body as { sessionId: string }).sessionId).toBe(second.id);

  // Unknown / unparseable handles are a 404, never a 500 out of Postgres, and
  // never a 200 with a null body (issue #868).
  const byUnknownSession = await get(`${ROUTES.swarm.brief}?session=${crypto.randomUUID()}`);
  expect(byUnknownSession?.status).toBe(404);
  const byBadSession = await get(`${ROUTES.swarm.brief}?session=not-a-uuid`);
  expect(byBadSession?.status).toBe(404);

  // A malformed date used to reach the date-cast and 500; now a 400.
  const byBadDate = await get(`${ROUTES.swarm.brief}?date=notadate&subject=${subj}`);
  expect(byBadDate?.status).toBe(400);
  const byEmptyDate = await get(`${ROUTES.swarm.brief}?date=&subject=`);
  expect(byEmptyDate?.status).toBe(400);
  // A well-formed date/subject pair that matches nothing is a 404, not a 200 null.
  const byUnknownSubject = await get(`${ROUTES.swarm.brief}?date=${date}&subject=${rid("no-such-subject")}`);
  expect(byUnknownSubject?.status).toBe(404);
});

// ── Joining is idempotent by member id ──────────────────────────────────────
// The smoke re-registers a persona's COMMITTED key against the id the database
// already holds, on every boot. That must rebind the key and mint a working
// token WITHOUT creating a second member — otherwise a restart grows the roster
// by one row per persona, which is exactly what the hosted database suffered
// (three active Helios rows plus two stranded applications).
test("re-registering an existing member rebinds the key and never creates a second row", async () => {
  const id = rid("persona");
  const keyA = "AAAA" + "a".repeat(40);
  const keyB = "BBBB" + "b".repeat(40);

  const first = await ic.registerMember({ memberId: id, name: "Helios", lens: "liquidity", publicKey: keyA });
  expect(first).toHaveProperty("token");

  // Boot 2..4: the same persona, the same id, its committed key.
  const tokens = [] as string[];
  for (let boot = 0; boot < 3; boot++) {
    const again = await ic.registerMember({ memberId: id, name: "Helios", lens: "liquidity", publicKey: keyB });
    expect(again).toHaveProperty("token");
    tokens.push((again as { token: string }).token);
  }

  // ONE member row, whatever the number of boots.
  const rows = await sql`SELECT id, status, name FROM swarm_members WHERE id = ${id}`;
  expect(rows.length).toBe(1);
  expect(rows[0].status).toBe("active");
  expect(rows[0].name).toBe("Helios");

  // Exactly one ACTIVE key, and it is the one most recently registered — the
  // superseded key must not linger and keep verifying.
  const keys = await sql`SELECT public_key FROM swarm_member_keys WHERE member_id = ${id} AND active`;
  expect(keys.length).toBe(1);
  expect(keys[0].public_key).toBe(keyB);

  // The newest token authenticates as this member.
  expect(await ic.memberIdForToken(tokens[tokens.length - 1])).toBe(id);
});

test("re-registering an active member does not consume roster capacity", async () => {
  // Fill the roster to the cap with distinct members…
  const ids: string[] = [];
  for (let i = 0; i < SWARM_ROSTER_CAP; i++) {
    const id = rid(`cap${i}`);
    ids.push(id);
    const r = await ic.registerMember({ memberId: id, name: `Member ${i}`, publicKey: `K${i}${"k".repeat(40)}` });
    expect(r).toHaveProperty("token");
  }
  // …then re-register one of them, as every smoke boot does. A full roster must
  // not turn an existing persona's re-key into a rejection, or a restarted smoke
  // would lose its own members.
  const again = await ic.registerMember({ memberId: ids[0], name: "Member 0", publicKey: `R${"r".repeat(43)}` });
  expect(again).toHaveProperty("token");
  const count = await sql`SELECT count(*)::int AS n FROM swarm_members WHERE status = 'active'`;
  expect(count[0].n).toBe(SWARM_ROSTER_CAP);

  // A NET-NEW member is still refused at the cap.
  const overflow = await ic.registerMember({ memberId: rid("over"), name: "Overflow", publicKey: `O${"o".repeat(43)}` });
  expect(overflow).not.toHaveProperty("token");
});

// ── researchSignals projected to references on the public route (issue #869) ─
test("GET brief projects researchSignals to references by default, and ?include=researchSignals restores the embed", async () => {
  const subj = rid("briefref");
  await ensureProseSubject(subj, "Brief Ref Subject");
  const session = await ic.openSession(subj);
  const date = sessionDate(session);

  await sql`INSERT INTO research_signals (signal_key, date, payload)
            VALUES ('channel-divergence', ${date}, ${sql.json({ title: "Channel Divergence", btc_price: [1, 2, 3] })})
            ON CONFLICT (signal_key, date) DO UPDATE SET payload = EXCLUDED.payload`;
  await ic.publishBrief(session.id, 60);

  const get = async (p: string) => await handleSwarm(new Request(`http://test${p}`), new URL(`http://test${p}`));

  const byRef = await get(`${ROUTES.swarm.brief}?session=${session.id}`);
  expect(byRef?.status).toBe(200);
  const refBody = byRef?.body as { body: { researchSignals: { signalKey: string; date: string; href: string }[] } };
  expect(refBody.body.researchSignals).toHaveLength(1);
  expect(refBody.body.researchSignals[0].signalKey).toBe("channel-divergence");
  expect(refBody.body.researchSignals[0].href).toBe("/api/dashboards/research-signals/channel-divergence");
  // The stored date column round-trips through JSON as a full ISO instant
  // (a postgres.js/Date artifact of the write path, not something this
  // projection changes) — assert the calendar day it carries, not the format.
  expect(refBody.body.researchSignals[0].date.slice(0, 10)).toBe(date);
  // No payload leaks through in reference form.
  expect(refBody.body.researchSignals[0]).not.toHaveProperty("payload");

  const byFull = await get(`${ROUTES.swarm.brief}?session=${session.id}&include=researchSignals`);
  const fullBody = byFull?.body as { body: { researchSignals: { payload: { btc_price: number[] } }[] } };
  expect(fullBody.body.researchSignals[0].payload.btc_price).toEqual([1, 2, 3]);

  // Same behavior through the date/subject form.
  const byDate = await get(`${ROUTES.swarm.brief}?date=${date}&subject=${subj}`);
  const dateBody = byDate?.body as { body: { researchSignals: { signalKey: string; href: string }[] } };
  expect(dateBody.body.researchSignals[0].signalKey).toBe("channel-divergence");
  expect(dateBody.body.researchSignals[0].href).toBe("/api/dashboards/research-signals/channel-divergence");
});

// ── subjects/:id/snapshots — limit/before are opt-in (issue #869c) ──────────
test("GET subject snapshots: omitting limit/before returns everything; both are opt-in pagination", async () => {
  const subj = rid("snaps");
  await ensureProseSubject(subj, "Snapshot Paging Subject");
  const dates = ["2026-08-01", "2026-08-02", "2026-08-03"];
  for (const d of dates) {
    await sql`INSERT INTO swarm_subject_snapshots (subject_id, date, total_value_usd, positions, wallets, notable)
              VALUES (${subj}, ${d}, 100, ${sql.json([])}, ${sql.json([])}, ${sql.json([])})`;
  }

  const get = async (p: string) => await handleSwarm(new Request(`http://test${p}`), new URL(`http://test${p}`));
  const all = await get(routePath(ROUTES.swarm.subjectSnapshots, { id: subj }));
  const allBody = all?.body as { snapshots: { date: string }[] };
  expect(allBody.snapshots).toHaveLength(3);
  // Newest first, unchanged ordering.
  expect(allBody.snapshots.map((s) => s.date)).toEqual(["2026-08-03", "2026-08-02", "2026-08-01"]);

  const limited = await get(`${routePath(ROUTES.swarm.subjectSnapshots, { id: subj })}?limit=1`);
  const limitedBody = limited?.body as { snapshots: { date: string }[] };
  expect(limitedBody.snapshots).toEqual([{ date: "2026-08-03" }].map((s) => expect.objectContaining(s)));

  const before = await get(`${routePath(ROUTES.swarm.subjectSnapshots, { id: subj })}?before=2026-08-03`);
  const beforeBody = before?.body as { snapshots: { date: string }[] };
  expect(beforeBody.snapshots.map((s) => s.date)).toEqual(["2026-08-02", "2026-08-01"]);
});

test("normalizedTakeWeights gates malformed weights (negative weight, non-array)", () => {
  expect(ic.normalizedTakeWeights([{ bucket: "b", weight: -1 }])).toBeNull();
  expect(ic.normalizedTakeWeights({ bucket: "b", weight: 1 })).toBeNull();
  expect(ic.normalizedTakeWeights("not an array")).toBeNull();
  expect(ic.normalizedTakeWeights([{ bucket: "b", weight: 0 }])).toBeNull(); // 0 total weight is invalid
  expect(ic.normalizedTakeWeights([{ bucket: "b", weight: 1 }])).toEqual([{ bucket: "b", weight: 1 }]);
});

test("ordinal string formatting for percentiles in buildRationale and buildConsensus", () => {
  const cases = [
    { n: 1, suffix: "1st" },
    { n: 2, suffix: "2nd" },
    { n: 3, suffix: "3rd" },
    { n: 11, suffix: "11th" },
    { n: 12, suffix: "12th" },
    { n: 13, suffix: "13th" },
    { n: 21, suffix: "21st" },
    { n: 22, suffix: "22nd" },
    { n: 23, suffix: "23rd" },
    { n: 83, suffix: "83rd" },
  ];
  const byStance = { neutral: 1 };
  
  for (const c of cases) {
    const rs = { composite_percentile: c.n / 100, regime: "bullish" };
    const rationale = ic.buildRationale("Subject", byStance, 1, null, rs);
    expect(rationale).toContain(`regime composite at the ${c.suffix} percentile`);
    
    const consensus = ic.buildConsensus(1, 1, 1, byStance, null, rs);
    const found = consensus.some((pt: string) => pt.includes(`Regime composite at the ${c.suffix} percentile`));
    expect(found).toBe(true);
  }
});

import { toTake } from "../src/swarm/projections.ts";
import { provisionOperatorToken } from "./support/automation-auth.ts";

test("toTake constructs a public DTO where SwarmTake.weights === null if payload.weights is malformed", () => {
  const row = {
    id: "fake-id",
    member_id: "fake-member",
    member_handle: "fake-handle",
    member_name: "Fake Member",
    stance: "bullish",
    confidence: 0.8,
    body: "fake body",
    memo_url: null,
    verified: true,
    payload: { weights: [{ bucket: "b", weight: -1 }] }, // Malformed!
  };
  const takeDto = toTake(row as any);
  expect(takeDto.weights).toBeNull();

  // And test valid weights just in case
  const rowValid = { ...row, payload: { weights: [{ bucket: "b", weight: 1 }] } };
  const takeDtoValid = toTake(rowValid as any);
  expect(takeDtoValid.weights).toEqual([{ bucket: "b", weight: 1 }]);
});

// ── The dispatcher doors that bypassed the epoch model are gone (#1026) ─────
//
// system-scheduler-spec.md §2.3, §4 and §6.2. Each of these wrote state the
// scheduler waits on without the event that tells it so: `subject` upserted an
// active subject with no `subject.changed`, `open` inserted a `scheduled`
// session, and `brief`/`close`/`aggregate`/`publish` moved a session with no
// epoch binding and no captured judge mode. They answer 410 now, and write
// nothing.
test("the retired subject/open/brief/close/aggregate/publish dispatcher actions answer 410 and write nothing", async () => {
  const post = async (action: string, body: Record<string, unknown>) => {
    const req = new Request(`http://test${routePath(ROUTES.swarm.admin.action, { action })}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": OPERATOR },
      body: JSON.stringify(body),
    });
    return (await handleSwarm(req, new URL(req.url))) as { status: number; body: { error: string } };
  };
  const subjectId = rid("retired_doors");
  const before = await sql<{ subjects: number; sessions: number }[]>`
    SELECT (SELECT count(*)::int FROM swarm_subjects) AS subjects, (SELECT count(*)::int FROM swarm_sessions) AS sessions`;

  const subject = await post("subject", { id: subjectId, name: "should not exist" });
  expect(subject.status).toBe(410);
  expect(subject.body.error).toContain("POST /api/swarm/admin/subjects");
  for (const action of ["open", "brief", "close", "aggregate", "publish"]) {
    const res = await post(action, { subjectId, sessionId: "00000000-0000-4000-8000-000000000000" });
    expect({ action, status: res.status }).toEqual({ action, status: 410 });
    expect(res.body.error).toContain("epochs/");
  }
  // `subject_fixtures` stays for a subject that exists, and refuses to CREATE
  // one: on an unknown id its upsert would be an active subject with no event.
  const fixtures = await post("subject_fixtures", { id: subjectId, name: "should not exist" });
  expect(fixtures.status).toBe(404);

  const after = await sql<{ subjects: number; sessions: number }[]>`
    SELECT (SELECT count(*)::int FROM swarm_subjects) AS subjects, (SELECT count(*)::int FROM swarm_sessions) AS sessions`;
  expect(after).toEqual(before);
});
