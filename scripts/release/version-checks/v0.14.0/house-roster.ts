// Q39-house-roster/C27-house-roster (issue 1961; migrations 0150 and 0151): the twelve house seats are seated on this
// host. Read-only: swarm_members and swarm_member_keys as rm_readonly, and `docker ps`. It selects no key and no token.
//
// WHAT IT REQUIRES of each of the twelve:
//   - a swarm_members row with 0151's id, active, in-house and with 0151's role;
//   - an active key with a bearer hash (prod-init rebind-members wrote it; the migration binds none);
//   - a participant container of the seat's kind in the state `running`. A seat that stops at boot is restarted by
//     Docker, so its state reads `restarting`.
import { PARTICIPANT_KIND_LABEL, PARTICIPANT_LABEL, PARTICIPANT_NAME_LABEL } from "../../../lib/participant-compose.ts";
import type { VersionCheck } from "../../version-check.ts";
import { lit } from "../v0.13.0/_ledger.ts";

export interface Seat { readonly handle: string; readonly id: string; readonly role: "member" | "judge" }
const seat = (handle: string, role: Seat["role"], id: string): Seat => ({ handle, id, role });

/** The seats migration 0151 inserts (the unit test holds this list equal to the migration's). */
export const HOUSE_SEATS: readonly Seat[] = [
  seat("evenfold", "member", "32303794-fa94-4405-a77e-35aaa1e9f3bf"),
  seat("steadyhand", "member", "d2397201-be90-4253-b7c0-75811c4d93d3"),
  seat("ballast", "member", "3e846acb-8b71-4b8f-b81a-2739e02f7a4a"),
  seat("emberline", "member", "037aaa7a-7179-4137-ac5c-b3d1312658fe"),
  seat("stillwater", "member", "4ea0dec7-cee4-4564-a4b8-6636f03374a3"),
  seat("curvewright", "member", "ec912e29-ce46-46c6-b100-3e37bc3351df"),
  seat("hardcap", "member", "a86dd97c-8c36-4b28-987a-b6e032cb08f7"),
  seat("ironoak", "member", "31e58e03-575a-4609-b770-3b707158fd90"),
  seat("dripfeed", "member", "39a81358-7ac6-46f8-9207-926f0d25006c"),
  seat("blazewick", "member", "43e6856d-9e43-46e6-8f4e-280e3a202eb1"),
  seat("ledgerlaw", "judge", "c067d901-8ad2-42ba-9b5f-357d82bd9dbc"),
  seat("touchstone", "judge", "98e3fee3-edde-4dec-9775-f625052c45d6"),
];

export interface SeatRow { readonly id: string; readonly handle: string; readonly role: string; readonly status: string; readonly inHouse: boolean; readonly boundKeys: number }
export interface SeatContainer { readonly name: string; readonly kind: string; readonly state: string }

/** PURE. Why the twelve seats are not seated, each problem naming its seat; empty when they are. */
export function rosterProblems(rows: readonly SeatRow[], containers: readonly SeatContainer[]): string[] {
  const out: string[] = [];
  for (const s of HOUSE_SEATS) {
    const row = rows.find((r) => r.handle === s.handle);
    if (row === undefined) out.push(`${s.handle}: swarm_members has no row for the seat`);
    else {
      if (row.id !== s.id) out.push(`${s.handle}: the row's id is ${row.id}, not migration 0151's ${s.id}`);
      if (row.status !== "active") out.push(`${s.handle}: the member is ${row.status}, not active`);
      if (!row.inHouse) out.push(`${s.handle}: the member is not in-house`);
      if (row.role !== s.role) out.push(`${s.handle}: the member's role is ${row.role}, not ${s.role}`);
      if (row.boundKeys < 1) out.push(`${s.handle}: no active bound key; run prod-init rebind-members, then boot`);
    }
    const kind = s.role === "judge" ? "judge" : "agent";
    const mine = containers.filter((c) => c.name === s.handle && c.kind === kind);
    if (mine.length === 0) out.push(`${s.handle}: no ${kind} container exists`);
    else if (!mine.some((c) => c.state === "running")) out.push(`${s.handle}: its container is ${mine.map((c) => c.state).join(", ")}, not running`);
  }
  return out;
}

export default (async (ctx) => {
  const db = await ctx.db();
  const rows = (await db.query<Omit<SeatRow, "boundKeys"> & { boundKeys: number | string }>(
    `SELECT m.id::text AS id, m.handle, m.role, m.status, m.in_house AS "inHouse",
            (SELECT count(*) FROM swarm_member_keys k WHERE k.member_id = m.id AND k.active AND k.token_hash IS NOT NULL)::int AS "boundKeys"
       FROM swarm_members m WHERE m.handle IN (${HOUSE_SEATS.map((s) => lit(s.handle)).join(", ")}) ORDER BY m.handle`,
  )).map((r) => ({ ...r, boundKeys: Number(r.boundKeys) }));
  const ps = ctx.docker([
    "ps", "-a", "--filter", `label=com.docker.compose.project=${ctx.project()}`, "--filter", `label=${PARTICIPANT_LABEL}=1`,
    "--format", `{{.Label "${PARTICIPANT_NAME_LABEL}"}}\t{{.Label "${PARTICIPANT_KIND_LABEL}"}}\t{{.State}}`,
  ]);
  if (ps.code !== 0) throw new Error(`docker ps failed: ${ps.stderr.trim() || `exit ${ps.code}`}`);
  const containers = ps.stdout.split("\n").filter((l) => l.trim() !== "").map((l) => {
    const [name = "", kind = "", state = ""] = l.split("\t");
    return { name, kind, state: state.trim() };
  });
  return { found: { seats: rows, containers }, problems: rosterProblems(rows, containers) };
}) satisfies VersionCheck;
