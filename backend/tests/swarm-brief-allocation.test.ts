// Issue #961: give framework subjects their allocation targets in the brief.
// Snapshot the allocation_framework table at brief creation, omit for non-framework
// subjects, freeze policy on retry, and scope recentSessions to the target subject.
import { expect, test } from "bun:test";
import { sql } from "../src/db/client.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import * as ic from "../src/swarm/domain.ts";
import { ALLOCATION_FRAMEWORK_SEED } from "../src/chain/allocation-framework.ts";
import * as mp from "./support/model-portfolio-session.ts";

useCleanDatabasePerTest(import.meta.file);

// A change to the targets in force is recorded with its signer in the same
// transaction (migration 0140, issue 1786); a write with none is refused.
async function signed(write: (tx: any) => Promise<unknown>): Promise<void> {
  await fixtureDb.begin(async (tx) => {
    await tx`SELECT set_config('rm.target_change_signer', 'test', true)`;
    await write(tx);
  });
}

test("publishBrief() for subject with source.type === 'framework' attaches body.allocation matching allocation_framework table", async () => {
  const subjId = "robotmoney-allocation";
  await sql`INSERT INTO swarm_subjects (id, status, name, source, recommendation_type)
            VALUES (${subjId}, 'active', 'Robot Money Allocation', ${sql.json({ type: "framework" })}, 'bucket_weights')
            ON CONFLICT (id) DO UPDATE SET source = EXCLUDED.source`;

  await signed((tx) => tx`INSERT INTO allocation_framework (id, asof, vault_contract, buckets)
            VALUES (1, '2026-06-02', ${ALLOCATION_FRAMEWORK_SEED.vault_contract},
                    ${tx.json(JSON.parse(JSON.stringify(ALLOCATION_FRAMEWORK_SEED.buckets)))})
            ON CONFLICT (id) DO UPDATE SET asof = EXCLUDED.asof, buckets = EXCLUDED.buckets`);

  const session = await ic.openSession(subjId);
  await ic.publishBrief(session.id);
  const brief = await ic.getBriefBySession(session.id);

  expect(brief).not.toBeNull();
  expect(brief?.body?.allocation).toBeDefined();
  expect(brief?.body?.allocation?.asof).toBe("2026-06-02");
  expect(brief?.body?.allocation?.buckets).toEqual(
    JSON.parse(JSON.stringify(ALLOCATION_FRAMEWORK_SEED.buckets)),
  );
});

test("publishBrief() for subject with source.type !== 'framework' omits body.allocation", async () => {
  const subjId = "woon";
  await sql`INSERT INTO swarm_subjects (id, status, name, source, recommendation_type)
            VALUES (${subjId}, 'active', 'Woon Treasury', ${sql.json({ type: "wallets" })}, 'bucket_weights')
            ON CONFLICT (id) DO UPDATE SET source = EXCLUDED.source`;

  const session = await ic.openSession(subjId);
  await ic.publishBrief(session.id);
  const brief = await ic.getBriefBySession(session.id);

  expect(brief).not.toBeNull();
  expect(brief?.body?.allocation).toBeUndefined();
});

test("publishBrief() for framework subject without allocation_framework row carries no allocation (no seed fallback)", async () => {
  const subjId = "framework-no-row";
  await sql`INSERT INTO swarm_subjects (id, status, name, source, recommendation_type)
            VALUES (${subjId}, 'active', 'Framework No Row', ${sql.json({ type: "framework" })}, 'bucket_weights')
            ON CONFLICT (id) DO UPDATE SET source = EXCLUDED.source`;

  await fixtureDb`DELETE FROM allocation_framework WHERE id = 1`;

  const session = await ic.openSession(subjId);
  await ic.publishBrief(session.id);
  const brief = await ic.getBriefBySession(session.id);

  expect(brief).not.toBeNull();
  expect(brief?.body?.allocation).toBeUndefined();
});

test("brief freezes policy at creation and retry cannot replace its reference", async () => {
  const subjId = "robotmoney-allocation";
  await sql`INSERT INTO swarm_subjects (id, status, name, source, recommendation_type)
            VALUES (${subjId}, 'active', 'Robot Money Allocation', ${sql.json({ type: "framework" })}, 'bucket_weights')
            ON CONFLICT (id) DO UPDATE SET source = EXCLUDED.source`;

  await signed((tx) => tx`INSERT INTO allocation_framework (id, asof, vault_contract, buckets)
            VALUES (1, '2026-06-02', ${ALLOCATION_FRAMEWORK_SEED.vault_contract},
                    ${tx.json(JSON.parse(JSON.stringify(ALLOCATION_FRAMEWORK_SEED.buckets)))})
            ON CONFLICT (id) DO UPDATE SET asof = EXCLUDED.asof, buckets = EXCLUDED.buckets`);

  const first = await ic.openSession(subjId);
  await ic.publishBrief(first.id);
  const before = await ic.getBriefBySession(first.id);
  expect(before?.body?.allocation?.buckets[0]?.target_weight).toBe(0.5);

  // Alter the policy in the database
  const changed = ALLOCATION_FRAMEWORK_SEED.buckets.map((b, i) => ({
    ...b,
    target_weight: i === 0 ? 0.9 : i === 1 ? 0.1 : 0,
  }));
  await signed((tx) => tx`UPDATE allocation_framework SET buckets = ${tx.json(JSON.parse(JSON.stringify(changed)))} WHERE id = 1`);

  // Retry publishing the first session — must retain original reference
  await ic.publishBrief(first.id);
  const afterRetry = await ic.getBriefBySession(first.id);
  expect(afterRetry?.body?.allocation).toEqual(before?.body?.allocation);

  // Publishing a fresh session picks up the new policy
  await sql`UPDATE swarm_sessions SET state = 'published' WHERE id = ${first.id}`;
  const second = await ic.openSession(subjId);
  await ic.publishBrief(second.id);
  const secondBrief = await ic.getBriefBySession(second.id);
  expect(secondBrief?.body?.allocation?.buckets[0]?.target_weight).toBe(0.9);
});

test("publishBrief()'s recentSessions only contains published sessions matching the target subject_id", async () => {
  const subjA = "subject-a";
  const subjB = "subject-b";
  await sql`INSERT INTO swarm_subjects (id, status, name)
            VALUES (${subjA}, 'active', 'Subject A'),
                   (${subjB}, 'active', 'Subject B')
            ON CONFLICT (id) DO NOTHING`;

  // Seed sessions for subjA: 6 published sessions on different dates, 1 collecting session
  for (let i = 1; i <= 6; i++) {
    const timeStr = `2026-08-0${i}T12:00:00Z`;
    await sql`INSERT INTO swarm_sessions (subject_id, subject_name, convened_at, state)
              VALUES (${subjA}, 'Subject A', ${timeStr}::timestamptz, 'published')`;
  }
  await sql`INSERT INTO swarm_sessions (subject_id, subject_name, convened_at, state)
            VALUES (${subjA}, 'Subject A', '2026-08-07T12:00:00Z'::timestamptz, 'collecting')`;

  // Seed sessions for subjB: 3 published sessions
  for (let i = 1; i <= 3; i++) {
    const timeStr = `2026-08-0${i}T12:00:00Z`;
    await sql`INSERT INTO swarm_sessions (subject_id, subject_name, convened_at, state)
              VALUES (${subjB}, 'Subject B', ${timeStr}::timestamptz, 'published')`;
  }

  // Open and publish a new session for subjA
  const targetSession = await ic.openSession(subjA);
  await ic.publishBrief(targetSession.id);

  const brief = await ic.getBriefBySession(targetSession.id);
  expect(brief).not.toBeNull();

  const recent = brief?.body?.recentSessions as Array<{ date: string; subject_id: string; state: string }>;
  expect(Array.isArray(recent)).toBe(true);
  // Limited to 5
  expect(recent.length).toBe(5);

  // All entries must belong to subjA and have state = 'published'
  for (const item of recent) {
    expect(item.subject_id).toBe(subjA);
    expect(item.state).toBe("published");
  }

  // Ordered by date DESC (2026-08-06 down to 2026-08-02)
  const dates = recent.map((r) => (typeof r.date === "string" ? r.date.slice(0, 10) : new Date(r.date).toISOString().slice(0, 10)));
  expect(dates).toEqual(["2026-08-06", "2026-08-05", "2026-08-04", "2026-08-03", "2026-08-02"]);
});

test("the brief lists the session's own bucket list: four new sleeves on or after the framework asOf, the old list before it (issue 1496)", async () => {
  const subjId = "robotmoney-allocation";
  await sql`INSERT INTO swarm_subjects (id, status, name, source, recommendation_type)
            VALUES (${subjId}, 'active', 'Robot Money Allocation', ${sql.json({ type: "framework" })}, 'bucket_weights')
            ON CONFLICT (id) DO UPDATE SET source = EXCLUDED.source`;
  const newer = await ic.openSession(subjId);
  await ic.publishBrief(newer.id);
  const newBrief = await ic.getBriefBySession(newer.id);
  expect(newBrief?.body?.allocation?.buckets.map((b: any) => b.id)).toEqual([
    "conservative_defi_yield", "protocol_tokens", "real_world_assets", "hard_assets",
  ]);
  expect(newBrief?.body?.takeSchema.weights.buckets).toEqual([
    "conservative_defi_yield", "hard_assets", "protocol_tokens", "real_world_assets",
  ]);

  await sql`UPDATE swarm_sessions SET state = 'published' WHERE id = ${newer.id}`;
  const older = await ic.openSession(subjId);
  await sql`UPDATE swarm_sessions SET convened_at = '2026-10-01T10:00:00Z' WHERE id = ${older.id}`;
  await ic.publishBrief(older.id);
  const oldBrief = await ic.getBriefBySession(older.id);
  expect(oldBrief?.body?.takeSchema.weights.buckets).toEqual([
    "agent_tokens", "conservative_defi_yield", "protocol_tokens", "real_world_assets",
  ]);
});

test("1813: after an applied Update the next session's brief names the new targets as the targets in force", async () => {
  const { sessionId, date } = await mp.updateSession();
  expect((await sql`SELECT state FROM swarm_sessions WHERE id = ${sessionId}`)[0]!.state).toBe("published");

  const next = await ic.openSession(mp.MODEL_PORTFOLIO_SUBJECT);
  expect(next.id).not.toBe(sessionId);
  await ic.publishBrief(next.id);
  const brief = await ic.getBriefBySession(next.id);
  expect(brief?.body?.allocation?.asof).toBe(date);
  expect(Object.fromEntries((brief as any).body.allocation.buckets.map((b: any) => [b.id, b.target_weight]))).toEqual(mp.UPDATE_TARGETS);
  expect(brief?.body?.prompt?.user).toContain(
    "The targets in force are conservative_defi_yield 45% / protocol_tokens 28% / real_world_assets 20% / hard_assets 7%.",
  );
});
