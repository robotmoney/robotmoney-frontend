// Q13b-interim-concern-text/P08b-interim-concern-text (tracking issue 1860; owner rule 2026-12-13: no page renders
// `[object Object]`): the interim web 0.5.2 changes only the concern reader. Web 0.5.1, in production, coerces a judge
// concern to a string, so it would print `[object Object]` once the api serves the object concerns of PR 1847. Web
// 0.5.2 on web/releases-0.5.x is 0.5.1 plus main's both-shape concernText() reader and nothing else; the interim
// build (Q13c/P08c-interim-site-bundle, platform-bundle.ts build --interim) packs and signs origin's head of that
// line, so this step runs right before it, on the control machine, and refuses a head that carries anything more.
// Read only: git on the control machine's checkout (a fetch of origin's web heads and tags, then a diff).
//
// WHAT IT REQUIRES, of the diff from BASE_TAG (web-v0.5.1) to origin's head of INTERIM_LINE (or `--commit <sha>` when
// run by hand: bun scripts/release/version-checks/v0.13.0/interim-concern-text.ts --commit <sha>):
//   - the head descends from BASE_TAG;
//   - frontend/package.json changes only its version line, to INTERIM_VERSION;
//   - frontend/public/assets/js/app/lib/judgements.js gains `export function concernText(`;
//   - every other changed file under frontend/public/ is a view whose every added line mentions concernText and which
//     loses no more lines than it gains (a call site that now reads the concern through concernText);
//   - test paths (scripts/tests/, frontend/test/) may change freely;
//   - nothing else changes, and nothing outside the test paths is deleted.
import { spawnSync } from "node:child_process";
import type { VersionCheck } from "../../version-check.ts";

/** The web line the interim bundle is cut on, its last shipped tag, and the interim version. */
export const INTERIM_LINE = "web/releases-0.5.x";
export const BASE_TAG = "web-v0.5.1";
export const INTERIM_VERSION = "0.5.2";
export const WEB_MANIFEST = "frontend/package.json";
export const READER_FILE = "frontend/public/assets/js/app/lib/judgements.js";
const READER_EXPORT = "export function concernText(";
const TEST_PATH = /^(scripts\/tests\/|frontend\/test\/)/;
const VIEW_PATH = /^frontend\/public\/.+\.(js|html)$/;
const VERSION_LINE = /^\s*"version"\s*:\s*"([^"]*)"\s*,?\s*$/;

/** One file of a `git diff --no-renames --unified=0`: its path, how it changed, and its added and removed lines. */
export interface ChangedFile {
  readonly path: string;
  readonly status: "added" | "deleted" | "modified";
  readonly added: readonly string[];
  readonly removed: readonly string[];
}

/** PURE. The files of a `git diff --no-renames --unified=0` text. */
export function parseDiff(text: string): ChangedFile[] {
  const out: Array<{ path: string; status: ChangedFile["status"]; added: string[]; removed: string[] }> = [];
  let cur: (typeof out)[number] | undefined;
  for (const line of text.split("\n")) {
    const head = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (head) { cur = { path: head[2]!, status: "modified", added: [], removed: [] }; out.push(cur); continue; }
    if (cur === undefined) continue;
    if (line.startsWith("new file mode")) cur.status = "added";
    else if (line.startsWith("deleted file mode")) cur.status = "deleted";
    else if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    else if (line.startsWith("+")) cur.added.push(line.slice(1));
    else if (line.startsWith("-")) cur.removed.push(line.slice(1));
  }
  return out;
}

/** PURE. Why the diff from BASE_TAG is more than the concern reader and the version; empty when it is only that. */
export function interimDiffProblems(files: readonly ChangedFile[]): string[] {
  const problems: string[] = [];
  const manifest = files.find((f) => f.path === WEB_MANIFEST);
  if (manifest === undefined) problems.push(`${WEB_MANIFEST} is unchanged: the interim head names web ${INTERIM_VERSION}`);
  const reader = files.find((f) => f.path === READER_FILE);
  if (reader === undefined || !reader.added.some((l) => l.includes(READER_EXPORT))) {
    problems.push(`${READER_FILE} does not gain ${READER_EXPORT}…): web ${INTERIM_VERSION} carries the both-shape concern reader`);
  }
  for (const f of files) {
    if (TEST_PATH.test(f.path)) continue;
    if (f.status === "deleted") { problems.push(`${f.path} is deleted: web ${INTERIM_VERSION} deletes nothing outside its tests`); continue; }
    if (f.path === WEB_MANIFEST) {
      const was = f.removed.map((l) => VERSION_LINE.exec(l)?.[1]);
      const now = f.added.map((l) => VERSION_LINE.exec(l)?.[1]);
      if (f.removed.length !== 1 || f.added.length !== 1 || was[0] === undefined || now[0] === undefined) {
        problems.push(`${WEB_MANIFEST} changes more than its version line (${f.removed.length} removed, ${f.added.length} added)`);
      } else if (now[0] !== INTERIM_VERSION) {
        problems.push(`${WEB_MANIFEST} names version ${now[0]}, not ${INTERIM_VERSION}`);
      }
      continue;
    }
    if (f.path === READER_FILE) continue;
    if (!VIEW_PATH.test(f.path)) { problems.push(`${f.path} changes: web ${INTERIM_VERSION} changes only the concern reader, its call sites, the version and tests`); continue; }
    const other = f.added.filter((l) => !l.includes("concernText"));
    if (other.length > 0) problems.push(`${f.path} adds ${other.length} line(s) that do not mention concernText, e.g. ${JSON.stringify(other[0]!.trim().slice(0, 120))}`);
    if (f.removed.length > f.added.length) problems.push(`${f.path} removes ${f.removed.length} line(s) and adds ${f.added.length}: a call site of concernText replaces a line, it removes none`);
  }
  return problems;
}

function git(args: readonly string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", [...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** The interim head (origin's head of INTERIM_LINE after a fetch, or `commit`) and what its diff from BASE_TAG breaks. Read only. */
export function interimConcernText(commit?: string): { found: Record<string, unknown>; problems: string[] } {
  const f = git(["fetch", "--quiet", "--tags", "origin", "+refs/heads/web/*:refs/remotes/origin/web/*"]);
  if (f.status !== 0) return { found: {}, problems: [`git fetch origin failed: ${f.stderr.trim()}`] };
  const ref = commit ?? `refs/remotes/origin/${INTERIM_LINE}`;
  const head = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).stdout.trim();
  if (head === "") return { found: { ref }, problems: [`${ref} does not name a commit: web ${INTERIM_VERSION} is cut on ${INTERIM_LINE} before stage`] };
  const base = git(["rev-parse", "--verify", "--quiet", `refs/tags/${BASE_TAG}^{commit}`]).stdout.trim();
  if (base === "") return { found: { head }, problems: [`the tag ${BASE_TAG} is not on this machine after the fetch`] };
  const problems: string[] = [];
  if (git(["merge-base", "--is-ancestor", base, head]).status !== 0) problems.push(`${head.slice(0, 12)} does not descend from ${BASE_TAG}: web ${INTERIM_VERSION} is cut on ${INTERIM_LINE} after it`);
  const d = git(["diff", "--no-renames", "--no-color", "--unified=0", base, head]);
  if (d.status !== 0) return { found: { head, base }, problems: [`git diff ${BASE_TAG} ${head.slice(0, 12)} failed: ${d.stderr.trim()}`] };
  const files = parseDiff(d.stdout);
  problems.push(...interimDiffProblems(files));
  return { found: { line: INTERIM_LINE, head, base: BASE_TAG, files: files.map((x) => x.path) }, problems };
}

export default (async () => interimConcernText()) satisfies VersionCheck;

if (import.meta.main) {
  const i = process.argv.indexOf("--commit");
  const r = interimConcernText(i >= 0 ? process.argv[i + 1] : undefined);
  console.log(JSON.stringify(r, null, 2));
  for (const p of r.problems) console.error(`[interim-concern-text] REFUSE: ${p}`);
  process.exit(r.problems.length === 0 ? 0 : 1);
}
