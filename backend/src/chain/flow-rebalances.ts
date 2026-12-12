// Issue 1789 (docs/technical/dapp-flow-api.md): rmFUND's rebalances and its
// deposit pause, read from the canonical flow index.
//
// Grouping rule (the issue's assumed default): the bound fund's canonical
// `Allocated`, `Pulled` and `Rebalanced` logs are read in (block, log index)
// order. A rebalance's legs are the `Allocated` and `Pulled` logs after the
// previous `Rebalanced` log, up to and including the transaction of the next
// `Rebalanced` log. Legs in a transaction that also carries a queue `Settled`
// log fund a settlement and belong to no rebalance. Legs after the newest
// `Rebalanced` log form one open rebalance.
import { on, registerQuery, type RegistryDb } from "../db/registry.ts";
import { decodeFlowEvent, flowEventTopic } from "./flow-events.ts";

const ALLOCATED = flowEventTopic("Allocated"), PULLED = flowEventTopic("Pulled"), REBALANCED = flowEventTopic("Rebalanced");
const SETTLED = flowEventTopic("Settled"), PAUSED = flowEventTopic("DepositsPaused"), UNPAUSED = flowEventTopic("DepositsUnpaused");

const REBALANCE_PROBE = { statement: "SELECT l.block_number, l.log_index, l.transaction_hash, l.address, l.topics, l.data, b.block_time FROM flow_index_logs l JOIN flow_index_blocks b ON b.chain_id = l.chain_id AND b.block_number = l.block_number AND b.block_hash = l.block_hash WHERE l.chain_id = $1 AND l.canonical AND b.canonical AND l.block_number <= $2 AND ((lower(l.address) = $3 AND lower(l.topics->>0) IN ($4, $5, $6)) OR (lower(l.address) = $7 AND lower(l.topics->>0) = $8)) ORDER BY l.block_number, l.log_index", params: [8453, 1, "0xfund", ALLOCATED, PULLED, REBALANCED, "0xqueue", SETTLED] } as const;
const readRebalanceLogs = registerQuery({ role: "rm_app", object: "flow_index_logs", privileges: ["SELECT"], site: "src/chain/flow-rebalances:logs", purpose: "Read the fund's canonical rebalance legs and the queue's settlements to group them.", callers: ["src/api/index"], probe: REBALANCE_PROBE });
const readRebalanceBlocks = registerQuery({ role: "rm_app", object: "flow_index_blocks", privileges: ["SELECT"], site: "src/chain/flow-rebalances:logs.blocks", purpose: "Date each rebalance log from its canonical block.", callers: ["src/api/index"], probe: REBALANCE_PROBE });
const PAUSE_PROBE = { statement: "SELECT l.topics, b.block_time FROM flow_index_logs l JOIN flow_index_blocks b ON b.chain_id = l.chain_id AND b.block_number = l.block_number AND b.block_hash = l.block_hash WHERE l.chain_id = $1 AND l.canonical AND b.canonical AND l.block_number <= $2 AND lower(l.address) = $3 AND lower(l.topics->>0) IN ($4, $5) ORDER BY l.block_number DESC, l.log_index DESC LIMIT 1", params: [8453, 1, "0xfund", PAUSED, UNPAUSED] } as const;
const readPauseLog = registerQuery({ role: "rm_app", object: "flow_index_logs", privileges: ["SELECT"], site: "src/chain/flow-rebalances:pause", purpose: "Find the fund's newest deposit pause or unpause log.", callers: ["src/api/index"], probe: PAUSE_PROBE });
const readPauseBlock = registerQuery({ role: "rm_app", object: "flow_index_blocks", privileges: ["SELECT"], site: "src/chain/flow-rebalances:pause.blocks", purpose: "Date the newest deposit pause from its canonical block.", callers: ["src/api/index"], probe: PAUSE_PROBE });

export interface RebalanceLog { block: number; logIndex: number; txHash: string; address: string; topics: string[]; data: string; time: string }
export interface RebalanceLeg { direction: "from" | "to"; index: string; adapter: string; amountUsdc: string; txHash: string; block: number }
export interface Rebalance {
  id: string; openedAt: string; closedAt: string | null; status: "settled" | "open"; totalMovedUsdc: string | null;
  tradesDone: number; tradesTotal: number; legs: RebalanceLeg[]; txs: string[];
}

/** Group ordered logs into rebalances, newest first. `logs` carries the fund's legs and closes and the queue's `Settled` logs. */
export function groupRebalances(logs: RebalanceLog[], fund: string, queue: string): Rebalance[] {
  fund = fund.toLowerCase(); queue = queue.toLowerCase();
  const settlementTxs = new Set(logs.filter((l) => l.address.toLowerCase() === queue && l.topics[0]?.toLowerCase() === SETTLED).map((l) => l.txHash.toLowerCase()));
  const done: Rebalance[] = [];
  let pending: { leg: RebalanceLeg; log: RebalanceLog }[] = [];
  let closedTx: string | null = null;
  const txsOf = (hashes: string[]) => [...new Set(hashes)];
  for (const log of logs) {
    if (log.address.toLowerCase() !== fund) continue;
    const event = decodeFlowEvent(log);
    if (!event) continue;
    if (event.name === "Allocated" || event.name === "Pulled") {
      if (settlementTxs.has(log.txHash.toLowerCase())) continue;
      const leg: RebalanceLeg = { direction: event.name === "Pulled" ? "from" : "to", index: event.args.index!, adapter: event.args.adapter!, amountUsdc: event.args.amount!, txHash: log.txHash, block: log.block };
      // A leg later in the transaction of the last close belongs to that rebalance.
      const last = done[done.length - 1];
      if (!pending.length && last && closedTx === log.txHash.toLowerCase()) {
        last.legs.push(leg); last.tradesDone++; last.tradesTotal++;
        continue;
      }
      pending.push({ leg, log });
    } else if (event.name === "Rebalanced") {
      const legs = pending.map((p) => p.leg);
      done.push({
        id: `${log.txHash}:${log.logIndex}`, openedAt: pending[0]?.log.time ?? log.time, closedAt: log.time, status: "settled", totalMovedUsdc: event.args.totalMoved!,
        tradesDone: legs.length, tradesTotal: legs.length, legs, txs: txsOf([...legs.map((l) => l.txHash), log.txHash]),
      });
      pending = [];
      closedTx = log.txHash.toLowerCase();
    }
  }
  const out = [...done];
  if (pending.length) {
    const legs = pending.map((p) => p.leg), first = pending[0]!.log;
    out.push({ id: `${first.txHash}:${first.logIndex}`, openedAt: first.time, closedAt: null, status: "open", totalMovedUsdc: null, tradesDone: legs.length, tradesTotal: legs.length, legs, txs: txsOf(legs.map((l) => l.txHash)) });
  }
  return out.reverse();
}

/** The bound fund's rebalances through the indexed block, newest first. */
export async function flowRebalances(db: RegistryDb, chainId: number, queue: string, fund: string, through: number): Promise<Rebalance[]> {
  const rows = await on(db, readRebalanceLogs, readRebalanceBlocks)<{ block_number: string; log_index: number; transaction_hash: string; address: string; topics: string[]; data: string; block_time: Date }>`SELECT l.block_number, l.log_index, l.transaction_hash, l.address, l.topics, l.data, b.block_time FROM flow_index_logs l JOIN flow_index_blocks b ON b.chain_id = l.chain_id AND b.block_number = l.block_number AND b.block_hash = l.block_hash WHERE l.chain_id = ${chainId} AND l.canonical AND b.canonical AND l.block_number <= ${through} AND ((lower(l.address) = ${fund.toLowerCase()} AND lower(l.topics->>0) IN (${ALLOCATED}, ${PULLED}, ${REBALANCED})) OR (lower(l.address) = ${queue.toLowerCase()} AND lower(l.topics->>0) = ${SETTLED})) ORDER BY l.block_number, l.log_index`;
  return groupRebalances(rows.map((r) => ({ block: Number(r.block_number), logIndex: Number(r.log_index), txHash: r.transaction_hash, address: r.address, topics: r.topics, data: r.data, time: r.block_time.toISOString() })), fund, queue);
}

/** The ISO block time of the newest indexed `DepositsPaused` log with no later `DepositsUnpaused`, or null. */
export async function flowDepositsPausedSince(db: RegistryDb, chainId: number, fund: string, through: number): Promise<string | null> {
  const rows = await on(db, readPauseLog, readPauseBlock)<{ topics: string[]; block_time: Date }>`SELECT l.topics, b.block_time FROM flow_index_logs l JOIN flow_index_blocks b ON b.chain_id = l.chain_id AND b.block_number = l.block_number AND b.block_hash = l.block_hash WHERE l.chain_id = ${chainId} AND l.canonical AND b.canonical AND l.block_number <= ${through} AND lower(l.address) = ${fund.toLowerCase()} AND lower(l.topics->>0) IN (${PAUSED}, ${UNPAUSED}) ORDER BY l.block_number DESC, l.log_index DESC LIMIT 1`;
  const row = rows[0];
  return row && row.topics[0]?.toLowerCase() === PAUSED ? row.block_time.toISOString() : null;
}

/** The vault feed's `state` object (issue 1789). */
export function flowVaultState(pause: { depositsPaused: boolean; depositsPausedUntil: string }, pausedSince: string | null) {
  const since = pause.depositsPaused ? pausedSince : null;
  return {
    depositsPaused: pause.depositsPaused, depositsPausedUntil: pause.depositsPausedUntil,
    depositsPausedSince: since, depositsPausedSinceReason: pause.depositsPaused && since === null ? "pause not in the indexed logs" : null,
    // Neither is exposed by the fund today: no call, constant or event in the repo reports them.
    rebalancePaused: null, rebalancePausedReason: "not exposed by the fund",
    driftBandBps: null, driftBandReason: "not exposed by the fund",
  };
}
