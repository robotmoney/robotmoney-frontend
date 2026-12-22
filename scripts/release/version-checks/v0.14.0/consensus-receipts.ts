// Q40-consensus-receipts/C28-consensus-receipts (issue 1938; PRs 1931, 1940 and 1949): the api's boot sweep wrote the
// five consensus receipts that production's judged sessions lacked. Read-only: swarm_sessions and
// swarm_consensus_receipts as rm_readonly.
//
// WHAT IT REQUIRES of each of the five sessions: one receipt whose own `created_at` equals the session's
// `published_at` to the second, the instant the fixed publish path would have stamped (consensus-receipt.ts
// secondsUtc truncates).
//
// IT POLLS. The sweep starts in the background after the api binds its port, so a receipt may land after READY. The
// check reads again until every session passes, and gives up at POLL_CAP_MS.
import type { VersionCheck, VersionCheckResult } from "../../version-check.ts";
import type { Db } from "../v0.13.0/_ledger.ts";

/** The first eight characters of each session id, as issue 1938 names them. */
export const SESSIONS = ["ef458289", "ab80e498", "c866b2e9", "e3218999", "fff0a2fd"] as const;
export const POLL_CAP_MS = 180_000;
export const POLL_INTERVAL_MS = 10_000;

/** One session joined to its receipt; `createdAt` is null with no receipt. Times are ISO 8601 in UTC, to the second. */
export interface ReceiptRow { readonly id: string; readonly publishedAt: string | null; readonly createdAt: string | null }

/** PURE. Why a session's receipt is missing or stamped at another time, each problem naming the session; empty when none is. */
export function receiptGaps(rows: readonly ReceiptRow[]): string[] {
  const out: string[] = [];
  for (const prefix of SESSIONS) {
    const mine = rows.filter((r) => r.id.startsWith(`${prefix}-`));
    if (mine.length === 0) out.push(`session ${prefix}: the database holds no such session`);
    else if (mine.length > 1) out.push(`session ${prefix}: ${mine.length} rows match, not one session with one receipt`);
    else if (mine[0]!.createdAt === null) out.push(`session ${prefix}: no consensus receipt`);
    else if (mine[0]!.createdAt !== mine[0]!.publishedAt) out.push(`session ${prefix}: the receipt's created_at is ${mine[0]!.createdAt}, not the session's published_at ${mine[0]!.publishedAt ?? "(null)"}`);
  }
  return out;
}

export async function readReceipts(db: Db): Promise<ReceiptRow[]> {
  return db.query<ReceiptRow>(
    `SELECT s.id::text AS id,
            to_char(date_trunc('second', s.published_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "publishedAt",
            rc.receipt->>'created_at' AS "createdAt"
       FROM swarm_sessions s LEFT JOIN swarm_consensus_receipts rc ON rc.session_id = s.id
      WHERE left(s.id::text, 8) IN (${SESSIONS.map((s) => `'${s}'`).join(", ")}) ORDER BY s.published_at`,
  );
}

/** Read until every session passes or `capMs` is spent. */
export async function pollReceipts(db: Db, capMs = POLL_CAP_MS, intervalMs = POLL_INTERVAL_MS, sleep: (ms: number) => Promise<unknown> = Bun.sleep): Promise<VersionCheckResult> {
  for (let waited = 0; ; waited += intervalMs) {
    const rows = await readReceipts(db);
    const problems = receiptGaps(rows);
    if (problems.length === 0 || waited + intervalMs > capMs) return { found: { sessions: rows, waitedMs: waited }, problems };
    await sleep(intervalMs);
  }
}

export default (async (ctx) => pollReceipts(await ctx.db())) satisfies VersionCheck;
