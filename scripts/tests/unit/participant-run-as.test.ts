// The run user (scripts/agent/participant/run-as.ts; house swarm seats spec
// §5.4; issue 1913): the ids a run starts as, and the /proc scan that kills
// every process a run left behind. That a run as this user cannot read the
// participant's secrets is proven in a real container by
// scripts/tests/integration/house-seat-container.test.ts.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processesOf, readRunAs, spawnIdentity } from "../../agent/participant/run-as.ts";

describe("readRunAs", () => {
  test("no ids is no run user; both ids are one", () => {
    expect(readRunAs({})).toBeUndefined();
    expect(readRunAs({ RM_RUN_UID: "10001", RM_RUN_GID: "10002" })).toEqual({ uid: 10001, gid: 10002 });
  });
  test("one id alone, root, or a non-integer is refused", () => {
    expect(() => readRunAs({ RM_RUN_UID: "10001" })).toThrow(/both/);
    expect(() => readRunAs({ RM_RUN_GID: "10001" })).toThrow(/both/);
    expect(() => readRunAs({ RM_RUN_UID: "0", RM_RUN_GID: "10001" })).toThrow(/root/);
    expect(() => readRunAs({ RM_RUN_UID: "x", RM_RUN_GID: "10001" })).toThrow(/positive integers/);
  });
  test("spawnIdentity sets uid and gid only for a run user", () => {
    expect(spawnIdentity(undefined)).toEqual({});
    expect(spawnIdentity({ uid: 10001, gid: 10001 })).toEqual({ uid: 10001, gid: 10001 });
  });
});

describe("processesOf", () => {
  test("lists exactly the pids whose status names the uid", () => {
    const proc = mkdtempSync(join(tmpdir(), "rm-proc-"));
    const add = (pid: string, uid: number) => {
      mkdirSync(join(proc, pid));
      writeFileSync(join(proc, pid, "status"), `Name:\tsh\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    };
    add("10", 10001);
    add("11", 0);
    add("12", 10001);
    mkdirSync(join(proc, "self"));
    expect(processesOf(10001, proc).sort((a, b) => a - b)).toEqual([10, 12]);
    expect(processesOf(10001, join(proc, "missing"))).toEqual([]);
  });
  test("finds this process under its own uid on a Linux /proc", () => {
    if (process.platform !== "linux") return;
    expect(processesOf(process.getuid!())).toContain(process.pid);
  });
});
