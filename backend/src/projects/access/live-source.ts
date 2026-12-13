// Live projects data source — hits the real providers the legacy edge functions
// used: CoinGecko /coins/markets (refresh-lobster-coins), DexScreener
// /tokens/v1 (refresh-lobster-coins + sync-agent-revenue-virtuals, batched by
// issue 1810), and the Base JSON-RPC
// ERC-4626 read (fetch-vault-data). Selected ONLY when a deployer sets
// PROJECTS_SOURCE=live; NEVER on the per-PR graph (hermeticity AC). Its drift is
// swept nightly by tests/projects-fetchers-live.test.ts (nightly-fetchers.yml).
//
// The curated ecosystem roster is the discovery seed (identity + facet keys);
// the volatile metrics (market cap / FDV / 24h / revenue / TVL) are all fetched
// live here. Fully-autonomous multi-source discovery (the legacy 1963-line
// discover-agents crawler) is a tracked follow-up — see the issue open_questions.
//
// The discovery seed itself (R11 follow-up —
// docs/audits/v0-v1-parity/R11-projects-supabase-audit.md, Verdict) is the REAL v0
// project/agent/coin/wallet/vault identity roster, committed at
// ../seed/v0-roster-data.json and loaded network-free via ../seed/roster-seed.ts.
// It is regenerated deliberately by an operator via
// `bun run projects-roster-seed:regenerate` (scripts/projects-roster-seed-
// regenerate.ts) — never implicitly here.
import { config, resolveBaseRpcSource, resolvePriceSource, resolveTrackedAssets } from "../../config.ts";
import {
  callDecimals,
  decodeUint256,
  encodeAssetCall,
  encodeTotalAssetsCall,
  multicall3Aggregate3,
  type RpcCallOptions,
} from "../../chain/base-rpc-client.ts";
import { readChainAmountsBatched } from "../../chain/wallet-valuation.ts";
import { persistedFallbackWalletPriceReader } from "../../worker/persisted-price.ts";
import type { CoinGeckoMarketRow, DexPair, DexPayload } from "../transforms.ts";
import {
  DEXSCREENER_MAX_ADDRESSES,
  PermanentVaultReadError,
  type DiscoveredProject,
  type Erc4626Read,
  type ProjectsDataSource,
  type WalletBalanceRead,
} from "./data-source.ts";
import { loadV0RosterWithManifest, type LoadedRosterSeed } from "../seed/roster-seed.ts";
import { budgetedTarget, fallBackToFree, geckoErrorDetail, proAvailable, proRefused } from "../../chain/gecko-endpoint.ts";

// CoinGecko has two hosts. The public host serves the keyless, rate-limited
// tier; a paid plan's key is honoured ONLY on the Pro host, and ONLY under the
// x-cg-pro-api-key header (issue #1047). The key was once sent to the public
// host as `x-cg-smoke-api-key`, a corruption of `x-cg-demo-api-key` from the
// demo-to-smoke rename (#751), so CoinGecko ignored it and the paid plan never
// applied. The free Demo-key tier is deliberately not a supported mode.
const CG_PUBLIC_BASE = "https://api.coingecko.com/api/v3";
const CG_PRO_BASE = "https://pro-api.coingecko.com/api/v3";

interface CoinGeckoEndpoint {
  tier: "pro" | "public";
  base: string;
  host: string;
  headers: Record<string, string>;
}

// Pick the host and headers from COINGECKO_API_KEY. Set → the Pro host with
// x-cg-pro-api-key. Unset or blank, or the Pro host inside its refusal
// cooldown (chain/gecko-endpoint.ts, shared with every GeckoTerminal call,
// issue 1664) → exactly today's keyless public request, with no x-cg-* header
// at all. The key only ever lands in `headers`; the tier and host are what
// callers may log or put in an error.
const publicEndpoint = (): CoinGeckoEndpoint => ({
  tier: "public",
  base: CG_PUBLIC_BASE,
  host: new URL(CG_PUBLIC_BASE).host,
  headers: { accept: "application/json" },
});
function coinGeckoEndpoint(rawKey: string | undefined = process.env.COINGECKO_API_KEY): CoinGeckoEndpoint {
  const key = (rawKey ?? "").trim();
  const headers: Record<string, string> = { accept: "application/json" };
  if (!key || !proAvailable()) return publicEndpoint();
  // A key with a control character inside it (a stray CR/LF from a pasted
  // secret) makes fetch throw "Header ... has invalid value: '<key>'", which
  // the degraded run would copy into the log and job_runs. Refuse it here
  // with an error that names the variable and host, never the value.
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new Error(
      `COINGECKO_API_KEY is not a valid header value (non-printable or non-ASCII character); ` +
        `not calling ${new URL(CG_PRO_BASE).host}`,
    );
  }
  headers["x-cg-pro-api-key"] = key;
  return { tier: "pro", base: CG_PRO_BASE, host: new URL(CG_PRO_BASE).host, headers };
}

const DEX_BASE = "https://api.dexscreener.com/latest/dex/tokens";
// Issue 1810: the batched token read. /tokens/v1/<chain>/<addresses> takes up
// to 30 comma-separated addresses and returns a bare array of pairs, one per
// requested token. DexScreener documents 300 requests a minute for it; starts
// spaced 250 ms apart stay at 240.
const DEX_TOKENS_V1 = "https://api.dexscreener.com/tokens/v1";
export const DEXSCREENER_MIN_SPACING_MS = 250;
let dexLastStartAt = Number.NEGATIVE_INFINITY;
let dexTurn: Promise<unknown> = Promise.resolve();

// Start `request` at least DEXSCREENER_MIN_SPACING_MS after the previous
// DexScreener request in this process started. Callers queue in order, so two
// handlers running at once still never start two requests inside one window.
// The queue moves on once a request has started, not when it answers.
function dexScreenerSpaced<T>(request: () => Promise<T>): Promise<T> {
  const started = dexTurn.then(async () => {
    for (let wait = dexLastStartAt + DEXSCREENER_MIN_SPACING_MS - Date.now(); wait > 0; wait = dexLastStartAt + DEXSCREENER_MIN_SPACING_MS - Date.now()) {
      await Bun.sleep(wait);
    }
    const pending = request();
    dexLastStartAt = Date.now();
    return { pending };
  });
  dexTurn = started.catch(() => undefined);
  return started.then((s) => s.pending);
}

// Hard per-request timeout for every live provider fetch (mirrors the
// analytics extract/http.ts fetchJson/fetchText discipline). Without it a
// stalled — not errored — socket hangs the handler indefinitely and pins the
// worker slot while the reaper re-queues duplicate work; the abort turns that
// into a fast throw the degrade-to-persisted path already handles. 8s matches
// the extract helpers; overridable for tests / a slow private endpoint.
export function liveFetchTimeoutMs(): number {
  const raw = Number(process.env.LIVE_FETCH_TIMEOUT_MS ?? 8000);
  return Number.isFinite(raw) && raw > 0 ? raw : 8000;
}

// fetch() with the hard timeout applied. AbortSignal.timeout rejects the fetch
// with a TimeoutError once the deadline passes, so a hung socket fails fast.
export async function timedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(liveFetchTimeoutMs()) });
}

// Underlying tokens pinned to $1 (fetch-vault-data/index.ts) — everything else
// is priced via the best-liquidity DexScreener pair on the vault's chain.
const STABLES = new Set([
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", // USDC base
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // USDC eth
  "0xdac17f958d2ee523a2206206994597c13d831ec7", // USDT eth
]);

// Every Base read goes through chain/base-rpc-client.ts (the SINGLE JSON-RPC
// transport) so the vault-TVL cron inherits the #119 rate-limit machinery —
// concurrency gate, 429/Retry-After retry, User-Agent — instead of hand-rolling
// its own POST (maintainability finding 015). The hard per-request timeout is
// carried via RpcCallOptions.timeoutMs (same LIVE_FETCH_TIMEOUT_MS knob).
function baseRpcOpts(): RpcCallOptions {
  return { rpcUrl: config.baseRpcUrl, timeoutMs: liveFetchTimeoutMs() };
}

async function dexPriceUsd(chain: string, address: string): Promise<number> {
  const r = await timedFetch(`${DEX_BASE}/${address}`, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`dexscreener ${r.status}`);
  const j = (await r.json()) as DexPayload;
  const best = (j.pairs ?? [])
    .filter((p) => p.chainId === chain)
    .sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
  if (!best?.priceUsd) throw new Error(`no priced base pair for ${address}`);
  return parseFloat(best.priceUsd);
}

// The committed artifact cannot change while this process runs, and the pair is
// ~30k lines, so parse+validate it once and serve both discoverProjects() and
// discoveredAsOf() from the SAME validated load — never two independent reads
// that could disagree. A rejection is not cached: a transient failure must be
// retryable on the next scheduled run.
let seedLoad: Promise<LoadedRosterSeed> | null = null;
function loadedSeed(): Promise<LoadedRosterSeed> {
  seedLoad ??= loadV0RosterWithManifest().catch((err) => {
    seedLoad = null;
    throw err;
  });
  return seedLoad;
}

export const liveProjectsDataSource: ProjectsDataSource = {
  kind: "live",

  async discoverProjects(): Promise<DiscoveredProject[]> {
    // Deep-clone so a handler mutating a record can never corrupt the seed
    // (same discipline as fixture-source.ts's discoverProjects).
    return structuredClone((await loadedSeed()).projects);
  },

  // The roster's REAL capture time, straight from the checksum-validated
  // manifest — what the discovery handler stamps onto the rows it persists
  // instead of now(). See ../seed/roster-seed.ts's loadV0RosterWithManifest.
  async discoveredAsOf(): Promise<string | null> {
    return (await loadedSeed()).manifest.generatedAt;
  },

  async coinGeckoMarkets(ids: string[]): Promise<CoinGeckoMarketRow[]> {
    if (ids.length === 0) return [];
    const path = `/coins/markets?vs_currency=usd&ids=${ids.join(",")}&per_page=250&page=1&sparkline=false&price_change_percentage=24h`;
    let endpoint = coinGeckoEndpoint();
    // Over this process's per-minute Pro-call budget the call goes to the
    // public host (chain/gecko-endpoint.ts budgetedTarget).
    if (endpoint.tier === "pro" && budgetedTarget(`${endpoint.base}${path}`) !== `${endpoint.base}${path}`) endpoint = publicEndpoint();
    for (;;) {
      const { tier, base, host, headers } = endpoint;
      const url = `${base}${path}`;
      // Tier and host only — never the key. This line and the error below reach
      // the worker log and the degraded job_runs result.
      console.log(`[projects.coingecko] coins/markets via ${tier} tier (${host})`);
      const r = await timedFetch(url, { headers });
      if (r.ok) return (await r.json()) as CoinGeckoMarketRow[];
      const body = await r.text().catch(() => "");
      // A Pro refusal (401, 403, or a quota 429) is retried once on the public
      // host without the key, and starts the shared ten-minute cooldown.
      if (tier === "pro" && proRefused(url, r.status, body)) {
        fallBackToFree(url, r.status, "coins/markets", console, Date.now(), body);
        endpoint = publicEndpoint();
        continue;
      }
      throw new Error(`coingecko markets ${host} ${r.status}${geckoErrorDetail(body)}`);
    }
  },

  async dexScreenerTokens(chain: string, addresses: string[]): Promise<DexPayload> {
    if (addresses.length > DEXSCREENER_MAX_ADDRESSES) {
      throw new Error(`dexscreener tokens/v1 takes at most ${DEXSCREENER_MAX_ADDRESSES} addresses, got ${addresses.length}`);
    }
    const r = await dexScreenerSpaced(() =>
      timedFetch(`${DEX_TOKENS_V1}/${chain}/${addresses.join(",")}`, { headers: { accept: "application/json" } }),
    );
    if (!r.ok) throw new Error(`dexscreener ${r.status}`);
    const pairs = (await r.json()) as unknown;
    if (!Array.isArray(pairs)) throw new Error("dexscreener tokens/v1 answer is not an array");
    return { pairs: pairs as DexPair[] };
  },

  async vaultErc4626Read(vaultAddress: string, chain: string): Promise<Erc4626Read> {
    // Issue 1291: an address that is not 0x plus 40 hex can never be called.
    // Same message the RPC encoder throws, marked permanent.
    if (!/^0x[0-9a-fA-F]{40}$/.test(vaultAddress)) throw new PermanentVaultReadError(`invalid address: ${vaultAddress}`);
    const opts = baseRpcOpts();
    // THREE POSTs → TWO. totalAssets() and asset() are independent, so they
    // share one Multicall3 call; decimals() genuinely depends on asset()'s
    // answer and cannot join them (markets §7 — batch the independent axis, never
    // pretend a dependent one is independent).
    const [taRes, assetRes] = await multicall3Aggregate3(
      [
        { target: vaultAddress, allowFailure: true, callData: encodeTotalAssetsCall() },
        { target: vaultAddress, allowFailure: true, callData: encodeAssetCall() },
      ],
      opts,
    );
    if (!taRes) throw new Error(`live-source: totalAssets() failed for ${vaultAddress}`);
    // A reverted sub-call is the contract's answer, not a transport blip: the
    // Bankr LP rows (strategy_type lp-fees) revert totalAssets() on every read.
    if (!taRes.success) throw new PermanentVaultReadError(`live-source: totalAssets() failed for ${vaultAddress}`);
    const totalAssets = decodeUint256(taRes.returnData);
    // An empty/failed asset() is a call to an address with no code. It THROWS
    // rather than decoding to the zero address, preserving callAsset's contract
    // — the caller degrades the whole vault to its last-persisted row.
    const assetRaw = (!assetRes || !assetRes.success ? "" : assetRes.returnData).replace(/^0x/, "");
    if (assetRaw.length < 40) throw new PermanentVaultReadError(`Base RPC: empty asset() result from ${vaultAddress}`);
    const assetAddr = "0x" + assetRaw.slice(-40);
    // decimals() decoding to 0/garbage falls back to 18 (legacy edge-fn semantics).
    const decimals = (await callDecimals(assetAddr, opts)) || 18;
    const assetPriceUsd = STABLES.has(assetAddr.toLowerCase()) ? 1 : await dexPriceUsd(chain, assetAddr);
    return { totalAssetsRaw: totalAssets.toString(), decimals, assetPriceUsd };
  },

  // Issue 1275: the live provider reads Base only, so a wallet on any other
  // chain, or whose address is not 0x plus 40 hex digits (a Solana address, a
  // placeholder), has no live path. refreshWallets skips those instead of
  // logging the same expected failure every run.
  supportsWallet(address: string, chain: string): boolean {
    return chain === "base" && /^0x[0-9a-fA-F]{40}$/.test(address);
  },

  // Issue #346: reuses the SAME batched-Multicall3 + keyless-price + persisted-
  // fallback valuation machinery the prop-wallet feeds share
  // (chain/wallet-valuation.ts) instead of the never-built legacy Alchemy
  // token-balance-scan port. Base only (issue 1359 widened it from native ETH
  // to every native/erc20 tracked asset, see walletBalancesUsd). The discovery
  // roster's wallets that are NOT on "base" have no live RPC wired at all in
  // this codebase yet, so they fail rather than fabricate a number;
  // refreshWallets skips them first (supportsWallet).
  async walletBalanceUsd(address: string, chain: string): Promise<number> {
    const read = (await this.walletBalancesUsd([address], chain)).get(address.toLowerCase());
    if (!read) throw new Error(`live wallet-balance read returned nothing for ${address}`);
    if (!read.ok) throw read.error;
    return read.balanceUsd;
  },

  // Issue 1373: every wallet in ONE readChainAmountsBatched call, split by
  // multicall3Aggregate3 into MULTICALL3_MAX_SUBCALLS_PER_POST-sized POSTs.
  //
  // Issue 1359: a wallet's balance is what it holds, not its native ETH alone.
  // Each wallet gets one keyed leg per Base tracked asset whose valuationKind is
  // `native` or `erc20` (ETH, USDC, WETH, ROBOTMONEY, BNKR), so 785 wallets x 5
  // legs cost 40 POSTs. Each asset is priced ONCE per run (USDC through its
  // `usdc` price kind). An asset whose price read fails is left out of every
  // wallet's total and logged once at warn level: never a guessed price. A
  // wallet fails only when its ETH leg's chain read fails, or when the ETH
  // price read fails (which is also the only way every price read can fail,
  // since USDC is pinned). Any other leg whose chain read fails is left out.
  async walletBalancesUsd(addresses: string[], chain: string): Promise<Map<string, WalletBalanceRead>> {
    const keys = [...new Set(addresses.map((a) => a.toLowerCase()))];
    const out = new Map<string, WalletBalanceRead>();
    const failAll = (error: unknown): Map<string, WalletBalanceRead> => {
      const e = error instanceof Error ? error : new Error(String(error));
      for (const k of keys) out.set(k, { ok: false, error: e });
      return out;
    };
    if (chain !== "base") {
      return failAll(
        new Error(
          `live wallet-balance provider only covers chain "base" (got "${chain}") — ` +
            "no RPC/pricing path exists for other chains yet",
        ),
      );
    }
    if (keys.length === 0) return out;
    const assets = resolveTrackedAssets().filter((a) => a.valuationKind === "native" || a.valuationKind === "erc20");
    if (!assets.some((a) => a.symbol === "ETH")) {
      return failAll(new Error("native ETH tracked asset is not configured (resolveTrackedAssets)"));
    }
    // One leg per (wallet, asset), wallet-major so a wallet's legs share a POST.
    // Each key reads one wallet, so nothing sums across wallets (duplicate
    // addresses were collapsed above).
    const legKey = (wallet: string, symbol: string): string => `${wallet}:${symbol}`;
    const amounts = await readChainAmountsBatched(
      keys.flatMap((k) => assets.map((asset) => ({ key: legKey(k, asset.symbol), asset, wallets: [k] }))),
      "projects.walletBalancesUsd",
    );
    if (![...amounts.values()].some((a) => a.ok)) {
      return failAll(new Error("ETH chain read unavailable"));
    }
    const priced = await Promise.allSettled(
      assets.map((a) => persistedFallbackWalletPriceReader.read(a, resolveBaseRpcSource(), resolvePriceSource())),
    );
    // A failed ETH price fails every wallet, as before issue 1359: USDC is
    // pinned to $1 and never fails, so without this a GeckoTerminal outage
    // would persist a USDC-only total as a fresh balance. Every other failed
    // price leaves just its asset out.
    const ethIndex = assets.findIndex((a) => a.symbol === "ETH");
    const ethPrice = priced[ethIndex]!;
    if (ethPrice.status === "rejected") return failAll(ethPrice.reason);
    const prices = new Map<string, number>();
    priced.forEach((p, i) => {
      const symbol = assets[i]!.symbol;
      if (p.status === "fulfilled") {
        prices.set(symbol, p.value.priceUsd);
        return;
      }
      const reason = p.reason instanceof Error ? p.reason.message : String(p.reason);
      console.warn(`[projects.walletBalancesUsd] ${symbol} price read failed, left out of every wallet's balance: ${reason}`);
    });
    for (const k of keys) {
      if (!amounts.get(legKey(k, "ETH"))?.ok) {
        out.set(k, { ok: false, error: new Error("ETH chain read unavailable") });
        continue;
      }
      let balanceUsd = 0;
      for (const asset of assets) {
        const a = amounts.get(legKey(k, asset.symbol));
        const price = prices.get(asset.symbol);
        if (a?.ok && price !== undefined) balanceUsd += a.amount * price;
      }
      out.set(k, { ok: true, balanceUsd });
    }
    return out;
  },
};
