// Migration 0151 seats the twelve house analysts and persona judges
// (issue 1917; house swarm seats spec §3; D104).
//
// Every assertion runs the REAL migration text against a real database shaped
// like production's roster: the four seats athena, noop-analyst, robot-money
// and themis, plus eight outside members, twelve active in all (the public
// roster read of 2026-12-17).
//
//   1. twelve new active rows: ten `member`, two `judge`, operator `robotmoney`,
//      all in-house; the four existing seats are byte-for-byte unchanged;
//   2. the active count stays at or under SWARM_ROSTER_CAP and a further outside
//      admission is still accepted;
//   3. a handle held by another member aborts the migration with no row written;
//   4. each migrated row equals its LIVE_ROSTER row field for field;
//   5. a second run writes nothing.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalizeApplication } from "@robotmoney/contract";
import * as ic from "../src/swarm/domain.ts";
import { SWARM_ROSTER_CAP, countActiveMembers } from "../src/swarm/domain.ts";
import { LIVE_ROSTER } from "../src/swarm/roster-seed.ts";
import { generateKeyPair, signMessage } from "../src/lib/signing.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";

useCleanDatabasePerTest(import.meta.file);

const MIGRATION = readFileSync(join(import.meta.dir, "..", "migrations", "0151_house_analysts_and_persona_judges.sql"), "utf8");
const EXISTING = ["athena", "noop-analyst", "robot-money", "themis"] as const;
const NEW_SEATS = LIVE_ROSTER.filter((m) => !(EXISTING as readonly string[]).includes(m.handle));

/** Production's roster shape: the four existing in-house seats and eight outside members, all active. */
async function seedProductionShape(): Promise<void> {
  for (const handle of EXISTING) {
    await fixtureDb`INSERT INTO swarm_members (id, handle, status, role, name, tagline, lens, operator, in_house)
      VALUES (${`existing-${handle}`}, ${handle}, 'active', ${handle === "themis" ? "judge" : "member"}, ${handle}, ${`tagline of ${handle}`}, 'lens', 'robotmoney', true)`;
  }
  for (let i = 0; i < 8; i++) {
    await fixtureDb`INSERT INTO swarm_members (id, handle, status, role, name, lens, operator)
      VALUES (${`outside-${i}`}, ${`outside-${i}`}, 'active', 'member', ${`outside ${i}`}, 'lens', 'someone-else')`;
  }
}

async function houseRows() {
  return fixtureDb<Record<string, any>[]>`SELECT * FROM swarm_members WHERE handle = ANY(${NEW_SEATS.map((m) => m.handle)}) ORDER BY handle`;
}

test("0151 declares itself additive and names its issue", () => {
  expect(MIGRATION.split("\n").slice(0, 2)).toEqual(["-- compat: additive", "-- metadata_version: 1"]);
  expect(MIGRATION).toContain("issue 1917");
});

test("the migration seats twelve active in-house members and leaves the four existing seats unchanged", async () => {
  await seedProductionShape();
  const before = await fixtureDb`SELECT * FROM swarm_members WHERE handle = ANY(${[...EXISTING]}) ORDER BY handle`;
  expect(await countActiveMembers()).toBe(12);

  await fixtureDb.unsafe(MIGRATION);

  const rows = await houseRows();
  expect(rows).toHaveLength(12);
  expect(rows.filter((r) => r.role === "member")).toHaveLength(10);
  expect(rows.filter((r) => r.role === "judge")).toHaveLength(2);
  for (const r of rows) {
    expect({ handle: r.handle, status: r.status, operator: r.operator, in_house: r.in_house }).toEqual({ handle: r.handle, status: "active", operator: "robotmoney", in_house: true });
    expect(r.key_hash).toBeNull();
    expect(r.public_key).toBeNull();
  }
  expect(await fixtureDb`SELECT * FROM swarm_members WHERE handle = ANY(${[...EXISTING]}) ORDER BY handle`).toEqual(before);
  const keys = await fixtureDb<{ n: number }[]>`SELECT count(*)::int AS n FROM swarm_member_keys WHERE member_id = ANY(${rows.map((r) => String(r.id))})`;
  expect(keys[0]!.n).toBe(0);
});

test("each migrated row equals its LIVE_ROSTER row field for field", async () => {
  await fixtureDb.unsafe(MIGRATION);
  const rows = await houseRows();
  expect(rows.map((r) => r.handle)).toEqual(NEW_SEATS.map((m) => m.handle).sort());
  for (const seat of NEW_SEATS) {
    const row = rows.find((r) => r.handle === seat.handle)!;
    expect({
      role: row.role, name: row.name, tagline: row.tagline, lens: row.lens, mandate: row.mandate,
      biases: row.biases, mode: row.mode, operator: row.operator, avatar: row.avatar,
    }).toEqual({
      role: seat.role, name: seat.name, tagline: seat.tagline, lens: seat.lens, mandate: seat.mandate,
      biases: seat.biases, mode: seat.mode, operator: seat.operator, avatar: seat.avatar,
    });
  }
});

test("on production's roster the active count stays within the cap and an outside admission is still accepted", async () => {
  await seedProductionShape();
  await fixtureDb.unsafe(MIGRATION);
  expect(await countActiveMembers()).toBe(24);
  expect(24).toBeLessThanOrEqual(SWARM_ROSTER_CAP);

  const { publicKeyB64, privateKey } = await generateKeyPair();
  const application = { name: "late outsider", contact: "late@example.test", publicKey: publicKeyB64 };
  const applied = await ic.applyMember({ ...application, signature: await signMessage(canonicalizeApplication(application), privateKey) });
  expect(applied.status).toBe(201);
  const activation = await ic.activateMember((applied as { memberId: string }).memberId);
  expect(activation.ok).toBe(true);
  expect(await countActiveMembers()).toBe(25);
});

test("a handle held by another member aborts the migration with no row written", async () => {
  await seedProductionShape();
  const held = NEW_SEATS[3]!.handle;
  await fixtureDb`INSERT INTO swarm_members (id, handle, status, name, lens, operator)
    VALUES ('squatter-id', ${held}, 'active', 'squatter', 'lens', 'someone-else')`;
  let error: unknown = null;
  try {
    await fixtureDb.unsafe(MIGRATION);
  } catch (e) {
    error = e;
  }
  expect(String((error as Error | null)?.message)).toContain(`house seat handle already held by another member: ${held}`);
  expect(await houseRows()).toHaveLength(1);
  expect((await houseRows())[0]!.id).toBe("squatter-id");
});

test("a non-house member whose id equals a seat handle aborts the migration with no row written", async () => {
  await seedProductionShape();
  const held = NEW_SEATS[4]!.handle;
  await fixtureDb`INSERT INTO swarm_members (id, handle, status, name, lens, operator)
    VALUES (${held}, 'someone-elses-handle', 'active', 'squatter', 'lens', 'someone-else')`;
  let error: unknown = null;
  try {
    await fixtureDb.unsafe(MIGRATION);
  } catch (e) {
    error = e;
  }
  expect(String((error as Error | null)?.message)).toContain(`house seat handle already held by another member: ${held}`);
  expect(await houseRows()).toHaveLength(0);
});

test("a second run writes nothing", async () => {
  await fixtureDb.unsafe(MIGRATION);
  const first = await houseRows();
  await fixtureDb.unsafe(MIGRATION);
  expect(await houseRows()).toEqual(first);
  expect(await countActiveMembers()).toBe(12);
});
