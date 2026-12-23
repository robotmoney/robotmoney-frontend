// Issue 1907: the v0.13.2 production preflight (P08-log-baseline, run
// 20261215T224500Z, production on v0.13.1) listed three request-pool refusals
// no rule matched. The projections' statement fan-out behind them is fixed in
// 0.14.0 (backend/tests/projects-request-pool.test.ts), so an older release
// warns and that release and later ones fail if a line returns.
// RED CONTROLS: another gate, another path, and any other read failure of the
// allocation framework stay unclassified.
//
// The three lines are the `sample` fields of that step's receipt
// (prod-gate-baseline.json), copied verbatim.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPoolGate } from "../../../backend/src/db/pool-gate.ts";
import { classify, inventory, inventoryVerdict, validateRules } from "../../lib/gate/log-inventory.ts";

const committed = validateRules(JSON.parse(readFileSync(join(import.meta.dir, "../../lib/gate/log-classifications.json"), "utf8")));
const SOURCE = "rm_smoke_stack_d8f827cd30-api-1";
const groupsOf = (line: string) => classify(inventory(SOURCE, [{ ts: null, text: line }]), committed);

const BRIEF = "api error (503 /api/swarm/brief) db_saturated gate=request: 92 |           grant: () => resolve(permit()),";
const PENDING = "api error (503 /api/swarm/participants/pending) db_saturated gate=request: 92 |           grant: () => resolve(permit()),";
const ALLOCATION = "allocation-framework: target change record read failed, serving none: 92 |           grant: () => resolve(permit()),";
const RECORDED = [
  [BRIEF, "known-request-pool-saturated-brief"],
  [PENDING, "known-request-pool-saturated-pending"],
  [ALLOCATION, "known-request-pool-saturated-allocation"],
] as const;

describe("the three recorded saturation lines are known issue 1907", () => {
  for (const [line, id] of RECORDED) {
    test(id, () => {
      const groups = groupsOf(line);
      expect(groups.map((g) => [g.level, g.rule?.id, g.rule?.class, g.rule?.issue])).toEqual([["ERROR", id, "known-issue", "1907"]]);
      const fixedIn = groups[0]!.rule!.fixedIn!;
      expect(fixedIn).toBe("0.14.0");
      const [major, minor] = fixedIn.split(".").map(Number);
      for (const [mode, release] of [["baseline", undefined], ["post-release", "v0.13.1"]] as const) {
        const v = inventoryVerdict(groups, mode, release);
        expect(v.failures).toEqual([]);
        expect(v.warnings.join("\n")).toContain(id);
      }
      for (const release of [`v${fixedIn}`, `v${major}.${minor}.1`, `v${major}.${minor! + 1}.0`]) {
        expect(inventoryVerdict(groups, "post-release", release).failures.join("\n")).toContain("still present after the release that fixes it");
      }
    });
  }
});

test("a refusal the current code logs still matches, with its holders named on the line", async () => {
  const gate = createPoolGate("request", 1, 0);
  const release = await gate.acquire();
  const err = await gate.acquire().then(() => { throw new Error("expected a refusal"); }, (e: unknown) => e);
  release();
  // The first line of bun's excerpt, as console.error prints it after a prefix.
  const excerpt = Bun.inspect(err).split("\n")[0]!;
  expect(groupsOf(`allocation-framework: target change record read failed, serving none: ${excerpt}`)[0]!.rule?.id).toBe("known-request-pool-saturated-allocation");
  // The line backend/tests/api-pool-saturation.test.ts reads from the running api.
  expect(groupsOf(`api error (503 /api/swarm/brief) db_saturated gate=request: held by /api/dashboards/list2 x6; ${excerpt}`)[0]!.rule?.id).toBe("known-request-pool-saturated-brief");
});

// The refusal text names who held the pool; a rule reads only what refused and where.
const held = (line: string, holders: string) => line.replace("gate=request:", `gate=request: held by ${holders};`);
const SESSIONS = BRIEF.replace("/api/swarm/brief", "/api/swarm/sessions");
const HOLDERS = [
  "/api/projects/:slug x6",
  "/api/dashboards/list2 x4, background x2",
  "/api/projects/geckoterminal-throttled x6",
  "/api/projects/a;geckoterminal-throttled x5, background x1",
  "/api/projects/a%3Bgeckoterminal-throttled x6",
  "/api/projects/a;CONNECT_TIMEOUT;b x1, /api/projects/x1;source_value_versions_one_successor_idx x5",
];

describe("the holders named on a refusal do not change how it is graded", () => {
  for (const holders of HOLDERS) {
    test(holders, () => {
      const sessions = groupsOf(held(SESSIONS, holders));
      expect(sessions.map((g) => g.rule)).toEqual([null]);
      expect(inventoryVerdict(sessions, "post-release", "v0.14.0").unclassifiedErrors).toBe(1);
      for (const [line, id] of [[BRIEF, "known-request-pool-saturated-brief"], [PENDING, "known-request-pool-saturated-pending"]] as const) {
        const groups = groupsOf(held(line, holders));
        expect(groups.map((g) => g.rule?.id)).toEqual([id]);
        expect(inventoryVerdict(groups, "post-release", "v0.14.0").failures.join("\n")).toContain("still present after the release that fixes it");
      }
    });
  }

  test("refusals of one path share a group whoever held the pool; refusals of two paths never do", () => {
    const lines = [
      ...HOLDERS.flatMap((h) => [held(BRIEF, h), held(SESSIONS, h)]),
      BRIEF,
      BRIEF.replace("/api/swarm/brief", "/api/projects/1"),
      BRIEF.replace("/api/swarm/brief", "/api/projects/2"),
      ...["a", "b"].map((end) => BRIEF.replace("/api/swarm/brief", `/api/projects/${"x".repeat(500)}${end}`)),
    ];
    const groups = inventory(SOURCE, lines.map((text) => ({ ts: null, text })));
    expect(groups.map((g) => g.count).sort((a, b) => b - a)).toEqual([HOLDERS.length + 1, HOLDERS.length, 1, 1, 1, 1]);
  });
});

describe("RED CONTROLS: these lines stay unclassified", () => {
  const failed = "allocation-framework: target change record read failed, serving none:";
  for (const line of [
    BRIEF.replace("gate=request", "gate=batch"),
    PENDING.replace("gate=request", "gate=batch"),
    BRIEF.replace("/api/swarm/brief", "/api/swarm/sessions"),
    BRIEF.replace("/api/swarm/brief", "/api/swarm/brief/history"),
    BRIEF.replace("/api/swarm/brief", "/api/projects/geckoterminal-throttled"),
    BRIEF.replace("/api/swarm/brief", "/api/projects/[geckoterminal]:throttled"),
    BRIEF.replace("/api/swarm/brief", "/api/projects/CONNECTION_CLOSED"),
    BRIEF.replace("/api/swarm/brief", "/api/projects/CONNECT_TIMEOUT"),
    BRIEF.replace("/api/swarm/brief", "/api/projects/source_value_versions_one_successor_idx"),
    PENDING.replace("/api/swarm/participants/pending", "/api/dashboards/list2"),
    `${failed} PostgresError: relation "allocation_target_changes" does not exist`,
    `${failed} 512 |     const err = new Error("boom");`,
    `${failed} Error: read failed`,
  ]) {
    test(line, () => {
      const groups = groupsOf(line);
      expect(groups.map((g) => g.rule)).toEqual([null]);
      for (const mode of ["baseline", "post-release"] as const) expect(inventoryVerdict(groups, mode, "v0.13.1").unclassifiedErrors).toBe(1);
    });
  }
});
