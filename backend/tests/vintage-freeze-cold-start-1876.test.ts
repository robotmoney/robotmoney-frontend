// The first vintages freeze after an api start writes its members without
// reading or dirtying source_value_versions (issue 1876, migration 0147).
//
// On production, about 90 s after the v0.13.0 api swap, POST
// /api/analytics/vintages took 20.2 s, 16.8 s of it members_ms: the
// transaction that inserts the vintage's ~24k member runs. Stage, and the
// warm tests of issues 1690 and 1829, never saw it.
//
// THE CAUSE. Each member run row carried two foreign keys into
// source_value_versions. A foreign-key check is an index probe of the
// referenced row followed by a FOR KEY SHARE lock on it, and the lock writes
// the referenced heap tuple. So the insert read an id index and read AND
// dirtied the heap page of every vintage head (here about 7k of the heap's
// pages, on production most of its 102 MB), plus a random leaf of the partial
// index analytics_vintage_members_last_version_idx for each run. With the
// cache cold, as it is after a release's dump and api swap, every one of those
// pages is a random read from disk; production has 189 MB of shared_buffers
// for a 7.8 GB database. Migration 0147 drops the two keys and that index.
//
// WHAT IS MEASURED, AND WHY NOT A WALL CLOCK. The cold cache is reproduced in
// Postgres: a fresh api process (a new pool, new backends), a CHECKPOINT, and
// every buffer of the ledger and the members table evicted
// (pg_buffercache_evict_relation). The operating system's page cache is not:
// the test cluster's files stay in the host's memory, so a page Postgres reads
// "from disk" costs microseconds here, not production's network-volume
// latency, and members_ms stays well under a second either way (it is
// recorded below, not judged). What the cold start does show faithfully is the
// work: which pages the members write has to bring in and dirty. That count is
// what production pays a random read and a WAL write for, and it is what the
// test judges:
//   * with the pre-0147 keys and index re-added (the RED CONTROL), the first
//     freeze reads and dirties thousands of source_value_versions heap pages
//     (the head read is index-only, so no other step of the freeze reads one);
//   * with the schema as migrated it dirties none and reads none, and the
//     members table's indexes take only their right edge;
//   * the first POST after the cold start, and two later ones, answer under
//     the 10 s limit, and the slow-request line still carries heads_ms,
//     manifest_ms and members_ms for scripts/release/analytics-load-check.ts;
//   * both schemas freeze the same vintage: manifest digest, member count and
//     member runs.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { beginRun } from "../src/analytics/store/run-ledger-store.ts";
import { sql } from "../src/db/client.ts";
import { parseApiLog } from "../../scripts/release/analytics-load-check.ts";
import { bearerHeaders, bootApi, provisionAnalyticsToken, writeRedControlPreload, type ApiProcess } from "./support/automation-auth.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { adminConnection } from "./support/cluster.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { vacuumAnalyzeAsOwner } from "./support/vacuum-as-owner.ts";

useCleanDatabase(import.meta.file);

// Production's ledger: about 827k versions over 74 keys, a revision of each
// key's recent dates, written a month of dates at a time across keys so a
// key's points have consecutive ids and the heap is not in key order. A
// vintage holds the head of every (key, date): about 544k members stored as
// about 18k runs (production: 469k members, 24k runs).
const KEYS = 74;
const DATES = 7_350;
const REVISED_DATES = 1_900;
// Vintages frozen before the measured one, so the members table and its
// indexes are not empty (production holds about 1,600).
const HISTORY = 6;
const KNOWLEDGE_CUTOFF = "2026-12-10T00:00:00.000Z";
const MARKET_CUTOFF = "2026-12-01";
const TOOL = "cold-1876";
const METHODOLOGY = { toolId: TOOL, versionLabel: "v1", config: { issue: 1876 } };
const BUILD = "build-1876";
const LIMIT_MS = 10_000;

// The schema before migration 0147, exactly as 0058 and 0080 declared it.
const PRE_0147 = [
  `ALTER TABLE analytics_vintage_members ADD CONSTRAINT analytics_vintage_members_source_value_version_id_fkey
     FOREIGN KEY (source_value_version_id) REFERENCES source_value_versions(id) NOT VALID`,
  `ALTER TABLE analytics_vintage_members ADD CONSTRAINT analytics_vintage_members_last_version_fkey
     FOREIGN KEY (last_source_value_version_id) REFERENCES source_value_versions(id) NOT VALID`,
  `CREATE INDEX analytics_vintage_members_last_version_idx ON analytics_vintage_members (last_source_value_version_id)
     WHERE last_source_value_version_id IS NOT NULL`,
];
const POST_0147 = [
  `ALTER TABLE analytics_vintage_members DROP CONSTRAINT analytics_vintage_members_source_value_version_id_fkey,
     DROP CONSTRAINT analytics_vintage_members_last_version_fkey`,
  `DROP INDEX analytics_vintage_members_last_version_idx`,
];

let token: string;
let admin: ReturnType<typeof adminConnection>;
afterAll(async () => {
  await admin?.end({ timeout: 5 });
});

beforeAll(async () => {
  const [{ db }] = await sql<{ db: string }[]>`SELECT current_database() AS db`;
  admin = adminConnection(db);
  await fixtureDb.unsafe(`
    INSERT INTO source_acquisitions (id, provider, parser_version, cache_identity, knowledge_time)
    SELECT md5('acq-1876-' || r)::uuid, 'fixture', 'test:1', 'cold-1876:' || r, '2026-09-21'::timestamptz
      FROM generate_series(0, 2) r`);
  await fixtureDb.unsafe(`
    INSERT INTO source_value_versions (acquisition_id, source_key, market_date, value, revision_kind, knowledge_time)
    SELECT md5('acq-1876-' || r)::uuid, 'series:k' || lpad(k::text, 3, '0'), '${MARKET_CUTOFF}'::date - d,
           k * 1000 + d * 0.25 + r * 0.5, CASE r WHEN 0 THEN 'initial' ELSE 'revision' END,
           '2026-09-21'::timestamptz + make_interval(secs => d + k + r * 600000)
      FROM generate_series(0, ${DATES - 1}) d, generate_series(0, 2) r, generate_series(1, ${KEYS}) k
     WHERE r = 0 OR d < ${REVISED_DATES}
     ORDER BY r, d / 30, k, d`);
  // Autovacuum would read these tables' pages behind the measurement's back.
  for (const table of ["source_value_versions", "analytics_vintage_members", "analytics_data_vintages"]) {
    await fixtureDb.unsafe(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
  }
  expect(await vacuumAnalyzeAsOwner("source_value_versions")).toEqual([{ table: "source_value_versions", allVisible: 1 }]);
  const [{ n }] = await fixtureDb<{ n: number }[]>`SELECT count(*)::int AS n FROM source_value_versions`;
  expect(n).toBeGreaterThanOrEqual(800_000);
  token = await provisionAnalyticsToken();
  const api = await bootApi();
  try {
    for (let i = 0; i < HISTORY; i++) expect((await postFreeze(api)).status).toBe(200);
  } finally {
    api.stop();
  }
  expect(await vacuumAnalyzeAsOwner("analytics_vintage_members")).toEqual([{ table: "analytics_vintage_members", allVisible: 1 }]);
}, 900_000);

type Frozen = { vintageId: string; manifest: { manifestDigest: string }; memberCount: number };

type Run = Awaited<ReturnType<typeof beginRun>>;
const newRun = (): Promise<Run> =>
  beginRun({ runKey: randomUUID(), asof: MARKET_CUTOFF, toolId: TOOL, sourceLabel: "fixture", methodology: METHODOLOGY, buildIdentity: BUILD });

/** POST a run's vintage at the fixed cutoffs, as the producer does (a new run when none is given). */
async function postFreeze(api: ApiProcess, given?: Run): Promise<{ status: number; ms: number; body: Frozen }> {
  const run = given ?? (await newRun());
  const started = performance.now();
  const res = await fetch(`${api.base}/api/analytics/vintages`, {
    method: "POST",
    headers: { ...bearerHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({ vintage: {
      runId: run.runId, toolId: TOOL, knowledgeTimeCutoff: KNOWLEDGE_CUTOFF, marketTimeCutoff: MARKET_CUTOFF,
      methodologyVersionId: run.methodologyVersionId, buildIdentity: BUILD,
    } }),
    signal: AbortSignal.timeout(120_000),
  });
  const body = (await res.json()) as Frozen;
  return { status: res.status, ms: performance.now() - started, body };
}

/** The ledger's and the members table's relations: the tables and every index on them. */
async function relations(): Promise<{ oid: number; relname: string }[]> {
  return admin<{ oid: number; relname: string }[]>`
    SELECT c.oid::int AS oid, c.relname FROM pg_class c
     WHERE c.oid IN ('source_value_versions'::regclass, 'analytics_vintage_members'::regclass, 'analytics_data_vintages'::regclass)
        OR c.oid IN (SELECT indexrelid FROM pg_index
                      WHERE indrelid IN ('source_value_versions'::regclass, 'analytics_vintage_members'::regclass, 'analytics_data_vintages'::regclass))`;
}

/** Each relation's pages in shared buffers (main fork): loaded, and dirty. */
async function buffers(): Promise<Map<string, { loaded: number; dirty: number }>> {
  const rels = await relations();
  const rows = await admin<{ relname: string; loaded: number; dirty: number }[]>`
    SELECT c.relname, count(*)::int AS loaded, count(*) FILTER (WHERE b.isdirty)::int AS dirty
      FROM pg_buffercache b
      JOIN pg_class c ON b.relfilenode = pg_relation_filenode(c.oid)
     WHERE b.reldatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
       AND b.relforknumber = 0
       AND c.oid = ANY(${rels.map((r) => r.oid)}::oid[])
     GROUP BY c.relname`;
  return new Map(rows.map((r) => [r.relname, { loaded: r.loaded, dirty: r.dirty }]));
}

/** A cold cache for the ledger and the members table: written out, then evicted from shared buffers. */
async function coldCache(): Promise<void> {
  await admin.unsafe("CHECKPOINT");
  for (let attempt = 0; attempt < 10; attempt++) {
    for (const r of await relations()) await admin`SELECT pg_buffercache_evict_relation(${r.oid}::oid)`;
    if ((await buffers()).size === 0) return;
    await Bun.sleep(200);
  }
  throw new Error(`buffers still held after eviction: ${JSON.stringify([...(await buffers())])}`);
}

interface ColdFreeze {
  first: { status: number; ms: number; body: Frozen };
  later: number[];
  membersMs: number;
  phases: string[];
  /** source_value_versions pages (heap and every index) left dirty by the first freeze. */
  ledgerDirtied: number;
  /** source_value_versions heap pages the first freeze read: the head read is index-only, so only a foreign-key check reads one. */
  ledgerHeapRead: number;
  /** Pages of the members table's indexes the first freeze brought in. */
  memberIndexPages: number;
  /** The first vintage's runs, as (first, last, key). */
  runs: string[];
}

/**
 * A fresh api, then `schema` applied, a cold cache, the first POST vintages and
 * two more. The schema goes in after the boot: the api's startup preflight
 * refuses any object its manifest does not declare, the pre-0147 keys included.
 */
async function coldFreeze(schema: readonly string[] = []): Promise<ColdFreeze> {
  // An api whose slow threshold is 0 logs every request's line; the code is otherwise the one under test.
  const preload = writeRedControlPreload("/src/config.ts", "export const API_SLOW_REQUEST_MS = 5_000;", "export const API_SLOW_REQUEST_MS = 0;");
  const api = await bootApi({ preload });
  // The api's startup preflight refuses objects its manifest does not declare,
  // so pg_buffercache exists only while the booted api measures.
  await admin.unsafe("CREATE EXTENSION pg_buffercache");
  try {
    for (const statement of schema) await fixtureDb.unsafe(statement);
    const run = await newRun();
    await coldCache();
    const first = await postFreeze(api, run);
    expect(first.status).toBe(200);
    const after = await buffers();
    const memberIndexes = (await relations()).filter((r) => r.relname.startsWith("analytics_vintage_members_"));
    const later = [];
    for (let i = 0; i < 2; i++) {
      const next = await postFreeze(api);
      expect(next.status).toBe(200);
      later.push(next.ms);
    }
    const deadline = Date.now() + 10_000;
    const lines = () => parseApiLog(api.stderr()).requests.filter((r) => r.path === "/api/analytics/vintages");
    while (lines().length < 3 && Date.now() < deadline) await Bun.sleep(50);
    const [logged] = lines();
    expect(logged).toBeDefined();
    const runs = await fixtureDb<{ run: string }[]>`
      SELECT source_value_version_id || '-' || coalesce(last_source_value_version_id::text, '') || '-' || source_key AS run
        FROM analytics_vintage_members WHERE vintage_id = ${first.body.vintageId}::bigint ORDER BY 1`;
    return {
      first,
      later,
      membersMs: logged!.phases.members!,
      phases: Object.keys(logged!.phases),
      ledgerDirtied: [...after].filter(([name]) => name.startsWith("source_value_versions")).reduce((n, [, b]) => n + b.dirty, 0),
      ledgerHeapRead: after.get("source_value_versions")?.loaded ?? 0,
      memberIndexPages: memberIndexes.reduce((n, r) => n + (after.get(r.relname)?.loaded ?? 0), 0),
      runs: runs.map((r) => r.run),
    };
  } finally {
    api.stop();
    await admin.unsafe("DROP EXTENSION pg_buffercache");
  }
}

const versionKeys = async (): Promise<string[]> =>
  (await fixtureDb<{ name: string }[]>`
    SELECT conname AS name FROM pg_constraint
     WHERE conrelid = 'analytics_vintage_members'::regclass AND confrelid = 'source_value_versions'::regclass
    UNION ALL
    SELECT relname FROM pg_class WHERE relname = 'analytics_vintage_members_last_version_idx'`).map((r) => r.name);

describe("the first vintages freeze after a cold start (issue 1876)", () => {
  let before: ColdFreeze;
  let after: ColdFreeze;

  test("RED CONTROL: with the pre-0147 keys and index, the first freeze reads and dirties the ledger", async () => {
    expect(await versionKeys()).toEqual([]);
    try {
      before = await coldFreeze(PRE_0147);
      expect((await versionKeys()).length).toBe(3);
    } finally {
      for (const statement of POST_0147) await fixtureDb.unsafe(statement);
    }
    expect(await versionKeys()).toEqual([]);
    console.log(`[1876] pre-0147 cold freeze: members_ms=${before.membersMs} route_ms=${Math.round(before.first.ms)} ` +
      `ledger_dirtied=${before.ledgerDirtied} ledger_heap_read=${before.ledgerHeapRead} member_index_pages=${before.memberIndexPages}`);
    expect(before.first.body.memberCount).toBeGreaterThanOrEqual(540_000);
    expect(before.runs.length).toBeGreaterThanOrEqual(15_000);
    // A lock per referenced head: thousands of ledger pages written by a read-only reference.
    expect(before.ledgerDirtied).toBeGreaterThan(2_000);
    expect(before.ledgerHeapRead).toBeGreaterThan(2_000);
  }, 600_000);

  test("as migrated: the first freeze dirties and reads no ledger page, and the members indexes take only their right edge", async () => {
    expect(await versionKeys()).toEqual([]);
    after = await coldFreeze();
    console.log(`[1876] as-migrated cold freeze: members_ms=${after.membersMs} route_ms=${Math.round(after.first.ms)} ` +
      `ledger_dirtied=${after.ledgerDirtied} ledger_heap_read=${after.ledgerHeapRead} member_index_pages=${after.memberIndexPages}`);
    expect(after.ledgerDirtied).toBe(0);
    expect(after.ledgerHeapRead).toBe(0);
    // Three indexes (pkey, (vintage_id, source_value_version_id), (vintage_id, id)) each
    // append one entry per run at their right edge: a few hundred leaf pages, against the
    // random leaves the dropped index took on top.
    expect(after.memberIndexPages).toBeLessThan(before.memberIndexPages);
    expect(after.memberIndexPages).toBeLessThan(after.runs.length / 40);
  }, 600_000);

  test("the first POST after the cold start, and the two after it, answer under the 10 s limit", () => {
    expect(after.first.ms).toBeLessThan(LIMIT_MS);
    for (const ms of after.later) expect(ms).toBeLessThan(LIMIT_MS);
    expect(after.membersMs).toBeLessThan(LIMIT_MS);
  });

  test("the slow-request line carries heads_ms, manifest_ms and members_ms, and parseApiLog returns them", () => {
    for (const run of [before, after]) {
      expect(run.phases).toEqual(["heads", "manifest", "members"]);
      expect(Number.isInteger(run.membersMs) && run.membersMs >= 0).toBe(true);
    }
  });

  test("both schemas freeze the same vintage: manifest digest, member count and member runs", () => {
    expect(after.first.body.manifest.manifestDigest).toBe(before.first.body.manifest.manifestDigest);
    expect(after.first.body.memberCount).toBe(before.first.body.memberCount);
    expect(after.runs).toEqual(before.runs);
    expect(after.first.body.vintageId).not.toBe(before.first.body.vintageId);
  });
});
