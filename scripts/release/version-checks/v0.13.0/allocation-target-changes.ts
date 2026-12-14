// Q43-allocation-target-changes/C31-allocation-target-changes (PR 1841, issue 1786, migration 0140; PR 1853, issue 1813,
// migration 0142; tracking issue 1860): every applied change to the targets in force is kept and served, and an Update
// makes the swarm average the targets in force. 0140 adds the append-only allocation_target_changes, its immutability
// triggers and the trigger on allocation_framework that records each change with a signer; 0142 keeps the bucket
// switch day apart from the targets' as-of. GET /api/dashboards/allocation serves the record as `changes`, oldest first.
// Read-only: the ledger, the record, its triggers and allocation_framework as rm_readonly, and one GET through the
// public origin.
//
// WHAT IT REQUIRES:
//   - the ledger records 0140_allocation_target_changes and 0142_allocation_bucket_switch_date;
//   - allocation_target_changes' two immutability triggers and allocation_framework_records_change are ENABLE ALWAYS;
//   - the record holds at least one change, and its newest change is the targets in force: the same buckets as
//     allocation_framework, effective on its asof; bucket_switch_date is set;
//   - every change signed swarm-update (an applied Update, PR 1853) names a published robotmoney-allocation session
//     dated on its effective day, with whole-percent sleeve weights summing to 100;
//   - GET /api/dashboards/allocation answers 200 with `changes`, as many as the record, oldest first, the first `from`
//     null and each later `from` the weights before it, and the last change's weights equal the served sleeve
//     weights: each bucket's key with the targetPct of the `strategy` row at its index (the route builds both lists
//     from the same stored buckets, in order; a bucket carries no targetPct, issue 1860).
import type { VersionCheck } from "../../version-check.ts";
import { alwaysTriggerProblems, type Db, isObject, ISO_DAY, jsonOf, ledgerProblems, readLedger, readTriggers } from "./_ledger.ts";

export const MIGRATIONS = ["0140_allocation_target_changes.sql", "0142_allocation_bucket_switch_date.sql"] as const;
export const RECORD = "allocation_target_changes";
export const RECORD_TRIGGERS = ["allocation_target_changes_immutable", "allocation_target_changes_immutable_row"] as const;
export const FRAMEWORK_TRIGGER = "allocation_framework_records_change";
export const SWARM_UPDATE_SIGNER = "swarm-update";

export interface ChangeRow {
  readonly id: string;
  readonly effectiveDate: string;
  readonly buckets: unknown;
  readonly signer: string;
  readonly sessionId: string | null;
  /** For a change with a session: that session's subject, state and date; null when no session row matched. */
  readonly session: { readonly subject: string; readonly state: string; readonly date: string } | null;
}

export interface AllocationRead {
  readonly ledger: readonly string[];
  readonly recordTriggers: Readonly<Record<string, string>>;
  readonly frameworkTriggers: Readonly<Record<string, string>>;
  readonly framework: { readonly asof: string | null; readonly buckets: unknown; readonly bucketSwitchDate: string | null } | null;
  /** The record, oldest first (effective_date, id), as the route reads it. */
  readonly changes: readonly ChangeRow[];
}

/** PURE. Sleeve weights of stored buckets as whole percents by bucket id, or null when they are not a bucket list. */
export function percentsOf(buckets: unknown): Record<string, number> | null {
  if (!Array.isArray(buckets) || buckets.length === 0) return null;
  const out: Record<string, number> = {};
  for (const b of buckets) {
    if (!isObject(b) || typeof b.id !== "string" || !Number.isFinite(Number(b.target_weight))) return null;
    out[b.id] = Number(b.target_weight) * 100;
  }
  return out;
}

const stableJson = (v: unknown): string => JSON.stringify(v, (_k, x) => (isObject(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

/** PURE. Why the record, its triggers or the targets in force are not as 0140 and 0142 leave them; empty when they are. */
export function recordProblems(r: AllocationRead): string[] {
  const out = ledgerProblems(r.ledger, MIGRATIONS);
  out.push(...alwaysTriggerProblems(r.recordTriggers, RECORD, RECORD_TRIGGERS));
  out.push(...alwaysTriggerProblems(r.frameworkTriggers, "allocation_framework", [FRAMEWORK_TRIGGER]));
  if (r.framework === null) return [...out, "allocation_framework holds no row id = 1"];
  if (r.framework.bucketSwitchDate === null) out.push("allocation_framework.bucket_switch_date is null: 0142 sets it");
  if (r.changes.length === 0) return [...out, `${RECORD} holds no change: 0140 records the row in force`];
  const last = r.changes[r.changes.length - 1]!;
  if (stableJson(last.buckets) !== stableJson(r.framework.buckets)) out.push(`the newest change (${last.id}, ${last.effectiveDate}) is not the buckets in force`);
  if (r.framework.asof !== null && last.effectiveDate !== r.framework.asof) out.push(`the newest change is effective ${last.effectiveDate}, the targets in force are as of ${r.framework.asof}`);
  for (const c of r.changes) {
    if (c.signer.trim() === "") out.push(`change ${c.id} has no signer`);
    if (c.signer !== SWARM_UPDATE_SIGNER) continue;
    if (c.sessionId === null) { out.push(`change ${c.id} is signed ${SWARM_UPDATE_SIGNER} but names no session`); continue; }
    if (c.session === null) out.push(`change ${c.id} names session ${c.sessionId}, which does not exist`);
    else {
      if (c.session.subject !== "robotmoney-allocation" || c.session.state !== "published") out.push(`change ${c.id} applies session ${c.sessionId} (${c.session.subject}, ${c.session.state}), not a published model portfolio session`);
      if (c.session.date !== c.effectiveDate) out.push(`change ${c.id} is effective ${c.effectiveDate}, its session is dated ${c.session.date}`);
    }
    const pct = percentsOf(c.buckets);
    const values = pct === null ? [] : Object.values(pct).map((v) => Math.round(v * 1e6) / 1e6);
    if (pct === null || !values.every(Number.isInteger) || values.reduce((a, b) => a + b, 0) !== 100) out.push(`change ${c.id} (an applied Update) does not hold whole-percent sleeve weights summing to 100`);
  }
  return out;
}

/** PURE. Why the served `changes` do not mirror the record; empty when they do. */
export function servedProblems(r: AllocationRead, res: { status: number; text: string }): string[] {
  if (res.status !== 200) return [`GET /api/dashboards/allocation answered ${res.status}, not 200`];
  const body = jsonOf<{ changes?: unknown; buckets?: unknown; strategy?: unknown }>(res.text);
  if (body === null) return ["GET /api/dashboards/allocation is not JSON"];
  if (!Array.isArray(body.changes)) return ["GET /api/dashboards/allocation carries no changes list: the api is older than PR 1841"];
  const changes = body.changes as Record<string, unknown>[];
  const out: string[] = [];
  if (changes.length !== r.changes.length) out.push(`the route serves ${changes.length} change(s), the record holds ${r.changes.length}`);
  changes.forEach((c, i) => {
    if (!isObject(c) || typeof c.effectiveDate !== "string" || !ISO_DAY.test(c.effectiveDate) || !isObject(c.weights) || typeof c.signer !== "string") {
      out.push(`served change ${i} is not {effectiveDate, weights, from, signer, sessionId}`);
      return;
    }
    if (i > 0 && String(changes[i - 1]!.effectiveDate) > c.effectiveDate) out.push(`served change ${i} (${c.effectiveDate}) is older than the one before it: changes are oldest first`);
    const from = i === 0 ? null : changes[i - 1]!.weights;
    if (stableJson(c.from) !== stableJson(from)) out.push(`served change ${i}'s from is not the weights before it`);
  });
  const last = changes.at(-1);
  if (isObject(last) && isObject(last.weights)) {
    const served = sleeveWeights(body);
    if (served === null) out.push("GET /api/dashboards/allocation's strategy and buckets are not two lists of the same length");
    else if (stableJson(served) !== stableJson(last.weights)) out.push(`the newest served change's weights ${JSON.stringify(last.weights)} are not the served sleeve weights ${JSON.stringify(served)}`);
  }
  return out;
}

/**
 * PURE. The served sleeve weights by bucket key, or null when the shape does not allow the join. The route
 * (backend/src/chain/allocation-framework.ts) builds `strategy` ({label, targetPct}) and `buckets` ({key, label, items})
 * from the same stored buckets in the same order, so the n-th strategy row is the n-th bucket's weight (issue 1860:
 * a bucket carries no targetPct of its own).
 */
export function sleeveWeights(body: { strategy?: unknown; buckets?: unknown }): Record<string, number> | null {
  if (!Array.isArray(body.strategy) || !Array.isArray(body.buckets) || body.strategy.length !== body.buckets.length) return null;
  const strategy = body.strategy as unknown[];
  const out: Record<string, number> = {};
  for (const [i, b] of (body.buckets as unknown[]).entries()) {
    const s = strategy[i];
    if (!isObject(b) || !isObject(s) || typeof b.key !== "string" || typeof s.targetPct !== "number") return null;
    out[b.key] = s.targetPct;
  }
  return out;
}

export async function readAllocation(db: Db): Promise<AllocationRead> {
  const ledger = await readLedger(db);
  const recordTriggers = await readTriggers(db, RECORD);
  const frameworkTriggers = await readTriggers(db, "allocation_framework");
  const [framework] = await db.query<{ asof: string | null; buckets: unknown; bucketSwitchDate: string | null }>(
    `SELECT asof::text AS asof, buckets, bucket_switch_date::text AS "bucketSwitchDate" FROM allocation_framework WHERE id = 1`,
  );
  const rows = Object.keys(recordTriggers).length === 0 ? [] : await db.query<{ id: string; effectiveDate: string; buckets: unknown; signer: string; sessionId: string | null; subject: string | null; state: string | null; date: string | null }>(
    `SELECT c.id::text AS id, c.effective_date::text AS "effectiveDate", c.buckets, c.signer, c.session_id::text AS "sessionId",
            s.subject_id AS subject, s.state, s.date::text AS date
       FROM allocation_target_changes c LEFT JOIN swarm_sessions s ON s.id = c.session_id
      ORDER BY c.effective_date, c.id`,
  );
  const changes = rows.map((r) => ({ id: r.id, effectiveDate: r.effectiveDate, buckets: r.buckets, signer: r.signer, sessionId: r.sessionId, session: r.subject === null ? null : { subject: r.subject, state: r.state ?? "", date: r.date ?? "" } }));
  return { ledger, recordTriggers, frameworkTriggers, framework: framework ?? null, changes };
}

export default (async (ctx) => {
  const read = await readAllocation(await ctx.db());
  const res = await ctx.http(`/api/dashboards/allocation?rm-v0130-changes=${Date.now()}`);
  const problems = [...recordProblems(read), ...servedProblems(read, res)];
  return { found: { recorded: read.ledger.filter((m) => m.startsWith("0140") || m.startsWith("0142")), recordTriggers: read.recordTriggers, frameworkTriggers: read.frameworkTriggers, changes: read.changes.map((c) => ({ id: c.id, effectiveDate: c.effectiveDate, signer: c.signer, sessionId: c.sessionId })), framework: read.framework && { asof: read.framework.asof, bucketSwitchDate: read.framework.bucketSwitchDate }, status: res.status }, problems };
}) satisfies VersionCheck;
