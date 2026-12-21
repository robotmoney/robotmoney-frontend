// Single source of truth for HTTP endpoint paths shared across the boundary.
// Frontend imports these to build URLs; backend imports them to register routes.
// Pure data — no runtime dependencies.

/**
 * Build a path from a template by substituting :params.
 * @param {string} template
 * @param {Record<string, string | number>} [params]
 * @returns {string}
 */
export function path(template, params = {}) {
  return template.replace(/:([a-zA-Z_]+)/g, (/** @type {string} */ _, /** @type {string} */ key) => {
    if (params[key] == null) throw new Error(`missing path param: ${key}`);
    return encodeURIComponent(String(params[key]));
  });
}

export const ROUTES = {
  health: "/health",
  // GET — the build identity of the RUNNING PROCESS: the full commit SHA and
  // the exact tag, baked into the image at `docker build` time
  // (backend/Dockerfile's RM_BUILD_* args). AC-ID-03's "staging runs exactly
  // the pinned candidates" is checked against THIS, never against a `git
  // rev-parse` in a checkout beside the container — a checkout answers a
  // question about itself and moves independently of the image. Unauthenticated
  // and deliberately so: it carries no configuration, no secret and no state,
  // and an identity endpoint an auditor cannot reach proves nothing. The same
  // object also rides on /health as `build`, so an existing health check gains
  // the identity without a second request.
  version: "/version",
  // GET — the API's CONTRACT version, `{api, commit}` (D54). `api` is
  // contract/package.json's version: the version of THIS file's route table
  // and the DTOs beside it, which is what a separately deployed website has to
  // agree with. `/version` above answers "which build is this process"; this
  // answers "which API does it speak". The site declares the range it accepts
  // (frontend/package.json `apiRange`, carried in its /version.json) and checks
  // this at load. Unauthenticated and database-free by construction, so it
  // still answers while Postgres is down. Under /api/ so website-server's
  // existing /api/ proxy carries it with no new nginx rule.
  apiVersion: "/api/version",

  status: {
    // GET — the maintenance window's public state (issue 1220): `{state:
    // "none"|"scheduled"|"active", startsAt, expectedEnd, message}`, times
    // ISO-8601 or null. Unauthenticated. While the api is down, website-server
    // answers it from the maintenance.json the rollout tool wrote.
    maintenance: "/api/status/maintenance",
  },

  comments: {
    list: "/api/comments", // GET ?page=
    create: "/api/comments", // POST
  },

  dashboards: {
    // &methodology=<version> (issue 1753) serves that methodology's line: the
    // main artifact kind's for v3 or v4, the line frozen beside it for v5.
    // Absent, the served line, the line of the current methodology (v5, issue
    // 1791). Every answer names its line in `methodology`. An unknown value is a 400.
    regimeSnapshots: "/api/dashboards/regime-snapshots", // GET ?range=
    // Issue 1767: the newest portfolio_backtests artifact as the /optimizers
    // page reads it (OptimizersResponse). ?methodology=<version> serves only
    // that version's artifacts (an unknown value is a 400); ?include=backtests
    // adds every curve group with all its windows.
    optimizers: "/api/dashboards/optimizers", // GET ?methodology= &include=backtests
    researchSignal: "/api/dashboards/research-signals/:key", // GET
    vaultEconomics: "/api/dashboards/vault-economics", // GET
    walletBalances: "/api/dashboards/wallet-balances", // GET — live prop-wallet valuation (#84)
    buybacks: "/api/dashboards/buybacks", // GET → token buyback history
    tokenMetrics: "/api/dashboards/token-metrics", // GET → ROBOTMONEY price/supply/marketCap + fee split
    walletSleeves: "/api/dashboards/wallet-sleeves", // GET → per-prop-wallet holdings breakdown
    allocation: "/api/dashboards/allocation", // GET → admin/swarm-managed strategy+bucket target weights, and `changes`: every applied target change, oldest first (#1786)
    // Issue #384 (/list "Total Market"): unified agent/coin/vault/wallet table
    // feed + the TotalMarketOverview summary (counts, vault TVL, leaders, RM
    // token). Namespaced under dashboards (public, unauthenticated reads) —
    // NOT analytics.* below, which is the analytics-provider bearer-gated
    // ingestion boundary and would be the wrong home for a public GET.
    entities: "/api/dashboards/entities", // GET → unified /list table rows
    overview: "/api/dashboards/overview", // GET → TotalMarketOverview summary
    // Issue #387 (/list2, /list3): public, unauthenticated reads over the
    // same facet tables /list (#384) and /projects (#70) already read.
    // Namespaced under dashboards, NOT analytics.* below (the
    // analytics-provider bearer-gated ingestion boundary — the wrong home
    // for a public GET).
    list2: "/api/dashboards/list2", // GET → List v2 per-facet-tab table feed
    leaderboard: "/api/dashboards/leaderboard", // GET → List v3 money-agent leaderboard + evidence
    // Issue #393 (/submit, docs/bot-analytics-ui-port-plan.md §5.17): public
    // agent-onboarding/community-commit intake. Same public-GET-adjacent
    // dashboards namespace as entities/overview above (not analytics.* —
    // that boundary is the bearer-gated PRODUCER ingestion surface; this is
    // an anonymous public submission, moderated later from /admin).
    submissions: "/api/dashboards/submissions", // POST → create a pending submission
    // Issue #392 (/market + /dashboard TerminalFeed): real-time feed of agent
    // actions, governance votes, and market events. Same public-read
    // reasoning as entities/overview above — never analytics.* (bearer-gated
    // ingestion). Backed by agent_activity_log (migration 0023); returns
    // `{ entries: [] }` honestly until a pipeline writer lands (P1.6).
    activity: "/api/dashboards/activity", // GET → agent activity log feed
    // Issue #385 (/agents "OpenClaw Agents"): tracked-agent directory feed.
    // Namespaced under dashboards (public, unauthenticated reads) — NOT
    // analytics.* below, which is the analytics-provider bearer-gated
    // ingestion boundary and would be the wrong home for a public GET.
    agents: "/api/dashboards/agents", // GET → tracked-agent directory rows + summary
    // Issue #390 (/agents/:id "Money-agent dossier" AgentProfile, P3.2): one
    // agent's full dossier (trust breakdown, managing vaults, tracked
    // wallets). Same public-dashboards-namespace reasoning as agents above.
    agentDetail: "/api/dashboards/agents/:id", // GET → AgentDetail, 404 when the id doesn't exist
    // Analytics-dashboard directory list feeds (issue #386, docs/bot-
    // analytics-ui-port-plan.md §5.9/§5.11/§5.13). A distinct feature area
    // from the treasury-dashboard entries above, sharing only this route
    // namespace — NOT `analytics.*` below (the bearer-gated analytics-
    // PROVIDER ingestion boundary, issue #106; precedent set by #384/#385).
    coins: "/api/dashboards/coins", // GET → lobster-coin directory (/lobster)
    vaults: "/api/dashboards/vaults", // GET → agent-managed vault directory (/vaults)
    wallets: "/api/dashboards/wallets", // GET → tracked + agent-derived wallet directory (/wallets)
    // Issue #391 (/lobster/:id, /vaults/:id, /wallets/:id detail dossiers):
    // same public, unauthenticated dashboards.* namespace as the LIST feeds
    // directly above (issue #386) — a distinct :id sub-path per facet, never
    // colliding with the exact-match LIST route.
    coinDetail: "/api/dashboards/coins/:id", // GET → CoinProfile dossier
    vaultDetail: "/api/dashboards/vaults/:id", // GET → VaultProfile dossier
    walletDetail: "/api/dashboards/wallets/:id", // GET → WalletProfile dossier
  },

  projects: {
    list: "/api/projects", // GET → aggregated projects directory
    // Issue #389 (§5.5, P3.1): ProjectProfile "dossier" — hero, KPI strip,
    // full facet tables, 90d raw-daily history, ratio tiles, activity feed
    // for ONE project. Same public/unauthenticated `projects` namespace as
    // `list` above (not `dashboards.*` or `analytics.*` — this is the
    // existing #70/#93 route family, not a new dashboard surface).
    detail: "/api/projects/:slug", // GET → one project's full profile DTO
    adminUpdate: "/api/projects/admin/:slug", // POST — admin-managed overview write (#93)
  },

  swarm: {
    members: "/api/swarm/members", // GET
    waitlist: "/api/swarm/waitlist", // POST — capture interest when roster is full
    member: "/api/swarm/members/:id", // GET
    memberTakes: "/api/swarm/members/:id/takes", // GET ?limit= — this member's takes across sessions (issue #243), newest first, in-progress included; a still-collecting session's take is sealed unless the bearer is this member's own (issue 1921)
    // GET ?limit= — this judge's PUBLIC judgements across sessions, newest
    // first. Same limit convention and cap as memberTakes. Public means the
    // rule `sessionJudgements` below states; nothing else is ever served here.
    memberJudgements: "/api/swarm/members/:id/judgements",
    // POST (member bearer) — issue #325: the apply payload is deliberately
    // minimal ({name, contact, lens?, publicKey}, D21), so this is the ONLY
    // path by which an admitted member ever acquires tagline/mandate/biases/
    // voiceMd/mode/operator/avatar. Partial write: only the fields present in
    // the body are changed. The path :id must match the bearer token's own
    // member id — this can never write another member's profile.
    memberProfile: "/api/swarm/members/:id/profile",
    // GET, public, no auth — serves the bytes issue #626's admin upload
    // stores in swarm_member_avatars (migration 0035). Distinct from
    // admin.memberAvatar below, which is the privileged POST that writes them.
    memberAvatar: "/api/swarm/members/:id/avatar",
    subject: "/api/swarm/subjects/:id", // GET
    subjectSnapshots: "/api/swarm/subjects/:id/snapshots", // GET
    // GET — the model portfolio's paper track record (issue 1772): two daily
    // paper portfolios from 4 Nov 2026; 404 for any other subject.
    subjectTrackRecord: "/api/swarm/subjects/:id/track-record",
    // GET ?state=&limit=&cursor= — light index rows (no regimeSummary/synthesis/
    // subjectSnapshotTotalValueUsd) + an opaque nextCursor (null when exhausted).
    // ?full=1 reproduces the pre-#243 unpaginated/unprojected response for
    // callers (e.g. the admin sessions views) that still need every field.
    sessions: "/api/swarm/sessions",
    // GET — the LATEST session that day for that subject. Both session reads
    // serve a still-collecting session's takes sealed, except to the author's
    // own bearer (issue 1921).
    session: "/api/swarm/sessions/:date/:subject",
    // GET one session by its own id. Since migration 0022 a subject may convene
    // more than once a day, so (date, subject) addresses "the latest one that
    // day" and cannot reach the earlier ones; this is the unambiguous handle.
    // One path segment, so it can never be confused with the two-segment
    // date/subject form above.
    sessionById: "/api/swarm/sessions/:id",
    // The Project Fusion CONSENSUS receipt for one session (issue #754): the
    // signed aggregate, as opposed to `take` below which is one member's signed
    // take. A STABLE BACKEND PATH, deliberately not content-addressed — the
    // anchored digest already addresses the bytes, and a reader holding only a
    // session id must be able to reach the receipt without first knowing its
    // digest. The path is derived from the session id alone, so it survives
    // every redeploy and every rebuild of the frontend.
    //
    // This path answers the read-time VERIFICATION ENVELOPE, exactly as
    // production (v0.5.4) does: the receipt plus `verified`, the per-signature
    // verdicts and `unverifiedReasons`, all recomputed on the request. The
    // deployment refactor does not change what the product serves (owner rule,
    // 2026-10-03), so this URL keeps its production body.
    sessionConsensusReceipt: "/api/swarm/sessions/:id/consensus-receipt", // GET — public, read-time-verified envelope
    // The BARE canonical bytes of the same receipt: the keccak256 preimage of
    // `payloadDigest` minus its pinned domain prefix, `application/json`,
    // byte-stable. A sibling path rather than a query parameter, so each URL
    // stays a whole URL a verifier can compare for equality. Added after
    // v0.5.4; production has no such path.
    sessionConsensusReceiptCanonical: "/api/swarm/sessions/:id/consensus-receipt/canonical", // GET — public, BARE canonical bytes
    // GET — the session's PUBLIC judgements: one per judging party (its newest
    // opinion that reached the session in `enforce`), newest first, and only
    // once the session is published. `shadow` opinions are never served here —
    // the mode exists to keep them off public surfaces (docs/decisions.md D42).
    // The privileged admin.sessionJudgements below is the full record.
    sessionJudgements: "/api/swarm/sessions/:id/judgements",
    take: "/api/swarm/takes/:id", // GET — public read-time-verified receipt; take and memo sealed while the session collects, except for the author's bearer (issue 1921)
    takePermalink: "/swarm/takes/:id", // rendered public verification receipt
    judgement: "/api/swarm/judgements/:id", // GET — one public judgement; 404 unless sessionJudgements would serve it
    openSession: "/api/swarm/open-session", // GET → session currently collecting, if any
    // GET → EVERY collecting session, soonest close first: { sessions: [...] }, each in openSession's shape. openSession returns only the newest one, and since
    // v0.6.0 several subjects collect at once (post-mortem 2026-10-09, finding 5).
    openSessions: "/api/swarm/open-sessions",
    // GET the brief a session published. `?session=<sessionId>` is the
    // unambiguous handle — since migration 0028 a brief is keyed on its session
    // rather than its day, so every session of a multi-session day keeps its own
    // brief and its own advertised `windowClosesAt`. `?date=&subject=` remains
    // supported and resolves to the most recent session of that day THAT HAS
    // PUBLISHED A BRIEF — which is not always the newest session, since a
    // session convenes as 'scheduled' and its brief follows on a separate cron.
    brief: "/api/swarm/brief", // GET ?session= | ?date=&subject=
    signingPayload: "/api/swarm/signing-payload", // POST → canonical bytes a member must sign
    memos: "/api/swarm/memos", // POST (member bearer) — publish a long-form memo
    memo: "/api/swarm/memos/:id", // GET — public memo read; sealed while its session collects, except for the author's bearer (issue 1921)
    verifyToken: "/api/swarm/verify-token", // GET (member bearer) → { memberId }
    apply: "/api/swarm/apply", // POST — public onboarding (recorded 'applied', inactive key)
    applyStatus: "/api/swarm/apply/:id", // GET — public, redacted application status (applied/approved/claimed)
    applicationStatus: "/api/swarm/applications/:id/status", // GET — public, privacy-safe application status
    claimChallenge: "/api/swarm/token-claim/challenge", // POST — opaque 10-minute key-proof challenge
    claimToken: "/api/swarm/token-claim", // POST — first valid key proof returns the sole bearer token
    register: "/api/swarm/register", // POST (privileged) — apply+activate shortcut for demo/E2E
    regime: "/api/swarm/regime", // POST (analytics-provider bearer) — provider SUBMITS computed snapshots ({ snapshots }); never a server-side recompute
    submit: "/api/swarm/submit", // POST (member bearer, ed25519-signed) — optional unsigned `usage` beside the signed take (SwarmTakeUsage, issue 1913)
    submitDryRun: "/api/swarm/submit/dry-run", // POST (member bearer): every submit check, the signature included, and nothing written (RM-178)

    // ── The scheduler's stream (issue #1026 W4.4, system-scheduler-spec.md §6.3)
    // NOT under `admin`, deliberately. These are the surface of ONE credential:
    // the automation token §7 issues to `system-scheduler`, carrying the
    // read_subjects / read_sessions / lifecycle_transitions rights and nothing
    // else. An operator's admin token does not open them, and they open nothing
    // an operator would drive by hand.
    scheduler: {
      fullRead: "/api/swarm/scheduler/full-read", // GET → §3's four parts + the cursor, one consistent snapshot
      // WebSocket upgrade (D55 (11)): GET ?cursor=N, and NOTHING else in the
      // URL — the scheduler token rides only in the upgrade's
      // `Authorization: Bearer` header, and a URL carrying any other parameter
      // is refused (400). JSON text frames: event | keepalive (carries the
      // head) | resync. Every keepalive re-authorizes the token; the socket
      // closes 4000 after a resync (cursor above the head, below the retained
      // floor, a backlog past its bound, a database error) and 4001 when the
      // token was revoked or rotated. A plain GET with no upgrade is 426.
      subscribe: "/api/swarm/scheduler/subscribe",
      // No job-ack route: §6.3 (amended 2026-09-24, D52) — "The stream carries
      // change events only ... there is no ad-hoc job kind for the API to push,
      // ack or redeliver."
    },

    // ── Participants (smoke-production-spec.md §6.2)
    // The judge's own contract, authenticated by the judge's member bearer.
    // `judgeSubscribe` serves STATE — every session in `judging` this judge has
    // not submitted — on every connect, so it carries no cursor and no sequence
    // and is not the scheduler's stream above.
    participants: {
      // The AGENT's side of §6.2: agents poll, judges subscribe. This path was
      // a literal inside scripts/agent/participant/main.ts, which is why a
      // standing participant could poll a 404 for ever and read it as "no
      // work" — a client-side constant cannot be compared against the server's
      // route table, and nothing did. It belongs here, where both sides read
      // the same string.
      // GET ?member=<id> (member bearer) → { pending: PendingWork[] }: every
      // `collecting` session this member may still file a first take into,
      // soonest close first; an empty list is "no work". Each item is
      // { sessionId, subjectId, date, windowClosesAt }.
      pending: "/api/swarm/participants/pending",
      judgeSubscribe: "/api/swarm/participants/judge/subscribe", // GET (judge bearer) → text/event-stream: pending | keepalive
      // POST (judge bearer) { sessionId, opinion, model, promptHash,
      // inputsDigest, nonce, signature, usage? } — `usage` is the model call's
      // spend { inputTokens?, outputTokens?, totalTokens?, costUsd?, wallMs?,
      // toolCalls?, personaVersion?, fetchLog? } (D55 decision 3, issue 1913),
      // outside the signed bytes.
      judgement: "/api/swarm/participants/judgement",
      // POST (judge bearer) { sessionId, reason, detail?, attempt? } — a judge
      // reporting that one attempt submitted nothing, by its D-A7 name. It
      // decides nothing: the admin overview reads it to say WHY (issue #1117).
      judgeRefusal: "/api/swarm/participants/judge/refusal",
      // GET (the seat's own member bearer, member or judge) → the seat's health
      // (issue 1495): role, active key fingerprint, last take, consecutive
      // missed sessions, its most recent refusals with reason codes, and for a
      // judge its recent judgements each marked on_time, after_deadline,
      // late_evidence or drawn, and `usageToday` { day, totalTokens }: the
      // tokens its takes and judgements recorded this UTC day (issue 1913).
      // `?member=<id>` must be the bearer's own id.
      health: "/api/swarm/participants/health",
    },

    // Admin lifecycle (X-Admin-Token). The backend registers ONE dispatcher at
    // admin.action; the named entries below enumerate the verbs it accepts so
    // drivers can reference them without re-hardcoding the path.
    admin: {
      action: "/api/swarm/admin/:action", // POST — generic lifecycle dispatch
      activate: "/api/swarm/admin/activate", // POST — flip applied→active, mint bearer token
      // The former `reset` action (POST — wipe session data) is REMOVED: it
      // TRUNCATEd published session/brief/recommendation/memo history so a demo
      // could reuse today's date, which is data loss against any database that
      // outlives its stack.
      // The former admin `regime` action and analytics queue action were
      // removed by issue #361: producer data only arrives as a submission,
      // and the independent producer owns its own cadence.
      subject: "/api/swarm/admin/subject", // POST — ensure a subject row
      subjectFixtures: "/api/swarm/admin/subject_fixtures", // POST — seed reference-shaped demo fixtures
      // NO OPERATOR SESSION ACTIONS (D55 (4)). The generic `open`, `brief`,
      // `close`, `aggregate`, `publish` and `enqueue-job` admin actions are not
      // in this table: the api answers each 410, and only `system-scheduler`
      // drives an epoch, through the five `epoch*` routes below.

      // Admin surface (issue #152): topics/members/roster/lifecycle/audit.
      // Distinct sub-resource paths (never a single-segment :action) so they
      // never collide with the generic dispatcher above.
      subjects: "/api/swarm/admin/subjects", // GET list (all statuses) / POST create
      subjectUpdate: "/api/swarm/admin/subjects/:id/update", // POST — versioned edit (409 stale_version)
      subjectDeactivate: "/api/swarm/admin/subjects/:id/deactivate", // POST — versioned deactivate
      // POST { expectedVersion } — versioned inactive → active. A subject edit,
      // not an epoch route: it publishes `subject.changed` and opens NO session;
      // `system-scheduler` opens the first epoch from that event (scheduler spec
      // §2.4, §3, §6.2; D55 (4)).
      subjectActivate: "/api/swarm/admin/subjects/:id/activate",

      // ── The epoch lifecycle (issue #1026 W4.2, system-scheduler-spec.md §4)
      // Every one of these is a STATE-GUARDED transition that `system-scheduler`
      // calls at an instant it already holds, and ONLY `system-scheduler` calls
      // them (D55, §4.3): there is no operator or admin early turnover, and the
      // operator admin token holds only `admin`, which these routes refuse. The
      // API decides nothing about timing on its own.
      epochOpen: "/api/swarm/admin/epochs/open", // POST { subjectId } — create+brief+window, one transaction
      epochTurnover: "/api/swarm/admin/epochs/turnover", // POST { subjectId, expectedSessionId } — close N, open N+1
      epochAggregate: "/api/swarm/admin/epochs/aggregate", // POST { sessionId } — deterministic rollup
      epochRequestJudging: "/api/swarm/admin/epochs/request-judging", // POST { sessionId } — stores the absolute deadline
      epochFinalize: "/api/swarm/admin/epochs/finalize", // POST { sessionId } — decide the outcome from stored instants

      // GET list (all statuses, redacted) / POST manual add.
      // POST body is { name, publicKey, lens?, contact? } — issue #690: the id is
      // GENERATED server-side and returned as `member.id`; a body carrying
      // `memberId` is refused with 400, never silently given a different id.
      members: "/api/swarm/admin/members",
      applications: "/api/swarm/admin/applications", // GET ?status= — application review queue
      memberReview: "/api/swarm/admin/members/:id/review", // POST { decision: approve|reject }
      memberUpdate: "/api/swarm/admin/members/:id/update", // POST — versioned profile edit (409 stale_version)
      memberDeactivate: "/api/swarm/admin/members/:id/deactivate", // POST — versioned
      memberReactivate: "/api/swarm/admin/members/:id/reactivate", // POST — versioned, mints a fresh credential
      memberRotateKey: "/api/swarm/admin/members/:id/rotate-key", // POST — one-time credential in the response only
      memberRole: "/api/swarm/admin/members/:id/role", // POST — versioned { role: member|judge }, no credential change
      // POST — issue #626: raw image bytes as the body (Content-Type is the
      // upload's mime type, not application/json). Stores the file and points
      // avatar.path at it, which is all member-mark.js's precedence check
      // (issue #625) needs to prefer it over the derived mark.
      memberAvatar: "/api/swarm/admin/members/:id/avatar",

      // NO SESSION VERBS (issue #1026, D55 decision 4). The admin session
      // create and the cancel/close/reopen/aggregate/publish/judge verbs are
      // retired: `system-scheduler` is the only caller of the epoch lifecycle,
      // and an admin observes sessions (docs/architecture/admin-surface.md
      // US-C4). The API answers 410 on those paths for a client built against
      // an older contract.
      sessionRoster: "/api/swarm/admin/sessions/:id/roster", // GET — the frozen expected roster
      // GET ?limit= — the shadow soak's read path (issue #767). Every judge run
      // for one session, newest first, plus which one is in force: mode,
      // source, fallback reason, whether an `enforce` opinion actually reached
      // the session, and what the parser dropped out of the model's response.
      sessionJudgements: "/api/swarm/admin/sessions/:id/judgements",
      // GET — one judgement by its id, drawn or not, without its session id
      // (issue 1495). 404 for an id no judgement has.
      judgement: "/api/swarm/admin/judgements/:id",
      rosterAdd: "/api/swarm/admin/sessions/:id/roster/add", // POST { memberId } — before collecting only
      // POST { memberId, force?, reason? } — before collecting only, UNLESS
      // `force` is set: the audited T17 lever that clears a session already
      // stranded by a weightless take on file (refused on a terminal session,
      // logged as `roster_excuse_forced` with the operator's reason).
      rosterExcuse: "/api/swarm/admin/sessions/:id/roster/excuse",
      rosterRestore: "/api/swarm/admin/sessions/:id/roster/restore", // POST { memberId } — before collecting only
      // Consensus judge (issue #752). `judgeConfig` is the runtime switch (GET
      // reads it, POST { mode, minTakes } sets it) that lets an operator take
      // the judge off published sessions WITHOUT a redeploy.
      judgeConfig: "/api/swarm/admin/judge", // GET | POST { mode: off|enforce, minTakes } — `shadow` retired (D53 (1))
      // Assemble, sign-collect and PUBLISH the consensus receipt for a judged
      // session (issue #754). Immutable once published: a second POST returns
      // the receipt already on file rather than re-assembling it.
      sessionConsensusReceipt: "/api/swarm/admin/sessions/:id/consensus-receipt", // POST — publish (idempotent)

      audit: "/api/swarm/admin/audit", // GET ?actor=&action=&since=&until=&limit= — redacted audit trail

      // Agent health (issue #208, scout #214): missed-window absences and
      // rejected submission signatures, otherwise visible only in an agent's
      // own stdout. Raw event history + per-type counts; no automatic
      // dead-agent threshold.
      agentHealth: "/api/swarm/admin/agent-health", // GET ?sessionId=&memberId=&eventType=&limit=
    },
  },

  // Issue #1095: the tokenless, read-only analytics data API. A SEPARATE prefix
  // from `analytics` below on purpose: that one is credential-gated by a
  // `startsWith("/api/analytics/")` match in the api and is a credentialed-CORS
  // prefix, so a public route under it would inherit both. GET only; every other
  // method answers 405. Each list route takes ?limit= (default 100, cap 1000)
  // and ?cursor= (opaque, from the previous page's `nextCursor`), and its body
  // carries a `schemaVersion` and validates against the JSON schema of the same
  // name in contract/src/schemas/. Regime outputs and correlations are NOT
  // here: they stay on `dashboards.regimeSnapshots` (?include=backtest).
  publicAnalytics: {
    rawHistory: "/api/public/analytics/raw-history", // GET ?indicator=&from=&to=&limit=&cursor= → raw_indicator_history rows
    assetPrices: "/api/public/analytics/asset-prices", // GET ?symbol=&from=&to=&limit=&cursor= → asset_prices rows
    vintages: "/api/public/analytics/vintages", // GET ?run_key=&tool_id=&include=members&limit=&cursor= → frozen data vintages
    overwriteEvents: "/api/public/analytics/overwrite-events", // GET ?table_name=&limit=&cursor= → recorded revisions
    // Issue 1422: every collected version of source data, and each run's published report byte for byte.
    sourceVersions: "/api/public/analytics/source-versions", // GET ?series=&from=&to=&asof=&limit=&cursor= → source_value_versions rows
    reports: "/api/public/analytics/reports", // GET ?limit=&cursor= → report list; ?run=<run_key> or ?vintage=<id> → the exact report bytes
    // Issue 1422: format 1 archives (the robotmoney/csv-backups layout). A
    // backup's `backup.json` and every file it lists are served at archiveFiles +
    // the record's own `path` (csv/<backup id>/backup.json,
    // csv/<backup id>/data/<table>.<start>_<end>.csv.gz). There is no listing
    // (issue 1689): a client derives each backup id from the date (format 1's planCuts).
    archiveFiles: "/api/public/analytics/archive/", // GET <prefix>csv/<backup id>/backup.json | <prefix>csv/<backup id>/data/<file>.csv.gz
  },

  // Issue 1614 (docs/technical/dapp-flow-api.md): the deposit queue index.
  // Public, unauthenticated GETs. Every body carries `schemaVersion` and
  // `indexedThrough` {block, hash, time}; an unconfigured, unbound or empty
  // index answers 503. Lists take ?afterBlock=&afterLogIndex=.
  flow: {
    prefix: "/api/public/flow/", // dispatch prefix for the routes below
    health: "/api/public/flow/health", // GET → status ok|stale, indexedThrough, ageSeconds, settlement {status ok|late|unknown, lastSettledAt, oldestOpenRequestAt, graceSeconds} (issue 1825)
    vault: "/api/public/flow/vault", // GET → fund, holdings (symbol, decimals) and queue state at the indexed block; sharePriceUsdc per whole share; inception (first settled deposit) or null; state (deposit pause, issue 1789)
    vaultRebalances: "/api/public/flow/vault/rebalances", // GET → the fund's rebalances, newest first (issue 1789)
    vaultHistory: "/api/public/flow/vault/history", // GET → one reading per UTC day, oldest first: price (USDC per whole share), nav (USDC), weights (bps by holding index, plus idle); a day with no sample is left out (issue 1788)
    prices: "/api/public/flow/prices", // GET → settlement prices in chain order
    events: "/api/public/flow/events", // GET → canonical queue and fund logs
    transactions: "/api/public/flow/transactions", // GET ?action=&owner=&amount=&requestId= → unsigned calldata and terms
    request: "/api/public/flow/requests/:id", // GET → request status, pending and claimable
    requestHistory: "/api/public/flow/requests/:id/history", // GET → the request's own events
    owner: "/api/public/flow/owners/:address", // GET → the owner's request-creation events
    ownerClaims: "/api/public/flow/owners/:address/claims", // GET → owner-level claim, credit and wind-down events
    ownerPosition: "/api/public/flow/owners/:address/position", // GET → claimable, credit and held shares
  },

  // The pipeline worker's only way to the database (issue 1034, decision D75).
  // Every route requires the pipeline-worker store token: `pipeline_queue` for
  // the queue routes and `whoami`, `pipeline_ingest` for `read` and `ingest`.
  // All are POST. `:op` names one operation of backend/src/pipeline/ops.ts; the
  // worker sends values only, never a statement. Writes carry an
  // Idempotency-Key and their lease (jobId, workerId, attempt), at most 1,000
  // rows and 1 MiB.
  pipeline: {
    claim: "/api/pipeline/queue/claim",
    renew: "/api/pipeline/queue/renew",
    settle: "/api/pipeline/queue/settle",
    release: "/api/pipeline/queue/release",
    reap: "/api/pipeline/queue/reap",
    sweep: "/api/pipeline/queue/sweep",
    enqueue: "/api/pipeline/queue/enqueue",
    tick: "/api/pipeline/schedule/tick",
    whoami: "/api/pipeline/whoami",
    read: "/api/pipeline/read/:op",
    ingest: "/api/pipeline/ingest/:op",
  },

  // Issue 1371 (docs/technical/referrals-spec.md §6): the public referral-code
  // lookup. Unauthenticated, GET only, one code per request: an active code
  // answers 200 ReferralCodeCheck, every other code the identical 404. No list,
  // prefix or wildcard route exists. Cacheable 60 s, 100 requests/min per ip.
  referrals: {
    code: "/api/referrals/codes/:code", // GET → ReferralCodeCheck
  },

  // Analytics-provider ingestion boundary (issue #106). Every route requires an
  // analytics-provider store token (D52); updater processes call
  // these instead of writing SQL. Mutations validate the whole payload before
  // opening a transaction and are idempotent on their natural keys. There is NO
  // generic SQL-over-HTTP endpoint.
  analytics: {
    readiness: "/api/analytics/readiness", // GET — authenticate producer credential; no data read or mutation
    rawHistory: "/api/analytics/raw-history", // GET → persisted floor; POST — batch upsert on (date, indicator)
    sourceAcquisitions: "/api/analytics/source-acquisitions", // POST — immutable provider fetch/value evidence
    rawHistorySeed: "/api/analytics/raw-history/seed", // POST — cold-DB gap-fill (existing rows win; EDGAR seed ingestion)
    // RETIRED (issue #978): regimeSnapshots ("/api/analytics/regime-snapshots")
    // and researchSignals ("/api/analytics/research-signals"). Both wrote the
    // current views with no run, no immutable artifact and no report snapshot.
    // runPackage below is the sole HTTP publisher of either projection.
    // GET ?since=YYYY-MM-DD — which (signal_key, date) pairs exist on/after
    // `since` (issue #614 AC4). No payload content, just presence — the
    // producer's own read side for catch-up: it has no DATABASE_URL, so this
    // is the only way it can tell which recent days it needs to re-run.
    researchSignalDates: "/api/analytics/research-signals/dates",
    // GET ?since=YYYY-MM-DD — which raw_indicator_history interior gap dates
    // exist on/after `since` (issue #646, closing #614 AC4's Class A bullet).
    // The read side of the producer's INDICATOR catch-up: same shape as
    // researchSignalDates above, one series (Class A) instead of two signal
    // keys, driven by the shared gap detector (ops/gap-detector.ts) instead
    // of a bespoke presence query.
    rawHistoryGaps: "/api/analytics/raw-history/gaps",
    // POST — retired control-plane path; authenticated callers receive 409 and
    // no consumer schedule/job mutation. Retained so old clients fail closed.
    researchEligibility: "/api/analytics/research-eligibility",
    // POST — submit one run's structured telemetry (stages/warnings/artifacts/
    // outcome; issue #151). Non-fatal to callers: a failed submission never
    // blocks the canonical analytics writes above.
    telemetry: "/api/analytics/telemetry",
    // Issue #977: the immutable analytics run/vintage ledger — the next
    // layer above sourceAcquisitions above. Distinct from the mutable
    // diagnostics-only `admin.runs` GET below (a different, pre-existing
    // table). MANDATORY to the caller, never best-effort like telemetry.
    //
    //   POST runs            — begin one immutable run header (idempotent on
    //                           body.run.runKey)
    //   POST runEvents        — append one ordered lifecycle event
    //   POST vintages         — freeze one data vintage for (runId, toolId)
    //                           (idempotent; a differing resubmission for the
    //                           same pair is rejected, 409). Optional
    //                           vintage.regimeVersionIds (issue 1534): the
    //                           exact committed-inputs versionIds the run
    //                           computed from, frozen as its regime-key
    //                           members; absent, every key is selected by
    //                           the knowledge-time cutoff
    //   GET  vintage?runId=&toolId=   — read back the exact frozen manifest
    runs: "/api/analytics/runs",
    runEvents: "/api/analytics/runs/events",
    vintages: "/api/analytics/vintages",
    vintage: "/api/analytics/vintages/lookup",
    // GET ?asof=YYYY-MM-DD — AN-16: the database clock and, at it, the ledger
    // heads of every storage key the regime reads, dated on or before asof.
    // The run computes from these, records the same cutoff on its vintage and
    // sends their versionIds as POST vintages' regimeVersionIds.
    // Issue 1753: &methodology=<version> reads the storage keys of that
    // methodology version. Absent, the main-line regime keys, as before; v5
    // adds the five collected keys its derived indicators read.
    committedInputs: "/api/analytics/committed-inputs",
    // GET ?methodology=<version>&before=YYYY-MM-DD — issue 1753: the kept days
    // of a methodology published beside the main line (v5), dated before
    // `before`: each published day's date and three panel indices, and the ids
    // of the frozen artifacts they came from. A run of that methodology reads
    // them, computes only its own day, and names the artifacts in its report.
    // 400 for a version that is not published beside the main line.
    keptRegimeDays: "/api/analytics/kept-regime-days",
    // Issue #978: freeze analytics outputs and report snapshots — the next
    // layer above the run header. One terminal package per runId (idempotent,
    // same shape as beginRun): a SUCCEEDED package's complete regime-snapshot
    // and research-signal outputs plus its exact report bytes are frozen and,
    // in the SAME transaction, dual-written into the existing current-view
    // tables; a FAILED package freezes its complete warning/log/exception
    // artifacts and touches no current-view row.
    //
    //   POST runPackage         — submit one terminal run package
    //   GET  reportSnapshot?id= — byte-exact report retrieval by immutable id
    runPackage: "/api/analytics/run-packages",
    reportSnapshot: "/api/analytics/reports",
    // Issue #979 fix: the API-owned trigger for the dual-write parity sweep.
    // runParitySweep() (analytics/cutover/parity.ts) touches Postgres directly
    // (the rm_app-credentialed pool, db/client.ts) and MUST only ever run
    // inside the API process — worker/** must never import db/client.ts, even
    // transitively. The worker's `analytics.parity_sweep` handler calls this
    // route over authenticated HTTP (same analyticsApiClient()-shaped pattern
    // as every other worker→API write) instead of importing the checker
    // module directly.
    //
    //   POST paritySweep — run every parity domain's check once and record
    //                      each as a fresh analytics_parity_observations row
    paritySweep: "/api/analytics/parity-sweep",
  },

  admin: {
    auth: "/api/admin/auth", // POST — verify the admin password → { ok: true }
    // WebAuthn ceremonies (issue #587). Registration remains behind the
    // existing admin gate; authentication yields a short-lived admin session.
    webauthnRegisterOptions: "/api/admin/webauthn/register/options", // GET
    webauthnRegisterVerify: "/api/admin/webauthn/register/verify", // POST
    webauthnAuthOptions: "/api/admin/webauthn/auth/options", // GET
    webauthnAuthVerify: "/api/admin/webauthn/auth/verify", // POST
    isClaimed: "/api/admin/is-claimed", // GET — check if admin credential is claimed
    claim: "/api/admin/claim", // POST — claim the admin credential
    passwordChange: "/api/admin/password-change", // POST — change admin password
    passwordRecover: "/api/admin/password-recover", // POST — use recovery code to set new password
    // GET — health cards + alert feed (queue counts, last success/failure by
    // kind, stale research signals, next enabled schedules). See
    // docs/architecture.md US-A2. Route shape fixed here so the #157
    // frontend and the #155 backend converge on the same path on rebase.
    overview: "/api/admin/overview",
    // GET — one gap report per registered series (issue #614 AC3): interior
    // gaps and a stale head, reported separately, for every persisted time
    // series the pipeline writes on a schedule.
    gaps: "/api/admin/gaps",
    jobs: "/api/admin/jobs", // GET ?limit=&cursor=&kind=&status=&scopeType=&scopeId=&createdFrom=&createdTo= — task-queue jobs + schedules + status summary
    job: "/api/admin/jobs/:id", // GET — one job + its recent runs (the logs)
    jobRetry: "/api/admin/jobs/:id/retry", // POST — clone a dead job into a new pending job (US-Q1)
    runs: "/api/admin/runs", // GET ?kind=&status=&limit=&cursor= — recent job_runs feed (the logs)
    schedule: "/api/admin/schedules/:id", // PATCH — legacy analytics rows fail closed; non-analytics rows are not accepted
    maintenanceSchedule: "/api/admin/maintenance", // POST { startsAt, expectedEnd, message?, reason } — schedule a maintenance window (issue 1220)
    maintenanceStart: "/api/admin/maintenance/:id/start", // POST { reason, expectedEnd? } — scheduled → active
    maintenanceEnd: "/api/admin/maintenance/:id/end", // POST { reason } — active → ended
    maintenanceCancel: "/api/admin/maintenance/:id/cancel", // POST { reason } — scheduled → cancelled
    audit: "/api/admin/audit", // GET ?actor=&action=&targetType=&targetId=&from=&to=&limit=&cursor= — redacted, filtered audit_log feed (issue #155)
    // Research pipeline telemetry admin surface (issue #151, consumed by the
    // #157 operator UI per docs/architecture.md US-R1..US-R4).
    // X-Admin-Token. Shape fixed by the #151 backend; frontend converges here.
    researchRuns: "/api/admin/research/runs", // GET ?kind=&status=&limit= — run list
    researchRun: "/api/admin/research/runs/:id", // GET — run detail: stage timeline, warnings, artifacts, freshness
    researchRawSeries: "/api/admin/research/raw-series/:indicator", // GET ?from=&to=&limit= — allowlisted raw_indicator_history read
    researchSignal: "/api/admin/research/signals/:key", // GET ?from=&to=&limit= — allowlisted research_signals read
    researchRerun: "/api/admin/research/rerun", // POST — retired; 409 because the independent producer owns execution
    // Issue 1371 (docs/technical/referrals-spec.md §4): the referral correction
    // log, read-only. Corrections are recorded by a reviewed config change, never
    // by an admin-route write (D66); the panel verifies and shows them.
    referralCorrections: "/api/admin/referrals/corrections", // GET → AdminReferralCorrectionsResponse
  },

  // Swarm operations surface (issue #159 UI over issue #152/PR #169's
  // already-shipped backend; docs/architecture.md §6.3 and §7.1). This
  // is the SAME table `swarm.admin.*` above (backend/src/api/routes/
  // swarm-admin.ts) — there is deliberately no second `admin.swarm.*`
  // route table for this feature, so the frontend and backend can never drift
  // onto two different URL prefixes again (see PR #172 review). Consumers:
  // frontend/public/assets/js/app/alpine/views/admin/swarm-*.js.
};
