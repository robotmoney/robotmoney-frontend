// Migration *_model_portfolio_subject_text.sql (issue 1897): the model
// portfolio subject text and homepage describe today's swarm. Applied to planted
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
const FILE = readdirSync(MIGRATIONS).find((f) => /^\d{4}_model_portfolio_subject_text\.sql$/.test(f));
if (!FILE) throw new Error("migration *_model_portfolio_subject_text.sql is missing from backend/migrations");
const MIGRATION = readFileSync(join(MIGRATIONS, FILE), "utf8");

const SUBJECT = "robotmoney-allocation";
const MEMBER = "operator-notes-migration-member";

const OLD_BLURB =
  "The Robot Money vault's published allocation framework: four buckets (Conservative DeFi Yield 95% / Agent Tokens 5% / Protocol Tokens 0% / Real World Assets 0%) and the constituents inside each bucket. This subject is the framework, not the holdings. The vault subject reviews holdings; this one reviews targets.";
const OLD_HOMEPAGE = "https://www.robotmoney.net/allocation";
const HOMEPAGE = "https://robotmoney.network/model-portfolio";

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
    INSERT INTO swarm_subjects (id, status, name, recommendation_type, thesis_blurb, homepage, version)
    VALUES (${SUBJECT}, 'active', 'Robot Money Model Portfolio', 'bucket_weights', ${OLD_BLURB}, ${OLD_HOMEPAGE}, 6)`;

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

describe("the model portfolio's subject text and homepage describe today's swarm", () => {
  test("a database without the robotmoney-allocation row is left without one", () => {
    expect(absentRows).toBeGreaterThanOrEqual(0);
    expect(absentAfter).toBeUndefined();
  });

  test("the blurb names no vault subject, the homepage is the model portfolio page, the version is one higher", async () => {
    const row = (await subjectRow())!;
    expect(row.thesis_blurb).not.toMatch(/vault/i);
    expect(row.thesis_blurb).not.toMatch(/this one reviews targets/);
    expect(row.thesis_blurb).toMatch(/swarm/);
    expect(row.homepage).toBe(HOMEPAGE);
    expect(row.version).toBe(oldVersion + 1);
    expect(row.name).toBe("Robot Money Model Portfolio");
    expect(row.recommendation_type).toBe("bucket_weights");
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
    expect((old?.body as any)?.subject?.thesisBlurb).toBe(OLD_BLURB);
  });

  test("an admin PATCH carrying the pre-migration version gets 409 stale_version", async () => {
    const stale = await admin.updateSubjectAdmin(SUBJECT, oldVersion, { homepage: OLD_HOMEPAGE });
    expect(stale.status).toBe(409);
    expect((stale as { error?: string }).error).toBe("stale_version");
    expect((await subjectRow())!.homepage).toBe(HOMEPAGE);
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
  test("a brief built after the migration carries the new subject text", async () => {
    const [fresh] = await fixtureDb`
      INSERT INTO swarm_sessions (subject_id, subject_name, state) VALUES (${SUBJECT}, 'Robot Money Model Portfolio', 'scheduled')
      RETURNING id`;
    await ic.publishBrief(String(fresh!.id), 60);
    const brief = await ic.getBriefBySession(String(fresh!.id));
    expect((brief?.body as any)?.subject?.thesisBlurb).not.toMatch(/vault/i);
  });
});
