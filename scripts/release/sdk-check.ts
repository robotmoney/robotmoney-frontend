#!/usr/bin/env bun
// scripts/release/sdk-check.ts — the template's SDK soak steps (SV.8), on the
// control machine, read-only against the target:
//
//   bun scripts/release/sdk-check.ts --check archive-routes  --origin <url>
//   bun scripts/release/sdk-check.ts --check quickstart      --origin <url> --commit <sha>
//   bun scripts/release/sdk-check.ts --check package-tests   --origin <url> --commit <sha>
//
// Q35-archive-routes/C23-archive-routes: the newest sealed backup's record (its id derived from the date with
//   format 1's cut rule, one step back to the previous day on a 404) answers 200 with format 1 and its own id, and
//   the removed listing archive/backups answers 404 (issue 1689).
// Q36-sdk-quickstart/C24-sdk-quickstart: a minimal contract smoke (issue 1566). With the SDK's own format 1
//   code from a sparse clone of the release commit, one call per route the quickstart uses: the newest sealed
//   backup's record by derived id (parsed as format 1), each file it lists (inflated within bytes_raw,
//   checked against sha256_raw), the reports listing, the newest run's report bytes (sha256 = the listing's
//   checksum), the run's vintages (one tool_id) and that vintage's members. It exits 1 naming the first route
//   that fails. It fetches one backup and replays nothing. A target with no published run FAILS.
// post-seal (not a cutover step; run on its own after the day a fixed-release run ran in is sealed):
//   bun scripts/release/sdk-check.ts --check post-seal --target stage|prod [--commit <sha>]
//   the full-archive replay: the README quickstart fills the whole archive, reruns the newest main-line run in the
//   archive (never a v5 beside run), and its as-of row must equal the as-of row of its line's published regime
//   artifact (field by field and by sha256; scripts/release/replay-row.ts). The run must be from the fixed producer.
// Q37-sdk-tests/C25-sdk-tests: the SDK package's tests pass at the release commit.
//
// The clone comes from this checkout's `origin` (override: --repo-url). Exit 0
// only when the check found no problem.
import { join } from "node:path";
import { realNet } from "./public-analytics-read.ts";
import { archiveRoutesCheck, packageTestsCheck, postSealCheck, quickstartCheck, realSdkDeps, type CheckResult } from "./sdk-lib.ts";
import { loadTarget } from "./target.ts";

const flag = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

export const CHECKS = ["archive-routes", "quickstart", "package-tests", "post-seal"] as const;
/** `--target`'s origin, from its target file; undefined for a name that is no target. */
export const targetOrigin = (target: string): string | undefined =>
  target === "stage" || target === "prod" ? loadTarget(join(import.meta.dir, "targets", `${target}.json`)).publicOrigin : undefined;

async function main(): Promise<number> {
  const check = flag("--check");
  const target = flag("--target");
  const origin = flag("--origin") ?? (target ? targetOrigin(target) : undefined);
  const commit = flag("--commit") ?? (check === "post-seal" ? Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim() : undefined);
  if (!check || !(CHECKS as readonly string[]).includes(check) || !origin || (check !== "archive-routes" && !commit)) {
    console.error("usage: bun scripts/release/sdk-check.ts --check archive-routes|quickstart|package-tests|post-seal (--origin <url> | --target stage|prod) [--commit <40-hex sha>] [--repo-url <git url>]");
    return 2;
  }
  const net = realNet(origin);
  let result: CheckResult;
  try {
    if (check === "archive-routes") result = await archiveRoutesCheck(net);
    else {
      const deps = await realSdkDeps(origin, net, flag("--repo-url"));
      result = check === "quickstart" ? await quickstartCheck(deps, commit!) : check === "post-seal" ? await postSealCheck(deps, commit!) : await packageTestsCheck(deps, commit!);
    }
  } catch (error) {
    result = { found: {}, problems: [`the check could not run: ${error instanceof Error ? error.message : String(error)}`] };
  }
  console.log(`[sdk-check] ${check}: ${result.problems.length === 0 ? "ok" : `${result.problems.length} problem(s)`} ${JSON.stringify(result.found)}`);
  for (const n of result.notes ?? []) console.log(`[sdk-check] NOTE: ${n}`);
  for (const p of result.problems) console.error(`[sdk-check] REFUSE: ${p}`);
  return result.problems.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
