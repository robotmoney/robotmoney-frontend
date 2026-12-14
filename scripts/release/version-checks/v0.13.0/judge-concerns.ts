// Q40-judge-concerns/C28-judge-concerns (PR 1847, issue 1803, D102; tracking issue 1860): each judge concern names the
// view it is about. The judge now writes `{ text, about }` (about: "session" or the member ids it concerns); a plain
// string stays the legacy shape (judgements written before 1847, and outside judges still submitting strings). The web
// client must render both: web 0.5.1 coerced a concern to a string and showed `[object Object]` (owner rule
// 2026-12-13: `[object Object]` is always an error), so the served site must be this release's web 0.6.0, whose
// judgements.js reads both shapes through concernText(). Read-only: swarm_session_judgements as rm_readonly, and GETs
// through the public origin after the release's own bundle is live.
//
// WHAT IT REQUIRES:
//   - every stored concern of the newest judgements (up to 500) is a non-empty string or an object whose `text` is a
//     non-empty string and whose `about` is "session" or a non-empty list of non-empty member ids; at least one
//     judgement exists;
//   - GET /api/swarm/sessions/<newest judged session>/judgements answers 200 and every concern it serves has that shape;
//   - /version.json names web WEB_VERSION, and the served /assets/js/app/lib/judgements.js exports concernText() and
//     maps the concerns through it.
import type { VersionCheck } from "../../version-check.ts";
import { isObject, jsonOf } from "./_ledger.ts";

/** The web version this release serves (frontend/package.json at the QA commit). */
export const WEB_VERSION = "0.6.0";
export const JUDGEMENTS_JS = "/assets/js/app/lib/judgements.js";
export const READER_MARKERS = ["export function concernText(", ".map(concernText)"] as const;

/** PURE. Why one stored or served concern is neither shape; null when it is one. */
export function concernProblem(c: unknown): string | null {
  if (typeof c === "string") return c.trim() === "" ? "an empty string concern" : null;
  if (!isObject(c)) return `a concern that is neither a string nor an object: ${JSON.stringify(c)}`;
  if (typeof c.text !== "string" || c.text.trim() === "") return `an object concern with no text: ${JSON.stringify(c)}`;
  if (c.about === "session") return null;
  if (!Array.isArray(c.about) || c.about.length === 0 || !c.about.every((m) => typeof m === "string" && m.trim() !== "")) {
    return `an object concern whose about is neither "session" nor a list of member ids: ${JSON.stringify(c)}`;
  }
  return null;
}

export interface StoredJudgement {
  readonly id: string;
  readonly sessionId: string;
  /** opinion -> release_safety -> concerns, as stored (null when the opinion holds none). */
  readonly concerns: unknown;
}

/** PURE. Why the stored concerns are not each one of the two shapes; empty when they are. */
export function storedProblems(rows: readonly StoredJudgement[]): string[] {
  if (rows.length === 0) return ["swarm_session_judgements holds no judgement, so no concern can be read"];
  const out: string[] = [];
  for (const r of rows) {
    if (r.concerns === null || r.concerns === undefined) continue;
    if (!Array.isArray(r.concerns)) { out.push(`judgement ${r.id}: release_safety.concerns is not a list`); continue; }
    for (const c of r.concerns) {
      const p = concernProblem(c);
      if (p !== null) out.push(`judgement ${r.id}: ${p}`);
    }
  }
  return out;
}

/** PURE. Why the served judgements of one session carry a concern of neither shape; empty when none does. */
export function servedProblems(sessionId: string, res: { status: number; text: string }): string[] {
  const where = `GET /api/swarm/sessions/${sessionId}/judgements`;
  if (res.status !== 200) return [`${where} answered ${res.status}, not 200`];
  const body = jsonOf<{ judgements?: unknown }>(res.text);
  if (body === null || !Array.isArray(body.judgements)) return [`${where} is not JSON with a judgements list`];
  const out: string[] = [];
  for (const j of body.judgements as unknown[]) {
    const rs = isObject(j) ? j.releaseSafety : undefined;
    if (!isObject(rs) || rs.concerns === undefined) continue;
    if (!Array.isArray(rs.concerns)) { out.push(`${where}: releaseSafety.concerns is not a list`); continue; }
    for (const c of rs.concerns) {
      const p = concernProblem(c);
      if (p !== null) out.push(`${where}: ${p}`);
    }
  }
  return out;
}

/** PURE. Why the served site is not web 0.6.0 with the both-shape concern reader; empty when it is. */
export function siteProblems(version: { status: number; text: string }, js: { status: number; text: string }): string[] {
  const out: string[] = [];
  const v = version.status === 200 ? jsonOf<{ version?: unknown }>(version.text) : null;
  if (version.status !== 200) out.push(`/version.json answered ${version.status}, not 200`);
  else if (v === null) out.push("/version.json is not JSON");
  else if (v.version !== WEB_VERSION) out.push(`/version.json names web ${JSON.stringify(v.version ?? null)}, not ${WEB_VERSION}: the served site is not this release's bundle`);
  if (js.status !== 200) out.push(`${JUDGEMENTS_JS} answered ${js.status}, not 200`);
  else for (const m of READER_MARKERS) if (!js.text.includes(m)) out.push(`${JUDGEMENTS_JS} does not carry "${m}": the served site renders an object concern as [object Object]`);
  return out;
}

export default (async (ctx) => {
  const db = await ctx.db();
  const rows = await db.query<StoredJudgement>(
    `SELECT id::text AS id, session_id::text AS "sessionId", opinion -> 'release_safety' -> 'concerns' AS concerns
       FROM swarm_session_judgements ORDER BY id DESC LIMIT 500`,
  );
  const problems = storedProblems(rows);
  const objects = rows.flatMap((r) => (Array.isArray(r.concerns) ? r.concerns : [])).filter(isObject).length;
  const t = Date.now();
  const newest = rows[0];
  let servedStatus: number | null = null;
  if (newest !== undefined) {
    const res = await ctx.http(`/api/swarm/sessions/${encodeURIComponent(newest.sessionId)}/judgements?rm-v0130-concerns=${t}`);
    servedStatus = res.status;
    problems.push(...servedProblems(newest.sessionId, res));
  }
  const version = await ctx.http(`/version.json?rm-v0130-concerns=${t}`);
  const js = await ctx.http(`${JUDGEMENTS_JS}?rm-v0130-concerns=${t}`);
  problems.push(...siteProblems(version, js));
  return { found: { judgementsRead: rows.length, objectConcerns: objects, newestSession: newest?.sessionId ?? null, servedStatus, versionStatus: version.status, judgementsJsStatus: js.status }, problems };
}) satisfies VersionCheck;
