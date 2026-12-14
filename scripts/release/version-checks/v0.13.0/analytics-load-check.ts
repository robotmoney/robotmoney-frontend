// Q34a-analytics-load-check (stage only, no production twin; issue 1829's stage proof, moved to tracking issue 1860):
// during a scheduled analytics run on stage, no request to the producer's three slow routes took 5 s or more:
// GET /api/analytics/raw-history, GET /api/analytics/committed-inputs and POST /api/analytics/vintages. At the v0.12.0
// production soak these took 7 to 22 s (issue 1829's table); PR 1858 fixes them.
//
// WHAT IT READS. No log of its own: the receipt the template's Q34a-analytics-load wrote in the same run directory
// (scripts/release/analytics-load-check.ts, `analytics-load-check.json`, passed here as --receipt-dir). That step
// waits for the next scheduled research run the analytics-producer's own cron names, reads the api log for its window
// and lists one row per route the api logged as slow (5 s and over; the api logs only slow requests and refusals). It
// fails on any slow request on any route, and an agent may accept that failure with an issue (release-runbooks.md §4).
// This step keeps 1829's proof apart: it passes only when the window followed a real tick and none of the three routes
// logged a slow request or a db_saturated refusal, whatever an acceptance of the wider step covered.
//
// WHY NO PRODUCTION TWIN. Q34a-analytics-load is stage-only (no production receipt to read), and stage carries
// production's dump and connection budget, which is the load 1829 measured. Production's C16-log-verdict and the soak's
// R8.u grade the same slow-request lines after the cutover.
//
// WHAT IT REQUIRES:
//   - <receipt dir>/analytics-load-check.json exists and is that step's receipt;
//   - its window is set and it does not report "the tick logged no regime asof line" (the window followed a tick);
//   - no row for the three routes (query string dropped) counts a request or a db_saturated answer.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NO_REGIME_ASOF } from "../../analytics-load-check.ts";
import type { VersionCheck } from "../../version-check.ts";
import { isObject, jsonOf } from "./_ledger.ts";

/** The routes issue 1829 names: the producer's reads and the vintage freeze, by path without the query. */
export const ROUTES_1829 = ["/api/analytics/raw-history", "/api/analytics/committed-inputs", "/api/analytics/vintages"] as const;
export const RECEIPT = "analytics-load-check.json";

/** PURE. Why the receipt does not show 0 slow requests to the three routes during a scheduled run; empty when it does. */
export function routeProblems(receipt: unknown): string[] {
  if (!isObject(receipt) || receipt.step !== "analytics-load-check" || !Array.isArray(receipt.rows)) return [`${RECEIPT} is not Q34a-analytics-load's receipt (step analytics-load-check with rows)`];
  const out: string[] = [];
  if (!isObject(receipt.window)) out.push(`${RECEIPT} names no window: it graded a saved log, not a scheduled run`);
  if (Array.isArray(receipt.problems) && receipt.problems.includes(NO_REGIME_ASOF)) out.push(`${RECEIPT}: ${NO_REGIME_ASOF}, so its window followed no complete scheduled run`);
  for (const r of receipt.rows as unknown[]) {
    if (!isObject(r) || typeof r.route !== "string") continue;
    const path = r.route.split("?")[0]!;
    if (!(ROUTES_1829 as readonly string[]).includes(path)) continue;
    const count = Number(r.count ?? 0), saturated = Number(r.saturated ?? 0);
    if (count > 0) out.push(`${path}: ${count} request(s) took 5 s or more during the scheduled run (max ${(Number(r.maxMs ?? 0) / 1000).toFixed(1)} s)`);
    if (saturated > 0) out.push(`${path}: ${saturated} request(s) answered 503 db_saturated during the scheduled run`);
  }
  return out;
}

export default (async (ctx) => {
  if (ctx.receiptDir === undefined || ctx.receiptDir === "-") return { found: {}, problems: ["the step passes no --receipt-dir, so Q34a-analytics-load's receipt cannot be read"] };
  const path = join(ctx.receiptDir, RECEIPT);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { found: { receipt: path }, problems: [`${path} is missing: Q34a-analytics-load wrote no receipt in this run`] };
  }
  const receipt = jsonOf(text);
  const rows = isObject(receipt) && Array.isArray(receipt.rows) ? (receipt.rows as unknown[]).filter(isObject).filter((r) => (ROUTES_1829 as readonly string[]).includes(String(r.route).split("?")[0]!)) : [];
  return { found: { receipt: path, window: isObject(receipt) ? (receipt.window ?? null) : null, rows1829: rows }, problems: routeProblems(receipt) };
}) satisfies VersionCheck;
