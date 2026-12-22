// The worker lanes' Docker liveness signal, exercised through the REAL drain
// loop against ephemeral Postgres (src/worker/runtime.ts + src/ops/heartbeat.ts;
// docker-compose.yml's x-worker-healthcheck reads what these tests read).
//
// The acceptance question this file answers is the one that decides whether the
// check is worth having at all: does it separate a WEDGED lane from an IDLE one
// WITHOUT killing the process? Both cases below keep the worker alive
// throughout, and the wedged case is proved to recover — a dead process could
// not.
//
// Runs in the required backend-integration job against ephemeral Postgres.
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "../src/db/client.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { handlers } from "../src/worker/handlers/index.ts";
import { LANES } from "../src/worker/lanes.ts";
import { startWorker, type WorkerHandle } from "../src/worker/runtime.ts";
import { checkHeartbeatFile, resetHeartbeatWriter } from "../src/ops/heartbeat.ts";

import { useCleanDatabase } from "./support/clean-db.ts";

// Own database, cloned from the migrated template — see support/clean-db.ts.
useCleanDatabase(import.meta.file);

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}
let hangGate = gate();

beforeAll(() => {
  handlers["research.test_heartbeat_hang"] = async () => { await hangGate.opened; return { ok: true }; };
  handlers["research.test_heartbeat_slow"] = async () => { await sleep(600); return { ok: true }; };
  // Claims cleanly (widening the deadline to BUSY via onClaim), then throws
  // once the gate opens — standing in for a handler that fails mid-job while
  // the database is down, so loop.ts's own failure-path UPDATE (its catch
  // block, itself unguarded by a nested try) also throws.
  handlers["research.test_heartbeat_busy_then_dbloss"] = async () => {
    await hangGate.opened;
    throw new Error("handler exploded after the database was pulled out from under it");
  };
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fastOpts = { idlePollMs: 25, schedulerTickMs: 60_000, reaperTickMs: 60_000, shutdownTimeoutMs: 1000 };

let dir: string;
let path: string;
const started: WorkerHandle[] = [];

beforeEach(async () => {
  hangGate = gate();
  resetHeartbeatWriter();
  dir = await mkdtemp(join(tmpdir(), "rm-worker-hb-"));
  path = join(dir, "heartbeat");
  await fixtureDb`DELETE FROM job_runs`;
  await fixtureDb`DELETE FROM jobs`;
  await fixtureDb`DELETE FROM job_schedules`;
});
afterEach(async () => {
  await Promise.all(started.splice(0).map((w) => w.stop()));
  await rm(dir, { recursive: true, force: true });
});

function launch(opts: Parameters<typeof startWorker>[0]): WorkerHandle {
  const w = startWorker(opts);
  started.push(w);
  return w;
}

async function record(): Promise<{ phase: string; staleAfterMs: number; ts: number; detail?: string }> {
  return JSON.parse(await Bun.file(path).text()) as { phase: string; staleAfterMs: number; ts: number; detail?: string };
}

async function waitFor(predicate: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate().catch(() => false)) return;
    await sleep(20);
  }
  throw new Error(`never observed ${what} within ${ms}ms`);
}

test("an IDLE lane with nothing queued stays healthy and keeps reporting — idleness is not failure", async () => {
  launch({ lane: LANES.generic, workerId: "idle-research", heartbeatFile: path, ...fastOpts });

  await waitFor(async () => (await checkHeartbeatFile(path)).healthy, 3000, "the first healthy heartbeat");
  const first = await record();
  await sleep(1200); // several idle poll cycles AND past the write-coalescing window
  const second = await record();

  // Still healthy, and smokenstrably still WRITING — not one boot record frozen
  // in place that would age out later.
  expect((await checkHeartbeatFile(path)).healthy).toBe(true);
  expect(second.ts).toBeGreaterThan(first.ts);
  expect(second.phase).toBe("idle");
});

test("a lane whose loop is wedged inside a job goes UNHEALTHY while the process stays alive — and recovers when it unwedges", async () => {
  // The whole point of the check. A 400ms job budget stands in for the shipped
  // 15 minutes; nothing else about the path differs.
  launch({
    lane: LANES.generic, workerId: "wedged-research", heartbeatFile: path,
    ...fastOpts, jobProgressTimeoutMs: 400, idleProgressTimeoutMs: 60_000,
  });
  const [{ id }] = await fixtureDb`INSERT INTO jobs (kind, payload) VALUES ('research.test_heartbeat_hang', '{}') RETURNING id`;

  // The loop claims the job and widens its deadline for the duration.
  await waitFor(async () => (await record()).phase === "busy", 3000, "the lane entering its busy phase");
  expect((await record()).detail).toContain(`job ${id}`);
  expect((await checkHeartbeatFile(path)).healthy).toBe(true); // inside the budget

  // The handler never returns. Past the budget, the lane reports unhealthy.
  await sleep(700);
  const stalled = await checkHeartbeatFile(path);
  expect(stalled.healthy).toBe(false);
  expect(stalled.reason).toContain("no progress");

  // ...and the process was ALIVE the whole time: the job is still held (its
  // lease is being renewed from this very process), and releasing the handler
  // returns the lane to healthy. A crashed worker could do neither.
  const [held] = await sql`SELECT status, locked_by FROM jobs WHERE id = ${id}`;
  expect(held.status).toBe("running");
  expect(held.locked_by).toBe("wedged-research");

  hangGate.open();
  await waitFor(async () => (await checkHeartbeatFile(path)).healthy, 3000, "recovery to healthy");
  expect((await record()).phase).toBe("idle");
});

test("a legitimately slow job does NOT go red: the busy budget covers it, and the idle budget is restored after", async () => {
  launch({
    lane: LANES.generic, workerId: "slow-research", heartbeatFile: path,
    ...fastOpts, jobProgressTimeoutMs: 10_000, idleProgressTimeoutMs: 60_000,
  });
  const [{ id }] = await fixtureDb`INSERT INTO jobs (kind, payload) VALUES ('research.test_heartbeat_slow', '{}') RETURNING id`;

  await waitFor(async () => (await record()).phase === "busy", 3000, "the lane entering its busy phase");
  expect((await record()).staleAfterMs).toBe(10_000); // the JOB budget, not the idle one

  // 600ms of honest work with no intermediate heartbeat: healthy throughout.
  for (let i = 0; i < 6; i++) {
    expect((await checkHeartbeatFile(path)).healthy).toBe(true);
    await sleep(100);
  }

  await waitFor(async () => {
    const [row] = await sql`SELECT status FROM jobs WHERE id = ${id}`;
    return row?.status === "succeeded";
  }, 3000, "the slow job completing");
  // Critically, the wide budget is NOT left behind — a finished lane that kept
  // advertising 10s would mask the next stall for that long.
  await waitFor(async () => (await record()).phase === "idle", 3000, "the return to the idle budget");
  expect((await record()).staleAfterMs).toBe(60_000);
});

test("the budget the lane reports comes from its configured knobs, so compose and code cannot drift apart", async () => {
  launch({
    lane: LANES.generic, workerId: "knobs-research", heartbeatFile: path,
    ...fastOpts, idleProgressTimeoutMs: 12_345,
  });

  await waitFor(async () => (await record()).phase === "idle", 3000, "an idle heartbeat");
  expect((await record()).staleAfterMs).toBe(12_345);
});

test("a lane that has LOST ITS DATABASE goes unhealthy — 'process alive' is not 'serving'", async () => {
  // The same distinction the api's /health check makes, and the reason the drain
  // loop's catch branch deliberately does NOT record progress: a claim query
  // that throws every cycle is not a working lane, however alive the process is.
  //
  // Fault injected for real, by renaming the table out from under the claim
  // query — a stubbed-out client would not exercise the loop's actual error
  // path. Restored in `finally` because this ephemeral Postgres is shared with
  // every later test file.
  launch({
    lane: LANES.generic, workerId: "dbless-research", heartbeatFile: path,
    ...fastOpts, idleProgressTimeoutMs: 300,
  });
  await waitFor(async () => (await checkHeartbeatFile(path)).healthy, 3000, "a healthy idle lane first");

  await fixtureDb`ALTER TABLE jobs RENAME TO jobs_fault_injection`;
  try {
    await sleep(700); // past the 300ms idle budget, with every cycle throwing
    const verdict = await checkHeartbeatFile(path);
    expect(verdict.healthy).toBe(false);
    expect(verdict.reason).toContain("no progress");
  } finally {
    await fixtureDb`ALTER TABLE jobs_fault_injection RENAME TO jobs`;
  }

  // Recovery proves the process never died — it was up and failing the whole
  // time, which is exactly the state a process-existence probe would call green.
  await waitFor(async () => (await checkHeartbeatFile(path)).healthy, 5000, "recovery once the database returns");
});

test("a DB outage that hits MID-JOB narrows the stale BUSY budget back down instead of leaving it in place", async () => {
  // Distinct from the idle-outage case above: here the loop is already BUSY —
  // onClaim (loop.ts) has widened the on-disk deadline to the wide job budget
  // — when the database disappears. If the drainLoop catch skipped the beat
  // (the old behavior), that wide budget would sit uncorrected and the lane
  // would keep reporting healthy for up to the full job budget even though it
  // is fully stalled. The fix must narrow it back to the idle budget instead.
  launch({
    lane: LANES.generic, workerId: "midjob-dbloss-research", heartbeatFile: path,
    ...fastOpts, jobProgressTimeoutMs: 10_000, idleProgressTimeoutMs: 300,
  });
  const [{ id }] = await fixtureDb`INSERT INTO jobs (kind, payload) VALUES ('research.test_heartbeat_busy_then_dbloss', '{}') RETURNING id`;

  // Claimed cleanly (DB is fine at this point) — the loop is now on the WIDE
  // (10s) budget.
  await waitFor(async () => (await record()).phase === "busy", 3000, "the lane entering its busy phase");
  expect((await record()).detail).toContain(`job ${id}`);
  expect((await record()).staleAfterMs).toBe(10_000);

  // Pull the database out from under the in-flight job. The handler will
  // throw once released below; loop.ts's own failure-path UPDATE then throws
  // too (the table is gone), so processOneJob() itself rejects — the exact
  // path the drainLoop catch branch must handle.
  await fixtureDb`ALTER TABLE jobs RENAME TO jobs_fault_injection`;
  try {
    hangGate.open();

    // Give the rejected processOneJob() a moment to propagate into the catch
    // and write its beat, then wait well past the NARROW (300ms) idle budget
    // but nowhere near the WIDE (10s) one. Under the pre-fix behavior (no beat
    // on error) the on-disk record would still be the 10s-budget "busy" write
    // from above and would report healthy here — this assertion is the one
    // that closes the gap.
    await sleep(700);
    const verdict = await checkHeartbeatFile(path);
    expect(verdict.healthy).toBe(false);
    expect(verdict.reason).toContain("no progress");
    // And it was narrowed, not just eventually-stale on the old wide budget:
    // the record itself now advertises the idle-sized budget.
    const rec = await record();
    expect(rec.staleAfterMs).toBe(300);
    expect(rec.phase).toBe("faulted");
  } finally {
    await fixtureDb`ALTER TABLE jobs_fault_injection RENAME TO jobs`;
  }

  // Recovery: the process stayed alive throughout (the job row itself never
  // got its failure recorded, since that write is what threw — it is still
  // owned 'running' by this worker) and the drain loop keeps cycling once the
  // database returns, so a fresh claim query succeeds and the lane goes
  // healthy again.
  await waitFor(async () => (await checkHeartbeatFile(path)).healthy, 5000, "recovery once the database returns");
});

test("a SUSTAINED database outage stays unhealthy across many failed cycles, not just the first one", async () => {
  // Real wall-clock timing (see below) pushes this comfortably past bun's
  // 5000ms default per-test timeout; bunfig.toml's [test] timeout=30000
  // covers the suite default, but this one still asks for its own explicit
  // margin so it can't flake on a slower CI box.
  // The MID-JOB test above proves the `faulted` beat fires on the FIRST
  // failure after a success (the edge). It does not prove what happens on the
  // SECOND, THIRD, ... failure in a row — and that is exactly where the
  // regression this test targets lived: a beat written unconditionally on
  // every failed cycle (the code that shipped in 595130b, this fix's parent
  // commit) refreshes `ts` to "now" every cycle, so `age` never grows and the
  // lane reports healthy forever during a PERMANENT outage.
  //
  // Reproducing that requires idlePollMs to actually exceed heartbeat.ts's
  // MIN_WRITE_INTERVAL_MS write-coalescing window (1000ms, not exported — no
  // injection seam exists for it). Below that threshold, repeated same-phase
  // writes get suppressed by the coalescer itself regardless of whether
  // drainLoop's catch branch is edge- or level-triggered, which is why the
  // OTHER db-loss tests in this file (idlePollMs: 25 via fastOpts) do NOT
  // discriminate fixed-vs-broken here — this is the one case in the file that
  // deliberately uses real, near-production wall-clock timing instead of the
  // compressed fastOpts scale, specifically so idlePollMs lands on the
  // production side (2s default) of that 1000ms line.
  const idlePollMs = 1200; // > MIN_WRITE_INTERVAL_MS, same ordering as production's 2000ms default
  const idleProgressTimeoutMs = 2500; // a small multiple of idlePollMs, so several cycles fit inside one budget window
  launch({
    lane: LANES.generic, workerId: "sustained-dbloss-research", heartbeatFile: path,
    idlePollMs, schedulerTickMs: 60_000, reaperTickMs: 60_000, shutdownTimeoutMs: 1000,
    idleProgressTimeoutMs,
  });
  await waitFor(async () => (await checkHeartbeatFile(path)).healthy, 3000, "a healthy idle lane first");

  await fixtureDb`ALTER TABLE jobs RENAME TO jobs_fault_injection`;
  try {
    await waitFor(async () => (await record()).phase === "faulted", 3000, "the first faulted beat");
    const first = await record();

    // Let the outage run for several MORE poll cycles — spanning more than one
    // full idleProgressTimeoutMs window past that first beat, not just a
    // single transition.
    await sleep(idlePollMs * 3 + 500);

    // Under the pre-fix unconditional-beat code, each of those extra failed
    // cycles would have rewritten `ts` to "now" (idlePollMs is above the
    // coalescing window, so none of those writes get suppressed), so `age`
    // would never exceed idlePollMs and this would report healthy — for as
    // long as the outage continues. The fix must report unhealthy here.
    const verdict = await checkHeartbeatFile(path);
    expect(verdict.healthy).toBe(false);
    expect(verdict.reason).toContain("no progress");

    // And the on-disk record is still the FROZEN first faulted beat, not a
    // moving target that just happened to be read at a stale instant.
    const rec = await record();
    expect(rec.phase).toBe("faulted");
    expect(rec.ts).toBe(first.ts);
  } finally {
    await fixtureDb`ALTER TABLE jobs_fault_injection RENAME TO jobs`;
  }

  await waitFor(async () => (await checkHeartbeatFile(path)).healthy, 5000, "recovery once the database returns");
}, 20_000);

// issue #614 AC1: "A frozen scheduler cannot report green." Before this,
// tickScheduler ran inside runtime.ts's generic `periodic()` helper, which
// swallows errors and never writes a heartbeat at all — the container's ONE
// heartbeat file was kept fresh entirely by the UNRELATED drain loop, so a
// scheduler wedged on a stuck transaction (or throwing on every tick) was
// invisible as long as the lane had nothing else to claim. These tests exist
// against the scheduler's OWN heartbeat file so that scenario can no longer
// hide.
test("the scheduler tick keeps its own heartbeat fresh, independent of the drain loop", async () => {
  const schedulerPath = join(dir, "heartbeat.scheduler");
  launch({
    lane: LANES.generic, workerId: "sched-research", heartbeatFile: path,
    schedulerHeartbeatFile: schedulerPath, schedulerProgressTimeoutMs: 500,
    ...fastOpts, schedulerTickMs: 60, idleProgressTimeoutMs: 60_000,
  });

  // The boot record is healthy too, and stays on file until the boot work settles and the first tick returns.
  await waitFor(async () => (await checkHeartbeatFile(schedulerPath)).healthy
    && (JSON.parse(await Bun.file(schedulerPath).text()) as { phase: string }).phase === "idle", 3000, "the first healthy scheduler heartbeat of a tick");
  const first = JSON.parse(await Bun.file(schedulerPath).text()) as { ts: number; phase: string };
  expect(first.phase).toBe("idle");
  await sleep(1200); // past the write-coalescing window (MIN_WRITE_INTERVAL_MS = 1000ms)
  const second = JSON.parse(await Bun.file(schedulerPath).text()) as { ts: number };
  expect(second.ts).toBeGreaterThan(first.ts); // still actively ticking, not one frozen record
});

test("a scheduler that cannot progress goes UNHEALTHY on its own file while an idle drain loop stays healthy — the exact production incident this issue was filed from", async () => {
  const schedulerPath = join(dir, "heartbeat.scheduler");
  launch({
    lane: LANES.generic, workerId: "sched-fault-research", heartbeatFile: path,
    schedulerHeartbeatFile: schedulerPath, schedulerProgressTimeoutMs: 300,
    ...fastOpts, schedulerTickMs: 40, idleProgressTimeoutMs: 60_000,
  });
  await waitFor(async () => (await checkHeartbeatFile(schedulerPath)).healthy, 3000, "a healthy scheduler first");
  // The drain loop has nothing queued and reports healthy too — proving the
  // two signals are genuinely independent, not one masking the other.
  await waitFor(async () => (await checkHeartbeatFile(path)).healthy, 3000, "a healthy idle drain loop");

  await fixtureDb`ALTER TABLE job_schedules RENAME TO job_schedules_fault_injection`;
  try {
    await sleep(700); // several failing ticks, past the 300ms scheduler budget
    const schedulerVerdict = await checkHeartbeatFile(schedulerPath);
    expect(schedulerVerdict.healthy).toBe(false);
    expect(schedulerVerdict.reason).toContain("no progress");
    // This is the bug: the drain loop is doing fine (nothing to claim, so its
    // claim query against `jobs` never touches the renamed table) and would,
    // pre-#614, have been the ONLY heartbeat in the container — masking the
    // frozen scheduler entirely.
    expect((await checkHeartbeatFile(path)).healthy).toBe(true);
  } finally {
    await fixtureDb`ALTER TABLE job_schedules_fault_injection RENAME TO job_schedules`;
  }

  await waitFor(async () => (await checkHeartbeatFile(schedulerPath)).healthy, 3000, "recovery once job_schedules returns");
}, 20_000);
