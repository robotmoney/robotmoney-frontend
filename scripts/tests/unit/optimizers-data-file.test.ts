// Issue 1738: frontend/public/data/optimizers.json, the /optimizers page's
// fallback and download, is what scripts/optimizers/build-data-file.ts builds:
// issue 1767's stage under the v5 row on issue 1766's committed fixture
// (packages/analyst-sdk/tests/fixtures/optimizers-page/) and the v5 labels of
// the lex-equity-golden outputs.json, shaped by shapeOptimizers. Every number
// is equal as a double, and every key path of the file is a key path of the
// served OptimizersSnapshot. `--check` exits 0 on the committed file and exits
// 1 naming the first differing path on a copy with one number changed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDataFile, DATA_FILE, firstDifference, fixtureInput } from "../../optimizers/build-data-file.ts";
import { computePortfolioBacktests } from "../../../backend/src/analytics/portfolio-backtests.ts";
import { REGIME_PORTFOLIO_BACKTESTS } from "../../../backend/src/analytics/analyze/regime-versions.ts";
import { shapeOptimizers } from "../../../packages/analyst-sdk/src/report/optimizers.ts";

const ROOT = join(import.meta.dir, "../../..");
const SCRIPT = join(ROOT, "scripts/optimizers/build-data-file.ts");

/** The top-level keys of OptimizersSnapshot, `run` and the optional `backtests` aside. */
const SNAPSHOT_KEYS = ["asof", "rebalance_date", "snapshot_id", "cost_bps", "label_share", "assets", "volatility_1y", "covariance_1y", "covariance_full", "expected_return", "cash_rate", "regime_model", "regime", "benchmarks", "engines"];

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
/** Every key path of a JSON value with its JSON type; an array's elements share the path `[]`. */
function keyPaths(v: Json, path = "$", out = new Map<string, string>()): Map<string, string> {
  out.set(path, v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  if (Array.isArray(v)) for (const x of v) keyPaths(x, `${path}[]`, out);
  else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) keyPaths(x, `${path}.${k}`, out);
  return out;
}

const run = (...args: string[]) => Bun.spawnSync(["bun", SCRIPT, ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });

let file: Json;
let dir: string;
beforeAll(() => {
  file = JSON.parse(readFileSync(DATA_FILE, "utf8"));
  dir = mkdtempSync(join(tmpdir(), "optimizers-data-file-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("frontend/public/data/optimizers.json is the build from the fixture (issue 1738)", () => {
  test("the file deep-equals the build, every number equal as a double", () => {
    const built = buildDataFile() as unknown as Json;
    expect(firstDifference(file, built)).toBeNull();
    // toEqual compares numbers with Object.is.
    expect(file).toEqual(built);
  });

  test("every key path of the file is in OptimizersSnapshot's shape", () => {
    const element = computePortfolioBacktests(fixtureInput(), REGIME_PORTFOLIO_BACKTESTS.v5!);
    // Issue 1798: the route serves the line's panel mean as composite; any number stands in for it here.
    const served = shapeOptimizers(element, { checksum: "0".repeat(64), run: { runId: "1", artifactId: "1", vintageId: null, methodology: "v5" }, composite: 0.5 }) as unknown as Json;
    const shape = keyPaths(served);
    const extra = [...keyPaths(file)].filter(([p, t]) => shape.get(p) !== t).map(([p, t]) => `${p}: ${t} against ${shape.get(p) ?? "absent"}`);
    expect(extra).toEqual([]);
    expect(Object.keys(file as object)).toEqual(SNAPSHOT_KEYS);
    expect((file as any).regime_model.name).toBe("v5");
  });

  test("regime_model carries the composite (the 1/n panel mean) and compositeRank (the frozen label series), as the route serves them (issue 1798)", () => {
    const element = computePortfolioBacktests(fixtureInput(), REGIME_PORTFOLIO_BACKTESTS.v5!);
    const m = (file as any).regime_model;
    expect(m.compositeRank).toBe(element.regime_model.composite);
    // The golden's own 1/n mean on its last day (daily_record.mean_1n), equal as a double.
    expect(m.composite).toBe(0.3699670910323059);
    expect(m.composite).not.toBe(m.compositeRank);
  });

  test("--check exits 0 on the committed file", () => {
    const r = run("--check");
    expect({ code: r.exitCode, err: r.stderr.toString() }).toEqual({ code: 0, err: "" });
  });

  test("--check exits 1 naming the first differing path on a copy with one number changed", () => {
    const copy = structuredClone(file) as any;
    copy.engines[2].stats.sharpe += 1e-12;
    const path = join(dir, "optimizers.json");
    writeFileSync(path, JSON.stringify(copy));
    const r = run("--check", path);
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("$.engines[2].stats.sharpe");
  });
});
