// The archive junction's follow probe answers what the full step answers (issue 1785).
//
// loadRowsFollowJunction (src/analytics/store/public-archive-store.ts) asks each
// served table whether its step from the junction's watermark names a
// watermark. It used the full step, which also counts and sums every row after
// the junction; on production's data that passed the 4 s budget and every
// GET /api/public/analytics/archive/backups answered 503 (stage run
// 20261130T223819Z). Each table now carries `follows`, a one-row probe. Here,
// on the same rows, for every watermark and boundary of a grid, the probe
// equals `step(...).wm !== null`:
//   * a table with a row above the watermark stamped before the boundary: true;
//   * none above it, or the first one above it stamped at or after it: false;
//   * a member above the id watermark whose vintage is at or below the previous
//     vintages watermark: false, as the step's own predicate says.
// Red control: a looser probe (any row above the watermark) disagrees with the
// step on these rows, so the comparison can fail.
import { beforeAll, describe, expect, test } from "bun:test";
import { ARCHIVE_TABLES } from "../src/analytics/store/public-archive-store.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";

useCleanDatabase(import.meta.file);

const DAY = ["2001-01-01", "2001-01-02", "2001-01-03"] as const;
const FAR = "9999-12-31T00:00:00Z";
const MAX_BIGINT = "9223372036854775807";
const BOUNDARIES = ["2000-12-31T00:00:00Z", ...DAY.map((d) => `${d}T00:00:00Z`), "2001-01-04T00:00:00Z", FAR];

beforeAll(async () => {
  // One row a day in every served table, stamped at noon (members by their vintage).
  await fixtureDb.unsafe(`
    INSERT INTO analytics_ledger_methodology_versions (tool_id, version_label, config, config_digest, created_at)
    SELECT 'regime', 'v' || d, jsonb_build_object('d', d), md5('v' || d) || md5('w' || d), '${DAY[0]} 12:00:00+00'::timestamptz + make_interval(days => d) FROM generate_series(0, 2) d;
    INSERT INTO source_acquisitions (id, provider, parser_version, cache_identity, knowledge_time)
    SELECT md5('follows-1785-' || d)::uuid, 'fixture', 'test:1', 'follows-1785:' || d, '${DAY[0]} 12:00:00+00'::timestamptz + make_interval(days => d)
      FROM generate_series(0, 2) d;
    INSERT INTO analytics_ledger_runs (run_key, asof, tool_id, source_label, methodology_version_id, build_identity, created_at)
    SELECT gen_random_uuid()::text, '${DAY[0]}'::date + d, 'regime', 'live', (SELECT min(id) FROM analytics_ledger_methodology_versions), 'b',
           '${DAY[0]} 12:00:00+00'::timestamptz + make_interval(days => d)
      FROM generate_series(0, 2) d ORDER BY d;
    INSERT INTO source_value_versions (acquisition_id, source_key, market_date, value, revision_kind, knowledge_time)
    SELECT md5('follows-1785-' || d)::uuid, 'series:k', '1950-01-01'::date + d, d, 'initial', '${DAY[0]} 12:00:00+00'::timestamptz + make_interval(days => d)
      FROM generate_series(0, 2) d ORDER BY d;
    INSERT INTO analytics_data_vintages (run_id, tool_id, knowledge_time_cutoff, market_time_cutoff, methodology_version_id,
      build_identity, manifest, manifest_digest, member_count, created_at)
    SELECT r.id, 'regime', r.created_at, r.asof, r.methodology_version_id, 'b', '{}', repeat('b', 64), 1, r.created_at FROM analytics_ledger_runs r ORDER BY r.id;
    INSERT INTO analytics_vintage_members (vintage_id, source_value_version_id, source_key)
    SELECT v.id, (SELECT min(id) FROM source_value_versions), 'series:k' FROM analytics_data_vintages v ORDER BY v.id;
    INSERT INTO analytics_overwrite_events (table_name, operation, natural_key, previous_row, replacement_row, recorded_at)
    SELECT 'raw_indicator_history', 'update', jsonb_build_object('d', d), '{}', '{}', '${DAY[0]} 12:00:00+00'::timestamptz + make_interval(days => d)
      FROM generate_series(0, 2) d ORDER BY d;
    INSERT INTO analytics_report_snapshots (run_id, asof, report_bytes, checksum, created_at)
    SELECT r.id, r.asof, convert_to('{}', 'UTF8'), encode(sha256(convert_to('{}', 'UTF8')), 'hex'), r.created_at FROM analytics_ledger_runs r ORDER BY r.id;
    INSERT INTO analytics_output_snapshots (run_id, artifact_kind, payload_bytes, checksum, created_at)
    SELECT r.id, 'regime_snapshots', convert_to('[]', 'UTF8'), encode(sha256(convert_to('[]', 'UTF8')), 'hex'), r.created_at FROM analytics_ledger_runs r ORDER BY r.id`);
});

type Tx = Parameters<(typeof ARCHIVE_TABLES)[number]["step"]>[0];
type Probe = (tx: Tx, after: string, boundary: string, vintages: string, prevVintages: string) => Promise<boolean>;

class Rollback extends Error {}

async function readOnly<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  let out: T | undefined;
  await fixtureDb
    .begin(async (tx) => {
      out = await fn(tx as unknown as Tx);
      throw new Rollback();
    })
    .catch((e) => {
      if (!(e instanceof Rollback)) throw e;
    });
  return out as T;
}

/** Every (after, boundary, vintages, prevVintages) of the grid where `probe` and the step disagree, per table. */
async function disagreements(probeOf: (t: (typeof ARCHIVE_TABLES)[number]) => Probe): Promise<{ table: string; cases: number; trues: number; diffs: string[] }[]> {
  return readOnly(async (tx) => {
    const out: { table: string; cases: number; trues: number; diffs: string[] }[] = [];
    const vins = (await fixtureDb.unsafe(`SELECT id::text AS id FROM analytics_data_vintages ORDER BY id`)).map((r) => String(r.id));
    for (const t of ARCHIVE_TABLES) {
      const ids = (await fixtureDb.unsafe(`SELECT id::text AS id FROM ${t.name} ORDER BY id`)).map((r) => String(r.id));
      const afters = ["0", ...ids];
      // [vintages, prevVintages]: the junction's call, every previous vintages watermark, and one bounded pair.
      const vinPairs: [string, string][] =
        t.name === "analytics_vintage_members" ? [[MAX_BIGINT, "0"], ...vins.map((v): [string, string] => [MAX_BIGINT, v]), [vins[1]!, vins[0]!]] : [[MAX_BIGINT, "0"]];
      let cases = 0;
      let trues = 0;
      const diffs: string[] = [];
      for (const a of afters)
        for (const b of BOUNDARIES)
          for (const [vin, prevVin] of vinPairs) {
            const [r] = await t.step(tx, a, b, vin, prevVin);
            const want = (r?.wm ?? null) !== null;
            const got = await probeOf(t)(tx, a, b, vin, prevVin);
            cases++;
            if (want) trues++;
            if (got !== want) diffs.push(`after ${a} boundary ${b} vintages ${vin} prev ${prevVin}: step ${want}, probe ${got}`);
          }
      out.push({ table: t.name, cases, trues, diffs });
    }
    return out;
  });
}

describe("ARCHIVE_TABLES follows (issue 1785)", () => {
  test("for every table and every watermark and boundary of the grid, follows equals the step's wm !== null", async () => {
    const got = await disagreements((t) => async (tx, a, b, vin, prevVin) => (await t.follows(tx, a, b, vin, prevVin))[0]?.follows === true);
    expect(got.map((g) => g.table).sort()).toEqual(ARCHIVE_TABLES.map((t) => t.name).sort());
    for (const g of got) {
      expect(g.diffs, g.table).toEqual([]);
      // Both answers occur for every table, so the grid tests each side.
      expect(g.trues, g.table).toBeGreaterThan(0);
      expect(g.trues, g.table).toBeLessThan(g.cases);
    }
  });

  test("the named cases: rows above the watermark, none above it, and a member of an old vintage", async () => {
    await readOnly(async (tx) => {
      const svv = ARCHIVE_TABLES.find((t) => t.name === "source_value_versions")!;
      const mem = ARCHIVE_TABLES.find((t) => t.name === "analytics_vintage_members")!;
      const [{ lo, hi }] = (await fixtureDb.unsafe(`SELECT min(id)::text AS lo, max(id)::text AS hi FROM source_value_versions`)) as unknown as { lo: string; hi: string }[];
      expect((await svv.follows(tx, lo!, FAR, MAX_BIGINT, "0"))[0]?.follows).toBe(true);
      expect((await svv.follows(tx, hi!, FAR, MAX_BIGINT, "0"))[0]?.follows).toBe(false);
      // The first row above the watermark is stamped at or after the boundary: the step names no watermark.
      expect((await svv.follows(tx, lo!, `${DAY[1]}T00:00:00Z`, MAX_BIGINT, "0"))[0]?.follows).toBe(false);
      const [{ m0, vlast }] = (await fixtureDb.unsafe(`SELECT min(m.id)::text AS m0, max(v.id)::text AS vlast FROM analytics_vintage_members m, analytics_data_vintages v`)) as unknown as {
        m0: string;
        vlast: string;
      }[];
      // Members above the id watermark exist, but every one is in a vintage at or below the previous vintages watermark.
      expect((await mem.follows(tx, m0!, FAR, MAX_BIGINT, vlast!))[0]?.follows).toBe(false);
      expect((await mem.step(tx, m0!, FAR, MAX_BIGINT, vlast!))[0]?.wm ?? null).toBeNull();
      expect((await mem.follows(tx, m0!, FAR, MAX_BIGINT, "0"))[0]?.follows).toBe(true);
    });
  });

  test("red control: a looser probe (any row above the watermark) disagrees with the step", async () => {
    const loose = await disagreements((t) => async (tx, a) => {
      const rows = await (tx as unknown as typeof fixtureDb).unsafe(`SELECT EXISTS (SELECT 1 FROM ${t.name} WHERE id > $1::bigint) AS follows`, [a]);
      return rows[0]?.follows === true;
    });
    expect(loose.find((g) => g.table === "source_value_versions")!.diffs.length).toBeGreaterThan(0);
    expect(loose.find((g) => g.table === "analytics_vintage_members")!.diffs.length).toBeGreaterThan(0);
  });
});
