import type {
  SwarmBrief,
  SwarmBriefResearchSignalRef,
  SwarmJudgement,
  SwarmMember,
  SwarmSession,
  SwarmSessionListItem,
  SwarmSubject,
  SwarmTake,
  SwarmTakeProfile,
  SwarmTakeView,
  RegimeSummaryListItem,
  SubjectSnapshot,
} from "@robotmoney/contract";
import { path as routePath, ROUTES, takeViewOf } from "@robotmoney/contract";
import { verifyStoredSubmissionSignature } from "../lib/signing.ts";
import { isV0ArchiveNonce } from "./v0-archive.ts";
import { normalizedTakeWeights, takeRevision } from "./domain.ts";
import { dormancyThresholdSessions } from "./dormancy.ts";

type Row = Record<string, any>;

// Exported so the session-list pagination cursor (domain.ts, issue #243) can
// serialize the same date/instant it just read off a swarm_sessions row —
// keeping the cursor's notion of "date"/"timestamp" identical to the
// projection's, rather than a second ad-hoc parser drifting from this one.
export const day = (value: unknown): string =>
  typeof value === "string" ? value.slice(0, 10) : new Date(value as any).toISOString().slice(0, 10);
export const instant = (value: unknown): string | null =>
  value == null ? null : value instanceof Date ? value.toISOString() : new Date(value as string).toISOString();

export function toMember(row: Row): SwarmMember {
  return {
    id: row.id,
    // Migration 0030 backfilled `handle = id`, so the `?? row.id` fallback is
    // for rows read by a query that did not select the column, not for rows
    // that lack a value.
    handle: row.handle ?? row.id,
    status: row.status,
    // Migration 0043: NOT NULL DEFAULT 'member', so the fallback is for rows
    // read by a query that did not select the column, same as `handle` above.
    role: row.role === "judge" ? "judge" : "member",
    name: row.name,
    tagline: row.tagline ?? null,
    lens: row.lens ?? null,
    mandate: row.mandate ?? null,
    biases: row.biases ?? null,
    voiceMd: row.voice_md ?? null,
    mode: row.mode ?? null,
    operator: row.operator ?? null,
    avatar: row.avatar ?? null,
    // Issue 1808: the member's own holdings disclosure, null when unset.
    holdings: row.holdings ?? null,
    holdingsSetAt: instant(row.holdings_set_at),
    appliedAt: instant(row.applied_at),
    activatedAt: instant(row.activated_at),
    // Issue #782: null until a member's first take, and null (rather than
    // omitted) for any row read by a query that never joined it — same
    // fallback convention `instant` already gives every other field here.
    lastTakeAt: instant(row.last_take_at),
    // Issue 1269: only getMember() counts it (src/swarm/dormancy.ts); every
    // other read, and every seat with no count, is null.
    silentSessions: row.silent_sessions == null ? null : Number(row.silent_sessions),
    // The count at which the page shows the status line:
    // SWARM_DORMANCY_THRESHOLD_SESSIONS, served so the page needs no copy of it.
    silentThreshold: dormancyThresholdSessions(),
  };
}

export function toSubject(row: Row): SwarmSubject {
  return {
    id: row.id,
    status: row.status,
    name: row.name,
    operator: row.operator ?? null,
    homepage: row.homepage ?? null,
    xHandle: row.x_handle ?? null,
    thesisBlurb: row.thesis_blurb ?? null,
    wallets: row.wallets ?? null,
    nftContracts: row.nft_contracts ?? null,
    source: row.source ?? null,
    recommendationType: row.recommendation_type ?? null,
    linkedMemberId: row.linked_member_id ?? null,
    structuralNotes: row.structural_notes ?? null,
    lastReviewed: row.last_reviewed == null ? null : day(row.last_reviewed),
  };
}

export function toSession(row: Row): SwarmSession {
  return {
    id: row.id,
    date: day(row.date),
    subjectId: row.subject_id,
    subjectName: row.subject_name ?? null,
    state: row.state,
    windowClosesAt: instant(row.window_closes_at),
    openedAt: instant(row.opened_at),
    publishedAt: instant(row.published_at),
    regimeSummary: row.regime_summary ?? null,
    subjectSnapshotTotalValueUsd: row.subject_snapshot_total_value_usd == null
      ? null
      : Number(row.subject_snapshot_total_value_usd),
    synthesis: row.synthesis ?? null,
    swarmRecommendation: row.swarm_recommendation ?? null,
    socialDraftId: row.social_draft_id ?? null,
    generatedAt: instant(row.generated_at) ?? "",
    // Issue 1834: the swing figures stored at publication, null before it and
    // on a session published before the figures were stored.
    viewSwing: row.view_swing ?? null,
  };
}

// Bound on the list projection's synthesis field (issue #358). Post-#323,
// synthesis is a single deterministic sentence — typically well under this —
// so the bound is a defensive ceiling against a future aggregator regression
// re-inflating it, not a truncation this content is expected to hit day to day.
const SESSION_LIST_SYNTHESIS_MAX_CHARS = 500;
function synthesisExcerpt(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return value.length > SESSION_LIST_SYNTHESIS_MAX_CHARS
    ? `${value.slice(0, SESSION_LIST_SYNTHESIS_MAX_CHARS - 1)}…`
    : value;
}

// The list endpoint's regimeSummary (issue #357): the exact same stored
// regime_summary object the detail endpoint serializes, minus the
// >=8-point trailing `history` array — the one field big enough to matter
// across an 18+ row list payload. No separate computation path; this only
// ever strips a key off the value toSession() also reads.
function toRegimeSummaryListItem(regimeSummary: Row["regime_summary"]): RegimeSummaryListItem | null {
  if (!regimeSummary) return null;
  const { history: _history, ...rest } = regimeSummary;
  return rest;
}

// Light index-row projection for the default (unpaginated-no-more) GET
// /api/swarm/sessions response (issue #243). Deliberately drops
// subjectSnapshotTotalValueUsd — the large field behind the
// ~8.3MB unprojected payload — keeping everything else a list consumer
// (directory page, admin overview) already reads off a session row.
// synthesis rejoined this projection in issue #358 (see synthesisExcerpt()
// above): #323 made it a short deterministic sentence, so it no longer
// carries the concatenated-take-body weight that got it dropped originally.
// regimeSummary (issue #357) rides along in slim form (see
// toRegimeSummaryListItem) so the swarm index can render the regime
// label per row instead of falling back to session state.
export function toSessionListItem(row: Row): SwarmSessionListItem {
  return {
    id: row.id,
    date: day(row.date),
    subjectId: row.subject_id,
    subjectName: row.subject_name ?? null,
    state: row.state,
    windowClosesAt: instant(row.window_closes_at),
    openedAt: instant(row.opened_at),
    publishedAt: instant(row.published_at),
    regimeSummary: toRegimeSummaryListItem(row.regime_summary),
    synthesis: synthesisExcerpt(row.synthesis),
    swarmRecommendation: row.swarm_recommendation ?? null,
    socialDraftId: row.social_draft_id ?? null,
    generatedAt: instant(row.generated_at) ?? "",
    // Issue #991. Distinct members who filed, and the sleeve targets the
    // session's own brief carried (compact: id and weight only), null when the
    // brief carried none. Never the current framework read back onto an older
    // session.
    takeCount: row.take_count == null ? null : Number(row.take_count),
    referenceAllocation: toReferenceAllocation(row.reference_allocation),
  };
}

function toReferenceAllocation(raw: unknown): SwarmSessionListItem["referenceAllocation"] {
  const a = raw as { asof?: unknown; buckets?: unknown } | null;
  if (!a || !Array.isArray(a.buckets) || !a.buckets.length) return null;
  const buckets = a.buckets
    .map((b: any) => ({ id: String(b?.id ?? ""), target_weight: Number(b?.target_weight) }))
    .filter((b) => b.id && Number.isFinite(b.target_weight));
  return buckets.length ? { asof: a.asof == null ? null : String(a.asof), buckets } : null;
}

function withView(payload: unknown): { view?: SwarmTakeView; profile?: SwarmTakeProfile } {
  const record = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
  const view = takeViewOf(record);
  // Issue 1914: the signed profile block, as filed, beside the view.
  const profile = record?.profile && typeof record.profile === "object" ? record.profile as SwarmTakeProfile : undefined;
  return { ...(view ? { view } : {}), ...(profile ? { profile } : {}) };
}

export function toTake(row: Row): SwarmTake {
  return {
    id: row.id,
    // `memberId` STAYS the immutable signing id — it is the string this row's
    // signature was made over, and rewriting it to the handle would make the
    // rendered receipt disagree with the bytes it verifies. `memberHandle` is
    // the separate, public name to LINK to (issue #593).
    memberId: row.member_id,
    memberHandle: row.member_handle ?? row.member_id,
    memberName: row.member_name,
    stance: row.stance ?? null,
    confidence: row.confidence == null ? null : Number(row.confidence),
    body: row.body ?? null,
    memoUrl: row.memo_url ?? null,
    weights: normalizedTakeWeights(row.payload?.weights) ?? null,
    ...(Array.isArray(row.payload?.cites) ? { cites: row.payload.cites } : {}),
    // Issue 1811: how the view was built, as signed, with its gap from its own
    // mix against its own limit worked out here. No key for a take filed
    // without the fields.
    ...withView(row.payload),
    verified: Boolean(row.verified),
    // WHY `verified` ALONE IS NOT ENOUGH. It answers one question — "did this
    // member's signature check out against their registered key" — and the
    // public surfaces rendered its false case as the only reason it could be
    // false: "this take's signature did not check out. Treat it as
    // unattributed." For the takes imported from v0's pre-launch archive that
    // is simply untrue. They were never member-signed; member key registration
    // did not exist when they were published, so there is no failed check to
    // report. Same flag, two incompatible meanings, and the archive is the
    // larger population.
    //
    // So the read side says which it is, from the one durable marker the
    // import leaves (v0-archive.ts's nonce prefix). Rows fetched by a query
    // that does not select `nonce` report false, which is the safe direction:
    // a live submission is never mislabelled archival.
    archival: isV0ArchiveNonce(row.nonce),
    // Which revision of this member's take in this session this row is (issue
    // #573). Defaults to 1 rather than being omitted when the column is not
    // selected, because "revision 1" is exactly what every row was before
    // migration 0028 and what every archival row still is — an absent field
    // here would make a caller guess. The default is domain.ts's
    // TAKE_REVISION_DEFAULT, shared with the judge input and the receipt, so
    // one take set yields one inputs_digest (criterion 128).
    revision: takeRevision(row.revision),
    receivedAt: instant(row.received_at) ?? "",
  };
}

/**
 * Project the signed payload itself and recompute its verification result.
 * The denormalized columns and stored `verified` flag are intentionally not
 * authorities for a public receipt.
 */
export async function toVerifiedTake(row: Row): Promise<SwarmTake> {
  const payload = row.payload && typeof row.payload === "object" ? row.payload : {};
  const verified = typeof row.signature === "string" && typeof row.public_key === "string"
    ? await verifyStoredSubmissionSignature({
      submission: payload,
      signatureB64: row.signature,
      publicKeyB64: row.public_key,
    })
    : false;

  return toTake({
    ...row,
    stance: payload.stance ?? row.stance,
    confidence: payload.confidence ?? row.confidence,
    body: payload.body ?? row.body,
    memo_url: payload.memoUrl ?? row.memo_url,
    verified,
  });
}

export function toBrief(row: Row): SwarmBrief {
  return {
    id: row.id,
    date: day(row.date),
    subjectId: row.subject_id,
    // Which session this brief belongs to (migration 0028). Null only for
    // pre-0028 rows whose session was never archived — see the migration's
    // backfill note. Exposing it is what lets a caller that read a day-scoped
    // brief tell WHICH of the day's sessions it actually got.
    sessionId: row.session_id ?? null,
    reportSnapshotId: row.report_snapshot_id != null ? String(row.report_snapshot_id) : null,
    body: row.body ?? null,
    createdAt: instant(row.created_at) ?? "",
  };
}

// A brief's `body.researchSignals` embeds each research payload whole — as of
// issue #869, up to ~980 KB of a brief that a member actually reasons over in
// under 3 KB. This is a READ-time projection (not a write-time one): the
// payloads are embedded at publishBrief() and persisted into swarm_briefs.body
// exactly as they were on the day they were written, so projecting here also
// shrinks every EXISTING brief, needs no backfill, and leaves what
// the judge's input reads (judgeInputFromFrozen, straight off the row, never through this function)
// untouched. `?include=researchSignals` restores the legacy embedded shape for
// a caller that genuinely wants it inline.
export function projectBriefResearchSignals(brief: SwarmBrief, includeFull: boolean): SwarmBrief {
  const body = brief.body;
  if (includeFull || !body) return brief;
  const signals = body.researchSignals as unknown;
  if (!Array.isArray(signals)) return brief;
  const refs: SwarmBriefResearchSignalRef[] = signals.map((s) => {
    const row = s as { signal_key?: unknown; date?: unknown };
    const signalKey = String(row.signal_key ?? "");
    return {
      signalKey,
      date: typeof row.date === "string" ? row.date : String(row.date ?? ""),
      href: routePath(ROUTES.dashboards.researchSignal, { key: signalKey }),
    };
  });
  return { ...brief, body: { ...body, researchSignals: refs } };
}

export function toSnapshot(row: Row): SubjectSnapshot {
  return {
    id: row.id,
    subjectId: row.subject_id,
    date: day(row.date),
    totalValueUsd: row.total_value_usd == null ? null : Number(row.total_value_usd),
    positions: row.positions ?? null,
    wallets: row.wallets ?? null,
    notable: row.notable ?? null,
  };
}

/**
 * One PUBLIC judgement (see swarm/judgements.ts for what makes a row public).
 * Reads the stored opinion as it was recorded; nothing here is re-derived.
 * `fallback_reason` and the admin-only facts (take/min-take counts, drop
 * counters, `applied` bookkeeping) are deliberately not projected — `source`
 * already says whether a model wrote the prose.
 */
export function toPublicJudgement(row: Row): SwarmJudgement {
  const opinion = (row.opinion && typeof row.opinion === "object" ? row.opinion : {}) as Row;
  return {
    id: String(row.id),
    sessionId: row.session_id,
    subjectId: row.subject_id,
    sessionDate: day(row.session_date),
    sessionOpenedAt: instant(row.session_opened_at),
    judgedBy: row.judged_by,
    judgedByMemberId: row.judged_by_member_id ?? null,
    source: row.source === "model" ? "model" : "fallback",
    model: row.model ?? null,
    promptHash: row.prompt_hash,
    inputsDigest: row.inputs_digest,
    rationale: typeof opinion.rationale === "string" ? opinion.rationale : "",
    disagreements: Array.isArray(opinion.disagreements) ? opinion.disagreements : [],
    releaseSafety: opinion.release_safety ?? null,
    recommendsWeights: row.recommends_weights === true,
    createdAt: instant(row.created_at) ?? "",
  };
}

export function toMemo(row: Row) {
  return {
    id: row.id,
    memberId: row.member_id,
    sessionId: row.session_id,
    title: row.title,
    body: row.body,
    createdAt: instant(row.created_at),
  };
}
