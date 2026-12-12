// Migration 0139 adds the member's holdings disclosure (issue 1808): two
// nullable columns on swarm_members, holdings and holdings_set_at.
//
//   * The header declares compat additive, and the file only adds columns.
//   * On a database as it was before 0139 (both columns dropped here), a member
//     row written with every profile field set keeps each of those fields after
//     0139 runs, and reads NULL for both new columns.
//   * Both new columns are nullable with no default. A second run of the file
//     changes nothing.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import { parseMigrationHeader } from "../src/db/schema-compat.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";

useCleanDatabase(import.meta.file);

const FILE = "0139_swarm_member_holdings.sql";
const M0139 = readFileSync(join(import.meta.dir, "..", "migrations", FILE), "utf8");
const BEFORE_0139 = `ALTER TABLE swarm_members DROP COLUMN IF EXISTS holdings;
ALTER TABLE swarm_members DROP COLUMN IF EXISTS holdings_set_at;`;

async function asOwner(text: string): Promise<void> {
  const db = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  try {
    await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL ROLE rm_owner");
      await tx.unsafe(text);
    });
  } finally {
    await db.end({ timeout: 5 });
  }
}

type Column = { column_name: string; data_type: string; is_nullable: string; column_default: string | null };
const holdingsColumns = async (): Promise<Column[]> =>
  fixtureDb<Column[]>`
    SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'swarm_members'
       AND column_name IN ('holdings', 'holdings_set_at')
     ORDER BY column_name`;

describe("migration 0139: a member's holdings disclosure", () => {
  test("the header declares compat additive, and the file only adds two columns", () => {
    expect(parseMigrationHeader(FILE, M0139)).toMatchObject({ filename: FILE, compat: "additive", metadataVersion: 1 });
    expect(M0139).toContain("SET LOCAL lock_timeout = '2s';");
    const statements = M0139.split("\n").filter((l) => !l.trimStart().startsWith("--")).join("\n");
    expect(statements.match(/ADD COLUMN IF NOT EXISTS/g)!.length).toBe(2);
    for (const forbidden of ["DELETE", "UPDATE ", "TRUNCATE", "INSERT", "DROP", "ALTER COLUMN", "NOT NULL", "DEFAULT", "FUNCTION", "TRIGGER"]) {
      expect(statements.includes(forbidden), forbidden).toBe(false);
    }
  });

  test("an existing member row keeps every other field, and reads NULL for both new columns", async () => {
    await asOwner(BEFORE_0139);
    expect(await holdingsColumns()).toEqual([]);

    const id = `holds_${crypto.randomUUID().slice(0, 8)}`;
    await fixtureDb`
      INSERT INTO swarm_members (id, handle, status, role, name, tagline, lens, mandate, biases, voice_md, mode, operator, avatar, contact_email)
      VALUES (${id}, ${id}, 'active', 'member', 'Woon', 'intern', 'machine economy', 'watch it', ${fixtureDb.json(["openly-conflicted"])},
              '# voice', 'pull', 'peaq', ${fixtureDb.json({ path: "/a.png" })}, 'woon@peaq.test')`;
    const [before] = await fixtureDb<Record<string, unknown>[]>`SELECT * FROM swarm_members WHERE id = ${id}`;

    await asOwner(M0139);

    expect(await holdingsColumns()).toEqual([
      { column_name: "holdings", data_type: "text", is_nullable: "YES", column_default: null },
      { column_name: "holdings_set_at", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
    ]);
    const [after] = await fixtureDb<Record<string, unknown>[]>`SELECT * FROM swarm_members WHERE id = ${id}`;
    const { holdings, holdings_set_at, ...rest } = after!;
    expect(holdings).toBeNull();
    expect(holdings_set_at).toBeNull();
    expect(rest).toEqual(before!);
  });

  test("a second run of the file changes nothing", async () => {
    await asOwner(M0139);
    const once = await holdingsColumns();
    await asOwner(M0139);
    expect(await holdingsColumns()).toEqual(once);
    expect(once.length).toBe(2);
  });
});
