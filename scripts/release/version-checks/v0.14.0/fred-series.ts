// Q34b-fred-series (issue 1927, PR 1932): FRED refused the producer's fetches from 2026-12-19, so every observation it
// published since then is missing. An observation is dated before it is published: days before for a daily series,
// months before for a quarterly one, so the missing rows start well before 2026-12-19. The first producer run of this
// release reads each whole series from ALFRED and fills the gap. Read-only: source_value_versions as rm_readonly, and one keyless ALFRED GET per series, the request the producer
// makes.
//
// WHAT IT REQUIRES: every FRED series the producer reads has a stored row for every observation date ALFRED serves
// after COMPARE_AFTER, and for the newest date it serves, however old that is. A producer run stores all of them: it
// makes the same request, from 2010-01-01, and the ledger writes a row for each served date it does not hold. The check
// fails too when ALFRED cannot be read or serves no row, because nothing is then proven.
//
// WHEN TO RUN IT. After a producer run on this release: on stage after Q34a-analytics-load, on production as a report
// after the first regime run. A date ALFRED publishes after that run reads as a gap until the next run.
import { LEDGER_EXTRA_KEYS } from "../../../../packages/analyst-sdk/src/extras.ts";
import { collectionRegistry } from "../../../../packages/analyst-sdk/src/extract/collected-series.ts";
import { fetchFred } from "../../../../packages/analyst-sdk/src/extract/fred.ts";
import type { VersionCheck, VersionCheckResult } from "../../version-check.ts";
import { type Db, lit } from "../v0.13.0/_ledger.ts";

/**
 * Observation dates after this one are compared. It is seven weeks before FRED's first refusal (2026-12-19), which covers
 * the publication lag of the daily, weekly and monthly series. The newest-date rule covers a quarterly series.
 */
export const COMPARE_AFTER = "2026-10-31";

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

/** PURE. The served dates that must be stored: each one after COMPARE_AFTER, and the newest whatever its date. */
export function requiredDates(served: readonly string[]): string[] {
  const newest = [...served].sort().at(-1);
  return served.filter((d) => d > COMPARE_AFTER || d === newest);
}

/** PURE. One problem per required date with no stored row. */
export function gapProblems(series: FredSeries, required: readonly string[], stored: ReadonlySet<string>): string[] {
  return required.filter((d) => !stored.has(d)).map((d) => `${series.symbol} (${series.storageKey}): no stored row for ${d}, which ALFRED serves`);
}

export async function checkSeries(db: Db, servedDates: (symbol: string) => Promise<string[]>): Promise<VersionCheckResult> {
  const all = await Promise.all(producerFredSeries().map(async (s) => {
    try {
      const required = requiredDates(await servedDates(s.symbol));
      return { ...s, required, error: required.length === 0 ? "ALFRED serves no row" : null };
    } catch (error) {
      return { ...s, required: [], error: `ALFRED could not be read: ${error instanceof Error ? error.message : String(error)}` };
    }
  }));
  const from = all.flatMap((s) => s.required).sort()[0] ?? COMPARE_AFTER;
  const rows = await db.query<{ key: string; date: string }>(
    `SELECT DISTINCT source_key AS key, market_date::text AS date FROM source_value_versions
      WHERE source_key IN (${all.map((s) => lit(s.storageKey)).join(", ")}) AND market_date >= ${lit(from)}`,
  );
  const series = all.map((s) => ({ ...s, stored: rows.filter((r) => r.key === s.storageKey).map((r) => r.date).sort() }));
  return {
    found: { after: COMPARE_AFTER, series },
    problems: series.flatMap((s) => (s.error !== null ? [`${s.symbol} (${s.storageKey}): ${s.error}`] : gapProblems(s, s.required, new Set(s.stored)))),
  };
}

export default (async (ctx) => checkSeries(await ctx.db(), async (symbol) => (await fetchFred(symbol)).map((p) => p.date))) satisfies VersionCheck;
