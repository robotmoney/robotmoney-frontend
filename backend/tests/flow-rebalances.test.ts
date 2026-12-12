// Issue 1789: GET /api/public/flow/vault/rebalances, from fixed canonical
// logs in a migrated Postgres. Two finished rebalances, a settlement's funding
// legs, an orphaned leg and trailing legs with no `Rebalanced` log.
import { afterEach, expect, test } from "bun:test";
import { ROUTES } from "@robotmoney/contract";
import { sql } from "../src/db/client.ts";
import { flowBindDeployment, flowRecord, flowRewind } from "../src/pipeline/stores/flow-index.ts";
import type { FlowLog } from "../src/chain/flow-indexer.ts";
import { flowEventTopic } from "../src/chain/flow-events.ts";
import { handleFlowVaultRebalances } from "../src/api/routes/flow-vault-rebalances.ts";
import { useCleanDatabase } from "./support/clean-db.ts";

useCleanDatabase(import.meta.file);

const QUEUE = "0xbb414d1536fef6c240e984a24f777ca0958e5439";
const FUND = "0xb2c17a384b6fc03d96d77f39e016ad7b9e34af2b";
const ADAPTER_A = `0x${"a1".repeat(20)}`, ADAPTER_B = `0x${"b2".repeat(20)}`;
const word = (value: bigint | string) => (typeof value === "string" ? value.replace(/^0x/, "").toLowerCase() : value.toString(16)).padStart(64, "0");
const hashOf = (n: number, tag = "00") => `0x${tag}${word(BigInt(n)).slice(2)}`;
const TIME = 1_764_000_000;
const timeOf = (n: number) => new Date((TIME + n * 2) * 1000).toISOString();
const txOf = (name: string) => `0x${word(BigInt(`0x${Buffer.from(name).toString("hex")}`))}`;
const leg = (event: "Allocated" | "Pulled", block: number, logIndex: number, tx: string, index: bigint, adapter: string, amount: bigint, blockHash = hashOf(block)): FlowLog =>
  ({ blockNumber: block, blockHash, logIndex, transactionHash: tx, address: FUND, topics: [flowEventTopic(event), `0x${word(index)}`, `0x${word(adapter)}`], data: `0x${word(amount)}` });
const rebalanced = (block: number, logIndex: number, tx: string, total: bigint): FlowLog =>
  ({ blockNumber: block, blockHash: hashOf(block), logIndex, transactionHash: tx, address: FUND, topics: [flowEventTopic("Rebalanced")], data: `0x${word(total)}` });
const settled = (block: number, logIndex: number, tx: string): FlowLog =>
  ({ blockNumber: block, blockHash: hashOf(block), logIndex, transactionHash: tx, address: QUEUE, topics: [flowEventTopic("Settled"), `0x${word(9n)}`, `0x${word(ADAPTER_A)}`], data: `0x${[10n ** 36n, 0n, 0n, 60n, 55n, 0n, 0n].map(word).join("")}` });

const TX = { a: txOf("a"), b: txOf("b"), settle: txOf("settle"), d: txOf("d"), orphan: txOf("orphan"), e: txOf("e"), f: txOf("f") };
const header = (n: number, hash = hashOf(n)) => ({ number: n, hash, timestamp: TIME + n * 2 });

const saved = { queue: process.env.FLOW_QUEUE_ADDRESS, fund: process.env.FLOW_FUND_ADDRESS };
afterEach(() => {
  if (saved.queue === undefined) delete process.env.FLOW_QUEUE_ADDRESS; else process.env.FLOW_QUEUE_ADDRESS = saved.queue;
  if (saved.fund === undefined) delete process.env.FLOW_FUND_ADDRESS; else process.env.FLOW_FUND_ADDRESS = saved.fund;
});
let ip = 0;
const request = async (status: number) => {
  const response = await handleFlowVaultRebalances(new Request(`http://localhost${ROUTES.flow.vaultRebalances}`), `flow-rebalances-${ip++}`);
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return response.json();
};

test("503 while the index has no checkpoint, and while it is bound to other contracts", async () => {
  process.env.FLOW_QUEUE_ADDRESS = QUEUE; process.env.FLOW_FUND_ADDRESS = FUND;
  await sql.begin((tx) => flowBindDeployment(tx, 8453, QUEUE, FUND));
  expect(await request(503)).toEqual({ error: "flow index unavailable" });
  await sql.begin((tx) => flowRecord(tx, 8453, [header(1)], []));
  process.env.FLOW_FUND_ADDRESS = `0x${"9".repeat(40)}`;
  expect(await request(503)).toEqual({ error: "flow index unavailable" });
});

test("serves two settled rebalances and the open one, newest first, from canonical logs", async () => {
  process.env.FLOW_QUEUE_ADDRESS = QUEUE; process.env.FLOW_FUND_ADDRESS = FUND;
  await sql.begin(async (tx) => {
    await flowBindDeployment(tx, 8453, QUEUE, FUND);
    await flowRecord(tx, 8453, [100, 101, 102, 103].map((n) => header(n)), [
      // Rebalance 1 spans two transactions; a leg after its close in the closing transaction is its own.
      leg("Pulled", 100, 0, TX.a, 0n, ADAPTER_A, 500n),
      leg("Allocated", 101, 0, TX.b, 1n, ADAPTER_B, 300n),
      rebalanced(101, 1, TX.b, 500n),
      leg("Allocated", 101, 2, TX.b, 2n, ADAPTER_B, 200n),
      // A settlement's funding legs: same transaction as a queue Settled log.
      settled(102, 0, TX.settle),
      leg("Pulled", 102, 1, TX.settle, 0n, ADAPTER_A, 60n),
      leg("Allocated", 102, 2, TX.settle, 1n, ADAPTER_B, 60n),
      // Rebalance 2, one transaction.
      leg("Pulled", 103, 0, TX.d, 1n, ADAPTER_B, 250n),
      leg("Allocated", 103, 1, TX.d, 0n, ADAPTER_A, 250n),
      rebalanced(103, 2, TX.d, 250n),
    ]);
    // An orphaned block 104 with a leg, then the canonical 104 and 105 with the open rebalance's legs.
    await flowRecord(tx, 8453, [header(104, hashOf(104, "ff"))], [leg("Pulled", 104, 0, TX.orphan, 0n, ADAPTER_A, 999n, hashOf(104, "ff"))]);
    await flowRewind(tx, 8453, 103);
    await flowRecord(tx, 8453, [header(104), header(105)], [
      leg("Pulled", 104, 0, TX.e, 0n, ADAPTER_A, 100n),
      leg("Allocated", 105, 3, TX.f, 1n, ADAPTER_B, 100n),
    ]);
  });
  const body = await request(200);
  expect(body).toEqual({
    schemaVersion: 1,
    indexedThrough: { block: 105, hash: hashOf(105), time: timeOf(105) },
    rebalances: [
      {
        id: `${TX.e}:0`, openedAt: timeOf(104), closedAt: null, status: "open", totalMovedUsdc: null, tradesDone: 2, tradesTotal: 2,
        legs: [
          { direction: "from", index: "0", adapter: ADAPTER_A, amountUsdc: "100", txHash: TX.e, block: 104 },
          { direction: "to", index: "1", adapter: ADAPTER_B, amountUsdc: "100", txHash: TX.f, block: 105 },
        ],
        txs: [TX.e, TX.f],
      },
      {
        id: `${TX.d}:2`, openedAt: timeOf(103), closedAt: timeOf(103), status: "settled", totalMovedUsdc: "250", tradesDone: 2, tradesTotal: 2,
        legs: [
          { direction: "from", index: "1", adapter: ADAPTER_B, amountUsdc: "250", txHash: TX.d, block: 103 },
          { direction: "to", index: "0", adapter: ADAPTER_A, amountUsdc: "250", txHash: TX.d, block: 103 },
        ],
        txs: [TX.d],
      },
      {
        id: `${TX.b}:1`, openedAt: timeOf(100), closedAt: timeOf(101), status: "settled", totalMovedUsdc: "500", tradesDone: 3, tradesTotal: 3,
        legs: [
          { direction: "from", index: "0", adapter: ADAPTER_A, amountUsdc: "500", txHash: TX.a, block: 100 },
          { direction: "to", index: "1", adapter: ADAPTER_B, amountUsdc: "300", txHash: TX.b, block: 101 },
          { direction: "to", index: "2", adapter: ADAPTER_B, amountUsdc: "200", txHash: TX.b, block: 101 },
        ],
        txs: [TX.a, TX.b],
      },
    ],
  });
  // Neither the settlement's funding legs nor the orphaned leg is in any rebalance.
  const legTxs = body.rebalances.flatMap((r: { legs: { txHash: string }[] }) => r.legs.map((l) => l.txHash));
  expect(legTxs).not.toContain(TX.settle);
  expect(legTxs).not.toContain(TX.orphan);
  expect(JSON.stringify(body)).not.toContain("999");
});
