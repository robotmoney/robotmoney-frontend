// The model portfolio's targets follow the judge (issue 1813, RM-230).
//
// When a `robotmoney-allocation` session publishes and its DRAWN judgement
// advises Update (`release_safety.release` is `safe`), the targets in force
// become that session's swarm average, as whole percents, in force from the
// session's date. Since issue 1839 that average is the session's result:
// reputation-weighted (`reputation-weighted-v1`), or the plain mean under judging
// off or when no candidate scored. `epoch.finalizeEpoch` calls `applyModelPortfolioUpdate` in
// the transaction that publishes the session, so a published Update is never
// left unapplied and an apply never exists without its published session.
//
// THE WRITE PATH IS THE RECORD'S (migration 0140, issue 1786). The statement
// sets `rm.target_change_signer` to `swarm-update` and
// `rm.target_change_session` to the session id, then updates
// allocation_framework. The record's trigger appends one entry in the same
// transaction, and the entry's UNIQUE session id makes a second apply of the
// same session fail rather than record twice.
//
// WHAT MOVES. Sleeve weights and `asof` only. Each sleeve keeps its item split,
// and `bucket_switch_date` (migration 0142) stays, so no past session changes
// its bucket list. The vault's router weights are a different path
// (docs/technical/committee-to-chain.md) and are not touched.
import { type DbHandle, sql } from "../db/client.ts";
import { on, registerQuery } from "../db/registry.ts";
import type { JudgeOpinion } from "./judge.ts";

/** The one subject whose Update moves the targets in force. */
export const MODEL_PORTFOLIO_SUBJECT = "robotmoney-allocation";

/** The record's signer for a change an applied Update made. */
export const SWARM_UPDATE_SIGNER = "swarm-update";

const ADMIN_ROUTE = "src/api/routes/swarm-admin";
const SAMPLE_UUID = "00000000-0000-0000-0000-000000000000";

/**
 * The swarm average as whole percents that sum to 100, keyed by sleeve id, in
 * `order` (the published sleeve order, allocation_framework.buckets).
 *
 * LARGEST REMAINDER. Each sleeve takes the floor of its percent, then the spare
 * points go to the largest remainders. A tie in remainder goes to the sleeve
 * that comes first in `order`. The arithmetic is on integers (the average is
 * carried to 8 decimals by `meanTakeWeights`), so the same average always gives
 * the same targets, whatever order its entries arrive in.
 *
 * Returns null when the average does not name exactly the sleeves of `order`,
 * one entry each, with finite non-negative weights and a positive total.
 */
export function wholePercentTargets(
  weights: readonly { bucket: string; weight: number }[],
  order: readonly string[],
): { id: string; percent: number }[] | null {
  if (order.length === 0 || weights.length !== order.length) return null;
  const byId = new Map<string, number>();
  for (const w of weights) {
    if (!w || typeof w.bucket !== "string" || byId.has(w.bucket)) return null;
    const weight = Number(w.weight);
    if (!Number.isFinite(weight) || weight < 0) return null;
    byId.set(w.bucket, Math.round(weight * 1e8));
  }
  if (!order.every((id) => byId.has(id))) return null;
  const units = order.map((id) => byId.get(id)!);
  const total = units.reduce((a, b) => a + b, 0);
  if (total <= 0) return null;
  const floors = units.map((u) => Math.floor((u * 100) / total));
  const remainders = units.map((u, i) => u * 100 - floors[i]! * total);
  let spare = 100 - floors.reduce((a, b) => a + b, 0);
  const ranked = order.map((_, i) => i).sort((a, b) => remainders[b]! - remainders[a]! || a - b);
  for (const i of ranked) {
    if (spare <= 0) break;
    floors[i]! += 1;
    spare -= 1;
  }
  return order.map((id, i) => ({ id, percent: floors[i]! }));
}

const readUpdateSession = registerQuery({
  role: "rm_app",
  object: "swarm_sessions",
  privileges: ["SELECT"],
  site: "src/swarm/model-portfolio-targets:applyModelPortfolioUpdate.session",
  purpose: "Read the publishing session's subject, date and swarm average, for the apply of an Update (issue 1813).",
  callers: [ADMIN_ROUTE],
  probe: {
    statement: "SELECT subject_id, date::text AS date, swarm_recommendation FROM swarm_sessions WHERE id = $1",
    params: [SAMPLE_UUID],
  },
});

const lockFramework = registerQuery({
  role: "rm_app",
  object: "allocation_framework",
  privileges: ["SELECT", "UPDATE"],
  site: "src/swarm/model-portfolio-targets:applyModelPortfolioUpdate.lock",
  purpose: "Lock the targets in force and read their sleeves before an applied Update rewrites their weights (issue 1813).",
  callers: [ADMIN_ROUTE],
  probe: { statement: "SELECT buckets FROM allocation_framework WHERE id = 1 FOR UPDATE" },
});

const writeTargets = registerQuery({
  role: "rm_app",
  object: "allocation_framework",
  privileges: ["SELECT", "UPDATE"],
  site: "src/swarm/model-portfolio-targets:applyModelPortfolioUpdate.write",
  purpose: "Make the session's swarm average the targets in force, signed swarm-update with the session id, so the record of migration 0140 appends the change (issue 1813).",
  callers: [ADMIN_ROUTE],
  probe: {
    statement: `WITH signer AS (SELECT set_config('rm.target_change_signer', $1, true) AS s,
                                  set_config('rm.target_change_session', $2, true) AS t)
    UPDATE allocation_framework SET asof = $3::date, buckets = $4::jsonb
      FROM signer WHERE id = 1`,
    params: [SWARM_UPDATE_SIGNER, SAMPLE_UUID, "2026-01-01", "[]"],
  },
});

type RawBucket = { id: string; target_weight: number; [k: string]: unknown };

/**
 * Apply the session's swarm average as the targets in force, when `drawn` (the
 * judgement drawn onto the session by this finalize, and nothing else) advises
 * Update. Call it inside the publishing transaction, after the session is held
 * or not (a held session carries no average). Returns true when the targets
 * were written.
 *
 * Nothing is applied for another subject, a Hold, a session with no average,
 * an average that does not name the targets' sleeves, or no targets row.
 */
export async function applyModelPortfolioUpdate(tx: DbHandle, sessionId: string, drawn: JudgeOpinion): Promise<boolean> {
  if (drawn?.release_safety?.release !== "safe") return false;
  const [s] = await on(tx, readUpdateSession)<{ subject_id: string; date: string; swarm_recommendation: Record<string, unknown> | null }>`
    SELECT subject_id, date::text AS date, swarm_recommendation FROM swarm_sessions WHERE id = ${sessionId}`;
  if (!s || s.subject_id !== MODEL_PORTFOLIO_SUBJECT) return false;
  // A program override on the record (thin support, or no judge portfolio,
  // issue 1839) turns the drawn Update into a Hold.
  if ((s.swarm_recommendation?.release_safety as { release?: unknown } | undefined)?.release === "hold") return false;
  // The result weightedConsensus wrote (issue 1839): reputation-weighted, or
  // the plain mean under judging off or when no candidate scored.
  const average = s.swarm_recommendation?.weights;
  if (!Array.isArray(average) || average.length === 0) return false;

  const [row] = await on(tx, lockFramework)<{ buckets: RawBucket[] }>`
    SELECT buckets FROM allocation_framework WHERE id = 1 FOR UPDATE`;
  if (!row || !Array.isArray(row.buckets) || row.buckets.length === 0) return false;
  const targets = wholePercentTargets(average as { bucket: string; weight: number }[], row.buckets.map((b) => b.id));
  if (!targets) return false;

  // Sleeve weights only: every other field of a sleeve, its items included,
  // is carried as it stands.
  const buckets = row.buckets.map((b, i) => ({ ...b, target_weight: targets[i]!.percent / 100 }));
  await on(tx, writeTargets)`
    WITH signer AS (SELECT set_config('rm.target_change_signer', ${SWARM_UPDATE_SIGNER}, true) AS s,
                           set_config('rm.target_change_session', ${sessionId}, true) AS t)
    UPDATE allocation_framework SET asof = ${s.date}::date, buckets = ${sql.json(buckets as any)}::jsonb
      FROM signer WHERE id = 1`;
  return true;
}
