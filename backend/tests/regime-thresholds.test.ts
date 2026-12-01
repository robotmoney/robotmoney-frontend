// Issue #129 / maintainability findings 002 + 009: regime thresholds existed
// three times (analytics classifier 0.33/0.67; swarm domain and MCP memo at
// a diverged 0.45/0.55) and the swarm layer wrote synthetic rows into the
// classifier-owned regime_snapshots table on the LIVE aggregation path. This
// suite pins the remediation:
//   * one canonical classifier in @robotmoney/contract, consumed by the
//     analytics classifier AND the swarm domain layer (mcp/tests pins the
//     memo surface);
//   * buildRegimeSummary (live aggregation) READS stored labels, re-derives
//     only when the stored label is NULL, and never writes synthetic rows;
//   * synthetic backfill is test-seam-gated (issue #973: a process that is not
//     the armed test harness writes nothing, whatever RM_ENV says) and reserved
//     for the smoke fixture path (ensureSmokeSubjectFixtures).
import { test, expect } from "bun:test";
import { join } from "node:path";
import { classifyRegime, REGIME_METHOD, REGIME_RISK_OFF, REGIME_RISK_ON } from "@robotmoney/contract";

import { classifyRegime as classifierLabel } from "../src/analytics/analyze/regime.ts";
import { sql } from "../src/db/client.ts";
import {
  backfillRegimeHistory,
  buildRegimeSummary,
  ensureSmokeSubjectFixtures,
} from "../src/swarm/domain.ts";
import { testSeamArmed } from "../src/test-seam.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";

// Own database per TEST, cloned from the migrated template: these tests each
// start from an empty table, which used to mean wiping one the previous test
// filled. See support/clean-db.ts.
useCleanDatabasePerTest(import.meta.file);

async function snapshotCount(): Promise<number> {
  const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM regime_snapshots`;
  return Number(n);
}

// ── AC: one classifier, identical labels on every surface ────────────────────

test("canonical thresholds are 0.33/0.67 and classifyRegime matches analyze/regime.ts's label rule", () => {
  expect(REGIME_RISK_OFF).toBe(0.33);
  expect(REGIME_RISK_ON).toBe(0.67);
  expect(REGIME_METHOD.id).toBe("composite-v1");
  expect(REGIME_METHOD.cuts).toEqual({ risk_off: 0.33, risk_on: 0.67 });


  // The analytics classifier re-exports the very same function — not a copy.
  expect(classifierLabel).toBe(classifyRegime);

  // The AC triple: 0.60 is NEUTRAL under canon (the old swarm/mcp 0.45/0.55
  // rule wrongly called it risk_on), 0.70 is risk_on, 0.30 is risk_off.
  expect(classifyRegime(0.6)).toBe("neutral");
  expect(classifierLabel(0.6)).toBe("neutral");
  expect(classifyRegime(0.7)).toBe("risk_on");
  expect(classifierLabel(0.7)).toBe("risk_on");
  expect(classifyRegime(0.3)).toBe("risk_off");
  expect(classifierLabel(0.3)).toBe("risk_off");

  // Boundary semantics exactly as analyze/regime.ts always had them:
  // s < 0.33 → risk_off (0.33 itself is neutral); s >= 0.67 → risk_on.
  expect(classifyRegime(0.33)).toBe("neutral");
  expect(classifyRegime(0.3299)).toBe("risk_off");
  expect(classifyRegime(0.67)).toBe("risk_on");
  expect(classifyRegime(0.6699)).toBe("neutral");
});

test("swarm domain labeling path (buildRegimeSummary NULL-label fallback) uses the canonical classifier", async () => {
  for (const [composite, expected] of [
    [0.6, "neutral"],
    [0.7, "risk_on"],
    [0.3, "risk_off"],
  ] as const) {
    // Upsert, because the loop deliberately reuses one date: correcting the day's
    // composite is an UPDATE, which is what "append-only" leaves available (and
    // what the production write path does anyway).
    await sql`INSERT INTO regime_snapshots (date, composite, regime, version) VALUES ('2026-07-01', ${composite}, NULL, 'v5')
              ON CONFLICT (date) DO UPDATE SET composite = EXCLUDED.composite, regime = NULL`;
    const summary = await buildRegimeSummary("2026-07-01", 1);
    expect(summary.regime).toBe(expected);
    // The stored (real) point in history is labeled by the same rule.
    expect(summary.history[summary.history.length - 1].regime).toBe(expected);
  }
});

// ── AC: live path reads STORED labels and never re-derives over them ─────────

test("buildRegimeSummary echoes a contrarian STORED label instead of re-deriving it", async () => {
  // 0.60 is "neutral" under canon — store the contrarian label on purpose.
  await sql`
    INSERT INTO regime_snapshots (date, composite, regime, macro_regime, onchain_regime, factor_regime, version)
    VALUES ('2026-07-02', 0.60, 'risk_on', 'risk_off', 'risk_on', 'risk_off', 'v5')`;
  const summary = await buildRegimeSummary("2026-07-02", 1);
  expect(summary.regime).toBe("risk_on"); // stored, NOT classifyRegime(0.60) === "neutral"
  expect(summary.macro_regime).toBe("risk_off");
  expect(summary.onchain_regime).toBe("risk_on");
  expect(summary.factor_regime).toBe("risk_off");
  expect(summary.history[summary.history.length - 1].regime).toBe("risk_on");
});

test("LIVE aggregation path: buildRegimeSummary writes NO synthetic rows and emits no synthetic padding when regime_snapshots is sparse", async () => {
  await sql`INSERT INTO regime_snapshots (date, composite, regime, version) VALUES ('2026-07-03', 0.52, 'neutral', 'v5')`;
  await sql`INSERT INTO regime_snapshots (date, composite, regime, version) VALUES ('2026-07-04', 0.61, 'neutral', 'v5')`;
  const before = await snapshotCount();
  expect(before).toBe(2);

  const summary = await buildRegimeSummary("2026-07-04");

  // No synthetic/padded points emitted — history.length matches real rows and can be < minPoints
  expect(summary.history.length).toBe(2);
  expect(await snapshotCount()).toBe(before); // nothing persisted

  // Rows carry real points only
  expect(summary.history[0].date).toBe("2026-07-03");
  // Issue 1798: a v5 row's stored cell is the composite's rank, served as composite_rank.
  expect(summary.history[0].composite_rank).toBe(0.52);
  expect(summary.history[0].regime).toBe("neutral");
  expect(summary.history[1].date).toBe("2026-07-04");
  expect(summary.history[1].composite_rank).toBe(0.61);
  expect(summary.history[1].regime).toBe("neutral");

  // History rows return null for composite_percentile/macro_percentile/onchain_percentile/factor_percentile
  // when source columns are null, never a fallback constant (e.g. 0.5, 0.6, 0.35, 0.75).
  for (const h of summary.history) {
    expect(h.composite_percentile).toBeNull();
    expect(h.macro_percentile).toBeNull();
    expect(h.onchain_percentile).toBeNull();
    expect(h.factor_percentile).toBeNull();
  }
});

test("buildRegimeSummary history rows emit panel percentiles when source columns exist, and never the composite percentile", async () => {
  await sql`
    INSERT INTO regime_snapshots (
      date, composite, composite_percentile, regime,
      macro_percentile, onchain_percentile, factor_percentile, version
    ) VALUES (
      '2026-07-09', 0.65, 0.72, 'risk_on',
      0.81, NULL, 0.55, 'v5'
    )`;
  const summary = await buildRegimeSummary("2026-07-09");
  expect(summary.history.length).toBe(1);
  const row = summary.history[0];
  expect(row.date).toBe("2026-07-09");
  expect(row.composite_rank).toBe(0.65); // the stored cell of a v5 row (issue 1798)
  // Issue 1660 (D86): the swarm is served the composite, so its percentile is null even when the column has one.
  expect(row.composite_percentile).toBeNull();
  expect(summary.composite_percentile).toBeNull();
  expect(row.regime).toBe("risk_on");
  expect(row.macro_percentile).toBe(0.81);
  expect(row.onchain_percentile).toBeNull();
  expect(row.factor_percentile).toBe(0.55);
});

// ── AC: synthetic backfill is smoke-gated ─────────────────────────────────────

test("seam-gated backfill still seeds >= 8 persisted points in the armed harness, labeled by the canonical classifier", async () => {
  expect(testSeamArmed()).toBe(true); // tests/preload.ts armed this process
  await backfillRegimeHistory("2026-07-05");
  expect(await snapshotCount()).toBeGreaterThanOrEqual(8);

  const rows = await sql<{ composite: number; regime: string; macro: number; macro_regime: string }[]>`
    SELECT composite::float8 AS composite, regime, macro_index::float8 AS macro, macro_regime
    FROM regime_snapshots ORDER BY date`;
  for (const r of rows) {
    expect(r.regime).toBe(classifyRegime(Number(r.composite)));
    expect(r.macro_regime).toBe(classifyRegime(Number(r.macro)));
  }
});

test("smoke fixture path (ensureSmokeSubjectFixtures) keeps smoke sparklines at >= 8 persisted points", async () => {
  await ensureSmokeSubjectFixtures("regime_thresholds_subj", "Threshold Subject", "2026-07-06");
  expect(await snapshotCount()).toBeGreaterThanOrEqual(8);
  const summary = await buildRegimeSummary("2026-07-06");
  expect(summary.history.length).toBeGreaterThanOrEqual(8);
});

test("backfillRegimeHistory writes NO synthetic rows in a process that is not the armed harness, whatever RM_ENV says", async () => {
  // The deployed runtime is a process that never armed backend/src/test-seam.ts.
  // This subprocess inherits the environment (DATABASE_URL points at this
  // test's own clean database) and is handed each retired env value in turn;
  // none of them opens the synthetic path.
  const [{ db }] = await sql<{ db: string }[]>`SELECT current_database() AS db`;
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${db}`;
  for (const rmEnv of ["prod", "stage", "smoke", "ephemeral", undefined]) {
    const env: Record<string, string> = { ...process.env as Record<string, string>, DATABASE_URL: url.toString() };
    if (rmEnv === undefined) delete env.RM_ENV; else env.RM_ENV = rmEnv;
    const proc = Bun.spawnSync(
      [process.execPath, "-e", `
        const { backfillRegimeHistory } = await import("./src/swarm/domain.ts");
        const { closeDb } = await import("./src/db/client.ts");
        await backfillRegimeHistory("2026-07-07");
        await closeDb();
        console.log("done");
      `],
      { cwd: join(import.meta.dir, ".."), env, stdout: "pipe", stderr: "pipe" },
    );
    if (proc.exitCode !== 0) throw new Error(`subprocess failed (${proc.exitCode}, RM_ENV=${rmEnv}): ${proc.stderr.toString()}`);
    expect(proc.stdout.toString()).toContain("done");
    expect(await snapshotCount()).toBe(0);
  }
}, 120_000);

test("buildRegimeSummary output carries method === REGIME_METHOD.id", async () => {
  await sql`INSERT INTO regime_snapshots (date, composite, regime, version) VALUES ('2026-07-08', 0.50, 'neutral', 'v5')`;
  const summary = await buildRegimeSummary("2026-07-08", 1);
  expect(summary.method).toBe(REGIME_METHOD.id);
});


