// Q41-vintage-member-keys/C29-vintage-member-keys (PR 1880, issue 1876, migration 0147; tracking issue 1878): the
// vintage freeze no longer reads and dirties a cold ledger page per member. POST /api/analytics/vintages ran 18 to 28 s
// on production after the v0.13.0 api swap, past the 10 s limit; most of it was the members insert, where each run row
// fired two foreign-key checks into source_value_versions (a FOR KEY SHARE row lock on a random heap page) and one
// insert into the partial index analytics_vintage_members_last_version_idx. 0147 (compat: additive) drops both keys and
// that index; the key to analytics_data_vintages stays. Read-only: the ledger and the catalog as rm_readonly. The load
// itself is graded by Q34a-analytics-load-check on stage and by the soak's R8.u on both targets.
//
// WHAT IT REQUIRES:
//   - the ledger records 0147_vintage_members_drop_version_fkeys;
//   - analytics_vintage_members has no foreign key into source_value_versions, and neither
//     analytics_vintage_members_source_value_version_id_fkey nor analytics_vintage_members_last_version_fkey exists;
//   - its foreign key into analytics_data_vintages is still there;
//   - the index analytics_vintage_members_last_version_idx does not exist.
import type { VersionCheck } from "../../version-check.ts";
import { type Db, ledgerProblems, readLedger } from "./_lib.ts";

export const MIGRATION = "0147_vintage_members_drop_version_fkeys.sql";
export const TABLE = "analytics_vintage_members";
export const DROPPED_KEYS = ["analytics_vintage_members_source_value_version_id_fkey", "analytics_vintage_members_last_version_fkey"] as const;
export const DROPPED_INDEX = "analytics_vintage_members_last_version_idx";
export const LEDGER_TABLE = "source_value_versions";
export const KEPT_TABLE = "analytics_data_vintages";

export interface KeysRead {
  readonly ledger: readonly string[];
  /** Whether analytics_vintage_members exists. */
  readonly table: boolean;
  /** Its foreign keys: constraint name to the referenced table. */
  readonly foreignKeys: Readonly<Record<string, string>>;
  /** Its index names. */
  readonly indexes: readonly string[];
}

/** PURE. Why the keys and index are not as 0147 leaves them; empty when they are. */
export function keysProblems(r: KeysRead): string[] {
  const out = ledgerProblems(r.ledger, [MIGRATION]);
  if (!r.table) return [...out, `${TABLE} does not exist`];
  for (const [name, ref] of Object.entries(r.foreignKeys)) if (ref === LEDGER_TABLE) out.push(`${TABLE} still has the foreign key ${name} into ${LEDGER_TABLE}`);
  for (const name of DROPPED_KEYS) if (name in r.foreignKeys && r.foreignKeys[name] !== LEDGER_TABLE) out.push(`${TABLE} still has the constraint ${name}`);
  if (!Object.values(r.foreignKeys).includes(KEPT_TABLE)) out.push(`${TABLE} lost its foreign key into ${KEPT_TABLE}, which 0147 keeps`);
  if (r.indexes.includes(DROPPED_INDEX)) out.push(`the index ${DROPPED_INDEX} still exists`);
  return out;
}

export async function readKeys(db: Db): Promise<KeysRead> {
  const ledger = await readLedger(db);
  const t = await db.query<{ ok: boolean }>(`SELECT to_regclass('public.${TABLE}') IS NOT NULL AS ok`);
  if (t[0]?.ok !== true) return { ledger, table: false, foreignKeys: {}, indexes: [] };
  const fks = await db.query<{ name: string; ref: string }>(
    `SELECT conname AS name, confrelid::regclass::text AS ref FROM pg_constraint WHERE conrelid = 'public.${TABLE}'::regclass AND contype = 'f'`,
  );
  const idx = await db.query<{ name: string }>(`SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' AND tablename = '${TABLE}'`);
  return { ledger, table: true, foreignKeys: Object.fromEntries(fks.map((f) => [f.name, f.ref.replace(/^public\./, "")])), indexes: idx.map((i) => i.name) };
}

export default (async (ctx) => {
  const read = await readKeys(await ctx.db());
  return {
    found: { recorded: read.ledger.filter((m) => m.startsWith("0147")), table: read.table, foreignKeys: read.foreignKeys, indexes: read.indexes },
    problems: keysProblems(read),
  };
}) satisfies VersionCheck;
