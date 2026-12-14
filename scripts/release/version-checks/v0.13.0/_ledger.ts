// Shared reads of the v0.13.0 version checks (tracking issue 1860): the migration ledger and a table's triggers, as
// rm_readonly, and small JSON helpers. Not a check: version-check.ts runs only the files the runbook's steps name.

export type Db = { query<T>(text: string): Promise<T[]> };

/** PURE. Whether the ledger records a migration, by its file name with or without `.sql`. */
export function ledgerHas(ledger: readonly string[], file: string): boolean {
  return ledger.includes(file) || ledger.includes(file.replace(/\.sql$/, ""));
}

/** PURE. One line per migration the ledger does not record. */
export function ledgerProblems(ledger: readonly string[], files: readonly string[]): string[] {
  return files.filter((f) => !ledgerHas(ledger, f)).map((f) => `the ledger does not record ${f}`);
}

export async function readLedger(db: Db): Promise<string[]> {
  return (await db.query<{ name: string }>("SELECT name FROM schema_migrations")).map((r) => r.name);
}

/** A table's user triggers by name, each with its pg_trigger.tgenabled (`A` is ENABLE ALWAYS, `O` origin, `D` disabled). */
export async function readTriggers(db: Db, table: string): Promise<Record<string, string>> {
  if (!/^[a-z_]+$/.test(table)) throw new Error(`not a table name: ${table}`);
  const rows = await db.query<{ name: string; enabled: string }>(
    `SELECT tgname AS name, tgenabled::text AS enabled FROM pg_trigger WHERE tgrelid = to_regclass('public.${table}') AND NOT tgisinternal`,
  );
  return Object.fromEntries(rows.map((r) => [r.name, r.enabled]));
}

/** PURE. Why the named triggers are not each enabled ALWAYS; empty when they are. */
export function alwaysTriggerProblems(found: Readonly<Record<string, string>>, table: string, names: readonly string[]): string[] {
  const out: string[] = [];
  for (const n of names) {
    if (found[n] === undefined) out.push(`trigger ${n} on ${table} does not exist`);
    else if (found[n] !== "A") out.push(`trigger ${n} on ${table} is enabled ${JSON.stringify(found[n])}, not ALWAYS (A)`);
  }
  return out;
}

/** PURE. A JSON body, or null when it is not JSON. */
export function jsonOf<T = Record<string, unknown>>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A SQL string literal; the checks only quote constants and ids they read back from the database. */
export const lit = (s: string): string => `'${s.replace(/'/g, "''")}'`;
