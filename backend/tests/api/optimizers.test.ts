// Issue 1767: GET /api/dashboards/optimizers serves the newest
// portfolio_backtests artifact, shaped by the SDK's shapeOptimizers.
//
//   * With no artifact: 200, latest null, a stale staleness block, and
//     Cache-Control: no-store.
//   * After v5 runs froze their packages: latest is shapeOptimizers of the
//     newest artifact, with methodology v5 and source ledger; its top-level
//     keys are exactly the issue's; Lex's engine and benchmark order.
//     ?include=backtests adds the four groups; ?methodology=v4 gives latest
//     null; ?methodology=v9 is a 400 naming the allowed values.
//   * A found answer carries Cache-Control: public, max-age=300 and an ETag; a
//     request with that If-None-Match is a 304 with an empty body; a second
//     request for the same artifact parses no payload (the parse-count seam).
//   * The SDK's served snapshot and the contract's OptimizersSnapshot are
//     assignable both ways (compile-time).
import { beforeAll, describe, expect, test } from "bun:test";
import { ROUTES, type OptimizersResponse, type OptimizersSnapshot as ContractSnapshot } from "@robotmoney/contract";
import { directAnalyticsPersistence } from "../../src/analytics/store/direct.ts";
import { beginRun } from "../../src/analytics/store/run-ledger-store.ts";
import { serveOptimizers } from "../../src/api/routes/dashboards.ts";
import { portfolioBacktestsParses } from "../../src/analytics/report/projections.ts";
import { computePortfolioBacktests } from "../../src/analytics/portfolio-backtests.ts";
import { REGIME_PORTFOLIO_BACKTESTS, REGIME_VERSIONS } from "../../src/analytics/analyze/regime-versions.ts";
import { canonicalStringify } from "../../src/analytics/output-snapshots.ts";
import { shapeOptimizers, type OptimizersSnapshot as SdkSnapshot, type PortfolioBacktestsElement } from "../../../packages/analyst-sdk/src/report/optimizers.ts";
import { useCleanDatabase } from "../support/clean-db.ts";
import { regimeRow } from "../support/regime-publications.ts";
import type { RegimeSnapshotRow } from "../../src/analytics/report/regime-projection.ts";
import { optimizersFixtureInput, portfolioArtifact } from "../support/regime-v5.ts";

useCleanDatabase(import.meta.file);

// Compile-time: the SDK's served snapshot and the contract's are assignable both ways.
const toContract = (s: SdkSnapshot): ContractSnapshot => s;
const toSdk = (s: ContractSnapshot): SdkSnapshot => s;
void toContract;
void toSdk;

const get = (query = "", headers: Record<string, string> = {}) => {
  const url = `http://backend.test${ROUTES.dashboards.optimizers}${query}`;
  return serveOptimizers(new Request(url, { headers }), new URL(url));
};

const TOP_LEVEL = [
  "asof", "rebalance_date", "snapshot_id", "cost_bps", "label_share", "assets", "volatility_1y", "covariance_1y", "covariance_full", "expected_return", "cash_rate",
  "regime_model", "regime", "benchmarks", "engines", "run",
];

/** A v5 run for `asof` whose terminal package freezes `element`, with a frozen vintage. */
async function frozenV5Run(asof: string, element: PortfolioBacktestsElement, regimeSnapshots: RegimeSnapshotRow[] = []): Promise<string> {
  const { runId, methodologyVersionId } = await beginRun({
    runKey: crypto.randomUUID(), asof, toolId: "regime", sourceLabel: "fixture",
    methodology: { toolId: "regime", versionLabel: "v5", config: { toolId: "regime", regimeVersion: "v5" } }, buildIdentity: "issue-1767-optimizers-route",
  });
  await directAnalyticsPersistence.freezeVintage({ runId, toolId: "regime", knowledgeTimeCutoff: new Date().toISOString(), marketTimeCutoff: asof, methodologyVersionId, buildIdentity: "issue-1767-optimizers-route" });
  await directAnalyticsPersistence.submitTerminalRunPackage({
    runId, asof, status: "succeeded", regimeSnapshots, researchSignals: [], portfolioBacktests: [element],
    reportBytes: new TextEncoder().encode(canonicalStringify({ asof, toolId: "regime", results: {} })),
  });
  return runId;
}

let element: PortfolioBacktestsElement;
beforeAll(() => {
  element = computePortfolioBacktests(optimizersFixtureInput(), REGIME_PORTFOLIO_BACKTESTS.v5!);
}, 300_000);

describe("GET /api/dashboards/optimizers (issue 1767)", () => {
  test("with no artifact: 200, latest null, a stale staleness block, Cache-Control: no-store", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("etag")).toBeNull();
    const body = (await res.json()) as OptimizersResponse;
    expect(body.latest).toBeNull();
    expect(body.source).toBe("ledger");
    expect(body.staleness).toMatchObject({ asof: null, ageDays: null, stale: true });
    expect(Object.keys(body.staleness).sort()).toEqual(["ageDays", "asof", "panelObservationDates", "serverDate", "stale", "thresholdDays"]);
  });

  test("an unknown methodology is a 400 naming the allowed values, never cached", async () => {
    const res = await get("?methodology=v9");
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { error: string; allowed: string[] };
    expect(body.allowed).toEqual([...REGIME_VERSIONS]);
    expect(body.error).toContain("v3, v4, v5");
  });

  test("after v5 runs: latest is shapeOptimizers of the newest artifact; include=backtests adds the groups; methodology=v4 gives latest null", async () => {
    // An older run first, then the newest one (a later as-of day).
    const older: PortfolioBacktestsElement = { ...element, asof: "2026-11-15", regime_model: { ...element.regime_model, date: "2026-11-15" } };
    await frozenV5Run("2026-11-15", older);
    // Issue 1798: the newest run also publishes its as-of row (the 2026-11-30 stage panel indices), whose stored
    // `composite` cell is the rank the artifact froze.
    const rank = element.regime_model.composite!;
    const asofRow = { ...regimeRow("2026-11-16", rank, element.regime_model.state ?? "risk_off"), version: "v5", macroIndex: 0.33213364572366744, onchainIndex: 0.29613291189648355, factorIndex: 0.3326220106105975 };
    const newest = await frozenV5Run("2026-11-16", element, [asofRow]);
    const stored = (await portfolioArtifact(newest))!;
    const [{ vintage_id }] = await (await import("../../src/db/client.ts")).sql<{ vintage_id: string }[]>`SELECT id::text AS vintage_id FROM analytics_data_vintages WHERE run_id = ${newest}::bigint`;

    const res = await get();
    expect(res.status).toBe(200);
    const body = (await res.json()) as OptimizersResponse;
    expect(body.source).toBe("ledger");
    expect(body.methodology).toBe("v5");
    const expected = shapeOptimizers(JSON.parse(stored.text)[0], { checksum: stored.checksum, run: { runId: newest, artifactId: stored.id, vintageId: vintage_id, methodology: "v5" }, composite: 0.3202961894102495 });
    expect(JSON.stringify(body.latest)).toBe(JSON.stringify(expected));
    expect(Object.keys(body.latest!)).toEqual(TOP_LEVEL);
    expect(body.latest!.snapshot_id).toBe(stored.checksum.slice(0, 12));
    expect(body.latest!.regime_model).toMatchObject({ name: "v5", source: `ledger run ${newest}`, date: "2026-11-16" });
    // Issue 1798: the composite is the line's panel mean on the as-of day, and the frozen figure is its rank.
    expect(body.latest!.regime_model.composite).toBe(0.3202961894102495);
    expect(body.latest!.regime_model.compositeRank).toBe(rank);
    expect(body.latest!.engines.map((e) => e.key)).toEqual(["naive", "inverse_vol", "equal_risk", "risk_budget", "min_variance", "markowitz"]);
    expect(body.latest!.benchmarks.map((b) => b.key)).toEqual(["cash", "sp500", "eth"]);
    expect(body.staleness).toMatchObject({ asof: "2026-11-16" });

    const full = (await (await get("?include=backtests")).json()) as OptimizersResponse;
    expect(Object.keys(full.latest!.backtests!).sort()).toEqual(["eth", "mixed", "portfolio_weighting_rules", "sp500"]);
    expect(full.latest!.backtests!.portfolio_weighting_rules.naive!.windows.trailing_60m).not.toBeNull();
    expect(JSON.stringify({ ...full.latest, backtests: undefined })).toBe(JSON.stringify(body.latest));

    const v5 = (await (await get("?methodology=v5")).json()) as OptimizersResponse;
    expect(JSON.stringify(v5.latest)).toBe(JSON.stringify(body.latest));
    const v4Res = await get("?methodology=v4");
    expect(v4Res.status).toBe(200);
    expect(v4Res.headers.get("cache-control")).toBe("no-store");
    const v4 = (await v4Res.json()) as OptimizersResponse;
    expect(v4.latest).toBeNull();
    expect(v4.methodology).toBe("v4");
  });

  test("a found answer is cacheable with an ETag, a matching If-None-Match is a 304 with an empty body, and a second request parses nothing", async () => {
    const before = portfolioBacktestsParses.count;
    const first = await get();
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("public, max-age=300");
    const etag = first.headers.get("etag")!;
    expect(etag).toMatch(/^W\/"[0-9a-f]{64}:/);
    const afterFirst = portfolioBacktestsParses.count;
    expect(afterFirst - before).toBeLessThanOrEqual(1);

    const second = await get();
    expect(second.status).toBe(200);
    expect(portfolioBacktestsParses.count).toBe(afterFirst);

    const notModified = await get("", { "If-None-Match": etag });
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe("");
    expect(notModified.headers.get("etag")).toBe(etag);
    // The tag names the query: another query is another representation.
    const other = await get("?include=backtests", { "If-None-Match": etag });
    expect(other.status).toBe(200);
    expect(other.headers.get("etag")).not.toBe(etag);

    // A new artifact is parsed once, then served from the cache.
    const changed: PortfolioBacktestsElement = { ...element, asof: "2026-11-17", regime_model: { ...element.regime_model, date: "2026-11-17" } };
    await frozenV5Run("2026-11-17", changed);
    const n = portfolioBacktestsParses.count;
    const third = await get();
    expect(((await third.json()) as OptimizersResponse).latest!.regime_model.date).toBe("2026-11-17");
    expect(portfolioBacktestsParses.count).toBe(n + 1);
    await get();
    expect(portfolioBacktestsParses.count).toBe(n + 1);
    expect(third.headers.get("etag")).not.toBe(etag);
  });
});
