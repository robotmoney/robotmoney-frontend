// Migration 0139 (only the model portfolio convenes, issue 1830), applied to
// planted state the way the migrate step applies a file: one transaction, as
// rm_owner. D66: production data changes only through a migration.
//
// The scheduler side (a window open at migrate time runs to its close, turns
// over with no successor and settles; the public reads still serve the
// records; `nextSessionAt` is the model portfolio's) is
// tests/epoch-deactivation.test.ts, against a real api process.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";

useCleanDatabase(import.meta.file);

// Found by its name, not its number: 0138 went to the vault rmFUND migration and another open PR also adds one, so the
// number may move at merge time and this file still finds it.
const MIGRATIONS = join(import.meta.dir, "..", "migrations");
const M0139_FILE = readdirSync(MIGRATIONS).find((f) => /^\d{4}_only_model_portfolio_convenes\.sql$/.test(f));
if (!M0139_FILE) throw new Error("migration *_only_model_portfolio_convenes.sql is missing from backend/migrations");
const M0139 = readFileSync(join(MIGRATIONS, M0139_FILE), "utf8");

const RETIRED = ["robotmoney-vault", "robotmoney-treasury", "woon"] as const;
const PORTFOLIO = "robotmoney-allocation";
const ALL = [...RETIRED, PORTFOLIO];

async function apply(): Promise<void> {
  const { default: postgres } = await import("postgres");
  const db = postgres(process.env.DATABASE_URL!, { max: 1 });
  try {
    await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL ROLE rm_owner");
      await tx.unsafe(M0139);
    });
  } finally {
    await db.end({ timeout: 5 });
  }
}

async function plantProduction(): Promise<void> {
  for (const id of ALL) {
    await fixtureDb`
      INSERT INTO swarm_subjects (id, status, name, recommendation_type, epoch_duration_seconds, epoch_anchor, version)
      VALUES (${id}, 'active', ${id}, 'position_actions', 86400, '2026-10-10T00:52:19.990Z'::timestamptz, 7)`;
    await fixtureDb`
      INSERT INTO swarm_sessions (subject_id, subject_name, state, window_closes_at)
      VALUES (${id}, ${id}, 'collecting', now() + interval '1 hour')`;
    await fixtureDb`
      INSERT INTO swarm_sessions (subject_id, subject_name, state, window_closes_at, published_at)
      VALUES (${id}, ${id}, 'published', now() - interval '1 day', now() - interval '23 hours')`;
  }
}

/** Every column of each subject row, so a column the migration should not touch is caught. */
const subjectRows = async () =>
  Object.fromEntries(
    ((await fixtureDb`SELECT id, to_jsonb(s) AS row FROM swarm_subjects s WHERE id = ANY(${ALL}) ORDER BY id`) as unknown as
      { id: string; row: Record<string, unknown> }[]).map((r) => [r.id, r.row]),
  );
/** Every session row, whole. */
const sessionRows = async () =>
  (await fixtureDb`SELECT to_jsonb(s) AS row FROM swarm_sessions s ORDER BY id`).map((r) => r.row);
const count = async (table: string) =>
  ((await fixtureDb.unsafe(`SELECT count(*)::int AS n FROM ${table}`)) as unknown as { n: number }[])[0]!.n;

describe("0139: the vault, treasury and Woon subjects stop opening sessions; the model portfolio keeps convening", () => {
  test("it only updates rows that exist: no subject row is created", async () => {
    // Runs first: the clean database holds none of the production ids.
    expect((await fixtureDb`SELECT count(*)::int AS n FROM swarm_subjects WHERE id = ANY(${ALL})`)[0]!.n).toBe(0);
    const before = await count("swarm_subjects");
    await apply();
    expect(await count("swarm_subjects")).toBe(before);
  });

  test("after the migration the three are inactive, the model portfolio is unchanged, and only `status` moved", async () => {
    await plantProduction();
    const before = await subjectRows();
    await apply();
    const after = await subjectRows();
    for (const id of RETIRED) {
      expect(after[id]!.status).toBe("inactive");
      expect({ ...after[id], status: "active" } as Record<string, unknown>).toEqual(before[id]!);
    }
    expect(after[PORTFOLIO]).toEqual(before[PORTFOLIO]!);
  });

  test("a second run changes nothing, and neither run deletes a row or touches a session", async () => {
    const tables = ["swarm_subjects", "swarm_sessions", "swarm_recommendations", "swarm_session_judgements", "swarm_members"];
    const counts = await Promise.all(tables.map(count));
    const sessions = await sessionRows();
    const once = await subjectRows();
    await apply();
    expect(await subjectRows()).toEqual(once);
    expect(await sessionRows()).toEqual(sessions);
    expect(await Promise.all(tables.map(count))).toEqual(counts);
    // The open windows are still collecting: nothing but the boundary closes them.
    expect((await fixtureDb`SELECT count(*)::int AS n FROM swarm_sessions WHERE state = 'collecting' AND subject_id = ANY(${ALL})`)[0]!.n).toBe(4);
  });
});
