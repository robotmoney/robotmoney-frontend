// The producer's three bulk analytics routes answer in under 5 s at production
// size, alone and in the tick's concurrent shape (issue 1829).
//
// At the first scheduled analytics run of the v0.12.0 production soak,
// GET /api/analytics/raw-history took 6.9 and 9.3 s, GET committed-inputs 9.5
// and 11.8 s, and POST vintages 11.5 and 21.9 s; three ran past the api's 10 s
// limit, so the client was cut off. The time was handler time, not limiter or
// pool waits. The causes this file pins:
//   * committed-inputs sorted every row it read: its ORDER BY skipped
//     market_instant, so source_value_versions_heads_idx's order did not serve
//     it (an Incremental Sort over ~466k rows here), and it decoded a row per
//     head (323k) on the api's one thread. Now it reads in the index's order
//     and ships one text value per series;
//   * raw-history decoded a row per point (117k) on that thread. Now one text
//     value per indicator;
//   * the api kept only the LAST committed read for the freeze that follows
//     it, so two runs whose reads and freezes interleave sent the first freeze
//     to the database for its 323k regime members while the second ran beside
//     it (5.6 to 6 s per freeze here before the change). Now the last two reads
//     are kept.
//
// The ledger and the floor are loaded to production's size and shape, then
// VACUUMed and ANALYZEd, and the api is booted on them. Every route answers
// exactly what the pre-change statements answer.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { registeredSites } from "../src/db/registry.ts";
import "../src/analytics/store/raw-history-store.ts";
import {
  _forgetCommittedReadForTests,
  beginRun,
  freezeVintage,
  loadFrozenVintage,
  regimeMembersFromCommittedRead,
  regimeStorageKeysFor,
  rememberCommittedRead,
  type CommittedInputs,
} from "../src/analytics/store/run-ledger-store.ts";
import { parseApiLog } from "../../scripts/release/analytics-load-check.ts";
import { flatten, type ExplainResult } from "../../scripts/release/jobs-query-plans.ts";
import { bearerHeaders, bootApi, provisionAnalyticsToken, writeRedControlPreload, type ApiProcess } from "./support/automation-auth.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { vacuumAnalyzeAsOwner } from "./support/vacuum-as-owner.ts";

useCleanDatabase(import.meta.file);

const ASOF = "2026-12-02";
const V5_KEYS = [...regimeStorageKeysFor("v5")];
// Production's v5 read: about 323k heads over the v5 keys; 74 keys in all; a
// revision of each key's last 2,300 dates, so the ledger holds over 550k rows.
const REGIME_DATES = Math.ceil(323_500 / V5_KEYS.length);
const OTHER_KEYS = 74 - V5_KEYS.length;
const OTHER_DATES = 7_350;
const REVISED_DATES = 2_300;
const INDICATORS = 30;
const DAYS = 3_900;
const METHODOLOGY = { toolId: "slow-1829", versionLabel: "v5", config: { issue: 1829 } };
const BUILD = "build-1829";
const COMMITTED_SITE = "src/analytics/store/run-ledger-store:loadCommittedInputs";
const RAW_SITE = "src/analytics/store/raw-history-store:loadRawIndicatorHistory";

// The statements as they stood before issue 1829.
const PRE_RAW = "SELECT indicator, date::text AS date, value FROM raw_indicator_history ORDER BY indicator, date";
const PRE_COMMITTED = `WITH c AS (SELECT clock_timestamp() AS t)
    SELECT to_char(c.t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff,
      h.id, h.source_key, h.market_date, h.value
    FROM c LEFT JOIN LATERAL (
      SELECT DISTINCT ON (v.source_key, v.market_date) v.id, v.source_key, v.market_date::text AS market_date, v.value
      FROM source_value_versions v
      WHERE v.source_key = ANY($1::text[])
        AND v.knowledge_time <= c.t
        AND v.market_date IS NOT NULL AND v.market_date <= $2::date
      ORDER BY v.source_key, v.market_date, v.knowledge_time DESC, v.id DESC
    ) h ON true`;

let api: ApiProcess;
let token: string;
afterAll(() => api?.stop());

beforeAll(async () => {
  await fixtureDb`
    INSERT INTO raw_indicator_history (date, indicator, value, source)
    SELECT DATE '2015-01-01' + d, 'IND_' || k, d * 1.25 + k / 7.0, 'seed'
    FROM generate_series(0, ${DAYS - 1}) d, generate_series(1, ${INDICATORS}) k`;
  await fixtureDb.unsafe(`
    INSERT INTO source_acquisitions (id, provider, parser_version, cache_identity, knowledge_time)
    SELECT md5('acq-1829-' || r)::uuid, 'fixture', 'test:1', 'slow-1829:' || r, '2026-09-21'::timestamptz
      FROM generate_series(0, 1) r`);
  // Written a month of dates at a time across keys, the way acquisitions land:
  // a key's points have consecutive ids, and the heap is not in key order.
  await fixtureDb.unsafe(
    `INSERT INTO source_value_versions (acquisition_id, source_key, market_date, value, revision_kind, knowledge_time)
     SELECT md5('acq-1829-' || r)::uuid, k.key, '${ASOF}'::date - d, k.n * 1000 + d * 0.25 + r * 0.5,
            CASE r WHEN 0 THEN 'initial' ELSE 'revision' END,
            '2026-09-21'::timestamptz + make_interval(secs => d + k.n + r * 600000)
       FROM generate_series(0, ${REGIME_DATES - 1}) d, generate_series(0, 1) r,
            unnest($1::text[]) WITH ORDINALITY AS k(key, n)
      WHERE r = 0 OR d < ${REVISED_DATES}
      ORDER BY r, d / 30, k.n, d`,
    [V5_KEYS] as never[],
  );
  await fixtureDb.unsafe(`
    INSERT INTO source_value_versions (acquisition_id, source_key, market_date, value, revision_kind, knowledge_time)
    SELECT md5('acq-1829-' || r)::uuid, 'other:k' || lpad(k::text, 3, '0'), '${ASOF}'::date - d, k * 7 + d * 0.5 + r,
           CASE r WHEN 0 THEN 'initial' ELSE 'revision' END,
           '2026-09-21'::timestamptz + make_interval(secs => d + k + r * 600000)
      FROM generate_series(0, ${OTHER_DATES - 1}) d, generate_series(0, 1) r, generate_series(1, ${OTHER_KEYS}) k
     WHERE r = 0 OR d < ${REVISED_DATES}
     ORDER BY r, d / 30, k, d`);
  expect(await vacuumAnalyzeAsOwner("raw_indicator_history", "source_value_versions")).toEqual([
    { table: "raw_indicator_history", allVisible: 1 },
    { table: "source_value_versions", allVisible: 1 },
  ]);
  const [counts] = await fixtureDb<{ raw: number; svv: number; keys: number }[]>`
    SELECT (SELECT count(*)::int FROM raw_indicator_history) AS raw,
           (SELECT count(*)::int FROM source_value_versions) AS svv,
           (SELECT count(DISTINCT source_key)::int FROM source_value_versions) AS keys`;
  expect(counts!.raw).toBeGreaterThanOrEqual(117_000);
  expect(counts!.svv).toBeGreaterThanOrEqual(550_000);
  expect(counts!.keys).toBe(74);
  api = await bootApi();
  token = await provisionAnalyticsToken();
}, 900_000);

const get = async (base: string, path: string) => {
  const res = await fetch(`${base}${path}`, { headers: bearerHeaders(token), signal: AbortSignal.timeout(60_000) });
  return { status: res.status, text: await res.text() };
};
const committedRead = (base = api.base) => get(base, `/api/analytics/committed-inputs?asof=${ASOF}&methodology=v5`);

/** Begin a run and POST its vintage with the regime ids of `read`, as the producer does. */
async function postFreeze(read: CommittedInputs) {
  const toolId = `slow-1829-${randomUUID().slice(0, 8)}`;
  const run = await beginRun({ runKey: randomUUID(), asof: ASOF, toolId, sourceLabel: "fixture", methodology: METHODOLOGY, buildIdentity: BUILD });
  const res = await fetch(`${api.base}/api/analytics/vintages`, {
    method: "POST",
    headers: { ...bearerHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({ vintage: {
      runId: run.runId, toolId, knowledgeTimeCutoff: read.knowledgeTimeCutoff, marketTimeCutoff: ASOF,
      methodologyVersionId: run.methodologyVersionId, buildIdentity: BUILD, regimeVersionIds: read.values.map((v) => v.versionId),
    } }),
    signal: AbortSignal.timeout(60_000),
  });
  return { status: res.status, body: (await res.json()) as { vintageId: string; manifest: { manifestDigest: string }; memberCount: number } };
}

async function timed<T>(fn: () => Promise<T>): Promise<[number, T]> {
  const started = performance.now();
  const result = await fn();
  return [performance.now() - started, result];
}

/** Best of three after a warm-up. */
async function bestOfThree(fn: () => Promise<unknown>): Promise<number> {
  await fn();
  let best = Infinity;
  for (let i = 0; i < 3; i++) best = Math.min(best, (await timed(fn))[0]);
  return best;
}

function probeOf(site: string): string {
  const declaration = registeredSites().find((d) => d.site === site);
  if (!declaration?.probe) throw new Error(`no registered probe for ${site}`);
  return declaration.probe.statement;
}

class Rollback extends Error {}

/** EXPLAIN ANALYZE of a committed-inputs statement for the v5 keys, generic or custom, never committed. */
async function explainCommitted(statement: string, generic: boolean): Promise<ExplainResult> {
  let result: ExplainResult | undefined;
  await fixtureDb
    .begin(async (tx) => {
      await tx.unsafe(`SET LOCAL plan_cache_mode = ${generic ? "force_generic_plan" : "force_custom_plan"}`);
      await tx.unsafe(`PREPARE committed_probe (text[], date) AS ${statement}`);
      const rows = (await tx.unsafe(
        `EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE committed_probe('{${V5_KEYS.map((k) => `"${k}"`).join(",")}}', '${ASOF}')`,
      )) as unknown as { "QUERY PLAN": ExplainResult[] }[];
      result = rows[0]!["QUERY PLAN"][0]!;
      await tx.unsafe("DEALLOCATE committed_probe");
      throw new Rollback();
    })
    .catch((error) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return result!;
}

const sorts = (result: ExplainResult): string[] =>
  flatten(result.Plan).filter((n) => /Sort/.test(n["Node Type"])).map((n) => n["Node Type"]);

/** The pre-change committed read's values, as the route answered them. */
async function preChangeCommitted(): Promise<CommittedInputs["values"]> {
  const rows = await fixtureDb.unsafe(PRE_COMMITTED, [V5_KEYS, ASOF] as never[]);
  return rows
    .filter((r) => r.id !== null)
    .map((r) => ({ versionId: String(r.id), sourceKey: String(r.source_key), marketDate: String(r.market_date), value: Number(r.value) }));
}

describe("GET /api/analytics/raw-history (issue 1829)", () => {
  test("the body is the pre-change read's, byte for byte, and it answers in under 2.5 s (best of three)", async () => {
    const before: Record<string, { date: string; value: number }[]> = {};
    for (const r of await fixtureDb.unsafe(PRE_RAW)) (before[String(r.indicator)] ??= []).push({ date: String(r.date), value: Number(r.value) });
    expect(Object.keys(before).length).toBe(INDICATORS);
    const res = await get(api.base, "/api/analytics/raw-history");
    expect(res.status).toBe(200);
    expect(res.text).toBe(JSON.stringify({ history: before }));

    const best = await bestOfThree(async () => expect((await get(api.base, "/api/analytics/raw-history")).status).toBe(200));
    expect(best).toBeLessThan(2_500);
  }, 120_000);

  test("the registered read is the one the call site runs: one row per indicator", async () => {
    expect((await fixtureDb.unsafe(probeOf(RAW_SITE))).length).toBe(INDICATORS);
  });
});

describe("GET /api/analytics/committed-inputs (issue 1829)", () => {
  test("its registered statement's plan has no Sort node, custom or generic", async () => {
    expect(sorts(await explainCommitted(probeOf(COMMITTED_SITE), false))).toEqual([]);
    expect(sorts(await explainCommitted(probeOf(COMMITTED_SITE), true))).toEqual([]);
  });

  test("RED CONTROL: the pre-change statement's plan sorts", async () => {
    expect(sorts(await explainCommitted(PRE_COMMITTED, false)).length).toBeGreaterThan(0);
  });

  test("the same versionIds and value rows as the pre-change statement, and under 2.5 s (best of three)", async () => {
    const res = await committedRead();
    expect(res.status).toBe(200);
    const read = JSON.parse(res.text) as CommittedInputs;
    expect(read.knowledgeTimeCutoff).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    const before = await preChangeCommitted();
    expect(before.length).toBeGreaterThanOrEqual(323_000);
    expect(read.values).toEqual(before);
    // The same object shape, key for key, so the JSON body is the pre-change one but for the cutoff.
    expect(res.text).toBe(JSON.stringify({ knowledgeTimeCutoff: read.knowledgeTimeCutoff, values: before }));

    const best = await bestOfThree(async () => expect((await committedRead()).status).toBe(200));
    expect(best).toBeLessThan(2_500);
  }, 180_000);
});

describe("POST /api/analytics/vintages (issue 1829)", () => {
  test("with ~323k regimeVersionIds: the pre-change freeze's members and digest, under 2.5 s (best of three)", async () => {
    const read = JSON.parse((await committedRead()).text) as CommittedInputs;
    expect(read.values.length).toBeGreaterThanOrEqual(323_000);
    const viaApi = await postFreeze(read);
    expect(viaApi.status).toBe(200);

    // The reference: the same freeze in this process with no kept read, so
    // every member is read from the database by the code before this change.
    _forgetCommittedReadForTests();
    const toolId = `slow-1829-ref-${randomUUID().slice(0, 8)}`;
    const run = await beginRun({ runKey: randomUUID(), asof: ASOF, toolId, sourceLabel: "fixture", methodology: METHODOLOGY, buildIdentity: BUILD });
    const reference = await freezeVintage({
      runId: run.runId, toolId, knowledgeTimeCutoff: read.knowledgeTimeCutoff, marketTimeCutoff: ASOF,
      methodologyVersionId: run.methodologyVersionId, buildIdentity: BUILD, regimeVersionIds: read.values.map((v) => v.versionId),
    });
    expect(viaApi.body.manifest.manifestDigest).toBe(reference.manifest.manifestDigest);
    expect(viaApi.body.memberCount).toBe(reference.memberCount);
    const [a, b] = await Promise.all([loadFrozenVintage(viaApi.body.vintageId), loadFrozenVintage(reference.vintageId)]);
    expect(a!.members.map((m) => m.versionId).sort()).toEqual(b!.members.map((m) => m.versionId).sort());

    const best = await bestOfThree(async () => expect((await postFreeze(read)).status).toBe(200));
    expect(best).toBeLessThan(2_500);
  }, 300_000);

  test("two reads kept: an interleaved read does not push out the read a freeze is about to use", () => {
    const read = (cutoff: string, id: string): CommittedInputs => ({ knowledgeTimeCutoff: cutoff, values: [{ versionId: id, sourceKey: "k1", marketDate: "2026-12-01", value: 1 }] });
    _forgetCommittedReadForTests();
    rememberCommittedRead(read("2026-12-03T00:00:01.000001Z", "1"));
    rememberCommittedRead(read("2026-12-03T00:00:02.000002Z", "2"));
    // RED CONTROL for the pre-change store: there the second read replaced the first, and this was null.
    expect(regimeMembersFromCommittedRead(["1"], "2026-12-03T00:00:01.000001Z", "2026-12-02", ["k1"])).not.toBeNull();
    expect(regimeMembersFromCommittedRead(["2"], "2026-12-03T00:00:02.000002Z", "2026-12-02", ["k1"])).not.toBeNull();
    // Bounded: a third read drops the oldest.
    rememberCommittedRead(read("2026-12-03T00:00:03.000003Z", "3"));
    expect(regimeMembersFromCommittedRead(["1"], "2026-12-03T00:00:01.000001Z", "2026-12-02", ["k1"])).toBeNull();
    expect(regimeMembersFromCommittedRead(["3"], "2026-12-03T00:00:03.000003Z", "2026-12-02", ["k1"])).not.toBeNull();
    _forgetCommittedReadForTests();
  });
});

describe("the tick's concurrent shape (issue 1829)", () => {
  test("two committed-inputs reads and two vintage freezes at once each answer in under 5 s, and none runs past the limit", async () => {
    // Two runs have read their inputs; both freeze while two more reads come in.
    const first = JSON.parse((await committedRead()).text) as CommittedInputs;
    const second = JSON.parse((await committedRead()).text) as CommittedInputs;
    const results = await Promise.all([
      timed(() => committedRead()),
      timed(() => committedRead()),
      timed(() => postFreeze(first)),
      timed(() => postFreeze(second)),
    ]);
    for (const [ms, r] of results) {
      expect(r.status).toBe(200);
      expect(ms).toBeLessThan(5_000);
    }
    expect(api.stderr()).not.toContain("[api] request ran past");
  }, 300_000);
});

describe("the slow-request line (issue 1829)", () => {
  test("raw-history and committed-inputs carry read_ms and encode_ms, and parseApiLog returns them", async () => {
    // An api whose slow threshold is 0 logs every request's line; the code is otherwise the one under test.
    const preload = writeRedControlPreload("/src/config.ts", "export const API_SLOW_REQUEST_MS = 5_000;", "export const API_SLOW_REQUEST_MS = 0;");
    const logging = await bootApi({ preload });
    try {
      expect((await get(logging.base, "/api/analytics/raw-history")).status).toBe(200);
      expect((await committedRead(logging.base)).status).toBe(200);
      const deadline = Date.now() + 10_000;
      const ours = () => parseApiLog(logging.stderr()).requests.filter((r) => r.path === "/api/analytics/raw-history" || r.path === "/api/analytics/committed-inputs");
      while (ours().length < 2 && Date.now() < deadline) await Bun.sleep(50);
      const requests = ours();
      expect(requests.map((r) => r.path)).toEqual(["/api/analytics/raw-history", "/api/analytics/committed-inputs"]);
      for (const r of requests) {
        expect(Object.keys(r.phases)).toEqual(["read", "encode"]);
        expect(Object.values(r.phases).every((ms) => Number.isInteger(ms) && ms >= 0)).toBe(true);
      }
    } finally {
      logging.stop();
    }
  }, 120_000);
});
