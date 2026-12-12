// Migration 0140 (issue 1786): every applied change to the targets in force is
// kept in allocation_target_changes, append-only, signed, and written by a
// trigger on allocation_framework in the same transaction as the change.
//
//   * On a database migrated through 0138 whose row is 50 / 7 / 29 / 14, the
//     migration records exactly that row, signed `migration 0129`, with no
//     session. A second run records nothing more.
//   * UPDATE, DELETE and TRUNCATE on the record raise.
//   * A write of the targets with no signer raises and changes nothing; with a
//     signer and a session it appends one entry carrying both, and a second
//     entry for the same session raises.
//   * The seed on a clean database writes the row and its one entry, `seed`.
//
// Each case runs on a throw-away history database built from the migration
// files, as the migrate step applies them: one transaction a file, as rm_owner,
// through a bootstrap login shaped like production's (tests/support/history-database.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import postgres from "postgres";
import { seed } from "../src/db/seed.ts";
import { ALLOCATION_FRAMEWORK_SEED } from "../src/chain/allocation-framework.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { createHistoryDatabase, type HistoryDatabase } from "./support/history-database.ts";

useCleanDatabase(import.meta.file);

const FILE = "0140_allocation_target_changes.sql";
const migrationsDir = join(import.meta.dir, "..", "migrations");

type Db = ReturnType<typeof postgres>;
const made: HistoryDatabase[] = [];
let onDisk: string[] = [];

// The row migration 0129 leaves on production: 50 / 7 / 29 / 14, Hard Assets.
const ROW_ASOF = "2026-11-04";
const ROW_BUCKETS = JSON.parse(JSON.stringify(ALLOCATION_FRAMEWORK_SEED.buckets)) as { id: string; target_weight: number }[];

async function freshDatabase(label: string): Promise<HistoryDatabase> {
  const history = await createHistoryDatabase(`atc_${label}`, { max: 1 });
  made.push(history);
  // Some migrations read the ledger, as they do under migrate().
  await history.db`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
  return history;
}

/** Every file before `upTo` (exclusive), or every file, in filename order. */
async function migrateBefore(history: HistoryDatabase, upTo?: string): Promise<void> {
  await history.apply(onDisk.filter((file) => !upTo || file < upTo));
}

/** The migration file again, as the migrate step would, without recording it twice. */
async function rerun(db: Db): Promise<void> {
  const ddl = await readFile(join(migrationsDir, FILE), "utf8");
  await db.begin(async (tx) => {
    await tx.unsafe("SET LOCAL ROLE rm_owner");
    await tx.unsafe(ddl);
  });
}

/** One statement as rm_owner, in a transaction carrying the signer and session given. */
async function asOwner(db: Db, write: (tx: any) => Promise<unknown>, signer?: string, session?: string): Promise<void> {
  await db.begin(async (tx) => {
    await tx.unsafe("SET LOCAL ROLE rm_owner");
    if (signer !== undefined) await tx`SELECT set_config('rm.target_change_signer', ${signer}, true)`;
    if (session !== undefined) await tx`SELECT set_config('rm.target_change_session', ${session}, true)`;
    await write(tx);
  });
}

type Entry = { effective_date: string; buckets: unknown; signer: string; session_id: string | null };
const record = async (db: Db): Promise<Entry[]> =>
  [...await db<Entry[]>`SELECT effective_date::text AS effective_date, buckets, signer, session_id FROM allocation_target_changes ORDER BY id`];
const row = async (db: Db) =>
  (await db<{ asof: string; buckets: unknown }[]>`SELECT asof::text AS asof, buckets FROM allocation_framework WHERE id = 1`)[0]!;

/** The message a refused statement raises. */
async function refusal(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    return String((err as Error).message);
  }
  return "no refusal";
}

let db: Db;

beforeAll(async () => {
  // A database as production is before 0140: migrated through 0139, its row
  // the 50 / 7 / 29 / 14 that 0129 set.
  const prod = await freshDatabase("prod");
  onDisk = await prod.files();
  expect(onDisk).toContain(FILE);
  db = prod.db;
  await migrateBefore(prod, FILE);
  await asOwner(db, (tx) => tx`
    INSERT INTO allocation_framework (id, asof, vault_contract, buckets)
    VALUES (1, ${ROW_ASOF}, ${ALLOCATION_FRAMEWORK_SEED.vault_contract}, ${tx.json(ROW_BUCKETS)})`);
  await prod.apply([FILE]);
}, 300_000);

afterAll(async () => {
  for (const history of made) await history.drop().catch(() => {});
});

describe("migration 0140 on a database whose targets are 50 / 7 / 29 / 14", () => {
  test("the record holds exactly the row, signed `migration 0129`, with no session", async () => {
    const r = await row(db);
    expect((r.buckets as { target_weight: number }[]).map((b) => b.target_weight)).toEqual([0.5, 0.07, 0.29, 0.14]);
    const entries = await record(db);
    expect(entries).toEqual([{ effective_date: r.asof, buckets: r.buckets, signer: "migration 0129", session_id: null }]);
  });

  test("a second run of the migration leaves the record at one entry", async () => {
    await rerun(db);
    expect((await record(db)).length).toBe(1);
  });

  test("UPDATE, DELETE and TRUNCATE on the record each raise", async () => {
    const before = await record(db);
    expect(await refusal(() => asOwner(db, (tx) => tx`UPDATE allocation_target_changes SET signer = 'forged'`))).toContain("immutable");
    expect(await refusal(() => asOwner(db, (tx) => tx`DELETE FROM allocation_target_changes`))).toContain("immutable");
    expect(await refusal(() => asOwner(db, (tx) => tx`TRUNCATE allocation_target_changes`))).toContain("immutable");
    expect(await record(db)).toEqual(before);
  });

  test("a write of the targets with no signer raises and leaves the row and the record as they were", async () => {
    const before = { row: await row(db), record: await record(db) };
    const changed = ROW_BUCKETS.map((b, i) => ({ ...b, target_weight: i === 0 ? 0.6 : i === 3 ? 0.04 : b.target_weight }));
    const message = await refusal(() => asOwner(db, (tx) => tx`UPDATE allocation_framework SET buckets = ${tx.json(changed)} WHERE id = 1`));
    expect(message).toContain("needs a signer");
    // An empty signer is no signer.
    expect(await refusal(() => asOwner(db, (tx) => tx`UPDATE allocation_framework SET buckets = ${tx.json(changed)} WHERE id = 1`, ""))).toContain("needs a signer");
    expect(await row(db)).toEqual(before.row);
    expect(await record(db)).toEqual(before.record);
  });

  test("a signed write with a session appends one entry carrying both; a second entry for that session raises", async () => {
    await asOwner(db, (tx) => tx`INSERT INTO swarm_subjects (id, status, name) VALUES ('atc-1786', 'active', 'atc')`);
    const [{ id: sessionId }] = await db<{ id: string }[]>`
      INSERT INTO swarm_sessions (subject_id, subject_name, state) VALUES ('atc-1786', 'atc', 'scheduled') RETURNING id::text AS id`;
    const before = (await record(db)).length;
    const changed = ROW_BUCKETS.map((b, i) => ({ ...b, target_weight: i === 0 ? 0.55 : i === 3 ? 0.09 : b.target_weight }));
    await asOwner(db, (tx) => tx`UPDATE allocation_framework SET asof = '2026-12-01', buckets = ${tx.json(changed)} WHERE id = 1`, "swarm-update", sessionId);
    const after = await record(db);
    expect(after.length).toBe(before + 1);
    expect(after[after.length - 1]).toEqual({ effective_date: "2026-12-01", buckets: changed, signer: "swarm-update", session_id: sessionId });

    const again = ROW_BUCKETS.map((b, i) => ({ ...b, target_weight: i === 0 ? 0.52 : i === 3 ? 0.12 : b.target_weight }));
    const message = await refusal(() =>
      asOwner(db, (tx) => tx`UPDATE allocation_framework SET buckets = ${tx.json(again)} WHERE id = 1`, "swarm-update", sessionId));
    expect(message).toContain("allocation_target_changes_session_id_key");
    expect((await record(db)).length).toBe(before + 1);
    expect(((await row(db)).buckets as { target_weight: number }[])[0]!.target_weight).toBe(0.55);
  });
});

describe("the seed on a clean database", () => {
  test("writes the row and one entry signed `seed` that matches it", async () => {
    const history = await freshDatabase("clean");
    const clean = history.db;
    await migrateBefore(history);
    expect((await record(clean)).length).toBe(0);
    await clean.unsafe("SET ROLE rm_owner");
    await seed(clean);
    await clean.unsafe("RESET ROLE");
    const r = await row(clean);
    expect(r.asof).toBe(ALLOCATION_FRAMEWORK_SEED.asof);
    expect(await record(clean)).toEqual([{ effective_date: r.asof, buckets: r.buckets, signer: "seed", session_id: null }]);
    // The signer was the seed statement's alone: a later unsigned write is refused.
    expect(await refusal(() => clean`UPDATE allocation_framework SET asof = '2026-12-02' WHERE id = 1`)).toContain("needs a signer");
    // A second seed finds the row and records nothing.
    await clean.unsafe("SET ROLE rm_owner");
    await seed(clean);
    await clean.unsafe("RESET ROLE");
    expect((await record(clean)).length).toBe(1);
  }, 300_000);
});
