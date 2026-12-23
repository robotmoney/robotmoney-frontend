// The pure half of the stage target (scripts/release/stage-target-lib.ts, D61
// rule 2): the env file carries production's key names, a captured globals
// file becomes DigitalOcean's role shape without its superusers, and the `up`
// plan replays the dump's own ledger at the tag and commit production reports,
// with no past-upgrade constant in the tool (issue 1272).
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { parseEnvFile } from "../../lib/env-role.ts";
import {
  bindDatabase,
  composeStageHomeEnv,
  connectionLimitArgs,
  parseConnectionLimitsFlag,
  parseProductionLimits,
  doadminPasswordSql,
  dumpAgeRefusal,
  dumpPlan,
  envKeyNames,
  fingerprintDiff,
  globalsToRoleSql,
  parseRunningVersion,
  pgHbaConf,
  replayMigrationScript,
  restoredProblems,
  productionHostRefusal,
  PRODUCTION_HOST_MARKER,
  removalRefusal,
  stageTargetDirs,
  PROD_HOME_ENV_KEYS,
  STAGE_HOME_ENV_KEYS,
  roleShapeProblems,
  rolePasswordSql,
  STAGE_TARGET,
  portEdit,
  upPlan,
  type StageHomeEnv,
} from "../../release/stage-target-lib.ts";
import { CAPTURE_CHECKOUT, loadTarget } from "../../release/target.ts";
import { RELEASE_REPO_URL } from "../../release/steps.ts";
import { forwardPort, forwardRuns, forwardSshArgv, openForward, processStart, readForward, stopForward, type OpenForwardOptions } from "../../release/stage-forward.ts";
import { controlDown, controlForward, controlUp, pinRunningCheckoutPort, type ControlDeps } from "../../release/stage-target.ts";

const VALUES: StageHomeEnv = {
  rm_app: "app-pw",
  rm_worker: "worker-pw",
  rm_readonly: "ro-pw",
  SWARM_SCHEDULES_ENABLED: "0",
  host: "172.17.0.1",
  port: "25060",
  database: "defaultdb",
  sslmode: "require",
  OPENCODE_API_KEY: "zen-key",
};

/** Production's globals as `bun smoke:capture` wrote them on 2026-10-08 (role catalog only, no passwords). */
const GLOBALS = String.raw`--
\restrict abc
SET default_transaction_read_only = off;
CREATE ROLE _doadmin_managed;
ALTER ROLE _doadmin_managed WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB NOLOGIN NOREPLICATION NOBYPASSRLS;
COMMENT ON ROLE _doadmin_managed IS 'Holds the privileges given to this service''s administrators. Reserved for platform management.';
CREATE ROLE _dodb;
ALTER ROLE _dodb WITH SUPERUSER INHERIT NOCREATEROLE NOCREATEDB LOGIN REPLICATION NOBYPASSRLS;
CREATE ROLE doadmin;
ALTER ROLE doadmin WITH NOSUPERUSER INHERIT CREATEROLE CREATEDB LOGIN REPLICATION BYPASSRLS;
COMMENT ON ROLE doadmin IS 'The primary administrative role for this service, for your own use.';
CREATE ROLE doadmin_group;
ALTER ROLE doadmin_group WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB NOLOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE postgres;
ALTER ROLE postgres WITH SUPERUSER INHERIT CREATEROLE CREATEDB LOGIN REPLICATION BYPASSRLS;
CREATE ROLE rm_app;
ALTER ROLE rm_app WITH NOSUPERUSER NOINHERIT NOCREATEROLE NOCREATEDB LOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE rm_owner;
ALTER ROLE rm_owner WITH NOSUPERUSER NOINHERIT NOCREATEROLE NOCREATEDB NOLOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE rm_readonly;
ALTER ROLE rm_readonly WITH NOSUPERUSER NOINHERIT NOCREATEROLE NOCREATEDB LOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE rm_worker;
ALTER ROLE rm_worker WITH NOSUPERUSER NOINHERIT NOCREATEROLE NOCREATEDB LOGIN NOREPLICATION NOBYPASSRLS;
ALTER ROLE _dodb SET "pgaudit.log" TO 'none';
ALTER ROLE postgres SET default_transaction_isolation TO 'read committed';
GRANT _doadmin_managed TO doadmin_group WITH INHERIT TRUE GRANTED BY postgres;
GRANT doadmin_group TO doadmin WITH ADMIN OPTION, INHERIT TRUE GRANTED BY postgres;
GRANT pg_read_all_stats TO _doadmin_managed WITH ADMIN OPTION, INHERIT TRUE GRANTED BY postgres;
GRANT rm_app TO doadmin WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY postgres;
GRANT rm_app TO doadmin WITH INHERIT TRUE GRANTED BY doadmin;
GRANT rm_owner TO doadmin WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY postgres;
GRANT rm_owner TO doadmin WITH INHERIT TRUE GRANTED BY doadmin;
GRANT rm_readonly TO doadmin WITH ADMIN OPTION, INHERIT TRUE GRANTED BY postgres;
GRANT rm_worker TO doadmin WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY postgres;
GRANT rm_worker TO doadmin WITH INHERIT TRUE GRANTED BY doadmin;
GRANT SET ON PARAMETER "anon.salt" TO doadmin_group WITH GRANT OPTION;
GRANT SET ON PARAMETER "pgaudit.log" TO _doadmin_auditing;
GRANT SET ON PARAMETER session_replication_role TO doadmin_group WITH GRANT OPTION;
\unrestrict abc
`;

describe("the stage target's ~/.env", () => {
  test("its key names are production's less the paid CoinGecko key: no rm_owner line (role-passwords writes it) and never doadmin (D61)", () => {
    const keys = envKeyNames(composeStageHomeEnv(VALUES));
    expect(new Set(keys)).toEqual(new Set(STAGE_HOME_ENV_KEYS));
    expect(keys.length).toBe(STAGE_HOME_ENV_KEYS.length);
    expect(new Set(keys)).toEqual(new Set(PROD_HOME_ENV_KEYS.filter((k) => k !== "COINGECKO_API_KEY")));
    expect(keys).not.toContain("COINGECKO_API_KEY");
    expect(keys).not.toContain("rm_owner");
    expect(keys).not.toContain("doadmin");
  });

  test("it carries the extras the env rewrite (C07-env-rewrite) must move aside", () => {
    const keys = envKeyNames(composeStageHomeEnv(VALUES));
    expect(keys).toContain("SWARM_SCHEDULES_ENABLED");
    expect(keys).toContain("OPENCODE_API_KEY");
    expect(keys).not.toContain("RM_ENV");
    expect(keys).not.toContain("RM_CREDENTIALS");
  });

  test("the repo's own parser reads every value back, the DigitalOcean panel spacing included", () => {
    expect(parseEnvFile(composeStageHomeEnv(VALUES))).toEqual(VALUES);
  });

  test("an empty or multi-line value refuses", () => {
    expect(() => composeStageHomeEnv({ ...VALUES, rm_readonly: "" })).toThrow(/rm_readonly/);
    expect(() => composeStageHomeEnv({ ...VALUES, rm_app: "a\nRM_ENV=prod" })).toThrow(/spans lines/);
  });
});

describe("stage doadmin is stored in no release file (D61, owner 2026-10-08)", () => {
  test("`stage-target doadmin` sets one statement through psql's stdin and prints only the password; up writes doadmin into no file", async () => {
    expect(doadminPasswordSql("p'w")).toBe("ALTER ROLE doadmin PASSWORD 'p''w';\n");
    expect(() => doadminPasswordSql("")).toThrow(/doadmin/);
    const source = await Bun.file(new URL("../../release/stage-target.ts", import.meta.url)).text();
    const doadmin = source.slice(source.indexOf("function remoteDoadmin"), source.indexOf("// The control machine"));
    expect(doadmin).toContain("psql(doadminPasswordSql(password), { secret: true })");
    expect(doadmin).not.toMatch(/writeFileSync|appendFileSync|console\.log|log\(/);
  });
});

describe("role DDL from the captured globals", () => {
  const result = globalsToRoleSql(GLOBALS);

  test("keeps every non-superuser role and leaves out the platform superusers", () => {
    expect(result.roles).toEqual(["_doadmin_managed", "doadmin", "doadmin_group", "rm_app", "rm_owner", "rm_readonly", "rm_worker"]);
    expect(result.skipped.map((s) => s.split(" ")[0])).toEqual(["_dodb", "postgres"]);
    expect(result.sql).not.toMatch(/\bpostgres\b/);
    expect(result.sql).not.toMatch(/_dodb/);
  });

  test("doadmin keeps DigitalOcean's attribute line: CREATEROLE CREATEDB, never SUPERUSER", () => {
    expect(result.sql).toContain("ALTER ROLE doadmin WITH NOSUPERUSER INHERIT CREATEROLE CREATEDB LOGIN REPLICATION BYPASSRLS;");
    expect(result.sql).not.toMatch(/ALTER ROLE \S+ WITH SUPERUSER/);
  });

  test("rm_owner stays NOLOGIN", () => {
    expect(result.sql).toContain("ALTER ROLE rm_owner WITH NOSUPERUSER NOINHERIT NOCREATEROLE NOCREATEDB NOLOGIN NOREPLICATION NOBYPASSRLS;");
  });

  test("doadmin holds ADMIN over each app role; a grant by postgres becomes the bootstrap superuser's", () => {
    for (const r of ["rm_app", "rm_owner", "rm_worker", "rm_readonly"]) {
      expect(result.sql).toMatch(new RegExp(`GRANT ${r} TO doadmin WITH ADMIN OPTION[^;]*;`));
    }
    expect(result.sql).not.toContain("GRANTED BY postgres");
    expect(result.sql).toContain("GRANT rm_owner TO doadmin WITH INHERIT TRUE GRANTED BY doadmin;");
    expect(result.sql).toContain("GRANT pg_read_all_stats TO _doadmin_managed WITH ADMIN OPTION, INHERIT TRUE;");
  });

  test("creation is idempotent and admin grants precede the grants made by doadmin", () => {
    expect(result.sql).toContain("CREATE ROLE rm_owner; EXCEPTION WHEN duplicate_object THEN NULL;");
    const admin = result.sql.indexOf("GRANT rm_app TO doadmin WITH ADMIN OPTION");
    const byDoadmin = result.sql.indexOf("GRANT rm_app TO doadmin WITH INHERIT TRUE GRANTED BY doadmin");
    expect(admin).toBeGreaterThan(-1);
    expect(byDoadmin).toBeGreaterThan(admin);
  });

  test("per-role settings, extension parameters and psql meta-commands are left out", () => {
    expect(result.sql).not.toContain("SET \"pgaudit.log\"");
    expect(result.sql).not.toContain("anon.salt");
    expect(result.sql).not.toContain("\\restrict");
    expect(result.sql).toContain("GRANT SET ON PARAMETER session_replication_role TO doadmin_group WITH GRANT OPTION;");
  });

  test("the passwords are set for the five roles, rm_owner without LOGIN", () => {
    const sql = rolePasswordSql({ doadmin: "a", rm_owner: "b'c", rm_app: "d", rm_worker: "e", rm_readonly: "f" });
    expect(sql).toContain("ALTER ROLE rm_owner PASSWORD 'b''c';");
    expect(sql).not.toMatch(/LOGIN/);
    expect(sql.trim().split("\n")).toHaveLength(5);
  });
});

describe("the checks", () => {
  test("role shape: production's pre-cutover rows pass; a superuser doadmin fails; rm_owner may be either", () => {
    const rows = ["doadmin|f|t|t|t|t", "rm_app|f|f|f|t|t", "rm_owner|f|f|f|f|t", "rm_readonly|f|f|f|t|t", "rm_worker|f|f|f|t|t"].join("\n");
    const admin = "rm_app\nrm_owner\nrm_readonly\nrm_worker\n";
    expect(roleShapeProblems(rows, admin)).toEqual([]);
    expect(roleShapeProblems(rows.replace("doadmin|f", "doadmin|t"), admin)).toEqual(["doadmin rolsuper=true, production has false"]);
    // role-passwords makes production's rm_owner LOGIN before its dump.
    expect(roleShapeProblems(rows.replace("rm_owner|f|f|f|f", "rm_owner|f|f|f|t"), admin)).toEqual([]);
    expect(roleShapeProblems(rows, "rm_app\n")).toHaveLength(3);
  });

  test("restored state: the ledger equals what the replay applied, the identity table exists, TLS on", () => {
    const replayed = ["0001_a.sql", "0002_b.sql"];
    const ok = { ledger: "2", identity_table: "public.deployment_identity", rm_owner_login: "false", doadmin_super: "false", doadmin_createrole: "true", ssl: "on" };
    expect(restoredProblems(ok, replayed, replayed)).toEqual([]);
    expect(restoredProblems({ ...ok, rm_owner_login: "true" }, replayed, replayed)).toEqual([]);
    // red controls: a count that disagrees with the names read, a replayed file the ledger lacks, a missing identity table.
    expect(restoredProblems({ ...ok, ledger: "3" }, replayed, replayed)).toHaveLength(1);
    expect(restoredProblems(ok, replayed, [...replayed, "0003_c.sql"]).join()).toContain("ledger lacks 0003_c.sql");
    expect(restoredProblems({ ...ok, identity_table: "none" }, replayed, replayed).join()).toContain("deployment_identity is absent");
  });

  test("pg_hba: TLS for every network login, never the superuser over the network", () => {
    const hba = pgHbaConf("rm_stage_super");
    expect(hba).toContain("hostnossl all all             all     reject");
    expect(hba).toContain("hostssl all   rm_stage_super   all     reject");
    expect(hba.indexOf("rm_stage_super")).toBeLessThan(hba.indexOf("scram-sha-256"));
  });

  test("fingerprints compare line by line", () => {
    expect(fingerprintDiff("a\nb\n", "b\na")).toEqual({ onlyReference: [], onlyRestored: [] });
    expect(fingerprintDiff("a\nb", "a\nc")).toEqual({ onlyReference: ["b"], onlyRestored: ["c"] });
  });

  test("the exported statements are bound to the target database", () => {
    expect(bindDatabase('ALTER DATABASE "@DATABASE@" OWNER TO doadmin;', "defaultdb")).toBe("ALTER DATABASE defaultdb OWNER TO doadmin;");
  });
});

describe("the replay and the up plan (issue 1272)", () => {
  test("a ledger file runs as the migrate applied it: SET LOCAL ROLE rm_owner from 0054 on", () => {
    expect(replayMigrationScript("0053_database_role_taxonomy.sql", "SELECT 1;")).not.toContain("SET LOCAL ROLE");
    const s = replayMigrationScript("0054_rm_worker_allowlist.sql", "SELECT 1;");
    expect(s.startsWith("SET LOCAL ROLE rm_owner;")).toBe(true);
    expect(s).toContain("INSERT INTO schema_migrations (name) VALUES ('0054_rm_worker_allowlist.sql');");
  });

  const SHA = "a502de30068e0c1cc2e232a76098364e0b709033";
  /** A fixture dump manifest: the dump's ledger in applied order (0081 first at the cutover), and what production reports. */
  const manifest = {
    ledger: ["0001_a.sql", "0002_b.sql", "0081_deployment_identity.sql", "0082_c.sql", "0083_d.sql"],
    running: { commit: SHA, tag: "v0.6.0" },
  };
  const repo = ["0001_a.sql", "0002_b.sql", "0081_deployment_identity.sql", "0082_c.sql", "0083_d.sql", "0084_pending.sql"];

  test("the up plan replays exactly the manifest's filenames, in its order, and detaches at the reported tag", () => {
    const plan = upPlan(manifest, repo);
    expect("errors" in plan).toBe(false);
    if ("errors" in plan) return;
    expect(plan.replay).toEqual(manifest.ledger);
    expect(plan.ref).toBe("v0.6.0");
    expect(plan.commit).toBe(SHA);
    // An untagged boot detaches at the commit.
    const untagged = upPlan({ ...manifest, running: { commit: SHA, tag: null } }, repo);
    expect("errors" in untagged ? undefined : untagged.ref).toBe(SHA);
    // Red controls: a ledger name the running checkout lacks, an empty ledger.
    expect(upPlan({ ...manifest, ledger: [...manifest.ledger, "0999_x.sql"] }, repo)).toHaveProperty("errors");
    expect(upPlan({ ...manifest, ledger: [] }, repo)).toHaveProperty("errors");
    // A skipped number is not judged (D67): the dump's ledger is replayed as it is.
    const skipped = upPlan({ ...manifest, ledger: ["0001_a.sql", "0083_d.sql"] }, repo);
    expect("errors" in skipped ? skipped.errors : skipped.replay).toEqual(["0001_a.sql", "0083_d.sql"]);
  });

  test("/api/version is read for the running commit and tag; a dirty or short commit refuses", () => {
    expect(parseRunningVersion(JSON.stringify({ api: "1.0.0", commit: SHA, tag: "v0.6.0" }))).toEqual({ commit: SHA, tag: "v0.6.0" });
    expect(parseRunningVersion(JSON.stringify({ commit: SHA, tag: null }))).toEqual({ commit: SHA, tag: null });
    expect(parseRunningVersion(JSON.stringify({ commit: `${SHA}+dirty` }))).toHaveProperty("error");
    expect(parseRunningVersion(JSON.stringify({ commit: "abc" }))).toHaveProperty("error");
    expect(parseRunningVersion(null)).toHaveProperty("error");
    expect(parseRunningVersion("<html>")).toHaveProperty("error");
  });

  test("STAGE_TARGET holds no past-upgrade constant: no legacy commit or checkout, no driver log, no fixed migration list", () => {
    const keys = Object.keys(STAGE_TARGET);
    for (const gone of ["legacyCommit", "legacyCheckout", "legacyProject", "driverSession", "driverLog", "checkoutCommit", "baselineFile", "legacyWebPort"]) {
      expect(keys).not.toContain(gone);
    }
    for (const [k, v] of Object.entries(STAGE_TARGET)) {
      expect(Array.isArray(v), k).toBe(false);
      if (typeof v === "string") {
        expect(v, k).not.toMatch(/^[0-9a-f]{40}$/);
        expect(v, k).not.toMatch(/v0\.5\.4|smoke-archive|tmux/);
      }
    }
    expect(STAGE_TARGET.runningCheckout).not.toBe(STAGE_TARGET.checkout);
    expect(STAGE_TARGET.productionOrigin).toBe("https://robotmoney.network");
  });
});

describe("the capture checkout is the release runner's, never the stage target's", () => {
  const keep = [CAPTURE_CHECKOUT.checkout];

  test("the stage target's folders and the capture checkout are distinct, and none holds it", () => {
    const own = [...stageTargetDirs(), STAGE_TARGET.toolDir];
    for (const dir of own) {
      expect(dir).not.toBe(CAPTURE_CHECKOUT.checkout);
      expect(CAPTURE_CHECKOUT.checkout.startsWith(`${dir}/`)).toBe(false);
    }
    expect(STAGE_TARGET.host).toBe(CAPTURE_CHECKOUT.host);
    expect(STAGE_TARGET.repoUrl).toBe(RELEASE_REPO_URL);
    // The clone borrows objects from the capture checkout, the one checkout the host always has.
    expect(STAGE_TARGET.referenceClone).toBe(CAPTURE_CHECKOUT.checkout);
  });

  test("down removes its own folders and refuses the capture checkout", () => {
    expect(stageTargetDirs()).toEqual([STAGE_TARGET.home, STAGE_TARGET.checkout, STAGE_TARGET.runningCheckout]);
    for (const dir of stageTargetDirs()) expect(removalRefusal(dir, keep)).toBeUndefined();
    expect(removalRefusal(CAPTURE_CHECKOUT.checkout, keep)).toBe("refusing to remove /root/rm-capture: not a stage-target path");
    // Everything else under root's home: the home itself, its .env, the dumps, a twin, production's checkouts and state.
    for (const dir of ["/", "/root", "/root/", "/root/.env", "/root/.config", "/root/.local", "/root/.cache", "/root/.bun", "/root/tmp", "/root/rm-backup-prod-20261222T220300Z", "/root/rm-twin-v0140", "/root/rm-0132", PRODUCTION_HOST_MARKER]) {
      expect(removalRefusal(dir, keep), dir).toBe(`refusing to remove ${dir}: not a stage-target path`);
    }
    // No stage-target folder is root's home or holds it.
    for (const dir of stageTargetDirs()) expect(dir, dir).toMatch(/^\/root\/[a-z-]+$/);
    // The keep rule itself: a stage-target folder that held the capture checkout would refuse.
    expect(removalRefusal(STAGE_TARGET.home, [`${STAGE_TARGET.home}/rm-capture`])).toContain("it holds");
  });
});

// ── stage and production both run as root under /root (owner, 2026-12-22) ─────
describe("the stage tool never acts on production's host", () => {
  test("production's smoke state on this machine refuses; the stage host and its twin pass", () => {
    expect(PRODUCTION_HOST_MARKER).toBe("/root/.local/state/robotmoney-smoke/rm_prod");
    expect(productionHostRefusal((p) => p === PRODUCTION_HOST_MARKER)).toContain("it is production's host");
    expect(productionHostRefusal(() => false)).toBeUndefined();
    expect(productionHostRefusal((p) => p === "/root/.local/state/robotmoney-smoke/house_seats_twin" || p === "/root/.env")).toBeUndefined();
  });

  test("the host half checks it before any command", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "release", "stage-target.ts"), "utf8");
    const remote = src.slice(src.indexOf('if (first === "remote")'));
    expect(remote.indexOf("productionHostRefusal(existsSync)")).toBeGreaterThan(0);
    expect(remote.indexOf("productionHostRefusal(existsSync)")).toBeLessThan(remote.indexOf('command === "dump"'));
  });

  test("the stage target's paths and database are its own", () => {
    const [stage, prod] = ["stage", "prod"].map((n) => loadTarget(join(import.meta.dir, "..", "..", "release", "targets", `${n}.json`)));
    expect([stage!.home, stage!.checkout]).toEqual([STAGE_TARGET.home, STAGE_TARGET.checkout]);
    for (const k of ["host", "home", "checkout", "instance", "confirmTarget"] as const) expect(stage![k], k).not.toBe(prod![k]);
  });
});

// ── issue 1514: the stage Postgres carries production's connection limits, so the stage api derives production's budget ──
describe("the stage Postgres's connection limits", () => {
  const health = (budget: unknown) => JSON.stringify({ ok: true, db_pool: { request: {}, batch: {}, budget } });

  test("are read from production's /health db_pool.budget", () => {
    expect(parseProductionLimits(health({ maxConnections: 25, superuserReserved: 3, reserved: 0, headroom: 10, available: 12, guard: 1, request: 6, batch: 5 })))
      .toEqual({ maxConnections: 25, superuserReserved: 3, reserved: 0 });
    // red: no answer, no budget, a budget that cannot be a server's.
    expect(parseProductionLimits(null)).toEqual({ error: "no /health answer" });
    expect(parseProductionLimits("<html>")).toEqual({ error: "/health is not JSON" });
    expect(parseProductionLimits(JSON.stringify({ ok: true, db_pool: null }))).toEqual({ error: "/health carries no db_pool.budget" });
    expect(parseProductionLimits(health({ maxConnections: 3, superuserReserved: 3, reserved: 0 }))).toHaveProperty("error");
    expect(parseProductionLimits(health({ maxConnections: "x", superuserReserved: 3, reserved: 0 }))).toHaveProperty("error");
  });

  test("or set by hand, as <max>/<superuser_reserved>/<reserved>", () => {
    expect(parseConnectionLimitsFlag("25/3/0")).toEqual({ maxConnections: 25, superuserReserved: 3, reserved: 0 });
    expect(parseConnectionLimitsFlag("25")).toHaveProperty("error");
    expect(parseConnectionLimitsFlag("3/3/0")).toHaveProperty("error");
  });

  test("become the Postgres server's settings", () => {
    expect(connectionLimitArgs({ maxConnections: 25, superuserReserved: 3, reserved: 2 }))
      .toEqual(["-c", "max_connections=25", "-c", "superuser_reserved_connections=3", "-c", "reserved_connections=2"]);
  });
});

describe("Q02 reuses a dump at most 24 h old, else captures; up refuses one over 24 h (issue 1701, SR.0)", () => {
  const now = new Date("2026-11-04T12:00:00Z");
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();

  test("dumpPlan reuses the newest dump for 1 h and 23 h old dumps and picks the newer of two", () => {
    expect(dumpPlan([{ dir: "/h/1h", capturedAt: hoursAgo(1) }], now)).toEqual({ action: "reuse", dir: "/h/1h" });
    expect(dumpPlan([{ dir: "/h/23h", capturedAt: hoursAgo(23) }], now)).toEqual({ action: "reuse", dir: "/h/23h" });
    expect(dumpPlan([{ dir: "/h/5h", capturedAt: hoursAgo(5) }, { dir: "/h/2h", capturedAt: hoursAgo(2) }], now)).toEqual({ action: "reuse", dir: "/h/2h" });
  });

  test("dumpPlan captures for an empty list, 24.1 h, no capturedAt, unparseable and future capturedAt", () => {
    expect(dumpPlan([], now)).toEqual({ action: "capture" });
    expect(dumpPlan([{ dir: "/h/a", capturedAt: hoursAgo(24.1) }], now)).toEqual({ action: "capture" });
    expect(dumpPlan([{ dir: "/h/b" }], now)).toEqual({ action: "capture" });
    expect(dumpPlan([{ dir: "/h/c", capturedAt: "not a date" }], now)).toEqual({ action: "capture" });
    expect(dumpPlan([{ dir: "/h/d", capturedAt: hoursAgo(-2) }], now)).toEqual({ action: "capture" });
  });

  test("the Q02 text states the 24 h reuse rule everywhere and never says 'never reuses'", async () => {
    const { readFileSync } = await import("node:fs");
    const { RELEASE_STEPS, stepListHash } = await import("../../release/steps.ts");
    const root = join(import.meta.dir, "../../..");
    const q02 = RELEASE_STEPS.find((st) => st.id === "Q02-dump")!;
    const texts = [
      q02.description,
      readFileSync(join(root, "scripts/release/runbooks/templates/web.yaml"), "utf8").split('id: "Q02-dump"')[1]!.split("cmds:")[0]!,
      readFileSync(join(root, "scripts/release/runbooks/templates/kitchen-sink.yaml"), "utf8").split('id: "Q02-dump"')[1]!.split("cmds:")[0]!,
      readFileSync(join(root, "docs/technical/release-runbooks.md"), "utf8").split("**Stage's starting dump")[1]!.split("### 4.4")[0]!,
      readFileSync(join(root, "scripts/release/stage-target.ts"), "utf8").split("import ")[0]!,
    ];
    for (const t of texts) {
      expect(t).toContain("at most 24");
      expect(t).not.toContain("never reuses");
    }
    expect(stepListHash(RELEASE_STEPS)).toBe(stepListHash(RELEASE_STEPS.map((st) => (st.id === "Q02-dump" ? { ...st, description: "other" } : st))));
  });

  test("dumpAgeRefusal names 24 h for a 25 h old manifest and passes a 23 h old one", () => {
    expect(STAGE_TARGET.maxDumpAgeHours).toBe(24);
    const refusal = dumpAgeRefusal({ capturedAt: hoursAgo(25) }, now);
    expect(refusal).not.toBeNull();
    expect(refusal).toContain("24 h");
    expect(refusal).toContain("25.0 h ago");
    expect(dumpAgeRefusal({ capturedAt: hoursAgo(23) }, now)).toBeNull();
  });

  test("dumpAgeRefusal refuses a manifest with no capturedAt or an unreadable one", () => {
    expect(dumpAgeRefusal({}, now)).toContain("no capturedAt");
    expect(dumpAgeRefusal({ capturedAt: "not a date" }, now)).toContain("no capturedAt");
  });
});

// Issue 1664: only production holds the paid CoinGecko key. Stage boots keyless on the free hosts, so the stage
// server's own .env need not carry the key and the stage ~/.env never gets one.
describe("writeEnvFiles", () => {
  test("succeeds when the stage server's .env has no COINGECKO_API_KEY, and writes no COINGECKO_API_KEY line", async () => {
    const { writeEnvFiles } = await import("../../release/stage-target.ts");
    const dir = mkdtempSync(join(tmpdir(), "rm-stage-target-env-"));
    try {
      const stageDefault = join(dir, "login.env");
      writeFileSync(stageDefault, "OPENCODE_API_KEY=zen-key\n");
      const values = writeEnvFiles(
        { doadmin: "da-pw", rm_owner: "owner-pw", rm_app: "app-pw", rm_worker: "worker-pw", rm_readonly: "ro-pw" },
        stageDefault,
        dir,
      );
      const written = readFileSync(join(dir, ".env"), "utf8");
      expect("COINGECKO_API_KEY" in values).toBe(false);
      expect(written).not.toMatch(/COINGECKO_API_KEY/);
      expect(envKeyNames(written)).toEqual([...STAGE_HOME_ENV_KEYS, "rm_owner"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("still refuses a stage server .env with no OPENCODE_API_KEY", async () => {
    const { writeEnvFiles } = await import("../../release/stage-target.ts");
    const dir = mkdtempSync(join(tmpdir(), "rm-stage-target-env-"));
    try {
      const stageDefault = join(dir, "login.env");
      writeFileSync(stageDefault, "COINGECKO_API_KEY=cg-key\n");
      expect(() =>
        writeEnvFiles({ doadmin: "a", rm_owner: "b", rm_app: "c", rm_worker: "d", rm_readonly: "e" }, stageDefault, dir),
      ).toThrow(/OPENCODE_API_KEY/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── issue 1969: the stage target's own port beside the preview stack ─────────

const FIXTURES = join(import.meta.dir, "..", "fixtures", "release", "v0.13.2");
/** v0.13.2's two files, byte for byte (`git show v0.13.2:<path>`). */
const V0132 = { ports: readFileSync(join(FIXTURES, "ports.ts.txt"), "utf8"), overlay: readFileSync(join(FIXTURES, "docker-compose.stage.yml.txt"), "utf8") };
const REPO = join(import.meta.dir, "..", "..", "..");
const CURRENT = { ports: readFileSync(join(REPO, "scripts/stack/ports.ts"), "utf8"), overlay: readFileSync(join(REPO, "docker-compose.stage.yml"), "utf8") };
const changedLines = (a: string, b: string) => b.split("\n").filter((l, i) => l !== a.split("\n")[i]);

/** A git checkout holding these files, committed. */
function checkout(files: Record<string, string>): { dir: string; git: (...args: string[]) => string; close(): void } {
  const dir = mkdtempSync(join(tmpdir(), "rm-running-checkout-"));
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString();
  };
  git("init", "-q");
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
  git("add", ".");
  git("commit", "-q", "-m", "release");
  return { dir, git, close: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("the running checkout's web port", () => {
  test("v0.13.2's two files: exactly the two pinned-port places change", () => {
    const edit = portEdit(V0132, 28787);
    if (!("kind" in edit) || edit.kind !== "edit") throw new Error("no edit");
    expect(changedLines(V0132.ports, edit.files.ports)).toEqual(["export const STAGE_WEB_PORT = 28787;"]);
    expect(changedLines(V0132.overlay, edit.files.overlay)).toEqual(['    ports: !override ["28787:8080"]']);
  });

  test("on a v0.13.2 checkout the edit leaves git status empty and HEAD where it was, and says what it is", () => {
    const c = checkout({ "scripts/stack/ports.ts": V0132.ports, "docker-compose.stage.yml": V0132.overlay });
    try {
      const head = c.git("rev-parse", "HEAD");
      const done = pinRunningCheckoutPort(c.dir, 28787)!;
      expect(done).toMatchObject({ port: 28787, files: ["scripts/stack/ports.ts", "docker-compose.stage.yml"] });
      expect(done.note).toContain("the running checkout is the previous release with one local port edit");
      expect(done.note).toContain("the release checkout is never edited");
      expect(readFileSync(join(c.dir, "docker-compose.stage.yml"), "utf8")).toContain('["28787:8080"]');
      expect(readFileSync(join(c.dir, "scripts/stack/ports.ts"), "utf8")).toContain("STAGE_WEB_PORT = 28787;");
      // The build identity adds +dirty for any line here (scripts/stack/build-identity.ts).
      expect(c.git("status", "--porcelain")).toBe("");
      expect(c.git("rev-parse", "HEAD")).toBe(head);
      // red control: without skip-worktree the same edit is a dirty checkout.
      c.git("update-index", "--no-skip-worktree", "scripts/stack/ports.ts", "docker-compose.stage.yml");
      expect(c.git("status", "--porcelain")).not.toBe("");
    } finally { c.close(); }
  });

  test("an unknown shape of either file refuses, and nothing is written", () => {
    const shapes = [
      { ...V0132, ports: V0132.ports.replace("= 48787;", "= 48788;") },
      { ...V0132, ports: `${V0132.ports}\nexport const STAGE_WEB_PORT = 48787;\n` },
      { ...V0132, overlay: V0132.overlay.replace('["48787:8080"]', '["48787:8080", "9:9"]') },
      { ...V0132, overlay: `${V0132.overlay}  api:\n    ports: ["1:8787"]\n` },
      { ports: CURRENT.ports, overlay: V0132.overlay },
      { ports: V0132.ports, overlay: CURRENT.overlay },
      { ports: "", overlay: "" },
    ];
    for (const s of shapes) expect(portEdit(s, 28787)).toHaveProperty("error");
    const c = checkout({ "scripts/stack/ports.ts": V0132.ports, "docker-compose.stage.yml": shapes[2]!.overlay });
    try {
      expect(() => pinRunningCheckoutPort(c.dir, 28787)).toThrow("docker-compose.stage.yml has neither the per-instance port nor the one 48787 pin");
      expect(readFileSync(join(c.dir, "scripts/stack/ports.ts"), "utf8")).toBe(V0132.ports);
    } finally { c.close(); }
  });

  test("a checkout with the per-instance port is left alone; one whose own file names another port refuses", () => {
    expect(portEdit(CURRENT, 28787)).toEqual({ kind: "own" });
    const files = (webPort: number) => ({ "scripts/stack/ports.ts": CURRENT.ports, "docker-compose.stage.yml": CURRENT.overlay, "scripts/release/targets/stage.json": JSON.stringify({ webPort }) });
    const same = checkout(files(28787));
    const other = checkout(files(30000));
    try {
      expect(pinRunningCheckoutPort(same.dir, 28787)).toBeNull();
      expect(readFileSync(join(same.dir, "scripts/stack/ports.ts"), "utf8")).toBe(CURRENT.ports);
      expect(() => pinRunningCheckoutPort(other.dir, 28787)).toThrow("serves the stage target on port 30000, not 28787");
    } finally { same.close(); other.close(); }
  });

  test("up edits the running checkout only, before anything boots, and records it in stage-target.json", () => {
    const src = readFileSync(join(REPO, "scripts/release/stage-target.ts"), "utf8");
    expect(src.match(/pinRunningCheckoutPort\((?!dir)[^)]*\)/g)).toEqual(["pinRunningCheckoutPort(T.runningCheckout, T.webPort)"]);
    expect(src).toContain("runningCheckoutPortEdit: portEdited,");
    expect(STAGE_TARGET.webPort).toBe(48787);
  });
});

describe("the control machine's forward to the stage origin", () => {
  const freePort = () => { const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); const p = s.port; s.stop(true); return p; };
  /** Stands in for ssh: serves the port until it is killed. */
  const serve = (port: number) => [process.execPath, "-e", `Bun.serve({ hostname: "127.0.0.1", port: ${port}, fetch: () => new Response("stage") })`];
  const childOf = (pid: number) => Number(readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(" ")[0]);
  const running = (pid: number) => { try { process.kill(pid, 0); return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };
  const answer = (port: number) => fetch(`http://127.0.0.1:${port}/`).then((r) => r.text()).catch(() => "none");

  async function withForward(body: (o: OpenForwardOptions, d: (code: number) => ControlDeps) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "rm-stage-forward-"));
    const port = freePort();
    const o: OpenForwardOptions = { file: join(dir, "stage-forward.json"), host: "stage-host", port, argv: serve(port), pauseSeconds: 1, waitMs: 20_000 };
    try {
      await body(o, (code) => ({ file: o.file, forward: o, remote: () => Promise.resolve(code) }));
    } finally {
      await stopForward(o.file);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("only a loopback origin is forwarded, same port on both ends, over a connection of its own", () => {
    expect(forwardPort(STAGE_TARGET.publicOrigin)).toBe(STAGE_TARGET.webPort);
    expect(forwardPort("https://stage.example.test")).toBeUndefined();
    const argv = forwardSshArgv("h", 28787);
    expect(argv.slice(-3)).toEqual(["-L", "127.0.0.1:28787:127.0.0.1:28787", "h"]);
    for (const opt of ["BatchMode=yes", "ExitOnForwardFailure=yes", "ServerAliveInterval=15", "ControlPath=none"]) expect(argv).toContain(opt);
  });

  test("up opens it after success, it reconnects by itself, and down stops exactly the recorded process and its ssh", async () => {
    await withForward(async (o, d) => {
      const calls: string[] = [];
      const deps: ControlDeps = { ...d(0), remote: (c, a) => { calls.push([c, ...a].join(" ")); return Promise.resolve(0); } };
      expect(await controlUp(["--dump", "newest"], deps)).toBe(0);
      const record = readForward(o.file)!;
      expect(record).toMatchObject({ host: "stage-host", port: o.port });
      expect(forwardRuns(record)).toBe(true);
      expect(await answer(o.port)).toBe("stage");
      // It leads its own process group, so killing the runner's step group never reaches it.
      expect(processStart(record.pid)).toBe(record.start);

      const ssh = childOf(record.pid);
      process.kill(ssh, "SIGKILL");
      for (let i = 0; i < 100 && (running(ssh) || (await answer(o.port)) !== "stage"); i++) await Bun.sleep(100);
      expect(await answer(o.port)).toBe("stage");
      const second = childOf(record.pid);
      expect(second).not.toBe(ssh);

      // A process with the very same command line is not the recorded one.
      const bystander = Bun.spawn(["sh", "-c", 'while :; do sleep 1; done', "stage-forward"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      try {
        expect(await controlDown([], deps)).toBe(0);
        expect(running(record.pid)).toBe(false);
        expect(running(second)).toBe(false);
        expect(running(bystander.pid)).toBe(true);
      } finally { bystander.kill("SIGKILL"); await bystander.exited; }
      expect(existsSync(o.file)).toBe(false);
      expect(await answer(o.port)).toBe("none");
      expect(calls).toEqual(["up --dump newest", "down"]);
    });
  }, 60_000);

  test("forward opens it again; a failed up opens none; a down whose host command throws still closes it", async () => {
    await withForward(async (o, d) => {
      expect(await controlUp([], d(1))).toBe(1);
      expect(readForward(o.file)).toBeNull();
      expect(await controlForward(d(0))).toBe(0);
      const first = readForward(o.file)!;
      expect(await controlForward(d(0))).toBe(0);
      const second = readForward(o.file)!;
      expect(second.pid).not.toBe(first.pid);
      expect(running(first.pid)).toBe(false);
      await expect(controlDown([], { ...d(0), remote: () => Promise.reject(new Error("ssh failed")) })).rejects.toThrow("ssh failed");
      expect(running(second.pid)).toBe(false);
      // A public origin needs none.
      expect(await controlForward({ ...d(0), forward: undefined })).toBe(0);
      expect(readForward(o.file)).toBeNull();
    });
  }, 60_000);

  test("one that cannot open fails with the port, the host and ssh's own words, and leaves nothing behind", async () => {
    await withForward(async (o) => {
      const failing = { ...o, waitMs: 1_500, argv: ["sh", "-c", "echo 'Connection refused' >&2; exit 255"] };
      await expect(openForward(failing)).rejects.toThrow(`the forward of 127.0.0.1:${o.port} to stage-host did not open: the site did not answer through it (Connection refused)`);
      expect(readForward(o.file)).toBeNull();
    });
  }, 30_000);

  test("a port another process holds refuses before the build, and another process's answer never passes for the forward", async () => {
    await withForward(async (o, d) => {
      const other = Bun.serve({ hostname: "127.0.0.1", port: o.port, fetch: () => new Response("not stage") });
      try {
        let built = false;
        const deps: ControlDeps = { ...d(0), remote: () => { built = true; return Promise.resolve(0); } };
        await expect(controlUp([], deps)).rejects.toThrow(`127.0.0.1:${o.port} on this machine is held by a process stage-target did not record, so it cannot forward to stage-host`);
        expect(built).toBe(false);
        await expect(openForward(o)).rejects.toThrow("is held by a process");
      } finally { await other.stop(true); }
    });
  }, 30_000);

  test("a record whose pid now belongs to another process signals nothing", async () => {
    await withForward(async (o) => {
      const other = Bun.spawn(["setsid", "sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      try {
        writeFileSync(o.file, JSON.stringify({ host: "stage-host", port: o.port, pid: other.pid, start: "another-boot:1", openedAt: "x" }));
        expect(await stopForward(o.file)).toContain("no longer runs; nothing signalled");
        expect(running(other.pid)).toBe(true);
      } finally { other.kill("SIGKILL"); await other.exited; }
      writeFileSync(o.file, "{}");
      expect(() => readForward(o.file)).toThrow("is not a forward record");
      rmSync(o.file);
    });
  });
});
