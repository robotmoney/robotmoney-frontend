// Generic: restore an encrypted Gate C backup (docs/runbooks/*.md §5) into a
// THROWAWAY local Postgres container. Shared by restore-check.ts (SQL-level
// verification) and stage-rehearsal.ts (boots the real app against it) —
// factored out so both use the exact same restore mechanism instead of two
// copies drifting apart. Touches nothing on production: no network path to
// it at all once the encrypted files are read from disk.
//
// Uses Bun.spawn for docker/gpg/pg_restore/psql — there is no JS-native
// pg_dump-format reader.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
// The SHARED ephemeral-Postgres pin. This file used to own the string; it does
// not any more, because the test harness needs the same one and the two drifted
// (issue #691). Everything about which major and why -alpine is not used lives
// in that module.
import { POSTGRES_IMAGE } from "./postgres-image.ts";
// The SHARED naming scheme. This is a raw `docker run`, so — exactly like
// backend/tests/preload.ts, the other non-compose spawner — it cannot inherit
// labels from a compose file and must stamp them itself. Unlabelled, a smoke-twin is
// invisible to smoke:reap and smoke:clean, which is how a container holding a full
// copy of production ends up living on a host indefinitely.
import {
  dockerLabelFlags,
  resolveStackEnvironment,
  ROLE_LABEL,
  stackLabels,
  stackProjectName,
  TWIN_ROLE,
} from "../stack/naming.ts";

export interface BackupFiles {
  stamp: string;
  dumpEnc: string;
  globalsEnc: string;
  passphraseFile: string;
}

export function resolveBackupFiles(backupDirArg?: string): BackupFiles | { error: string } {
  // Same precedence as rollout-receipt.ts's DEFAULT_BACKUP_DIR: explicit arg,
  // then RM_BACKUP_DIR, then v0.2.2's literal directory for that release only.
  const backupDir =
    backupDirArg ?? (process.env.RM_BACKUP_DIR?.trim() || join(homedir(), "rm-backup-v022"));
  const stampFile = join(backupDir, ".last-stamp");
  if (!existsSync(stampFile)) {
    return { error: `missing ${stampFile} — run §5.1's pg_dump/pg_dumpall first` };
  }
  const stamp = readFileSync(stampFile, "utf8").trim();
  const dumpEnc = join(backupDir, `rm-preupgrade-${stamp}.dump.gpg`);
  const globalsEnc = join(backupDir, `rm-globals-${stamp}.sql.gpg`);
  for (const f of [dumpEnc, globalsEnc]) {
    if (!existsSync(f)) return { error: `missing ${f} — run §5.1's pg_dump/pg_dumpall, then §5.2's gpg` };
  }
  // Called out separately because its absence has a specific, non-obvious
  // cause: encrypting with a bare interactive `gpg --symmetric` (as an early
  // revision of §5.2 showed) leaves no passphrase file, and decryption here
  // is non-interactive by design. The fix is to re-read §5.2, not to guess.
  const passphraseFile = join(backupDir, ".backup-passphrase");
  if (!existsSync(passphraseFile)) {
    return {
      error:
        `missing ${passphraseFile} — decryption here is non-interactive ` +
        `(gpg --batch --passphrase-file). Encrypt per §5.2, which generates this file and ` +
        `passes it to both gpg calls; a bare interactive 'gpg --symmetric' does not create it. ` +
        `If the backup is archived with the passphrase held elsewhere (§5.2 says it should be), ` +
        `restore it to this directory for the duration of this run.`,
    };
  }
  return { stamp, dumpEnc, globalsEnc, passphraseFile };
}

/**
 * Docker's default /dev/shm is 64 MB. Postgres sizes parallel-query shared
 * memory there, and the 2026-09-24 stage twin's api died on `could not resize
 * shared memory segment ... No space left on device` against a 6 GB restore.
 * Production's managed primary has no such cap.
 */
export const SHM_FLAGS = ["--shm-size", "1g"] as const;

export interface RestoredContainer {
  container: string;
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
}

const IMAGE = POSTGRES_IMAGE; // matches production's 18.x major version (server-version check)
const LOCAL_USER = "restore_check";
const LOCAL_DB = "rm_restore_check";

/**
 * Per-run password for the smoke-twin's superuser (docs/runbooks/*.md §5.3b.2 T4).
 *
 * Generated, never a constant. This container holds a COMPLETE copy of
 * production — admin_credential hashes, session tokens, member access keys and
 * emails — so the only thing that made a hardcoded password tolerable was T3's
 * non-routable bind. Two independent controls beat one control propping up
 * another: a leaked or mis-specified bind address should not also hand over a
 * password that is printed in the repo.
 *
 * Never logged. Callers get it on the returned RestoredContainer and pass it
 * through PGPASSWORD / a connection string.
 */
function generateLocalPassword(): string {
  return `rk_${crypto.randomUUID().replaceAll("-", "")}`;
}
// Only these two roles matter to anything downstream (Gate D's rm-worker-role
// check, the role query in §5.3) — the rest of a real globals dump is DO
// Managed Postgres's internal cluster role graph (_doadmin_*, _dodb*,
// doadmin_group, avn_* GUCs), which a vanilla postgres image cannot replicate
// and which nothing here checks anyway. Allowlist rather than fight it line
// by line.
const RESTORE_ROLES = ["rm_readonly", "rm_worker"] as const;

/**
 * PURE. The twin's schedule for the sessions it restored mid-window.
 *
 * A restored dump carries production's open sessions with production's
 * deadlines, up to six hours out. The driver refuses an epoch whose window
 * closes beyond the twin's cadence, so the twin sets its OWN schedule on its
 * OWN copy at boot: any restored `collecting` session whose deadline lies
 * beyond one twin window now closes one twin window from boot. It only moves a
 * deadline EARLIER, never later, and it runs against the restored container,
 * never a deployment's database. (Production's twin did this in v0.5.x.)
 */
export function retimeAdoptedWindowsSql(windowMs: number): string {
  if (!Number.isInteger(windowMs) || windowMs <= 0) throw new Error(`retimeAdoptedWindowsSql needs a positive window, got ${windowMs}`);
  return `UPDATE swarm_sessions SET window_closes_at = now() + interval '${windowMs} milliseconds'
 WHERE state = 'collecting' AND window_closes_at > now() + interval '${windowMs} milliseconds'
 RETURNING id, subject_id, window_closes_at`;
}

/** Apply retimeAdoptedWindowsSql inside the twin's restore container; logs each re-timed session. */
export function retimeAdoptedWindows(container: string, windowMs: number, log: (m: string) => void): number {
  const r = Bun.spawnSync(
    ["docker", "exec", container, "psql", "-U", LOCAL_USER, "-d", LOCAL_DB, "-X", "-A", "-t", "-F", "\t", "-v", "ON_ERROR_STOP=1", "-c", retimeAdoptedWindowsSql(windowMs)],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (r.exitCode !== 0) throw new Error(`twin: re-timing restored open windows failed: ${r.stderr.toString().trim()}`);
  const rows = r.stdout.toString().split("\n").filter((l) => /^[0-9a-f-]{36}\t/.test(l));
  for (const row of rows) {
    const [id, subject, closes] = row.split("\t");
    log(`twin: restored session ${id} (${subject}) was mid-window; its window now closes ${closes} (the twin's ${windowMs / 60_000}-min cadence)`);
  }
  if (rows.length === 0) log("twin: no restored session was mid-window; nothing to re-time");
  return rows.length;
}

/**
 * The smoke-twin's stand-in for the production primary's bootstrap login.
 *
 * WHY THIS EXISTS. The twin restores with `--no-owner --no-privileges` and then
 * migrates as the container SUPERUSER, so it has no ownership topology to
 * change and no privilege constraint while changing it. That makes the
 * rehearsal structurally unable to rehearse the one migration whose entire
 * purpose is ownership and grants (0053) — three separate defects in that file
 * were invisible to the twin, to this suite, and to the live preflight, which
 * audits role STATE read-only and never executes the migration SQL.
 *
 * Reshaping the twin to own its objects under a NON-superuser role, and then
 * pointing MIGRATE_DATABASE_URL at that role, is what makes the boot exercise
 * the path a production cutover actually takes.
 */
export const TWIN_BOOTSTRAP_ROLE = "rm_twin_bootstrap";

/** doadmin's exact production attribute set: rolsuper=false, the rest true. */
const TWIN_BOOTSTRAP_ATTRS = "LOGIN CREATEROLE CREATEDB BYPASSRLS REPLICATION";

/**
 * Give a restored twin production's privilege shape and return the URL a
 * migration run should use.
 *
 * Mirrors the production primary before 0053 has ever run: one non-superuser
 * bootstrap login owning `public` and everything in it, holding ADMIN OPTION on
 * the roles that predate the taxonomy (doadmin holds exactly that on rm_worker
 * and rm_readonly). Extension-owned objects are deliberately left alone — they
 * belong to the extension's lifecycle, and re-owning them fails outright for a
 * non-superuser.
 *
 * Returns the bootstrap URL; the caller sets it as MIGRATE_DATABASE_URL for the
 * boot. DATABASE_URL is untouched, so the running application is unaffected.
 */
// NOT A SMOKE PATH ANY MORE. `bun smoke --local dump` no longer migrates a
// restored copy through this bootstrap login: after the restore, the copy's
// superuser creates the four roles and hands every application object to
// rm_owner (scripts/lib/smoke-database.ts dumpOwnershipSql), rm_owner writes
// `deployment_identity = rehearsal`, and `--migrate` runs as rm_owner under
// the boot's target lock (spec §4.2, §8.5). This reshaping remains for the
// tooling that rehearses 0053 itself (backend/tests/
// twin-production-privilege-shaping.test.ts pins its shape).
export function shapeTwinToProductionPrivileges(
  superuserUrl: string,
  log: (m: string) => void,
): { url: string } | { error: string } {
  const password = `rk_${crypto.randomUUID().replaceAll("-", "")}`;
  // psql, not a postgres client: `scripts/` cannot import backend's `postgres`
  // dependency, and every other database step in this module already shells to
  // psql for exactly that reason.
  const ddl = `
    DROP ROLE IF EXISTS ${TWIN_BOOTSTRAP_ROLE};
    CREATE ROLE ${TWIN_BOOTSTRAP_ROLE} ${TWIN_BOOTSTRAP_ATTRS} PASSWORD '${password}';
    ${RESTORE_ROLES.map((r) => `GRANT ${r} TO ${TWIN_BOOTSTRAP_ROLE} WITH ADMIN OPTION;`).join("\n    ")}
    ALTER SCHEMA public OWNER TO ${TWIN_BOOTSTRAP_ROLE};
    DO $shape$
    DECLARE r record;
    BEGIN
      FOR r IN
        SELECT c.relkind, c.oid::regclass AS object_name
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r','p','S','v','m','f')
          AND (c.relkind <> 'S' OR NOT EXISTS (
            SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a','i')))
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
      LOOP
        EXECUTE format('ALTER %s %s OWNER TO ${TWIN_BOOTSTRAP_ROLE}',
          CASE r.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW'
                         WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'f' THEN 'FOREIGN TABLE'
                         ELSE 'TABLE' END, r.object_name);
      END LOOP;
      FOR r IN
        SELECT p.oid::regprocedure AS object_name
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO ${TWIN_BOOTSTRAP_ROLE}', r.object_name);
      END LOOP;
    END
    $shape$;`;
  const applied = Bun.spawnSync(["psql", "-X", "-v", "ON_ERROR_STOP=1", superuserUrl, "-c", ddl], { stderr: "pipe" });
  if (applied.exitCode !== 0) {
    return { error: `twin privilege shaping failed: ${new TextDecoder().decode(applied.stderr).trim()}` };
  }
  const counted = Bun.spawnSync(
    ["psql", "-X", "-Atc",
      `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND c.relkind IN ('r','p')
         AND pg_get_userbyid(c.relowner) = '${TWIN_BOOTSTRAP_ROLE}'`, superuserUrl],
    { stderr: "pipe" },
  );
  const owned = new TextDecoder().decode(counted.stdout).trim();
  log(`twin reshaped to production privileges: ${TWIN_BOOTSTRAP_ROLE} (NOT superuser) owns ${owned} public table(s)`);
  const u = new URL(superuserUrl);
  u.username = TWIN_BOOTSTRAP_ROLE;
  u.password = password;
  return { url: u.toString() };
}


async function run(cmd: string[], opts: { stdin?: ReadableStream | number; log: (m: string) => void }): Promise<number> {
  const proc = Bun.spawn(cmd, { stdin: opts.stdin ?? "ignore", stdout: "inherit", stderr: "pipe" });
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (stderr.trim()) opts.log(stderr.trim());
  return code;
}

/**
 * Starts the container, loads the allowlisted roles, restores the dump, and
 * returns connection details — WITHOUT tearing anything down. Caller owns the
 * container's lifetime (a SQL-only check can tear down immediately after its
 * queries; a full app boot needs the container alive for much longer) and
 * MUST call teardownContainer() when done, success or failure.
 */
export async function restoreBackupIntoContainer(
  backup: BackupFiles,
  log: (m: string) => void,
  opts: {
    /**
     * Host interface the published port binds to. Default 127.0.0.1: genuinely
     * loopback-only, never reachable off this host regardless of firewall
     * rules. Pass the Docker bridge gateway (e.g. 172.17.0.1) instead ONLY
     * when a sibling container (not this host's own processes) needs to
     * reach it — that address is still not internet-routable, unlike
     * 0.0.0.0, which — because Docker inserts its own iptables rules ahead of
     * ufw/firewalld — CAN end up reachable from outside this host even when
     * the firewall appears to block the port. Never bind 0.0.0.0 here: this
     * container holds a restored copy of production data.
     */
    bindHost?: string;
    /**
     * The compose project this smoke-twin belongs to, when it belongs to one.
     *
     * A `--db smoke-twin` boot passes its smoke project so smoke:down and smoke:clean
     * scope to the smoke-twin like any other container that boot created. A standalone
     * smoke-twin (restore-check.ts) passes nothing and gets its own `smoke-twin` family name
     * — the two must not collide, because a standalone smoke-twin can legitimately run
     * beside a smoke.
     */
    project?: string;
    /**
     * A NAMED volume to hold the restored cluster, created here with the smoke's
     * labels so `smoke:clean` reclaims it by the same label scoping it uses for
     * every other volume a boot creates.
     *
     * Omitted (restore-check.ts) the data lives in the image's ANONYMOUS
     * volume and dies with the container only because teardownContainer()
     * removes it with `-v`, which is right for a check that tears down in a
     * `finally`. A `--db smoke-twin` boot passes one because its contract is the
     * ephemeral-pgdata contract: teardown keeps the data, smoke:clean reclaims it.
     *
     * NOTE the volume must be created BEFORE `docker run`, because a volume
     * auto-created by `-v` carries no labels at all — which is precisely how a
     * copy of production becomes invisible to the tooling meant to reclaim it.
     */
    volume?: string;
  } = {},
): Promise<RestoredContainer | { error: string; container?: string }> {
  const bindHost = opts.bindHost ?? "127.0.0.1";
  const container = `rm-restore-${backup.stamp}-${Math.random().toString(36).slice(2, 8)}`;
  const environment = resolveStackEnvironment(process.env);
  const project = opts.project ?? stackProjectName("smoke-twin", environment);
  // ROLE_LABEL last so it cannot be overridden: the reaper's liveness rule
  // depends on a smoke-twin admitting what it is. See naming.ts's ROLE_LABEL.
  const labels = { ...stackLabels(environment, project), [ROLE_LABEL]: TWIN_ROLE };
  const labelFlags = dockerLabelFlags(labels);
  const volumeArgs: string[] = [];
  if (opts.volume) {
    // SMOKE_VOLUME_LABEL ("robotmoney.smoke=1") is what smoke:clean filters on —
    // docker-compose.yml stamps it on pgdata, and this is the non-compose
    // equivalent. Without it the volume is unreclaimable by the documented path.
    const created = await run(
      ["docker", "volume", "create", "--label", "robotmoney.smoke=1", ...dockerLabelFlags(labels), opts.volume],
      { log },
    );
    if (created !== 0) return { error: `docker volume create ${opts.volume} failed` };
    // MOUNT THE PARENT, not `/var/lib/postgresql/data`. Verified empirically on
    // this host against postgres:18: a volume at .../data makes the entrypoint
    // EXIT 1 rather than merely ignoring it —
    //
    //   "Counter to that, there appears to be PostgreSQL data in:
    //      /var/lib/postgresql/data (unused mount/volume)"
    //
    // PG 18 moved PGDATA into a major-version subdirectory
    // (/var/lib/postgresql/18/docker, docker-library/postgres#1259) so that
    // `pg_upgrade --link` does not cross a mount boundary, and the image treats
    // a mount at the old path as a misconfiguration worth refusing. The
    // documented 18+ configuration is a single mount at /var/lib/postgresql.
    //
    // NOT a contradiction of docker-compose.yml's `pgdata:/var/lib/postgresql/data`:
    // that service is pinned to an OLDER major on purpose (see postgres-image.ts's
    // header — a live data directory cannot be re-read by a different major, which
    // is what the --pg-data resume contract depends on). The smoke-twin has no such
    // constraint: it is restored fresh from a dump every boot.
    volumeArgs.push("-v", `${opts.volume}:/var/lib/postgresql`);
  }
  const localPassword = generateLocalPassword();
  log(`starting throwaway Postgres (${IMAGE})`);
  const runCode = await run(
    [
      "docker",
      "run",
      "-d",
      "--name",
      container,
      "-e",
      `POSTGRES_USER=${LOCAL_USER}`,
      "-e",
      `POSTGRES_PASSWORD=${localPassword}`,
      "-e",
      `POSTGRES_DB=${LOCAL_DB}`,
      "-p",
      `${bindHost}::5432`,
      ...SHM_FLAGS,
      ...labelFlags,
      ...volumeArgs,
      IMAGE,
    ],
    { log },
  );
  if (runCode !== 0) return { error: "docker run failed" };

  const inspect = Bun.spawnSync([
    "docker",
    "inspect",
    "-f",
    '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}',
    container,
  ]);
  const hostPort = new TextDecoder().decode(inspect.stdout).trim();
  log(`listening on ${bindHost}:${hostPort}`);

  const connArgs = [`--host=${bindHost}`, `--port=${hostPort}`, `--username=${LOCAL_USER}`];
  const env = { ...process.env, PGPASSWORD: localPassword };

  // Probe over the SAME path the work below uses: host -> published port ->
  // auth -> a real query. NOT `docker exec ... pg_isready`, which answers a
  // different question and answers it too early: the postgres image's
  // entrypoint runs a TEMPORARY server for initdb (bound inside the container
  // only), shuts it down, then starts the real one. An in-container probe goes
  // green against that temporary server, so the first host-side connection
  // lands in the shutdown window and dies with "server closed the connection
  // unexpectedly". Measured on postgres:18: in-container READY at t=2s,
  // host-side connections not accepted until t=3s.
  log("waiting for readiness");
  let ready = false;
  for (let i = 0; i < 60; i++) {
    const check = Bun.spawnSync(["psql", ...connArgs, `--dbname=${LOCAL_DB}`, "-X", "-Atc", "SELECT 1"], { env });
    if (check.exitCode === 0) {
      ready = true;
      log(`ready after ${i + 1}s`);
      break;
    }
    await Bun.sleep(1000);
  }
  if (!ready) return { error: "Postgres never became ready", container };

  log("loading globals (just the app-relevant roles)");
  const gpgGlobals = Bun.spawn(
    ["gpg", "--batch", "--yes", "--passphrase-file", backup.passphraseFile, "--decrypt", backup.globalsEnc],
    { stdout: "pipe", stderr: "inherit" },
  );
  const grepRoles = Bun.spawn(["grep", "-E", `^(CREATE ROLE|ALTER ROLE) (${RESTORE_ROLES.join("|")})\\b`], {
    stdin: gpgGlobals.stdout,
    stdout: "pipe",
  });
  const psqlGlobals = Bun.spawn(["psql", ...connArgs, `--dbname=${LOCAL_DB}`, "--set", "ON_ERROR_STOP=on", "-f", "-"], {
    stdin: grepRoles.stdout,
    stdout: "inherit",
    stderr: "inherit",
    env,
  });
  const globalsExit = await psqlGlobals.exited;
  log(`globals load exit=${globalsExit}`);
  if (globalsExit !== 0) return { error: "globals load failed", container };

  log("restoring dump");
  // gpg and pg_restore are joined by a kernel pipe inside one bash, so no JS
  // code copies the archive. Both JS pumps failed on stage-2 (Bun 1.3.14):
  // Bun.spawn's `stdin: stream` pump threw an unhandled EPIPE after a
  // successful restore (issue 1178), and node:child_process `.pipe()` into a
  // slow reader dropped the archive's tail, so pg_restore read "end of file"
  // after 21 s on every run. The pipeline's exit status is pg_restore's.
  const pipeline = Bun.spawn(restorePipelineArgv(backup.passphraseFile, backup.dumpEnc, container), {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const restoreExit = await pipeline.exited;
  log(`pg_restore exit=${restoreExit}`);
  if (restoreExit !== 0) return { error: "pg_restore failed", container };

  return {
    container,
    host: bindHost,
    port: Number(hostPort),
    username: LOCAL_USER,
    password: localPassword,
    database: LOCAL_DB,
  };
}

/**
 * Start a smoke-twin container on a volume a PREVIOUS run restored and kept, with no
 * restore (`--local dump --reuse`, runbook R3.8, issue 1174).
 *
 * The cluster already holds the twin's roles and data, and the postgres image
 * ignores POSTGRES_PASSWORD for an initialised data directory, so the password the
 * previous container had is not recoverable from the volume. The restore superuser
 * connects over the container's own local socket (trust, as the image configures
 * it), so this sets a NEW password for it and hands that back, exactly the shape
 * {@link restoreBackupIntoContainer} returns. Never run while another container
 * still mounts the volume: two postgres servers on one data directory are two
 * writers on one cluster (the caller adopts a live holder instead).
 */
export async function restartKeptTwinContainer(opts: {
  volume: string;
  stamp: string;
  project: string;
  bindHost: string;
  log: (m: string) => void;
}): Promise<RestoredContainer | { error: string; container?: string }> {
  const { log } = opts;
  if ((await run(["docker", "volume", "inspect", opts.volume], { log: () => {} })) !== 0) {
    return { error: `the kept volume ${opts.volume} is gone; drop --reuse to restore the dump fresh` };
  }
  const holders = Bun.spawnSync(["docker", "ps", "-q", "--filter", `volume=${opts.volume}`]);
  if (new TextDecoder().decode(holders.stdout).trim() !== "") {
    return { error: `the kept volume ${opts.volume} is still mounted by a running container; stop it first (bun smoke:down), never with -v` };
  }
  const container = `rm-restore-${opts.stamp}-${Math.random().toString(36).slice(2, 8)}`;
  const environment = resolveStackEnvironment(process.env);
  const labels = { ...stackLabels(environment, opts.project), [ROLE_LABEL]: TWIN_ROLE };
  const password = generateLocalPassword();
  log(`starting the kept smoke-twin on volume ${opts.volume} (${IMAGE}, no restore)`);
  const runCode = await run(
    [
      "docker", "run", "-d", "--name", container,
      "-e", `POSTGRES_USER=${LOCAL_USER}`, "-e", `POSTGRES_PASSWORD=${password}`, "-e", `POSTGRES_DB=${LOCAL_DB}`,
      "-p", `${opts.bindHost}::5432`,
      ...SHM_FLAGS, ...dockerLabelFlags(labels),
      "-v", `${opts.volume}:/var/lib/postgresql`,
      IMAGE,
    ],
    { log },
  );
  if (runCode !== 0) return { error: "docker run failed" };

  const portOut = Bun.spawnSync(["docker", "inspect", "-f", '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}', container]);
  const hostPort = new TextDecoder().decode(portOut.stdout).trim();
  const literal = `'${password.replaceAll("'", "''")}'`;
  log("waiting for the kept cluster to accept connections");
  let reset = false;
  for (let i = 0; i < 90 && !reset; i++) {
    const r = Bun.spawnSync(["docker", "exec", container, "psql", "-U", LOCAL_USER, "-d", LOCAL_DB, "-X", "-Atc", `ALTER ROLE ${LOCAL_USER} PASSWORD ${literal}`]);
    if (r.exitCode === 0) reset = true;
    else await Bun.sleep(1000);
  }
  if (!reset) return { error: "the kept cluster never accepted a connection", container };
  const env = { ...process.env, PGPASSWORD: password };
  for (let i = 0; i < 30; i++) {
    const check = Bun.spawnSync(["psql", `--host=${opts.bindHost}`, `--port=${hostPort}`, `--username=${LOCAL_USER}`, `--dbname=${LOCAL_DB}`, "-X", "-Atc", "SELECT 1"], { env });
    if (check.exitCode === 0) {
      log(`kept smoke-twin ready on ${opts.bindHost}:${hostPort}`);
      return { container, host: opts.bindHost, port: Number(hostPort), username: LOCAL_USER, password, database: LOCAL_DB };
    }
    await Bun.sleep(1000);
  }
  return { error: "the kept smoke-twin never became reachable from the host", container };
}

/**
 * The pg_restore that reads the decrypted archive: the RESTORE CONTAINER'S own
 * client, over its local socket, never the host's.
 *
 * A custom-format archive can be read only by a pg_restore at least as new as
 * the pg_dump that wrote it, and `bun smoke:capture` refuses a pg_dump older
 * than the server it dumps (its GUARD 3) — so a real backup is written in the
 * archive format of production's major, and a host whose pg_restore is older
 * refuses it outright ("unsupported version (1.16) in file header": a host
 * pg_restore 16 against an 18 archive, the failure
 * scripts/tests/integration/smoke-dump-lifecycle.test.ts met first). The
 * restore container runs POSTGRES_IMAGE, the pinned production major, so its
 * client reads any archive production can produce. Its local socket trusts the
 * container's own superuser, so no password travels here either.
 */
/**
 * The column option DigitalOcean's managed Postgres attaches to every column it creates, which no other Postgres
 * accepts (issue 1878). Production's v0.13.0 cutover (C05-migrate, 2026-12-14) created the first columns since the
 * cluster gained it, so every dump since carries, after each such table's CREATE TABLE,
 *   ALTER TABLE ONLY public.lobster_coins ALTER COLUMN liquidity_usd SET (pg_attver=911708230552);
 * and postgres:18 refuses it ("unrecognized parameter \"pg_attver\""), which stopped the v0.13.1 stage run's
 * Q03-stage-up and would stop every restore proof (Q16/C03). The option carries no data and changes no query, so the
 * restore drops exactly that statement: a line that sets pg_attver and nothing else. A line that sets it beside
 * another option does not match, so psql refuses it and the restore fails loudly.
 */
export const ATTVER_OPTION_LINE = /^ALTER TABLE ONLY [^ ]+ ALTER COLUMN [^ ]+ SET \(pg_attver=[0-9]+\);$/;
/** The same line as a sed -E address (POSIX ERE): the restore pipeline deletes each line it matches. */
export const ATTVER_SED = "/^ALTER TABLE ONLY [^ ]+ ALTER COLUMN [^ ]+ SET \\(pg_attver=[0-9]+\\);$/d";

/**
 * One bash: `gpg --decrypt <dump> | pg_restore --file=- | sed | psql`, both Postgres clients the restore container's
 * own (above). pg_restore turns the archive into its SQL script, sed drops the pg_attver lines (ATTVER_SED), and psql
 * runs the rest, stopping at the first error (ON_ERROR_STOP, as --exit-on-error stopped the direct restore). The
 * paths, the container, the role, the database and the sed program travel as positional arguments, never spliced into
 * the script. gpg's status is not the verdict (gpg meeting a closed pipe after the restore finished is not a failed
 * restore); pg_restore's, sed's and psql's are, so a cut archive (pg_restore fails) or a refused statement (psql
 * fails) fails the pipeline, and a psql that ran a truncated script cannot pass alone.
 */
export const RESTORE_SCRIPT =
  'gpg --batch --yes --passphrase-file "$1" --decrypt "$2"' +
  ' | docker exec -i "$3" pg_restore --no-owner --no-privileges --file=-' +
  ' | sed -E -e "$6"' +
  ' | docker exec -i "$3" psql --username="$4" --dbname="$5" -X -q -v ON_ERROR_STOP=1 >/dev/null' +
  '; s=("${PIPESTATUS[@]}"); [ "${s[1]}" -eq 0 ] && [ "${s[2]}" -eq 0 ] && [ "${s[3]}" -eq 0 ]';

export function restorePipelineArgv(
  passphraseFile: string,
  dumpEnc: string,
  container: string,
  user: string = LOCAL_USER,
  database: string = LOCAL_DB,
): string[] {
  return ["bash", "-c", RESTORE_SCRIPT, "restore-pipeline", passphraseFile, dumpEnc, container, user, database, ATTVER_SED];
}

/**
 * Remove the restore container AND its anonymous volume. The postgres image
 * declares its data directory a VOLUME, so a container started without a named
 * one (restore-check.ts, stage-rehearsal.ts) keeps its cluster — a complete
 * copy of production — in an anonymous volume that `docker rm -f` alone leaves
 * behind, unlabelled and invisible to smoke:clean. `-v` never removes a NAMED
 * volume, so a `--local dump` boot's labelled volume is still kept for
 * smoke:clean, as its contract says.
 */
export function teardownArgv(container: string): string[] {
  return ["docker", "rm", "-f", "-v", container];
}

export function teardownContainer(container: string, log: (m: string) => void): void {
  log(`cleaning up: docker rm -f -v ${container}`);
  Bun.spawnSync(teardownArgv(container));
}

/**
 * Restore a backup, hand the caller the running smoke-twin, and ALWAYS tear it down.
 *
 * Extracted because restore-check.ts and any future release's equivalent do the
 * identical five things around their own version-specific queries: resolve the
 * files, restore, run something, unwind on failure, tear down in a finally. The
 * failure-path teardown is the part worth centralising — a checker that returns
 * early from the middle of its own try block is exactly how a container holding
 * a copy of production gets left behind.
 *
 * `fn` receives the running container. Its resolved value is returned verbatim;
 * a thrown error propagates AFTER teardown has run.
 *
 * Returns `{ error, code: 2 }` for the could-not-run cases (missing files, a
 * failed restore), matching the exit-code contract the upgrade scripts use:
 * 2 = could not run, distinct from 1 = ran and found a problem.
 */
export async function withSmokeTwinContainer<T>(
  opts: { backupDir?: string; log: (m: string) => void; bindHost?: string; project?: string; volume?: string },
  fn: (restored: RestoredContainer, backup: BackupFiles) => Promise<T>,
): Promise<T | { error: string; code: 2 }> {
  const backup = resolveBackupFiles(opts.backupDir);
  if ("error" in backup) return { error: backup.error, code: 2 };

  const restored = await restoreBackupIntoContainer(backup, opts.log, {
    bindHost: opts.bindHost,
    project: opts.project,
    volume: opts.volume,
  });
  if ("error" in restored) {
    if (restored.container) teardownContainer(restored.container, opts.log);
    return { error: restored.error, code: 2 };
  }

  try {
    return await fn(restored, backup);
  } finally {
    teardownContainer(restored.container, opts.log);
  }
}
