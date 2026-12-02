// scripts/release/ci-status.ts — the CI status of a commit, shared by preflight
// P.ci and `tag.ts rc` (docs/plans/ci-reduction-engineering.md, part 10). One
// `gh api` read of the commit's check runs, as `name\tstatus\tconclusion`
// lines, and one judgement of them.

/** The CI workflows the go needs green (runbook R0). `e2e` covers every `e2e-*` workflow. */
export const REQUIRED_CI = Object.freeze(["e2e", "unit", "backend", "integration", "contract", "web-client", "repo-guards", "docs-lint"]);

const CI_OK = new Set(["success", "skipped", "neutral"]);

/** PURE. Every reason the check runs (`name\tstatus\tconclusion` lines) are not a green CI. */
export function ciProblems(lines: readonly string[]): string[] {
  const runs = lines.map((l) => l.split("\t")).filter((p) => p[0]).map(([name, status, conclusion]) => ({ name: name!, status: status ?? "", conclusion: conclusion ?? "" }));
  if (runs.length === 0) return ["no check run on the commit: CI never ran there"];
  const out: string[] = [];
  for (const r of REQUIRED_CI) {
    if (!runs.some((x) => x.name === r || x.name.startsWith(`${r}-`))) out.push(`no ${r} check run`);
  }
  for (const x of runs) {
    if (x.status !== "completed") out.push(`${x.name} is ${x.status}`);
    else if (!CI_OK.has(x.conclusion)) out.push(`${x.name} concluded ${x.conclusion}`);
  }
  return [...new Set(out)];
}

/** One `gh` call's result: exit code and stdout. */
export interface GhResult {
  readonly code: number;
  readonly stdout: string;
}

/**
 * The commit's check runs as `name\tstatus\tconclusion` lines; undefined when
 * gh fails. `gh` runs the given arguments: preflight runs them on the control
 * host in the repo checkout, tag.ts runs them locally.
 */
export async function checkRuns(gh: (args: string[]) => GhResult | Promise<GhResult>, commit: string): Promise<string[] | undefined> {
  const r = await gh(checkRunsGhArgs(commit));
  return r.code === 0 ? r.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : undefined;
}

/** PURE. The `gh` arguments that list a commit's check runs as `name\tstatus\tconclusion` lines. */
export function checkRunsGhArgs(commit: string): string[] {
  return ["api", `repos/{owner}/{repo}/commits/${commit}/check-runs?per_page=100`, "--paginate", "--jq", '.check_runs[] | "\\(.name)\\t\\(.status)\\t\\(.conclusion)"'];
}
