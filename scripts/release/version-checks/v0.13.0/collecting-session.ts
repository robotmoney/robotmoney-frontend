// Q41-collecting-session/C29-collecting-session (PR 1846, issue 1802; tracking issue 1860): while a session collects,
// its public record names who is seated on it and who is still to file. `GET /api/swarm/sessions/:id` carries
// `session.seated` (the frozen roster's non-excused seats, handle and name) and `session.stillToFile` (the seats with
// no final take yet) while the session is `collecting` and has a frozen roster (backend/src/swarm/domain.ts
// withTakes). Read-only: swarm_sessions, swarm_session_members, swarm_members and swarm_recommendations as
// rm_readonly, and one GET through the public origin.
//
// WHAT IT REQUIRES:
//   - a collecting session with a frozen roster exists (the model portfolio convenes daily, so one collects through
//     the soak), and GET /api/swarm/sessions/<its id> answers 200;
//   - session.seated lists exactly the roster's non-excused seats (by handle), each with a name;
//   - session.stillToFile lists exactly the seated members with no final take in that session.
import type { VersionCheck } from "../../version-check.ts";
import { isObject, jsonOf, lit } from "./_ledger.ts";

export interface SeatRead {
  readonly sessionId: string;
  /** The non-excused seats' handles. */
  readonly seats: readonly string[];
  /** The handles among them with a final take. */
  readonly filed: readonly string[];
}

const handlesOf = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((s) => isObject(s) && typeof s.handle === "string" && typeof s.name === "string") ? (v as { handle: string }[]).map((s) => s.handle).sort() : null;

/** PURE. Why the served record does not name the seats and who is still to file; empty when it does. */
export function seatProblems(read: SeatRead | null, res: { status: number; text: string } | null): string[] {
  if (read === null || res === null) return ["no session is collecting with a frozen roster, so the seats a collecting session names cannot be read"];
  const where = `GET /api/swarm/sessions/${read.sessionId}`;
  if (res.status !== 200) return [`${where} answered ${res.status}, not 200`];
  const body = jsonOf<{ session?: Record<string, unknown> }>(res.text);
  const s = body?.session;
  if (!isObject(s)) return [`${where} is not JSON with a session`];
  const out: string[] = [];
  if (s.state !== undefined && s.state !== "collecting") return [`${where} reports state ${JSON.stringify(s.state)}: the session stopped collecting during the check; rerun`];
  const seated = handlesOf(s.seated);
  const still = handlesOf(s.stillToFile);
  const want = [...read.seats].sort();
  const wantStill = want.filter((h) => !read.filed.includes(h));
  if (seated === null) out.push(`${where} carries no seated list of {handle, name}: the api is older than PR 1846`);
  else if (seated.join(",") !== want.join(",")) out.push(`${where} seats ${seated.join(", ") || "nobody"}, the frozen roster seats ${want.join(", ")}`);
  if (still === null) out.push(`${where} carries no stillToFile list of {handle, name}`);
  else if (still.join(",") !== wantStill.join(",")) out.push(`${where} names ${still.join(", ") || "nobody"} still to file, the roster less the final takes is ${wantStill.join(", ") || "nobody"}`);
  return out;
}

export default (async (ctx) => {
  const db = await ctx.db();
  const [session] = await db.query<{ id: string }>(
    `SELECT s.id::text AS id FROM swarm_sessions s
      WHERE s.state = 'collecting' AND EXISTS (SELECT 1 FROM swarm_session_members sm WHERE sm.session_id = s.id AND sm.status <> 'excused')
      ORDER BY s.window_closes_at DESC NULLS LAST, s.id LIMIT 1`,
  );
  if (session === undefined) return { found: { session: null }, problems: seatProblems(null, null) };
  if (!/^[0-9a-f-]{36}$/.test(session.id)) throw new Error(`not a session id: ${session.id}`);
  const res = await ctx.http(`/api/swarm/sessions/${session.id}?rm-v0130-seats=${Date.now()}`);
  const seats = (await db.query<{ handle: string }>(
    `SELECT m.handle FROM swarm_session_members sm JOIN swarm_members m ON m.id = sm.member_id WHERE sm.session_id = ${lit(session.id)} AND sm.status <> 'excused'`,
  )).map((r) => r.handle);
  const filed = (await db.query<{ handle: string }>(
    `SELECT DISTINCT m.handle FROM swarm_recommendations r JOIN swarm_members m ON m.id = r.member_id WHERE r.session_id = ${lit(session.id)} AND r.final`,
  )).map((r) => r.handle);
  const read: SeatRead = { sessionId: session.id, seats, filed };
  return { found: { session: session.id, seats, filed, status: res.status }, problems: seatProblems(read, res) };
}) satisfies VersionCheck;
