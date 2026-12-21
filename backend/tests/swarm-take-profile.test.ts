// Issue 1914: the take's optional signed `profile` (schema 2.2).
//
// A valid profile is accepted and served beside the view. A malformed one is a
// 400 naming the field, the same on submit, the dry run and the signing
// payload. A 2.1 take with no profile is accepted exactly as before.
import { expect, test } from "bun:test";
import { canonicalizeSubmission, RECEIPT_HARD_ASSETS_BUCKET_ORDER, ROUTES } from "@robotmoney/contract";
import { handleSwarm } from "../src/api/routes/swarm.ts";
import * as ic from "../src/swarm/domain.ts";
import { sql } from "../src/db/client.ts";
import { generateKeyPair, signMessage, verifySubmissionSignature } from "../src/lib/signing.ts";
import { useCleanDatabase } from "./support/clean-db.ts";

useCleanDatabase(import.meta.file);

const rid = (p: string) => `${p}_${crypto.randomUUID().slice(0, 8)}`;
const SLEEVES = [...RECEIPT_HARD_ASSETS_BUCKET_ORDER];
const vector = (shares: number[]) => SLEEVES.map((bucket, i) => ({ bucket, weight: shares[i]! }));
const dayOf = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

const viewFields = () => ({
  optimizer: { key: "min_variance" as const, riskOnShare: 0.5, mix: vector([0.4, 0.3, 0.2, 0.1]) },
  limitPp: 25,
  reasoningWeights: { data: 0.4, preferences: 0.2, context: 0.3, feelings: 0.1 },
  feelings: [{ label: "fear", score: 0.3 }],
  findings: [{ claim: "Gold held its bid.", citations: ["https://example.org/gold"] }],
});
const WEIGHTS = vector([0.35, 0.3, 0.25, 0.1]);
const profile = (over: Record<string, unknown> = {}): any => ({
  riskBudget: 55,
  ruleFollowing: 0.8,
  classMultipliers: { crypto: 1, us_equities: 1.5, gold: 0, cash: 1 },
  settingsChanges: [{ setting: "riskBudget", old: 50, new: 55, event: "Spreads tightened.", rule: "Raise the budget when spreads tighten." }],
  recheck: { result: "agree" },
  ...over,
});

async function member() {
  const id = rid("m");
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const r = await ic.registerMember({ memberId: id, name: id, publicKey: publicKeyB64 });
  if (!("token" in r) || !r.token) throw new Error(`member() failed: ${JSON.stringify(r)}`);
  return { id, token: r.token, privateKey, publicKeyB64 };
}
type Member = Awaited<ReturnType<typeof member>>;

async function session(prefix: string, type = "bucket_weights") {
  const subjectId = rid(prefix);
  await ic.ensureSubject(subjectId, `${prefix} subject`);
  await sql`UPDATE swarm_subjects SET recommendation_type = ${type} WHERE id = ${subjectId}`;
  const s = await ic.openSession(subjectId);
  await ic.publishBrief(s.id, 60);
  await sql`UPDATE swarm_briefs SET body = jsonb_set(body, '{regime}', jsonb_build_object('regime', 'neutral'::text)) WHERE session_id = ${s.id}`;
  return { sessionId: String(s.id), subjectId, date: dayOf(s.date) };
}
type Session = Awaited<ReturnType<typeof session>>;

const draftOf = (m: Member, s: Session, extra: Record<string, unknown>) => ({ memberId: m.id, date: s.date, subjectId: s.subjectId, nonce: rid("n"), stance: "neutral", confidence: 0.5, body: "a view", ...extra });

async function submit(m: Member, s: Session, extra: Record<string, unknown>) {
  const sub = draftOf(m, s, extra);
  const signature = await signMessage(canonicalizeSubmission(sub as any), m.privateKey);
  return ic.submitRecommendation(m.token, { ...(sub as any), signature });
}

async function route(path: string, body: unknown, token?: string): Promise<{ status: number; body: any }> {
  const res = await handleSwarm(
    new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }),
    new URL(`http://localhost${path}`),
  );
  if (!res || res instanceof Response) throw new Error(`${path} was not handled`);
  return { status: res.status, body: res.body };
}

test("a take with a profile signs schema 2.2 with the profile after findings; one without keeps 2.1", () => {
  const sub = { memberId: "m1", date: "2026-12-01", subjectId: "s", nonce: "n", stance: "neutral", confidence: 0.5, body: "b", memoUrl: "", weights: WEIGHTS, ...viewFields() };
  const plain = JSON.parse(canonicalizeSubmission(sub as any));
  expect(plain.schemaVersion).toBe("2.1");
  expect("profile" in plain).toBe(false);
  const withProfile = JSON.parse(canonicalizeSubmission({ ...sub, profile: profile() } as any));
  expect(withProfile.schemaVersion).toBe("2.2");
  expect(Object.keys(withProfile).slice(-2)).toEqual(["findings", "profile"]);
  expect(Object.keys(withProfile.profile)).toEqual(["riskBudget", "ruleFollowing", "classMultipliers", "settingsChanges", "recheck"]);
  // Key order as sent does not move a byte.
  const shuffled = profile({ classMultipliers: { cash: 1, gold: 0, us_equities: 1.5, crypto: 1 } });
  expect(canonicalizeSubmission({ ...sub, profile: shuffled } as any)).toBe(canonicalizeSubmission({ ...sub, profile: profile() } as any));
});

test("a changed byte of the profile fails signature verification", async () => {
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const sub = { memberId: "m1", date: "2026-12-01", subjectId: "s", nonce: "n", stance: "neutral", confidence: 0.5, body: "b", weights: WEIGHTS, ...viewFields(), profile: profile() };
  const signature = await signMessage(canonicalizeSubmission(sub as any), privateKey);
  expect(await verifySubmissionSignature(sub as any, signature, publicKeyB64)).toBe(true);
  for (const change of [{ riskBudget: 56 }, { ruleFollowing: 0.81 }, { recheck: { result: "not_rechecked", reason: "x" } }, { classMultipliers: { crypto: 1, us_equities: 1.5, gold: 0.1, cash: 1 } }]) {
    expect(await verifySubmissionSignature({ ...sub, profile: profile(change) } as any, signature, publicKeyB64)).toBe(false);
  }
});

test("a valid profile is accepted and served beside the view, in the session, the receipt and the member's takes", async () => {
  const s = await session("serve");
  const m = await member();
  const r: any = await submit(m, s, { weights: WEIGHTS, ...viewFields(), profile: profile() });
  expect(r.ok).toBe(true);
  const take = (await ic.getSessionById(s.sessionId, m.id))!.takes.find((t) => t.memberId === m.id)!;
  expect(take.verified).toBe(true);
  expect(take.profile).toEqual(profile());
  expect(take.view).toMatchObject({ gapPp: 10, overLimit: false });
  expect((await ic.getTakeReceipt(take.id, m.id))!.take.profile).toEqual(profile());
  expect((await ic.getMemberTakes(m.id, undefined, m.id))!.takes[0]!.take.profile).toEqual(profile());
  const [row] = await sql`SELECT payload FROM swarm_recommendations WHERE id = ${take.id}`;
  expect(row.payload.profile).toEqual(profile());
});

test("each recheck shape is accepted: agree, differ with fields, not_rechecked with a reason", async () => {
  const s = await session("rechecks");
  for (const recheck of [
    { result: "agree" },
    { result: "differ", fields: [{ field: "composite", published: "0.41", replayed: "0.42" }] },
    { result: "not_rechecked", reason: "the copy is older than the run" },
  ]) {
    const m = await member();
    expect(((await submit(m, s, { weights: WEIGHTS, ...viewFields(), profile: profile({ recheck }) })) as any).ok).toBe(true);
  }
});

test("a 2.1 take with no profile is accepted as before, and serves no profile key", async () => {
  const s = await session("old");
  const m = await member();
  expect(((await submit(m, s, { weights: WEIGHTS, ...viewFields() })) as any).ok).toBe(true);
  const take = (await ic.getSessionById(s.sessionId, m.id))!.takes.find((t) => t.memberId === m.id)!;
  expect("profile" in take).toBe(false);
  expect(take.view).toBeDefined();
});

const MALFORMED: { path: string; extra: Record<string, unknown> }[] = [
  { path: "profile.riskBudget", extra: profile({ riskBudget: 101 }) },
  { path: "profile.ruleFollowing", extra: profile({ ruleFollowing: 1.5 }) },
  { path: "profile.classMultipliers.gold", extra: profile({ classMultipliers: { crypto: 1, us_equities: 1, gold: -1, cash: 1 } }) },
  { path: "profile.classMultipliers.crypto", extra: profile({ classMultipliers: { crypto: 11, us_equities: 1, gold: 1, cash: 1 } }) },
  { path: "profile.settingsChanges[0].old", extra: profile({ settingsChanges: [{ setting: "x", old: "a", new: 1, event: "e", rule: "r" }] }) },
  { path: "profile.recheck.result", extra: profile({ recheck: { result: "maybe" } }) },
  { path: "profile.recheck.reason", extra: profile({ recheck: { result: "not_rechecked" } }) },
  { path: "profile.recheck.fields", extra: profile({ recheck: { result: "differ", fields: [] } }) },
];

for (const c of MALFORMED) {
  test(`a malformed profile is 400 naming ${c.path}: submit, the dry run and the signing payload agree`, async () => {
    const s = await session("bad");
    const m = await member();
    const extra = { weights: WEIGHTS, ...viewFields(), profile: c.extra };
    const res: any = await submit(m, s, extra);
    expect(res.status).toBe(400);
    expect(res.error).toStartWith("profile_invalid:");
    expect(res.error).toContain(c.path);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM swarm_recommendations WHERE session_id = ${s.sessionId}`;
    expect(n).toBe(0);
    const draft = draftOf(m, s, extra);
    const signing = await route(ROUTES.swarm.signingPayload, draft);
    expect(signing.status).toBe(400);
    expect(signing.body.error).toBe(res.error);
    const signature = await signMessage(canonicalizeSubmission(draft as any), m.privateKey);
    const dry = await route(ROUTES.swarm.submitDryRun, { ...draft, signature }, m.token);
    expect(dry.body.checks.find((x: { check: string }) => x.check === "view")).toMatchObject({ ok: false, status: 400, error: res.error });
  });
}

test("a profile without the five view fields is profile_needs_view_fields", async () => {
  const s = await session("needs");
  const m = await member();
  const res: any = await submit(m, s, { weights: WEIGHTS, profile: profile() });
  expect(res.status).toBe(400);
  expect(res.error).toStartWith("profile_needs_view_fields");
});
