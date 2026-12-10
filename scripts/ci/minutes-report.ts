// scripts/ci/minutes-report.ts: where this repository's CI minutes go
// (docs/plans/ci-reduction-engineering.md, part 0). Reads `gh run list` for a
// date range, resolves each head commit's tree, and prints minutes by trigger,
// by job (with --jobs), on a tree that already passed, and of superseded runs,
// plus the wall time to the last required check per pull request head.
//
//   bun scripts/ci/minutes-report.ts --since 2026-11-29 --until 2026-12-02 [--limit 1000] [--jobs] [--json]
//   (--since and --until also take a full UTC timestamp, 2026-11-29T20:57:00Z)
//
// Read-only: it calls `gh` and writes nothing. The pure parts live in
// ./minutes-report-lib.ts and are unit-tested in scripts/tests/unit/ci-minutes-report.test.ts.
import { buildReport, formatReport, type Job, type Run } from "./minutes-report-lib.ts";

function gh(args: string[]): string {
  const r = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`gh ${args.join(" ")} failed: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}

async function pool<T, R>(items: readonly T[], size: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}

async function ghAsync(args: string[]): Promise<string | undefined> {
  const p = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "ignore" });
  const text = await new Response(p.stdout).text();
  return (await p.exited) === 0 ? text : undefined;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.main) {
  const since = arg("--since");
  const until = arg("--until");
  const limit = arg("--limit") ?? "1000";
  if (!since || !until) {
    console.error("usage: bun scripts/ci/minutes-report.ts --since YYYY-MM-DD --until YYYY-MM-DD [--limit N] [--jobs] [--json]");
    process.exit(2);
  }
  // gh filters by day; a full timestamp (2026-11-29T20:57:00Z) narrows the range further here.
  const listed = JSON.parse(gh(["run", "list", "--limit", limit, "--created", `${since.slice(0, 10)}..${until.slice(0, 10)}`, "--json", "databaseId,workflowName,event,headBranch,headSha,createdAt,updatedAt,status,conclusion"])) as Array<Record<string, string | number>>;
  const from = since.includes("T") ? Date.parse(since) : -Infinity;
  const to = until.includes("T") ? Date.parse(until) : Infinity;
  const raw = listed.filter((r) => Date.parse(String(r.createdAt)) >= from && Date.parse(String(r.createdAt)) <= to);
  const shas = [...new Set(raw.map((r) => String(r.headSha)))];
  const trees = new Map<string, string>();
  await pool(shas, 8, async (sha) => {
    const t = (await ghAsync(["api", `repos/{owner}/{repo}/commits/${sha}`, "--jq", ".commit.tree.sha"]))?.trim();
    if (t) trees.set(sha, t);
  });
  const runs: Run[] = raw.map((r) => ({
    id: Number(r.databaseId), workflow: String(r.workflowName), event: String(r.event), branch: String(r.headBranch),
    headSha: String(r.headSha), tree: trees.get(String(r.headSha)), createdAt: String(r.createdAt), updatedAt: String(r.updatedAt),
    status: String(r.status), conclusion: String(r.conclusion ?? ""),
  }));
  let jobs: Job[] = [];
  if (process.argv.includes("--jobs")) {
    const lists = await pool(runs, 8, async (r) => {
      const text = await ghAsync(["api", `repos/{owner}/{repo}/actions/runs/${r.id}/jobs?per_page=100`, "--jq", ".jobs[] | [.name, .started_at, .completed_at] | @tsv"]);
      return (text ?? "").split("\n").filter(Boolean).map((l) => {
        const [name, startedAt, completedAt] = l.split("\t");
        return { runId: r.id, name: `${r.workflow} / ${name}`, startedAt: startedAt ?? "", completedAt: completedAt ?? "" };
      });
    });
    jobs = lists.flat();
  }
  const report = buildReport(runs, jobs);
  console.log(process.argv.includes("--json") ? JSON.stringify(report, null, 2) : formatReport(report));
}
