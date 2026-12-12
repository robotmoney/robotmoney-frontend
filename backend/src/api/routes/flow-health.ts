import { sql } from "../../db/client.ts";
import { on, registerQuery, type RegistryDb } from "../../db/registry.ts";
import { flowCheckpoints, flowDeployment } from "../../pipeline/stores/flow-index.ts";
import { createRateLimiter } from "../rate-limit.ts";

/** A watermark older than this is stale: the indexer runs every minute and waits 12 blocks. */
export const FLOW_MAX_AGE_SECONDS = 300;
/**
 * An open request older than this with no later `Settled` log means the keeper is late: two hourly batches
 * (issue 1825). Baked, not a compose key: it is the queue's batch cadence, the same on every deployment.
 */
export const FLOW_SETTLEMENT_GRACE_SECONDS = 7_200;

// Topic hashes of the queue events that open and close a request (backend/src/chain/flow-events.ts). Every
// closing event carries the request id as its first indexed topic, as both request events do.
const SETTLED = "0x8ecc624c6f11fc84fecb7269245980bab9d25af8b2548d1d47212d16e53de860";
const DEPOSIT_REQUESTED = "0xb8cbb91f85c0ecbb8b541805846bc3a6e090a8147b47523c51583a4815daebf9";
const REDEEM_REQUESTED = "0x4e6558a3f3bfe9109a9a42f577ad5068d47c1e903f1f059cd8844db8d524d879";
const DEPOSIT_FILLED = "0xae1f583816a37727fa407fb842920ab50ad6f9b9e7c9b025ac764a96343fe317";
const REDEEM_FILLED = "0xd7dbaf45fbec328ec24a3c08dafc1b7c75feac8d794d5aec21e037a7f1b7c59c";
const REQUEST_CANCELLED = "0x3796cd2bbde8f185a2341d1c3fb8207b168febf5cd44d360661956cfdc70a177";
const EXPIRED_WITHDRAWN = "0x066294ba3615e1cb93ebe7f2cfc0998fa7724d5e6bc72a87d28b9eb586272b0d";
const NOTICE_RETURNED = "0xb31625e6e63202241576224e28929307cae3c1da174b626b0a6e48938b2a01a5";

const settlementBlocks = registerQuery({ role: "rm_app", object: "flow_index_logs", privileges: ["SELECT"], site: "src/api/routes/flow-health:settlement", purpose: "Find the newest canonical Settled log, the oldest canonical request with no fill, cancel, expiry or notice-return log, and the oldest such request at or after that Settled block.", callers: ["src/api/index"], probe: { statement: "WITH s AS (SELECT max(block_number) AS b FROM flow_index_logs WHERE chain_id = $1 AND canonical AND lower(address) = $2 AND lower(topics->>0) = $3), o AS (SELECT r.block_number FROM flow_index_logs r WHERE r.chain_id = $1 AND r.canonical AND lower(r.address) = $2 AND lower(r.topics->>0) IN ($4, $5) AND NOT EXISTS (SELECT 1 FROM flow_index_logs c WHERE c.chain_id = $1 AND c.canonical AND lower(c.address) = $2 AND lower(c.topics->>1) = lower(r.topics->>1) AND lower(c.topics->>0) IN ($6, $7, $8, $9, $10))) SELECT s.b AS settled_block, (SELECT min(block_number) FROM o) AS open_block, (SELECT min(o.block_number) FROM o WHERE s.b IS NULL OR o.block_number >= s.b) AS unsettled_block FROM s", params: [8453, "0xqueue", SETTLED, DEPOSIT_REQUESTED, REDEEM_REQUESTED, DEPOSIT_FILLED, REDEEM_FILLED, REQUEST_CANCELLED, EXPIRED_WITHDRAWN, NOTICE_RETURNED] } });
const settlementTimes = registerQuery({ role: "rm_app", object: "flow_index_blocks", privileges: ["SELECT"], site: "src/api/routes/flow-health:blockTimes", purpose: "Date the newest settlement and the oldest open request.", callers: ["src/api/index"], probe: { statement: "SELECT block_number, extract(epoch from block_time) AS block_time FROM flow_index_blocks WHERE chain_id = $1 AND canonical AND block_number = ANY($2::bigint[])", params: [8453, "{1}"] } });

type Settlement = { status: "ok" | "late" | "unknown"; lastSettledAt: string | null; oldestOpenRequestAt: string | null; graceSeconds: number };
const unknownSettlement: Settlement = { status: "unknown", lastSettledAt: null, oldestOpenRequestAt: null, graceSeconds: FLOW_SETTLEMENT_GRACE_SECONDS };

/**
 * Keeper liveness from the canonical index alone, no RPC. `late` when an open request at or after the newest
 * canonical `Settled` block (any open request when there is none) is older than FLOW_SETTLEMENT_GRACE_SECONDS,
 * otherwise `ok` (a partial fill counts as settled). An older request left open, such as an expired deposit nobody
 * withdrew, cannot mask a keeper that stopped after it (issue 1825). `oldestOpenRequestAt` still dates the oldest
 * open request of all. A failed read answers `unknown` and never fails the health answer.
 */
async function flowSettlement(db: RegistryDb, queue: string, nowSeconds: number): Promise<Settlement> {
  try {
    const [row] = await on(db, settlementBlocks)<{ settled_block: string | null; open_block: string | null; unsettled_block: string | null }>`WITH s AS (SELECT max(block_number) AS b FROM flow_index_logs WHERE chain_id = ${8453} AND canonical AND lower(address) = ${queue} AND lower(topics->>0) = ${SETTLED}), o AS (SELECT r.block_number FROM flow_index_logs r WHERE r.chain_id = ${8453} AND r.canonical AND lower(r.address) = ${queue} AND lower(r.topics->>0) IN (${DEPOSIT_REQUESTED}, ${REDEEM_REQUESTED}) AND NOT EXISTS (SELECT 1 FROM flow_index_logs c WHERE c.chain_id = ${8453} AND c.canonical AND lower(c.address) = ${queue} AND lower(c.topics->>1) = lower(r.topics->>1) AND lower(c.topics->>0) IN (${DEPOSIT_FILLED}, ${REDEEM_FILLED}, ${REQUEST_CANCELLED}, ${EXPIRED_WITHDRAWN}, ${NOTICE_RETURNED}))) SELECT s.b AS settled_block, (SELECT min(block_number) FROM o) AS open_block, (SELECT min(o.block_number) FROM o WHERE s.b IS NULL OR o.block_number >= s.b) AS unsettled_block FROM s`;
    const num = (v: string | null | undefined) => (v == null ? null : Number(v));
    const settled = num(row?.settled_block), open = num(row?.open_block), unsettled = num(row?.unsettled_block);
    const blocks = [settled, open, unsettled].filter((n): n is number => n !== null);
    const timeRows = blocks.length ? await on(db, settlementTimes)<{ block_number: string; block_time: string }>`SELECT block_number, extract(epoch from block_time) AS block_time FROM flow_index_blocks WHERE chain_id = ${8453} AND canonical AND block_number = ANY(${blocks}::bigint[])` : [];
    const timeOf = new Map(timeRows.map((r) => [Number(r.block_number), Number(r.block_time)]));
    const at = (block: number) => { const t = timeOf.get(block); if (t === undefined) throw new Error("settlement block unavailable"); return t; };
    const iso = (block: number | null) => (block === null ? null : new Date(at(block) * 1000).toISOString());
    const late = unsettled !== null && nowSeconds - at(unsettled) > FLOW_SETTLEMENT_GRACE_SECONDS;
    return { status: late ? "late" : "ok", lastSettledAt: iso(settled), oldestOpenRequestAt: iso(open), graceSeconds: FLOW_SETTLEMENT_GRACE_SECONDS };
  } catch {
    return unknownSettlement;
  }
}

const limiter = createRateLimiter({ max: 60, windowMs: 60_000 });
const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * Index health and freshness. 200 "idle" (enabled false, no settlement) while the feature is
 * unconfigured. 503 while a configured index is bound to other contracts or empty. Otherwise 200 with `status` "ok", or "stale" once
 * the newest indexed block is older than FLOW_MAX_AGE_SECONDS, so a stopped
 * indexer shows up here without failing readiness probes. `settlement` reports keeper liveness
 * (flowSettlement) and never changes the top-level `status`.
 */
export async function handleFlowHealth(req: Request, ip: string, now = () => Date.now()): Promise<Response> {
  if (limiter.check(ip).limited) return reply(429, { error: "rate limit exceeded" });
  if (req.method !== "GET") return reply(405, { error: "method not allowed" });
  const queue = process.env.FLOW_QUEUE_ADDRESS, fund = process.env.FLOW_FUND_ADDRESS;
  if (!queue || !fund) return reply(200, { schemaVersion: 1, status: "idle", enabled: false, reason: "flow index is not configured" });
  try {
    const [bound, checkpoints] = await Promise.all([flowDeployment(sql, 8453), flowCheckpoints(sql, 8453)]);
    if (bound?.queue_address !== queue.toLowerCase() || bound.fund_address !== fund.toLowerCase()) return reply(503, { schemaVersion: 1, status: "unavailable", error: "flow index is bound to other contracts", settlement: unknownSettlement });
    const watermark = checkpoints[0];
    if (!watermark) return reply(503, { schemaVersion: 1, status: "unavailable", error: "flow index has no indexed block", settlement: unknownSettlement });
    const nowSeconds = Math.floor(now() / 1000);
    const ageSeconds = Math.max(0, nowSeconds - watermark.timestamp);
    return reply(200, {
      schemaVersion: 1,
      status: ageSeconds > FLOW_MAX_AGE_SECONDS ? "stale" : "ok",
      indexedThrough: { block: watermark.number, hash: watermark.hash, time: new Date(watermark.timestamp * 1000).toISOString() },
      ageSeconds,
      maxAgeSeconds: FLOW_MAX_AGE_SECONDS,
      settlement: await flowSettlement(sql, bound.queue_address, nowSeconds),
    });
  } catch {
    return reply(503, { schemaVersion: 1, status: "unavailable", error: "flow index unavailable" });
  }
}
