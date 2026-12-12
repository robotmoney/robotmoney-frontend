// Migration 0129 (issue 1496): the allocation_framework row becomes 50/7/29/14
// with Hard Assets, its asof lands after every existing session, a rerun changes
// nothing, and no session row moves. Applied the way the migrate step applies a
// file: one transaction, as rm_owner.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";

useCleanDatabase(import.meta.file);

const M0129 = readFileSync(join(import.meta.dir, "..", "migrations", "0129_allocation_framework_hard_assets.sql"), "utf8");

async function apply(): Promise<void> {
  const { default: postgres } = await import("postgres");
  const db = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  try {
    await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL ROLE rm_owner");
      // On a database past 0140 a rewrite of the row is recorded, signed.
      await tx.unsafe("SELECT set_config('rm.target_change_signer', 'migration 0129', true)");
      await tx.unsafe(M0129);
    });
  } finally {
    await db.end({ timeout: 5 });
  }
}

const OLD_BUCKETS = [
  { id: "conservative_defi_yield", name: "Conservative DeFi Yield", target_weight: 0.95, items: [] },
  { id: "agent_tokens", name: "Agent Tokens", target_weight: 0.05, items: [] },
  { id: "protocol_tokens", name: "Protocol Tokens", target_weight: 0, items: [] },
  { id: "real_world_assets", name: "Real World Assets", target_weight: 0, items: [] },
];

const row = async () =>
  (await fixtureDb<{ asof: Date; buckets: { id: string; target_weight: number }[] }[]>`
    SELECT asof, buckets FROM allocation_framework WHERE id = 1`)[0]!;

test("an old row is rewritten to 50/7/29/14, asof lands after the newest session, a second run changes nothing, sessions stay", async () => {
  await fixtureDb.begin(async (tx) => {
    await tx`SELECT set_config('rm.target_change_signer', 'test', true)`;
    await tx`UPDATE allocation_framework SET asof = '2026-06-02', buckets = ${tx.json(OLD_BUCKETS)} WHERE id = 1`;
  });
  await fixtureDb`INSERT INTO swarm_subjects (id, status, name) VALUES ('mig-1496', 'active', 'mig')`;
  await fixtureDb`INSERT INTO swarm_sessions (subject_id, subject_name, state) VALUES ('mig-1496', 'mig', 'scheduled')`;
  const [{ d }] = await fixtureDb<{ d: string }[]>`SELECT max(date)::text AS d FROM swarm_sessions`;
  const sessionsBefore = JSON.stringify(await fixtureDb`SELECT id, date, state FROM swarm_sessions ORDER BY id`);

  await apply();
  const first = await row();
  expect(first.buckets.map((b) => [b.id, b.target_weight])).toEqual([
    ["conservative_defi_yield", 0.5], ["protocol_tokens", 0.07], ["real_world_assets", 0.29], ["hard_assets", 0.14],
  ]);
  const asof = first.asof.toISOString().slice(0, 10);
  expect(asof > d).toBe(true);

  await apply();
  const second = await row();
  expect(second.asof.toISOString()).toBe(first.asof.toISOString());
  expect(second.buckets).toEqual(first.buckets);
  expect(JSON.stringify(await fixtureDb`SELECT id, date, state FROM swarm_sessions ORDER BY id`)).toBe(sessionsBefore);
});

test("a database with no framework row is left alone", async () => {
  await fixtureDb`DELETE FROM allocation_framework`;
  await apply();
  expect((await fixtureDb`SELECT 1 FROM allocation_framework`).length).toBe(0);
});

// Issue 1813: an applied Update moves the targets' as-of to its session's
// date. The session bucket list switches on bucket_switch_date (migration
// 0142), which stays where it was, so no past session is re-bucketed.
const M0142 = readFileSync(join(import.meta.dir, "..", "migrations", "0142_allocation_bucket_switch_date.sql"), "utf8");

async function apply0142(): Promise<void> {
  const { default: postgres } = await import("postgres");
  const db = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  try {
    await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL ROLE rm_owner");
      await tx.unsafe(M0142);
    });
  } finally {
    await db.end({ timeout: 5 });
  }
}

test("1813: after the targets' as-of moves, a session dated before the bucket switch keeps the old bucket list", async () => {
  const { bucketOrderForSession, frameworkAsOf } = await import("../src/swarm/domain.ts");
  const { ALLOCATION_FRAMEWORK_SEED } = await import("../src/chain/allocation-framework.ts");
  const OLD = ["agent_tokens", "conservative_defi_yield", "protocol_tokens", "real_world_assets"];
  const HARD = ["conservative_defi_yield", "hard_assets", "protocol_tokens", "real_world_assets"];
  // The row as production has it before 0142: as-of the switch day, no column value.
  await fixtureDb.begin(async (tx) => {
    await tx`SELECT set_config('rm.target_change_signer', 'test', true)`;
    await tx`INSERT INTO allocation_framework (id, asof, vault_contract, buckets)
             VALUES (1, '2026-10-30', ${ALLOCATION_FRAMEWORK_SEED.vault_contract}, ${tx.json(JSON.parse(JSON.stringify(ALLOCATION_FRAMEWORK_SEED.buckets)))})
             ON CONFLICT (id) DO UPDATE SET asof = EXCLUDED.asof, buckets = EXCLUDED.buckets`;
  });
  await fixtureDb`UPDATE allocation_framework SET bucket_switch_date = NULL WHERE id = 1`;
  const changesBefore = (await fixtureDb`SELECT 1 FROM allocation_target_changes`).length;

  // 0142 sets the switch day from the as-of, records no target change, and a rerun changes nothing.
  await apply0142();
  await apply0142();
  const [r] = await fixtureDb<{ s: string }[]>`SELECT bucket_switch_date::text AS s FROM allocation_framework WHERE id = 1`;
  expect(r!.s).toBe("2026-10-30");
  expect((await fixtureDb`SELECT 1 FROM allocation_target_changes`).length).toBe(changesBefore);

  // An applied Update moves the as-of, as finalize writes it.
  await fixtureDb.begin(async (tx) => {
    await tx`SELECT set_config('rm.target_change_signer', 'swarm-update', true)`;
    await tx`UPDATE allocation_framework SET asof = '2026-12-12' WHERE id = 1`;
  });
  expect(await frameworkAsOf()).toBe("2026-10-30");
  expect([...await bucketOrderForSession("2026-10-29")]).toEqual(OLD);
  expect([...await bucketOrderForSession("2026-11-15")]).toEqual(HARD);
  expect([...await bucketOrderForSession("2026-12-12")]).toEqual(HARD);
});
