// HTTP entrypoint. Uses Bun's native server (Bun.serve) — no framework. This
// process answers the JSON API ONLY: the marketing/SPA/docs site is served by
// the sibling `website-server` nginx image (issue #892), which proxies /api/
// and /health here so a single-box deployment still presents as one origin.
import { ROUTES } from "@robotmoney/contract";
import { config, API_IDLE_TIMEOUT_SECONDS, assertNoVaultAddressCollision, warnIfStrategyVaultsUnconfigured } from "../config.ts";
import { withRequestTiming } from "./request-timing.ts";
import { notePhase } from "../lib/request-waits.ts";
import { closeDb, dbPoolTelemetry, runOnBatchPool } from "../db/client.ts";
import { configureApiPoolsFromServer, databaseAnswers } from "../db/connection-check.ts";
import { describeConnectionBudget } from "../db/connection-budget.ts";
import { dbFailureLogPrefix, dbFailureResponse } from "./db-failure.ts";
import { assertHandleNamespaceClean, handleNamespaceGuardOutcome } from "../db/handle-namespace.ts";
import { appendOnlyGuardOutcome, assertAppendOnlyGuardArmed } from "../db/append-only-guard.ts";
import { buildIdentityJson } from "../ops/build-identity.ts";
import { apiVersionResponse } from "../ops/api-version.ts";
import { maintenanceStatus } from "../ops/maintenance.ts";
import { analyticsLedgerGuardOutcome, assertAnalyticsLedgerGuardArmed } from "../db/analytics-ledger-guard.ts";
import { runStartupPreflight } from "../db/preflight.ts";
import { startReceiptSweep } from "../swarm/receipt-backfill.ts";
import { createComment, listComments } from "./routes/comments.ts";
import { serveOptimizers, regimeSnapshotsResponse, getResearchSignal, getVaultEconomics, getWalletBalances, getBuybacks, getTokenMetrics, getWalletSleeves, getAllocation, getEntities, getMarketOverview, getList2, getLeaderboard, getActivityLog, getAgentsDirectory, getAgentDetail, getCoinsList, getVaultsList, getWalletsList, getCoinProfile, getVaultProfile, getWalletProfile } from "./routes/dashboards.ts";
import { createSubmission } from "./routes/submissions.ts";
import { getProjectDetail, getProjects, updateProjectOverview } from "./routes/projects.ts";
import { handleSwarm } from "./routes/swarm.ts";
import { handleAdmin } from "./routes/admin.ts";
import { handleAdminWebauthn } from "./routes/admin-webauthn.ts";
import { ANALYTICS_CONCURRENCY, handleAnalytics } from "./routes/analytics.ts";
import { handlePublicAnalytics } from "./routes/public-analytics.ts";
import { handleFlowTransactions } from "./routes/flow-transactions.ts";
import { handleFlowEvents } from "./routes/flow-events.ts";
import { handleFlowRequest } from "./routes/flow-request.ts";
import { handleFlowOwner } from "./routes/flow-owner.ts";
import { handleFlowVault, handleFlowVaultHistory } from "./routes/flow-vault.ts";
import { handleFlowVaultRebalances } from "./routes/flow-vault-rebalances.ts";
import { handleFlowPrices } from "./routes/flow-prices.ts";
import { handleFlowPosition } from "./routes/flow-position.ts";
import { handleFlowRequestHistory } from "./routes/flow-request-history.ts";
import { handleFlowHealth } from "./routes/flow-health.ts";
import { handleFlowOwnerClaims } from "./routes/flow-owner-claims.ts";
import { handlePipeline, pipelineTokenConcurrency } from "./routes/pipeline.ts";
import { handleReferrals, REFERRALS_PREFIX } from "./routes/referrals.ts";
import { closeSchedulerStreamSockets, schedulerStreamWebSocket, upgradeSchedulerStream, type SchedulerStreamSocketData } from "./routes/swarm-stream.ts";
import { corsPreflightResponse, withCors } from "./cors.ts";
import { resolveClientIp } from "./client-ip.ts";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Config-time double-count guard (issue #84): refuse to boot if a prop-wallet
// address collides with the vault/adapter set (their shares are the OTHER half
// of Total AUM, valued by vault-economics), or if a tracked asset is the rmUSDC
// vault share. Fail-closed at startup — a misconfiguration must never serve a
// live-looking double-counted number.
assertNoVaultAddressCollision();

// Config-time completeness WARNING (issue #642, decision D37): an empty
// STRATEGY_VAULT_*_ADDRESS list makes ZYFAI-SS1/GIZA-SS1 NAV idle-USDC-only,
// omitting every deployed vault position. Deliberately NOT a refusal to boot —
// see warnIfStrategyVaultsUnconfigured() for why the sibling collision guard
// throws and this one does not. The per-leg wire flag
// (WalletHolding.strategyNavIdleOnly) carries the same fact to consumers.
warnIfStrategyVaultsUnconfigured();

// Data-time namespace guard (issue #602): refuse to serve a database in which
// one member's handle is another member's id, because /swarm/members/<name>
// then addresses two members. Migration 0031's trigger blocks every WRITE that
// would create the pair, but a pg_restore loads rows before the trigger exists
// and re-running the migration's install-time check is impossible once 0031 is
// already in schema_migrations — so a restored violation can only be caught
// here. THIS is the process `docker compose up -d` starts (docker-compose.yml's
// api service runs `bun run src/api/index.ts`); it invokes neither migrate nor
// scripts/db-preflight.ts, which is why placing the guard in either of those
// alone would have missed the documented bring-up entirely.
//
// Runs BEFORE Bun.serve, so a refused boot binds no port. Fail-closed on a
// violation only: an empty database, one whose schema predates 0030, and one
// with no swarm_members table all pass (handleNamespaceConflicts returns []).
//
// BOUNDED, because this now sits between the process and its port: the check
// runs on its own connection with server-side statement/lock/connect timeouts
// and a hard wall-clock budget (NAMESPACE_GUARD_BUDGET_MS, 8000ms by default,
// validated so a malformed PG_NAMESPACE_GUARD_TIMEOUT_MS cannot un-bound it),
// so the worst
// case it can add to a boot is that budget — including against a database that
// accepts the connection and then blocks, which is what an ACCESS EXCLUSIVE
// lock on swarm_members does. An unbounded version of this line would be a
// silent total outage: this process serves the static frontend too, and
// `restart: unless-stopped` does not restart a process that hangs rather than
// exits. Its outcome is reported at /health (`handle_namespace`), and
// RM_ALLOW_HANDLE_NAMESPACE_VIOLATION=1 turns the refusal into a loud warning.
await assertHandleNamespaceClean();

// Append-only guard check (issue #684): refuse to serve a database whose
// migration 0032 triggers are recorded as applied but are no longer refusing
// deletion. Same population path as the namespace guard above — a pg_restore
// loads rows before the post-data section installs triggers, and the restored
// schema_migrations already names 0032, so migrate() will never re-apply it —
// plus one the namespace guard has no analogue for: the role in DATABASE_URL
// owns rm_append_only_guard(), so a single CREATE OR REPLACE disarms all of it
// while every trigger still exists and still reads tgenabled='A'.
//
// It therefore ATTEMPTS A DELETE (`... WHERE false`, which removes nothing in
// either outcome) and requires the guard's own message, instead of counting
// triggers — an inventory passes cleanly against a fully disarmed database.
//
// Bounded by the same short-lived client the namespace guard uses, for the same
// reason: this sits between the process and its port. A database that has never
// had 0032 applied is NOT refused (that is an ordinary first boot); one that
// records it as applied and does not honour it is. Outcome at /health
// (`append_only_guard`), and RM_ALLOW_UNARMED_APPEND_ONLY_GUARD=1 turns the
// refusal into a loud warning.
await assertAppendOnlyGuardArmed();
// Issue #979 AC6: the Phase A analytics ledger's own immutability guards
// (source/run/output/cutover, migrations 0057-0060) are a DISTINCT trigger
// family from migration 0032's rm_append_only_guard() above and must be
// checked independently — see backend/src/db/analytics-ledger-guard.ts.
await assertAnalyticsLedgerGuardArmed();

// PREFLIGHT CHECKS 1-3 AGAINST THIS PROCESS'S OWN CREDENTIAL (spec §7.2,
// #1026 criterion 44). `api` holds rm_app and nothing else, and it refuses to
// serve a database whose rm_app password does not authenticate (1), whose
// rm_app grants miss what this program's registered queries need or hold
// anything from the denylist (2), or whose schema has drifted from the manifest
// stored in it, is mid-migration, or is at a version this image does not
// support (3). Last before Bun.serve on purpose: every import above has run, so
// check 2 judges the registry of exactly the program about to serve, and a
// refusal binds no port. Bounded (STARTUP_PREFLIGHT_DEFAULT_BUDGET_MS), because
// it sits between the process and its port and a hung boot is never restarted.
//
// There is no exception (issue #973 retired the `RM_ENV=ephemeral` one): a
// refusal exits 1 in every process, and a test that boots this entrypoint
// hands it an `rm_app` credential on a migrated database, as a stack does
// (tests/support/automation-auth.ts bootApi).
// backend/tests/container-startup-preflight.test.ts spawns this file as rm_app
// and proves each refusal leaves no listener.
{
  const startup = await runStartupPreflight({ role: "rm_app", databaseUrl: config.databaseUrl });
  for (const line of startup.lines) (startup.passed ? console.log : console.error)(line);
  if (!startup.passed) process.exit(1);
}

// THE CONNECTION BUDGET (issue 1034). The api sizes its pools from the server's
// own max_connections, minus the reserved slots and the headroom it leaves for
// every other client, and installs three: request (public, member and admin
// routes, timeouts below the 10 s request deadline), batch (analytics-provider
// bulk work, long timeouts) and the health probe's single connection. An
// override that does not fit refuses the boot here, naming the budget and each
// share, before a port is bound. So does a batch pool too small for the caps
// that draw on it: the analytics limiter and the per-token pipeline gate (issue 1514).
try {
  const budget = await configureApiPoolsFromServer({ analytics: ANALYTICS_CONCURRENCY, pipeline: pipelineTokenConcurrency() });
  console.log(`db pools: ${describeConnectionBudget(budget)}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

// Requests being answered right now; the SIGTERM drain waits for zero.
let inFlight = 0;

const server = Bun.serve<SchedulerStreamSocketData, never>({
  port: config.apiPort,
  // Explicit, not Bun's 10 s default (issue 1060). See API_IDLE_TIMEOUT_SECONDS in config.ts.
  idleTimeout: API_IDLE_TIMEOUT_SECONDS,
  // THE SCHEDULER STREAM'S SOCKET (D55 (11), scheduler spec §6.3). The only
  // WebSocket this process serves; routes/swarm-stream.ts owns its handler.
  websocket: schedulerStreamWebSocket,
  async fetch(req, server) {
    // Counted for the SIGTERM drain below (issue 1378).
    inFlight++;
    try {
      return await (async () => {
    const url = new URL(req.url);
    const { pathname } = url;

    if (req.method === "OPTIONS") return corsPreflightResponse(req, pathname);

    // The scheduler's subscription upgrades here, before any other routing,
    // because only `fetch` holds the server handle an upgrade needs. A refusal
    // is an ordinary JSON response; an upgrade returns nothing, and Bun owns
    // the connection from then on. No CORS: the caller is system-scheduler,
    // never a browser.
    if (pathname === ROUTES.swarm.scheduler.subscribe) {
      try {
        return await upgradeSchedulerStream(req, url, server);
      } catch (err) {
        const failure = dbFailureResponse(err);
        if (failure) return failure;
        console.error("api error:", err);
        return json({ error: "internal error" }, 500);
      }
    }

    // Client ip for rate limiting. See client-ip.ts's resolveClientIp() for
    // the trust/parsing rules — TRUST_PROXY=1 only when a known proxy (now
    // website-server, issue #892) sits in front of this process.
    const peer = server.requestIP(req)?.address || "";
    const clientIp = resolveClientIp(
      peer,
      config.trustProxy,
      req.headers.get("x-forwarded-for"),
      req.headers.get("cf-connecting-ip"),
      req.headers.get("x-client-ip"),
    );

    try {
      return withCors(await withRequestTiming(req, pathname, () => route(req, url, pathname, clientIp)), req, pathname);
    } catch (err) {
      // Malformed percent-encoding (decodeURIComponent) → 400; anything else →
      // a sanitized 500 (never leak a stack). No unhandled rejections from fetch.
      if (err instanceof URIError) return withCors(json({ error: "bad request" }, 400), req, pathname);
      // The database being unreachable is not a handler bug, and answering it
      // as one (`500 internal error`) told nobody anything: the page printed
      // the envelope verbatim, and an operator could not tell an outage from a
      // defect without shelling into the container (issue #968). 503 is the
      // honest status — the condition is transient and the api itself is fine
      // — and the reason is named so the SPA can say "database unavailable"
      // rather than "internal error". Narrow by construction: a bad query
      // still reports as a 500 (see isDatabaseUnavailable).
      //
      // The same door answers a busy database (issue 1034): `db_saturated` when
      // the pool had no free connection within the admission wait, and
      // `db_timeout` when the server cancelled the statement or gave up on a
      // lock. Both carry Retry-After. See classifyDbFailure.
      const failure = dbFailureResponse(err);
      if (failure) {
        console.error(dbFailureLogPrefix(failure.status, pathname, err), err);
        return withCors(failure, req, pathname);
      }
      console.error("api error:", err);
      return withCors(json({ error: "internal error" }, 500), req, pathname);
    }
      })();
    } finally {
      inFlight--;
    }
  },
});

async function route(req: Request, url: URL, pathname: string, clientIp: string): Promise<Response> {
    // D54: the API's contract version, FIRST — ahead of /health and of every
    // branch below that can touch the database, so a Postgres outage never
    // reaches it. No auth by design: the website checks it at load, before it
    // has any session, and the body is two public constants.
    if (pathname === ROUTES.apiVersion && req.method === "GET") {
      return apiVersionResponse();
    }

    if (pathname === ROUTES.health) {
      // On the probe's own connection with a 1 s budget, never on the request
      // pool, so a saturated pool cannot stall the health check (issue 1034).
      const db = (await databaseAnswers()) ? "up" : "down";
      // handle_namespace reports what the BOOT guard concluded, so an
      // "unchecked" boot (database unqueryable through the guard's budget) or
      // an overridden one is machine-readable and not merely a log line that
      // rotates away — nothing in this deployment scrapes container logs. The
      // STATUS CODE stays 200 in every case on purpose: the compose healthcheck
      // keys on `.ok`, and failing it because a database was slow at boot would
      // trade a wrong-attribution risk for a restart loop.
      return json({
        status: "ok",
        db,
        handle_namespace: handleNamespaceGuardOutcome(),
        // "armed" | "disarmed" | "not_applied" | "unavailable" | "unchecked".
        // Reported for the same reason as handle_namespace: a log line is not a
        // detection path here (nothing scrapes container logs, and the json-file
        // buffer rotates), and "disarmed" is reachable while serving via
        // RM_ALLOW_UNARMED_APPEND_ONLY_GUARD=1. The status CODE stays 200 in
        // every case — the compose healthcheck keys on `.ok`.
        append_only_guard: appendOnlyGuardOutcome(),
        // WHICH SOURCE THIS PROCESS WAS BUILT FROM (AC-ID-03). Carried here as
        // well as at /version so an existing health check gains the identity
        // without a second request; both read the one resolver, so they cannot
        // disagree. `null` with a named reason when the image was built without
        // its identity — never a package version or a timestamp standing in for
        // one (backend/src/ops/build-identity.ts).
        build: buildIdentityJson(),
        analytics_ledger_guard: analyticsLedgerGuardOutcome(),
        // Per-pool admission counts and the boot budget (issue 1034): max,
        // in_use, waiting, admitted_total, refused_total (503 db_saturated)
        // and timeout_total (503 db_timeout), for request and batch.
        db_pool: dbPoolTelemetry(),
      });
    }

    // AC-ID-03 — the build identity on its own, for the check that is a string
    // comparison against the RC tag and SHA of AC-ID-01. Separate from /health
    // because the two answer different questions and fail for different
    // reasons: /health is a liveness probe whose body varies with database and
    // guard state, while this is a constant for the life of the process.
    if (pathname === ROUTES.version) {
      // Flat: this process's own build identity and nothing about the site.
      // The site reports itself at /version.json and the api's contract
      // version is at /api/version (D55 (1)).
      return json(buildIdentityJson());
    }

    // Maintenance window status (issue 1220): public, no credential.
    if (pathname === ROUTES.status.maintenance && req.method === "GET") {
      return json(await maintenanceStatus());
    }

    if (pathname === ROUTES.comments.list && req.method === "GET") {
      return json(await listComments(url));
    }

    if (pathname === ROUTES.comments.create && req.method === "POST") {
      const body = await req.json().catch(() => null);
      const r = await createComment(body, clientIp);
      return json(r.body, r.status);
    }

    if (pathname === ROUTES.dashboards.regimeSnapshots && req.method === "GET") {
      // Issue 1753: the handler answers 400 for an unknown ?methodology=.
      const r = await regimeSnapshotsResponse(url);
      return json(r.body, r.status);
    }

    if (pathname === ROUTES.dashboards.optimizers && req.method === "GET") {
      // Issue 1767: its Cache-Control, ETag and 304 are serveOptimizers's.
      return serveOptimizers(req, url);
    }

    if (pathname === ROUTES.dashboards.vaultEconomics && req.method === "GET") {
      return json(await getVaultEconomics());
    }

    if (pathname === ROUTES.dashboards.walletBalances && req.method === "GET") {
      return json(await getWalletBalances());
    }

    if (pathname === ROUTES.dashboards.buybacks && req.method === "GET") {
      return json(await getBuybacks());
    }

    if (pathname === ROUTES.dashboards.tokenMetrics && req.method === "GET") {
      return json(await getTokenMetrics());
    }

    if (pathname === ROUTES.dashboards.walletSleeves && req.method === "GET") {
      return json(await getWalletSleeves());
    }

    if (pathname === ROUTES.dashboards.allocation && req.method === "GET") {
      return json(await getAllocation());
    }

    if (pathname === ROUTES.dashboards.entities && req.method === "GET") {
      return json(await getEntities());
    }

    if (pathname === ROUTES.dashboards.overview && req.method === "GET") {
      return json(await getMarketOverview());
    }

    if (pathname === ROUTES.dashboards.list2 && req.method === "GET") {
      return json(await getList2());
    }

    if (pathname === ROUTES.dashboards.leaderboard && req.method === "GET") {
      return json(await getLeaderboard());
    }

    // Public /submit intake (issue #393, §5.17) — anonymous, rate-limited per ip.
    if (pathname === ROUTES.dashboards.submissions && req.method === "POST") {
      const body = await req.json().catch(() => null);
      const r = await createSubmission(body, clientIp);
      return json(r.body, r.status);
    }

    if (pathname === ROUTES.dashboards.activity && req.method === "GET") {
      return json(await getActivityLog());
    }

    if (pathname === ROUTES.dashboards.agents && req.method === "GET") {
      return json(await getAgentsDirectory());
    }

    // /agents/:id "Money-agent dossier" (issue #390, §5.8, P3.2). Checked
    // after the exact-match /agents directory route above so it only ever
    // catches a genuine sub-path segment.
    if (pathname.startsWith("/api/dashboards/agents/") && req.method === "GET") {
      const id = decodeURIComponent(pathname.slice("/api/dashboards/agents/".length));
      const detail = await getAgentDetail(id);
      return json(detail ?? { error: "not found" }, detail ? 200 : 404);
    }

    // Analytics-dashboard directory list feeds (issue #386) — a distinct
    // feature area from the treasury-dashboard reads above, sharing only the
    // route namespace.
    if (pathname === ROUTES.dashboards.coins && req.method === "GET") {
      return json(await getCoinsList());
    }

    if (pathname === ROUTES.dashboards.vaults && req.method === "GET") {
      return json(await getVaultsList());
    }

    if (pathname === ROUTES.dashboards.wallets && req.method === "GET") {
      return json(await getWalletsList());
    }

    // Coin/vault/wallet detail dossiers (issue #391, §5.10/§5.12/§5.14). Same
    // startsWith + trailing-segment pattern as research-signals above; a
    // fetch* returning null (not found or a malformed id) is a clean 404.
    // Checked AFTER the exact-match LIST routes directly above so a bare
    // "/api/dashboards/coins" (no trailing segment) never falls through here.
    if (pathname.startsWith("/api/dashboards/coins/") && req.method === "GET") {
      const id = decodeURIComponent(pathname.slice("/api/dashboards/coins/".length));
      const r = await getCoinProfile(id);
      return json(r ?? { error: "not found" }, r ? 200 : 404);
    }

    if (pathname.startsWith("/api/dashboards/vaults/") && req.method === "GET") {
      const id = decodeURIComponent(pathname.slice("/api/dashboards/vaults/".length));
      const r = await getVaultProfile(id);
      return json(r ?? { error: "not found" }, r ? 200 : 404);
    }

    if (pathname.startsWith("/api/dashboards/wallets/") && req.method === "GET") {
      const id = decodeURIComponent(pathname.slice("/api/dashboards/wallets/".length));
      const r = await getWalletProfile(id);
      return json(r ?? { error: "not found" }, r ? 200 : 404);
    }

    if (pathname === ROUTES.projects.list && req.method === "GET") {
      return json(await getProjects());
    }

    // Admin-managed overview write (issue #93). Privileged; no AI enrichment.
    if (pathname.startsWith("/api/projects/admin/") && req.method === "POST") {
      const slug = decodeURIComponent(pathname.slice("/api/projects/admin/".length));
      const r = await updateProjectOverview(req, slug);
      return json(r.body, r.status);
    }

    // ProjectProfile dossier (issue #389, §5.5, P3.1) — GET /api/projects/:slug.
    // Checked after the admin-write prefix above (which is also under
    // /api/projects/) so a POST to .../admin/<slug> never falls through here.
    if (pathname.startsWith("/api/projects/") && req.method === "GET") {
      const slug = decodeURIComponent(pathname.slice("/api/projects/".length));
      const project = await getProjectDetail(slug);
      if (!project) return json({ error: "project not found" }, 404);
      return json({ project });
    }

    if (pathname.startsWith("/api/dashboards/research-signals/") && req.method === "GET") {
      const key = decodeURIComponent(pathname.split("/").pop()!);
      const r = await getResearchSignal(key, url.searchParams.get("view") === "summary");
      return json(r ?? { error: "not found" }, r ? 200 : 404);
    }

    // Legacy path redirect (issue #263 pass 2): committee → swarm rename moved
    // every route under this prefix. 308 preserves method + body so an
    // already-onboarded external member agent hardcoding the old path (several
    // of these are POSTs) keeps working through the deprecation window instead
    // of hitting a 404.
    if (pathname.startsWith("/api/committee/")) {
      const target = "/api/swarm/" + pathname.slice("/api/committee/".length) + url.search;
      return new Response(null, { status: 308, headers: { Location: target } });
    }

    if (pathname.startsWith("/api/swarm/")) {
      const r = await handleSwarm(req, url);
      // The avatar route (issue #626) returns a raw Response — real image
      // bytes, not a {status, body} JSON envelope — so it must pass through
      // untouched rather than being re-wrapped by json().
      if (r instanceof Response) return r;
      if (r) return json(r.body, r.status);
    }

    // Tokenless public analytics reads (issue #1095, D58). Its own prefix, NOT
    // under /api/analytics/ below: that one is auth-gated by a startsWith match
    // and is a credentialed-CORS prefix. GET only (405 otherwise), rate limited
    // per ip, and the handler answers every request itself.
    if (pathname.startsWith("/api/public/analytics/")) {
      return handlePublicAnalytics(req, url, clientIp);
    }

    if (pathname === "/api/public/flow/transactions") return handleFlowTransactions(req, url, clientIp);
    if (pathname === "/api/public/flow/events") return handleFlowEvents(req, url, clientIp);
    if (pathname === "/api/public/flow/health") return handleFlowHealth(req, clientIp);
    if (pathname === "/api/public/flow/vault") return handleFlowVault(req, clientIp);
    if (pathname === "/api/public/flow/vault/rebalances") return handleFlowVaultRebalances(req, clientIp);
    if (pathname === "/api/public/flow/vault/history") return handleFlowVaultHistory(req, clientIp);
    if (pathname === "/api/public/flow/prices") return handleFlowPrices(req, url, clientIp);
    if (pathname.startsWith("/api/public/flow/requests/") && pathname.endsWith("/history")) return handleFlowRequestHistory(req, url, pathname.slice("/api/public/flow/requests/".length, -"/history".length), clientIp);
    if (pathname.startsWith("/api/public/flow/requests/")) return handleFlowRequest(req, pathname.slice("/api/public/flow/requests/".length), clientIp);
    if (pathname.startsWith("/api/public/flow/owners/") && pathname.endsWith("/claims")) return handleFlowOwnerClaims(req, url, pathname.slice("/api/public/flow/owners/".length, -"/claims".length), clientIp);
    if (pathname.startsWith("/api/public/flow/owners/") && pathname.endsWith("/position")) return handleFlowPosition(req, pathname.slice("/api/public/flow/owners/".length, -"/position".length), clientIp);
    if (pathname.startsWith("/api/public/flow/owners/")) return handleFlowOwner(req, url, pathname.slice("/api/public/flow/owners/".length), clientIp);

    // Public referral-code lookup (issue 1371, referrals-spec §6). The handler
    // owns the whole prefix and answers every request under it, rate limited
    // per trusted client ip by its own limiter instance.
    if (pathname.startsWith(REFERRALS_PREFIX)) {
      return handleReferrals(req, url, clientIp);
    }

    // Analytics ingestion boundary (issue #106): the analytics-provider-only
    // typed read/mutation surface updater processes use instead of direct SQL.
    //
    // ON THE BATCH POOL (issue 1034). These are the analytics provider's bulk
    // reads and writes: GET raw-history returns the whole table, and a run
    // package or a backfill writes thousands of rows. They run with the bulk
    // timeouts on a pool of their own, so a flood of them exhausts only that
    // pool while every public and member route keeps its connections.
    if (pathname.startsWith("/api/analytics/")) {
      const r = await runOnBatchPool(() => handleAnalytics(req, url));
      if (r) {
        // The JSON body is the handler's last phase (issue 1829): committed-inputs
        // answers about 33 MB, and the slow-request line names it encode_ms.
        const started = performance.now();
        const res = json(r.body, r.status);
        if (req.method === "GET" && r.status === 200 && (pathname === ROUTES.analytics.rawHistory || pathname === ROUTES.analytics.committedInputs)) {
          notePhase("encode", performance.now() - started);
        }
        return res;
      }
    }

    // Admin task-queue dashboard (read-only over jobs/job_schedules/job_runs).
    // The pipeline worker's queue, read and ingestion routes (issue 1034, D75).
    // Batch pool, like the analytics routes: bulk pipeline work can exhaust
    // only that pool, never the one public and member routes use.
    if (pathname.startsWith("/api/pipeline/")) {
      return runOnBatchPool(() => handlePipeline(req, url));
    }

    if (pathname.startsWith("/api/admin/webauthn/")) {
      const r = await handleAdminWebauthn(req, url);
      if (r) return json(r.body, r.status);
    }

    if (pathname.startsWith("/api/admin/")) {
      const r = await handleAdmin(req, url);
      if (r) return json(r.body, r.status);
    }

    // Unmatched API path → 404 JSON.
    if (pathname.startsWith("/api/")) return json({ error: "not found" }, 404);

    // Everything else is the website-server nginx image's job now (issue
    // #892) — this process ships no static-serving code at all.
    return new Response("Not found", { status: 404 });
}

console.log(`api listening on :${server.port}`);

// THE BOOT RECEIPT SWEEP (issue 1938). Once per process, after the port is
// bound and in the background: every published `judged` session with no
// consensus receipt gets the receipt the fixed publish path would have
// written. A failure is logged and never refuses the boot or the health check.
void startReceiptSweep();

// SIGTERM DRAIN (issue 1378). bun runs as PID 1's child under `init: true`
// (docker-compose.yml), so `docker stop` now reaches this process. Without a
// handler it was ignored and the api was SIGKILLed after Docker's grace (exit
// 137) mid-request. The drain stops accepting, closes the scheduler stream
// sockets (system-scheduler reconnects and rebuilds, scheduler spec §6), lets
// in-flight requests finish, closes the pool and exits 0. A drain that has not
// finished inside API_SHUTDOWN_GRACE_MS (default 25 s, under the compose
// stop_grace_period of 30 s) force-closes what is left and exits 1, so a stuck
// request is named in the log rather than hidden by a SIGKILL.
const shutdownGraceMs = Number(process.env.API_SHUTDOWN_GRACE_MS ?? 25_000);
let draining = false;
async function drain(signal: string): Promise<void> {
  if (draining) return;
  draining = true;
  console.log(`api ${signal} received: draining (grace ${shutdownGraceMs}ms)`);
  const force = setTimeout(() => {
    console.error(`api drain exceeded ${shutdownGraceMs}ms: closing the remaining connections`);
    void server.stop(true);
    process.exit(1);
  }, shutdownGraceMs);
  const sockets = closeSchedulerStreamSockets();
  // Stop accepting, then wait for the requests being answered. An idle
  // keep-alive connection is not a request: once none is in flight the
  // remaining connections are closed, rather than held for their idle timeout.
  void server.stop(false);
  while (inFlight > 0) await Bun.sleep(25);
  await server.stop(true);
  // Every request is answered by now, so the pool holds only background work
  // (a stream's polling). closeDb() waits up to 5 s for it, and on a database
  // that has stopped answering it waits all 5: give it one second, then exit.
  await Promise.race([
    closeDb().catch((err) => console.error("api drain: closing the database pool failed:", err)),
    Bun.sleep(1_000),
  ]);
  clearTimeout(force);
  console.log(`api drained (${sockets} stream socket(s) closed); exiting 0`);
  process.exit(0);
}
process.on("SIGTERM", () => void drain("SIGTERM"));
process.on("SIGINT", () => void drain("SIGINT"));

