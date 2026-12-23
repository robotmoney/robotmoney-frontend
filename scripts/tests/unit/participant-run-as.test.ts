// The run user (scripts/agent/participant/run-as.ts; house swarm seats spec
// §5.4; issue 1913): the ids a run starts as, and the /proc scan that kills
// every process a run left behind. That a run as this user cannot read the
// participant's secrets is proven in a real container by
// scripts/tests/integration/house-seat-container.test.ts.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupRoots, privateRoot } from "../support/private-root.ts";
import { assertPrivateWorkspace, handOverWorkspace, killRunUser, processesOf, readRunAs, removeRunLeftovers, spawnIdentity } from "../../agent/participant/run-as.ts";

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
  test("lists exactly the pids whose status names the uid, or only the living ones", () => {
    const proc = mkdtempSync(join(tmpdir(), "rm-proc-"));
    const add = (pid: string, uid: number, state = "S (sleeping)", threads = 1) => {
      mkdirSync(join(proc, pid));
      writeFileSync(join(proc, pid, "status"), `Name:\tsh\nState:\t${state}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nThreads:\t${threads}\n`);
    };
    add("10", 10001);
    add("11", 0);
    add("12", 10001);
    add("13", 10001, "Z (zombie)");
    // Its first thread ended, and another one still runs.
    add("14", 10001, "Z (zombie)", 2);
    mkdirSync(join(proc, "self"));
    expect(processesOf(10001, proc).sort((a, b) => a - b)).toEqual([10, 12, 13, 14]);
    expect(processesOf(10001, proc, true).sort((a, b) => a - b)).toEqual([10, 12, 14]);
    expect(processesOf(10001, join(proc, "missing"))).toEqual([]);
  });
  test("finds this process under its own uid on a Linux /proc", () => {
    if (process.platform !== "linux") return;
    expect(processesOf(process.getuid!())).toContain(process.pid);
  });
});

// Issue 1971. That the real run user's files go after a real run, in a real
// container, is proven by scripts/tests/integration/house-seat-container.test.ts.
describe("assertPrivateWorkspace", () => {
  afterEach(cleanupRoots);
  const RUN = { uid: 10001, gid: 10001 };

  test("accepts a workspace no directory above which the run user can write", () => {
    const ws = join(privateRoot(), "a", "ws");
    mkdirSync(ws, { recursive: true });
    expect(() => assertPrivateWorkspace(ws, RUN)).not.toThrow();
  });

  test("refuses a directory at any height that everyone can write, sticky or not", () => {
    for (const mode of [0o1777, 0o777, 0o702]) {
      const root = privateRoot();
      const ws = join(root, "open", "closed", "ws");
      mkdirSync(ws, { recursive: true });
      chmodSync(join(root, "open"), mode);
      expect(() => assertPrivateWorkspace(ws, RUN)).toThrow(`${join(root, "open")} is writable by the run user (mode ${mode.toString(8)})`);
    }
  });

  test("refuses a directory the run user owns, or can write through its group", () => {
    const root = privateRoot();
    const ws = join(root, "ws");
    mkdirSync(ws);
    const { uid, gid } = statSync(root);
    expect(() => assertPrivateWorkspace(ws, { uid, gid: gid + 1 })).toThrow("is writable by the run user");
    chmodSync(root, 0o770);
    expect(() => assertPrivateWorkspace(ws, { uid: uid + 1, gid })).toThrow(`${root} is writable by the run user (mode 770)`);
    chmodSync(root, 0o750);
    // The home folder above it may carry this gid with write access; only this root is under test.
    try { assertPrivateWorkspace(ws, { uid: uid + 1, gid }); } catch (err) { expect(String(err)).not.toContain(`${root} is`); }
  });

  test("a link to a private directory does not hide the open directory the link is in", () => {
    const real = privateRoot();
    const open = privateRoot();
    chmodSync(open, 0o1777);
    symlinkSync(real, join(open, "root"));
    mkdirSync(join(real, "ws"));
    expect(() => assertPrivateWorkspace(join(open, "root", "ws"), RUN)).toThrow(`${open} is writable`);
    expect(() => assertPrivateWorkspace(join(real, "ws"), RUN)).not.toThrow();
  });

  test("handOverWorkspace refuses such a workspace before it changes an owner", () => {
    const open = privateRoot();
    const ws = join(open, "ws");
    mkdirSync(ws, { mode: 0o755 });
    chmodSync(open, 0o1777);
    expect(() => handOverWorkspace(ws, RUN)).toThrow("must be under a private root");
    expect(statSync(ws).mode & 0o777).toBe(0o755);
  });
});

describe("killRunUser", () => {
  test("a participant that is not root signals nothing and says so", () => {
    if (process.getuid!() === 0) return;
    expect(() => killRunUser({ uid: 2_000_000, gid: 2_000_000 })).toThrow("only root can end the run user's processes");
  });
});

describe("removeRunLeftovers", () => {
  afterEach(cleanupRoots);
  const RUN = 10001;
  /** Stands for file ownership, which only root can set: a name with `run` in it is the run user's. */
  const byName = (path: string): number => (path.split("/").at(-1)!.includes("run") ? RUN : 0);

  test("removes the run user's files and directories, and keeps every other user's", () => {
    const temp = privateRoot();
    const outside = privateRoot();
    writeFileSync(join(outside, "keep"), "x");
    mkdirSync(join(temp, "run-dir", "run-nested"), { recursive: true });
    writeFileSync(join(temp, "run-dir", "run-nested", "run-file"), "x");
    writeFileSync(join(temp, "opencode-run.json"), "{}");
    symlinkSync(outside, join(temp, "run-link"));
    writeFileSync(join(temp, "root-file"), "x");
    mkdirSync(join(temp, "root-dir"));
    writeFileSync(join(temp, "root-dir", "run-file"), "x");
    writeFileSync(join(temp, "root-dir", "root-file"), "x");
    // A directory of the run user that holds another user's file stays, with that file.
    mkdirSync(join(temp, "run-shared"));
    writeFileSync(join(temp, "run-shared", "root-file"), "x");
    writeFileSync(join(temp, "run-shared", "run-file"), "x");

    removeRunLeftovers(RUN, [temp, join(temp, "missing")], byName);
    expect(readdirSync(temp, { recursive: true }).map(String).sort()).toEqual(["root-dir", "root-dir/root-file", "root-file", "run-shared", "run-shared/root-file"]);
    expect(existsSync(join(outside, "keep"))).toBe(true);
  });

  test("a tree nested past the longest path, and a name that is not text, go too", () => {
    const temp = privateRoot();
    const name = "n".repeat(200);
    const made = Bun.spawnSync(["bash", "-c", `cd "$1" && touch $'\\xff-file' && for i in $(seq 60); do mkdir ${name} && cd -P ./${name} || exit 1; done; touch deepest`, "make", temp]);
    expect(made.exitCode).toBe(0);
    expect(readdirSync(temp)).toHaveLength(2);
    removeRunLeftovers(process.getuid!(), [temp]);
    expect(readdirSync(temp)).toEqual([]);
  });

  test("by real ownership: another uid's cleanup removes nothing of mine, and my own removes it", () => {
    const temp = privateRoot();
    mkdirSync(join(temp, "d"));
    writeFileSync(join(temp, "d", "f"), "x");
    removeRunLeftovers(process.getuid!() + 1, [temp]);
    expect(readdirSync(temp, { recursive: true }).map(String).sort()).toEqual(["d", "d/f"]);
    removeRunLeftovers(process.getuid!(), [temp]);
    expect(readdirSync(temp)).toEqual([]);
  });
});
