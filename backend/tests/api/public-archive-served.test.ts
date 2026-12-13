// Issue 1689: which format 1 backups the public archive serves, decided from the
// id with bounded probes, against the REAL ephemeral Postgres tests/preload.ts
// provisions. No skip, no env gate.
//
// The archive/backups listing is gone, so isServedBackup no longer builds the
// list of sealed cuts. A day-cut id is served from the first day (the day after
// the earliest first row) through the newest sealed day; the legacy junction id
// only when the junction applies and rows follow it. Proved here:
//   - backup.json answers 200 for every sealed day from the first, with the
//     bytes and ETag of the record recordFor builds (byte-identical across a
//     rebuild from scratch), and 404 for the day before the first and the day
//     after the newest sealed one;
//   - a planted junction is served when rows follow it, and is a 404 when none do;
//   - deciding a day id issues only the first-row probes (no step, no follow
//     probe), and the junction adds only its follow probes;
//   - with 50 000 rows past a planted junction in source_value_versions and in
//     analytics_vintage_members, EXPLAIN (ANALYZE) of every follow probe and
//     every first-row probe reads at most one row of its table;
//   - listBackupIds is no longer an export of the store.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ROUTES } from "@robotmoney/contract";
import { _observeRegisteredQueriesForTests, registeredSites } from "../../src/db/registry.ts";
import { _resetPublicAnalyticsCacheForTests, _resetPublicAnalyticsRateLimitForTests, handlePublicAnalytics } from "../../src/api/routes/public-analytics.ts";
import * as store from "../../src/analytics/store/public-archive-store.ts";
import { flatten, type ExplainResult, type PlanNode } from "../../../scripts/release/jobs-query-plans.ts";
import { useCleanDatabase } from "../support/clean-db.ts";
import { fixtureDb } from "../support/fixture-db.ts";

const { _resetArchiveForTests, _setArchiveClockForTests, _setArchiveJunctionForTests, ARCHIVE_TABLES, isServedBackup, recordFor } = store;

useCleanDatabase(import.meta.file);

const P = ROUTES.publicAnalytics;
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
// "Now": 2001-01-04 03:00 UTC. The first row is on 2001-01-01, so the sealed days are 2001-01-02 to 2001-01-04.
const NOW = Date.parse("2001-01-04T03:00:00Z");
const SEALED = ["2001-01-02T000000Z", "2001-01-03T000000Z", "2001-01-04T000000Z"];
const BEFORE_FIRST = "2001-01-01T000000Z";
const AFTER_NEWEST = "2001-01-05T000000Z";
const JUNCTION = "2001-01-02T130000Z";
const PAST = 50_000;
const SITE = "src/analytics/store/public-archive-store:";

/** Each served table's newest id stamped before the junction (for the members: of the vintages before it). */
let planted: Record<string, string> = {};

let ipCounter = 0;
async function get(path: string): Promise<Response> {
  const req = new Request(`http://api.test${path}`);
  return handlePublicAnalytics(req, new URL(req.url), `192.0.2.${++ipCounter % 250}`);
}

/** backup.json of `id`: its status, and when 200 its bytes and ETag (a record still building is waited for). */
async function backupJson(id: string): Promise<{ status: number; bytes?: Uint8Array; etag?: string | null }> {
  for (let i = 0; i < 60; i++) {
    const res = await get(`${P.archiveFiles}csv/${id}/backup.json`);
    if (res.status === 503) {
      await res.arrayBuffer();
      await Bun.sleep(500);
      continue;
    }
    if (res.status !== 200) return { status: res.status };
    return { status: 200, bytes: new Uint8Array(await res.arrayBuffer()), etag: res.headers.get("ETag") };
  }
  throw new Error(`backup ${id} never finished building`);
}

/** The site ids of every registered statement `fn` issues. */
async function sitesOf(fn: () => Promise<unknown>): Promise<string[]> {
  const sites: string[] = [];
  _observeRegisteredQueriesForTests((s) => sites.push(s));
  try {
    await fn();
  } finally {
    _observeRegisteredQueriesForTests(null);
  }
  return sites;
}

beforeAll(async () => {
  _resetArchiveForTests();
  _setArchiveClockForTests(() => NOW);
  _setArchiveJunctionForTests(null);
  const [mv] = await fixtureDb<{ id: string }[]>`
    INSERT INTO analytics_ledger_methodology_versions (tool_id, version_label, config, config_digest, created_at)
    VALUES ('regime', 'regime-served', '{}', repeat('a', 64), '2001-01-01 01:00:00+00') RETURNING id::text AS id`;
  // Two days before the junction, then the rows past it (2001-01-02 14:00 on).
  for (const [day, at] of [
    ["2001-01-01", "2001-01-01 02:00:00+00"],
    ["2001-01-02", "2001-01-02 02:00:00+00"],
  ] as const) {
    await fixtureDb`
      INSERT INTO source_value_versions (source_key, market_date, value, revision_kind, knowledge_time)
      SELECT 'raw_indicator_history:SRV' || ${day}::text, ${day}::date - 1000 + g, g, 'legacy_baseline', ${at}::timestamptz + g * INTERVAL '1 second'
      FROM generate_series(0, 99) g`;
    await seedRun(mv!.id, day, at, 100);
  }
  planted = await watermarksBefore("2001-01-02 13:00:00+00");
  // Past the junction: 50 000 versions and a vintage of 50 000 members, plus a row in every other table.
  await fixtureDb`
    INSERT INTO source_value_versions (source_key, market_date, value, revision_kind, knowledge_time)
    SELECT 'raw_indicator_history:PAST' || (g % 50), DATE '1800-01-01' + (g / 50), g, 'legacy_baseline',
           TIMESTAMPTZ '2001-01-02 14:00:00+00' + (g / 100) * INTERVAL '1 second'
    FROM generate_series(0, ${PAST - 1}) g`;
  await seedRun(mv!.id, "2001-01-03", "2001-01-02 15:00:00+00", PAST);
  await fixtureDb`
    INSERT INTO analytics_overwrite_events (table_name, operation, natural_key, previous_row, replacement_row, recorded_at)
    VALUES ('raw_indicator_history', 'update', '{"indicator": "SRV", "date": "2000-12-29"}', '{"value": 1}', '{"value": 2}', '2001-01-02 16:00:00+00')`;
  await fixtureDb`ANALYZE`;
}, 180_000);

/** A run published on `day`, its vintage freezing the newest `members` versions, its report and output. */
async function seedRun(mv: string, day: string, at: string, members: number): Promise<void> {
  const [run] = await fixtureDb<{ id: string }[]>`
    INSERT INTO analytics_ledger_runs (run_key, asof, tool_id, source_label, methodology_version_id, build_identity, created_at)
    VALUES (gen_random_uuid()::text, ${day}::date - 1, 'regime', 'live', ${mv}, 'b', ${at}::timestamptz + INTERVAL '1 hour') RETURNING id::text AS id`;
  const [vin] = await fixtureDb<{ id: string }[]>`
    INSERT INTO analytics_data_vintages (run_id, tool_id, knowledge_time_cutoff, market_time_cutoff, methodology_version_id,
      build_identity, manifest, manifest_digest, member_count, created_at)
    VALUES (${run!.id}, 'regime', ${at}, ${day}::date - 1, ${mv}, 'b', '{}', repeat('b', 64), ${members}, ${at}::timestamptz + INTERVAL '2 hours')
    RETURNING id::text AS id`;
  await fixtureDb`
    INSERT INTO analytics_vintage_members (vintage_id, source_value_version_id, source_key)
    SELECT ${vin!.id}, id, source_key FROM (SELECT id, source_key FROM source_value_versions ORDER BY id DESC LIMIT ${members}) v`;
  await fixtureDb`
    INSERT INTO analytics_report_snapshots (run_id, asof, report_bytes, checksum, created_at)
    VALUES (${run!.id}, ${day}::date - 1, convert_to('{"r":1}', 'UTF8'), encode(sha256(convert_to('{"r":1}', 'UTF8')), 'hex'), ${at}::timestamptz + INTERVAL '3 hours')`;
  await fixtureDb`
    INSERT INTO analytics_output_snapshots (run_id, artifact_kind, payload_bytes, checksum, created_at)
    VALUES (${run!.id}, 'regime_snapshots', convert_to('[]', 'UTF8'), encode(sha256(convert_to('[]', 'UTF8')), 'hex'), ${at}::timestamptz + INTERVAL '3 hours')`;
}

/** Each served table's newest id stamped before `at`; the members' newest of the vintages at or below the vintages watermark. */
async function watermarksBefore(at: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const t of ARCHIVE_TABLES) {
    const rows =
      "column" in t.time
        ? await fixtureDb.unsafe(`SELECT coalesce(max(id), 0)::text AS wm FROM ${t.name} WHERE ${t.time.column} < $1::timestamptz`, [at])
        : await fixtureDb.unsafe(`SELECT coalesce(max(id), 0)::text AS wm FROM ${t.name} WHERE ${t.time.lookup.column} <= $1::bigint`, [out[t.time.lookup.table]!]);
    out[t.name] = String(rows[0]!.wm);
  }
  return out;
}

afterAll(() => {
  _setArchiveJunctionForTests(null);
  _setArchiveClockForTests(null);
  _resetArchiveForTests();
});
beforeEach(() => {
  _resetPublicAnalyticsRateLimitForTests();
  _resetPublicAnalyticsCacheForTests();
});

describe("the served backup ids, decided from the id (issue 1689)", () => {
  test("every sealed day from the first answers 200 with recordFor's bytes and ETag, unchanged across a rebuild; the day before the first and the day after the newest are 404", async () => {
    _setArchiveJunctionForTests(null);
    const first = new Map<string, { bytes: Uint8Array; etag: string | null | undefined }>();
    for (const id of SEALED) {
      const r = await backupJson(id);
      expect(r.status, id).toBe(200);
      const built = await recordFor(id);
      expect(Buffer.from(r.bytes!).equals(Buffer.from(built.bytes)), id).toBe(true);
      expect(r.etag, id).toBe(`"${sha256(built.bytes)}"`);
      first.set(id, { bytes: r.bytes!, etag: r.etag });
    }
    for (const id of [BEFORE_FIRST, AFTER_NEWEST, "2001-01-02T120000Z"]) expect((await backupJson(id)).status, id).toBe(404);
    expect(await isServedBackup(BEFORE_FIRST)).toBe(false);
    expect(await isServedBackup(AFTER_NEWEST)).toBe(false);
    // A fresh api: the same bytes and ETags, newest first (one cold build walks the whole chain).
    _resetArchiveForTests();
    _resetPublicAnalyticsCacheForTests();
    for (const id of [...SEALED].reverse()) {
      const r = await backupJson(id);
      expect(Buffer.from(r.bytes!).equals(Buffer.from(first.get(id)!.bytes)), id).toBe(true);
      expect(r.etag, id).toBe(first.get(id)!.etag);
    }
  }, 180_000);

  test("the planted junction is served only when rows follow it", async () => {
    _setArchiveJunctionForTests({ id: JUNCTION, watermarks: planted });
    try {
      const r = await backupJson(JUNCTION);
      expect(r.status).toBe(200);
      const body = JSON.parse(new TextDecoder().decode(r.bytes!));
      for (const t of ARCHIVE_TABLES) expect(body.append_only[t.name].watermark_after, t.name).toBe(planted[t.name]);
      // The next day cut chains from it.
      const next = JSON.parse(new TextDecoder().decode((await backupJson("2001-01-03T000000Z")).bytes!));
      for (const t of ARCHIVE_TABLES) expect(next.append_only[t.name].watermark_before, t.name).toBe(planted[t.name]);
      // No row follows a junction at every table's newest id: not served.
      const newest = await watermarksBefore("9999-01-01 00:00:00+00");
      _setArchiveJunctionForTests({ id: JUNCTION, watermarks: newest });
      _resetPublicAnalyticsCacheForTests();
      expect((await backupJson(JUNCTION)).status).toBe(404);
      expect(await isServedBackup(JUNCTION)).toBe(false);
    } finally {
      _setArchiveJunctionForTests(null);
    }
  }, 180_000);

  test("deciding a day id issues only the first-row probes, never a step; the junction adds only its follow probes", async () => {
    _setArchiveJunctionForTests({ id: JUNCTION, watermarks: planted });
    try {
      _resetArchiveForTests();
      // The store's statements (publicRead's own session settings aside).
      const ofStore = (sites: string[]) => sites.filter((s) => s.startsWith(SITE));
      const day = await sitesOf(async () => expect(await isServedBackup(SEALED[1]!)).toBe(true));
      expect(ofStore(day).length).toBe(ARCHIVE_TABLES.length);
      for (const s of ofStore(day)) expect(s.endsWith(".first"), s).toBe(true);
      // Cached: a second id issues nothing.
      expect(await sitesOf(async () => expect(await isServedBackup(SEALED[0]!)).toBe(true))).toEqual([]);
      const junction = await sitesOf(async () => expect(await isServedBackup(JUNCTION)).toBe(true));
      expect(ofStore(junction).length).toBe(ARCHIVE_TABLES.length);
      for (const s of ofStore(junction)) expect(s.endsWith(".follows"), s).toBe(true);
      // Red control: building a record does issue steps.
      expect((await sitesOf(() => recordFor(SEALED[0]!))).some((s) => s.endsWith(".step"))).toBe(true);
    } finally {
      _setArchiveJunctionForTests(null);
    }
  }, 180_000);

  test("listBackupIds is no longer an export of the store", () => {
    expect("listBackupIds" in store).toBe(false);
    expect(typeof isServedBackup).toBe("function");
  });
});

class Rollback extends Error {}

/** EXPLAIN (ANALYZE, FORMAT JSON) of a registered statement with these values, generic or custom, never committed. */
async function explain(statement: string, params: readonly unknown[], generic: boolean, noSeqScan = false): Promise<ExplainResult> {
  let result: ExplainResult | undefined;
  await fixtureDb
    .begin(async (tx) => {
      await tx.unsafe(`SET LOCAL plan_cache_mode = ${generic ? "force_generic_plan" : "force_custom_plan"}`);
      if (noSeqScan) await tx.unsafe("SET LOCAL enable_seqscan = off");
      if (params.length === 0) {
        const rows = (await tx.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`)) as unknown as { "QUERY PLAN": ExplainResult[] }[];
        result = rows[0]!["QUERY PLAN"][0]!;
      } else {
        const types = params.map((p) => (typeof p === "string" && p.includes("T") ? "timestamptz" : "bigint"));
        await tx.unsafe(`PREPARE served_probe (${types.join(", ")}) AS ${statement}`);
        const literals = params.map((p) => `'${String(p)}'`).join(", ");
        const rows = (await tx.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE served_probe(${literals})`)) as unknown as { "QUERY PLAN": ExplainResult[] }[];
        result = rows[0]!["QUERY PLAN"][0]!;
        await tx.unsafe("DEALLOCATE served_probe"); // a prepared statement outlives the rollback
      }
      throw new Rollback();
    })
    .catch((error) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return result!;
}

const probeOf = (table: string, kind: "follows" | "first"): string => {
  const d = registeredSites().find((x) => x.site === `${SITE}${table}.${kind}`);
  if (!d?.probe) throw new Error(`no registered ${kind} probe for ${table}`);
  return d.probe.statement;
};
/** Rows a plan read of `table`: what each of its scans returned plus what its filter removed. */
const rowsRead = (table: string, result: ExplainResult): number =>
  flatten(result.Plan)
    .filter((n) => n["Relation Name"] === table)
    .reduce((sum, n) => {
      const x = n as PlanNode & { "Actual Rows"?: number; "Rows Removed by Filter"?: number };
      return sum + ((x["Actual Rows"] ?? 0) + (x["Rows Removed by Filter"] ?? 0)) * (n["Actual Loops"] ?? 1);
    }, 0);
// The two tables seeded with 50 000 rows past the junction. The others hold a handful of rows, where the planner
// rightly prefers a Seq Scan; their probes are planned with Seq Scans off, the plan a production-sized table gets.
const WIDE = ["source_value_versions", "analytics_vintage_members"];

describe("the probes are bounded: at most one row read per table (issue 1689)", () => {
  test(`with ${PAST} rows past a planted junction, each table's follow probe and first-row probe reads at most one row`, async () => {
    const [{ past }] = await fixtureDb<{ past: number }[]>`SELECT count(*)::int AS past FROM source_value_versions WHERE id > ${planted.source_value_versions!}::bigint`;
    expect(past).toBeGreaterThanOrEqual(PAST);
    const [{ members }] = await fixtureDb<{ members: number }[]>`SELECT count(*)::int AS members FROM analytics_vintage_members WHERE id > ${planted.analytics_vintage_members!}::bigint`;
    expect(members).toBeGreaterThanOrEqual(PAST);
    for (const t of ARCHIVE_TABLES) {
      // The junction probe's values, as loadRowsFollowJunction passes them.
      const params =
        t.name === "analytics_vintage_members"
          ? [planted[t.name]!, planted.analytics_data_vintages!, "9223372036854775807"]
          : [planted[t.name]!, "9999-12-31T00:00:00Z"];
      for (const generic of [true, false]) {
        const follows = await explain(probeOf(t.name, "follows"), params, generic, !WIDE.includes(t.name));
        expect(rowsRead(t.name, follows), `${t.name} follows generic=${generic}`).toBeLessThanOrEqual(1);
        expect(flatten(follows.Plan).some((n) => n["Relation Name"] === t.name && n["Node Type"] === "Seq Scan"), `${t.name} follows generic=${generic}`).toBe(false);
      }
      const first = await explain(probeOf(t.name, "first"), [], false, !WIDE.includes(t.name));
      expect(rowsRead(t.name, first), `${t.name} first`).toBeLessThanOrEqual(1);
    }
    // Red control: counting the rows past the junction, as the removed listing's step did, reads all of them.
    const count = await explain(`SELECT count(*) FROM source_value_versions WHERE id > $1::bigint`, [planted.source_value_versions!], false);
    expect(rowsRead("source_value_versions", count)).toBeGreaterThanOrEqual(PAST);
  }, 180_000);
});
