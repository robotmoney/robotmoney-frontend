import { expect, test } from "bun:test";
import { readFlowVault, wholeSharePriceUsdc } from "../src/chain/flow-vault.ts";
import { sql } from "../src/db/client.ts";
import { flowBindDeployment, flowInception, flowRecord, flowRewind } from "../src/pipeline/stores/flow-index.ts";
import { handleFlowVault } from "../src/api/routes/flow-vault.ts";
import { flowEventTopic } from "../src/chain/flow-events.ts";
import { useCleanDatabase } from "./support/clean-db.ts";

useCleanDatabase(import.meta.file);

const word = (n: bigint) => n.toString(16).padStart(64, "0");
const encoded = (...values: bigint[]) => `0x${values.map(word).join("")}`;
test("reads fund, holdings and queue state at the same verified block", async () => {
  let call = 0;
  const params = Array.from({ length: 21 }, () => 0n); params[1] = 10n; params[18] = 5n;
  const asset = [0n, 1n, 5000n, 1n, 2n, 3n, 3000n, 60n, 0n, 4n, 60n];
  const vault = await readFlowVault("0xqueue", "0xfund", 12, "0xhash", async (batch) => {
    expect(batch.every((entry) => entry.method === "eth_call" ? entry.params?.[1] === "0xc" : entry.params?.[0] === "0xc")).toBe(true);
    const values = call++ === 0 ? [encoded(100n, 90n), encoded(80n), encoded(200n, 50n, 25n, 0n), encoded(1n, 0n, 0n, 0n, 0n, 5n, 100n), encoded(3n), encoded(...params), encoded(32n, 1n, 5000n), encoded(32n, 1n, ...asset), encoded(7n, 64n, 1n, 33n)] : [encoded(100n), encoded(123n)];
    return [...values.map((result) => ({ ok: true as const, result })), { ok: true as const, result: { hash: "0xhash" } }];
  });
  expect(vault).toMatchObject({ navUsdc: "100", totalShares: "80", roomAtLastGoodNavUsdc: "100", cancelCutoff: "85", pricePerMillionSharesUsdc: "123", priceBinding: false, keeperConfigured: true, holdings: [{ held: "33", targetBps: "5000", active: true }] });
});

test("refuses a vault read when the indexed block changes", async () => {
  await expect(readFlowVault("0xqueue", "0xfund", 12, "0xcanonical", async () => [{ ok: true as const, result: { hash: "0xorphan" } }])).rejects.toThrow("indexed block changed");
});

// Issue 1787: with the flow keys set to rmFUND's proxies (DEPLOY_4_PROXIES in
// frontend/public/assets/js/app/lib/deposit/manifest.js) over a bound index,
// the public feed answers 200. The chain reads are stubbed at fetch.
test("GET /api/public/flow/vault answers 200 for rmFUND's configured deployment", async () => {
  const queue = "0xbB414D1536Fef6c240e984a24F777ca0958e5439";
  const fund = "0xb2c17a384b6fc03d96D77f39E016aD7b9E34af2B";
  const params = Array.from({ length: 21 }, () => 0n); params[1] = 10n; params[18] = 5n;
  const asset = [0n, 1n, 5000n, 1n, 2n, 3n, 3000n, 60n, 0n, 4n, 60n];
  const bySelector: Record<string, string> = {
    "0x2d39d674": encoded(100n, 90n), "0x18160ddd": encoded(80n), "0x79502c55": encoded(200n, 50n, 25n, 0n),
    "0x6ad0690a": encoded(1n, 0n, 0n, 0n, 0n, 5n, 100n), "0x76671808": encoded(3n), "0x71d53fe4": encoded(...params),
    "0x9f163905": encoded(32n, 1n, 5000n), "0x7d53d9c1": encoded(32n, 1n, ...asset), "0x2eee90e3": encoded(7n, 64n, 1n, 33n),
    "0x648c691a": encoded(100n), "0x07a2d13a": encoded(123n),
    "0x60da3e83": encoded(0n), "0x55b39798": encoded(0n), // depositsPaused(), depositsPausedUntil() (issue 1789)
  };
  const realFetch = globalThis.fetch;
  const oldQueue = process.env.FLOW_QUEUE_ADDRESS, oldFund = process.env.FLOW_FUND_ADDRESS;
  process.env.FLOW_QUEUE_ADDRESS = queue; process.env.FLOW_FUND_ADDRESS = fund;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const calls = JSON.parse(String(init?.body)) as { id: number; method: string; params: [{ data: string }] }[];
    return Response.json(calls.map((c) => ({
      jsonrpc: "2.0", id: c.id,
      result: c.method === "eth_getBlockByNumber" ? { hash: "0xrmfund" } : bySelector[c.params[0].data.slice(0, 10)],
    })));
  }) as unknown as typeof fetch;
  try {
    await sql.begin(async (tx) => {
      await flowBindDeployment(tx, 8453, queue, fund);
      await flowRecord(tx, 8453, [{ number: 12, hash: "0xrmfund", timestamp: 1_764_000_000 }], []);
    });
    const response = await handleFlowVault(new Request("http://localhost/api/public/flow/vault"), "flow-vault-rmfund");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.indexedThrough).toEqual({ block: 12, hash: "0xrmfund", time: "2025-11-24T16:00:00.000Z" });
    expect(body.vault).toMatchObject({ navUsdc: "100", totalShares: "80", holdings: [{ held: "33", targetBps: "5000", active: true }] });
    // The combined shape: inception inside vault (issue 1793), state at the top level (issue 1789).
    expect(body.vault.inception).toBeNull();
    expect(body.state).toMatchObject({ depositsPaused: false, depositsPausedUntil: "0", depositsPausedSince: null });
  } finally {
    globalThis.fetch = realFetch;
    if (oldQueue === undefined) delete process.env.FLOW_QUEUE_ADDRESS; else process.env.FLOW_QUEUE_ADDRESS = oldQueue;
    if (oldFund === undefined) delete process.env.FLOW_FUND_ADDRESS; else process.env.FLOW_FUND_ADDRESS = oldFund;
  }
});

// Issue 1789: the vault feed's `state`, read at the indexed block. The fund's
// depositsPaused() and depositsPausedUntil() are stubbed at fetch, and the
// pause date is the newest indexed DepositsPaused log with no later unpause.
test("GET /api/public/flow/vault serves the deposit pause state, and null for what the fund does not expose", async () => {
  const queue = "0xbb414d1536fef6c240e984a24f777ca0958e5439";
  const fund = "0xb2c17a384b6fc03d96d77f39e016ad7b9e34af2b";
  const params = Array.from({ length: 21 }, () => 0n); params[1] = 10n; params[18] = 5n;
  const asset = [0n, 1n, 5000n, 1n, 2n, 3n, 3000n, 60n, 0n, 4n, 60n];
  let paused = 1n;
  const bySelector = (): Record<string, string> => ({
    "0x2d39d674": encoded(100n, 90n), "0x18160ddd": encoded(80n), "0x79502c55": encoded(200n, 50n, 25n, 0n),
    "0x6ad0690a": encoded(1n, 0n, 0n, 0n, 0n, 5n, 100n), "0x76671808": encoded(3n), "0x71d53fe4": encoded(...params),
    "0x9f163905": encoded(32n, 1n, 5000n), "0x7d53d9c1": encoded(32n, 1n, ...asset), "0x2eee90e3": encoded(7n, 64n, 1n, 33n),
    "0x648c691a": encoded(100n), "0x07a2d13a": encoded(123n),
    "0x60da3e83": encoded(paused), "0x55b39798": encoded(paused ? 1_800_000_000n : 0n),
  });
  const hashOf = (n: number) => `0x${word(BigInt(n))}`;
  const realFetch = globalThis.fetch;
  const oldQueue = process.env.FLOW_QUEUE_ADDRESS, oldFund = process.env.FLOW_FUND_ADDRESS;
  process.env.FLOW_QUEUE_ADDRESS = queue; process.env.FLOW_FUND_ADDRESS = fund;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const calls = JSON.parse(String(init?.body)) as { id: number; method: string; params: [{ data: string } | string] }[];
    const views = bySelector();
    return Response.json(calls.map((c) => ({
      jsonrpc: "2.0", id: c.id,
      result: c.method === "eth_getBlockByNumber" ? { hash: hashOf(parseInt(String(c.params[0]), 16)) } : views[(c.params[0] as { data: string }).data.slice(0, 10)],
    })));
  }) as unknown as typeof fetch;
  const read = async () => {
    const response = await handleFlowVault(new Request("http://localhost/api/public/flow/vault"), "flow-vault-state");
    expect(response.status).toBe(200);
    return (await response.json()).state;
  };
  const pauseLog = (block: number, name: "DepositsPaused" | "DepositsUnpaused") => ({ blockNumber: block, blockHash: hashOf(block), logIndex: 0, transactionHash: hashOf(block * 7), address: fund, topics: [flowEventTopic(name), `0x${word(BigInt(queue))}`], data: "0x" });
  try {
    await sql.begin(async (tx) => {
      await flowBindDeployment(tx, 8453, queue, fund);
      await flowRecord(tx, 8453, [{ number: 20, hash: hashOf(20), timestamp: 1_764_000_020 }], [pauseLog(20, "DepositsPaused")]);
      await flowRecord(tx, 8453, [{ number: 21, hash: hashOf(21), timestamp: 1_764_000_021 }], [pauseLog(21, "DepositsUnpaused")]);
    });
    // Paused on chain, and the newest indexed log is an unpause: the pause is not in the indexed logs.
    expect(await read()).toEqual({
      depositsPaused: true, depositsPausedUntil: "1800000000", depositsPausedSince: null, depositsPausedSinceReason: "pause not in the indexed logs",
      rebalancePaused: null, rebalancePausedReason: "not exposed by the fund", driftBandBps: null, driftBandReason: "not exposed by the fund",
    });
    await sql.begin((tx) => flowRecord(tx, 8453, [{ number: 22, hash: hashOf(22), timestamp: 1_764_000_022 }, { number: 23, hash: hashOf(23), timestamp: 1_764_000_023 }], [pauseLog(22, "DepositsPaused")]));
    expect(await read()).toEqual({
      depositsPaused: true, depositsPausedUntil: "1800000000", depositsPausedSince: "2025-11-24T16:00:22.000Z", depositsPausedSinceReason: null,
      rebalancePaused: null, rebalancePausedReason: "not exposed by the fund", driftBandBps: null, driftBandReason: "not exposed by the fund",
    });
    paused = 0n;
    expect(await read()).toMatchObject({ depositsPaused: false, depositsPausedUntil: "0", depositsPausedSince: null, depositsPausedSinceReason: null, rebalancePaused: null, driftBandBps: null });
  } finally {
    globalThis.fetch = realFetch;
    if (oldQueue === undefined) delete process.env.FLOW_QUEUE_ADDRESS; else process.env.FLOW_QUEUE_ADDRESS = oldQueue;
    if (oldFund === undefined) delete process.env.FLOW_FUND_ADDRESS; else process.env.FLOW_FUND_ADDRESS = oldFund;
  }
});

// Issue 1793: the whole-share price, each holding's symbol and decimals, and
// the vault's inception (its first settled deposit).
const WETH = `0x${"a".repeat(40)}`, BROKEN = `0x${"b".repeat(40)}`;
const abiString = (text: string) => { const hex = Buffer.from(text, "utf8").toString("hex"); return `0x${word(32n)}${word(BigInt(text.length))}${hex.padEnd(64, "0")}`; };
const twoHoldingFund = (views: (to: string, data: string) => string | null) => async (batch: readonly { method: string; params?: readonly unknown[] }[]) => batch.map((entry) => {
  if (entry.method === "eth_getBlockByNumber") return { ok: true as const, result: { hash: "0xhash" } };
  const { to, data } = entry.params![0] as { to: string; data: string };
  const result = views(to, data);
  return result === null ? { ok: false as const, error: { message: "execution reverted" } } : { ok: true as const, result };
});
const fundViews = (nav: bigint, supply: bigint, shareDecimals: bigint | null) => (to: string, data: string): string | null => {
  const params = Array.from({ length: 21 }, () => 0n); params[1] = 10n; params[18] = 5n;
  const asset = (token: string) => [0n, 1n, 5000n, 1n, BigInt(token), 3n, 3000n, 60n, 0n, 4n, 60n];
  const fixed: Record<string, string> = {
    "0x2d39d674": encoded(nav, 90n), "0x18160ddd": encoded(supply), "0x79502c55": encoded(10n ** 12n, 50n, 25n, 0n),
    "0x6ad0690a": encoded(1n, 0n, 0n, 0n, 0n, 5n, 100n), "0x76671808": encoded(3n), "0x71d53fe4": encoded(...params),
    "0x9f163905": encoded(32n, 2n, 5000n, 5000n), "0x7d53d9c1": encoded(32n, 2n, ...asset(WETH), ...asset(BROKEN)),
    "0x2eee90e3": encoded(7n, 64n, 2n, 33n, 44n), "0x648c691a": encoded(100n),
  };
  if (fixed[data.slice(0, 10)]) return fixed[data.slice(0, 10)]!;
  if (to === WETH && data === "0x95d89b41") return abiString("WETH");
  if (to === WETH && data === "0x313ce567") return encoded(18n);
  if (to === "0xfund" && data === "0x313ce567") return shareDecimals === null ? null : encoded(shareDecimals);
  if (to === "0xfund" && data.startsWith("0x07a2d13a")) return encoded(BigInt(`0x${data.slice(10)}`) * nav / supply);
  return null;
};

test("serves the USDC price of one whole share, equal to net assets over total shares", async () => {
  // 1,250,000.000000 USDC of net assets over 1,000,000 whole 24-decimal shares: 1.25 USDC a share.
  const nav = 1_250_000_000_000n, supply = 1_000_000n * 10n ** 24n;
  const vault = await readFlowVault("0xqueue", "0xfund", 12, "0xhash", twoHoldingFund(fundViews(nav, supply, 24n)));
  expect(vault.shareDecimals).toBe(24);
  expect(vault.sharePriceUsdc).toBe("1250000");
  expect(BigInt(vault.sharePriceUsdc!)).toBe(nav * 10n ** 24n / supply);
  expect(vault.pricePerMillionSharesUsdc).toBe("0");
});

test("names each holding by its token symbol and decimals, and serves null for a token it cannot read", async () => {
  const vault = await readFlowVault("0xqueue", "0xfund", 12, "0xhash", twoHoldingFund(fundViews(100n, 80n, 24n)));
  expect(vault.holdings.map((h) => ({ token: h.token, symbol: h.symbol, decimals: h.decimals }))).toEqual([
    { token: WETH, symbol: "WETH", decimals: 18 },
    { token: BROKEN, symbol: null, decimals: null },
  ]);
});

test("serves a null whole-share price, never zero, when the fund's decimals cannot be read", async () => {
  const vault = await readFlowVault("0xqueue", "0xfund", 12, "0xhash", twoHoldingFund(fundViews(100n, 80n, null)));
  expect(vault.shareDecimals).toBeNull();
  expect(vault.sharePriceUsdc).toBeNull();
  expect(wholeSharePriceUsdc(10n ** 18n, null)).toBeNull();
});

test("inception is the first settled deposit, dated and priced, and null before any", async () => {
  const QUEUE = `0x${"1".repeat(40)}`, KEEPER = `0x${"4".repeat(40)}`, SETTLED = "0x8ecc624c6f11fc84fecb7269245980bab9d25af8b2548d1d47212d16e53de860";
  // Its own chain id: the rmFUND test above binds 8453 in this file's database.
  const CHAIN = 84532;
  const hash = (n: number) => `0x${word(BigInt(n))}`, TIME = 1_700_000_000;
  const header = (n: number) => ({ number: n, hash: hash(n), timestamp: TIME + n });
  const settled = (block: number, id: bigint, price: bigint, minted: bigint) => ({ blockNumber: block, blockHash: hash(block), logIndex: 0, transactionHash: `0x${word(BigInt(block * 10))}`, address: QUEUE, topics: [SETTLED, `0x${word(id)}`, `0x${word(BigInt(KEEPER))}`], data: encoded(price, 0n, 0n, 0n, minted, 0n, 0n) });
  await sql.begin(async (tx) => { await flowBindDeployment(tx, CHAIN, QUEUE, `0x${"2".repeat(40)}`); });
  expect(await flowInception(sql, CHAIN, QUEUE)).toBeNull();
  // A settlement that minted nothing is not a deposit; the first that minted is inception.
  await sql.begin(async (tx) => { await flowRecord(tx, CHAIN, [header(100), header(110), header(120)], [settled(100, 1n, 10n ** 18n, 0n), settled(110, 2n, 125n * 10n ** 16n, 55n), settled(120, 3n, 2n * 10n ** 18n, 9n)]); });
  const inception = await flowInception(sql, CHAIN, QUEUE);
  expect(inception).toEqual({ block: 110, time: new Date((TIME + 110) * 1000).toISOString(), transactionHash: `0x${word(1100n)}`, settlementId: "2", sharePrice: 125n * 10n ** 16n });
  // A 1.25e18 price (10^36 scale) is 1.25 USDC for one whole 24-decimal share.
  expect(wholeSharePriceUsdc(inception!.sharePrice, 24)).toBe("1250000");
  // A reorg that orphans every minting settlement leaves no inception.
  await sql.begin(async (tx) => { await flowRewind(tx, CHAIN, 105); });
  expect(await flowInception(sql, CHAIN, QUEUE)).toBeNull();
});
