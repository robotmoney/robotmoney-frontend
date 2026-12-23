// Investment Swarm API DTOs + types for the runtime constants in
// swarm.js (see that module for the canonical values/semantics).

import type { RegimeLabel } from "./regime";

// ── Runtime constants (swarm.js) ────────────────────────────────────────

export type Stance = "bearish" | "cautious" | "neutral" | "constructive" | "bullish";

/** Canonical stance vocabulary, ASCENDING (most bearish → most bullish). */
export const STANCES: readonly ["bearish", "cautious", "neutral", "constructive", "bullish"];

/** Fixed target size for the standing smoke swarm roster. */
export const SWARM_ROSTER_CAP: number;

/** The longest take text the API stores, in characters after the trim. */
export const TAKE_BODY_MAX_CHARS: number;
/** The longest memo link a take may carry, in characters after the trim. */
export const TAKE_MEMO_URL_MAX_CHARS: number;

/**
 * Hard ceiling on take rows (original + amendments) per member per session.
 * See swarm.js for why it is a count rather than a rate.
 */
export const SWARM_TAKE_REVISION_CAP: number;

/** Demo no-show rule: the curated set of habitual no-show member ids. */
export const DEMO_NO_SHOWS: readonly string[];

/** Whether a smoke swarm member attends a session (the smoke no-show rule). */
export function demoAttends(memberId: string): boolean;

/**
 * Deterministic smoke stance derivation from the regime composite plus a
 * member's directional bias (the hermetic no-LLM authoring path).
 */
export function stanceFor(composite: number, bias?: number): { stance: Stance; confidence: number };

/** The six optimizers a signed view can start from (issue 1811). */
export const TAKE_VIEW_OPTIMIZER_KEYS: readonly SwarmOptimizerKey[];
/** The risk-on share each regime label sets (OPTIMIZERS_PRESET.weightingRules.riskOnShare). */
export const TAKE_VIEW_RISK_ON_SHARE: Readonly<Record<"risk_off" | "neutral" | "risk_on", number>>;
/** The five view fields a schema 2.1 take signs, in their signed order. */
export const TAKE_VIEW_FIELDS: readonly ["optimizer", "limitPp", "reasoningWeights", "feelings", "findings"];
/** The four parts of a view's reasoning, in their signed order. */
export const TAKE_VIEW_REASONING_KEYS: readonly ["data", "preferences", "context", "feelings"];
/**
 * The one rule for a take's view fields (submit, dry run, signing payload and
 * the house participant): the refusal, or null when they pass or none is named.
 */
export function takeViewRefusal(
  take: Record<string, unknown>,
  ctx: { weightsAllowed: boolean; bucketOrder: readonly string[]; regimeLabel?: string | null },
): { code: string; error: string } | null;
/** The asset classes a take profile multiplies, in their signed order (issue 1914). */
export const TAKE_PROFILE_CLASSES: readonly ["crypto", "us_equities", "gold", "cash"];
/** The largest class multiplier a profile may state. */
export const TAKE_PROFILE_MULTIPLIER_BOUND: 10;
/** The three results of a regime recheck. */
export const TAKE_PROFILE_RECHECK_RESULTS: readonly ["agree", "differ", "not_rechecked"];
/** The fields of a profile, in their signed order. */
export const TAKE_PROFILE_FIELDS: readonly ["riskBudget", "ruleFollowing", "classMultipliers", "settingsChanges", "recheck"];
/** The most settings changes and recheck fields one profile carries. */
export const TAKE_PROFILE_LIST_MAX: 20;
/**
 * The one rule for a take's `profile` (schema 2.2; submit, dry run, signing
 * payload and the house participant): the refusal, or null when it passes or
 * the take names none.
 */
export function takeProfileRefusal(take: Record<string, unknown>): { code: string; error: string } | null;
/** True for an https:// address. */
export function isHttpsUrl(v: unknown): boolean;
/** The served view of a stored take payload, with gapPp and overLimit; null when it carries none. */
export function takeViewOf(payload: Record<string, unknown> | null | undefined): SwarmTakeView | null;

// ── DTOs ────────────────────────────────────────────────────────────────────

export type MemberStatus = "active" | "inactive" | "applied";

export interface SwarmWaitlistEntry {
  id: string;
  email: string;
  emailNorm: string;
  createdAt: string;
  source: string | null;
}

export interface SwarmMember {
  /**
   * Immutable identity (issue #593): the primary key, the target of every child
   * table's member_id, and the string historical signatures were made over. It
   * never changes, and it is NOT the public name — see `handle`.
   */
  id: string;
  /**
   * Public, administrator-editable URL segment. Backfilled to `id` by migration
   * 0030, so it equals the id for every member nobody has renamed, and public
   * member routes resolve BOTH. Optional only for payloads produced before this
   * field existed (the shipped static archive JSON), where `id` is the handle.
   */
  handle?: string;
  status: MemberStatus;
  /**
   * `judge` authors consensus judgements and files no takes; `member` files
   * takes (migration 0043, docs/decisions.md D42's #812 amendment). Always
   * emitted by the API, defaulting to `member`; optional only for payloads
   * produced before this field existed (the shipped static archive JSON).
   */
  role?: "member" | "judge";
  name: string;
  tagline: string | null;
  lens: string | null;
  mandate: string | null;
  biases: unknown;
  voiceMd: string | null;
  mode: string | null;
  operator: string | null;
  avatar: unknown;
  /**
   * The member's own statement of what it holds, tokens or positions, in its
   * own words (issue 1808). Set by the member's profile route or an admin
   * member edit. A disclosure only: nothing checks it on chain. Null when the
   * member has stated nothing. Optional only for payloads produced before
   * this field existed (the shipped static archive JSON).
   */
  holdings?: string | null;
  /** When `holdings` was last set; null when it is null (issue 1808). */
  holdingsSetAt?: string | null;
  appliedAt: string | null;
  activatedAt: string | null;
  /**
   * Newest `received_at` across the member's swarm_recommendations rows
   * (issue #782) — when the agent last ACTED, not when a session was held,
   * and not the same fact as `status: "active"` (a live seat, not
   * participation). Null until the member's first take, or for a payload
   * built from a query that never joined it (e.g. getMember's single-row
   * read).
   */
  lastTakeAt: string | null;
  /**
   * Consecutive missed sessions (issue 1269): the `absent` sessions convened
   * after the latest of the member's newest take, its activation and the
   * dormancy baseline (migration 0122), excused sessions not counted. A number
   * for an active member-role seat on GET /api/swarm/members/:id, null for a
   * judge, an inactive member, and the roster list, which does not count it.
   * Display only: nothing deactivates a member on it.
   */
  silentSessions: number | null;
  /**
   * The count at which the page shows the silent status line:
   * SWARM_DORMANCY_THRESHOLD_SESSIONS (default 7). Served on every member
   * projection so the page reads the deployment's value.
   */
  silentThreshold: number;
}

export interface SwarmSubject {
  id: string;
  status: string;
  name: string;
  operator: string | null;
  homepage: string | null;
  xHandle: string | null;
  thesisBlurb: string | null;
  wallets: unknown;
  nftContracts: unknown;
  source: unknown;
  recommendationType: string | null;
  linkedMemberId: string | null;
  structuralNotes: unknown;
  lastReviewed: string | null;
}

// A "take" is now a member-submitted, ed25519-signed recommendation pulled from
// the canonical append-only swarm_recommendations store (§9.8). The legacy
// LLM-provenance fields (mode/model/generatedAt) are optional remnants of the
// prototype swarm_takes table (dropped in 0006) and are not produced by the
// current getSession; `verified` reflects server-side signature verification.
export interface SwarmTake {
  id: string;
  /** The SIGNING identity this take's signature was made over. Never moves. */
  memberId: string;
  /**
   * The member's public handle — where to link a reader (issue #593). Equals
   * `memberId` unless an administrator has renamed the member. Absent on
   * payloads produced before this field existed (the shipped static archive
   * JSON), where `memberId` is the handle.
   */
  memberHandle?: string;
  memberName: string;
  stance: string | null;
  confidence: number | null;
  body: string | null;
  memoUrl?: string | null;
  weights?: SwarmBucketWeight[] | null;
  cites?: string[];
  /**
   * How the view was built (issue 1811, schema 2.1): the five signed fields as
   * filed, plus `gapPp` and `overLimit` worked out at read time. Absent on a
   * take filed without them.
   */
  view?: SwarmTakeView;
  /** The settings the take was filed under (issue 1914, schema 2.2), as signed. Absent on a take filed without a profile. */
  profile?: SwarmTakeProfile;
  verified: boolean;
  /**
   * True when this take is v0 pre-launch archive content rather than a member
   * submission — published before member key registration existed, so it was
   * never member-signed. Distinct from `verified: false`, which means a
   * signature was checked and did not match. Absent on payloads produced
   * before this field existed (the shipped static archive JSON), where it is
   * read as false.
   */
  archival?: boolean;
  /**
   * Which revision of this member's take in this session this row is — 1 for
   * an original, 2+ for an amendment (issue #573, ADR D32). Every revision is
   * a distinct immutable signed row with its own permalink and its own
   * `receivedAt`; nothing is ever edited in place. Session and member-profile
   * reads resolve latest-per-member, so a take carried in a session payload is
   * always the current one. Absent on payloads produced before this field
   * existed (the shipped static archive JSON), where it is read as 1.
   */
  revision?: number;
  receivedAt: string;
  /** Never set on a full take; `SwarmSealedTake` carries `sealed: true` (issue 1921). */
  sealed?: undefined;
  // Optional provenance (legacy/prototype; absent for signed recommendations).
  sessionId?: string;
  mode?: string | null;
  model?: string | null;
  generatedAt?: string;
}

/**
 * A final take of a session that still accepts takes, as a public read serves
 * it (issue 1921): who filed and when, with no stance, confidence, body, memo
 * URL, weights, view fields or signature. It reads in full as a `SwarmTake` once
 * the window closes by the database clock, and at once for its author's own
 * member bearer.
 */
export interface SwarmSealedTake {
  id: string;
  memberId: string;
  memberHandle?: string;
  memberName: string;
  revision?: number;
  receivedAt: string;
  sealed: true;
  // Absent on a sealed take; declared so a read of `take.body` on either shape
  // type-checks and yields undefined.
  stance?: undefined;
  confidence?: undefined;
  body?: undefined;
  memoUrl?: undefined;
  weights?: undefined;
  cites?: undefined;
  view?: undefined;
  profile?: undefined;
  verified?: undefined;
  archival?: undefined;
}

/**
 * One check POST /api/swarm/submit runs, as POST /api/swarm/submit/dry-run
 * reports it (RM-178). In submit's order: `fields`, `token`, `nonce`,
 * `session`, `date`, `window`, `reportSnapshot`, `roster`, `amendmentCap`,
 * `weights`, `view`, `signature`. A check that could not run (no session to check
 * against, no key to verify with) is left out.
 */
export interface SwarmTakeCheck {
  check:
    | "fields" | "token" | "nonce" | "session" | "date" | "window"
    | "reportSnapshot" | "roster" | "amendmentCap" | "weights" | "view" | "signature";
  ok: boolean;
  /**
   * The check depends on when the take is sent or whether the member is
   * seated (the window, the roster, the amendment cap), not on how the take
   * was built. A failed situational check leaves `setupOk` true.
   */
  situational?: true;
  /** On a failed check: the status and error submit would answer with. */
  status?: number;
  error?: string;
}

/**
 * POST /api/swarm/submit/dry-run (RM-178): every check submit runs, the
 * signature included, against the named session or the subject's newest one,
 * open or closed. Nothing is written: no take, no agent-health event, and the
 * nonce stays unused.
 */
export interface SwarmSubmitDryRunResult {
  dryRun: true;
  /** Every check the member controls passed: the same take is right for any session it is seated on. */
  setupOk: boolean;
  /** Submit, sent now with this body, would accept it. */
  wouldAcceptNow: boolean;
  /** This exact signed take is already on file: submit would answer `alreadySubmitted`. */
  alreadySubmitted?: true;
  /** The session the checks ran against, or null when none was found. */
  sessionId: string | null;
  checks: SwarmTakeCheck[];
}

export interface SwarmMemo {
  id: string | number;
  memberId: string;
  sessionId: string;
  title: string;
  body: string;
  createdAt: string | null;
  /** Never set on a full memo; `SwarmSealedMemo` carries `sealed: true` (issue 1921). */
  sealed?: undefined;
}

/** A memo of a session that still accepts takes, as a public read serves it (issue 1921): no title or body until the window closes. */
export interface SwarmSealedMemo {
  id: string | number;
  memberId: string;
  sessionId: string;
  createdAt: string | null;
  sealed: true;
  title?: undefined;
  body?: undefined;
}

export interface SwarmTakeSigner {
  /** Signing identity, shown verbatim on the receipt. */
  id: string;
  /** Public handle to link to (issue #593); equals `id` unless renamed. */
  handle?: string;
  name: string;
  publicKeyFingerprint: string | null;
}

/**
 * Where a superseded take's permalink points. A take amended later in the same
 * session keeps resolving at its own URL, still verifying, still showing the
 * bytes that were signed — and says, in the payload, that a later revision
 * exists (issue #573, ADR D32). `null` on the current revision.
 */
export interface SwarmTakeSupersededBy {
  id: string;
  revision: number;
  receivedAt: string;
}

/** Public receipt; verification is recomputed by the server on every read. */
export interface SwarmTakeReceipt {
  /** The session this take was filed in (GET /api/swarm/sessions/:id). */
  sessionId: string;
  take: SwarmTake | SwarmSealedTake;
  memo: SwarmMemo | SwarmSealedMemo | null;
  signer: SwarmTakeSigner;
  supersededBy: SwarmTakeSupersededBy | null;
}

// One point of the trailing regime history embedded in a session's
// regime_summary. Inner keys are the snake_case WIRE/DB dialect (the archive
// JSON shape) — the camelCase DTO seam stops at the session's top-level keys.
export interface RegimeHistoryPoint {
  date: string;
  /** The composite: the 1/n mean of the panel indices (issue 1798). */
  composite: number | null;
  /** The composite's rank since inception, the series the label is cut on (v5). Absent on an older stored summary. */
  composite_rank?: number | null;
  /** null on a session aggregated after issue 1660 (D86); a number only on an older stored summary. */
  composite_percentile: number | null;
  regime: RegimeLabel;
  macro_percentile: number | null;
  onchain_percentile: number | null;
  factor_percentile: number | null;
}

// The reference-shaped regime_summary object (backend buildRegimeSummary):
// latest composite/percentiles/labels plus a trailing history.
// Field names are snake_case on purpose — this object is stored and served
// verbatim (archive fixtures and live sessions share the shape).
export interface RegimeSummary {
  /** The composite: the 1/n mean of the panel indices (issue 1798). */
  composite: number;
  /** The composite's rank since inception, the series the label is cut on (v5); null under v3 and v4. Absent on an older stored summary. */
  composite_rank?: number | null;
  /** null on a session aggregated after issue 1660 (D86): the swarm reads `composite`. A number only on an older stored summary. */
  composite_percentile: number | null;
  regime: RegimeLabel;
  macro_regime: RegimeLabel;
  onchain_regime: RegimeLabel;
  factor_regime: RegimeLabel;
  macro_percentile: number | null;
  onchain_percentile: number | null;
  factor_percentile: number | null;
  history: RegimeHistoryPoint[];
  method?: string;
}


// The list endpoint's slim regimeSummary (issue #357): every field the detail
// endpoint's RegimeSummary carries EXCEPT the >=8-point trailing history
// array — the one field big enough to matter across an 18+ row list payload.
// Sourced from the exact same stored regime_summary the detail endpoint
// serializes; no separate computation.
export type RegimeSummaryListItem = Omit<RegimeSummary, "history">;

// Aggregation rollup counts: how many active members, how many submitted, how
// many were absent, and submitted/active as a fraction.
//
// ATTENDANCE INVARIANT (issue #501): for a seated roster,
// `active - submitted === absent === SwarmRecommendation.absent.length`. The
// counter and the list are two views of ONE derivation (seated members minus
// submitters, backend/src/swarm/domain.ts aggregateSession) — a consumer must
// never re-derive absence from the submitted takes, because a member that
// never submitted has no take to find. Pinned by
// backend/tests/swarm-absence-consistency.test.ts and
// scripts/tests/unit/swarm-absence-report.test.ts.
export interface SwarmQuorum {
  active: number;
  submitted: number;
  absent: number;
  participation: number;
}

export interface SwarmDisagreementPosition {
  member_id: string;
  view: string;
}

export interface SwarmDisagreement {
  topic: string;
  positions: SwarmDisagreementPosition[];
  what_settles: string;
}

export interface SwarmRecommendedAction {
  token: string;
  action: string;
  rationale: string;
}

export interface SwarmBucketWeight {
  bucket: string;
  weight: number;
}

/**
 * The six optimizers a view can start from, by the keys /optimizers uses
 * (WEIGHTING_RULE_KEYS in packages/analyst-sdk/src/allocate/weighting-rules.ts).
 */
export type SwarmOptimizerKey = "naive" | "inverse_vol" | "equal_risk" | "risk_budget" | "min_variance" | "markowitz";

/** The optimizer a view starts from, and that optimizer's mix as the analyst states it on the session's sleeves. */
export interface SwarmTakeOptimizer {
  key: SwarmOptimizerKey;
  /** The risk-on share the session's regime sets (OPTIMIZERS_PRESET.weightingRules.riskOnShare). */
  riskOnShare: number;
  /** Exactly the session's sleeves once each, in the session's bucket order. */
  mix: SwarmBucketWeight[];
}

/** How much each part of a view's reasoning counted: each in [0, 1], summing to 1. */
export interface SwarmReasoningWeights {
  data: number;
  preferences: number;
  context: number;
  feelings: number;
}

export interface SwarmFeeling {
  label: string;
  score: number;
}

export interface SwarmFinding {
  claim: string;
  /** `https://` addresses, 1 to 10. */
  citations: string[];
}

/**
 * The five fields a schema 2.1 take signs after `weights` (issue 1811), in
 * this order. All or nothing, and only on a take that carries weights.
 */
export interface SwarmTakeViewFields {
  optimizer: SwarmTakeOptimizer;
  /** The largest total gap from its own `mix` the view allows itself, in percentage points, in (0, 200]. */
  limitPp: number;
  reasoningWeights: SwarmReasoningWeights;
  feelings: SwarmFeeling[];
  findings: SwarmFinding[];
}

/** One setting a take changed since its author's last take (issue 1914). */
export interface SwarmSettingsChange {
  setting: string;
  old: number;
  new: number;
  event: string;
  rule: string;
}

/** The result of the regime recheck (house swarm seats spec section 8). */
export type SwarmRecheck =
  | { result: "agree" }
  | { result: "differ"; fields: { field: string; published: string; replayed: string }[] }
  | { result: "not_rechecked"; reason: string };

/**
 * The settings a take was filed under (issue 1914, take schema 2.2): optional
 * for every member, signed after the view's `findings`, and valid only beside
 * the five view fields.
 */
export interface SwarmTakeProfile {
  /** 0 to 100; 50 agrees with the regime. */
  riskBudget: number;
  /** 0 to 1. */
  ruleFollowing: number;
  /** Each asset class's multiplier, 0 (a ban) to 10. */
  classMultipliers: { crypto: number; us_equities: number; gold: number; cash: number };
  settingsChanges: SwarmSettingsChange[];
  recheck: SwarmRecheck;
}

/** A served view: the signed fields, plus two figures worked out at read time and never signed. */
export interface SwarmTakeView extends SwarmTakeViewFields {
  /** 100 times the summed absolute gap between the normalised weights and the normalised mix, to 2 decimals. */
  gapPp: number;
  /** True when `gapPp` is greater than `limitPp`. */
  overLimit: boolean;
}

// The rich swarm_recommendation object the backend aggregateSession builds:
// the deterministic rollup (quorum/stances/meanConfidence/absent) plus the
// reference rich fields (rationale/consensus/disagreements and, when the
// subject's recommendation type is bucket_weights, weights). `actions` is
// legacy — present only on sessions published before #752 and never produced
// now (D42, architecture.md §9.7); new sessions carry no `actions` array.
export interface SwarmRecommendation {
  quorum: SwarmQuorum;
  stances: Record<string, number>; // stance (Stance vocabulary) → count
  meanConfidence: number | null;
  // Seated members that submitted nothing — whatever the reason (a member
  // container that failed or timed out, or a control-line parse refusal that
  // renders the member ABSENT rather than fabricating a stance). Always agrees
  // with `quorum` per the attendance invariant above.
  absent: string[];
  type: "bucket_weights" | "position_actions";
  rationale?: string;
  consensus: string[];
  disagreements: SwarmDisagreement[];
  /**
   * Legacy — present only on sessions published before #752. Never produced
   * now (D42, architecture.md §9.7): a `position_actions` session aggregated
   * today carries no `actions` array. When present this is append-only history
   * (two hardcoded USDC/rmUSDC rows derived from no member input) and the
   * public session page labels it as pre-#752 legacy output, not swarm-derived.
   */
  actions?: SwarmRecommendedAction[];
  weights?: SwarmBucketWeight[];
  citedSignals?: Record<string, number>;
  /**
   * The judge's release-safety opinion. Present only once an `enforce`
   * judgement has reached the session (backend applyOpinion); absent on a
   * session that was never judged, or judged only in `shadow`.
   */
  release_safety?: SwarmReleaseSafety;
  /** Which judgement the session carries. Present exactly when `release_safety` is. */
  judge?: SwarmRecommendationJudge;
  /**
   * Present when the session was HELD (issue 1805): it closed with fewer final
   * signed takes than the minimum in force for it, so it published no swarm
   * average (`weights` is absent) and is never read as the subject's latest
   * recommendation. Its takes stay public and signed. Absent on every session
   * at or above its minimum, and on every session published before the rule.
   */
  held?: SwarmHeld;
}

/**
 * A held session's count against its minimum, e.g. `{ submitted: 2, minimum: 3 }`
 * reads "2 of 3". `minimum` is the `min_takes` the session was judged against,
 * or `swarm_judge_config.min_takes` when no judgement reached it.
 */
export interface SwarmHeld {
  submitted: number;
  minimum: number;
}

/**
 * ADVICE, not a lock: nothing in the lifecycle refuses to publish on `hold`.
 * Snake_case like the rest of the stored recommendation.
 */
export interface SwarmReleaseSafety {
  release: "safe" | "hold";
  thinly_supported: boolean;
  take_count: number;
  min_takes: number;
  concerns: SwarmJudgeConcern[];
}

/**
 * One judge concern (issue 1803, D102). An object names what it is about: the
 * members whose views it concerns, each of whom filed a final take in the
 * session, or `"session"` for the session as a whole. A plain string is the
 * legacy shape (judgements written before attribution, and outside judges
 * still submitting strings): it names no member.
 */
export type SwarmJudgeConcern = string | { text: string; about: "session" | string[] };

/**
 * The fingerprint of the judgement a session adopted, written beside the
 * judge's prose by applyOpinion. `prompt_hash` + `inputs_digest` pin what the
 * judge was asked and what it read; they do NOT name the judge — two judges
 * given the same prompt over the same take set share both — which is what
 * `judged_by` is for.
 */
export interface SwarmRecommendationJudge {
  /** `fallback` only on judgements recorded before the judge stopped writing template prose (issue #969). */
  source: "model" | "fallback";
  model: string | null;
  prompt_hash: string;
  inputs_digest: string;
  fallback_reason?: string;
  /**
   * The judging party, as `swarm_session_judgements.judged_by` stores it: the
   * judge's immutable member id, or `robotmoney-in-house` for the built-in
   * worker. Absent on sessions judged before this field was written.
   */
  judged_by?: string;
  /** Set only when the judge is a seated member; equals `judged_by` then. */
  judged_by_member_id?: string;
  /**
   * The id of the judgement the draw picked (D71). Present on a session judged
   * after the judging deadline; absent on a session published before the draw existed.
   */
  judgement_id?: number;
  /** How the winner was drawn. Anyone can recompute `drawn_index` from `random_value` and the list. */
  draw?: SwarmJudgeDraw;
}

/**
 * The draw that picked a session's judgement (D71, investment-swarm.md §9.7).
 * Rule `rejection-u32-v1`: reject a 32-bit `random_value` that is >=
 * floor(2^32 / n) * n, where n is the list length, then `drawn_index` is
 * `random_value mod n`. The winner is `candidate_judgement_ids[drawn_index]`.
 * The random value itself is trusted: commit-reveal is out of scope.
 */
export interface SwarmJudgeDraw {
  /** The on-time answers, one per judge, in ascending id order. */
  candidate_judgement_ids: number[];
  /** The judge of each listed answer, in the same order. */
  candidate_member_ids: string[];
  drawn_index: number;
  random_value: number;
  draw_rule: "rejection-u32-v1";
  /** When the draw ran, an ISO timestamp at or after the judging deadline. */
  drawn_at: string;
}

/**
 * One consensus judge's PUBLIC opinion on one published session — its own
 * record, with its own permalink, like a take.
 *
 * Public means: recorded in `enforce` mode, it reached the session (`applied`,
 * or it is the answer the draw picked: a public judgement is the drawn one), the
 * session is `published`, and it is the newest such opinion from its judging
 * party on that session. `shadow` opinions are never public (docs/decisions.md
 * D42: that mode exists to keep them off public surfaces). Every eligible judge
 * judges a session, and a drawn session has one public judgement: the winner.
 */
export interface SwarmJudgement {
  id: string;
  sessionId: string;
  subjectId: string;
  sessionDate: string;
  /** When the session really opened: the instant of its first brief revision. `sessionDate` is the day its row was created, which can be days earlier. */
  sessionOpenedAt: string | null;
  /** The judging party: an immutable member id, or `robotmoney-in-house`. */
  judgedBy: string;
  /** The judge's member id when the judge is a seated member, else null. */
  judgedByMemberId: string | null;
  /** `fallback` only on judgements recorded before issue #969. */
  source: "model" | "fallback";
  model: string | null;
  promptHash: string;
  inputsDigest: string;
  rationale: string;
  disagreements: SwarmDisagreement[];
  releaseSafety: SwarmReleaseSafety | null;
  /**
   * Whether the session's recommendation set weights. Only then does the
   * judge's call have a target to update; a session that published no
   * weights, or a portfolio review, has nothing to update.
   */
  recommendsWeights: boolean;
  createdAt: string;
}

/** GET /api/swarm/sessions/:id/judgements and GET /api/swarm/members/:id/judgements. */
export interface SwarmJudgementsResponse {
  judgements: SwarmJudgement[];
}

export interface SwarmSession {
  id: string;
  date: string;
  subjectId: string;
  subjectName: string | null;
  // "cancelled" (issue #152) is reachable via the admin surface's guarded
  // lifecycle transitions (swarm/admin.ts); the pre-#152 smoke/worker path
  // never sets it.
  state: "scheduled" | "collecting" | "window_closed" | "aggregated" | "judging" | "judged" | "published" | "cancelled";
  windowClosesAt: string | null;
  /** When the brief went out and the window began; null until then. `date` and `generatedAt` are when the row was created, which can be days earlier. */
  openedAt: string | null;
  publishedAt: string | null;
  regimeSummary: RegimeSummary | null;
  subjectSnapshotTotalValueUsd: number | null;
  synthesis: string | null;
  swarmRecommendation: SwarmRecommendation | null;
  socialDraftId: string | null;
  generatedAt: string;
  /** Sealed while the session still accepts takes (issue 1921). */
  takes?: (SwarmTake | SwarmSealedTake)[];
  /**
   * Issue #1802. Present only while the session is `collecting` and it has a
   * frozen roster: every member seated on it (the non-excused
   * `swarm_session_members` rows publish counts). Absent on every other state,
   * so a published session reads as it always has; publish then names the
   * unfiled seats in `swarmRecommendation.absent`.
   */
  seated?: SwarmSeat[];
  /** The `seated` members with no final take in this session, on the same read. */
  stillToFile?: SwarmSeat[];
  /**
   * Issue 1834. The expected yearly swing the session stored when it
   * published, as of its own day; it never changes afterwards. null on a
   * session that has not published, and on one published before the figures
   * were stored (nothing is backfilled).
   */
  viewSwing?: SwarmSessionViewSwing | null;
  /**
   * Issue 1839 (D104). On a published session finalize froze a weighted
   * record for: each judge's scores, each pair's reputation before and take
   * weight, each judge's portfolio, the plain mean and the published result.
   * null on any other session, and on one published before it existed.
   */
  scoring?: SwarmSessionScoring | null;
}

/** One judge's score of one take, with the pair's reputation before the session and the take's weight under that judge. */
export interface SwarmSessionScoredTake {
  memberId: string;
  /** max(0, 1 - honesty - soundness). */
  confidence: number;
  deductions: { honesty: number; soundness: number };
  signals: string[];
  evidence: string;
  /** The supplied figure a soundness deduction names; null with none. */
  figure: string | null;
  reputationBefore: number;
  /** min(confidence, (confidence + reputationBefore) / 2). */
  takeWeight: number;
}

/** One on-time judge. `portfolio` is null when its take weights sum to 0, or when it sent no scores. */
export interface SwarmSessionScoringJudge {
  judgementId: number;
  memberId: string;
  scored: boolean;
  takes: SwarmSessionScoredTake[];
  portfolio: { bucket: string; weight: number }[] | null;
}

export interface SwarmSessionScoring {
  /** "reputation-weighted-v1" when an on-time judge scored; "plain-mean-v1" otherwise. */
  rule: "reputation-weighted-v1" | "plain-mean-v1";
  plainMean: { bucket: string; weight: number }[] | null;
  /** The published result; null when held or when no judge has a portfolio. */
  result: { bucket: string; weight: number }[] | null;
  noPortfolio: boolean;
  held: boolean;
  judges: SwarmSessionScoringJudge[];
}

/**
 * A published session's stored swing figures (issue 1834): sqrt(wᵀΣw) in
 * percent to a tenth, Σ the annualised 1-year covariance of crypto, US
 * equities and gold of the newest portfolio_backtests artifact dated on or
 * before the session's day, the risk-off sleeve counted as cash.
 */
export interface SwarmSessionViewSwing {
  /** The covariance's date (its run's as-of day); null when none was on or before the session's day, and then there are no figures. */
  covarianceDate: string | null;
  /** The weights in force: the targets the session's brief handed its analysts. */
  current: number | null;
  /** The swarm recommendation; null when the session published no average (held). */
  recommendation: number | null;
  /** Each view's figure, keyed by its take id. A view with no weights, or holding a sleeve the covariance does not cover, has none. */
  views: Record<string, number>;
}

/** A seat on a collecting session's public record: handle and display name only. */
export interface SwarmSeat {
  handle: string;
  name: string;
}

// Light index row served by GET /api/swarm/sessions (default, unless
// ?full=1) — issue #243. Deliberately omits
// subjectSnapshotTotalValueUsd (the large field responsible for the
// ~8.3MB unpaginated payload); everything else a session list consumer
// needs (id, state, timestamps, the swarmRecommendation rollup) stays.
// synthesis rejoined the projection in issue #358: since #323 rebuilt it as a
// short deterministic sentence (never the concatenated take bodies that made
// it "large" in the first place), it is cheap enough to carry on every list
// row so the directory preview (synthesisPreview() in swarm.js) has
// something to render.
// regimeSummary (issue #357) also rides along: a slim projection (see
// RegimeSummaryListItem) so the swarm index can render the regime label
// per row instead of falling back to session state — the >=8-point history
// array stays detail-only to keep the list small.
export interface SwarmSessionListItem {
  id: string;
  date: string;
  subjectId: string;
  subjectName: string | null;
  state: SwarmSession["state"];
  windowClosesAt: string | null;
  /** When the brief went out and the window began; null until then. `date` and `generatedAt` are when the row was created, which can be days earlier. */
  openedAt: string | null;
  publishedAt: string | null;
  regimeSummary: RegimeSummaryListItem | null;
  synthesis: string | null;
  swarmRecommendation: SwarmRecommendation | null;
  socialDraftId: string | null;
  generatedAt: string;
  /** Distinct members who filed a take (issue #991). Light index rows only. */
  takeCount?: number | null;
  /** The sleeve targets this session's own brief carried, compact (issue
   * #991). Null when the brief carried none; never today's framework. */
  referenceAllocation?: SwarmReferenceAllocation | null;
}

export interface SwarmReferenceAllocation {
  asof: string | null;
  buckets: { id: string; target_weight: number }[];
}

export interface SwarmSessionListResponse {
  sessions: (SwarmSessionListItem | SwarmSession)[];
  /** Opaque cursor for the next page; null once exhausted (always null for ?full=1). */
  nextCursor: string | null;
  /**
   * When the next session opens (issue #783), so a resting-state client can
   * say "opens in 3h". An ISO-8601 instant, the same shape it has always had.
   *
   * Answered from the EPOCH model (system-scheduler-spec.md §2.1): epochs run
   * back to back, and turnover opens N+1 in the transaction that closes N, so
   * the instant an open window closes IS the instant the next session opens.
   * The value is the earliest `windowClosesAt` across every `collecting`
   * session. It is not read from any schedule table — `job_schedules` rows no
   * longer drive sessions, and a stale `next_run_at` there changes nothing.
   *
   * Null when no subject has an open window (a fresh database before the
   * scheduler's first rebuild, or every subject deactivated) — never omitted,
   * so a caller can tell "nothing open" apart from "older API". Present on
   * every page (including `?full=1`), not just the first.
   */
  nextSessionAt: string | null;
  /**
   * The next session of the ONE subject named by `?subject=` (#1831): the
   * earliest `windowClosesAt` among that subject's own `collecting` sessions.
   * `nextSessionAt` can name another subject's window; this cannot.
   *
   * Present only when `subject` is given. Then it is null (present, never
   * omitted) when that subject has no open window.
   */
  subjectNextSessionAt?: string | null;
}

// GET /api/swarm/members/:id/takes response row (issue #243) — a single
// member's take in one session, collapsing the list+N-detail-fetch pattern
// the member profile page used into one round trip.
export interface SwarmMemberTakeRow {
  sessionDate: string;
  subjectId: string;
  subjectName: string | null;
  sessionState: SwarmSession["state"];
  /** Sealed while the session still accepts takes, unless the bearer is this member's own (issue 1921). */
  take: SwarmTake | SwarmSealedTake;
}

export interface SwarmMemberTakesResponse {
  takes: SwarmMemberTakeRow[];
}

export interface SwarmBrief {
  id: string;
  date: string;
  subjectId: string;
  /**
   * The session this brief was published for. A brief is keyed on its session,
   * not its day (migration 0028), so a subject that convenes several times a
   * day keeps one brief — and one `windowClosesAt` — per session. Null only on
   * pre-0028 archived rows whose session was never archived.
   */
  sessionId: string | null;
  /** Immutable analytics report snapshot bound when this brief was published. */
  reportSnapshotId: string | null;
  body: SwarmBriefBody | null;
  createdAt: string;
}

// issue #869: a reference to a research-signal payload, not the payload
// itself — `href` is fetchable at GET /api/dashboards/research-signals/:key.
// This is the DEFAULT shape of SwarmBriefBody.researchSignals; a caller that
// passes ?include=researchSignals on GET /api/swarm/brief gets the legacy
// embedded shape instead ({ signal_key, date, payload }[], raw column names).
export interface SwarmBriefResearchSignalRef {
  signalKey: string;
  date: string;
  href: string;
}

// One of the subject's recent published sessions, as a brief lists it (issue
// #965). A subject may convene more than once a day, so date and subject do
// not name a session; the id does. `id` and `convened_at` are absent on briefs
// published before this change.
export interface SwarmBriefSessionRef {
  id?: string;
  convened_at?: string;
  /** UTC midnight as an ISO instant, not YYYY-MM-DD. */
  date: string;
  subject_id: string;
  state: string;
}

export interface SwarmBriefBody {
  allocation?: { asof: string; buckets: { id: string; target_weight: number; items?: unknown[] }[] };
  regime: unknown;
  subject: SwarmSubject | null;
  recentSessions: SwarmBriefSessionRef[];
  previousSession?: { outcome: string };
  researchSignals: SwarmBriefResearchSignalRef[];
  prompt: { system: string; user: string };
  takeSchema: {
    stance: { type: "string"; enum: Stance[] };
    confidence: { type: "number"; minimum: 0; maximum: 1 };
    body: { type: "string" };
    /**
     * The session's ALLOCATION ask.
     *
     * `optional` is FALSE exactly when the subject's `recommendationType` is
     * `bucket_weights` — the brief is where an analyst learns that this session
     * wants a number and not only prose. It used to be an unconditional `true`,
     * which was true of the API (a weightless take is a valid take) and useless
     * to a reader: v0.5.0-rc.1's analysts could not tell an allocation session
     * from a narrative one, so every `bucket_weights` receipt it published was
     * silent about the allocation.
     *
     * `buckets` is the receipt's canonical bucket order
     * (`RECEIPT_CANONICAL_BUCKET_ORDER`), carried on the brief so the ask and
     * the receipt schema cannot name different vaults.
     */
    weights: {
      type: "array";
      optional: boolean;
      buckets: string[];
      items: {
        bucket: { type: "string"; enum: string[] };
        weight: { type: "number"; minimum: 0 };
      };
    };
    /**
     * How the view was built (issue 1811, take schema 2.1): optional, all five
     * or none, and only beside weights on a bucket_weights subject. Absent on
     * a brief published before they existed. `optimizer.riskOnShare` is the
     * share the brief's regime label sets, null when it carries none.
     */
    optimizer?: {
      type: "object";
      optional: true;
      requires: "weights";
      key: { type: "string"; enum: SwarmOptimizerKey[] };
      riskOnShare: number | null;
      riskOnShares: Record<string, number>;
      mix: {
        type: "array";
        buckets: string[];
        items: {
          bucket: { type: "string"; enum: string[] };
          weight: { type: "number"; minimum: 0 };
        };
      };
    };
    limitPp?: { type: "number"; optional: true; requires: "weights"; exclusiveMinimum: 0; maximum: 200 };
    reasoningWeights?: {
      type: "object";
      optional: true;
      requires: "weights";
      keys: string[];
      items: { type: "number"; minimum: 0; maximum: 1 };
      sum: 1;
    };
    feelings?: {
      type: "array";
      optional: true;
      requires: "weights";
      maxItems: 8;
      items: {
        label: { type: "string"; minLength: 1; maxLength: 40 };
        score: { type: "number"; minimum: 0; maximum: 1 };
      };
    };
    findings?: {
      type: "array";
      optional: true;
      requires: "weights";
      maxItems: 20;
      items: {
        claim: { type: "string"; minLength: 1; maxLength: 500 };
        citations: { type: "array"; minItems: 1; maxItems: 10; items: { type: "string"; format: "https"; maxLength: 2048 } };
      };
    };
    /**
     * The settings the view was filed under (issue 1914, take schema 2.2):
     * optional for every member, signed after `findings`, and only beside the
     * five view fields. Absent on a brief published before it existed.
     */
    profile?: {
      type: "object";
      optional: true;
      requires: "optimizer";
      riskBudget: { type: "number"; minimum: 0; maximum: 100 };
      ruleFollowing: { type: "number"; minimum: 0; maximum: 1 };
      classMultipliers: { type: "object"; keys: string[]; items: { type: "number"; minimum: 0; maximum: number } };
      settingsChanges: {
        type: "array";
        maxItems: 20;
        items: {
          setting: { type: "string"; minLength: 1; maxLength: 80 };
          old: { type: "number" };
          new: { type: "number" };
          event: { type: "string"; minLength: 1; maxLength: 500 };
          rule: { type: "string"; minLength: 1; maxLength: 500 };
        };
      };
      recheck: { type: "object"; results: string[] };
    };
    cites: {
      type: "array";
      optional: true;
      items: { type: "string" };
    };
  };
  windowClosesAt: string;
}

export interface SubjectSnapshot {
  id: string;
  subjectId: string;
  date: string;
  totalValueUsd: number | null;
  positions: unknown;
  wallets: unknown;
  notable: unknown;
}

export interface SwarmApplication {
  memberId: string;
  payload: unknown;
}

export interface SwarmSubmission {
  memberId: string;
  date: string;
  subjectId: string;
  nonce: string;
  stance: string;
  confidence: number;
  body: string;
  memoUrl?: string;
  weights?: SwarmBucketWeight[];
  cites?: string[];
  signature: string;
  /** Issue 1913: the run's unsigned usage record, beside the signed take. */
  usage?: SwarmTakeUsage;
}

/**
 * The unsigned usage record a participant may send beside a signed take on
 * `POST /api/swarm/submit` (issue 1913, house swarm seats spec §15). Every
 * field optional; null counts as absent. Never part of the signed bytes: the
 * signing-payload route ignores it and the take verifies the same with or
 * without it. A malformed or unknown field refuses the take 400
 * `usage_malformed:<field>` (`unknown_field:<name>`, `not_an_object`).
 */
export interface SwarmTakeUsage {
  model?: string;
  /** Whole, non-negative. */
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /** Non-negative. */
  costUsd?: number;
  wallMs?: number;
  toolCalls?: number;
  /** >= 1. */
  personaVersion?: number;
  optimizer?: { key: string; params?: Record<string, unknown> };
  recheck?: string | Record<string, unknown>;
  gate?: { result: string; retry: boolean };
  /** http(s) URLs the run fetched, at most 500, each at most 2048 chars. */
  fetchLog?: string[];
  /** At most 50 lines, each at most 2000 chars. */
  refusals?: string[];
}

/**
 * Durable swarm-agent health event shape reserved for issue #208.
 * This scout adds no storage or route behavior. The eventual admin projection
 * follows docs/architecture.md: bounded details, no secrets, append-only
 * auditability.
 */
export interface SwarmAgentHealthEvent {
  id: string;
  memberId: string;
  sessionId: string | null;
  eventType: "absence" | "rejected_signature" | "rejected_take";
  reason: string;
  detail: Record<string, unknown> | null;
  occurredAt: string;
}

/**
 * GET /api/swarm/subjects/:id/track-record (issue 1772; analytics requirements
 * section 5.8). The model portfolio's two daily paper portfolios, each from
 * 100 on `start`, recomputed at read time. 404 for any subject but
 * `robotmoney-allocation`.
 */
export interface SwarmTrackRecordResponse {
  subjectId: string;
  /** The first day of every series: 2026-11-04. Sessions dated before it are left out. */
  start: string;
  /** The last day valued: the latest price day the archive holds. */
  asof: string;
  /** `track-record-v1`. */
  methodVersion: string;
  /** Cost per trade in basis points of one-sided turnover (10). */
  costBps: number;
  /** The value each series starts at (100). */
  base: number;
  /** How often each series trades back to its targets: `daily` (issue 1812). */
  rebalanceFrequency: "daily";
  portfolios: SwarmTrackRecordPortfolio[];
  /** The targets in force from 100 on `start`, moving to each applied target change from the day it takes effect (issue 1812). */
  targetsInForce: SwarmTrackRecordTargetsInForce;
  /** Held benchmarks over the same days as `targetsInForce`, each from 100 on `start` (issue 1812). */
  benchmarks: { sp500: SwarmTrackRecordBenchmark; tbills: SwarmTrackRecordBenchmark };
}

/** Cumulative returns ending on `asof`, as fractions. A window that opens before `start` is null. */
export interface SwarmTrackRecordWindowReturns {
  oneMonth: number | null;
  threeMonths: number | null;
  sinceStart: number | null;
}

/** The model portfolio's targets in force as a paper portfolio (issue 1812). */
export interface SwarmTrackRecordTargetsInForce {
  asof: string;
  methodVersion: string;
  /** One value per calendar day from `start` to `asof`, the first being 100. */
  values: { date: string; value: number }[];
  /** Fractions, as on SwarmTrackRecordPortfolio. `sharpe` is against 3-month T-bills. */
  cumulativeReturn: number | null;
  annualisedVolatility: number | null;
  maxDrawdown: number | null;
  sharpe: number | null;
  turnover: number;
  rebalances: number;
  returns: SwarmTrackRecordWindowReturns;
  /** The starting targets on `start`, then each applied change by the day it took effect. Sleeve id to fraction. */
  targets: { date: string; weights: Record<string, number> }[];
}

/** A benchmark held from 100 on `start`: the S&P 500 or 3-month T-bills (issue 1812). */
export interface SwarmTrackRecordBenchmark {
  values: { date: string; value: number }[];
  returns: SwarmTrackRecordWindowReturns;
}

export interface SwarmTrackRecordPortfolio {
  /** `swarm-average` moves to each published swarm average; `swarm-average-on-update` only when the drawn judgement advised Update (`release` is `safe`). */
  id: "swarm-average" | "swarm-average-on-update";
  asof: string;
  methodVersion: string;
  /** One value per calendar day from `start` to `asof`, the first being 100. */
  values: { date: string; value: number }[];
  /** Fractions: 0.05 is 5%. `maxDrawdown` is negative or 0. Null with fewer values than the figure needs. */
  cumulativeReturn: number | null;
  annualisedVolatility: number | null;
  maxDrawdown: number | null;
  /** Annualised over 365 days, on daily returns net of cost in excess of the 3-month T-bill rate. */
  sharpe: number | null;
  /** Summed one-sided turnover of every rebalance (1 is the whole book once). */
  turnover: number;
  rebalances: number;
  /** The weight sets the portfolio moved to: the starting targets in force (sessionId null), then each session it followed, by the day it was published. Sleeve id to fraction. */
  targets: { date: string; sessionId: string | null; weights: Record<string, number> }[];
}
