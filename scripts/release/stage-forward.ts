// The stage origin on the control machine (issue 1969): a detached ssh forward
// from 127.0.0.1:<port> to the stage host's 127.0.0.1:<port>, so the stage
// target's loopback `publicOrigin` names the same site on both machines.
//
// One `sh` loop runs ssh and starts it again whenever it exits, so the forward
// survives a dropped connection and a stage host reboot. It is a new session
// (setsid) with its output in a file and `/` as its directory: the release
// runner starts `stage-target up` as a child, may kill that step's process
// group, waits for its pipes to close and removes its worktree, and none of
// that may reach the forward.
//
// The loop is recorded by pid AND process start (./<state root>/stage-forward.json).
// `stopForward` signals that process group and nothing else: a pid the kernel
// gave to another process has another start, and is left alone. Nothing here
// ever looks a process up by name.
import { spawn } from "node:child_process";
import { mkdirSync, openSync, closeSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertStageWebPortFree, PortUnavailableError } from "../stack/ports.ts";
import { journalRoot } from "./journal.ts";

export interface ForwardRecord {
  readonly host: string;
  readonly port: number;
  /** The loop's pid, which is also its process group. */
  readonly pid: number;
  /** `<boot id>:<start tick>` of that pid (processStart). */
  readonly start: string;
  readonly openedAt: string;
}

/** The one record, beside the release journals on the control machine. */
export function forwardFile(root: string = journalRoot()): string {
  return join(root, "stage-forward.json");
}

/** PURE. The port to forward for a target: its web port when `publicOrigin` is this machine's loopback, else none. */
export function forwardPort(publicOrigin: string): number | undefined {
  const url = new URL(publicOrigin);
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return undefined;
  return Number(url.port || (url.protocol === "https:" ? 443 : 80));
}

/**
 * PURE. One ssh connection that only forwards the port. ControlPath=none keeps
 * the forward in this process: over a shared connection it would live in the
 * master and outlive the ssh `stopForward` ends.
 */
export function forwardSshArgv(host: string, port: number): string[] {
  return [
    "ssh", "-N",
    "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-L", `127.0.0.1:${port}:127.0.0.1:${port}`,
    host,
  ];
}

/** `$1` is the log, `$2` the pause; the rest is the command. Each try starts the log afresh, so it never grows. */
const LOOP = 'log=$1; pause=$2; shift 2; while :; do "$@" >"$log" 2>&1; sleep "$pause"; done';

/** `<boot id>:<start tick>` when `pid` runs and leads its own process group, else null (Linux /proc). */
export function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Fields after the command, which may itself hold spaces and parentheses: state, ppid, pgrp, … starttime (22nd of all).
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (rest[0] === "Z" || Number(rest[2]) !== pid) return null;
    return `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${rest[19]}`;
  } catch {
    return null;
  }
}

/** The recorded forward, or null with no record. A record that cannot be read refuses: the process it named may still run. */
export function readForward(file: string): ForwardRecord | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const r = JSON.parse(text) as Partial<ForwardRecord>;
    if (typeof r.host === "string" && Number.isInteger(r.port) && Number.isInteger(r.pid) && r.pid! > 1 && typeof r.start === "string") return r as ForwardRecord;
  } catch { /* refused below */ }
  throw new Error(`${file} is not a forward record: stop the ssh forward it named by hand, then remove the file`);
}

/** Whether the recorded process is the one running now. */
export function forwardRuns(record: ForwardRecord): boolean {
  return processStart(record.pid) === record.start;
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Stop exactly the recorded loop and the ssh it runs. Returns the line to log. */
export async function stopForward(file: string): Promise<string> {
  const record = readForward(file);
  if (record === null) return "no forward is recorded";
  const name = `forward 127.0.0.1:${record.port} to ${record.host} (pid ${record.pid})`;
  if (!forwardRuns(record)) {
    rmSync(file, { force: true });
    return `the recorded ${name} no longer runs; nothing signalled`;
  }
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    try { process.kill(-record.pid, signal); } catch { /* it ended in between */ }
    for (let i = 0; i < 50 && groupAlive(record.pid); i++) await Bun.sleep(100);
    if (!groupAlive(record.pid)) break;
  }
  if (groupAlive(record.pid)) throw new Error(`the ${name} did not stop`);
  rmSync(file, { force: true });
  return `closed the ${name}`;
}

/** Refuse when something other than the recorded forward holds the port on this machine. */
export async function assertForwardable(file: string, host: string, port: number): Promise<void> {
  const record = readForward(file);
  if (record !== null && record.port === port && forwardRuns(record)) return;
  try {
    await assertStageWebPortFree(port, `the stage origin's forward to ${host}`);
  } catch (error) {
    if (!(error instanceof PortUnavailableError)) throw error;
    throw new Error(`127.0.0.1:${port} on this machine is held by a process stage-target did not record, so it cannot forward to ${host}; free it (ss -ltnp 'sport = :${port}')`);
  }
}

/** Whether the stage site answers HTTP through the port. Any status counts; a refused or dropped connection does not. */
async function answers(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual", signal: AbortSignal.timeout(5_000) });
    return true;
  } catch {
    return false;
  }
}

export interface OpenForwardOptions {
  readonly file: string;
  readonly host: string;
  readonly port: number;
  /** The connection command; the tests name a local one. */
  readonly argv?: readonly string[];
  /** Seconds between two connections. */
  readonly pauseSeconds?: number;
  readonly waitMs?: number;
}

/** Replace the recorded forward with a new one and wait until the site answers through it. A forward that cannot open is stopped, and throws naming the port and the host. */
export async function openForward(o: OpenForwardOptions): Promise<ForwardRecord> {
  await stopForward(o.file);
  await assertForwardable(o.file, o.host, o.port);
  mkdirSync(dirname(o.file), { recursive: true });
  const log = o.file.replace(/\.json$/, ".log");
  closeSync(openSync(log, "w", 0o600));
  const child = spawn("sh", ["-c", LOOP, "stage-forward", log, String(o.pauseSeconds ?? 5), ...(o.argv ?? forwardSshArgv(o.host, o.port))], {
    detached: true, stdio: "ignore", cwd: "/",
  });
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  child.unref();
  const pid = child.pid!;
  const start = processStart(pid);
  if (start === null) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* it already ended */ }
    throw new Error(`the forward of 127.0.0.1:${o.port} to ${o.host} did not start`);
  }
  const record: ForwardRecord = { host: o.host, port: o.port, pid, start, openedAt: new Date().toISOString() };
  writeFileSync(o.file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  const deadline = Date.now() + (o.waitMs ?? 60_000);
  while (Date.now() < deadline) {
    if (await answers(o.port)) return record;
    await Bun.sleep(250);
  }
  const said = readFileSync(log, "utf8").trim().split("\n").pop();
  await stopForward(o.file);
  throw new Error(`the forward of 127.0.0.1:${o.port} to ${o.host} did not open: the site did not answer through it${said ? ` (${said})` : ""}`);
}
