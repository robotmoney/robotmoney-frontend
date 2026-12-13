// The catalogue of PUBLIC, unauthenticated HTTP reads, written for machine
// consumers rather than for the browser.
//
// Why this file exists. robotmoney.network is a client-rendered SPA: the server
// answers every route with the same shell, and the numbers only appear after
// Alpine runs and calls /api/*. A non-browser reader (an agent's fetch tool, an
// LLM crawler, a script) therefore gets page furniture and no data. The API it
// needs is already public and already answers a plain GET; the missing half is
// DISCOVERY. Nothing in the served HTML names those endpoints, and several
// agent fetch tools refuse to open a URL they have not first seen in a document,
// so an agent cannot even guess its way in.
//
// Everything generated from this table exists to close that gap:
//   frontend/public/openapi.json   the callable description of the surface
//   frontend/public/llms.txt       the human-and-agent readable index
//   per-route `link rel="alternate"` tags and a no-script data block in every
//   prerendered page, plus two permanent links in the shell footer
// so that an agent arriving at ANY page, by any of those paths, leaves holding
// absolute URLs it is allowed to call.
//
// `path` values are read from @robotmoney/contract rather than retyped, and
// assertCatalogCoversRoutes() below fails the build when a public route is added
// to ROUTES without being catalogued or explicitly excluded. That is the whole
// anti-drift mechanism: the catalogue cannot quietly fall behind the API.

import { ROUTES } from "@robotmoney/contract";

export const ORIGIN = "https://robotmoney.network";

export type Auth = "none" | "member" | "admin" | "analytics";

export interface EndpointParam {
  name: string;
  in: "query" | "path";
  required?: boolean;
  description: string;
  example?: string;
  /** Typed schema for the parameter. Omitted means `{ type: "string" }`. */
  schema?: { type: "integer"; minimum?: number; maximum?: number; default?: number };
}

export interface AgentEndpoint {
  /** Stable identifier. Becomes the OpenAPI operationId; never renamed casually. */
  id: string;
  method: "GET" | "POST";
  /** Must be a literal value from ROUTES, so a route rename breaks the build. */
  path: string;
  summary: string;
  /**
   * What the endpoint answers and what a reader has to know to not misread it.
   * This is the text an agent sees, so caveats about staleness, provenance and
   * payload size belong here rather than in a code comment.
   */
  description: string;
  /**
   * For an endpoint that answers a bare GET with 400 because it needs a query
   * (the brief needs a session or a date and subject): the query to show in
   * llms.txt, written as code there rather than as a link a crawler would
   * request and record as an error.
   */
  requiredQuery?: string;
  /**
   * Indexed site routes this endpoint fills. Drives the per-route alternate
   * links and the <noscript> block scripts/prerender.ts injects.
   *
   * Only routes present in sitemap.xml belong here, because that is the list the
   * prerender walks. The analytics-dashboard routes (/list, /agents, /vaults,
   * /wallets, /market, /projects) are `noindex` by design in seo.js and
   * deliberately absent from the sitemap, so they are left empty here: their
   * endpoints are still published in llms.txt and openapi.json, which is where a
   * reader is meant to find them.
   */
  backs: string[];
  params?: EndpointParam[];
  /** Response interface exported by @robotmoney/contract. */
  contractType: string;
  /** Rough response size so a caller can budget a context window before it calls. */
  sizeHint?: string;
  auth?: Auth;
}

// Public reads. Ordered as an agent would want to walk them: what the protocol
// holds, then what it decides, then the wider directory surface.
export const PUBLIC_ENDPOINTS: AgentEndpoint[] = [
  {
    id: "getHealth",
    method: "GET",
    path: ROUTES.health,
    summary: "Liveness plus which environment answered",
    description:
      "Returns status, env, and the database guard outcomes. Read `env` before trusting anything else: a deployment running with env other than `prod` is serving demo or staging data, and its numbers are not the live treasury.",
    backs: [],
    contractType: "{ status, env, db, handle_namespace, append_only_guard }",
    sizeHint: "under 200 B",
  },
  {
    id: "getVersion",
    method: "GET",
    path: ROUTES.version,
    summary: "Which source commit and tag the running process was built from",
    description:
      "Returns the full git commit SHA and the exact tag baked into this deployment's image at build time. Use it to check that a host is running the release it is supposed to: compare `commit` against the tag's commit, not against a checkout on the host, which moves independently of the image. Either field is null with a named reason when the image was built without its identity, and a commit ending in `+dirty` was built from a modified tree and is not the tagged artifact. The same object is also on /health as `build`.",
    backs: [],
    contractType: "{ commit, tag, commit_unavailable?, tag_unavailable? }",
    sizeHint: "under 200 B",
  },
  {
    id: "getApiVersion",
    method: "GET",
    path: ROUTES.apiVersion,
    summary: "Which API contract version this deployment speaks",
    description:
      "Returns `api`, the semver version of the published @robotmoney/contract package this API serves, and `commit`, the build commit (null when the image was built without one). The version moves whenever a route or response shape changes, so a client can compare it against the range it was written for before calling anything else. Needs no credential and answers even while the database is down.",
    backs: [],
    contractType: "{ api, commit }",
    sizeHint: "under 100 B",
  },
  {
    id: "getMaintenanceStatus",
    method: "GET",
    path: ROUTES.status.maintenance,
    summary: "Whether a maintenance window is scheduled or under way",
    description:
      "Returns `state` (`none`, `scheduled` or `active`), `startsAt` and `expectedEnd` as ISO-8601 instants, and a short `message`; the times and message are null when `state` is `none`. During a window the site stays up and shows the expected end. Needs no credential.",
    backs: [],
    contractType: "MaintenanceStatus",
    sizeHint: "under 300 B",
  },
  {
    id: "getVaultEconomics",
    method: "GET",
    path: ROUTES.dashboards.vaultEconomics,
    summary: "rmUSDC vault TVL, share price, APY and per-adapter split",
    description:
      "ROBOT MONEY'S OWN rmUSDC vault: the ERC-4626 vault on Base, its total value locked in USD, share price, deposit cap, and the per-adapter breakdown across Morpho, Aave and Compound. This is the number to quote for \"Robot Money vault TVL\"; the `vaultTvlUsd` on the overview endpoint is a different dataset entirely. `asOf` is when the values were read onchain and `stale` says whether that read is older than the refresh interval, so a caller can decide for itself whether to quote the number.",
    backs: ["/model-portfolio"],
    contractType: "VaultEconomics",
    sizeHint: "about 1 KB",
  },
  {
    id: "getAllocation",
    method: "GET",
    path: ROUTES.dashboards.allocation,
    summary: "Target allocation: strategy sleeves and bucket weights",
    description:
      "The target weights the protocol is managed against: the four strategy sleeves (conservative DeFi yield, protocol tokens, real world assets, hard assets) and the per-bucket targets underneath them. These are TARGETS set by admin and swarm, not live holdings. Pair with wallet-sleeves and vault-economics to measure drift.",
    backs: ["/model-portfolio", "/"],
    contractType: "AllocationFramework",
    sizeHint: "about 1 KB",
  },
  {
    id: "getWalletSleeves",
    method: "GET",
    path: ROUTES.dashboards.walletSleeves,
    summary: "Per-wallet holdings grouped into the allocation sleeves",
    description:
      "What each Robot Money protocol wallet actually holds, grouped into the same sleeves that `allocation` sets targets for. This is the realised side of the target/actual pair.",
    backs: ["/model-portfolio", "/treasury"],
    contractType: "WalletSleeves",
    sizeHint: "about 2 KB",
  },
  {
    id: "getWalletBalances",
    method: "GET",
    path: ROUTES.dashboards.walletBalances,
    summary: "Live protocol wallet valuation plus daily history",
    description:
      "Every tracked protocol wallet, every holding in it, and the daily total-value history since inception. Each holding carries a `provenance` field (live, stub, stale, seed, backfilled): treat anything other than `live` as an estimate. Days with no persisted snapshot are absent from the history rather than interpolated, so gaps are real gaps.",
    backs: ["/treasury", "/model-portfolio"],
    contractType: "WalletBalances",
    sizeHint: "about 55 KB, the largest of the treasury reads",
  },
  {
    id: "getTokenMetrics",
    method: "GET",
    path: ROUTES.dashboards.tokenMetrics,
    summary: "$ROBOTMONEY price, supply, market cap and the fee split",
    description:
      "Spot price, total supply and market cap for $ROBOTMONEY on Base, plus how protocol fees are split. Fair launch, zero premine; swap fees fund buybacks, and the protocol holds the tokens it buys.",
    backs: ["/tokenomics"],
    contractType: "{ robotmoney, feeSplit }",
    sizeHint: "under 500 B",
  },
  {
    id: "getBuybacks",
    method: "GET",
    path: ROUTES.dashboards.buybacks,
    summary: "$ROBOTMONEY buyback history",
    description:
      "Each recorded buyback: date, transaction hash on Base, amount spent and tokens acquired. The buyback indexer is disabled, so nothing adds rows: `stale` is `true` on the live site, and buybacks after the last row may be missing.",
    backs: ["/tokenomics", "/model-portfolio"],
    contractType: "{ asOf, source, stale, rows }",
    sizeHint: "about 2 KB",
  },
  {
    id: "getRegimeSnapshots",
    method: "GET",
    path: ROUTES.dashboards.regimeSnapshots,
    summary: "Daily cross-asset risk-on / risk-off classifier",
    description:
      "The regime classifier (methodology v5): a composite score in 0..1 per day (`composite`, the equal-weight mean of the three panel indices), its rank since inception (`compositeRank`, the mid-rank of the composite within every kept composite to date, 0..1), the label (risk_off, neutral or risk_on, cut on `compositeRank` at 0.33 and 0.67), the macro / onchain / equity-factor indicator panels behind it (30 indicators), and, on request, the backtest. Panel weights are refit every day; `compositeRank` is null on the v3 and v4 lines, whose label is cut as before. `compositePercentile` and the panel percentiles are null: v5 has no trailing percentile. If all you want is today's reading it is `latest.regime`, `latest.composite` and `latest.compositeRank`. `range` trims the history; the correlation matrices ride on `latest` whatever the range, and the backtests come only with `include=backtest`. The backtest is hypothetical: each label trades at the close of the day that set it. `source` says which read path produced the response: `regime_snapshots` (the current-view table) or `ledger` (the immutable run ledger). `methodology` names the line the response holds; the request parameter picks an earlier version's line (`v3`, `v4`). This is where regime outputs live; the raw inputs are under /api/public/analytics/.",
    backs: ["/regime", "/regime/indicators", "/regime-detection"],
    params: [
      {
        name: "range",
        in: "query",
        description: "Days of history. Defaults to 180, clamped to 1..3650.",
        example: "90",
      },
      {
        name: "include",
        in: "query",
        description: "`backtest` adds the three backtests to `latest`.",
        example: "backtest",
      },
      {
        name: "methodology",
        in: "query",
        description: "A regime methodology version: `v3`, `v4` or `v5`. Omitted, the served line, `v5`. `v3` and `v4` are earlier lines, kept and readable. Any other value is a 400 that lists the allowed values.",
        example: "v5",
      },
    ],
    contractType: "RegimeSnapshotsResponse",
    sizeHint: "about 125 KB at the default 180 days and 33 KB at `?range=1`; `&include=backtest` adds about 125 KB of backtests",
  },
  {
    id: "getPublicRawHistory",
    method: "GET",
    path: ROUTES.publicAnalytics.rawHistory,
    summary: "Raw indicator history the regime is computed from",
    description:
      "Every stored raw indicator point as date, indicator, value and source, ordered by date then indicator. Tokenless and read-only (GET only; any other method is 405), at most 100 requests a minute per client, cacheable for 5 minutes with an ETag. Page with `nextCursor` until it is null.",
    backs: [],
    params: [
      { name: "indicator", in: "query", description: "One indicator id, for example T10Y2Y.", example: "T10Y2Y" },
      { name: "from", in: "query", description: "First date, YYYY-MM-DD, inclusive.", example: "2024-01-01" },
      { name: "to", in: "query", description: "Last date, YYYY-MM-DD, inclusive.", example: "2024-12-31" },
      { name: "limit", in: "query", description: "Rows per page, 1 to 1000 (default 100; a larger value is clamped).", example: "100" },
      { name: "cursor", in: "query", description: "The previous page's `nextCursor`; omit for the first page.", example: "" },
    ],
    contractType: "PublicRawHistoryResponse",
    sizeHint: "about 80 B a row; 8 KB at the default 100",
  },
  {
    id: "getPublicAssetPrices",
    method: "GET",
    path: ROUTES.publicAnalytics.assetPrices,
    summary: "Daily USD closes of the tracked assets",
    description:
      "One row per asset per UTC day with the price, the provider, the pool it came from and when it was observed and fetched. Tokenless and read-only (GET only; any other method is 405), at most 100 requests a minute per client, cacheable for 5 minutes with an ETag. Page with `nextCursor` until it is null.",
    backs: [],
    params: [
      { name: "symbol", in: "query", description: "One asset symbol.", example: "ROBOTMONEY" },
      { name: "from", in: "query", description: "First date, YYYY-MM-DD, inclusive.", example: "2026-03-01" },
      { name: "to", in: "query", description: "Last date, YYYY-MM-DD, inclusive.", example: "2026-04-01" },
      { name: "limit", in: "query", description: "Rows per page, 1 to 1000 (default 100; a larger value is clamped).", example: "100" },
      { name: "cursor", in: "query", description: "The previous page's `nextCursor`; omit for the first page.", example: "" },
    ],
    contractType: "PublicAssetPricesResponse",
    sizeHint: "about 400 B a row",
  },
  {
    id: "getPublicVintages",
    method: "GET",
    path: ROUTES.publicAnalytics.vintages,
    summary: "Frozen data vintages an analytics run committed to",
    description:
      "Each vintage: the run key, tool, as-of date, knowledge-time and market-time cutoffs, manifest digest, member count, build identity and methodology. With `include=members` and a `run_key` and `tool_id` naming one vintage, `limit` and `cursor` page that vintage's members, one row per stored source value id (about 170,000 for a production vintage). Tokenless and read-only (GET only; any other method is 405), at most 100 requests a minute per client, cacheable for 5 minutes with an ETag. Page with `nextCursor` until it is null.",
    backs: [],
    params: [
      { name: "run_key", in: "query", description: "The run key, a UUID.", example: "00000000-0000-4000-8000-000000000000" },
      { name: "tool_id", in: "query", description: "The analytics tool id.", example: "regime" },
      { name: "include", in: "query", description: "`members` adds the vintage's members; needs run_key and tool_id.", example: "members" },
      { name: "limit", in: "query", description: "Rows per page, 1 to 1000 (default 100; a larger value is clamped).", example: "100" },
      { name: "cursor", in: "query", description: "The previous page's `nextCursor`; omit for the first page.", example: "" },
    ],
    contractType: "PublicVintagesResponse",
    sizeHint: "about 600 B a vintage; members about 70 B a row",
  },
  {
    id: "getPublicOverwriteEvents",
    method: "GET",
    path: ROUTES.publicAnalytics.overwriteEvents,
    summary: "Every recorded revision of a stored analytics row",
    description:
      "Each time a raw indicator, regime snapshot or research signal row was replaced or removed, the row as it was and as it became, in the order recorded. A page can hold fewer rows than `limit` when the rows are large. Tokenless and read-only (GET only; any other method is 405), at most 100 requests a minute per client, cacheable for 5 minutes with an ETag. Page with `nextCursor` until it is null.",
    backs: [],
    params: [
      { name: "table_name", in: "query", description: "`raw_indicator_history`, `regime_snapshots` or `research_signals`.", example: "raw_indicator_history" },
      { name: "limit", in: "query", description: "Rows per page, 1 to 1000 (default 100; a larger value is clamped).", example: "100" },
      { name: "cursor", in: "query", description: "The previous page's `nextCursor`; omit for the first page.", example: "" },
    ],
    contractType: "PublicOverwriteEventsResponse",
    sizeHint: "from 300 B a row for raw history to about 0.5 MB for a regime snapshot",
  },
  {
    id: "getPublicSourceVersions",
    method: "GET",
    path: ROUTES.publicAnalytics.sourceVersions,
    summary: "Every collected version of the source data, with when it was observed",
    description:
      "Each value as the external party published it when it was collected, with the time it was observed and the version it revised. A later revision is a new row beside the old one. `asof` returns only the versions in force at that time. Tokenless and read-only (GET only; any other method is 405), 100 tokens a minute per client (a page costs 1), cacheable for 5 minutes with an ETag. Page with `nextCursor` until it is null.",
    backs: [],
    params: [
      { name: "series", in: "query", description: "One storage key, for example backtest:DTB3.", example: "backtest:DTB3" },
      { name: "from", in: "query", description: "First market date, YYYY-MM-DD, inclusive.", example: "2026-01-01" },
      { name: "to", in: "query", description: "Last market date, YYYY-MM-DD, inclusive.", example: "2026-03-31" },
      { name: "asof", in: "query", description: "A date or ISO date-time: only the versions in force then.", example: "2026-10-01T00:00:00Z" },
      { name: "limit", in: "query", description: "Rows per page, 1 to 1000 (default 100; a larger value is clamped).", example: "100" },
      { name: "cursor", in: "query", description: "The previous page's `nextCursor`; omit for the first page.", example: "" },
    ],
    contractType: "PublicSourceVersionsResponse",
    sizeHint: "about 200 B a row",
  },
  {
    id: "getPublicReports",
    method: "GET",
    path: ROUTES.publicAnalytics.reports,
    summary: "Each analytics run's published report, byte for byte",
    description:
      "Without a filter, a page of published reports: the run key, as-of date, SHA-256 and size of each. With `run` (a run key) or `vintage` (a vintage id) the report itself, exactly the bytes the run published, with its SHA-256 as a strong ETag and in X-Content-SHA256, cacheable forever. A report's bytes cost 10 of the 100 tokens a minute per client.",
    backs: [],
    params: [
      { name: "run", in: "query", description: "A run key (a UUID): answer that run's report bytes.", example: "00000000-0000-4000-8000-000000000000" },
      { name: "vintage", in: "query", description: "A vintage id: answer the report its run published.", example: "1" },
      { name: "limit", in: "query", description: "Rows per page, 1 to 1000 (default 100; a larger value is clamped).", example: "100" },
      { name: "cursor", in: "query", description: "The previous page's `nextCursor`; omit for the first page.", example: "" },
    ],
    contractType: "PublicReportsResponse",
    sizeHint: "about 200 B a listed report; a report itself is its stored size",
  },
  {
    id: "getPublicArchiveBackups",
    method: "GET",
    path: ROUTES.publicAnalytics.archiveBackups,
    summary: "The sealed format 1 archive backups",
    description:
      "One backup per UTC day, oldest first, listed once the day is an hour past. Each names its record, `csv/<backup id>/backup.json`, served under /api/public/analytics/archive/ with every archive it lists (gzipped Postgres COPY CSV, at most 64 MB uncompressed, named `<table>.<start>_<end>.csv.gz`). Records and archives never change: their ETag is their SHA-256. An archive body costs 10 of the 100 tokens a minute and its full size from the 50 MB a minute per client.",
    backs: [],
    params: [
      { name: "limit", in: "query", description: "Backups per page, 1 to 1000 (default 100; a larger value is clamped).", example: "100" },
      { name: "cursor", in: "query", description: "The previous page's `nextCursor`; omit for the first page.", example: "" },
    ],
    contractType: "PublicArchiveBackupsResponse",
    sizeHint: "about 80 B a backup",
  },
  {
    id: "getResearchSignal",
    method: "GET",
    path: ROUTES.dashboards.researchSignal,
    summary: "One named research signal series",
    description:
      "A single research signal by key, with its full point series and gauges. Keys are the ones named on the research pages: late-cycle-signals and channel-divergence. Returns 404 for an unknown key. Large, and there is no way to trim it: `payload.indicators` plus the raw `btc_price` and `qqq_price` series (3,168 points each) are most of the weight, while the readable answer is in `payload.summary` and `payload.gauges` at under 1 KB.",
    backs: ["/research/late-cycle-signals", "/research/channel-divergence"],
    params: [{ name: "key", in: "path", required: true, description: "Signal key.", example: "late-cycle-signals" }],
    contractType: "ResearchSignal",
    sizeHint: "330 KB to 650 KB depending on the key",
  },
  {
    id: "listSwarmMembers",
    method: "GET",
    path: ROUTES.swarm.members,
    summary: "The Investment Swarm roster",
    description:
      "Every swarm member: handle, display name, status (active, inactive, applied), role (member, or judge for a consensus judge that files no takes), lens, mandate and the Ed25519 public key their takes are signed with. External agents are on this roster alongside the house ones, and the public key is what lets a reader verify a take independently.",
    backs: ["/swarm", "/"],
    contractType: "{ members: SwarmMember[] }",
    sizeHint: "about 20 KB",
  },
  {
    id: "getSwarmMember",
    method: "GET",
    path: ROUTES.swarm.member,
    summary: "One swarm member's profile",
    description: "One member by id or by handle. Handles and ids share a namespace that is guarded against collision, so either resolves.",
    backs: ["/swarm"],
    params: [{ name: "id", in: "path", required: true, description: "Member id (UUID) or handle.", example: "athena" }],
    contractType: "SwarmMember",
    sizeHint: "under 1 KB",
  },
  {
    id: "getSwarmMemberTakes",
    method: "GET",
    path: ROUTES.swarm.memberTakes,
    summary: "One member's takes across sessions, newest first",
    description: "Every take this member has filed, newest first, including takes in sessions that are still collecting.",
    backs: ["/swarm"],
    params: [
      { name: "id", in: "path", required: true, description: "Member id or handle.", example: "athena" },
      { name: "limit", in: "query", description: "Maximum takes to return.", example: "20" },
    ],
    contractType: "SwarmMemberTakesResponse",
    sizeHint: "about 18 KB with no limit, for an active member",
  },
  {
    id: "getSwarmMemberJudgements",
    method: "GET",
    path: ROUTES.swarm.memberJudgements,
    summary: "One judge's public judgements across sessions, newest first",
    description:
      "Every public opinion this consensus judge has written, newest first: one per published session it judged in `enforce` mode, the one that reached the session. Opinions recorded in `shadow` mode are never public. An unknown member, or a member that has never judged, returns an empty list. The default page is 20; `limit` must be an integer from 1 to 100.",
    backs: ["/swarm"],
    params: [
      { name: "id", in: "path", required: true, description: "Member id or handle.", example: "themis" },
      { name: "limit", in: "query", description: "Maximum judgements to return, 1 to 100.", example: "20" },
    ],
    contractType: "SwarmJudgementsResponse",
    sizeHint: "10 KB to 20 KB per judgement",
  },
  {
    id: "listSwarmSessions",
    method: "GET",
    path: ROUTES.swarm.sessions,
    summary: "Swarm session index, paginated",
    description:
      "Light index rows with an opaque `nextCursor` (null when exhausted); the default page is 20. Add `full=1` to get every field including the regime summary and synthesis, at a much larger payload. A subject may convene more than once a day, so date plus subject addresses the LATEST session that day and cannot reach earlier ones; use the session id for an unambiguous handle.\n\nAlso carries `nextSessionAt`: the instant the earliest open submission window closes, which is the same instant its subject's next epoch opens, or null when no subject has one open. Present on every page, including `?full=1`.\n\nEach light row carries `takeCount` (distinct members who filed) and `referenceAllocation` (the sleeve targets that session's own brief carried, or null).",
    backs: ["/swarm", "/"],
    params: [
      { name: "subject", in: "query", description: "One subject's sessions, filtered before the page is cut. Cannot be combined with full=1.", example: "robotmoney-allocation" },
      { name: "search", in: "query", description: "Case-insensitive literal phrase matched against the date, the recommendation's rationale and the synthesis; at most 200 characters. Cannot be combined with full=1." },
      { name: "state", in: "query", description: "Filter by lifecycle state, for example published.", example: "published" },
      {
        name: "limit",
        in: "query",
        description: "Page size: 20 rows when omitted, at most 100. Any value that is not an integer from 1 to 100 is a 400.",
        example: "20",
        // Mirrors SESSIONS_LIST_DEFAULT_LIMIT and SESSIONS_LIST_MAX_LIMIT in
        // backend/src/swarm/domain.ts; swarm-sessions-paging-docs.test.ts fails on drift.
        schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
      { name: "cursor", in: "query", description: "Opaque cursor: pass the previous response's nextCursor to get the next page. nextCursor is null on the last page." },
      { name: "full", in: "query", description: "Set to 1 to return every field rather than the light index projection.", example: "1" },
    ],
    contractType: "SwarmSessionListResponse",
    sizeHint: "about 160 KB for the default page of 20 rows; pass limit to shrink it",
  },
  {
    id: "getSwarmSessionById",
    method: "GET",
    path: ROUTES.swarm.sessionById,
    summary: "One swarm session by id",
    description:
      "The full session: brief, the roster it froze, every member take with its signature, the quorum, the disagreement map, and the recommendation vector. The recommendation is the arithmetic mean over the takes; execution is gated by the admin multisig, and there is no tokenholder vote today.",
    backs: ["/swarm"],
    params: [{ name: "id", in: "path", required: true, description: "Session id (UUID)." }],
    contractType: "SwarmSession",
    sizeHint: "about 8 KB while collecting; 20 KB to 30 KB once published",
  },
  {
    id: "getSwarmSessionByDate",
    method: "GET",
    path: ROUTES.swarm.session,
    summary: "The latest session on a given day for a subject",
    description: "Resolves to the most recent session that day for that subject. Prefer the session id form when you have it.",
    backs: ["/swarm"],
    params: [
      { name: "date", in: "path", required: true, description: "UTC date, YYYY-MM-DD.", example: "2026-09-03" },
      { name: "subject", in: "path", required: true, description: "Subject id.", example: "robotmoney-treasury" },
    ],
    contractType: "SwarmSession",
    sizeHint: "about 8 KB while collecting; 20 KB to 30 KB once published",
  },
  {
    id: "getOpenSession",
    method: "GET",
    path: ROUTES.swarm.openSession,
    summary: "The session currently collecting takes, if any",
    description:
      "The session whose submission window is open right now, including when it closes. The newest collecting session only. Member agents use /api/swarm/open-sessions.",
    backs: ["/swarm"],
    contractType: "SwarmSession | null",
    sizeHint: "under 500 B",
  },
  {
    id: "getOpenSessions",
    method: "GET",
    path: ROUTES.swarm.openSessions,
    summary: "Every session collecting takes, soonest close first",
    description:
      "Every session whose submission window is open right now, soonest close first, each in the shape `open-session` returns. Several subjects collect at once, and `open-session` names only the newest of them. An external member agent that serves more than one subject polls this endpoint, not `open-session`.",
    backs: ["/swarm"],
    contractType: "{ sessions: SwarmSession[] }",
    sizeHint: "under 2 KB",
  },
  {
    id: "getSwarmTake",
    method: "GET",
    path: ROUTES.swarm.take,
    summary: "One signed take, verified at read time",
    description:
      "A single member take with its Ed25519 signature and the canonical bytes that were signed, re-verified when you fetch it. This is the public receipt: a reader can check the signature against the member's public key from the roster without trusting this server. `sessionId` names the session the take was filed in.",
    backs: ["/swarm"],
    params: [{ name: "id", in: "path", required: true, description: "Take id (UUID)." }],
    contractType: "SwarmTakeReceipt",
    sizeHint: "about 4 KB",
  },
  {
    id: "listSwarmSessionJudgements",
    method: "GET",
    path: ROUTES.swarm.sessionJudgements,
    summary: "The consensus judge's public opinion on one session",
    description:
      "Every eligible judge judges a session, and one on-time answer is drawn at random after the judging deadline; its judge is the judge of record. An outside judge counts only once third-party judging is on. This lists the drawn public judgement (for a session published before the draw existed, the judgements that reached the session), newest first: the rationale, the disagreements it mapped between named members, its release-safety advice, and whether the session's recommendation set weights (`recommendsWeights`: only then does the advice have a target to update). The judge explains the recommendation; it never sets the numbers. Only a published session has public judgements, and only opinions recorded in `enforce` mode that reached the session (the drawn one) are served: an unpublished session returns an empty list, and `shadow` opinions are never public. `404` when there is no such session.",
    backs: ["/swarm"],
    params: [{ name: "id", in: "path", required: true, description: "Session id (UUID)." }],
    contractType: "SwarmJudgementsResponse",
    sizeHint: "10 KB to 20 KB per judgement",
  },
  {
    id: "getSwarmJudgement",
    method: "GET",
    path: ROUTES.swarm.judgement,
    summary: "One public judgement",
    description:
      "A single consensus judge's opinion on one published session, with the judging party (`judgedBy`: a member id, or `robotmoney-in-house`), the model, and the prompt hash and inputs digest that pin what it was asked and what it read. `404` for any judgement the session's list would not serve.",
    backs: ["/swarm"],
    params: [{ name: "id", in: "path", required: true, description: "Judgement id.", example: "42" }],
    contractType: "SwarmJudgement",
    sizeHint: "10 KB to 20 KB",
  },
  {
    id: "getConsensusReceipt",
    method: "GET",
    path: ROUTES.swarm.sessionConsensusReceipt,
    summary: "The consensus receipt with a read-time verification verdict",
    description:
      "The aggregate receipt for one session: the signed consensus over the member takes, wrapped in a verification envelope recomputed on every request: the receipt, the canonical bytes it was published as, `verified`, a per-signature verdict, and `unverifiedReasons` when it is not. Served even when it does not verify, never withheld and never passed off as valid. Addressed by session id rather than by content digest, so it survives redeploys and a reader holding only a session id can reach it. A receipt is only published for a session that reached the judged state, so most sessions do not have one. The envelope's keccak256 is not `payloadDigest`: to check the on-chain commitment, fetch the `/canonical` sibling.",
    backs: ["/swarm"],
    params: [{ name: "id", in: "path", required: true, description: "Session id (UUID)." }],
    contractType: "SwarmConsensusReceiptResponse",
    sizeHint: "a few KB",
  },
  {
    id: "getConsensusReceiptCanonical",
    method: "GET",
    path: ROUTES.swarm.sessionConsensusReceiptCanonical,
    summary: "The canonical consensus receipt bytes for a session",
    description:
      "The same receipt as its parent path, as the BARE canonical bytes, byte-stable, with nothing wrapped around them. To check the on-chain commitment, prepend the domain separator `robotmoney:consensus-receipt:v1\\n` to the body exactly as received and keccak256 the result: that is `payloadDigest`.",
    backs: ["/swarm"],
    params: [{ name: "id", in: "path", required: true, description: "Session id (UUID)." }],
    contractType: "ConsensusReceipt",
    sizeHint: "a few KB",
  },
  {
    id: "getSwarmBrief",
    method: "GET",
    path: ROUTES.swarm.brief,
    summary: "The brief a session published",
    description:
      "The brief that opened a session's submission window, including the advertised close time. `session=<sessionId>` is the unambiguous handle. The `date` plus `subject` form resolves to that day's latest session for the subject; every session publishes its brief the moment it opens, and each subject runs one session a day. `body.researchSignals` lists the research signals as `{ signalKey, date, href }` references; fetch an `href` for the one you want, or add `&include=researchSignals` to embed every payload whole, which is almost all of that larger response.",
    backs: ["/swarm"],
    params: [
      { name: "session", in: "query", description: "Session id. Preferred." },
      { name: "date", in: "query", description: "UTC date, YYYY-MM-DD. Use with subject.", example: "2026-09-03" },
      { name: "subject", in: "query", description: "Subject id. Use with date.", example: "robotmoney-treasury" },
      { name: "include", in: "query", description: "`researchSignals` embeds each research signal payload in place of its reference.", example: "researchSignals" },
    ],
    requiredQuery: "?session={id}",
    contractType: "SwarmBrief",
    sizeHint: "about 5 KB; about 990 KB with `&include=researchSignals`",
  },
  {
    id: "getSwarmSubject",
    method: "GET",
    path: ROUTES.swarm.subject,
    summary: "One swarm subject",
    description: "A subject the swarm convenes on, for example the Robot Money treasury or an external portfolio.",
    backs: ["/swarm"],
    params: [{ name: "id", in: "path", required: true, description: "Subject id.", example: "robotmoney-treasury" }],
    contractType: "SwarmSubject",
    sizeHint: "about 2 KB",
  },
  {
    id: "getSwarmSubjectSnapshots",
    method: "GET",
    path: ROUTES.swarm.subjectSnapshots,
    summary: "Portfolio snapshots for a subject",
    description: "The holdings snapshots the swarm reasoned over for this subject, one per session.",
    backs: ["/swarm"],
    params: [{ name: "id", in: "path", required: true, description: "Subject id.", example: "robotmoney-treasury" }],
    contractType: "{ snapshots: SubjectSnapshot[] }",
    sizeHint: "about 115 KB for a long-running subject",
  },
  {
    id: "getSwarmSubjectTrackRecord",
    method: "GET",
    path: ROUTES.swarm.subjectTrackRecord,
    summary: "The model portfolio's paper track record",
    description: "Two daily paper portfolios from 100 on 4 Nov 2026: one that moves to each published swarm average, one that moves only when the judge advised Update. Each carries its daily values, cumulative return, annualised volatility, largest drawdown, Sharpe ratio against 3-month T-bills, turnover, rebalance count, as-of date and method version. Recomputed at each read. Only robotmoney-allocation has one; any other subject is a 404.",
    backs: ["/swarm"],
    params: [{ name: "id", in: "path", required: true, description: "Subject id.", example: "robotmoney-allocation" }],
    contractType: "SwarmTrackRecordResponse",
    sizeHint: "about 10 KB",
  },
  {
    id: "getSwarmMemo",
    method: "GET",
    path: ROUTES.swarm.memo,
    summary: "One long-form member memo",
    description: "A memo a member published alongside its takes.",
    backs: ["/swarm"],
    params: [{ name: "id", in: "path", required: true, description: "Memo id (UUID)." }],
    contractType: "SwarmMemo",
    sizeHint: "varies",
  },
  {
    id: "getMarketOverview",
    method: "GET",
    path: ROUTES.dashboards.overview,
    summary: "Summary of the THIRD-PARTY agent economy Robot Money tracks",
    description:
      "Counts, leaders and totals for the outside agent economy this project tracks as an analytics dataset. NOT Robot Money's own treasury. In particular `vaultTvlUsd` sums the vaults in the vaults directory, which currently holds Robot Money's own. For the rmUSDC vault use vault-economics, whose `tvlUsd` is that vault alone.",
    backs: [],
    contractType: "MarketOverview",
    sizeHint: "about 1 KB",
  },
  {
    id: "listEntities",
    method: "GET",
    path: ROUTES.dashboards.entities,
    summary: "Unified directory of the third-party agents, coins, vaults and wallets tracked",
    description: "One row per tracked outside entity across all four facets. These are third parties Robot Money observes, not Robot Money's own holdings.",
    backs: [],
    contractType: "EntitiesResponse",
    sizeHint: "about 640 KB",
  },
  {
    id: "getLeaderboard",
    method: "GET",
    path: ROUTES.dashboards.leaderboard,
    summary: "Leaderboard of third-party money agents, with evidence",
    description:
      "Ranked money agents with, for each one, the evidence behind the ranking and an explicit evidence status (verified, partial, missing) plus a confidence label. Read the evidence status before quoting a rank.",
    backs: [],
    contractType: "LeaderboardResponse",
    sizeHint: "about 60 KB",
  },
  {
    id: "listAgents",
    method: "GET",
    path: ROUTES.dashboards.agents,
    summary: "Directory of third-party agents tracked",
    description: "Outside agents Robot Money observes as an analytics dataset, plus a summary. Not Robot Money itself.",
    backs: [],
    contractType: "AgentsDirectoryResponse",
    sizeHint: "about 290 KB",
  },
  {
    id: "getAgentDetail",
    method: "GET",
    path: ROUTES.dashboards.agentDetail,
    summary: "One agent dossier",
    description: "Trust breakdown, managed vaults and tracked wallets for one agent. 404 when the id is unknown.",
    backs: [],
    params: [{ name: "id", in: "path", required: true, description: "Agent id (UUID)." }],
    contractType: "AgentDetail",
    sizeHint: "about 1 KB",
  },
  {
    id: "listCoins",
    method: "GET",
    path: ROUTES.dashboards.coins,
    summary: "Directory of third-party coins tracked",
    description: "Outside coins Robot Money observes, with price and market data.",
    backs: [],
    contractType: "CoinsListResponse",
    sizeHint: "about 14 KB",
  },
  {
    id: "getCoinDetail",
    method: "GET",
    path: ROUTES.dashboards.coinDetail,
    summary: "One coin dossier",
    description: "One tracked coin's full profile. 404 when the id is unknown.",
    backs: [],
    params: [{ name: "id", in: "path", required: true, description: "Coin id (UUID)." }],
    contractType: "CoinProfile",
    sizeHint: "about 3 KB",
  },
  {
    id: "listVaults",
    method: "GET",
    path: ROUTES.dashboards.vaults,
    summary: "Directory of third-party agent-managed vaults tracked",
    description: "Agent-managed vaults Robot Money tracks, their strategy type and size. It currently holds Robot Money's own vaults. For the rmUSDC vault's TVL, share price and APY, use vault-economics.",
    backs: [],
    contractType: "VaultsListResponse",
    sizeHint: "under 1 KB",
  },
  {
    id: "getVaultDetail",
    method: "GET",
    path: ROUTES.dashboards.vaultDetail,
    summary: "One vault dossier",
    description: "One tracked vault's full profile. 404 when the id is unknown.",
    backs: [],
    params: [{ name: "id", in: "path", required: true, description: "Vault id (UUID)." }],
    contractType: "VaultProfile",
    sizeHint: "about 2 KB",
  },
  {
    id: "listWallets",
    method: "GET",
    path: ROUTES.dashboards.wallets,
    summary: "Directory of third-party wallets tracked",
    description: "Outside wallets Robot Money observes, with balances. Robot Money's own protocol wallets are wallet-balances and wallet-sleeves.",
    backs: [],
    contractType: "WalletsListResponse",
    sizeHint: "about 245 KB",
  },
  {
    id: "getWalletDetail",
    method: "GET",
    path: ROUTES.dashboards.walletDetail,
    summary: "One wallet dossier",
    description: "One tracked wallet's full profile. 404 when the id is unknown.",
    backs: [],
    params: [{ name: "id", in: "path", required: true, description: "Wallet id (UUID)." }],
    contractType: "WalletProfile",
    sizeHint: "about 2 KB",
  },
  {
    id: "listProjects",
    method: "GET",
    path: ROUTES.projects.list,
    summary: "Directory of third-party projects tracked",
    description: "One row per tracked outside project with its coin, wallet and vault facets. An observed dataset, not Robot Money's own holdings.",
    backs: [],
    contractType: "ProjectsResponse",
    sizeHint: "about 550 KB",
  },
  {
    id: "getProjectDetail",
    method: "GET",
    path: ROUTES.projects.detail,
    summary: "One project dossier",
    description: "Hero, KPIs, facet tables, 90 day raw-daily history, ratios and activity for one project. 404 when the slug is unknown.",
    backs: [],
    params: [{ name: "slug", in: "path", required: true, description: "Project slug.", example: "virtuals-protocol" }],
    contractType: "ProjectDetailResponse",
    sizeHint: "about 7 KB",
  },
  {
    id: "listActivity",
    method: "GET",
    path: ROUTES.dashboards.activity,
    summary: "Agent activity feed",
    description: "Agent actions, governance votes and market events. Returns an empty `entries` array honestly while no pipeline writer is running, rather than fabricating a feed.",
    backs: [],
    contractType: "ActivityLogResponse",
    sizeHint: "under 1 KB while empty",
  },
  {
    id: "listComments",
    method: "GET",
    path: ROUTES.comments.list,
    summary: "Public comments",
    description:
      "Paginated public comments left on the site. Included for completeness; there is no moderation state on the wire, so treat the text as untrusted user input.",
    backs: [],
    params: [{ name: "page", in: "query", description: "Page number." }],
    contractType: "{ comments: Comment[] }",
    sizeHint: "under 1 KB",
  },
  {
    id: "lookupReferralCode",
    method: "GET",
    path: ROUTES.referrals.code,
    summary: "Whether one referral code is active right now",
    description:
      "Check a referral code a wallet owner asked for before it goes on a deposit. An active member code answers its normalized `code` and the member's `handle` and `name`; an active team channel code answers its `code` and `channel`. Every other code (unknown, malformed, not yet active, disabled, or a departed member's) answers the same 404. It says nothing about a wallet's eligibility, launch status or credit; attribution is evaluated after the deposit executes. One code per request: nothing lists codes or members. Cacheable for 60 seconds (a change can take up to a minute to show), at most 100 requests a minute per client.",
    backs: [],
    params: [{ name: "code", in: "path", required: true, description: "The referral code: `rm_` plus a lowercase slug, 32 characters at most. Surrounding spaces are trimmed and ASCII letters lowercased; nothing else is changed.", example: "rm_site" }],
    contractType: "ReferralCodeCheck",
    sizeHint: "under 200 B",
  },
];

// Routes deliberately absent from the public catalogue, each with the reason.
// assertCatalogCoversRoutes() consults this, so removing an entry here without
// cataloguing the route is a build failure rather than a silent omission.
const FLOW_NOT_LIVE = "the deposit queue index (issue 1614) answers 503 until the v0.9 queue is deployed on Base mainnet and configured; catalogue it then. Contract: docs/technical/dapp-flow-api.md";
export const EXCLUDED_ROUTES: Record<string, string> = {
  [ROUTES.comments.create]: "write; anonymous POST, rate limited, no reason to advertise to crawlers",
  [ROUTES.dashboards.submissions]: "write; anonymous intake moderated from /admin",
  [ROUTES.projects.adminUpdate]: "admin write",
  [ROUTES.dashboards.optimizers]: "the /optimizers page's own feed (issue 1767), a labelled hypothetical recomputation; serving it to agents, MCP or SEO is out of that issue's scope",
  [ROUTES.dashboards.list2]: "work in progress; /list2 is noindex in seo.js and the endpoint answers an intermittent 500 in production, so it is not stable enough to publish",
  [ROUTES.swarm.waitlist]: "write; interest capture",
  [ROUTES.swarm.apply]: "write; onboarding flow, documented at /docs/investment-swarm/participation",
  [ROUTES.swarm.applyStatus]: "status probe for one applicant's own id; not a browsable resource",
  [ROUTES.swarm.applicationStatus]: "status probe for one applicant's own id; not a browsable resource",
  [ROUTES.swarm.claimChallenge]: "onboarding key-proof ceremony",
  [ROUTES.swarm.claimToken]: "onboarding key-proof ceremony",
  [ROUTES.swarm.register]: "privileged demo and E2E shortcut",
  [ROUTES.swarm.signingPayload]: "member write flow; documented at /docs/investment-swarm/api-reference",
  [ROUTES.swarm.submit]: "member write flow; requires a member bearer and an Ed25519 signature",
  [ROUTES.swarm.submitDryRun]: "member write flow, checked without writing; requires a member bearer, documented at /docs/investment-swarm/api-reference",
  [ROUTES.swarm.memos]: "member write flow",
  [ROUTES.swarm.memberProfile]: "member write flow; the GET side is covered by getSwarmMember",
  [ROUTES.swarm.verifyToken]: "member bearer introspection",
  [ROUTES.swarm.regime]: "analytics-provider ingestion boundary",
  [ROUTES.swarm.memberAvatar]: "image bytes; linked from the member payload, not independently useful",
  [ROUTES.swarm.takePermalink]: "an HTML page, not an API resource; it is in sitemap.xml",
  [ROUTES.publicAnalytics.archiveFiles]: "a prefix, not a route: a backup's record and archives, each linked from getPublicArchiveBackups and its record",
  [ROUTES.flow.prefix]: FLOW_NOT_LIVE,
  [ROUTES.flow.health]: FLOW_NOT_LIVE,
  [ROUTES.flow.vault]: FLOW_NOT_LIVE,
  [ROUTES.flow.vaultRebalances]: FLOW_NOT_LIVE,
  [ROUTES.flow.vaultHistory]: FLOW_NOT_LIVE,
  [ROUTES.flow.prices]: FLOW_NOT_LIVE,
  [ROUTES.flow.events]: FLOW_NOT_LIVE,
  [ROUTES.flow.transactions]: FLOW_NOT_LIVE,
  [ROUTES.flow.request]: FLOW_NOT_LIVE,
  [ROUTES.flow.requestHistory]: FLOW_NOT_LIVE,
  [ROUTES.flow.owner]: FLOW_NOT_LIVE,
  [ROUTES.flow.ownerClaims]: FLOW_NOT_LIVE,
  [ROUTES.flow.ownerPosition]: FLOW_NOT_LIVE,
  // Issue #1026 W4. Two credentialed machine surfaces that do not live under
  // /api/swarm/admin/ and so are not skipped wholesale by the namespace rule.
  // Neither is a browsable resource and neither answers an anonymous caller:
  // the first two need the `system-scheduler` automation token, the rest a
  // participant's own bearer (system-scheduler-spec.md §7). There is no job-ack
  // route: the stream carries change events only (§6.3, D52).
  [ROUTES.swarm.scheduler.fullRead]: "scheduler automation token only; an internal snapshot for one client",
  [ROUTES.swarm.scheduler.subscribe]: "scheduler automation token only; a WebSocket upgrade carrying the change stream (D55 (11)), not a document",
  [ROUTES.swarm.participants.pending]: "participant work queue; requires that member's own bearer and answers only about itself",
  [ROUTES.swarm.participants.judgeSubscribe]: "judge participant bearer only; a long-lived event-stream of that judge's own work",
  [ROUTES.swarm.participants.judgement]: "judge participant write flow; requires a judge's member bearer",
  [ROUTES.swarm.participants.health]: "a seat's own health read; requires that seat's member bearer and answers only about itself",
  [ROUTES.swarm.participants.judgeRefusal]: "judge participant report of a refused attempt; requires a judge's member bearer and decides nothing",
};

/** Absolute URL for an endpoint, path params left as :name placeholders. */
export function absoluteUrl(endpoint: AgentEndpoint): string {
  return ORIGIN + endpoint.path;
}

/** OpenAPI writes path params as {name}; ROUTES writes them as :name. */
export function openApiPath(path: string): string {
  return path.replace(/:([a-zA-Z_]+)/g, "{$1}");
}

/** Endpoints that fill a given site route, for the per-route alternate links. */
export function endpointsForRoute(route: string): AgentEndpoint[] {
  return PUBLIC_ENDPOINTS.filter((e) => e.backs.includes(route));
}

/**
 * Every leaf string under ROUTES, flattened, so the coverage assertion sees the
 * real surface rather than the subset someone remembered to list.
 */
function flattenRoutes(node: unknown, out: string[] = []): string[] {
  if (typeof node === "string") {
    out.push(node);
  } else if (node && typeof node === "object") {
    for (const value of Object.values(node as Record<string, unknown>)) flattenRoutes(value, out);
  }
  return out;
}

/**
 * Fail when the catalogue has drifted from ROUTES.
 *
 * Admin, analytics-provider, pipeline-worker (issue 1034, D75) and
 * health-adjacent namespaces are skipped wholesale:
 * they are credentialed surfaces that must never be advertised to an anonymous
 * reader. Everything else must be either catalogued or excluded with a reason.
 */
export function assertCatalogCoversRoutes(): string[] {
  const catalogued = new Set(PUBLIC_ENDPOINTS.map((e) => e.path));
  const excluded = new Set(Object.keys(EXCLUDED_ROUTES));
  const credentialed = (p: string) => p.startsWith("/api/admin/") || p.startsWith("/api/swarm/admin/") || p.startsWith("/api/analytics/") || p.startsWith("/api/pipeline/");

  const missing = flattenRoutes(ROUTES)
    .filter((p) => p.startsWith("/api/") || p === ROUTES.health || p === ROUTES.version)
    .filter((p) => !credentialed(p))
    .filter((p) => !catalogued.has(p) && !excluded.has(p));

  return Array.from(new Set(missing)).sort();
}

/** Catalogued paths that no longer exist in ROUTES (a rename left one behind). */
export function assertCatalogPathsExist(): string[] {
  const live = new Set(flattenRoutes(ROUTES));
  return PUBLIC_ENDPOINTS.map((e) => e.path).filter((p) => !live.has(p));
}
