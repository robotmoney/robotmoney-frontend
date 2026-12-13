// Q47-coin-liquidity/C35-coin-liquidity (PR 1871, issue 1363, migration 0145; tracking issue 1860): each token reports
// its onchain liquidity. 0145 adds lobster_coins.liquidity_usd (numeric, nullable, catalog only; compat: additive).
// projects.refresh_coins writes it in the same UPDATE as price and market cap, so it shares refreshed_at. Contract
// 0.5.25 serves it as `liquidityUsd` (number or null; null is unknown, never 0) on each GET /api/dashboards/coins row
// (CoinListItem) and on every ProjectCoin of GET /api/projects. Read-only: the ledger, the catalog and lobster_coins as
// rm_readonly, and two GETs through the public origin.
//
// WHAT IT REQUIRES:
//   - the ledger records 0145_lobster_coins_liquidity, and lobster_coins has liquidity_usd (numeric);
//   - no stored liquidity_usd is negative;
//   - GET /api/dashboards/coins answers 200 with a coins list, serves one row per active coin, and every row carries
//     `liquidityUsd` (a finite number >= 0, or null) equal to its row's liquidity_usd when the served refreshedAt is the
//     row's (a refresh between the two reads moves both, so a row the worker rewrote in between is not compared);
//   - GET /api/projects answers 200 with a projects list, and every served coin carries `liquidityUsd` the same way.
// It does not require a non-null value: liquidity fills only when projects.refresh_coins runs on the new image.
import type { VersionCheck } from "../../version-check.ts";
import { type Db, isObject, jsonOf, ledgerProblems, readLedger } from "./_ledger.ts";

export const MIGRATION = "0145_lobster_coins_liquidity.sql";
export const COLUMN = "liquidity_usd";
export const COLUMN_TYPE = "numeric";

export interface CoinRow {
  /** liquidity_usd as text (numeric), or null. */
  readonly liquidity: string | null;
  /** refreshed_at as an ISO instant at milliseconds, or null. */
  readonly refreshedAt: string | null;
}
export interface LiquidityRead {
  readonly ledger: readonly string[];
  /** liquidity_usd's information_schema data_type, or null when the column is absent. */
  readonly columnType: string | null;
  /** Active coin id to its stored liquidity and refresh instant. */
  readonly rows: Readonly<Record<string, CoinRow>>;
  /** Coins (active or not) whose stored liquidity_usd is negative. */
  readonly negative: readonly string[];
}
type Answer = { status: number; text: string };

const sameInstant = (a: unknown, b: string | null): boolean => {
  if (a === null || a === undefined) return b === null;
  if (typeof a !== "string" || b === null) return false;
  return Math.abs(Date.parse(a) - Date.parse(b)) <= 1;
};

/** PURE. Why one served coin's liquidityUsd is not contract 0.5.25's, or not its row's; null when it is. */
export function servedCoinProblem(where: string, c: unknown, rows: LiquidityRead["rows"]): string | null {
  if (!isObject(c) || typeof c.id !== "string") return `${where}: a served coin carries no id: ${JSON.stringify(c)}`;
  if (!("liquidityUsd" in c)) return `${where}: coin ${c.id} carries no liquidityUsd: the api is older than PR 1871`;
  const v = c.liquidityUsd;
  if (v !== null && (typeof v !== "number" || !Number.isFinite(v) || v < 0)) return `${where}: coin ${c.id}'s liquidityUsd is ${JSON.stringify(v)}, not a number >= 0 or null`;
  const row = rows[c.id];
  if (row === undefined || !sameInstant(c.refreshedAt, row.refreshedAt)) return null;
  const want = row.liquidity === null ? null : Number(row.liquidity);
  if (v !== want) return `${where}: coin ${c.id}'s liquidityUsd ${JSON.stringify(v)} is not its row's ${row.liquidity ?? "null"}`;
  return null;
}

/** PURE. Why the liquidity is not stored and served as 0145 and PR 1871 define it; empty when it is. */
export function liquidityProblems(r: LiquidityRead, coins: Answer, projects: Answer): string[] {
  const out = ledgerProblems(r.ledger, [MIGRATION]);
  if (r.columnType === null) out.push(`lobster_coins has no column ${COLUMN}`);
  else if (r.columnType !== COLUMN_TYPE) out.push(`lobster_coins.${COLUMN} is ${r.columnType}, not ${COLUMN_TYPE}`);
  for (const id of r.negative) out.push(`coin ${id}: stored liquidity_usd is negative`);

  if (coins.status !== 200) out.push(`GET /api/dashboards/coins answered ${coins.status}, not 200`);
  else {
    const body = jsonOf<{ coins?: unknown }>(coins.text);
    if (body === null || !Array.isArray(body.coins)) out.push("GET /api/dashboards/coins is not JSON with a coins list");
    else {
      const active = Object.keys(r.rows).length;
      if (body.coins.length !== active) out.push(`GET /api/dashboards/coins serves ${body.coins.length} coin(s), lobster_coins has ${active} active`);
      for (const c of body.coins as unknown[]) {
        const p = servedCoinProblem("GET /api/dashboards/coins", c, r.rows);
        if (p !== null) out.push(p);
      }
    }
  }

  if (projects.status !== 200) out.push(`GET /api/projects answered ${projects.status}, not 200`);
  else {
    const body = jsonOf<{ projects?: unknown }>(projects.text);
    if (body === null || !Array.isArray(body.projects)) out.push("GET /api/projects is not JSON with a projects list");
    else {
      for (const p of body.projects as unknown[]) {
        if (!isObject(p) || !Array.isArray(p.coins)) { out.push(`GET /api/projects: a served project carries no coins list: ${JSON.stringify(isObject(p) ? p.slug ?? p.id : p)}`); continue; }
        for (const c of p.coins as unknown[]) {
          const q = servedCoinProblem(`GET /api/projects (${String(p.slug)})`, c, r.rows);
          if (q !== null) out.push(q);
        }
      }
    }
  }
  return out;
}

export async function readLiquidity(db: Db): Promise<LiquidityRead> {
  const ledger = await readLedger(db);
  const cols = await db.query<{ type: string }>(
    `SELECT data_type AS type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'lobster_coins' AND column_name = '${COLUMN}'`,
  );
  const columnType = cols[0]?.type ?? null;
  if (columnType === null) return { ledger, columnType, rows: {}, negative: [] };
  const rows = await db.query<{ id: string; liquidity: string | null; refreshedAt: string | null; active: boolean }>(
    `SELECT id::text AS id, liquidity_usd::text AS liquidity, to_char(refreshed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "refreshedAt", is_active AS active FROM lobster_coins`,
  );
  return {
    ledger, columnType,
    rows: Object.fromEntries(rows.filter((x) => x.active).map((x) => [x.id, { liquidity: x.liquidity, refreshedAt: x.refreshedAt }])),
    negative: rows.filter((x) => x.liquidity !== null && Number(x.liquidity) < 0).map((x) => x.id),
  };
}

export default (async (ctx) => {
  const read = await readLiquidity(await ctx.db());
  const coins = await ctx.http(`/api/dashboards/coins?rm-v0130-liquidity=${Date.now()}`);
  const projects = await ctx.http(`/api/projects?rm-v0130-liquidity=${Date.now()}`);
  const known = Object.values(read.rows).filter((x) => x.liquidity !== null).length;
  return {
    found: { recorded: read.ledger.filter((m) => m.startsWith("0145")), columnType: read.columnType, activeCoins: Object.keys(read.rows).length, withLiquidity: known, coinsStatus: coins.status, projectsStatus: projects.status },
    problems: liquidityProblems(read, coins, projects),
  };
}) satisfies VersionCheck;
