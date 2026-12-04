// Thin HTTP adapters for the dashboard surfaces. All query + DTO logic lives in
// the analytics report stage (analytics/report/projections.ts); these handlers
// only parse/clamp request params and forward. API paths, DTOs, and response
// shapes are unchanged.
import { fetchRegimeSnapshots, fetchLatestResearchSignal, toRegimeSummary, fetchNewestPortfolioBacktests, fetchServedCompositeOn } from "../../analytics/report/projections.ts";
import { computeRegimeStaleness, storesCompositeRank } from "../../analytics/report/regime-projection.ts";
import { shapeOptimizers } from "../../analytics/report/optimizers.ts";
import type { OptimizersResponse } from "@robotmoney/contract";
import { REGIME_VERSIONS, isRegimeVersion, type RegimeVersion } from "../../analytics/analyze/regime-versions.ts";
import { fetchVaultEconomics } from "../../chain/vault-economics.ts";
import { fetchPersistedWalletBalances } from "../../chain/wallet-balances-store.ts";
// Live-data contract (#50 honesty): each chain/db module owns its own short-TTL
// cache + degrade-to-stale/seed logic, so these handlers stay thin adapters.
// The module functions share names with our handlers, so import them aliased.
import { getBuybacks as fetchBuybacks } from "../../chain/buyback-logs.ts";
import { getTokenMetrics as fetchTokenMetrics } from "../../chain/token-metrics.ts";
import { getWalletSleeves as fetchWalletSleeves } from "../../chain/wallet-sleeves.ts";
import { getAllocationFramework } from "../../chain/allocation-framework.ts";
import { fetchEntities, fetchMarketOverview } from "../../projects/entities-projections.ts";
import { fetchList2 } from "../../projects/list2-projections.ts";
import { fetchLeaderboard } from "../../projects/leaderboard-projections.ts";
import { fetchActivityLog } from "../../projects/activity-log-projections.ts";
import { fetchAgentsDirectory } from "../../projects/agents-projections.ts";
import { fetchAgentDetail } from "../../projects/agent-detail-projections.ts";
// Analytics-dashboard directory list feeds (issue #386) — a distinct feature
// area from the treasury-dashboard surfaces above, sharing only the
// `dashboards.*` route namespace (precedent set by #384/#385: `analytics.*`
// is the bearer-gated analytics-PROVIDER ingestion boundary from issue #106,
// the wrong home for a public GET).
import { fetchCoinsList, fetchVaultsList, fetchWalletsList } from "../../projects/coins-vaults-wallets-projections.ts";
// Coin/vault/wallet detail dossiers (issue #391) — same dashboards.* public-
// read namespace, sibling projection module to the LIST feeds above.
import { fetchCoinProfile, fetchVaultProfile, fetchWalletProfile } from "../../projects/dossier-projections.ts";

// The readable answer inside a research-signal payload: about 1 KB against
// the full ~644 KB (the rest is btc_price/qqq_price chart series and the
// per-indicator `indicators` dict — chart backdrops, not the answer).
const SUMMARY_PAYLOAD_FIELDS = ["title", "asof", "question", "summary", "gauges", "spec"] as const;

// GET /api/dashboards/research-signals/:key → latest research signal payload
// GET /api/dashboards/research-signals/:key?view=summary → the readable
// answer alone (issue #869b), dropping the raw price series and indicators
// dict that exist for the /research/* charts.
export async function getResearchSignal(key: string, summaryView = false) {
  const signal = await fetchLatestResearchSignal(key);
  if (!signal || !summaryView) return signal;
  const payload = signal.payload as Record<string, unknown> | null;
  if (!payload || typeof payload !== "object") return signal;
  const summaryPayload: Record<string, unknown> = {};
  for (const field of SUMMARY_PAYLOAD_FIELDS) {
    if (field in payload) summaryPayload[field] = payload[field];
  }
  return { ...signal, payload: summaryPayload };
}

// GET /api/dashboards/vault-economics → live Base RPC vault economics (TVL,
// share price, adapters, 7-day APY), degraded/stale on RPC failure.
export async function getVaultEconomics() {
  return fetchVaultEconomics();
}

// GET /api/dashboards/wallet-balances → prop-wallet valuation (issue #84) served
// PURELY from persisted samples (issue #118): ZERO RPC on the request path. Chain
// reads happen only on the backend schedule (worker/handlers/wallet.ts), so a
// client request never hits the rate-limited public RPC. Per-holding value/
// provenance reflects the last scheduled sample exactly (live/stub/stale/seed);
// a symbol with no sample yet is 'stale' with null values, never a 5xx.
export async function getWalletBalances() {
  return fetchPersistedWalletBalances();
}

// ?methodology=<version> (issue 1753): the line of one methodology version.
// Absent, the served line, the line of CURRENT_REGIME_VERSION (issue 1791).
// Any value outside REGIME_VERSIONS is a 400 that names the allowed values
// (regimeSnapshotsResponse below).
function regimeMethodology(url: URL): RegimeVersion | undefined {
  const v = url.searchParams.get("methodology");
  return isRegimeVersion(v) ? v : undefined;
}

/**
 * GET /api/dashboards/regime-snapshots, status and body: what the router
 * serves. 400 for a `methodology` that names no methodology version, with the
 * allowed values; else 200 with the summary view or the full response.
 */
export async function regimeSnapshotsResponse(url: URL): Promise<{ status: number; body: unknown }> {
  const v = url.searchParams.get("methodology");
  if (v !== null && !isRegimeVersion(v)) {
    return { status: 400, body: { error: `methodology must be one of ${REGIME_VERSIONS.join(", ")}`, allowed: [...REGIME_VERSIONS] } };
  }
  return { status: 200, body: url.searchParams.get("view") === "summary" ? await getRegimeSnapshotsSummary(url) : await getRegimeSnapshots(url) };
}

/**
 * GET /api/dashboards/optimizers (issue 1767), status, body and the artifact
 * checksum the answer came from: the newest portfolio_backtests artifact
 * shaped by the SDK's shapeOptimizers. `?methodology=` serves only that
 * version's artifacts (absent: the newest of any version, named in the body);
 * an unknown value is a 400 that names the allowed values. With no artifact,
 * latest is null and the staleness block (the regime-snapshots one) is stale.
 * `?include=backtests` adds every group and every curve with all its windows.
 * `etag` is set only for a found answer: a weak tag of the checksum and the
 * query, so the router can answer If-None-Match with a 304.
 */
export async function optimizersResponse(url: URL): Promise<{ status: number; body: unknown; etag?: string }> {
  const v = url.searchParams.get("methodology");
  if (v !== null && !isRegimeVersion(v)) {
    return { status: 400, body: { error: `methodology must be one of ${REGIME_VERSIONS.join(", ")}`, allowed: [...REGIME_VERSIONS] } };
  }
  const includeBacktests = (url.searchParams.get("include") ?? "").split(",").map((x) => x.trim()).includes("backtests");
  const today = new Date().toISOString().slice(0, 10);
  const found = await fetchNewestPortfolioBacktests(v ?? undefined);
  if (!found) {
    const body: OptimizersResponse = { latest: null, staleness: { ...computeRegimeStaleness(null, today) }, source: "ledger", methodology: v };
    return { status: 200, body };
  }
  // Issue 1798: a v5 artifact holds the composite's rank; the served composite
  // is the 1/n panel mean of that line's row on the artifact's as-of day.
  const m = found.element.methodology;
  const composite = isRegimeVersion(m) && storesCompositeRank(m) ? await fetchServedCompositeOn(m, found.element.regime_model.date) : undefined;
  const latest = shapeOptimizers(found.element, {
    checksum: found.checksum,
    run: { runId: found.runId, artifactId: found.artifactId, vintageId: found.vintageId, methodology: found.methodology },
    includeBacktests,
    ...(composite !== undefined ? { composite } : {}),
  });
  const body: OptimizersResponse = {
    latest,
    staleness: { ...computeRegimeStaleness(found.element.asof, today) },
    source: "ledger",
    methodology: isRegimeVersion(found.methodology) ? found.methodology : null,
  };
  return { status: 200, body, etag: `W/"${found.checksum}:methodology=${v ?? ""}&include=${includeBacktests ? "backtests" : ""}"` };
}

/**
 * The router's answer to GET /api/dashboards/optimizers. A found answer is
 * cacheable for five minutes and carries a weak ETag of its artifact checksum
 * and the query; a request whose If-None-Match names it is a 304 with no
 * body. A null answer and a 400 are never cached.
 */
export async function serveOptimizers(req: Request, url: URL): Promise<Response> {
  const r = await optimizersResponse(url);
  if (r.etag === undefined) return Response.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
  const headers = { "Cache-Control": "public, max-age=300", ETag: r.etag };
  const match = (req.headers.get("if-none-match") ?? "").split(",").map((t) => t.trim());
  if (match.includes(r.etag) || match.includes("*")) return new Response(null, { status: 304, headers });
  return Response.json(r.body, { status: r.status, headers });
}

// GET /api/dashboards/regime-snapshots?range=<n days> → { latest, history }
export async function getRegimeSnapshots(url: URL) {
  const n = Math.trunc(Number(url.searchParams.get("range") ?? 180));
  const range = Number.isFinite(n) ? Math.min(3650, Math.max(1, n)) : 180;
  const includeBacktest = (url.searchParams.get("include") ?? "")
    .split(",").map((s) => s.trim()).includes("backtest");
  return fetchRegimeSnapshots(range, includeBacktest, regimeMethodology(url));
}

// GET /api/dashboards/regime-snapshots?view=summary → today's classifier read
// alone (~500 bytes against ~500 KB): composite (the 1/n panel mean), its rank
// compositeRank (v5, the series the label is cut on), the three panel indices,
// their labels, and staleness. A separate function (rather than a branch
// inside getRegimeSnapshots) so that function's return type stays the single
// { latest, history, staleness } shape every existing caller already expects
// (issue #866c). Ignores `range`: `latest` is always history's last row
// regardless of range, so this queries range=1 rather than paying for history
// it would only discard.
// The answer names its line's methodology (issue 1753), the served one when
// the request names none (issue 1791).
export async function getRegimeSnapshotsSummary(url?: URL) {
  const full = await fetchRegimeSnapshots(1, false, url ? regimeMethodology(url) : undefined);
  return { summary: toRegimeSummary(full.latest, full.staleness), methodology: full.methodology };
}

// GET /api/dashboards/buybacks → token buyback history (ROBOTMONEY Transfer logs
// into the primary prop wallet + WETH/USD swap legs). Live eth_getLogs read;
// degrades to persisted 'stale' rows / 'seed' backfill, never a fabricated total.
export async function getBuybacks() {
  return fetchBuybacks();
}

// GET /api/dashboards/token-metrics → ROBOTMONEY price/supply/marketCap +
// fixed Doppler-pool fee split. A failed supply/price leg → that field null +
// stale:true, never a fabricated price.
export async function getTokenMetrics() {
  return fetchTokenMetrics();
}

// GET /api/dashboards/wallet-sleeves → per-prop-wallet holdings breakdown (fresh
// per-wallet balance reads; the aggregate wallet-balances table has no wallet
// dimension). Per-holding provenance mirrors #50; a failed leg → value null.
export async function getWalletSleeves() {
  return fetchWalletSleeves();
}

// GET /api/dashboards/allocation → admin/swarm-managed strategy + bucket
// target weights from the allocation_framework table (managed:true, no chain
// read, no AI enrichment). Static until an admin rewrites the row.
export async function getAllocation() {
  return getAllocationFramework();
}

// GET /api/dashboards/entities → the /list "Total Market" unified table feed
// (issue #384, docs/bot-analytics-ui-port-plan.md §5.1): one row per tracked
// agent/coin/vault/wallet, spanning every project (not the /projects
// directory's MIN_SCORE gate — see entities-projections.ts header). Never
// synthetic: a fresh DB with empty facet tables returns `{ entities: [] }`.
export async function getEntities() {
  return fetchEntities();
}

// GET /api/dashboards/overview → /list's TotalMarketOverview summary (counts,
// vault TVL + 7d sparkline, total AUM, per-type leaders, avg agent
// productivity, and the ROBOTMONEY ticker card sourced from the same
// getTokenMetrics() as /allocation — no new price feed).
export async function getMarketOverview() {
  return fetchMarketOverview();
}

// GET /api/dashboards/list2 → "List v2 (WIP)" per-facet-tab table feed
// (issue #387, docs/bot-analytics-ui-port-plan.md §5.2, P2.6). Never
// synthetic: a fresh DB with empty facet tables returns empty arrays per tab.
export async function getList2() {
  return fetchList2();
}

// GET /api/dashboards/leaderboard → "List v3 · Money Agents" leaderboard +
// evidence (issue #387, §5.3, P2.7). Computed per-request over real facet
// data (D8: no materialized view here) — see leaderboard-projections.ts for
// the scoring formula and its documented fidelity notes.
export async function getLeaderboard() {
  return fetchLeaderboard();
}

// GET /api/dashboards/activity → the /market + /dashboard TerminalFeed
// (issue #392, docs/bot-analytics-ui-port-plan.md §5.6): agent activity log
// feed. Never synthetic: a fresh DB with an empty agent_activity_log table
// returns `{ entries: [] }` until a pipeline writer lands (P1.6).
export async function getActivityLog() {
  return fetchActivityLog();
}

// GET /api/dashboards/agents → the /agents "OpenClaw Agents" directory feed
// (issue #385, docs/bot-analytics-ui-port-plan.md §5.7, P2.2): one row per
// tracked agent with all three selectable sparkline series precomputed, plus
// the summary strip (active/idle counts, x402 txns/volume, total balance).
// Never synthetic: a fresh DB with an empty openclaw_agents table returns
// `{ agents: [], summary: { active: 0, idle: 0, x402Txns: 0, x402VolumeUsd: 0, totalBalanceUsd: 0 } }`.
export async function getAgentsDirectory() {
  return fetchAgentsDirectory();
}

// GET /api/dashboards/agents/:id → the "Money-agent dossier" AgentProfile
// detail (issue #390, docs/bot-analytics-ui-port-plan.md §5.8, P3.2): one
// agent's trust-evidence rail, money strip inputs, x402 weekly series, and
// its project's vaults/wallets. Returns `null` for an unknown id (the
// caller in api/index.ts turns that into a 404) — never a fabricated row.
export async function getAgentDetail(id: string) {
  return fetchAgentDetail(id);
}

// GET /api/dashboards/coins → /lobster directory (issue #386, §5.9).
export async function getCoinsList() {
  return fetchCoinsList();
}

// GET /api/dashboards/vaults → /vaults directory (issue #386, §5.11).
export async function getVaultsList() {
  return fetchVaultsList();
}

// GET /api/dashboards/wallets → /wallets directory (issue #386, §5.13).
export async function getWalletsList() {
  return fetchWalletsList();
}

// GET /api/dashboards/coins/:id, /vaults/:id, /wallets/:id (issue #391,
// docs/bot-analytics-ui-port-plan.md §5.10/§5.12/§5.14, P3.3/P3.4/P3.5): the
// coin/vault/wallet detail dossiers. Never synthetic: an unknown/malformed
// id resolves to `null` (the route handler turns that into a 404), never a
// fabricated row.
export async function getCoinProfile(id: string) {
  return fetchCoinProfile(id);
}

export async function getVaultProfile(id: string) {
  return fetchVaultProfile(id);
}

export async function getWalletProfile(id: string) {
  return fetchWalletProfile(id);
}
