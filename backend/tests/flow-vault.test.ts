import { describe, expect, test } from "bun:test";
import { readFlowVault, wholeSharePriceUsdc } from "../src/chain/flow-vault.ts";
import { sql } from "../src/db/client.ts";
import { flowBindDeployment, flowDeployment, flowInception, flowRecord, flowRewind } from "../src/pipeline/stores/flow-index.ts";
import { handleFlowVault } from "../src/api/routes/flow-vault.ts";
import { flowEventTopic } from "../src/chain/flow-events.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { VENUES, apyBpsFromPerSecond, venueApyBps, wholeTokenPriceUsdc } from "../src/chain/flow-venue-rates.ts";
import { config } from "../src/config.ts";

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

// Issue 1790: each holding's value, price and yield, and the gap between NAV
// and what the holdings add up to, read at the indexed block. The fund, the
// tokens and the venues are stubbed at fetch, keyed by address and selector.
describe("vault holdings priced at the indexed block (issue 1790)", () => {
  const queue = "0xbb414d1536fef6c240e984a24f777ca0958e5439";
  const fund = "0xb2c17a384b6fc03d96d77f39e016ad7b9e34af2b";
  const AAVE = "0x1ccaa5fd0cd17df9f1e4c278bf372476dd86be55", MOONWELL = "0x74d61d7417a47bd4f15ea7338383c86527bda065", COMPOUND = "0x1420381b3bf85a669a9be73bc5ec14c76a73ca24";
  const UNKNOWN = `0x${"d".repeat(40)}`, USDC = config.vault.usdc.toLowerCase();
  const AAVE_POOL = `0x${"a1".repeat(20)}`, COMET = `0x${"c1".repeat(20)}`, MTOKEN = `0x${"e1".repeat(20)}`, OTHER_POOL = `0x${"f1".repeat(20)}`;
  const WETH_TOKEN = "0x4200000000000000000000000000000000000006", CBBTC = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";
  const ZERO_ADDR = `0x${"0".repeat(40)}`;
  // index: kind, adapter, token, pool, held, assetValue
  const book: [bigint, string, string, string, bigint, bigint][] = [
    [0n, AAVE, USDC, AAVE_POOL, 1_000_000_000n, 1_000_500_000n],
    [0n, COMPOUND, USDC, COMET, 500_000_000n, 500_000_000n],
    [0n, MOONWELL, USDC, MTOKEN, 250_000_000n, 250_000_000n],
    [1n, ZERO_ADDR, WETH_TOKEN, ZERO_ADDR, 2n * 10n ** 18n, 6_000_123_456n],
    [1n, ZERO_ADDR, CBBTC, ZERO_ADDR, 0n, 0n],
    [0n, UNKNOWN, USDC, OTHER_POOL, 100_000_000n, 100_000_000n],
  ];
  const idle = 7n, nav = 7_850_700_000n;
  const params = Array.from({ length: 21 }, () => 0n); params[1] = 10n; params[18] = 5n;
  const n = BigInt(book.length);
  const aaveReserve = [0n, 10n ** 27n, 5n * 10n ** 25n, ...Array.from({ length: 12 }, () => 0n)]; // currentLiquidityRate 5% a year, ray
  // Each stubbed read; `fail` names the ones that revert in a given request.
  const view = (to: string, data: string, fail: Set<string>): string | null => {
    const sel = data.slice(0, 10), key = `${to.toLowerCase()}:${sel}`;
    if (fail.has(key) || fail.has(`${key}:${data.slice(10)}`)) return null;
    const fixed: Record<string, string> = {
      "0x2d39d674": encoded(nav, 90n), "0x18160ddd": encoded(80n), "0x79502c55": encoded(10n ** 12n, 50n, 25n, 0n),
      "0x6ad0690a": encoded(1n, 0n, 0n, 0n, 0n, 5n, 100n), "0x76671808": encoded(3n), "0x71d53fe4": encoded(...params),
      "0x9f163905": encoded(32n, n, ...book.map(() => 1000n)),
      "0x7d53d9c1": encoded(32n, n, ...book.flatMap(([kind, adapter, token, pool]) => [kind, 1n, 5000n, BigInt(adapter), BigInt(token), BigInt(pool), 3000n, 60n, 0n, 4n, 60n])),
      "0x2eee90e3": encoded(idle, 64n, n, ...book.map((b) => b[4])), "0x648c691a": encoded(100n),
      "0x60da3e83": encoded(0n), "0x55b39798": encoded(0n),
    };
    if (to.toLowerCase() === fund && sel === "0x57e937c5") { const i = Number(BigInt(`0x${data.slice(10)}`)); return book[i] ? encoded(book[i]![5]) : null; } // assetValue(uint256)
    if (to.toLowerCase() === fund && sel === "0x07a2d13a") return encoded(123n);
    if (to.toLowerCase() === fund && sel === "0x313ce567") return encoded(24n);
    if (fixed[sel]) return fixed[sel]!;
    if (to.toLowerCase() === WETH_TOKEN && sel === "0x313ce567") return encoded(18n);
    if (to.toLowerCase() === CBBTC && sel === "0x313ce567") return encoded(8n);
    if (to.toLowerCase() === AAVE_POOL && data === `0x35ea6a75${word(BigInt(USDC))}`) return encoded(...aaveReserve); // getReserveData(USDC)
    if (to.toLowerCase() === COMET && sel === "0x7eb71131") return encoded(8n * 10n ** 17n); // getUtilization(): 80%
    if (to.toLowerCase() === COMET && data === `0xd955759d${word(8n * 10n ** 17n)}`) return encoded(1_268_391_679n); // getSupplyRate(0.8e18), per second
    if (to.toLowerCase() === MTOKEN && sel === "0xd3bd2c72") return encoded(951_293_759n); // supplyRatePerTimestamp()
    if (to.toLowerCase() === OTHER_POOL) return encoded(10n ** 18n); // never read: the adapter is not a known venue
    return null;
  };
  let recorded = false;
  const TIME = 1_764_000_100, AT = new Date(TIME * 1000).toISOString();
  async function serve(fail: string[] = []) {
    const failing = new Set(fail);
    const realFetch = globalThis.fetch;
    const oldQueue = process.env.FLOW_QUEUE_ADDRESS, oldFund = process.env.FLOW_FUND_ADDRESS;
    process.env.FLOW_QUEUE_ADDRESS = queue; process.env.FLOW_FUND_ADDRESS = fund;
    const seen: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      const calls = JSON.parse(String(init?.body)) as { id: number; method: string; params: [{ to: string; data: string }] }[];
      return Response.json(calls.map((c) => {
        if (c.method === "eth_getBlockByNumber") return { jsonrpc: "2.0", id: c.id, result: { hash: "0xpriced" } };
        seen.push(`${c.params[0].to.toLowerCase()}:${c.params[0].data.slice(0, 10)}`);
        const result = view(c.params[0].to, c.params[0].data, failing);
        return result === null ? { jsonrpc: "2.0", id: c.id, error: { code: 3, message: "execution reverted" } } : { jsonrpc: "2.0", id: c.id, result };
      }));
    }) as unknown as typeof fetch;
    try {
      // The tests above bind this deployment in the file's database; a later block is this test's indexed block.
      if (!recorded) {
        await sql.begin(async (tx) => {
          if (!(await flowDeployment(tx, 8453))) await flowBindDeployment(tx, 8453, queue, fund);
          await flowRecord(tx, 8453, [{ number: 100, hash: "0xpriced", timestamp: TIME }], []);
        });
        recorded = true;
      }
      const response = await handleFlowVault(new Request("http://localhost/api/public/flow/vault"), `flow-vault-priced-${fail.join(",")}`);
      expect(response.status).toBe(200);
      return { body: await response.json(), seen };
    } finally {
      globalThis.fetch = realFetch;
      if (oldQueue === undefined) delete process.env.FLOW_QUEUE_ADDRESS; else process.env.FLOW_QUEUE_ADDRESS = oldQueue;
      if (oldFund === undefined) delete process.env.FLOW_FUND_ADDRESS; else process.env.FLOW_FUND_ADDRESS = oldFund;
    }
  }
  const figures = (h: Record<string, unknown>) => ({ valueUsdc: h.valueUsdc, priceUsdc: h.priceUsdc, priceAt: h.priceAt, apyBps: h.apyBps, apyAt: h.apyAt });
  // No served figure is "0" unless the holding itself is empty.
  const noZeroInPlaceOfAFailure = (holdings: Record<string, unknown>[]) => holdings.forEach((h, i) => {
    if (book[i]![4] !== 0n) for (const f of ["valueUsdc", "priceUsdc"] as const) expect(h[f]).not.toBe("0");
    expect(h.apyBps).not.toBe(0);
  });

  test("each holding serves its value, price, yield and their times", async () => {
    const { body, seen } = await serve();
    expect(body.vault.holdings.map(figures)).toEqual([
      { valueUsdc: "1000500000", priceUsdc: "1", priceAt: AT, apyBps: 513, apyAt: AT }, // Aave
      { valueUsdc: "500000000", priceUsdc: "1", priceAt: AT, apyBps: 408, apyAt: AT }, // Compound
      { valueUsdc: "250000000", priceUsdc: "1", priceAt: AT, apyBps: 305, apyAt: AT }, // Moonwell
      { valueUsdc: "6000123456", priceUsdc: "3000.061728", priceAt: AT, apyBps: null, apyAt: null }, // WETH, a token: no APY
      { valueUsdc: "0", priceUsdc: null, priceAt: AT, apyBps: null, apyAt: null }, // nothing held
      { valueUsdc: "100000000", priceUsdc: "1", priceAt: AT, apyBps: null, apyAt: null }, // an adapter not in VENUES
    ]);
    // The unknown adapter's pool is never asked for a rate.
    expect(seen.some((s) => s.startsWith(OTHER_POOL))).toBe(false);
    // navGapUsdc = navUsdc - sum(valueUsdc) - idleUsdc, exactly.
    const sum = book.reduce((t, b) => t + (b[4] === 0n ? 0n : b[5]), 0n);
    expect(body.vault.navGapUsdc).toBe((nav - sum - idle).toString());
    expect(body.vault.navGapUsdc).toBe("76537");
  });

  test("each venue's raw rate compounds per second over a year, rounded to whole bps", () => {
    expect(venueApyBps("Aave", 5n * 10n ** 25n)).toBe(513); // 5% a year as a ray
    expect(venueApyBps("Compound", 1_268_391_679n)).toBe(408); // per second, 1e18
    expect(venueApyBps("Moonwell", 951_293_759n)).toBe(305); // per second, 1e18
    expect(apyBpsFromPerSecond(0)).toBe(0);
    expect(apyBpsFromPerSecond(-1)).toBeNull();
    expect(wholeTokenPriceUsdc(6_000_123_456n, 2n * 10n ** 18n, 18)).toBe("3000.061728");
    expect(wholeTokenPriceUsdc(5n, 0n, 18)).toBeNull();
  });

  test("the venue map matches the deposit manifest's VENUES", async () => {
    const manifest = await import("../../frontend/public/assets/js/app/lib/deposit/manifest.js" as string);
    expect({ ...VENUES }).toEqual({ ...manifest.VENUES });
  });

  test("a failed assetValue serves that value and price null, and navGapUsdc null; the feed still answers", async () => {
    const { body } = await serve([`${fund}:0x57e937c5:${word(3n)}`]);
    expect(figures(body.vault.holdings[3])).toEqual({ valueUsdc: null, priceUsdc: null, priceAt: AT, apyBps: null, apyAt: null });
    expect(body.vault.holdings[0].valueUsdc).toBe("1000500000");
    expect(body.vault.navGapUsdc).toBeNull();
    noZeroInPlaceOfAFailure(body.vault.holdings);
  });

  test("a failed token decimals() serves that price null and keeps its value", async () => {
    const { body } = await serve([`${WETH_TOKEN}:0x313ce567`]);
    expect(figures(body.vault.holdings[3])).toEqual({ valueUsdc: "6000123456", priceUsdc: null, priceAt: AT, apyBps: null, apyAt: null });
    expect(body.vault.navGapUsdc).toBe("76537");
    noZeroInPlaceOfAFailure(body.vault.holdings);
  });

  test("a failed rate read serves that APY null and its time null", async () => {
    for (const fail of [`${AAVE_POOL}:0x35ea6a75`, `${COMET}:0x7eb71131`, `${COMET}:0xd955759d`, `${MTOKEN}:0xd3bd2c72`]) {
      const { body } = await serve([fail]);
      const i = fail.startsWith(AAVE_POOL) ? 0 : fail.startsWith(COMET) ? 1 : 2;
      expect(body.vault.holdings[i].apyBps).toBeNull();
      expect(body.vault.holdings[i].apyAt).toBeNull();
      expect(body.vault.holdings[i].valueUsdc).toBe(book[i]![5].toString());
      expect(body.vault.holdings.filter((_: unknown, j: number) => j !== i && j < 3).every((h: { apyBps: unknown }) => typeof h.apyBps === "number")).toBe(true);
      noZeroInPlaceOfAFailure(body.vault.holdings);
    }
  });
});
