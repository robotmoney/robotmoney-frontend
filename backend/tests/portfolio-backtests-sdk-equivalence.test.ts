// Issue 1767: the portfolio backtests the backend freezes are what the SDK
// computes. Three v5 runs for three consecutive as-of days go through the
// production orchestrator and the real persistence, on longObservations (the
// lex-equity-golden fixture's inputs). For each, the record is
// rebuilt from the run's frozen vintage plus the kept-day artifacts its report
// names, the five prices are the ones its vintage pins, and
// portfolioBacktestsArtifact over labelStrategyCurves and
// computePortfolioWeighting (called directly, under REGIME_PORTFOLIO_BACKTESTS.v5)
// gives exactly the stored artifact's bytes, so its SHA-256 replays. A package
// submitted through POST /api/analytics/run-packages and the same package
// through the direct persistence path store equal checksums.
import { describe, expect, test } from "bun:test";
import { ROUTES } from "@robotmoney/contract";
import { sql } from "../src/db/client.ts";
import { directAnalyticsPersistence } from "../src/analytics/store/direct.ts";
import { beginRun, findVintageByRunAndTool, resolveVintageMembers } from "../src/analytics/store/run-ledger-store.ts";
import { loadReportSnapshot } from "../src/analytics/store/output-snapshot-store.ts";
import { canonicalArtifactBytes, canonicalStringify, sha256Hex } from "../src/analytics/output-snapshots.ts";
import { handleAnalytics } from "../src/api/routes/analytics.ts";
import { REGIME_PORTFOLIO_BACKTESTS } from "../src/analytics/analyze/regime-versions.ts";
import { computeKeptRegime, type KeptDay } from "../../packages/analyst-sdk/src/analyze/kept-regime.ts";
import { carryForward, labelStrategyCurves } from "../../packages/analyst-sdk/src/analyze/equity-curves.ts";
import { computePortfolioWeighting } from "../../packages/analyst-sdk/src/allocate/weighting-rules.ts";
import { portfolioBacktestsArtifact } from "../../packages/analyst-sdk/src/report/optimizers.ts";
import { cutAtAsof } from "../../packages/analyst-sdk/src/prepare.ts";
import { inputHistoryFromStorage } from "../../packages/analyst-sdk/src/series-ids.ts";
import { seriesMappingFor } from "../../packages/analyst-sdk/src/model/index.ts";
import { ratioDeclarationsFor, ratiosFromLegs } from "../../packages/analyst-sdk/src/transform/ratios.ts";
import type { Point } from "../../packages/analyst-sdk/src/types.ts";
import { provisionAnalyticsToken } from "./support/automation-auth.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { PORTFOLIO_DAYS, portfolioArtifact, portfolioSourceFor, runRegime, longObservations } from "./support/regime-v5.ts";

useCleanDatabasePerTest(import.meta.file);

const START = "2018-01-01";
const P = REGIME_PORTFOLIO_BACKTESTS.v5!.preset;

const keptOf = (rows: readonly Record<string, any>[]): KeptDay[] =>
  rows.map((r) => ({ date: r.date, panelIndices: { macro: r.macroIndex ?? NaN, onchain: r.onchainIndex ?? NaN, factor: r.factorIndex ?? NaN } }));

/** The kept-day rows a run's report names: each named artifact's rows dated before `asof`, a later artifact's row replacing an earlier one's. */
async function namedKeptRows(runId: string, asof: string): Promise<Record<string, any>[]> {
  const [{ report_id }] = await sql<{ report_id: string }[]>`SELECT id::text AS report_id FROM analytics_report_snapshots WHERE run_id = ${runId}::bigint`;
  const report = JSON.parse(new TextDecoder().decode((await loadReportSnapshot(report_id))!.bytes)) as { results: { regime: { kept: { artifactIds: string[] } }; portfolioBacktests: { status: string; sha256: string } } };
  const byDate = new Map<string, Record<string, any>>();
  for (const id of report.results.regime.kept.artifactIds) {
    const [{ payload_bytes }] = await sql<{ payload_bytes: Uint8Array }[]>`SELECT payload_bytes FROM analytics_output_snapshots WHERE id = ${id}::bigint`;
    for (const row of JSON.parse(new TextDecoder().decode(payload_bytes)) as Record<string, any>[]) if (row.date < asof) byDate.set(row.date, row);
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

describe("the backend's portfolio backtests are the SDK's (issue 1767)", () => {
  test("each stored artifact equals the SDK functions on the run's own record and vintage prices, and replays from the vintage", async () => {
    const obs = await longObservations();
    await directAnalyticsPersistence.saveRawHistory({ MNA: obs.mna }, "fixture");
    const source = portfolioSourceFor(obs);
    const runs = [];
    try {
      for (const day of PORTFOLIO_DAYS) runs.push(await runRegime(day, source, "v5"));
    } finally {
      source.restore();
    }

    let lastElement: unknown = null;
    for (const [k, run] of runs.entries()) {
      const day = PORTFOLIO_DAYS[k]!;
      const frozen = (await portfolioArtifact(run.runId))!;
      expect(frozen).not.toBeNull();
      // The run's report records the outcome and the artifact checksum.
      expect(run.results.portfolioBacktests).toMatchObject({ status: "ok", asof: day, sha256: frozen.checksum });

      // The vintage: the run's input, and the five prices it pins.
      const vintage = (await findVintageByRunAndTool(run.runId, "regime"))!;
      const members = await resolveVintageMembers(vintage.vintageId);
      const fromVintage = inputHistoryFromStorage(members.filter((m) => m.marketDate !== null).map((m) => ({ sourceKey: m.sourceKey, marketDate: m.marketDate, value: m.value })), seriesMappingFor("v5"));
      const input = ratiosFromLegs(fromVintage, fromVintage, ratioDeclarationsFor("v5"));
      const price = (id: string): Point[] => cutAtAsof(fromVintage[id] ?? [], day);
      for (const id of ["BTC", "GLD", "ETH", "SPX", "TBILL3M"]) expect({ id, rows: price(id).length > 1000 }).toEqual({ id, rows: true });

      // The record: the vintage plus the kept-day artifacts the report names.
      const kept = await namedKeptRows(run.runId, day);
      const { record } = computeKeptRegime(input, { asof: day, start: START, version: "v5", kept: keptOf(kept) });

      // The SDK functions, called directly, under the v5 row.
      const options = { trading: P.trading, sampling: P.sampling, windows: P.windows };
      const markets = labelStrategyCurves(record.dateAxis, { regime: record.regime, panelRegimes: record.panelRegimes }, { eth: price("ETH"), sp500: price("SPX") }, price("TBILL3M"), options);
      const weighting = computePortfolioWeighting(record.dateAxis, record.regime, { btc: price("BTC"), eth: price("ETH"), sp500: price("SPX"), gld: price("GLD") }, price("TBILL3M"), { ...options, ...P.weightingRules });
      const element = portfolioBacktestsArtifact({ asof: day, methodology: "v5", dateAxis: record.dateAxis, labels: carryForward(record.regime), composite: record.compositeRank!, markets, weighting }); // the label series (issue 1798)
      const bytes = canonicalArtifactBytes([element]);
      expect(new TextDecoder().decode(bytes) === frozen.text).toBe(true);
      expect(sha256Hex(bytes)).toBe(frozen.checksum);
      lastElement = element;
    }

    // ── One package through the HTTP route and through the direct path: one checksum ──
    const newRun = async (asof: string) => (await beginRun({
      runKey: crypto.randomUUID(), asof, toolId: "regime", sourceLabel: "fixture",
      methodology: { toolId: "regime", versionLabel: "v5", config: { toolId: "regime", regimeVersion: "v5" } }, buildIdentity: "issue-1767-equivalence",
    })).runId;
    const asof = PORTFOLIO_DAYS[2]!;
    const report = new TextEncoder().encode(canonicalStringify({ asof, toolId: "regime", results: {} }));
    const httpRun = await newRun(asof);
    const token = await provisionAnalyticsToken();
    const wire = { package: { runId: httpRun, asof, status: "succeeded", regimeSnapshots: [], researchSignals: [], portfolioBacktests: [lastElement], reportBase64: Buffer.from(report).toString("base64") } };
    const req = new Request(`http://x${ROUTES.analytics.runPackage}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(wire) });
    expect((await handleAnalytics(req, new URL(req.url)))!.status).toBe(200);
    const directRun = await newRun(asof);
    await directAnalyticsPersistence.submitTerminalRunPackage({ runId: directRun, asof, status: "succeeded", regimeSnapshots: [], researchSignals: [], portfolioBacktests: [lastElement], reportBytes: report });
    const viaHttp = (await portfolioArtifact(httpRun))!;
    const viaDirect = (await portfolioArtifact(directRun))!;
    expect(viaHttp.checksum).toBe(viaDirect.checksum);
    expect(viaHttp.checksum).toBe((await portfolioArtifact(runs[2]!.runId))!.checksum);
  }, 1_500_000);
});
