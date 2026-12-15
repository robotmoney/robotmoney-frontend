// Q39-view-swing/C27-view-swing (PR 1875, issue 1834, migration 0146; tracking issue 1878): a published session stores
// its views' expected yearly swing, as of the session's day. 0146 adds swarm_sessions.view_swing (jsonb, nullable,
// catalog only; compat: additive). finalizeEpoch writes it in the publishing transaction (backend/src/swarm/view-swing.ts
// recordViewSwing), and contract 0.5.26 serves it as `viewSwing` on a session (null before publication and on a session
// published before the column existed; nothing is backfilled). finalizeEpoch runs in the api, so a session published
// after the api container started on this release's image carries the figures. Read-only: the ledger, the catalog and
// swarm_sessions as rm_readonly, `docker inspect` of the api container, and one GET through the public origin.
//
// WHAT IT REQUIRES:
//   - the ledger records 0146_swarm_session_view_swing, and swarm_sessions has view_swing (jsonb);
//   - every stored view_swing is the shape the contract names: covarianceDate an ISO day or null, current and
//     recommendation a number or null, views an object of numbers, and no figure at all when covarianceDate is null;
//   - every session published at or after the api container's start carries a view_swing (none may be published in the
//     window: the model portfolio convenes once a day, so this part holds only when one did);
//   - GET /api/swarm/sessions/<id> of the newest published session answers 200 and its session carries `viewSwing`, equal
//     to the stored value (null included): an api older than PR 1875 serves no such key.
import type { VersionCheck } from "../../version-check.ts";
import { apiContainer, apiStartedAt, type Db, isObject, ISO_DAY, jsonOf, ledgerProblems, readLedger } from "./_lib.ts";

export const MIGRATION = "0146_swarm_session_view_swing.sql";
export const COLUMN = "view_swing";
export const COLUMN_TYPE = "jsonb";

export interface StoredSession {
  readonly id: string;
  /** published_at as an ISO instant, or null. */
  readonly publishedAt: string | null;
  /** view_swing as JSON text, or null. */
  readonly swing: string | null;
}
export interface SwingRead {
  readonly ledger: readonly string[];
  /** view_swing's information_schema data_type, or null when the column is absent. */
  readonly columnType: string | null;
  /** Every published session, newest publication first. */
  readonly published: readonly StoredSession[];
}

const isNumOrNull = (v: unknown): boolean => v === null || (typeof v === "number" && Number.isFinite(v));

/** PURE. Why one stored or served swing value is not contract 0.5.26's SwarmSessionViewSwing; null when it is. */
export function swingShapeProblem(where: string, v: unknown): string | null {
  if (!isObject(v)) return `${where}: view swing is not an object: ${JSON.stringify(v)}`;
  const { covarianceDate, current, recommendation, views } = v;
  if (!(covarianceDate === null || (typeof covarianceDate === "string" && ISO_DAY.test(covarianceDate)))) return `${where}: covarianceDate ${JSON.stringify(covarianceDate)} is not an ISO day or null`;
  if (!isNumOrNull(current)) return `${where}: current ${JSON.stringify(current)} is not a number or null`;
  if (!isNumOrNull(recommendation)) return `${where}: recommendation ${JSON.stringify(recommendation)} is not a number or null`;
  if (!isObject(views) || Object.values(views).some((x) => typeof x !== "number" || !Number.isFinite(x))) return `${where}: views is not an object of numbers: ${JSON.stringify(views)}`;
  if (covarianceDate === null && (current !== null || recommendation !== null || Object.keys(views).length > 0)) return `${where}: covarianceDate is null but figures are stored`;
  return null;
}

/** PURE. Why the swing is not stored and served as 0146 and PR 1875 define it; empty when it is. */
export function swingProblems(r: SwingRead, apiStart: string | null, served: { status: number; text: string } | null): string[] {
  const out = ledgerProblems(r.ledger, [MIGRATION]);
  if (r.columnType === null) out.push(`swarm_sessions has no column ${COLUMN}`);
  else if (r.columnType !== COLUMN_TYPE) out.push(`swarm_sessions.${COLUMN} is ${r.columnType}, not ${COLUMN_TYPE}`);
  for (const s of r.published) {
    if (s.swing === null) continue;
    const p = swingShapeProblem(`session ${s.id}`, jsonOf(s.swing));
    if (p !== null) out.push(p);
  }
  if (apiStart === null) out.push("the api container's start cannot be read, so the sessions it published cannot be told apart");
  else for (const s of r.published) if (s.publishedAt !== null && Date.parse(s.publishedAt) >= Date.parse(apiStart) && s.swing === null) out.push(`session ${s.id} was published at ${s.publishedAt}, after the api started at ${apiStart}, and stores no view_swing`);

  const newest = r.published[0];
  if (newest === undefined) out.push("no session is published, so no served session can be read");
  else if (served === null) out.push(`GET /api/swarm/sessions/${newest.id} was not read`);
  else if (served.status !== 200) out.push(`GET /api/swarm/sessions/${newest.id} answered ${served.status}, not 200`);
  else {
    const body = jsonOf<{ session?: unknown }>(served.text);
    const session = body !== null && isObject(body.session) ? body.session : null;
    if (session === null) out.push(`GET /api/swarm/sessions/${newest.id} is not JSON with a session`);
    else if (!("viewSwing" in session)) out.push(`GET /api/swarm/sessions/${newest.id}: the session carries no viewSwing: the api is older than PR 1875`);
    else {
      const want = newest.swing === null ? null : jsonOf(newest.swing);
      if (JSON.stringify(session.viewSwing) !== JSON.stringify(want)) out.push(`GET /api/swarm/sessions/${newest.id}: viewSwing ${JSON.stringify(session.viewSwing)} is not the stored ${newest.swing ?? "null"}`);
      if (session.viewSwing !== null) {
        const p = swingShapeProblem(`GET /api/swarm/sessions/${newest.id}`, session.viewSwing);
        if (p !== null) out.push(p);
      }
    }
  }
  return out;
}

export async function readSwing(db: Db): Promise<SwingRead> {
  const ledger = await readLedger(db);
  const cols = await db.query<{ type: string }>(
    `SELECT data_type AS type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'swarm_sessions' AND column_name = '${COLUMN}'`,
  );
  const columnType = cols[0]?.type ?? null;
  const swing = columnType === null ? "NULL::text" : `${COLUMN}::text`;
  const published = await db.query<StoredSession>(
    `SELECT id::text AS id, to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "publishedAt", ${swing} AS swing FROM swarm_sessions WHERE state = 'published' ORDER BY published_at DESC NULLS LAST`,
  );
  return { ledger, columnType, published };
}

export default (async (ctx) => {
  const read = await readSwing(await ctx.db());
  const id = apiContainer(ctx);
  const apiStart = id === null ? null : apiStartedAt(ctx, id);
  const newest = read.published[0];
  const served = newest === undefined ? null : await ctx.http(`/api/swarm/sessions/${newest.id}?rm-v0131-swing=${Date.now()}`);
  const since = apiStart === null ? [] : read.published.filter((s) => s.publishedAt !== null && Date.parse(s.publishedAt) >= Date.parse(apiStart));
  return {
    found: {
      recorded: read.ledger.filter((m) => m.startsWith("0146")), columnType: read.columnType, published: read.published.length,
      withSwing: read.published.filter((s) => s.swing !== null).length, apiStartedAt: apiStart, publishedSinceApiStart: since.map((s) => s.id),
      newest: newest?.id ?? null, servedStatus: served?.status ?? null,
    },
    problems: swingProblems(read, apiStart, served),
  };
}) satisfies VersionCheck;
