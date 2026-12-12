// Issue 1788: rmFUND's hourly samples and GET /api/public/flow/vault/history.
// The fund's reads are stubbed at fetch; the samples reach the test database
// through the in-process pipeline transport (tests/preload.ts), as the worker's
// do in production.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROUTES } from "@robotmoney/contract";
import { flowSampleSharePrice, readFlowVaultSample } from "../src/chain/flow-vault.ts";
import { sql } from "../src/db/client.ts";
import { flowBindDeployment, flowRecord } from "../src/pipeline/stores/flow-index.ts";
import { handleFlowVaultHistory } from "../src/api/routes/flow-vault.ts";
import { resetFlowVaultSampleIdleLog, sampleFlowVault } from "../src/worker/handlers/flow-vault-sample.ts";
import { SCHEDULES } from "../src/db/seed.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";

// Per test: each one binds the index and records its own checkpoints and samples.
useCleanDatabasePerTest(import.meta.file);

const QUEUE = "0xbb414d1536fef6c240e984a24f777ca0958e5439";
const FUND = "0xb2c17a384b6fc03d96d77f39e016ad7b9e34af2b";
// The served response these samples give, captured once and read by
// scripts/tests/unit/vault-history.test.ts against readHistory().
const CAPTURED = join(import.meta.dir, "..", "..", "scripts", "tests", "unit", "fixtures", "flow-vault-history.json");

const word = (n: bigint) => n.toString(16).padStart(64, "0");
const encoded = (...values: bigint[]) => `0x${values.map(word).join("")}`;
const SHARE = 10n ** 24n;
/** currentWeightsBps(): (uint256[] bps, uint256 idleBps). */
const weightsWord = (bps: bigint[], idle: bigint) => encoded(64n, idle, BigInt(bps.length), ...bps);

interface FundState { nav: bigint; supply: bigint; weights: bigint[]; idle: bigint; hash?: string }

/** Answer the fund's reads from `byBlock`, recording every block tag an eth_call carried. */
function stubFund(byBlock: Record<string, FundState>, tags: string[]): () => void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const calls = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] }[];
    return Response.json(calls.map((c) => {
      if (c.method === "eth_getBlockByNumber") {
        const tag = c.params[0] as string;
        tags.push(tag);
        return { jsonrpc: "2.0", id: c.id, result: { hash: byBlock[tag]?.hash ?? `0xhash${parseInt(tag, 16)}` } };
      }
      const [call, tag] = c.params as [{ to: string; data: string }, string];
      tags.push(tag);
      expect(call.to.toLowerCase()).toBe(FUND);
      const s = byBlock[tag]!;
      const result = ({
        "0x2d39d674": encoded(s.nav, 1_764_000_000n), // lastGoodNav()
        "0x18160ddd": encoded(s.supply), // totalSupply()
        "0x313ce567": encoded(24n), // decimals()
        "0xfb5e5b17": weightsWord(s.weights, s.idle), // currentWeightsBps()
      } as Record<string, string>)[call.data.slice(0, 10)];
      return { jsonrpc: "2.0", id: c.id, result };
    }));
  }) as unknown as typeof fetch;
  return () => { globalThis.fetch = realFetch; };
}

/** Run with the flow keys set; null unsets a key. */
async function withFlowEnv(run: () => Promise<void>, queue: string | null = QUEUE, fund: string | null = FUND) {
  const saved = [process.env.FLOW_QUEUE_ADDRESS, process.env.FLOW_FUND_ADDRESS];
  if (queue === null) delete process.env.FLOW_QUEUE_ADDRESS; else process.env.FLOW_QUEUE_ADDRESS = queue;
  if (fund === null) delete process.env.FLOW_FUND_ADDRESS; else process.env.FLOW_FUND_ADDRESS = fund;
  try { await run(); } finally {
    if (saved[0] === undefined) delete process.env.FLOW_QUEUE_ADDRESS; else process.env.FLOW_QUEUE_ADDRESS = saved[0];
    if (saved[1] === undefined) delete process.env.FLOW_FUND_ADDRESS; else process.env.FLOW_FUND_ADDRESS = saved[1];
  }
}

const unix = (iso: string) => Date.parse(iso) / 1000;
const checkpoint = (number: number, iso: string) => flowRecord(sql, 8453, [{ number, hash: `0xhash${number}`, timestamp: unix(iso) }], []);
const rowCount = async () => Number((await sql<{ n: string }[]>`SELECT count(*)::text AS n FROM flow_vault_samples`)[0]!.n);
const history = (ip: string) => handleFlowVaultHistory(new Request(`http://localhost${ROUTES.flow.vaultHistory}`), ip);

test("the migration creates flow_vault_samples keyed by (fund_address, sample_hour) with the sample's columns", async () => {
  const columns = await sql<{ column_name: string; data_type: string }[]>`
    SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'flow_vault_samples' ORDER BY ordinal_position`;
  expect(Object.fromEntries(columns.map((c) => [c.column_name, c.data_type]))).toEqual({
    fund_address: "text", sample_hour: "timestamp with time zone", block_number: "bigint", block_hash: "text",
    block_time: "timestamp with time zone", nav_usdc: "numeric", total_shares: "numeric", share_decimals: "smallint",
    share_price_usdc: "numeric", weights_bps: "jsonb", sampled_at: "timestamp with time zone",
  });
  const key = await sql<{ attname: string }[]>`
    SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
     WHERE i.indrelid = 'public.flow_vault_samples'::regclass AND i.indisprimary ORDER BY array_position(i.indkey, a.attnum)`;
  expect(key.map((k) => k.attname)).toEqual(["fund_address", "sample_hour"]);
});

test("flow.vault_sample is seeded hourly and enabled, and the migration adds the same row", async () => {
  expect(SCHEDULES.find((s) => s.kind === "flow.vault_sample")).toMatchObject({ cron: "0 * * * *", enabled: true, catchupPolicy: "latest-only" });
  const rows = await sql<{ cron: string; enabled: boolean }[]>`SELECT cron, enabled FROM job_schedules WHERE kind = 'flow.vault_sample'`;
  expect([...rows]).toEqual([{ cron: "0 * * * *", enabled: true }]);
});

test("while the flow keys are empty the route answers 404 {enabled:false} and the job reads and writes nothing", async () => {
  let fetches = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { fetches++; throw new Error("no network expected"); }) as unknown as typeof fetch;
  const before = await rowCount();
  try {
    resetFlowVaultSampleIdleLog();
    await withFlowEnv(async () => {
      expect(await sampleFlowVault()).toMatchObject({ idle: true });
      const res = await history("flow-history-dormant");
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ enabled: false });
    }, "", "");
    await withFlowEnv(async () => { expect(await sampleFlowVault()).toMatchObject({ idle: true }); }, null, null);
  } finally { globalThis.fetch = realFetch; }
  expect(fetches).toBe(0);
  expect(await rowCount()).toBe(before);
});

test("every read in one sample carries the indexed block's tag, and a changed hash writes nothing", async () => {
  await flowBindDeployment(sql, 8453, QUEUE, FUND);
  await checkpoint(12, "2026-11-30T08:10:00Z");
  const tags: string[] = [];
  const restore = stubFund({ "0xc": { nav: 1_000_000_000n, supply: 1000n * SHARE, weights: [5000n, 4990n], idle: 10n, hash: "0xorphan" } }, tags);
  try {
    await withFlowEnv(async () => { await expect(sampleFlowVault()).rejects.toThrow("indexed block changed"); });
  } finally { restore(); }
  expect(tags.length).toBe(5); // four eth_calls and the header
  expect(new Set(tags)).toEqual(new Set(["0xc"]));
  expect(await rowCount()).toBe(0);
});

test("two runs in the same hour leave exactly one row, read at one block", async () => {
  await flowBindDeployment(sql, 8453, QUEUE, FUND);
  await checkpoint(20, "2026-11-30T09:05:00Z");
  const tags: string[] = [];
  const restore = stubFund({ "0x14": { nav: 1_000_000_000n, supply: 1000n * SHARE, weights: [5000n, 4990n], idle: 10n } }, tags);
  try {
    await withFlowEnv(async () => {
      expect(await sampleFlowVault()).toMatchObject({ block: 20, sampleHour: "2026-11-30T09:00:00.000Z", recorded: true });
      // A later checkpoint in the same hour: the hour already holds a sample.
      await checkpoint(21, "2026-11-30T09:40:00Z");
      const tags21 = stubFund({ "0x15": { nav: 2_000_000_000n, supply: 1000n * SHARE, weights: [5000n, 4990n], idle: 10n } }, []);
      try { expect(await sampleFlowVault()).toMatchObject({ block: 21, recorded: false }); } finally { tags21(); }
    });
  } finally { restore(); }
  expect(new Set(tags)).toEqual(new Set(["0x14"]));
  const rows = await sql<{ block_number: string; nav_usdc: string }[]>`SELECT block_number::text, nav_usdc::text FROM flow_vault_samples WHERE sample_hour = '2026-11-30T09:00:00Z'`;
  expect([...rows]).toEqual([{ block_number: "20", nav_usdc: "1000000000" }]);
});

test("price is 6-decimal USDC per whole share, nav 2-decimal USDC and weights integer bps by holding index and idle", async () => {
  // lastGoodNav 2,999.335 USDC; totalSupply 2,996.6 whole shares (24 decimals).
  const sample = await readFlowVaultSample(FUND, 7, "0xh", async (batch) => {
    expect(batch.every((e) => (e.method === "eth_call" ? e.params?.[1] : e.params?.[0]) === "0x7")).toBe(true);
    return [...[encoded(2_999_335_000n, 1n), encoded(29_966n * 10n ** 23n), encoded(24n), weightsWord([2500n, 7470n], 30n)].map((result) => ({ ok: true as const, result: result as unknown })), { ok: true as const, result: { hash: "0xh" } as unknown }];
  });
  expect(sample).toEqual({ navUsdc: "2999335000", totalShares: "2996600000000000000000000000", shareDecimals: 24, sharePriceUsdc: "1000913", weights: { "0": 2500, "1": 7470, idle: 30 } });
  // 2,999.335 / 2,996.6 = 1.0009127... USDC a share, rounded half up to 1.000913.
  expect(flowSampleSharePrice(2_999_335_000n, 0n, 24)).toBeNull();
  expect(flowSampleSharePrice(2_999_335_000n, 1n, null)).toBeNull();
});

test("GET history serves the last sample of each UTC day, oldest first, leaves out a day with none, and is byte-identical on repeat", async () => {
  await flowBindDeployment(sql, 8453, QUEUE, FUND);
  // Three samples on 1 Dec, none on 2 Dec, one on 3 Dec.
  const blocks: [number, string, FundState][] = [
    [100, "2026-12-01T01:05:00Z", { nav: 2_990_000_000n, supply: 2990n * SHARE, weights: [2500n, 7400n], idle: 100n }],
    [101, "2026-12-01T09:30:00Z", { nav: 2_995_000_000n, supply: 2990n * SHARE, weights: [2500n, 7450n], idle: 50n }],
    [102, "2026-12-01T23:59:59Z", { nav: 2_999_335_000n, supply: 29_966n * 10n ** 23n, weights: [2500n, 7470n], idle: 30n }],
    [103, "2026-12-03T12:00:00Z", { nav: 3_010_004_999n, supply: 3000n * SHARE, weights: [2600n, 7380n], idle: 20n }],
  ];
  const states = Object.fromEntries(blocks.map(([n, , s]) => [`0x${n.toString(16)}`, s]));
  const restore = stubFund(states, []);
  try {
    await withFlowEnv(async () => {
      for (const [n, iso] of blocks) {
        await checkpoint(n, iso);
        expect(await sampleFlowVault()).toMatchObject({ block: n, recorded: true });
      }
      const first = await history("flow-history-1");
      expect(first.status).toBe(200);
      const text = await first.text();
      expect(JSON.parse(text)).toEqual({
        schemaVersion: 1,
        days: [
          { date: "2026-12-01", price: 1.000913, nav: 2999.34, weights: { "0": 2500, "1": 7470, idle: 30 } },
          { date: "2026-12-03", price: 1.003335, nav: 3010.0, weights: { "0": 2600, "1": 7380, idle: 20 } },
        ],
      });
      expect(text).toBe(readFileSync(CAPTURED, "utf8").trim());
      const second = await history("flow-history-2");
      expect(await second.text()).toBe(text);
    });
  } finally { restore(); }
});

test("the route is ROUTES.flow.vaultHistory, dispatched by the api to the history handler", () => {
  expect(ROUTES.flow.vaultHistory).toBe("/api/public/flow/vault/history");
  const api = readFileSync(join(import.meta.dir, "..", "src", "api", "index.ts"), "utf8");
  expect(api).toContain(`if (pathname === "${ROUTES.flow.vaultHistory}") return handleFlowVaultHistory(req, clientIp);`);
});

test("a recorded sample is immutable", async () => {
  await flowBindDeployment(sql, 8453, QUEUE, FUND);
  await checkpoint(30, "2026-11-30T10:00:00Z");
  const restore = stubFund({ "0x1e": { nav: 1n, supply: SHARE, weights: [], idle: 10_000n } }, []);
  try { await withFlowEnv(async () => { expect(await sampleFlowVault()).toMatchObject({ recorded: true }); }); } finally { restore(); }
  // The api's role holds no UPDATE or DELETE, and the family's triggers refuse both for any role.
  await expect(sql`UPDATE flow_vault_samples SET nav_usdc = 0`).rejects.toThrow("permission denied for table flow_vault_samples");
  await expect(sql`DELETE FROM flow_vault_samples`).rejects.toThrow("permission denied for table flow_vault_samples");
  const triggers = await sql<{ tgname: string; tgenabled: string }[]>`SELECT tgname, tgenabled FROM pg_trigger WHERE tgrelid = 'public.flow_vault_samples'::regclass AND NOT tgisinternal ORDER BY tgname`;
  expect([...triggers]).toEqual([{ tgname: "flow_vault_samples_immutable", tgenabled: "A" }, { tgname: "flow_vault_samples_immutable_row", tgenabled: "A" }]);
});
