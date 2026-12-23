// The Project Fusion consensus receipt: assemble it, publish it once, and
// re-verify it on every read (issue #754).
//
// WHAT THIS FILE OWNS, AND WHAT IT DELIBERATELY DOES NOT.
//
// It owns the ASSEMBLY — turning one judged session into the exact payload
// schema 1.0 describes — plus its persistence and its read-time verification.
// It owns NO rule about what the bytes look like. Every canonicalization,
// validation and arithmetic rule is imported from
// `@robotmoney/contract/consensus-receipt`, which is shipped contract code
// precisely so the assembler and a cross-repo verifier cannot hold two copies
// of the same rule. A second canonicalizer in this file is the exact failure
// that module was promoted out of a test file to prevent.
//
// THE ORDER IS NORMATIVE: validate, recompute, then canonicalize.
// `canonicalizeReceipt()` THROWS on an undefined required field rather than
// emitting bytes with the key missing (a plain `JSON.stringify` would drop it
// silently), so canonicalizing first would produce a digest over a payload that
// would have failed validation. See
// consensus-receipt.canonicalization.json#assembler_obligations.
//
// EVERY REFUSAL IS OPERATOR-VISIBLE. `ConsensusReceiptRefusal` carries a stable
// `reason` code and a human sentence, and the admin route returns both. The
// alternative — quietly omitting a field the payload could not carry — publishes
// a signed artifact that contradicts what `GET /api/swarm/sessions/:id` serves
// for the same session, which is the one outcome this whole phase exists to
// make impossible.
import {
  RECEIPT_CANONICAL_BUCKET_ORDER,
  CONSENSUS_RULE_WEIGHTED,
  RECEIPT_SCHEMA_VERSION,
  RECEIPT_SCHEMA_VERSION_1_1,
  RECEIPT_STANCE_KEYS,
  bucketSharesToBps,
  canonicalizeReceipt,
  canonicalizeSubmission,
  compareCodePoints,
  participationBps,
  receiptSemanticErrors,
  validateReceipt,
} from "@robotmoney/contract";
// The published spec and schema, reached THROUGH THE PACKAGE rather than by a
// relative path into contract/src/__fixtures__. Vendoring either one is what
// #776 removed the possibility of: the assembler must break when the pin moves,
// not silently keep reproducing an older document's bytes.
import spec from "@robotmoney/contract/fixtures/consensus-receipt.canonicalization.json" with { type: "json" };
import publishedSchema from "@robotmoney/contract/fixtures/consensus-receipt.schema.json" with { type: "json" };
import publishedSchema11 from "@robotmoney/contract/fixtures/consensus-receipt.schema-1.1.json" with { type: "json" };

// The published schema 1.0 enumerates the pre-Hard-Assets bucket list. A receipt for
// a session on or after the framework asOf carries `hard_assets`, so the one enum is
// widened here, in memory, and the published fixture file stays byte-for-byte what
// past receipts verified against (issue 1496).
const schema = JSON.parse(
  JSON.stringify(publishedSchema).replace(
    '["agent_tokens","conservative_defi_yield","protocol_tokens","real_world_assets"]',
    '["agent_tokens","conservative_defi_yield","hard_assets","protocol_tokens","real_world_assets"]',
  ),
) as typeof publishedSchema;
if (JSON.stringify(schema) === JSON.stringify(publishedSchema)) {
  throw new Error("consensus-receipt: the published schema's bucket enum was not found, so hard_assets cannot be admitted");
}
// Schema 1.1 (issue 1839, D104), widened the same way.
const schema11 = JSON.parse(
  JSON.stringify(publishedSchema11).replace(
    '["agent_tokens","conservative_defi_yield","protocol_tokens","real_world_assets"]',
    '["agent_tokens","conservative_defi_yield","hard_assets","protocol_tokens","real_world_assets"]',
  ),
) as typeof publishedSchema11;
if (JSON.stringify(schema11) === JSON.stringify(publishedSchema11)) {
  throw new Error("consensus-receipt: the 1.1 schema's bucket enum was not found, so hard_assets cannot be admitted");
}
// The rules for a receipt's own version: 1.1 differs from the published 1.0
// document only in its version (the separator, newline and orders are 1.0's).
const schemaFor = (version: unknown) => (version === RECEIPT_SCHEMA_VERSION_1_1 ? schema11 : schema);
const specFor = (version: unknown) => (version === RECEIPT_SCHEMA_VERSION_1_1 ? { ...spec, schema_version: RECEIPT_SCHEMA_VERSION_1_1 } : spec);

// THE RECEIPT STATEMENTS ARE REGISTERED (smoke-production-spec.md §7.1), all on
// the api's `rm_app` credential. Publishing is reached from the admin route,
// serving from the public receipts route.
const PUBLISH_CALLERS = ["src/api/routes/swarm-admin"];
const SESSION_ID_PROBE = "00000000-0000-0000-0000-000000000000";

const readMemberKeys = registerQuery({
  role: "rm_app",
  object: "swarm_member_keys",
  privileges: ["SELECT"],
  site: "src/swarm/consensus-receipt:resolveSigningKey",
  purpose: "Read a member's registered public keys, active first, to find the one that verifies a take's signature.",
  callers: PUBLISH_CALLERS,
  probe: {
    statement: "SELECT public_key FROM swarm_member_keys WHERE member_id = $1 ORDER BY active DESC, created_at DESC",
    params: ["probe"],
  },
});

const countJudgements = registerQuery({
  role: "rm_app",
  object: "swarm_session_judgements",
  privileges: ["SELECT"],
  site: "src/swarm/consensus-receipt:loadAssemblyInput.judgementCount",
  purpose: "Count the judgements on file for a session, so an unjudged session is refused by name.",
  callers: PUBLISH_CALLERS,
  probe: {
    statement: "SELECT count(*)::int AS n FROM swarm_session_judgements WHERE session_id = $1",
    params: [SESSION_ID_PROBE],
  },
});

const readAuthoredJudgement = registerQuery({
  role: "rm_app",
  object: "swarm_session_judgements",
  privileges: ["SELECT"],
  site: "src/swarm/consensus-receipt:loadAssemblyInput.authored",
  purpose: "Read the source of the enforce judgement a session adopted, so template prose is refused.",
  callers: PUBLISH_CALLERS,
  probe: {
    statement:
      "SELECT id, source, fallback_reason FROM swarm_session_judgements WHERE session_id = $1 AND mode = 'enforce' " +
      "AND prompt_hash = $2 AND inputs_digest = $3 ORDER BY id DESC",
    params: [SESSION_ID_PROBE, "probe", "probe"],
  },
});

const readAdoptedCandidates = registerQuery({
  role: "rm_app",
  object: "swarm_session_judgements",
  privileges: ["SELECT"],
  site: "src/swarm/consensus-receipt:loadAssemblyInput.candidates",
  purpose: "Read the enforce judgements formed over the adopted prompt and inputs, for the receipt's judge block.",
  callers: PUBLISH_CALLERS,
  probe: {
    statement:
      "SELECT id, mode, source, prompt_hash, inputs_digest, digest_scheme, opinion FROM swarm_session_judgements " +
      "WHERE session_id = $1 AND mode = 'enforce' AND prompt_hash = $2 AND inputs_digest = $3 ORDER BY id DESC",
    params: [SESSION_ID_PROBE, "probe", "probe"],
  },
});

const readForeignNonces = registerQuery({
  role: "rm_app",
  object: "swarm_recommendations",
  privileges: ["SELECT"],
  site: "src/swarm/consensus-receipt:loadAssemblyInput.foreignNonces",
  purpose: "Find a take whose (member, nonce) is already filed against a different session, so a replay is refused.",
  callers: PUBLISH_CALLERS,
  probe: {
    statement:
      "SELECT r.member_id, r.nonce FROM swarm_recommendations r " +
      "JOIN jsonb_to_recordset($1::jsonb) AS p(member_id text, nonce text) ON r.member_id = p.member_id AND r.nonce = p.nonce " +
      "WHERE r.session_id <> $2 LIMIT 1",
    params: ["[]", SESSION_ID_PROBE],
  },
});

const insertReceipt = registerQuery({
  role: "rm_app",
  object: "swarm_consensus_receipts",
  // SELECT as well: ON CONFLICT (session_id) reads the arbiter column.
  privileges: ["INSERT", "SELECT"],
  site: "src/swarm/consensus-receipt:publishConsensusReceipt",
  purpose: "File the signed consensus receipt of a published session once, keeping the first on a repeat.",
  callers: PUBLISH_CALLERS,
  probe: {
    statement:
      "INSERT INTO swarm_consensus_receipts (session_id, subject_id, schema_version, judgement_id, session_version, receipt, canonical_bytes) " +
      "SELECT $1, $2, $3, $4, $5, $6, $7 WHERE false ON CONFLICT (session_id) DO NOTHING RETURNING session_id",
    params: [SESSION_ID_PROBE, "probe", "1.0", 1, 1, "{}", "probe"],
  },
});

const readReceipt = registerQuery({
  role: "rm_app",
  object: "swarm_consensus_receipts",
  privileges: ["SELECT"],
  site: "src/swarm/consensus-receipt:readStoredReceipt",
  purpose: "Read the stored receipt of a session, the bytes the public route serves and the publish path re-checks.",
  callers: [...PUBLISH_CALLERS, "src/api/routes/swarm/receipts"],
  probe: {
    statement:
      "SELECT session_id, subject_id, schema_version, receipt, canonical_bytes, published_at FROM swarm_consensus_receipts WHERE session_id = $1",
    params: [SESSION_ID_PROBE],
  },
});
import { sql } from "../db/client.ts";
import { on, registerQuery } from "../db/registry.ts";
import { verifyDetachedSignature } from "../lib/signing.ts";
import { bucketOrderForSession, frameworkAsOf, judgeInputFromFrozen, loadFrozenTakeSet, normalizedTakeWeights, takeRevision } from "./domain.ts";
import { concernText, DIGEST_SCHEME, inputsDigest, type JudgeOpinion } from "./judge.ts";

/** One contributing analyst, as the assembler needs them. */
export interface ConsensusReceiptAnalystInput {
  member_id: string;
  /** The signed submission payload, exactly as `swarm_recommendations.payload` stores it. */
  payload: Record<string, unknown>;
  signature: string;
  /**
   * The key that ACTUALLY SIGNED this take — not the member's current roster
   * key. See resolveSigningKey() below on why the difference is the whole of
   * scope item 3.6.
   */
  public_key: string;
  /** The take row's `nonce` column, cross-checked against the signed payload's. */
  nonce: string;
  /**
   * The take row's `revision`. Takes are amendable (migration 0028), so
   * "member X's take" is not a unique object; the receipt states WHICH
   * revision it carries, inside the signed bytes.
   */
  revision: number;
}

/**
 * Everything the pure assembler reads. No database handle, no clock, no
 * ambient configuration: given this object the bytes are a pure function of it,
 * which is what makes the committed conformance vector reproducible by anyone
 * (including robotmoney-core) rather than only by this process.
 */
export interface ConsensusReceiptAssemblyInput {
  session_id: string;
  subject_id: string;
  /** Any ISO instant; normalized to the one permitted serialization here. */
  created_at: string;
  /** Bare lowercase sha256 hex from judge.ts, or already 0x-prefixed. */
  prompt_hash: string;
  inputs_digest: string;
  source: "model" | "fallback";
  /**
   * `swarm_session_judgements.mode` — the mode the opinion was FORMED under,
   * carried into the signed bytes. Only `enforce` is publishable, and
   * `loadAssemblyInput` refuses anything the session did not adopt; the type
   * admits `shadow` so the refusal is expressible rather than unrepresentable.
   */
  judge_mode: "shadow" | "enforce";
  opinion: JudgeOpinion;
  /** Size of the session's frozen roster — quorum.active. */
  active_members: number;
  /** The SPARSE stance rollup as aggregateSession() wrote it. Zero-filled here. */
  stances: Record<string, number>;
  /** `swarm_recommendation.weights` — the vector meanTakeWeights() authored, or absent. */
  weights?: { bucket: string; weight: number }[] | null;
  /**
   * The session's canonical bucket list (`bucketOrderForAsOf` over the session's
   * asOf). Absent means the published pre-Hard-Assets list, so every earlier
   * caller keeps its bytes.
   */
  bucket_order?: readonly string[];
  analysts: ConsensusReceiptAnalystInput[];
  /**
   * The session's frozen weighted result (issue 1839, D104). Present, the
   * receipt is schema 1.1 and carries the rule, the plain mean and every
   * judge's scores, reputations, take weights and portfolio; `weights` is then
   * the published result. Absent (a session published before it), 1.0.
   */
  scoring?: {
    rule: string;
    no_portfolio: boolean;
    plain_mean: { bucket: string; weight: number }[] | null;
    judges: {
      judgement_id: number;
      member_id: string;
      scored: boolean;
      takes: { member_id: string; confidence_e8: number; reputation_before_e8: number; take_weight_e8: number }[];
      portfolio: { bucket: string; weight: number }[] | null;
    }[];
  } | null;
}

export interface AssembledConsensusReceipt {
  receipt: Record<string, unknown>;
  canonicalBytes: string;
}

export type ConsensusReceiptRefusalReason =
  | "no_session"
  | "session_not_published"
  | "session_not_reaggregated"
  | "not_judged"
  // Finalize decided `no_consensus` (system-scheduler-spec.md §4.4): judging was
  // requested and no eligible consensus was recorded by the deadline. Such a
  // session "is published in that state with no consensus certificate".
  | "no_consensus"
  // The session was HELD (issue 1805): fewer final takes than its minimum, so
  // it published no swarm average and no receipt is owed for it.
  | "session_held"
  | "judgement_not_adopted"
  // The adopted judgement exists and the session took it, but no MODEL wrote
  // it — `source='fallback'`, i.e. the retired template fallback's prose. A receipt is a
  // claim about authorship, so this is a refusal and not a warning.
  | "judgement_not_authored"
  | "judgement_stale"
  | "no_takes"
  | "created_at_unparseable"
  | "digest_malformed"
  | "signing_key_unresolved"
  | "take_not_bound_to_session"
  | "nonce_replayed"
  | "weights_malformed"
  | "weights_not_canonical_four"
  | "weights_not_a_share_vector"
  // A `bucket_weights` session that produced NO vector at all. Distinct from
  // the three above, which are all "a vector exists and is wrong": this one is
  // "the allocation the session was convened to produce is absent", and it is
  // the only weights reason reachable when every layer below behaved correctly.
  | "weights_absent_for_bucket_weights_subject"
  // A `bucket_weights` session whose published allocation was authored by only
  // SOME of the takes the receipt claims. Distinct from the reason above, which
  // is "no take carried a vector": this one is "the vector exists, and the
  // receipt's own take_count overstates who voted on it".
  | "weights_not_authored_by_every_take"
  | "schema_invalid"
  | "semantics_invalid"
  | "canonicalization_failed";

/**
 * A refusal to assemble. NEVER a silently incomplete receipt — see the file
 * header, and weights_cardinality in the published spec.
 */
export class ConsensusReceiptRefusal extends Error {
  readonly reason: ConsensusReceiptRefusalReason;
  readonly details: string[];
  constructor(reason: ConsensusReceiptRefusalReason, message: string, details: string[] = []) {
    super(message);
    this.name = "ConsensusReceiptRefusal";
    this.reason = reason;
    this.details = details;
  }
}

/**
 * The one permitted `created_at` serialization: seconds-precision UTC with a
 * literal trailing Z. TRUNCATED, never rounded — rounding would move a receipt
 * up to half a second away from the instant it was published, and the driver
 * path (pg timestamptz -> JS Date -> toISOString()) emits milliseconds, so
 * passing the obvious string through is a hard validation failure.
 */
function secondsUtc(value: string | Date): string {
  const at = value instanceof Date ? value : new Date(value);
  const ms = at.getTime();
  if (!Number.isFinite(ms)) {
    throw new ConsensusReceiptRefusal("created_at_unparseable", `created_at "${String(value)}" is not a parseable instant`);
  }
  return `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}Z`;
}

/**
 * `judge.ts` emits `promptHash`/`inputsDigest` as BARE lowercase sha256 hex;
 * schema 1.0's pattern is `^0x[0-9a-f]{64}$`. The prefix is the assembler's
 * job, and forgetting it is a hard validation failure rather than silent
 * corruption. Uppercase hex denotes the same digest and different bytes, so
 * exactly one spelling is admitted: lowercase here, before validation.
 */
function hash32(value: string, field: string): string {
  const bare = String(value ?? "").trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(bare)) {
    throw new ConsensusReceiptRefusal("digest_malformed", `${field} is not a 32-byte sha256 hex digest: "${value}"`);
  }
  return `0x${bare}`;
}

/**
 * bps conversion — THE SHAPE CHECKS AND THE NAMED REFUSALS ONLY. The rule
 * itself is `bucketSharesToBps()` in the contract, the single implementation of
 * consensus-receipt.canonicalization.json#bps_conversion (LARGEST REMAINDER,
 * Hare quota, ties broken by canonical bucket order). This function's job is to
 * get `swarm_recommendation.weights` — untyped jsonb — into the shape that rule
 * accepts, and to turn every way it can fail into an operator-visible reason.
 *
 * THIS AUTHORS NO WEIGHT, AND IT REPAIRS NOTHING EITHER. The input is the
 * vector `meanTakeWeights()` already derived and `swarm_recommendation.weights`
 * already published; this is a change of REPRESENTATION (a float in 0..1 to an
 * integer in 0..10000) forced by the rule that every number in the canonical
 * bytes is a bare integer, because `1250.0` and `1.25e3` are different bytes
 * for the same receipt. Nothing here re-averages, re-normalizes or re-orders
 * anything.
 *
 * IN PARTICULAR THE VECTOR IS PASSED THROUGH UNCHANGED, NEGATIVE DUST
 * INCLUDED. `meanTakeWeights()` settles its positionally last entry —
 * `real_world_assets` — to `round(1 - prefixTotal, 8)`, which lands on exactly
 * `-1e-8`, or on negative zero, in about one in eight zero-RWA sessions.
 * `bucketSharesToBps` floors that to positive zero itself, as the published
 * `bps_conversion.negative_dust_clamp` states. A clamp, a `Math.abs()`, a
 * re-normalization or a filter HERE would move the repair off the one
 * implementation both repos read and into a producer-local rule the verifier
 * does not know about.
 */
function toBps(
  weights: { bucket: string; weight: number }[],
  canonical: readonly string[],
): { bucket: string; weight_bps: number }[] {
  // SHAPE FIRST, AND IT IS A NAMED REFUSAL. `swarm_recommendation.weights` is
  // jsonb: nothing in the database constrains it to an array of
  // {bucket, weight}, and a hand-written or half-migrated row carrying an
  // object (or a string, or a number) used to reach `.map()` here and escape as
  // a TypeError — a 500 with no reason code, which the file header's "every
  // refusal is operator-visible" rule forbids.
  if (!Array.isArray(weights)) {
    throw new ConsensusReceiptRefusal(
      "weights_malformed",
      `the session's weights are ${weights === null ? "null" : typeof weights}, not an array of {bucket, weight} — the receipt is refused rather than failing with an unnamed error`,
    );
  }
  const malformed = weights.filter(
    (w) => w === null || typeof w !== "object" || Array.isArray(w) ||
      typeof (w as { bucket?: unknown }).bucket !== "string" ||
      typeof (w as { weight?: unknown }).weight !== "number" ||
      !Number.isFinite((w as { weight: number }).weight),
  );
  if (malformed.length > 0) {
    throw new ConsensusReceiptRefusal(
      "weights_malformed",
      "the session's weight vector has an entry that is not {bucket: string, weight: finite number}",
      malformed.slice(0, 4).map((w) => `bad entry ${JSON.stringify(w)}`),
    );
  }
  const byBucket = new Map(weights.map((w) => [String(w.bucket), Number(w.weight)]));
  const missing = canonical.filter((bucket) => !byBucket.has(bucket));
  const extra = [...byBucket.keys()].filter((bucket) => !canonical.includes(bucket));
  if (missing.length > 0 || extra.length > 0) {
    // REFUSE, NEVER SILENTLY OMIT. `optionalWeights()` (api/validation.ts)
    // accepts any bucket string with no enum and no count, and
    // `meanTakeWeights()` unions whatever appears across the takes — so a
    // session where every member submitted a three-bucket vector produces a
    // valid, PUBLICLY SERVED `swarm_recommendation.weights` this schema cannot
    // carry. Omitting `weights` here would publish a signed artifact saying the
    // session produced no allocation while GET /api/swarm/sessions/:id serves a
    // concrete one for the same session.
    throw new ConsensusReceiptRefusal(
      "weights_not_canonical_four",
      "the session's weight vector is not the four canonical buckets, so schema 1.0 cannot carry it; " +
        "the receipt is refused rather than published without the allocation the session's public API already serves",
      [
        ...missing.map((bucket) => `missing bucket "${bucket}"`),
        ...extra.map((bucket) => `unsupported bucket "${bucket}"`),
      ],
    );
  }
  // THE RULE ITSELF IS IMPORTED, not restated. `bucketSharesToBps` is the one
  // implementation of consensus-receipt.canonicalization.json#bps_conversion —
  // LARGEST REMAINDER since #798/#801 — shared with the verifier's weights
  // recomputation in `receiptSemanticErrors`, so the two can never disagree
  // about the vector.
  //
  // THERE IS NO LONGER A RANGE CHECK ON THE OUTPUT, and adding one back would
  // be dead code. Largest remainder floors every bucket and then hands out at
  // most one leftover bp per bucket, so every entry is an integer in 0..10000
  // and the vector sums to exactly BPS_DENOMINATOR BY CONSTRUCTION, whatever
  // the last canonical bucket holds. The refusal that used to sit here
  // (`weights_bps_out_of_range`, "the final bucket fell outside 0..10000")
  // could not fire under this rule at all, and a public refusal enum must not
  // carry an unreachable member.
  //
  // WHAT DID NOT GO AWAY IS THE OBLIGATION TO NAME THE FAILURE. The refusal
  // MOVED rather than vanished: `bucketSharesToBps` now rejects an input that
  // is not a share vector — a share above 1, a share more negative than the
  // -1e-6 producer-dust clamp, or a total more than 1e-6 from 1 — by raising
  // `ReceiptCanonicalizationError`. Letting that escape would be an unnamed
  // 500, exactly what this file's header forbids, so it is caught here and
  // re-raised as an operator-visible reason. Range-checking the OUTPUT was
  // always a proxy for "was the INPUT a share vector"; this checks the thing
  // itself, and does it where the answer is actually known.
  try {
    return bucketSharesToBps(byBucket as Map<string, number>, canonical as string[]);
  } catch (e) {
    throw new ConsensusReceiptRefusal(
      "weights_not_a_share_vector",
      `the session's weight vector is not a share vector, so it has no basis-point representation: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/**
 * Is this value a vector over EXACTLY the four canonical buckets?
 *
 * Used for both halves of gate 5b — the rollup's published vector and each
 * take's own — so "the allocation is canonical" and "this analyst authored the
 * canonical allocation" are the same question asked twice, never two spellings
 * of it that can drift apart.
 */
function isCanonicalFourVector(value: unknown, order: readonly string[]): boolean {
  if (!Array.isArray(value)) return false;
  const buckets = new Set<string>();
  for (const entry of value) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
    const bucket = (entry as { bucket?: unknown }).bucket;
    const weight = (entry as { weight?: unknown }).weight;
    if (typeof bucket !== "string" || typeof weight !== "number" || !Number.isFinite(weight)) return false;
    buckets.add(bucket);
  }
  return buckets.size === order.length &&
    order.every((bucket) => buckets.has(bucket));
}

/**
 * Assemble one receipt. PURE — same input, same bytes, forever. That is what
 * makes the committed conformance vector
 * (contract/src/__fixtures__/consensus-receipt.assembler-input.json ->
 * consensus-receipt.valid.canonical.txt) reproducible rather than merely
 * asserted, and it is what robotmoney-core#1280 verifies against.
 */
export function assembleConsensusReceipt(input: ConsensusReceiptAssemblyInput): AssembledConsensusReceipt {
  if (input.analysts.length === 0) {
    // `analyst_signatures` has minItems 1: a session nobody submitted to cannot
    // produce a receipt at all.
    throw new ConsensusReceiptRefusal("no_takes", "the session has no submitted takes, so there is nothing to sign over");
  }

  // ── 3.1 REPLAY AND BINDING, BEFORE ANYTHING IS SHAPED ────────────────────
  // Each analyst's SIGNED payload must bind to this session's subject and to
  // its own take row, and no nonce may appear twice. A nonce is a member's
  // one-time marker for one take; carrying the same signed take into a second
  // receipt would let one signature stand for participation in a session its
  // author never saw.
  const seenNonce = new Set<string>();
  for (const analyst of input.analysts) {
    const payload = analyst.payload ?? {};
    const nonce = String((payload as { nonce?: unknown }).nonce ?? "");
    if ((payload as { memberId?: unknown }).memberId !== analyst.member_id) {
      throw new ConsensusReceiptRefusal(
        "take_not_bound_to_session",
        `take attributed to "${analyst.member_id}" was signed as "${String((payload as { memberId?: unknown }).memberId)}"`,
      );
    }
    if ((payload as { subjectId?: unknown }).subjectId !== input.subject_id) {
      throw new ConsensusReceiptRefusal(
        "take_not_bound_to_session",
        `take from "${analyst.member_id}" was signed over subject "${String((payload as { subjectId?: unknown }).subjectId)}", not "${input.subject_id}"`,
      );
    }
    if (nonce === "" || nonce !== analyst.nonce) {
      throw new ConsensusReceiptRefusal(
        "nonce_replayed",
        `take from "${analyst.member_id}" carries nonce "${analyst.nonce}" but was signed over "${nonce}"`,
      );
    }
    if (seenNonce.has(nonce)) {
      throw new ConsensusReceiptRefusal("nonce_replayed", `nonce "${nonce}" appears twice in one receipt`);
    }
    seenNonce.add(nonce);
  }

  const submitted = input.analysts.length;
  const active = input.active_members;

  const receipt: Record<string, unknown> = {
    schema_version: input.scoring ? RECEIPT_SCHEMA_VERSION_1_1 : RECEIPT_SCHEMA_VERSION,
    // Lowercased before validation: a UUID's uppercase form is the same
    // identifier and different canonical bytes.
    session_id: String(input.session_id).toLowerCase(),
    subject_id: String(input.subject_id),
    created_at: secondsUtc(input.created_at),
    prompt_hash: hash32(input.prompt_hash, "prompt_hash"),
    inputs_digest: hash32(input.inputs_digest, "inputs_digest"),
    quorum: {
      active,
      submitted,
      absent: active - submitted,
      // Round HALF-UP over the two integers — not half-even, and not derived
      // from the stored `participation` float, which is a different number at
      // every exact .5 boundary.
      participation_bps: active > 0 ? participationBps(submitted, active) : 0,
    },
    // ZERO-FILLED FROM THE SPARSE ROLLUP. aggregateSession() starts from {} and
    // only sets a key for a stance that actually appears, so a session of two
    // neutral takes hands us a ONE-key object; the schema requires all five.
    // canonicalizeReceipt() zero-fills too, but doing it here is what lets the
    // payload we validate and the payload we canonicalize be the same object.
    stances: Object.fromEntries(RECEIPT_STANCE_KEYS.map((key) => [key, input.stances?.[key] ?? 0])),
    // EXACTLY JudgeOpinion, field for field, plus `source` from the JudgeOutcome
    // envelope. Nothing is reshaped, summarized or padded on the way in — in
    // particular `disagreements[].positions[].view` is the attributed member's
    // own take body verbatim, filled by parseJudgeResponse() from the frozen
    // take set and carried through untouched.
    judge: {
      rationale: input.opinion.rationale,
      disagreements: input.opinion.disagreements,
      // CONCERN TEXT ONLY (issue 1803, D102). A stored concern may name the
      // members it is about; the receipt keeps the 1.0 shape, one string per
      // concern in the same order, so a receipt verifies the same whether its
      // judgement was written before attribution or after it.
      release_safety: { ...input.opinion.release_safety, concerns: input.opinion.release_safety.concerns.map(concernText) },
      source: input.source,
      // THE MODE, INSIDE THE SIGNED BYTES. `shadow` records an opinion and
      // leaves the session alone, and shadow is the documented rollout mode —
      // so a receipt that carried whatever judgement existed would, BY THE
      // DESIGN OF THE ROLLOUT, have made the first receipts ever published
      // carry prose the session never showed. `receiptSemanticErrors` refuses
      // anything but "enforce", so the refusal is one a stranger holding only
      // the receipt reproduces; `loadAssemblyInput` refuses independently, by
      // binding to the judgement the session's own record names.
      mode: input.judge_mode,
    },
    // 3.5 — ANALYST IDENTITY IS A FIRST-CLASS FIELD. member_id, the ed25519
    // public key that signed, the exact signed bytes, and the signature: four
    // named fields rather than an opaque blob, so adding a per-analyst EOA
    // signature later appends a field instead of reshaping the object.
    // Sorted by member_id ascending BY UNICODE CODE POINT — compareCodePoints,
    // not Array.prototype.sort, which compares UTF-16 code units and disagrees
    // above U+FFFF.
    analyst_signatures: [...input.analysts]
      .sort((a, b) => compareCodePoints(a.member_id, b.member_id))
      .map((analyst) => ({
        member_id: analyst.member_id,
        public_key: analyst.public_key,
        // The EXACT bytes the member signed. Recomputed from the stored payload
        // by the same canonicalizer the member signed under, then carried as a
        // string and never re-parsed again — including by the read-time
        // verification below.
        canonical_submission: canonicalizeSubmission(analyst.payload as Parameters<typeof canonicalizeSubmission>[0]),
        signature: analyst.signature,
        // WHICH revision this is. Without it the receipt names a member and a
        // signature but not the object they belong to, and "member X's take"
        // has been ambiguous since migration 0028 made takes amendable.
        revision: analyst.revision,
      })),
  };
  const bucketOrder = input.bucket_order ?? RECEIPT_CANONICAL_BUCKET_ORDER;
  // OMITTED ENTIRELY when absent — a judged-but-unweighted receipt is legal and
  // byte-stable, and `weights` is the only optional field in 1.0.
  if (input.weights != null) receipt.weights = toBps(input.weights, bucketOrder);
  // 1.1: the weighted result's inputs, appended after every 1.0 field.
  if (input.scoring) {
    receipt.consensus_rule = input.scoring.rule;
    receipt.no_portfolio = input.scoring.no_portfolio;
    if (input.scoring.plain_mean != null) receipt.plain_mean = toBps(input.scoring.plain_mean, bucketOrder);
    receipt.scoring = input.scoring.judges.map((j) => ({
      judgement_id: Number(j.judgement_id),
      member_id: j.member_id,
      scored: j.scored,
      takes: j.takes.map((t) => ({
        member_id: t.member_id, confidence_e8: t.confidence_e8, reputation_before_e8: t.reputation_before_e8, take_weight_e8: t.take_weight_e8,
      })),
      ...(j.portfolio ? { portfolio_bps: toBps(j.portfolio, bucketOrder) } : {}),
    }));
  }

  // ── VALIDATE, RECOMPUTE, THEN CANONICALIZE ───────────────────────────────
  // The spec is passed WHOLE (it is the published document, not a hand-built
  // object): a partial spec is refused by design, because completing one from
  // this repo's pin would mix two authorities in one artifact.
  const version = receipt.schema_version;
  const structural = validateReceipt(receipt, schemaFor(version));
  if (structural.length > 0) {
    throw new ConsensusReceiptRefusal("schema_invalid", `the assembled receipt does not validate against schema ${String(version)}`, structural);
  }
  const semantic = receiptSemanticErrors(receipt as never, { ...specFor(version), canonical_bucket_order: bucketOrder } as never);
  if (semantic.length > 0) {
    throw new ConsensusReceiptRefusal("semantics_invalid", "the assembled receipt fails a recomputable invariant", semantic);
  }
  let canonicalBytes: string;
  try {
    canonicalBytes = canonicalizeReceipt(receipt as never, specFor(version) as never);
  } catch (e) {
    throw new ConsensusReceiptRefusal("canonicalization_failed", e instanceof Error ? e.message : String(e));
  }
  return { receipt, canonicalBytes };
}

// ── The database seam ───────────────────────────────────────────────────────

/**
 * THE KEY THAT SIGNED IT, NOT THE MEMBER'S CURRENT KEY (scope item 3.6).
 *
 * Every other read path in this repo resolves a take's public key as
 * `WHERE k.member_id = … AND k.active` — the member's CURRENTLY ACTIVE key —
 * which is not necessarily the key that signed the take. Issue #697 is that
 * defect at the per-take level and it is still open; the aggregate must not
 * inherit it, because a receipt is anchored on chain and re-verified by
 * strangers who have no way to ask what the roster looked like at the time.
 *
 * So the receipt is a SNAPSHOT of the verifying key, taken at assembly time and
 * embedded in the signed payload: every one of the member's registered keys is
 * tried against the take's own signature, and the one that verifies is the one
 * carried. After that the roster is irrelevant — read-time verification
 * (verifyAssembledReceipt) uses the embedded key and never re-resolves it — so
 * a member may rotate, re-register or be deactivated and the receipt keeps
 * verifying exactly as it did on the day it was published.
 *
 * A member whose signing key is no longer registered AT ALL cannot be
 * snapshotted, and that is a refusal rather than a receipt with an unverifiable
 * signature in it.
 */
async function resolveSigningKey(memberId: string, canonicalSubmission: string, signature: string): Promise<string | null> {
  const rows = (await on(sql, readMemberKeys)`
    SELECT public_key FROM swarm_member_keys
    WHERE member_id = ${memberId}
    ORDER BY active DESC, created_at DESC`) as unknown as { public_key: string }[];
  for (const row of rows) {
    if (await verifyDetachedSignature(canonicalSubmission, signature, row.public_key)) return row.public_key;
  }
  return null;
}

/**
 * Order-insensitive JSON, for comparing two jsonb documents that came out of
 * Postgres by different routes. Used for exactly one thing: "the opinion this
 * judgement row holds IS the opinion the session carries".
 */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Build the assembly input for one session out of stored state.
 *
 * THIS FUNCTION IS THE PINNING, and everything it refuses was reachable through
 * DOCUMENTED ADMIN OPERATIONS before it existed. The pure assembler below is
 * only as truthful as the three independently-timed sources this function
 * hands it — the frozen take set, the judgement row, and the aggregation-time
 * `swarm_recommendation` — so the gates in order are:
 *
 *   1. The session is TERMINAL (`published`). Nothing can move it afterwards.
 *   2. Its rollup describes the take set that exists NOW (no late first take).
 *   3. The judgement is the one the session ADOPTED, not merely the newest.
 *   4. That judgement was formed over THIS take set (`inputs_digest` rebuild).
 *
 * Each is a named refusal that reaches the operator, never a silent best guess.
 *
 * Exported so a test can assemble a session's receipt in two database states
 * without storing it (issue 1813: an applied Update leaves the bytes as they
 * were).
 */
export async function loadAssemblyInput(
  sessionId: string,
  createdAt: Date,
): Promise<ConsensusReceiptAssemblyInput & { judgementId: string; sessionVersion: number }> {
  const frozen = await loadFrozenTakeSet(sessionId);
  if (!frozen) throw new ConsensusReceiptRefusal("no_session", `no such session ${sessionId}`);
  // THE SAME FROZEN SET THE JUDGE READ. `loadFrozenTakeSet()` is the one query
  // (the final take per member, D51, filtered to the frozen roster) the aggregator
  // and the judge both go through, so `inputs_digest` on the judgement is a
  // claim about exactly the takes this receipt attests to. Re-querying here
  // would make the receipt attest to a take set nobody judged.
  const session = frozen.session;
  const rec = (session.swarm_recommendation ?? {}) as Record<string, unknown>;
  // The session's own bucket list, picked by its asOf (issue 1496).
  const bucketOrder = await bucketOrderForSession(session.date instanceof Date ? session.date.toISOString().slice(0, 10) : String(session.date).slice(0, 10));

  // ── 1. TERMINAL SESSIONS ONLY ─────────────────────────────────────────────
  // There used to be NO state predicate here at all, and that is the whole of
  // the first blocker. `published` and `cancelled` are the only terminal states
  // (swarm/admin.ts TRANSITIONS), and `cancelled` has no rollup to sign, so
  // `published` is the one state from which a receipt can be assembled.
  //
  // WHY TERMINAL AND NOT "JUDGED". Every non-terminal state can still be moved,
  // through transitions the admin surface documents and offers: aggregated ->
  // window_closed -> collecting reopens the take window, a member amends,
  // aggregation re-runs, and `swarm_recommendation` — which is what
  // GET /api/swarm/sessions/:id serves — now says something else. The receipt
  // cannot follow, because migration 0042 makes the row immutable and
  // robotmoney-core anchors keccak256 over its bytes. So the signed artifact
  // and the public API disagreed about the same session, permanently, with
  // `verified: true` on both surfaces. Refusing until the session can no longer
  // move is what makes that unreachable rather than merely unlikely.
  //
  // THE OPERATOR ORDER IS THEREFORE: publish the session, then publish its
  // receipt. A session anyone may still want to reopen must be reopened BEFORE
  // the receipt exists.
  const state = String(session.state ?? "");
  if (state !== "published") {
    throw new ConsensusReceiptRefusal(
      "session_not_published",
      `session ${sessionId} is in state "${state}", and a receipt is assembled only from a PUBLISHED session — publish the session first. ` +
        "Until it is published the lifecycle still allows it to be reopened and re-aggregated, and the receipt's bytes are immutable and anchored, " +
        "so a receipt published earlier would go on asserting an allocation the session no longer serves.",
    );
  }

  // ── 1b. FINALIZE DECIDED THERE IS NO CONSENSUS ────────────────────────────
  // The outcome is decided once, by finalize, from stored instants (§4.4), and
  // `no_consensus` means "no consensus certificate". Checked on the stored
  // outcome rather than inferred from whether a judge block happens to be on
  // the record, so no later change to how an opinion reaches a session can
  // turn a `no_consensus` session into a certified one.
  if (String(session.judging_outcome ?? "") === "no_consensus") {
    throw new ConsensusReceiptRefusal(
      "no_consensus",
      `session ${sessionId} was published with judging outcome no_consensus — judging was requested and no eligible consensus was recorded by its deadline, ` +
        "so it is published with no consensus certificate (system-scheduler-spec.md §4.4). A judgement kept after the deadline is a record, not a consensus.",
    );
  }

  // ── 1c. THE SESSION WAS HELD ──────────────────────────────────────────────
  // Finalize held it (issue 1805, domain.holdThinSession): fewer final takes
  // than the minimum in force, so it published no swarm average. A receipt
  // attests to the swarm's call, and a held session made none, so none is owed.
  // receipt-gap.ts and the standing check R8.i read the same `held` record.
  const held = rec.held as { submitted?: unknown; minimum?: unknown } | undefined;
  if (held) {
    throw new ConsensusReceiptRefusal(
      "session_held",
      `session ${sessionId} was held: ${String(held.submitted)} of ${String(held.minimum)} final takes, below its minimum, so it published no swarm average and no consensus receipt is owed for it.`,
    );
  }

  // ── 2. THE ROLLUP DESCRIBES THE TAKES THAT EXIST NOW ──────────────────────
  // Under the epoch model a take lands only while its session is `collecting`
  // and before `window_closes_at` (D51, domain.ts submitRecommendation), so a
  // take can no longer arrive after aggregation. Sessions convened under the
  // pre-epoch lifecycle could take a member's FIRST take after an early close,
  // and the rollup written at aggregation then describes one member fewer than
  // the take set does. That history still reaches this assembler.
  //
  // Assembly was already refused in that case — but as `semantics_invalid` with
  // "stances: counts do not sum to quorum.submitted" and "release_safety:
  // take_count !== quorum.submitted", which read as a corrupted rollup and name
  // no remedy. It is a named condition with a named fix instead.
  const rolledUp = (rec.quorum as { submitted?: unknown } | undefined)?.submitted;
  if (typeof rolledUp === "number" && rolledUp !== frozen.takes.length) {
    throw new ConsensusReceiptRefusal(
      "session_not_reaggregated",
      `session ${sessionId} now has ${frozen.takes.length} take(s) but its rollup was computed over ${rolledUp} — re-aggregate and re-judge the session, then publish the receipt. ` +
        "A session convened before the epoch model could take a member's FIRST take after an early close, so this is recorded history rather than corruption.",
    );
  }

  // ── 3. THE JUDGEMENT THE SESSION ADOPTED, BY EQUALITY ─────────────────────
  // This used to be `ORDER BY id DESC LIMIT 1` with no filter on mode and no
  // check that the opinion ever reached the session, and that is the whole of
  // the second blocker. In `shadow` — the DOCUMENTED ROLLOUT MODE, the one
  // operators are told to sit in "for as long as it takes to trust it" —
  // applyOpinion() is never called and the session keeps its aggregator-
  // authored prose, yet the judgement row exists and was copied verbatim into
  // the signed bytes. So by the design of the rollout, the FIRST receipts ever
  // published would have carried model prose the session never showed.
  //
  // A `mode = 'enforce'` filter alone does not close it: an enforce run whose
  // applyOpinion() returned false (`session_no_longer_writable`) leaves an
  // enforce row the session never adopted, and two enforce runs over the same
  // inputs leave two rows carrying identical digests. So the selection is an
  // EQUALITY in three parts — the digests the session's own record names, the
  // mode that can write, and finally the opinion the session actually carries.
  // NEVER JUDGED AT ALL is its own, older, still-correct reason — checked first
  // so an operator who simply has not judged the session is not told about
  // adoption.
  const onFile = (await on(sql, countJudgements)`
    SELECT count(*)::int AS n FROM swarm_session_judgements WHERE session_id = ${sessionId}`)[0] as { n: number };
  if (Number(onFile.n) === 0) {
    throw new ConsensusReceiptRefusal(
      "not_judged",
      `session ${sessionId} has no judgement on file — a receipt carries the judge's opinion, its prompt_hash and its inputs_digest, so there is nothing to assemble until the session has been judged`,
    );
  }
  // THE SAME TWO DIGESTS `sessionJudgeFingerprint()` READS, AND DELIBERATELY NOT
  // THROUGH IT (issue #765/#810). That helper is the one definition of "which
  // opinion is in force" for the writer and the admin read path, and its
  // docstring is right that two copies of the comparison would be two chances to
  // disagree — but it takes a `sessionId` and issues its OWN query, while every
  // gate in this function reads the single frozen snapshot loaded above. Calling
  // it here would add a second read of `swarm_sessions` between the take set and
  // the judgement, which is exactly the divergence the four gates exist to
  // detect: a re-judge landing between the two reads would let the receipt
  // attest to one session state while being validated against another. So the
  // fields are read off `rec`, and this comment is here so the duplication is
  // not "consolidated" back into a second query later.
  const adopted = (rec.judge ?? null) as { prompt_hash?: unknown; inputs_digest?: unknown; judgement_id?: unknown } | null;
  // THE DRAWN ROW (D71, issue #1407). After the judge draw many judges answer
  // over the same inputs, so prompt_hash + inputs_digest + an equal opinion can
  // match a losing answer or a late copy of the winning opinion. The session
  // names the winner in `judge.judgement_id`; when it does, only that row can be
  // the receipt's judgement and no other row is ever a fallback. A session judged
  // before the draw existed names none, and keeps the older match.
  const drawnId = adopted && adopted.judgement_id != null ? String(adopted.judgement_id) : null;
  if (!adopted || typeof adopted.prompt_hash !== "string" || typeof adopted.inputs_digest !== "string") {
    throw new ConsensusReceiptRefusal(
      "judgement_not_adopted",
      `session ${sessionId} has ${onFile.n} judgement(s) on file but carries no judge block on its own record, so no opinion has ever reached it. ` +
        "Only the drawn judgement reaches the session; one that lost the draw, late evidence after publication and a historical " +
        "`shadow` row never do, and the receipt carries only an opinion the session adopted.",
    );
  }
  // AND IT MUST BE THE MODEL'S. `source='fallback'` means the opinion in that
  // row came from the retired template fallback — the aggregator's own
  // sentences — and a certificate saying "the judge read the takes and
  // concluded this" over them attests something that never happened. Only
  // pre-#969 history can carry one; nothing writes it now. The refusal is kept
  // separate from `judgement_not_adopted` because it names a different fact.
  const authored = (await on(sql, readAuthoredJudgement)`
    SELECT id, source, fallback_reason FROM swarm_session_judgements
    WHERE session_id = ${sessionId} AND mode = 'enforce'
      AND prompt_hash = ${adopted.prompt_hash} AND inputs_digest = ${adopted.inputs_digest}
    ORDER BY id DESC`) as unknown as { id: string | number; source: string; fallback_reason: string | null }[];
  const authoredRow = drawnId === null ? authored[0] : authored.find((row) => String(row.id) === drawnId);
  if (authoredRow && authoredRow.source !== "model") {
    throw new ConsensusReceiptRefusal(
      "judgement_not_authored",
      `session ${sessionId}'s adopted judgement has source='${authoredRow.source}'` +
        `${authoredRow.fallback_reason ? ` (${authoredRow.fallback_reason})` : ""} — its opinion is TEMPLATE PROSE, not a model's. ` +
        "A consensus receipt attests that the judge read the takes and wrote this; publishing one over a template would make that false. " +
        "Nothing writes a fallback row any more (the judge is a participant that refuses rather than fakes); this row is pre-#969 history.",
    );
  }
  const candidates = (await on(sql, readAdoptedCandidates)`
    SELECT id, mode, source, prompt_hash, inputs_digest, digest_scheme, opinion
    FROM swarm_session_judgements
    WHERE session_id = ${sessionId} AND mode = 'enforce'
      AND prompt_hash = ${adopted.prompt_hash} AND inputs_digest = ${adopted.inputs_digest}
    ORDER BY id DESC`) as unknown as {
      id: string | number; mode: string; source: string; prompt_hash: string; inputs_digest: string;
      digest_scheme: string | null; opinion: JudgeOpinion;
    }[];
  // The three fields applyOpinion() copies onto the session, and nothing else:
  // `judge`, `weights`, `quorum` and the rest of the recommendation are not
  // part of any opinion.
  const sessionOpinion = stableJson({
    rationale: rec.rationale ?? null,
    disagreements: rec.disagreements ?? null,
    release_safety: rec.release_safety ?? null,
  });
  const judgement = candidates.find((row) => (drawnId === null || String(row.id) === drawnId) && stableJson({
    rationale: row.opinion?.rationale ?? null,
    disagreements: row.opinion?.disagreements ?? null,
    release_safety: row.opinion?.release_safety ?? null,
  }) === sessionOpinion);
  if (!judgement) {
    throw new ConsensusReceiptRefusal(
      "judgement_not_adopted",
      `session ${sessionId} has ${onFile.n} judgement(s) on file but none of them is the one the session adopted${drawnId === null ? "" : ` (drawn judgement ${drawnId} is missing or does not match the session)`} — no enforce-mode row matches the session's own judge prompt_hash/inputs_digest AND carries the rationale, disagreements and release_safety the session serves. ` +
        "The receipt embeds the session's judge block or it embeds nothing; re-judge the session in `enforce` mode.",
      [`session judge prompt_hash ${adopted.prompt_hash}`, `session judge inputs_digest ${adopted.inputs_digest}`],
    );
  }
  // AND IT MUST BE THE MODEL'S. `source='fallback'` means the opinion in that
  // row came from the retired template fallback — the aggregator's own
  // sentences — and a certificate saying "the judge read the takes and
  // concluded this" over them attests something that never happened. Only
  // pre-#969 history can carry one; nothing writes it now. The refusal is kept
  // separate from `judgement_not_adopted` because it names a different fact.
  if (judgement.source !== "model") {
    throw new ConsensusReceiptRefusal(
      "judgement_not_authored",
      `session ${sessionId}'s adopted judgement has source='${judgement.source}' — its opinion is TEMPLATE PROSE, not a model's. ` +
        "A consensus receipt attests that the judge read the takes and wrote this; publishing one over a template would make that false. " +
        "Nothing writes a fallback row any more (the judge is a participant that refuses rather than fakes); this row is pre-#969 history.",
    );
  }

  // ── 4. THAT OPINION WAS FORMED OVER THIS TAKE SET ─────────────────────────
  // `inputs_digest` is the judge's own claim about what it read, and until now
  // nothing checked it against what the receipt embeds. Rebuilding it over the
  // frozen set just loaded closes stances, weights, the judge's prose, its
  // VERBATIM QUOTATION of a named analyst in disagreements[].positions[].view,
  // and prompt_hash divergence in one comparison — canonicalizeJudgeInputs()
  // already covers member_id, revision, stance, confidence and body. Without
  // it, an amendment made between judging and publishing embedded the member's
  // NEW signed submission beside the judge's quotation of their OLD one, and a
  // stranger could not detect it: inputs_digest covers member_name and the
  // brief, neither of which the receipt carries.
  const rebuilt = await judgeInputFromFrozen(frozen, Number(judgement.opinion?.release_safety?.min_takes ?? 1));
  // Under the scheme stamped on THAT row (issue 1660): a judgement written
  // under `derivation-v1` is rebuilt under v1, not under today's rule.
  const rebuiltDigest = inputsDigest(rebuilt, judgement.digest_scheme ?? DIGEST_SCHEME);
  if (rebuiltDigest !== String(judgement.inputs_digest)) {
    throw new ConsensusReceiptRefusal(
      "judgement_stale",
      `the adopted judgement of session ${sessionId} was formed over a different set of inputs than the one this receipt would embed — re-judge the session in \`enforce\` mode, then publish the receipt`,
      [`judgement inputs_digest ${judgement.inputs_digest}`, `rebuilt inputs_digest ${rebuiltDigest}`],
    );
  }

  // ── 5. A `bucket_weights` SESSION MUST CARRY AN ALLOCATION ────────────────
  // The hole this closes is the one v0.5.0-rc.1 shipped through: schema 1.0
  // makes `weights` optional, `meanTakeWeights()` returns undefined when no
  // take carried a vector, and the assembler then omitted the field — so a
  // session whose subject EXISTS TO PRODUCE AN ALLOCATION published a signed,
  // judge-attested, read-time-verified receipt that was silent about the
  // allocation, and no gate anywhere called that a failure. Publication
  // SUCCEEDED, which is precisely why AC-FE-10's missing-publication alarm
  // could never fire for it.
  //
  // THE TYPE IS READ OFF THE ROLLUP, NOT OFF `swarm_subjects`. `rec.type` is
  // what `aggregateSession()` wrote into this session's own snapshot at the
  // moment it decided whether to derive a vector, so it is the same fact the
  // decision was made on. Re-reading the subject here would let a subject
  // retyped after aggregation refuse a receipt for a session that was never
  // asked for weights (or, worse, let one through that was).
  //
  // `weights` STAYS OPTIONAL IN THE SCHEMA (no version bump): what changes is
  // that a `bucket_weights` subject may no longer reach publication without
  // one. A `position_actions` session is untouched.
  const recommendationType = String((rec as { type?: unknown }).type ?? "");
  if (recommendationType === "bucket_weights" && rec.weights == null) {
    throw new ConsensusReceiptRefusal(
      "weights_absent_for_bucket_weights_subject",
      `session ${sessionId} is a bucket_weights session, so its receipt must carry the four-bucket allocation the swarm was convened to produce — but its rollup has no weight vector, which means no contributing take carried one. ` +
        "A receipt is NOT published without it: an allocation receipt that is silent about the allocation verifies, anchors and says nothing, and omission is not detectable from the receipt itself. " +
        "Re-run the session against analysts that author a WEIGHTS control line (scripts/lib/swarm/inference.ts), or retype the subject if it was never meant to produce an allocation.",
      [`rollup recommendation type "${recommendationType}"`, `takes on file ${frozen.takes.length}`],
    );
  }

  // ── 5b. THE ALLOCATION MUST BE AUTHORED BY EVERY TAKE THE RECEIPT CLAIMS ──
  // Gate 5 asks that a `bucket_weights` session produce an allocation. It does
  // not ask WHO produced it, and `meanTakeWeights()` divides by the number of
  // VECTORS it found, not by the number of takes — so a receipt could carry an
  // allocation written by one analyst while `release_safety.take_count` said
  // three, `thinly_supported` said false, and `receiptSemanticErrors`
  // recomputed the same mean over the same minority subset and verified clean.
  // Nothing in the signed bytes disclosed it. The same arithmetic turns a
  // member who simply never NAMED `real_world_assets` into an explicit 0.00
  // vote on it, because the union across takes still satisfies
  // `weights_not_canonical_four`.
  //
  // This is reachable in the RC's own pipeline rather than theoretical: the
  // member client derives `requireWeights` from a brief read that tolerates a
  // 404 (a member racing the brief authors prose only), and any rmpc/MCP/API
  // member is never asked at all — `optionalWeights()` accepts a take with no
  // vector and nothing server-side rejects one for a `bucket_weights` session.
  //
  // REFUSED, NOT DISCLOSED. The alternative was a `weights_take_count` beside
  // `release_safety.take_count`; it was dropped because it adds a field to a
  // cross-repo schema to describe a state that should not be published at all.
  // A signed allocation attributed to N analysts must have been written by N
  // analysts; anything else is re-run, loudly, with the reason named.
  //
  // ORDERED AFTER toBps()'s OWN REFUSAL. A rollup vector that is not the
  // canonical four is already refused by name (`weights_not_canonical_four`)
  // and that is the more specific fact about the same session, so this gate
  // speaks only when the published allocation would otherwise be well-formed.
  if (recommendationType === "bucket_weights" && isCanonicalFourVector(rec.weights, bucketOrder)) {
    const unsupported = frozen.takes.filter((take) => {
      const payload = (take.payload ?? {}) as { weights?: unknown };
      return !isCanonicalFourVector(normalizedTakeWeights(payload.weights), bucketOrder);
    });
    if (unsupported.length > 0) {
      throw new ConsensusReceiptRefusal(
        "weights_not_authored_by_every_take",
        `session ${sessionId} would publish a four-bucket allocation authored by ${frozen.takes.length - unsupported.length} of the ${frozen.takes.length} take(s) the receipt attests to. ` +
          "the mean derivation averages over the VECTORS on file, not over the takes on file, so the allocation would be signed, verifiable and silently unrepresentative — " +
          "release_safety.take_count would report every take while the numbers came from a subset, and a bucket a member never named would be counted as that member's explicit 0.00 vote. " +
          "Every contributing take of a bucket_weights session must carry the full canonical-four vector (scripts/lib/swarm/inference.ts's WEIGHTS control line); the receipt is refused rather than published with support it does not have.",
        unsupported.slice(0, 4).map((take) => `take of member "${take.member_id}" carries no canonical-four weight vector`),
      );
    }
  }

  const analysts: ConsensusReceiptAnalystInput[] = [];
  for (const take of frozen.takes) {
    const payload = (take.payload ?? {}) as Record<string, unknown>;
    const signature = String(take.signature ?? "");
    const canonical = canonicalizeSubmission(payload as Parameters<typeof canonicalizeSubmission>[0]);
    const publicKey = await resolveSigningKey(String(take.member_id), canonical, signature);
    if (!publicKey) {
      throw new ConsensusReceiptRefusal(
        "signing_key_unresolved",
        `no registered key of member "${take.member_id}" verifies that member's take, so the key that signed it cannot be embedded in the receipt`,
      );
    }
    analysts.push({
      member_id: String(take.member_id),
      payload,
      signature,
      public_key: publicKey,
      nonce: String(take.nonce ?? (payload as { nonce?: unknown }).nonce ?? ""),
      revision: takeRevision(take.revision),
    });
  }

  // CROSS-SESSION REPLAY. `UNIQUE (member_id, nonce)` on swarm_recommendations
  // already makes a member's nonce single-use, so this can only fire if that
  // constraint were relaxed — which is exactly why it is asserted here rather
  // than assumed: the receipt is the artifact a stranger checks, and "a
  // database constraint held" is not a fact it carries.
  if (analysts.length > 0) {
    const pairs = analysts.map((a) => ({ member_id: a.member_id, nonce: a.nonce }));
    const foreign = (await on(sql, readForeignNonces)`
      SELECT r.member_id, r.nonce FROM swarm_recommendations r
      JOIN jsonb_to_recordset(${sql.json(pairs as never)}::jsonb) AS p(member_id text, nonce text)
        ON r.member_id = p.member_id AND r.nonce = p.nonce
      WHERE r.session_id <> ${sessionId}
      LIMIT 1`) as unknown as { member_id: string; nonce: string }[];
    if (foreign.length > 0) {
      throw new ConsensusReceiptRefusal(
        "nonce_replayed",
        `nonce "${foreign[0]!.nonce}" of member "${foreign[0]!.member_id}" is already filed against a different session — a previously signed take cannot be replayed into this receipt`,
      );
    }
  }

  return {
    judgementId: String(judgement.id),
    sessionVersion: Number(session.version ?? 0),
    session_id: sessionId,
    subject_id: String(session.subject_id),
    created_at: createdAt.toISOString(),
    prompt_hash: String(judgement.prompt_hash),
    inputs_digest: String(judgement.inputs_digest),
    source: judgement.source === "model" ? "model" : "fallback",
    // Always "enforce" — the selection above admits no other row. Read off the
    // judgement rather than written as a literal, so the disclosure in the
    // signed bytes stays a RECORDED FACT about that row instead of a constant
    // this function asserts about it.
    judge_mode: judgement.mode === "enforce" ? "enforce" : "shadow",
    opinion: judgement.opinion,
    active_members: frozen.activeMembers.length,
    stances: (rec.stances as Record<string, number>) ?? {},
    // READ, NEVER RE-DERIVED. `meanTakeWeights()` is the only thing allowed to
    // author a bucket weight and it has exactly one caller, its own aggregator;
    // this is the vector it already produced and `GET /api/swarm/sessions/:id`
    // already serves, so the receipt and the public API can never disagree
    // about the same session. Absent here means absent there.
    //
    // READ, AND THEN CHECKED. `receiptSemanticErrors` recomputes the vector
    // from the embedded submissions and refuses on a mismatch, so "read rather
    // than re-derived" no longer means "taken on trust": the aggregator stays
    // the sole author, and the receipt still has to be arithmetic a stranger
    // can reproduce from the takes it carries.
    //
    // NULL IS FOUR DIFFERENT STATES and only one of them is the specified one:
    // meanTakeWeights() returned undefined (nobody submitted a vector — the
    // case the obligation names), the subject is `position_actions` so it was
    // never called at all, the session was never aggregated, or the column was
    // written without weights. OMISSION IS THEREFORE NOT VERIFIABLE from the
    // receipt — a reader cannot tell those apart, because the receipt does not
    // carry the subject's recommendation type — and the published spec says so
    // rather than implying a check that does not exist. The other three states
    // are unreachable here: an unaggregated or unjudged session is refused
    // above, and a hand-written column of the wrong SHAPE is refused by
    // toBps()'s `weights_malformed`.
    weights: (rec.weights as { bucket: string; weight: number }[] | undefined) ?? null,
    bucket_order: bucketOrder,
    analysts,
    // The frozen weighted result (issue 1839), when finalize wrote one: the
    // receipt is then 1.1 and a stranger recomputes the result from it.
    scoring: await frozenScoring(sessionId),
  };
}

const readFrozenScoring = registerQuery({
  role: "rm_app",
  object: "swarm_session_weighted_consensus",
  privileges: ["SELECT"],
  site: "src/swarm/consensus-receipt:loadAssemblyInput.scoring",
  purpose: "Read a published session's frozen weighted result into its 1.1 consensus receipt (issue 1839).",
  callers: ["src/api/routes/swarm-admin"],
  probe: { statement: "SELECT rule, no_portfolio, plain_mean, judges FROM swarm_session_weighted_consensus WHERE session_id = $1", params: ["00000000-0000-0000-0000-000000000000"] },
});

async function frozenScoring(sessionId: string): Promise<ConsensusReceiptAssemblyInput["scoring"]> {
  const [row] = await on(sql, readFrozenScoring)<{ rule: string; no_portfolio: boolean; plain_mean: { bucket: string; weight: number }[] | null; judges: NonNullable<ConsensusReceiptAssemblyInput["scoring"]>["judges"] }>`
    SELECT rule, no_portfolio, plain_mean, judges FROM swarm_session_weighted_consensus WHERE session_id = ${sessionId}`;
  // Only a weighted result needs 1.1: a session frozen under plain-mean-v1
  // published the plain mean, which a 1.0 receipt already states and checks.
  if (!row || row.rule !== CONSENSUS_RULE_WEIGHTED) return null;
  return { rule: row.rule, no_portfolio: row.no_portfolio, plain_mean: row.plain_mean, judges: row.judges };
}

export interface StoredConsensusReceipt {
  sessionId: string;
  subjectId: string;
  schemaVersion: string;
  receipt: Record<string, unknown>;
  canonicalBytes: string;
  publishedAt: string;
}

/**
 * Publish the receipt for a session. IDEMPOTENT AND IMMUTABLE: the first call
 * assembles and stores it; every later call returns the row already on file
 * WITHOUT re-assembling, so the bytes an on-chain digest commits to can never
 * be replaced by a re-run over changed state. Migration 0042 refuses the UPDATE
 * even if this code were wrong.
 */
export async function publishConsensusReceipt(
  sessionId: string,
  now: Date = new Date(),
): Promise<StoredConsensusReceipt & { inserted: boolean }> {
  const existing = await readStoredReceipt(sessionId);
  if (existing) return { ...existing, inserted: false };

  const input = await loadAssemblyInput(sessionId, now);
  const { receipt, canonicalBytes } = assembleConsensusReceipt(input);
  const written = await on(sql, insertReceipt)`
    INSERT INTO swarm_consensus_receipts
      (session_id, subject_id, schema_version, judgement_id, session_version, receipt, canonical_bytes)
    VALUES (${sessionId}, ${input.subject_id}, ${String(receipt.schema_version)}, ${input.judgementId},
            ${input.sessionVersion}, ${sql.json(receipt as never)}, ${canonicalBytes})
    ON CONFLICT (session_id) DO NOTHING
    RETURNING session_id`;
  // `inserted` is false when a concurrent publish of the same session won the
  // insert (issue 1938: the boot sweep racing finalize). The row on file is
  // the winner's, and the caller must not audit a publish it did not make.
  const stored = await readStoredReceipt(sessionId);
  if (!stored) throw new ConsensusReceiptRefusal("no_session", `receipt for ${sessionId} vanished immediately after being written`);
  return { ...stored, inserted: written.length > 0 };
}

async function readStoredReceipt(sessionId: string): Promise<StoredConsensusReceipt | null> {
  const row = (await on(sql, readReceipt)`
    SELECT session_id, subject_id, schema_version, receipt, canonical_bytes, published_at
    FROM swarm_consensus_receipts WHERE session_id = ${sessionId}`)[0] as
    | { session_id: string; subject_id: string; schema_version: string; receipt: Record<string, unknown>; canonical_bytes: string; published_at: Date }
    | undefined;
  if (!row) return null;
  return {
    sessionId: row.session_id,
    subjectId: row.subject_id,
    schemaVersion: row.schema_version,
    receipt: row.receipt,
    canonicalBytes: row.canonical_bytes,
    publishedAt: row.published_at instanceof Date ? row.published_at.toISOString() : String(row.published_at),
  };
}

export interface ConsensusReceiptVerification {
  verified: boolean;
  /** One entry per embedded signature, in the receipt's own order. */
  signatures: { memberId: string; verified: boolean }[];
  /** Empty iff `verified`. Stable, human-readable reasons. */
  unverifiedReasons: string[];
}

/**
 * READ-TIME VERIFICATION, mirroring what projections.ts does for a single take
 * (`toVerifiedTake` recomputes rather than trusting the stored `verified`
 * column) and extending it to the two things an aggregate adds.
 *
 * THREE INDEPENDENT CHECKS, and all three must pass:
 *
 *  1. EVERY embedded signature verifies, against the public key EMBEDDED IN THE
 *     PAYLOAD — never against the member's current roster key. That is what
 *     makes a receipt survive its authors' key rotations (scope 3.6), and it is
 *     why the roster is not consulted here at all.
 *  2. The payload still canonicalizes to the stored bytes. An analyst signature
 *     covers that analyst's own submission and NOTHING ELSE — the rationale,
 *     the quorum, the weights and every other member's entry are outside all of
 *     them — so signatures alone cannot detect a tampered payload. Re-deriving
 *     the canonical bytes and comparing them to the ones stored (and anchored)
 *     is what closes that gap.
 *  3. The payload still validates and still recomputes. A receipt whose quorum
 *     arithmetic no longer holds is not a valid receipt even if every byte
 *     matches.
 *
 * ONE BAD SIGNATURE MARKS THE WHOLE RECEIPT UNVERIFIED. There is no partial
 * pass: the artifact is the aggregate, and an aggregate carrying one signature
 * that does not check out is not "mostly signed".
 */
export async function verifyAssembledReceipt(
  receipt: Record<string, unknown>,
  canonicalBytes: string,
): Promise<ConsensusReceiptVerification> {
  const reasons: string[] = [];
  const entries = Array.isArray(receipt.analyst_signatures)
    ? (receipt.analyst_signatures as { member_id?: unknown; public_key?: unknown; canonical_submission?: unknown; signature?: unknown }[])
    : [];
  const signatures: { memberId: string; verified: boolean }[] = [];
  for (const entry of entries) {
    // The carried string is verified AS IS. Re-parsing it before verification
    // would put a member's float weights through a JSON round trip, and whether
    // `0.15` survives that is a property of one serializer rather than of the
    // signed bytes.
    const ok = typeof entry.canonical_submission === "string" && typeof entry.signature === "string" &&
      typeof entry.public_key === "string" &&
      await verifyDetachedSignature(entry.canonical_submission, entry.signature, entry.public_key);
    signatures.push({ memberId: String(entry.member_id ?? ""), verified: ok });
    if (!ok) reasons.push(`signature of member "${String(entry.member_id ?? "")}" does not verify against the public key embedded beside it`);
  }
  if (signatures.length === 0) reasons.push("the receipt carries no analyst signatures");

  const version = receipt.schema_version;
  const structural = validateReceipt(receipt, schemaFor(version));
  for (const error of structural) reasons.push(`schema: ${error}`);
  if (structural.length === 0) {
    for (const error of receiptSemanticErrors(receipt as never, specFor(version) as never, { frameworkAsOf: await frameworkAsOf() })) reasons.push(`invariant: ${error}`);
    let rebuilt: string | null = null;
    try {
      rebuilt = canonicalizeReceipt(receipt as never, specFor(version) as never);
    } catch (e) {
      reasons.push(`canonicalization: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (rebuilt !== null && rebuilt !== canonicalBytes) {
      reasons.push("the payload no longer canonicalizes to the bytes published for it — it has been altered since publication");
    }
  }
  return { verified: reasons.length === 0, signatures, unverifiedReasons: reasons };
}

export interface PublicConsensusReceipt extends StoredConsensusReceipt, ConsensusReceiptVerification {}

/**
 * The CANONICAL read: the stored receipt and its published
 * `canonical_bytes`, with NO verification verdict attached.
 *
 * Separate from `getConsensusReceipt` on purpose. The route that serves the
 * bytes `payloadDigest` commits to must hand over the stored text column
 * unchanged and must not depend on a read-time verdict — a verifier fetching
 * the canonical URL checks the commitment themselves with keccak256, and bytes
 * withheld or altered because this server privately disagreed with them would
 * make the on-chain anchor unresolvable precisely when it matters. It is also
 * the cheaper read: no signature verification, no re-canonicalization.
 */
export async function getStoredConsensusReceipt(sessionId: string): Promise<StoredConsensusReceipt | null> {
  return await readStoredReceipt(sessionId);
}

/** The public read: the stored receipt plus a freshly recomputed verdict. */
export async function getConsensusReceipt(sessionId: string): Promise<PublicConsensusReceipt | null> {
  const stored = await readStoredReceipt(sessionId);
  if (!stored) return null;
  return { ...stored, ...(await verifyAssembledReceipt(stored.receipt, stored.canonicalBytes)) };
}
