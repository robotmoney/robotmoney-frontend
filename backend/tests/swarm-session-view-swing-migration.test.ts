// Migration 0146 (issue 1834) adds swarm_sessions.view_swing, the swing
// figures a session stores when it publishes.
//
//   * The header declares compat additive, and the file only adds one column.
//   * On a database as it was before 0146 (the column dropped here), a session
//     published then has no figures after 0146 runs: the migration backfills
//     nothing, and the session read serves viewSwing null. Every other field
//     of the row is unchanged.
//   * The column is nullable with no default. A second run changes nothing.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import { parseMigrationHeader } from "../src/db/schema-compat.ts";
import * as ic from "../src/swarm/domain.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import * as mp from "./support/model-portfolio-session.ts";

useCleanDatabase(import.meta.file);

const FILE = "0146_swarm_session_view_swing.sql";
const M0146 = readFileSync(join(import.meta.dir, "..", "migrations", FILE), "utf8");
const BEFORE_0146 = "ALTER TABLE swarm_sessions DROP COLUMN IF EXISTS view_swing;";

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
const swingColumn = async (): Promise<Column[]> =>
  fixtureDb<Column[]>`
    SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'swarm_sessions' AND column_name = 'view_swing'`;

const rowText = async (id: string): Promise<string> =>
  (await fixtureDb<{ r: string }[]>`SELECT (to_jsonb(s) - 'view_swing')::text AS r FROM swarm_sessions s WHERE id = ${id}`)[0]!.r;

describe("migration 0146: a published session's stored swing", () => {
  test("the header declares compat additive, and the file only adds one column", () => {
    expect(parseMigrationHeader(FILE, M0146)).toMatchObject({ filename: FILE, compat: "additive", metadataVersion: 1 });
    expect(M0146).toContain("SET LOCAL lock_timeout = '2s';");
    const statements = M0146.split("\n").filter((l) => !l.trimStart().startsWith("--")).join("\n");
    expect(statements.match(/ADD COLUMN IF NOT EXISTS/g)!.length).toBe(1);
    for (const forbidden of ["DELETE", "UPDATE ", "TRUNCATE", "INSERT", "DROP", "ALTER COLUMN", "NOT NULL", "DEFAULT", "FUNCTION", "TRIGGER"]) {
      expect(statements.includes(forbidden), forbidden).toBe(false);
    }
  });

  test("a session published before 0146 has no figures after it runs, and keeps every other field", async () => {
    // A session published by the code before 0146: aggregated, then marked
    // published the way that code's finalize left it, with no swing column.
    const s = await mp.aggregatedSession(mp.UPDATE_VECTORS, { mode: "off" });
    await asOwner(BEFORE_0146);
    expect(await swingColumn()).toEqual([]);
    await fixtureDb`UPDATE swarm_sessions SET state = 'published', judging_outcome = 'not_judged', published_at = now() WHERE id = ${s.sessionId}`;
    const before = await rowText(s.sessionId);

    await asOwner(M0146);
    expect(await swingColumn()).toEqual([{ column_name: "view_swing", data_type: "jsonb", is_nullable: "YES", column_default: null }]);
    expect(await rowText(s.sessionId)).toBe(before);
    const [{ n }] = await fixtureDb<{ n: number }[]>`SELECT count(*)::int AS n FROM swarm_sessions WHERE view_swing IS NOT NULL`;
    expect(n).toBe(0);

    const read = await ic.getSessionById(s.sessionId);
    expect(read!.session.state).toBe("published");
    expect(read!.session.viewSwing).toBeNull();

    // A repeated finalize returns the decided outcome and stores nothing.
    const again = await ic.finalizeEpoch(s.sessionId);
    expect(again.ok && again.replayed).toBe(true);
    expect((await ic.getSessionById(s.sessionId))!.session.viewSwing).toBeNull();

    // A second run of the file changes nothing.
    await asOwner(M0146);
    expect(await rowText(s.sessionId)).toBe(before);
    expect((await ic.getSessionById(s.sessionId))!.session.viewSwing).toBeNull();
  });
});
