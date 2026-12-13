// Issue 1810: projects.sync_revenue and projects.refresh_coins read DexScreener
// in batches of at most 30 addresses (/tokens/v1/<chain>/<addresses>), one
// request after another, instead of one request per token. 545 requests per run
// drew a 429 on every daily production job from 2026-10-10.
//
// Every test drives the REAL handlers against the ephemeral Postgres (a clean
// database per test) with a counting fake source. The fake answers a request
// with every pair that names a requested token on either side, on any chain, so
// the handlers' own assignment rule (a pair belongs to its base token on the
// requested chain) is what is under test, not the fake's.
import { test, expect } from "bun:test";
import { sql } from "../src/db/client.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { discover, refreshCoins, syncRevenue } from "../src/worker/handlers/projects.ts";
import type { DiscoveredProject, ProjectsDataSource } from "../src/projects/access/data-source.ts";
import { fixtureProjectsDataSource } from "../src/projects/access/fixture-source.ts";
import { dexScreenerBest, virtualsRevenueRow, type DexPair, type DexPayload } from "../src/projects/transforms.ts";

useCleanDatabasePerTest(import.meta.file);

const MAX = 30;
const PROD_AGENT_TOKENS = 545;
const lower = (s: string) => s.toLowerCase();
const today = () => new Date().toISOString().slice(0, 10);
const tokenAt = (i: number) => `0x${(i + 1).toString(16).padStart(40, "0")}`;
const UNREQUESTED = "0x00000000000000000000000000000000deadbeef";

type FakePair = DexPair & { quoteToken?: { address?: string } };

interface Call {
  chain: string;
  addresses: string[];
}

interface Fake {
  source: ProjectsDataSource;
  calls: Call[];
  maxInFlight: number;
}

// failOn: the 1-based request that throws 'dexscreener 429'.
function fakeSource(projects: DiscoveredProject[], pairs: FakePair[], opts: { failOn?: number } = {}): Fake {
  const fake: Fake = { source: undefined as unknown as ProjectsDataSource, calls: [], maxInFlight: 0 };
  let inFlight = 0;
  const source = {
    ...fixtureProjectsDataSource,
    async discoverProjects() {
      return structuredClone(projects);
    },
    async coinGeckoMarkets() {
      return [];
    },
    async dexScreenerTokens(chain: string, addresses: string[]): Promise<DexPayload> {
      fake.calls.push({ chain, addresses: [...addresses] });
      inFlight += 1;
      fake.maxInFlight = Math.max(fake.maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 0));
        if (fake.calls.length === opts.failOn) throw new Error("dexscreener 429");
        const want = new Set(addresses.map(lower));
        return {
          pairs: pairs.filter((p) => want.has(lower(p.baseToken?.address ?? "")) || want.has(lower(p.quoteToken?.address ?? ""))),
        };
      } finally {
        inFlight -= 1;
      }
    },
  } as ProjectsDataSource;
  fake.source = source;
  return fake;
}

function project(slug: string, agents: DiscoveredProject["agents"], coins: DiscoveredProject["coins"] = []): DiscoveredProject {
  return {
    slug,
    display_name: slug,
    description: null,
    website_url: null,
    twitter_handle: null,
    logo_url: null,
    is_sticky: false,
    agents,
    coins,
    wallets: [],
    vaults: [],
  };
}

// 545 agents, one distinct token each. Every 7th token has no pair at all;
// others mix in a second base pair, an other-chain pair, a quote-side pair and
// a pair on a requested token's neighbour.
function prodLikeAgents(n = PROD_AGENT_TOKENS, scale = 1): { projects: DiscoveredProject[]; pairs: FakePair[]; tokens: string[] } {
  const tokens = Array.from({ length: n }, (_, i) => tokenAt(i));
  const pairs: FakePair[] = [];
  tokens.forEach((t, i) => {
    if (i % 7 === 0) return;
    pairs.push({ chainId: "base", baseToken: { address: t }, quoteToken: { address: UNREQUESTED }, liquidity: { usd: 1000 + i }, volume: { h24: (i + 1) * 3 * scale } });
    if (i % 5 === 0) pairs.push({ chainId: "base", baseToken: { address: t }, liquidity: { usd: 5000 + i }, volume: { h24: (i + 1) * 11 * scale } });
    if (i % 11 === 0) pairs.push({ chainId: "ethereum", baseToken: { address: t }, liquidity: { usd: 9e9 }, volume: { h24: 7e7 } });
    if (i % 13 === 0) pairs.push({ chainId: "base", baseToken: { address: UNREQUESTED }, quoteToken: { address: t }, liquidity: { usd: 8e9 }, volume: { h24: 6e7 } });
    if (i % 17 === 0 && i + 1 < n) pairs.push({ chainId: "base", baseToken: { address: tokens[i + 1] }, quoteToken: { address: t }, liquidity: { usd: 7e9 }, volume: { h24: 5e7 } });
  });
  const agents = tokens.map((t, i) => ({ name: `agent-${i}`, protocol_standard: "virtuals", virtuals_agent_id: t }));
  return { projects: [project(`dexb-${crypto.randomUUID().slice(0, 8)}`, agents)], pairs, tokens };
}

// The call-count check both the real run and the red control are held to.
function batchProblems(calls: Call[], tokens: string[]): string[] {
  const distinct = new Set(tokens.map(lower));
  const problems: string[] = [];
  const want = Math.ceil(distinct.size / MAX);
  if (calls.length !== want) problems.push(`${calls.length} calls, want ${want}`);
  if (calls.some((c) => c.addresses.length > MAX)) problems.push(`a call over ${MAX} addresses`);
  const flat = calls.flatMap((c) => c.addresses.map(lower));
  if (flat.length !== distinct.size || new Set(flat).size !== distinct.size) problems.push("a token requested twice or not at all");
  if ([...distinct].some((t) => !flat.includes(t))) problems.push("a token never requested");
  return problems;
}

async function revenueRows() {
  return sql<{ agent_id: string; revenue_date: string; revenue_usd: number; source: string }[]>`
    SELECT agent_id::text, revenue_date::text, revenue_usd::float8 AS revenue_usd, source
    FROM agent_revenue_daily WHERE source = 'virtuals' ORDER BY agent_id`.then((r) => [...r]);
}

async function agentsByName() {
  const rows = await sql<{ id: string; name: string; virtuals_agent_id: string }[]>`SELECT id::text, name, virtuals_agent_id FROM openclaw_agents`;
  return new Map(rows.map((r) => [r.name, r]));
}

test("545 distinct agent tokens make exactly 19 sequential calls of at most 30 addresses, each token once", async () => {
  const { projects, pairs, tokens } = prodLikeAgents();
  const fake = fakeSource(projects, pairs);
  expect((await discover({}, fake.source)).ok).toBe(true);

  const res = await syncRevenue({}, fake.source);
  expect(res.status).toBe("ok");
  expect(fake.calls.length).toBe(19);
  expect(batchProblems(fake.calls, tokens)).toEqual([]);
  expect(fake.calls.every((c) => c.chain === "base")).toBe(true);
  expect(fake.maxInFlight).toBe(1);
});

test("red control: a one-address-per-call loop over the same 545 agents fails the same call-count check", async () => {
  const { projects, pairs, tokens } = prodLikeAgents();
  const fake = fakeSource(projects, pairs);
  for (const t of tokens) await fake.source.dexScreenerTokens("base", [t]);
  expect(fake.calls.length).toBe(545);
  expect(batchProblems(fake.calls, tokens)).not.toEqual([]);
  expect(batchProblems(fake.calls, tokens)[0]).toBe("545 calls, want 19");
});

test("the batched run's rows deep-equal the rows built by reading each of the 545 tokens alone", async () => {
  const { projects, pairs, tokens } = prodLikeAgents();
  const fake = fakeSource(projects, pairs);
  await discover({}, fake.source);
  expect((await syncRevenue({}, fake.source)).status).toBe("ok");
  const batched = await revenueRows();

  // Alone: one request for the token, its own pairs are those whose base token it is.
  const alone = fakeSource(projects, pairs);
  const day = today();
  const expected = [];
  for (const a of (await agentsByName()).values()) {
    const answer = await alone.source.dexScreenerTokens("base", [a.virtuals_agent_id]);
    const own = (answer.pairs ?? []).filter((p) => lower(p.baseToken?.address ?? "") === lower(a.virtuals_agent_id));
    const row = virtualsRevenueRow({ pairs: own }, { agent_id: a.id, date: day });
    if (row) expected.push(row);
  }
  expected.sort((x, y) => (x.agent_id < y.agent_id ? -1 : x.agent_id > y.agent_id ? 1 : 0));
  expect(alone.calls.length).toBe(545);

  expect(batched).toEqual(expected);
  // Tokens with no Base pair of their own get no row on either path.
  const withPairs = new Set(pairs.filter((p) => p.chainId === "base").map((p) => lower(p.baseToken?.address ?? "")));
  const noPairs = tokens.filter((t) => !withPairs.has(lower(t))).length;
  expect(noPairs).toBeGreaterThan(50);
  expect(batched.length).toBe(545 - noPairs);
});

test("assignment: mixed case matches, no-pair token gets no row, unrequested/quote-side/other-chain pairs set nothing, a shared token feeds two agents", async () => {
  const MIXED = "0xAbCdEf000000000000000000000000000000AbCd";
  const EMPTY = "0x00000000000000000000000000000000000e0e0e";
  const QUOTE_ONLY = "0x0000000000000000000000000000000000009a9a";
  const OTHER_CHAIN = "0x000000000000000000000000000000000000c4c4";
  const SHARED = "0x0000000000000000000000000000000000005a5a";
  const pairs: FakePair[] = [
    { chainId: "base", baseToken: { address: lower(MIXED) }, liquidity: { usd: 10 }, volume: { h24: 1000 } },
    // Its base token was not requested: discarded, even though its quote side was.
    { chainId: "base", baseToken: { address: UNREQUESTED }, quoteToken: { address: QUOTE_ONLY }, liquidity: { usd: 9e9 }, volume: { h24: 5e6 } },
    { chainId: "ethereum", baseToken: { address: OTHER_CHAIN }, liquidity: { usd: 9e9 }, volume: { h24: 4e6 } },
    { chainId: "base", baseToken: { address: SHARED.toUpperCase().replace("0X", "0x") }, liquidity: { usd: 50 }, volume: { h24: 2000 } },
  ];
  const agents = [
    { name: "mixed", protocol_standard: "virtuals", virtuals_agent_id: MIXED },
    { name: "empty", protocol_standard: "virtuals", virtuals_agent_id: EMPTY },
    { name: "quote-only", protocol_standard: "virtuals", virtuals_agent_id: QUOTE_ONLY },
    { name: "other-chain", protocol_standard: "virtuals", virtuals_agent_id: OTHER_CHAIN },
    { name: "shared-1", protocol_standard: "virtuals", virtuals_agent_id: SHARED },
    { name: "shared-2", protocol_standard: "virtuals", virtuals_agent_id: lower(SHARED).replace("5a5a", "5A5A") },
  ];
  const fake = fakeSource([project(`dexa-${crypto.randomUUID().slice(0, 8)}`, agents)], pairs);
  await discover({}, fake.source);
  expect((await syncRevenue({}, fake.source)).status).toBe("ok");

  // One call, the shared token requested once.
  expect(fake.calls.length).toBe(1);
  expect(fake.calls[0]!.addresses.length).toBe(5);
  expect(fake.calls[0]!.addresses.filter((a) => lower(a) === lower(SHARED)).length).toBe(1);

  const byName = await agentsByName();
  const rows = new Map((await revenueRows()).map((r) => [r.agent_id, r.revenue_usd]));
  expect(rows.get(byName.get("mixed")!.id)).toBeCloseTo(1000 * 0.006, 9);
  expect(rows.has(byName.get("empty")!.id)).toBe(false);
  expect(rows.has(byName.get("quote-only")!.id)).toBe(false);
  expect(rows.has(byName.get("other-chain")!.id)).toBe(false);
  expect(rows.get(byName.get("shared-1")!.id)).toBeCloseTo(2000 * 0.006, 9);
  expect(rows.get(byName.get("shared-2")!.id)).toBeCloseTo(2000 * 0.006, 9);
  expect(rows.size).toBe(3);
});

test("refresh_coins requests each chain's coins in separate calls of at most 30; each update is dexScreenerBest over the coin's own pairs", async () => {
  const coins: DiscoveredProject["coins"] = [];
  const pairs: FakePair[] = [];
  const own = new Map<string, { chain: string; pairs: FakePair[] }>();
  const add = (i: number, chain: string | null) => {
    const addr = tokenAt(1000 + i);
    const c = chain ?? "base";
    coins.push({ name: `coin-${i}`, ticker: `C${i}`, coingecko_id: null, contract_address: addr, chain });
    const mine: FakePair[] = [];
    if (i % 9 !== 0) {
      mine.push({ chainId: c, baseToken: { address: addr }, liquidity: { usd: 2000 + i }, priceUsd: `${i}.5`, marketCap: 1e6 + i, fdv: 2e6 + i, volume: { h24: 300 + i }, priceChange: { h24: i / 10 } });
      if (i % 4 === 0) mine.push({ chainId: c, baseToken: { address: addr }, liquidity: { usd: 500 }, priceUsd: "9", marketCap: 9, fdv: 9, volume: { h24: 9 }, priceChange: { h24: 9 } });
    }
    pairs.push(...mine);
    // Pairs that are not the coin's own: another chain, and a quote-side pair.
    pairs.push({ chainId: c === "base" ? "ethereum" : "base", baseToken: { address: addr }, liquidity: { usd: 9e9 }, priceUsd: "777", marketCap: 7, fdv: 7, volume: { h24: 7 }, priceChange: { h24: 7 } });
    pairs.push({ chainId: c, baseToken: { address: UNREQUESTED }, quoteToken: { address: addr }, liquidity: { usd: 8e9 }, priceUsd: "888", marketCap: 8, fdv: 8, volume: { h24: 8 }, priceChange: { h24: 8 } });
    own.set(`coin-${i}`, { chain: c, pairs: mine });
  };
  for (let i = 0; i < 35; i++) add(i, "base");
  add(35, null); // no chain: grouped with base
  for (let i = 36; i < 39; i++) add(i, "ethereum");

  const fake = fakeSource([project(`dexc-${crypto.randomUUID().slice(0, 8)}`, [], coins)], pairs);
  await discover({}, fake.source);
  expect((await refreshCoins({}, fake.source)).status).toBe("ok");

  expect(fake.calls.map((c) => [c.chain, c.addresses.length])).toEqual([
    ["base", 30],
    ["base", 6],
    ["ethereum", 3],
  ]);
  const chainOf = new Map(coins.map((c) => [lower(c.contract_address!), c.chain ?? "base"]));
  for (const call of fake.calls) for (const a of call.addresses) expect(chainOf.get(lower(a))).toBe(call.chain);

  const rows = await sql<{ name: string; price_usd: number | null; market_cap: number | null; fdv: number | null; volume_24h: number | null; percent_change_24h: number | null }[]>`
    SELECT name, price_usd::float8 AS price_usd, market_cap::float8 AS market_cap, fdv::float8 AS fdv,
           volume_24h::float8 AS volume_24h, percent_change_24h::float8 AS percent_change_24h FROM lobster_coins`;
  expect(rows.length).toBe(39);
  let updated = 0;
  for (const r of rows) {
    const coin = coins.find((c) => c.name === r.name)!;
    const mine = own.get(r.name)!;
    const best = dexScreenerBest({ pairs: mine.pairs }, { contract_address: coin.contract_address!, chain: coin.chain });
    if (best.status === "ok") {
      updated += 1;
      expect({ price_usd: r.price_usd, market_cap: r.market_cap, fdv: r.fdv, volume_24h: r.volume_24h, percent_change_24h: r.percent_change_24h }).toEqual(best.values);
    } else {
      // No own pair on the coin's chain: no update, never the other-chain pair.
      expect(r.price_usd).toBeNull();
    }
  }
  expect(updated).toBe(39 - [0, 9, 18, 27, 36].length);
});

test("a 429 on the second request degrades both handlers: no later request, nothing written, persisted rows kept", async () => {
  const n = 75; // three requests: 30 + 30 + 15
  const { projects, pairs } = prodLikeAgents(n);
  const coins = Array.from({ length: n }, (_, i) => ({ name: `coin-${i}`, ticker: `K${i}`, coingecko_id: null, contract_address: tokenAt(2000 + i), chain: "base" }));
  projects[0]!.coins = coins;
  const coinPairs = (scale: number): FakePair[] =>
    coins.map((c, i) => ({ chainId: "base", baseToken: { address: c.contract_address }, liquidity: { usd: 5000 }, priceUsd: `${(i + 1) * scale}`, marketCap: (i + 1) * 1000 * scale, fdv: (i + 1) * 2000 * scale, volume: { h24: 10 * scale }, priceChange: { h24: scale } }));

  const good = fakeSource(projects, [...pairs, ...coinPairs(1)]);
  await discover({}, good.source);
  expect((await syncRevenue({}, good.source)).status).toBe("ok");
  expect((await refreshCoins({}, good.source)).status).toBe("ok");
  const revenueBefore = await revenueRows();
  const coinsBefore = [...(await sql`SELECT id, price_usd::float8 p, market_cap::float8 m, refreshed_at FROM lobster_coins ORDER BY id`)];
  expect(revenueBefore.length).toBeGreaterThan(0);
  expect(coinsBefore.every((c) => c.p != null)).toBe(true);

  // Different answers this time, and the second request is refused.
  const { pairs: doubled } = prodLikeAgents(n, 2);
  for (const run of [syncRevenue, refreshCoins]) {
    const bad = fakeSource(projects, [...doubled, ...coinPairs(2)], { failOn: 2 });
    const res = await run({}, bad.source);
    expect(res.ok).toBe(false);
    expect(res.status).toBe("degraded");
    expect(String(res.error)).toBe("dexscreener 429");
    expect(bad.calls.length).toBe(2);
  }
  expect(await revenueRows()).toEqual(revenueBefore);
  expect([...(await sql`SELECT id, price_usd::float8 p, market_cap::float8 m, refreshed_at FROM lobster_coins ORDER BY id`)]).toEqual(coinsBefore);
});
