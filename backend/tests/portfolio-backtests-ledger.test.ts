// Issue 1767: the v5 run of each producer regime tick computes, freezes and
// serves the portfolio backtests. Three production ticks (runProducerOnce, so
// runRegimeTick: the main-line run, then v5, one extract and one committed
// read) for three consecutive as-of days on fixture inputs (longObservations:
// the lex-equity-golden fixture's inputs, whose v5 labels start in 2018, so
// every curve covers its 60-month window), through the real persistence:
//
//   * each v5 run's package holds one portfolio_backtests artifact, an array of
//     one element with the run's as-of day and methodology v5; no main-line run
//     has that kind;
//   * each v5 run acquired research:BTC-USD requested by its own id, and no
//     main-line run did;
//   * the v5 vintage's members under the five price keys are exactly the
//     version ids the tick's committed read returned under them.
//
// Then the same three ticks on a clean database, each with one planted
// failure (a research:BTC-USD key with no stored rows, a stage that throws, an
// output check that returns a violation). Each v5 run still succeeds with its
// regime_beside_snapshots artifact, freezes no portfolio_backtests artifact,
// and records a warn stage 'portfolio backtests failed'. The main-line run's
// result, the regime_snapshots table, both bodies of GET
// /api/dashboards/regime-snapshots, each v5 run's rows and the backtest on its
// as-of row are byte-identical to the ticks where the stage succeeded.
import { afterEach, describe, expect, test } from "bun:test";
import { ROUTES } from "@robotmoney/contract";
import { sql } from "../src/db/client.ts";
import { getRegimeSnapshots } from "../src/api/routes/dashboards.ts";
import { directAnalyticsPersistence } from "../src/analytics/store/direct.ts";
import { findVintageByRunAndTool, resolveVintageMembers } from "../src/analytics/store/run-ledger-store.ts";
import { runProducerOnce } from "../src/producer/index.ts";
import { portfolioBacktestsSeams } from "../src/analytics/portfolio-backtests.ts";
import type { AnalyticsPersistence, CommittedInputs } from "../src/analytics/persistence.ts";
import type { TelemetryRunSubmission, TelemetrySink } from "../src/analytics/telemetry.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { liveOn } from "./support/committed-inputs.ts";
import { PORTFOLIO_DAYS, artifact, artifactKinds, portfolioArtifact, portfolioSourceFor, regimeTable, longObservations } from "./support/regime-v5.ts";

useCleanDatabasePerTest(import.meta.file);

const PRICE_KEYS = ["research:BTC-USD", "yahoo:GLD", "backtest:ETH-USD", "backtest:^GSPC", "backtest:DTB3"] as const;
const original = { ...portfolioBacktestsSeams };
afterEach(() => Object.assign(portfolioBacktestsSeams, original));

const body = async (query: string): Promise<string> =>
  JSON.stringify(await getRegimeSnapshots(new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}?range=4000&include=backtest${query}`)));

interface TickRecord {
  main: { runId: string; result: string };
  v5: { runId: string; rows: string; asofBacktest: string };
  committed: CommittedInputs;
  stages: TelemetryRunSubmission[];
}

/** One production regime tick for `day`: the runs it began, the committed read it made and every run's telemetry. */
async function tick(day: string, source: ReturnType<typeof portfolioSourceFor>): Promise<TickRecord> {
  const reads: CommittedInputs[] = [];
  const persistence: AnalyticsPersistence = {
    ...directAnalyticsPersistence,
    async loadCommittedInputs(...args: Parameters<NonNullable<AnalyticsPersistence["loadCommittedInputs"]>>) {
      const read = await directAnalyticsPersistence.loadCommittedInputs!(...args);
      reads.push(read);
      return read;
    },
  };
  const submissions: TelemetryRunSubmission[] = [];
  const telemetry: TelemetrySink = { async submitRun(run) { submissions.push(run); return { ok: true }; } };
  const result = await runProducerOnce("regime", day, { source, persistence, tick: { telemetry, ...liveOn(day) } });
  expect(reads.length).toBe(1);
  const runs = await sql<{ id: string; version_label: string }[]>`
    SELECT r.id::text AS id, m.version_label FROM analytics_ledger_runs r
      JOIN analytics_ledger_methodology_versions m ON m.id = r.methodology_version_id
     WHERE r.asof = ${day}::date ORDER BY r.id`;
  expect(runs.map((r) => r.version_label)).toEqual(["v4", "v5"]);
  const beside = (await artifact(runs[1]!.id, "regime_beside_snapshots"))!;
  return {
    main: { runId: runs[0]!.id, result: JSON.stringify(result) },
    v5: { runId: runs[1]!.id, rows: beside.text, asofBacktest: JSON.stringify(beside.rows.at(-1)!.backtest) },
    committed: reads[0]!,
    stages: submissions,
  };
}

/** The v5 run's telemetry stages of one tick (the second submission: the tick finishes the main line first). */
const v5Stages = (t: TickRecord) => t.stages[1]!.stages.map((s) => ({ status: s.status, summary: s.summary }));

interface Observed {
  ticks: TickRecord[];
  table: string;
  main: string;
  v5: string;
}
let succeeded: Observed | null = null;

describe("the v5 run of each regime tick freezes the portfolio backtests (issue 1767)", () => {
  test("three ticks: one portfolio_backtests artifact per v5 run, BTC-USD acquired by the v5 run, the five prices pinned as read", async () => {
    const obs = await longObservations();
    await directAnalyticsPersistence.saveRawHistory({ MNA: obs.mna }, "fixture");
    const source = portfolioSourceFor(obs);
    const ticks: TickRecord[] = [];
    try {
      for (const day of PORTFOLIO_DAYS) ticks.push(await tick(day, source));
    } finally {
      source.restore();
    }

    for (const [k, t] of ticks.entries()) {
      const day = PORTFOLIO_DAYS[k]!;
      // The v5 run's package: one artifact, an array of one element of its day and methodology.
      expect(await artifactKinds(t.v5.runId)).toEqual(["portfolio_backtests", "regime_beside_snapshots", "regime_snapshots", "research_signals"]);
      const frozen = (await portfolioArtifact(t.v5.runId))!;
      expect(frozen.rows.length).toBe(1);
      expect(frozen.naturalKeys).toBeNull();
      const element = frozen.rows[0]!;
      expect({ asof: element.asof, methodology: element.methodology }).toEqual({ asof: day, methodology: "v5" });
      // Stored as canonical JSON: every object's keys sorted.
      expect(Object.keys(element.backtest)).toEqual(["eth", "mixed", "portfolio_weighting_rules", "sp500"]);
      expect(element.optimizers.asof).toBe(day);
      expect(v5Stages(t).filter((s) => s.summary.startsWith("portfolio backtests failed"))).toEqual([]);
      expect(v5Stages(t).some((s) => s.status === "ok" && s.summary.includes(`sha256 ${frozen.checksum}`))).toBe(true);
      // No main-line run has the kind.
      expect(await artifactKinds(t.main.runId)).toEqual(["regime_snapshots", "research_signals"]);

      // research:BTC-USD was acquired by the v5 run, under its own id, and by no main-line run.
      const requesters = await sql<{ requested_by_run_id: string | null }[]>`
        SELECT DISTINCT sa.requested_by_run_id::text AS requested_by_run_id FROM source_acquisitions sa
         WHERE sa.cache_identity = 'BTC-USD:2016-01-01' AND sa.requested_by_run_id IN (${t.main.runId}::bigint, ${t.v5.runId}::bigint)`;
      expect(requesters.map((r) => r.requested_by_run_id)).toEqual([t.v5.runId]);

      // The v5 vintage pins the five prices exactly as the tick's committed read returned them.
      const vintage = (await findVintageByRunAndTool(t.v5.runId, "regime"))!;
      const members = await resolveVintageMembers(vintage.vintageId);
      for (const key of PRICE_KEYS) {
        const read = t.committed.values.filter((v) => v.sourceKey === key).map((v) => v.versionId).sort();
        const pinned = members.filter((m) => m.sourceKey === key).map((m) => m.versionId).sort();
        expect({ key, n: read.length > 0 }).toEqual({ key, n: true });
        expect({ key, pinned }).toEqual({ key, pinned: read });
      }
    }
    // Every BTC-USD acquisition of the three ticks names a v5 run.
    const v5Ids = new Set(ticks.map((t) => t.v5.runId));
    const all = await sql<{ requested_by_run_id: string | null }[]>`SELECT requested_by_run_id::text AS requested_by_run_id FROM source_acquisitions WHERE cache_identity = 'BTC-USD:2016-01-01'`;
    expect(all.length).toBe(3);
    for (const a of all) expect(v5Ids.has(a.requested_by_run_id!)).toBe(true);

    succeeded = { ticks, table: await regimeTable(), main: await body(""), v5: await body("&methodology=v5") };
  }, 1_500_000);

  test("a planted failure in each tick leaves every v5 run succeeded with no portfolio_backtests artifact, and every regime figure byte-identical", async () => {
    expect(succeeded).not.toBeNull();
    const obs = await longObservations();
    await directAnalyticsPersistence.saveRawHistory({ MNA: obs.mna }, "fixture");
    const plants: { name: string; source: ReturnType<typeof portfolioSourceFor>; plant: () => void; message: RegExp }[] = [
      { name: "a research:BTC-USD key with no stored rows", source: portfolioSourceFor(obs, { btc: false }), plant: () => {}, message: /research:BTC-USD has no rows/ },
      { name: "a stage that throws", source: portfolioSourceFor(obs), plant: () => { portfolioBacktestsSeams.compute = () => { throw new Error("planted stage failure"); }; }, message: /planted stage failure/ },
      { name: "an output check that returns a violation", source: portfolioSourceFor(obs), plant: () => { portfolioBacktestsSeams.equityCurveViolations = () => ["planted check violation"]; }, message: /output check\(s\) failed: planted check violation/ },
    ];
    for (const [k, p] of plants.entries()) {
      const day = PORTFOLIO_DAYS[k]!;
      Object.assign(portfolioBacktestsSeams, original);
      p.plant();
      let t: TickRecord;
      try {
        t = await tick(day, p.source);
      } finally {
        p.source.restore();
        Object.assign(portfolioBacktestsSeams, original);
      }
      const ok = succeeded!.ticks[k]!;
      // The v5 run succeeded with its rows, and froze no portfolio_backtests artifact.
      expect({ plant: p.name, kinds: await artifactKinds(t.v5.runId) }).toEqual({ plant: p.name, kinds: ["regime_beside_snapshots", "regime_snapshots", "research_signals"] });
      const events = await sql<{ event_type: string }[]>`SELECT event_type FROM analytics_ledger_run_events WHERE run_id = ${t.v5.runId}::bigint ORDER BY sequence`;
      expect({ plant: p.name, events: events.map((e) => e.event_type) }).toEqual({ plant: p.name, events: ["started", "succeeded"] });
      const warn = v5Stages(t).filter((s) => s.summary.startsWith("portfolio backtests failed"));
      expect({ plant: p.name, n: warn.length, status: warn[0]?.status }).toEqual({ plant: p.name, n: 1, status: "warn" });
      expect(warn[0]!.summary).toMatch(p.message);
      // Byte-identical to the tick where the stage succeeded.
      expect({ plant: p.name, same: t.main.result === ok.main.result }).toEqual({ plant: p.name, same: true });
      expect({ plant: p.name, same: t.v5.rows === ok.v5.rows }).toEqual({ plant: p.name, same: true });
      expect({ plant: p.name, same: t.v5.asofBacktest === ok.v5.asofBacktest }).toEqual({ plant: p.name, same: true });
    }
    const [{ n }] = await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM analytics_output_snapshots WHERE artifact_kind = 'portfolio_backtests'`;
    expect(n).toBe(0);
    expect((await regimeTable()) === succeeded!.table).toBe(true);
    expect((await body("")) === succeeded!.main).toBe(true);
    expect((await body("&methodology=v5")) === succeeded!.v5).toBe(true);
  }, 1_500_000);
});
