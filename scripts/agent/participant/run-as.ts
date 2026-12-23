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
import { chmodSync, lchownSync, lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, unlinkSync } from "node:fs";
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

/** Change the owner of `path` and everything under it, never following a link. */
function chownTree(path: string, uid: number, gid: number): void {
  const st = lstatSync(path);
  lchownSync(path, uid, gid);
  if (!st.isDirectory()) return;
  for (const name of readdirSync(path)) chownTree(join(path, name), uid, gid);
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
  /** Injected so a test without root can have files of two users. */
  ownerOf: (path: string) => number = (path) => lstatSync(path).uid,
): void {
  const sweep = (dir: string, dev: number): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      try {
        const st = lstatSync(path);
        if (st.dev !== dev) continue;
        if (st.isDirectory()) sweep(path, dev);
        if (ownerOf(path) !== uid) continue;
        if (st.isDirectory()) rmdirSync(path);
        else unlinkSync(path);
      } catch {
        // Gone already, or not empty: it holds another user's file.
      }
    }
  };
  for (const dir of new Set(dirs)) {
    try {
      const top = realpathSync(dir);
      sweep(top, statSync(top).dev);
    } catch {
      // This host has no such directory.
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
  removeRunLeftovers(runAs.uid, [...SHARED_TEMP_DIRS, tmpdir(), dirname(dir)]);
  chownTree(dir, runAs.uid, runAs.gid);
  chmodSync(dir, 0o700);
}

/**
 * The process ids owned by `uid`, read from /proc. Empty where there is no
 * /proc (a test host other than Linux). `living` leaves out a dead process its
 * parent has not collected yet.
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
      if (m && Number(m[1]) === uid && !(living && /^State:\s+[ZX]/m.test(status))) pids.push(Number(name));
    } catch {
      // Gone between the listing and the read.
    }
  }
  return pids;
}

/**
 * Kill every process of the run user: a run that put a process in its own
 * session or group escapes the group kill, never this one. Returns when all are
 * gone, or after half a second: a killed process can still finish a write.
 */
export function killRunUser(runAs: RunAs): void {
  for (let round = 0; round < 50; round += 1) {
    if (round > 0) Bun.sleepSync(10);
    // The first round signals every one: a process whose first thread ended looks dead while its others run.
    const pids = processesOf(runAs.uid, "/proc", round > 0);
    if (pids.length === 0) return;
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
}

/**
 * Take the workspace back after a run: kill every process of the run user,
 * remove what it left in the shared temp directories, then return the tree to
 * the participant (owner and mode 0700). From here the run user can neither
 * read nor change anything the participant writes there.
 */
export function reclaimWorkspace(dir: string, runAs: RunAs): void {
  killRunUser(runAs);
  removeRunLeftovers(runAs.uid);
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  try {
    chownTree(dir, uid, gid);
    chmodSync(dir, 0o700);
  } catch {
    // A workspace already disposed has nothing left to take back.
  }
}
