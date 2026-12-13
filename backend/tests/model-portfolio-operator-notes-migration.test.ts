// Migration *_model_portfolio_operator_notes.sql (issue 1838): the model
// portfolio's operator notes describe today's subject. Applied to planted
// production state the way the migrate step applies a file: one transaction,
// as rm_owner. D66: production data changes only through a migration.
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as admin from "../src/swarm/admin.ts";
import * as ic from "../src/swarm/domain.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";

useCleanDatabase(import.meta.file);

// Found by its name, not its number, so a renumber at merge time costs nothing here.
const MIGRATIONS = join(import.meta.dir, "..", "migrations");
const FILE = readdirSync(MIGRATIONS).find((f) => /^\d{4}_model_portfolio_operator_notes\.sql$/.test(f));
if (!FILE) throw new Error("migration *_model_portfolio_operator_notes.sql is missing from backend/migrations");
const MIGRATION = readFileSync(join(MIGRATIONS, FILE), "utf8");

const SUBJECT = "robotmoney-allocation";
const MEMBER = "operator-notes-migration-member";

// The four notes production serves today (GET /api/swarm/subjects/robotmoney-allocation, 2026-12-13).
const OLD_NOTES = [
  "no portfolio to scrape — the subject IS the allocation.json framework state",
  "the committee should never default to 'targets are right because they are targets' — reflect on the regime, the research, market conditions, and any item-level read you can support",
  "recommendations cover BOTH the between-bucket mix (95/5/0/0) AND the within-bucket constituents (e.g., inside Conservative DeFi, how should Aave/Compound/Morpho/Sky split?)",
  "the vault subject (robotmoney-vault) reviews how the actual holdings drift from these targets; this subject reviews whether the targets themselves should change",
];
const NOTES = [
  "no portfolio to scrape: the subject is the model portfolio's target weights in force across four sleeves: risk-off assets, crypto, US equities and gold",
  "the swarm reviews whether the weights in force still fit the regime; never treat a target as right because it is the target",
  "a view covers the sleeve mix: how the four sleeves should split, read against the regime, the research and market conditions",
  "the brief carries the weights in force and the regime; a view that moves a sleeve says what it reads that the targets do not",
];

async function apply(): Promise<void> {
  const { default: postgres } = await import("postgres");
  const db = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  try {
    await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL ROLE rm_owner");
      await tx.unsafe(MIGRATION);
    });
  } finally {
    await db.end({ timeout: 5 });
  }
}

const subjectRow = async () =>
  (await fixtureDb`SELECT row_to_json(s)::text AS json, s.* FROM swarm_subjects s WHERE id = ${SUBJECT}`)[0] as
    | Record<string, any>
    | undefined;
// Every row written for the subject, as text, so "unchanged" means byte-identical.
const writtenRows = async () => ({
  briefs: await fixtureDb`SELECT row_to_json(t)::text AS r FROM swarm_briefs t WHERE subject_id = ${SUBJECT} ORDER BY id`,
  sessions: await fixtureDb`SELECT row_to_json(t)::text AS r FROM swarm_sessions t WHERE subject_id = ${SUBJECT} ORDER BY id`,
  takes: await fixtureDb`SELECT row_to_json(t)::text AS r FROM swarm_recommendations t WHERE subject_id = ${SUBJECT} ORDER BY id`,
  receipts: await fixtureDb`SELECT row_to_json(t)::text AS r FROM swarm_consensus_receipts t WHERE subject_id = ${SUBJECT} ORDER BY session_id`,
});

let absentRows = -1;
let absentAfter: Record<string, any> | undefined;
let oldVersion = 0;
let oldSession = "";
let before: Awaited<ReturnType<typeof writtenRows>>;

beforeAll(async () => {
  // A database without the subject: the migration creates nothing.
  absentRows = ((await fixtureDb`SELECT count(*)::int AS n FROM swarm_subjects`)[0] as { n: number }).n;
  await apply();
  absentAfter = await subjectRow();
  expect(((await fixtureDb`SELECT count(*)::int AS n FROM swarm_subjects`)[0] as { n: number }).n).toBe(absentRows);

  // The row as production holds it.
  await fixtureDb`
    INSERT INTO swarm_subjects (id, status, name, recommendation_type, structural_notes, version)
    VALUES (${SUBJECT}, 'active', 'Robot Money Model Portfolio', 'bucket_weights', ${fixtureDb.json(OLD_NOTES as never)}, 6)`;

  // A brief built before the migration, then published with a take and a receipt.
  const s = await ic.openSession(SUBJECT);
  oldSession = String(s.id);
  await ic.publishBrief(oldSession, 60);
  await fixtureDb`UPDATE swarm_sessions SET state = 'published', published_at = now() WHERE id = ${oldSession}`;
  await fixtureDb`INSERT INTO swarm_members (id, name, status) VALUES (${MEMBER}, 'Operator Notes Member', 'inactive') ON CONFLICT (id) DO NOTHING`;
  await fixtureDb`
    INSERT INTO swarm_recommendations (session_id, member_id, subject_id, date, nonce, stance, payload, signature)
    VALUES (${oldSession}, ${MEMBER}, ${SUBJECT}, '2026-12-01', 'operator-notes-nonce', 'neutral', '{"body":"95/5/0/0"}'::jsonb, 'sig')`;
  const [judgement] = await fixtureDb`
    INSERT INTO swarm_session_judgements
      (session_id, mode, source, fallback_reason, prompt_hash, inputs_digest, take_count, min_takes, opinion)
    VALUES (${oldSession}, 'shadow', 'fallback', 'model_unconfigured', 'notes-prompt-hash', 'notes-inputs-digest', 1, 3,
            '{"rationale":"notes","disagreements":[],"release_safety":{"release":"hold","thinly_supported":true,"take_count":1,"min_takes":3,"concerns":["seeded"]}}'::jsonb)
    RETURNING id`;
  await fixtureDb`
    INSERT INTO swarm_consensus_receipts (session_id, subject_id, schema_version, judgement_id, session_version, receipt, canonical_bytes)
    VALUES (${oldSession}, ${SUBJECT}, '1.0', ${judgement!.id}, 1,
            ${fixtureDb.json({ schema_version: "1.0", session_id: oldSession, subject_id: SUBJECT } as never)},
            ${"robotmoney:consensus-receipt:v1\n{\"schema_version\":\"1.0\"}\n"})`;

  oldVersion = (await subjectRow())!.version;
  before = await writtenRows();
  await apply();
});

describe("the model portfolio's operator notes describe today's subject", () => {
  test("a database without the robotmoney-allocation row is left without one", () => {
    expect(absentRows).toBeGreaterThanOrEqual(0);
    expect(absentAfter).toBeUndefined();
  });

  test("structural_notes is exactly the four notes and the version is one higher", async () => {
    const row = (await subjectRow())!;
    expect(row.structural_notes).toEqual(NOTES);
    expect(row.version).toBe(oldVersion + 1);
    expect(row.name).toBe("Robot Money Model Portfolio");
    expect(row.recommendation_type).toBe("bucket_weights");
  });

  test("no note carries an em dash, the committee, a retired subject, a bucket split or a percentage", async () => {
    const notes = (await subjectRow())!.structural_notes as string[];
    expect(notes.length).toBe(4);
    for (const note of notes) {
      expect(note).not.toMatch(/—/);
      expect(note).not.toMatch(/committee/i);
      expect(note).not.toMatch(/robotmoney-vault/);
      expect(note).not.toMatch(/\d+\s*\/\s*\d+/);
      expect(note).not.toMatch(/%/);
    }
  });

  test("the notes name the four sleeves and the swarm", async () => {
    const text = ((await subjectRow())!.structural_notes as string[]).join("\n");
    for (const name of [/risk-off assets/, /crypto/, /US equities/, /gold/, /\bswarm\b/]) expect(text).toMatch(name);
  });

  test("briefs, sessions, takes and receipts written before the migration are byte-identical", async () => {
    const after = await writtenRows();
    expect(after.briefs.length).toBe(1);
    expect(after.sessions.length).toBe(1);
    expect(after.takes.length).toBe(1);
    expect(after.receipts.length).toBe(1);
    expect(after).toEqual(before);
    // The brief already issued keeps the notes it was handed.
    const old = await ic.getBriefBySession(oldSession);
    expect((old?.body as any)?.subject?.structuralNotes).toEqual(OLD_NOTES);
  });

  test("an admin PATCH carrying the pre-migration version gets 409 stale_version", async () => {
    const stale = await admin.updateSubjectAdmin(SUBJECT, oldVersion, { structuralNotes: OLD_NOTES });
    expect(stale.status).toBe(409);
    expect((stale as { error?: string }).error).toBe("stale_version");
    expect((await subjectRow())!.structural_notes).toEqual(NOTES);
  });

  test("a second run changes no row and no version", async () => {
    const once = (await subjectRow())!;
    const rows = await writtenRows();
    await apply();
    const twice = (await subjectRow())!;
    expect(twice.version).toBe(once.version);
    expect(twice.json).toBe(once.json);
    expect(await writtenRows()).toEqual(rows);
  });

  // Last: it writes a new session and brief, which the byte-identical checks above must not see.
  test("a brief built after the migration carries the new notes", async () => {
    const [fresh] = await fixtureDb`
      INSERT INTO swarm_sessions (subject_id, subject_name, state) VALUES (${SUBJECT}, 'Robot Money Model Portfolio', 'scheduled')
      RETURNING id`;
    await ic.publishBrief(String(fresh!.id), 60);
    const brief = await ic.getBriefBySession(String(fresh!.id));
    expect((brief?.body as any)?.subject?.structuralNotes).toEqual(NOTES);
  });
});
