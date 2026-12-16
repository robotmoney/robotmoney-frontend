// Shared reads of the v0.13.2 version checks (tracking issue 1906): the migration ledger as rm_readonly, the running
// api container, and small JSON helpers. Not a check: version-check.ts runs only the files the runbook's steps name.
import type { VersionCheckContext } from "../../version-check.ts";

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

/** The running api container's id; null when the instance's project runs not exactly one. */
export function apiContainer(ctx: Pick<VersionCheckContext, "docker" | "project">): string | null {
  const ids = ctx.docker(["ps", "--no-trunc", "--filter", `label=com.docker.compose.project=${ctx.project()}`, "--filter", "label=com.docker.compose.service=api", "--format", "{{.ID}}"]).stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  return ids.length === 1 ? ids[0]! : null;
}

/** The api container's start instant (docker's State.StartedAt, an ISO time); null when it cannot be read. */
export function apiStartedAt(ctx: Pick<VersionCheckContext, "docker">, id: string): string | null {
  const r = ctx.docker(["inspect", "--format", "{{.State.StartedAt}}", id]);
  const at = r.stdout.trim();
  return r.code === 0 && !Number.isNaN(Date.parse(at)) ? new Date(Date.parse(at)).toISOString() : null;
}
