// PROJECTS PIPELINE FIDELITY (issue #87). Two layers, both loud-fail (never
// skip) — the preload (tests/preload.ts) provisions the ephemeral Postgres this
// suite imports `sql` from, so a missing DB/fixtures fails the run red:
//
//   1. Pure transforms replay the VENDORED provider payloads (fixtures/dataset.ts)
//      and must exactly equal the VENDORED legacy ground truth (fixtures/
//      ground-truth.ts, hand-derived from the legacy formulas) — the PR #9
//      methodology, asserting the port reproduces the deprecated edge functions.
//   2. The full pipeline runs those same fixtures through the worker handlers into
//      real Postgres, then asserts the projection's aggregates (market-cap/FDV,
//      trailing-30d revenue, snapshot series, facet flags, data_coverage_score)
//      match the hand-derived ground truth end to end.
import { test, expect } from "bun:test";
import { sql } from "../src/db/client.ts";
import { fetchProjects, selectPrimaryCoinId } from "../src/projects/projections.ts";
import {
  coinGeckoFields,
  computeCoverage,
  coinSnapshotRow,
  dexScreenerBest,
  sumTrailing30d,
  vaultTvlErc4626,
  virtualsRevenueRow,
  x402RevenueRows,
} from "../src/projects/transforms.ts";
import { COINGECKO_MARKETS, DEXSCREENER_TOKENS, VAULT_READS, WALLET_BALANCES } from "../src/projects/fixtures/dataset.ts";
import { fixtureProjectsDataSource } from "../src/projects/access/fixture-source.ts";
import {
  COINGECKO_GROUND_TRUTH,
  COVERAGE_FULL,
  COVERAGE_SPARSE,
  DEX_GAME_GROUND_TRUTH,
  TRAILING_ASOF,
  TRAILING_ROWS,
  TRAILING_SUM_GROUND_TRUTH,
  VAULT_RAW_ABOVE_2_53,
  VAULT_TVL_18DEC,
  VAULT_TVL_ONE_ULP,
  VAULT_TVL_GROUND_TRUTH,
  VIRTUALS_REVENUE_GROUND_TRUTH,
  X402_ROWS_GROUND_TRUTH,
  X402_SNAPSHOTS,
} from "../src/projects/fixtures/ground-truth.ts";
import {
  discover,
  fetchVaults,
  recomputeCoverage,
  refreshCoins,
  refreshWallets,
  snapshotDaily,
  syncRevenue,
} from "../src/worker/handlers/projects.ts";
import { uniqueSlugSource } from "./support/projects-fixture-source.ts";
import { ratioToNumber } from "../../packages/analyst-sdk/tests/support/exact-reference.ts";

const GAME = "0xgame00000000000000000000000000000000coin";
const VAULT_A = "0xvault0000000000000000000000000000000aaa";

// ── Layer 1: pure transform parity vs vendored legacy ground truth ───────────
test("market: coinGeckoFields reproduces the legacy CoinGecko mapping (fdv fallback)", () => {
  for (const id of Object.keys(COINGECKO_GROUND_TRUTH)) {
    expect(coinGeckoFields(COINGECKO_MARKETS[id])).toEqual(COINGECKO_GROUND_TRUTH[id]);
  }
});

test("market: dexScreenerBest picks the base-token, base-chain, top-liquidity pair", () => {
  const res = dexScreenerBest(DEXSCREENER_TOKENS[GAME], { contract_address: GAME, chain: "base" });
  expect(res.status).toBe("ok");
  if (res.status === "ok") expect(res.values).toEqual(DEX_GAME_GROUND_TRUTH);
});

test("market: dexScreenerBest returns the selected pair's liquidity, never a quote-side pair's (issue 1363)", () => {
  // GAME's fixture carries a 9,999,999 pair where GAME is only the quote token
  // and a 100,000 ethereum pair; the selected base-chain base pair has 500,000.
  const res = dexScreenerBest(DEXSCREENER_TOKENS[GAME], { contract_address: GAME, chain: "base" });
  expect(res).toMatchObject({ status: "ok", liquidity_usd: 500_000 });
  // Only the quote-side decoy: no qualifying pair, so no liquidity at all.
  const quoteOnly = { pairs: DEXSCREENER_TOKENS[GAME].pairs!.filter((p) => p.baseToken?.address !== GAME) };
  expect(quoteOnly.pairs.length).toBe(1);
  expect(dexScreenerBest(quoteOnly, { contract_address: GAME, chain: "base" })).toEqual({ status: "failed" });
  // A thin pool under the floor is skipped for price but keeps its real liquidity.
  const thin = { pairs: [{ chainId: "base", baseToken: { address: GAME }, liquidity: { usd: 496 }, priceUsd: "0.01" }] };
  expect(dexScreenerBest(thin, { contract_address: GAME, chain: "base" })).toEqual({ status: "skipped", liquidity_usd: 496 });
  // A pair with no liquidity figure reports null (unknown), not 0.
  const noLiq = { pairs: [{ chainId: "base", baseToken: { address: GAME }, priceUsd: "0.01" }] };
  expect(dexScreenerBest(noLiq, { contract_address: GAME, chain: "base" })).toEqual({ status: "skipped", liquidity_usd: null });
});

test("revenue: virtualsRevenueRow = top-liquidity base 24h volume × 0.006", () => {
  for (const [token, expected] of Object.entries(VIRTUALS_REVENUE_GROUND_TRUTH)) {
    const row = virtualsRevenueRow(DEXSCREENER_TOKENS[token], { agent_id: "a", date: "2026-07-09" });
    expect(row).not.toBeNull();
    expect(row!.revenue_usd).toBe(expected);
  }
});

test("revenue: x402RevenueRows rolls up positive-volume days only", () => {
  expect(x402RevenueRows(X402_SNAPSHOTS)).toEqual(X402_ROWS_GROUND_TRUTH);
});

test("revenue: sumTrailing30d windows on/after asof-30d", () => {
  expect(sumTrailing30d(TRAILING_ROWS, TRAILING_ASOF)).toBe(TRAILING_SUM_GROUND_TRUTH);
});

test("vault: vaultTvlErc4626 scales totalAssets by decimals × price", () => {
  expect(vaultTvlErc4626(VAULT_READS[VAULT_A])).toBe(VAULT_TVL_GROUND_TRUTH[VAULT_A]);
  expect(vaultTvlErc4626(VAULT_TVL_18DEC.input)).toBe(VAULT_TVL_18DEC.expected);
});

// Issue 1498: the raw amount stays a BigInt until one correctly rounded
// conversion, judged against BigInt rational arithmetic, never another double.
test("vault: vaultTvlErc4626 rounds 1000000000000000065 at 18 decimals to exactly 1", () => {
  expect(vaultTvlErc4626(VAULT_TVL_ONE_ULP.input)).toBe(VAULT_TVL_ONE_ULP.expected);
});

test("vault: raw amounts above 2^53 give the correctly rounded raw / 10^decimals units", () => {
  for (const { totalAssetsRaw, decimals } of VAULT_RAW_ABOVE_2_53) {
    expect(BigInt(totalAssetsRaw) > 2n ** 53n).toBe(true);
    const exact = ratioToNumber(BigInt(totalAssetsRaw), 10n ** BigInt(decimals));
    expect(vaultTvlErc4626({ totalAssetsRaw, decimals, assetPriceUsd: 1 })).toBe(exact);
  }
});

test("vault: the old Number-first scaling misses the rational value on the same data (teeth)", () => {
  const numberFirst = (raw: string, decimals: number) => Number(BigInt(raw)) / 10 ** decimals;
  const { totalAssetsRaw, decimals } = VAULT_TVL_ONE_ULP.input;
  expect(numberFirst(totalAssetsRaw, decimals)).not.toBe(VAULT_TVL_ONE_ULP.expected);
  const misses = VAULT_RAW_ABOVE_2_53.filter(
    (c) => numberFirst(c.totalAssetsRaw, c.decimals) !== ratioToNumber(BigInt(c.totalAssetsRaw), 10n ** BigInt(c.decimals)),
  );
  expect(misses.length).toBeGreaterThan(0);
});

test("coverage: computeCoverage reproduces compute_project_coverage() exactly", () => {
  expect(computeCoverage(COVERAGE_FULL.input)).toEqual(COVERAGE_FULL.expected);
  expect(computeCoverage(COVERAGE_SPARSE.input)).toEqual(COVERAGE_SPARSE.expected);
});

test("snapshot: coinSnapshotRow freezes the current market row as one dated point", () => {
  expect(coinSnapshotRow({ id: "c1", price_usd: "1.5", market_cap: 100, volume_24h: null }, "2026-07-09")).toEqual({
    coin_id: "c1",
    snapshot_date: "2026-07-09",
    price_usd: 1.5,
    market_cap: 100,
    volume_24h: 0,
  });
});

test("primary coin selection is order-independent and breaks equal-cap ties by id", () => {
  const coins = [
    { id: "coin-low", marketCap: 90_000_000 },
    { id: "coin-z", marketCap: 1_500_000_000 },
    { id: "coin-a", marketCap: 1_500_000_000 },
  ];
  expect(selectPrimaryCoinId(coins)).toBe("coin-a");
  expect(selectPrimaryCoinId([...coins].reverse())).toBe("coin-a");
});

// ── Layer 2: end-to-end pipeline → projection parity in real Postgres ────────
test("full pipeline reproduces the ground-truth directory aggregates end to end", async () => {
  const prefix = `fid_${crypto.randomUUID().slice(0, 8)}`;
  const src = uniqueSlugSource(prefix);

  await discover({}, src);
  const projRows = await sql<{ id: string; slug: string }[]>`SELECT id, slug FROM projects WHERE slug LIKE ${prefix + "-%"}`;
  const ids = projRows.map((r) => r.id);
  expect(ids.length).toBe(4);

  await refreshCoins({}, src);
  await refreshWallets({}, src);
  await fetchVaults({}, src);
  await snapshotDaily({ project_ids: ids });
  await syncRevenue({}, src);
  await recomputeCoverage({ project_ids: ids });

  const { projects } = await fetchProjects();
  const bySlug = (s: string) => projects.find((p) => p.slug === `${prefix}-${s}`);

  const virtuals = bySlug("virtuals-protocol");
  expect(virtuals).toBeDefined();
  expect(virtuals!.maxMarketCap).toBe(1_500_000_000); // VIRTUAL beats GAME (90M)
  expect(virtuals!.maxFdv).toBe(2_000_000_000);
  expect(virtuals!.volume24h).toBe(50_000_000); // max coin 24h volume
  expect(virtuals!.tvlUsd).toBe(1_000_000); // ERC-4626 vault TVL
  expect(virtuals!.facets).toEqual({ agent: true, x402: false, coin: true, wallet: true, vault: true });
  expect(virtuals!.dataCoverageScore).toBe(86);
  expect(virtuals!.sparkline).toEqual([1.5]); // highest-cap coin VIRTUAL, one snapshot @ 1.5

  const aixbt = bySlug("aixbt");
  expect(aixbt!.maxMarketCap).toBe(320_000_000);
  expect(aixbt!.maxFdv).toBe(320_000_000); // fdv fell back to market_cap
  expect(aixbt!.facets).toEqual({ agent: true, x402: false, coin: true, wallet: true, vault: false });
  expect(aixbt!.dataCoverageScore).toBe(79);

  const x402 = bySlug("coinbase-x402-facilitator");
  expect(x402!.facets).toEqual({ agent: true, x402: true, coin: false, wallet: true, vault: false });
  expect(x402!.dataCoverageScore).toBe(78);

  // Issue #346: revenue30d is no longer a DTO field, but the pipeline still
  // persists the SAME ground-truth revenue figures into agent_revenue_daily —
  // assert those directly so the fidelity coverage (virtuals'
  // 10,000,000 × 0.006, aixbt's 5,000,000 × 0.006, x402's volume rollup) is
  // unchanged in substance, just read from the table rather than the DTO.
  async function revenueFor(pid: string): Promise<number> {
    const [{ rev }] = await sql<{ rev: number }[]>`
      SELECT COALESCE(sum(r.revenue_usd), 0)::float8 AS rev FROM agent_revenue_daily r
      JOIN openclaw_agents a ON a.id = r.agent_id WHERE a.project_id = ${pid}`;
    return rev;
  }
  expect(await revenueFor(virtuals!.id)).toBe(60_000);
  expect(await revenueFor(aixbt!.id)).toBe(30_000);
  expect(await revenueFor(x402!.id)).toBe(15_000);
});

// Issue 1373: refreshWallets reads through the batched wallet read. The fixture
// source's batched read must give exactly what its per-wallet read gives, a
// missing fixture key included (a per-address failure, never a thrown batch).
test("the fixture source's batched wallet read matches its per-wallet read, address by address", async () => {
  const src = fixtureProjectsDataSource;
  const missing = "0xwalletmissingmissingmissingmissingmissin";
  const addresses = [...Object.keys(WALLET_BALANCES), Object.keys(WALLET_BALANCES)[0]!.toUpperCase().replace("0X", "0x"), missing];
  const batched = await src.walletBalancesUsd(addresses, "base");

  for (const address of addresses) {
    const one = await src.walletBalanceUsd(address, "base").then(
      (balanceUsd) => ({ ok: true as const, balanceUsd }),
      (error: Error) => ({ ok: false as const, message: error.message }),
    );
    const got = batched.get(address.toLowerCase())!;
    expect(got.ok ? { ok: true, balanceUsd: got.balanceUsd } : { ok: false, message: got.error.message }).toEqual(one);
  }
  expect(batched.size).toBe(Object.keys(WALLET_BALANCES).length + 1);
  expect(batched.get(missing)!.ok).toBe(false);
});
