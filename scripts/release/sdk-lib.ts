// scripts/release/sdk-lib.ts — what the SDK release checks share (issue 1476):
// the Q35 to Q37 (C23 to C25) steps of the template's soak (scripts/release/sdk-check.ts)
// and the v0.7.0 SDK 0.2.0 version checks (version-checks/v0.7.0/sdk-*.ts).
//
// The SDK runs from a sparse clone of the release commit, the way an analyst
// installs it (docs/technical/release-runbooks.md §11), against the target's
// public API. It only reads the target: the README's `fill` is a set of GETs.
// Everything outside the process (git, bun, bash, the API, the scratch
// folder) comes in through `SdkDeps`, so a unit test runs the real commands on
// a local copy of the package and a fake API.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { getWithRetry, latestReport, listReports, noRunMessage, PUBLIC_API, sha256Hex, type Net, type ReportRow } from "./public-analytics-read.ts";
import { loadReplaySdk, SDK_TOO_OLD, type ReplaySdk } from "./replay-row.ts";
import { backupIdOfDay, DAY_MS, lastSealedDayMs } from "../../packages/analyst-sdk/src/archive/format1.ts";

export interface RunResult {
  readonly code: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
}
export type Runner = (cmd: readonly string[], opts: { cwd?: string; env?: Record<string, string> }) => Promise<RunResult>;

export interface SdkDeps {
  readonly net: Net;
  readonly run: Runner;
  /** A fresh empty folder for one check (under ~/tmp). The check removes it when it ends (withScratch). */
  readonly scratch: () => string;
  /** The folder holding `packages/analyst-sdk` at `commit`; the default makes a sparse clone. */
  readonly prepareSdk: (commit: string, scratch: string, withRepoFiles?: boolean) => Promise<{ sdkDir: string } | { problem: string }>;
  /** The clock the newest sealed backup id is derived from; default Date.now. */
  readonly now?: () => number;
  /** More environment for the README's `fill` (tests of a recording: FROM, CSVB_NOW). */
  readonly fillEnv?: Record<string, string>;
}

export const text = (b: Uint8Array): string => new TextDecoder().decode(b);
const tail = (s: string, n = 600): string => (s.length > n ? `…${s.slice(-n)}` : s).trim();

/** The real runner: Bun.spawn with the caller's environment plus `env`. */
export const spawnRunner: Runner = async (cmd, { cwd, env }) => {
  const p = Bun.spawn([...cmd], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout: new Uint8Array(out), stderr: err };
};

/**
 * A scratch folder under ~/tmp, or under the test run's temp root when a test
 * run started this process (RM_TEST_RUN_ROOT, scripts/tests/support/run-scope.ts),
 * so the run's teardown removes whatever a test leaves (issue 1868).
 */
export function homeScratch(prefix = "sdk-check-"): string {
  const base = process.env.RM_TEST_RUN_ROOT || join(process.env.HOME ?? homedir(), "tmp");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

/**
 * Run one check in a fresh scratch folder and remove the folder when the check
 * ends, on success, on failure and on a throw (issue 1868): each held a sparse
 * clone with installed dependencies, and none was ever removed.
 */
export async function withScratch<T>(deps: Pick<SdkDeps, "scratch">, check: (scratch: string) => Promise<T>): Promise<T> {
  const scratch = deps.scratch();
  try {
    return await check(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The repository folders the package's own tests read outside the package (universe.test.ts imports
 * backend/src/analytics/source-tolerance.ts; originals-provenance.test.ts checks that the fixtures'
 * producers, backend/scripts/capture-analytics-originals.ts among them, exist; weighting-cli.test.ts reads
 * frontend/public/data/optimizers.json). Only Q37/C25 add them:
 * the quickstart still runs from the package alone, the way an analyst installs it.
 */
export const TEST_REPO_DIRS = ["backend/src/analytics", "backend/scripts", "frontend/public/data"] as const;

/**
 * A sparse clone of `repoUrl` at `commit`, with `packages/analyst-sdk`
 * installed frozen: the install of the README (§11), for the release commit.
 */
export function sparseCloneSdk(repoUrl: string, run: Runner): SdkDeps["prepareSdk"] {
  return async (commit, scratch, withRepoFiles = false) => {
    if (!/^[0-9a-f]{40}$/.test(commit)) return { problem: `the release commit "${commit}" is not a 40-hex sha` };
    const dir = join(scratch, "clone");
    const steps: string[][] = [
      ["git", "clone", "--quiet", "--no-checkout", "--filter=blob:none", repoUrl, dir],
      ["git", "-C", dir, "sparse-checkout", "set", "packages/analyst-sdk", ...(withRepoFiles ? TEST_REPO_DIRS : [])],
    ];
    for (const s of steps) {
      const r = await run(s, {});
      if (r.code !== 0) return { problem: `${s.slice(0, 3).join(" ")} failed: ${tail(r.stderr)}` };
    }
    await run(["git", "-C", dir, "fetch", "--quiet", "origin", commit], {}); // a QA commit may not be on a cloned branch
    const co = await run(["git", "-C", dir, "checkout", "--quiet", commit], {});
    if (co.code !== 0) return { problem: `git checkout ${commit} failed: ${tail(co.stderr)}` };
    const head = text((await run(["git", "-C", dir, "rev-parse", "HEAD"], {})).stdout).trim();
    if (head !== commit) return { problem: `the clone is at ${head}, not the release commit ${commit}` };
    const sdkDir = join(dir, "packages", "analyst-sdk");
    const inst = await run(["bun", "install", "--frozen-lockfile"], { cwd: sdkDir });
    if (inst.code !== 0) return { problem: `bun install --frozen-lockfile in the SDK failed: ${tail(inst.stderr)}` };
    return { sdkDir };
  };
}

/** PURE. The README's acquisition blocks (`<!-- readme-test: acquire -->`), in order. */
export function acquireBlocks(readme: string): string[] {
  return [...readme.matchAll(/<!-- readme-test: acquire -->\s*\n```sh\n([\s\S]*?)```/g)].map((m) => m[1]!);
}

/** PURE. The first acquisition block (the API-only fill) with its final call aimed at `folder`, or undefined when the README has changed shape. */
export function fillScript(readme: string, folder: string): string | undefined {
  const block = acquireBlocks(readme)[0];
  if (block === undefined || !/^fill api-copy$/m.test(block) || !/^fill\(\) \{$/m.test(block)) return undefined;
  return block.replace(/^fill api-copy$/m, `fill ${folder}`);
}

/**
 * csvb, which the README's `fill` runs (`csvb backup --source api`, issue 1436): this checkout's packages/csvb, with its
 * dependencies installed. The sparse clone holds the SDK alone, as an analyst's does before adding csvb.
 */
export const CSVB_COMMAND = `bun run --cwd ${join(import.meta.dir, "..", "..", "packages", "csvb")} csvb`;

/**
 * The README quickstart's `fill` into `folder` (relative to the SDK folder) against the target's API. The README's
 * copies live in `$ARCHIVES`, here the SDK folder of the sparse clone, which holds no csvb (csvb refuses to write
 * inside a checkout that does).
 */
export async function fillInto(deps: SdkDeps, sdkDir: string, folder: string): Promise<string | null> {
  const readme = readFileSync(join(sdkDir, "README.md"), "utf8");
  const script = fillScript(readme, folder);
  if (script === undefined) return "the SDK README at this commit no longer has the API-only `fill` block (<!-- readme-test: acquire -->) the check runs";
  const env = { API: deps.net.origin, ARCHIVES: sdkDir, CSVB: CSVB_COMMAND, ...deps.fillEnv };
  const r = await deps.run(["bash", "-euo", "pipefail", "-c", script], { cwd: sdkDir, env });
  return r.code === 0 ? null : `fill ${folder} exited ${r.code}: ${tail(r.stderr)}`;
}

/** Every file under `dir` with its sha256, keyed by relative path. */
export function treeHashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p)] = sha256Hex(readFileSync(p));
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

/** PURE. Why two local copies are not the same copy; empty when they are. */
export function copyDifferences(a: Record<string, string>, b: Record<string, string>): string[] {
  const out: string[] = [];
  for (const k of Object.keys(a)) {
    if (!(k in b)) out.push(`${k} is only in the API-only copy`);
    else if (a[k] !== b[k]) out.push(`${k} differs between the two copies`);
  }
  for (const k of Object.keys(b)) if (!(k in a)) out.push(`${k} is only in the copy that started from the first backup`);
  if (Object.keys(a).length === 0) out.push("the API-only fill produced an empty copy");
  return out;
}

export interface CheckResult {
  readonly found: Record<string, unknown>;
  readonly problems: string[];
  /** Printed, never a failure: what the check did not assert and where it is asserted instead. */
  readonly notes?: string[];
}

/** The latest published run, or the problem that says there is none. */
export async function latestRun(net: Net, what: string): Promise<{ run: { run_key: string; asof: string; checksum: string } } | { problem: string }> {
  const { reports, problems } = await listReports(net);
  if (problems.length > 0) return { problem: problems.join("; ") };
  const latest = latestReport(reports);
  return latest === undefined ? { problem: noRunMessage(what) } : { run: latest };
}

/**
 * A run's build identity says whether the fixed producer made it. Before this release it was a package
 * label (`pkg:0.1.0+bun:1.4.4`); since PR 1445 it is the image's commit, and the same release carries issue
 * 1421's fix (PR 1427). A run with a package label computed from freshly fetched source values that the
 * ledger stored only to a relative tolerance (D56), so its numbers differ from what it published by about
 * 1e-6 (regime-engine.md 8.1.1) and its replay is not exactly equal; a run with a commit identity replays
 * every field exactly. (The merge instant of the fix is no marker: production ran the old build after it.)
 */
export const isFixedProducer = (buildIdentity: string): boolean =>
  buildIdentity !== "" && !buildIdentity.startsWith("pkg:") && !PRE_D78_RELEASE_COMMITS.has(buildIdentity);

/**
 * The image commits of every release before v0.7.1 (v0.6.0 to v0.7.0, and their rc tags, which name the
 * same commits). D78's exact arithmetic (PR 1499) first ships in v0.7.1, and the SDK replays with it.
 * A run these builds made published numbers that differ from the SDK's replay in the last bits, so it
 * counts with the old producer: its labels must be equal, its whole row is not asserted. Without
 * this, Q36/C24 at the v0.7.1 stage run and cutover (when the newest sealed run is a v0.7.0 run) refuse
 * a mismatch that v0.7.1 exists to end.
 */
export const PRE_D78_RELEASE_COMMITS: ReadonlySet<string> = new Set([
  "e96d4598678346260282e37ffd5a10df286186ba", // v0.6.0
  "bca5186eeac13163c25a22c268bca87078d9fb93", // v0.6.1
  "1acd5cb7faa42c5d9fcc6e7d5bfcc78dcff588a3", // v0.6.2
  "b5c576f8aa00203643d15057e99ba26a4244b35d", // v0.6.3
  "7869097abb4eaf758aea5a5649ab7218a1399e52", // v0.6.4
  "8c2690bac11440a8d8ef86733a567066afaea116", // v0.7.0
]);

export interface ArchivedRun {
  readonly created: string;
  readonly buildIdentity: string;
  readonly asof: string;
  /** The run's methodology label; null when the copy records none. */
  readonly methodology: string | null;
}

/**
 * The served line's regime runs that published, newest first (by run id), in a filled archive copy, keyed by run key
 * (issue 1765, D-c; issue 1791): publicationCandidates of the release commit's SDK over the copy opened with that
 * SDK's reader, for the line of its CURRENT_REGIME_VERSION. That line is the main kind's runs when the served version
 * is frozen there (v4 before issue 1791), else the runs stamped with the served version on its own line (v5). The
 * post-seal replay checks the served line, so a run of any other version is never listed. A folder with no csv/ is
 * no copy and lists none; a corrupt copy throws the reader's error.
 */
export function archivedRuns(sdk: Pick<ReplaySdk, "openBackupsDir" | "publicationCandidates" | "CURRENT_REGIME_VERSION" | "REGIME_LINE">, copyDir: string): Map<string, ArchivedRun> {
  const runs = new Map<string, ArchivedRun>();
  if (!existsSync(join(copyDir, "csv"))) return runs;
  const line = sdk.REGIME_LINE[sdk.CURRENT_REGIME_VERSION] ?? "main";
  const served = line === "beside" ? { line, methodology: sdk.CURRENT_REGIME_VERSION } : { line };
  for (const c of sdk.publicationCandidates(sdk.openBackupsDir(copyDir), "regime", served)) {
    runs.set(c.runKey, { created: c.createdAt ?? "", buildIdentity: c.buildIdentity ?? "", asof: c.asof, methodology: c.methodology });
  }
  return runs;
}

/** PURE. The report of the newest archived run (in `archived` order, newest first) that a published report names, or undefined. */
export function newestArchivedReport(reports: readonly ReportRow[], archived: ReadonlyMap<string, ArchivedRun>): ReportRow | undefined {
  const byRun = new Map<string, ReportRow[]>();
  for (const r of reports) byRun.set(r.run_key, [...(byRun.get(r.run_key) ?? []), r]);
  for (const key of archived.keys()) {
    const listed = byRun.get(key);
    if (listed) return latestReport(listed);
  }
  return undefined;
}

type Format1 = typeof import("../../packages/analyst-sdk/src/archive/format1.ts");

/**
 * The newest sealed backup's record, by id derived from the date with format 1's cut rule (`f1`: the release
 * commit's own format 1 code; issue 1689, the routes serve no listing): the newest sealed UTC day, then the day
 * before it when that answers 404 (the server's clock may sit just short of the settle hour). The last response.
 */
export async function newestSealedRecord(
  net: Net,
  f1: Pick<Format1, "backupIdOfDay" | "lastSealedDayMs" | "DAY_MS">,
  nowMs: number,
): Promise<{ backup: string; path: string; res: Response }> {
  const day = f1.lastSealedDayMs(nowMs);
  let out: { backup: string; path: string; res: Response } | null = null;
  for (const d of [day, day - f1.DAY_MS]) {
    const backup = f1.backupIdOfDay(d);
    const path = `${PUBLIC_API}/archive/csv/${backup}/backup.json`;
    // A sealed backup's record is built on first request after a boot and answers 503 + Retry-After until it is: wait longer than the default.
    out = { backup, path, res: await getWithRetry(net, path, undefined, 15) };
    if (out.res.status !== 404) break;
  }
  return out!;
}

/**
 * PURE. One backup record parsed by the SDK's own format 1 reader (selectBackups). The
 * reader checks that a copy's watermark chain starts at none; the smoke fetches only the newest backup, so
 * the record's chain start is cleared before the reader sees it. Every other check of the reader applies.
 */
export function parseOneRecord(f1: Format1, backup: string, recordText: string): ReturnType<Format1["selectBackups"]>[number] {
  let text = recordText;
  try {
    const rec = JSON.parse(recordText) as { append_only?: unknown };
    if (rec && typeof rec.append_only === "object" && rec.append_only !== null) {
      for (const t of Object.values(rec.append_only as Record<string, { watermark_before?: unknown } | null>)) if (t && typeof t === "object") t.watermark_before = null;
      text = JSON.stringify(rec);
    }
  } catch { /* the reader names the parse error */ }
  return f1.selectBackups({ [backup]: text })[0]!;
}

/**
 * Q36/C24: a minimal contract smoke of the SDK against the target's advertised public routes (owner,
 * 2026-11-03: the SDK must minimally work with the APIs we advertise; issue 1566). It parses and verifies
 * with the SDK's own format 1 code (packages/analyst-sdk/src/archive/format1.ts) from a sparse clone of the
 * release commit, and calls each route the quickstart uses once, in order:
 *   1-2. the newest sealed backup's backup.json, its id derived from the date with the release commit's format 1
 *      code (the routes serve no listing, issue 1689; one step back on a 404), parsed as a format 1 record
 *      (selectBackups);
 *   3. every file that record lists, inflated within its bytes_raw (inflateBounded) and checked against its
 *      sha256_raw (verifyFile);
 *   4. reports (the listing), newest published run picked;
 *   5. reports?run=<run>, whose bytes hash to the listing's checksum;
 *   6. vintages?run_key=<run>, at least one vintage, its tool_id taken;
 *   7. vintages?run_key=<run>&tool_id=<tool_id>&include=members, at least one member (the route refuses
 *      include=members without both keys).
 * The first route that fails to answer, parse or verify is the one problem. It fetches one backup, never
 * the whole archive, and runs no replay: the full-archive replay is the post-seal report (postSealCheck).
 * A target with no published run fails.
 */
export async function quickstartCheck(deps: SdkDeps, commit: string): Promise<CheckResult> {
  return withScratch(deps, (scratch) => quickstartCheckIn(deps, commit, scratch));
}

async function quickstartCheckIn(deps: SdkDeps, commit: string, scratch: string): Promise<CheckResult> {
  const found: Record<string, unknown> = { commit };
  const fail = (problem: string): CheckResult => ({ found, problems: [problem] });
  const sdk = await deps.prepareSdk(commit, scratch);
  if ("problem" in sdk) return fail(sdk.problem);
  const f1 = (await import(join(sdk.sdkDir, "src", "archive", "format1.ts"))) as Format1;
  const json = async (path: string): Promise<{ status: number; body: unknown }> => {
    const res = await getWithRetry(deps.net, path, undefined, 15); // a sealed backup's record answers 503 + Retry-After until it is built
    let body: unknown;
    try { body = res.status === 200 ? await res.json() : null; } catch { body = undefined; }
    return { status: res.status, body };
  };
  const bad = (path: string, r: { status: number; body: unknown }): string | null =>
    r.status !== 200 ? `GET ${path} answered ${r.status}, not 200` : r.body === undefined ? `GET ${path} is not JSON` : null;

  // 1-2. The newest sealed backup's record, by derived id, as format 1.
  const { backup, path: recPath, res: recRes } = await newestSealedRecord(deps.net, f1, (deps.now ?? Date.now)());
  found.backup = backup;
  if (recRes.status !== 200) return fail(`GET ${recPath} answered ${recRes.status}, not 200`);
  let record: ReturnType<Format1["selectBackups"]>[number];
  try { record = parseOneRecord(f1, backup, await recRes.text()); } catch (e) { return fail(`GET ${recPath} is not a format 1 record: ${(e as Error).message}`); }

  // 3. Every file the record lists, inflated within bytes_raw and hashed against sha256_raw.
  const files = f1.listedFiles([record]);
  for (const f of files) {
    const path = `${PUBLIC_API}/archive/${f.path}`;
    const res = await getWithRetry(deps.net, path, undefined, 15);
    if (res.status !== 200) return fail(`GET ${path} answered ${res.status}, not 200`);
    try {
      const raw = f1.inflateBounded(new Uint8Array(await res.arrayBuffer()), f.bytes_raw, f.path);
      f1.verifyFile(f, { sha256_raw: sha256Hex(raw) });
    } catch (e) {
      return fail(`GET ${path} does not verify: ${(e as Error).message}`);
    }
  }
  found.files = files.length;

  // 4. The reports listing, newest published run.
  const listed = await listReports(deps.net);
  if (listed.problems.length > 0) return fail(listed.problems.join("; "));
  const run = latestReport(listed.reports);
  if (run === undefined) return fail(noRunMessage("the SDK quickstart"));
  Object.assign(found, { run_key: run.run_key, asof: run.asof });

  // 5. The run's report bytes hash to the listing's checksum.
  const reportPath = `${PUBLIC_API}/reports?run=${encodeURIComponent(run.run_key)}`;
  const report = await getWithRetry(deps.net, reportPath);
  if (report.status !== 200) return fail(`GET ${reportPath} answered ${report.status}, not 200`);
  const reportSha = sha256Hex(new Uint8Array(await report.arrayBuffer()));
  if (reportSha !== run.checksum) return fail(`GET ${reportPath}: the body's sha256 ${reportSha} is not the listing's checksum ${run.checksum}`);

  // 6. The run's vintage, and its tool.
  const vPath = `${PUBLIC_API}/vintages?run_key=${encodeURIComponent(run.run_key)}`;
  const v = await json(vPath);
  const vBad = bad(vPath, v);
  if (vBad) return fail(vBad);
  const vintage = (v.body as { vintages?: { tool_id?: unknown }[] } | null)?.vintages?.[0];
  if (vintage === undefined) return fail(`GET ${vPath} lists no vintage for run ${run.run_key}`);
  if (typeof vintage.tool_id !== "string" || vintage.tool_id === "") return fail(`GET ${vPath}: the vintage names no tool_id`);
  found.tool_id = vintage.tool_id;

  // 7. That vintage's members: the run's committed inputs.
  const mPath = `${PUBLIC_API}/vintages?run_key=${encodeURIComponent(run.run_key)}&tool_id=${encodeURIComponent(vintage.tool_id)}&include=members`;
  const m = await json(mPath);
  const mBad = bad(mPath, m);
  if (mBad) return fail(mBad);
  const rows = (m.body as { vintages?: { members?: { rows?: unknown[] } }[] } | null)?.vintages?.[0]?.members?.rows;
  if (!Array.isArray(rows) || rows.length === 0) return fail(`GET ${mPath} lists no member for the vintage`);
  found.members = rows.length;
  return { found, problems: [], notes: ["a contract smoke of the advertised routes: the full-archive replay is not run here; it is the post-seal report (bun scripts/release/sdk-check.ts --check post-seal)"] };
}

/**
 * The post-seal check, run on its own after the UTC day a fixed-release run ran in is sealed (never a
 * cutover step): the README quickstart's `fill` of the whole archive, `bun run inputs --run <run>`, `bun run
 * regime --replay`, then scripts/release/replay-row.ts, which replays the run with the SDK's replayRun. The run is
 * chosen with the SDK's publicationCandidates over the filled copy (issue 1765, D-c): the newest run of the served
 * line (issue 1791: the line of the SDK's CURRENT_REGIME_VERSION, v5) that published, intersected with the /reports
 * list; a run of any other line is never chosen. It must have been made at or
 * after the fix, and its whole as-of row must equal the as-of row of its published artifact (the comparison of PR
 * 1448), else the check fails naming the missing sealed day. An SDK commit without src/replay (before issue 1765)
 * is refused by name: this check replays through that module.
 */
export async function postSealCheck(deps: SdkDeps, commit: string): Promise<CheckResult> {
  return withScratch(deps, (scratch) => postSealCheckIn(deps, commit, scratch));
}

async function postSealCheckIn(deps: SdkDeps, commit: string, scratch: string): Promise<CheckResult> {
  const found: Record<string, unknown> = { commit, mode: "post-seal" };
  const listed = await listReports(deps.net);
  if (listed.problems.length > 0) return { found, problems: [listed.problems.join("; ")] };
  const newest = latestReport(listed.reports);
  if (newest === undefined) return { found, problems: [noRunMessage("the post-seal check")] };
  const sdk = await deps.prepareSdk(commit, scratch);
  if ("problem" in sdk) return { found, problems: [sdk.problem] };
  const replay = await loadReplaySdk(sdk.sdkDir);
  if (replay === null) return { found, problems: [SDK_TOO_OLD] };
  const filled = await fillInto(deps, sdk.sdkDir, "api-copy");
  if (filled !== null) return { found, problems: [filled] };
  // The archive is sealed a UTC day at a time, so the newest published run may postdate the newest sealed backup.
  let archived: Map<string, ArchivedRun>;
  try {
    archived = archivedRuns(replay, join(sdk.sdkDir, "api-copy"));
  } catch (e) {
    return { found, problems: [`the filled archive copy does not open with the SDK's reader: ${(e as Error).message}`] };
  }
  const run = newestArchivedReport(listed.reports, archived);
  Object.assign(found, { newestPublishedRun: newest.run_key, newestPublishedAsof: newest.asof });
  if (run === undefined) return { found, problems: [`none of the ${listed.reports.length} published run(s) is a run of the served line (${replay.CURRENT_REGIME_VERSION}) in the filled archive copy (${archived.size} published served-line run(s) in it): no sealed backup holds a published run yet`] };
  const { run_key, asof } = run;
  const { created, buildIdentity, methodology } = archived.get(run_key)!;
  const fixed = isFixedProducer(buildIdentity);
  Object.assign(found, { run_key, asof, created, buildIdentity, methodology, fixedProducer: fixed });
  if (!fixed) {
    const sealedThrough = [...readdirSync(join(sdk.sdkDir, "api-copy", "csv"))].sort().at(-1) ?? "none";
    return { found, problems: [`the newest archived run (${run_key}, made ${created}) was made by the old producer (build identity ${buildIdentity}, before issue 1421's fix or before v0.7.1's D78 arithmetic): the sealed backups run through ${sealedThrough}, none holds a run of the fixed release; a day is sealed one hour after its UTC midnight: rerun this check once the day a v0.7.0 run was made in is sealed`] };
  }
  const out = join(sdk.sdkDir, "api-fill");
  const inputs = await deps.run(["bun", "run", "inputs", "--archive", "api-copy", "--run", run_key, "--out", out], { cwd: sdk.sdkDir });
  if (inputs.code !== 0) return { found, problems: [`bun run inputs --run ${run_key} exited ${inputs.code}: ${tail(inputs.stderr)}`] };
  // The run's own methodology (issue 1791). The CLI's default is CURRENT_REGIME_VERSION (v5), the served version. A
  // label that SDK does not compute is not passed, and the CLI computes that default.
  const methodologyArgs = methodology && Object.hasOwn(replay.REGIME_LINE, methodology) ? ["--methodology", methodology] : [];
  const regime = await deps.run(["bun", "run", "regime", join(out, "inputs.csv"), "--replay", "--asof", asof, ...methodologyArgs], { cwd: sdk.sdkDir });
  if (regime.code !== 0) return { found, problems: [`bun run regime --replay --asof ${asof} ${methodologyArgs.join(" ")}`.trimEnd() + ` exited ${regime.code}: ${tail(regime.stderr)}`] };
  const tier = "full";
  const cmp = await deps.run(
    ["bun", join(import.meta.dir, "replay-row.ts"), "--sdk", sdk.sdkDir, "--archive", join(sdk.sdkDir, "api-copy"), "--run", run_key, "--inputs", join(out, "inputs.csv"), "--tier", tier],
    { cwd: sdk.sdkDir },
  );
  let body: { problems?: string[]; publishedSha256?: string | null; replaySha256?: string | null; differing?: string[] } = {};
  try { body = JSON.parse(text(cmp.stdout)); } catch { /* reported below */ }
  Object.assign(found, { tier, publishedRowSha256: body.publishedSha256 ?? null, sdkRowSha256: body.replaySha256 ?? null, differingFields: body.differing ?? null });
  if (!(cmp.code === 0 && body.problems?.length === 0)) {
    return { found, problems: body.problems?.length ? body.problems : [`the as-of row comparison exited ${cmp.code}: ${tail(cmp.stderr || text(cmp.stdout))}`] };
  }
  return { found, problems: [] };
}

/** Q37/C25: the SDK package's own tests pass at the release commit. */
export async function packageTestsCheck(deps: SdkDeps, commit: string): Promise<CheckResult> {
  return withScratch(deps, (scratch) => packageTestsCheckIn(deps, commit, scratch));
}

async function packageTestsCheckIn(deps: SdkDeps, commit: string, scratch: string): Promise<CheckResult> {
  const found: Record<string, unknown> = { commit };
  const sdk = await deps.prepareSdk(commit, scratch, true);
  if ("problem" in sdk) return { found, problems: [sdk.problem] };
  const r = await deps.run(["bun", "test"], { cwd: sdk.sdkDir });
  found.exit = r.code;
  return { found, problems: r.code === 0 ? [] : [`bun test in packages/analyst-sdk exited ${r.code}: ${tail(r.stderr)}`] };
}

/**
 * PURE. Why the archive routes do not answer as format 1; empty when they do. `record` is the newest sealed
 * backup's record by derived id; `listing` is GET archive/backups, removed (issue 1689), so it must answer 404.
 */
export function archiveRouteProblems(record: { backup: string; path: string; status: number; body: unknown }, listing: { path: string; status: number }): string[] {
  const out: string[] = [];
  const b = typeof record.body === "object" && record.body !== null ? (record.body as { format?: unknown; backup?: unknown }) : {};
  if (record.status !== 200) out.push(`GET ${record.path} answered ${record.status}, not 200`);
  else {
    if (b.format !== 1) out.push(`GET ${record.path} carries format ${JSON.stringify(b.format)}, not 1`);
    if (b.backup !== record.backup) out.push(`GET ${record.path} names backup ${JSON.stringify(b.backup)}, not ${record.backup}`);
  }
  if (listing.status !== 404) out.push(`GET ${listing.path} answered ${listing.status}, not 404: the listing was removed (issue 1689)`);
  return out;
}

/**
 * Q35/C23: the newest sealed backup's record (its id derived with format 1's cut rule, one step back on a 404)
 * answers 200 with format 1 and its own id, and the removed listing answers 404.
 */
export async function archiveRoutesCheck(net: Net, nowMs = Date.now()): Promise<CheckResult> {
  const { backup, path, res } = await newestSealedRecord(net, { backupIdOfDay, lastSealedDayMs, DAY_MS }, nowMs);
  let body: unknown = null;
  try { body = await res.json(); } catch { body = null; }
  const listingPath = `${PUBLIC_API}/archive/backups`;
  const listing = await getWithRetry(net, listingPath);
  return {
    found: { backup, recordStatus: res.status, listingStatus: listing.status },
    problems: archiveRouteProblems({ backup, path, status: res.status, body }, { path: listingPath, status: listing.status }),
  };
}

/**
 * SDK 0.2.0: the README's `fill` into a fresh folder, and a fill that starts
 * from the first recorded backup, give the same local copy.
 */
export async function fillParityCheck(deps: SdkDeps, commit: string): Promise<CheckResult> {
  return withScratch(deps, (scratch) => fillParityCheckIn(deps, commit, scratch));
}

async function fillParityCheckIn(deps: SdkDeps, commit: string, scratch: string): Promise<CheckResult> {
  const found: Record<string, unknown> = { commit };
  const sdk = await deps.prepareSdk(commit, scratch);
  if ("problem" in sdk) return { found, problems: [sdk.problem] };
  const api = await fillInto(deps, sdk.sdkDir, "api-copy");
  if (api !== null) return { found, problems: [api] };
  // The first backup: the filled copy's oldest directory (the routes serve no listing, issue 1689).
  const held = existsSync(join(sdk.sdkDir, "api-copy", "csv")) ? readdirSync(join(sdk.sdkDir, "api-copy", "csv")).sort() : [];
  const firstId = held[0];
  if (firstId === undefined) return { found, problems: ["the API-only fill produced an empty copy"] };
  found.firstBackup = firstId;
  await copyFromFirstBackup(sdk.sdkDir, firstId);
  const repo = await fillInto(deps, sdk.sdkDir, "repo-copy");
  if (repo !== null) return { found, problems: [repo] };
  const [a, b] = [treeHashes(join(sdk.sdkDir, "api-copy")), treeHashes(join(sdk.sdkDir, "repo-copy"))];
  found.files = Object.keys(a).length;
  return { found, problems: copyDifferences(a, b) };
}

/** The stand-in clone of the README: the first recorded backup copied into `repo-copy`. */
export async function copyFromFirstBackup(sdkDir: string, firstBackupId: string): Promise<void> {
  mkdirSync(join(sdkDir, "repo-copy", "csv"), { recursive: true });
  cpSync(join(sdkDir, "api-copy", "csv", firstBackupId), join(sdkDir, "repo-copy", "csv", firstBackupId), { recursive: true });
}

/** The real dependencies of an SDK check: the target's origin, the real commands, and a sparse clone of this checkout's origin. */
export async function realSdkDeps(origin: string, net: Net, repoUrl?: string): Promise<SdkDeps> {
  const url = repoUrl ?? text((await spawnRunner(["git", "remote", "get-url", "origin"], {})).stdout).trim();
  if (!url) throw new Error("this checkout has no origin remote to clone the SDK from");
  return { net, run: spawnRunner, scratch: () => homeScratch(), prepareSdk: sparseCloneSdk(url, spawnRunner) };
}
