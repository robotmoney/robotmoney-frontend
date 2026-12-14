// A test run removes what it creates (issue 1868). Each case runs a REAL child
// `bun test` and reads Docker and the temp folder before and after:
//
//   - one backend test file run to the end, ended by SIGTERM, ended by SIGINT:
//     its postgres container, that container's data volume and its temp root
//     are gone, and nothing carries its owner label afterwards;
//   - an integration boot through smoke-boot-harness ended by SIGTERM: no
//     container, volume, network or image of its compose project is left;
//   - the start-of-run sweep removes a dead run's container, volume, image and
//     temp root past the safe age, and keeps an alive owner's, a young one and
//     an unowned one.
//
// Every check selects by this test's own owner, compose project or label, so
// it never reads or touches anything another run on the host made.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { POSTGRES_IMAGE } from "../../lib/postgres-image.ts";
import { processOwner } from "../../lib/smoke-reap.ts";
import { dockerLabelFlags, OWNER_LABEL, PROJECT_LABEL, resolveStackEnvironment, stackLabels } from "../../stack/naming.ts";
import { RUN_ROOT_MARKER, RUN_ROOT_PREFIX, sweepStaleRuns } from "../support/run-scope.ts";
import { BOOT_TIMEOUT_MS, repoRoot } from "./smoke-boot-harness.ts";

setDefaultTimeout(BOOT_TIMEOUT_MS + 5 * 60_000);

const IDLE = join(repoRoot, "scripts", "tests", "fixtures", "run-scope", "idle.ts");
const HARNESS_BOOT = "./scripts/tests/fixtures/run-scope/harness-boot.ts";

function docker(args: string[]): string {
  const r = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`docker ${args.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString();
}
const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
const byLabel = (label: string) => ({
  containers: lines(docker(["ps", "-aq", "--filter", `label=${label}`])),
  volumes: lines(docker(["volume", "ls", "-q", "--filter", `label=${label}`])),
  networks: lines(docker(["network", "ls", "-q", "--filter", `label=${label}`])),
  images: lines(docker(["images", "-q", "--filter", `label=${label}`])),
});
const NOTHING = { containers: [], volumes: [], networks: [], images: [] };

interface Child {
  proc: Bun.Subprocess;
  owner: string;
  output(): string;
  done(): Promise<number>;
}

function startChild(argv: string[], cwd: string, env: Record<string, string>): Child {
  const proc = Bun.spawn(argv, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  // The child's own owner value, read while it runs: `bun test` is the spawned process itself.
  const owner = processOwner(proc.pid);
  let text = "";
  const pump = async (s: ReadableStream<Uint8Array>) => {
    const d = new TextDecoder();
    for await (const chunk of s) text += d.decode(chunk, { stream: true });
  };
  const pumps = Promise.all([pump(proc.stdout), pump(proc.stderr)]);
  return { proc, owner, output: () => text, done: async () => { const c = await proc.exited; await pumps; return c; } };
}

async function until<T>(what: string, child: Child, timeoutMs: number, read: () => T | null): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = read();
    if (v !== null) return v;
    if (child.proc.exitCode !== null) throw new Error(`the child exited ${child.proc.exitCode} before ${what}:\n${child.output().slice(-4000)}`);
    await Bun.sleep(500);
  }
  throw new Error(`timed out waiting for ${what}:\n${child.output().slice(-4000)}`);
}

function labelsOf(kind: "container" | "volume" | "network" | "image", id: string): Record<string, string> {
  const fmt = kind === "container" || kind === "image" ? "{{json .Config.Labels}}" : "{{json .Labels}}";
  return JSON.parse(docker([kind, "inspect", "--format", fmt, id]).trim() || "{}") ?? {};
}

describe("one backend test file", () => {
  // The backend preload starts the postgres container; the fixture test waits
  // as long as a case asks, so a signal lands while the container is up.
  async function backendRun(idleMs: number, signal?: "SIGTERM" | "SIGINT") {
    const base = mkdtempSync(join(tmpdir(), "cleanup-backend-"));
    const before = readdirSync(base);
    const child = startChild(["bun", "test", IDLE], join(repoRoot, "backend"), { TMPDIR: base, RM_FIXTURE_IDLE_MS: String(idleMs) });
    const label = `${OWNER_LABEL}=${child.owner}`;
    const id = await until("its postgres container", child, 180_000, () => lines(docker(["ps", "-q", "--filter", `label=${label}`]))[0] ?? null);
    // Every resource it made carries the owner label: the container and its data volume.
    expect(labelsOf("container", id)[OWNER_LABEL]).toBe(child.owner);
    const mounts = JSON.parse(docker(["inspect", "--format", "{{json .Mounts}}", id])) as { Type: string; Name?: string }[];
    const volumes = mounts.filter((m) => m.Type === "volume").map((m) => m.Name!);
    expect(volumes.length).toBeGreaterThan(0);
    for (const v of volumes) expect(labelsOf("volume", v)[OWNER_LABEL]).toBe(child.owner);
    if (signal) {
      // Up and serving: the preload is past `docker run`.
      await until("the container to be running", child, 120_000, () => docker(["inspect", "--format", "{{.State.Running}}", id]).trim() === "true" ? true : null);
      child.proc.kill(signal);
    }
    const code = await child.done();
    // The teardown ran before the exit; give Docker 30 seconds to report it.
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && (JSON.stringify(byLabel(label)) !== JSON.stringify(NOTHING))) await Bun.sleep(1000);
    const after = { ...byLabel(label), volumes: volumes.filter((v) => Bun.spawnSync(["docker", "volume", "inspect", v], { stdout: "ignore", stderr: "ignore" }).exitCode === 0) };
    const temp = readdirSync(base);
    rmSync(base, { recursive: true, force: true });
    return { code, after, before, temp, output: child.output() };
  }

  test("run to the end, it leaves no container, volume, network, image or temp folder", async () => {
    const r = await backendRun(0);
    expect({ code: r.code, tail: r.code === 0 ? "" : r.output.slice(-3000) }).toEqual({ code: 0, tail: "" });
    expect(r.after).toEqual(NOTHING);
    expect(r.temp).toEqual(r.before);
  });

  test("ended by SIGTERM while its postgres is up, it exits 143 and leaves nothing within 30 seconds", async () => {
    const r = await backendRun(600_000, "SIGTERM");
    expect(r.code).toBe(143);
    expect(r.after).toEqual(NOTHING);
    expect(r.temp).toEqual(r.before);
  });

  test("ended by SIGINT, it exits 130 and leaves nothing", async () => {
    const r = await backendRun(600_000, "SIGINT");
    expect(r.code).toBe(130);
    expect(r.after).toEqual(NOTHING);
    expect(r.temp).toEqual(r.before);
  });
});

describe("an integration boot through smoke-boot-harness", () => {
  test("ended by SIGTERM, it leaves no container, volume, network or image of its compose project", async () => {
    const base = mkdtempSync(join(tmpdir(), "cleanup-harness-"));
    const child = startChild(["bun", "test", HARNESS_BOOT], repoRoot, { TMPDIR: base });
    try {
      const project = await until("the fixture's project", child, 120_000, () => /FIXTURE_PROJECT=(\S+)/.exec(child.output())?.[1] ?? null);
      const projectLabel = `${PROJECT_LABEL}=${project}`;
      // The api container exists only after the build tagged the project's images
      // (postgres starts before the build, so it is not the signal).
      const id = await until("the project's api container", child, BOOT_TIMEOUT_MS, () =>
        lines(docker(["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=com.docker.compose.service=api"]))[0] ?? null);
      const made = byLabel(projectLabel);
      expect(made.images.length).toBeGreaterThan(0);
      expect(made.networks.length).toBeGreaterThan(0);
      // The owner label is on the containers and images the boot created. The network and any volume carry only the
      // project stamps (issue 1878): compose recreates a network or volume whose labels change, which a standing
      // stack's rolling boot cannot do, so they are found and removed by the project label below.
      expect(labelsOf("container", id)[OWNER_LABEL]).toBe(child.owner);
      for (const i of made.images) expect(labelsOf("image", i)[OWNER_LABEL]).toBe(child.owner);
      for (const n of made.networks) expect(labelsOf("network", n)[OWNER_LABEL]).toBeUndefined();
      for (const v of made.volumes) expect(labelsOf("volume", v)[OWNER_LABEL]).toBeUndefined();

      child.proc.kill("SIGTERM");
      expect(await child.done()).toBe(143);
      const after = {
        ...byLabel(projectLabel),
        containers: lines(docker(["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`])),
        networks: lines(docker(["network", "ls", "-q", "--filter", `label=com.docker.compose.project=${project}`])),
      };
      expect(after).toEqual(NOTHING);
      expect(readdirSync(base)).toEqual([]);
    } finally {
      // A failed assertion must still let the child tear its boot down: SIGTERM, never SIGKILL first.
      if (child.proc.exitCode === null) {
        child.proc.kill("SIGTERM");
        await Promise.race([child.proc.exited, Bun.sleep(180_000)]);
        if (child.proc.exitCode === null) child.proc.kill("SIGKILL");
      }
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("the start-of-run sweep", () => {
  const made: { containers: string[]; volumes: string[]; images: string[] } = { containers: [], volumes: [], images: [] };
  afterAll(() => {
    for (const c of made.containers) Bun.spawnSync(["docker", "rm", "-f", "-v", c], { stdout: "ignore", stderr: "ignore" });
    for (const v of made.volumes) Bun.spawnSync(["docker", "volume", "rm", "-f", v], { stdout: "ignore", stderr: "ignore" });
    for (const i of made.images) Bun.spawnSync(["docker", "rmi", "-f", i], { stdout: "ignore", stderr: "ignore" });
  });

  const project = () => `rm_smoke_stack_${randomBytes(5).toString("hex")}`;
  const environment = resolveStackEnvironment({}, { seed: "test-run-cleanup" });

  function container(p: string, owner: string | undefined, volume?: string): string {
    const name = `${p}-pg-1`;
    made.containers.push(name);
    docker(["create", "--name", name, ...dockerLabelFlags(stackLabels(environment, p, owner)), ...(volume ? ["-v", `${volume}:/srv/data`] : []), POSTGRES_IMAGE]);
    return name;
  }
  const exists = (kind: "container" | "volume" | "image", ref: string) =>
    Bun.spawnSync(["docker", kind, "inspect", ref], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

  test("removes a dead run's container, its volume, its image and its temp root past the safe age; keeps an alive owner's, a young one and an unowned one", async () => {
    // A dead owner: a process that has exited.
    const gone = Bun.spawn(["sleep", "1"]);
    const deadOwner = processOwner(gone.pid);
    await gone.exited;
    const aliveOwner = processOwner();

    // Old: a dead run's container, its pgdata volume, its built image, its temp root.
    const dead = project();
    const volume = `${dead}_pgdata`;
    made.volumes.push(volume);
    docker(["volume", "create", "--label", "robotmoney.smoke=1", ...dockerLabelFlags(stackLabels(environment, dead, deadOwner)), volume]);
    const deadContainer = container(dead, deadOwner, volume);
    const tag = `${dead}-api:latest`;
    made.images.push(tag);
    const build = Bun.spawnSync(["docker", "build", "-q", "-t", tag, ...dockerLabelFlags(stackLabels(environment, dead, deadOwner)), "-"], {
      stdin: Buffer.from(`FROM ${POSTGRES_IMAGE}\n`), stdout: "pipe", stderr: "pipe",
    });
    if (build.exitCode !== 0) throw new Error(`docker build failed: ${build.stderr.toString()}`);
    const tempBase = mkdtempSync(join(tmpdir(), "cleanup-sweep-"));
    const deadRoot = join(tempBase, `${RUN_ROOT_PREFIX}dead`);
    mkdirSync(deadRoot);
    writeFileSync(join(deadRoot, RUN_ROOT_MARKER), deadOwner);
    utimesSync(deadRoot, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    // Kept at any age: an alive owner's, and an unowned (standing) project's.
    const alive = project();
    const aliveContainer = container(alive, aliveOwner);
    const unowned = project();
    const unownedContainer = container(unowned, undefined);
    // Docker reports ages in whole seconds: leave a clear gap before the young one.
    await Bun.sleep(6_000);
    const youngStart = Date.now();
    const young = project();
    const youngContainer = container(young, deadOwner);

    const now = new Date();
    const safeAgeMs = now.getTime() - youngStart + 3_000;
    const r = sweepStaleRuns({ now, safeAgeMs, tempBase, projects: [dead, alive, unowned, young] });
    expect(r.warnings).toEqual([]);
    expect({
      deadContainer: exists("container", deadContainer),
      deadVolume: exists("volume", volume),
      deadImage: exists("image", tag),
      deadRoot: existsSync(deadRoot),
      aliveContainer: exists("container", aliveContainer),
      unownedContainer: exists("container", unownedContainer),
      youngContainer: exists("container", youngContainer),
    }).toEqual({
      deadContainer: false,
      deadVolume: false,
      deadImage: false,
      deadRoot: false,
      aliveContainer: true,
      unownedContainer: true,
      youngContainer: true,
    });
    rmSync(tempBase, { recursive: true, force: true });
  });
});
