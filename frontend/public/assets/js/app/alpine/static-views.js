// @ts-nocheck — browser-facing plain JS predating the root tsconfig's checkJs
// coverage. It entered the root TS program when frontend-routes.test.ts was
// re-pointed at the real archive loaders below (review-maintainability-026);
// before that it was never typechecked, so this pragma preserves the status
// quo rather than weakening existing coverage. JSDoc-typing this file is a
// worthwhile follow-up, not a drive-by.
import { api, ROUTES, path } from "../lib/api.js";
import { archiveHasSnapshot, loadArchiveBrief } from "../lib/swarm-archive.js";
import { assetDot, subjectDot, resolveTokenColors } from "./views/shared.js";
import { CATEGORICAL, SERIES, REGIME } from "../lib/chart-theme.js";
import { forgetApplication, rememberApplication } from "../lib/application-memory.js";
import { SWARM_DISCLAIMER } from "../lib/swarm-disclaimer.js";
import { memberAvatarMarkup } from "../lib/member-mark.js";
import { memberAvatarSrc } from "../lib/member-logos.js";
import { sessionPhase } from "../lib/session-phase.js";
import { STANCE_COLORS, stanceClass, stanceStyle } from "../lib/stance.js";
import { operatorName } from "../lib/operator.js";
import { memberStatusCallout } from "../lib/member-status.js";
import { memberReferralCode } from "../lib/referral.js";
import { timeAgo, timeLeft, absoluteUtc } from "../lib/relative-time.js";
import { sessionSummary, weightEntries, bucketHue, bucketLabel, bucketRank, bookSleeveShares, weightsOutcomeLine, bucketShort, BUCKET_ORDER, RETIRED_BUCKETS, assetLabel } from "../lib/session-summary.js";
import * as weightChange from "../lib/weight-change.js";
import { sessionTakes } from "../lib/session-takes.js";
import { allocationFramework } from "../lib/allocation-framework.js";
import { sessionBrief } from "../lib/session-brief.js";
import { sleeveExplorer } from "../lib/sleeve-explorer.js";
import { tagFilter } from "../lib/tag-filter.js";
import { takeCard, takeWeightRows } from "../lib/take-card.js";
import { canonicalUrlFor, setCanonicalUrl, citeTitle } from "../seo.js";
import { VAULT_SUBJECT_ID } from "../lib/allocation-subject.js";
import { nearestReading, shareChartSvg, shareChartTicks, shareChartXs } from "../lib/share-chart.js";
import { VAULTS, VAULT_SLUGS, vaultBySlug, vaultForBucket, layerComplete, positionName, isVaultBookReading, portfolioTwr, fmtUsd as fmtVaultUsd } from "../lib/vault-data.js";
import { DEVNET_LABEL, loadVaultDetail, loadVaultOverview, loadVaultSubjectFixture, vaultMode } from "../lib/vault-source.js";
import { tvlChart } from "./tvl-chart.js";
import { sessionWhen } from "../lib/session-when.js";
import {
  adviceOf, adviceCall, setsWeights, analystAbsent, analystCount, isJudge, roleLabel, judgeHref, judgeLabelHtml, judgeName, judgementHref, JUDGEMENT_ROUTES,
  judgeWroteRationale, loadJudgement, loadMemberJudgements, loadRoster, loadSessionJudgements, normalizeJudgement,
  MEMBER_JUDGEMENTS_MAX,
} from "../lib/judgements.js";

// Sentiment scale on the Beam/Pool/Beacon covenant: conviction reads as the
// green mass (bullish deepest → constructive lighter), neutral as slate, and
// the negative end as sand → beacon (attention/loss). Retires the old
// lime/red/amber Tailwind trio.


// The concentration chart's residual band: every position outside the charted
// top-N, plus any NAV the position list does not account for. It is a leftover
// rather than an asset, so it takes neither an assetDot hue nor a CATEGORICAL
// slot — dim slate reads as "everything else" without competing with a real
// holding for attention. (Kept literal: it goes into an SVG fill where a var()
// indirection buys nothing, and the hex stays where it is now that RM-102 has
// retired the --color-text-dim rung it was borrowed from. A band fill encodes
// data, not type, so it does not move when the text ramp does.)
const OTHER_TOKEN = "other";
const OTHER_COLOR = "#4a5268";

const ARCHIVE_LAST_DATE = "2026-06-25";
// The member-takes route's ceiling (it answers 400 above it) and it does not
// page, so a member past it shows its latest takes and says so.
const MEMBER_TAKES_MAX = 100;
export const KNOWN_ARCHIVE_MEMBERS = ["athena", "robotmoney", "woon"];

async function fetchJson(url) {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`${url} (${res.status})`);
  return res.json();
}

// The published allocation framework: per-bucket target weight AND the tokens
// that constitute each bucket.
//
// The tokens are the part nothing else has. /api/dashboards/allocation serves
// labels and target percentages only, so "actual" — where the book ACTUALLY
// sits today — was not computable from any source the session page had, and the
// column simply never rendered on any session. With the token map a snapshot
// can be summed into buckets, which is what makes the recommendation legible as
// a MOVE (recommended minus actual) rather than as four numbers.
//
// Normalised on the way out so callers never touch the raw manifest's snake_case
// or its `color` field — those hexes are the retired Tailwind rainbow (#3b82f6,
// #1e3a8a…) and the covenant is explicit that a figure never reads colour off
// the DTO.
// Memoised across a SPA session — it is one immutable committed file, and the
// session view asks for it on every route change. Only SUCCESS is cached: a
// cached rejection would let one transient blip disable the target and actual
// columns for the rest of the session, with no way back short of a reload.
let allocationFrameworkPromise = null;
// Exported so the swarm index can compute the vault's sleeves from the same
// token map the session page uses. It belongs in lib/ with the other shared
// loaders; moving it is a bigger change than the one that needed it.
export function loadAllocationFramework() {
  if (!allocationFrameworkPromise) {
    allocationFrameworkPromise = fetchJson("/data/swarm/manifests/allocation.json")
      .then((raw) => ({
        asOf: raw.asof || raw.asOf || null,
        buckets: (raw.buckets || []).map((b) => ({
          id: b.id || "",
          name: b.name || "",
          target: Number.isFinite(Number(b.target_weight)) ? Number(b.target_weight) : null,
          tokens: (b.tokens || []).map((t) => String(t).toUpperCase()),
          // The sleeve's constituents in POLICY order, which is the order and
          // the colour /allocation draws them in.
          items: (b.items || []).map((it) => ({ id: it.id || "", name: it.name || it.id || "" })),
        })),
      }))
      .catch(() => {
        allocationFrameworkPromise = null;
        return null;
      });
  }
  return allocationFrameworkPromise;
}

// Prefer the committed static archive for dates it actually COVERS.
//
// This used to read `< "2026-07-01"` — a second hardcoded boundary that did
// not match ARCHIVE_LAST_DATE ("2026-06-25"), leaving 2026-06-26..06-30
// "archive-preferred" but absent from the archive. Combined with the
// deliberate `throw primary` below (which suppresses the API fallback for
// archive-preferred dates), those five days were unreachable: the page
// rendered "Session not found" while the API served them perfectly well.
//
// It was invisible for as long as the database also stopped at 2026-06-25 —
// the gap had nothing in it. Importing v0's full history (72 sessions through
// 2026-08-04) put five real sessions inside it. Deriving the boundary from
// ARCHIVE_LAST_DATE means the two can no longer disagree.
function archivePreferred(date) {
  return String(date || "") <= ARCHIVE_LAST_DATE;
}

export function camelSession(raw) {
  if (!raw) return null;
  return {
    id: raw.id || `${raw.date}-${raw.subject_id || raw.subjectId}`,
    date: raw.date,
    subjectId: raw.subjectId || raw.subject_id,
    subjectName: raw.subjectName || raw.subject_name,
    state: raw.state || "published",
    // The API serves regimeSummary with a camelCase OUTER key but snake_case
    // INNER keys (macro_percentile, macro_regime, …); the archive JSON uses
    // snake_case throughout. Normalize inner keys from either source so
    // the rail and regime labels read a consistent camelCase shape.
    regimeSummary: (() => {
      const rs = raw.regimeSummary || raw.regime_summary;
      if (!rs) return null;
      return {
        composite: rs.composite,
        // The composite's rank since inception, the series a v5 label is cut on
        // (issue 1798). Market context colours the composite's dot by its own
        // band when the rank is there, and by the label when it is not (1822).
        compositeRank: rs.compositeRank ?? rs.composite_rank ?? null,
        compositePercentile: rs.compositePercentile ?? rs.composite_percentile,
        regime: rs.regime,
        macroRegime: rs.macroRegime ?? rs.macro_regime,
        onchainRegime: rs.onchainRegime ?? rs.onchain_regime,
        factorRegime: rs.factorRegime ?? rs.factor_regime,
        macroPercentile: rs.macroPercentile ?? rs.macro_percentile,
        onchainPercentile: rs.onchainPercentile ?? rs.onchain_percentile,
        factorPercentile: rs.factorPercentile ?? rs.factor_percentile,
        // Each panel's index level, when the reading carries one (RM-211):
        // Market context plots a panel from its level and never from its
        // percentile, so a stored reading without levels shows panel labels.
        macroIndex: rs.macroIndex ?? rs.macro_index ?? null,
        onchainIndex: rs.onchainIndex ?? rs.onchain_index ?? null,
        factorIndex: rs.factorIndex ?? rs.factor_index ?? null,
        // A whitelist drops what it does not name: without these, a reading
        // that carries its own cuts (#964) could never draw its zones.
        bucketThresholds: rs.bucketThresholds ?? rs.bucket_thresholds ?? null,
        method: rs.method ?? null,
        history: rs.history || [],
      };
    })(),
    subjectSnapshotTotalValueUsd: raw.subjectSnapshotTotalValueUsd ?? raw.subject_snapshot_total_value_usd ?? null,
    synthesis: raw.synthesis || "",
    // committee_recommendation fallback kept for the archived session JSON
    // (frontend/public/data/swarm/sessions/**) — that content is a historical
    // record predating the issue #263 rename and is deliberately never
    // rewritten, so it still carries the old field name.
    swarmRecommendation: raw.swarmRecommendation || raw.swarm_recommendation || raw.committee_recommendation || null,
    generatedAt: raw.generatedAt || raw.generated_at || null,
    // When the session actually opened (its first brief went out), and when it published. `date` and `generatedAt`
    // are when the ROW was created, which can be days earlier when a session waits for its brief. This whitelist used
    // to name neither, so the session page printed the creation day for a session opened days later (issue 1081).
    // Archive sessions carry neither; the page falls back to `date` for them.
    openedAt: raw.openedAt || raw.opened_at || null,
    publishedAt: raw.publishedAt || raw.published_at || null,
    // The API serves this and this transform used to drop it, so the session
    // page had no deadline to reason about and printed `state` raw — which is
    // how the same session read "closed" on /swarm and "collecting" one click
    // later. sessionPhase() needs it: the deadline is the timestamp, not the
    // state (backend domain.ts:567).
    windowClosesAt: raw.windowClosesAt || raw.window_closes_at || null,
  };
}

// Exported so scripts/tests/unit/frontend-routes.test.ts can assert the
// permalinkId contract directly: a take shaped like the member-scoped and
// archive-scanned takes on the member profile (no `id`, only `member_id`)
// must never mint a permalink out of the member id.
export function camelTake(raw) {
  return {
    id: raw.id || raw.member_id || raw.memberId,
    // The permalink id is NOT the same thing as `id` above. `id` falls back to
    // the member id so x-for has something stable to key on, but the shipped
    // archive's takes carry no id at all — only member_id — so that fallback was
    // producing /swarm/takes/athena, a member slug in a route that expects a
    // take id. Three per session across 32 archived sessions: 96 links that all
    // 404. Only a real take id gets a permalink.
    permalinkId: raw.id ?? null,
    memberId: raw.memberId || raw.member_id,
    // The member's PUBLIC address (issue #593), kept beside the immutable
    // `memberId` the take was signed under rather than replacing it: the id is
    // what the signature covers, the handle is only where a reader is sent.
    // Absent from the shipped static archive JSON (those takes predate the
    // column), so archived sessions read `undefined` here and every consumer
    // falls back to the legacy id — which still resolves server-side.
    memberHandle: raw.memberHandle || raw.member_handle,
    memberName: raw.memberName || raw.member_name,
    mode: raw.mode || "submit",
    stance: raw.stance,
    confidence: Number(raw.confidence ?? 0),
    body: raw.body || "",
    model: raw.model,
    memoUrl: raw.memoUrl || raw.memo_url,
    // Which revision of this member's take in this session (issue #573). The
    // shipped static archive JSON predates the field and every row in it is an
    // original, so absent reads as 1 — the same default the server projection
    // applies (backend/src/swarm/projections.ts).
    revision: Number(raw.revision ?? 1) || 1,
    verified: raw.verified,
    // v0 pre-launch archive content, not a member submission — see the
    // verification badge below for why this is NOT the same thing as
    // `verified: false`. The API serves it (projections.ts derives it from the
    // take's nonce); the shipped static archive JSON predates the field and
    // gets it stamped on by loadArchiveSession(), since everything in that
    // archive is v0 content by definition.
    archival: raw.archival === true,
    receivedAt: raw.receivedAt || raw.received_at || raw.generated_at || raw.generatedAt,
    // The member's proposed sleeve weights (#963): the public take DTO serves
    // them normalized, as [{ bucket, weight }]. Null on a take that proposed
    // none and on the shipped archive, whose takes predate the field; the
    // take card's "Proposed weights" panel renders only when they are here.
    weights: Array.isArray(raw.weights) ? raw.weights : null,
  };
}

// Exported for the same reason camelTake is: so
// scripts/tests/unit/frontend-routes.test.ts can assert the raw->camel field
// mapping directly, in particular `handle` — the field whose omission made
// swarmSessionDetail's memberById()/memberHref() handle branch unreachable.
export function camelMember(raw) {
  if (!raw) return null;
  return {
    id: raw.id,
    // The member's public URL segment (issue #593). The API always serves it
    // (backend/src/swarm/projections.ts backfills `handle ?? id`), but the
    // shipped static member manifests under
    // /data/swarm/manifests/members/*.json predate the field, so an archived
    // member normalizes to `undefined` and every link falls back to the
    // legacy id exactly as before.
    handle: raw.handle,
    status: raw.status,
    // "judge" files no takes and writes judgements (lib/judgements.js). The
    // API emits it for every member since #1017; a payload from before, and
    // the static archive's manifests, read as the member they always were.
    role: raw.role === "judge" ? "judge" : "member",
    name: raw.name,
    tagline: raw.tagline,
    lens: raw.lens,
    mandate: raw.mandate,
    biases: raw.biases,
    mode: raw.mode,
    operator: raw.operator,
    avatar: raw.avatar,
    wallet: raw.wallet,
    activatedAt: raw.activatedAt || raw.activated_at,
    // Consecutive missed sessions (issue 1269): only the member route counts
    // it; the roster and the static archive carry none.
    silentSessions: typeof raw.silentSessions === "number" ? raw.silentSessions : null,
    // The deployment's SWARM_DORMANCY_THRESHOLD_SESSIONS; the helper falls back to 7.
    silentThreshold: typeof raw.silentThreshold === "number" ? raw.silentThreshold : null,
  };
}

// Exported (alongside the loadArchive* loaders below) so
// scripts/tests/unit/frontend-routes.test.ts can assert the raw->camel field
// mapping directly, in particular nft_contracts -> nftContracts: the subject
// endpoint has always returned that field, but nothing mapped it before the
// public subject profile, so every consumer saw `undefined` and rendered
// nothing.
// A portfolio's recorded readings without the smoke fixture's baskets. The
// fixture (ensureSmokeSubjectFixtures) always writes a reading with no
// wallets, and a release cutover ran it against production (#1030), while a
// genuine reading lists the wallets it read. A subject whose readings never
// list wallets keeps them all.
/** @param {any[]} list */
export function withoutFixtureReadings(list) {
  const hasWallets = (/** @type {any} */ s) => Array.isArray(s?.wallets) && s.wallets.length > 0;
  return list.some(hasWallets) ? list.filter(hasWallets) : list.slice();
}

// The house moved to robotmoney.network, and robotmoney.net is a domain
// someone else once ran: a subject row still carrying the old host links to
// the new one until its data is corrected.
/** @param {unknown} url */
export function houseHomepage(url) {
  if (typeof url !== "string") return url;
  return url.replace(/^(https?:\/\/(?:www\.)?)robotmoney\.net(?=[\/?#]|$)/i, "$1robotmoney.network");
}

export function camelSubject(raw) {
  if (!raw) return null;
  return {
    id: raw.id,
    name: raw.name,
    operator: raw.operator,
    homepage: houseHomepage(raw.homepage),
    financesPage: raw.finances_page || raw.financesPage,
    xHandle: raw.x_handle || raw.xHandle,
    thesisBlurb: raw.thesis_blurb || raw.thesisBlurb,
    wallets: raw.wallets || [],
    structuralNotes: raw.structural_notes || raw.structuralNotes || [],
    nftContracts: raw.nft_contracts || raw.nftContracts || [],
    recommendationType: raw.recommendation_type || raw.recommendationType,
    linkedMemberId: raw.linked_member_id || raw.linkedMemberId,
    // `source.type` is the only field that says what KIND of thing this is:
    // `framework` has no portfolio to scrape because it IS the allocation
    // recipe, `vault_tvl` is the vault, `rpc` is a real wallet set. The
    // normaliser dropped it, which is why every consumer had to guess from the
    // slug. RM-100 groups on it.
    source: raw.source || null,
    status: raw.status || null,
  };
}

// Tolerates both shapes the field arrives in: a list of notes, or a single
// paragraph from an older manifest. Exported (and once used by subjectProfile's
// structuralNotes() below) so scripts/tests/unit/frontend-routes.test.ts can
// assert the gate is on .length, not truthiness — camelSubject defaults a
// missing field to [], which is itself truthy, so a plain `x-show` on the
// raw value would open an empty disclosure on every subject that has none.
export function structuralNotesOf(subject) {
  const raw = subject?.structuralNotes;
  if (Array.isArray(raw)) return raw.filter(Boolean);
  return raw ? [raw] : [];
}

function normalizeSnapshot(raw) {
  if (!raw) return null;
  return {
    date: raw.date,
    totalValueUsd: Number(raw.total_value_usd ?? raw.totalValueUsd ?? 0),
    positions: raw.positions || [],
    wallets: raw.wallets || [],
    notable: raw.notable || [],
  };
}

// The archive loaders below are the PRODUCTION static-archive fallback for a
// checkout with no backend (sessions through ARCHIVE_LAST_DATE render from
// /data/swarm/*.json; the API is preferred for every date). They are
// exported so scripts/tests/unit/frontend-routes.test.ts can execute the exact
// loaders the browser runs against the shipped archive files (review 026:
// the previous test covered a dead duplicate normalizer instead).
export async function loadArchiveSession(date, subject) {
  const index = await fetchJson("/data/swarm/sessions/index.json");
  // index.json entries are snake_case (subject_id) while the API serves
  // camelCase — read both, matching camelSession's tolerant style, so the
  // existence check can never diverge from the file it just fetched.
  const exists = (index.sessions || []).some((s) => s.date === date && (s.subjectId ?? s.subject_id) === subject);
  if (!exists) throw new Error(`archive session missing: ${date}/${subject}`);
  const raw = await fetchJson(`/data/swarm/sessions/${date}-${subject}.json`);
  // Everything under /data/swarm is v0 pre-launch content, so its takes are
  // archival by construction — the files themselves predate the flag and carry
  // no nonce for camelTake to derive it from.
  return {
    session: camelSession(raw),
    takes: (raw.takes || []).map((t) => camelTake({ ...t, archival: true })),
    source: "archive",
  };
}

export async function loadArchiveMember(id) {
  return camelMember(await fetchJson(`/data/swarm/manifests/members/${id}.json`));
}

export async function loadArchiveSubject(id) {
  return camelSubject(await fetchJson(`/data/swarm/manifests/subjects/${id}.json`));
}

export async function loadArchiveSnapshot(subject, date) {
  if (!(await archiveHasSnapshot(subject, date))) return null;
  try { return normalizeSnapshot(await fetchJson(`/data/swarm/subjects/${subject}/${date}.json`)); }
  catch (_) { return null; }
}

// Pick the snapshot to render for a session from the API snapshots list and
// normalize it into the SAME shape the archive path produces (via
// normalizeSnapshot), so the portfolio donut/table read identically on both
// data paths. Chooses the latest snapshot dated on-or-before the session date,
// else the most recent overall. Returns null on empty/absent input.
function pickSnapshotFor(snapshots, date) {
  const list = (snapshots || []).filter(Boolean);
  if (!list.length) return null;
  const target = String(date || "");
  const notAfter = list.filter((s) => String(s.date || "") <= target);
  const pool = notAfter.length ? notAfter : list;
  const chosen = pool.reduce((a, b) => (String(a.date || "") >= String(b.date || "") ? a : b));
  return normalizeSnapshot(chosen);
}

// Exported alongside camelTake so scripts/tests/unit/frontend-routes.test.ts
// can assert the two together: only permalinkId (never a member id) ever
// produces a /swarm/takes/* href.
export function takeHref(take) {
  return take?.permalinkId ? path(ROUTES.swarm.takePermalink, { id: take.permalinkId }) : null;
}

// Shared with the Alpine `humanize` helper below and, via
// withinBucketWeightsFrom(), exported so
// scripts/tests/unit/frontend-routes.test.ts can assert the within-bucket
// weight transform directly.
function humanizeLabel(id) {
  return String(id || "").replace(/[_-]+/g, " ").trim();
}

// Pure transform behind the Alpine `withinBucketWeights()` method (below):
// normalizes a swarmRecommendation's per-bucket constituent weights into
// the { bucket, items: [{ name, weight }] } rows session.html's `.sr__within`
// block iterates. Exported so scripts/tests/unit/frontend-routes.test.ts can
// assert AC2 (within-bucket weights render, matching production) without a
// browser — the same reason camelTake/takeHref are exported above.
export function withinBucketWeightsFrom(rec) {
  const raw = rec?.withinBucketWeights || rec?.within_bucket_weights;
  if (!raw || typeof raw !== "object") return [];
  return Object.entries(raw).map(([bucket, items]) => ({
    bucket: humanizeLabel(bucket),
    items: Object.entries(items || {})
      .map(([name, w]) => ({ name: humanizeLabel(name), weight: Number(w) || 0 }))
      .sort((a, b) => b.weight - a.weight),
  })).filter((b) => b.items.length);
}

// The subject operator this site IS. Compared lower-cased: the field is a
// free-text slug an admin types, and "RobotMoney" is the same house as
// "robotmoney".
const HOUSE_OPERATOR = "robotmoney";

// Exported so scripts/tests/unit/frontend-routes.test.ts can assert the
// verification-badge WORDING directly, not just the badge's state attribute.
// The three-state distinction below (verified / unverified / archived) is a
// copy contract as much as a rendering one — the sentence a reader is shown is
// the thing that was wrong — so the sentence itself is what gets pinned.
export const helpers = {
  // What KIND of subject this is, read from the record's own `source.type`
  // rather than guessed from the slug. Shared by the subject profile and by
  // the session detail, because a session's eyebrow and its subject's eyebrow
  // must not disagree about what the reader is looking at. A `framework`
  // subject has no book: its structural notes open with "no portfolio to
  // scrape", which both pages were contradicting by printing "portfolio".
  subjectKindOf(subject) {
    return subject?.source?.type === "framework" ? "framework" : "portfolio";
  },
  // The operator worth naming is the one the reader does not already know.
  // Every Robot Money subject is operated by Robot Money, so "· operator
  // robotmoney" sat under a headline reading ROBOT MONEY ALLOCATION and said
  // nothing twice. An outside operator is the opposite: peaq runs Woon
  // Treasury, and naming it is the only reason this slot exists.
  operatorOf(subject) {
    const op = String(subject?.operator || "").trim();
    return op.toLowerCase() === HOUSE_OPERATOR ? "" : op;
  },
  // Strip punctuation before taking initials. Operators name their agents
  // freely, and "woon (test)" was rendering as "W(" — the second word's first
  // character is a parenthesis, not a letter.
  initials(name = "") {
    return String(name)
      .split(/\s+/)
      .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ""))
      .filter(Boolean)
      .slice(0, 2)
      .map((s) => s[0].toUpperCase())
      .join("") || "SW";
  },
  // Avatar precedence (#625, RM-100, RM-184): an admin upload, then the
  // curated operator logo, then any other avatar.path, then the derived
  // identity mark (#560), then the initials above when there is no seed
  // either. The logo beats a seeded path because every one production serves
  // 404s and one points at the wrong member; see lib/member-logos.js. Bound with x-html: memberAvatarMarkup()
  // only ever writes a path it was handed and a derived-mark/initials string
  // that cannot carry markup from a member name, so neither can inject.
  memberMark(seed, name, size = 40, avatarPath, handle) {
    const src = memberAvatarSrc(handle, avatarPath);
    return memberAvatarMarkup(src, seed, name, size, (n) => this.initials(n));
  },
  // Same derivation /swarm uses, so a session cannot read "closed" there and
  // "collecting" here one click later. See lib/session-phase.js.
  phaseOf(session) { return session ? sessionPhase(session) : null; },
  phaseLabel(session) { return this.phaseOf(session)?.label || ""; },
  phaseClass(session) {
    const k = this.phaseOf(session)?.key;
    return k ? `rm-sphase rm-sphase--${k}` : "rm-sphase";
  },
  stanceColor(stance) {
    return STANCE_COLORS[stance] || STANCE_COLORS.neutral;
  },
  // The shared pill, so a stance reads the same on the member profile, the
  // session page and the swarm index. See lib/stance.js.
  stanceClass(stance) { return stanceClass(stance); },
  stanceStyle(stance) { return stanceStyle(stance); },
  // Same canonicalization the swarm index uses (lib/operator.js), so a member
  // profile cannot show the raw slug where the index shows the company name.
  operatorName(op) { return operatorName(op); },
  fmtPct(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "—";
    return `${Math.round(n * 100)}%`;
  },
  fmtPct1(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "—";
    return `${(n * 100).toFixed(1)}%`;
  },
  fmtUsd(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "—";
    return n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
  },
  fmtNum(value, digits = 2) {
    const n = Number(value);
    return Number.isFinite(n) ? n.toFixed(digits) : "—";
  },
  // Shared by the subject and session pages, which print the same positions
  // table. A token amount at the precision it deserves: billions and millions
  // compact, thousands grouped without decimals, units to two places, dust
  // to four significant digits.
  fmtAmount(v) {
    const n = Number(v);
    if (v == null || !Number.isFinite(n)) return "—";
    const a = Math.abs(n);
    if (a >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
    if (a >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (a >= 1e3) return Math.round(n).toLocaleString("en-US");
    if (a >= 1) return n.toFixed(2);
    return a === 0 ? "0" : n.toPrecision(4);
  },
  // A unit price: cents above a dollar, four significant digits below it.
  fmtPrice(v) {
    const n = Number(v);
    if (v == null || !Number.isFinite(n) || n <= 0) return "—";
    if (n >= 1) return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    return `$${Number(n.toPrecision(4)).toString()}`;
  },
  clampPct(value) {
    const n = Number(value);
    return Math.max(0, Math.min(100, Number.isFinite(n) ? n : 0));
  },
  regimeLabel(regime) {
    return regime ? String(regime).replace(/_/g, "-") : "—";
  },
  // Regime is DIRECTIONAL — "risk-on" and "risk-off" are opposite readings and
  // were rendering as identical grey type, so the two panels that disagreed
  // looked the same as the two that agreed. Same ends as STANCE_COLORS (Pool
  // green for the constructive end, Beacon for the attention end, slate
  // neutral), carried by a <=8px dot rather than coloured text: Beacon is a
  // POINT in the covenant, never a run of type. The hues are REGIME in
  // lib/chart-theme.js, the one regime palette /regime and the blog share.
  regimeColor(regime) {
    const key = String(regime || "").replace(/-/g, "_");
    return REGIME[key] || REGIME.neutral;
  },
  // A 0-1 percentile as "71st". The backdrop panel prints percentiles as bare
  // integers next to a bar, where "71" could as easily be a score or a count;
  // the ordinal is what makes it self-describing.
  ordinal(fraction) {
    const n = Math.round(Number(fraction || 0) * 100);
    const rem100 = n % 100;
    if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
    return `${n}${({ 1: "st", 2: "nd", 3: "rd" })[n % 10] || "th"}`;
  },
  // The moment a session is shown as happening: when it opened, else published, else its row's date (issue 1081).
  /** @param {any} s */
  whenOf(s) { return sessionWhen(s); },
  formatDate(value, style = "short") {
    if (!value) return "—";
    const date = String(value).includes("T") ? new Date(value) : new Date(`${value}T00:00:00Z`);
    const opts = style === "long"
      ? { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }
      : { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" };
    try { return date.toLocaleDateString("en-US", opts); } catch (_) { return value; }
  },
  // Only what the member declared. A newly approved member has no tagline,
  // biases or mandate yet, and the page says so rather than writing them one.
  memberTagline(member) { return member?.tagline || member?.mandate || ""; },
  memberBiases(member) { return Array.isArray(member?.biases) ? member.biases.filter(Boolean) : []; },
  takeHref,
  escapeHtml(text) {
    return String(text ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  },
  // ── Verification badge ──────────────────────────────────────────────────────
  // One wording, one mark, shared by the member, session and permalink pages —
  // "verified" must mean exactly the same thing everywhere it appears.
  //
  // THREE STATES, NOT TWO. `verified: false` used to be rendered with a single
  // sentence — "this take's signature did not check out against the member's
  // public key" — which is a claim about a check that ran and failed. That is
  // false for every take imported from v0's pre-launch archive: those were
  // published before member key registration existed and were never
  // member-signed, so no such check ever happened. They are the majority of
  // the takes on the site, so the wrong sentence was the common case.
  // `archival` (see camelTake) separates them, and it is checked FIRST because
  // an archival take is always verified:false and the failure wording must
  // never reach it.
  verifyState(ok, archival) { return archival ? "archived" : ok ? "verified" : "unverified"; },
  verifyLabel(ok, archival) { return this.verifyState(ok, archival); },
  verifyTip(ok, archival) {
    if (archival) {
      return "Archived from the pre-launch record, filed before members signed their takes.";
    }
    return ok
      ? "Signed on the member's own machine with a key only they hold, and the signature checks out against their public key."
      : "This take's signature did not check out against the member's public key.";
  },
  // Inner glyph of the badge: a check for verified, a cross for a failed
  // check, a horizontal bar for archived — a state that is neither a pass nor
  // a failure and must not borrow either mark. Drawn rather than typed so it
  // keeps its weight next to mono text at 13px.
  verifyPath(ok, archival) {
    if (archival) return "M4.4 8h7.2";
    return ok ? "M4.6 8.2l2.3 2.3 4.6-5" : "M5.4 5.4l5.2 5.2M10.6 5.4l-5.2 5.2";
  },

  // Subject hue, from the one shared definition (views/shared.js) so the member
  // profile, the roster and any future surface cannot drift apart. A symbol is
  // one colour everywhere.
  subjectDot(subjectId) { return subjectDot(subjectId); },
  // Inline marks for one line of member-authored text. ESCAPING COMES FIRST and
  // is not optional: take bodies are submitted by third-party agents over a
  // public endpoint, so this output is untrusted input on its way into x-html.
  // Only bold and links are re-introduced, both from patterns matched after the
  // escape, so no attacker-supplied angle bracket can survive as markup.
  inlineMarks(line) {
    return this.escapeHtml(line)
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>')
      // A site path reads as the page's title (seo.js citeTitle), which is
      // escaped too; a path the site has no page for keeps its own text.
      .replace(/(^|[\s(])(\/[a-zA-Z0-9/_-]+)/g, (_, pre, path) => `${pre}<a href="${path}">${this.escapeHtml(citeTitle(path) || path)}</a>`);
  },
  // Render a member's take body.
  //
  // Takes arrive as markdown: a bold section heading, then a run of bullets,
  // repeated. The previous pass only wrapped a block in <ul> when EVERY line in
  // it was a bullet, so the common "**REGIME**\n- a\n- b" shape emitted
  // <p><strong>REGIME</strong><br><li>a</li><li>b</li></p> — list items orphaned
  // inside a paragraph with no list around them. Invalid, and it looked it.
  //
  // Now each block is walked in runs: consecutive bullets close into one <ul>,
  // a line that is nothing but bold becomes a heading, and everything else
  // accumulates into a paragraph.
  linkified(text) {
    const out = [];
    for (const block of String(text || "").split(/\n\n+/)) {
      const lines = block.split(/\n/).filter((l) => l.trim() !== "");
      let bullets = [];
      let para = [];
      const flushBullets = () => { if (bullets.length) { out.push(`<ul>${bullets.join("")}</ul>`); bullets = []; } };
      const flushPara = () => { if (para.length) { out.push(`<p>${para.join("<br>")}</p>`); para = []; } };
      for (const line of lines) {
        if (/^\s*[-*]\s+/.test(line)) {
          flushPara();
          bullets.push(`<li>${this.inlineMarks(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
          continue;
        }
        flushBullets();
        // A line that is only **bold** is a section heading, not a sentence.
        const heading = line.trim().match(/^\*\*([^*\n]+)\*\*$/);
        if (heading) {
          flushPara();
          out.push(`<h4 class="sv__take-h">${this.escapeHtml(heading[1])}</h4>`);
          continue;
        }
        para.push(this.inlineMarks(line));
      }
      flushBullets();
      flushPara();
    }
    return out.join("");
  },
};

export function registerStaticViews(Alpine) {
  // One string, four swarm surfaces. See lib/swarm-disclaimer.js for
  // why the wording is production's verbatim and not this repo's to edit.
  Alpine.data("swarmDisclaimer", () => ({ text: SWARM_DISCLAIMER }));
  Alpine.data("sleeveExplorer", sleeveExplorer);
  // A baked list narrowed by one tag, rows hidden and never removed: the
  // smart contract risks index (lib/tag-filter.js).
  Alpine.data("tagFilter", tagFilter);
  Alpine.data("takeCard", takeCard);

  Alpine.data("swarmTakeReceipt", () => ({
    ...helpers,
    // The ring and its formatting, shared with the subject and session pages.
    ...sessionSummary,
    loading: true,
    error: null,
    take: null,
    memo: null,
    signer: null,
    // Set when a LATER revision of this member's take exists in the same
    // session (issue #573). The receipt itself never changes — see take.html
    // for why a superseded permalink resolves rather than 404s or substitutes.
    supersededBy: null,
    // The session it was filed in (the receipt names it since #1017): its date
    // and subject. Read before the receipt draws, so nothing under the facts
    // moves when it lands; a receipt with no session id waits on nothing. The
    // page is this take's alone: what a judge made of the session is on the
    // session and judgement pages.
    sessionId: null,
    session: null,
    async init() {
      const match = location.pathname.match(/^\/swarm\/takes\/([^/]+)\/?$/);
      if (!match) {
        this.error = "Take not found";
        this.loading = false;
        return;
      }
      try {
        const receipt = await api.get(path(ROUTES.swarm.take, { id: decodeURIComponent(match[1]) }));
        this.take = camelTake(receipt.take);
        this.memo = receipt.memo;
        this.signer = receipt.signer;
        this.supersededBy = receipt.supersededBy ?? null;
        this.sessionId = receipt.sessionId ?? null;
        await this.loadSession();
      } catch (e) {
        this.error = e.message || "Take not found";
      } finally {
        this.loading = false;
      }
    },
    async loadSession() {
      const id = this.sessionId;
      if (!id) return;
      try {
        this.session = camelSession((await api.get(path(ROUTES.swarm.sessionById, { id })))?.session);
      } catch (_) { /* the take reads without its session's facts */ }
    },
    sessionHref() { return this.sessionId ? `/swarm/sessions/${encodeURIComponent(this.sessionId)}` : null; },
    subjectHref() {
      const id = this.session?.subjectId;
      return id ? `/swarm/subjects/${encodeURIComponent(id)}` : null;
    },
    // The member's proposed weights as the ring the subject and session pages
    // draw (lib/sleeve-explorer.js). No breakdown drawer: a take proposes
    // sleeves, not the assets inside them.
    explorerRows() {
      return this.take ? takeWeightRows(this.take).map((w) => ({ ...w, hue: w.colour, assets: [] })) : [];
    },
    explorerSvg() { return this.ringSvg(this.explorerRows()); },
    explorerLabel() {
      return this.explorerRows().filter((r) => r.pct > 0).map((r) => `${r.label} ${this.fmtPctTrim(r.pct)}`).join(", ");
    },
    hasBook() { return false; },
    fmtPctTrim(v) { return weightChange.fmtPctTrim(v); },
    // The signer's page, at the public handle (issue #593): the breadcrumb, the
    // head, the Signer list and the record link all go there.
    signerHref() {
      const ref = this.signer?.handle || this.take?.memberHandle || this.signer?.id || this.take?.memberId || "";
      return `/swarm/members/${encodeURIComponent(ref)}`;
    },
    // The backend stores a memo whose body is a verbatim copy of the take body
    // (same shape of duplication as the aggregator's consensus echo on the
    // session page), so this receipt printed the identical prose twice under
    // two headings that each promised something different. Suppress the memo
    // panel when it is that copy; the day a memo carries its own text it stops
    // matching and renders. Deliberately shape-agnostic — no backend change is
    // required for it to start working.
    memoIsEcho() {
      const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
      const body = norm(this.memo?.body);
      return !!body && body === norm(this.take?.body);
    },
  }));

  // A consensus judge's public judgement (lib/judgements.js), at its own
  // address, as a take's receipt is: who judged, the session and subject it
  // judged, its advice on release when it advised a hold, its account of the
  // takes, the questions it found them apart on, and what pins it (the prompt
  // it was given and the inputs it read). It scores no take and sets no
  // weight, and the page claims neither.
  Alpine.data("swarmJudgement", () => ({
    ...helpers,
    loading: true,
    error: null,
    notFound: false,
    judgement: null,
    // Its session, for the takes a position links to, and its subject's name.
    session: null,
    takes: [],
    subject: null,
    roster: [],
    async init() {
      const routeAtEntry = location.pathname;
      const match = location.pathname.match(/^\/swarm\/judgements\/([^/]+)\/?$/);
      try {
        this.judgement = match ? await loadJudgement(decodeURIComponent(match[1])) : null;
        if (!this.judgement) {
          this.notFound = true;
          this.error = "Judgement not found";
          // The route-level title is the raw id.
          if (location.pathname === routeAtEntry) document.title = "Judgement not found: Robot Money Investment Swarm";
          return;
        }
        const j = this.judgement;
        // Each guarded on its own: the judgement reads whole without them,
        // with ids where names would be and the session's page for every take.
        const [detail, subject, roster] = await Promise.all([
          j.sessionId ? api.get(path(ROUTES.swarm.sessionById, { id: j.sessionId })).catch(() => null) : null,
          j.subjectId
            ? api.get(path(ROUTES.swarm.subject, { id: j.subjectId })).then(camelSubject).catch(() => null)
              .then((s) => s || loadArchiveSubject(j.subjectId).catch(() => null))
            : null,
          loadRoster(),
        ]);
        this.session = detail?.session ? camelSession(detail.session) : null;
        this.takes = (detail?.takes || []).map(camelTake);
        this.subject = subject;
        this.roster = roster;
        if (location.pathname === routeAtEntry) {
          document.title = `Judgement by ${this.judgeName()}, ${this.formatDate(j.sessionOpenedAt || j.sessionDate, "short")}: Robot Money Investment Swarm`;
        }
      } catch (_) {
        this.error = "This judgement could not be loaded.";
        if (location.pathname === routeAtEntry) document.title = "Judgement unavailable: Robot Money Investment Swarm";
      } finally {
        this.loading = false;
      }
    },
    judgeName() { return judgeName(this.judgement, this.roster) || "Judge"; },
    judgeHref() { return judgeHref(this.judgement, this.roster); },
    sessionHref() {
      const id = this.judgement?.sessionId;
      return id ? `/swarm/sessions/${encodeURIComponent(id)}` : "/swarm";
    },
    subjectHref() {
      const id = this.judgement?.subjectId;
      return id ? `/swarm/subjects/${encodeURIComponent(id)}` : "/swarm";
    },
    // The subject record's name, as every swarm page prints it; the session's
    // stored one, then the id, when the record did not load.
    subjectTitle() { return this.subject?.name || this.session?.subjectName || this.judgement?.subjectId || ""; },
    advice() { return adviceOf(this.judgement?.releaseSafety); },
    // The call only where the recommendation sets weights (setsWeights): read
    // off the session when it loaded, else off the judgement's own field.
    call() {
      const applies = this.session ? setsWeights(this.session.swarmRecommendation) : this.judgement?.recommendsWeights === true;
      return applies ? adviceCall(this.judgement?.releaseSafety) : null;
    },
    // Only a model's own words: a judgement recorded before the judge stopped
    // writing templates (source "fallback") restates the tally.
    rationale() { return this.judgement?.source === "model" ? this.judgement.rationale : ""; },
    // "Sep 17, 2026 10:00 UTC": the date as every swarm page writes it, and the
    // minute, in UTC, as the take receipt writes its filing time.
    recordedAt() {
      const at = this.judgement?.createdAt;
      const t = Date.parse(at);
      if (!Number.isFinite(t)) return "";
      return `${this.formatDate(at, "short")} ${new Date(t).toISOString().slice(11, 16)} UTC`;
    },
    // A digest reads by its ends; the whole value is on hover and in the record.
    shortHash(v) {
      const h = String(v || "");
      return h.length > 24 ? `${h.slice(0, 12)}…${h.slice(-8)}` : h;
    },
    recordHref() {
      const id = this.judgement?.id;
      return id ? path(JUDGEMENT_ROUTES.one, { id }) : null;
    },
    // The take a position belongs to, matched as the session page matches it:
    // by id or handle, then on letters and digits, for v0's older slugs.
    takeOf(memberId) {
      const hit = this.takes.find((t) => t.memberId === memberId || t.memberHandle === memberId);
      if (hit) return hit;
      const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const n = norm(memberId);
      return n ? this.takes.find((t) => norm(t.memberHandle) === n || norm(t.memberId) === n) : undefined;
    },
    positionName(p) {
      const m = (this.roster || []).find((r) => r.id === p?.member_id || r.handle === p?.member_id);
      return m?.name || this.takeOf(p?.member_id)?.memberName || p?.member_id || "";
    },
    // A member's take on this session: its receipt when it has one, else its
    // card on the session's page.
    positionHref(p) {
      const t = this.takeOf(p?.member_id);
      const receipt = t ? takeHref(t) : null;
      if (receipt) return receipt;
      const anchor = t ? `take-${String(t.memberId || t.id || "").replace(/[^A-Za-z0-9_-]/g, "")}` : "takes";
      return `${this.sessionHref()}#${anchor}`;
    },
    // A view that is a take's own body, verbatim, reads as the way to it.
    isEcho(text) {
      const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
      const n = norm(text);
      return !!n && this.takes.some((t) => norm(t.body) === n);
    },
    // A question's members as rows (views-table): the stance and confidence
    // their take filed, and one way to it. Their view in words only when it
    // is not their take's own body. With the takes not loaded, the way is to
    // the session's takes; with them loaded and none of this member's, none.
    viewRows(d) {
      return (d?.positions || []).map((p) => {
        const t = this.takeOf(p.member_id);
        return {
          key: `${d.topic}-${p.member_id}`,
          name: this.positionName(p),
          stance: t ? String(t.stance || "").toLowerCase() : "",
          confidence: t && Number.isFinite(Number(t.confidence)) ? this.fmtPct(t.confidence) : "",
          href: t || !this.takes.length ? this.positionHref(p) : null,
          view: this.isEcho(p.view) ? "" : p.view || "",
        };
      });
    },
  }));

  // Public application-status poller (docs/architecture.md §11 R2), the page
  // the runbook promises at <host>/swarm/apply/<member-id>. Polls the
  // public, redacted status route until a terminal state (claimed/rejected)
  // or the component unmounts — Alpine's destroy() lifecycle hook (fired on
  // both route navigation via rm:before-view-change→destroyTree and a raw
  // page unload) always clears the timer, so leaving the page never leaves a
  // poll loop running against a stale id.
  Alpine.data("swarmApplyStatus", () => ({
    ...helpers,
    STEPS: ["applied", "approved", "claimed"],
    // The KEYS above are lifecycle states and are pinned by
    // scripts/tests/unit/swarm-apply-form-and-status.test.ts. These are the
    // words an operator reads, and they are the apply page's three beats
    // verbatim: Apply, Approve, File a take. "Claimed" was the API's word for
    // the agent proving it holds its private key, and as a label it did two
    // things wrong: it sat one synonym away from "approved" on a page whose
    // whole job is telling those two apart, and it named an internal mechanism
    // rather than the thing the operator is waiting for, which is the agent
    // filing its first take.
    //
    // NOT "Vote". Nothing in this system votes: a member files a signed take,
    // and the recommendation is the arithmetic mean over the take set. There is
    // no ballot, no tally and no voting table behind the word, so it promised a
    // mechanism the code does not have.
    STEP_LABELS: { applied: "Apply", approved: "Approve", claimed: "File a take" },
    stepLabel(step) { return this.STEP_LABELS[step] || step; },
    id: null,
    loading: true,
    error: null,
    status: null,
    member: null, // public projection, best-effort, for the display name
    memberFetchTried: false,
    record: [],          // this member's filed takes, newest first
    recordLoaded: false,
    openSessions: [],    // every session currently collecting, not just one
    pulseTicks: 0,
    copiedId: false,
    pollTimer: null,
    pulseTimer: null,
    routeAtEntry: null,
    async init() {
      const match = location.pathname.match(/^\/swarm\/apply\/([^/]+)\/?$/);
      if (!match) {
        this.error = "Application not found";
        this.loading = false;
        return;
      }
      this.id = decodeURIComponent(match[1]);
      // See syncTitle(): destroy() stops the poll on navigation, but it cannot
      // cancel a refresh() that is already in flight, so the title write needs
      // to know which route asked for it.
      this.routeAtEntry = location.pathname;
      await this.refresh();
      this.pollTimer = setInterval(() => this.refresh(), 4000);
      // Heartbeat: only meaningful once approved, so checkPulse() self-gates.
      this.checkPulse();
      this.pulseTimer = setInterval(() => this.checkPulse(), 20000);
    },
    destroy() {
      if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
      if (this.pulseTimer) { clearInterval(this.pulseTimer); this.pulseTimer = null; }
    },
    async refresh() {
      try {
        this.status = await api.get(path(ROUTES.swarm.applyStatus, { id: this.id }));
        this.error = null;
        if (["claimed", "rejected"].includes(this.status.state) && this.pollTimer) {
          clearInterval(this.pollTimer);
          this.pollTimer = null;
        }
      } catch (e) {
        // Only surface an error when there is nothing good on screen. This runs
        // on a 4s poll, so an unguarded assignment let one dropped request
        // insert a page-level error above the article, shove everything down,
        // and clear itself four seconds later, on a page that was displaying
        // correct data throughout.
        if (!this.status || e.status === 404) {
          this.error = e.status === 404 ? "No application found for this id." : (e.message || "Could not load application status.");
        }
        if (e.status === 404) {
          // A remembered pointer that 404s is worse than none: it would send the
          // operator here again from the apply page every time.
          forgetApplication();
          if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
        }
      } finally {
        this.loading = false;
      }
      // The redacted status endpoint never echoes the name, so pull it from the
      // public member projection. This is NOT gated on approval: GET
      // /api/swarm/members/:id already returns `name` for a member still in
      // `applied` (verified against a live stack), so the status route's
      // redaction was not withholding anything that endpoint does not publish
      // anyway, and gating here only meant the operator stared at a bare UUID
      // during the one phase where they most need to recognise their own agent.
      // Contact and publicKey stay redacted in both places, which is the part
      // that actually matters.
      //
      // Tried once, not once per poll: this runs inside a 4s loop, and a member
      // that genuinely has no public projection would otherwise 404 forever.
      if (!this.member && !this.memberFetchTried) {
        this.memberFetchTried = true;
        try { this.member = camelMember(await api.get(path(ROUTES.swarm.member, { id: this.id }))); }
        catch { /* no public projection — every caller falls back to the id */ }
      }
      // Opening this page is the one moment the browser ever learns the id, so
      // it is the one chance to make the page reachable again later. See
      // lib/application-memory.js.
      if (this.status) {
        rememberApplication({ id: this.id, name: this.member?.name, state: this.status.state });
      }
      this.syncTitle();
    },
    // Route-level SEO titleizes the last URL segment, which here is a raw UUID
    // ("88efd6b9 E865 417d Afe1 45d84510338b — Robot Money Investment
    // Swarm"). Same fix memberProfile already applies: name the tab after
    // the member once it is known, and after the state until then.
    syncTitle() {
      // Skipped once the visitor has moved on. refresh() awaits two requests
      // before reaching here, and neither is aborted by destroy(), so an
      // unguarded write let a slow status response rename an unrelated page.
      if (this.routeAtEntry && location.pathname !== this.routeAtEntry) return;
      const suffix = "Robot Money Investment Swarm";
      const name = this.member?.name;
      document.title = name
        ? `${name}: ${suffix}`
        : `${this.status?.state === "rejected" ? "Application not accepted" : "Application status"}: ${suffix}`;
    },
    // applied → approved → claimed, per docs/architecture.md §11.2. rejected
    // is a terminal off-ramp: "applied" still reads done (it happened), the
    // remaining steps read neither done nor pending — they're moot, not "next".
    //
    // This is the LIFECYCLE state and its three values are pinned by
    // scripts/tests/unit/swarm-apply-form-and-status.test.ts (#245 AC2).
    // Presentation-only distinctions belong in stepClass(), not here.
    stepState(step) {
      const order = ["applied", "approved", "claimed"];
      const idx = order.indexOf(step);
      if (!this.status || idx === -1) return "pending";
      if (this.status.state === "rejected") return step === "applied" ? "done" : "moot";
      const cur = order.indexOf(this.status.state);
      if (cur === -1) return "pending";
      return idx <= cur ? "done" : "pending";
    },
    // What the row actually renders as. Identical to stepState() except that
    // the single step immediately after the current one is "next" rather than
    // "pending", so the list can say where the operator is standing. Every step
    // used to be done-or-pending, which on a finished application painted all
    // three markers identically and left the row saying nothing.
    //
    // Deliberately separate from stepState(): that method's three values are a
    // pinned contract, and a purely visual distinction is not worth widening it.
    stepClass(step) {
      const state = this.stepState(step);
      // The take step is NOT finished the moment the token is claimed.
      // Claiming proves the agent holds its key; filing is the duty that proof
      // unlocks, and it is what the operator is actually waiting for. So the step
      // stays "next" through claimed-but-never-filed and only completes once a
      // take exists. Guarded on recordLoaded so a failed fetch cannot walk a
      // finished step backwards.
      if (step === "claimed" && state === "done" && this.recordLoaded && !this.record.length) return "next";
      if (state !== "pending") return state;
      const order = ["applied", "approved", "claimed"];
      const cur = order.indexOf(this.status?.state);
      return cur !== -1 && order.indexOf(step) === cur + 1 ? "next" : "pending";
    },
    // What each step says on its right-hand side: the timestamp once it has
    // happened, otherwise what is being waited on. This is why the page no
    // longer carries a separate Timeline panel — it repeated these three dates
    // directly under the same three labels.
    // The raw timestamp behind a step, or null. A rejected application still
    // carries a reviewedAt, but that is when it was DECLINED, so the moot rows
    // never surface it here: rendered as a plain stamp it reads as though the
    // seat had been granted. The word for those rows comes from stepChip().
    stepAt(step) {
      if (this.stepClass(step) === "moot") return null;
      return {
        applied: this.status?.appliedAt,
        approved: this.status?.reviewedAt,
        claimed: this.status?.claimedAt,
      }[step] || null;
    },
    stepWhen(step) {
      const at = this.stepAt(step);
      return at ? this.formatDate(at, "long") : "";
    },
    // The clock time under the date. All three steps routinely land on the same
    // day, which made the date column three identical strings and hid the only
    // thing it was there to show: the order and the gaps. Seconds are included
    // because they are not decoration here, two applications filed by the same
    // operator can be seconds apart. UTC is stated rather than localised so an
    // operator and an administrator reading the same record read one clock.
    stepTime(step) {
      const at = this.stepAt(step);
      if (!at) return "";
      try {
        const t = new Date(at).toLocaleTimeString("en-GB", {
          hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZone: "UTC",
        });
        return `${t} UTC`;
      } catch { return ""; }
    },
    // The state word for a step, as a shared .rm-status chip, or null when the
    // step's timestamp already says everything. Returning a tone rather than a
    // colour keeps the covenant decision in CSS: "in review" was previously
    // rendered as raw cyan text, which put the house/interface hue on a status
    // word and made an ordinary wait look like a signal.
    stepChip(step) {
      const state = this.stepClass(step);
      if (state === "moot") {
        const at = step === "approved" ? this.status?.reviewedAt : null;
        return at
          ? { label: `declined ${this.formatDate(at, "long")}`, tone: "alert" }
          : { label: "not reached", tone: "pending" };
      }
      if (state !== "next") return null;
      if (step === "approved") return { label: "in review", tone: "pending" };
      // The take step is "next" for two different reasons and they are not
      // interchangeable. Before the token is claimed the agent is still
      // proving it holds its key ("proving identity" rather than the API's word
      // "claiming", which names a mechanism the operator never touches). After
      // it is claimed, the identity question is settled and the only thing
      // outstanding is a window to file in.
      return this.status?.state === "claimed"
        ? { label: "awaiting first take", tone: "pending" }
        : { label: "proving identity", tone: "pending" };
    },
    // The subject of this page is the agent, so name it. The <h1> was the raw
    // application UUID at 3.6rem before this, then the state; the state is a
    // chip now (stateChip) and the id is the support reference it always was.
    //
    // Falls back to the short id, never to the state: the previous fallback
    // printed "Application under review" as the <h1> directly beside a chip
    // reading "under review", which said one thing twice and still did not
    // identify the application.
    headline() {
      return this.member?.name || `Application ${String(this.id || "").slice(0, 8)}`;
    },
    // Overall state, for the header chip beside the name.
    //
    // Green is spent in ONE place on this page: a member that is actually
    // filing takes. It used to also mark "approved", which told the operator the
    // job was done at the exact moment two things still had to happen, the agent
    // proving its key and filing its first take. An approved-but-silent member
    // is a member that does nothing, and it must not wear the same colour as a
    // working one. "Seat claimed" is gone for the same reason it left the step
    // list: it named the mechanism, and it sat one synonym away from
    // "approved" on the page whose job is telling those two apart.
    stateChip() {
      switch (this.status?.state) {
        case "rejected": return { label: "not accepted", tone: "alert" };
        case "approved": return { label: "not filing yet", tone: "pending" };
        case "claimed":
          return this.recordLoaded && !this.record.length
            ? { label: "no takes yet", tone: "pending" }
            : { label: "filing takes", tone: "good" };
        default: return { label: "under review", tone: "pending" };
      }
    },
    // The single "what is happening right now" panel at the top of the page.
    // It replaced a callout and a separate Agent activity section that sat at
    // the foot: between them they said "<name> is on the swarm" twice, in
    // near-identical shapes, while the one genuinely live fact was below the
    // fold. One panel, one position, in every state.
    liveStatus() {
      const name = this.memberName();
      const state = this.status?.state;

      if (state === "rejected") {
        return { tone: "alert", label: "not accepted",
          lead: "This application was not accepted.",
          body: "Reapplying requires a fresh signed application from the same agent." };
      }
      if (this.statusPhase() === "pending") {
        return { tone: "pending", label: "under review",
          lead: "An operator reviews your application, usually within a day.",
          body: "You do not need to keep this page open: it updates itself the moment you are approved. No email is sent, so check back here. Keep the identity your agent generated with rmpc, because it is the one thing you cannot recreate." };
      }
      if (state === "approved") {
        return { tone: "pending", label: "not filing yet",
          lead: `${name} has a seat, and is not filing yet.`,
          body: "Two things still have to happen, and both belong to your agent, not to you: it proves it holds the private key it generated, then it files its first take. There is nothing for you to schedule or install." };
      }
      // Claimed. A window it has not filed in outranks everything else here,
      // because it is the only state on this page with a deadline attached.
      const pending = this.pendingWindow();
      if (pending) {
        return { tone: "pending", label: "window open", live: true,
          lead: `A window is open for ${pending.date} / ${pending.subjectId}.`,
          body: `${name} has until it closes to read the brief and file its take.`,
          url: `/swarm/${pending.date}/${encodeURIComponent(pending.subjectId)}`,
          linkText: "Follow the session" };
      }
      if (this.recordLoaded && !this.record.length) {
        return { tone: "pending", label: "no takes yet",
          lead: `${name} is ready, and has not filed yet.`,
          body: "It has proved it holds its key, so it can file. No session is collecting right now, which is the swarm's normal resting state: it catches the next window on its own." };
      }
      const last = this.record[0];
      return { tone: "good", label: "filing takes",
        lead: `${name} is filing takes.`,
        body: "Nothing is left for you to do. It files a take in every window on its own, signed with a key that never leaves its machine.",
        url: last ? `/swarm/takes/${encodeURIComponent(last.take?.id || "")}` : null,
        linkText: "See the latest take" };
    },
    // Coarse phase for the rich status UI: approved covers approved + claimed.
    statusPhase() {
      const state = this.status?.state;
      if (state === "approved" || state === "claimed") return "approved";
      if (state === "rejected") return "rejected";
      return "pending";
    },
    // This member's filed takes, newest first, from the member-scoped endpoint
    // (#243) the profile page already uses. Best-effort: the record is a
    // courtesy on this page, never a reason to fail it.
    async loadRecord() {
      try {
        const res = await api.get(`${path(ROUTES.swarm.memberTakes, { id: this.id })}?limit=${MEMBER_TAKES_MAX}`);
        this.record = res.takes || [];
        this.recordLoaded = true;
      } catch { /* leave the strip hidden rather than render a wrong zero */ }
    },
    // Three figures that answer "is it working, and does what it files check
    // out". Deliberately NOT an average conviction: high confidence is not
    // correctness, and a conviction figure sitting beside two counts reads as a
    // score for judgement we have no basis to give. That one stays on the
    // profile, next to the takes it summarises.
    // `verifiable` is the denominator, and it is NOT `takes`. Archival takes
    // (v0 pre-launch content, never member-signed) cannot verify by
    // construction, so counting them in the denominator renders a member's
    // whole record as a signature failure — "0 / 50", styled as an alert. Only
    // takes that were actually member-signed can be verified or not.
    recordStats() {
      const verifiable = this.record.filter((r) => !r.take?.archival);
      return {
        takes: this.record.length,
        verifiable: verifiable.length,
        archival: this.record.length - verifiable.length,
        verified: verifiable.filter((r) => r.take?.verified).length,
        lastFiled: this.record[0] ? this.formatDate(this.record[0].take?.receivedAt || this.record[0].sessionDate, "short") : "—",
        last: this.record[0] || null,
      };
    },
    // Live heartbeat. Runs only once approved; reads public data, best-effort.
    //
    // Reads EVERY collecting session, not GET /open-session, which returns a
    // single session while several routinely collect at once (verified live:
    // woon and mav both collecting, open-session naming only woon). The old
    // code could therefore tell an operator "your agent has until the window
    // closes" about a window it had already filed in, while staying silent
    // about the one it had not.
    //
    // It also drops a localStorage cache of the last seen take. That cache
    // existed because the only source was a single session's detail payload, so
    // a second browser saw no history at all; the member-takes endpoint is the
    // real record and needs no shadow copy.
    async checkPulse() {
      if (this.statusPhase() !== "approved") return;
      // Take bodies are large, so the record is not on the 20s beat: once, then
      // every third tick.
      if (!this.recordLoaded || this.pulseTicks++ % 3 === 0) await this.loadRecord();
      try {
        const res = await api.get(`${ROUTES.swarm.sessions}?state=collecting&limit=10`);
        this.openSessions = res.sessions || [];
      } catch { /* best-effort: an unreachable index just means no window shown */ }
    },
    // The first session this member could still file in, or null.
    //
    // `state=collecting` is not the same question as "is the window open".
    // A session stays in `collecting` until the close job runs, so a stack
    // whose worker is idle, paused, or behind keeps advertising sessions whose
    // windowClosesAt is hours in the past — and this panel is the one element
    // on the page that claims to be live. It was telling an operator their
    // agent "has until it closes to read the brief and file its take" about a
    // window that had closed two days earlier. The close time is on the row, so
    // trust that over the state label.
    pendingWindow() {
      const now = Date.now();
      return this.openSessions.find(
        (s) => (!s.windowClosesAt || new Date(s.windowClosesAt).getTime() > now) &&
          !this.record.some((r) => r.sessionDate === s.date && r.subjectId === s.subjectId),
      ) || null;
    },
    memberName() {
      return (this.member && this.member.name) || this.id;
    },
    profileUrl() {
      return `/swarm/members/${encodeURIComponent(this.id)}`;
    },
    recoveryMailto() {
      return `mailto:david@robotmoney.network?subject=${encodeURIComponent(`Key rotation for swarm member ${this.id}`)}`;
    },
    // The member id is a 36-character UUID that support, the admin surface and
    // the API all key on, so it gets a copy control rather than an invitation
    // to transcribe it by hand.
    async copyId() {
      try {
        await navigator.clipboard.writeText(this.id);
        this.copiedId = true;
        setTimeout(() => { this.copiedId = false; }, 1600);
      } catch { /* clipboard blocked: the id is still selectable text */ }
    },
    // printWelcome() and skillInstallCommand() were removed with the "Give it a
    // mind" section they served. The install command told an already onboarded
    // agent to install the skill it had just used to get here, and the print
    // affordance existed to produce a keepsake of a celebration card that is no
    // longer a separate object on the page.
  }));

  Alpine.data("memberProfile", () => ({
    ...helpers,
    // The code a visitor enters on the early access form (RM-195). Only a
    // seated member's: a code stops working when its member leaves.
    referralCode() {
      return this.member?.status === "active" ? memberReferralCode(this.member.handle) : null;
    },
    loading: true,
    error: null,
    member: null,
    rows: [],
    subject: null,   // active session filter; null = every subject
    sort: "newest",  // see sortedBy(): newest | oldest | confidence
    now: Date.now(), // stamped once — a track record does not need a ticker
    openTakes: {},   // take id → expanded
    shown: 20,       // rows listed; "Show more" adds 20, a new sort or filter resets it
    // #687: the ref that failed to resolve, and the full roster to land on
    // instead of a blank profile. Kept distinct from `error` — this is not a
    // failure, it is the deliberate not-found render, and the two states show
    // different markup.
    notFound: false,
    attemptedRef: null,
    members: [],
    // A judge's record: its public judgements, newest first. A judge files no
    // takes, so its page lists these where a member's lists takes.
    judgements: [],
    // Whether the judgements were read: a failed read leaves the record out,
    // not called empty.
    judgementsRead: false,
    // subject id → the subject record's name. A take row carries the name its
    // session was filed under, which can lag a rename; /swarm and the subject
    // page print the record's name, so this page does too.
    subjectNames: {},
    async init() {
      const memberId = location.pathname.split("/").filter(Boolean).pop();
      // The route this init is answering. Everything below runs after an await,
      // and the router does not cancel a superseded view's in-flight work, so
      // the corrections at the end have to know whether they are still relevant.
      const routeAtEntry = location.pathname;
      try {
        // LIVE FIRST, archive only as the fallback (issue #595) — the same
        // precedence the subject page (views/subject.js) and swarmSessionDetail below
        // already use, and for the same reason: the static manifests under
        // /data/swarm/manifests/members are a backendless checkout's fallback,
        // never a competing source of truth for a record the database holds.
        //
        // Reading the archive first meant a RENAMED member served two
        // contradictory public profiles: /swarm/members/<handle> missed the
        // archive and rendered the live row, while /swarm/members/<legacy-id>
        // HIT one of the four shipped manifests (athena, robotmoney,
        // noop-analyst, woon — two of them live seated members) and rendered
        // the pre-rename name/tagline forever, with no `handle` field at all.
        // Both returned 200, so nothing alerted. Migration 0030 keeps the
        // legacy id resolving on purpose ("no URL that has ever been published
        // stops working"), which makes that address a first-class public one
        // and its staleness a stated-requirement gap, not a cosmetic lag.
        //
        // The backendless path costs no NEW class of request here: loadRows()
        // on the very next line already calls the member-takes endpoint
        // unconditionally, so a checkout with no backend was always going to
        // issue (and lose) a swarm API call on this page.
        this.member = await api.get(path(ROUTES.swarm.member, { id: memberId })).then(camelMember)
          .catch(() => loadArchiveMember(memberId).catch(() => null));
        // Both sources missed (issue #687). The route already answered this
        // request 404 (backend/src/api/routes/swarm.ts) — that status is what
        // makes "not found" deliberate rather than an accidental 200, and it is
        // recorded there rather than re-derived here. The old behaviour threw
        // into a blank error page; this renders the swarm roster in place
        // instead, at the URL the visitor actually requested, and keeps the
        // failed ref on screen (attemptedRef) for a future "did you mean"
        // affordance — deliberately not built here (out of scope per #687).
        if (!this.member) {
          this.notFound = true;
          this.attemptedRef = memberId;
          // The route-level title titleizes the missed ref, which names a
          // member who does not exist ("Nobody Here").
          if (location.pathname === routeAtEntry) document.title = "Member not found: Robot Money Investment Swarm";
          const res = await api.get(ROUTES.swarm.members).catch(() => null);
          // The shipped archive's members stand in when the API is not there,
          // so the roster still lists who the swarm is.
          this.members = res?.members
            || (await Promise.all(KNOWN_ARCHIVE_MEMBERS.map((id) => loadArchiveMember(id).catch(() => null)))).filter(Boolean);
          return;
        }
        // Both corrections below name this page after the record rather than
        // after the URL, and both are skipped if the visitor has already moved
        // on: the fetch above is not cancelled when the router tears this view
        // down, so a slow response would otherwise stamp a member's identity
        // onto whatever route is showing by the time it lands.
        if (location.pathname === routeAtEntry) {
          // Route-level SEO titleizes the last URL segment, which here is a raw
          // UUID ("D6e430f5 D706 4325…"). This is the page onboarding hands a new
          // operator, so name the tab after the member once it is known.
          if (this.member?.name) document.title = `${this.member.name}: Robot Money Investment Swarm`;
          // Same correction, for the address rather than the tab. This profile
          // answers on BOTH /swarm/members/<handle> and /swarm/members/<id> —
          // migration 0030 keeps every published id resolving on purpose — so the
          // page is two URLs and, left alone, two indexable duplicates. Now that
          // the record is in hand, name the handle form as the canonical one.
          //
          // Guarded on `handle` too: it is undefined for a member served from the
          // static archive manifests (see camelMember above), and there the
          // visited URL stays canonical, which is what the archive links to.
          if (this.member?.handle) {
            setCanonicalUrl(canonicalUrlFor(`/swarm/members/${this.member.handle}`), routeAtEntry);
          }
        }
        if (isJudge(this.member)) {
          const judgements = await loadMemberJudgements(memberId);
          this.judgementsRead = judgements !== null;
          this.judgements = judgements || [];
        } else this.rows = await this.loadRows(memberId);
        try {
          const ids = [...new Set([...this.rows.map((r) => r.session.subjectId), ...this.judgements.map((j) => j.subjectId)].filter(Boolean))];
          const subs = await Promise.all(ids.map(async (id) => (await api.get(path(ROUTES.swarm.subject, { id })).then(camelSubject).catch(() => null)) || loadArchiveSubject(id).catch(() => null)));
          this.subjectNames = Object.fromEntries(ids.map((id, i) => [id, subs[i]?.name]).filter(([, n]) => n));
        } catch (_) { /* the stored names stand */ }
      } catch (_) {
        this.error = "This member's record could not be loaded.";
      } finally {
        this.loading = false;
      }
    },
    // This member's record, from the member-scoped takes endpoint (#243): one
    // request that returns every take they have filed, newest first.
    //
    // The page used to rebuild the record by fetching the sessions index and
    // scanning each session for a matching take. That index is capped at the 20
    // most recent sessions, so any member whose takes had scrolled past that
    // window read "Track record (0)" on their own profile while the API held a
    // full history — and it cost 21 requests to get the wrong answer.
    async loadRows(memberId) {
      try {
        const res = await api.get(`${path(ROUTES.swarm.memberTakes, { id: memberId })}?limit=${MEMBER_TAKES_MAX}`);
        const rows = (res.takes || []).map((r) => ({
          session: { date: r.sessionDate, subjectId: r.subjectId, subjectName: r.subjectName, state: r.sessionState },
          // camelTake, not the raw row: raw takes carry no `permalinkId`, only
          // `id`/`member_id`, so takeHref() silently returned null for every
          // take on this page and the "Verification receipt" link vanished.
          take: camelTake(r.take),
          phase: this.takePhase(r.sessionState),
        }));
        // This route serves a session's state and not its deadline, so an
        // overdue `collecting` row read as open here and as closed on /swarm
        // and the session page (#570). The few rows still collecting read the
        // deadline from their session, matched on the take itself.
        await Promise.all(rows.filter((r) => r.phase === "live").map(async (r) => {
          try {
            const d = await api.get(path(ROUTES.swarm.session, { date: r.session.date, subject: r.session.subjectId }));
            if (!(d?.takes || []).some((t) => t.id === r.take.id)) return;
            r.session.windowClosesAt = camelSession(d.session).windowClosesAt;
            r.phase = this.rowPhase(r.session);
          } catch (_) { /* the state stands */ }
        }));
        return rows;
      } catch (_) {
        return this.scanSessions();
      }
    },
    // Fallback for hosts without the member-takes endpoint, and the path that
    // still serves the shipped static archive for sessions through
    // ARCHIVE_LAST_DATE (the boundary is derived from that constant, not from a
    // second hardcoded date).
    // Prioritises in-progress sessions by STATE, not date position: a
    // just-submitted take lives in a collecting session, and a manually-opened
    // window can sit deep in a date-ordered list, so a naive slice would drop it
    // and the page would read "no sessions yet" right after a verified submit.
    async scanSessions() {
      // The shipped archive stands in for the index when the API is not there
      // (a backendless checkout), the same fallback the session and subject
      // pages take, so a member's archived record still reads.
      let all;
      try {
        all = (await api.get(ROUTES.swarm.sessions)).sessions || [];
      } catch (_) {
        all = ((await fetchJson("/data/swarm/sessions/index.json")).sessions || [])
          .map((s) => ({ date: s.date, subjectId: s.subjectId ?? s.subject_id, subjectName: s.subjectName ?? s.subject_name ?? s.subject_id, state: "published" }))
          .sort((a, b) => String(b.date).localeCompare(String(a.date)));
      }
      const inProgress = all.filter((s) => ["collecting", "window_closed", "aggregated", "judging", "judged"].includes(s.state));
      const published = all.filter((s) => s.state === "published").slice(0, 20);
      const details = await Promise.all([...inProgress, ...published].map(async (s) => {
        try {
          const detail = await api.get(path(ROUTES.swarm.session, { date: s.date, subject: s.subjectId }));
          return { ...s, takes: detail.takes || [] };
        } catch (_) {
          if (archivePreferred(s.date)) {
            try {
              const archive = await loadArchiveSession(s.date, s.subjectId);
              return { ...s, takes: archive.takes || [] };
            } catch (_) { /* fall through to empty */ }
          }
          return { ...s, takes: [] };
        }
      }));
      return details
        .map((session) => {
          // camelTake before matching: this is the fallback path for the
          // static archive (dates through ARCHIVE_LAST_DATE), whose takes are
          // snake_case and carry no `permalinkId` until camelTake derives one
          // from a real take `id` (never from `member_id`). loadArchiveSession
          // has already stamped `archival` on the ones it served.
          const take = (session.takes || []).map(camelTake).find((t) => t.memberId === this.member?.id);
          return take ? { session, take, phase: this.rowPhase(session) } : null;
        })
        .filter(Boolean);
    },
    takePhase(state) {
      if (state === "collecting") return "live";
      if (state === "window_closed" || state === "aggregated" || state === "judging" || state === "judged") return "closing";
      return "published";
    },
    // Only `collecting` turns on the deadline (lib/session-phase.js): past it,
    // the window is shut whatever the row says, and nothing is working on it.
    rowPhase(session) {
      const p = this.takePhase(session?.state);
      if (p !== "live" || !session?.windowClosesAt) return p;
      return sessionPhase(session).isOpen ? "live" : "closed";
    },
    // The same three words the swarm index, the apply page and the session
    // page use, from lib/session-phase.js. This page said "Collecting · window
    // open" where they said "collecting", which is one session reading as two
    // states depending on which page you were standing on. The pulsing mark on
    // .rm-sphase--open now carries what the extra words were carrying.
    //
    // An overdue `collecting` row reads "closed", as it does on /swarm and
    // the session page (rowPhase()).
    phaseLabel(phase) {
      return phase === "live" ? "collecting"
        : phase === "closing" ? "aggregating"
        : phase === "closed" ? "closed"
        : "published";
    },
    phaseChipClass(phase) {
      const key = phase === "live" ? "open" : phase === "closing" ? "aggregating" : phase === "closed" ? "closed" : "published";
      return `rm-sphase rm-sphase--${key}`;
    },
    isJudge(m) { return isJudge(m); },
    roleLabel(m) { return roleLabel(m); },
    // A seat silent past the threshold (issue 1269). A callout, never an
    // action: the member stays seated. Null while it is answering on time.
    statusCallout(m) { return memberStatusCallout(m); },
    // ── A judge's record ────────────────────────────────────────────────────
    judgementHref(j) { return judgementHref(j); },
    // A record card's call (the badge) and, for a hold, why.
    // A card's call only where its session's recommendation set weights, as
    // the judgement says (#1017); without the field, the reasons alone.
    adviceCall(j) { return j?.recommendsWeights === true ? adviceCall(j?.releaseSafety) : null; },
    adviceReason(j) { return adviceOf(j?.releaseSafety)?.reason || ""; },
    // Only a model's own words, as on the session and judgement pages.
    judgementProse(j) { return j?.source === "model" ? j.rationale || "" : ""; },
    judgementsCapped() { return this.judgements.length >= MEMBER_JUDGEMENTS_MAX; },
    judgeStats() {
      return {
        sessions: this.judgements.length,
        holds: this.judgements.filter((j) => adviceOf(j.releaseSafety)).length,
      };
    },
    allTakes() { return this.member ? this.rows : []; },
    // At the route's ceiling there may be more: the counts are the latest ones.
    takesCapped() { return this.allTakes().length >= MEMBER_TAKES_MAX; },
    // The record at a glance. Counts every take, published or still collecting,
    // so a just-submitted one registers immediately rather than reading as zero
    // while its window is open. Conviction is the mean confidence across them.
    // `verifiable` excludes archival takes for the same reason as the apply
    // page's stat strip: v0's pre-launch takes were never member-signed, so
    // they are not failed verifications and must not sit in the denominator.
    // A member whose record is entirely archive read "Verified 0".
    recordStats() {
      const all = this.allTakes();
      const conf = all.map((r) => Number(r.take.confidence)).filter((n) => Number.isFinite(n));
      const verifiable = all.filter((r) => !r.take.archival);
      return {
        takes: all.length,
        verifiable: verifiable.length,
        archival: all.length - verifiable.length,
        verified: verifiable.filter((r) => r.take.verified).length,
        conviction: conf.length ? this.fmtPct(conf.reduce((a, b) => a + b, 0) / conf.length) : "—",
      };
    },
    // Takes in sessions that haven't published yet — the current, live activity.
    inProgressTakes() { return this.allTakes().filter((r) => r.phase !== "published"); },
    // The published track record (what "Recent takes" has always meant).
    recentTakes() { return this.allTakes().filter((r) => r.phase === "published"); },

    // ── Session filter ───────────────────────────────────────────────────────
    // A member files against several subjects, and the list interleaves them by
    // date. Reading "how has this member treated Mav Holdings" meant scanning
    // every card, so the subjects become filter chips.
    subjects() {
      const by = new Map();
      for (const r of this.recentTakes()) {
        const cur = by.get(r.session.subjectId);
        if (cur) cur.count += 1;
        else by.set(r.session.subjectId, { id: r.session.subjectId, name: this.subjectNameOf(r.session), count: 1 });
      }
      return [...by.values()].sort((a, b) => b.count - a.count);
    },
    subjectNameOf(s) { return this.subjectNames[s?.subjectId] || s?.subjectName || s?.subjectId || ""; },
    // ── When ─────────────────────────────────────────────────────────────────
    // TWO CLOCKS reach this page and they are not the same fact: the session's
    // date (when the room convened, and what every /swarm URL is keyed on) and
    // the take's `receivedAt` (when THIS member filed). They agree on 46 of a
    // member's 50 most recent rows; the four that differ are sessions convened
    // for a past date and filed against later.
    //
    // This page is about the member, so it reads the member's clock, and it
    // both SORTS and LABELS on that one — a list ordered by a stamp it does not
    // show is the thing that made the old bare date hard to scan: three rows
    // saying "Aug 27, 2026" in an order nothing on screen accounted for.
    // The session's date is still one hover away, and one click away.
    filedAt(row) { return row?.take?.receivedAt || row?.session?.date || null; },
    // Friendly inside a day, exact past it — and past it the TIME comes with
    // the date, because a member files against several portfolios a day and a
    // bare date leaves three rows saying the same thing in an order nothing
    // accounts for. That is the whole complaint, and "1d ago" repeats it: the
    // relative scale coarsens to days exactly where the ambiguity starts.
    // timeAgo is also unbounded by design (it sits beside a countdown
    // elsewhere), and "217d ago" is a worse answer than a date.
    // Year only when it is not this one — 20 rows do not each need "2026".
    filedLabel(row) {
      const v = this.filedAt(row);
      if (!v) return "—";
      const t = Date.parse(String(v));
      if (!Number.isFinite(t)) return this.formatDate(v, "short");
      if (this.now - t < 24 * 60 * 60 * 1000) return timeAgo(v, this.now) || this.formatDate(v, "short");
      const d = new Date(t);
      const day = d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
      const year = d.getUTCFullYear() === new Date(this.now).getUTCFullYear() ? "" : `, ${d.getUTCFullYear()}`;
      return `${day}${year} ${d.toISOString().slice(11, 16)}`;
    },
    // Both clocks, stated, behind the one that is shown.
    filedTitle(row) {
      const abs = absoluteUtc(this.filedAt(row));
      const session = this.formatDate(row?.session?.date, "long");
      return abs ? `Filed ${abs} · ${session} session` : `${session} session`;
    },

    // ── Sort ─────────────────────────────────────────────────────────────────
    // Newest is the default and the only one the record had. Oldest answers
    // "what did this member open with"; confidence answers "what has it argued
    // hardest", which is the question the Avg confidence figure above raises
    // and could not previously be followed up on.
    setSort(key) { this.sort = key; this.shown = 20; },
    sortedBy(rows) {
      const at = (r) => Date.parse(String(this.filedAt(r) || "")) || 0;
      const copy = [...rows];
      if (this.sort === "oldest") return copy.sort((a, b) => at(a) - at(b));
      if (this.sort === "confidence") {
        return copy.sort((a, b) =>
          (Number(b.take?.confidence) || 0) - (Number(a.take?.confidence) || 0) || at(b) - at(a));
      }
      return copy.sort((a, b) => at(b) - at(a));
    },
    // The rows actually listed. Kept separate from recentTakes() so the empty
    // states stay keyed to the whole record: a filter that matches nothing is a
    // narrowed view, not a member who has never submitted.
    visibleTakes() {
      const rows = this.recentTakes();
      return this.sortedBy(this.subject ? rows.filter((r) => r.session.subjectId === this.subject) : rows);
    },
    filterBy(subjectId) { this.subject = this.subject === subjectId ? null : subjectId; this.shown = 20; },

    // ── Take body collapse ───────────────────────────────────────────────────
    // Bodies run to several hundred words across three sections. Collapsed by
    // default so the record can be scanned; the toggle only appears when there
    // is genuinely more to see, so short takes get no pointless control.
    expandable(body) { return String(body || "").length > 320; },
    isOpen(id) { return !!this.openTakes[id]; },
    toggleTake(id) { this.openTakes = { ...this.openTakes, [id]: !this.openTakes[id] }; },
  }));

  Alpine.data("swarmSessionDetail", () => ({
    ...helpers,
    // The review band's vote and the recommendation ring, shared with /swarm
    // and the subject page. Spread BEFORE this page's own keys, and nothing
    // below redefines a name it carries: an own method of the same name would
    // silently replace the one its siblings call through `this`.
    ...sessionSummary,
    ...sessionBrief(),
    loading: true,
    error: null,
    source: null,
    session: null,
    subject: null,
    snapshot: null,
    // Published bucket targets; null until loadApi() resolves them, and on
    // the archive fallback, where the framework is not available.
    allocation: null,
    // The published framework manifest: per-bucket targets and, crucially, the
    // token→bucket map that makes "actual" computable. See bucketActuals().
    allocationFramework: null,
    brief: null,
    takes: [],
    members: [],
    // The session's public judgements, one per judge (loadJudgements()).
    judgements: [],
    // subject id → name, for the brief's recent-session refs, which carry ids.
    subjectNames: {},
    // The sessions either side of this one on the same subject, for the
    // record's own prev/next. Filled after render.
    neighbours: { older: null, newer: null },
    // A 404, as opposed to a load that failed: retrying cannot find a session
    // that does not exist, so the page offers no retry for it.
    notFound: false,
    // A failed load offers a retry instead of a dead end.
    retry() {
      this.error = null;
      this.notFound = false;
      this.loading = true;
      this.session = null;
      this.init();
    },
    // The clock behind an open window's countdown, on /swarm's cadence.
    now: Date.now(),
    clock: null,
    destroy() {
      if (this.clock) { clearInterval(this.clock); this.clock = null; }
    },
    // A session still in its window, stated as /swarm's live strip states it,
    // so the reader who followed "See full session" finds the same count and
    // deadline here.
    isLive() {
      const k = this.session ? sessionPhase(this.session, this.now).key : "";
      return k === "open" || k === "aggregating" || k === "closed";
    },
    // Of the members who file takes: a seated judge files none.
    filedCount() {
      const seats = analystCount(this.members);
      return this.isLive() && seats ? `${this.takes.length} of ${seats}` : String(this.takes.length);
    },
    windowLeft() { return this.isLive() ? timeLeft(this.session?.windowClosesAt, this.now) : ""; },
    windowAgo() { return this.isLive() ? timeAgo(this.session?.windowClosesAt, this.now) : ""; },
    windowAt() { return absoluteUtc(this.session?.windowClosesAt); },
    async init() {
      if (!this.clock) this.clock = setInterval(() => { this.now = Date.now(); }, 30 * 1000);
      const routeAtEntry = location.pathname;
      // TWO addressing forms reach this view:
      //   /swarm/sessions/<uuid>  — one exact session, the only form that can
      //                                 reach an earlier session of a day on which
      //                                 the subject convened more than once.
      //   /swarm/<date>/<subject> — the latest session that day. Kept because
      //                                 every published link, the prerenderer and
      //                                 the static archive use it.
      // The id form resolves first and then continues down the SAME path as the
      // dated form, using the date/subject the server reported, so the subject,
      // snapshot, brief and archive fallbacks all behave identically.
      const byId = location.pathname.match(
        /^\/swarm\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i,
      );
      if (byId) {
        try {
          const detail = await api.get(path(ROUTES.swarm.sessionById, { id: byId[1] }));
          const s = camelSession(detail.session);
          await this.loadApi(s.date, s.subjectId, detail);
          await this.loadJudgements();
          this.loadEvidence();
          this.syncTitle(routeAtEntry);
        } catch (e) {
          this.notFound = /** @type {any} */ (e)?.status === 404;
          this.error = this.notFound ? "Session not found." : "This session could not be loaded.";
        } finally {
          this.loading = false;
        }
        return;
      }
      const match = location.pathname.match(/^\/swarm\/(\d{4}-\d{2}-\d{2})\/([^/]+)/);
      if (!match) {
        this.notFound = true;
        this.error = "Session not found.";
        this.loading = false;
        return;
      }
      const [, date, subject] = match;
      try {
        // API FIRST, for every date — matching what the two list views above
        // (loadSessionsWithSynthesis, the member/subject feeds) have always
        // done. This view used to prefer the static archive for dates it
        // covered, which meant the same session could be read from two
        // different sources: the feed showed the database's copy while the
        // page showed the checked-in copy. Now that v0's full history lives
        // in the database, the archive is a FALLBACK for checkouts with no
        // backend, not a competing source of truth for old dates.
        await this.loadApi(date, subject);
        await this.loadJudgements();
        this.loadEvidence();
        this.syncTitle(routeAtEntry);
      } catch (primary) {
        try {
          // Fall back to the static archive. It only carries dates through
          // ARCHIVE_LAST_DATE, so archivePreferred() is what decides whether
          // falling back is even worth attempting.
          if (!archivePreferred(date)) throw primary;
          await this.loadArchive(date, subject);
          this.loadEvidence();
          this.syncTitle(routeAtEntry);
        } catch (_) {
          // Not found when the API said so, or when the date is one the archive
          // covers and it has no such session; any other failure can be retried.
          this.notFound = /** @type {any} */ (primary)?.status === 404 || archivePreferred(date);
          this.error = this.notFound ? "Session not found." : "This session could not be loaded.";
        }
      } finally {
        this.loading = false;
      }
    },
    async loadArchive(date, subject) {
      const detail = await loadArchiveSession(date, subject);
      this.source = "archive";
      this.session = detail.session;
      this.takes = detail.takes;
      // Same band the subject profile draws, fed this session's own reading.
      this.setBackdrop(this.session?.regimeSummary, { date: this.session?.date, v0: this.readingIsV0(this.session) });
      this.subject = await loadArchiveSubject(subject).catch(() => null);
      // A framework has no book: see loadApi().
      this.snapshot = this.isFramework() ? null : await loadArchiveSnapshot(subject, date);
      const ids = [...new Set([...this.takes.map((t) => t.memberId), ...KNOWN_ARCHIVE_MEMBERS])];
      const members = await Promise.all(ids.map((id) => loadArchiveMember(id).catch(() => null)));
      this.members = members.filter(Boolean);
      this.brief = await loadArchiveBrief(date, subject);
      // The archive path set no allocation at all, so a bucket_weights session
      // read from a backendless checkout drew Recommended alone — no target to
      // compare it against and no way to see whether it deviated. Same fallback
      // shape as every other archive load: guarded, never fatal.
      this.allocationFramework = await loadAllocationFramework();
    },
    // `preloaded` is the already-fetched session when the caller resolved it by
    // id; without it this fetches the latest session for (date, subject) exactly
    // as before. Everything after the fetch is shared, so the two addressing
    // forms cannot drift into rendering different pages.
    async loadApi(date, subject, preloaded = null) {
      // The brief THIS session opened with. Asked for by date, the API answers
      // with that day's latest brief, which is the right one for the dated
      // address (it opens the day's latest session) and the wrong one for an
      // earlier session of the same day reached by its id (#965).
      const sessionId = preloaded?.session?.id;
      const briefQuery = sessionId ? { session: sessionId } : { date, subject };
      // Each side-fetch is independently guarded so a missing subject, snapshot,
      // brief, roster or framework never breaks the session render.
      const [detail, memberData, brief, subjectData, snapshotData, allocation, framework] = await Promise.all([
        preloaded ?? api.get(path(ROUTES.swarm.session, { date, subject })),
        // Guarded like the rest. It was the one side-fetch that was not, so a
        // roster that failed to load took the whole session down with it.
        api.get(ROUTES.swarm.members).catch(() => ({ members: [] })),
        api.get(ROUTES.swarm.brief, briefQuery).catch(() => null),
        api.get(path(ROUTES.swarm.subject, { id: subject })).catch(() => null),
        api.get(path(ROUTES.swarm.subjectSnapshots, { id: subject })).catch(() => null),
        // The allocation framework supplies the TARGET weight each bucket is
        // measured against when the brief did not hand the session one.
        api.get(ROUTES.dashboards.allocation).catch(() => null),
        // The published framework manifest, for the two things the dashboard
        // endpoint does not carry: which TOKENS belong to each bucket (without
        // which "actual" cannot be computed at all) and the per-bucket target as
        // a fallback when the dashboard is unreachable.
        loadAllocationFramework(),
      ]);
      this.source = "api";
      this.session = camelSession(detail.session);
      this.takes = (detail.takes || []).map(camelTake);
      this.setBackdrop(this.session?.regimeSummary, { date: this.session?.date, v0: this.readingIsV0(this.session) });
      this.members = (memberData?.members || []).map(camelMember);
      // The API answers 200 with a null body for a subject it does not hold,
      // which is every subject on a stack seeded without them. The checked-in
      // manifest is what says whether this is a framework, so it is read the
      // same way the subject page reads it.
      this.subject = (subjectData ? camelSubject(subjectData) : null) || await loadArchiveSubject(subject).catch(() => null);
      // A FRAMEWORK subject has no book, so it gets none, as on its subject
      // page. The release smoke writes a fake basket into
      // swarm_subject_snapshots for every subject that is not woon or mav, so
      // this page drew "Portfolio read · $42,688" for robotmoney-allocation,
      // whose own notes open with "no portfolio to scrape", and measured the
      // recommendation's gaps against that invented book.
      this.snapshot = this.isFramework() ? null : pickSnapshotFor(snapshotData?.snapshots, date);
      this.brief = brief;
      this.allocation = allocation;
      this.allocationFramework = framework;
      this.subjectNames = { [this.session?.subjectId]: this.session?.subjectName };
      const body = brief?.body || brief;
      if ((body?.recentSessions || []).some((/** @type {any} */ r) => r?.subject_id && r.subject_id !== this.session?.subjectId)) {
        this.loadSubjectNames();
      }
    },
    // The live brief's recent-session refs name their subjects by id. The
    // sessions list is the one public read that pairs an id with a name, the
    // same list the subject page names them from. Not awaited: the refs read
    // as ids until it lands, and as ids for good if it does not.
    async loadSubjectNames() {
      try {
        const all = (await api.get(ROUTES.swarm.sessions)).sessions || [];
        const names = { ...this.subjectNames };
        for (const x of all) {
          const sid = x.subjectId ?? x.subject_id;
          const name = x.subjectName ?? x.subject_name;
          if (sid && name && !names[sid]) names[sid] = name;
        }
        this.subjectNames = names;
      } catch (_) { /* ids stand in for names */ }
    },
    // The session's public judgements (lib/judgements.js). Asked for only when
    // the recommendation carries a judge block: a judgement is public once it
    // has reached the published session, and reaching it is what writes that
    // block, so a session without one has none to show. The one case this
    // passes over is a session whose aggregation was re-run after judging,
    // which replaces the block; its judgements stay on their own pages and on
    // the judge's.
    async loadJudgements() {
      const s = this.session;
      if (this.source !== "api" || !s?.id || s.state !== "published" || !s.swarmRecommendation?.judge) return;
      // A failed read reads as none: the opinion the recommendation carries
      // still shows, with no way to a judgement page.
      this.judgements = (await loadSessionJudgements(s.id)) || [];
    },
    isFramework() { return this.subject?.source?.type === "framework"; },
    subjectHref() {
      const id = this.session?.subjectId || this.subject?.id;
      return id ? `/swarm/subjects/${encodeURIComponent(id)}` : "/swarm";
    },
    // The subject record's name, as /swarm and the subject page print it. The
    // session stores the name it was filed under, which can lag a rename, so
    // it is only the fallback when the subject record did not load.
    subjectTitle() { return this.subject?.name || this.session?.subjectName || this.session?.subjectId || ""; },
    // Route-level SEO titleizes the URL's slug ("Robotmoney Allocation"). Name
    // the tab after the subject and the session's date once both are known,
    // unless the visitor has already moved on: the loads are not cancelled
    // when the router tears this view down.
    /** @param {string} routeAtEntry */
    syncTitle(routeAtEntry) {
      const name = this.subjectTitle();
      if (!name || !this.session?.date || location.pathname !== routeAtEntry) return;
      document.title = `${name}, ${this.formatDate((this.session.openedAt || this.session.publishedAt || this.session.date), "short")}: Robot Money Investment Swarm`;
    },
    // The session in the shape the shared review band reads (lib/
    // session-summary.js): the record, with its takes on it as `takeRows`.
    reviewRow() {
      return this.session ? { ...this.session, takeRows: this.takes } : null;
    },
    hasReview() {
      const row = this.reviewRow();
      return Boolean(row) && (this.signalRows().length > 0 || this.voteTotal(row) > 0);
    },
    memberLens(memberId) {
      return this.memberById(memberId)?.lens || "swarm member";
    },
    // Accepts EITHER name (issue #593). A session payload carries the immutable
    // `memberId` its takes were signed under, while the roster this page also
    // holds carries the public `handle`; the two are the same string for every
    // member nobody has renamed, and this lookup has to keep resolving for the
    // ones who have been.
    memberById(memberId) {
      return this.members.find((m) => m.id === memberId || m.handle === memberId) || null;
    },
    // THE PUBLIC HANDLE FOR A MEMBER REFERENCE, from either source this page
    // already holds (issue #598). The roster is only the ACTIVE roster —
    // GET /api/swarm/members filters `status = 'active'`
    // (backend/src/swarm/domain.ts) — so a member deactivated after a rename is
    // simply not in `this.members`, and every reference resolved through the
    // roster alone fell back to the signed id. The takes on this same page each
    // carry their own author's `member_handle` (domain.ts withTakes joins
    // swarm_members with NO status filter, so a deactivated author keeps it), so
    // the page holds the public address of every member who submitted here even
    // when the roster does not. Consulting both is what stops one page from
    // publishing two different addresses for one member: the take byline read
    // the take, the disagreement panel read the roster, and after a
    // rename-then-deactivate they disagreed.
    //
    // Returns null when neither source knows the reference — the caller decides
    // what to fall back to.
    memberHandleOf(memberId) {
      const rosterHandle = this.memberById(memberId)?.handle;
      if (rosterHandle) return rosterHandle;
      const take = (this.takes || []).find((t) => t.memberId === memberId || t.memberHandle === memberId);
      return take?.memberHandle || null;
    },
    // Where to LINK for a member reference, preferring the public handle and
    // falling back to whatever the payload carried when neither the roster nor
    // this session's takes hold a handle for it — a link to a legacy id still
    // resolves server-side (domain.ts resolveMemberRow matches handle OR id).
    // That fallback is what the shipped static archive takes when read from a
    // backendless checkout: those rows predate the `handle` column entirely.
    memberHref(memberId) {
      return `/swarm/members/${encodeURIComponent(this.memberHandleOf(memberId) || memberId)}`;
    },
    // `absent` is a list of member IDs, printed raw — a reader got
    // "absent: draco, 88efd6b9-e865-417d-afe1-45d84510338b". Resolve what we
    // can; an id we hold no member record for still prints, because silently
    // dropping it would understate who missed the session.
    //
    // A seated judge is not absent: it files no take (lib/judgements.js).
    absentIds() { return analystAbsent(this.session?.swarmRecommendation, this.members); },
    absentNames() {
      return this.absentIds().map((id) => this.memberById(id)?.name || id);
    },
    isRollupRecommendation() {
      const rec = this.session?.swarmRecommendation;
      return !!(rec && (rec.quorum || rec.stances));
    },
    // The recommendation's own prose, or "" when it cannot be trusted.
    //
    // On a rollup the aggregator writes `rationale` from a template over the
    // stance tally, the mean confidence and the regime percentile
    // (domain.ts buildRationale), every one of which the review band draws. v0
    // sessions carry a rationale somebody wrote, and that one is the reason
    // behind the weights.
    // The rule itself is sessionSummary.rationaleOf(), so the subject page and
    // /swarm apply the same one.
    //
    // A judge's rationale is not repeated here: this page prints each judge's
    // opinion in its own block under Reasoning & disagreement, and the one the
    // session adopted is only the last of them.
    recommendationRationale() {
      return judgeWroteRationale(this.session) ? "" : this.rationaleOf(this.session);
    },
    // The recommendation's `actions`, as the payload carries them. Rollups
    // aggregated between 2026-08-06 and 2026-09-04 carry the same two
    // hardcoded rows (USDC rotate, rmUSDC add) on every subject, derived from
    // no member input (pre-#752, D42 §9.7); v0 sessions carry actions their
    // members wrote. authoredActions() is the half this page draws.
    recommendationActions() {
      return this.session?.swarmRecommendation?.actions || [];
    },
    authoredActions() {
      if (this.isRollupRecommendation()) return [];
      return this.recommendationActions().filter((a) => a && a.action);
    },
    hasRecommendationDetail() {
      return !!(this.isBucketWeights() || this.recommendationActions().length || this.recommendationRationale());
    },
    // The largest position first, which the subject page's holdings table
    // already does. The table takes the first eight, and unsorted that was the
    // first eight the snapshot happened to list.
    positionRows() {
      const total = this.snapshot?.totalValueUsd || 0;
      return (this.snapshot?.positions || [])
        .map((p) => ({ ...p, share: total > 0 ? p.value_usd / total : 0 }))
        .sort((a, b) => b.share - a.share);
    },
    // The book's date, only when it is not the session's own: pickSnapshotFor
    // falls back to an earlier snapshot, or the latest when none precedes it.
    bookDate() {
      const d = String(this.snapshot?.date || "").slice(0, 10);
      return d && d !== String(this.session?.date || "").slice(0, 10) ? this.formatDate(d, "short") : "";
    },
    // Keyed the way the subject page keys the same book: named tokens keep the
    // colour they own and the rest take a free one, resolved over the rows
    // this table draws, so no two rows share a key.
    tokenColor(token) {
      const tokens = [...this.positionRows().slice(0, 8).map((p) => p.token), ...this.authoredActions().map((a) => a.token)];
      return resolveTokenColors([...new Set(tokens)])[token] || assetDot(token);
    },
    // The holdings table lists every position, and the palette keys eight.
    // A position past those, and not named by an action, goes grey instead of
    // hashing onto a hue a keyed row already wears.
    holdingColor(token) {
      const keyed = this.positionRows().slice(0, 8).some((p) => p.token === token) || this.authoredActions().some((a) => a.token === token);
      return keyed ? this.tokenColor(token) : OTHER_COLOR;
    },
    // The snapshot's notable lines, minus the ones that are the subject's own
    // operator notes, which the handover already prints under that name.
    notableItems() {
      const body = this.brief?.body || this.brief;
      const raw = body?.subject?.structuralNotes ?? body?.subject?.structural_notes ?? this.subject?.structuralNotes ?? [];
      const notes = new Set((Array.isArray(raw) ? raw : [raw]).map((n) => this.normText(n)).filter(Boolean));
      return (this.snapshot?.notable || []).filter((n) => !notes.has(this.normText(n)));
    },
    humanize(id) {
      return humanizeLabel(id);
    },
    // Normalize a bucket_weights recommendation into rows the outcome can draw.
    // Prefers explicit bucket rows (name/target/actual/recommended) if the
    // payload carries them; otherwise derives rows from the weights, joined to
    // a target and, when the book is known, to where it actually sits.
    // Bucket ids and framework labels are written differently on each side
    // ("conservative_defi_yield" vs "Conservative DeFi Yield" — note DeFi's
    // inner capital, which humanize() cannot reproduce). Comparing on
    // letters-and-digits only lets the two meet without either side having to
    // adopt the other's spelling.
    allocationTargets() {
      const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const out = new Map();
      for (const s of this.allocation?.strategy || []) {
        if (Number.isFinite(Number(s.targetPct))) out.set(norm(s.label), { label: s.label, target: Number(s.targetPct) / 100 });
      }
      return out;
    },
    // The targets THIS session was handed, from its own brief. The v0 brief
    // carries them (allocation.buckets); the live brief does not yet (#961).
    // They win over the published framework because they are what the swarm
    // was actually aiming at: the framework row is the CURRENT one, and it can
    // postdate the session it is being compared against.
    briefTargets() {
      const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const body = this.brief?.body || this.brief;
      const out = new Map();
      for (const b of body?.allocation?.buckets || []) {
        const w = Number(b?.target_weight ?? b?.targetWeight);
        if (!Number.isFinite(w)) continue;
        const t = { label: b.name || this.humanize(b.id), target: w };
        if (b.id) out.set(norm(b.id), t);
        if (b.name) out.set(norm(b.name), t);
      }
      return out;
    },
    // "brief" when the session's own brief named the targets, "framework" when
    // the published framework stands in for them, null when neither did.
    targetSource() {
      if (!this.bucketWeights().some((b) => b.target != null)) return null;
      return this.briefTargets().size ? "brief" : "framework";
    },
    bucketWeights() {
      const rec = this.session?.swarmRecommendation;
      if (!rec || rec.type !== "bucket_weights") return [];
      const num = (v) => (v !== null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
      // In the published order whatever order the payload keeps: jsonb stores
      // keys shortest first, so a map read back from the database listed
      // Conservative DeFi Yield last.
      const ranked = (rows) => rows
        .map((r, i) => ({ r, i }))
        .sort((a, b) => bucketRank(a.r.id || a.r.name) - bucketRank(b.r.id || b.r.name) || a.i - b.i)
        .map((x) => x.r);
      if (Array.isArray(rec.buckets) && rec.buckets.length) {
        return ranked(rec.buckets.map((b, i) => ({
          id: b.id || "",
          name: bucketLabel(b.name || b.id),
          hue: bucketHue(b.id || b.name, i),
          target: num(b.target ?? b.target_weight),
          actual: num(b.actual ?? b.actual_weight),
          // A sleeve published with no weight has none. Drawing it as 0% put a
          // move to zero on the page that the swarm never made.
          recommended: num(b.recommended ?? b.weight),
        })));
      }
      // Either shape the weights arrive in: the v0 map or the live array.
      const entries = weightEntries(rec.weights);
      if (!entries.length) return [];
      const handed = this.briefTargets();
      const targets = this.allocationTargets();
      const manifest = this.frameworkBuckets();
      const actuals = this.bucketActuals();
      const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      return ranked(entries.map(([id, w], i) => {
        const brief = handed.get(norm(id)) ?? handed.get(norm(this.humanize(id)));
        const framework = targets.get(norm(this.humanize(id))) ?? targets.get(norm(id));
        const bucket = manifest.get(norm(id)) ?? manifest.get(norm(this.humanize(id)));
        // The live dashboard's target, with the published manifest behind it
        // so a backendless checkout still has something to compare against.
        const published = framework ? framework.target : (bucket ? bucket.target : null);
        return {
          // Prefer the framework's own spelling of the bucket name when it is
          // known; humanize() of an id cannot recover "DeFi".
          id,
          name: bucketLabel(framework?.label || bucket?.name || brief?.label || id),
          hue: bucketHue(id, i),
          // A brief that named any target names them all, so a sleeve it left
          // out has no target rather than borrowing the framework's.
          target: handed.size ? (brief ? brief.target : null) : published,
          actual: bucket ? (actuals.get(bucket.id) ?? null) : null,
          recommended: num(w),
        };
      }));
    },
    // The framework's buckets, indexed by both id and name so a weights map
    // keyed "conservative_defi_yield" and a manifest naming it "Conservative
    // DeFi Yield" still meet — the same letters-and-digits comparison
    // allocationTargets() uses, for the same reason.
    frameworkBuckets() {
      const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const out = new Map();
      for (const b of this.allocationFramework?.buckets || []) {
        if (b.id) out.set(norm(b.id), b);
        if (b.name) out.set(norm(b.name), b);
      }
      return out;
    },
    // Where the book ACTUALLY sits, per bucket, on this session's snapshot:
    // each bucket's share of NAV, summed from the positions whose token the
    // framework assigns to it.
    //
    // This is the number that turns the panel from a list of proposed weights
    // into a proposed MOVE. It is derived, not published — so it is computed
    // only when the snapshot and the framework are BOTH present, and a bucket
    // whose tokens are simply absent from the book reads 0%, which is true,
    // rather than "—", which would claim we do not know.
    //
    // bookSleeveShares() is the one implementation: the subject page's latest
    // recommendation reads the book through it too, so the two pages cannot
    // measure the same session against different things.
    bucketActuals() {
      return bookSleeveShares(this.allocationFramework, this.snapshot, this.session?.date);
    },
    // The date the published framework's targets are stated as of.
    // /api/dashboards/allocation serves the SINGLE CURRENT row of
    // allocation_framework — there is no history — so this is the only handle
    // a reader has on when the target being drawn was set.
    // Falls back to the manifest's own asof, so a target sourced from the
    // published framework is still dated on screen. An undated target is an
    // unqualified claim — see the caller.
    allocationAsOf() { return this.allocation?.asOf || this.allocationFramework?.asOf || null; },
    // Whether the target predates the session it is being compared against.
    // Only a question for the published framework: v0's archive spans
    // 2026-05-25 onward and the framework's asOf is later than the earliest of
    // them, so a straight join measures a historical session against a target
    // that did not exist yet — and, because the framework is admin-editable, an
    // edit today silently rewrites yesterday's verdict on every archived
    // allocation session. A target the brief handed over cannot postdate it.
    targetPostdatesSession() {
      if (this.targetSource() !== "framework") return false;
      const asOf = this.allocationAsOf();
      const date = this.session?.date;
      return !!(asOf && date && String(date) < String(asOf).slice(0, 10));
    },
    // Whether the legend and the headline can state a move: there is a basis,
    // and it is not a target that postdates the session. A move from the book
    // never reads the target, so the target's date cannot withhold it; the
    // subject page's latest recommendation follows the same rule.
    gapIsFair() {
      const basis = this.gapBasis();
      return basis === "actual" || (basis === "target" && !this.targetPostdatesSession());
    },
    // Inside each sleeve, as /allocation's sleeve cards draw it: each sleeve
    // under its published name and hue with its recommended weight, and its
    // items in POLICY order, each in the colour its position gives it there
    // (so Morpho is one colour on both pages), under the name the brief or the
    // published framework gives it rather than the payload's slug.
    withinBucketWeights() {
      const sleeveWeight = new Map(this.bucketWeights().map((b) => [normKeyOf(b.id || b.name), b.recommended]));
      return withinBucketsFor(this.session?.swarmRecommendation, this.brief, this.allocationFramework, sleeveWeight);
    },
    // The explorer: the recommended mix on a weights subject, the book with
    // the session's actions on a portfolio subject.
    hasBook() { return !this.isBucketWeights() && !!this.snapshot && this.authoredActions().length > 0; },
    hasExplorer() { return this.isBucketWeights() || this.hasBook(); },
    explorerSource() { return this.reviewRow(); },
    explorerSvg() {
      return this.hasBook() ? this.ringSvg(this.explorerRows().map((r) => ({ ...r, colour: r.hue }))) : this.weightDonutSvg(this.reviewRow());
    },
    explorerLabel() {
      return this.explorerRows().filter((r) => r.pct > 0).map((r) => `${r.label} ${this.fmtPctTrim(r.pct)}`).join(", ");
    },
    // At rest a recommended mix's centre names the ring and nothing more: the
    // mix is the whole allocation by definition, so "100%" said nothing, and
    // it was wrong where the weights do not sum to 100 (ringSvg leaves that
    // ring open on purpose).
    explorerCenter() {
      return this.hasBook()
        ? { value: this.fmtUsdShort(this.snapshot?.totalValueUsd), label: "Holdings" }
        : { value: "", label: "Recommended" };
    },
    fmtUsdShort(v) {
      const n = Number(v);
      if (!Number.isFinite(n)) return "—";
      return n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${Math.round(n)}`;
    },
    explorerRows() {
      if (this.hasBook()) return bookExplorerRows(this.snapshot, this.authoredActions(), (t) => this.tokenColor(t), (v) => this.fmtUsd(v));
      const within = new Map(this.withinBucketWeights().map((w) => [normKeyOf(w.bucket), w]));
      const fair = this.gapIsFair();
      const basis = this.gapBasis() === "actual" ? "book" : "target";
      return this.bucketRows().map((b, i) => {
        const key = BUCKET_ORDER[bucketRank(b.id || b.name)] || String(b.id || b.name || i);
        const pct = b.recommended == null ? null : b.recommended * 100;
        const was = this.gapBasis() === "actual" ? b.actual : b.target;
        return {
          key, label: b.name, hue: b.hue, pct, meta: "", action: "", rationale: "",
          d: fair ? b.gap : null, was: fair && was != null ? was * 100 : null, basis,
          assets: explorerAssets(within.get(normKeyOf(b.id || b.name)) || within.get(normKeyOf(b.name)), pct),
        };
      });
    },
    isBucketWeights() {
      const rec = this.session?.swarmRecommendation;
      return !!(rec && rec.type === "bucket_weights" && this.bucketWeights().length);
    },
    // A subject whose recommendation is a set of weights: the framework, or a
    // subject declared bucket_weights. Its session that publishes none says "No
    // weights published", whatever type the payload claims; production's
    // weights subjects published position_actions rollups from August on.
    weightsSubject() {
      return this.isFramework() || this.session?.swarmRecommendation?.type === "bucket_weights"
        || this.subject?.recommendationType === "bucket_weights";
    },
    // The outcome's rows: the recommendation, and the move it implies.
    //
    // The gap is measured against ACTUAL where we know it, because that is the
    // move being asked for; against target otherwise, which is a different
    // question, so gapBasis() names which one is on screen rather than letting
    // one column heading stand for both.
    bucketRows() {
      const basis = this.gapBasis();
      return this.bucketWeights().map((b) => {
        const from = basis === "actual" ? b.actual : b.target;
        const gap = from == null || b.recommended == null ? null : weightChange.weightDelta(b.recommended * 100, from * 100);
        return { ...b, gap };
      });
    },
    // "actual" once any bucket reports where the book actually sits, else
    // "target" when a target is known, else null — no basis, no column.
    gapBasis() {
      const buckets = this.bucketWeights();
      if (buckets.some((b) => b.actual != null)) return "actual";
      if (buckets.some((b) => b.target != null)) return "target";
      return null;
    },
    hasTargetColumn() { return this.bucketWeights().some((b) => b.target != null); },
    hasActualColumn() { return this.bucketWeights().some((b) => b.actual != null); },
    // The full comparison, only when it holds a figure the legend does not:
    // the target beside the book, or a target the legend withholds because it
    // postdates the session.
    hasLedger() {
      return !!this.gapBasis() && ((this.hasTargetColumn() && this.hasActualColumn()) || this.targetPostdatesSession());
    },
    // The number of figure columns in the outcome register, for its grid.
    outcomeColumns() {
      return 1 + (this.hasTargetColumn() ? 1 : 0) + (this.hasActualColumn() ? 1 : 0) + (this.gapBasis() ? 1 : 0);
    },
    // Weights and moves read as /allocation's "What changed" writes them
    // (lib/weight-change.js): 95%, 14.3%; ▲ +2.00% / ▼ −2.00%, or "—".
    // Weights here are fractions, so they are scaled to percent first.
    fmtWeight(v) { return v == null ? "—" : weightChange.fmtPctTrim(v * 100); },
    fmtPctTrim(v) { return weightChange.fmtPctTrim(v); },
    changeLabel(d) { return weightChange.changeLabel(d); },
    changeClass(d) { return weightChange.changeClass(d); },
    hasOutcome() { return this.isBucketWeights() || this.authoredActions().length > 0; },
    // The outcome in a word, the way the band states the signal and the
    // reasoning: whether the swarm moved anything, and how much of it. Only
    // when there is something to measure against and the comparison is fair.
    outcomeState() {
      if (this.isBucketWeights()) {
        const basis = this.gapBasis();
        if (!this.gapIsFair()) return null;
        const rows = this.bucketRows().filter((b) => b.gap != null);
        if (!rows.length) return null;
        const moved = rows.filter((b) => this.changeClass(b.gap) !== "flat").length;
        const what = basis === "actual" ? "the book" : "the target";
        return moved
          ? { label: "Change", detail: `${moved} of ${rows.length} sleeves move from ${what}` }
          : { label: "No change", detail: `matches ${what}` };
      }
      const acts = this.authoredActions();
      if (!acts.length) return null;
      const moved = acts.filter((a) => String(a.action).toLowerCase() !== "hold").length;
      return moved
        ? { label: "Change", detail: `${moved} of the ${acts.length} positions it reviewed` }
        : { label: "No change", detail: `holds all ${acts.length} positions it reviewed` };
    },
    // Anything byte-identical to a take already on this page is an echo, and
    // dropped. Shape-agnostic: a real synthesis stops matching any body and
    // appears on its own. Takes live on the factory root (`this.takes`).
    takeBodies() {
      return new Set((this.takes || []).map((t) => this.normText(t.body)).filter(Boolean));
    },
    normText(s) { return String(s || "").replace(/\s+/g, " ").trim(); },
    isEcho(text) { const n = this.normText(text); return !!n && this.takeBodies().has(n); },
    // Suppressed when it demonstrably contains every take body verbatim; a
    // genuine synthesis will not, and will render untouched.
    synthesisIsEcho() {
      const bodies = [...this.takeBodies()];
      if (!bodies.length) return false;
      const n = this.normText(this.session?.synthesis);
      return !!n && bodies.every((b) => n.includes(b));
    },
    // The take a disagreement position belongs to. v0 sessions imported into
    // the database kept v0's slugs in their disagreements ("robotmoney") while
    // their takes carry the live id and handle ("robot-money"); letters and
    // digits only lets the two meet.
    takeOf(memberId) {
      const takes = this.takes || [];
      const hit = takes.find((t) => t.memberId === memberId || t.memberHandle === memberId);
      if (hit) return hit;
      const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const n = norm(memberId);
      return n ? takes.find((t) => norm(t.memberHandle) === n || norm(t.memberId) === n) : undefined;
    },
    // Where a take card sits on this page, for the index above the cards.
    takeAnchor(t) { return `take-${String(t?.memberId || t?.id || "").replace(/[^A-Za-z0-9_-]/g, "")}`; },
    // A question's members as rows (views-table): the stance and confidence
    // their take filed, and one way to it, its card on this page. Their view
    // in words only when it is not their take's own body (a v0 member wrote a
    // line of their own).
    viewRows(d) {
      return (d?.positions || []).map((p) => {
        const t = this.takeOf(p.member_id);
        return {
          key: `${d.topic}-${p.member_id}`,
          name: this.memberById(p.member_id)?.name || t?.memberName || p.member_id,
          stance: t ? String(t.stance || "").toLowerCase() : "",
          confidence: t && Number.isFinite(Number(t.confidence)) ? this.fmtPct(t.confidence) : "",
          href: t ? `#${this.takeAnchor(t)}` : null,
          view: this.isEcho(p.view) ? "" : p.view || "",
        };
      });
    },
    // THE DISCUSSION, when somebody wrote it. A live aggregate's consensus,
    // disagreements and synthesis are templates over the stance tally, the
    // quorum, the mean confidence and the regime percentile (domain.ts
    // buildConsensus, buildDisagreements, buildSynthesis), every one of which
    // the review band already draws, and a disagreement's views are two take
    // bodies copied verbatim. A judge rewrites the rationale and the
    // disagreements, and only a MODEL judge writes its own: the fallback
    // (judge.source other than "model", the shipped default) writes the same
    // templates. v0 sessions authored all of it.
    consensusItems() {
      if (this.isRollupRecommendation()) return [];
      return (this.session?.swarmRecommendation?.consensus || []).filter((c) => !this.isEcho(c));
    },
    // The disagreements members wrote into a v0 session. A live aggregate's
    // are a judge's, and read under that judge (judgeBlocks()).
    disagreements() {
      if (this.isRollupRecommendation()) return [];
      return this.session?.swarmRecommendation?.disagreements || [];
    },
    showSynthesis() {
      return !this.isRollupRecommendation() && !!this.session?.synthesis && !this.synthesisIsEcho();
    },
    hasDiscussion() {
      return this.showSynthesis() || this.consensusItems().length > 0 || this.disagreements().length > 0
        || this.judgeBlocks().length > 0;
    },
    // ── the judge ────────────────────────────────────────────────────────
    // ONE JUDGE OF RECORD PER SESSION: how it is chosen is in lib/judgements.js.
    // The page shows the judge whose opinion the recommendation carries (its
    // judge.judged_by), else the newest public judgement, which covers a
    // re-judged session; each judgement keeps its own page. When no judgement
    // was read (a failed read, or a page not reading the API), the opinion the
    // recommendation carries stands in, under the judge it names, when a model
    // wrote it; the fallback judge writes the aggregator's templates.
    judgeBlocks() {
      const rec = this.session?.swarmRecommendation;
      if (this.judgements.length) {
        const by = rec?.judge?.judged_by_member_id || rec?.judge?.judged_by;
        const carried = by ? this.judgements.find((j) => j.judgedByMemberId === by || j.judgedBy === by) : null;
        return [this.judgeBlockOf(carried || this.judgements[0])];
      }
      if (!this.isRollupRecommendation() || rec?.judge?.source !== "model") return [];
      const adopted = normalizeJudgement({
        ...rec.judge, rationale: rec.rationale, disagreements: rec.disagreements, release_safety: rec.release_safety,
      });
      return adopted ? [this.judgeBlockOf({ ...adopted, id: "" })] : [];
    },
    judgeBlockOf(j) {
      const advice = adviceOf(j.releaseSafety);
      return {
        key: j.id || "adopted",
        name: judgeName(j, this.members),
        label: judgeLabelHtml(j, this.members),
        advice,
        // The call only where there is a target to act on (callApplies); the
        // reason a judge held shows either way.
        call: this.callApplies() ? adviceCall(j.releaseSafety) : null,
        reason: advice ? advice.reason || advice.concerns[0] || "" : "",
        // A judgement recorded before the judge stopped writing templates
        // (source "fallback") restates the tally the page draws.
        rationale: j.source === "model" ? j.rationale : "",
        disagreements: j.disagreements || [],
        page: judgementHref(j),
      };
    },
    // Whether a judge's call has anything to act on: a weights recommendation
    // that moves the target. A session that published no weights holds the
    // target by itself, and a portfolio review has no target; there the
    // judges' reasons show and no call does (RM-97, 2026-09-21).
    callApplies() {
      if (!setsWeights(this.session?.swarmRecommendation) || !this.isBucketWeights()) return false;
      const known = this.bucketRows().filter((b) => b.recommended != null && b.target != null);
      return !known.length || known.some((b) => Math.abs(b.recommended - b.target) >= 0.0005);
    },
    judge() { return this.judgeBlocks()[0] || null; },
    // Where the judge found the takes apart, as the members it named, each
    // once. The questions, and what would resolve each, are its judgement
    // page's; the session page says who differs and how they stood.
    judgeViewRows() {
      const seen = new Set();
      const out = [];
      for (const d of this.judge()?.disagreements || []) {
        for (const r of this.viewRows(d)) {
          if (seen.has(r.name)) continue;
          seen.add(r.name);
          out.push({ ...r, key: `jv-${r.name}` });
        }
      }
      return out;
    },
    // The judge, named in the facts row, a way to its block below.
    judgedBy() { return this.judgeBlocks().filter((b) => b.name); },
    // One count: the members' own disagreements on a v0 session, or the
    // judge's questions.
    disagreementCount() {
      return this.disagreements().length || this.judge()?.disagreements.length || 0;
    },

    // ── the research record (RM-121) ────────────────────────────────────────
    // Evidence read after render: this session's neighbours on its subject. It
    // does not block the page.
    //
    // NO CONSENSUS RECEIPT PROBE. The page used to ask for the session's
    // receipt to print its status. No route says whether a receipt exists
    // without answering 404, and a published weights session has none until it
    // is published, so every such page logged a failed request (the full-stack
    // smoke fails on any). The status belongs on the session payload; until the
    // API carries it, the page does not guess.
    async loadEvidence() {
      const s = this.session;
      if (!s) return;
      subjectSessionIndex(s.subjectId).then((list) => {
        const at = list.findIndex((x) => (s.id && x.id === s.id) || (!String(x.id).match(/^[0-9a-f-]{36}$/) && x.date === s.date));
        if (at < 0) return;
        this.neighbours = { newer: list[at - 1] || null, older: list[at + 1] || null };
      }).catch(() => {});
    },
    // A session is addressed by id when it has a real one, by date otherwise.
    sessionHrefOf(s) {
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s?.id || ""))
        ? `/swarm/sessions/${encodeURIComponent(s.id)}`
        : `/swarm/${s?.date}/${encodeURIComponent(s?.subjectId || this.session?.subjectId || "")}`;
    },
    // The time of day matters once a subject convenes more than once a day.
    sessionTime() {
      // When it convened, the moment the date beside it names (rowTime).
      const at = this.session?.openedAt || this.session?.generatedAt || this.session?.publishedAt;
      if (this.source !== "api" || !at || !Number.isFinite(Date.parse(at))) return "";
      return `${new Date(at).toISOString().slice(11, 16)} UTC`;
    },
    // When the row was created, as a time when that is the day the header shows (the header prints the day the session
    // OPENED, issue 1081), dated when it is another: a session that waited for its brief was created days before it
    // opened, and a bare "00:11 UTC" beside "October 1" would read as Oct 1 00:11. Guarded: toISOString() throws on an
    // unparseable stamp, so that one prints as is.
    generatedLabel() {
      const at = this.session?.generatedAt || this.session?.generated_at;
      const t = Date.parse(at);
      if (!Number.isFinite(t)) return at || "";
      const iso = new Date(t).toISOString();
      const time = `${iso.slice(11, 16)} UTC`;
      const shown = String(sessionWhen(this.session) || "").slice(0, 10);
      return iso.slice(0, 10) === shown ? time : `${this.formatDate(at, "short")} · ${time}`;
    },
    sessionJsonHref() {
      const s = this.session;
      if (this.source === "api" && s?.id) return path(ROUTES.swarm.sessionById, { id: s.id });
      return `/data/swarm/sessions/${s?.date}-${s?.subjectId}.json`;
    },
    briefJsonHref() {
      const s = this.session;
      if (this.source === "api" && s?.id) return `${ROUTES.swarm.brief}?session=${encodeURIComponent(s.id)}`;
      return `/data/swarm/briefs/${s?.date}-${s?.subjectId}.json`;
    },
    // The session as the subject page's summary reads a row: the record with
    // its takes on it, so the stance tally and turnout under the rationale are
    // drawn by the same helpers, from the same takes, as the subject page's.
    recordRow() { return this.session ? { ...this.session, takeRows: this.takes } : null; },
    hasRecommendationSection() {
      return this.hasOutcome() || !!this.recommendationRationale();
    },
    // The decision in one line, only where the legend cannot say it: that no
    // sleeve moved from what the session was measured against. A count of
    // moves is the legend's rows that carry one, and every action is labelled
    // on its own row, as on the subject page. Nothing when there is no fair
    // comparison: the legend still shows the mix.
    outcomeHeadline() {
      if (!this.isBucketWeights() || !this.gapIsFair()) return "";
      const rows = this.bucketRows().filter((b) => b.gap != null);
      if (!rows.length || rows.some((b) => this.changeClass(b.gap) !== "flat")) return "";
      // The subject page's wording (weightsOutcomeLine), so the same
      // session reads the same on both pages.
      return weightsOutcomeLine(0, this.gapBasis() === "actual" ? "book" : "target");
    },
    isLong(text, chars) { return String(text || "").length > chars; },
    // ── the vote, as a chart ────────────────────────────────────────────────
    // Each member at their stance (a fifth of the width each, bearish to
    // bullish) and their confidence. Members sharing a stance spread apart
    // inside its column, ordered by confidence, so no two dots sit on top of
    // each other.
    // The confidence axis fits the room: members rarely report under half, so
    // a fixed 0-100 scale pressed every dot into one line along the top and
    // left the chart two-thirds empty. The floor steps down in tens to clear
    // the lowest reading; it is a dot plot, so a floor above zero misstates
    // nothing.
    voteDomain() {
      const vals = (this.takes || []).map((t) => Number(t.confidence) * 100).filter((n) => Number.isFinite(n));
      const min = vals.length ? Math.min(...vals) : 50;
      const lo = Math.max(0, Math.min(50, Math.floor((min - 5) / 10) * 10));
      const step = 100 - lo <= 50 ? 10 : 25;
      const ticks = [];
      for (let v = 100; v >= lo; v -= step) ticks.push({ v, pos: ((v - lo) / (100 - lo)) * 100 });
      return { lo, ticks };
    },
    votePos(pct) {
      const { lo } = this.voteDomain();
      return Math.max(0, Math.min(100, ((pct - lo) / (100 - lo)) * 100));
    },
    voteDots() {
      const axis = ["bearish", "cautious", "neutral", "constructive", "bullish"];
      const takes = (this.takes || []).filter((t) => axis.includes(String(t.stance || "").toLowerCase()));
      const byCol = new Map();
      for (const t of takes) {
        const col = axis.indexOf(String(t.stance).toLowerCase());
        if (!byCol.has(col)) byCol.set(col, []);
        byCol.get(col).push(t);
      }
      const out = [];
      for (const [col, list] of byCol) {
        list.sort((a, b) => Number(b.confidence || 0) - Number(a.confidence || 0));
        list.forEach((t, j) => {
          const conf = Number(t.confidence);
          const spread = list.length > 1 ? (j - (list.length - 1) / 2) * Math.min(5, 14 / list.length) : 0;
          const x = 10 + col * 20 + spread;
          const y = Number.isFinite(conf) ? Math.round(this.clampPct(conf * 100)) : 0;
          out.push({
            key: t.memberId || t.id,
            name: t.memberName || t.memberId,
            stance: String(t.stance).toLowerCase(),
            color: this.stanceColor(t.stance),
            x,
            y,
            pos: this.votePos(y),
            anchor: this.takeAnchor(t),
            // Members sharing a stance put their names on opposite sides of
            // their dots; the last column always labels to the left, away
            // from the edge.
            flip: col === 4 || (list.length > 1 && j % 2 === 0),
          });
        });
      }
      return this.placeVoteLabels(out);
    },
    // Sides alone do not keep three names apart: three members at 60 to 62%
    // in one column wrote "Athena", "Robot Money" and "Noop Analyst" over one
    // another on production. A label that would overlap one already placed,
    // or run across another member's dot, tries the dot's other side, then
    // sits centred above or below its own dot, a label's height at a time
    // until it clears; the dot stays where the vote put it. Units are % of
    // the plot.
    placeVoteLabels(dots) {
      const H = 9;
      const placed = [];
      const clear = (d, x0, x1, y) => y >= 0 && y <= 100
        && !placed.some((p) => p.x0 < x1 && x0 < p.x1 && Math.abs(p.y - y) < H)
        && !dots.some((o) => o !== d && o.x > x0 && o.x < x1 && Math.abs(o.pos - y) < H / 2);
      for (const d of [...dots].sort((a, b) => a.x - b.x)) {
        const w = (String(d.name || "").length + 5) * 0.6;
        const tries = [
          { flip: d.flip, dy: 0 }, { flip: !d.flip, dy: 0 },
          // A stacked name clears its own dot as well as its neighbours'.
          ...[1, -1, 2, -2, 3, -3].map((step) => ({ stack: true, dy: step * (H + 2) })),
        ];
        const at = tries.find((t) => {
          const x0 = t.stack ? d.x - w / 2 : t.flip ? d.x - w : d.x;
          return clear(d, x0, x0 + w, d.pos + t.dy);
        }) || tries[0];
        const x0 = at.stack ? d.x - w / 2 : at.flip ? d.x - w : d.x;
        placed.push({ x0, x1: x0 + w, y: d.pos + at.dy });
        Object.assign(d, { flip: !!at.flip, stack: !!at.stack, dy: at.dy });
      }
      return dots;
    },
    voteMean() {
      const vals = (this.takes || []).map((t) => Number(t.confidence)).filter((n) => Number.isFinite(n));
      if (!vals.length) return null;
      return Math.round((vals.reduce((a, n) => a + n, 0) / vals.length) * 100);
    },
    voteLeanStance() { return this.leanStance(this.reviewRow()); },
    // The consensus as a fact: the stance with the most members, or "split"
    // when two or more tie for it.
    consensusText() {
      const row = this.reviewRow();
      const lean = this.lean(row);
      if (!lean) return "No consensus recorded";
      if (!lean.stance) return "Split, no stance has a majority";
      const word = lean.stance.charAt(0).toUpperCase() + lean.stance.slice(1);
      return `${word}, ${this.leadShare(row)} members`;
    },
    // The plot's accessible name carries the mean: its dashed rule is
    // decoration inside role=img, and the caption no longer repeats it.
    voteLabel() {
      const dots = this.voteDots();
      const mean = this.voteMean();
      return `How members voted, by stance and confidence. ${this.consensusText()}. `
        + dots.map((d) => `${d.name} ${d.stance} at ${d.y}%`).join(", ") + "."
        + (mean === null ? "" : ` Mean confidence ${mean}%.`);
    },
    signatureHeadline() {
      const t = this.takes || [];
      if (!t.length) return "";
      if (t.every((x) => x.archival)) return "Archived, unsigned research";
      const ok = t.filter((x) => x.verified).length;
      return ok === t.length ? "Every take is signed and verified" : `${ok} of ${t.length} takes verified`;
    },
    targetPolicyLabel() {
      const src = this.targetSource();
      if (src === "brief") {
        const asof = (this.brief?.body || this.brief)?.allocation?.asof;
        return asof ? `Handed to this session, dated ${this.formatDate(asof, "short")}` : "Handed to this session";
      }
      if (src === "framework" && this.allocationAsOf()) {
        const when = this.formatDate(this.allocationAsOf(), "short");
        return this.targetPostdatesSession() ? `Published ${when}, after this session` : `Published ${when}`;
      }
      return "Not recorded";
    },
  }));
}

/** @param {unknown} v */
export const normKeyOf = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");

// Inside each sleeve: each sleeve under its published name and hue, and its
// items in POLICY order, each in the colour its position gives it there (so
// Morpho is one colour on every page), named as the brief or the published
// framework names it rather than by the payload's slug.
/** @param {any} rec @param {any} brief @param {any} framework @param {Map<string, number|null>} sleeveWeight */
export function withinBucketsFor(rec, brief, framework, sleeveWeight) {
  const body = brief?.body || brief;
  const policyOf = (/** @type {string} */ bucket) => {
    const n = normKeyOf(bucket);
    const fromBrief = (body?.allocation?.buckets || []).find((/** @type {any} */ b) => normKeyOf(b.id) === n || normKeyOf(b.name) === n);
    if (fromBrief?.items?.length) return fromBrief.items.map((/** @type {any} */ it) => ({ id: it.id || "", name: it.name || it.id || "" }));
    return (framework?.buckets || []).find((/** @type {any} */ b) => normKeyOf(b.id) === n || normKeyOf(b.name) === n)?.items || [];
  };
  return withinBucketWeightsFrom(rec)
    .map((b, i) => {
      const policy = policyOf(b.bucket);
      const items = b.items.map((it, j) => {
        const at = policy.findIndex((/** @type {any} */ p) => normKeyOf(p.id) === normKeyOf(it.name) || normKeyOf(p.name) === normKeyOf(it.name));
        const order = at >= 0 ? at : policy.length + j;
        return { ...it, label: assetLabel(at >= 0 ? policy[at].name : it.name), order, colour: CATEGORICAL[order % CATEGORICAL.length] };
      }).sort((x, y) => x.order - y.order);
      const w = sleeveWeight.get(normKeyOf(b.bucket));
      return { ...b, label: bucketLabel(b.bucket), hue: bucketHue(b.bucket, i), weight: w == null ? null : w * 100, items, rank: bucketRank(b.bucket) };
    })
    .sort((a, b) => a.rank - b.rank);
}

// A book as the explorer draws it: each position with its share of the book,
// and the action the session took on it. Positions past the seventh fold into
// "Other", as the concentration chart folds them. An action on a token the
// book does not hold still gets a row, at 0%, so no recommendation is dropped.
/** @param {any} snapshot @param {any[]} actions @param {(t: string) => string} colourOf @param {(v: number) => string} usd */
function bookExplorerRows(snapshot, actions, colourOf, usd) {
  const total = Number(snapshot?.totalValueUsd) || 0;
  if (!snapshot || total <= 0) return [];
  const byToken = new Map((actions || []).map((a) => [String(a.token || "").toLowerCase(), a]));
  const positions = (snapshot.positions || [])
    .map((/** @type {any} */ p) => ({ token: String(p.token || p.symbol || ""), chain: p.chain || "", value: Number(p.value_usd ?? p.valueUsd) || 0, amount: p.balance ?? p.amount ?? null }))
    .filter((p) => p.token)
    .sort((a, b) => b.value - a.value);
  const shown = positions.slice(0, 7);
  const rest = positions.slice(7);
  const row = (/** @type {any} */ p) => {
    const act = byToken.get(p.token.toLowerCase());
    const pct = (p.value / total) * 100;
    // What the position is worth on the row itself: its value, and its units
    // when the token is not the dollar it is valued in. A manager reads "add
    // USDC" beside "$8,995 · 9,037 USDC" without opening the drawer, and a
    // token priced far from $1 shows how many units that is.
    const units = p.amount == null || !Number.isFinite(Number(p.amount)) ? "" : `${helpers.fmtAmount(p.amount)} ${p.token}`;
    return {
      key: p.token, label: p.token, hue: colourOf(p.token), pct,
      worth: [usd(p.value), units].filter(Boolean).join(" · "),
      meta: p.chain ? sessionSummary.chainLabel(p.chain) : "",
      action: act ? String(act.action).toLowerCase() : "", rationale: act?.rationale || "",
      d: null, was: null, basis: "", assets: [],
    };
  };
  const rows = shown.map(row);
  const restValue = rest.reduce((a, p) => a + p.value, 0);
  if (restValue > 0) {
    const pct = (restValue / total) * 100;
    rows.push({ key: OTHER_TOKEN, label: `Other (${rest.length})`, hue: OTHER_COLOR, pct,
      worth: usd(restValue), meta: "", action: "", rationale: "", d: null, was: null, basis: "", assets: [] });
  }
  const held = new Set(positions.map((p) => p.token.toLowerCase()));
  for (const a of actions || []) {
    const t = String(a.token || "");
    if (!t || held.has(t.toLowerCase())) continue;
    rows.push({ key: t, label: t, hue: colourOf(t), pct: 0, worth: "Not held", meta: "",
      action: String(a.action).toLowerCase(), rationale: a.rationale || "", d: null, was: null, basis: "", assets: [] });
  }
  return rows;
}

// A sleeve's assets as the explorer lists them: share of the sleeve, and share
// of the whole allocation that implies.
/** @param {any} sleeve @param {number | null} pct */
export function explorerAssets(sleeve, pct) {
  return (sleeve?.items || []).map((/** @type {any} */ it) => ({
    key: it.name,
    label: assetLabel(it.label || it.name),
    colour: it.colour,
    ofSleeve: it.weight * 100,
    ofAllocation: pct == null ? null : it.weight * pct,
  }));
}

// The sleeve weights a brief handed its session, as { bucket key: percent }.
// Null when the brief carried none: the live brief does not yet (#961).
/** @param {any} brief */
export function referenceWeights(brief) {
  const body = brief?.body || brief;
  const buckets = body?.allocation?.buckets;
  if (!Array.isArray(buckets) || !buckets.length) return null;
  /** @type {Record<string, number>} */
  const out = {};
  for (const b of buckets) {
    const w = Number(b?.target_weight ?? b?.targetWeight);
    const i = bucketRank(b?.id || b?.name);
    if (Number.isFinite(w) && i < BUCKET_ORDER.length) out[BUCKET_ORDER[i]] = w * 100;
  }
  return Object.keys(out).length ? out : null;
}

// The published targets in force on `date`, as { bucket key: percent }, or
// null. The framework keeps one current row and no history, so a row dated
// after the session is never read back onto it (the session page's
// targetPostdatesSession rule).
/** @param {any} fw @param {string} date */
export function targetsInForce(fw, date) {
  const asOf = fw?.asOf ? String(fw.asOf).slice(0, 10) : "";
  if (!asOf || !date || String(date) < asOf) return null;
  const rows = (fw.strategy || []).filter((r) => r?.targetPct != null && Number.isFinite(Number(r.targetPct)));
  return referenceWeights({ allocation: { buckets: rows.map((r) => ({ name: r.label, target_weight: Number(r.targetPct) / 100 })) } });
}

// The API's own limit on a history search (#1007): a literal phrase, short.
const HISTORY_SEARCH_MAX = 200;

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
// A history search as the API matches it. The page prints dates as "Aug 3,
// 2026" and the API matches the stored "2026-08-03" literally, so a query
// that reads as a date ("Aug 3", "3 August 2026", "Aug 2026", "August") is
// sent in the stored form. Anything else goes as typed.
/** @param {unknown} raw */
export function historySearchTerm(raw) {
  const q = String(raw ?? "").trim();
  const toks = q.toLowerCase().replace(/,/g, " ").split(/\s+/).filter(Boolean);
  if (!toks.length || toks.length > 3) return q;
  let month = 0, day = 0, year = 0;
  for (const t of toks) {
    const w = t.replace(/\.$/, "");
    const m = w.length >= 3 ? MONTHS.findIndex((name) => name.startsWith(w)) + 1 : 0;
    if (m && !month) { month = m; continue; }
    const d = /^(\d{1,2})(st|nd|rd|th)?$/.exec(t);
    if (d && !day && Number(d[1]) >= 1 && Number(d[1]) <= 31) { day = Number(d[1]); continue; }
    if (/^\d{4}$/.test(t) && !year) { year = Number(t); continue; }
    return q;
  }
  if (!month) return q;
  const mm = String(month).padStart(2, "0"), dd = String(day).padStart(2, "0");
  if (day) return year ? `${year}-${mm}-${dd}` : `${mm}-${dd}`;
  return year ? `${year}-${mm}` : `-${mm}-`;
}

// Whether a session list answered a `subject=` request as #1007 does: every
// row that subject's, and each carrying its take count. A backend before it
// ignores the parameter and returns every subject's rows, with no takeCount.
// An empty answer proves nothing either way, so it is not trusted.
/** @param {any[]} rows @param {string} subjectId */
export function servesSubjectHistory(rows, subjectId) {
  return Array.isArray(rows) && rows.length > 0
    && rows.every((s) => Number.isFinite(s?.takeCount) && (s.subjectId ?? s.subject_id) === subjectId);
}

// A light index row (#1007) as a subject history row: the fields
// loadSessionRow() builds from a session and its brief, read off the row. The
// take count is the members who filed; the reference is the target that
// session's own brief carried, or null.
/** @param {any} s */
function historyRowOf(s) {
  const full = camelSession(s);
  return {
    id: full?.id,
    date: full?.date,
    subjectId: full?.subjectId,
    subjectName: full?.subjectName,
    generatedAt: full?.generatedAt ?? null,
    openedAt: full?.openedAt ?? null,
    publishedAt: s?.publishedAt ?? s?.published_at ?? null,
    synthesis: full?.synthesis || "",
    swarmRecommendation: full?.swarmRecommendation || null,
    regimeSummary: full?.regimeSummary || null,
    takes: Number.isFinite(s?.takeCount) ? s.takeCount : null,
    takeRows: [],
    reference: referenceWeights({ allocation: s?.referenceAllocation }),
  };
}

// Every published session the list answers, walking `nextCursor` as /swarm's
// loadAllSessions() does. The list pages at 20 by default, so its first page
// alone held 5 of the allocation's 63 sessions on production, and the subject
// page said "Sessions 5". Capped so a runaway cursor cannot loop.
async function publishedSessionList() {
  const rows = [];
  let cursor = null;
  for (let page = 0; page < 40; page += 1) {
    /** @type {Record<string, string>} */
    const query = { state: "published", limit: "50" };
    if (cursor) query.cursor = cursor;
    const res = await api.get(ROUTES.swarm.sessions, query);
    rows.push(...(res?.sessions || []));
    cursor = res?.nextCursor || null;
    if (!cursor) break;
  }
  return rows;
}

// A subject's published sessions, newest first, as { id, date, subjectId }.
// A backend without #1007's subject filter answers every subject's rows, so
// the whole index is read and filtered here, with the static archive behind it.
/** @param {string} subjectId */
async function subjectSessionIndex(subjectId) {
  const pick = (/** @type {any[]} */ list) => list
    .filter((s) => (s.subjectId ?? s.subject_id) === subjectId && s.state === "published")
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || ""))
      || String(b.generatedAt || b.generated_at || "").localeCompare(String(a.generatedAt || a.generated_at || "")))
    .map((s) => ({ id: s.id ?? `${s.date}-${subjectId}`, date: s.date, subjectId, openedAt: s.openedAt ?? null, publishedAt: s.publishedAt ?? s.published_at ?? null }));
  try {
    const list = pick(await publishedSessionList());
    if (list.length) return list;
  } catch (_) { /* fall through to the archive */ }
  return pick((await fetchJson("/data/swarm/sessions/index.json")).sessions || []);
}
