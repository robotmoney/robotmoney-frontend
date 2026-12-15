// Q41-view-fields-notice/C29-view-fields-notice (PR 1902, issue 1898; tracking issue 1906): a model portfolio view
// that omits optimizer, limit, reasons, feelings and findings is accepted with a warning before VIEW_FIELDS_REQUIRED_FROM
// (2026-12-29, UTC) and refused from it, and the brief's task text states that date (backend/src/swarm/domain.ts:
// VIEW_FIELDS_REQUIRED_FROM, viewFieldsWarning, viewRefusal, viewFieldsDateSentence). A take cannot be filed without a
// member's signing key, so this read-only step asks the running api's own source; backend/tests/swarm-take-view-fields.test.ts
// holds the behaviour in CI. Read-only: `docker exec grep` in the api container, and the newest briefs as rm_readonly.
//
// WHAT IT REQUIRES:
//   - exactly one api container whose domain.ts sets VIEW_FIELDS_REQUIRED_FROM to REQUIRED_FROM and carries the warning code and the refusal code;
//   - every brief created at or after the api's start has a task text that names REQUIRED_FROM (none is not a failure).
import type { VersionCheck } from "../../version-check.ts";
import { apiContainer, apiStartedAt, type Db } from "./_lib.ts";

export const SOURCE = "/app/src/swarm/domain.ts";
export const REQUIRED_FROM = "2026-12-29";
export interface TaskRow { readonly id: string; readonly createdAt: string; readonly task: string | null }

/** PURE. Why the api and its briefs do not carry PR 1902's notice; empty when they do. */
export function noticeProblems(source: { code: number; stdout: string } | null, apiStart: string | null, briefs: readonly TaskRow[]): string[] {
  const out: string[] = [];
  if (source === null) out.push("there is not exactly one api container, so its source cannot be read");
  else if (source.code !== 0) out.push(`reading ${SOURCE} in the api container exited ${source.code}`);
  else {
    if (!source.stdout.includes(`VIEW_FIELDS_REQUIRED_FROM = "${REQUIRED_FROM}"`)) out.push(`the api's VIEW_FIELDS_REQUIRED_FROM is not "${REQUIRED_FROM}"`);
    for (const c of [`WARNING_CODE = "view_fields_required_from"`, `code: "view_fields_required"`]) if (!source.stdout.includes(c)) out.push(`the api's domain.ts lacks \`${c}\`: the api is older than PR 1902`);
  }
  if (apiStart === null) out.push("the api container's start cannot be read, so the briefs it wrote cannot be told apart");
  else for (const b of briefs) if (Date.parse(b.createdAt) >= Date.parse(apiStart) && !(b.task ?? "").includes(REQUIRED_FROM)) out.push(`brief ${b.id} was written after the api started and its task text does not name ${REQUIRED_FROM}`);
  return out;
}

export async function readTasks(db: Db): Promise<TaskRow[]> {
  return db.query<TaskRow>(`SELECT id::text AS id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt", body->'prompt'->>'user' AS task FROM swarm_briefs ORDER BY created_at DESC LIMIT 50`);
}

export default (async (ctx) => {
  const id = apiContainer(ctx);
  const apiStart = id === null ? null : apiStartedAt(ctx, id);
  const source = id === null ? null : ctx.docker(["exec", id, "grep", "-E", "VIEW_FIELDS_REQUIRED_FROM =|view_fields_required", SOURCE]);
  const briefs = await readTasks(await ctx.db());
  const since = apiStart === null ? [] : briefs.filter((b) => Date.parse(b.createdAt) >= Date.parse(apiStart));
  return { found: { api: id, apiStartedAt: apiStart, sourceExit: source?.code ?? null, briefsSinceApiStart: since.map((b) => b.id) }, problems: noticeProblems(source, apiStart, briefs) };
}) satisfies VersionCheck;
