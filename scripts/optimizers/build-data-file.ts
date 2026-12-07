// Builds frontend/public/data/optimizers.json, the /optimizers page's fallback
// and download (issue 1738). It runs the portfolio backtests stage of a regime
// run (backend/src/analytics/portfolio-backtests.ts, issue 1767) under the v5
// row on issue 1766's committed fixture, packages/analyst-sdk/tests/fixtures/
// optimizers-page/ (the five price series), with the v5 labels of the committed
// lex-equity-golden outputs.json on the daily axis from its first day to its
// last. The file is shapeOptimizers of the element, so the fallback and
// GET /api/dashboards/optimizers show figures built by the same code.
//
// The file is not a ledger run: it has no `run`, and `regime_model.source`
// names the fixture instead of a run id.
//
//   bun scripts/optimizers/build-data-file.ts                 write the file
//   bun scripts/optimizers/build-data-file.ts --check [file]  exit 1 naming the first differing path
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { computePortfolioBacktests, type PortfolioBacktestsStageInput } from "../../backend/src/analytics/portfolio-backtests.ts";
import { REGIME_PORTFOLIO_BACKTESTS } from "../../backend/src/analytics/analyze/regime-versions.ts";
import { buildOutputArtifact } from "../../backend/src/analytics/output-snapshots.ts";
import { shapeOptimizers, type OptimizersSnapshot } from "../../packages/analyst-sdk/src/report/optimizers.ts";
import { servedComposite } from "../../packages/analyst-sdk/src/report/regime-snapshots.ts";
import type { Point } from "../../backend/src/analytics/types.ts";

const ROOT = join(import.meta.dir, "../..");
const FIXTURES = join(ROOT, "packages/analyst-sdk/tests/fixtures");
const PRICES = join(FIXTURES, "optimizers-page/prices.json");
const LEX_GOLDEN = join(FIXTURES, "lex-equity-golden/outputs.json");
export const DATA_FILE = join(ROOT, "frontend/public/data/optimizers.json");
const SOURCE = "fixture optimizers-page (csv-backups 2026-11-17T000000Z) and lex-equity-golden v5 labels";

/**
 * The data file: the served snapshot without its `run`. Its regime_model carries
 * both figures as GET /api/dashboards/optimizers serves them (issue 1798):
 * `compositeRank`, the element's frozen figure the label is cut on (the dial's
 * dot), and `composite`, the 1/n panel mean on the as-of day (the bowl's number),
 * servedComposite over the golden's panel indices on that day.
 */
export type OptimizersDataFile = Omit<OptimizersSnapshot, "run">;

/** The stage's input from the fixture: the golden's v5 labels on a full daily axis and the five stored price series. */
export function fixtureInput(): PortfolioBacktestsStageInput {
  const prices = JSON.parse(readFileSync(PRICES, "utf8")) as { keys: Record<string, string>; series: Record<string, [string, number][]> };
  const series = (id: string): Point[] => prices.series[prices.keys[id]!]!.map(([date, value]) => ({ date, value }));
  const golden = JSON.parse(readFileSync(LEX_GOLDEN, "utf8")) as {
    dates: string[];
    composite: { value: (number | null)[]; regime: (string | null)[] };
    panels: Record<string, { regime: (string | null)[] }>;
  };
  const at = new Map(golden.dates.map((d, i) => [d, i]));
  const dateAxis: string[] = [];
  for (let t = Date.parse(`${golden.dates[0]}T00:00:00Z`); t <= Date.parse(`${golden.dates.at(-1)}T00:00:00Z`); t += 86_400_000) dateAxis.push(new Date(t).toISOString().slice(0, 10));
  const on = <T>(s: (T | null)[]) => dateAxis.map((d) => (at.has(d) ? (s[at.get(d)!] ?? null) : null));
  return {
    methodology: "v5",
    dateAxis,
    regime: on(golden.composite.regime),
    composite: on(golden.composite.value).map((v) => (v === null ? NaN : v)),
    panelRegimes: Object.fromEntries(Object.entries(golden.panels).map(([p, s]) => [p, on(s.regime)])),
    prices: { btc: series("btc"), eth: series("eth"), sp500: series("sp500"), gld: series("gld"), cash: series("tbill3m") },
  };
}

/** The data file's content, built from the fixture. */
export function buildDataFile(): OptimizersDataFile {
  const element = computePortfolioBacktests(fixtureInput(), REGIME_PORTFOLIO_BACKTESTS.v5!);
  const { checksum } = buildOutputArtifact("portfolio_backtests", [element]);
  const composite = goldenComposite(element.regime_model.date, element.regime_model.composite);
  const { run: _run, ...snap } = shapeOptimizers(element, { checksum, run: { runId: "", artifactId: "", vintageId: null, methodology: element.methodology }, composite });
  return { ...snap, regime_model: { ...snap.regime_model, source: SOURCE } };
}

/** The served composite (the 1/n panel mean, servedComposite) of the golden's v5 row on `date`, whose stored figure is `rank`. */
export function goldenComposite(date: string, rank: number | null): number | null {
  const golden = JSON.parse(readFileSync(LEX_GOLDEN, "utf8")) as { dates: string[]; panels: Record<string, { index: (number | null)[] }> };
  const i = golden.dates.indexOf(date);
  if (i < 0) throw new RangeError(`the golden has no row on ${date}`);
  const at = (p: string) => golden.panels[p]?.index[i] ?? null;
  return servedComposite({ version: "v5", composite: rank, macroIndex: at("macro"), onchainIndex: at("onchain"), factorIndex: at("factor") }).composite;
}

/** The first path where two JSON values differ (numbers compared as doubles), or null when they are equal. */
export function firstDifference(a: unknown, b: unknown, path = "$"): string | null {
  if (typeof a === "number" && typeof b === "number") return Object.is(a, b) ? null : path;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const d = firstDifference(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    for (const k of keys) {
      const d = firstDifference((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return a === b ? null : path;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const built = buildDataFile();
  if (args[0] === "--check") {
    const file = args[1] ?? DATA_FILE;
    const diff = firstDifference(JSON.parse(readFileSync(file, "utf8")), built);
    if (diff) {
      console.error(`${file} differs from the build at ${diff}; run bun scripts/optimizers/build-data-file.ts`);
      process.exit(1);
    }
    console.log(`${file} equals the build from the fixture`);
  } else {
    writeFileSync(DATA_FILE, `${JSON.stringify(built)}\n`);
    console.log(`wrote ${DATA_FILE}`);
  }
}
