// The STANDING PARTICIPANT container's entrypoint
// (scripts/agent/participant/main.ts, smoke-production-spec.md §6.2/§7.2,
// issue #1026 W3.2).
//
// WHAT THESE PIN:
//
//   - THE STARTUP DIAGNOSTIC IS HTTP ONLY (spec §7.2). Three questions: is the
//     API reachable, is this token valid, and does it authenticate as the
//     member id this container was started for. No psql, no connection string,
//     no schema question. A participant is not entitled to know the database
//     exists — and if it held a database token, §6.3's "third parties may
//     supply every participant" would be a fiction, because our own
//     participants would ride a rail nobody outside can ride. A 5xx is the API
//     failing, never an invalid token.
//   - AN IDENTITY MISMATCH REFUSES rather than adopting the server's answer. A
//     container that discovers it is authenticating as somebody else has been
//     handed the wrong key, and continuing would file one member's take under
//     another's name.
//   - ONE TAKE IN FLIGHT (spec §6.2). `pollForWork` returns AT MOST ONE item
//     even when the API offers several.
//   - A 401 IS TERMINAL, a transport error or a 5xx is not, and a 404 is an
//     ERROR: a missing pending route read as "no work" is how a participant
//     polled for ever in silence.
//   - THE PROCESS HOLDS NO DATABASE CREDENTIAL AND NO DOCKER SOCKET, proved at
//     runtime: every key and value of the environment is scanned, and a real
//     unix socket on disk refuses the boot. #1014's `agent-launcher` mounted
//     `/var/run/docker.sock`, which is root on the host handed to a process
//     that runs model-authored code.
//
// The environment variable NAMES below are this file's contract with the
// compose `participant` profile: RM_API_URL / RM_MEMBER_ID / RM_MEMBER_TOKEN /
// RM_MEMBER_NAME / RM_MEMBER_IDENTITY are the names the existing member rail
// already uses (scripts/agent/*), and the participant-only settings extend
// that same prefix.
//
// Cost class `unit` (docs/architecture.md §3 L1): a stubbed `fetch`, a temp
// directory and a unix socket bound inside it — no Docker, no database, no
// network.
import { afterEach, describe, expect, test } from "bun:test";
import { EGRESS_HELD_KEY } from "../../agent/participant/model-key.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { HARNESS_COMMAND, HARNESS_SKILLS } from "../../agent/participant/agent-harness.ts";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertNoDockerSocket,
  defaultDockerSocketProbes,
  diagnoseUntilAnswered,
  mountPointsOf,
  pollForWork,
  readParticipantConfig,
  runParticipant,
  runStartupDiagnostic,
  SeatConfigError,
  type ParticipantConfig,
  type ParticipantLoops,
  type StartupDiagnostic,
  takeRetryPolicy,
  TAKE_MAX_ATTEMPTS,
  TAKE_RETRY_MAX_MS,
} from "../../agent/participant/main.ts";
import type { JudgeClientConfig } from "../../agent/participant/judge-client.ts";
import { DB_CREDENTIAL_KEYS } from "../../lib/db-credential-keys.ts";
import type { PersonaIdentity } from "../../lib/swarm/credential-file.ts";

const IDENTITY: PersonaIdentity = {
  publicKeyB64: "pub-athena",
  privateJwk: { kty: "OKP", crv: "Ed25519", x: "pub-athena", d: "priv-athena" },
};

const TAKE_COMMAND = ["bun", "/opt/rm/author-take.ts"];

const ENV = {
  RM_API_URL: "http://website-server:8080",
  RM_MEMBER_NAME: "athena",
  RM_PARTICIPANT_KIND: "agent",
  RM_MEMBER_ID: "m-athena",
  RM_MEMBER_TOKEN: "member-bearer-token",
  RM_MEMBER_IDENTITY: JSON.stringify(IDENTITY),
  RM_TAKE_COMMAND: JSON.stringify(TAKE_COMMAND),
  RM_INFERENCE_KEY: "athena-own-model-key",
  RM_INFERENCE_URL: "https://models.example/v1",
  RM_INFERENCE_WIRE_ID: "deepseek-v4.1-flash",
  RM_POLL_INTERVAL_MS: "5000",
  RM_TAKE_TIMEOUT_MS: "600000",
  RM_WORKSPACE_ROOT: "/var/lib/rm/takes",
} as const;

const config = (over: Partial<ParticipantConfig> = {}): ParticipantConfig => ({
  apiUrl: "http://website-server:8080",
  name: "athena",
  kind: "agent",
  memberId: "m-athena",
  token: "member-bearer-token",
  identity: IDENTITY,
  modelKey: "athena-own-model-key",
  inferenceUrl: "https://models.example/v1",
  inferenceWireId: "deepseek-v4.1-flash",
  takeCommand: TAKE_COMMAND,
  pollIntervalMs: 5_000,
  takeTimeoutMs: 600_000,
  workspaceRoot: "/var/lib/rm/takes",
  ...over,
});

/**
 * Read a configuration with NO socket probes. The host running this suite may
 * itself have a Docker socket at the default paths (a CI runner does), and
 * that socket belongs to the host, not to the participant under test. The
 * probe cases below inject their own paths, including a real socket.
 */
const read = (env: Record<string, string | undefined>): ParticipantConfig =>
  readParticipantConfig(env, { dockerSocketProbePaths: [] });

const MAIN_SOURCE = readFileSync(join(import.meta.dir, "..", "..", "agent", "participant", "main.ts"), "utf8");

// ── CONFIGURATION: explicit injection, own key only ────────────────────────
describe("readParticipantConfig — every value is an explicit injection", () => {
  test("a complete participant environment reads into the whole configuration", () => {
    expect(read({ ...ENV })).toEqual(config());
  });

  test("a JUDGE container is configured through the same function", () => {
    const cfg = read({
      ...ENV,
      RM_MEMBER_NAME: "themis",
      RM_PARTICIPANT_KIND: "judge",
      RM_MEMBER_ID: "m-themis",
    });
    expect(cfg.kind).toBe("judge");
    expect(cfg.name).toBe("themis");
  });

  test("an unknown participant kind refuses — there are exactly two namespaces", () => {
    expect(() => read({ ...ENV, RM_PARTICIPANT_KIND: "observer" })).toThrow(/observer/);
  });

  test("a spoof-keys generation is carried when present, and absent otherwise", () => {
    expect(read({ ...ENV, RM_SPOOF_GENERATION_ID: "gen-2" }).generationId).toBe("gen-2");
    expect(read({ ...ENV }).generationId).toBeUndefined();
  });

  test.each([
    "RM_API_URL",
    "RM_MEMBER_NAME",
    "RM_MEMBER_ID",
    "RM_MEMBER_TOKEN",
    "RM_MEMBER_IDENTITY",
  ])("a missing %s refuses — a container that polls and never takes is worse than a crash loop", (key) => {
    const env: Record<string, string | undefined> = { ...ENV };
    delete env[key];
    // The refusal NAMES the value that was not injected — a crash loop an
    // operator can read is the point.
    expect(() => read(env)).toThrow(new RegExp(key));
  });

  test("an EMPTY required value refuses as loudly as an absent one", () => {
    expect(() => read({ ...ENV, RM_MEMBER_TOKEN: "" })).toThrow(/RM_MEMBER_TOKEN/);
    expect(() => read({ ...ENV, RM_MEMBER_ID: "   " })).toThrow(/RM_MEMBER_ID/);
  });

  test("a malformed RM_MEMBER_IDENTITY refuses — a key it cannot sign with is not a key", () => {
    expect(() => read({ ...ENV, RM_MEMBER_IDENTITY: "not json" })).toThrow(/^RM_MEMBER_IDENTITY is not JSON$/);
    expect(() => read({ ...ENV, RM_MEMBER_IDENTITY: JSON.stringify({ publicKeyB64: "pub" }) })).toThrow(/privateJwk/);
  });

  test("an AGENT without RM_TAKE_COMMAND refuses at boot — it could be offered work and never author it", () => {
    const env: Record<string, string | undefined> = { ...ENV };
    delete env.RM_TAKE_COMMAND;
    expect(() => read(env)).toThrow(/RM_TAKE_COMMAND/);
    expect(() => read({ ...ENV, RM_TAKE_COMMAND: "   " })).toThrow(/RM_TAKE_COMMAND/);
  });

  test("a JUDGE needs no take command — its model work is not a take", () => {
    const env: Record<string, string | undefined> = { ...ENV, RM_PARTICIPANT_KIND: "judge" };
    delete env.RM_TAKE_COMMAND;
    expect(read(env).takeCommand).toEqual([]);
  });

  test("an AGENT without its own RM_INFERENCE_KEY refuses at boot — D52: it authors on its own key or not at all", () => {
    const env: Record<string, string | undefined> = { ...ENV };
    delete env.RM_INFERENCE_KEY;
    expect(() => read(env)).toThrow(/RM_INFERENCE_KEY/);
    expect(() => read({ ...ENV, RM_INFERENCE_KEY: "  " })).toThrow(/RM_INFERENCE_KEY/);
    expect(read({ ...ENV }).modelKey).toBe("athena-own-model-key");
  });

  test("a JUDGE without its own RM_INFERENCE_KEY refuses too — its model call is made on its own key (D52)", () => {
    const env: Record<string, string | undefined> = { ...ENV, RM_PARTICIPANT_KIND: "judge" };
    delete env.RM_INFERENCE_KEY;
    expect(() => read(env)).toThrow(/RM_INFERENCE_KEY was not injected into this judge participant container/);
  });

  test("an AGENT without an inference endpoint or model id refuses at boot — a key with nowhere to spend it authors nothing", () => {
    for (const key of ["RM_INFERENCE_URL", "RM_INFERENCE_WIRE_ID"]) {
      const env: Record<string, string | undefined> = { ...ENV };
      delete env[key];
      expect(() => read(env)).toThrow(new RegExp(key));
    }
  });

  test("RM_TAKE_COMMAND reads as a JSON argv or a plain command, and a broken array refuses", () => {
    expect(read({ ...ENV, RM_TAKE_COMMAND: "/usr/local/bin/author --once" }).takeCommand).toEqual([
      "/usr/local/bin/author",
      "--once",
    ]);
    expect(() => read({ ...ENV, RM_TAKE_COMMAND: '["bun", ' })).toThrow(/RM_TAKE_COMMAND/);
    expect(() => read({ ...ENV, RM_TAKE_COMMAND: "[]" })).toThrow(/RM_TAKE_COMMAND/);
    expect(() => read({ ...ENV, RM_TAKE_COMMAND: '["bun", 3]' })).toThrow(/RM_TAKE_COMMAND/);
  });
});

// ── NO DATABASE CREDENTIAL: every key and every value (spec §7.2) ──────────
describe("readParticipantConfig — a database credential by any name or value refuses", () => {
  test("a DATABASE_URL in the environment REFUSES — the compose profile leaked a credential", () => {
    expect(() => read({ ...ENV, DATABASE_URL: "postgres://rm_app:secret@db:5432/robotmoney" })).toThrow(
      /DATABASE_URL/,
    );
  });

  test("any connection string refuses, whatever it is called", () => {
    for (const key of ["DATABASE_URL", "RM_DATABASE_URL", "PREFLIGHT_DATABASE_URL", "POSTGRES_URL"]) {
      expect(() => read({ ...ENV, [key]: "postgres://rm_worker:x@db:5432/robotmoney" })).toThrow(new RegExp(key));
    }
  });

  test("an INNOCUOUS key holding a postgres URL refuses — the value is the credential, not the name", () => {
    expect(() => read({ ...ENV, FOO: "postgres://rm_app:x@db/rm" })).toThrow(/FOO/);
    expect(() => read({ ...ENV, FOO: "  postgresql://rm_app:x@db:5432/rm  " })).toThrow(/FOO/);
  });

  test.each([
    "jdbc:postgresql://db/rm?user=a&password=b",
    "url=postgres://a:b@db/rm",
    "--db postgres://a:b@db/rm",
    "postgres+asyncpg://a:b@db/rm",
  ])("a postgres URL ANYWHERE in a value refuses, not only at its start: %s", (value) => {
    expect(() => read({ ...ENV, FOO: value })).toThrow(/FOO/);
  });

  test("a libpq keyword DSN under an innocuous key refuses — no URL scheme is needed to be a credential", () => {
    expect(() => read({ ...ENV, FOO: "host=db user=rm_app password=x" })).toThrow(/FOO/);
    expect(() => read({ ...ENV, BAR: "dbname=robotmoney user=rm_worker" })).toThrow(/BAR/);
  });

  test("the refusal names the KEY, never the secret in its value", () => {
    let message = "";
    try {
      read({ ...ENV, FOO: "host=db user=rm_app password=hunter2-secret" });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("FOO");
    expect(message).not.toContain("hunter2-secret");
  });

  test.each([...DB_CREDENTIAL_KEYS])("%s refuses BY NAME, even with a value that looks like nothing", (key) => {
    expect(() => read({ ...ENV, [key]: "x" })).toThrow(new RegExp(key));
  });

  test("the named libpq and per-role keys are all on the shared list", () => {
    for (const key of [
      "PGPASSWORD",
      "PGUSER",
      "PGPASSFILE",
      "RM_APP_PASSWORD",
      "RM_WORKER_PASSWORD",
      "RM_OWNER_PASSWORD",
      "RM_READONLY_PASSWORD",
    ]) {
      expect(DB_CREDENTIAL_KEYS as readonly string[]).toContain(key);
    }
  });

  test("POSTGRES_PASSWORD refuses too — the server's own variable has no business in a participant", () => {
    expect(() => read({ ...ENV, POSTGRES_PASSWORD: "x" })).toThrow(/POSTGRES_PASSWORD/);
  });

  test("ordinary values do not trip the value scan", () => {
    const cfg = read({
      ...ENV,
      NOTE: "user feedback: host was slow",
      HOSTNAME: "rm_participant_athena",
      LANG: "C.UTF-8",
    });
    expect(cfg.name).toBe("athena");
  });
});

// ── NO DOCKER SOCKET, PROVED AT RUNTIME (spec §6.2) ────────────────────────
describe("assertNoDockerSocket — a participant given a socket by ANY route refuses", () => {
  const cleanups: (() => void | Promise<void>)[] = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  /** A REAL unix socket, bound by `net.createServer` inside a fresh temp dir. */
  async function realSocket(): Promise<{ dir: string; path: string }> {
    const dir = mkdtempSync(join(tmpdir(), "rm-participant-sock-"));
    const path = join(dir, "docker.sock");
    const server: Server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => resolve());
    });
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    });
    return { dir, path };
  }

  test("DOCKER_HOST=unix:///var/run/docker.sock refuses, naming DOCKER_HOST", () => {
    expect(() => read({ ...ENV, DOCKER_HOST: "unix:///var/run/docker.sock" })).toThrow(/DOCKER_HOST/);
  });

  test("DOCKER_HOST=tcp://h:2375 refuses — a remote daemon is the same root on a host", () => {
    expect(() => read({ ...ENV, DOCKER_HOST: "tcp://h:2375" })).toThrow(/DOCKER_HOST/);
  });

  test.each(["DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_SOCK", "DOCKER_SOCKET", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "CONTAINER_HOST"])(
    "%s refuses — a daemon setting reaches a daemon",
    (key) => {
      expect(() => read({ ...ENV, [key]: "anything" })).toThrow(new RegExp(key));
    },
  );

  test("a value naming docker.sock under an innocuous key refuses", () => {
    expect(() => read({ ...ENV, SOME_MOUNT: "/var/run/docker.sock" })).toThrow(/SOME_MOUNT/);
    expect(() => read({ ...ENV, SOME_MOUNT: "/run/user/1000/podman/podman.sock" })).toThrow(/SOME_MOUNT/);
    expect(() => read({ ...ENV, SOME_MOUNT: "/run/containerd/containerd.sock" })).toThrow(/SOME_MOUNT/);
  });

  test("a REAL unix socket at a probe path refuses the boot, naming the path", async () => {
    const { path } = await realSocket();
    expect(() => readParticipantConfig({ ...ENV }, { dockerSocketProbePaths: [path] })).toThrow(
      new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
    expect(() => assertNoDockerSocket({}, [path])).toThrow(/socket/);
  });

  test("a SYMLINK to a real socket refuses too — a mount can arrive through a link", async () => {
    const { dir, path } = await realSocket();
    const link = join(dir, "linked.sock");
    symlinkSync(path, link);
    expect(() => assertNoDockerSocket({}, [link])).toThrow(/socket/);
  });

  test("a regular FILE named docker.sock is not a socket, and a missing path is not a finding", () => {
    const dir = mkdtempSync(join(tmpdir(), "rm-participant-sock-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "docker.sock");
    writeFileSync(file, "");
    expect(() => assertNoDockerSocket({}, [file, join(dir, "absent.sock")])).not.toThrow();
  });

  test("a clean environment with no socket passes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rm-participant-sock-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const cfg = readParticipantConfig({ ...ENV }, { dockerSocketProbePaths: [join(dir, "docker.sock")] });
    expect(cfg.memberId).toBe("m-athena");
    expect(Object.keys(cfg)).not.toContain("dockerSocket");
  });

  const SYSTEM_PROBES = [
    "/var/run/docker.sock",
    "/run/docker.sock",
    "/run/podman/podman.sock",
    "/var/run/podman/podman.sock",
    "/run/containerd/containerd.sock",
    "/var/run/containerd/containerd.sock",
  ];

  test("the default probes cover Docker, Podman and containerd, and the rootless daemons' paths", () => {
    expect(defaultDockerSocketProbes({}, "")).toEqual(SYSTEM_PROBES);
    expect(defaultDockerSocketProbes({ XDG_RUNTIME_DIR: "/run/user/1000" }, "")).toEqual([
      "/run/user/1000/docker.sock",
      "/run/user/1000/podman/podman.sock",
      ...SYSTEM_PROBES,
    ]);
  });

  test("every MOUNT POINT is probed, with the kernel's octal escapes decoded", () => {
    const mountInfo = [
      "22 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw",
      "300 22 0:5 /docker.sock /srv/custom\\040dir/daemon.sock rw - tmpfs tmpfs rw",
      "",
    ].join("\n");
    expect(mountPointsOf(mountInfo)).toEqual(["/", "/srv/custom dir/daemon.sock"]);
    expect(defaultDockerSocketProbes({}, mountInfo)).toEqual([...SYSTEM_PROBES, "/", "/srv/custom dir/daemon.sock"]);
  });

  test("a socket BIND-MOUNTED at a custom path no variable names is found through the mount table", async () => {
    // A real socket at an arbitrary path, listed as a mount point the way a
    // `-v /var/run/docker.sock:/srv/anything.sock` bind mount appears.
    const { dir } = await realSocket();
    const custom = join(dir, "anything.sock");
    const server: Server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(custom, () => resolve());
    });
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const mountInfo = `412 22 0:5 /docker.sock ${custom} rw,nosuid - tmpfs tmpfs rw\n`;
    // Probed through the mount-table half of the defaults alone: the fixed
    // system paths may hold THIS host's own daemon socket, which would answer
    // first and prove nothing about the mount table.
    const probes = mountPointsOf(mountInfo);
    expect(defaultDockerSocketProbes({}, mountInfo)).toContain(custom);
    expect(() => assertNoDockerSocket({}, probes)).toThrow(
      new RegExp(custom.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
  });

  test("with no injected probe list, readParticipantConfig probes the defaults", async () => {
    // Driven through the XDG path, which is probed first, so the refusal names
    // OUR socket whether or not this host has one of its own at /var/run.
    const { path } = await realSocket();
    const dir = path.slice(0, -"/docker.sock".length);
    expect(() => readParticipantConfig({ ...ENV, XDG_RUNTIME_DIR: dir })).toThrow(
      new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
  });
});

// ── THE HTTP-ONLY STARTUP DIAGNOSTIC (spec §7.2) ──────────────────────────
describe("runStartupDiagnostic — three HTTP questions, and no database question", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function api(handler: (url: string) => Response | Promise<Response>) {
    const urls: string[] = [];
    globalThis.fetch = (async (input: any): Promise<Response> => {
      const url = String(input);
      urls.push(url);
      return handler(url);
    }) as typeof fetch;
    return urls;
  }

  test("a reachable API, a valid token and a matching identity is all-green", async () => {
    api(() => new Response(JSON.stringify({ memberId: "m-athena" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    expect(await runStartupDiagnostic(config())).toEqual({
      apiReachable: true,
      tokenValid: true,
      serverMemberId: "m-athena",
      identityMatchesRoster: true,
    });
  });

  test("a 401 means the token is invalid while the API was reachable", async () => {
    api(() => new Response(JSON.stringify({ error: "unknown member token" }), { status: 401 }));
    const d = await runStartupDiagnostic(config());
    expect(d.apiReachable).toBe(true);
    expect(d.tokenValid).toBe(false);
    expect(d.serverMemberId).toBeNull();
    expect(d.identityMatchesRoster).toBe(false);
  });

  test("a 5xx is the API FAILING, not an invalid token — nobody should rotate a good credential", async () => {
    for (const status of [500, 502, 503]) {
      api(() => new Response(JSON.stringify({ error: "upstream" }), { status }));
      const d = await runStartupDiagnostic(config());
      expect({ status, apiReachable: d.apiReachable }).toEqual({ status, apiReachable: false });
    }
  });

  test("a 200 that is NOT JSON (a proxy page) is the API failing, not an invalid token", async () => {
    api(() => new Response("<html>502 bad gateway</html>", { status: 200 }));
    const d = await runStartupDiagnostic(config());
    expect(d.apiReachable).toBe(false);
    expect(d.tokenValid).toBe(false);
  });

  test("a 200 JSON naming no member is not a token verdict either", async () => {
    api(() => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const d = await runStartupDiagnostic(config());
    expect(d.apiReachable).toBe(false);
    expect(d.tokenValid).toBe(false);
  });

  test("a 404 on the verify route is not a token verdict either", async () => {
    api(() => new Response("not found", { status: 404 }));
    expect((await runStartupDiagnostic(config())).apiReachable).toBe(false);
  });

  test("an unreachable API is reported as unreachable, not as an invalid token", async () => {
    api(() => {
      throw new Error("ECONNREFUSED website-server:8080");
    });
    const d = await runStartupDiagnostic(config());
    expect(d.apiReachable).toBe(false);
    expect(d.tokenValid).toBe(false);
  });

  // Issue 1378: the agent's poll loop waits through this helper too.
  test("diagnoseUntilAnswered retries a refused connection and a 5xx with a doubling, capped wait, then returns the answer", async () => {
    let calls = 0;
    api(() => {
      calls++;
      if (calls === 1) throw new Error("ECONNREFUSED api:8787");
      if (calls === 2) return new Response("starting", { status: 503 });
      return new Response(JSON.stringify({ memberId: "m-athena" }), { status: 200 });
    });
    const waits: number[] = [];
    const d = await diagnoseUntilAnswered(config(), runStartupDiagnostic, undefined, {
      baseMs: 1_000, maxMs: 1_500, wait: async (ms) => void waits.push(ms),
    });
    expect(d).toEqual({ apiReachable: true, tokenValid: true, serverMemberId: "m-athena", identityMatchesRoster: true });
    expect(waits).toEqual([1_000, 1_500]);
  });

  test("diagnoseUntilAnswered returns a 401 at once: a rejected token is an answer, not a race", async () => {
    let calls = 0;
    api(() => { calls++; return new Response("no", { status: 401 }); });
    const d = await diagnoseUntilAnswered(config(), runStartupDiagnostic, undefined, { wait: async () => { throw new Error("must not wait"); } });
    expect(calls).toBe(1);
    expect(d.apiReachable).toBe(true);
    expect(d.tokenValid).toBe(false);
  });

  test("an IDENTITY MISMATCH is reported, and the server's answer is NOT adopted", async () => {
    // Authenticating as somebody else means the wrong key was handed over.
    api(() => new Response(JSON.stringify({ memberId: "m-robot-money" }), { status: 200 }));
    const cfg = config({ memberId: "m-athena" });
    const d = await runStartupDiagnostic(cfg);
    expect(d.tokenValid).toBe(true);
    expect(d.serverMemberId).toBe("m-robot-money");
    expect(d.identityMatchesRoster).toBe(false);
    expect(cfg.memberId).toBe("m-athena");
  });

  test("the diagnostic sends its OWN bearer, never another participant's", async () => {
    let auth = "";
    globalThis.fetch = (async (_input: any, init?: any): Promise<Response> => {
      auth = String(new Headers(init?.headers ?? {}).get("authorization") ?? "");
      return new Response(JSON.stringify({ memberId: "m-athena" }), { status: 200 });
    }) as typeof fetch;
    await runStartupDiagnostic(config({ token: "athena-only-token" }));
    expect(auth).toContain("athena-only-token");
  });

  test("it speaks HTTP to the configured API and NOTHING else — no database endpoint is touched", async () => {
    const urls = api(() => new Response(JSON.stringify({ memberId: "m-athena" }), { status: 200 }));
    await runStartupDiagnostic(config());
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(url.startsWith("http://website-server:8080")).toBe(true);
      expect(url).not.toContain("postgres");
      expect(url).not.toContain("5432");
    }
  });

  test("a judge's diagnostic is the same three questions — the judge is a participant", async () => {
    api(() => new Response(JSON.stringify({ memberId: "m-themis" }), { status: 200 }));
    const d = await runStartupDiagnostic(config({ kind: "judge", name: "themis", memberId: "m-themis" }));
    expect(d.identityMatchesRoster).toBe(true);
  });
});

// ── ONE TAKE IN FLIGHT, AND A MISSING ROUTE IS LOUD ───────────────────────
describe("pollForWork — at most ONE item, a 401 is terminal, a 404 is an error", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function respond(body: unknown, status = 200) {
    globalThis.fetch = (async (_input?: any): Promise<Response> =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })) as typeof fetch;
  }

  test("nothing to do is `null`, not an empty list the loop has to interpret", async () => {
    respond({ pending: [] });
    expect(await pollForWork(config())).toBeNull();
  });

  test("one pending session returns its coordinates — session, subject and date only", async () => {
    respond({
      pending: [{ sessionId: "s-1", subjectId: "woon", date: "2026-09-23" }],
    });
    expect(await pollForWork(config())).toEqual({ sessionId: "s-1", subjectId: "woon", date: "2026-09-23" });
    // The close bounds a wait for a harness slot (issue 1974).
    respond({ pending: [{ sessionId: "s-1", subjectId: "woon", date: "2026-09-23", windowClosesAt: "2026-09-24T00:00:00.000Z" }] });
    expect(await pollForWork(config())).toMatchObject({ windowClosesAt: "2026-09-24T00:00:00.000Z" });
  });

  test("THREE pending sessions still return exactly ONE — one take in flight per participant", async () => {
    respond({
      pending: [
        { sessionId: "s-1", subjectId: "woon", date: "2026-09-23" },
        { sessionId: "s-2", subjectId: "aave", date: "2026-09-23" },
        { sessionId: "s-3", subjectId: "eth", date: "2026-09-23" },
      ],
    });
    const work = await pollForWork(config());
    expect(work).not.toBeNull();
    expect(Array.isArray(work)).toBe(false);
    expect(work?.sessionId).toBe("s-1");
  });

  test("a 404 is an ERROR, not 'no work' — a missing pending route must not poll for ever in silence", async () => {
    respond({ error: "not found" }, 404);
    await expect(pollForWork(config())).rejects.toThrow(/404/);
    await expect(pollForWork(config())).rejects.toThrow(/does not exist/);
  });

  test("another 4xx is an error too — the API refuses this participant's poll", async () => {
    respond({ error: "token/member mismatch" }, 403);
    await expect(pollForWork(config())).rejects.toThrow(/403/);
  });

  test("a 2xx whose body is not { pending: [...] } is an error — an unreadable contract is not an empty queue", async () => {
    for (const body of [{}, { pending: null }, { pending: { sessionId: "s-1" } }, ["s-1"]]) {
      respond(body);
      await expect(pollForWork(config())).rejects.toThrow(/pending/);
    }
    globalThis.fetch = (async (_input?: any): Promise<Response> =>
      new Response("<html>proxy error</html>", { status: 200 })) as typeof fetch;
    await expect(pollForWork(config())).rejects.toThrow(/pending/);
  });

  test("a pending ITEM this client cannot read is an error too, never 'no work' or a take with empty coordinates", async () => {
    // snake_case: the item has no `sessionId` at all.
    respond({ pending: [{ session_id: "s-1", subject_id: "woon", date: "2026-09-23" }] });
    await expect(pollForWork(config())).rejects.toThrow(/sessionId/);
    // A sessionId alone would otherwise run a take with empty RM_SUBJECT_ID / RM_SESSION_DATE.
    respond({ pending: [{ sessionId: "s-1" }] });
    await expect(pollForWork(config())).rejects.toThrow(/subjectId/);
    respond({ pending: [{ sessionId: "s-1", subjectId: "woon" }] });
    await expect(pollForWork(config())).rejects.toThrow(/date/);
    respond({ pending: [{ sessionId: "", subjectId: "woon", date: "2026-09-23" }] });
    await expect(pollForWork(config())).rejects.toThrow(/sessionId/);
    respond({ pending: [null] });
    await expect(pollForWork(config())).rejects.toThrow(/sessionId/);
  });

  test("a TRANSPORT error is not a refusal — the API restarting during a deploy must not kill the container", async () => {
    globalThis.fetch = (async (_input?: any): Promise<Response> => {
      throw new Error("ECONNREFUSED website-server:8080");
    }) as typeof fetch;
    expect(await pollForWork(config())).toBeNull();
  });

  test("a 5xx is likewise survivable — the loop sleeps and retries", async () => {
    respond({ error: "upstream" }, 503);
    expect(await pollForWork(config())).toBeNull();
  });

  test("a 401 IS terminal — the token was revoked or the key was rebound (spec §6.4 step 2)", async () => {
    respond({ error: "unknown member token" }, 401);
    await expect(pollForWork(config())).rejects.toThrow(/401|token/);
  });

  test("the poll carries this participant's own bearer", async () => {
    let auth = "";
    globalThis.fetch = (async (_input: any, init?: any): Promise<Response> => {
      auth = String(new Headers(init?.headers ?? {}).get("authorization") ?? "");
      return new Response(JSON.stringify({ pending: [] }), { status: 200 });
    }) as typeof fetch;
    await pollForWork(config({ token: "athena-only-token" }));
    expect(auth).toContain("athena-only-token");
  });
});

// ── NO DATABASE CLIENT IN THE MODULE (spec §7.2) ──────────────────────────
describe("the participant module holds no database client", () => {
  /** The module's CODE, with its prose stripped — the header discusses the
   * forbidden rails at length, and explaining one is not holding one. */
  const CODE = MAIN_SOURCE.replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");

  test("it imports nothing that opens a database connection, and REFUSES an environment that leaks one", () => {
    const imports = [...CODE.matchAll(/^\s*import\s+(?!type\b)[^;]*from\s+"([^"]+)"/gm)].map((m) => m[1] ?? "");
    for (const spec of imports) {
      expect(spec).not.toBe("postgres");
      expect(spec).not.toBe("pg");
      expect(spec).not.toContain("/db/");
      expect(spec).not.toContain("db-client");
      expect(spec).not.toContain("preflight");
      expect(spec).not.toContain("dockerode");
    }
    // Holding none is only half of it: finding one means the compose profile
    // leaked a credential, and that refuses.
    expect(() => read({ ...ENV, DATABASE_URL: "postgres://rm_app:secret@db:5432/robotmoney" })).toThrow(
      /DATABASE_URL/,
    );
  });

  test("no connection string appears in its code, nor in the configuration it accepts", () => {
    expect(CODE).not.toContain("postgres://");
    expect(CODE).not.toContain("postgresql://");
    const cfg = read({ ...ENV });
    expect(JSON.stringify(cfg)).not.toContain("postgres://");
    expect(Object.keys(cfg)).not.toContain("databaseUrl");
  });
});

// ── DISPATCH: an agent polls, a judge subscribes (spec §6.2, criteria 103, 123) ──
// The container's entrypoint routes a `judges` entry to the judge client's
// subscription and an `agents` entry to the poll loop. Both loops are injected
// here, so the assertion is WHICH one ran with WHICH configuration, not what
// the network did; each loop's own behaviour is covered by its own suite
// (participant-judge-client, participant-take-runner and the cases above).
describe("runParticipant — the namespace decides the loop", () => {
  const JUDGE_ENV = {
    ...ENV,
    RM_PARTICIPANT_KIND: "judge",
    RM_MEMBER_NAME: "themis",
    RM_MEMBER_ID: "m-themis",
    RM_MEMBER_TOKEN: "themis-bearer",
    RM_INFERENCE_KEY: "themis-own-model-key",
    RM_JUDGE_BASE_URL: "https://models.example/v1",
  };
  const GREEN: StartupDiagnostic = { apiReachable: true, tokenValid: true, serverMemberId: "m-themis", identityMatchesRoster: true };

  function recordingLoops(diagnostic: StartupDiagnostic = GREEN) {
    const ran: Array<{ loop: "agent" | "judge"; config: ParticipantConfig | JudgeClientConfig }> = [];
    const loops: ParticipantLoops = {
      agent: async (config) => void ran.push({ loop: "agent", config }),
      judge: async (config) => void ran.push({ loop: "judge", config }),
      diagnose: async () => diagnostic,
    };
    return { ran, loops };
  }

  test("an AGENT entry runs the poll loop with its own configuration, never the judge client", async () => {
    const { ran, loops } = recordingLoops();
    expect(await runParticipant({ ...ENV }, { loops, read: { dockerSocketProbePaths: [] } })).toBe("agent");
    expect(ran.map((r) => r.loop)).toEqual(["agent"]);
    expect((ran[0]!.config as ParticipantConfig).memberId).toBe("m-athena");
  });

  test("a JUDGE entry subscribes through the judge client, on its OWN key and model key", async () => {
    const { ran, loops } = recordingLoops();
    expect(await runParticipant(JUDGE_ENV, { loops, read: { dockerSocketProbePaths: [] } })).toBe("judge");
    expect(ran.map((r) => r.loop)).toEqual(["judge"]);
    const config = ran[0]!.config as JudgeClientConfig;
    expect(config.memberId).toBe("m-themis");
    expect(config.token).toBe("themis-bearer");
    expect(config.apiKey).toBe("themis-own-model-key");
    expect(config.identity).toEqual(IDENTITY);
  });

  test("a judge whose token or identity fails the HTTP diagnostic never subscribes", async () => {
    const { ran, loops } = recordingLoops({ ...GREEN, serverMemberId: "m-someone-else", identityMatchesRoster: false });
    await expect(runParticipant(JUDGE_ENV, { loops, read: { dockerSocketProbePaths: [] } })).rejects.toThrow(/refuses to subscribe/);
    expect(ran).toEqual([]);
  });

  test("a judge is refused a database credential exactly like an agent — the same checks run first", async () => {
    const { ran, loops } = recordingLoops();
    await expect(
      runParticipant({ ...JUDGE_ENV, DATABASE_URL: "postgres://rm_app:x@db/robotmoney" }, { loops, read: { dockerSocketProbePaths: [] } }),
    ).rejects.toThrow(/DATABASE_URL/);
    expect(ran).toEqual([]);
  });

  // Issue 1378: an api that is not up yet (a boot race, or a rolling boot
  // restarting it) is retried with a capped backoff instead of exit 1; the
  // loop starts once it answers. A 401/403 still refuses at once.
  test("a judge whose api is unreachable at startup retries and subscribes once the api answers", async () => {
    const UNREACHABLE: StartupDiagnostic = { apiReachable: false, tokenValid: false, serverMemberId: null, identityMatchesRoster: false };
    const answers = [UNREACHABLE, UNREACHABLE, GREEN];
    const { ran, loops } = recordingLoops();
    let asked = 0;
    loops.diagnose = async () => answers[Math.min(asked++, answers.length - 1)]!;
    expect(await runParticipant(JUDGE_ENV, { loops, read: { dockerSocketProbePaths: [] }, startupRetry: { baseMs: 1, maxMs: 4 } })).toBe("judge");
    expect(asked).toBe(3);
    expect(ran.map((r) => r.loop)).toEqual(["judge"]);
  });

  test("a judge whose token is refused (401) still refuses at once, without retrying", async () => {
    const { ran, loops } = recordingLoops({ apiReachable: true, tokenValid: false, serverMemberId: null, identityMatchesRoster: false });
    let asked = 0;
    const inner = loops.diagnose;
    loops.diagnose = async (c) => { asked++; return inner(c); };
    await expect(runParticipant(JUDGE_ENV, { loops, read: { dockerSocketProbePaths: [] }, startupRetry: { baseMs: 1 } })).rejects.toThrow(/refuses to subscribe/);
    expect(asked).toBe(1);
    expect(ran).toEqual([]);
  });

  test("a stop while the api is still unreachable ends the wait without refusing", async () => {
    const { ran, loops } = recordingLoops({ apiReachable: false, tokenValid: false, serverMemberId: null, identityMatchesRoster: false });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    expect(await runParticipant(JUDGE_ENV, { loops, signal: controller.signal, read: { dockerSocketProbePaths: [] }, startupRetry: { baseMs: 5, maxMs: 5 } })).toBe("judge");
    expect(ran).toEqual([]);
  });

  test("the entrypoint's main block dispatches through runParticipant, not the agent loop alone", () => {
    const main = MAIN_SOURCE.slice(MAIN_SOURCE.indexOf("if (import.meta.main)"));
    expect(main).toContain("await runParticipant(process.env, { signal: controller.signal });");
    expect(main).not.toContain("runParticipantLoop(");
  });
});

describe("takeRetryPolicy — a take that did not submit backs off, and the seat gives up on the session after TAKE_MAX_ATTEMPTS (owner 2026-10-05: fail instead of spending)", () => {
  test("a submitted take resets: nothing to retry", () => {
    expect(takeRetryPolicy({ submission: "submitted" }, 4, 5_000)).toEqual({ kind: "submitted" });
  });
  test("a crashed one-shot doubles from the poll interval per prior failure of the session", () => {
    expect([0, 1, 2, 3].map((n) => takeRetryPolicy({ submission: null }, n, 5_000))).toEqual([
      { kind: "retry", delayMs: 5_000 }, { kind: "retry", delayMs: 10_000 }, { kind: "retry", delayMs: 20_000 }, { kind: "retry", delayMs: 40_000 },
    ]);
  });
  test("the fifth failure gives the session up: five model calls per seat per session, no more", () => {
    expect(TAKE_MAX_ATTEMPTS).toBe(5);
    expect(takeRetryPolicy({ submission: null }, TAKE_MAX_ATTEMPTS - 1, 5_000)).toEqual({ kind: "give-up" });
    expect(takeRetryPolicy({ submission: "unconfirmed" }, 40, 5_000)).toEqual({ kind: "give-up" });
  });
  test("a retry delay never exceeds five minutes, whatever the poll interval", () => {
    expect(takeRetryPolicy({ submission: null }, 3, 120_000)).toEqual({ kind: "retry", delayMs: TAKE_RETRY_MAX_MS });
  });
});

// ── ISSUE 1913: WHICH ONE-SHOT A SEAT RUNS, AND WHAT STOPS ITS CONTAINER ────
describe("issue 1913: a seat's persona, model, cap and skills decide its one-shot, or stop its container", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });
  const tmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), "rm-seat-"));
    dirs.push(d);
    return d;
  };
  /** A persona dir holding athena as shipped and a harness analyst `a1` (athena with optimizers). */
  function personas(): string {
    const dir = tmp();
    const athena = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "agent", "personas", "athena.json"), "utf8"));
    writeFileSync(join(dir, "athena.json"), JSON.stringify(athena));
    writeFileSync(join(dir, "a1.json"), JSON.stringify({ ...athena, handle: "a1", optimizers: ["naive", "inverse_vol"] }));
    return dir;
  }
  function skills(): string {
    const dir = tmp();
    for (const skill of new Set([...HARNESS_SKILLS.analyst, ...HARNESS_SKILLS.judge])) {
      mkdirSync(join(dir, skill));
      writeFileSync(join(dir, skill, "SKILL.md"), "# skill\n");
    }
    return dir;
  }
  const read = (env: Record<string, string | undefined>, personaDir: string): ParticipantConfig =>
    readParticipantConfig(env, { dockerSocketProbePaths: [], personaDir });

  test("a seat whose persona lists optimizers runs the agent harness, on its own model", () => {
    const cfg = read({ ...ENV, RM_MEMBER_NAME: "a1", RM_PERSONA: "a1", AGENT_MODEL: "kimi/k3", RM_DAILY_TOKEN_CAP: "2000000", RM_SKILLS_PATH: skills() }, personas());
    expect(cfg.harness).toBe(true);
    expect(cfg.takeCommand).toEqual([...HARNESS_COMMAND]);
    expect(cfg.inferenceWireId).toBe("kimi-k3");
    expect(cfg.dailyTokenCap).toBe(2_000_000);
    expect(cfg.persona?.handle).toBe("a1");
  });

  test("athena (a persona with no optimizers) runs today's one-shot on her current model", () => {
    const cfg = read({ ...ENV, RM_PERSONA: "athena" }, personas());
    expect(cfg.harness).toBe(false);
    expect(cfg.takeCommand).toEqual([...TAKE_COMMAND]);
    expect(cfg.inferenceWireId).toBe("deepseek-v4.1-flash");
    expect(cfg.persona?.bias).toBe(-0.1);
  });

  test("an entry with no persona runs today's one-shot on the shared default model", () => {
    const cfg = read({ ...ENV }, personas());
    expect(cfg.harness).toBeUndefined();
    expect(cfg.persona).toBeUndefined();
    expect(cfg.takeCommand).toEqual([...TAKE_COMMAND]);
    expect(cfg.inferenceWireId).toBe("deepseek-v4.1-flash");
  });

  const houseSeat = (over: Record<string, string>) => ({ ...ENV, RM_MEMBER_NAME: "a1", RM_PERSONA: "a1", RM_DAILY_TOKEN_CAP: "1000", RM_SKILLS_PATH: "", AGENT_MODEL: "kimi/k3", ...over });
  const badModels: Array<[string, RegExp]> = [
    ["nosuchfamily", /unknown/],
    ["kimi/k9", /unknown/],
    ["opencode/big-pickle", /keyless/],
    ["opencode/some-raw-id", /not a registry model.*no cutoff/],
    ["gpt/5.4", /not marked verified for tool calling/],
  ];
  for (const [model, why] of badModels) {
    test(`a house seat whose model is ${model} stops its container naming the entry and the field`, () => {
      const env = houseSeat({ AGENT_MODEL: model, RM_SKILLS_PATH: skills() });
      let err: unknown;
      try {
        read(env, personas());
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(SeatConfigError);
      expect((err as SeatConfigError).entry).toBe('agent "a1"');
      expect((err as SeatConfigError).field).toBe("model");
      expect((err as Error).message).toMatch(why);
    });
  }

  test("a second, valid entry on the same host boots: the refusal is per container", () => {
    const dir = personas();
    expect(() => read(houseSeat({ AGENT_MODEL: "gpt/5.4", RM_SKILLS_PATH: skills() }), dir)).toThrow(SeatConfigError);
    expect(read(houseSeat({ AGENT_MODEL: "claude/sonnet-5-6", RM_SKILLS_PATH: skills() }), dir).inferenceWireId).toBe("claude-sonnet-5-6");
  });

  test("no family is refused by name: every verified model of every family boots", () => {
    for (const model of ["deepseek", "kimi/k3", "claude/sonnet-5-6"]) {
      expect(() => read(houseSeat({ AGENT_MODEL: model, RM_SKILLS_PATH: skills() }), personas())).not.toThrow();
    }
  });

  test("a seat behind the egress proxy must start its runs as their own uid, from a root participant", () => {
    const egress = { RM_EGRESS_URL: "http://egress-proxy:3128", RM_EGRESS_TOKEN: "seat-token" };
    const fieldOf = (env: Record<string, string | undefined>, processUid: number): string => {
      try {
        readParticipantConfig(env, { dockerSocketProbePaths: [], personaDir: personas(), processUid });
      } catch (e) {
        if (e instanceof SeatConfigError) return `${e.field}: ${e.message}`;
        throw e;
      }
      return "none";
    };
    // The proxy holds the model key: a seat behind it that also holds one refuses (issue 1974).
    expect(() => readParticipantConfig({ ...ENV, RM_PERSONA: "athena", ...egress, RM_INFERENCE_KEY: "constructed-key" }, { dockerSocketProbePaths: [], personaDir: personas(), processUid: 0 })).toThrow(/RM_INFERENCE_KEY was injected .* behind the egress proxy/);
    const athena = { ...ENV, RM_INFERENCE_KEY: undefined, RM_PERSONA: "athena", ...egress };
    // No run user: refused, naming the field.
    expect(fieldOf(athena, 0)).toMatch(/^runUser: .*RM_RUN_UID/);
    // A run user, but a participant that is not root and so cannot drop to it.
    expect(fieldOf({ ...athena, RM_RUN_UID: "10001", RM_RUN_GID: "10001" }, 1003)).toMatch(/^runUser: .*not root/);
    // Root, a run user that is root, or one id without the other.
    expect(fieldOf({ ...athena, RM_RUN_UID: "0", RM_RUN_GID: "0" }, 0)).toMatch(/^runUser: .*never runs as root/);
    expect(fieldOf({ ...athena, RM_RUN_UID: "10001" }, 0)).toMatch(/^runUser: .*both/);
    // The shape the image runs: root, with the run user set.
    const cfg = readParticipantConfig({ ...athena, RM_RUN_UID: "10001", RM_RUN_GID: "10001" }, { dockerSocketProbePaths: [], personaDir: personas(), processUid: 0 });
    expect(cfg.runAs).toEqual({ uid: 10001, gid: 10001 });
    expect(cfg.egress).toEqual({ url: "http://egress-proxy:3128", token: "seat-token" });
    expect(cfg.modelKey).toBe(EGRESS_HELD_KEY);
  });

  const refusalOf = async (env: Record<string, string | undefined>, personaDir?: string): Promise<SeatConfigError> => {
    const loops = { agent: async () => {}, judge: async () => {}, diagnose: async () => { throw new Error("refusal must come before the diagnostic"); } } as ParticipantLoops;
    try {
      await runParticipant(env, { loops, read: { dockerSocketProbePaths: [], ...(personaDir === undefined ? {} : { personaDir }) } });
    } catch (e) {
      if (e instanceof SeatConfigError) return e;
      throw e;
    }
    throw new Error("the container booted");
  };
  const judgeSeat = (handle: string, over: Record<string, string> = {}) => ({
    ...ENV, RM_PARTICIPANT_KIND: "judge", RM_TAKE_COMMAND: "", RM_JUDGE_BASE_URL: "https://models.example/v1",
    RM_MEMBER_NAME: handle, RM_PERSONA: handle, RM_DAILY_TOKEN_CAP: "1000", AGENT_MODEL: "kimi/k3", ...over,
  });

  for (const handle of ["ledgerlaw", "touchstone"]) {
    for (const skill of ["swarm-onboarding", "house-judge-scoring", "analyst-sdk"]) {
      test(`${handle} with no ${skill} skill stops at boot naming the entry, the field and the skill (issue 1959)`, async () => {
        const dir = skills();
        expect(readParticipantConfig(judgeSeat(handle, { RM_SKILLS_PATH: dir }), { dockerSocketProbePaths: [] }).harness).toBe(true);
        rmSync(join(dir, skill), { recursive: true });
        const err = await refusalOf(judgeSeat(handle, { RM_SKILLS_PATH: dir }));
        expect([err.entry, err.field]).toEqual([`judge "${handle}"`, "skills"]);
        expect(err.message).toContain(`judge "${handle}": skills "${skill}" is missing`);
      });
    }
  }

  test("a harness analyst and a persona judge with no model stop at boot naming the entry and `model` (issue 1959)", async () => {
    const analyst = await refusalOf(houseSeat({ AGENT_MODEL: "", RM_SKILLS_PATH: skills() }), personas());
    expect([analyst.entry, analyst.field]).toEqual(['agent "a1"', "model"]);
    expect(analyst.message).toContain('agent "a1": model is missing');
    for (const handle of ["ledgerlaw", "touchstone"]) {
      const judge = await refusalOf(judgeSeat(handle, { AGENT_MODEL: "", RM_SKILLS_PATH: skills() }));
      expect([judge.entry, judge.field]).toEqual([`judge "${handle}"`, "model"]);
    }
  });

  test("the four older seats boot with no model, off the harness, on today's take command and model source (issue 1959)", async () => {
    for (const handle of ["athena", "noop-analyst", "robot-money"]) {
      const cfg = readParticipantConfig({ ...ENV, RM_MEMBER_NAME: handle, RM_PERSONA: handle }, { dockerSocketProbePaths: [] });
      expect({ handle, harness: cfg.harness, takeCommand: cfg.takeCommand, model: cfg.inferenceWireId, seatModel: cfg.seatModel })
        .toEqual({ handle, harness: false, takeCommand: [...TAKE_COMMAND], model: ENV.RM_INFERENCE_WIRE_ID, seatModel: undefined });
    }
    const judged: JudgeClientConfig[] = [];
    const loops: ParticipantLoops = {
      agent: async () => {},
      judge: async (c) => void judged.push(c),
      diagnose: async () => ({ apiReachable: true, tokenValid: true, serverMemberId: ENV.RM_MEMBER_ID, identityMatchesRoster: true }),
    };
    await runParticipant({ ...judgeSeat("themis"), AGENT_MODEL: undefined, RM_DAILY_TOKEN_CAP: undefined }, { loops, spendCap: null, read: { dockerSocketProbePaths: [] } });
    // No seat model: the judge runs the served swarm_judge_config.model.
    expect(judged.length).toBe(1);
    expect(judged[0]!.seatModel).toBeUndefined();
    expect(judged[0]!.persona?.judgeBlock).toBeUndefined();
  });

  test("a missing persona file, a missing cap on a harness seat and a missing skill each stop the container by field", () => {
    const dir = personas();
    const fieldOf = (env: Record<string, string | undefined>): string => {
      try {
        read(env, dir);
      } catch (e) {
        if (e instanceof SeatConfigError) return e.field;
        throw e;
      }
      return "none";
    };
    expect(fieldOf({ ...ENV, RM_PERSONA: "nobody" })).toBe("persona");
    expect(fieldOf(houseSeat({ RM_DAILY_TOKEN_CAP: "", RM_SKILLS_PATH: skills() }))).toBe("dailyTokenCap");
    expect(fieldOf(houseSeat({ RM_SKILLS_PATH: tmp() }))).toBe("skills");
    expect(fieldOf(houseSeat({}))).toBe("skills");
    // A judge persona on an agent entry is the wrong character.
    expect(() => readParticipantConfig({ ...ENV, RM_PERSONA: "themis" }, { dockerSocketProbePaths: [] })).toThrow(/themis" is a judge persona, not a analyst one/);
  });
});

// Issue 1971: the JSON parser quotes the bare word it stopped at, and a value with a missing quote can be a key.
describe("issue 1971: a setting that is not JSON is named, and nothing it holds is shown", () => {
  // Assembled at run time, so no secret scanner reads it as a key.
  const bare = ["constructed", "Bare", "Key", "1971"].join("");
  const said = (run: () => unknown): string => {
    try {
      run();
    } catch (err) {
      expect(`${(err as Error).stack}\n${Bun.inspect(err)}`).not.toContain(bare);
      expect((err as Error).cause).toBeUndefined();
      return (err as Error).message;
    }
    throw new Error("expected a refusal");
  };

  test("control: the parser's own message does quote it", () => {
    expect(() => JSON.parse(`{"d":${bare}}`)).toThrow(bare);
  });

  test("the participant's identity, its take command and its csvb command", () => {
    expect(said(() => read({ ...ENV, RM_MEMBER_IDENTITY: `{"publicKeyB64":"p","privateJwk":{"d":${bare}"}}` }))).toBe("RM_MEMBER_IDENTITY is not JSON");
    expect(said(() => read({ ...ENV, RM_TAKE_COMMAND: `["bun",${bare}"]` }))).toBe("RM_TAKE_COMMAND is not JSON");
    expect(said(() => read({ ...ENV, RM_CSVB_COMMAND: `["bun",${bare}"]` }))).toBe("RM_CSVB_COMMAND is not JSON");
  });

  test("the judge's identity and the egress proxy's seats", async () => {
    const { readJudgeClientConfig } = await import("../../agent/participant/judge-client.ts");
    const { readEgressConfig } = await import("../../agent/participant/egress-proxy.ts");
    expect(said(() => readJudgeClientConfig({ ...ENV, RM_JUDGE_BASE_URL: "https://x", RM_MEMBER_IDENTITY: `{"d":${bare}"}` }))).toBe("RM_MEMBER_IDENTITY is not JSON");
    expect(said(() => readEgressConfig({ RM_EGRESS_API_ORIGIN: "http://api:8787", RM_EGRESS_SEATS: `{"token":{"modelKey":${bare}"}}` }))).toBe("RM_EGRESS_SEATS is not JSON");
  });

  test("a seat's persona file", async () => {
    const { loadPersona } = await import("../../agent/participant/personas.ts");
    const dir = mkdtempSync(join(tmpdir(), "rm-persona-"));
    try {
      writeFileSync(join(dir, "athena.json"), `{"handle":${bare}"}`);
      expect(said(() => loadPersona("athena", dir))).toEndWith("file is not JSON");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
