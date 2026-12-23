// THE LOCAL COPY OF THE PUBLIC ARCHIVE (house swarm seats spec §5.1; issue 1914).
//
// NO RENDERED SEAT KEEPS ONE (issue 1974): the publication never holds the run
// an open session serves, so the boot sets no RM_ARCHIVE_PATH and nothing here
// runs. With that variable set, a participant refreshes its copy as below.
//
// A full csvb fill per take is slow and rate-limited, so a house analyst keeps
// ONE local copy on a volume outside every take workspace. The long-running
// participant (root) refreshes it with `csvb backup --source api` before each
// take. The run starts as the image's unprivileged user, so it can read the copy
// (the SDK's `--archive <copy>`) and cannot write it: the directory belongs to
// the participant, and `assertRunCannotWrite` proves it before the run starts.
//
// A refresh that fails is not a failed take: the copy stays as the last refresh
// left it (a copy that never finished is incomplete, and the regime recheck then
// reports `not_rechecked` with that reason). The result is a record, not a throw.
import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** The csvb entry the participant image carries (backend/Dockerfile: /packages/csvb). */
export const DEFAULT_CSVB_COMMAND: readonly string[] = Object.freeze(["bun", "run", "/packages/csvb/src/cli.ts"]);
/** The most API requests one refresh makes (csvb's own default, named here so the cost is visible). */
export const REFRESH_MAX_REQUESTS = 500;
/** The wall clock one refresh may take before it is killed. */
export const REFRESH_TIMEOUT_MS = 20 * 60 * 1000;

export interface ArchiveRefresh {
  ok: boolean;
  /** csvb's exit code; 3 means it stopped at its request budget and the copy is partial. */
  exitCode: number | null;
  /** Why it did not finish, bounded. */
  reason?: string;
}

export interface RefreshOptions {
  /** The directory of the copy (the csvb `--repo`). */
  archivePath: string;
  /** The API origin csvb reads. */
  apiUrl: string;
  /** Default `DEFAULT_CSVB_COMMAND`. */
  command?: readonly string[];
  /** Default `REFRESH_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** The env csvb runs under (the participant's, so its proxy applies). Default `process.env`. */
  env?: Record<string, string | undefined>;
}

/**
 * Refresh the copy: `csvb backup --source api --repo <copy> --api <origin>`.
 * Never throws for a failed run: it returns the record.
 */
export function refreshArchive(options: RefreshOptions): Promise<ArchiveRefresh> {
  mkdirSync(options.archivePath, { recursive: true });
  const command = [...(options.command ?? DEFAULT_CSVB_COMMAND), "backup", "--source", "api", "--repo", options.archivePath, "--api", options.apiUrl, "--max-requests", String(REFRESH_MAX_REQUESTS)];
  return new Promise((resolve) => {
    let stderr = "";
    let settled = false;
    const done = (r: ArchiveRefresh): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const child = spawn(command[0]!, command.slice(1), {
      env: Object.fromEntries(Object.entries(options.env ?? process.env).filter(([, v]) => v !== undefined)) as Record<string, string>,
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr?.on("data", (c: Buffer) => {
      if (stderr.length < 8_192) stderr += c.toString();
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done({ ok: false, exitCode: null, reason: `the archive refresh ran past ${options.timeoutMs ?? REFRESH_TIMEOUT_MS} ms and was killed` });
    }, options.timeoutMs ?? REFRESH_TIMEOUT_MS);
    child.on("error", (err: Error) => done({ ok: false, exitCode: null, reason: `the archive refresh could not start: ${err.message}`.slice(0, 400) }));
    child.on("close", (code: number | null) => {
      if (code === 0) return done({ ok: true, exitCode: 0 });
      done({
        ok: false,
        exitCode: code,
        reason: (code === 3 ? "the archive refresh stopped at its request budget; the copy is partial: " : `the archive refresh exited ${code}: `) + stderr.trim().slice(-300),
      });
    });
  });
}

/**
 * Throw unless the run user (`uid`) can read the copy and cannot write it: the
 * directory must not be writable through its group or other bits unless the
 * owner is the run user's own, and the run user must not own it. Pure over `stat`.
 */
export function assertRunCannotWrite(archivePath: string, run: { uid: number; gid: number }): void {
  const check = (path: string, top: boolean): void => {
    const st = top ? statSync(path) : lstatSync(path);
    if (st.isSymbolicLink()) return;
    if (st.uid === run.uid) throw new Error(`${path} is owned by the run user; a run could write the copy`);
    const writableByGroup = (st.mode & 0o020) !== 0 && st.gid === run.gid;
    const writableByOther = (st.mode & 0o002) !== 0;
    if (writableByGroup || writableByOther) throw new Error(`${path} is writable by the run user (mode ${(st.mode & 0o777).toString(8)}); the copy must be read-only to a run`);
    if (top && (st.mode & 0o005) === 0) throw new Error(`${path} is not readable by the run user (mode ${(st.mode & 0o777).toString(8)}); a run could not read the copy`);
    if (st.isDirectory()) for (const name of readdirSync(path)) check(join(path, name), false);
  };
  check(archivePath, true);
}

/** Whether the calling process can write the copy (the participant must). */
export function participantCanWrite(archivePath: string): boolean {
  try {
    accessSync(archivePath, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
