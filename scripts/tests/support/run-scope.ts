// The run scope of one `bun test` process (issue 1868): who owns what the run
// creates, the teardown that runs on a normal exit and on SIGINT or SIGTERM, a
// temp root that holds every temp folder of the run, and the start-of-run sweep
// that removes what a run killed by SIGKILL left behind.
//
// Two preloads start it: backend/tests/preload.ts (the backend suite) and
// scripts/tests/support/run-scope-preload.ts (root bunfig.toml, `bun test
// scripts/tests`).
//
//   OWNER     `<host>:<pid>:<start time>` of this process (scripts/lib/smoke-reap.ts
//             processOwner). Published as RM_STACK_TEST_OWNER, which
//             docker-compose.yml stamps on every container, volume, network and
//             built image, and which the raw `docker run` spawners pass through
//             stackLabels.
//   TEARDOWN  onTeardown(fn) registers a cleanup. All of them run once, last
//             registered first, at the end of the run (a preload-level afterAll,
//             which bun runs once after every file: `bun test` emits no `exit`
//             event), on SIGINT (exit 130) and on SIGTERM (exit 143).
//   TEMP ROOT `<tmpdir>/rm-test-run-XXXXXX`, holding an owner marker file.
//             TMPDIR points at it, so every `mkdtemp(tmpdir(), …)` in the run
//             lands inside it with no change at the call site. Removed by the
//             teardown.
//   SWEEP     smoke-reap's owner rule over the owner-labelled resources and the
//             temp roots: a resource whose owner is dead and that is older than
//             the safe age is removed. A resource with no owner label is never
//             touched here. A sweep that cannot reach Docker prints a warning and
//             the run goes on: the unit tier has no Docker by design.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "bun:test";
import {
  executeReap,
  listLabeledContainers,
  listManagedNetworks,
  listOwnedImages,
  ownerAlive,
  planReap,
  processOwner,
} from "../../lib/smoke-reap.ts";
import { makeDockerRunner, type DockerRunner } from "../../lib/smoke-volumes.ts";
import { OWNER_COMPOSE_VAR } from "../../stack/naming.ts";

export const RUN_ROOT_PREFIX = "rm-test-run-";
export const RUN_ROOT_MARKER = ".rm-test-run-owner";
/** The run's temp root, for code that keeps scratch outside TMPDIR (scripts/release/sdk-lib.ts homeScratch). */
export const RUN_ROOT_ENV = "RM_TEST_RUN_ROOT";
/** A dead owner's leftovers younger than this are kept: it covers the moments after an owner's exit. */
export const SAFE_AGE_MS = 15 * 60_000;

// ── Teardown registry ───────────────────────────────────────────────────────

const teardowns: { fn: () => void; done: boolean }[] = [];

/** Register a cleanup for the end of the run. Returns a function that runs it now (once) and drops it. */
export function onTeardown(fn: () => void): () => void {
  const entry = { fn, done: false };
  teardowns.push(entry);
  return () => {
    if (entry.done) return;
    entry.done = true;
    try { fn(); } catch { /* a teardown never throws */ }
  };
}

/** Run every registered cleanup that has not run yet, last registered first. */
export function runTeardowns(): void {
  for (const entry of [...teardowns].reverse()) {
    if (entry.done) continue;
    entry.done = true;
    try { entry.fn(); } catch { /* one failure must not stop the rest */ }
  }
}

let signalsInstalled = false;
function installSignalTeardown(): void {
  if (signalsInstalled) return;
  signalsInstalled = true;
  // Registered by a preload, so bun runs it once, after every file's own hooks.
  afterAll(runTeardowns);
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    process.on(signal, () => {
      runTeardowns();
      process.exit(code);
    });
  }
}

// ── Sweep ───────────────────────────────────────────────────────────────────

export interface SweepOptions {
  run?: DockerRunner;
  now?: Date;
  safeAgeMs?: number;
  /** The folder whose `rm-test-run-*` roots are swept; none when omitted. */
  tempBase?: string;
  /** Only these compose projects (a test scopes the sweep to what it made). */
  projects?: readonly string[];
  alive?: (owner: string) => boolean;
}

export interface SweepResult {
  removed: string[];
  warnings: string[];
}

/** Remove the owner-labelled resources and temp roots of dead runs that are past the safe age. Never throws. */
export function sweepStaleRuns(opts: SweepOptions = {}): SweepResult {
  const run = opts.run ?? makeDockerRunner();
  const now = opts.now ?? new Date();
  const safeAgeMs = opts.safeAgeMs ?? SAFE_AGE_MS;
  const alive = opts.alive ?? ownerAlive;
  const inScope = (project: string | null) => opts.projects === undefined || (project !== null && opts.projects.includes(project));
  const removed: string[] = [];
  const warnings: string[] = [];

  try {
    const all = listLabeledContainers(run, "all");
    const owned = all.filter((c) => c.owner && inScope(c.project));
    // A standing (unowned) project's container keeps any image of that project.
    const standing = new Set(all.filter((c) => !c.owner && c.project).map((c) => c.project!));
    const networks = listManagedNetworks(run, "all").filter((n) => n.owner && inScope(n.project));
    const images = listOwnedImages(run).filter((i) => inScope(i.project) && !(i.project && standing.has(i.project)));
    const plan = planReap(owned, { now, olderThanMs: safeAgeMs, ownerAlive: alive, ownerSafeAgeMs: safeAgeMs }, networks, images);
    const out = executeReap(run, plan);
    removed.push(...out.removedContainers, ...out.removedNetworks, ...out.removedVolumes, ...out.removedImages);
    for (const f of [...out.failedContainers, ...out.failedNetworks, ...out.skippedVolumes, ...out.failedImages]) {
      warnings.push(`could not remove ${f.name}: ${f.reason}`);
    }
  } catch (err) {
    warnings.push(`the Docker sweep did not run (${err instanceof Error ? err.message.split("\n")[0] : String(err)}); the tests go on`);
  }

  if (opts.tempBase) {
    let names: string[] = [];
    try {
      names = readdirSync(opts.tempBase).filter((n) => n.startsWith(RUN_ROOT_PREFIX));
    } catch { /* no temp base, nothing to sweep */ }
    for (const name of names) {
      const dir = join(opts.tempBase, name);
      try {
        const marker = join(dir, RUN_ROOT_MARKER);
        if (!existsSync(marker)) continue; // mid-creation, or not ours
        const owner = readFileSync(marker, "utf8").trim();
        if (!owner || alive(owner)) continue;
        if (now.getTime() - statSync(dir).mtimeMs < safeAgeMs) continue;
        rmSync(dir, { recursive: true, force: true });
        removed.push(dir);
      } catch (err) {
        warnings.push(`could not sweep ${dir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return { removed, warnings };
}

// ── Start ───────────────────────────────────────────────────────────────────

export interface RunScope {
  owner: string;
  /** This run's temp root (TMPDIR for the rest of the run). */
  root: string;
}

let scope: RunScope | undefined;

/** Start this process's run scope, once: signal teardown, owner, start sweep, temp root. */
export function startRunScope(): RunScope {
  if (scope) return scope;
  installSignalTeardown();
  const owner = processOwner();
  process.env[OWNER_COMPOSE_VAR] = owner;
  const base = tmpdir();
  const swept = sweepStaleRuns({ tempBase: base });
  for (const w of swept.warnings) console.warn(`[run-scope] WARNING: ${w}`);
  if (swept.removed.length > 0) console.log(`[run-scope] removed ${swept.removed.length} leftover(s) of dead test runs: ${swept.removed.join(", ")}`);
  const root = mkdtempSync(join(base, RUN_ROOT_PREFIX));
  writeFileSync(join(root, RUN_ROOT_MARKER), owner);
  // Registered first, so it runs last: other teardowns may still use the root.
  onTeardown(() => rmSync(root, { recursive: true, force: true }));
  process.env.TMPDIR = root;
  process.env[RUN_ROOT_ENV] = root;
  scope = { owner, root };
  return scope;
}
