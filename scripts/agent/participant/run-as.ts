// THE RUN USER: a one-shot runs as its own unprivileged uid (house swarm seats
// spec §5.4, issue 1913).
//
// The long-running participant holds the member's bearer, its Ed25519 signing
// key and the seat's egress token in its own environment. A one-shot (the take
// shim, the agent harness, OpenCode and every tool it runs) is handed none of
// them. Handing it a clean env is not enough on its own: a child that runs
// under the SAME uid can read `/proc/<participant pid>/environ`, or ptrace the
// participant, and take them anyway.
//
// So the participant starts as root in its container and starts every run as
// `RM_RUN_UID:RM_RUN_GID` (the image's `seatrun` user). Dropping from root to a
// non-zero uid clears every capability and every supplementary group. Linux
// then refuses the run `/proc/<pid>/environ`, `/proc/<pid>/mem` and ptrace of
// any process of another uid, the participant included.
//
// A run writes only inside its workspace. Before the run the workspace is
// handed to the run user; after it, every process of the run user is killed
// and the workspace is taken back (owner and mode), so nothing the run left
// can race or redirect the participant's own writes there.
//
// A run starts from the seat's own configuration and from nothing an earlier
// run wrote (issue 1971). OpenCode reads a config file from every directory
// above its workspace, so no such directory may be writable by the run user:
// the workspace is never under a shared temp directory. What a run leaves in
// the shared temp directories is removed when it ends, and once more before the
// next one, for a participant that died in the middle of a run.
import { randomUUID } from "node:crypto";
import { chmodSync, lchownSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** The uid and gid a run is started as. */
export interface RunAs {
  uid: number;
  gid: number;
}

/** The image's run user (`seatrun` in backend/Dockerfile): its uid and gid. */
export const SEAT_RUN_UID = 10001;
export const SEAT_RUN_GID = 10001;

/** The env names a house seat's container is given the run user's ids under. */
export const RUN_UID_ENV = "RM_RUN_UID";
export const RUN_GID_ENV = "RM_RUN_GID";

/**
 * The run user from the env, or undefined when neither id is set. Throws a
 * plain message (the caller names the entry) for one id without the other, a
 * non-integer, or root.
 */
export function readRunAs(env: Record<string, string | undefined>): RunAs | undefined {
  const uidRaw = (env[RUN_UID_ENV] ?? "").trim();
  const gidRaw = (env[RUN_GID_ENV] ?? "").trim();
  if (uidRaw === "" && gidRaw === "") return undefined;
  if (uidRaw === "" || gidRaw === "") throw new Error(`needs both ${RUN_UID_ENV} and ${RUN_GID_ENV}`);
  const uid = Number(uidRaw);
  const gid = Number(gidRaw);
  if (!Number.isSafeInteger(uid) || uid <= 0 || !Number.isSafeInteger(gid) || gid <= 0) {
    throw new Error(`${RUN_UID_ENV} and ${RUN_GID_ENV} must be positive integers (a run never runs as root)`);
  }
  return { uid, gid };
}

/** The spawn options that start a child as the run user (none when there is no run user). */
export function spawnIdentity(runAs: RunAs | undefined): { uid?: number; gid?: number } {
  return runAs === undefined ? {} : { uid: runAs.uid, gid: runAs.gid };
}

/** `name` in `dir`, in bytes: a run may give a file a name that is not text, and as text it names no file. */
const under = (dir: Buffer, name: Buffer): Buffer => Buffer.concat([dir, Buffer.from("/"), name]);

/** Change the owner of `path` and everything under it, never following a link. */
function chownTree(path: Buffer, uid: number, gid: number): void {
  const st = lstatSync(path);
  lchownSync(path, uid, gid);
  if (!st.isDirectory()) return;
  for (const name of readdirSync(path, { encoding: "buffer" })) chownTree(under(path, name), uid, gid);
}

/**
 * Give everything under `dir` to `uid`, never following a link. One entry that fails does not stop the rest: the first
 * failure is returned, or null when all of it was taken.
 *
 * A hard link to a file that is not the run user's is removed. The whole workspace was the run user's, so such a name is
 * one the run made for a file outside, and the next hand-over (a judge's continuation) would give that file away. A
 * directory nested past the longest path a call takes is removed whole: no work of a seat is there.
 */
function takeBack(dir: string, runUid: number, uid: number, gid: number): string | null {
  const top = Buffer.from(dir);
  let failed: string | null = null;
  const attempt = (act: () => void): void => {
    try {
      act();
    } catch (err) {
      failed ??= err instanceof Error ? err.message : String(err);
    }
  };
  const walk = (at: Buffer): void => {
    for (const name of readdirSync(at, { encoding: "buffer" })) {
      attempt(() => {
        const path = under(at, name);
        const st = lstatSync(path);
        if (st.isDirectory() && path.length > LONGEST_SWEPT_PATH) {
          const holder = join(dir, `.rm-deep-${randomUUID()}`);
          mkdirSync(holder, { mode: 0o700 });
          renameSync(path, under(Buffer.from(holder), Buffer.from("d")));
          removeRunLeftovers(runUid, [holder], () => runUid);
          rmdirSync(holder);
          return;
        }
        if (!st.isDirectory() && st.nlink > 1 && st.uid !== runUid) {
          unlinkSync(path);
          return;
        }
        lchownSync(path, uid, gid);
        if (st.isDirectory()) walk(path);
      });
    }
  };
  attempt(() => walk(top));
  return failed;
}

/** Where runs get their workspaces when `RM_WORKSPACE_ROOT` names no other root. Root makes it, so no run can write it. */
export const DEFAULT_WORKSPACE_ROOT = "/var/lib/rm/takes";

/** The private root a participant makes its runs' workspaces under. */
export function workspaceRootOf(env: Record<string, string | undefined>): string {
  return (env.RM_WORKSPACE_ROOT ?? "").trim() || DEFAULT_WORKSPACE_ROOT;
}

/** Every directory above `path`, up to the root: as it is spelled, and as its links resolve. */
export function directoriesAbove(path: string): string[] {
  const out = new Set<string>();
  for (const start of [resolve(path), realpathSync(path)]) {
    for (let at = start; dirname(at) !== at;) {
      at = dirname(at);
      out.add(at);
    }
  }
  return [...out];
}

/**
 * Throw unless every directory above the workspace is closed to the run user:
 * not its own, not writable through its group or for everyone. A sticky
 * directory is writable too: anyone can add a file to it.
 */
export function assertPrivateWorkspace(dir: string, runAs: RunAs): void {
  for (const above of directoriesAbove(dir)) {
    const st = statSync(above);
    const writable = (st.mode & 0o002) !== 0 || ((st.mode & 0o020) !== 0 && st.gid === runAs.gid);
    if (st.uid === runAs.uid || writable) {
      throw new Error(`${above} is writable by the run user (mode ${(st.mode & 0o7777).toString(8)}); a run's workspace must be under a private root`);
    }
  }
}

/** The directories of the image that every user can write. Each container has its own. */
export const SHARED_TEMP_DIRS: readonly string[] = Object.freeze(["/tmp", "/var/tmp", "/dev/shm", "/dev/mqueue", "/run/lock"]);

/** A path takes 4096 bytes and a name 255: a directory nested deeper than this is swept from the top. */
const LONGEST_SWEPT_PATH = 3_000;

/**
 * Remove what the run user owns under the shared temp directories, never
 * following a link or leaving the directory's file system. Everything of another
 * user stays, and so does a directory that still holds it. Call it only when no
 * process of the run user is left. An entry that will not go is left behind: a
 * cleanup is no reason to lose the run's outcome.
 */
export function removeRunLeftovers(
  uid: number,
  dirs: readonly string[] = [...SHARED_TEMP_DIRS, tmpdir()],
  /** Injected so a test without root can have files of two users, and so that `takeBack` removes a tree whoever owns it. */
  ownerOf?: (path: string) => number,
): void {
  for (const dir of new Set(dirs)) {
    let top: Buffer;
    let dev: number;
    try {
      top = Buffer.from(realpathSync(dir));
      dev = lstatSync(top).dev;
    } catch {
      continue; // This host has no such directory.
    }
    // A tree nested past the longest path a call takes is moved up to the top, then swept from there.
    const queue: Buffer[] = [top];
    const sweep = (at: Buffer): void => {
      let names: Buffer[];
      try {
        names = readdirSync(at, { encoding: "buffer" });
      } catch {
        return;
      }
      for (const name of names) {
        const path = under(at, name);
        try {
          const st = lstatSync(path);
          if (st.dev !== dev) continue;
          const own = (ownerOf === undefined ? st.uid : ownerOf(path.toString())) === uid;
          if (st.isDirectory()) {
            if (own && path.length > LONGEST_SWEPT_PATH) {
              const up = under(top, Buffer.from(`.rm-leftover-${randomUUID()}`));
              renameSync(path, up);
              queue.push(up);
              continue;
            }
            sweep(path);
          }
          if (!own) continue;
          if (st.isDirectory()) rmdirSync(path);
          else unlinkSync(path);
        } catch {
          // Gone already, or not empty: it holds another user's file.
        }
      }
    };
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      sweep(next);
      if (next === top) continue;
      try {
        rmdirSync(next);
      } catch {
        // It holds another user's file.
      }
    }
  }
}

/**
 * Give the run user its workspace: owner of the tree, mode 0700 at the top.
 * Refuses, before anything runs, a workspace the run user could write above.
 *
 * No run is in flight here, so whatever the run user still owns beside the
 * workspace is the workspace of a run its participant died in, and goes too. A
 * workspace that holds a signed submission is the participant's own, and stays.
 */
export function handOverWorkspace(dir: string, runAs: RunAs): void {
  assertPrivateWorkspace(dir, runAs);
  killRunUser(runAs);
  removeRunLeftovers(runAs.uid, [...SHARED_TEMP_DIRS, tmpdir(), dirname(dir)]);
  chownTree(Buffer.from(dir), runAs.uid, runAs.gid);
  chmodSync(dir, 0o700);
}

/** Whether a /proc status is of a process with no thread left to run. */
function isDead(status: string): boolean {
  return /^State:\s+X/m.test(status) || (/^State:\s+Z/m.test(status) && /^Threads:\s+[01]$/m.test(status));
}

/**
 * The process ids owned by `uid`, read from /proc. Empty where there is no
 * /proc (a test host other than Linux). `living` leaves out a dead process its
 * parent has not collected yet. A process whose first thread ended also reads as
 * a zombie while its other threads run: that one is alive.
 */
export function processesOf(uid: number, procRoot = "/proc", living = false): number[] {
  let names: string[];
  try {
    names = readdirSync(procRoot);
  } catch {
    return [];
  }
  const pids: number[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = readFileSync(join(procRoot, name, "status"), "utf8");
      const m = /^Uid:\s+(\d+)/m.exec(status);
      if (m && Number(m[1]) === uid && !(living && isDead(status))) pids.push(Number(name));
    } catch {
      // Gone between the listing and the read.
    }
  }
  return pids;
}

/** The helper's real and saved uid: no user of the image. */
const KILLER_UID = 65_533;

/**
 * Drops root and signals every process of the run user in one call. Only its
 * effective uid is the run user's: that is enough to signal that user's
 * processes, and they cannot signal it, because its real and saved uid are
 * another. It never execs after it drops root, so they cannot trace it either.
 */
const KILL_ALL = `
const [uid, gid] = process.argv.slice(-2).map(Number);
if (process.getuid() !== 0 || !(uid > 0) || !(gid > 0)) process.exit(3);
process.setgroups([]);
process.setgid(gid);
const { symbols } = require("bun:ffi").dlopen("libc.so.6", { setresuid: { args: ["u32", "u32", "u32"], returns: "i32" } });
if (symbols.setresuid(${KILLER_UID}, uid, ${KILLER_UID}) !== 0) process.exit(4);
if (process.getuid() !== ${KILLER_UID} || process.geteuid() !== uid) process.exit(3);
try { process.kill(-1, "SIGKILL"); } catch (err) { if (err.code !== "ESRCH") throw err; }
process.exit(0);
`;

/**
 * Kill every process of the run user, one in its own session or group included,
 * and return when all are gone. Throws when that cannot be shown: a process that
 * lives on could write into the next run, or redirect the participant's own writes.
 *
 * It reaches this container only: a process sees, and can signal, no process
 * outside its own process namespace, whatever the numeric user. Runs in one
 * container go one at a time, so no other run of this seat is in flight.
 *
 * The kernel signals them all at once. A list read from /proc misses a process
 * that forks and exits faster than the list is read. Only a helper that
 * finished counts; one that could not start or finish is tried again.
 */
export function killRunUser(runAs: RunAs): void {
  // Any other user would signal its own processes, or none.
  if (process.getuid?.() !== 0) throw new Error("only root can end the run user's processes");
  let signalled = false;
  let detail = "";
  for (let attempt = 0; attempt < 10 && !signalled; attempt += 1) {
    try {
      const out = Bun.spawnSync([process.execPath, "-e", KILL_ALL, String(runAs.uid), String(runAs.gid)], { cwd: "/", env: {}, stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 5_000, killSignal: "SIGKILL" });
      signalled = out.exitCode === 0;
      detail = out.stderr.toString().trim().slice(-200) || `exit ${out.exitCode ?? out.signalCode}`;
    } catch (err) {
      detail = String(err).slice(0, 200);
      Bun.sleepSync(100);
    }
  }
  if (!signalled) throw new Error(`the run user's processes could not be ended: ${detail}`);
  // Each has its signal and can start no other. A killed process can still finish a write.
  for (let round = 0; round < 500; round += 1) {
    if (processesOf(runAs.uid, "/proc", true).length === 0) return;
    Bun.sleepSync(10);
  }
  throw new Error("a process of the run user outlived its kill signal");
}

/**
 * End a run that is out of time. A process in its own session outlives the kill
 * of the run's group, and while it holds the run's output open the run never
 * ends. No failure here is lost: `reclaimWorkspace` kills again and throws.
 */
export function endRunUser(runAs: RunAs | undefined): void {
  if (runAs === undefined) return;
  try {
    killRunUser(runAs);
  } catch (err) {
    console.warn(`[participant] a run out of time: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Take the workspace back after a run: kill every process of the run user,
 * remove what it left in the shared temp directories, then return the tree to
 * the participant (owner and mode 0700). From here the run user can neither
 * read nor change anything the participant writes there. Throws when a process of
 * the run user may be alive: the run's result is then not used.
 *
 * Returns null, or why part of the tree was not taken back. A run that ended keeps
 * its result then: the top is closed, and nothing of the run user lives. But the
 * workspace must not be handed to another run.
 */
export function reclaimWorkspace(dir: string, runAs: RunAs): string | null {
  killRunUser(runAs);
  removeRunLeftovers(runAs.uid);
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  try {
    // The top first: closed, nothing below it can be reached, whatever its owner.
    lchownSync(dir, uid, gid);
    chmodSync(dir, 0o700);
  } catch (err) {
    // A workspace already disposed has nothing left to take back.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    return err instanceof Error ? err.message : String(err);
  }
  return takeBack(dir, runAs.uid, uid, gid);
}
