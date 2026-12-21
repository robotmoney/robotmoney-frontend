// THE BOOT RECEIPT SWEEP (issue 1938).
//
// A `judged` session is owed a consensus receipt. Finalize publishes the
// session and then asks for the receipt in the same scheduler call
// (`finalizeAndAttest`, api/routes/swarm-admin.ts). When the receipt was
// refused by a code defect (issue 1885: the 1.0 `release_safety` rule), the
// session stayed published and receiptless, and nothing asked again: the
// missing-receipt report (receipt-gap.ts) only names such a session for seven
// days.
//
// A receipt is assembled in JS from stored rows and canonicalized, so a SQL
// migration cannot rebuild it. The repair is code the running api executes:
// once per boot, after the port is bound, this sweep makes the same call
// finalize makes for each such session, stamping the receipt with the
// session's own `published_at` so the bytes are the ones the fixed publish
// path would have written. A code fix ships by a deploy, and a deploy boots
// the api, so the next boot heals what the fix made acceptable.
//
// IDEMPOTENT BY CONSTRUCTION. A session is found by the ABSENCE of its receipt
// row, and `publishConsensusReceipt` keeps the first row on a repeat
// (`ON CONFLICT (session_id) DO NOTHING`, migration 0042 refuses an UPDATE).
// A concurrent finalize that wins the insert leaves the sweep's call writing
// nothing and auditing nothing (admin.ts audits only the call that inserted).
import { sql as defaultSql, type DbHandle } from "../db/client.ts";
import { on, registerQuery } from "../db/registry.ts";
import { publishConsensusReceiptAdmin } from "./admin.ts";

/** At most this many sessions per boot, oldest first; the rest wait for the next boot. */
export const RECEIPT_SWEEP_LIMIT = 200;

/** The actor `finalizeAndAttest` uses, so the audit trail reads as the scheduler's own publish. */
const SWEEP_ACTOR = "system-scheduler";

const API_ENTRY = "src/api/index";

// The scan as the registry execution test runs it. It reads two relations, so
// it declares twice, and each declaration carries the scan as its probe.
const SCAN_PROBE = {
  statement: `
    SELECT s.id, s.published_at, count(*) OVER ()::int AS total
      FROM swarm_sessions s
     WHERE s.state = 'published'
       AND s.judging_outcome = 'judged'
       AND s.published_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM swarm_consensus_receipts rc WHERE rc.session_id = s.id)
       AND (s.swarm_recommendation -> 'held') IS NULL
     ORDER BY EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'consensus_receipt_refused'
                         AND a.scope->>'sessionId' = s.id::text) ASC,
              s.published_at ASC, s.id ASC
     LIMIT $1`,
  params: [1],
};

const scanSessions = registerQuery({
  role: "rm_app",
  object: "swarm_sessions",
  privileges: ["SELECT"],
  site: "src/swarm/receipt-backfill:sweepMissingReceipts.sessions",
  purpose: "Find published judged sessions, not held, that have no consensus receipt, oldest first, for the boot receipt sweep.",
  callers: [API_ENTRY],
  probe: SCAN_PROBE,
});

const scanReceipts = registerQuery({
  role: "rm_app",
  object: "swarm_consensus_receipts",
  privileges: ["SELECT"],
  site: "src/swarm/receipt-backfill:sweepMissingReceipts.receipts",
  purpose: "Test whether a judged session already has a consensus receipt, for the boot receipt sweep.",
  callers: [API_ENTRY],
  probe: SCAN_PROBE,
});

const scanRefusals = registerQuery({
  role: "rm_app",
  object: "audit_log",
  privileges: ["SELECT"],
  site: "src/swarm/receipt-backfill:sweepMissingReceipts.refusals",
  purpose: "Order never-refused sessions before already-refused ones in the boot receipt sweep scan.",
  callers: [API_ENTRY],
  probe: SCAN_PROBE,
});

export interface ReceiptSweepRefusal {
  sessionId: string;
  reason: string;
  detail: string | null;
}

export interface ReceiptSweepResult {
  /** Sessions this run attempted (at most RECEIPT_SWEEP_LIMIT). */
  scanned: number;
  /** Sessions that now carry a receipt this run wrote. */
  healed: string[];
  /** Sessions the verifier still refuses, with the reason the admin path audited. */
  refused: ReceiptSweepRefusal[];
  /** Matching sessions left for the next boot. */
  remaining: number;
}

/**
 * Write the receipt of every published `judged` session that has none and is
 * not held, never-refused first then oldest `published_at`, at most `limit` per run. No lookback:
 * the sessions this exists for are older than the gap report's window.
 *
 * The held predicate is receipt-gap.ts's: a session finalize marked `held`
 * published no swarm average and owes no receipt.
 */
export async function sweepMissingReceipts(
  db: DbHandle = defaultSql,
  limit: number = RECEIPT_SWEEP_LIMIT,
  log: (line: string) => void = console.log,
): Promise<ReceiptSweepResult> {
  const rows = await on(db, scanSessions, scanReceipts, scanRefusals)<{ id: string; published_at: Date | string; total: number }>`
    SELECT s.id, s.published_at, count(*) OVER ()::int AS total
      FROM swarm_sessions s
     WHERE s.state = 'published'
       AND s.judging_outcome = 'judged'
       AND s.published_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM swarm_consensus_receipts rc WHERE rc.session_id = s.id)
       AND (s.swarm_recommendation -> 'held') IS NULL
     ORDER BY EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'consensus_receipt_refused'
                         AND a.scope->>'sessionId' = s.id::text) ASC,
              s.published_at ASC, s.id ASC
     LIMIT ${limit}`;

  const result: ReceiptSweepResult = {
    scanned: rows.length,
    healed: [],
    refused: [],
    remaining: rows.length > 0 ? Number(rows[0]!.total) - rows.length : 0,
  };
  for (const row of rows) {
    const sessionId = String(row.id);
    // The instant the fixed publish path would have stamped: the session's own
    // publish. The assembler truncates it to seconds-precision UTC.
    const createdAt = row.published_at instanceof Date ? row.published_at : new Date(String(row.published_at));
    const published = await publishConsensusReceiptAdmin(sessionId, SWEEP_ACTOR, { createdAt, auditRefusalOnce: true });
    if (published.ok) {
      result.healed.push(sessionId);
      continue;
    }
    // The admin path has already written the `consensus_receipt_refused` audit
    // row with this reason; the log line names it for whoever reads the boot.
    const detail = published.details?.[0] ?? null;
    result.refused.push({ sessionId, reason: published.error, detail });
    log(`receipt sweep: session ${sessionId} still refused: ${published.error}${detail ? ` (${detail})` : ""}`);
  }
  log(
    `receipt sweep: ${result.healed.length} receipt(s) written, ${result.refused.length} still refused, ` +
      `${result.remaining} session(s) left for the next boot`,
  );
  return result;
}

/**
 * The boot entry: runs the sweep once in the background. A failure is logged
 * and never refuses the boot or the health check.
 */
export function startReceiptSweep(): Promise<void> {
  return sweepMissingReceipts().then(
    () => undefined,
    (err) => console.error("receipt sweep failed:", err instanceof Error ? err.message : String(err)),
  );
}
