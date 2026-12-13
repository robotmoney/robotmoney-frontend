// The test run scope (scripts/tests/support/run-scope.ts, issue 1868) without a
// Docker daemon: a run with no reachable Docker still starts and warns, its temp
// root goes on a normal exit, on SIGTERM and on SIGINT, and the start sweep
// removes only the temp roots of dead runs past the safe age.
//
// The child runs are real `bun test` processes over a fixture, started from the
// repo root so the root bunfig.toml preload is the one under test.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DockerRunner } from "../../lib/smoke-volumes.ts";
import { RUN_ROOT_MARKER, RUN_ROOT_PREFIX, sweepStaleRuns } from "../support/run-scope.ts";
import { deadDockerEnv } from "../support/dead-docker.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const FIXTURE = "./scripts/tests/fixtures/run-scope/idle.ts";

function runRoots(base: string): string[] {
  return readdirSync(base).filter((n) => n.startsWith(RUN_ROOT_PREFIX));
}

function startChild(base: string, idleMs: number) {
  const proc = Bun.spawn(["bun", "test", FIXTURE], {
    cwd: repoRoot,
    env: { ...process.env, ...deadDockerEnv(), TMPDIR: base, RM_FIXTURE_IDLE_MS: String(idleMs) },
    stdout: "pipe",
    stderr: "pipe",
  });
  let text = "";
  const pump = async (s: ReadableStream<Uint8Array>) => {
    const d = new TextDecoder();
    for await (const chunk of s) text += d.decode(chunk, { stream: true });
  };
  const pumps = Promise.all([pump(proc.stdout), pump(proc.stderr)]);
  return { proc, output: () => text, done: async () => { const code = await proc.exited; await pumps; return code; } };
}

describe("a test run with no reachable Docker", () => {
  test("still starts: the sweep prints a warning, the tests run, and the run's temp root is gone after", async () => {
    const base = mkdtempSync(join(tmpdir(), "run-scope-base-"));
    const child = startChild(base, 0);
    const code = await child.done();
    const out = child.output();
    expect({ code, out }).toEqual({ code: 0, out: expect.stringContaining("[run-scope] WARNING: the Docker sweep did not run") });
    expect(out).toContain("1 pass");
    // The fixture saw TMPDIR inside a run root under the base, and the root is gone.
    expect(out).toMatch(new RegExp(`FIXTURE_TMPDIR=${base}/${RUN_ROOT_PREFIX}`));
    expect(runRoots(base)).toEqual([]);
    rmSync(base, { recursive: true, force: true });
  }, 60_000);

  for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
    test(`ended by ${signal} it exits ${code} and removes its temp root`, async () => {
      const base = mkdtempSync(join(tmpdir(), "run-scope-base-"));
      const child = startChild(base, 120_000);
      const deadline = Date.now() + 45_000;
      while (!child.output().includes("FIXTURE_TMPDIR=") && Date.now() < deadline) await Bun.sleep(100);
      expect(child.output()).toContain("FIXTURE_TMPDIR=");
      expect(runRoots(base)).toHaveLength(1);
      child.proc.kill(signal);
      expect(await child.done()).toBe(code);
      expect(runRoots(base)).toEqual([]);
      rmSync(base, { recursive: true, force: true });
    }, 90_000);
  }
});

describe("sweepStaleRuns — temp roots", () => {
  const emptyDocker: DockerRunner = (args) =>
    args[0] === "images" || args[0] === "ps" || args[0] === "network"
      ? { exitCode: 0, stdout: "", stderr: "" }
      : { exitCode: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };

  test("removes a dead owner's root past the safe age; keeps an alive owner's, a young one, and one with no owner marker", () => {
    const base = mkdtempSync(join(tmpdir(), "run-scope-sweep-"));
    const now = new Date();
    const old = new Date(now.getTime() - 60 * 60_000);
    const make = (name: string, owner: string | null, mtime: Date) => {
      const dir = join(base, `${RUN_ROOT_PREFIX}${name}`);
      mkdirSync(dir);
      writeFileSync(join(dir, "leftover"), "x");
      if (owner !== null) writeFileSync(join(dir, RUN_ROOT_MARKER), owner);
      utimesSync(dir, mtime, mtime);
      return dir;
    };
    const deadOld = make("deadold", "host:1:1", old);
    const deadYoung = make("deadyoung", "host:1:1", now);
    const aliveOld = make("aliveold", "host:2:2", old);
    const unmarked = make("unmarked", null, old);
    const other = join(base, "not-a-run-root");
    mkdirSync(other);

    const r = sweepStaleRuns({ run: emptyDocker, now, safeAgeMs: 15 * 60_000, tempBase: base, alive: (o) => o === "host:2:2" });
    expect(r.warnings).toEqual([]);
    expect(r.removed).toEqual([deadOld]);
    expect([deadOld, deadYoung, aliveOld, unmarked, other].map(existsSync)).toEqual([false, true, true, true, true]);
    rmSync(base, { recursive: true, force: true });
  });

  test("a Docker failure is a warning, never a throw, and the temp sweep still runs", () => {
    const base = mkdtempSync(join(tmpdir(), "run-scope-sweep-"));
    const r = sweepStaleRuns({ run: () => ({ exitCode: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" }), tempBase: base });
    expect(r.warnings).toEqual([expect.stringContaining("the Docker sweep did not run")]);
    rmSync(base, { recursive: true, force: true });
  });
});
