// Q39-brief-regime-v5/C27-brief-regime-v5 (PR 1900, issue 1896; tracking issue 1906): the brief's regime block carries
// the v5 panel readings the site serves (macro_index, onchain_index, factor_index) and method 'v5', and no null
// percentiles (buildBriefBody in backend/src/swarm/domain.ts). A brief is written when an epoch opens, so one written
// before the api started keeps its old shape (briefs are immutable) and a window may open none. Read-only: the api
// container's source (`docker exec grep`), `docker inspect` for its start, and swarm_briefs as rm_readonly.
//
// WHAT IT REQUIRES:
//   - exactly one api container whose buildBriefBody names the three index readings and no *_percentile key in the regime block;
//   - every brief created at or after the api container's start has a regime block with the three indices (numbers or null),
//     method 'v5' and none of the three percentile keys. No such brief is not a failure (the sessions are deferred).
import type { VersionCheck } from "../../version-check.ts";
import { apiContainer, apiStartedAt, type Db, isObject, jsonOf } from "./_lib.ts";

export const SOURCE = "/app/src/swarm/domain.ts";
export const INDEX_KEYS = ["macro_index", "onchain_index", "factor_index"] as const;
export const PERCENTILE_KEYS = ["macro_percentile", "onchain_percentile", "factor_percentile"] as const;
export interface BriefRow { readonly id: string; readonly createdAt: string; readonly regime: string | null }

/** PURE. Why one brief's regime block is not the v5 shape; null when it is. */
export function regimeProblem(id: string, regimeJson: string | null): string | null {
  const regime = regimeJson === null ? null : jsonOf(regimeJson);
  if (!isObject(regime)) return `brief ${id} has no regime block`;
  for (const k of INDEX_KEYS) if (!(k in regime) || !(regime[k] === null || typeof regime[k] === "number")) return `brief ${id}: regime.${k} is ${JSON.stringify(regime[k])}, not a number or null`;
  for (const k of PERCENTILE_KEYS) if (k in regime) return `brief ${id}: regime still carries ${k}`;
  if (regime.method !== "v5") return `brief ${id}: regime.method is ${JSON.stringify(regime.method)}, not "v5"`;
  return null;
}

/** PURE. Why the api's source and the briefs it wrote are not PR 1900's; empty when they are. */
export function briefProblems(source: { code: number; stdout: string } | null, apiStart: string | null, briefs: readonly BriefRow[]): string[] {
  const out: string[] = [];
  if (source === null) out.push("there is not exactly one api container, so its source cannot be read");
  else if (source.code !== 0) out.push(`reading ${SOURCE} in the api container exited ${source.code}`);
  else {
    for (const k of INDEX_KEYS) if (!source.stdout.includes(`${k}: reading(`)) out.push(`the api's buildBriefBody does not build regime.${k}: the api is older than PR 1900`);
    if (/macro_percentile: reading\(/.test(source.stdout)) out.push("the api's buildBriefBody still builds regime.macro_percentile");
  }
  if (apiStart === null) out.push("the api container's start cannot be read, so the briefs it wrote cannot be told apart");
  else for (const b of briefs) if (Date.parse(b.createdAt) >= Date.parse(apiStart)) { const p = regimeProblem(b.id, b.regime); if (p !== null) out.push(p); }
  return out;
}

export async function readBriefs(db: Db): Promise<BriefRow[]> {
  return db.query<BriefRow>(`SELECT id::text AS id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt", (body->'regime')::text AS regime FROM swarm_briefs ORDER BY created_at DESC LIMIT 50`);
}

export default (async (ctx) => {
  const id = apiContainer(ctx);
  const apiStart = id === null ? null : apiStartedAt(ctx, id);
  const source = id === null ? null : ctx.docker(["exec", id, "grep", "-E", "macro_index|onchain_index|factor_index|macro_percentile", SOURCE]);
  const briefs = await readBriefs(await ctx.db());
  const since = apiStart === null ? [] : briefs.filter((b) => Date.parse(b.createdAt) >= Date.parse(apiStart));
  return { found: { api: id, apiStartedAt: apiStart, sourceExit: source?.code ?? null, briefsSinceApiStart: since.map((b) => b.id) }, problems: briefProblems(source, apiStart, briefs) };
}) satisfies VersionCheck;
