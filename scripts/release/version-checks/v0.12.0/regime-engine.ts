// Q39-regime-engine/C27-regime-engine (PR 1768, PR 1792; tracking issue 1785): the new producer's own regime tick runs
// one engine, and that engine computes the served methodology v5 alone. Read-only: the ledger as rm_readonly and
// `docker inspect` of the instance's analytics-producer on this host.
//
// Why this and not "main-line and v5 runs succeed" (the issue 1785 draft): PR 1792 (issue 1791, D96 amended) made v5
// the served line and the tick runs v5 only (TICK_REGIME_VERSIONS in backend/src/producer/index.ts). A v4 run after
// the boot would now be the defect. So the check proves the tick of the new image: a regime run that began after the
// analytics-producer container started succeeded, and every regime run that began after it is stamped v5.
//
// WHAT IT REQUIRES:
//   - the instance runs one analytics-producer container, whose start time docker reports;
//   - a regime run began after that start and succeeded (the check polls the ledger for it: stage ticks hourly (D87),
//     production every 3 hours; it gives up at --wait-minutes, default 200);
//   - every regime run that began after that start is stamped v5 (v4 no longer runs on the schedule);
//   - no regime run that began after that start failed.
import type { VersionCheck, VersionCheckContext } from "../../version-check.ts";

export const SERVED = "v5";

export interface PostBootRun {
  readonly id: string;
  /** The run's methodology label (analytics_ledger_methodology_versions.version_label). */
  readonly label: string;
  /** The run's last outcome event (succeeded, degraded, failed), or null while it has only begun. */
  readonly outcome: string | null;
}

/** PURE. The producer's start, from `docker inspect -f {{.State.StartedAt}}`, as an ISO instant; or why it is not one. */
export function startedAtOf(stdout: string): { at: string } | { error: string } {
  const raw = stdout.trim();
  const ms = Date.parse(raw);
  if (raw === "" || !Number.isFinite(ms) || ms <= Date.parse("2000-01-01T00:00:00Z")) return { error: `docker reports no start time for the analytics-producer (${JSON.stringify(raw)})` };
  return { at: new Date(ms).toISOString() };
}

/** PURE. True once the ledger holds a regime run after the boot that settled: succeeded, or failed. */
export function settled(runs: readonly PostBootRun[]): boolean {
  return runs.some((r) => r.outcome === "succeeded" || r.outcome === "failed");
}

/** PURE. Why the regime runs after the boot are not the new engine's v5 tick; empty when they are. */
export function regimeEngineProblems(runs: readonly PostBootRun[], since: string): string[] {
  if (runs.length === 0) return [`no regime run began after the analytics-producer started at ${since}`];
  const out: string[] = [];
  if (!runs.some((r) => r.outcome === "succeeded")) out.push(`no regime run that began after ${since} succeeded (outcomes: ${runs.map((r) => `${r.id} ${r.label} ${r.outcome ?? "running"}`).join(", ")})`);
  for (const r of runs) {
    if (r.label !== SERVED) out.push(`regime run ${r.id} began after the boot stamped ${r.label}: the tick runs ${SERVED} alone`);
    if (r.outcome === "failed") out.push(`regime run ${r.id} (${r.label}) began after the boot and failed`);
  }
  return out;
}

/** The analytics-producer's start on this host, or why it cannot be read. */
export function producerStartedAt(ctx: Pick<VersionCheckContext, "docker" | "project">): { at: string } | { error: string } {
  const project = ctx.project();
  const ps = ctx.docker(["ps", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=com.docker.compose.service=analytics-producer", "--format", "{{.Names}}"]);
  const names = ps.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  if (ps.code !== 0 || names.length !== 1) return { error: `expected one running analytics-producer in ${project}, found ${names.length === 0 ? "none" : names.join(", ")}${ps.code !== 0 ? ` (${ps.stderr.trim()})` : ""}` };
  const inspect = ctx.docker(["inspect", "-f", "{{.State.StartedAt}}", names[0]!]);
  if (inspect.code !== 0) return { error: `docker inspect ${names[0]} failed: ${inspect.stderr.trim()}` };
  return startedAtOf(inspect.stdout);
}

/** The regime runs that began at or after `since` (an ISO instant startedAtOf produced), oldest first. */
export async function readPostBootRegimeRuns(db: { query<T>(text: string): Promise<T[]> }, since: string): Promise<PostBootRun[]> {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(since)) throw new Error(`not an ISO instant: ${since}`);
  return db.query<PostBootRun>(
    `SELECT r.id::text AS id, m.version_label AS label,
            (SELECT e.event_type FROM analytics_ledger_run_events e WHERE e.run_id = r.id AND e.event_type <> 'started' ORDER BY e.sequence DESC LIMIT 1) AS outcome
       FROM analytics_ledger_runs r JOIN analytics_ledger_methodology_versions m ON m.id = r.methodology_version_id
      WHERE r.tool_id = 'regime' AND r.created_at >= '${since}'::timestamptz
      ORDER BY r.id`,
  );
}

export function waitMinutes(argv: readonly string[] = process.argv, dflt = 200): number {
  const i = argv.indexOf("--wait-minutes");
  const v = i >= 0 ? Number(argv[i + 1]) : NaN;
  return Number.isFinite(v) && v >= 0 ? v : dflt;
}

/** Polls the ledger until a regime run after the boot settles, or `waitMs` passes. */
export async function waitForPostBootRuns(ctx: Pick<VersionCheckContext, "db" | "docker" | "project">, opts: { waitMs: number; pollMs: number }): Promise<{ since: string; runs: PostBootRun[] } | { error: string }> {
  const started = producerStartedAt(ctx);
  if ("error" in started) return started;
  const db = await ctx.db();
  const deadline = Date.now() + opts.waitMs;
  let runs = await readPostBootRegimeRuns(db, started.at);
  while (!settled(runs) && Date.now() < deadline) {
    await Bun.sleep(opts.pollMs);
    runs = await readPostBootRegimeRuns(db, started.at);
  }
  return { since: started.at, runs };
}

export async function regimeEngineCheck(ctx: VersionCheckContext, opts: { waitMs: number; pollMs: number }) {
  const read = await waitForPostBootRuns(ctx, opts);
  if ("error" in read) return { found: {}, problems: [read.error] };
  return { found: { producerStartedAt: read.since, runs: read.runs }, problems: regimeEngineProblems(read.runs, read.since) };
}

export default (async (ctx) => regimeEngineCheck(ctx, { waitMs: waitMinutes() * 60_000, pollMs: 2 * 60_000 })) satisfies VersionCheck;
