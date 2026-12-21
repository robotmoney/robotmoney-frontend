// PUBLISHING THE CONSENSUS RECEIPT, END TO END (issue #754).
//
// The sibling file (consensus-receipt-assembler.test.ts) drives the PURE
// assembler and pins the conformance vector. This one drives everything the
// pure half cannot reach: the stored artifact, the public URL, immutability,
// and the two properties that are only true of a receipt built out of a REAL
// database — the key that signed a take rather than the member's current one,
// and a nonce that cannot be carried into a second session.
//
// NOTHING IS MOCKED. Real members with real Ed25519 keys, real submissions
// through submitRecommendation(), the real aggregator, a real judge PARTICIPANT
// submitting a signed judgement through submitJudgement() (the same entry the
// participant route uses since issue #1026 — there is no inline judge and no
// template fallback), and the real HTTP dispatcher. The database is a clean
// clone of the migrated schema per file; if Postgres is unavailable the suite
// fails loudly rather than skipping.
import { expect, test } from "bun:test";
import { RECEIPT_DOMAIN_SEPARATOR, ROUTES, canonicalizeSubmission, path } from "@robotmoney/contract";
import * as admin from "../src/swarm/admin.ts";
import * as verbs from "./support/session-verbs.ts";
import * as ic from "../src/swarm/domain.ts";
import { handleSwarm } from "../src/api/routes/swarm.ts";
import { sql } from "../src/db/client.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { generateKeyPair, signMessage } from "../src/lib/signing.ts";
import { setJudgeConfig } from "../src/swarm/judge-config.ts";
import { ConsensusReceiptRefusal, publishConsensusReceipt, getConsensusReceipt, verifyAssembledReceipt } from "../src/swarm/consensus-receipt.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { analyst as scoredAnalyst, judge as scoringJudge, scoredSession } from "./support/scored-session.ts";

// A judgement is a model's opinion, signed by the judge that formed it: the
// support module seats an in-house judge and submits its model's answer the way
// the participant does. Before issue #969 these tests anchored TEMPLATE prose
// into a signed receipt — the exact thing #969 made impossible and D53 deleted.
import {
  drawNow, inHouseJudge, requestJudgingFor, seatJudge, STUB_JUDGE_MODEL, STUB_JUDGE_REPLY, submitSigned,
} from "./support/stub-judge.ts";

useCleanDatabasePerTest(import.meta.file);

const rid = (p: string) => `${p}_${crypto.randomUUID().slice(0, 8)}`;
const CANONICAL_FOUR = ["conservative_defi_yield", "hard_assets", "protocol_tokens", "real_world_assets"];
// Shares in these fixtures are written in the original [hard-asset sleeve, defi, protocol, rwa] order.
const SHARE_ORDER = ["hard_assets", "conservative_defi_yield", "protocol_tokens", "real_world_assets"];
const get = (p: string) => handleSwarm(new Request(`http://localhost${p}`), new URL(`http://localhost${p}`));

async function member() {
  const id = rid("m");
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const r = await ic.registerMember({ memberId: id, name: id, publicKey: publicKeyB64 });
  if (!("token" in r) || !r.token) throw new Error(`member() failed: ${JSON.stringify(r)}`);
  return { id, token: r.token, privateKey, publicKeyB64 };
}
type Member = Awaited<ReturnType<typeof member>>;

async function submit(m: Member, date: string, subjectId: string, weights: number[] | null, o: { stance?: string; nonce?: string } = {}) {
  const sub = {
    memberId: m.id, date, subjectId, nonce: o.nonce ?? rid("n"),
    stance: o.stance ?? "neutral", confidence: 0.5, body: `${m.id} take`,
    ...(weights ? { weights: CANONICAL_FOUR.map((bucket) => ({ bucket, weight: weights[SHARE_ORDER.indexOf(bucket)]! })) } : {}),
  };
  const signature = await signMessage(canonicalizeSubmission(sub), m.privateKey);
  const res = await ic.submitRecommendation(m.token, { ...sub, signature });
  if (res.status !== 201) throw new Error(`submit failed: ${JSON.stringify(res)}`);
  return sub;
}

/**
 * A collecting session with takes on file — everything up to, but not
 * including, the close/aggregate/judge/publish ladder.
 */
async function collectingSession(prefix: string, weights: (number[] | null)[]) {
  const subjectId = rid(prefix);
  await ic.ensureSubject(subjectId, `${prefix} subject`);
  await sql`UPDATE swarm_subjects SET recommendation_type = 'bucket_weights' WHERE id = ${subjectId}`;
  // The judge is `off` by shipped default. Turned on here rather than in a
  // beforeAll so it is set against THIS file's cloned database, whatever order
  // the harness creates it in.
  //
  // ENFORCE: a receipt embeds only the opinion the session ADOPTED, which is
  // the judge of record's — asserted directly further down.
  await setJudgeConfig({ mode: "enforce", minTakes: 2, model: STUB_JUDGE_MODEL });
  const session = await ic.openSession(subjectId);
  await ic.publishBrief(session.id, 60);
  const date = session.date instanceof Date ? session.date.toISOString().slice(0, 10) : String(session.date).slice(0, 10);
  const members: Member[] = [];
  for (const vector of weights) {
    const m = await member();
    members.push(m);
    await submit(m, date, subjectId, vector);
  }
  return { subjectId, sessionId: session.id, date, members };
}

const stateOf = async (sessionId: string): Promise<string> =>
  String(((await sql`SELECT state FROM swarm_sessions WHERE id = ${sessionId}`)[0] as any).state);

/**
 * Request judging and have the in-house judge submit its signed judgement. The
 * answer is evidence only (D71): the session stays `judging` until `drawNow`.
 */
async function judgeNow(sessionId: string, opinion: string = STUB_JUDGE_REPLY) {
  await requestJudgingFor(sessionId);
  const judged = await submitSigned(await inHouseJudge(), sessionId, opinion);
  if (!judged.ok) throw new Error(`judgement refused: ${JSON.stringify(judged)}`);
  return judged;
}

/**
 * Take a collecting session all the way to `published` — close, aggregate,
 * judge, publish — because every one of those is a guarded step and the
 * receipt is assembled only from a session that has reached the end of it.
 */
async function advanceToPublished(sessionId: string) {
  const closed = await verbs.closeSessionAdmin(sessionId, undefined);
  if (!closed.ok) throw new Error(`close failed: ${JSON.stringify(closed)}`);
  const aggregated = await verbs.aggregateSessionAdmin(sessionId, undefined);
  if (!aggregated.ok) throw new Error(`aggregate failed: ${JSON.stringify(aggregated)}`);
  // A judge participant's signed judgement: `source: "model"`, a real,
  // anchorable opinion, and the session's consensus.
  const judged = await judgeNow(sessionId);
  // The judging deadline passes and finalize draws the one on-time answer.
  const published = await drawNow(sessionId);
  if (!published.ok) throw new Error(`finalize failed: ${JSON.stringify(published)}`);
  return judged;
}

/** A PUBLISHED, judged, weighted session — the only state a receipt assembles from. */
async function judgedSession(prefix: string, weights: (number[] | null)[]) {
  const session = await collectingSession(prefix, weights);
  await advanceToPublished(session.sessionId);
  return session;
}

test("the frozen-name LEFT JOIN cannot fan out, so a roster snapshot never duplicates a signature", async () => {
  // #765 (PR #808) added `LEFT JOIN swarm_session_members sm` to
  // loadFrozenTakeSet() so `member_name` comes from the seating-time snapshot
  // rather than live. #754 reads its analyst SIGNATURES off the rows of that
  // same query. A join that matched twice would therefore not merely duplicate
  // takes into the judge's digest — it would duplicate an analyst's signature
  // INTO A SIGNED, ANCHORED RECEIPT, and `analyst_signatures: count !==
  // quorum.submitted` would be the only thing standing between that and a
  // published artifact.
  //
  // It cannot, and the reason is a schema fact rather than a code reading:
  // swarm_session_members is PRIMARY KEY (session_id, member_id) and the join
  // pins BOTH halves of that key, so it matches at most one row. Asserted from
  // the live catalog, because that is the fact the argument rests on.
  const { sessionId, members } = await collectingSession("recjoin", [[0.25, 0.25, 0.25, 0.25], [0.1, 0.2, 0.3, 0.4]]);
  const pk = (await sql`
    SELECT pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
     WHERE t.relname = 'swarm_session_members' AND c.contype = 'p'`) as unknown as { def: string }[];
  expect(pk.length).toBe(1);
  expect(pk[0]!.def.replace(/\s+/g, "")).toBe("PRIMARYKEY(session_id,member_id)");

  // The openSession path leaves no roster snapshot, so the COALESCE falls
  // through to the live name — seat the members explicitly to put the join on
  // its MATCHING branch, which is the only branch that could ever fan out.
  const before = (await ic.loadFrozenTakeSet(sessionId))!;
  expect(before.takes.length).toBe(members.length);
  for (const m of members) {
    await sql`INSERT INTO swarm_session_members (session_id, member_id, member_name)
              VALUES (${sessionId}, ${m.id}, ${`seated_${m.id.slice(0, 8)}`})`;
  }
  const after = (await ic.loadFrozenTakeSet(sessionId))!;

  // Same number of rows, one per member, with the join now matching.
  expect(after.takes.length).toBe(members.length);
  expect(new Set(after.takes.map((t: any) => t.member_id)).size).toBe(members.length);
  expect(after.takes.every((t: any) => String(t.member_name).startsWith("seated_"))).toBe(true);
  // And the columns #754 rides on this query are present and one-per-member —
  // a fan-out would show up here first.
  expect(after.takes.every((t: any) => typeof t.signature === "string" && t.signature.length > 0)).toBe(true);
  expect(new Set(after.takes.map((t: any) => t.signature)).size).toBe(members.length);
  expect(after.takes.every((t: any) => typeof t.nonce === "string" && t.nonce.length > 0)).toBe(true);
});

test("a judged session publishes a receipt that is fetchable, verified, and byte-consistent", async () => {
  const { sessionId, subjectId } = await judgedSession("recpub", [[0.15, 0.55, 0.2, 0.1], [0.1, 0.65, 0.15, 0.1]]);

  const published = await admin.publishConsensusReceiptAdmin(sessionId);
  expect(published.ok).toBe(true);
  expect(published.status).toBe(200);
  // THE URL IS DERIVED FROM THE SESSION ID AND NOTHING ELSE — no digest, no
  // build id, no deploy stamp — which is what makes it stable across redeploys.
  const url = path(ROUTES.swarm.sessionConsensusReceipt, { id: sessionId });
  expect((published as any).receipt.url).toBe(url);
  expect(url).toBe(`/api/swarm/sessions/${sessionId}/consensus-receipt`);
  // `url` serves the read-time verification envelope, as in production v0.5.4.
  // The bare canonical bytes live at `canonicalUrl`, a sibling path.
  const canonicalUrl = path(ROUTES.swarm.sessionConsensusReceiptCanonical, { id: sessionId });
  expect((published as any).receipt.canonicalUrl).toBe(canonicalUrl);
  expect(canonicalUrl).toBe(`${url}/canonical`);
  const anchored = (await get(canonicalUrl)) as Response;
  expect(anchored).toBeInstanceOf(Response);
  expect(anchored.headers.get("content-type")).toBe("application/json");

  const res = (await get(url)) as { status: number; body: any };
  expect(res.status).toBe(200);
  expect(res.body.verified).toBe(true);
  expect(res.body.unverifiedReasons).toEqual([]);
  expect(res.body.sessionId).toBe(sessionId);
  expect(res.body.subjectId).toBe(subjectId);
  expect(res.body.schemaVersion).toBe("1.0");

  // The payload carries everything the issue's first acceptance criterion names.
  const receipt = res.body.receipt;
  expect(receipt.weights.map((w: any) => w.bucket)).toEqual(CANONICAL_FOUR);
  expect(receipt.weights.reduce((t: number, w: any) => t + w.weight_bps, 0)).toBe(10_000);
  expect(receipt.judge.rationale.length).toBeGreaterThan(0);
  // A NEWLY PUBLISHED RECEIPT ALWAYS SAYS "model" (issue #969). This asserted
  // "fallback" for as long as the fixture withheld a judge model — which is
  // what a production receipt said too, for the same reason.
  expect(receipt.judge.source).toBe("model");
  // THE MODE IS IN THE SIGNED BYTES. A verifier holding only the receipt can
  // tell an opinion the session adopted from one it withheld.
  expect(receipt.judge.mode).toBe("enforce");
  expect(res.body.canonicalBytes).toContain('"mode":"enforce"');
  // And each entry names WHICH revision it carries.
  for (const s of receipt.analyst_signatures) expect(s.revision).toBe(1);
  // The session revision the receipt attests to is recorded beside the row, so
  // a later divergence would be a detectable fact rather than an invisible one.
  const [pinned] = (await sql`
    SELECT session_version FROM swarm_consensus_receipts WHERE session_id = ${sessionId}`) as any[];
  const [live] = (await sql`SELECT state, version FROM swarm_sessions WHERE id = ${sessionId}`) as any[];
  expect(live.state).toBe("published");
  expect(Number(pinned.session_version)).toBe(Number(live.version));
  expect(receipt.prompt_hash).toMatch(/^0x[0-9a-f]{64}$/);
  expect(receipt.inputs_digest).toMatch(/^0x[0-9a-f]{64}$/);
  expect(receipt.analyst_signatures).toHaveLength(2);
  for (const s of receipt.analyst_signatures) {
    expect(s.public_key).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(s.signature).toMatch(/^[A-Za-z0-9+/]{86}==$/);
  }
  expect(res.body.signatures.every((s: any) => s.verified)).toBe(true);

  // Read twice: the SAME bytes, and every signature re-verified on each read
  // rather than a stored flag being echoed.
  const again = (await get(url)) as { status: number; body: any };
  expect(again.body.canonicalBytes).toBe(res.body.canonicalBytes);
  expect(again.body.verified).toBe(true);
  // The canonical route is byte-stable across the same two reads, and what it
  // serves is the envelope's `canonicalBytes` minus the pinned domain prefix —
  // one receipt, two representations, no third.
  const anchoredAgain = await ((await get(canonicalUrl)) as Response).text();
  expect(RECEIPT_DOMAIN_SEPARATOR + anchoredAgain).toBe(res.body.canonicalBytes);
  expect(anchoredAgain).toBe(await anchored.text());

  // ACROSS A REDEPLOY, and this is what that reduces to. A redeploy replaces the
  // process and keeps the database, so "the URL is stable and serves
  // byte-identical content across one" is true exactly when (a) the path carries
  // no process- or build-scoped component and (b) the bytes come out of
  // Postgres rather than out of this process. Both are asserted rather than
  // argued: the path is `path(ROUTES…, { id })` over the session id alone —
  // already checked above — and the served bytes are compared against the
  // column they were read from. Nothing is memoized in module scope; a restarted
  // api reads the same row and answers the same bytes.
  const [row] = (await sql`
    SELECT canonical_bytes, receipt FROM swarm_consensus_receipts WHERE session_id = ${sessionId}`) as any[];
  expect(res.body.canonicalBytes).toBe(row.canonical_bytes);
  expect(res.body.receipt).toEqual(row.receipt);
});

test("issue 1885: a drawn safe with a concern above min_takes publishes its receipt, never refused (D101)", async () => {
  // Session ef458289 in production: the drawn judge answered `safe` and listed
  // a concern, at or above min_takes. The draw published the session `judged`,
  // then the 1.0 verifier recomputed `hold` from the concern and refused the
  // receipt as semantics_invalid. Under D101 the concern rides beside the advice.
  const { sessionId } = await collectingSession("rec1885", [[0.15, 0.55, 0.2, 0.1], [0.1, 0.65, 0.15, 0.1]]);
  expect((await verbs.closeSessionAdmin(sessionId, undefined)).ok).toBe(true);
  expect((await verbs.aggregateSessionAdmin(sessionId, undefined)).ok).toBe(true);
  await judgeNow(sessionId, JSON.stringify({
    rationale: "Both takes favour stable yield; one analyst's sources could not be checked.",
    disagreements: [],
    release_safety: { release: "safe", concerns: [{ text: "One analyst's sources could not be checked.", about: "session" }] },
  }));
  const drawn = await drawNow(sessionId);
  expect(drawn.ok).toBe(true);
  expect((drawn as any).outcome).toBe("judged");

  // The same call the scheduler makes after the draw.
  const published = await admin.publishConsensusReceiptAdmin(sessionId, "system-scheduler");
  expect(published.ok).toBe(true);
  const [stored] = (await sql`SELECT count(*)::int AS n FROM swarm_consensus_receipts WHERE session_id = ${sessionId}`) as any[];
  expect(stored.n).toBe(1);
  const refusals = (await sql`
    SELECT count(*)::int AS n FROM audit_log
     WHERE action = 'consensus_receipt_refused' AND scope->>'sessionId' = ${sessionId}`) as any[];
  expect(refusals[0].n).toBe(0);

  // The stored receipt carries the drawn advice as given, and verifies.
  const res = (await get(path(ROUTES.swarm.sessionConsensusReceipt, { id: sessionId }))) as { status: number; body: any };
  expect(res.status).toBe(200);
  const rs = res.body.receipt.judge.release_safety;
  expect(rs.release).toBe("safe");
  expect(rs.thinly_supported).toBe(false);
  expect(rs.concerns).toEqual(["One analyst's sources could not be checked."]);
  // The read path runs receiptSemanticErrors() over the stored receipt with
  // this session's bucket order; every invariant it reports lands here.
  expect(res.body.unverifiedReasons).toEqual([]);
  expect(res.body.verified).toBe(true);
});

test("a published receipt is IMMUTABLE: re-publishing returns the same bytes even after the session moves", async () => {
  const { sessionId } = await judgedSession("recimm", [[0.25, 0.25, 0.25, 0.25], [0.25, 0.25, 0.25, 0.25]]);
  const first = await publishConsensusReceipt(sessionId);

  // The session's recommendation is NOT append-only — a later judge run in
  // `enforce` rewrites its prose — so a receipt that re-assembled on every call
  // would silently change the bytes an anchored digest commits to.
  await sql`
    UPDATE swarm_sessions
    SET swarm_recommendation = jsonb_set(swarm_recommendation, '{rationale}', '"rewritten after publication"')
    WHERE id = ${sessionId}`;

  const second = await publishConsensusReceipt(sessionId);
  expect(second.canonicalBytes).toBe(first.canonicalBytes);
  expect(second.publishedAt).toBe(first.publishedAt);
  expect(JSON.stringify(second.receipt)).toBe(JSON.stringify(first.receipt));
  expect((second.receipt.judge as any).rationale).not.toBe("rewritten after publication");
});

test("the stored receipt refuses UPDATE and DELETE at the database, not merely in the code", async () => {
  const { sessionId } = await judgedSession("recguard", [[0.4, 0.3, 0.2, 0.1], [0.1, 0.2, 0.3, 0.4]]);
  await publishConsensusReceipt(sessionId);

  // These three run as the owner (fixtureDb): the point is that the TRIGGERS refuse,
  // which they do even for the schema owner; rm_app would be stopped by a grant first.
  // UPDATE — migration 0042's own trigger. The append-only guard shared with
  // every other protected table does NOT cover UPDATE, and for this table the
  // difference matters: amending these bytes does not amend the receipt, it
  // orphans the on-chain digest that commits to them.
  let raised: any = null;
  try {
    await fixtureDb`UPDATE swarm_consensus_receipts SET canonical_bytes = 'tampered' WHERE session_id = ${sessionId}`;
  } catch (e) { raised = e; }
  expect(raised).not.toBeNull();
  expect(String(raised.message)).toContain("immutable once published");

  // DELETE and TRUNCATE — the shared append-only guard (migrations 0032/0042).
  raised = null;
  try { await fixtureDb`DELETE FROM swarm_consensus_receipts WHERE session_id = ${sessionId}`; } catch (e) { raised = e; }
  expect(String(raised?.message)).toContain("append-only");
  raised = null;
  try { await fixtureDb.unsafe(`TRUNCATE swarm_consensus_receipts CASCADE`); } catch (e) { raised = e; }
  expect(String(raised?.message)).toContain("append-only");

  const [row] = (await sql`SELECT canonical_bytes FROM swarm_consensus_receipts WHERE session_id = ${sessionId}`) as any[];
  expect(row.canonical_bytes).not.toBe("tampered");
});

test("KEY ROTATION: the receipt embeds the key that SIGNED, and keeps verifying after the roster moves on", async () => {
  const { sessionId, members } = await judgedSession("recrot", [[0.5, 0.2, 0.2, 0.1], [0.2, 0.5, 0.2, 0.1]]);
  const rotator = members[0]!;

  // Rotate BEFORE publishing, so the assembler is the thing under test: the
  // member's currently-active key is now a different key from the one that
  // signed the take on file. Every other read path in this repo resolves a
  // take's key as `AND k.active` and would publish the wrong one (issue #697).
  const fresh = await generateKeyPair();
  const rotated = await admin.rotateMemberKeyAdmin(rotator.id, { publicKey: fresh.publicKeyB64 });
  expect(rotated.ok).toBe(true);
  const [current] = (await sql`
    SELECT public_key FROM swarm_member_keys WHERE member_id = ${rotator.id} AND active = true`) as any[];
  expect(current.public_key).toBe(fresh.publicKeyB64);
  expect(current.public_key).not.toBe(rotator.publicKeyB64);

  const stored = await publishConsensusReceipt(sessionId);
  const embedded = (stored.receipt.analyst_signatures as any[]).find((s) => s.member_id === rotator.id);
  expect(embedded.public_key).toBe(rotator.publicKeyB64);
  expect(embedded.public_key).not.toBe(fresh.publicKeyB64);

  // And it still verifies — read-time verification uses the embedded key and
  // never consults the roster, so a second rotation changes nothing either.
  const second = await generateKeyPair();
  await admin.rotateMemberKeyAdmin(rotator.id, { publicKey: second.publicKeyB64 });
  const verdict = await getConsensusReceipt(sessionId);
  expect(verdict!.verified).toBe(true);
  expect(verdict!.signatures.every((s) => s.verified)).toBe(true);
});

test("a receipt carrying a LOW-ORDER embedded key is served UNVERIFIED, with the reason named", async () => {
  // SEC-788-001, at the boundary an anchored artifact is actually read through.
  // For the fourteen low-order Ed25519 encodings the single constant signature
  // `0x01 || 0x00*63` verifies over ANY message, so an entry carrying one would
  // otherwise satisfy every structural and arithmetic rule in the receipt while
  // proving nothing about its member.
  //
  // ASSEMBLY CANNOT PRODUCE ONE — the producer has refused these keys at decode
  // time since #789 — so the row is INSERTed directly, which is the only way to
  // reach the read path with such a receipt and therefore the only way to prove
  // the read path itself refuses it rather than inheriting the write-time gate.
  const { sessionId } = await judgedSession("reclowkey", [[0.25, 0.25, 0.25, 0.25], [0.25, 0.25, 0.25, 0.25]]);
  const honest = await publishConsensusReceipt(sessionId);

  const other = await judgedSession("reclowkey2", [[0.25, 0.25, 0.25, 0.25], [0.25, 0.25, 0.25, 0.25]]);
  const swapped = JSON.parse(JSON.stringify(honest.receipt));
  swapped.session_id = other.sessionId;
  swapped.subject_id = other.subjectId;
  // The neutral element, y = 1 — the encoding the forgery constant works against.
  const neutral = new Uint8Array(32);
  neutral[0] = 1;
  const neutralB64 = btoa(String.fromCharCode(...neutral));
  expect(neutralB64).toBe("AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
  // It still satisfies the SCHEMA's base64 pattern — which is the whole point:
  // the shape cannot express this rule, so it has to be a semantic one.
  expect(/^[A-Za-z0-9+/]{43}=$/.test(neutralB64)).toBe(true);
  swapped.analyst_signatures[0].public_key = neutralB64;

  const [judgement] = (await sql`
    SELECT id FROM swarm_session_judgements WHERE session_id = ${other.sessionId} ORDER BY id DESC LIMIT 1`) as any[];
  const [version] = (await sql`SELECT version FROM swarm_sessions WHERE id = ${other.sessionId}`) as any[];
  await sql`
    INSERT INTO swarm_consensus_receipts (session_id, subject_id, schema_version, judgement_id, session_version, receipt, canonical_bytes)
    VALUES (${other.sessionId}, ${other.subjectId}, '1.0', ${judgement.id}, ${Number(version.version)},
            ${sql.json(swapped)}, ${honest.canonicalBytes})`;

  const res = (await get(path(ROUTES.swarm.sessionConsensusReceipt, { id: other.sessionId }))) as { status: number; body: any };
  expect(res.status).toBe(200);
  expect(res.body.verified).toBe(false);
  // TWO independent refusals, and both are load-bearing. The shipped verifier
  // `receiptSemanticErrors` — the one function robotmoney-core imports — names
  // the point directly, which is the half a cross-repo consumer inherits...
  expect(res.body.unverifiedReasons.join(" ")).toContain("LOW-ORDER");
  // ...and the signature check refuses independently, because
  // verifyDetachedSignature decodes through the same #789 gate.
  expect(res.body.signatures.find((x: any) => x.verified === false)).toBeDefined();
});

test("a receipt whose payload no longer matches its published bytes is SERVED as unverified, not as valid", async () => {
  // Built by INSERTING a receipt whose stored payload disagrees with its stored
  // bytes, because the honest path cannot produce one: migration 0042 refuses
  // the UPDATE that would tamper with a published row. The point being checked
  // is the READ side — that a receipt which does not check out comes back 200
  // and unverified rather than being passed off as valid or hidden.
  const { sessionId } = await judgedSession("recunver", [[0.25, 0.25, 0.25, 0.25], [0.25, 0.25, 0.25, 0.25]]);
  const honest = await publishConsensusReceipt(sessionId);

  const other = await judgedSession("recunver2", [[0.25, 0.25, 0.25, 0.25], [0.25, 0.25, 0.25, 0.25]]);
  const tampered = JSON.parse(JSON.stringify(honest.receipt));
  tampered.session_id = other.sessionId;
  tampered.subject_id = other.subjectId;
  tampered.judge.rationale = "a rationale nobody wrote";
  const [judgement] = (await sql`
    SELECT id FROM swarm_session_judgements WHERE session_id = ${other.sessionId} ORDER BY id DESC LIMIT 1`) as any[];
  const [version] = (await sql`SELECT version FROM swarm_sessions WHERE id = ${other.sessionId}`) as any[];
  await sql`
    INSERT INTO swarm_consensus_receipts (session_id, subject_id, schema_version, judgement_id, session_version, receipt, canonical_bytes)
    VALUES (${other.sessionId}, ${other.subjectId}, '1.0', ${judgement.id}, ${Number(version.version)},
            ${sql.json(tampered)}, ${honest.canonicalBytes})`;

  const res = (await get(path(ROUTES.swarm.sessionConsensusReceipt, { id: other.sessionId }))) as { status: number; body: any };
  expect(res.status).toBe(200);
  expect(res.body.verified).toBe(false);
  expect(res.body.unverifiedReasons.join(" ")).toContain("no longer canonicalizes");
  // The analyst signatures themselves are untouched and still check out — which
  // is exactly why signature checking alone is not enough for an aggregate.
  expect(res.body.signatures.every((s: any) => s.verified)).toBe(true);
});

test("refusals reach the operator with a reason: an unjudged session, and a non-canonical weight vector", async () => {
  // Never judged: there is no opinion, no prompt_hash and no inputs_digest to
  // carry, so there is nothing to assemble. Published all the same —
  // `aggregated -> published` stays legal with the judge off — so the refusal
  // reported is about the judgement and not about the state.
  const bare = await collectingSession("recunjudged", [[0.25, 0.25, 0.25, 0.25]]);
  await setJudgeConfig({ mode: "off", minTakes: 2, model: STUB_JUDGE_MODEL });
  expect((await verbs.closeSessionAdmin(bare.sessionId, undefined)).ok).toBe(true);
  expect((await verbs.aggregateSessionAdmin(bare.sessionId, undefined)).ok).toBe(true);
  expect((await verbs.publishSessionAdmin(bare.sessionId, undefined)).ok).toBe(true);

  const refusedUnjudged = await admin.publishConsensusReceiptAdmin(bare.sessionId);
  expect(refusedUnjudged.ok).toBe(false);
  expect(refusedUnjudged.status).toBe(409);
  expect((refusedUnjudged as any).error).toBe("not_judged");
  expect(((await get(path(ROUTES.swarm.sessionConsensusReceiptCanonical, { id: bare.sessionId }))) as Response).status).toBe(404);
  expect(((await get(path(ROUTES.swarm.sessionConsensusReceipt, { id: bare.sessionId }))) as any).status).toBe(404);

  // A THREE-BUCKET vector: valid to the producer, publicly served, and
  // uncarriable by schema 1.0. Refused rather than published with the
  // allocation silently dropped.
  const threeSubject = rid("recthree");
  await ic.ensureSubject(threeSubject, "three bucket subject");
  await sql`UPDATE swarm_subjects SET recommendation_type = 'bucket_weights' WHERE id = ${threeSubject}`;
  await setJudgeConfig({ mode: "enforce", minTakes: 2, model: STUB_JUDGE_MODEL });
  const s3 = await ic.openSession(threeSubject);
  await ic.publishBrief(s3.id, 60);
  const date3 = s3.date instanceof Date ? s3.date.toISOString().slice(0, 10) : String(s3.date).slice(0, 10);
  // T17 refuses a three-bucket take at SUBMISSION now, so this is how such a
  // take comes to exist at all: filed while the subject still asked for prose,
  // and retyped afterwards (what migration 0051 did in production). The receipt
  // refusal below is defence in depth over takes ALREADY ON FILE, and it is
  // exactly the case this test is about.
  await sql`UPDATE swarm_subjects SET recommendation_type = 'position_actions' WHERE id = ${threeSubject}`;
  for (let i = 0; i < 2; i++) {
    const mi = await member();
    const sub = {
      memberId: mi.id, date: date3, subjectId: threeSubject, nonce: rid("n"),
      stance: "neutral", confidence: 0.5, body: "three buckets",
      weights: [
        { bucket: "hard_assets", weight: 0.5 },
        { bucket: "conservative_defi_yield", weight: 0.3 },
        { bucket: "protocol_tokens", weight: 0.2 },
      ],
    };
    const res = await ic.submitRecommendation(mi.token, { ...sub, signature: await signMessage(canonicalizeSubmission(sub), mi.privateKey) });
    expect(res.status).toBe(201);
  }
  await sql`UPDATE swarm_subjects SET recommendation_type = 'bucket_weights' WHERE id = ${threeSubject}`;
  await advanceToPublished(s3.id);

  // The public API really does serve an allocation for this session — which is
  // the contradiction a silent omission would create.
  const served = (await sql`SELECT swarm_recommendation FROM swarm_sessions WHERE id = ${s3.id}`)[0] as any;
  expect(served.swarm_recommendation.weights).toHaveLength(3);

  const refusedWeights = await admin.publishConsensusReceiptAdmin(s3.id);
  expect(refusedWeights.ok).toBe(false);
  expect((refusedWeights as any).error).toBe("weights_not_canonical_four");
  expect((refusedWeights as any).details.join(" ")).toContain("real_world_assets");
  const [none] = (await sql`SELECT count(*)::int AS n FROM swarm_consensus_receipts WHERE session_id = ${s3.id}`) as any[];
  expect(none.n).toBe(0);
});

test("REPLAY: a member's nonce is single-use across sessions, and the assembler refuses one that is not", async () => {
  const first = await judgedSession("recreplay", [[0.25, 0.25, 0.25, 0.25], [0.25, 0.25, 0.25, 0.25]]);
  const replayer = first.members[0]!;
  const [take] = (await sql`
    SELECT nonce, payload, signature FROM swarm_recommendations
    WHERE session_id = ${first.sessionId} AND member_id = ${replayer.id}`) as any[];

  // The live refusal: re-submitting a used nonce into a NEW session is rejected
  // before anything is written.
  const second = rid("recreplay2");
  await ic.ensureSubject(second, "replay target");
  await sql`UPDATE swarm_subjects SET recommendation_type = 'bucket_weights' WHERE id = ${second}`;
  const s2 = await ic.openSession(second);
  await ic.publishBrief(s2.id, 60);
  const date2 = s2.date instanceof Date ? s2.date.toISOString().slice(0, 10) : String(s2.date).slice(0, 10);
  await expect(submit(replayer, date2, second, [0.25, 0.25, 0.25, 0.25], { nonce: take.nonce }))
    .rejects.toThrow(/replay/);

  // And the assembler's OWN refusal, which is what a stranger checking the
  // receipt is relying on rather than on a constraint they cannot see. The
  // constraint is lifted for the length of this assertion so a replayed row can
  // exist at all, then restored.
  await fixtureDb.unsafe(`ALTER TABLE swarm_recommendations DROP CONSTRAINT swarm_recommendations_member_id_nonce_key`);
  try {
    await fixtureDb`
      INSERT INTO swarm_recommendations (session_id, member_id, subject_id, date, nonce, stance, confidence, body, payload, signature, verified, revision)
      VALUES (${s2.id}, ${replayer.id}, ${second}, ${date2}, ${take.nonce}, 'neutral', 0.5, 'replayed',
              ${fixtureDb.json(take.payload)}, ${take.signature}, true, 1)`;
    // One take: a minimum of 1 keeps the session from being held (issue 1805),
    // so the assembler reaches the replayed nonce.
    await setJudgeConfig({ minTakes: 1 });
    await advanceToPublished(s2.id);

    let raised: ConsensusReceiptRefusal | null = null;
    try { await publishConsensusReceipt(s2.id); } catch (e) { raised = e as ConsensusReceiptRefusal; }
    expect(raised).toBeInstanceOf(ConsensusReceiptRefusal);
    expect(raised!.reason).toBe("nonce_replayed");
    expect(raised!.message).toContain("already filed against a different session");
  } finally {
    await fixtureDb.unsafe(
      `ALTER TABLE swarm_recommendations ADD CONSTRAINT swarm_recommendations_member_id_nonce_key UNIQUE (member_id, nonce)`,
    ).catch(() => {});
  }
});

// ── The two blockers, driven through documented admin operations ────────────
// Both of these were DEMONSTRATED against a live database before they were
// fixed: each produced a signed, immutable, chain-anchorable artifact that
// contradicted the session it was about, served as `verified: true` with no
// divergence signal on any surface. Each test below reproduces the exact
// sequence and asserts that publication is now REFUSED, by name.

test("BLOCKER 1: aggregate, judge, reopen, amend — and the receipt is REFUSED, not silently stale", async () => {
  const { sessionId, date, subjectId, members } = await collectingSession("recreopen", [
    [0.25, 0.25, 0.25, 0.25],
    [0.25, 0.25, 0.25, 0.25],
  ]);
  expect((await verbs.closeSessionAdmin(sessionId, undefined)).ok).toBe(true);
  expect((await verbs.aggregateSessionAdmin(sessionId, undefined)).ok).toBe(true);
  await judgeNow(sessionId);
  expect(await stateOf(sessionId)).toBe("judging");
  // The shape an OLDER version left behind: a session `judged`, carrying the
  // opinion, not yet published. The draw writes the same judge block, and the
  // rows are put back into that legacy state so the admin reopen path, which
  // only a legacy session can take, is what is under test.
  expect((await drawNow(sessionId)).ok).toBe(true);
  await fixtureDb`UPDATE swarm_sessions SET state = 'judged', judging_outcome = NULL, published_at = NULL WHERE id = ${sessionId}`;

  // THE ORIGINAL SEQUENCE, step for step, and every one of these is a
  // documented admin transition that still succeeds. Only the receipt refuses.
  const before = (await sql`SELECT swarm_recommendation FROM swarm_sessions WHERE id = ${sessionId}`)[0] as any;
  expect(before.swarm_recommendation.weights.map((w: any) => w.weight_bps ?? w.weight))
    .toEqual([0.25, 0.25, 0.25, 0.25]);

  // A receipt is refused BEFORE the reopen, because the session is not
  // terminal — this is the gate that makes the rest unreachable rather than
  // merely unlikely.
  const early = await admin.publishConsensusReceiptAdmin(sessionId);
  expect(early.ok).toBe(false);
  expect((early as any).error).toBe("session_not_published");
  expect((early as any).message).toContain("publish the session first");

  expect((await verbs.closeSessionAdmin(sessionId, undefined)).ok).toBe(true);
  expect((await verbs.reopenSessionAdmin(sessionId, undefined)).ok).toBe(true);
  expect(await stateOf(sessionId)).toBe("collecting");
  // Member A amends: a REVISION, so the member count does not change and the
  // old cardinality-only cross-check saw nothing.
  await submit(members[0]!, date, subjectId, [0.9, 0.05, 0.03, 0.02], { stance: "bullish" });
  expect((await verbs.closeSessionAdmin(sessionId, undefined)).ok).toBe(true);
  expect((await verbs.aggregateSessionAdmin(sessionId, undefined)).ok).toBe(true);

  const after = (await sql`SELECT swarm_recommendation FROM swarm_sessions WHERE id = ${sessionId}`)[0] as any;
  expect(after.swarm_recommendation.stances).toEqual({ bullish: 1, neutral: 1 });
  expect(after.swarm_recommendation.weights).not.toEqual(before.swarm_recommendation.weights);

  // Still refused, and now for the reason that names what changed: the
  // judgement on file describes the take set BEFORE the amendment.
  await sql`UPDATE swarm_sessions SET state = 'published' WHERE id = ${sessionId}`;
  const stale = await admin.publishConsensusReceiptAdmin(sessionId);
  expect(stale.ok).toBe(false);
  expect(["judgement_stale", "judgement_not_adopted"]).toContain((stale as any).error);
  const [none] = (await sql`SELECT count(*)::int AS n FROM swarm_consensus_receipts WHERE session_id = ${sessionId}`) as any[];
  expect(none.n).toBe(0);
});

test("BLOCKER 1b: a receipt is refused from EVERY non-terminal state, by name", async () => {
  const { sessionId } = await collectingSession("recstates", [[0.25, 0.25, 0.25, 0.25], [0.25, 0.25, 0.25, 0.25]]);
  const seen: string[] = [];
  for (const advance of [
    async () => { expect(await stateOf(sessionId)).toBe("collecting"); },
    async () => { expect((await verbs.closeSessionAdmin(sessionId, undefined)).ok).toBe(true); },
    async () => { expect((await verbs.aggregateSessionAdmin(sessionId, undefined)).ok).toBe(true); },
    async () => { await requestJudgingFor(sessionId); },
    async () => { expect((await submitSigned(await inHouseJudge(), sessionId)).ok).toBe(true); },
  ]) {
    await advance();
    const refused = await admin.publishConsensusReceiptAdmin(sessionId);
    expect(refused.ok).toBe(false);
    expect((refused as any).error).toBe("session_not_published");
    seen.push(await stateOf(sessionId));
  }
  // Loud-skip-never: the loop really did walk distinct states. An answer filed
  // while judging leaves the session `judging` (D71).
  expect(seen).toEqual(["collecting", "window_closed", "aggregated", "judging", "judging"]);

  // And the same session publishes cleanly the moment it is terminal.
  expect((await drawNow(sessionId)).ok).toBe(true);
  const ok = await admin.publishConsensusReceiptAdmin(sessionId);
  expect(ok.ok).toBe(true);
});

test("BLOCKER 2: a judgement the session never adopted never reaches a receipt, and the adopted one is bound by equality", async () => {
  // A judge's answer that arrives AFTER the judging deadline is RECORDED — but
  // it is late (scheduler spec §4.4, D71), so its opinion never reaches the
  // session. A session whose only judgement is that one publishes
  // `no_consensus`, and its receipt must be refused: the row on file is an
  // opinion the session never adopted.
  const recordJudge = await seatJudge({ prefix: "judge_a" });
  const secondJudge = await seatJudge({ prefix: "judge_b" });
  const unadopted = await collectingSession("recunadopted", [[0.25, 0.25, 0.25, 0.25], [0.25, 0.25, 0.25, 0.25]]);
  expect((await verbs.closeSessionAdmin(unadopted.sessionId, undefined)).ok).toBe(true);
  expect((await verbs.aggregateSessionAdmin(unadopted.sessionId, undefined)).ok).toBe(true);
  await requestJudgingFor(unadopted.sessionId);
  await sql`UPDATE swarm_sessions SET judging_deadline_at = now() - interval '1 second' WHERE id = ${unadopted.sessionId}`;
  const second = await submitSigned(secondJudge, unadopted.sessionId);
  expect(second).toMatchObject({ ok: true, applied: false });
  const [late] = (await sql`SELECT applied_skipped_reason FROM swarm_session_judgements WHERE session_id = ${unadopted.sessionId}`) as any[];
  expect(late.applied_skipped_reason).toBe("after_deadline");
  expect(await ic.finalizeEpoch(unadopted.sessionId)).toMatchObject({ ok: true, outcome: "no_consensus" });

  const [rows] = (await sql`
    SELECT count(*)::int AS n FROM swarm_session_judgements WHERE session_id = ${unadopted.sessionId}`) as any[];
  expect(rows.n).toBe(1);
  const [sess] = (await sql`SELECT swarm_recommendation FROM swarm_sessions WHERE id = ${unadopted.sessionId}`) as any[];
  expect(sess.swarm_recommendation.judge).toBeUndefined();

  // Finalize recorded `no_consensus`, and that stored outcome is refused FIRST:
  // §4.4 publishes such a session with no certificate, whatever is on file.
  const refused = await admin.publishConsensusReceiptAdmin(unadopted.sessionId);
  expect(refused.ok).toBe(false);
  expect((refused as any).error).toBe("no_consensus");
  // The adoption gate behind it still holds on its own. A session published
  // before finalize recorded outcomes carries no `judging_outcome`; with the
  // same unadopted row on file it is refused by adoption, not by outcome.
  await sql`UPDATE swarm_sessions SET judging_outcome = NULL WHERE id = ${unadopted.sessionId}`;
  const unadoptedRefusal = await admin.publishConsensusReceiptAdmin(unadopted.sessionId);
  expect(unadoptedRefusal.ok).toBe(false);
  expect((unadoptedRefusal as any).error).toBe("judgement_not_adopted");
  const [none] = (await sql`
    SELECT count(*)::int AS n FROM swarm_consensus_receipts WHERE session_id = ${unadopted.sessionId}`) as any[];
  expect(none.n).toBe(0);

  // THE NEWEST ROW IS NOT THE ADOPTED ROW. Both judges answer on time over the
  // same inputs — identical prompt_hash and inputs_digest. The draw (fixed to
  // the first candidate) picks the first judge's; the second has the higher id. `ORDER BY id DESC LIMIT 1` would
  // embed the second one; binding to the session's own judge block does not.
  const live = await collectingSession("recbound", [[0.15, 0.55, 0.2, 0.1], [0.1, 0.65, 0.15, 0.1]]);
  expect((await verbs.closeSessionAdmin(live.sessionId, undefined)).ok).toBe(true);
  expect((await verbs.aggregateSessionAdmin(live.sessionId, undefined)).ok).toBe(true);
  await requestJudgingFor(live.sessionId);
  const adopted = await submitSigned(recordJudge, live.sessionId);
  expect(adopted).toMatchObject({ ok: true, applied: false });
  const adoptedId = String((adopted as any).judgementId);
  const later = await submitSigned(secondJudge, live.sessionId, JSON.stringify({
    rationale: "A second judge's reading, recorded and adopted by nobody.",
    disagreements: [],
    release_safety: { release: "hold", concerns: ["a second opinion"] },
  }));
  expect(later).toMatchObject({ ok: true, applied: false });
  expect(Number((later as any).judgementId)).toBeGreaterThan(Number(adoptedId));

  expect((await drawNow(live.sessionId, { random: 0 })).ok).toBe(true);
  const published = await admin.publishConsensusReceiptAdmin(live.sessionId);
  expect(published.ok).toBe(true);
  // The receipt is joined to the ADOPTED judgement, not the newest one.
  const [stored] = (await sql`
    SELECT judgement_id FROM swarm_consensus_receipts WHERE session_id = ${live.sessionId}`) as any[];
  expect(String(stored.judgement_id)).toBe(adoptedId);
  // And it says so inside the signed bytes.
  const body = (await get(path(ROUTES.swarm.sessionConsensusReceipt, { id: live.sessionId }))) as any;
  expect(body.body.receipt.judge.mode).toBe("enforce");
  expect(body.body.verified).toBe(true);
  // The draw lives on the session record, never in the signed bytes (D71).
  expect(JSON.stringify(body.body.receipt)).not.toContain("random_value");
  expect(Object.keys(body.body.receipt.judge)).not.toContain("judgement_id");
  // The judge block in the receipt IS the judge block the session serves.
  const [record] = (await sql`SELECT swarm_recommendation FROM swarm_sessions WHERE id = ${live.sessionId}`) as any[];
  expect(body.body.receipt.judge.rationale).toBe(record.swarm_recommendation.rationale);
  expect(body.body.receipt.judge.release_safety).toEqual(record.swarm_recommendation.release_safety);
});

// Issue #1407: the receipt links to the judgement the draw chose, by id.
async function judgedByJudges(prefix: string, judges: Awaited<ReturnType<typeof seatJudge>>[], o: { lateJudge?: Awaited<ReturnType<typeof seatJudge>>; random: number }) {
  const s = await collectingSession(prefix, [[0.15, 0.55, 0.2, 0.1], [0.1, 0.65, 0.15, 0.1]]);
  expect((await verbs.closeSessionAdmin(s.sessionId, undefined)).ok).toBe(true);
  expect((await verbs.aggregateSessionAdmin(s.sessionId, undefined)).ok).toBe(true);
  await requestJudgingFor(s.sessionId);
  const ids: string[] = [];
  for (const j of judges) {
    const r = await submitSigned(j, s.sessionId);
    expect(r).toMatchObject({ ok: true });
    ids.push(String((r as any).judgementId));
  }
  if (o.lateJudge) {
    await sql`UPDATE swarm_sessions SET judging_deadline_at = now() - interval '1 second' WHERE id = ${s.sessionId}`;
    const late = await submitSigned(o.lateJudge, s.sessionId);
    expect(late).toMatchObject({ ok: true, applied: false });
    ids.push(String((late as any).judgementId));
  }
  expect((await drawNow(s.sessionId, { random: o.random })).ok).toBe(true);
  const [rec] = (await sql`SELECT swarm_recommendation FROM swarm_sessions WHERE id = ${s.sessionId}`) as any[];
  return { ...s, ids, drawnId: String(rec.swarm_recommendation.judge.judgement_id) };
}

test("the receipt links to the drawn judgement when two on-time answers carry identical opinions", async () => {
  const a = await seatJudge({ prefix: "judge_a" });
  const b = await seatJudge({ prefix: "judge_b" });
  // random 0 draws the first candidate, the LOWER id: `ORDER BY id DESC` would pick the other one.
  const s = await judgedByJudges("recdrawn", [a, b], { random: 0 });
  expect(s.drawnId).toBe(s.ids[0]!);
  expect((await admin.publishConsensusReceiptAdmin(s.sessionId)).ok).toBe(true);
  const [stored] = (await sql`SELECT judgement_id FROM swarm_consensus_receipts WHERE session_id = ${s.sessionId}`) as any[];
  expect(String(stored.judgement_id)).toBe(s.drawnId);
  expect(String(stored.judgement_id)).not.toBe(s.ids[1]!);
});

test("the receipt links to the drawn judgement when a late copy of the winning opinion exists", async () => {
  const a = await seatJudge({ prefix: "judge_a" });
  const late = await seatJudge({ prefix: "judge_late" });
  const s = await judgedByJudges("reclatecopy", [a], { lateJudge: late, random: 0 });
  expect(s.ids.length).toBe(2);
  expect(s.drawnId).toBe(s.ids[0]!);
  expect((await admin.publishConsensusReceiptAdmin(s.sessionId)).ok).toBe(true);
  const [stored] = (await sql`SELECT judgement_id FROM swarm_consensus_receipts WHERE session_id = ${s.sessionId}`) as any[];
  expect(String(stored.judgement_id)).toBe(s.drawnId);
});

test("a drawn judgement id that names no row fails the receipt and never falls back", async () => {
  const a = await seatJudge({ prefix: "judge_a" });
  const b = await seatJudge({ prefix: "judge_b" });
  const s = await judgedByJudges("recmissing", [a, b], { random: 0 });
  await sql`
    UPDATE swarm_sessions
       SET swarm_recommendation = jsonb_set(swarm_recommendation, '{judge,judgement_id}', '999999999'::jsonb)
     WHERE id = ${s.sessionId}`;
  const refused = await admin.publishConsensusReceiptAdmin(s.sessionId);
  expect(refused.ok).toBe(false);
  expect((refused as any).error).toBe("judgement_not_adopted");
  const [none] = (await sql`SELECT count(*)::int AS n FROM swarm_consensus_receipts WHERE session_id = ${s.sessionId}`) as any[];
  expect(none.n).toBe(0);
});

// Issue #1019: an adopted judgement with `source='fallback'` must never reach a
// receipt. Nothing writes one any more — the judge refuses rather than fakes,
// and the API refuses an unusable answer at submission — but the append-only
// table holds pre-#969 rows, and `judgement_not_authored` is their guard.
test("BLOCKER 3: an unusable judge response never reaches a receipt — refused at submission, and the historical fallback guard still holds", async () => {
  const fallback = await collectingSession("recfallback", [[0.25, 0.25, 0.25, 0.25], [0.25, 0.25, 0.25, 0.25]]);
  expect((await verbs.closeSessionAdmin(fallback.sessionId, undefined)).ok).toBe(true);
  expect((await verbs.aggregateSessionAdmin(fallback.sessionId, undefined)).ok).toBe(true);
  await requestJudgingFor(fallback.sessionId);

  // A body that is NOT valid judge JSON. The API's parser refuses it before
  // anything is written.
  const refusedAtSubmission = await submitSigned(await inHouseJudge(), fallback.sessionId, "this is not a judge response");
  expect(refusedAtSubmission).toEqual({ ok: false, status: 422, error: "judgement_refused:not_json" });

  // NO ROW, NO ADOPTION, NO RECEIPT.
  const [onFile] = (await sql`
    SELECT count(*)::int AS n FROM swarm_session_judgements WHERE session_id = ${fallback.sessionId}`) as any[];
  expect(onFile.n).toBe(0);
  const [sess] = (await sql`SELECT swarm_recommendation FROM swarm_sessions WHERE id = ${fallback.sessionId}`) as any[];
  expect(sess.swarm_recommendation.judge ?? null).toBeNull();
  const unjudged = await admin.publishConsensusReceiptAdmin(fallback.sessionId);
  expect(unjudged.ok).toBe(false);
  const [noneYet] = (await sql`
    SELECT count(*)::int AS n FROM swarm_consensus_receipts WHERE session_id = ${fallback.sessionId}`) as any[];
  expect(noneYet.n).toBe(0);

  // THE HISTORICAL GUARD IS STILL LIVE. Nothing writes a new fallback row, so
  // the only way to exercise the receipt layer's refusal is to age a
  // model-authored row into one by hand — which is exactly the shape of the
  // history the guard exists for.
  const historical = await judgedSession("rechistfb", [[0.25, 0.25, 0.25, 0.25], [0.25, 0.25, 0.25, 0.25]]);
  await sql`
    UPDATE swarm_session_judgements
       SET source = 'fallback', fallback_reason = 'not_json'
     WHERE session_id = ${historical.sessionId}`;
  const refused = await admin.publishConsensusReceiptAdmin(historical.sessionId);
  expect(refused.ok).toBe(false);
  expect((refused as any).error).toBe("judgement_not_authored");
  expect((refused as any).message).toContain("source='fallback'");
  const [none] = (await sql`
    SELECT count(*)::int AS n FROM swarm_consensus_receipts WHERE session_id = ${historical.sessionId}`) as any[];
  expect(none.n).toBe(0);

  // A sibling session judged by the model, over the same shape of takes, is
  // entirely unaffected — no new refusal on the existing passing path.
  const modelAuthored = await judgedSession("recauthored", [[0.25, 0.25, 0.25, 0.25], [0.25, 0.25, 0.25, 0.25]]);
  const publishedModel = await admin.publishConsensusReceiptAdmin(modelAuthored.sessionId);
  expect(publishedModel.ok).toBe(true);
  const [stored] = (await sql`
    SELECT session_id FROM swarm_consensus_receipts WHERE session_id = ${modelAuthored.sessionId}`) as any[];
  expect(stored).toBeDefined();
});

test("a LATE FIRST take is refused by the epoch window, and a pre-epoch late row still names its remedy", async () => {
  // THE LIVE PATH REFUSES IT NOW. Before issue #1026 the deadline was the
  // advertised `window_closes_at` alone (#570), so a member filing its FIRST
  // take after aggregation got a 201 and the rollup described one member fewer
  // than the take set. The epoch model accepts a take only "while a session is
  // `collecting` and now is before its `window_closes_at`"
  // (system-scheduler-spec.md §4.2), so that take is refused here.
  const { sessionId, date, subjectId } = await collectingSession("reclate", [
    [0.25, 0.25, 0.25, 0.25],
    [0.25, 0.25, 0.25, 0.25],
  ]);
  await advanceToPublished(sessionId);
  const latecomer = await member();
  const sub = {
    memberId: latecomer.id, date, subjectId, nonce: rid("n"), stance: "neutral", confidence: 0.5,
    body: `${latecomer.id} take`,
    weights: CANONICAL_FOUR.map((bucket) => ({ bucket, weight: 0.25 })),
  };
  const signature = await signMessage(canonicalizeSubmission(sub), latecomer.privateKey);
  const live = await ic.submitRecommendation(latecomer.token, { ...sub, signature });
  expect(live).toMatchObject({ ok: false, status: 409, error: "submission window closed" });

  // THE ROWS THE OLD PATH WROTE STILL EXIST. A database upgraded from a
  // pre-epoch release can hold exactly that late take, so the receipt must
  // still refuse it by name. The row is the one the pre-epoch INSERT wrote —
  // same columns, signed by the member's own active key — planted directly
  // because no live path can write it any more.
  await sql`
    INSERT INTO swarm_recommendations
      (session_id, member_id, subject_id, date, nonce, stance, confidence, body, payload, signature, verified, revision, signing_key_id, received_at)
    SELECT ${sessionId}, ${latecomer.id}, ${subjectId}, ${date}, ${sub.nonce}, ${sub.stance}, ${sub.confidence}, ${sub.body},
           ${sql.json(sub as any)}, ${signature}, true, 1, k.id, clock_timestamp()
      FROM swarm_member_keys k WHERE k.member_id = ${latecomer.id} AND k.active`;

  const refused = await admin.publishConsensusReceiptAdmin(sessionId);
  expect(refused.ok).toBe(false);
  expect((refused as any).error).toBe("session_not_reaggregated");
  // THE MESSAGE NAMES THE FIX. Previously this surfaced as `semantics_invalid`
  // with "stances: counts do not sum to quorum.submitted" and "release_safety:
  // take_count !== quorum.submitted" — accurate, and a dead end for an operator.
  expect((refused as any).message).toContain("re-aggregate and re-judge");
  expect((refused as any).message).toContain("3 take(s)");
});

test("the shipped verifier catches a submission filed under the wrong member, over real signatures", async () => {
  // The signature check cannot catch this: each entry's signature verifies
  // against the key beside it, because the keys move with the submissions. Only
  // parsing the carried string and comparing it to the entry it sits in does —
  // and that check is in `receiptSemanticErrors`, which is the verifier a
  // third party runs, not a private write-time assertion.
  const { sessionId } = await judgedSession("recswap", [[0.15, 0.55, 0.2, 0.1], [0.1, 0.65, 0.15, 0.1]]);
  const honest = await publishConsensusReceipt(sessionId);
  expect((await getConsensusReceipt(sessionId))!.verified).toBe(true);

  const swapped = JSON.parse(JSON.stringify(honest.receipt));
  const [a, b] = swapped.analyst_signatures;
  [a.canonical_submission, b.canonical_submission] = [b.canonical_submission, a.canonical_submission];
  [a.public_key, b.public_key] = [b.public_key, a.public_key];
  [a.signature, b.signature] = [b.signature, a.signature];

  const verdict = await verifyAssembledReceipt(swapped, honest.canonicalBytes);
  // EVERY SIGNATURE STILL VERIFIES — that is exactly the point.
  expect(verdict.signatures.every((s) => s.verified)).toBe(true);
  expect(verdict.verified).toBe(false);
  expect(verdict.unverifiedReasons.join(" ")).toContain("is filed under");
});

test("a judged position_actions session publishes a 1.1 receipt: no vector means no portfolio is possible, and it is not a hold (issue 1930)", async () => {
  // A position_actions take carries no vector, so finalize freezes the weighted
  // rule with no result and no_portfolio false. The verifier recomputed it as
  // true and refused every such receipt as semantics_invalid.
  const analysts = [await scoredAnalyst("pa_a0"), await scoredAnalyst("pa_a1")];
  const judges = [await scoringJudge("pa_j0")];
  const s = await scoredSession({
    recommendationType: "position_actions",
    takes: analysts.map((a) => ({ analyst: a, weights: null })),
    judges: [{ judge: judges[0]!, scores: [0.9, 0.6] }],
  });

  const published = await admin.publishConsensusReceiptAdmin(s.sessionId);
  expect((published as any).error).toBeUndefined();
  expect(published.ok).toBe(true);
  const [row] = (await sql`
    SELECT schema_version, receipt FROM swarm_consensus_receipts WHERE session_id = ${s.sessionId}`) as any[];
  expect(row.schema_version).toBe("1.1");
  expect(row.receipt.consensus_rule).toBe("reputation-weighted-v1");
  expect(row.receipt.no_portfolio).toBe(false);
  expect(row.receipt.weights ?? null).toBeNull();
  const [refused] = (await sql`
    SELECT count(*)::int AS n FROM audit_log
    WHERE action = 'consensus_receipt_refused' AND scope->>'sessionId' = ${s.sessionId}`) as any[];
  expect(refused.n).toBe(0);
  expect((await getConsensusReceipt(s.sessionId))!.verified).toBe(true);
});

test("a judged position_actions session whose only vector take every judge scores 0 publishes a verified 1.1 receipt (issue 1935)", async () => {
  // A position_actions take may carry an optional vector. Scored 0 by every
  // judge, it recomputes no_portfolio true, but finalize froze false. The
  // verifier recomputed a denied no_portfolio whenever a take carried a vector
  // and refused the receipt; it now keys on plain_mean, which finalize writes
  // only for bucket_weights subjects.
  const analysts = [await scoredAnalyst("pz_a0"), await scoredAnalyst("pz_a1")];
  const judges = [await scoringJudge("pz_j0"), await scoringJudge("pz_j1")];
  const s = await scoredSession({
    recommendationType: "position_actions",
    takes: [{ analyst: analysts[0]!, weights: [0.25, 0.25, 0.25, 0.25] }, { analyst: analysts[1]!, weights: null }],
    judges: [{ judge: judges[0]!, scores: [0, 0.8] }, { judge: judges[1]!, scores: [0, 0.6] }],
  });

  const published = await admin.publishConsensusReceiptAdmin(s.sessionId);
  expect((published as any).error).toBeUndefined();
  expect(published.ok).toBe(true);
  const [row] = (await sql`
    SELECT schema_version, receipt FROM swarm_consensus_receipts WHERE session_id = ${s.sessionId}`) as any[];
  expect(row.schema_version).toBe("1.1");
  expect(row.receipt.consensus_rule).toBe("reputation-weighted-v1");
  expect(row.receipt.no_portfolio).toBe(false);
  expect(row.receipt.plain_mean ?? null).toBeNull();
  expect(row.receipt.weights ?? null).toBeNull();
  // The vector really is in the signed take, and every judge weighted it 0.
  const vectorTakes = row.receipt.analyst_signatures.filter((a: any) => JSON.parse(a.canonical_submission).weights);
  expect(vectorTakes.length).toBe(1);
  for (const j of row.receipt.scoring) {
    expect(j.scored).toBe(true);
    expect(j.takes.find((t: any) => t.member_id === analysts[0]!.id).take_weight_e8).toBe(0);
  }
  const [refused] = (await sql`
    SELECT count(*)::int AS n FROM audit_log
    WHERE action = 'consensus_receipt_refused' AND scope->>'sessionId' = ${s.sessionId}`) as any[];
  expect(refused.n).toBe(0);
  const stored = (await getConsensusReceipt(s.sessionId))!;
  expect(stored.verified).toBe(true);
  expect(stored.unverifiedReasons).toEqual([]);
});
