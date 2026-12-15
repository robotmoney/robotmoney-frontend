// Q44-member-holdings/C32-member-holdings (PR 1849, issue 1808, migration 0139; tracking issue 1860): a member can
// disclose what it holds. 0139 adds swarm_members.holdings (text) and holdings_set_at (timestamptz), both nullable; every
// set stamps holdings_set_at and clearing holdings clears it. The public member record serves both as `holdings` and
// `holdingsSetAt` (backend/src/swarm/projections.ts toMember). Read-only: the ledger, the catalog and swarm_members as
// rm_readonly, and one GET through the public origin.
//
// WHAT IT REQUIRES:
//   - the ledger records 0139_swarm_member_holdings, and swarm_members has holdings (text) and holdings_set_at
//     (timestamp with time zone);
//   - no member row has holdings without holdings_set_at, or holdings_set_at without holdings;
//   - GET /api/swarm/members answers 200, every served member carries `holdings` (a string or null) and
//     `holdingsSetAt` (a string or null), and each equals the member's row (holdings verbatim, the instant equal).
import type { VersionCheck } from "../../version-check.ts";
import { type Db, isObject, jsonOf, ledgerProblems, readLedger } from "./_ledger.ts";

export const MIGRATION = "0139_swarm_member_holdings.sql";
export const COLUMNS: Readonly<Record<string, string>> = { holdings: "text", holdings_set_at: "timestamp with time zone" };

export interface HoldingsRead {
  readonly ledger: readonly string[];
  /** Column name to its information_schema data_type, for the two columns that exist. */
  readonly columns: Readonly<Record<string, string>>;
  /** Members whose holdings and holdings_set_at disagree on being set. */
  readonly unpaired: readonly string[];
  /** Member id to its stored holdings and holdings_set_at (ISO), every row. */
  readonly rows: Readonly<Record<string, { readonly holdings: string | null; readonly setAt: string | null }>>;
}

/** PURE. Why the disclosure is not stored and served as 0139 and PR 1849 define it; empty when it is. */
export function holdingsProblems(r: HoldingsRead, res: { status: number; text: string }): string[] {
  const out = ledgerProblems(r.ledger, [MIGRATION]);
  for (const [c, type] of Object.entries(COLUMNS)) {
    if (r.columns[c] === undefined) out.push(`swarm_members has no column ${c}`);
    else if (r.columns[c] !== type) out.push(`swarm_members.${c} is ${r.columns[c]}, not ${type}`);
  }
  for (const id of r.unpaired) out.push(`member ${id}: holdings and holdings_set_at disagree on being set`);
  if (res.status !== 200) return [...out, `GET /api/swarm/members answered ${res.status}, not 200`];
  const body = jsonOf<{ members?: unknown }>(res.text);
  if (body === null || !Array.isArray(body.members)) return [...out, "GET /api/swarm/members is not JSON with a members list"];
  if (body.members.length === 0) out.push("GET /api/swarm/members serves no member");
  for (const m of body.members as unknown[]) {
    if (!isObject(m) || typeof m.id !== "string") { out.push(`a served member carries no id: ${JSON.stringify(m)}`); continue; }
    if (!("holdings" in m) || !("holdingsSetAt" in m)) { out.push(`served member ${m.id} carries no holdings or holdingsSetAt: the api is older than PR 1849`); continue; }
    if (m.holdings !== null && typeof m.holdings !== "string") out.push(`served member ${m.id}'s holdings is ${JSON.stringify(m.holdings)}, not a string or null`);
    if (m.holdingsSetAt !== null && typeof m.holdingsSetAt !== "string") out.push(`served member ${m.id}'s holdingsSetAt is ${JSON.stringify(m.holdingsSetAt)}, not a string or null`);
    const row = r.rows[m.id];
    if (row === undefined) continue;
    if ((m.holdings ?? null) !== row.holdings) out.push(`served member ${m.id}'s holdings differ from its row`);
    const at = typeof m.holdingsSetAt === "string" ? Date.parse(m.holdingsSetAt) : null;
    const want = row.setAt === null ? null : Date.parse(row.setAt);
    // The api prints a JS Date (milliseconds) and the row is read at milliseconds: allow the one-millisecond rounding.
    if ((at === null) !== (want === null) || (at !== null && want !== null && Math.abs(at - want) > 1)) out.push(`served member ${m.id}'s holdingsSetAt ${JSON.stringify(m.holdingsSetAt)} is not its row's ${row.setAt ?? "null"}`);
  }
  return out;
}

export async function readHoldings(db: Db): Promise<HoldingsRead> {
  const ledger = await readLedger(db);
  const cols = await db.query<{ name: string; type: string }>(
    `SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'swarm_members' AND column_name IN ('holdings', 'holdings_set_at')`,
  );
  const columns = Object.fromEntries(cols.map((c) => [c.name, c.type]));
  if (Object.keys(columns).length < 2) return { ledger, columns, unpaired: [], rows: {} };
  const rows = await db.query<{ id: string; holdings: string | null; setAt: string | null }>(
    `SELECT id, holdings, to_char(holdings_set_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "setAt" FROM swarm_members`,
  );
  return {
    ledger, columns,
    unpaired: rows.filter((x) => (x.holdings === null) !== (x.setAt === null)).map((x) => x.id),
    rows: Object.fromEntries(rows.map((x) => [x.id, { holdings: x.holdings, setAt: x.setAt }])),
  };
}

export default (async (ctx) => {
  const read = await readHoldings(await ctx.db());
  const res = await ctx.http(`/api/swarm/members?rm-v0130-holdings=${Date.now()}`);
  const disclosed = Object.values(read.rows).filter((x) => x.holdings !== null).length;
  return { found: { recorded: read.ledger.filter((m) => m.startsWith("0139")), columns: read.columns, members: Object.keys(read.rows).length, disclosed, status: res.status }, problems: holdingsProblems(read, res) };
}) satisfies VersionCheck;
