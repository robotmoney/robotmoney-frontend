// Release evidence for issue 1767, outside CI (CI has no csv-backups access):
// the backend's portfolio backtests stage, on the stored prices, gives the
// workbench golden of experiment-lex-equity-lucky-rev exactly.
//
//   RM_CSV_BACKUPS_DIR=<a csv-backups checkout> bun run backend/scripts/portfolio-backtests-golden-check.ts --golden <workbench outputs.json>
//
// It reads the five price keys (research:BTC-USD, backtest:ETH-USD,
// backtest:^GSPC, yahoo:GLD, backtest:DTB3) from backup 2026-11-17T000000Z
// (csv-backups commit 92b93077) with latestStoredSeries, cut at 2026-11-16.
// The labels are the v5 labels of the committed
// packages/analyst-sdk/tests/fixtures/lex-equity-golden/outputs.json on the
// daily axis from its first day to its last (a day it does not serve has no
// label). It runs the backend stage module (computePortfolioBacktests) under
// REGIME_PORTFOLIO_BACKTESTS.v5 and compares the element's `backtest` and
// `optimizers` blocks with the golden's, every number equal as a double. It
// prints the golden's SHA-256, and exits 0 when both blocks are equal, 1
// naming the first differing path, 2 on a usage error.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openBackupsDir } from "../../packages/analyst-sdk/bin/backups-dir.ts";
import { latestStoredSeries } from "../../packages/analyst-sdk/src/archive/reader.ts";
import { sha256Hex } from "../src/analytics/run-ledger.ts";
import { REGIME_PORTFOLIO_BACKTESTS } from "../src/analytics/analyze/regime-versions.ts";
import { PORTFOLIO_PRICE_KEYS, computePortfolioBacktests, type PortfolioPriceName } from "../src/analytics/portfolio-backtests.ts";
import type { Point } from "../src/analytics/types.ts";

const BACKUP = "2026-11-17T000000Z";
const LAST_DAY = "2026-11-16";
const LABELS = join(import.meta.dir, "../../packages/analyst-sdk/tests/fixtures/lex-equity-golden/outputs.json");

/** The first path at which `a` and `b` differ (numbers compared as doubles), or null when they are equal. */
export function firstDifference(a: unknown, b: unknown, path = "$"): string | null {
  if (typeof a === "number" && typeof b === "number") return a === b || (Number.isNaN(a) && Number.isNaN(b)) ? null : `${path}: ${a} against ${b}`;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b ? null : `${path}: ${JSON.stringify(a)} against ${JSON.stringify(b)}`;
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: an ${Array.isArray(a) ? "array" : "object"} against an ${Array.isArray(b) ? "array" : "object"}`;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  for (const k of ka) if (!Object.hasOwn(b, k)) return `${path}.${k}: present against absent`;
  for (const k of kb) if (!Object.hasOwn(a, k)) return `${path}.${k}: absent against present`;
  for (const k of ka) {
    const d = firstDifference((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], Array.isArray(a) ? `${path}[${k}]` : `${path}.${k}`);
    if (d !== null) return d;
  }
  return null;
}

function main(): number {
  const root = process.env.RM_CSV_BACKUPS_DIR;
  const at = process.argv.indexOf("--golden");
  const goldenPath = at >= 0 ? process.argv[at + 1] : undefined;
  if (!root || !goldenPath) {
    console.error("usage: RM_CSV_BACKUPS_DIR=<csv-backups checkout> bun run backend/scripts/portfolio-backtests-golden-check.ts --golden <workbench outputs.json>");
    return 2;
  }
  const goldenBytes = readFileSync(goldenPath);
  console.log(`golden ${goldenPath} sha256 ${sha256Hex(new Uint8Array(goldenBytes))}`);
  const golden = JSON.parse(goldenBytes.toString("utf8")) as { backtest?: unknown; optimizers?: unknown };

  const archive = openBackupsDir(root, BACKUP);
  const names = Object.keys(PORTFOLIO_PRICE_KEYS) as PortfolioPriceName[];
  const stored = latestStoredSeries(archive, names.map((n) => PORTFOLIO_PRICE_KEYS[n].storageKey), { notAfter: LAST_DAY });
  const prices = Object.fromEntries(names.map((n) => [n, stored[PORTFOLIO_PRICE_KEYS[n].storageKey]!])) as Record<PortfolioPriceName, Point[]>;

  const labels = JSON.parse(readFileSync(LABELS, "utf8")) as { dates: string[]; composite: { value: (number | null)[]; regime: (string | null)[] }; panels: Record<string, { regime: (string | null)[] }> };
  const index = new Map(labels.dates.map((d, i) => [d, i]));
  const dateAxis: string[] = [];
  for (let t = Date.parse(`${labels.dates[0]}T00:00:00Z`); t <= Date.parse(`${labels.dates.at(-1)}T00:00:00Z`); t += 86_400_000) dateAxis.push(new Date(t).toISOString().slice(0, 10));
  const on = <T>(s: (T | null)[]) => dateAxis.map((d) => (index.has(d) ? (s[index.get(d)!] ?? null) : null));

  const element = computePortfolioBacktests(
    {
      methodology: "v5",
      dateAxis,
      regime: on(labels.composite.regime),
      composite: on(labels.composite.value).map((v) => (v === null ? NaN : v)),
      panelRegimes: Object.fromEntries(Object.entries(labels.panels).map(([p, s]) => [p, on(s.regime)])),
      prices,
    },
    REGIME_PORTFOLIO_BACKTESTS.v5!,
  );
  // Numbers compared as doubles: both sides through one JSON round trip.
  const mine = JSON.parse(JSON.stringify({ backtest: element.backtest, optimizers: element.optimizers })) as Record<string, unknown>;
  for (const block of ["backtest", "optimizers"] as const) {
    const d = firstDifference(mine[block], golden[block], `$.${block}`);
    if (d !== null) {
      console.error(`differs at ${d}`);
      return 1;
    }
  }
  console.log(`backtest and optimizers blocks equal the golden, every number as a double (${element.asof})`);
  return 0;
}

if (import.meta.main) process.exit(main());
