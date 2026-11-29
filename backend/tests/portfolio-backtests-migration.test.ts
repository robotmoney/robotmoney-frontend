// Migration 0137 adds the artifact kind `portfolio_backtests` (issue 1767): the
// portfolio backtests a run of a version with a REGIME_PORTFOLIO_BACKTESTS row
// (v5) freezes.
//
//   * On a database as it was before 0137 (the CHECK of 0136, restored here)
//     the kind is refused. After 0137 it is accepted with natural_keys NULL:
//     rm_analytics_output_natural_keys is unchanged and names no such kind.
//   * Every kind accepted before is still accepted, and an unknown kind is
//     still refused. A second run of the file changes nothing.
//   * A terminal run package that carries portfolioBacktests for a v4 run is a
//     400 from POST /api/analytics/run-packages, and writes no row.
import { beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import { ROUTES } from "@robotmoney/contract";
import { parseMigrationHeader } from "../src/db/schema-compat.ts";
import { beginRun } from "../src/analytics/store/run-ledger-store.ts";
import { handleAnalytics } from "../src/api/routes/analytics.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { provisionAnalyticsToken } from "./support/automation-auth.ts";

useCleanDatabase(import.meta.file);

const FILE = "0137_portfolio_backtests_artifact.sql";
const M0137 = readFileSync(join(import.meta.dir, "..", "migrations", FILE), "utf8");
const CHECK = "analytics_output_snapshots_artifact_kind_check";
const BEFORE_0137 = `ALTER TABLE analytics_output_snapshots DROP CONSTRAINT ${CHECK};
ALTER TABLE analytics_output_snapshots ADD CONSTRAINT ${CHECK}
  CHECK (artifact_kind IN ('regime_snapshots', 'regime_beside_snapshots', 'research_signals', 'warnings', 'logs', 'exceptions'));`;

async function asOwner(text: string): Promise<void> {
  const db = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  try {
    await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL ROLE rm_owner");
      await tx.unsafe(text);
    });
  } finally {
    await db.end({ timeout: 5 });
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

async function newRun(versionLabel = "v5", asof = "2026-11-20"): Promise<string> {
  const { runId } = await beginRun({
    runKey: crypto.randomUUID(),
    asof,
    toolId: "regime",
    sourceLabel: "fixture",
    methodology: { toolId: "regime", versionLabel, config: { issue: 1767, regimeVersion: versionLabel } },
    buildIdentity: "issue-1767-migration-test",
  });
  return runId;
}

async function insertArtifact(runId: string, kind: string, payload: string): Promise<string[] | null> {
  const [row] = await fixtureDb<{ natural_keys: string[] | null }[]>`
    INSERT INTO analytics_output_snapshots (run_id, artifact_kind, payload_bytes, checksum)
    VALUES (${runId}::bigint, ${kind}, ${Buffer.from(payload)}, ${sha256(payload)})
    RETURNING natural_keys`;
  return row!.natural_keys;
}

const checkDefinition = async (): Promise<string> =>
  (await fixtureDb<{ def: string }[]>`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = ${CHECK}`)[0]!.def;

const ELEMENT = JSON.stringify([{ asof: "2026-11-20", methodology: "v5", backtest: {}, optimizers: {}, regime: [], regime_model: { date: "2026-11-20", state: null, composite: null } }]);
const ROWS = JSON.stringify([{ date: "2026-11-20", composite: 0.7, regime: "risk_on", version: "v5" }]);

describe("migration 0137: the artifact kind portfolio_backtests", () => {
  test("the header declares compat additive, and the file bounds its lock wait and replaces only the kind list", () => {
    expect(parseMigrationHeader(FILE, M0137)).toMatchObject({ filename: FILE, compat: "additive", metadataVersion: 1 });
    expect(M0137).toContain("SET LOCAL lock_timeout = '2s';");
    expect(M0137).toContain("NOT VALID");
    expect(M0137).toContain(`VALIDATE CONSTRAINT ${CHECK}`);
    const statements = M0137.split("\n").filter((l) => !l.trimStart().startsWith("--")).join("\n");
    expect(statements.match(/\bDROP\b/g)!.length).toBe(1);
    for (const forbidden of ["DELETE", "UPDATE ", "TRUNCATE", "INSERT", "DROP TABLE", "DROP COLUMN", "ALTER COLUMN", "FUNCTION"]) expect(statements.includes(forbidden)).toBe(false);
  });

  test("before 0137 the kind is refused; after it a portfolio_backtests artifact is accepted with natural_keys NULL", async () => {
    await asOwner(BEFORE_0137);
    expect(await checkDefinition()).not.toContain("portfolio_backtests");
    const run = await newRun();
    await expect(insertArtifact(run, "portfolio_backtests", ELEMENT)).rejects.toThrow(/violates check constraint/);

    await asOwner(M0137);

    expect(await checkDefinition()).toBe(
      "CHECK ((artifact_kind = ANY (ARRAY['regime_snapshots'::text, 'regime_beside_snapshots'::text, 'research_signals'::text, 'warnings'::text, 'logs'::text, 'exceptions'::text, 'portfolio_backtests'::text])))",
    );
    const [{ convalidated }] = await fixtureDb<{ convalidated: boolean }[]>`SELECT convalidated FROM pg_constraint WHERE conname = ${CHECK}`;
    expect(convalidated).toBe(true);
    expect(await insertArtifact(run, "portfolio_backtests", ELEMENT)).toBeNull();
  });

  test("every kind accepted before is still accepted, and an unknown kind is refused", async () => {
    const run = await newRun();
    expect(await insertArtifact(run, "regime_snapshots", ROWS)).toEqual(["2026-11-20"]);
    expect(await insertArtifact(run, "regime_beside_snapshots", ROWS)).toEqual(["2026-11-20"]);
    const research = JSON.stringify([{ key: "channel-divergence", date: "2026-11-20", payload: { title: "t" } }]);
    expect((await insertArtifact(run, "research_signals", research))!.length).toBe(1);
    for (const kind of ["warnings", "logs", "exceptions"]) expect(await insertArtifact(run, kind, "[]")).toBeNull();
    for (const bad of ["portfolio_backtest", "optimizers", "", "PORTFOLIO_BACKTESTS"]) {
      await expect(insertArtifact(run, bad, ELEMENT)).rejects.toThrow(/violates check constraint/);
    }
  });

  test("a second run of the file changes nothing", async () => {
    await asOwner(M0137);
    const once = await checkDefinition();
    await asOwner(M0137);
    expect(await checkDefinition()).toBe(once);
  });
});

describe("POST /api/analytics/run-packages and portfolioBacktests (issue 1767)", () => {
  let TOKEN = "";
  beforeAll(async () => {
    TOKEN = await provisionAnalyticsToken();
  });
  const post = (body: unknown) => {
    const r = new Request(`http://x${ROUTES.analytics.runPackage}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
    return handleAnalytics(r, new URL(r.url));
  };
  const pkg = (runId: string, asof: string, extra: Record<string, unknown> = {}) => ({
    package: { runId, asof, status: "succeeded", regimeSnapshots: [], researchSignals: [], reportBase64: Buffer.from("{}").toString("base64"), ...extra },
  });
  const rowsOf = async (runId: string) => (await fixtureDb<{ n: number }[]>`SELECT count(*)::int AS n FROM analytics_output_snapshots WHERE run_id = ${runId}::bigint`)[0]!.n
    + (await fixtureDb<{ n: number }[]>`SELECT count(*)::int AS n FROM analytics_report_snapshots WHERE run_id = ${runId}::bigint`)[0]!.n;

  test("a package that carries portfolioBacktests for a v4 run is a 400 that writes no row", async () => {
    const run = await newRun("v4", "2026-11-21");
    const res = await post(pkg(run, "2026-11-21", { portfolioBacktests: JSON.parse(ELEMENT) }));
    expect(res!.status).toBe(400);
    expect(String((res!.body as { error: string }).error)).toContain("computes no portfolio backtests");
    expect(await rowsOf(run)).toBe(0);
    // The same run's package without the field is accepted.
    const ok = await post(pkg(run, "2026-11-21"));
    expect(ok!.status).toBe(200);
    expect(await rowsOf(run)).toBeGreaterThan(0);
  });

  test("a v5 run's package freezes the field as one portfolio_backtests artifact; a malformed field is a 400", async () => {
    const run = await newRun("v5", "2026-11-22");
    expect((await post(pkg(run, "2026-11-22", { portfolioBacktests: [] })))!.status).toBe(400);
    expect((await post(pkg(run, "2026-11-22", { portfolioBacktests: [1] })))!.status).toBe(400);
    expect(await rowsOf(run)).toBe(0);
    const res = await post(pkg(run, "2026-11-22", { portfolioBacktests: JSON.parse(ELEMENT) }));
    expect(res!.status).toBe(200);
    const kinds = await fixtureDb<{ artifact_kind: string; natural_keys: string[] | null }[]>`
      SELECT artifact_kind, natural_keys FROM analytics_output_snapshots WHERE run_id = ${run}::bigint ORDER BY id`;
    expect(kinds.map((k) => k.artifact_kind)).toEqual(["regime_snapshots", "regime_beside_snapshots", "research_signals", "portfolio_backtests"]);
    expect(kinds[3]!.natural_keys).toBeNull();
  });
});
