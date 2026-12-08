// The CI minutes report's pure parts (docs/plans/ci-reduction-engineering.md,
// part 0), on fixed run lists: trigger grouping, minutes on a tree that already
// passed, and runs a newer push superseded.
import { describe, expect, test } from "bun:test";
import {
  buildReport, countedRuns, minutesByJob, minutesByTrigger, prWallTimes, repeatedTreeRuns, runMinutes, supersededRuns, triggerOf, type Run,
} from "../../ci/minutes-report-lib.ts";

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 0, 0) + min * 60_000).toISOString();
let nextId = 1;
const run = (o: Partial<Run> & { start: number; end: number }): Run => ({
  id: nextId++, workflow: "unit", event: "push", branch: "main", headSha: "a".repeat(40), tree: "t1",
  createdAt: at(o.start), updatedAt: at(o.end), status: "completed", conclusion: "success", ...o,
});

describe("trigger grouping", () => {
  test("each event and branch maps to its trigger", () => {
    expect(triggerOf({ event: "pull_request", branch: "feat/x" })).toBe("pull request");
    expect(triggerOf({ event: "push", branch: "main" })).toBe("main");
    expect(triggerOf({ event: "push", branch: "releases-0.12.x" })).toBe("releases-*");
    expect(triggerOf({ event: "push", branch: "qa/0.12.x-20261201" })).toBe("qa/**");
    expect(triggerOf({ event: "schedule", branch: "main" })).toBe("schedule");
    expect(triggerOf({ event: "workflow_dispatch", branch: "main" })).toBe("dispatch");
    expect(triggerOf({ event: "push", branch: "analyst-sdk/releases-0.10.x" })).toBe("other push");
  });

  test("minutes add up per trigger, and runs outside the bounds are left out", () => {
    const runs = countedRuns([
      run({ start: 0, end: 10 }),
      run({ start: 0, end: 5, event: "pull_request", branch: "feat/x" }),
      run({ start: 0, end: 1 }), // under 1.2 min
      run({ start: 0, end: 200 }), // over 180 min
      run({ start: 0, end: 20, status: "in_progress" }),
    ]);
    expect(runs).toHaveLength(2);
    expect(Object.fromEntries(minutesByTrigger(runs))).toEqual({ main: 10, "pull request": 5 });
    expect(runMinutes(runs[0]!)).toBe(10);
  });

  test("job minutes add up by name", () => {
    const jobs = [
      { runId: 1, name: "unit / unit", startedAt: at(0), completedAt: at(4) },
      { runId: 2, name: "unit / unit", startedAt: at(0), completedAt: at(3) },
      { runId: 2, name: "backend / backend", startedAt: at(0), completedAt: at(30) },
    ];
    expect(Object.fromEntries(minutesByJob(jobs))).toEqual({ "backend / backend": 30, "unit / unit": 7 });
  });
});

describe("a duplicate tree", () => {
  test("a later run on a tree that already passed the workflow is counted; the first run is not", () => {
    const first = run({ start: 0, end: 10, branch: "qa/0.12.x-1", headSha: "b".repeat(40), tree: "T" });
    const again = run({ start: 20, end: 30, branch: "releases-0.12.x", headSha: "c".repeat(40), tree: "T" });
    const other = run({ start: 20, end: 30, workflow: "backend", tree: "T" });
    expect(repeatedTreeRuns([first, again, other]).map((r) => r.id)).toEqual([again.id]);
  });

  test("red control: a tree whose earlier run failed, or that ran at the same time, is not counted", () => {
    const failed = run({ start: 0, end: 10, tree: "T", conclusion: "failure" });
    const retry = run({ start: 20, end: 30, tree: "T" });
    const a = run({ start: 0, end: 10, tree: "S" });
    const overlap = run({ start: 5, end: 15, tree: "S" });
    expect(repeatedTreeRuns([failed, retry])).toEqual([]);
    expect(repeatedTreeRuns([a, overlap])).toEqual([]);
    expect(repeatedTreeRuns([run({ start: 0, end: 10, tree: undefined }), run({ start: 20, end: 30, tree: undefined })])).toEqual([]);
  });
});

describe("a superseded run", () => {
  test("a run whose branch got a newer commit before it ended is counted", () => {
    const old = run({ start: 0, end: 30, event: "pull_request", branch: "feat/x", headSha: "1".repeat(40) });
    const newer = run({ start: 10, end: 40, event: "pull_request", branch: "feat/x", headSha: "2".repeat(40) });
    expect(supersededRuns([old, newer]).map((r) => r.id)).toEqual([old.id]);
  });

  test("red control: a newer commit after the run ended, another branch, a rerun of the same commit, or a schedule is not counted", () => {
    const done = run({ start: 0, end: 10, branch: "main", headSha: "1".repeat(40) });
    const later = run({ start: 20, end: 30, branch: "main", headSha: "2".repeat(40) });
    const elsewhere = run({ start: 5, end: 30, branch: "releases-0.12.x", headSha: "3".repeat(40) });
    const rerun = run({ start: 5, end: 15, branch: "main", headSha: "1".repeat(40) });
    const nightly = run({ start: 0, end: 30, event: "schedule", headSha: "4".repeat(40) });
    const nightly2 = run({ start: 5, end: 30, event: "schedule", headSha: "5".repeat(40) });
    expect(supersededRuns([done, later, elsewhere, rerun, nightly, nightly2])).toEqual([]);
  });
});

describe("the whole report", () => {
  test("wall time per PR head ends at the last required check", () => {
    const sha = "9".repeat(40);
    const runs = [
      run({ start: 0, end: 8, event: "pull_request", branch: "feat/y", headSha: sha, workflow: "unit" }),
      run({ start: 0, end: 30, event: "pull_request", branch: "feat/y", headSha: sha, workflow: "backend" }),
      run({ start: 0, end: 45, event: "pull_request", branch: "feat/y", headSha: sha, workflow: "integration" }),
    ];
    expect(Object.fromEntries(prWallTimes(runs))).toEqual({ "feat/y@99999999": 30 });
  });

  test("totals, repeated-tree and superseded minutes on one fixed list", () => {
    const runs = [
      run({ start: 0, end: 10, branch: "qa/a", headSha: "1".repeat(40), tree: "T" }),
      run({ start: 20, end: 30, branch: "releases-0.12.x", headSha: "2".repeat(40), tree: "T" }),
      run({ start: 0, end: 30, event: "pull_request", branch: "feat/x", headSha: "3".repeat(40), tree: "U" }),
      run({ start: 10, end: 40, event: "pull_request", branch: "feat/x", headSha: "4".repeat(40), tree: "V" }),
    ];
    const r = buildReport(runs, []);
    expect(r.runs).toBe(4);
    expect(r.total).toBe(80);
    expect(r.repeatedTree).toBe(10);
    expect(r.superseded).toBe(30);
    expect(r.byTrigger).toEqual({ "pull request": 60, "qa/**": 10, "releases-*": 10 });
  });
});
