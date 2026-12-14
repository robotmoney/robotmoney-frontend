// The public archive's record build on production-sized members (issue 1877).
//
// The v0.13.0 production cutover (run 20261214T161720Z) logged three failed
// builds of backup 2026-12-14T000000Z, each "canceling statement due to
// statement timeout", about 40 s into the cold rebuild of the chain of day
// steps after the rolling boot. Measured read-only on production's replica
// (2026-12-14), every statement of that build ran under 1 s except the
// analytics_vintage_members chain step of the newest days: 0.85-1.6 s for a
// day's ~400k-590k members, against 0.2 s or less for every other step and
// page. Its plan says why: the step read the day's members three times, once
// for max() through (vintage_id, id) and twice more through the primary key
// for the count and the id sum, and the newest week of members is not
// all-visible on production (an insert-only table of 16M rows is autovacuumed
// once every ~3M inserts), so each of the three reads fetched every row from
// the heap. On the loaded primary that passed the 5 s statement timeout.
// The issue 1690 test never saw it: it VACUUMs its whole seed first.
//
// The fixture here is that shape: 17 vintages a day of 30 000 members each
// (510 000 a day, production's busiest days), the older days vacuumed and the
// newest two days not (autovacuum off on the members, so the visibility map
// stays as production's is). Proved:
//   * the statement: EXPLAIN (ANALYZE) of the pre-1877 members step for the
//     newest day reads the day's members three times, every row from the heap;
//     RED CONTROL: it fails the budget of one read of the day's members. The
//     fixed step reads them once, in the generic plan and in the plan for one
//     day's values, with no Seq Scan;
//   * a cold build of the newest two backups' records runs no statement for
//     5 s or more (pg_stat_statements' max_exec_time);
//   * the records, their files and their SHA-256 values are byte-identical to
//     the ones the pre-1877 step builds on the same rows;
//   * a build that does fail logs the backup, the table and the statement kind
//     (a chain step with its cut, or a page with its cursor) beside the
//     driver's message, and that line is the one the log gate classifies to
//     issue 1877 (scripts/lib/gate/log-classifications.json).
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registeredSites } from "../src/db/registry.ts";
import { _resetArchiveForTests, _setArchiveClockForTests, _setArchiveJunctionForTests, ARCHIVE_TABLES, recordFor, type BuiltRecord } from "../src/analytics/store/public-archive-store.ts";
import { flatten, type ExplainResult, type PlanNode } from "../../scripts/release/jobs-query-plans.ts";
import { classify, inventory, validateRules } from "../../scripts/lib/gate/log-inventory.ts";
import { backupInstantMs, planCuts } from "../../packages/analyst-sdk/src/archive/format1.ts";
import { adminExec } from "./support/cluster.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { vacuumAnalyzeAsOwner } from "./support/vacuum-as-owner.ts";

useCleanDatabase(import.meta.file);

const DAYS = 4;
/** Days from this index on are not vacuumed: their members' pages are not all-visible, as production's newest week. */
const UNVACUUMED_FROM = 2;
const VINTAGES_PER_DAY = 17;
const MEMBERS_PER_VINTAGE = 30_000;
const DAY_MEMBERS = VINTAGES_PER_DAY * MEMBERS_PER_VINTAGE;
const FIRST_DAY = "2003-01-01";
// 02:00 the day after the last row: every day boundary is sealed.
const NOW = Date.parse("2003-01-05T02:00:00Z");
const MEMBERS = "analytics_vintage_members";

// The members step as it was before issue 1877, verbatim (params: after, prevVintages, vintages, after, after).
const PRE_1877_MEM_STEP = `WITH w AS MATERIALIZED (
    SELECT (SELECT max(b.id) FROM (SELECT m.id FROM analytics_vintage_members m
        WHERE m.id > $1::bigint AND m.vintage_id > $2::bigint AND m.vintage_id <= $3::bigint OFFSET 0) b) AS wm,
      (SELECT v.created_at FROM analytics_vintage_members m JOIN analytics_data_vintages v ON v.id = m.vintage_id ORDER BY m.id LIMIT 1) AS first_time
  )
  SELECT w.wm::text AS wm, w.first_time::text AS first_time,
    (SELECT count(*) FROM analytics_vintage_members WHERE id > $4::bigint AND id <= w.wm)::text AS n,
    (SELECT coalesce(sum(id), 0) FROM analytics_vintage_members WHERE id > $5::bigint AND id <= w.wm)::text AS s
  FROM w`;

const dayStart = (day: number) => new Date(Date.parse(`${FIRST_DAY}T00:00:00Z`) + day * 86_400_000).toISOString();
const sealedIds = () => planCuts({ firstDayMs: backupInstantMs("2003-01-02T000000Z"), nowMs: NOW, junction: null, rowsFollowJunction: false }).map((c) => c.id);

const fixedStep = (): string => {
  const declaration = registeredSites().find((d) => d.site === `src/analytics/store/public-archive-store:${MEMBERS}.step`);
  if (!declaration?.probe) throw new Error("no registered members step probe");
  return declaration.probe.statement;
};

/** The members step's params for the day `day` (0-based): after, prevVintages, vintages. */
async function stepParams(day: number): Promise<[string, string, string]> {
  const [r] = await fixtureDb<{ a: string; prev: string; vin: string }[]>`
    SELECT (SELECT coalesce(max(m.id), 0) FROM analytics_vintage_members m JOIN analytics_data_vintages v ON v.id = m.vintage_id
             WHERE v.created_at < ${dayStart(day)}::timestamptz)::text AS a,
           (SELECT coalesce(max(id), 0) FROM analytics_data_vintages WHERE created_at < ${dayStart(day)}::timestamptz)::text AS prev,
           (SELECT coalesce(max(id), 0) FROM analytics_data_vintages WHERE created_at < ${dayStart(day + 1)}::timestamptz)::text AS vin`;
  return [r!.a, r!.prev, r!.vin];
}

class Rollback extends Error {}

/** EXPLAIN (ANALYZE, BUFFERS) of a statement, generic or for these values, never committed. */
async function explain(statement: string, params: readonly string[], generic: boolean): Promise<ExplainResult> {
  let result: ExplainResult | undefined;
  await fixtureDb
    .begin(async (tx) => {
      await tx.unsafe(`SET LOCAL plan_cache_mode = ${generic ? "force_generic_plan" : "force_custom_plan"}`);
      await tx.unsafe(`PREPARE members_step (${params.map(() => "bigint").join(", ")}) AS ${statement}`);
      const rows = (await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE members_step(${params.map((p) => `'${p}'`).join(", ")})`)) as unknown as {
        "QUERY PLAN": ExplainResult[];
      }[];
      result = rows[0]!["QUERY PLAN"][0]!;
      await tx.unsafe("DEALLOCATE members_step");
      throw new Rollback();
    })
    .catch((error) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return result!;
}

type Node = PlanNode & { "Actual Rows"?: number; "Actual Loops"?: number; "Heap Fetches"?: number };
const membersNodes = (r: ExplainResult): Node[] => (flatten(r.Plan) as Node[]).filter((n) => n["Relation Name"] === MEMBERS);
/** Rows the plan read from the members table, over every node and loop. */
const membersRead = (r: ExplainResult): number => membersNodes(r).reduce((n, x) => n + (x["Actual Rows"] ?? 0) * (x["Actual Loops"] ?? 1), 0);
const heapFetches = (r: ExplainResult): number => membersNodes(r).reduce((n, x) => n + (x["Heap Fetches"] ?? 0), 0);
const execMs = (r: ExplainResult): number => (r as ExplainResult & { "Execution Time"?: number })["Execution Time"] ?? 0;
/** One read of the day's members, plus one row per vintage for the watermark and one for the first row's time. */
const BUDGET = DAY_MEMBERS + VINTAGES_PER_DAY + 2;

type Step = (typeof ARCHIVE_TABLES)[number]["step"];
type Page = (typeof ARCHIVE_TABLES)[number]["page"];
const membersTable = () => ARCHIVE_TABLES.find((t) => t.name === MEMBERS)! as { step: Step; page: Page };

/** Run `fn` with the members table's step or page replaced, then put the original back. */
async function withMembers<T>(patch: { step?: Step; page?: Page }, fn: () => Promise<T>): Promise<T> {
  const t = membersTable();
  const original = { step: t.step, page: t.page };
  if (patch.step) t.step = patch.step;
  if (patch.page) t.page = patch.page;
  try {
    return await fn();
  } finally {
    t.step = original.step;
    t.page = original.page;
  }
}
const pre1877Step: Step = (tx, a, _b, vin, prevVin) => tx.unsafe(PRE_1877_MEM_STEP, [a, prevVin, vin, a, a]) as never;

/** The newest two backups' records, from a cold chain (every day step from the first day). */
async function buildNewest(): Promise<Map<string, BuiltRecord>> {
  _resetArchiveForTests();
  const out = new Map<string, BuiltRecord>();
  for (const id of sealedIds().reverse().slice(0, 2)) out.set(id, await recordFor(id));
  return out;
}

beforeAll(async () => {
  _setArchiveClockForTests(() => NOW);
  _setArchiveJunctionForTests(null);
  // Production's members table is autovacuumed once every ~3M inserts; off here, so the newest days stay unvacuumed.
  await fixtureDb.unsafe(`ALTER TABLE analytics_vintage_members SET (autovacuum_enabled = false)`);
  await fixtureDb.unsafe(`
    INSERT INTO analytics_ledger_methodology_versions (tool_id, version_label, config, config_digest, created_at)
    VALUES ('regime', 'v1', '{}', repeat('a', 64), '${FIRST_DAY} 00:30:00+00');
    INSERT INTO source_acquisitions (id, provider, parser_version, cache_identity, knowledge_time)
    VALUES (md5('arch-1877')::uuid, 'fixture', 'test:1', 'arch-1877', '${FIRST_DAY} 00:05:00+00');
    INSERT INTO source_value_versions (acquisition_id, source_key, market_date, value, revision_kind, knowledge_time)
    SELECT md5('arch-1877')::uuid, 'series:k' || (i % 74), '1950-01-01'::date + i / 74, i * 0.5, 'initial',
           '${FIRST_DAY} 00:10:00+00'::timestamptz + make_interval(secs => i * 0.01)
      FROM generate_series(0, ${MEMBERS_PER_VINTAGE - 1}) i ORDER BY i;
    INSERT INTO analytics_ledger_runs (run_key, asof, tool_id, source_label, methodology_version_id, build_identity, created_at)
    SELECT gen_random_uuid()::text, '${FIRST_DAY}'::date + d, 'regime', 'live',
           (SELECT id FROM analytics_ledger_methodology_versions WHERE tool_id = 'regime'), 'b',
           '${FIRST_DAY} 01:00:00+00'::timestamptz + make_interval(days => d, mins => k * 80)
      FROM generate_series(0, ${DAYS - 1}) d, generate_series(0, ${VINTAGES_PER_DAY - 1}) k ORDER BY d, k;
    INSERT INTO analytics_data_vintages (run_id, tool_id, knowledge_time_cutoff, market_time_cutoff, methodology_version_id,
      build_identity, manifest, manifest_digest, member_count, created_at)
    SELECT r.id, 'regime', r.created_at, r.asof, r.methodology_version_id, 'b', '{}', repeat('b', 64), ${MEMBERS_PER_VINTAGE}, r.created_at + interval '5 minutes'
      FROM analytics_ledger_runs r ORDER BY r.id`);
  const membersOfDay = (day: number) =>
    fixtureDb.unsafe(`
      INSERT INTO analytics_vintage_members (vintage_id, source_value_version_id, source_key)
      SELECT v.id, s.lo + j, 'series:k' || (j % 74)
        FROM analytics_data_vintages v, (SELECT min(id) AS lo FROM source_value_versions) s, generate_series(0, ${MEMBERS_PER_VINTAGE - 1}) j
       WHERE v.created_at >= '${dayStart(day)}'::timestamptz AND v.created_at < '${dayStart(day + 1)}'::timestamptz
       ORDER BY v.id, j`);
  for (let d = 0; d < UNVACUUMED_FROM; d++) await membersOfDay(d);
  const visible = await vacuumAnalyzeAsOwner("source_value_versions", "analytics_vintage_members", "analytics_data_vintages", "analytics_ledger_runs");
  expect(visible.filter((v) => v.allVisible !== 1)).toEqual([]);
  for (let d = UNVACUUMED_FROM; d < DAYS; d++) await membersOfDay(d);
  await fixtureDb.unsafe(`ANALYZE analytics_vintage_members`);
  const [c] = await fixtureDb<{ mem: number; visible: number }[]>`
    SELECT (SELECT count(*) FROM analytics_vintage_members)::int AS mem,
           (SELECT relallvisible::float8 / greatest(relpages, 1) FROM pg_class WHERE relname = 'analytics_vintage_members') AS visible`;
  expect(c!.mem).toBe(DAYS * DAY_MEMBERS);
  // The newest days' pages are not all-visible, as on production.
  expect(Number(c!.visible)).toBeLessThan(0.75);
}, 900_000);

afterAll(async () => {
  _setArchiveClockForTests(null);
  _setArchiveJunctionForTests(null);
  _resetArchiveForTests();
});

describe("the members chain step of a full day's record build at production size (issue 1877)", () => {
  test("RED CONTROL: the pre-1877 step reads the newest day's members three times, every row from the heap, past the budget of one read", async () => {
    const [a, prev, vin] = await stepParams(DAYS - 1);
    for (const generic of [true, false]) {
      const r = await explain(PRE_1877_MEM_STEP, [a, prev, vin, a, a], generic);
      console.log(`[1877] pre-1877 members step, ${generic ? "generic" : "custom"} plan: ${membersRead(r)} members read, ${heapFetches(r)} heap fetches, ${execMs(r).toFixed(1)} ms`);
      expect(membersRead(r)).toBeGreaterThanOrEqual(3 * DAY_MEMBERS);
      expect(heapFetches(r)).toBeGreaterThanOrEqual(3 * DAY_MEMBERS);
      expect(membersRead(r)).toBeGreaterThan(BUDGET);
    }
  });

  test("the fixed step reads the newest day's members once, with the same watermark, count and id sum", async () => {
    const [a, prev, vin] = await stepParams(DAYS - 1);
    for (const generic of [true, false]) {
      const r = await explain(fixedStep(), [a, prev, vin, a], generic);
      console.log(`[1877] fixed members step, ${generic ? "generic" : "custom"} plan: ${membersRead(r)} members read, ${heapFetches(r)} heap fetches, ${execMs(r).toFixed(1)} ms`);
      expect(membersNodes(r).some((n) => n["Node Type"] === "Seq Scan")).toBe(false);
      expect(membersRead(r)).toBeLessThanOrEqual(BUDGET);
      expect(membersRead(r)).toBeGreaterThanOrEqual(DAY_MEMBERS);
    }
    for (let day = 0; day < DAYS; day++) {
      const [da, dprev, dvin] = await stepParams(day);
      const before = await fixtureDb.unsafe(PRE_1877_MEM_STEP, [da, dprev, dvin, da, da]);
      const after = await fixtureDb.unsafe(fixedStep(), [da, dprev, dvin, da]);
      expect([...after]).toEqual([...before]);
      expect(Number(after[0]!.n)).toBe(DAY_MEMBERS);
    }
  });

  test("a cold build of the newest two records runs no statement for 5 s or more, and every byte matches the pre-1877 step's build", async () => {
    const [{ db }] = await fixtureDb<{ db: string }[]>`SELECT current_database() AS db`;
    await adminExec("CREATE EXTENSION IF NOT EXISTS pg_stat_statements", db);
    await adminExec("SELECT pg_stat_statements_reset()", db);
    const fixed = await buildNewest();
    const [slowest] = await adminExec(
      `SELECT max(max_exec_time)::float8 AS ms, count(*)::int AS statements FROM pg_stat_statements
        WHERE dbid = (SELECT oid FROM pg_database WHERE datname = '${db}') AND query LIKE '%analytics_%'`,
      db,
    );
    console.log(`[1877] cold build of ${[...fixed.keys()].join(", ")}: ${slowest!.statements} statements, the slowest ${Number(slowest!.ms).toFixed(1)} ms`);
    expect(Number(slowest!.statements)).toBeGreaterThan(0);
    expect(Number(slowest!.ms)).toBeLessThan(5_000);
    const newest = [...fixed.values()][0]!.record.append_only[MEMBERS]!;
    expect(newest.rows_added).toBe(DAY_MEMBERS);
    expect(newest.files.length).toBeGreaterThan(0);

    const pre = await withMembers({ step: pre1877Step }, buildNewest);
    expect([...pre.keys()]).toEqual([...fixed.keys()]);
    for (const [id, built] of fixed) {
      expect(built.sha256).toBe(pre.get(id)!.sha256);
      expect(Buffer.from(built.bytes).equals(Buffer.from(pre.get(id)!.bytes))).toBe(true);
      expect(built.record.append_only[MEMBERS]!.files).toEqual(pre.get(id)!.record.append_only[MEMBERS]!.files);
    }
  }, 600_000);
});

describe("a failed record build names the backup, the table and the statement kind (issue 1877)", () => {
  const rules = validateRules(JSON.parse(readFileSync(join(import.meta.dir, "../../scripts/lib/gate/log-classifications.json"), "utf8")));
  const gateRuleOf = (line: string) => classify(inventory("rm_prod_stack-api-1", [{ ts: null, text: line }]), rules)[0]?.rule?.id ?? null;
  // A statement that runs past the public read's 5 s statement timeout: Postgres cancels it (57014).
  const slow = ((tx: Parameters<Step>[0]) => tx.unsafe("SELECT pg_sleep(6)")) as never;

  async function failedLine(id: string): Promise<string> {
    const errors: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(args.map(String).join(" ")));
    try {
      await expect(recordFor(id)).rejects.toThrow("canceling statement due to statement timeout");
      await Bun.sleep(10);
    } finally {
      spy.mockRestore();
    }
    const line = errors.find((e) => e.startsWith(`[public-archive] backup ${id}:`));
    expect(line).toBeDefined();
    return line!;
  }

  test("a chain step that times out: the backup, the table, the step and its cut", async () => {
    _resetArchiveForTests();
    const [newest] = sealedIds().reverse();
    const line = await withMembers({ step: slow }, () => failedLine(newest!));
    expect(line).toBe(
      `[public-archive] backup ${newest}: the record build failed: ${MEMBERS} chain step at 2003-01-02T000000Z: canceling statement due to statement timeout`,
    );
    expect(gateRuleOf(line)).toBe("known-public-archive-record-build-statement-timeout");
  }, 60_000);

  test("a page that times out: the backup, the table, the page and its cursor", async () => {
    _resetArchiveForTests();
    const [newest, previous] = sealedIds().reverse();
    // The chain through the newest backup is built and kept; the previous backup's record then reads only pages.
    await recordFor(newest!);
    const [after] = await stepParams(DAYS - 2);
    const line = await withMembers({ page: slow }, () => failedLine(previous!));
    expect(line).toBe(`[public-archive] backup ${previous}: the record build failed: ${MEMBERS} page after id ${after}: canceling statement due to statement timeout`);
    expect(gateRuleOf(line)).toBe("known-public-archive-record-build-statement-timeout");
  }, 120_000);
});
