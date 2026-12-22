// Every projection read holds one request-pool connection at a time (issue 1907).
//
// Production refused three requests within 350 ms on 2026-12-15 (503
// db_saturated gate=request). The projections started two to seven statements
// at once through Promise.all, each taking a permit of the api's 6-connection
// request pool, so one /list page view (entities and overview together) asked
// for eight. Issue 1690 had fixed the same fan-out on the leaderboard alone.
// They now run their statements through oneAtATime (src/db/pool-gate.ts).
//
// The pool is the api's own gate over 6 connections, with its acquires counted
// so the peak is exact, and an admission wait of 0: a statement that finds no
// permit is refused at once (tests/leaderboard-request-pool.test.ts).
//
// THE OLD CODE is the same reads with oneAtATime swapped back to Promise.all,
// which is the only thing this change replaced in them: the statements are the
// same text. So the red controls and the equivalence run the pre-change
// schedule itself, not a copy of its SQL.
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import postgres from "postgres";
import * as poolGate from "../src/db/pool-gate.ts";
import { fetchAgentDetail } from "../src/projects/agent-detail-projections.ts";
import { fetchAgentsDirectory } from "../src/projects/agents-projections.ts";
import { fetchWalletsList } from "../src/projects/coins-vaults-wallets-projections.ts";
import { fetchCoinProfile, fetchVaultProfile, fetchWalletProfile } from "../src/projects/dossier-projections.ts";
import { fetchEntities, fetchMarketOverview } from "../src/projects/entities-projections.ts";
import { fetchList2 } from "../src/projects/list2-projections.ts";
import { fetchProjectDetail } from "../src/projects/profile-projections.ts";
import { fetchProjects } from "../src/projects/projections.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";

useCleanDatabase(import.meta.file);

const PERMITS = 6;
const NOW = new Date("2026-12-15T06:48:42.000Z");

let raw: postgres.Sql<{}>;
let db: postgres.Sql<{}>;
let peak = 0;
let inUse = 0;
let acquired = 0;
const ids = { agent: "", coin: "", vault: "", wallet: "" };

/** The api's request gate, with its permits counted. */
function countedGate(): poolGate.PoolGate {
  const gate = poolGate.createPoolGate("request", PERMITS, 0);
  return {
    ...gate,
    acquire: async () => {
      const release = await gate.acquire();
      acquired += 1;
      inUse += 1;
      peak = Math.max(peak, inUse);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inUse -= 1;
        release();
      };
    },
  };
}

/** Each read, and how many statements its old fan-out started at once on this seed. */
const READS: { name: string; oldPeak: number; run: (h: postgres.Sql<{}>) => Promise<unknown> }[] = [
  { name: "directory", oldPeak: 4, run: (h) => fetchProjects(h) },
  { name: "project detail", oldPeak: 6, run: (h) => fetchProjectDetail("rp-1907-1", h) },
  { name: "list2", oldPeak: 6, run: (h) => fetchList2(h) },
  { name: "entities", oldPeak: 4, run: (h) => fetchEntities(h) },
  { name: "overview", oldPeak: 4, run: (h) => fetchMarketOverview(h) },
  { name: "agents", oldPeak: 3, run: (h) => fetchAgentsDirectory(h) },
  { name: "agent detail", oldPeak: 4, run: (h) => fetchAgentDetail(ids.agent, h) },
  { name: "wallets list", oldPeak: 2, run: (h) => fetchWalletsList(h) },
  { name: "coin profile", oldPeak: 2, run: (h) => fetchCoinProfile(ids.coin, h) },
  { name: "vault profile", oldPeak: 3, run: (h) => fetchVaultProfile(ids.vault, h) },
  { name: "wallet profile", oldPeak: 4, run: (h) => fetchWalletProfile(ids.wallet, h) },
];

let spy: { mockRestore(): void } | null = null;
/** Put the pre-change schedule back: every statement of a step at once. */
function oldFanOut(): void {
  spy = spyOn(poolGate, "oneAtATime").mockImplementation(((queries: readonly unknown[]) => Promise.all(queries)) as never);
}
afterEach(async () => {
  spy?.mockRestore();
  spy = null;
  // A refused old fan-out leaves its admitted statements running; none may count in the next test's peak.
  while (inUse > 0) await Bun.sleep(5);
});

/** Run `reads` while the tables they start with are locked, until every permit is held, so a permit cannot come back early. */
async function whileBlocked(reads: () => Promise<unknown>[]): Promise<PromiseSettledResult<unknown>[]> {
  let results!: Promise<PromiseSettledResult<unknown>[]>;
  await fixtureDb.begin(async (tx) => {
    await tx`LOCK TABLE projects, openclaw_agents, lobster_coins, agent_vaults, tracked_wallets IN ACCESS EXCLUSIVE MODE`;
    results = Promise.allSettled(reads());
    const deadline = Date.now() + 10_000;
    while (inUse < PERMITS && Date.now() < deadline) await Bun.sleep(5);
    expect(inUse).toBe(PERMITS);
    await Bun.sleep(50); // past the admission wait of 0: a queued statement has been refused by now
  });
  return results;
}

beforeAll(async () => {
  setSystemTime(NOW);
  // Every facet of every project, active and inactive rows, and snapshots
  // inside and outside each window. Values are distinct where a read sorts by
  // them, and exact in binary, so an answer does not depend on row order.
  await fixtureDb.unsafe(`
    INSERT INTO projects (id, slug, display_name, status, data_coverage_score, is_sticky, overview_short, website_url)
    SELECT md5('p-1907-' || g)::uuid, 'rp-1907-' || g, 'Project ' || g, 'active', 90 - g, g = 3, 'Overview ' || g, 'https://example.com/' || g
      FROM generate_series(1, 8) g;
    INSERT INTO openclaw_agents (id, project_id, name, protocol_standard, wallet_address, enriched_at, is_active, x402_score, productivity_score, x402_txn_count, x402_volume_usd)
    SELECT md5('a-1907-' || g)::uuid, md5('p-1907-' || (g % 8 + 1))::uuid, 'Agent ' || g, CASE WHEN g % 3 = 0 THEN 'x402' END,
           '0xWALLET1907' || g, '2026-12-01'::timestamptz + make_interval(hours => g), g % 9 <> 0, g * 0.5, g * 0.25, g, g * 2.5
      FROM generate_series(1, 40) g;
    INSERT INTO lobster_coins (id, project_id, name, ticker, chain, market_cap, fdv, price_usd, volume_24h, percent_change_24h, refreshed_at, is_active)
    SELECT md5('c-1907-' || g)::uuid, md5('p-1907-' || (g % 8 + 1))::uuid, 'Coin ' || g, 'C' || g, 'base', g * 1000.5, g * 2000.5, g * 0.25, g * 10.5, g * 0.125,
           '2026-12-15'::timestamptz, g % 7 <> 0
      FROM generate_series(1, 30) g;
    INSERT INTO agent_vaults (id, project_id, name, protocol, strategy_type, chain, tvl_usd, yield_apy, refreshed_at, is_active)
    SELECT md5('v-1907-' || g)::uuid, md5('p-1907-' || (g % 8 + 1))::uuid, 'Vault ' || g, 'morpho', 'lending', 'base', g * 500.5, g * 0.25,
           '2026-12-15'::timestamptz, g % 7 <> 0
      FROM generate_series(1, 20) g;
    INSERT INTO tracked_wallets (id, project_id, label, address, chain, balance_usd, refreshed_at, is_active)
    SELECT md5('w-1907-' || g)::uuid, md5('p-1907-' || (g % 8 + 1))::uuid, 'Wallet ' || g, '0xwallet1907' || g, 'base', g * 100.25,
           '2026-12-14'::timestamptz, g % 7 <> 0
      FROM generate_series(1, 25) g;
    INSERT INTO agent_revenue_daily (agent_id, revenue_date, revenue_usd, source)
    SELECT md5('a-1907-' || a)::uuid, '2026-12-15'::date - d, a * 0.25 + d * 0.5, CASE WHEN a % 2 = 0 THEN 'x402' ELSE 'referral_tax' END
      FROM generate_series(1, 40) a, generate_series(0, 200, 4) d;
    INSERT INTO daily_agent_snapshots (agent_id, snapshot_date, x402_volume_usd, x402_txn_count, productivity_score)
    SELECT md5('a-1907-' || a)::uuid, '2026-12-15'::date - d, a * 0.125 + d, a, a * 0.5 FROM generate_series(1, 40) a, generate_series(0, 200, 5) d;
    INSERT INTO daily_coin_snapshots (coin_id, snapshot_date, price_usd, market_cap)
    SELECT md5('c-1907-' || c)::uuid, '2026-12-15'::date - d, c * 0.25 + d * 0.5, c * 1000 + d FROM generate_series(1, 30) c, generate_series(0, 200, 5) d;
    INSERT INTO daily_tvl_snapshots (vault_id, snapshot_date, tvl_usd)
    SELECT md5('v-1907-' || v)::uuid, '2026-12-15'::date - d, v * 500 + d FROM generate_series(1, 20) v, generate_series(0, 200, 5) d;
    INSERT INTO daily_wallet_snapshots (wallet_id, snapshot_date, total_balance_usd)
    SELECT md5('w-1907-' || w)::uuid, '2026-12-15'::date - d, w * 100 + d FROM generate_series(1, 25) w, generate_series(0, 200, 5) d;
    INSERT INTO agent_activity_log (occurred_at, agent_id, agent_name, action_type, status, commit_summary)
    SELECT '2026-12-15'::timestamptz - make_interval(mins => a * 60 + n), md5('a-1907-' || a)::uuid, 'Agent ' || a, 'commit', 'success', 'Change ' || n
      FROM generate_series(1, 40) a, generate_series(1, 3) n;`);
  const [row] = await fixtureDb<{ agent: string; coin: string; vault: string; wallet: string }[]>`
    SELECT md5('a-1907-1')::uuid AS agent, md5('c-1907-1')::uuid AS coin, md5('v-1907-1')::uuid AS vault, md5('w-1907-1')::uuid AS wallet`;
  Object.assign(ids, row);
  raw = postgres(process.env.DATABASE_URL!, { max: PERMITS, onnotice: () => {} });
  db = poolGate.gatedPool(raw, countedGate());
}, 60_000);

afterAll(async () => {
  setSystemTime();
  await raw?.end({ timeout: 5 });
});

describe("one read holds one request-pool permit", () => {
  for (const read of READS) {
    test(read.name, async () => {
      peak = 0;
      acquired = 0;
      expect(await read.run(db)).toBeTruthy();
      expect(acquired).toBeGreaterThan(1);
      expect(peak).toBe(1);
    }, 30_000);

    test(`RED CONTROL: ${read.name}'s old fan-out holds ${read.oldPeak}`, async () => {
      oldFanOut();
      peak = 0;
      // list2's second step starts seven statements, so on 6 permits its old code is refused on its own.
      await read.run(db).catch((err) => { if (!(err instanceof poolGate.DbSaturatedError)) throw err; });
      expect(peak).toBe(read.oldPeak);
    }, 30_000);
  }
});

describe(`six reads at once on a ${PERMITS}-permit gate`, () => {
  const six = ["entities", "overview", "list2", "directory", "project detail", "wallet profile"].map((n) => READS.find((r) => r.name === n)!);

  test("raise no DbSaturatedError", async () => {
    peak = 0;
    const results = await whileBlocked(() => six.map((r) => r.run(db)));
    expect(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
    expect(peak).toBe(PERMITS); // six reads, one permit each
  }, 30_000);

  test("RED CONTROL: the old fan-out of entities and overview alone raises it", async () => {
    oldFanOut();
    const results = await whileBlocked(() => [fetchEntities(db), fetchMarketOverview(db)]);
    expect(results.some((r) => r.status === "rejected" && r.reason instanceof poolGate.DbSaturatedError)).toBe(true);
  }, 30_000);
});

describe("each read answers what the old parallel statements answered", () => {
  for (const read of READS) {
    test(read.name, async () => {
      const after = await read.run(db);
      oldFanOut();
      const before = await read.run(raw);
      expect(before).toBeTruthy();
      expect(after).toEqual(before);
    }, 30_000);
  }
});
