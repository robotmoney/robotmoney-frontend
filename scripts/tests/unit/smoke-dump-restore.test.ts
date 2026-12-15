// The two defects the first real `bun smoke --local dump` boot met (issue
// #1026, criteria 13 and 76), pinned at the unit level. Each boot-level proof
// is scripts/tests/integration/smoke-dump-lifecycle.test.ts, which restores a
// real gpg-encrypted backup; these are the checkout-only controls that fail on
// the old code without Docker.
//
//   1. scripts/lib/restore-container.ts ran the HOST's pg_restore. A real
//      backup is written by a pg_dump at least as new as production's server
//      (smoke:capture refuses an older client), and a host pg_restore 16
//      refused the 18 archive: "unsupported version (1.16) in file header".
//      The restore now runs the restore container's own client.
//   2. scripts/lib/smoke-database.ts dumpOwnershipSql handed ownership to
//      rm_owner and granted nothing, but a backup carries no privileges
//      (`--no-privileges` at capture and at restore), so the target lock's
//      read as rm_readonly refused: "deployment_identity carries neither a
//      `kind` nor an `identity` column".
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ATTVER_OPTION_LINE, ATTVER_SED, RESTORE_SCRIPT, restorePipelineArgv, teardownArgv } from "../../lib/restore-container.ts";
import { dumpOwnershipSql, TARGET_STATE_TABLES } from "../../lib/smoke-database.ts";

const PASSWORDS = { rm_owner: "o_pw", rm_app: "a_pw", rm_worker: "w_pw", rm_readonly: "r_pw" };

describe("restore-container: the archive is read by the restore container's own pg_restore", () => {
  const C = "rm-restore-20260925T000000Z-abc123";
  test("pg_restore and psql run INSIDE the container (docker exec -i), never as host binaries", () => {
    const argv = restorePipelineArgv("p", "d", C);
    expect(RESTORE_SCRIPT).toContain('docker exec -i "$3" pg_restore ');
    expect(RESTORE_SCRIPT).toContain('docker exec -i "$3" psql ');
    expect(argv[6]).toBe(C);
    // The old code's first word was the host's `pg_restore`.
    expect(RESTORE_SCRIPT).not.toMatch(/\| pg_restore/);
  });

  test("it still restores without owners or privileges and stops on the first error", () => {
    for (const flag of ["--no-owner", "--no-privileges", "ON_ERROR_STOP=1"]) expect(RESTORE_SCRIPT).toContain(flag);
    // Over the container's local socket: no host, port or password travels in the script or argv.
    expect(/--host|--port|PGPASSWORD/.test(RESTORE_SCRIPT)).toBe(false);
    expect(restorePipelineArgv("p", "d", "c", "doadmin", "defaultdb").slice(7, 9)).toEqual(["doadmin", "defaultdb"]);
  });

  test("gpg pipes into pg_restore through one bash pipe, never a JS pump (1178; stage-2 2026-10-06)", () => {
    const argv = restorePipelineArgv("/b/.backup-passphrase", "/b/rm dump.gpg", "c");
    expect(argv.slice(0, 2)).toEqual(["bash", "-c"]);
    expect(argv[2]).toBe(RESTORE_SCRIPT);
    // Paths and the sed program are positional arguments, so a space or quote in them cannot change the script.
    expect(argv.slice(4, 7)).toEqual(["/b/.backup-passphrase", "/b/rm dump.gpg", "c"]);
    expect(argv[9]).toBe(ATTVER_SED);
    expect(argv).toHaveLength(10);
    expect(RESTORE_SCRIPT.startsWith('gpg --batch --yes --passphrase-file "$1" --decrypt "$2" | ')).toBe(true);
    // gpg's status is never the verdict: no pipefail, PIPESTATUS of the three readers instead.
    expect(RESTORE_SCRIPT).not.toContain("pipefail");
    expect(RESTORE_SCRIPT).toContain('[ "${s[1]}" -eq 0 ] && [ "${s[2]}" -eq 0 ] && [ "${s[3]}" -eq 0 ]');
  });

  // Issue 1878: production's columns created since the v0.13.0 cutover carry DigitalOcean's pg_attver option.
  test("the pg_attver line, and only a line that sets pg_attver alone, is dropped", () => {
    const line = "ALTER TABLE ONLY public.lobster_coins ALTER COLUMN liquidity_usd SET (pg_attver=911708230552);";
    expect(ATTVER_OPTION_LINE.test(line)).toBe(true);
    for (const keep of [
      "ALTER TABLE ONLY public.t ALTER COLUMN c SET (n_distinct=-1);",
      "ALTER TABLE ONLY public.t ALTER COLUMN c SET (n_distinct=-1, pg_attver=1);",
      "ALTER TABLE ONLY public.t ALTER COLUMN c SET DEFAULT 0;",
      "CREATE TABLE public.t (pg_attver integer);",
      "1\tALTER TABLE ONLY public.t ALTER COLUMN c SET (pg_attver=1);",
    ]) expect(ATTVER_OPTION_LINE.test(keep), keep).toBe(false);
  });

  // A fake docker on PATH: `exec -i C pg_restore ...` passes the archive through as its SQL script, and
  // `exec -i C psql ...` records what it was given in $OUT and exits $PSQL_EXIT. A fake gpg writes the "archive".
  const fakeTools = (archive: string) => {
    const dir = mkdtempSync(join(tmpdir(), "restore-pipe-"));
    writeFileSync(join(dir, "archive.sql"), archive);
    writeFileSync(join(dir, "gpg"), `#!/bin/bash\ncat "${join(dir, "archive.sql")}"\n`, { mode: 0o755 });
    writeFileSync(join(dir, "docker"), '#!/bin/bash\ncase "$4" in\n  pg_restore) [ -n "$PG_RESTORE_EXIT" ] && { cat >/dev/null; exit "$PG_RESTORE_EXIT"; }; cat ;;\n  psql) cat > "$OUT"; exit "${PSQL_EXIT:-0}" ;;\nesac\n', { mode: 0o755 });
    return dir;
  };
  const run = async (dir: string, env: Record<string, string> = {}) => {
    const out = join(dir, "psql-in.sql");
    const proc = Bun.spawn(restorePipelineArgv("p", "d", "c"), { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, OUT: out, ...env }, stdout: "pipe", stderr: "pipe" });
    const code = await proc.exited;
    let got = "";
    try { got = readFileSync(out, "utf8"); } catch { got = ""; }
    return { code, got };
  };

  test("the pipeline delivers every other line to psql and passes when the readers pass", async () => {
    const body = Array.from({ length: 20000 }, (_, i) => `INSERT INTO t VALUES (${i});`).join("\n");
    const archive = ["CREATE TABLE public.lobster_coins (id integer, liquidity_usd numeric);", "ALTER TABLE ONLY public.lobster_coins ALTER COLUMN liquidity_usd SET (pg_attver=911708230552);", body, ""].join("\n");
    const { code, got } = await run(fakeTools(archive));
    expect(code).toBe(0);
    expect(got).not.toContain("pg_attver");
    expect(got).toContain("CREATE TABLE public.lobster_coins");
    expect(got).toContain("INSERT INTO t VALUES (19999);");
  });

  test("red: a refused statement (psql) or a cut archive (pg_restore) fails the pipeline", async () => {
    expect((await run(fakeTools("SELECT 1;\n"), { PSQL_EXIT: "3" })).code).not.toBe(0);
    expect((await run(fakeTools("SELECT 1;\n"), { PG_RESTORE_EXIT: "1" })).code).not.toBe(0);
  });

  test("teardown removes the container's anonymous data volume with it (-v)", () => {
    expect(teardownArgv("c")).toEqual(["docker", "rm", "-f", "-v", "c"]);
  });
});

describe("dumpOwnershipSql: the runtime roles read the target state the lock reads, and nothing more", () => {
  const sql = dumpOwnershipSql(PASSWORDS, "rm_restore_check");

  test("TARGET_STATE_TABLES is exactly what backend/src/db/target-lock.ts readTargetState reads", () => {
    const source = readFileSync(join(import.meta.dir, "..", "..", "..", "backend", "src", "db", "target-lock.ts"), "utf8");
    const body = source.slice(source.indexOf("async function readIdentity"), source.indexOf("export async function readTargetState("));
    const read = [...body.matchAll(/to_regclass\('(?:public\.)?([a-z_]+)'\)/g)].map((m) => m[1]).sort();
    expect(read).toEqual([...TARGET_STATE_TABLES].sort());
  });

  test("grants SELECT on each target-state table the restored version has, to the two runtime roles in service (not rm_worker, D75)", () => {
    for (const table of TARGET_STATE_TABLES) expect(sql).toContain(`'${table}'`);
    expect(sql).toContain("IF to_regclass('public.' || t) IS NOT NULL THEN");
    expect(sql).toContain("GRANT SELECT ON public.%I TO rm_app, rm_readonly");
    expect(sql).toContain("GRANT USAGE ON SCHEMA public TO rm_app, rm_readonly;");
    expect(sql).not.toMatch(/GRANT[^\n]*rm_worker/);
  });

  test("grants no write, DELETE or TRUNCATE to any runtime role (D55 (6)); every other grant is --migrate's reconciliation", () => {
    const grants = sql.split("\n").filter((l) => /\bGRANT\b/.test(l) && !/^\s*--/.test(l));
    expect(grants.length).toBe(2);
    for (const line of grants) expect(line).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALL|CREATE|TRIGGER|REFERENCES)\b/);
  });

  test("still hands every application object to rm_owner, after the four roles exist", () => {
    expect(sql.indexOf("CREATE ROLE rm_readonly")).toBeGreaterThan(-1);
    expect(sql.indexOf("ALTER SCHEMA public OWNER TO rm_owner")).toBeGreaterThan(sql.indexOf("CREATE ROLE rm_readonly"));
    expect(sql.indexOf("GRANT SELECT ON public.%I")).toBeGreaterThan(sql.indexOf("ALTER SCHEMA public OWNER TO rm_owner"));
  });
});
