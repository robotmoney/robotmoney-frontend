import { on, registerQuery, type RegistryDb } from "../../db/registry.ts";
import type { FlowHeader, FlowLog } from "../../chain/flow-indexer.ts";

const insertDeployment = registerQuery({ role: "rm_app", object: "flow_index_deployment", privileges: ["INSERT"], site: "src/pipeline/stores/flow-index:bindDeployment", purpose: "Bind an index to one queue, fund and explorer contract set.", callers: ["src/api/routes/pipeline"], probe: { statement: "INSERT INTO flow_index_deployment (chain_id, queue_address, fund_address, explorer_addresses) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING", params: [8453, "0xqueue", "0xfund", "[]"] } });
const readDeployment = registerQuery({ role: "rm_app", object: "flow_index_deployment", privileges: ["SELECT"], site: "src/pipeline/stores/flow-index:readDeployment", purpose: "Refuse a cursor bound to different contracts.", callers: ["src/api/routes/pipeline", "src/api/index"], probe: { statement: "SELECT queue_address, fund_address, explorer_addresses FROM flow_index_deployment WHERE chain_id = $1", params: [8453] } });
const readBlocks = registerQuery({ role: "rm_app", object: "flow_index_blocks", privileges: ["SELECT"], site: "src/pipeline/stores/flow-index:checkpoints", purpose: "Read a bounded page of canonical scan checkpoints for reorg detection.", callers: ["src/api/routes/pipeline"], probe: { statement: "SELECT block_number, block_hash, extract(epoch from block_time) AS block_time FROM flow_index_blocks WHERE chain_id = $1 AND canonical AND block_number < $2 ORDER BY block_number DESC LIMIT 256", params: [8453, 999] } });
const rewindBlocks = registerQuery({ role: "rm_app", object: "flow_index_blocks", privileges: ["SELECT", "UPDATE"], site: "src/pipeline/stores/flow-index:rewind", purpose: "Mark orphaned blocks noncanonical after a reorg.", callers: ["src/api/routes/pipeline"], probe: { statement: "UPDATE flow_index_blocks SET canonical = false WHERE chain_id = $1 AND block_number > $2 AND canonical", params: [8453, 0] } });
const insertBlock = registerQuery({ role: "rm_app", object: "flow_index_blocks", privileges: ["SELECT", "INSERT", "UPDATE"], site: "src/pipeline/stores/flow-index:recordBlock", purpose: "Persist a canonical block checkpoint.", callers: ["src/api/routes/pipeline"], probe: { statement: "INSERT INTO flow_index_blocks (chain_id, block_number, block_hash, block_time, canonical) VALUES ($1, $2, $3, to_timestamp($4), true) ON CONFLICT (chain_id, block_number, block_hash) DO UPDATE SET canonical = true", params: [8453, 1, "0xprobe", 1] } });
const insertLog = registerQuery({ role: "rm_app", object: "flow_index_logs", privileges: ["SELECT", "INSERT", "UPDATE"], site: "src/pipeline/stores/flow-index:recordLog", purpose: "Persist an idempotent raw queue log.", callers: ["src/api/routes/pipeline"], probe: { statement: "INSERT INTO flow_index_logs (chain_id, block_number, block_hash, log_index, transaction_hash, address, topics, data) SELECT $1, $2, $3, $4, $5, $6, $7::jsonb, $8 WHERE false ON CONFLICT (chain_id, block_hash, log_index) DO UPDATE SET canonical = true", params: [8453, 1, "0xprobe", 0, "0xprobe", "0xprobe", "[]", "0x"] } });
const rewindLogs = registerQuery({ role: "rm_app", object: "flow_index_logs", privileges: ["SELECT", "UPDATE"], site: "src/pipeline/stores/flow-index:rewindLogs", purpose: "Mark orphaned logs noncanonical.", callers: ["src/api/routes/pipeline"], probe: { statement: "UPDATE flow_index_logs SET canonical = false WHERE chain_id = $1 AND block_number > $2 AND canonical", params: [8453, 0] } });
// Issue 1793: the vault's inception is its first settled deposit, the first
// queue `Settled` log that minted shares (data word 4, `sharesMinted`, nonzero).
const SETTLED_TOPIC = "0x8ecc624c6f11fc84fecb7269245980bab9d25af8b2548d1d47212d16e53de860";
const INCEPTION_PROBE = { statement: "SELECT l.block_number, l.transaction_hash, l.topics, l.data, b.block_time FROM flow_index_logs l JOIN flow_index_blocks b ON b.chain_id = l.chain_id AND b.block_number = l.block_number AND b.block_hash = l.block_hash WHERE l.chain_id = $1 AND l.canonical AND lower(l.address) = $2 AND lower(l.topics->>0) = $3 AND substring(l.data from 259 for 64) <> repeat('0', 64) ORDER BY l.block_number, l.log_index LIMIT 1", params: [8453, "0xqueue", SETTLED_TOPIC] } as const;
const readInception = registerQuery({ role: "rm_app", object: "flow_index_logs", privileges: ["SELECT"], site: "src/pipeline/stores/flow-index:inception", purpose: "Date the vault's first settled deposit and its share price.", callers: ["src/api/routes/flow-vault"], probe: INCEPTION_PROBE });
const readInceptionBlocks = registerQuery({ role: "rm_app", object: "flow_index_blocks", privileges: ["SELECT"], site: "src/pipeline/stores/flow-index:inception.blocks", purpose: "Date the inception settlement from its canonical block checkpoint.", callers: ["src/api/routes/flow-vault"], probe: INCEPTION_PROBE });

export async function flowBindDeployment(tx: RegistryDb, chainId: number, queue: string, fund: string, explorer: string[] = []): Promise<void> {
  queue = queue.toLowerCase(); fund = fund.toLowerCase();
  explorer = [...new Set(explorer.map((address) => address.toLowerCase()))].sort();
  await on(tx, insertDeployment)`INSERT INTO flow_index_deployment (chain_id, queue_address, fund_address, explorer_addresses) VALUES (${chainId}, ${queue}, ${fund}, ${tx.json(explorer)}::jsonb) ON CONFLICT DO NOTHING`;
  const bound = await flowDeployment(tx, chainId);
  if (bound?.queue_address !== queue || bound?.fund_address !== fund || JSON.stringify(bound.explorer_addresses) !== JSON.stringify(explorer)) throw new Error("flow index is bound to a different deployment");
}
export async function flowDeployment(db: RegistryDb, chainId: number): Promise<{ queue_address: string; fund_address: string; explorer_addresses: string[] } | null> {
  const rows = await on(db, readDeployment)<{ queue_address: string; fund_address: string; explorer_addresses: string[] }>`SELECT queue_address, fund_address, explorer_addresses FROM flow_index_deployment WHERE chain_id = ${chainId}`;
  return rows[0] ?? null;
}

export async function flowCheckpoints(db: RegistryDb, chainId: number, before = Number.MAX_SAFE_INTEGER): Promise<FlowHeader[]> {
  const rows = await on(db, readBlocks)<{ block_number: string; block_hash: string; block_time: string }>`SELECT block_number, block_hash, extract(epoch from block_time) AS block_time FROM flow_index_blocks WHERE chain_id = ${chainId} AND canonical AND block_number < ${before} ORDER BY block_number DESC LIMIT 256`;
  return rows.map((r) => ({ number: Number(r.block_number), hash: r.block_hash, timestamp: Number(r.block_time) }));
}
export async function flowRewind(tx: RegistryDb, chainId: number, after: number): Promise<void> {
  await on(tx, rewindLogs)`UPDATE flow_index_logs SET canonical = false WHERE chain_id = ${chainId} AND block_number > ${after} AND canonical`;
  await on(tx, rewindBlocks)`UPDATE flow_index_blocks SET canonical = false WHERE chain_id = ${chainId} AND block_number > ${after} AND canonical`;
}
export async function flowRecord(tx: RegistryDb, chainId: number, headers: FlowHeader[], logs: FlowLog[]): Promise<void> {
  for (const h of headers) await on(tx, insertBlock)`INSERT INTO flow_index_blocks (chain_id, block_number, block_hash, block_time, canonical) VALUES (${chainId}, ${h.number}, ${h.hash}, to_timestamp(${h.timestamp}), true) ON CONFLICT (chain_id, block_number, block_hash) DO UPDATE SET canonical = true`;
  for (const l of logs) await on(tx, insertLog)`INSERT INTO flow_index_logs (chain_id, block_number, block_hash, log_index, transaction_hash, address, topics, data) VALUES (${chainId}, ${l.blockNumber}, ${l.blockHash}, ${l.logIndex}, ${l.transactionHash}, ${l.address}, ${tx.json(l.topics)}::jsonb, ${l.data}) ON CONFLICT (chain_id, block_hash, log_index) DO UPDATE SET canonical = true`;
}
/** The first settled deposit on the bound queue, or null before any. `sharePrice` is the raw 10^36-scaled settlement price. */
export async function flowInception(db: RegistryDb, chainId: number, queue: string): Promise<{ block: number; time: string; transactionHash: string; settlementId: string; sharePrice: bigint } | null> {
  const rows = await on(db, readInception, readInceptionBlocks)<{ block_number: string; transaction_hash: string; topics: string[]; data: string; block_time: Date }>`SELECT l.block_number, l.transaction_hash, l.topics, l.data, b.block_time FROM flow_index_logs l JOIN flow_index_blocks b ON b.chain_id = l.chain_id AND b.block_number = l.block_number AND b.block_hash = l.block_hash WHERE l.chain_id = ${chainId} AND l.canonical AND lower(l.address) = ${queue.toLowerCase()} AND lower(l.topics->>0) = ${SETTLED_TOPIC} AND substring(l.data from 259 for 64) <> repeat('0', 64) ORDER BY l.block_number, l.log_index LIMIT 1`;
  const row = rows[0];
  if (!row || !/^0x[0-9a-fA-F]{64}/.test(row.data) || typeof row.topics[1] !== "string") return null;
  return { block: Number(row.block_number), time: row.block_time.toISOString(), transactionHash: row.transaction_hash, settlementId: BigInt(row.topics[1]).toString(), sharePrice: BigInt(row.data.slice(0, 66)) };
}

// Issue 1788: rmFUND's hourly samples. One row per (fund, UTC hour of the
// indexed block), written once: a retried or overlapping run in the same hour
// writes nothing. The table refuses UPDATE and DELETE (migration 0142).
const insertVaultSample = registerQuery({ role: "rm_app", object: "flow_vault_samples", privileges: ["SELECT", "INSERT"], site: "src/pipeline/stores/flow-index:recordVaultSample", purpose: "Record the fund's hourly sample once per UTC hour.", callers: ["src/api/routes/pipeline"], probe: { statement: "INSERT INTO flow_vault_samples (fund_address, sample_hour, block_number, block_hash, block_time, nav_usdc, total_shares, share_decimals, share_price_usdc, weights_bps) SELECT $1, to_timestamp($2), $3, $4, to_timestamp($5), $6::numeric, $7::numeric, $8::smallint, $9::numeric, $10::jsonb WHERE false ON CONFLICT (fund_address, sample_hour) DO NOTHING RETURNING sample_hour", params: ["0x0000000000000000000000000000000000000001", 0, 1, "0xprobe", 0, "1", "1", 24, "1", "{}"] } });
const readVaultHistory = registerQuery({ role: "rm_app", object: "flow_vault_samples", privileges: ["SELECT"], site: "src/pipeline/stores/flow-index:vaultHistory", purpose: "Serve the fund's last sample of each UTC day, oldest first.", callers: ["src/api/routes/flow-vault"], probe: { statement: "SELECT DISTINCT ON (day) day, nav_usdc, share_price_usdc, weights_bps FROM (SELECT to_char(sample_hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, sample_hour, nav_usdc::text AS nav_usdc, share_price_usdc::text AS share_price_usdc, weights_bps FROM flow_vault_samples WHERE fund_address = $1) s ORDER BY day, sample_hour DESC", params: ["0x0000000000000000000000000000000000000001"] } });

/** One hourly sample as the worker sends it; amounts are base-unit decimal strings. */
export interface FlowVaultSampleRow {
  fund: string;
  blockNumber: number;
  blockHash: string;
  /** Block time, unix seconds. The sample's hour is this time truncated to the UTC hour. */
  blockTime: number;
  navUsdc: string;
  totalShares: string;
  shareDecimals: number | null;
  sharePriceUsdc: string | null;
  weights: Record<string, number>;
}

/** Record one sample for the bound fund. Returns false when its hour already holds one. */
export async function flowRecordVaultSample(tx: RegistryDb, chainId: number, sample: FlowVaultSampleRow): Promise<boolean> {
  const fund = sample.fund.toLowerCase();
  const bound = await flowDeployment(tx, chainId);
  if (bound?.fund_address !== fund) throw new Error("flow index is bound to a different fund");
  const hour = Math.floor(sample.blockTime / 3600) * 3600;
  const rows = await on(tx, insertVaultSample)`INSERT INTO flow_vault_samples (fund_address, sample_hour, block_number, block_hash, block_time, nav_usdc, total_shares, share_decimals, share_price_usdc, weights_bps) VALUES (${fund}, to_timestamp(${hour}), ${sample.blockNumber}, ${sample.blockHash}, to_timestamp(${sample.blockTime}), ${sample.navUsdc}::numeric, ${sample.totalShares}::numeric, ${sample.shareDecimals}::smallint, ${sample.sharePriceUsdc}::numeric, ${tx.json(sample.weights)}::jsonb) ON CONFLICT (fund_address, sample_hour) DO NOTHING RETURNING sample_hour`;
  return rows.length === 1;
}

/** The fund's last sample of each UTC day, oldest first. A day with no sample has no row. */
export async function flowVaultHistory(db: RegistryDb, fund: string): Promise<{ day: string; nav_usdc: string; share_price_usdc: string | null; weights_bps: Record<string, number> }[]> {
  return on(db, readVaultHistory)<{ day: string; nav_usdc: string; share_price_usdc: string | null; weights_bps: Record<string, number> }>`SELECT DISTINCT ON (day) day, nav_usdc, share_price_usdc, weights_bps FROM (SELECT to_char(sample_hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, sample_hour, nav_usdc::text AS nav_usdc, share_price_usdc::text AS share_price_usdc, weights_bps FROM flow_vault_samples WHERE fund_address = ${fund.toLowerCase()}) s ORDER BY day, sample_hour DESC`;
}
