// Shared harness for the integration tests that run a REAL `bun smoke` process
// (issue #1026: smoke-lifecycle, smoke-instance-lock, smoke-journal-lifecycle).
//
// Each test gets its own state root (RM_SMOKE_STATE_ROOT, spec §1.1) and its
// own named instance, so it can never read or disturb the operator's standing
// instance or another test's. The boot runs exactly as an operator runs it —
// `bun --no-env-file scripts/smoke.ts --local blank --migrate --instance <name>`
// — with a hermetic environment: no CI and no GitHub Actions identity (either
// would change the instance and project resolution under test), the `stage`
// policy (spec §4.1; the §4.3 matrix refuses the retired `smoke` value) and a
// funded selector with a placeholder key (no local path calls a model, and the
// key is never forwarded; the inference preflight still resolves a model), and an explicit empty roster unless a test
// plants one. Docker and bun keep the real HOME so builds hit the host's caches.
//
// Teardown is by the instance's own commands (`smoke:down --instance`, then
// `smoke:clean --project`), so a test also exercises the path an operator uses.
// Every harness is also registered with the run scope (issue 1868), so a test
// process ended by SIGINT or SIGTERM still tears it down, images included.
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instancePaths, readStackState, type InstancePaths } from "../../lib/smoke-state.ts";
import { readJournal, type Journal } from "../../lib/smoke-journal.ts";
import { OWNER_COMPOSE_VAR, PROJECT_LABEL, resolveStackEnvironment, stackProjectName } from "../../stack/naming.ts";
import { onTeardown } from "../support/run-scope.ts";

export const repoRoot = join(import.meta.dir, "..", "..", "..");

/** A full boot builds images and waits for health; generous, and still bounded. */
export const BOOT_TIMEOUT_MS = 20 * 60 * 1000;

export interface BootHarness {
  readonly root: string;
  /** Whether this harness made `root` (and so removes it at teardown). */
  readonly ownsRoot: boolean;
  readonly instance: string;
  readonly paths: InstancePaths;
  /** The compose project `bun smoke` derives for this instance (naming.ts, seeded by the instance name). */
  readonly project: string;
  readonly env: Record<string, string>;
  /** An explicit empty roster (§6.1), so the host's ~/.env RM_CREDENTIALS never leaks in. */
  readonly emptyRoster: string;
}

/**
 * A fresh instance. With `opts.root`, the instance shares that state root with
 * another harness (two instances on one host, criterion 33); the root is then
 * the other harness's to remove.
 */
export function harness(prefix: string, opts: { root?: string } = {}): BootHarness {
  const root = opts.root ?? mkdtempSync(join(tmpdir(), `rm-${prefix}-`));
  const instance = `rm_it_${prefix.replace(/[^a-z0-9]/g, "")}_${Math.random().toString(16).slice(2, 8)}`;
  const env: Record<string, string> = { RM_SMOKE_STATE_ROOT: root, RM_ENV: "stage", AGENT_MODEL: "deepseek", OPENCODE_API_KEY: "sk-placeholder-never-forwarded" };
  // OWNER_COMPOSE_VAR: the boot stamps this run's owner on what it creates.
  for (const key of ["PATH", "HOME", "TMPDIR", OWNER_COMPOSE_VAR, "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "BUN_INSTALL", "BUN_INSTALL_CACHE_DIR"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  const emptyRoster = join(root, `credential-${instance}.json`);
  writeFileSync(emptyRoster, JSON.stringify({ agents: {}, judges: {} }));
  const h: BootHarness = {
    root,
    ownsRoot: opts.root === undefined,
    instance,
    paths: instancePaths(root, instance),
    project: stackProjectName("stack", resolveStackEnvironment({}, { seed: instance })),
    env,
    emptyRoster,
  };
  live.set(h, { boots: [], dispose: onTeardown(() => teardownNow(h)) });
  return h;
}

/** Each live harness's boots and its run-scope teardown (which runs teardownNow once). */
const live = new WeakMap<BootHarness, { boots: Bun.Subprocess[]; dispose: () => void }>();

export interface RunningBoot {
  readonly proc: Bun.Subprocess;
  /** Everything the process wrote so far, stdout and stderr interleaved as read. */
  output(): string;
  readonly exited: Promise<number>;
  /** The exit code once the process has exited, else null. */
  exitCode(): number | null;
}

/** The argv an operator types, for this harness's instance. */
export function bootArgs(h: BootHarness, extra: readonly string[] = [], local = "blank"): string[] {
  return ["bun", "--no-env-file", "scripts/smoke.ts", "--local", local, "--migrate", "--instance", h.instance, ...extra];
}

/**
 * Start `bun smoke`. With `tty`, it runs under `script(1)`, so its stdout IS a
 * terminal — the case criterion 26 is about. Without, `proc.pid` is the smoke
 * process itself, which is what the lock and signal tests need.
 */
export function spawnBoot(
  h: BootHarness,
  extra: readonly string[] = [],
  opts: { tty?: boolean; local?: string; ownProcessGroup?: boolean; env?: Record<string, string | undefined>; migrate?: boolean } = {},
): RunningBoot {
  const base = bootArgs(h, extra.length > 0 ? extra : ["--credentials", h.emptyRoster], opts.local);
  // `migrate: false` drops the `--migrate` bootArgs always passes.
  const argv = opts.migrate === false ? base.filter((a) => a !== "--migrate") : base;
  // `env`: per-boot overrides of the harness environment; `undefined` removes a key.
  const env: Record<string, string> = { ...h.env };
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const cmd = opts.tty ? ["script", "-qfec", argv.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" "), "/dev/null"] : argv;
  // `ownProcessGroup`: the boot leads a process group of its own (pgid = its
  // pid), so a test can signal the WHOLE group — what a terminal's Ctrl-C does —
  // without signalling the test runner, which otherwise shares its group.
  const proc = Bun.spawn(cmd, {
    cwd: repoRoot,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: opts.ownProcessGroup === true,
  });
  live.get(h)?.boots.push(proc);
  let text = "";
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  };
  const pumps = Promise.all([pump(proc.stdout as ReadableStream<Uint8Array>), pump(proc.stderr as ReadableStream<Uint8Array>)]);
  let code: number | null = null;
  const exited = (async () => {
    const c = await proc.exited;
    await pumps;
    code = c;
    return c;
  })();
  return { proc, output: () => text, exited, exitCode: () => code };
}

/** Run one of the instance's lifecycle commands (`smoke:status`, `smoke:tui`, `smoke:down`) as its own process. */
export function runCommand(h: BootHarness, script: string, args: readonly string[]): { code: number; out: string } {
  const r = Bun.spawnSync(["bun", "--no-env-file", join("scripts", script), ...args], {
    cwd: repoRoot,
    env: h.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode ?? -1, out: `${r.stdout.toString()}${r.stderr.toString()}` };
}

/**
 * What a failed boot said about why: its own refusal and failure lines first,
 * then the end of its output with the database's lines removed.
 *
 * The boot dumps every container's last 60 log lines when it fails, and the
 * database's are the read-only startup probes' refused `WHERE false` statements
 * (one ERROR and one STATEMENT each), so a plain tail showed only those and
 * hid the real failure. A CI run that said "exit 1" and nothing else is why.
 */
export function bootFailureReport(boot: RunningBoot): string {
  const raw = boot.output();
  const plain = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  const lines = plain.split(/\r?\n/);
  const fromService = (l: string) => /^[a-z0-9-]+-\d+\s+\|/.test(l);
  const causes = lines.filter((l) => /startup failed|FATAL: (?!\s*database)|Refusing|stopped:|readiness|seed|FAIL|refused|Error:/.test(l) && !fromService(l));
  // Compose's progress spinner and the database's probe lines bury everything
  // else; what is left, from the start of the boot's last phase, shows what ran
  // and what each child printed (a failed one-off's own stderr included).
  const quiet = lines.filter((l) => !/^postgres-\d+\s+\|/.test(l) && !/^[^A-Za-z]*(Container |\[\+\]|Network |Volume )/.test(l) && l.trim() !== "");
  const lastPhase = quiet.map((l, i) => (/^phase: /.test(l) ? i : -1)).filter((i) => i >= 0).at(-1) ?? 0;
  const fromPhase = quiet.slice(Math.max(0, lastPhase - 2));
  return `${causes.join("\n").slice(0, 4000)}\n--- from the last phase (database lines and spinners removed) ---\n${fromPhase.join("\n").slice(0, 12000)}`;
}

/**
 * Poll `check` until it holds. With `boot`, a boot that EXITS first fails the
 * wait at once with its own failure lines, instead of burning the whole
 * timeout waiting for a phase a dead process will never reach.
 */
export async function waitFor(check: () => boolean, timeoutMs: number, what: string, boot?: RunningBoot): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    if (boot && boot.exitCode() !== null) {
      throw new Error(`the boot exited ${boot.exitCode()} before ${what}:\n${bootFailureReport(boot)}`);
    }
    await Bun.sleep(150);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}${boot ? `; boot output:\n${bootFailureReport(boot)}` : ""}`);
}

/** The journal on disk, or null while none exists (tolerating a write in flight). */
export function journalNow(h: BootHarness): Journal | null {
  try {
    return readJournal(h.paths);
  } catch {
    return null;
  }
}

export function phaseList(journal: Journal | null): Array<[string, string | null, string]> {
  return (journal?.phases ?? []).map((r) => [r.phase, r.step, r.status]);
}

/** Containers of the project, by compose service, with their state (`running`, `restarting`, `exited`…). */
export function projectContainers(project: string): Record<string, string> {
  const r = Bun.spawnSync(
    ["docker", "ps", "-a", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=com.docker.compose.oneoff=False",
      "--format", '{{.Label "com.docker.compose.service"}}\t{{.State}}'],
    { stdout: "pipe", stderr: "pipe" },
  );
  const out: Record<string, string> = {};
  for (const line of r.stdout.toString().split("\n")) {
    const [service = "", state = ""] = line.trim().split("\t");
    if (service) out[service] = state;
  }
  return out;
}

/** One environment variable of a running service's container, read from Docker. */
export function containerEnv(project: string, service: string, key: string): string | undefined {
  const id = Bun.spawnSync(
    ["docker", "ps", "-q", "--filter", `label=com.docker.compose.project=${project}`, "--filter", `label=com.docker.compose.service=${service}`],
    { stdout: "pipe" },
  ).stdout.toString().trim().split("\n")[0];
  if (!id) return undefined;
  const env = Bun.spawnSync(["docker", "inspect", "--format", "{{json .Config.Env}}", id], { stdout: "pipe" }).stdout.toString();
  const entry = (JSON.parse(env || "[]") as string[]).find((e) => e.startsWith(`${key}=`));
  return entry?.slice(key.length + 1);
}

/**
 * One read-only query against a boot's own `postgres` container, as the local
 * superuser that created it — the test's window onto what the boot left in the
 * database (the enrollment row, the roles' attributes). `null` when the
 * container is not running.
 */
export function bootQuery(project: string, sql: string): string | null {
  const id = Bun.spawnSync(
    ["docker", "ps", "-q", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=com.docker.compose.service=postgres"],
    { stdout: "pipe" },
  ).stdout.toString().trim().split("\n")[0];
  if (!id) return null;
  const r = Bun.spawnSync(["docker", "exec", id, "psql", "-X", "-U", "robotmoney", "-d", "robotmoney", "-Atc", sql], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
}

/** Every path under `dir`, relative, sorted; `[]` when it does not exist. */
export function listTree(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    let names: string[];
    try {
      names = readdirSync(join(dir, rel));
    } catch {
      return;
    }
    for (const name of names) {
      const path = rel ? join(rel, name) : name;
      out.push(`${path}@${statSync(join(dir, path)).mtimeMs}`);
      if (statSync(join(dir, path)).isDirectory()) walk(path);
    }
  };
  walk("");
  return out.sort();
}

/**
 * Stop and reclaim everything this harness's instance brought up: its stack
 * through `smoke:down --instance`, its volume through `smoke:clean --project`,
 * a `docker compose down -v` backstop for a boot killed before it wrote a
 * stack record, and the images its builds tagged. Never throws: a teardown
 * must not mask the test's own failure. Safe to run more than once.
 */
export function teardown(h: BootHarness, boot?: RunningBoot): void {
  try { boot?.proc.kill("SIGKILL"); } catch { /* already gone */ }
  const entry = live.get(h);
  // The first call runs through the run scope's entry, so a later signal does not repeat it.
  if (entry) entry.dispose();
  else teardownNow(h);
}

function teardownNow(h: BootHarness): void {
  for (const proc of live.get(h)?.boots ?? []) {
    try { proc.kill("SIGKILL"); } catch { /* already gone */ }
  }
  try {
    if (readStackState(h.paths) !== null) runCommand(h, "smoke-down.ts", ["--instance", h.instance]);
  } catch { /* backstop below */ }
  Bun.spawnSync(
    ["docker", "compose", "--env-file", "/dev/null", "-p", h.project, "-f", "docker-compose.yml", "down", "-v", "--remove-orphans"],
    { cwd: repoRoot, env: { ...h.env, RM_INSTANCE: h.instance, RM_INSTANCE_STATE_DIR: h.paths.dir, SMOKE_PROJECT: h.project, RM_STACK_ENV_CLASS: "local", RM_STACK_ENV_HASH: "teardown" }, stdout: "ignore", stderr: "ignore" },
  );
  Bun.spawnSync(["bun", "--no-env-file", "scripts/smoke-clean.ts", "--project", h.project], { cwd: repoRoot, env: h.env, stdout: "ignore", stderr: "ignore" });
  removeProjectImages(h.project);
  if (h.ownsRoot) rmSync(h.root, { recursive: true, force: true });
  else rmSync(h.paths.dir, { recursive: true, force: true });
}

/** The images a build of `project` tagged, selected by their project label (docker-compose.yml build labels). */
export function projectImages(project: string): string[] {
  const r = Bun.spawnSync(["docker", "images", "-q", "--no-trunc", "--filter", `label=${PROJECT_LABEL}=${project}`], { stdout: "pipe", stderr: "pipe" });
  return [...new Set(r.stdout.toString().split("\n").map((l) => l.trim()).filter(Boolean))];
}

function removeProjectImages(project: string): void {
  const ids = projectImages(project);
  // `-f`: one image may hold several tags; every container of the project is gone by now.
  if (ids.length > 0) Bun.spawnSync(["docker", "rmi", "-f", ...ids], { stdout: "ignore", stderr: "ignore" });
}

/**
 * Each container of `project` with its id, state and start time: what
 * "untouched" means for another instance's stack. A container that was
 * recreated has a new id; one that was restarted has a new start time.
 */
export function containerIdentity(project: string): Record<string, { id: string; state: string; startedAt: string }> {
  const ids = Bun.spawnSync(
    ["docker", "ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=com.docker.compose.oneoff=False"],
    { stdout: "pipe", stderr: "pipe" },
  ).stdout.toString().split("\n").map((l) => l.trim()).filter(Boolean);
  if (ids.length === 0) return {};
  const out: Record<string, { id: string; state: string; startedAt: string }> = {};
  const inspect = Bun.spawnSync(
    ["docker", "inspect", "--format", '{{index .Config.Labels "com.docker.compose.service"}}\t{{.Id}}\t{{.State.Status}}\t{{.State.StartedAt}}', ...ids],
    { stdout: "pipe", stderr: "pipe" },
  ).stdout.toString();
  for (const line of inspect.split("\n")) {
    const [service = "", id = "", state = "", startedAt = ""] = line.trim().split("\t");
    if (service) out[service] = { id, state, startedAt };
  }
  return out;
}

/** Whether a Docker volume exists. */
export function volumeExists(name: string): boolean {
  return Bun.spawnSync(["docker", "volume", "inspect", name], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
}
