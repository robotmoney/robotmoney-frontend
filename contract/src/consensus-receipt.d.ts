/** One bucket's share of the deterministic mean, bps-native. */
export interface ConsensusReceiptBucketWeight {
  bucket: "agent_tokens" | "conservative_defi_yield" | "hard_assets" | "protocol_tokens" | "real_world_assets";
  weight_bps: number;
}

export interface ConsensusReceiptDisagreementPosition {
  member_id: string;
  /** The attributed member's own take body, verbatim — never the model's text. */
  view: string;
}

export interface ConsensusReceiptDisagreement {
  topic: string;
  positions: ConsensusReceiptDisagreementPosition[];
  what_settles: string;
}

export interface ConsensusReceiptReleaseSafety {
  release: "safe" | "hold";
  thinly_supported: boolean;
  take_count: number;
  min_takes: number;
  /** Concern text only, in order: a stored concern's attribution is not signed (D102). */
  concerns: string[];
}

export interface ConsensusReceiptJudge {
  rationale: string;
  disagreements: ConsensusReceiptDisagreement[];
  release_safety: ConsensusReceiptReleaseSafety;
  /** JudgeOutcome.source: whether a model wrote this prose or a template did. */
  source: "model" | "fallback";
  /**
   * swarm_session_judgements.mode: whether the session ADOPTED this opinion
   * (`enforce`) or merely recorded it (`shadow`). Only `enforce` is
   * publishable — `receiptSemanticErrors` refuses anything else — and the
   * union admits `shadow` so that refusal is expressible.
   */
  mode: "shadow" | "enforce";
}

export interface ConsensusReceiptAnalystSignature {
  member_id: string;
  public_key: string;
  canonical_submission: string;
  signature: string;
  /** swarm_recommendations.revision of the take this entry carries. */
  revision: number;
}

/** One take under one judge in a 1.1 receipt; integers in units of 1e-8. */
export interface ConsensusReceiptScoredTake {
  member_id: string;
  confidence_e8: number;
  reputation_before_e8: number;
  take_weight_e8: number;
}

/** One on-time judge in a 1.1 receipt. `portfolio_bps` is absent when its take weights sum to 0. */
export interface ConsensusReceiptScoring {
  judgement_id: number;
  member_id: string;
  scored: boolean;
  takes: ConsensusReceiptScoredTake[];
  portfolio_bps?: ConsensusReceiptBucketWeight[];
}

/** Schema 1.1 (issue 1839, D104): 1.0 plus the reputation-weighted result. `weights` is the published result. */
export interface ConsensusReceipt11 extends Omit<ConsensusReceipt, "schema_version"> {
  schema_version: "1.1";
  consensus_rule: "reputation-weighted-v1" | "plain-mean-v1";
  no_portfolio: boolean;
  plain_mean?: ConsensusReceiptBucketWeight[];
  scoring: ConsensusReceiptScoring[];
}

export interface ConsensusReceipt {
  schema_version: "1.0";
  session_id: string;
  subject_id: string;
  created_at: string;
  prompt_hash: string;
  inputs_digest: string;
  quorum: { active: number; submitted: number; absent: number; participation_bps: number };
  stances: { bearish: number; cautious: number; neutral: number; constructive: number; bullish: number };
  judge: ConsensusReceiptJudge;
  analyst_signatures: ConsensusReceiptAnalystSignature[];
  weights?: ConsensusReceiptBucketWeight[];
}

/**
 * The published canonicalization spec (consensus-receipt.canonicalization.json).
 *
 * ALL-OR-NOTHING. Every field below is required, because supplying a spec makes
 * the caller the authority for all of them: the runtime refuses a spec missing
 * any one of them with a `ReceiptCanonicalizationError` rather than completing
 * it from this repo's pin. The type used to be accepted as
 * `Partial<…>`, which advertised a half-built spec as supported input.
 * To canonicalize under the pin, omit the argument entirely.
 */
export interface ConsensusReceiptCanonicalizationSpec {
  schema_version: string;
  domain_separator: string;
  trailing_newline: boolean;
  canonical_bucket_order: readonly string[];
  [key: string]: unknown;
}

export const RECEIPT_DOMAIN_SEPARATOR: string;
export const RECEIPT_SCHEMA_VERSION: string;
export const RECEIPT_SCHEMA_VERSION_1_1: "1.1";
export const RECEIPT_TRAILING_NEWLINE: boolean;
export const RECEIPT_STANCE_KEYS: readonly string[];
/** The published spec's bucket list (the pre-Hard-Assets list); past receipts verify against it. */
export const RECEIPT_CANONICAL_BUCKET_ORDER: readonly string[];
/** The bucket list of a session on or after the framework asOf (hard_assets replaces agent_tokens). */
export const RECEIPT_HARD_ASSETS_BUCKET_ORDER: readonly string[];
/** The one picker: sessionAsOf before frameworkAsOf gets the old list, otherwise the Hard Assets list. */
export function receiptSessionAsOf(receipt: ConsensusReceipt): string | null;
export function bucketOrderForAsOf(sessionAsOf: string, frameworkAsOf: string): readonly string[];
/** A whole allocation is exactly this many basis points. */
export const BPS_DENOMINATOR: number;

/**
 * The seven masked encodings of the fourteen low-order Ed25519 points, as
 * lowercase 32-byte hex with byte 31's sign bit cleared. Part of the published
 * pin: a consensus receipt embeds analyst public keys, and for one of these the
 * constant signature `0x01 || 0x00*63` verifies over any message.
 */
export const LOW_ORDER_ED25519_POINT_ENCODINGS: readonly string[];

/**
 * True when `bytes` is one of the fourteen low-order Ed25519 point encodings.
 * A non-32-byte input is `false` — "not one of the fourteen", NOT "usable";
 * validate the shape first.
 */
export function isLowOrderEd25519PublicKeyBytes(bytes: Uint8Array): boolean;

/** The same predicate over standard padded base64, as a receipt carries it. */
export function isLowOrderEd25519PublicKey(publicKeyB64: string): boolean;

export function compareCodePoints(a: string, b: string): number;
export function participationBps(submitted: number, active: number): number;
/**
 * consensus-receipt.canonicalization.json#bps_conversion, and the only
 * implementation of it: LARGEST REMAINDER (Hare quota), ties broken by
 * canonical bucket order. Returns one entry per bucket, in `bucketOrder`,
 * summing to exactly `BPS_DENOMINATOR`.
 *
 * ALL ARITHMETIC IS IEEE-754 BINARY64 — a single multiply by
 * `BPS_DENOMINATOR`, `raw - Math.floor(raw)` for the remainder, and a
 * tie-break that fires only on bitwise-equal remainders. A decimal or
 * fixed-point recomputation of the same rule produces different bytes; see
 * `bps_conversion.arithmetic_domain` and its worked `divergent_example`.
 *
 * Refuses (`ReceiptCanonicalizationError`) a vector that is not a share
 * vector — a missing bucket, a share above 1 or more than 1e-6 below 0, or a
 * total more than 1e-6 from 1. It never refuses because of where a bucket sits
 * in the order. The one input it repairs is the producer's own negative settle
 * dust: a share in -1e-6..0, and negative zero, floor to positive zero.
 */
export function bucketSharesToBps(
  shares: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  bucketOrder: readonly string[],
): ConsensusReceiptBucketWeight[];
/** Omit `spec` for the pin of the receipt's own version (1.0 or 1.1); a supplied spec must be complete or it is refused. */
export function canonicalizeReceipt(
  receipt: ConsensusReceipt | ConsensusReceipt11,
  spec?: ConsensusReceiptCanonicalizationSpec,
): string;
export function validateReceipt(
  value: unknown,
  schema: unknown,
  root?: unknown,
  path?: string,
  errors?: string[],
): string[];
/** Omit `spec` for the pin of the receipt's own version (1.0 or 1.1); a supplied spec must be complete or it is refused. */
export function receiptSemanticErrors(
  receipt: ConsensusReceipt | ConsensusReceipt11,
  spec?: ConsensusReceiptCanonicalizationSpec,
  options?: { frameworkAsOf?: string },
): string[];

/** One embedded signature's read-time verdict. */
export interface ConsensusReceiptSignatureVerdict {
  memberId: string;
  verified: boolean;
}

/**
 * The body served by `GET ROUTES.swarm.sessionConsensusReceipt` (issue #754),
 * unchanged from production v0.5.4.
 *
 * NOT the body of `ROUTES.swarm.sessionConsensusReceiptCanonical`, which serves
 * the BARE canonical receipt (the keccak256 preimage minus its pinned domain
 * prefix, as `application/json`). This envelope's keccak256 is not
 * `payloadDigest`.
 *
 * `verified` is RECOMPUTED on every request — it is not a stored column. A
 * receipt with one bad embedded signature, one failed invariant, or a payload
 * that no longer canonicalizes to `canonicalBytes` is served with
 * `verified: false` and the reasons stated, never withheld and never passed off
 * as valid.
 */
export interface SwarmConsensusReceiptResponse {
  sessionId: string;
  subjectId: string;
  schemaVersion: string;
  publishedAt: string;
  receipt: ConsensusReceipt;
  /** The exact canonical bytes an on-chain digest commits to, domain prefix and trailing newline included. */
  canonicalBytes: string;
  verified: boolean;
  signatures: ConsensusReceiptSignatureVerdict[];
  /** Empty iff `verified`. */
  unverifiedReasons: string[];
}
