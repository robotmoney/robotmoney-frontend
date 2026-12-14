// Issue #977 SQL writer: the immutable analytics run/vintage ledger. Only the
// API process imports this (same rule as source-ledger-store.ts) — the
// updater/producer goes through analytics/api-client.ts's HTTP boundary.
import { sql, jsonValue, type DbHandle } from "../../db/client.ts";
import { on, onStatement, registerQuery, registerStatement } from "../../db/registry.ts";
import { notePhase } from "../../lib/request-waits.ts";
import {
  assembleVintageManifest,
  vintageSeriesFingerprints,
  configDigest,
  type FrozenSourceValue,
  type MethodologyIdentity,
  type RunLifecycleEvent,
  type VintageManifest,
} from "../run-ledger.ts";
import { SERIES_MAPPING, readKeysOf, seriesMappingFor, type SeriesMapping } from "../extras.ts";
import { isRegimeVersion } from "../analyze/regime-versions.ts";

/** The only entry module that reaches this store: the analytics ingestion route. */
const ANALYTICS_ROUTE = "src/api/routes/analytics";

const findRun = registerQuery({
  role: "rm_app",
  object: "analytics_ledger_runs",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:beginRun.findRun",
  purpose: "Resolve a retried begin-run submission to the run header already persisted for its run_key (issue #977 AC8).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: "SELECT id, methodology_version_id FROM analytics_ledger_runs WHERE run_key = $1",
    params: ["probe"],
  },
});

const findMethodology = registerQuery({
  role: "rm_app",
  object: "analytics_ledger_methodology_versions",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:beginRun.findMethodology",
  purpose: "Find the methodology version a run names by its tool and config digest, so an identical one is reused.",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: `SELECT id FROM analytics_ledger_methodology_versions
        WHERE tool_id = $1 AND config_digest = $2`,
    params: ["probe", "probe"],
  },
});

const insertMethodology = registerQuery({
  role: "rm_app",
  object: "analytics_ledger_methodology_versions",
  // SELECT as well: RETURNING reads the columns of the row it wrote.
  privileges: ["INSERT", "SELECT"],
  site: "src/analytics/store/run-ledger-store:beginRun.insertMethodology",
  purpose: "Record a methodology version the ledger has not seen, immutable from then on (issue #977 AC1).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: `INSERT INTO analytics_ledger_methodology_versions (tool_id, version_label, config, config_digest)
          SELECT $1, $2, $3::jsonb, $4 WHERE false
          RETURNING id`,
    params: ["probe", "probe", "{}", "probe"],
  },
});

const insertRun = registerQuery({
  role: "rm_app",
  object: "analytics_ledger_runs",
  privileges: ["INSERT", "SELECT"],
  site: "src/analytics/store/run-ledger-store:beginRun.insertRun",
  purpose: "Write the immutable run header before any acquisition (issue #977 AC1).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: `INSERT INTO analytics_ledger_runs (run_key, asof, tool_id, source_label, methodology_version_id, build_identity, job_id)
        SELECT $1, $2::date, $3, $4, $5::bigint, $6, $7 WHERE false
        RETURNING id`,
    params: ["probe", "2000-01-01", "probe", "probe", 1, "probe", null],
  },
});

const readRunAsof = registerQuery({
  role: "rm_app",
  object: "analytics_ledger_runs",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:loadRunAsof",
  purpose: "Read a run header's recorded asof, the cross-check a terminal run package submission makes (issue #978 FIX3).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: "SELECT asof::text AS asof FROM analytics_ledger_runs WHERE id = $1::bigint",
    params: [1],
  },
});

const RUN_METHODOLOGY_PROBE = {
  statement: `SELECT m.version_label FROM analytics_ledger_runs r
      JOIN analytics_ledger_methodology_versions m ON m.id = r.methodology_version_id WHERE r.id = $1::bigint`,
  params: [1],
};

const readRunMethodology = registerQuery({
  role: "rm_app",
  object: "analytics_ledger_runs",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:loadRunMethodologyLabel",
  purpose: "Read a run's methodology version, which decides the artifact kind its regime rows are frozen under (issue 1753).",
  callers: [ANALYTICS_ROUTE],
  probe: RUN_METHODOLOGY_PROBE,
});

const readRunMethodologyLabel = registerQuery({
  role: "rm_app",
  object: "analytics_ledger_methodology_versions",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:loadRunMethodologyLabel.label",
  purpose: "Read the version label of a run's methodology version (issue 1753).",
  callers: [ANALYTICS_ROUTE],
  probe: RUN_METHODOLOGY_PROBE,
});

const readMethodologyLabel = registerQuery({
  role: "rm_app",
  object: "analytics_ledger_methodology_versions",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:freezeVintage.methodologyLabel",
  purpose: "Read the version label of the methodology a vintage is frozen under, which decides the storage keys its regime members may carry (issue 1753).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: "SELECT version_label FROM analytics_ledger_methodology_versions WHERE id = $1::bigint",
    params: [1],
  },
});

const runEventsLock = registerStatement({
  role: "rm_app",
  shape: "runEventsLock",
  site: "src/analytics/store/run-ledger-store:appendRunEvent.lock",
  purpose: "Serialize appends for one run so two of them never take the same sequence number.",
  callers: [ANALYTICS_ROUTE],
});

const nextRunEventSequence = registerQuery({
  role: "rm_app",
  object: "analytics_ledger_run_events",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:appendRunEvent.nextSequence",
  purpose: "Read the next sequence number for a run's lifecycle events.",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: `SELECT COALESCE(MAX(sequence), 0) + 1 AS next
      FROM analytics_ledger_run_events WHERE run_id = $1::bigint`,
    params: [1],
  },
});

const insertRunEvent = registerQuery({
  role: "rm_app",
  object: "analytics_ledger_run_events",
  privileges: ["INSERT"],
  site: "src/analytics/store/run-ledger-store:appendRunEvent.insert",
  purpose: "Append one lifecycle event to a run, never updating the header (issue #977 AC5).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: `INSERT INTO analytics_ledger_run_events (run_id, sequence, event_type, detail)
      SELECT $1::bigint, $2, $3, $4 WHERE false`,
    params: [1, 1, "probe", null],
  },
});

const selectCurrentSourceValues = registerQuery({
  role: "rm_app",
  object: "source_value_versions",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:loadCurrentSourceValues",
  purpose: "Read the newest revision per source coordinate with no cutoff: what the ledger knows right now (issue #977 AC3).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: `SELECT DISTINCT ON (source_key, market_date, market_instant)
      id, source_key, market_date::text AS market_date, market_instant::text AS market_instant, value
    FROM source_value_versions
    ORDER BY source_key, market_date, market_instant, knowledge_time DESC, id DESC`,
  },
});

const selectHistoricalSourceValues = registerQuery({
  role: "rm_app",
  object: "source_value_versions",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:loadHistoricalSourceValues",
  purpose: "Read the newest revision per source coordinate known at a knowledge-time cutoff, the boundary a vintage freezes (issue #977 AC2).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: `SELECT source_key, string_agg(
      id::text || E'\t' || coalesce(market_date::text, '') || E'\t' || coalesce(market_instant::text, '') || E'\t' || value::text,
      E'\n' ORDER BY market_date, market_instant) AS points
    FROM (
      SELECT DISTINCT ON (source_key, market_date, market_instant)
        id, source_key, market_date, market_instant, value
      FROM source_value_versions
      WHERE knowledge_time <= $1::timestamptz
        AND source_key <> ALL($3::text[])
      ORDER BY source_key, market_date, market_instant, knowledge_time DESC, id DESC
      OFFSET 0
    ) heads
    WHERE (market_date IS NULL OR market_date <= $2::date)
      AND (market_instant IS NULL OR (market_instant AT TIME ZONE 'UTC')::date <= $2::date)
    GROUP BY source_key`,
    params: ["2000-01-01T00:00:00Z", "2000-01-01", "{}"],
  },
});

const historicalCustomPlan = registerStatement({
  role: "rm_app",
  shape: "customPlanSession",
  site: "src/analytics/store/run-ledger-store:loadHistoricalSourceValues.customPlan",
  purpose: "Plan the freeze's ledger head read for its own cutoffs, not the prepared statement's generic plan (issue 1690).",
  callers: [ANALYTICS_ROUTE],
});

const selectCommittedInputs = registerQuery({
  role: "rm_app",
  object: "source_value_versions",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:loadCommittedInputs",
  purpose: "Read the database clock and, at it, the ledger heads of the regime's storage keys: the values a run computes from and its vintage pins (AN-16).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: `WITH c AS (SELECT clock_timestamp() AS t)
    SELECT to_char(c.t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff,
      h.source_key, h.points
    FROM c LEFT JOIN LATERAL (
      SELECT heads.source_key, string_agg(
          heads.id::text || E'\t' || heads.market_date::text || E'\t' || heads.value::text,
          E'\n' ORDER BY heads.market_date) AS points
      FROM (
        SELECT DISTINCT ON (v.source_key, v.market_date) v.id, v.source_key, v.market_date, v.value
        FROM source_value_versions v
        WHERE v.source_key = ANY($1::text[])
          AND v.knowledge_time <= c.t
          AND v.market_date IS NOT NULL AND v.market_date <= $2::date
        ORDER BY v.source_key, v.market_date, v.market_instant, v.knowledge_time DESC, v.id DESC
      ) heads
      GROUP BY heads.source_key
      ORDER BY heads.source_key
    ) h ON true`,
    params: ["{}", "2000-01-01"],
  },
});

// Issue 1733: a run for a past as-of day reads, per dated coordinate, the
// version known by the end of that UTC day; a coordinate with no version known
// by then (history seeded or backfilled later) reads its first-known version,
// the closest the ledger holds to the value first published.
const selectCommittedInputsKnownAt = registerQuery({
  role: "rm_app",
  object: "source_value_versions",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:loadCommittedInputs.knownAt",
  purpose: "Read the ledger versions of the regime's storage keys known by the end of a past as-of day, so a replay never sees a later revision (issue 1733).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: `WITH c AS (SELECT clock_timestamp() AS t, (($3::date + 1)::timestamp AT TIME ZONE 'UTC') AS day_end)
    SELECT to_char(c.t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff,
      h.id, h.source_key, h.market_date, h.value
    FROM c LEFT JOIN LATERAL (
      SELECT DISTINCT ON (v.source_key, v.market_date) v.id, v.source_key, v.market_date::text AS market_date, v.value
      FROM source_value_versions v
      WHERE v.source_key = ANY($1::text[])
        AND v.knowledge_time <= c.t
        AND v.market_date IS NOT NULL AND v.market_date <= $2::date
      ORDER BY v.source_key, v.market_date,
        (v.knowledge_time < c.day_end) DESC,
        CASE WHEN v.knowledge_time < c.day_end THEN v.knowledge_time END DESC NULLS LAST,
        v.knowledge_time ASC, v.id DESC
    ) h ON true`,
    params: ["{}", "2000-01-01", "2000-01-01"],
  },
});

const selectRegimeMembers = registerQuery({
  role: "rm_app",
  object: "source_value_versions",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:freezeVintage.regimeMembers",
  purpose: "Read the exact ledger versions a regime run computed from, to validate and freeze them as the vintage's regime-key members (issue 1534).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: `SELECT id, source_key, market_date::text AS market_date, market_instant::text AS market_instant, value,
      knowledge_time <= $1::text::timestamptz AS known
    FROM source_value_versions WHERE id = ANY($2::bigint[])`,
    params: ["2000-01-01T00:00:00Z", "{}"],
  },
});

const insertVintage = registerQuery({
  role: "rm_app",
  object: "analytics_data_vintages",
  privileges: ["INSERT", "SELECT"],
  site: "src/analytics/store/run-ledger-store:freezeVintage.insertVintage",
  purpose: "Persist one frozen data vintage with its manifest, unique on (run, tool) (issue #977 AC8).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: `INSERT INTO analytics_data_vintages
          (run_id, tool_id, knowledge_time_cutoff, market_time_cutoff, methodology_version_id,
           build_identity, manifest, manifest_digest, member_count)
        SELECT $1::bigint, $2, $3::timestamptz, $4::date, $5::bigint, $6, $7::jsonb, $8, $9 WHERE false
        RETURNING id`,
    params: [1, "probe", "2000-01-01T00:00:00Z", "2000-01-01", 1, "probe", "{}", "probe", 0],
  },
});

const insertVintageMembers = registerQuery({
  role: "rm_app",
  object: "analytics_vintage_members",
  privileges: ["INSERT"],
  site: "src/analytics/store/run-ledger-store:freezeVintage.insertMembers",
  purpose: "Persist a vintage's membership as runs of consecutive version ids, one unnest statement, in the transaction that froze it (issues #1035, 1785).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    // The call site's statement itself; empty arrays insert no row, so no parent row is needed.
    statement: `INSERT INTO analytics_vintage_members (vintage_id, source_value_version_id, last_source_value_version_id, source_key)
          SELECT $1::bigint, u.f, u.l, u.k FROM unnest($2::bigint[], $3::bigint[], $4::text[]) AS u(f, l, k)`,
    params: [1, "{}", "{}", "{}"],
  },
});

const selectVintage = registerQuery({
  role: "rm_app",
  object: "analytics_data_vintages",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:loadFrozenVintage.vintage",
  purpose: "Reload a frozen vintage header and manifest for offline replay (issue #977 AC7).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: `SELECT id, run_id, tool_id, knowledge_time_cutoff::text AS knowledge_time_cutoff,
           market_time_cutoff::text AS market_time_cutoff, methodology_version_id, build_identity,
           manifest, manifest_digest, member_count
    FROM analytics_data_vintages WHERE id = $1::bigint`,
    params: [1],
  },
});

const MEMBERS_PROBE = {
  statement: `SELECT svv.id, svv.source_key, svv.market_date::text AS market_date,
           svv.market_instant::text AS market_instant, svv.value, vm.source_key AS run_key
    FROM analytics_vintage_members vm
    CROSS JOIN LATERAL generate_series(
      vm.source_value_version_id,
      COALESCE(vm.last_source_value_version_id, vm.source_value_version_id)) AS g(id)
    CROSS JOIN LATERAL (
      SELECT v.id, v.source_key, v.market_date, v.market_instant, v.value
      FROM source_value_versions v WHERE v.id = g.id LIMIT 1
    ) svv
    WHERE vm.vintage_id = $1::bigint`,
  params: [1],
} as const;

const selectVintageMembers = registerQuery({
  role: "rm_app",
  object: "analytics_vintage_members",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:resolveVintageMembers.runs",
  purpose: "Reload a vintage's stored runs of version ids, expanded to the source value versions they name (issue #1035).",
  callers: [ANALYTICS_ROUTE],
  probe: MEMBERS_PROBE,
});

const selectVintageMemberValues = registerQuery({
  role: "rm_app",
  object: "source_value_versions",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:resolveVintageMembers.values",
  purpose: "Read the source value versions a vintage's members name.",
  callers: [ANALYTICS_ROUTE],
  probe: MEMBERS_PROBE,
});

const selectVintageByRunAndTool = registerQuery({
  role: "rm_app",
  object: "analytics_data_vintages",
  privileges: ["SELECT"],
  site: "src/analytics/store/run-ledger-store:findVintageByRunAndTool",
  purpose: "Resolve an idempotent freeze retry, or a conflict, against the natural key (run_id, tool_id) (issue #977 AC8).",
  callers: [ANALYTICS_ROUTE],
  probe: {
    statement: `SELECT id, manifest_digest FROM analytics_data_vintages
    WHERE run_id = $1::bigint AND tool_id = $2`,
    params: [1, "probe"],
  },
});

export interface BeginRunInput {
  runKey: string;
  asof: string;
  toolId: string;
  sourceLabel: string;
  methodology: MethodologyIdentity;
  buildIdentity: string;
  jobId?: number | string | null;
}

export interface BeginRunResult {
  runId: string;
  methodologyVersionId: string;
  replayed: boolean;
}

// The immutable run HEADER — written once, before any acquisition (issue #977
// AC1). One transaction: the methodology-version lookup/insert and the run
// row are inseparable (a run always names a real methodology version).
// `runKey` is the idempotency key (AC8): a retried begin-run submission with
// the same key returns the already-persisted header (`replayed: true`)
// instead of creating a second one.
export async function beginRun(input: BeginRunInput): Promise<BeginRunResult> {
  const [existingRun] = await on(sql, findRun)<{ id: string | number; methodology_version_id: string | number }>`SELECT id, methodology_version_id FROM analytics_ledger_runs WHERE run_key = ${input.runKey}`;
  if (existingRun) {
    return { runId: String(existingRun.id), methodologyVersionId: String(existingRun.methodology_version_id), replayed: true };
  }
  try {
    return await sql.begin(async (tx) => {
      const digest = configDigest(input.methodology.config);
      const [existingMethodology] = await on(tx, findMethodology)<{ id: string | number }>`
        SELECT id FROM analytics_ledger_methodology_versions
        WHERE tool_id = ${input.methodology.toolId} AND config_digest = ${digest}`;
      let methodologyVersionId: string;
      if (existingMethodology) {
        methodologyVersionId = String(existingMethodology.id);
      } else {
        const [row] = await on(tx, insertMethodology)<{ id: string | number }>`
          INSERT INTO analytics_ledger_methodology_versions (tool_id, version_label, config, config_digest)
          VALUES (${input.methodology.toolId}, ${input.methodology.versionLabel},
                  ${tx.json(jsonValue(input.methodology.config))}, ${digest})
          RETURNING id`;
        methodologyVersionId = String(row!.id);
      }
      const [run] = await on(tx, insertRun)<{ id: string | number }>`
        INSERT INTO analytics_ledger_runs (run_key, asof, tool_id, source_label, methodology_version_id, build_identity, job_id)
        VALUES (${input.runKey}, ${input.asof}::date, ${input.toolId}, ${input.sourceLabel},
                ${methodologyVersionId}::bigint, ${input.buildIdentity}, ${input.jobId ?? null})
        RETURNING id`;
      return { runId: String(run!.id), methodologyVersionId, replayed: false };
    });
  } catch (err) {
    // A genuine race (two concurrent begin-run submissions for the same
    // run_key) trips the UNIQUE(run_key) constraint (23505) — resolve it the
    // same way a sequential retry would (AC8's idempotent replay), rather
    // than surfacing a raw SQL error, mirroring freezeVintage below.
    const code = (err as { code?: string } | null)?.code;
    if (code === "23505") return beginRun(input);
    throw err;
  }
}

// The run header's own recorded `asof` (issue #978 FIX3): the cross-check a
// terminal run package submission uses to catch a caller binding a report
// snapshot to the wrong market date. Returns null only if runId names no
// real run — submitTerminalRunPackage's own FK insert is what actually
// refuses that case.
export async function loadRunAsof(runId: string, db: DbHandle = sql): Promise<string | null> {
  const [row] = await on(db, readRunAsof)<{ asof: string }>`SELECT asof::text AS asof FROM analytics_ledger_runs WHERE id = ${runId}::bigint`;
  return row ? (row.asof as string) : null;
}

// The methodology version label a run was begun under (issue 1753), or null
// when runId names no run. The terminal package uses it to pick the artifact
// kind of the run's regime rows.
export async function loadRunMethodologyLabel(runId: string, db: DbHandle = sql): Promise<string | null> {
  const [row] = await on(db, readRunMethodology, readRunMethodologyLabel)<{ version_label: string }>`SELECT m.version_label FROM analytics_ledger_runs r
      JOIN analytics_ledger_methodology_versions m ON m.id = r.methodology_version_id WHERE r.id = ${runId}::bigint`;
  return row ? row.version_label : null;
}

// Append-only, ordered lifecycle events (issue #977 AC5). Never updates the
// header — there is no status/finished_at/warning/error column on it to
// update. Serialized per run_id via an advisory xact lock so two concurrent
// appends for the SAME run can never race onto the same sequence number.
export async function appendRunEvent(
  runId: string,
  eventType: RunLifecycleEvent,
  detail: string | null,
): Promise<void> {
  await sql.begin(async (tx) => {
    await onStatement(tx, runEventsLock)`SELECT pg_advisory_xact_lock(hashtextextended('analytics_ledger_run_events:' || ${runId}, 0))`;
    const [{ next }] = await on(tx, nextRunEventSequence)<{ next: number }>`
      SELECT COALESCE(MAX(sequence), 0) + 1 AS next
      FROM analytics_ledger_run_events WHERE run_id = ${runId}::bigint`;
    await on(tx, insertRunEvent)`
      INSERT INTO analytics_ledger_run_events (run_id, sequence, event_type, detail)
      VALUES (${runId}::bigint, ${next}, ${eventType}, ${detail})`;
  });
}

interface SourceValueRow {
  id: string | number;
  source_key: string;
  market_date: string | null;
  market_instant: string | null;
  value: number | string;
}

function toFrozen(row: SourceValueRow): FrozenSourceValue {
  return {
    versionId: String(row.id),
    sourceKey: row.source_key,
    marketDate: row.market_date,
    marketInstant: row.market_instant,
    value: Number(row.value),
  };
}

// Typed selection #1 (issue #977 AC3): the CURRENT known state — the newest
// revision per (source_key, market coordinate), with NO knowledge-time or
// market-time cutoff. Never used to freeze a vintage; it answers "what do we
// know right now".
export async function loadCurrentSourceValues(db: DbHandle = sql): Promise<FrozenSourceValue[]> {
  const rows = (await on(db, selectCurrentSourceValues)`
    SELECT DISTINCT ON (source_key, market_date, market_instant)
      id, source_key, market_date::text AS market_date, market_instant::text AS market_instant, value
    FROM source_value_versions
    ORDER BY source_key, market_date, market_instant, knowledge_time DESC, id DESC
  `) as unknown as SourceValueRow[];
  return rows.map(toFrozen);
}

// Typed selection #2 (issue #977 AC2/AC3): the HISTORICAL, cutoff-bound
// state — the newest revision per (source_key, market coordinate) that was
// already known at `knowledgeTimeCutoff` (an ISO timestamp) AND whose market
// coordinate falls on or before `marketTimeCutoff` (a YYYY-MM-DD date). A
// revision recorded strictly after the knowledge-time cutoff, or dated
// strictly after the market-time cutoff, is excluded — this is the operation
// freezeVintage below uses, and it is intentionally a SEPARATE function from
// loadCurrentSourceValues rather than an optional-cutoff overload of it, so
// the two can never be confused at a call site.
// Issue 1514 (v0.7.1): a freeze reads ~270k ledger heads on the request path. One row per head
// cost 2.3 s of client row decoding on the stage run. This ships one tab-separated text value per
// series instead, and decodes in 0.15 s. The text is the columns' own output (id, market_date and
// market_instant as ::text, value as float8 text, which round-trips exactly), so the members are
// the ones the row-per-head form returned. A caller that supplies its own members for some keys
// (the regime run, issue 1534) passes them in `excludeSourceKeys` and skips reading them.
// Issue 1690: the read is index-only on source_value_versions_heads_idx (migration 0134, the
// lookup key with value INCLUDEd), in the index's order, so nothing is sorted. The market-time
// cutoff is applied to the heads, outside the OFFSET 0 fence: it tests only the DISTINCT ON key
// (market_date, market_instant), so it keeps or drops a whole coordinate either way, and the heads
// are the same. Inside the subquery it let the generic plan (postgres.js prepares the statement;
// after five runs Postgres keeps one plan for every cutoff) estimate a third of the table, pick a
// bitmap scan of both indexes and sort 560k rows on disk: 3.9 s on the production copy, against
// 0.9 s this way. The fence keeps Postgres from pushing the cutoff back in. Even so, the generic
// plan guesses a third of the table for `knowledge_time <= $1`, and on some tables that makes a
// sequential scan and a sort look cheaper. So the read runs under force_custom_plan: planned for
// the real cutoff, which keeps nearly every row, the ordered index-only scan always wins.
export async function loadHistoricalSourceValues(
  knowledgeTimeCutoff: string,
  marketTimeCutoff: string,
  db: DbHandle = sql,
  excludeSourceKeys: readonly string[] = [],
): Promise<FrozenSourceValue[]> {
  const read = async (tx: DbHandle) => {
    await onStatement(tx, historicalCustomPlan)`SELECT set_config('plan_cache_mode', 'force_custom_plan', true)`;
    return on(tx, selectHistoricalSourceValues)`
    SELECT source_key, string_agg(
      id::text || E'\t' || coalesce(market_date::text, '') || E'\t' || coalesce(market_instant::text, '') || E'\t' || value::text,
      E'\n' ORDER BY market_date, market_instant) AS points
    FROM (
      SELECT DISTINCT ON (source_key, market_date, market_instant)
        id, source_key, market_date, market_instant, value
      FROM source_value_versions
      WHERE knowledge_time <= ${knowledgeTimeCutoff}::timestamptz
        AND source_key <> ALL(${[...excludeSourceKeys]}::text[])
      ORDER BY source_key, market_date, market_instant, knowledge_time DESC, id DESC
      OFFSET 0
    ) heads
    WHERE (market_date IS NULL OR market_date <= ${marketTimeCutoff}::date)
      AND (market_instant IS NULL OR (market_instant AT TIME ZONE 'UTC')::date <= ${marketTimeCutoff}::date)
    GROUP BY source_key
  `;
  };
  // On a pool, its own transaction, so the plan setting ends with it; in the
  // caller's transaction, the setting lasts to that transaction's end.
  const rows = ("begin" in db ? await db.begin(read) : await read(db)) as unknown as { source_key: string; points: string }[];
  const out: FrozenSourceValue[] = [];
  for (const row of rows) {
    for (const line of row.points.split("\n")) {
      const [id, marketDate, marketInstant, value] = line.split("\t");
      out.push({
        versionId: id!,
        sourceKey: row.source_key,
        marketDate: marketDate || null,
        marketInstant: marketInstant || null,
        value: Number(value),
      });
    }
  }
  return out;
}

// AN-16 (owner decision): a regime run computes from exactly the values its
// vintage pins. This reads the database clock once and, in the same
// statement, the ledger head of every dated coordinate under `sourceKeys`
// known at that instant and dated on or before `marketTimeCutoff`. The run
// computes from these values and passes the returned cutoff and versionIds to
// freezeVintage, which freezes exactly those versions as its regime-key
// members (issue 1534). It never re-selects them by the cutoff:
// knowledge_time is the INSERT clock, so a row inserted before the cutoff and
// committed after this read is invisible here but would match the cutoff.
// Every storage key the regime run reads is readKeysOf of its mapping (the
// SDK's series-ids.ts, issue 1765): the producer filters each model's share of
// a tick's one committed read with the same function.
const mappedKeysOf = (mapping: readonly SeriesMapping[]): readonly string[] => Object.freeze([...new Set(mapping.map((m) => m.storageKey))].sort());

export const REGIME_STORAGE_KEYS: readonly string[] = readKeysOf(SERIES_MAPPING);

// Every key a regime consumer maps, a ratio's calculated key included. A
// vintage with regime members selects none of these by cutoff: its regime keys
// are the exact versions read, so a stored ratio the run did not read (one
// declared "legs") is never a member its replay would read.
const REGIME_MAPPED_KEYS: readonly string[] = mappedKeysOf(SERIES_MAPPING);

// Issue 1753: the keys of a methodology version that reads more than the main
// line (v5: the main-line keys plus the five collected keys of its derived
// indicators). Any other label, a main-line version included, reads the
// main-line keys above, unchanged.
const versionKeys = new Map<string, { read: readonly string[]; mapped: readonly string[] }>();
function keysOfVersion(version: string | null | undefined): { read: readonly string[]; mapped: readonly string[] } {
  if (!isRegimeVersion(version) || seriesMappingFor(version) === SERIES_MAPPING) return { read: REGIME_STORAGE_KEYS, mapped: REGIME_MAPPED_KEYS };
  let keys = versionKeys.get(version);
  if (!keys) versionKeys.set(version, (keys = { read: readKeysOf(seriesMappingFor(version)), mapped: mappedKeysOf(seriesMappingFor(version)) }));
  return keys;
}

/** Every storage key a regime run of `version` reads (REGIME_STORAGE_KEYS for a main-line version or an unknown label). */
export function regimeStorageKeysFor(version: string | null | undefined): readonly string[] {
  return keysOfVersion(version).read;
}

/**
 * Every storage key a regime run of any of `versions` reads, sorted (issue
 * 1765): the one committed read of a producer tick covers every live model.
 * None named, the main-line keys; one named, regimeStorageKeysFor of it.
 */
export function regimeStorageKeysForAll(versions: readonly (string | null | undefined)[]): readonly string[] {
  if (versions.length <= 1) return regimeStorageKeysFor(versions[0]);
  return Object.freeze([...new Set(versions.flatMap((v) => regimeStorageKeysFor(v)))].sort());
}

export interface CommittedInputs {
  /** The database clock the heads were read at, ISO 8601 with microseconds. */
  knowledgeTimeCutoff: string;
  values: { versionId: string; sourceKey: string; marketDate: string; value: number }[];
}

// Issue 1733: with `knownBy` (a replay of a past as-of day) each coordinate
// reads the version known by the end of that UTC day, else its first-known
// version (selectCommittedInputsKnownAt); without it, the heads, unchanged.
export async function loadCommittedInputs(
  sourceKeys: readonly string[],
  marketTimeCutoff: string,
  db: DbHandle = sql,
  knownBy?: string,
): Promise<CommittedInputs> {
  const rows = knownBy !== undefined ? await on(db, selectCommittedInputsKnownAt)<{ cutoff: string; id: string | number | null; source_key: string | null; market_date: string | null; value: number | null }>`
    WITH c AS (SELECT clock_timestamp() AS t, ((${knownBy}::date + 1)::timestamp AT TIME ZONE 'UTC') AS day_end)
    SELECT to_char(c.t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff,
      h.id, h.source_key, h.market_date, h.value
    FROM c LEFT JOIN LATERAL (
      SELECT DISTINCT ON (v.source_key, v.market_date) v.id, v.source_key, v.market_date::text AS market_date, v.value
      FROM source_value_versions v
      WHERE v.source_key = ANY(${[...sourceKeys]}::text[])
        AND v.knowledge_time <= c.t
        AND v.market_date IS NOT NULL AND v.market_date <= ${marketTimeCutoff}::date
      ORDER BY v.source_key, v.market_date,
        (v.knowledge_time < c.day_end) DESC,
        CASE WHEN v.knowledge_time < c.day_end THEN v.knowledge_time END DESC NULLS LAST,
        v.knowledge_time ASC, v.id DESC
    ) h ON true` : null;
  if (rows) {
    const values: CommittedInputs["values"] = [];
    for (const r of rows) {
      if (r.id === null) continue;
      values.push({ versionId: String(r.id), sourceKey: r.source_key!, marketDate: r.market_date!, value: Number(r.value) });
    }
    return { knowledgeTimeCutoff: rows[0]!.cutoff, values };
  }
  // Issue 1829: the heads read in the heads index's own order, so nothing is
  // sorted. The index is (source_key, market_date, market_instant, knowledge_time
  // DESC, id DESC); the old ORDER BY skipped market_instant, so Postgres sorted
  // every row it read (about 466k for the v5 keys) to find each head. A dated row
  // has a NULL market_instant (the table's CHECK sets exactly one of the two), so
  // ordering by it too changes no head. And, as the freeze's head read does
  // (issue 1514), it ships one tab-separated text value per series instead of a
  // row per head: 323k rows of client decoding on the api's one thread became 62.
  // The text is the columns' own output, so the values are the ones the row form
  // returned, in the same order (source_key, then market_date).
  const series = await on(db, selectCommittedInputs)<{ cutoff: string; source_key: string | null; points: string | null }>`
    WITH c AS (SELECT clock_timestamp() AS t)
    SELECT to_char(c.t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff,
      h.source_key, h.points
    FROM c LEFT JOIN LATERAL (
      SELECT heads.source_key, string_agg(
          heads.id::text || E'\t' || heads.market_date::text || E'\t' || heads.value::text,
          E'\n' ORDER BY heads.market_date) AS points
      FROM (
        SELECT DISTINCT ON (v.source_key, v.market_date) v.id, v.source_key, v.market_date, v.value
        FROM source_value_versions v
        WHERE v.source_key = ANY(${[...sourceKeys]}::text[])
          AND v.knowledge_time <= c.t
          AND v.market_date IS NOT NULL AND v.market_date <= ${marketTimeCutoff}::date
        ORDER BY v.source_key, v.market_date, v.market_instant, v.knowledge_time DESC, v.id DESC
      ) heads
      GROUP BY heads.source_key
      ORDER BY heads.source_key
    ) h ON true`;
  const values: CommittedInputs["values"] = [];
  for (const r of series) {
    if (r.source_key === null || r.points === null) continue;
    for (const line of r.points.split("\n")) {
      const [id, marketDate, value] = line.split("\t");
      values.push({ versionId: id!, sourceKey: r.source_key, marketDate: marketDate!, value: Number(value) });
    }
  }
  return { knowledgeTimeCutoff: series[0]!.cutoff, values };
}

export interface FreezeVintageInput {
  runId: string;
  toolId: string;
  knowledgeTimeCutoff: string;
  marketTimeCutoff: string;
  methodologyVersionId: string;
  buildIdentity: string;
  /**
   * Issue 1534: the versionIds of the committed read the regime computed from.
   * When present they are the vintage's members under REGIME_STORAGE_KEYS, and
   * knowledgeTimeCutoff records the read's database clock. Absent keeps cutoff
   * selection for every key (hermetic and fixture runs, an older producer).
   */
  regimeVersionIds?: readonly string[];
}

export interface FreezeVintageResult {
  vintageId: string;
  manifest: VintageManifest;
  memberCount: number;
  replayed: boolean;
}

// Thrown by freezeVintage when a (run, tool) already has a DIFFERENT frozen
// vintage — the API route (issue #977 AC8) turns this into a 409, never a
// silent overwrite (impossible anyway: analytics_data_vintages is immutable
// and UNIQUE(run_id, tool_id)).
export class VintageConflictError extends Error {
  constructor(public readonly existing: FreezeVintageResult) {
    super(`a different data vintage is already frozen for this (run, tool)`);
    this.name = "VintageConflictError";
  }
}

// Thrown by freezeVintage when a supplied regimeVersionIds list cannot be the
// read set of a regime run at the given cutoffs (issue 1534). The route turns
// it into a 400; the transaction rolls back, so nothing is written.
export class VintageMembersInvalidError extends Error {
  constructor(reason: string) {
    super(`vintage.regimeVersionIds: ${reason}`);
    this.name = "VintageMembersInvalidError";
  }
}

// Issue 1785: the committed read the api served, kept for the freeze that
// follows it. A regime run reads its inputs (GET committed-inputs), computes,
// then sends the versionIds of that read back to POST vintages with the read's
// own knowledgeTimeCutoff. Reading those rows again by id was the largest part
// of the v5 freeze: 323k rows, about 1.4 s on stage's copy of production, and
// the request ran 6.5 s (stage run 20261201T041801Z, Q34a). The read's rows
// are rows of source_value_versions, which never change, so the freeze can
// take them from here when, and only when, the cutoffs match exactly and every
// listed id is in the read. Anything else reads the database as before.
//
// Every row of a committed read satisfies loadRegimeMembers' checks except the
// key and the market cutoff, which the freeze still checks: knowledge_time <=
// the read's clock (the cutoff itself), a non-null market_date, and one row per
// (source_key, market_date). A read row carries no market_instant: a regime
// member's coordinate is its market_date, and the manifest and the member runs
// read only versionId, sourceKey, marketDate and value.
const COMMITTED_READ_KEEP_MS = 30 * 60_000;
interface CommittedReadIndex {
  /** versionId -> position in `members`. */
  at: Map<string, number>;
  /** The read's rows as frozen members (no market_instant, see above). */
  members: FrozenSourceValue[];
}
// Issue 1829: the last COMMITTED_READS_KEPT reads, newest last, not only the
// last one. Two runs whose reads and freezes interleave (read A, read B, freeze
// A) found A replaced by B, so freeze A read its 323k members by id from the
// database again while B's freeze ran beside it: in that shape a freeze took
// 5.6 to 6 s through the api. The bound is the analytics routes' concurrency,
// so no more reads are kept than can be served at once.
const COMMITTED_READS_KEPT = 2;
type KeptRead = { read: CommittedInputs; index: CommittedReadIndex | null; timer: ReturnType<typeof setTimeout> };
let committedReads: KeptRead[] = [];

function forget(kept: KeptRead): void {
  clearTimeout(kept.timer);
  committedReads = committedReads.filter((k) => k !== kept);
}

/** Keep `read` (a committed read this process served) for the freeze that follows it. */
export function rememberCommittedRead(read: CommittedInputs): void {
  const timer = setTimeout(() => forget(kept), COMMITTED_READ_KEEP_MS);
  (timer as { unref?: () => void }).unref?.();
  const kept: KeptRead = { read, index: null, timer };
  // One read per cutoff: a read at a cutoff already kept replaces it.
  for (const old of committedReads.filter((k) => k.read.knowledgeTimeCutoff === read.knowledgeTimeCutoff)) forget(old);
  committedReads.push(kept);
  while (committedReads.length > COMMITTED_READS_KEPT) forget(committedReads[0]!);
  // Index the read after its answer is on the wire, not inside the freeze
  // (about 0.4 s for 323k rows on stage): the run computes for seconds to
  // minutes between the read and the freeze. The freeze indexes it itself if it
  // comes first.
  const later = setTimeout(() => {
    if (committedReads.includes(kept) && !kept.index) kept.index = indexCommittedRead(read);
  }, 1_000);
  (later as { unref?: () => void }).unref?.();
}

function indexCommittedRead(read: CommittedInputs): CommittedReadIndex {
  const at = new Map<string, number>();
  const members: FrozenSourceValue[] = new Array(read.values.length);
  read.values.forEach((v, i) => {
    at.set(v.versionId, i);
    members[i] = { versionId: v.versionId, sourceKey: v.sourceKey, marketDate: v.marketDate, marketInstant: null, value: v.value };
  });
  return { at, members };
}

/** Forget every kept read (tests). */
export function _forgetCommittedReadForTests(): void {
  for (const kept of [...committedReads]) forget(kept);
}

/**
 * The listed versions as frozen members, from the kept committed read; null
 * when that read cannot answer for them (another cutoff, an id it did not
 * return, a repeated id, or a row the checks refuse), so the caller reads the
 * database.
 */
export function regimeMembersFromCommittedRead(
  ids: readonly string[],
  knowledgeTimeCutoff: string,
  marketTimeCutoff: string,
  storageKeys: readonly string[],
): FrozenSourceValue[] | null {
  const kept = committedReads.find((k) => k.read.knowledgeTimeCutoff === knowledgeTimeCutoff);
  if (!kept) return null;
  if (!kept.index) kept.index = indexCommittedRead(kept.read);
  const { at, members: all } = kept.index;
  const regimeKeys = new Set(storageKeys);
  const taken = new Uint8Array(all.length);
  const members: FrozenSourceValue[] = new Array(ids.length);
  for (let i = 0; i < ids.length; i++) {
    const j = at.get(ids[i]!);
    if (j === undefined || taken[j] === 1) return null;
    const m = all[j]!;
    if (!regimeKeys.has(m.sourceKey) || m.marketDate! > marketTimeCutoff) return null;
    taken[j] = 1;
    members[i] = m;
  }
  return members;
}

// Issue 1534: load the listed versions and refuse any that a committed read at
// these cutoffs could not have returned.
async function loadRegimeMembers(
  db: DbHandle,
  ids: readonly string[],
  knowledgeTimeCutoff: string,
  marketTimeCutoff: string,
  // The keys the vintage's methodology reads (issue 1753). Default: the main line's.
  storageKeys: readonly string[] = REGIME_STORAGE_KEYS,
): Promise<FrozenSourceValue[]> {
  // The cutoff is bound as text: a parameter the server types timestamptz is
  // serialized by postgres.js through a JS Date, which drops the
  // microseconds the committed read's clock carries, and a head the read
  // returned from that last millisecond would then read as after the cutoff.
  const rows = (await on(db, selectRegimeMembers)`
    SELECT id, source_key, market_date::text AS market_date, market_instant::text AS market_instant, value,
      knowledge_time <= ${knowledgeTimeCutoff}::text::timestamptz AS known
    FROM source_value_versions WHERE id = ANY(${[...ids]}::bigint[])`) as unknown as (SourceValueRow & { known: boolean })[];
  const regimeKeys = new Set(storageKeys);
  // Issue 1785: one pass over the rows proves a valid list (the v5 regime sends
  // about 323k ids, and the per-id walk below took about 0.7 s of the freeze).
  // ANY() returns each id once, so as many rows as ids means every id exists
  // and none repeats. Any failure falls through to the walk, which names the
  // first bad id exactly as before.
  if (rows.length === ids.length && everyRegimeMemberValid(rows, regimeKeys, marketTimeCutoff)) return rows.map(toFrozen);
  const found = new Map(rows.map((r) => [String(r.id), r]));
  const coordinates = new Set<string>();
  for (const id of ids) {
    const r = found.get(id);
    if (!r) throw new VintageMembersInvalidError(`version ${id} does not exist`);
    if (!regimeKeys.has(r.source_key)) throw new VintageMembersInvalidError(`version ${id} has source_key ${r.source_key}, not a regime storage key`);
    if (r.market_date === null || r.market_date > marketTimeCutoff) throw new VintageMembersInvalidError(`version ${id} has no market_date on or before ${marketTimeCutoff}`);
    if (!r.known) throw new VintageMembersInvalidError(`version ${id} has a knowledge_time after ${knowledgeTimeCutoff}`);
    const coordinate = `${r.source_key}\u0000${r.market_date}`;
    if (coordinates.has(coordinate)) throw new VintageMembersInvalidError(`version ${id} shares (${r.source_key}, ${r.market_date}) with another listed version`);
    coordinates.add(coordinate);
  }
  return rows.map(toFrozen);
}

/**
 * Whether every loaded row passes loadRegimeMembers' checks: a regime key, a
 * market date on or before the cutoff, known at the cutoff, and no two rows on
 * one (source_key, market_date). Exported for its test.
 */
export function everyRegimeMemberValid(
  rows: readonly { source_key: string; market_date: string | null; known: boolean }[],
  regimeKeys: ReadonlySet<string>,
  marketTimeCutoff: string,
): boolean {
  const datesByKey = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!r.known || r.market_date === null || r.market_date > marketTimeCutoff || !regimeKeys.has(r.source_key)) return false;
    let dates = datesByKey.get(r.source_key);
    if (!dates) datesByKey.set(r.source_key, (dates = new Set()));
    if (dates.has(r.market_date)) return false;
    dates.add(r.market_date);
  }
  return true;
}

// Freeze one data vintage: select the boundary-eligible source-value-version
// ids (loadHistoricalSourceValues; under the regime storage keys, the exact
// regimeVersionIds the run computed from when it sends them, issue 1534),
// build the canonical manifest, and persist
// both the manifest and its membership (as runs of consecutive ids — see
// memberRanges) atomically. Idempotent on
// (run_id, tool_id) (issue #977 AC8): resubmitting the SAME cutoffs +
// methodology + build for an already-frozen (run, tool) replays the existing
// vintage rather than erroring; resubmitting DIFFERENT ones raises
// VintageConflictError.
export async function freezeVintage(input: FreezeVintageInput): Promise<FreezeVintageResult> {
  const existing = await findVintageByRunAndTool(input.runId, input.toolId);
  if (existing) {
    const frozen = await loadFrozenVintage(existing.vintageId);
    /* istanbul ignore next -- just inserted; a lookup miss would be a bug, not a runtime case */
    if (!frozen) throw new Error(`vintage ${existing.vintageId} vanished between lookup and reload`);
    const identical =
      new Date(frozen.knowledgeTimeCutoff).getTime() === new Date(input.knowledgeTimeCutoff).getTime() &&
      frozen.marketTimeCutoff === input.marketTimeCutoff &&
      frozen.methodologyVersionId === input.methodologyVersionId &&
      frozen.buildIdentity === input.buildIdentity;
    if (identical) {
      return { vintageId: frozen.vintageId, manifest: frozen.manifest, memberCount: frozen.memberCount, replayed: true };
    }
    throw new VintageConflictError({ vintageId: frozen.vintageId, manifest: frozen.manifest, memberCount: frozen.memberCount, replayed: false });
  }

  // The slow-request line carries this split (issue 1690): heads_ms (the ledger
  // head read), manifest_ms (the regime members and the manifest) and members_ms
  // (the vintage and member inserts).
  let mark = performance.now();
  const lap = (phase: string) => {
    const now = performance.now();
    notePhase(phase, now - mark);
    mark = now;
  };
  // Issue 1753: the regime keys are those of the vintage's methodology. A
  // main-line methodology reads the main-line keys, as before.
  let keys = { read: REGIME_STORAGE_KEYS, mapped: REGIME_MAPPED_KEYS };
  if (input.regimeVersionIds) {
    const [methodology] = await on(sql, readMethodologyLabel)<{ version_label: string }>`SELECT version_label FROM analytics_ledger_methodology_versions WHERE id = ${input.methodologyVersionId}::bigint`;
    keys = keysOfVersion(methodology?.version_label);
  }
  // Issue 1785: the head read and the regime members are independent reads of
  // immutable ledger rows, so the head read starts first and runs while the
  // regime members are found: from the committed read this process served
  // when it can answer for them (regimeMembersFromCommittedRead), else from the
  // database on a second connection. The regime series whose keys the head
  // read excludes (keys.mapped) can hold no head row, so their fingerprints are
  // hashed while the head read is still running too. No read holds the write
  // transaction open. A list the checks refuse throws before anything is
  // written, as before. heads_ms is the time until the head rows are in (the
  // regime work overlaps it), manifest_ms the rest of the manifest.
  const ids = input.regimeVersionIds;
  const headRead = loadHistoricalSourceValues(input.knowledgeTimeCutoff, input.marketTimeCutoff, sql, ids ? keys.mapped : []);
  headRead.catch(() => {}); // awaited below; a regime refusal must not leave it unhandled
  let regime: FrozenSourceValue[] | null = null;
  let regimeOwn = new Map<string, string>();
  let regimeShared: FrozenSourceValue[] = [];
  if (ids) {
    regime =
      regimeMembersFromCommittedRead(ids, input.knowledgeTimeCutoff, input.marketTimeCutoff, keys.read) ??
      (await loadRegimeMembers(sql, ids, input.knowledgeTimeCutoff, input.marketTimeCutoff, keys.read));
    const excluded = new Set(keys.mapped);
    const own: FrozenSourceValue[] = [];
    for (const m of regime) (excluded.has(m.sourceKey) ? own : regimeShared).push(m);
    regimeOwn = vintageSeriesFingerprints(own, input.methodologyVersionId, input.buildIdentity);
  }
  const byCutoff = await headRead;
  lap("heads");
  // The rest of the manifest and the member runs are pure work on the rows
  // just read, so they are built before the write transaction opens.
  const rest = vintageSeriesFingerprints(regime ? [...regimeShared, ...byCutoff] : byCutoff, input.methodologyVersionId, input.buildIdentity);
  const members = regime ? [...regime, ...byCutoff] : byCutoff;
  // The split holds only while the head read excludes every key hashed early.
  // Should a key appear on both sides, hash every series together instead.
  const fingerprints = [...regimeOwn.keys()].some((key) => rest.has(key))
    ? vintageSeriesFingerprints(members, input.methodologyVersionId, input.buildIdentity)
    : new Map([...rest, ...regimeOwn]);
  const { manifest } = assembleVintageManifest(
    fingerprints,
    members.length,
    input.methodologyVersionId,
    input.buildIdentity,
    input.knowledgeTimeCutoff,
    input.marketTimeCutoff,
  );
  lap("manifest");
  const ranges = memberRanges(members);
  try {
    return await sql.begin(async (tx) => {
      const [vintage] = await on(tx, insertVintage)<{ id: string | number }>`
        INSERT INTO analytics_data_vintages
          (run_id, tool_id, knowledge_time_cutoff, market_time_cutoff, methodology_version_id,
           build_identity, manifest, manifest_digest, member_count)
        VALUES (${input.runId}::bigint, ${input.toolId}, ${input.knowledgeTimeCutoff}::timestamptz,
                ${input.marketTimeCutoff}::date, ${input.methodologyVersionId}::bigint, ${input.buildIdentity},
                ${tx.json(jsonValue(manifest))}, ${manifest.manifestDigest}, ${members.length})
        RETURNING id`;
      const vintageId = String(vintage!.id);
      // One row per RUN of consecutive version ids, not one per member (issue
      // #1035): see memberRanges below. One statement over three arrays
      // (issue 1785): the batched VALUES lists bound four parameters per row
      // and took 1.2 to 1.7 s for a 21k-run freeze on stage; unnest binds three
      // parameters in all and took 1.07 s. The ids go as array literals, so no
      // per-element bind. No foreign key checks the ids against
      // source_value_versions (migration 0147, issue 1876): each check locked
      // and dirtied a ledger heap page, thousands per freeze, which a cold
      // cache paid as random reads. The ids are the rows just read above.
      await on(tx, insertVintageMembers)`
        INSERT INTO analytics_vintage_members (vintage_id, source_value_version_id, last_source_value_version_id, source_key)
        SELECT ${vintageId}::bigint, u.f, u.l, u.k
          FROM unnest(${`{${ranges.map((r) => r.firstVersionId).join(",")}}`}::bigint[],
                      ${`{${ranges.map((r) => r.lastVersionId ?? "NULL").join(",")}}`}::bigint[],
                      ${ranges.map((r) => r.sourceKey)}::text[]) AS u(f, l, k)`;
      lap("members");
      return { vintageId, manifest, memberCount: members.length, replayed: false };
    });
  } catch (err) {
    // A genuine race (two concurrent freezes for the same (run, tool)) trips
    // the UNIQUE(run_id, tool_id) constraint (23505) — resolve it the same
    // way a sequential retry would, rather than surfacing a raw SQL error.
    const code = (err as { code?: string } | null)?.code;
    if (code === "23505") return freezeVintage(input);
    throw err;
  }
}

// Issue #1035: a vintage's membership, stored as runs of CONSECUTIVE
// source_value_versions ids that share one source_key, instead of one row per
// member.
//
// WHY. Every vintage selects the ledger head of every series — ~172k members in
// production — and the old one-row-per-member copy wrote all of them again on
// every freeze: 3.3M analytics_vintage_members rows a day, 1.7 GB in four days.
// But one acquisition inserts a series' points in one statement, so their ids
// are consecutive, and a vintage's members are overwhelmingly long unbroken
// runs of them. A run [first, last] is exact: it contains EVERY id from first
// to last, and each of those ids is a member. Only strictly consecutive
// integers are merged — a gap in the id sequence (an aborted insert, or an
// insert still in flight when the vintage froze) always ends a run, so no id
// that was not a member at freeze time can ever fall inside one.
//
// The resolved membership is therefore the IDENTICAL set of versionIds, and
// buildVintageManifest over it reproduces manifest_digest bit for bit — which
// is what loadFrozenVintage's replay proof, and every vintage frozen before
// this change (one row each, last_source_value_version_id NULL), depend on.
export interface MemberRange {
  firstVersionId: string;
  /** NULL for a single-member row — the shape every pre-#1035 row has. */
  lastVersionId: string | null;
  sourceKey: string;
}

export function memberRanges(members: readonly FrozenSourceValue[]): MemberRange[] {
  // Issue 1785: ids are safe JS integers in practice (a bigserial far below
  // 2^53), and a number sort is several times faster than a BigInt sort over
  // the ~470k members of a freeze. Any id past 2^53 takes the BigInt path.
  const numeric = members.map((m) => ({ id: Number(m.versionId), sourceKey: m.sourceKey }));
  if (numeric.every((m) => Number.isSafeInteger(m.id))) {
    numeric.sort((a, b) => a.id - b.id);
    const runs: { first: number; last: number; sourceKey: string }[] = [];
    for (const m of numeric) {
      const open = runs[runs.length - 1];
      if (open && open.sourceKey === m.sourceKey && m.id === open.last + 1) open.last = m.id;
      else runs.push({ first: m.id, last: m.id, sourceKey: m.sourceKey });
    }
    return runs.map((r) => ({
      firstVersionId: String(r.first),
      lastVersionId: r.last === r.first ? null : String(r.last),
      sourceKey: r.sourceKey,
    }));
  }
  const sorted = [...members]
    .map((m) => ({ id: BigInt(m.versionId), sourceKey: m.sourceKey }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ranges: { first: bigint; last: bigint; sourceKey: string }[] = [];
  for (const m of sorted) {
    const open = ranges[ranges.length - 1];
    if (open && open.sourceKey === m.sourceKey && m.id === open.last + 1n) open.last = m.id;
    else ranges.push({ first: m.id, last: m.id, sourceKey: m.sourceKey });
  }
  return ranges.map((r) => ({
    firstVersionId: r.first.toString(),
    lastVersionId: r.last === r.first ? null : r.last.toString(),
    sourceKey: r.sourceKey,
  }));
}

export interface FrozenVintage {
  vintageId: string;
  runId: string;
  toolId: string;
  knowledgeTimeCutoff: string;
  marketTimeCutoff: string;
  methodologyVersionId: string;
  buildIdentity: string;
  manifest: VintageManifest;
  manifestDigest: string;
  memberCount: number;
  members: FrozenSourceValue[];
}

// A vintage's members, resolved from its stored runs (memberRanges above); a
// single-id row is the one-id run [first, first]. Runs are expanded with
// generate_series and joined on the id ALONE: a source_key term (or a
// `BETWEEN` range) in the join lets the planner scan every version of the
// run's key per member instead of probing the primary key, and the LIMIT 1
// LATERAL keeps the probe from being flattened into a per-member hash join
// (see migration 0080's fingerprint for the same shape). The source_key match
// is checked on the result as a guard: a run can only be written over one key,
// so a row it drops would be a corrupted run — and the callers' count checks
// then refuse a membership that no longer matches what was frozen.
export async function resolveVintageMembers(vintageId: string, db: DbHandle = sql): Promise<FrozenSourceValue[]> {
  const resolved = (await on(db, selectVintageMembers, selectVintageMemberValues)`
    SELECT svv.id, svv.source_key, svv.market_date::text AS market_date,
           svv.market_instant::text AS market_instant, svv.value, vm.source_key AS run_key
    FROM analytics_vintage_members vm
    CROSS JOIN LATERAL generate_series(
      vm.source_value_version_id,
      COALESCE(vm.last_source_value_version_id, vm.source_value_version_id)) AS g(id)
    CROSS JOIN LATERAL (
      SELECT v.id, v.source_key, v.market_date, v.market_instant, v.value
      FROM source_value_versions v WHERE v.id = g.id LIMIT 1
    ) svv
    WHERE vm.vintage_id = ${vintageId}::bigint`) as unknown as (SourceValueRow & { run_key: string })[];
  return resolved.filter((r) => r.source_key === r.run_key).map(toFrozen);
}

// Reload a previously-frozen vintage from the ledger ALONE — no network, no
// AnalyticsDataSource call (issue #977 AC7's offline replay). Recomputing
// buildVintageManifest over `members` here must reproduce `manifestDigest`
// bit-for-bit; that equality is the replay proof.
export async function loadFrozenVintage(vintageId: string, db: DbHandle = sql): Promise<FrozenVintage | null> {
  const [vintage] = await on(db, selectVintage)<Record<string, any>>`
    SELECT id, run_id, tool_id, knowledge_time_cutoff::text AS knowledge_time_cutoff,
           market_time_cutoff::text AS market_time_cutoff, methodology_version_id, build_identity,
           manifest, manifest_digest, member_count
    FROM analytics_data_vintages WHERE id = ${vintageId}::bigint`;
  if (!vintage) return null;
  const members = await resolveVintageMembers(vintageId, db);
  if (members.length !== Number(vintage.member_count)) {
    throw new Error(
      `vintage ${vintageId} resolves to ${members.length} members but was frozen with ${vintage.member_count} — ` +
        "its membership can no longer reproduce its manifest digest",
    );
  }
  return {
    vintageId: String(vintage.id),
    runId: String(vintage.run_id),
    toolId: vintage.tool_id,
    knowledgeTimeCutoff: vintage.knowledge_time_cutoff,
    marketTimeCutoff: vintage.market_time_cutoff,
    methodologyVersionId: String(vintage.methodology_version_id),
    buildIdentity: vintage.build_identity,
    manifest: vintage.manifest as VintageManifest,
    manifestDigest: vintage.manifest_digest,
    memberCount: vintage.member_count,
    members,
  };
}

// Read-back by (run_id, tool_id) — the natural key the API's idempotent
// freeze route (issue #977 AC8) resolves a retry/conflict against.
export async function findVintageByRunAndTool(
  runId: string,
  toolId: string,
  db: DbHandle = sql,
): Promise<{ vintageId: string; manifestDigest: string } | null> {
  const [row] = await on(db, selectVintageByRunAndTool)<{ id: string | number; manifest_digest: string }>`
    SELECT id, manifest_digest FROM analytics_data_vintages
    WHERE run_id = ${runId}::bigint AND tool_id = ${toolId}`;
  return row ? { vintageId: String(row.id), manifestDigest: row.manifest_digest } : null;
}
