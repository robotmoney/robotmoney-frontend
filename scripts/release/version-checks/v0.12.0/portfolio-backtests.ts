// Q40-portfolio-backtests/C28-portfolio-backtests (PR 1782, issue 1767, D99; tracking issue 1785): migration
// 0137_portfolio_backtests_artifact is applied, and the v5 run of the new producer's tick froze its portfolio backtests.
// Read-only: the ledger and the catalog as rm_readonly, and `docker inspect` of the analytics-producer on this host.
//
// WHAT IT REQUIRES:
//   - schema_migrations records 0137_portfolio_backtests_artifact;
//   - analytics_output_snapshots' artifact_kind CHECK accepts `portfolio_backtests` beside every kind it accepted
//     before, and is validated;
//   - a v5 regime run that began after the analytics-producer started succeeded (it waits for one, as
//     regime-engine does, up to --wait-minutes, default 200), and the newest such run froze exactly one
//     `portfolio_backtests` artifact whose payload is a JSON array of one element with an `asof` day.
import type { VersionCheck, VersionCheckContext } from "../../version-check.ts";
import { SERVED, waitForPostBootRuns, waitMinutes, type PostBootRun } from "./regime-engine.ts";

export const MIGRATION = "0137_portfolio_backtests_artifact.sql";
export const CONSTRAINT = "analytics_output_snapshots_artifact_kind_check";
export const KIND = "portfolio_backtests";
/** Every kind the CHECK accepted before 0137 (0136's list). */
export const EARLIER_KINDS = ["regime_snapshots", "regime_beside_snapshots", "research_signals", "warnings", "logs", "exceptions"] as const;

export interface SchemaRead {
  readonly ledger: readonly string[];
  /** pg_get_constraintdef of the artifact_kind CHECK, or null when it is absent. */
  readonly kindCheck: string | null;
  readonly kindCheckValidated: boolean;
}

export interface FrozenRead {
  /** The newest succeeded v5 regime run that began after the boot, or null. */
  readonly runId: string | null;
  /** Its portfolio_backtests artifacts: how many, and the first one's payload elements and asof. */
  readonly artifacts: number;
  readonly elements: number | null;
  readonly asof: string | null;
}

/** PURE. Why migration 0137 is not in place; empty when it is. */
export function schemaProblems(r: SchemaRead): string[] {
  const out: string[] = [];
  if (!r.ledger.includes(MIGRATION) && !r.ledger.includes(MIGRATION.replace(/\.sql$/, ""))) out.push(`the ledger does not record ${MIGRATION}`);
  if (r.kindCheck === null) out.push(`constraint ${CONSTRAINT} does not exist`);
  else {
    if (!r.kindCheck.includes(`'${KIND}'`)) out.push(`${CONSTRAINT} does not accept ${KIND}: ${r.kindCheck}`);
    for (const k of EARLIER_KINDS) if (!r.kindCheck.includes(`'${k}'`)) out.push(`${CONSTRAINT} no longer accepts ${k}`);
    if (!r.kindCheckValidated) out.push(`${CONSTRAINT} is NOT VALID: 0137 validates it`);
  }
  return out;
}

/** PURE. The newest succeeded v5 run among the runs after the boot, or null. */
export function newestServedRun(runs: readonly PostBootRun[]): string | null {
  const ok = runs.filter((r) => r.label === SERVED && r.outcome === "succeeded");
  return ok.length === 0 ? null : ok[ok.length - 1]!.id;
}

/** PURE. Why the run did not freeze its portfolio backtests; empty when it did. */
export function frozenProblems(f: FrozenRead, since: string): string[] {
  if (f.runId === null) return [`no ${SERVED} regime run that began after ${since} succeeded`];
  if (f.artifacts !== 1) return [`${SERVED} regime run ${f.runId} froze ${f.artifacts} ${KIND} artifacts, not one`];
  const out: string[] = [];
  if (f.elements !== 1) out.push(`the ${KIND} artifact of run ${f.runId} holds ${f.elements ?? "no"} array element(s), not one`);
  if (f.asof === null || !/^\d{4}-\d{2}-\d{2}$/.test(f.asof)) out.push(`the ${KIND} artifact of run ${f.runId} names no asof day`);
  return out;
}

type Db = { query<T>(text: string): Promise<T[]> };

export async function readSchema(db: Db): Promise<SchemaRead> {
  const ledger = (await db.query<{ name: string }>("SELECT name FROM schema_migrations")).map((x) => x.name);
  const [c] = await db.query<{ def: string; validated: boolean }>(
    `SELECT pg_get_constraintdef(oid) AS def, convalidated AS validated FROM pg_constraint WHERE conname = '${CONSTRAINT}' AND conrelid = 'analytics_output_snapshots'::regclass`,
  );
  return { ledger, kindCheck: c?.def ?? null, kindCheckValidated: c?.validated === true };
}

export async function readFrozen(db: Db, runId: string | null): Promise<FrozenRead> {
  if (runId === null) return { runId, artifacts: 0, elements: null, asof: null };
  if (!/^\d+$/.test(runId)) throw new Error(`not a run id: ${runId}`);
  const rows = await db.query<{ id: string; elements: number | null; asof: string | null }>(
    `SELECT id::text AS id,
            CASE WHEN jsonb_typeof(convert_from(payload_bytes, 'UTF8')::jsonb) = 'array' THEN jsonb_array_length(convert_from(payload_bytes, 'UTF8')::jsonb) END AS elements,
            convert_from(payload_bytes, 'UTF8')::jsonb -> 0 ->> 'asof' AS asof
       FROM analytics_output_snapshots WHERE run_id = ${runId} AND artifact_kind = '${KIND}' ORDER BY id`,
  );
  return { runId, artifacts: rows.length, elements: rows[0]?.elements ?? null, asof: rows[0]?.asof ?? null };
}

export async function portfolioBacktestsCheck(ctx: VersionCheckContext, opts: { waitMs: number; pollMs: number }) {
  const db = await ctx.db();
  const schema = await readSchema(db);
  const problems = schemaProblems(schema);
  const read = await waitForPostBootRuns(ctx, opts);
  if ("error" in read) return { found: { kindCheck: schema.kindCheck }, problems: [...problems, read.error] };
  const frozen = await readFrozen(db, newestServedRun(read.runs));
  problems.push(...frozenProblems(frozen, read.since));
  return { found: { recorded: schema.ledger.filter((m) => m.startsWith("0137")), kindCheck: schema.kindCheck, kindCheckValidated: schema.kindCheckValidated, producerStartedAt: read.since, ...frozen }, problems };
}

export default (async (ctx) => portfolioBacktestsCheck(ctx, { waitMs: waitMinutes() * 60_000, pollMs: 2 * 60_000 })) satisfies VersionCheck;
