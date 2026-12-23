// Shared by the tests of a run's private workspace root (issue 1971).
// CONSTRUCTED TEST DATA throughout. A test file calls `afterEach(cleanupRoots)`.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const made: string[] = [];
const realTmp = process.env.TMPDIR;

export function cleanupRoots(): void {
  if (realTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = realTmp;
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** A fresh directory with no directory above it that everyone can write: under the home folder, never the shared temp directory. */
export function privateRoot(): string {
  mkdirSync(join(homedir(), "tmp"), { recursive: true });
  const d = mkdtempSync(join(homedir(), "tmp", "rm-private-root-"));
  made.push(d);
  return d;
}

/**
 * A stand-in for the shared temp directory: everyone can write it, `tmpdir()`
 * names it until `cleanupRoots`, and it holds an OpenCode config an earlier run
 * could have left there. The real one is not used: other programs read it.
 */
export function sharedTempWithConfig(): { dir: string; planted: string[] } {
  const dir = privateRoot();
  const planted = [join(dir, "opencode.json"), join(dir, ".opencode")];
  writeFileSync(planted[0]!, "{}\n");
  mkdirSync(planted[1]!);
  chmodSync(dir, 0o1777);
  process.env.TMPDIR = dir;
  return { dir, planted };
}

/** Shell: what an agent started here finds above its workspace, searched the way OpenCode searches, appended to `out`. */
export const configSearch = (out: string): string =>
  `d=$(pwd -P); while [ "$d" != / ]; do d=$(dirname "$d"); echo "$d" >> '${out}.dirs'; for f in opencode.json opencode.jsonc .opencode; do if [ -e "$d/$f" ]; then echo "$d/$f" >> '${out}.found'; fi; done; done; touch '${out}.found'`;
