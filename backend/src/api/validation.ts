import type { ApplyInput, MemberProfilePatch, SubmissionInput } from "../swarm/domain.ts";
// Type-only (erased at runtime, no cycle): the admin patch shape is owned by
// the domain module that writes it, the same way MemberProfilePatch is.
import type { MemberAdminPatch } from "../swarm/admin.ts";
import { RECEIPT_CANONICAL_BUCKET_ORDER, RECEIPT_HARD_ASSETS_BUCKET_ORDER, STANCES, TAKE_BODY_MAX_CHARS, TAKE_MEMO_URL_MAX_CHARS, TAKE_VIEW_FIELDS, type canonicalizeSubmission, type SwarmTakeProfile, type SwarmTakeViewFields } from "@robotmoney/contract";
// Runtime (not type-only) and safe: signing.ts imports nothing from this
// module — its only import is @robotmoney/contract — so there is no cycle.
import { isRegistrablePublicKey, PUBLIC_KEY_REFUSAL } from "../lib/signing.ts";
// Runtime and import-free: the take usage record's validator (issue 1913).
import { parseTakeUsage } from "../swarm/usage.ts";

export type JsonObject = Record<string, unknown>;

const STANCE_SET: ReadonlySet<string> = new Set(STANCES);

const SIGNING_KEYS = new Set([
  "memberId",
  "date",
  "subjectId",
  "nonce",
  "stance",
  "confidence",
  "body",
  "memoUrl",
  "reportSnapshotId",
  "weights",
  ...TAKE_VIEW_FIELDS,
  // Issue 1914 (take schema 2.2): the optional signed profile block.
  "profile",
  "sessionId",
  // Accepted and dropped (issue 1913): the usage record is never signed.
  "usage",
]);

const SUBMISSION_KEYS = new Set([
  "memberId",
  "date",
  "subjectId",
  "nonce",
  "stance",
  "confidence",
  "body",
  "memoUrl",
  "reportSnapshotId",
  "weights",
  ...TAKE_VIEW_FIELDS,
  "profile",
  "sessionId",
  "signature",
  // The unsigned usage record beside the signed take (issue 1913, D55 (3)).
  "usage",
]);

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

// A bare /^\d{4}-\d{2}-\d{2}$/ accepts calendar-impossible strings like
// 2026-13-45, which still reach a Postgres date cast and surface as a 500
// rather than the 400 this is meant to produce (issue #868). Round-tripping
// through Date's UTC parser catches those.
export function isIsoDate(v: string | null | undefined): v is string {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

export async function readJsonObject(req: Request): Promise<JsonObject | null> {
  const value = await req.json().catch(() => null);
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

export function requiredString(
  body: JsonObject,
  key: string,
  max = 4000,
): string | null {
  const value = body[key];
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized && normalized.length <= max ? normalized : null;
}

// Issue #1249: the session a take names (swarm_sessions.id, a uuid), or
// omitted. `null` means present but malformed, as optionalReportSnapshotId.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID_ERROR = "sessionId must be a session id (uuid string), or omitted";
function optionalSessionId(body: JsonObject): string | undefined | null {
  if (body.sessionId === undefined) return undefined;
  const value = body.sessionId;
  if (typeof value !== "string" || !UUID_RE.test(value.trim())) return null;
  return value.trim().toLowerCase();
}

export function optionalString(
  body: JsonObject,
  key: string,
  max = 4000,
): string | undefined {
  if (body[key] == null || body[key] === "") return undefined;
  const value = requiredString(body, key, max);
  return value ?? undefined;
}

/**
 * A take's two free texts, the one rule for signing-payload, the dry run and
 * submit (issue 1974). `optionalString` drops what it cannot take; here that
 * would store a signed take without its text. So a value over its limit, or not
 * a string, is refused. Omitted, null and blank all mean no text.
 */
function takeTexts(body: JsonObject): ValidationResult<{ body?: string; memoUrl?: string }> {
  const data: { body?: string; memoUrl?: string } = {};
  for (const [key, max] of [["body", TAKE_BODY_MAX_CHARS], ["memoUrl", TAKE_MEMO_URL_MAX_CHARS]] as const) {
    const value = body[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") return { ok: false, error: `${key} must be a string of at most ${max} characters, or omitted` };
    const text = value.trim();
    if (text.length > max) return { ok: false, error: `${key} is ${text.length} characters; the limit is ${max}` };
    if (text !== "") data[key] = text;
  }
  return { ok: true, data };
}

// Issue #978 AC6: a positive-integer id (analytics_report_snapshots.id, a
// Postgres bigint) as a string, or omitted. `null` signals "present but
// malformed" the same way optionalWeights does, so callers can distinguish
// it from "the field was never sent".
function optionalReportSnapshotId(body: JsonObject): string | null | undefined {
  if (body.reportSnapshotId == null) return undefined;
  const v = body.reportSnapshotId;
  return typeof v === "string" && /^[1-9][0-9]{0,30}$/.test(v) ? v : null;
}

// ── THE ALLOCATION VECTOR AS IT ENTERS THE SIGNED BYTES (T17 / D4) ─────────
//
// TWO RULES, AND BOTH ARE ABOUT WHAT `weights` CAN EVER BE, not about which
// subject asked for it: the buckets are the receipt's canonical four
// (`RECEIPT_CANONICAL_BUCKET_ORDER` — schema 1.0 can carry no others) and the
// vector can carry no more entries than there are canonical buckets. Before
// this, `optionalWeights()` accepted ANY bucket name of any length, so a
// non-canonical vector entered `canonicalizeSubmission`, was SIGNED, and
// became append-only history that no later gate could repair — the receipt
// assembler could then only refuse the whole receipt, terminally.
//
// SUBJECT-AWARENESS LIVES ONE LAYER UP (swarm/domain.ts submitRecommendation):
// this function does not know which session a body is aimed at, and a take
// with NO vector at all stays valid here because a `position_actions` session
// is entitled to one.
//
// This layer knows no session, so it admits the union of the two bucket lists
// (agent_tokens for sessions before the framework asOf, hard_assets after).
// The per-session list is enforced one layer up (swarm/domain.ts weightsRefusal),
// which refuses a bucket outside the session's list with the same
// `weights_bucket_not_canonical` code.
const KNOWN_BUCKETS = [...new Set([...RECEIPT_CANONICAL_BUCKET_ORDER, ...RECEIPT_HARD_ASSETS_BUCKET_ORDER])];
const CANONICAL_BUCKETS: ReadonlySet<string> = new Set(KNOWN_BUCKETS);
const MAX_WEIGHT_ENTRIES = RECEIPT_CANONICAL_BUCKET_ORDER.length;

export type WeightsParse =
  | { ok: true; weights: { bucket: string; weight: number }[] | undefined }
  | { ok: false; error: string };

export function parseOptionalWeights(body: JsonObject): WeightsParse {
  if (body.weights == null) return { ok: true, weights: undefined };
  if (!Array.isArray(body.weights) || body.weights.length === 0) return { ok: false, error: "invalid weights" };
  // LENGTH CAP FIRST, so an oversized array is refused before it is walked.
  if (body.weights.length > MAX_WEIGHT_ENTRIES) {
    return {
      ok: false,
      error: `weights_not_canonical_four: ${body.weights.length} entries; a weight vector carries at most the ${MAX_WEIGHT_ENTRIES} canonical buckets (${RECEIPT_CANONICAL_BUCKET_ORDER.join(", ")})`,
    };
  }

  const seen = new Set<string>();
  const weights: { bucket: string; weight: number }[] = [];
  let total = 0;
  for (const entry of body.weights) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, error: "invalid weights" };
    const bucket = requiredString(entry as JsonObject, "bucket", 100);
    const weight = (entry as JsonObject).weight;
    if (!bucket || seen.has(bucket) || typeof weight !== "number" || !Number.isFinite(weight) || weight < 0) {
      return { ok: false, error: "invalid weights" };
    }
    if (!CANONICAL_BUCKETS.has(bucket)) {
      return {
        ok: false,
        error: `weights_bucket_not_canonical: "${bucket}" is not one of ${KNOWN_BUCKETS.join(", ")}`,
      };
    }
    seen.add(bucket);
    weights.push({ bucket, weight });
    total += weight;
  }
  if (!(total > 0) || !Number.isFinite(total)) return { ok: false, error: "invalid weights" };
  return { ok: true, weights };
}

// Issue 1811: the five view fields pass through as sent. Their rule needs the
// session (its sleeves, its brief's regime label), so it runs one layer up
// (swarm/domain.ts viewRefusal) as the dry run's own `view` check, on submit,
// the dry run and the signing payload alike.
function viewFieldsAsSent(body: JsonObject): Partial<SwarmTakeViewFields> & { profile?: SwarmTakeProfile } {
  const out: Record<string, unknown> = {};
  for (const f of TAKE_VIEW_FIELDS) if (body[f] !== undefined) out[f] = body[f];
  // Issue 1914: the profile passes through as sent; takeProfileRefusal judges it.
  if (body.profile !== undefined) out.profile = body.profile;
  return out as Partial<SwarmTakeViewFields> & { profile?: SwarmTakeProfile };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function isEmail(email: string): boolean {
  return EMAIL_RE.test(email);
}


// §11 R2/R6 — the public onboarding shape carries NO client-supplied id: the
// server mints the member UUID at apply time. It DOES carry the rmpc
// signature over the canonical application payload (@robotmoney/contract);
// route-layer verification (backend/src/api/routes/swarm.ts) rejects an
// unsigned/malformed request before ic.applyMember ever runs. `contact` is
// required here (non-empty, matching the canonical payload's required field —
// see contract/src/swarm-application.js) — the route additionally checks
// email FORMAT on top of this non-empty check.
export function parseApply(body: JsonObject | null): ApplyInput | null {
  if (!body) return null;
  const name = requiredString(body, "name", 200);
  const contact = requiredString(body, "contact", 320);
  const publicKey = requiredString(body, "publicKey", 1000);
  const signature = requiredString(body, "signature", 2000);
  if (!name || !contact || !publicKey || !signature) return null;
  return {
    name,
    contact,
    publicKey,
    signature,
    lens: optionalString(body, "lens", 500),
  };
}

export function validateSubmission(
  body: JsonObject | null,
): ValidationResult<SubmissionInput> {
  if (!body) return { ok: false, error: "invalid submission" };

  const unknown = Object.keys(body).filter((k) => !SUBMISSION_KEYS.has(k));
  if (unknown.length) {
    return { ok: false, error: `unknown field: ${unknown.join(", ")}` };
  }

  const memberId = requiredString(body, "memberId", 100);
  const date = requiredString(body, "date", 10);
  const subjectId = requiredString(body, "subjectId", 100);
  const nonce = requiredString(body, "nonce", 200);
  const stance = requiredString(body, "stance", 100);
  const signature = requiredString(body, "signature", 2000);
  const confidence = body.confidence;
  const parsedWeights = parseOptionalWeights(body);
  const reportSnapshotId = optionalReportSnapshotId(body);

  if (typeof body.stance === "string") {
    const s = body.stance.trim();
    if (!STANCE_SET.has(s)) {
      return {
        ok: false,
        error: `stance must be one of ${STANCES.join(", ")}`,
      };
    }
  }

  if (date && !isIsoDate(date)) {
    return { ok: false, error: "date must be YYYY-MM-DD" };
  }

  if (
    confidence !== undefined &&
    (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)
  ) {
    return { ok: false, error: "confidence must be a number between 0 and 1" };
  }

  if (!parsedWeights.ok) {
    return { ok: false, error: parsedWeights.error };
  }
  const weights = parsedWeights.weights;

  if (reportSnapshotId === null) {
    return { ok: false, error: "reportSnapshotId must be a positive integer id (string), or omitted" };
  }

  const sessionId = optionalSessionId(body);
  if (sessionId === null) {
    return { ok: false, error: SESSION_ID_ERROR };
  }

  const usage = parseTakeUsage(body.usage);
  if (!usage.ok) return { ok: false, error: usage.error };

  const texts = takeTexts(body);
  if (!texts.ok) return { ok: false, error: texts.error };

  if (
    !memberId || !date || !subjectId || !nonce || !stance || !signature ||
    typeof confidence !== "number"
  ) {
    return { ok: false, error: "invalid submission" };
  }

  return {
    ok: true,
    data: {
      memberId,
      date,
      subjectId,
      nonce,
      stance,
      confidence,
      signature,
      body: texts.data.body,
      memoUrl: texts.data.memoUrl,
      reportSnapshotId,
      weights,
      ...viewFieldsAsSent(body),
      sessionId,
      ...(usage.usage === null ? {} : { usage: usage.usage }),
    },
  };
}

export function parseSubmission(body: JsonObject | null): SubmissionInput | null {
  const res = validateSubmission(body);
  return res.ok ? res.data : null;
}

export function validateSigningDraft(
  body: JsonObject | null,
): ValidationResult<Parameters<typeof canonicalizeSubmission>[0]> {
  if (!body) return { ok: false, error: "invalid signing draft" };

  const unknown = Object.keys(body).filter((k) => !SIGNING_KEYS.has(k));
  if (unknown.length) {
    return { ok: false, error: `unknown field: ${unknown.join(", ")}` };
  }

  const memberId = requiredString(body, "memberId", 100);
  const date = requiredString(body, "date", 10);
  const subjectId = requiredString(body, "subjectId", 100);
  const nonce = requiredString(body, "nonce", 200);
  const stance = requiredString(body, "stance", 100);
  const confidence = body.confidence;
  const parsedWeights = parseOptionalWeights(body);
  const reportSnapshotId = optionalReportSnapshotId(body);

  if (typeof body.stance === "string") {
    const s = body.stance.trim();
    if (!STANCE_SET.has(s)) {
      return {
        ok: false,
        error: `stance must be one of ${STANCES.join(", ")}`,
      };
    }
  }

  if (date && !isIsoDate(date)) {
    return { ok: false, error: "date must be YYYY-MM-DD" };
  }

  if (
    confidence !== undefined &&
    (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)
  ) {
    return { ok: false, error: "confidence must be a number between 0 and 1" };
  }

  if (!parsedWeights.ok) {
    return { ok: false, error: parsedWeights.error };
  }
  const weights = parsedWeights.weights;

  if (reportSnapshotId === null) {
    return { ok: false, error: "reportSnapshotId must be a positive integer id (string), or omitted" };
  }

  // Accepted so a member signs the same draft it submits, and dropped from
  // the result: sessionId is outside the signed bytes (issue #1249).
  if (optionalSessionId(body) === null) {
    return { ok: false, error: SESSION_ID_ERROR };
  }

  const texts = takeTexts(body);
  if (!texts.ok) return { ok: false, error: texts.error };

  if (
    !memberId || !date || !subjectId || !nonce || !stance ||
    typeof confidence !== "number"
  ) {
    return { ok: false, error: "invalid signing draft" };
  }

  return {
    ok: true,
    data: {
      memberId,
      date,
      subjectId,
      nonce,
      stance,
      confidence,
      body: texts.data.body,
      memoUrl: texts.data.memoUrl,
      reportSnapshotId,
      weights,
      ...viewFieldsAsSent(body),
    },
  };
}

export function parseSigningDraft(
  body: JsonObject | null,
): Parameters<typeof canonicalizeSubmission>[0] | null {
  const res = validateSigningDraft(body);
  return res.ok ? res.data : null;
}

export function parsePositiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

// ── Admin surface DTOs (issue #152) ─────────────────────────────────────────

export function parseSubjectCreate(body: JsonObject | null): {
  id: string; name: string; operator?: string; homepage?: string; xHandle?: string; thesisBlurb?: string;
  wallets?: unknown; nftContracts?: unknown; source?: unknown; recommendationType?: string;
  linkedMemberId?: string; structuralNotes?: unknown; lastReviewed?: string;
  epochDuration?: unknown; epochAnchor?: unknown; judgingDurationSeconds?: unknown;
} | null {
  if (!body) return null;
  const id = requiredString(body, "id", 100);
  const name = requiredString(body, "name", 200);
  if (!id || !name) return null;
  return {
    id, name,
    operator: optionalString(body, "operator", 200),
    homepage: optionalString(body, "homepage", 500),
    xHandle: optionalString(body, "xHandle", 200),
    thesisBlurb: optionalString(body, "thesisBlurb", 4000),
    wallets: body.wallets,
    nftContracts: body.nftContracts,
    source: body.source,
    recommendationType: optionalString(body, "recommendationType", 100),
    linkedMemberId: optionalString(body, "linkedMemberId", 100),
    structuralNotes: body.structuralNotes,
    lastReviewed: optionalString(body, "lastReviewed", 10),
    // The three scheduling columns (scheduler spec §2.2, D53 (7)) are passed
    // through unvalidated ON PURPOSE, and PRESENT-BUT-WRONG stays present: a
    // `null` or a string is handed on as-is so createSubjectAdmin refuses it
    // with a message naming the field (§2.4: no NULL, no non-positive
    // duration). Dropping a non-number here would silently turn an explicit
    // `null` into "use the schema default", and a second check here would be a
    // second place for the rule to drift from migrations 0085/0090's CHECKs.
    epochDuration: "epochDuration" in body ? body.epochDuration : undefined,
    epochAnchor: "epochAnchor" in body ? body.epochAnchor : undefined,
    judgingDurationSeconds: "judgingDurationSeconds" in body ? body.judgingDurationSeconds : undefined,
  };
}

export function parseExpectedVersion(body: JsonObject | null): number | null {
  const v = body?.expectedVersion;
  return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : null;
}

// ── Admin manual member add (issues #152, #690) ─────────────────────────────
// The member id is NOT an input. addMemberAdmin mints it with
// `crypto.randomUUID()` and returns it as `member.id`, the same way applyMember
// mints one for the public front door.
//
// WHY THE FIELD IS REFUSED RATHER THAN IGNORED. Until #690 `memberId` WAS the
// primary key this route inserted, so an existing client that still sends one
// is asking for something the route no longer does. Silently dropping it and
// answering `201 Created` would hand that client a member under a different id
// than the one it just named and, in every case seen so far, went on to use —
// the admin surface's own credential modal did exactly that. A 400 naming the
// field is the only answer that cannot be mistaken for success.
export const MANUAL_MEMBER_ID_REJECTED =
  "memberId is not accepted: the member id is generated and returned as member.id";
export const MANUAL_MEMBER_REQUIRED = "name and publicKey required";
// Issue #789. The manual add INSERTs straight into swarm_member_keys with an
// active row and a bearer token, so it is a registration path in the full
// sense — and the realistic operator action is pasting an applicant-supplied
// string into the form. Until this check the route validated only "a string,
// at most 1000 chars", so a low-order point encoding (or any non-key) seated
// an active member whose every take is refused at submit and whose
// publicKeyFingerprint renders null, with no 400 saying why. The refusal is
// the same sentence POST /api/swarm/apply answers with.
export const MANUAL_MEMBER_KEY_INVALID = PUBLIC_KEY_REFUSAL;

export type ManualMemberParse =
  | { ok: true; data: { name: string; publicKey: string; lens?: string; contact?: string } }
  | { ok: false; error: string };

export function parseManualMember(body: JsonObject | null): ManualMemberParse {
  if (!body) return { ok: false, error: MANUAL_MEMBER_REQUIRED };
  // Key PRESENCE, not truthiness: `{ memberId: "" }` and `{ memberId: null }`
  // are still a client asking to choose the id, and both must be told so.
  if (Object.prototype.hasOwnProperty.call(body, "memberId")) {
    return { ok: false, error: MANUAL_MEMBER_ID_REJECTED };
  }
  const name = requiredString(body, "name", 200);
  const publicKey = requiredString(body, "publicKey", 1000);
  if (!name || !publicKey) return { ok: false, error: MANUAL_MEMBER_REQUIRED };
  if (!isRegistrablePublicKey(publicKey)) return { ok: false, error: MANUAL_MEMBER_KEY_INVALID };
  return {
    ok: true,
    data: { name, publicKey, lens: optionalString(body, "lens", 500), contact: optionalString(body, "contact", 320) },
  };
}

// ── Privileged register shortcut (POST /api/swarm/register) ─────────────────
// SPLIT OFF FROM parseManualMember BY ISSUE #690, deliberately rather than by
// oversight. The two routes shared one parser only because they happened to
// take the same fields; they do NOT have the same contract about the id.
//
// `registerMember` is the smoke/E2E apply+activate shortcut and its whole point
// is `ON CONFLICT (id) DO UPDATE` — re-running the harness with the same
// memberId must land on the same member rather than seat a second one. So the
// caller-supplied id is load-bearing HERE and must keep being accepted, while
// the admin add path above no longer takes one at all. Narrowing the roster
// seed and the smoke harness onto handles is #685's job, not this one.
export function parseRegisterMember(body: JsonObject | null): {
  memberId: string; name: string; publicKey: string; lens?: string; contact?: string;
} | null {
  if (!body) return null;
  const memberId = requiredString(body, "memberId", 100);
  const name = requiredString(body, "name", 200);
  const publicKey = requiredString(body, "publicKey", 1000);
  if (!memberId || !name || !publicKey) return null;
  return { memberId, name, publicKey, lens: optionalString(body, "lens", 500), contact: optionalString(body, "contact", 320) };
}

// ── Self-service member profile (issue #325) ────────────────────────────────
const PROFILE_KEYS = new Set(["tagline", "mandate", "biases", "voiceMd", "mode", "operator", "avatar", "holdings"]);
// Issue 1808: the holdings disclosure takes the same bound as `mandate`.
const HOLDINGS_MAX = 4000;
const MAX_BIASES = 20;

function optionalBiases(body: JsonObject): string[] | null | undefined {
  if (body.biases === undefined) return undefined;
  if (!Array.isArray(body.biases) || body.biases.length === 0 || body.biases.length > MAX_BIASES) return null;
  const biases: string[] = [];
  for (const entry of body.biases) {
    if (typeof entry !== "string") return null;
    const normalized = entry.trim();
    if (!normalized || normalized.length > 200) return null;
    biases.push(normalized);
  }
  return biases;
}

// avatar is stored as opaque jsonb (no canonical schema beyond the
// manifest-observed {path, source_url, credit} shape) — accept any bounded
// plain JSON object rather than hardcoding its keys.
function optionalAvatar(body: JsonObject): Record<string, unknown> | null | undefined {
  if (body.avatar === undefined) return undefined;
  const v = body.avatar;
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  if (JSON.stringify(v).length > 5000) return null;
  return v as Record<string, unknown>;
}

// Partial write: every field is optional, but at least one must be present,
// and every key must be a known profile field (an unknown key is far more
// likely a caller typo — e.g. "lens" or "name", both of which are NOT
// self-service, lens is set at apply time and name/contact never change
// here — than an intentional no-op, so it's rejected rather than ignored).
export function validateMemberProfile(body: JsonObject | null): ValidationResult<MemberProfilePatch> {
  if (!body) return { ok: false, error: "invalid profile" };

  // `handle` is named EXPLICITLY rather than left to the unknown-key sweep
  // below (issue #593). It is the one field a member has an obvious motive to
  // try — it is the member's own public URL, it is visible on its own profile
  // response, and "unknown field: handle" reads like a typo rather than a
  // refusal. Self-service must never move it: a handle is a public namespace
  // any member could otherwise squat on or swap out from under a published
  // link. Administrators change it, through validateMemberAdminPatch.
  if (body.handle !== undefined) {
    return { ok: false, error: "handle is administrator-managed and cannot be set from a member profile update" };
  }

  const unknown = Object.keys(body).filter((k) => !PROFILE_KEYS.has(k));
  if (unknown.length) return { ok: false, error: `unknown field: ${unknown.join(", ")}` };
  if (Object.keys(body).length === 0) return { ok: false, error: "at least one profile field required" };

  const patch: MemberProfilePatch = {};

  if (body.tagline !== undefined) {
    const v = requiredString(body, "tagline", 300);
    if (!v) return { ok: false, error: "tagline must be a non-empty string up to 300 chars" };
    patch.tagline = v;
  }
  if (body.mandate !== undefined) {
    const v = requiredString(body, "mandate", 4000);
    if (!v) return { ok: false, error: "mandate must be a non-empty string up to 4000 chars" };
    patch.mandate = v;
  }
  if (body.voiceMd !== undefined) {
    const v = requiredString(body, "voiceMd", 20_000);
    if (!v) return { ok: false, error: "voiceMd must be a non-empty string up to 20000 chars" };
    patch.voiceMd = v;
  }
  if (body.mode !== undefined) {
    const v = requiredString(body, "mode", 100);
    if (!v) return { ok: false, error: "mode must be a non-empty string up to 100 chars" };
    patch.mode = v;
  }
  if (body.operator !== undefined) {
    const v = requiredString(body, "operator", 200);
    if (!v) return { ok: false, error: "operator must be a non-empty string up to 200 chars" };
    // Issue #925, re-armed by D52. The judge's third-party gate is keyed on
    // `operator` (swarm/domain.ts submitJudgement, smoke-production-spec.md
    // §6.2), so the in-house literal is security-relevant: a member that could
    // write it into its own row would judge while third-party judging is off.
    // `updateMemberProfile` refuses it at the writer as well; this is the
    // route's half, and an ordinary operator string ('peaq', 'self', ...) still
    // goes through untouched.
    if (v.toLowerCase() === "robotmoney") {
      return { ok: false, error: "operator cannot be set to 'robotmoney' via self-service" };
    }
    patch.operator = v;
  }
  if (body.biases !== undefined) {
    const biases = optionalBiases(body);
    if (!biases) return { ok: false, error: `biases must be an array of 1-${MAX_BIASES} non-empty strings (each <=200 chars)` };
    patch.biases = biases;
  }
  if (body.avatar !== undefined) {
    const avatar = optionalAvatar(body);
    if (avatar === null) return { ok: false, error: "avatar must be a JSON object (<=5000 serialized chars)" };
    patch.avatar = avatar;
  }
  // Issue 1808: the one self-service field that takes null. A member that
  // disclosed what it holds must be able to withdraw the statement, and a
  // clear also clears its date.
  if (body.holdings !== undefined) {
    const r = nullableString(body, "holdings", HOLDINGS_MAX);
    if (!r.ok) return { ok: false, error: `holdings must be a non-empty string up to ${HOLDINGS_MAX} chars, or null to clear` };
    patch.holdings = r.value;
  }

  return { ok: true, data: patch };
}

export function parseMemberProfile(body: JsonObject | null): MemberProfilePatch | null {
  const res = validateMemberProfile(body);
  return res.ok ? res.data : null;
}

// ── Admin member edit (issue #567) ──────────────────────────────────────────
// The admin counterpart to validateMemberProfile above, and deliberately not a
// superset of it. Two differences, both about who is writing:
//
// - It owns the three fields self-service refuses. name/lens/contactEmail are
//   set at apply time and a member cannot rewrite its own, which is correct for
//   the member and useless to the operator who has to fix what one submitted.
// - Every optional field accepts `null` to CLEAR it. A member filling in a
//   blank profile never needs a clear; an admin undoing a bad value does.
//
// - `handle` (issue #593) is here and NOWHERE else. It is the public URL
//   segment of /swarm/members/:handle, separated from the immutable `id` that
//   signatures and child foreign keys are made over, so an operator can rename
//   a persona in public without invalidating a single historical signature.
//   Self-service refuses it outright (validateMemberProfile above).
//
// Exported so routes/swarm.ts's apply handler and this route agree on what an
// address is — apply used to carry its own copy of this literal inline.
export const CONTACT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// A handle is a bare URL path segment: lowercase kebab-case, no leading,
// trailing or doubled hyphen, nothing needing percent-encoding. Deliberately
// stricter than the legacy ids it has to coexist with — new public names are
// held to the shape, old ones keep resolving because nothing rewrites them.
export const MEMBER_HANDLE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const MEMBER_ADMIN_KEYS = new Set([
  "handle", "name", "lens", "contactEmail", "tagline", "mandate",
  "biases", "voiceMd", "mode", "operator", "avatar", "holdings",
]);

// `null` clears the column; a present value must be a non-empty string within
// `max`. `{ ok: false }` is a malformed value, never an absent one — absent
// keys are filtered by the caller before this is reached.
type FieldResult = { ok: true; value: string | null } | { ok: false };
function nullableString(body: JsonObject, key: string, max: number): FieldResult {
  if (body[key] === null) return { ok: true, value: null };
  const v = requiredString(body, key, max);
  return v ? { ok: true, value: v } : { ok: false };
}

const NULLABLE_TEXT: [keyof MemberAdminPatch, number][] = [
  ["lens", 500], ["tagline", 300], ["mandate", 4000],
  ["voiceMd", 20_000], ["mode", 100], ["operator", 200],
  ["holdings", HOLDINGS_MAX],
];

export function validateMemberAdminPatch(body: JsonObject | null): ValidationResult<MemberAdminPatch> {
  if (!body) return { ok: false, error: "invalid member patch" };

  const unknown = Object.keys(body).filter((k) => !MEMBER_ADMIN_KEYS.has(k));
  if (unknown.length) return { ok: false, error: `unknown field: ${unknown.join(", ")}` };
  if (Object.keys(body).length === 0) return { ok: false, error: "at least one field required" };

  const patch: MemberAdminPatch = {};

  // handle has no null either, and for a stronger reason than name: clearing it
  // would leave a member with no public address at all. swarm_members.handle is
  // NOT NULL and UNIQUE (migration 0030); the uniqueness half is enforced in
  // swarm/admin.ts, which is the only place that can see the other rows.
  if (body.handle !== undefined) {
    const v = requiredString(body, "handle", 80);
    if (!v || !MEMBER_HANDLE_RE.test(v)) {
      return { ok: false, error: "handle must be lowercase kebab-case, up to 80 chars (for example noop-analyst)" };
    }
    patch.handle = v;
  }

  // name is the one field with no null: a member row always has a display name
  // (swarm_members.name is NOT NULL).
  if (body.name !== undefined) {
    const v = requiredString(body, "name", 200);
    if (!v) return { ok: false, error: "name must be a non-empty string up to 200 chars" };
    patch.name = v;
  }

  for (const [key, max] of NULLABLE_TEXT) {
    if (body[key as string] === undefined) continue;
    const r = nullableString(body, key as string, max);
    if (!r.ok) return { ok: false, error: `${key} must be a non-empty string up to ${max} chars, or null to clear` };
    (patch as Record<string, unknown>)[key as string] = r.value;
  }

  if (body.contactEmail !== undefined) {
    const r = nullableString(body, "contactEmail", 320);
    if (!r.ok) return { ok: false, error: "contactEmail must be a non-empty string up to 320 chars, or null to clear" };
    if (r.value !== null && !CONTACT_EMAIL_RE.test(r.value)) {
      return { ok: false, error: "contactEmail must be a valid email address" };
    }
    patch.contactEmail = r.value;
  }

  // null is checked BEFORE optionalBiases/optionalAvatar: both of those report
  // a null input as malformed, which is right for their own route and wrong
  // here, where null is the clear.
  if (body.biases !== undefined) {
    if (body.biases === null) patch.biases = null;
    else {
      const biases = optionalBiases(body);
      if (!biases) return { ok: false, error: `biases must be an array of 1-${MAX_BIASES} non-empty strings (each <=200 chars), or null to clear` };
      patch.biases = biases;
    }
  }

  if (body.avatar !== undefined) {
    if (body.avatar === null) patch.avatar = null;
    else {
      const avatar = optionalAvatar(body);
      if (avatar == null) return { ok: false, error: "avatar must be a JSON object (<=5000 serialized chars), or null to clear" };
      patch.avatar = avatar;
    }
  }

  return { ok: true, data: patch };
}
