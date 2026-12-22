// Issue 1811: each signed view states its optimizer, its limit and its reasons.
//
// A take that carries the five view fields signs schema 2.1: the marker first,
// the fields after `weights`, in their order. Submit, the dry run and the
// signing payload refuse a bad set with the same rule, and every read that
// serves a take serves `view` with its gap from its own mix against its own
// limit. A take filed without the fields reads exactly as before.
import { expect, setSystemTime, test } from "bun:test";
import { canonicalizeSubmission, TAKE_VIEW_FIELDS, RECEIPT_HARD_ASSETS_BUCKET_ORDER, ROUTES } from "@robotmoney/contract";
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

/** A full, valid set of the five fields: the mix is 10 pp from the weights below, inside a 25 pp limit. */
function viewFields(riskOnShare = 0.5) {
  return {
    optimizer: { key: "min_variance" as const, riskOnShare, mix: vector([0.4, 0.3, 0.2, 0.1]) },
    limitPp: 25,
    reasoningWeights: { data: 0.4, preferences: 0.2, context: 0.3, feelings: 0.1 },
    feelings: [{ label: "fear", score: 0.3 }, { label: "greed", score: 0.6 }],
    findings: [{ claim: "Gold held its bid through the drawdown.", citations: ["https://example.org/gold"] }],
  };
}
const WEIGHTS = vector([0.35, 0.3, 0.25, 0.1]);

async function member() {
  const id = rid("m");
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const r = await ic.registerMember({ memberId: id, name: id, publicKey: publicKeyB64 });
  if (!("token" in r) || !r.token) throw new Error(`member() failed: ${JSON.stringify(r)}`);
  return { id, token: r.token, privateKey, publicKeyB64 };
}
type Member = Awaited<ReturnType<typeof member>>;

/** An open `bucket_weights` session with its brief, the brief's regime label set to `label`. */
async function session(prefix: string, label: string | null = "neutral", type = "bucket_weights") {
  const subjectId = rid(prefix);
  await ic.ensureSubject(subjectId, `${prefix} subject`);
  await sql`UPDATE swarm_subjects SET recommendation_type = ${type} WHERE id = ${subjectId}`;
  const s = await ic.openSession(subjectId);
  await ic.publishBrief(s.id, 60);
  if (label === null) await sql`UPDATE swarm_briefs SET body = jsonb_set(body, '{regime}', 'null'::jsonb) WHERE session_id = ${s.id}`;
  else await sql`UPDATE swarm_briefs SET body = jsonb_set(body, '{regime}', jsonb_build_object('regime', ${label}::text)) WHERE session_id = ${s.id}`;
  return { sessionId: String(s.id), subjectId, date: dayOf(s.date) };
}
type Session = Awaited<ReturnType<typeof session>>;

function draftOf(m: Member, s: Session, extra: Record<string, unknown>) {
  return { memberId: m.id, date: s.date, subjectId: s.subjectId, nonce: rid("n"), stance: "neutral", confidence: 0.5, body: "a view", ...extra };
}

async function submit(m: Member, s: Session, extra: Record<string, unknown>) {
  const sub = draftOf(m, s, extra);
  const signature = await signMessage(canonicalizeSubmission(sub as any), m.privateKey);
  return ic.submitRecommendation(m.token, { ...(sub as any), signature });
}

async function route(path: string, body: unknown, token?: string): Promise<{ status: number; body: any }> {
  const res = await handleSwarm(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }),
    new URL(`http://localhost${path}`),
  );
  if (!res || res instanceof Response) throw new Error(`${path} was not handled`);
  return { status: res.status, body: res.body };
}

// ── The signed bytes ─────────────────────────────────────────────────────────

test("a 2.1 take signs the marker first and the five fields after weights, in order", () => {
  const sub = { memberId: "m1", date: "2026-12-01", subjectId: "s", nonce: "n", stance: "neutral", confidence: 0.5, body: "b", memoUrl: "", weights: WEIGHTS, ...viewFields() };
  const canonical = canonicalizeSubmission(sub as any);
  const keys = Object.keys(JSON.parse(canonical));
  expect(keys).toEqual(["schemaVersion", "memberId", "date", "subjectId", "nonce", "stance", "confidence", "body", "memoUrl", "weights",
    "optimizer", "limitPp", "reasoningWeights", "feelings", "findings"]);
  expect(JSON.parse(canonical).schemaVersion).toBe("2.1");
  expect(canonical.endsWith(
    ',"optimizer":{"key":"min_variance","riskOnShare":0.5,"mix":[{"bucket":"conservative_defi_yield","weight":0.4},{"bucket":"hard_assets","weight":0.3},{"bucket":"protocol_tokens","weight":0.2},{"bucket":"real_world_assets","weight":0.1}]}' +
    ',"limitPp":25,"reasoningWeights":{"data":0.4,"preferences":0.2,"context":0.3,"feelings":0.1}' +
    ',"feelings":[{"label":"fear","score":0.3},{"label":"greed","score":0.6}]' +
    ',"findings":[{"claim":"Gold held its bid through the drawdown.","citations":["https://example.org/gold"]}]}',
  )).toBe(true);
  // With a report snapshot named, the marker is still 2.1 and the snapshot sits before weights.
  const bound = JSON.parse(canonicalizeSubmission({ ...sub, reportSnapshotId: "7" } as any));
  expect(bound.schemaVersion).toBe("2.1");
  expect(Object.keys(bound).slice(9, 11)).toEqual(["reportSnapshotId", "weights"]);
  // Key order as sent does not move a byte.
  const shuffled = { ...sub, reasoningWeights: { feelings: 0.1, context: 0.3, preferences: 0.2, data: 0.4 }, optimizer: { mix: sub.optimizer.mix, riskOnShare: 0.5, key: "min_variance" } };
  expect(canonicalizeSubmission(shuffled as any)).toBe(canonical);
});

test("a changed byte in any of the five fields fails signature verification", async () => {
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const sub = { memberId: "m1", date: "2026-12-01", subjectId: "s", nonce: "n", stance: "neutral", confidence: 0.5, body: "b", weights: WEIGHTS, ...viewFields() };
  const signature = await signMessage(canonicalizeSubmission(sub as any), privateKey);
  expect(await verifySubmissionSignature(sub as any, signature, publicKeyB64)).toBe(true);
  const tampered: Record<string, unknown>[] = [
    { optimizer: { ...sub.optimizer, key: "markowitz" } },
    { optimizer: { ...sub.optimizer, riskOnShare: 0.95 } },
    { optimizer: { ...sub.optimizer, mix: vector([0.41, 0.3, 0.2, 0.09]) } },
    { limitPp: 26 },
    { reasoningWeights: { ...sub.reasoningWeights, data: 0.3, context: 0.4 } },
    { feelings: [{ label: "fear", score: 0.31 }, { label: "greed", score: 0.6 }] },
    { findings: [{ claim: "Gold held its bid through the drawdown!", citations: ["https://example.org/gold"] }] },
    { findings: [{ claim: "Gold held its bid through the drawdown.", citations: ["https://example.org/gold2"] }] },
  ];
  for (const change of tampered) {
    expect(await verifySubmissionSignature({ ...sub, ...change } as any, signature, publicKeyB64)).toBe(false);
  }
  // Dropping the fields falls back to the old bytes: a different message too.
  const { optimizer: _o, limitPp: _l, reasoningWeights: _r, feelings: _f, findings: _g, ...plain } = sub;
  expect(await verifySubmissionSignature(plain as any, signature, publicKeyB64)).toBe(false);
});

// ── One rule on submit, the dry run and the signing payload ─────────────────

const REFUSALS: { code: string; extra: (s: Session) => Record<string, unknown>; label?: string | null; type?: string }[] = [
  { code: "view_fields_incomplete", extra: () => { const { findings: _f, ...four } = viewFields(); return { weights: WEIGHTS, ...four }; } },
  { code: "view_fields_need_weights", extra: () => ({ ...viewFields() }), type: "position_actions" },
  { code: "view_optimizer_unknown", extra: () => ({ weights: WEIGHTS, ...viewFields(), optimizer: { key: "momentum", riskOnShare: 0.5, mix: vector([0.4, 0.3, 0.2, 0.1]) } }) },
  { code: "view_mix_not_canonical", extra: () => ({ weights: WEIGHTS, ...viewFields(), optimizer: { key: "naive", riskOnShare: 0.5, mix: [...vector([0.4, 0.3, 0.2, 0.1])].reverse() } }) },
  { code: "view_field_invalid", extra: () => ({ weights: WEIGHTS, ...viewFields(), reasoningWeights: { data: 0.5, preferences: 0.5, context: 0.5, feelings: 0 } }) },
  { code: "view_risk_on_share_mismatch", extra: () => ({ weights: WEIGHTS, ...viewFields(0.5) }), label: "risk_on" },
];

for (const r of REFUSALS) {
  test(`${r.code}: submit, the dry run and the signing payload refuse it with the same text`, async () => {
    const s = await session(r.code.slice(5, 20), r.label === undefined ? "neutral" : r.label, r.type ?? "bucket_weights");
    const m = await member();
    const extra = r.extra(s);

    const submitted = await submit(m, s, extra);
    expect(submitted.status).toBe(400);
    expect(submitted.error).toStartWith(`${r.code}:`);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM swarm_recommendations WHERE session_id = ${s.sessionId}`;
    expect(n).toBe(0);

    const draft = draftOf(m, s, extra);
    const signing = await route(ROUTES.swarm.signingPayload, draft);
    expect(signing.status).toBe(400);
    expect(signing.body.error).toBe(submitted.error);

    const signature = await signMessage(canonicalizeSubmission(draft as any), m.privateKey);
    const dry = await route(ROUTES.swarm.submitDryRun, { ...draft, signature }, m.token);
    expect(dry.status).toBe(200);
    const names = dry.body.checks.map((c: { check: string }) => c.check);
    expect(names.indexOf("view")).toBe(names.indexOf("weights") + 1);
    expect(names.indexOf("signature")).toBe(names.indexOf("view") + 1);
    const view = dry.body.checks.find((c: { check: string }) => c.check === "view");
    expect(view).toMatchObject({ ok: false, status: 400, error: submitted.error });
  });
}

test("view_field_invalid names the field path", async () => {
  const s = await session("invalid-path");
  const m = await member();
  const res = await submit(m, s, { weights: WEIGHTS, ...viewFields(), feelings: [{ label: "fear", score: 1.5 }] });
  expect(res.error).toStartWith("view_field_invalid: feelings[0].score");
  const http = await submit(m, s, { weights: WEIGHTS, ...viewFields(), findings: [{ claim: "x", citations: ["http://example.org/x"] }] });
  expect(http.error).toStartWith("view_field_invalid: findings[0].citations[0]");
});

test("a brief with no regime label accepts any of the preset's three shares, and nothing else", async () => {
  const s = await session("no-label", null);
  for (const share of [0.05, 0.5, 0.95]) {
    const ok = await route(ROUTES.swarm.signingPayload, draftOf(await member(), s, { weights: WEIGHTS, ...viewFields(share) }));
    expect(ok.status).toBe(200);
  }
  const off = await route(ROUTES.swarm.signingPayload, draftOf(await member(), s, { weights: WEIGHTS, ...viewFields(0.6) }));
  expect(off.body.error).toStartWith("view_risk_on_share_mismatch:");
});

test("a valid 2.1 take passes every check, and the dry run reports view ok", async () => {
  const s = await session("valid", "risk_on");
  const m = await member();
  const draft = draftOf(m, s, { weights: WEIGHTS, ...viewFields(0.95) });
  const signing = await route(ROUTES.swarm.signingPayload, draft);
  expect(signing.status).toBe(200);
  expect(signing.body.canonical).toBe(canonicalizeSubmission(draft as any));
  const signature = await signMessage(signing.body.canonical, m.privateKey);
  const dry = await route(ROUTES.swarm.submitDryRun, { ...draft, signature }, m.token);
  expect(dry.body.checks.find((c: { check: string }) => c.check === "view")).toEqual({ check: "view", ok: true });
  expect(dry.body.wouldAcceptNow).toBe(true);
});

// ── Serving ──────────────────────────────────────────────────────────────────

test("the session, the take receipt and the member's takes serve view with gapPp and overLimit; an older take serves no view key", async () => {
  const s = await session("serve", "neutral");
  const within = await member();
  const over = await member();
  const plain = await member();
  // 0.35/0.3/0.25/0.1 against 0.4/0.3/0.2/0.1: 5 + 0 + 5 + 0 = 10 pp.
  expect((await submit(within, s, { weights: WEIGHTS, ...viewFields() })).status).toBe(201);
  // The same gap against a 5 pp limit is over it.
  expect((await submit(over, s, { weights: WEIGHTS, ...viewFields(), limitPp: 5 })).status).toBe(201);
  expect((await submit(plain, s, { weights: WEIGHTS })).status).toBe(201);

  // The session still collects, so each member reads its own take in full and
  // anyone else reads it sealed (issue 1921).
  const ownTake = async (m: { id: string }) =>
    (await ic.getSessionById(s.sessionId, m.id))!.takes.find((t) => t.memberId === m.id)!;
  const w = await ownTake(within);
  expect(w.verified).toBe(true);
  expect(w.view).toEqual({ ...viewFields(), gapPp: 10, overLimit: false });
  expect((await ownTake(over)).view).toMatchObject({ limitPp: 5, gapPp: 10, overLimit: true });
  const old = await ownTake(plain);
  expect("view" in old).toBe(false);
  expect(old.verified).toBe(true);

  const receipt = await ic.getTakeReceipt(w.id, within.id);
  expect(receipt!.take.view).toEqual(w.view);
  expect("view" in (await ic.getTakeReceipt(old.id, plain.id))!.take).toBe(false);

  const mine = await ic.getMemberTakes(over.id, undefined, over.id);
  expect(mine!.takes[0]!.take.view).toMatchObject({ gapPp: 10, overLimit: true });
  expect("view" in (await ic.getMemberTakes(plain.id, undefined, plain.id))!.takes[0]!.take).toBe(false);

  // The stored payload holds the signed fields, and the derived two are never stored.
  const [row] = await sql`SELECT payload FROM swarm_recommendations WHERE id = ${w.id}`;
  expect(row.payload.optimizer).toEqual(viewFields().optimizer);
  expect("gapPp" in row.payload).toBe(false);
  expect("overLimit" in row.payload).toBe(false);
});

// ── D105: required only when the owner's switch is on ────────────────────────

/** Any calendar date: ISO, "29 Dec" or "December 29". */
const CALENDAR_DATE = /\d{4}-\d{2}-\d{2}|\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d/;
const WARNING = { code: "view_fields_required_from", missing: [...TAKE_VIEW_FIELDS], docs: ic.VIEW_FIELDS_DOCS };

/** Runs `fn` with the switch set; `null` is the shipped value. */
async function withRequired<T>(required: boolean | null, fn: () => Promise<T>): Promise<T> {
  ic.setViewFieldsRequired(required);
  try {
    return await fn();
  } finally {
    ic.setViewFieldsRequired(false);
  }
}

/** The one draft's answer on submit, the dry run's view check and the signing payload. */
async function threeAnswers(m: Member, s: Session, extra: Record<string, unknown>) {
  const draft = draftOf(m, s, extra);
  const signature = await signMessage(canonicalizeSubmission(draft as any), m.privateKey);
  const signing = await route(ROUTES.swarm.signingPayload, draft);
  const dry = await route(ROUTES.swarm.submitDryRun, { ...draft, signature }, m.token);
  const view = dry.body.checks.find((c: { check: string }) => c.check === "view");
  const submitted: any = await ic.submitRecommendation(m.token, { ...(draft as any), signature });
  return { submitted, view, signing };
}

test("1958: the shipped value of the switch is false", () => {
  expect(ic.VIEW_FIELDS_REQUIRED).toBe(false);
});

test("1958: as shipped, with the clock years ahead, a bare model portfolio view lands with the warning and no date", async () => {
  const s = await session("shipped");
  const m = await member();
  setSystemTime(new Date("2040-01-01T00:00:00Z"));
  try {
    const r: any = await withRequired(null, () => submit(m, s, { weights: WEIGHTS }));
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([WARNING]);
    expect(Object.keys(r.warnings[0]).sort()).toEqual(["code", "docs", "missing"]);
    expect(JSON.stringify(r.warnings)).not.toMatch(CALENDAR_DATE);
  } finally {
    setSystemTime();
  }
});

test("1958: with the switch on the same view is refused with 400 naming the fields and the skill section, and no date", async () => {
  const s = await session("on");
  const m = await member();
  const read = async () => JSON.stringify(await sql`SELECT id, payload, body, revision FROM swarm_recommendations WHERE session_id = ${s.sessionId} ORDER BY id`);
  expect((await withRequired(false, () => submit(m, s, { weights: WEIGHTS }))).ok).toBe(true);
  const stored = await read();
  const r: any = await withRequired(true, () => submit(m, s, { weights: WEIGHTS }));
  expect(r.ok).toBe(false);
  expect(r.status).toBe(400);
  expect(r.error).toStartWith("view_fields_required:");
  for (const f of TAKE_VIEW_FIELDS) expect(r.error).toContain(f);
  expect(r.error).toContain(ic.VIEW_FIELDS_DOCS);
  expect(r.error).not.toMatch(CALENDAR_DATE);
  expect(r.warnings).toBeUndefined();
  // The view stored while the switch was off is unchanged.
  expect(await read()).toBe(stored);
});

test("1958: submit, the dry run and the signing payload agree on a bare view with the switch off and on", async () => {
  const s = await session("agree");
  const m = await member();
  const off = await withRequired(false, () => threeAnswers(m, s, { weights: WEIGHTS }));
  expect(off.signing.status).toBe(200);
  expect(off.view).toEqual({ check: "view", ok: true });
  expect(off.submitted.status).toBe(201);
  const on = await withRequired(true, () => threeAnswers(m, s, { weights: WEIGHTS }));
  expect(on.submitted.error).toStartWith("view_fields_required:");
  expect(on.view).toMatchObject({ ok: false, status: 400, error: on.submitted.error });
  expect(on.signing.status).toBe(400);
  expect(on.signing.body.error).toBe(on.submitted.error);
});

for (const required of [false, true]) {
  const state = required ? "on" : "off";

  test(`1958: a full view lands with no warning with the switch ${state}`, async () => {
    const s = await session("full");
    const r: any = await withRequired(required, async () => submit(await member(), s, { weights: WEIGHTS, ...viewFields() }));
    expect(r.ok).toBe(true);
    expect(r.warnings).toBeUndefined();
  });

  test(`1958: a partial or malformed set keeps its refusal code with the switch ${state}`, async () => {
    for (const refusal of REFUSALS) {
      const s = await session("same-code", refusal.label === undefined ? "neutral" : refusal.label, refusal.type ?? "bucket_weights");
      const r: any = await withRequired(required, async () => submit(await member(), s, refusal.extra(s)));
      expect(r.status).toBe(400);
      expect(r.error).toStartWith(`${refusal.code}:`);
    }
  });
}
