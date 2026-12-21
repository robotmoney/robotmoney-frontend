// Admin surface DTOs (issue #155, docs/architecture.md). Scoped to the
// overview projection, queue job/run/retry, schedule-toggle, and audit
// endpoints this issue owns. New endpoints use camelCase bodies; the
// pre-existing GET /api/admin/jobs|jobs/:id|runs keep their original
// snake_case row shape (backward compatible with the deployed admin UI) and
// only gain new optional scope/cursor fields.

export type AdminAlertLevel =
  | "not_run"
  | "running"
  | "degraded"
  | "failed"
  | "dead"
  | "stale"
  | "healthy";

export interface AdminAlert {
  level: AdminAlertLevel;
  source: string;
  message: string;
}

export interface AdminProductionKindHealth {
  // Retired analytics consumers plus every live projects.* pipeline — the
  // overview alerts on all of them (backend/src/admin/overview.ts
  // MONITORED_KINDS). Kept as a plain string so adding a monitored kind is not
  // a breaking DTO change.
  kind: string;
  lastJobId: number | null;
  lastJobStatus: string | null;
  lastRunStatus: string | null;
  lastRunStartedAt: string | null;
  lastRunFinishedAt: string | null;
  runningTooLong: boolean;
  alert: AdminAlertLevel;
}

export interface AdminRegimeStaleness {
  asof: string | null; // newest REAL raw observation date gating overall freshness (issue #398) — never the pipeline's forward-filled snapshot write date
  serverDate: string;
  ageDays: number | null;
  stale: boolean;
  thresholdDays: number;
  panelObservationDates: Record<string, string | null>; // per-panel newest real observation date, explaining the `stale` verdict
}

export interface AdminResearchFreshness {
  signalKey: string;
  latestDate: string | null;
  ageDays: number | null;
  stale: boolean;
}

export interface AdminEnabledSchedule {
  id: number;
  kind: string;
  cron: string;
  nextRunAt: string | null;
}

// The next epoch boundary (issue #1026): the earliest open window's close. It
// is read off the sessions, not the job queue — no queue job drives a session —
// so `jobId` is null, `kind` is "session.window_close" and `scopeId` names the
// session whose window closes.
export interface AdminNextSwarmEvent {
  jobId: number | null;
  kind: string;
  runAfter: string;
  scopeType: string | null;
  scopeId: string | null;
}

// Provenance + coverage of the committed v0 identity roster the projects
// directory is built from. `generatedAt`/`declaredProjectCount`/`checksumPrefix`
// are what the seed manifest declares; `activeProjectCount` is what is actually
// persisted and active. `error` non-null means the manifest cannot be read at
// all, so discovery cannot run.
export interface AdminRosterSeedHealth {
  generatedAt: string | null;
  ageDays: number | null;
  declaredProjectCount: number | null;
  checksumPrefix: string | null;
  activeProjectCount: number;
  error: string | null;
}

export interface AdminOverview {
  serverDate: string;
  queueCounts: Record<string, number>;
  production: AdminProductionKindHealth[];
  regime: AdminRegimeStaleness;
  research: AdminResearchFreshness[];
  enabledAnalyticsSchedules: AdminEnabledSchedule[];
  nextSwarmEvent: AdminNextSwarmEvent | null;
  rosterSeed: AdminRosterSeedHealth;
  alerts: AdminAlert[];
}

// ── Gap detector (issue #614 AC3) — GET /api/admin/gaps ─────────────────────
// One report per registered series (backend/src/ops/series-registry.ts).
// Interior gaps and a stale head are reported SEPARATELY: latest-point age
// alone was the only signal that existed pre-#614 and cannot distinguish "a
// hole in the middle of the series" from "the series just hasn't caught up
// to now yet".
export type AdminGapRemediationClass = "A" | "B" | "C";
export type AdminGapCadence = "daily" | "hourly";

export interface AdminGapReport {
  key: string;
  label: string;
  table: string;
  remediationClass: AdminGapRemediationClass;
  cadence: AdminGapCadence;
  seriesStart: string; // ISO
  expectedHead: string; // ISO — the latest slot that should exist by now
  headDate: string | null; // ISO — the latest slot actually observed; null = zero rows
  interiorGaps: string[]; // ISO slots missing strictly at-or-before the observed head
  interiorGapCount: number;
  staleHead: boolean;
  clean: boolean;
}

export interface AdminGapsResponse {
  series: AdminGapReport[];
}

// ── Queue jobs/runs (extended list — see routes.js for filter query params) ─
export interface AdminJobRow {
  id: number;
  kind: string;
  status: string;
  priority: number;
  attempts: number;
  max_attempts: number;
  run_after: string;
  locked_at: string | null;
  locked_by: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  scope_type: string | null;
  scope_id: string | null;
  requested_by: string | null;
}

export interface AdminJobsResponse {
  jobs: AdminJobRow[];
  schedules: unknown[];
  summary: { byStatus: Record<string, number>; byKind: Record<string, number> };
  nextCursor: string | null;
}

export interface AdminRunRow {
  id: number;
  job_id: number | null;
  kind: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  error: string | null;
  output: unknown;
}

export interface AdminRunsResponse {
  runs: AdminRunRow[];
  nextCursor: string | null;
}

// ── Dead-job retry ───────────────────────────────────────────────────────
export interface DeadJobRetryRequest {
  reason: string; // trimmed, 10..500 characters
}

export interface DeadJobRetryResponse {
  jobId: number;
  sourceJobId: number;
  auditRequestId: string;
}

// ── Schedule enabled/disabled toggle ────────────────────────────────────
export interface ScheduleToggleRequest {
  enabled: boolean;
  reason: string;
}

export interface ScheduleToggleResponse {
  item: { id: number; kind: string; cron: string; enabled: boolean };
  auditRequestId: string;
}

// ── Redacted audit list ──────────────────────────────────────────────────
export interface AdminAuditRow {
  id: number;
  request_id: string;
  actor: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  reason: string | null;
  before_state: unknown;
  after_state: unknown;
  outcome: string;
  job_id: number | null;
  session_id: string | null;
  scope: unknown;
  at: string;
}

export interface AdminAuditResponse {
  items: AdminAuditRow[];
  nextCursor: string | null;
}

// Admin surface DTOs for the swarm operations UI (issue #159).
//
// Scope: the swarm-facing slice of docs/architecture.md §6.3 — topics
// (swarm_subjects), members, sessions/roster/lifecycle, and the audit feed.
// Research-run and queue-job admin DTOs are declared above (issue #155) — the
// existing `/api/admin/{auth,jobs,jobs/:id,runs,audit}` routes are that
// surface's contract, not this one.
//
// CORRECTED (PR #172 review, 2026-07-16): the original version of this file
// invented a parallel `/api/admin/swarm/*` contract (PATCH verbs, a single
// roster PATCH, `version`, a 202 job envelope) that assumed issue #152's
// backend hadn't shipped yet. It merged weeks earlier as PR #169 at a
// DIFFERENT, already-live prefix — `/api/swarm/admin/*`
// (backend/src/api/routes/swarm-admin.ts + backend/src/swarm/admin.ts)
// — with its own verbs, action names, and response shapes. Every type below
// now describes THAT real, already-shipped surface. Where the real backend
// exposes strictly less than the original design assumed (no single-session
// admin GET, no admin session list, no linked-jobs-by-session, no per-member
// participation history, no signature/canonicalPayload disclosure), the type
// is trimmed rather than fabricated — the frontend composes what it can from
// the routes that actually exist (see swarm-session.js's header comment
// for the exact composition).

import type { SwarmMember, SwarmSubject } from "./swarm";

// ── Topics (swarm_subjects) ─────────────────────────────────────────────
// Matches backend/src/swarm/admin.ts toSubjectAdmin() and the
// swarm-admin.ts `subjects` routes exactly.

export type SubjectSourceType = "rpc" | "manual" | "vault_tvl" | "framework";
export type SubjectRecommendationType = "position_actions" | "bucket_weights";
export type SubjectStatus = "active" | "inactive";

export interface AdminWalletEntry {
  address: string;
  chain: string;
  label?: string;
}

/** Admin projection of a topic — backend toSubjectAdmin()'s exact shape. */
export interface AdminTopic extends SwarmSubject {
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** POST .../subjects body (parseSubjectCreate: `id`/`name` required, rest
 * optional passthrough — the backend does not validate wallets/source/etc.
 * shape beyond storing it as JSON). */
export interface TopicCreateRequest {
  id: string;
  name: string;
  operator?: string;
  homepage?: string;
  xHandle?: string;
  thesisBlurb?: string;
  wallets?: AdminWalletEntry[];
  nftContracts?: AdminWalletEntry[];
  source?: { type: SubjectSourceType };
  recommendationType?: SubjectRecommendationType;
  linkedMemberId?: string | null;
  structuralNotes?: string[];
  lastReviewed?: string | null; // YYYY-MM-DD
}

/** POST .../subjects/:id/update body. The optimistic-lock field the backend
 * reads is `expectedVersion` (parseExpectedVersion) — NOT `version`. */
export interface TopicUpdateRequest extends Partial<Omit<TopicCreateRequest, "id">> {
  expectedVersion: number;
}

/** POST .../subjects/:id/deactivate body. */
export interface TopicDeactivateRequest {
  expectedVersion: number;
}

/** GET .../subjects response envelope — `subjects`, not `items`. */
export interface AdminTopicListResponse {
  subjects: AdminTopic[];
}

// ── Members ──────────────────────────────────────────────────────────────
// Matches backend/src/swarm/admin.ts toMemberAdmin() and the
// swarm-admin.ts `members`/`applications` routes exactly. The backend has
// no admin read for active-key metadata (activeKeyId/activeKeyCreatedAt) or
// cross-session participation history — those fields do not exist on this DTO.
//
// "Exactly" is now MECHANICALLY ENFORCED, not asserted by this comment
// (issue #572). Nothing typechecks this file — it is a `.d.ts`, so both
// tsconfigs' `skipLibCheck: true` skip it, and neither `include` covers
// `contract/**` in the first place — which is how #571 widened
// toMemberAdmin() by five fields (`biases`, `voiceMd`, `mode`, `operator`,
// `avatar`) with nothing going red. Two guards now hold the two sides
// together:
//   1. scripts/tests/unit/admin-member-contract-parity.test.ts parses both
//      source regions and fails on ANY key-set difference. It lives in the
//      unit tier deliberately: unit.yml carries no paths filter, so it runs
//      on a contract-only PR (which skips backend.yml) AND on a backend-only
//      PR (which skips contract.yml). A guard on either side alone would be
//      skipped by exactly the PR shape it exists to catch.
//   2. toMemberAdmin() is annotated `: AdminMember`, so TypeScript's
//      excess-property check on its returned literal fails backend.yml's
//      typecheck too. Belt-and-braces only — a typecheck is not a test, and
//      that one IS path-gated on `backend/**`.

import type { AdminMemberReferral } from "./referrals";

export type AdminMemberStatus = "applied" | "active" | "inactive";
export type AdminMemberRole = "member" | "judge";
export type ApplicationStatus = "pending" | "approved" | "rejected";

/** Private admin member projection — backend toMemberAdmin()'s exact shape. */
export interface AdminMember {
  /** Immutable identity — never editable through the admin surface. */
  id: string;
  /** Public, administrator-editable URL segment (issue #593). */
  handle: string;
  status: AdminMemberStatus;
  /** A judge retains this identity and credential but cannot submit takes. */
  role: AdminMemberRole;
  version: number;
  name: string;
  tagline: string | null;
  lens: string | null;
  mandate: string | null;
  /** jsonb. Both writers agree on a string array: roster-seed.ts seeds one and
   * validateMemberAdminPatch()/optionalBiases() rejects anything that is not
   * 1-20 non-empty strings. MemberAdminPatch declares the same `string[]`. */
  biases: string[] | null;
  voiceMd: string | null;
  mode: string | null;
  operator: string | null;
  /** jsonb, and deliberately NOT structured. Its writers disagree on the
   * shape: roster-seed.ts writes `{path, source_url, credit}`, while
   * validateMemberAdminPatch()/optionalAvatar() accepts ANY bounded plain JSON
   * object, and backend/tests/api/admin-swarm.test.ts round-trips a bare
   * `{path}`. A structured type here would be NARROWER than what the column
   * actually holds — an assertion the data does not guarantee, which is the
   * same class of untrue claim this whole issue is about. `MemberAdminPatch`
   * already declares this exact type for the write side. */
  avatar: Record<string, unknown> | null;
  /** The member's own holdings disclosure (issue 1808), as SwarmMember.holdings.
   * Not checked on chain. Set or cleared through the admin member edit. */
  holdings: string | null;
  /** When `holdings` was last set; null when it is null. */
  holdingsSetAt: string | null;
  contactEmail: string | null;
  appliedAt: string | null;
  activatedAt: string | null;
  updatedAt: string;
  /** Consecutive missed sessions (issue 1269), as SwarmMember.silentSessions:
   * counted for an active member-role seat on the admin list, null otherwise
   * and on every single-member admin response. */
  silentSessions: number | null;
  /** SWARM_DORMANCY_THRESHOLD_SESSIONS, as SwarmMember.silentThreshold. */
  silentThreshold: number;
  /** Issue 1371: the member's referral code from the reviewed registry, or
   * null when the member has none. Admin only; no public member response
   * carries it (docs/technical/referrals-spec.md §6). */
  referral: AdminMemberReferral | null;
  /** Issue 1913: the seat's model, last-session tokens, last outcome and
   * absences, on the admin list only; null on every single-member response. */
  seat: AdminSeatActivity | null;
}

/** A seat's activity on the admin list (issue 1913, house swarm seats spec §15).
 * A member seat is read from its takes (`kind: "takes"`), a judge seat from its
 * judgements (`kind: "judgements"`). */
export interface AdminSeatActivity {
  kind: "takes" | "judgements";
  /** The model its newest take's usage record or newest judgement names; null when none reported one. */
  model: string | null;
  /** The session of `lastOutcome`, or null. */
  lastSessionId: string | null;
  /** Tokens its records reported for that session; null when it filed nothing there or reported no total. */
  lastSessionTokens: number | null;
  /** How its newest session ended: filed, late (a judgement after the deadline),
   * refused (a refused take, or a judge's own refusal report) or absent. */
  lastOutcome: "filed" | "late" | "refused" | "absent" | null;
  lastAt: string | null;
  /** Agent-health absences for a member seat; judging sessions owed and unanswered for a judge. */
  absences: number;
}

/** GET .../applications row. listApplicationsAdmin() returns raw, unprojected
 * SELECT rows — snake_case is the actual wire shape, not a typo. */
export interface AdminApplicationRow {
  id: number | string;
  member_id: string;
  status: ApplicationStatus;
  created_at: string;
  reviewed_at: string | null;
}

// ── Silence flags (issue #563) ──────────────────────────────────────────────
// A member that activated and never submitted a take — or an established
// member that has gone quiet since its last one — reads as perfectly healthy
// on every other field here (status='active'). Computed on read
// (backend/src/swarm/admin.ts getMemberSilenceFlags()) from
// swarm_session_members/swarm_recommendations, not persisted on the member
// row, so it is its OWN top-level field on the list response rather than a
// key on AdminMember: every other AdminMember-returning route (manual-add,
// update, deactivate, reactivate) projects one row with no session history to
// compute it from, and giving those responses a field they cannot honestly
// fill was the wrong shape to force on them.
export type AdminMemberSilenceFlagType = "never_submitted" | "gone_quiet";

export interface AdminMemberSilenceFlag {
  type: AdminMemberSilenceFlagType;
  /** Eligible (seated, non-excused) sessions since the reference point:
   * activation for `never_submitted`, the member's own latest take for
   * `gone_quiet`. */
  sessionsSinceReference: number;
}

/** GET .../members response envelope — `members`, not `items`. `silenceFlags`
 * is keyed by member id; a member with no entry is not flagged. */
export interface AdminMemberListResponse {
  members: AdminMember[];
  silenceFlags: Record<string, AdminMemberSilenceFlag>;
}

/** GET .../applications response envelope. */
export interface AdminApplicationListResponse {
  applications: AdminApplicationRow[];
}

/** POST .../members body (manual add). The field is `contact`
 * (backend/src/api/validation.ts parseManualMember) — NOT `contactEmail`. */
export interface ManualMemberCreateRequest {
  memberId: string;
  name: string;
  publicKey: string;
  lens?: string;
  contact?: string;
}

/** POST .../members/:id/review body — the ONLY route that activates or
 * rejects an application; there is no separate `activate`/`reject` endpoint,
 * and no version check on either decision. */
export interface MemberReviewRequest {
  decision: "approve" | "reject";
}

/** POST .../members/:id/deactivate and .../reactivate bodies. Reactivate
 * mints a fresh credential against the member's last on-file public key —
 * it does NOT accept a new `publicKey` (only rotate-key does). */
export interface MemberVersionedRequest {
  expectedVersion: number;
}

/** POST .../members/:id/rotate-key body. `publicKey` is OPTIONAL: omitted,
 * the backend rotates the bearer credential against the existing on-file key.
 * No `expectedVersion` — key rotation is not optimistic-locked. */
export interface MemberRotateKeyRequest {
  publicKey?: string;
}

// ── Swarm sessions / roster / lifecycle ────────────────────────────────
// The real backend (issue #152) exposes NO single-session admin GET, NO admin
// session list, and no linked-jobs-by-session or per-session event feed. The
// frontend composes a session detail view from three sources: the PUBLIC
// session list/detail routes (ROUTES.swarm.sessions /
// ROUTES.swarm.session), the admin roster GET, and — only transiently,
// right after a lifecycle POST — that POST's own response. See
// swarm-session.js's header comment for the exact composition and what
// was dropped (linked jobs, signature/canonicalPayload disclosure).

export type SwarmSessionState =
  | "scheduled"
  | "collecting"
  | "window_closed"
  | "aggregated"
  | "judging"
  | "judged"
  | "published"
  | "cancelled";

/** The only 6 lifecycle actions the admin HTTP surface exposes
 * (swarm-admin.ts sessions dispatcher). scheduled→collecting
 * ("publish_brief" in the job-kind vocabulary) is worker/job-queue-driven
 * only — there is no manual admin action for it. `judge` (issue #752) answers
 * 410 since issue #1026: the API does not judge, a judge participant does
 * (system-scheduler-spec.md §1, §7). */
export type SwarmSessionAction = "cancel" | "close" | "reopen" | "aggregate" | "publish" | "judge";

/** The consensus judge's runtime switch (issue #752), read and written over
 * ROUTES.swarm.admin.judgeConfig. `off` is the shipped default: a session
 * closing under it requests no judging and publishes `not_judged`; `enforce`
 * requests judging from the judge participants. `shadow` is retired (D48, its
 * replay prerequisite waived by D53): no write accepts it, and a legacy row
 * holding it reads as `off`. It lives in the database rather than the
 * environment so it can be flipped without a redeploy. */
export type SwarmJudgeMode = "off" | "enforce";

export interface SwarmJudgeConfig {
  mode: SwarmJudgeMode;
  /** Take count below which the release-safety opinion flags thin support. */
  minTakes: number;
  /** The model the judge participants are expected to run, or null. A ROW
   * rather than an env var: D22 rule 1 keeps model selection to one reviewable
   * signal. `enforce` requires one (migration 0056). */
  model: string | null;
  updatedAt: string | null;
}

/** POST .../sessions body (parseSessionCreate — all five fields required). */
export interface SessionCreateRequest {
  date: string; // YYYY-MM-DD, UTC calendar date
  subjectId: string;
  briefOpensAt: string; // ISO instant
  windowClosesAt: string; // ISO instant
  publishAt: string; // ISO instant
}

/** POST .../sessions response (createSessionAdmin) — 201 for a new session,
 * 200 when re-scheduling an existing still-`scheduled` session. Note this is
 * the ONLY route that ever returns `version`; no GET route exposes it. */
export interface SessionCreateResponse {
  ok: boolean;
  status: number;
  session: { id: string; date: string; subjectId: string; subjectName: string | null; state: SwarmSessionState; version: number };
  rosterSize: number;
  jobIds: number[];
}

/** Public projection (swarm/projections.ts toSession()) — the only
 * session list/detail source. There is NO version, briefOpensAt, or
 * publishAt field on any GET route (those exist only transiently on the
 * create response above). */
export interface SwarmSessionSummary {
  id: string;
  date: string;
  subjectId: string;
  subjectName: string | null;
  state: SwarmSessionState;
  windowClosesAt: string | null;
  publishedAt: string | null;
  regimeSummary: unknown;
  subjectSnapshotTotalValueUsd: number | null;
  synthesis: unknown;
  swarmRecommendation: unknown;
  socialDraftId: string | null;
  generatedAt: string;
}

export type RosterOperation = "add" | "excuse" | "restore";

/** POST .../sessions/:id/roster/{add|excuse|restore} body — every roster
 * mutation is one of THREE separate endpoints, never a single PATCH with an
 * `operation` field. No version — roster rows are not optimistic-locked. */
export interface RosterMutationRequest {
  memberId: string;
}

/** GET .../sessions/:id/roster row. getSessionRoster() returns raw,
 * unprojected SELECT rows — snake_case is the actual wire shape. There is no
 * `submitted`/`absent` status value here (only `expected`/`excused` — whether
 * a member submitted is derived by cross-referencing the public session's
 * `takes`, not stored on this row). */
export interface AdminRosterRow {
  member_id: string;
  member_name: string;
  member_lens: string | null;
  status: "expected" | "excused";
  included_at: string | null;
  excused_at: string | null;
  reason: string | null;
}

/** POST .../sessions/:id/{cancel|close|reopen|aggregate|publish} body.
 * `expectedVersion` is OPTIONAL — the REST handler does
 * `parseExpectedVersion(b) ?? undefined`, and guardedTransition only checks it
 * when present. There is no `reason` or `windowClosesAt` field: the REST
 * handler never reads either from the body (the domain layer's `reason`
 * param exists but nothing populates it over HTTP yet). */
export interface SessionActionRequest {
  expectedVersion?: number;
}

// ── Swarm audit ────────────────────────────────────────────────────────

/** Synchronous response shared by every session lifecycle action
 * (fromResult() in swarm-admin.ts) — NOT a 202 job-queue envelope; there
 * is no `jobId`/`existing` field. `idempotent` is set when the requested
 * state equals the current state (no-op: no version bump, no new event row).
 * A successful `aggregate` call additionally spreads in
 * swarm/domain.ts aggregateSession()'s rollup fields, which are NOT
 * persisted anywhere queryable afterward — this response is the only time
 * they're available. */
export interface SessionActionResponse {
  ok: boolean;
  status: number;
  error?: string;
  idempotent?: boolean;
  session?: { id: string; state: SwarmSessionState; version: number };
  [key: string]: unknown;
}

// ── Audit (swarm-scoped) ────────────────────────────────────────────────
// GET .../audit row — the raw audit_log table shape (listAuditLog SELECT),
// shared with every other swarm-admin mutation (subjects/members/
// sessions), not a swarm-only feed. `scope` is a free-form JSON blob
// whose keys vary per `action` (e.g. session_transition carries
// {sessionId, from, to, action}); there is no targetType/targetId/reason/
// outcome/requestId/jobId column — those belong to the SEPARATE, real,
// already-shipped generic `/api/admin/audit` feed (issue #155/PR #170 —
// see AdminAuditRow/AdminAuditResponse above, and ROUTES.admin.audit), not
// this swarm-scoped one.
export interface SwarmAuditEntry {
  id: number | string;
  actor: string;
  action: string;
  scope: Record<string, unknown>;
  at: string;
}

export interface SwarmAuditListResponse {
  entries: SwarmAuditEntry[];
}

// ── Re-exported for callers that only need the member/subject base shape ────
export type { SwarmMember, SwarmSubject };

/** `GET ROUTES.status.maintenance` (issue 1220). */
export interface MaintenanceStatus {
  state: "none" | "scheduled" | "active";
  startsAt: string | null;
  expectedEnd: string | null;
  message: string | null;
}
