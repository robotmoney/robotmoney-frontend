// The pure half of scripts/ci/minutes-report.ts (docs/plans/ci-reduction-engineering.md,
// part 0): group workflow runs by trigger and job, find the minutes spent on a
// tree that already passed, and the minutes of runs a newer push superseded.
// No I/O here: the CLI reads GitHub and hands these functions plain lists.

export interface Run {
  readonly id: number;
  readonly workflow: string;
  readonly event: string;
  readonly branch: string;
  readonly headSha: string;
  /** `git rev-parse <headSha>^{tree}`, when known. A pull request run tests a merge commit, so its tree is an estimate. */
  readonly tree?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: string;
  readonly conclusion: string;
}

export interface Job {
  readonly runId: number;
  readonly name: string;
  readonly startedAt: string;
  readonly completedAt: string;
}

/** Runs under 1.2 or over 180 minutes are left out, as the baseline in docs/plans/ci-reduction.md did. */
export const MIN_MINUTES = 1.2;
export const MAX_MINUTES = 180;

/** The ruleset's required checks: the wall time per PR ends at the last of these. */
export const REQUIRED_CHECKS = Object.freeze(["unit", "backend", "analyst-sdk"]);

const ms = (iso: string) => Date.parse(iso);
const round = (n: number) => Math.round(n * 10) / 10;

/** PURE. A run's minutes, creation to last update, queue time included. */
export function runMinutes(r: Pick<Run, "createdAt" | "updatedAt">): number {
  return Math.max(0, (ms(r.updatedAt) - ms(r.createdAt)) / 60_000);
}

/** PURE. The runs the report counts: completed, within the minute bounds. */
export function countedRuns(runs: readonly Run[]): Run[] {
  return runs.filter((r) => r.status === "completed" && runMinutes(r) >= MIN_MINUTES && runMinutes(r) <= MAX_MINUTES);
}

/** PURE. The trigger a run belongs to. */
export function triggerOf(r: Pick<Run, "event" | "branch">): string {
  if (r.event === "pull_request") return "pull request";
  if (r.event === "schedule") return "schedule";
  if (r.event === "workflow_dispatch") return "dispatch";
  if (r.event === "push") {
    if (r.branch === "main") return "main";
    if (r.branch.startsWith("releases-")) return "releases-*";
    if (r.branch.startsWith("qa/")) return "qa/**";
    return "other push";
  }
  return r.event;
}

function sumBy<T>(items: readonly T[], key: (t: T) => string, value: (t: T) => number): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of items) out.set(key(t), (out.get(key(t)) ?? 0) + value(t));
  return new Map([...out].map(([k, v]) => [k, round(v)] as const).sort((a, b) => b[1] - a[1]));
}

/** PURE. Minutes by trigger, largest first. */
export function minutesByTrigger(runs: readonly Run[]): Map<string, number> {
  return sumBy(runs, triggerOf, runMinutes);
}

/** PURE. Job minutes by job name, start to completion, largest first. */
export function minutesByJob(jobs: readonly Job[]): Map<string, number> {
  return sumBy(jobs.filter((j) => j.startedAt && j.completedAt), (j) => j.name, (j) => Math.max(0, (ms(j.completedAt) - ms(j.startedAt)) / 60_000));
}

/**
 * PURE. The runs of a workflow on a tree that already had a successful run of
 * the same workflow, created earlier. A run with no tree is never counted.
 */
export function repeatedTreeRuns(runs: readonly Run[]): Run[] {
  const passed = new Map<string, number>();
  for (const r of runs) {
    if (!r.tree || r.conclusion !== "success") continue;
    const key = `${r.workflow}\0${r.tree}`;
    const at = ms(r.updatedAt);
    if (!passed.has(key) || at < passed.get(key)!) passed.set(key, at);
  }
  return runs.filter((r) => {
    if (!r.tree) return false;
    const first = passed.get(`${r.workflow}\0${r.tree}`);
    return first !== undefined && first <= ms(r.createdAt);
  });
}

/**
 * PURE. The runs a newer push superseded: a run of the same workflow, event and
 * branch on another commit was created before this run ended. Schedules and
 * dispatches are never superseded.
 */
export function supersededRuns(runs: readonly Run[]): Run[] {
  const groups = new Map<string, Run[]>();
  for (const r of runs) {
    if (r.event !== "push" && r.event !== "pull_request") continue;
    const key = `${r.workflow}\0${r.event}\0${r.branch}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const out: Run[] = [];
  for (const group of groups.values()) {
    for (const r of group) {
      const newer = group.some((o) => o.headSha !== r.headSha && ms(o.createdAt) > ms(r.createdAt) && ms(o.createdAt) < ms(r.updatedAt));
      if (newer) out.push(r);
    }
  }
  return out;
}

/** PURE. Per pull request head (branch and commit): minutes from the first run's creation to the last required check's end. */
export function prWallTimes(runs: readonly Run[], required: readonly string[] = REQUIRED_CHECKS): Map<string, number> {
  const heads = new Map<string, Run[]>();
  for (const r of runs.filter((x) => x.event === "pull_request")) {
    const key = `${r.branch}@${r.headSha.slice(0, 8)}`;
    heads.set(key, [...(heads.get(key) ?? []), r]);
  }
  const out = new Map<string, number>();
  for (const [key, group] of heads) {
    const req = group.filter((r) => required.includes(r.workflow));
    if (req.length === 0) continue;
    const start = Math.min(...group.map((r) => ms(r.createdAt)));
    const end = Math.max(...req.map((r) => ms(r.updatedAt)));
    out.set(key, round((end - start) / 60_000));
  }
  return out;
}

export interface MinutesReport {
  readonly runs: number;
  readonly total: number;
  readonly byTrigger: Record<string, number>;
  readonly byJob: Record<string, number>;
  readonly repeatedTree: number;
  readonly superseded: number;
  readonly prWallTimes: Record<string, number>;
}

const sum = (runs: readonly Run[]) => round(runs.reduce((a, r) => a + runMinutes(r), 0));

/** PURE. The whole report over every run read; only counted runs enter the totals. */
export function buildReport(allRuns: readonly Run[], jobs: readonly Job[]): MinutesReport {
  const runs = countedRuns(allRuns);
  const ids = new Set(runs.map((r) => r.id));
  return {
    runs: runs.length,
    total: sum(runs),
    byTrigger: Object.fromEntries(minutesByTrigger(runs)),
    byJob: Object.fromEntries(minutesByJob(jobs.filter((j) => ids.has(j.runId)))),
    repeatedTree: sum(repeatedTreeRuns(runs)),
    superseded: sum(supersededRuns(runs)),
    prWallTimes: Object.fromEntries(prWallTimes(runs)),
  };
}

/** PURE. The report as plain text. */
export function formatReport(r: MinutesReport): string {
  const pct = (n: number) => (r.total > 0 ? `${Math.round((n / r.total) * 100)}%` : "0%");
  const table = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `  ${k.padEnd(40)} ${String(v).padStart(8)}`).join("\n");
  const walls = Object.values(r.prWallTimes).sort((a, b) => a - b);
  const median = walls.length > 0 ? walls[Math.floor(walls.length / 2)] : 0;
  return [
    `runs counted: ${r.runs}, minutes: ${r.total}`,
    `\nminutes by trigger:\n${table(r.byTrigger)}`,
    `\nminutes by job:\n${table(r.byJob) || "  (jobs not read; pass --jobs)"}`,
    `\nminutes on a tree that already passed the workflow: ${r.repeatedTree} (${pct(r.repeatedTree)})`,
    `minutes of runs superseded by a newer push: ${r.superseded} (${pct(r.superseded)})`,
    `\npull request heads: ${walls.length}, median wall time to the last required check: ${median} min`,
  ].join("\n");
}
