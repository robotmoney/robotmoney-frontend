// PERMANENT GUARD: only `api` carries a database credential — issue #1026 W4,
// and issue 1034 (decision D75), which took the pipeline worker's carve-out away.
//
// AUTHORITY: docs/decisions.md D75, smoke-production-spec.md §7.2, and
// docs/technical/system-scheduler-spec.md §1, §7, §9 and §10.
//
//   §1: the API is "the only running service in this document's scope" that
//    holds a database connection. `system-scheduler`: "**No.** Never."
//
//   §9 (as amended 2026-09-24, D52): "Among the running services this document
//    covers, only the API connects to the database." D52 kept the pipeline
//    worker on rm_worker; D75 (issue 1034) supersedes that carve-out: the
//    pipeline worker reaches the database only through /api/pipeline/**.
//
//   §10, as D75 leaves it: no service other than `api` carries a database
//    credential in any composition — DATABASE_URL, WORKER_DATABASE_URL, a PG*
//    connection key, a postgres:// value or a pool setting — asserted by
//    rendering the compose config.
//
// ─────────────────────────────────────────────────────────────────────────────
// WHAT THIS REPLACES
// ─────────────────────────────────────────────────────────────────────────────
//
// The removed swarm worker lane held a database credential AND a model key,
// and ran the consensus judge on a cron. Both are gone: the clock is
// `system-scheduler`,
// which holds one API token, and the judge is a participant container holding
// its own model key. This file is what stops either coming back — not as a
// one-off check at the end of the removal, but permanently.
//
// ─────────────────────────────────────────────────────────────────────────────
// WHY THE EXCEPTION LIST IS NAMED, AND WHY IT IS SHORT
// ─────────────────────────────────────────────────────────────────────────────
//
// D52 carved out ONE worker — the pipeline worker — and D75 took it back, so no
// worker is exempt. A wildcard for `worker-*` would have been a silent
// extension; each exempt service is named, with its reason, and `EXEMPT` is
// asserted to contain nothing that is not in the rendered configuration — a
// stale exemption is itself a finding.
//
// THERE IS NO UNLANDED-REMOVAL EXEMPTION ANY MORE. The research worker lane and
// its `worker-research` service were removed (issue #1026 wave 6, P1), so the
// one entry that used to be carried here with `smoke-production-spec.md` §7.2's
// "the research worker lane ... is removed" as its reason is gone, and the
// "stale exemption" test below is what would say so if it came back.
//
// ─────────────────────────────────────────────────────────────────────────────
// WHY THE DECLARATION IS THE FINDING, NOT THE VALUE
// ─────────────────────────────────────────────────────────────────────────────
//
// `docker compose config --env-file /dev/null` resolves `${DATABASE_URL}` to
// the empty string, so a rendered value proves nothing about production. What
// the rendering DOES show is which services the compose files hand the variable
// to at all — through an anchor, an `x-` extension, an overlay or directly —
// and that is the credential boundary. An empty value today is a populated one
// on the host that sets it.
//
// Docker is a hard dependency of this repo's test harness. A missing docker CLI
// fails the rendered cases loudly rather than skipping, per the test-coverage
// policy; the detector is a pure function, so its own cases and the red control
// still run and still prove it works.
import { beforeAll, describe, expect, test } from "bun:test";
import { dirname, join, relative } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { instancePaths, TOKEN_FILE_NAME } from "../../lib/smoke-state.ts";
import { DB_CREDENTIAL_KEYS, looksLikeConnectionString } from "../../lib/db-credential-keys.ts";
import { credentialFile, entriesOf, writeParticipantOverlay } from "./participant-fixture.ts";

const repoRoot = join(import.meta.dir, "../../..");

// The instance a boot hands compose (smoke spec §1.1). Its directory holds
// role-passwords.json and every service token; the scheduler may see only its
// own token directory inside it (criterion 113).
const INSTANCE_PATHS = instancePaths(join(tmpdir(), "rm-no-db-credential-state"), "rm_local_nodbcred");

export interface ComposeServiceLike {
  environment?: Record<string, string | null> | string[];
  env_file?: string | string[];
}

export interface ComposeConfigLike {
  services?: Record<string, ComposeServiceLike | undefined>;
}

// ─────────────────────────────────────────────────────────────────────────────
// The detector
// ─────────────────────────────────────────────────────────────────────────────

// THE CREDENTIAL LIST IS THE ONE THE RUNTIME REFUSES BY. Environment names that
// hand a service a client credential for the database, and the connection-string
// shape under any name, come from scripts/lib/db-credential-keys.ts — the same
// module a participant's startup check (scripts/agent/participant/main.ts)
// refuses by — so this compose guard and that runtime guard can never disagree
// about what a database credential is. `POSTGRES_PASSWORD` is NOT on it: it is
// the server's own initialization variable on the `postgres` service.
export { DB_CREDENTIAL_KEYS, looksLikeConnectionString };

export interface CredentialFinding {
  service: string;
  key: string;
  reason: "declared_credential_key" | "connection_or_pool_key" | "connection_string_value";
}

function normaliseEnvironment(env: ComposeServiceLike["environment"]): Record<string, string | null> {
  if (!env) return {};
  if (Array.isArray(env)) {
    const out: Record<string, string | null> = {};
    for (const entry of env) {
      const eq = entry.indexOf("=");
      if (eq === -1) out[entry] = null;
      else out[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return out;
  }
  return env;
}

/**
 * Every service in a parsed configuration that is handed a database credential.
 *
 * Pure: no Docker, no I/O. That is what lets the fixture cases below prove the
 * detector works even where Docker cannot be reached, and what lets the red
 * control plant a violation without touching a tracked file.
 */
export function findDatabaseCredentials(cfg: ComposeConfigLike): CredentialFinding[] {
  const out: CredentialFinding[] = [];
  for (const [service, def] of Object.entries(cfg.services ?? {})) {
    const env = normaliseEnvironment(def?.environment);
    for (const [key, value] of Object.entries(env)) {
      if ((DB_CREDENTIAL_KEYS as readonly string[]).includes(key)) {
        out.push({ service, key, reason: "declared_credential_key" });
        continue;
      }
      // A libpq connection key (PGHOST, PGDATABASE, …) or a pool setting
      // (PG_POOL_MAX, PG_REQUEST_POOL_MAX, …): only a process that opens a
      // pool reads one (issue 1034).
      if (/^PG/.test(key)) {
        out.push({ service, key, reason: "connection_or_pool_key" });
        continue;
      }
      if (looksLikeConnectionString(value)) {
        out.push({ service, key, reason: "connection_string_value" });
      }
    }
  }
  return out.sort((a, b) => `${a.service}${a.key}`.localeCompare(`${b.service}${b.key}`));
}

/**
 * The services allowed to hold one, each with the clause that allows it.
 *
 * Nothing else may be added here without amending §9, which is the point of
 * spelling the reason out beside the name.
 */
export const EXEMPT: Record<string, string> = {
  api: "§1 and D75: the API is the only service that holds a database connection",
  migrate: "a one-shot migration runner, not a running service; it exists to hold rm_owner for one command",
  "csvb-backup":
    "D82 (amends D75): the scheduled archive backup reads the READ REPLICA as rm_readonly through a read-only FILE " +
    "(replica.env), never through an environment key, a URL or another role. Its environment carries none of the keys " +
    "this detector looks for, and the test below asserts exactly that",
};

/**
 * Exemptions that exist only because a removal has not happened yet. Empty since
 * the research lane's removal landed (issue #1026 wave 6, P1); it is kept as an
 * asserted-empty set so a future one has to be added on purpose, with a reason.
 */
export const UNLANDED_REMOVALS: readonly string[] = [];

/** Whether a bind mount of `source` exposes `file`: the file is the source or lies below it. */
export function mountReaches(source: string, file: string): boolean {
  if (source === "") return false;
  const rel = relative(source, file);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

// ─────────────────────────────────────────────────────────────────────────────
// Rendering
// ─────────────────────────────────────────────────────────────────────────────

function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "COMPOSE_FILE" || k === "COMPOSE_PROJECT_NAME") continue;
    env[k] = v;
  }
  env.SMOKE_PROJECT = "no-db-credential-test";
  env.RM_STACK_ENV_CLASS = "local";
  env.RM_STACK_ENV_HASH = "nodbcred000";
  // Required, with no fallback, by docker-compose.yml.
  env.RM_INSTANCE = "rm_local_nodbcred";
  env.RM_STATIC_WEB_PORT = "48787"; // the stage overlay requires it
  env.RM_INSTANCE_STATE_DIR = INSTANCE_PATHS.dir;
  env.WEB_PORT = "18788";
  env.POSTGRES_PORT = "15433";
  return env;
}

const BASE = ["docker-compose.yml"] as const;
const STAGE = ["docker-compose.yml", "docker-compose.stage.yml"] as const;

interface Composition {
  label: string;
  files: readonly string[];
  profiles: readonly string[];
}

/** The profiles a file set declares, as `docker compose config --profiles` lists them. */
function profilesOf(files: readonly string[]): string[] {
  const r = Bun.spawnSync(
    ["docker", "compose", "--env-file", "/dev/null", ...files.flatMap((f) => ["-f", f]), "config", "--profiles"],
    { cwd: repoRoot, env: baseEnv(), stdout: "pipe", stderr: "pipe" },
  );
  if (r.exitCode !== 0) {
    throw new Error(`docker compose config --profiles failed for [${files.join(" ")}]: ${new TextDecoder().decode(r.stderr)}`);
  }
  return new TextDecoder().decode(r.stdout).split("\n").map((l) => l.trim()).filter(Boolean).sort();
}

/**
 * Every composition this repo boots: the base file (the smoke overlay is gone),
 * and the stage overlay `--static-port` adds — each by default
 * and under every profile compose says it declares. "Any rendered compose
 * config" (criterion 101) is only true of the configs actually rendered here.
 */
// The participant services a boot starts (smoke spec §6.2), rendered by the
// boot's own renderer: a participant holds no database credential (§7.2), so it
// is judged here like every other service and is on no exemption list.
const PARTICIPANTS = writeParticipantOverlay(entriesOf(credentialFile(["athena", "noop-analyst", "robot-money"], ["themis"]))).overlay;

const COMPOSITIONS: readonly Composition[] = [
  { label: "base (docker-compose.yml)", files: BASE },
  { label: "base + stage", files: STAGE },
  { label: "base + participants (rendered)", files: [...BASE, PARTICIPANTS] },
].flatMap(({ label, files }) => [
  { label, files, profiles: [] },
  ...profilesOf(files).map((p) => ({ label: `${label} [profile ${p}]`, files, profiles: [p] })),
]);

function renderCompose(files: readonly string[], profiles: readonly string[]): string {
  const r = Bun.spawnSync(
    [
      "docker", "compose", "--env-file", "/dev/null",
      ...profiles.flatMap((p) => ["--profile", p]),
      ...files.flatMap((f) => ["-f", f]),
      "config", "--format", "json",
    ],
    { cwd: repoRoot, env: baseEnv(), stdout: "pipe", stderr: "pipe" },
  );
  if (r.exitCode !== 0) {
    throw new Error(
      `docker compose config failed (exit ${r.exitCode}) for [${files.join(" ")}]: ` +
        new TextDecoder().decode(r.stderr),
    );
  }
  return new TextDecoder().decode(r.stdout);
}

const renderCache = new Map<string, string>();

function composeConfig(files: readonly string[], profiles: readonly string[]): ComposeConfigLike {
  const key = JSON.stringify({ files: [...files], profiles: [...profiles] });
  let json = renderCache.get(key);
  if (json === undefined) {
    json = renderCompose(files, profiles);
    renderCache.set(key, json);
  }
  return JSON.parse(json) as ComposeConfigLike;
}

beforeAll(() => {
  // One render per argument set, ahead of the bodies, so no test waits on Docker.
  for (const { files, profiles } of COMPOSITIONS) composeConfig(files, profiles);
});

// ─────────────────────────────────────────────────────────────────────────────
// The rendered assertions
// ─────────────────────────────────────────────────────────────────────────────

describe("only the named services carry a database credential (§9, §10)", () => {
  test("the rendered participants are all there, and not one of them carries a database credential (§7.2)", () => {
    const cfg = composeConfig([...BASE, PARTICIPANTS], []);
    const participants = Object.keys(cfg.services ?? {}).filter((n) => n.startsWith("participant-")).sort();
    expect(participants).toEqual(["participant-agent-athena", "participant-agent-noop-analyst", "participant-agent-robot-money", "participant-judge-themis"]);
    expect(findDatabaseCredentials(cfg).filter((f) => f.service.startsWith("participant-"))).toEqual([]);
  });

  for (const { label, files, profiles } of COMPOSITIONS) {
    test(`${label}: every finding is a named exception`, () => {
      const findings = findDatabaseCredentials(composeConfig(files, profiles));
      const unexpected = findings.filter((f) => !(f.service in EXEMPT));
      expect(
        unexpected.map((f) => `${f.service} carries ${f.key} (${f.reason})`),
      ).toEqual([]);
    });
  }

  test("`system-scheduler` exists and carries NO database credential of any kind", () => {
    const cfg = composeConfig(BASE, []);
    const service = cfg.services?.["system-scheduler"];
    expect({ present: service !== undefined }).toEqual({ present: true });
    const findings = findDatabaseCredentials({ services: { "system-scheduler": service } });
    expect(findings).toEqual([]);
  });

  test("`system-scheduler` carries its API token as a FILE path and nothing else secret (§7, smoke §3)", () => {
    const env = normaliseEnvironment(composeConfig(BASE, []).services?.["system-scheduler"]?.environment);
    expect(Object.keys(env)).toContain("SCHEDULER_TOKEN_FILE");
    // §7: "It signs nothing … It calls no model … It holds no Docker socket."
    for (const forbidden of ["OPENCODE_API_KEY", "RM_CREDENTIALS", "RM_MEMBER_TOKEN", "ADMIN_TOKEN"]) {
      expect({ forbidden, present: forbidden in env }).toEqual({ forbidden, present: false });
    }
  });

  // Criterion 101: "its service carries ONLY the API URL and its token file".
  // Asserted as the EXACT key set and the EXACT mount list, in every
  // composition, rather than as the absence of a few named keys — a new key of
  // any name is a new thing the clock holds, and must be argued for here.
  test("`system-scheduler`'s environment is exactly its API URL, its token file and its health port — in every composition", () => {
    for (const { label, files, profiles } of COMPOSITIONS) {
      const env = normaliseEnvironment(composeConfig(files, profiles).services?.["system-scheduler"]?.environment);
      expect({ label, keys: Object.keys(env).sort() }).toEqual({
        label,
        keys: ["SCHEDULER_API_URL", "SCHEDULER_HEALTH_PORT", "SCHEDULER_TOKEN_FILE"],
      });
      expect({ label, url: env.SCHEDULER_API_URL }).toEqual({ label, url: "http://api:8787" });
    }
  });

  test("`system-scheduler` mounts exactly ONE volume, read-only: its OWN token directory, never the instance directory", () => {
    for (const { label, files, profiles } of COMPOSITIONS) {
      const svc = composeConfig(files, profiles).services?.["system-scheduler"];
      const volumes = (svc as { volumes?: Array<{ source?: string; target?: string; read_only?: boolean }> } | undefined)?.volumes ?? [];
      expect({ label, count: volumes.length }).toEqual({ label, count: 1 });
      expect({ label, source: volumes[0]?.source, target: volumes[0]?.target, readOnly: volumes[0]?.read_only }).toEqual({
        label,
        source: INSTANCE_PATHS.tokenDirs["system-scheduler"],
        target: "/run/rm-token",
        readOnly: true,
      });
      // …and the token file it names is the one file in that mount.
      const env = normaliseEnvironment(svc?.environment);
      expect({ label, tokenFile: env.SCHEDULER_TOKEN_FILE }).toEqual({ label, tokenFile: `/run/rm-token/${TOKEN_FILE_NAME}` });
    }
  });

  // Criterion 113: "the scheduler's rendered mounts reach no role-passwords.json".
  // A mount reaches a host file when the file is at or below the mount's source.
  test("no rendered `system-scheduler` mount reaches role-passwords.json or another holder's token, in any composition", () => {
    for (const { label, files, profiles } of COMPOSITIONS) {
      const svc = composeConfig(files, profiles).services?.["system-scheduler"];
      const sources = ((svc as { volumes?: Array<{ source?: string }> } | undefined)?.volumes ?? []).map((v) => v.source ?? "");
      const reached = [INSTANCE_PATHS.rolePasswordsFile, INSTANCE_PATHS.tokenFiles.operator, INSTANCE_PATHS.tokenFiles["analytics-producer"]]
        .filter((file) => sources.some((source) => mountReaches(source, file)));
      expect({ label, reached }).toEqual({ label, reached: [] });
    }
  });

  test("red control: a mount of the whole instance directory (the retired shape) DOES reach role-passwords.json", () => {
    expect(mountReaches(INSTANCE_PATHS.dir, INSTANCE_PATHS.rolePasswordsFile)).toBe(true);
    expect(mountReaches(dirname(INSTANCE_PATHS.dir), INSTANCE_PATHS.rolePasswordsFile)).toBe(true);
    expect(mountReaches(INSTANCE_PATHS.tokenDirs["system-scheduler"], INSTANCE_PATHS.rolePasswordsFile)).toBe(false);
  });

  // Criterion 119: `analytics-producer` carries only its API URL and token
  // file — no database credential, no admin token — asserted on KEYS, because
  // this render spreads the host environment and a value check could be masked
  // by whatever the host happens to export.
  const PRODUCER_KEYS = [
    "ANALYTICS_API_URL",
    "ANALYTICS_SOURCE",
    "ANALYTICS_TOKEN_FILE",
    "COINGECKO_API_KEY",
    "HTTP_FETCH_CACHE_MAX_BYTES",
    "HTTP_FETCH_CACHE_TTL_MS",
    "PRODUCER_REGIME_CRON",
    "PRODUCER_RESEARCH_CRON",
  ];
  /** Keys shaped like a credential: a token, a password, a secret, a key, or a database URL. */
  const CREDENTIAL_SHAPED = /TOKEN|PASSWORD|SECRET|_KEY$|DATABASE_URL|^PG/;

  /**
   * A data-vendor key is not a credential to the database or to this system:
   * the producer fetches market data (GeckoTerminal) with the paid CoinGecko
   * key (#1077). It is allowed by name and nothing else key-shaped is.
   */
  const DATA_VENDOR_KEYS: ReadonlySet<string> = new Set(["COINGECKO_API_KEY"]);

  function producerCredentialKeys(env: Record<string, unknown>): string[] {
    return Object.keys(env)
      .filter((k) => CREDENTIAL_SHAPED.test(k) && !DATA_VENDOR_KEYS.has(k))
      .sort();
  }

  test("`analytics-producer`'s only credential is its token FILE, in every composition", () => {
    for (const { label, files, profiles } of COMPOSITIONS) {
      const svc = composeConfig(files, profiles).services?.["analytics-producer"];
      expect({ label, present: svc !== undefined }).toEqual({ label, present: true });
      const env = normaliseEnvironment(svc?.environment);
      expect({ label, credentials: producerCredentialKeys(env) }).toEqual({ label, credentials: ["ANALYTICS_TOKEN_FILE"] });
      expect({ label, db: findDatabaseCredentials({ services: { "analytics-producer": svc } }) }).toEqual({ label, db: [] });
      for (const forbidden of ["DATABASE_URL", "WORKER_DATABASE_URL", "ADMIN_TOKEN", "AUTOMATION_TOKEN", "ANALYTICS_TOKEN"]) {
        expect({ label, forbidden, present: forbidden in env }).toEqual({ label, forbidden, present: false });
      }
      expect({ label, url: env.ANALYTICS_API_URL }).toEqual({ label, url: "http://api:8787" });
    }
  });

  test("`analytics-producer`'s environment is exactly its URL, its token file and its non-secret knobs", () => {
    const env = normaliseEnvironment(composeConfig(BASE, []).services?.["analytics-producer"]?.environment);
    expect(Object.keys(env).sort()).toEqual(PRODUCER_KEYS);
  });

  test("red control: a DATABASE_URL or ADMIN_TOKEN planted on the producer is caught by name", () => {
    const planted = { ANALYTICS_API_URL: "http://api:8787", ANALYTICS_TOKEN_FILE: "/run/secrets/x", DATABASE_URL: "", ADMIN_TOKEN: "x" };
    expect(producerCredentialKeys(planted)).toEqual(["ADMIN_TOKEN", "ANALYTICS_TOKEN_FILE", "DATABASE_URL"]);
    expect(
      findDatabaseCredentials({ services: { "analytics-producer": { environment: planted } } }).map((f) => f.key),
    ).toContain("DATABASE_URL");
  });

  test("no composition declares a session/swarm worker lane at all", () => {
    // Stated as "no service whose name mentions the lane", not as one literal
    // name: a reintroduction under any spelling is the thing being forbidden,
    // and the literal itself is what scripts/tests/unit/no-swarm-cron.test.ts
    // sweeps the shipping trees for.
    for (const { label, files, profiles } of COMPOSITIONS) {
      const offenders = Object.keys(composeConfig(files, profiles).services ?? {})
        .filter((n) => /swarm/i.test(n));
      expect({ label, offenders }).toEqual({ label, offenders: [] });
    }
  });

  test("no worker is an exception, and no unlanded removal is carried (D75 took the pipeline worker's carve-out away)", () => {
    expect(UNLANDED_REMOVALS).toEqual([]);
    expect(Object.keys(EXEMPT).filter((s) => s.startsWith("worker-"))).toEqual([]);
  });

  test("`worker-analytics` carries no database key and exactly one credential, its pipeline-worker token FILE, in every composition", () => {
    for (const { label, files, profiles } of COMPOSITIONS) {
      const svc = composeConfig(files, profiles).services?.["worker-analytics"];
      expect({ label, present: svc !== undefined }).toEqual({ label, present: true });
      expect({ label, db: findDatabaseCredentials({ services: { "worker-analytics": svc } }) }).toEqual({ label, db: [] });
      const env = normaliseEnvironment(svc?.environment);
      // TOKEN_PRICE_CACHE_TTL_MS is a price-cache knob, not a credential.
      const tokenShaped = Object.keys(env).filter((k) => /_TOKEN|TOKEN_FILE|PASSWORD|SECRET/.test(k) && !k.startsWith("TOKEN_PRICE")).sort();
      expect({ label, tokenShaped }).toEqual({ label, tokenShaped: ["PIPELINE_TOKEN_FILE"] });
      expect({ label, tokenFile: env.PIPELINE_TOKEN_FILE, url: env.PIPELINE_API_URL }).toEqual({
        label,
        tokenFile: `/run/rm-token/${TOKEN_FILE_NAME}`,
        url: "http://api:8787",
      });
      const volumes = (svc as { volumes?: Array<{ source?: string; target?: string; read_only?: boolean }> } | undefined)?.volumes ?? [];
      expect({ label, volumes: volumes.map((v) => ({ source: v.source, target: v.target, readOnly: v.read_only })) }).toEqual({
        label,
        volumes: [{ source: INSTANCE_PATHS.tokenDirs["pipeline-worker"], target: "/run/rm-token", readOnly: true }],
      });
    }
  });

  test("the exemptions are exactly api, migrate and csvb-backup (D82), and csvb-backup's credential is one read-only FILE", () => {
    expect(Object.keys(EXEMPT).sort()).toEqual(["api", "csvb-backup", "migrate"]);
    for (const { label, files, profiles } of COMPOSITIONS) {
      const svc = composeConfig(files, profiles).services?.["csvb-backup"];
      expect({ label, present: svc !== undefined }).toEqual({ label, present: true });
      // The exemption is for a file credential: no key, URL or pool setting reaches the environment at all.
      expect({ label, db: findDatabaseCredentials({ services: { "csvb-backup": svc } }) }).toEqual({ label, db: [] });
      const env = normaliseEnvironment(svc?.environment);
      expect({ label, file: env.CSVB_ENV_FILE }).toEqual({ label, file: "/run/csvb-credentials/replica.env" });
      expect({ label, secrets: Object.keys(env).filter((k) => /PASSWORD|SECRET|_TOKEN\b|rm_/.test(k)) }).toEqual({ label, secrets: [] });
    }
  });

  test("every exemption is still a real service — a stale exemption is itself a finding", () => {
    const names = new Set<string>();
    for (const { files, profiles } of COMPOSITIONS) {
      for (const n of Object.keys(composeConfig(files, profiles).services ?? {})) names.add(n);
    }
    const stale = Object.keys(EXEMPT).filter((s) => !names.has(s));
    // `migrate` may legitimately not exist as a compose service; it is listed
    // so that if one is ever added it is already reasoned about. Every other
    // exemption must correspond to something real.
    expect(stale.filter((s) => s !== "migrate")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The detector's own cases
// ─────────────────────────────────────────────────────────────────────────────

describe("the detector", () => {
  test("finds a declared DATABASE_URL even when it renders empty", () => {
    expect(
      findDatabaseCredentials({ services: { clock: { environment: { DATABASE_URL: "" } } } }),
    ).toEqual([{ service: "clock", key: "DATABASE_URL", reason: "declared_credential_key" }]);
  });

  test("finds a connection string hiding under an innocent key name", () => {
    expect(
      findDatabaseCredentials({
        services: { clock: { environment: { RM_BACKUP_TARGET: "postgresql://u:p@h/db" } } },
      }),
    ).toEqual([{ service: "clock", key: "RM_BACKUP_TARGET", reason: "connection_string_value" }]);
  });

  test("reads the list form of `environment` as well as the map form", () => {
    expect(
      findDatabaseCredentials({ services: { clock: { environment: ["DATABASE_URL=postgres://x"] } } }),
    ).toHaveLength(1);
  });

  test("does not flag the database's own POSTGRES_PASSWORD", () => {
    expect(
      findDatabaseCredentials({ services: { postgres: { environment: { POSTGRES_PASSWORD: "x" } } } }),
    ).toEqual([]);
  });

  test("does not flag an API URL", () => {
    expect(
      findDatabaseCredentials({
        services: { "system-scheduler": { environment: { SCHEDULER_API_URL: "http://api:3000" } } },
      }),
    ).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The red control
// ─────────────────────────────────────────────────────────────────────────────

describe("RED CONTROL: a planted credential is caught end to end", () => {
  test("a second service beside csvb-backup that is handed a database key is a finding the exemption list does not excuse", () => {
    const findings = findDatabaseCredentials({
      services: {
        "csvb-backup": { environment: { CSVB_ENV_FILE: "/run/csvb-credentials/replica.env" } },
        "csvb-backup-2": { environment: { DATABASE_URL: "" } },
        "csvb-extra": { environment: { PGHOST: "replica" } },
      },
    });
    expect(findings.map((f) => f.service)).toEqual(["csvb-backup-2", "csvb-extra"]);
    expect(findings.filter((f) => !(f.service in EXEMPT)).length).toBe(2);
  });

  test("an overlay handing `worker-analytics` a WORKER_DATABASE_URL and a pool setting is named by the detector", () => {
    const dir = mkdtempSync(join(tmpdir(), "rm-dbcred-worker-"));
    const overlay = join(dir, "docker-compose.planted.yml");
    writeFileSync(
      overlay,
      'services:\n  worker-analytics:\n    environment:\n      WORKER_DATABASE_URL: postgres://rm_worker@postgres/rm\n      PG_POOL_MAX: "2"\n',
      "utf8",
    );
    const cfg = JSON.parse(renderCompose([...BASE, overlay], [])) as ComposeConfigLike;
    const findings = findDatabaseCredentials(cfg).filter((f) => f.service === "worker-analytics");
    expect(findings.map((f) => f.key).sort()).toEqual(["PG_POOL_MAX", "WORKER_DATABASE_URL"]);
    // And neither is excused: worker-analytics is on no exemption list.
    expect(findings.filter((f) => !(f.service in EXEMPT)).length).toBe(2);
  });

  test("an overlay handing `system-scheduler` a DATABASE_URL is found in the rendered config", () => {
    // Written to a temp dir, never into a tracked compose file, and rendered
    // through the SAME `docker compose config` path the real cases use. A guard
    // that has never been seen to fail is a guard nobody should trust.
    const dir = mkdtempSync(join(tmpdir(), "rm-dbcred-"));
    const overlay = join(dir, "docker-compose.planted.yml");
    writeFileSync(
      overlay,
      "services:\n  system-scheduler:\n    environment:\n      DATABASE_URL: postgres://planted@postgres/rm\n",
      "utf8",
    );
    const cfg = JSON.parse(renderCompose([...BASE, overlay], [])) as ComposeConfigLike;
    const findings = findDatabaseCredentials(cfg).filter((f) => f.service === "system-scheduler");
    expect(findings.map((f) => f.key)).toContain("DATABASE_URL");
  });

  test("and the unplanted render is clean, so the control proves the plant and not the path", () => {
    const findings = findDatabaseCredentials(composeConfig(BASE, [])).filter(
      (f) => f.service === "system-scheduler",
    );
    expect(findings).toEqual([]);
  });
});
