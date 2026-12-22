// Q34b-fred-series (issue 1927, PR 1932): FRED refused the producer's fetches from 2026-12-19, so its series stopped
// at 2026-12-18 or earlier. The first producer run of this release reads each whole series from ALFRED and fills the
// gap. Read-only: source_value_versions as rm_readonly, and one keyless ALFRED GET per series, the request the producer
// makes.
//
// WHAT IT REQUIRES: every FRED series the producer reads has a stored row for every date ALFRED serves after
// GAP_AFTER. It fails too when ALFRED cannot be read, because nothing is then proven.
//
// WHEN TO RUN IT. After a producer run on this release: on stage after Q34a-analytics-load, on production as a report
// after the first regime run. A date ALFRED publishes after that run reads as a gap until the next run.
import { LEDGER_EXTRA_KEYS } from "../../../../packages/analyst-sdk/src/extras.ts";
import { collectionRegistry } from "../../../../packages/analyst-sdk/src/extract/collected-series.ts";
import { fetchFred } from "../../../../packages/analyst-sdk/src/extract/fred.ts";
import type { VersionCheck, VersionCheckResult } from "../../version-check.ts";
import { type Db, lit } from "../v0.13.0/_ledger.ts";

/** The last date before FRED's refusals: a stored gap can only start after it. */
export const GAP_AFTER = "2026-12-18";

export interface FredSeries { readonly symbol: string; readonly storageKey: string }

/**
 * The FRED series the producer reads and the key each is stored under: the regime registry and its collected series,
 * the backtest's T-bill, and the two research series backend/src/analytics/access/data-source.ts names inline (the
 * unit test holds those two equal to that file).
 */
export function producerFredSeries(): FredSeries[] {
  const registry = collectionRegistry().filter((s) => s.source === "fred").map((s) => ({ symbol: s.series as string, storageKey: `raw_indicator_history:${s.id}` }));
  const extras = Object.values(LEDGER_EXTRA_KEYS).filter((x) => x.provider === "fred").map((x) => ({ symbol: x.symbol, storageKey: x.ledgerKey }));
  return [...registry, ...extras, { symbol: "BOGZ1FL663067003Q", storageKey: "research:MARGIN" }, { symbol: "UMCSENT", storageKey: "research:CONF" }];
}

/** PURE. The dates a series is served for after GAP_AFTER with no stored row, one problem per date. */
export function gapProblems(series: FredSeries, served: readonly string[], stored: ReadonlySet<string>): string[] {
  return served.filter((d) => d > GAP_AFTER && !stored.has(d)).map((d) => `${series.symbol} (${series.storageKey}): no stored row for ${d}, which ALFRED serves`);
}

export async function checkSeries(db: Db, servedDates: (symbol: string) => Promise<string[]>): Promise<VersionCheckResult> {
  const all = producerFredSeries();
  const rows = await db.query<{ key: string; date: string }>(
    `SELECT DISTINCT source_key AS key, market_date::text AS date FROM source_value_versions
      WHERE source_key IN (${all.map((s) => lit(s.storageKey)).join(", ")}) AND market_date > '${GAP_AFTER}'`,
  );
  const results = await Promise.all(all.map(async (s) => {
    const stored = new Set(rows.filter((r) => r.key === s.storageKey).map((r) => r.date));
    try {
      const served = (await servedDates(s.symbol)).filter((d) => d > GAP_AFTER);
      return { ...s, served, stored: [...stored].sort(), problems: gapProblems(s, served, stored) };
    } catch (error) {
      return { ...s, served: null, stored: [...stored].sort(), problems: [`${s.symbol} (${s.storageKey}): ALFRED could not be read: ${error instanceof Error ? error.message : String(error)}`] };
    }
  }));
  return { found: { after: GAP_AFTER, series: results.map(({ problems: _p, ...r }) => r) }, problems: results.flatMap((r) => r.problems) };
}

export default (async (ctx) => checkSeries(await ctx.db(), async (symbol) => (await fetchFred(symbol)).map((p) => p.date))) satisfies VersionCheck;
