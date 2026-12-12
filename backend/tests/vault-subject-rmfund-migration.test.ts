// Migration 0138 (issue 1787): the `robotmoney-vault` subject describes rmFUND
// and the flow.index schedule is enabled. Applied to planted rmUSDC-era state
// the way the migrate step applies a file: one transaction, as rm_owner.
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as admin from "../src/swarm/admin.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";

useCleanDatabase(import.meta.file);

const M0138 = readFileSync(join(import.meta.dir, "..", "migrations", "0138_vault_subject_rmfund.sql"), "utf8");
const SUBJECT = "robotmoney-vault";
const MEMBER = "vault-rmfund-migration-member";
const OLD_WALLET = "0x4f835c9f54bcf17daf9040f60cb72951ccbb49dd";

const WALLETS = [
  { address: "0xb2c17a384b6fc03d96d77f39e016ad7b9e34af2b", chain: "base", label: "fund", kind: "vault", vault: "rmfund" },
  { address: "0xbb414d1536fef6c240e984a24f777ca0958e5439", chain: "base", label: "queue" },
];
const THESIS =
  "rmFUND, the Robot Money fund (0xb2c17a38…) on Base. Holds depositor capital, lends USDC through its Aave, Moonwell and Compound adapters and may hold WETH and cbBTC, against target weights set in the fund. Distinct from the treasury wallet, which holds protocol-owned capital.";
const NOTES = [
  "depositor capital, not protocol capital: the IC opines on allocation strategy, not protocol mechanics",
  "deposits and redemptions go through the queue 0xbb414d15… in hourly batches; the fund 0xb2c17a38… holds the assets",
  "holdings, target weights and net assets are served by GET /api/public/flow/vault at the indexed block",
  "replaces the rmUSDC vault 0x4f835c9f…, which takes no deposits since 20 Nov 2026",
];
const HOMEPAGE = "https://robotmoney.network/vault";
const SOURCE = { type: "vault_tvl", feed: "/api/public/flow/vault" };

async function apply(): Promise<void> {
  const { default: postgres } = await import("postgres");
  const db = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  try {
    await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL ROLE rm_owner");
      await tx.unsafe(M0138);
    });
  } finally {
    await db.end({ timeout: 5 });
  }
}

const subjectRow = async () =>
  (await fixtureDb`SELECT row_to_json(s)::text AS json, s.* FROM swarm_subjects s WHERE id = ${SUBJECT}`)[0] as Record<string, any>;
// Every published row for the subject, as text, so "unchanged" means byte-identical.
const publishedRows = async () => ({
  sessions: await fixtureDb`SELECT row_to_json(t)::text AS r FROM swarm_sessions t WHERE subject_id = ${SUBJECT} ORDER BY id`,
  takes: await fixtureDb`SELECT row_to_json(t)::text AS r FROM swarm_recommendations t WHERE subject_id = ${SUBJECT} ORDER BY id`,
  receipts: await fixtureDb`SELECT row_to_json(t)::text AS r FROM swarm_consensus_receipts t WHERE subject_id = ${SUBJECT} ORDER BY session_id`,
});

let oldVersion = 0;
let before: Awaited<ReturnType<typeof publishedRows>>;

beforeAll(async () => {
  // The rmUSDC-era row, as production holds it.
  await fixtureDb`
    INSERT INTO swarm_subjects (id, status, name, recommendation_type, homepage, thesis_blurb, wallets, source, structural_notes, version)
    VALUES (${SUBJECT}, 'active', 'Robot Money Vault', 'position_actions', 'https://robotmoney.network/vault/rmusdc',
            'The rmUSDC vault holds four buckets at 95% / 5% / 0% / 0%.',
            ${fixtureDb.json([{ address: OLD_WALLET, chain: "base", label: "vault" }] as never)},
            ${fixtureDb.json({ type: "vault_tvl" } as never)},
            ${fixtureDb.json(["rmUSDC lends through Morpho at 95%"] as never)}, 6)
    ON CONFLICT (id) DO UPDATE SET homepage = EXCLUDED.homepage, thesis_blurb = EXCLUDED.thesis_blurb,
      wallets = EXCLUDED.wallets, source = EXCLUDED.source, structural_notes = EXCLUDED.structural_notes, version = EXCLUDED.version`;
  await fixtureDb`UPDATE job_schedules SET enabled = false WHERE kind = 'flow.index'`;

  // A published session with a take and a receipt.
  const session = crypto.randomUUID();
  await fixtureDb`INSERT INTO swarm_sessions (id, subject_id) VALUES (${session}, ${SUBJECT})`;
  await fixtureDb`INSERT INTO swarm_members (id, name, status) VALUES (${MEMBER}, 'Vault Migration Member', 'inactive') ON CONFLICT (id) DO NOTHING`;
  await fixtureDb`
    INSERT INTO swarm_recommendations (session_id, member_id, subject_id, date, nonce, stance, payload, signature)
    VALUES (${session}, ${MEMBER}, ${SUBJECT}, '2026-11-01', 'vault-rmfund-nonce', 'neutral', '{"body":"rmUSDC 95%"}'::jsonb, 'sig')`;
  const [judgement] = await fixtureDb`
    INSERT INTO swarm_session_judgements
      (session_id, mode, source, fallback_reason, prompt_hash, inputs_digest, take_count, min_takes, opinion)
    VALUES (${session}, 'shadow', 'fallback', 'model_unconfigured', 'vault-prompt-hash', 'vault-inputs-digest', 1, 3,
            '{"rationale":"vault","disagreements":[],"release_safety":{"release":"hold","thinly_supported":true,"take_count":1,"min_takes":3,"concerns":["seeded"]}}'::jsonb)
    RETURNING id`;
  await fixtureDb`
    INSERT INTO swarm_consensus_receipts (session_id, subject_id, schema_version, judgement_id, session_version, receipt, canonical_bytes)
    VALUES (${session}, ${SUBJECT}, '1.0', ${judgement!.id}, 1,
            ${fixtureDb.json({ schema_version: "1.0", session_id: session, subject_id: SUBJECT } as never)},
            ${"robotmoney:consensus-receipt:v1\n{\"schema_version\":\"1.0\"}\n"})`;

  oldVersion = (await subjectRow()).version;
  before = await publishedRows();
  await apply();
});

describe("0138: the vault subject describes rmFUND", () => {
  test("writes the exact wallets, thesis, structural notes, homepage and source", async () => {
    const row = await subjectRow();
    expect(row.wallets).toEqual(WALLETS);
    expect(row.thesis_blurb).toBe(THESIS);
    expect(row.structural_notes).toEqual(NOTES);
    expect(row.homepage).toBe(HOMEPAGE);
    expect(row.source).toEqual(SOURCE);
    expect(row.name).toBe("Robot Money Vault");
    expect(row.version).toBe(oldVersion + 1);
  });

  test("the row names neither the rmUSDC contract nor the 95% bucket", async () => {
    const { json } = await subjectRow();
    expect(json).not.toContain(OLD_WALLET);
    expect(json).not.toContain("95%");
  });

  test("an admin write carrying the old version gets 409 stale_version", async () => {
    const stale = await admin.updateSubjectAdmin(SUBJECT, oldVersion, { name: "stale" });
    expect(stale.status).toBe(409);
    expect((stale as { error?: string }).error).toBe("stale_version");
  });

  test("published sessions, takes and receipts are byte-identical", async () => {
    const after = await publishedRows();
    expect(after.sessions.length).toBe(1);
    expect(after.takes.length).toBe(1);
    expect(after.receipts.length).toBe(1);
    expect(after).toEqual(before);
  });

  test("the flow.index schedule is enabled", async () => {
    const rows = await fixtureDb`SELECT enabled FROM job_schedules WHERE kind = 'flow.index'`;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.enabled === true)).toBe(true);
  });

  test("a second run changes no row and no version", async () => {
    const once = await subjectRow();
    const schedules = await fixtureDb`SELECT row_to_json(j)::text AS r FROM job_schedules j WHERE kind = 'flow.index'`;
    await apply();
    const twice = await subjectRow();
    expect(twice.version).toBe(once.version);
    expect(twice.json).toBe(once.json);
    expect(await fixtureDb`SELECT row_to_json(j)::text AS r FROM job_schedules j WHERE kind = 'flow.index'`).toEqual(schedules);
  });
});
