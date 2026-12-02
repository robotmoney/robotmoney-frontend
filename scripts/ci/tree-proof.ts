// Same-tree reuse (docs/plans/ci-reduction-engineering.md, part 8; owner rule
// 2026-12-02, the one exception to the no-cache rule D65): a job whose git tree
// already passed, in a green run of this repository, ends green with a link to
// that run instead of running again. A tree is `git rev-parse HEAD^{tree}`, so
// any changed file, docs and CI files included, is a new tree and a full run.
//
// A proof is an artifact a job uploads as its last step, only on success,
// named tree-proof-<workflow>-<job>-<tree>. It is reused only when:
//   - the event is not the nightly (schedule) or a dispatch: those never reuse;
//   - the run that uploaded it concluded success (the whole run, not one job);
//   - that run's head repository is this repository, never a fork;
//   - every proof the job requires exists (a shard needs every shard's proof
//     and its fan-in's, so the fan-in always sees one whole green run).
// Anything else, a failed or unreadable lookup included, is a full run.
//
//   bun scripts/ci/tree-proof.ts check    (env PROOF_JOB, PROOF_REQUIRE; writes hit and source to $GITHUB_OUTPUT)
//   bun scripts/ci/tree-proof.ts record   (env PROOF_JOB; writes the proof file and its artifact name)
//
// The decision is the pure `decide` below, unit-tested in
// scripts/tests/unit/tree-proof.test.ts. .github/actions/tree-proof calls this.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const NEVER_REUSE_EVENTS: readonly string[] = Object.freeze(["schedule", "workflow_dispatch"]);

export interface Proof {
  readonly name: string;
  readonly expired: boolean;
  readonly runId: number;
  readonly runUrl: string;
  readonly runStatus: string;
  readonly runConclusion: string;
  /** owner/name of the head repository of the run that uploaded it. */
  readonly headRepository: string;
}

export interface Decision {
  readonly hit: boolean;
  /** The run whose green result is reused, on a hit. */
  readonly source?: string;
  readonly reasons: readonly string[];
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");

/** PURE. The artifact name of one job's proof for one tree. */
export function proofName(workflow: string, job: string, tree: string): string {
  return `tree-proof-${slug(workflow)}-${slug(job)}-${tree}`;
}

export interface DecideInput {
  readonly event: string;
  /** owner/name of this repository. */
  readonly repository: string;
  readonly workflow: string;
  readonly tree: string;
  /** The jobs whose proofs must all exist for this tree; the job's own first. */
  readonly required: readonly string[];
  readonly proofs: readonly Proof[];
}

/** PURE. Whether a job may end green on an earlier run's result for the same tree. */
export function decide(input: DecideInput): Decision {
  if (NEVER_REUSE_EVENTS.includes(input.event)) return { hit: false, reasons: [`a ${input.event} run never reuses: it runs in full`] };
  if (!/^[0-9a-f]{40}$/.test(input.tree)) return { hit: false, reasons: [`no tree to match (${JSON.stringify(input.tree)})`] };
  if (input.required.length === 0) return { hit: false, reasons: ["no proof was named"] };
  const reasons: string[] = [];
  let source: string | undefined;
  for (const job of input.required) {
    const name = proofName(input.workflow, job, input.tree);
    const named = input.proofs.filter((p) => p.name === name);
    const good = named.filter((p) => !p.expired && p.runStatus === "completed" && p.runConclusion === "success" && p.headRepository === input.repository);
    if (good.length === 0) {
      const why = named.length === 0 ? "none exists"
        : named.map((p) => (p.expired ? `run ${p.runId}: expired`
          : p.headRepository !== input.repository ? `run ${p.runId}: from ${p.headRepository}, not ${input.repository}`
          : `run ${p.runId}: ${p.runStatus === "completed" ? `concluded ${p.runConclusion}` : p.runStatus}`)).join("; ");
      reasons.push(`no usable proof ${name} (${why})`);
      continue;
    }
    source ??= good.sort((a, b) => b.runId - a.runId)[0]!.runUrl;
  }
  return reasons.length > 0 ? { hit: false, reasons } : { hit: true, source, reasons: [] };
}

function gh(args: string[]): unknown {
  const r = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`gh ${args.join(" ")}: ${r.stderr.toString().trim()}`);
  return JSON.parse(r.stdout.toString());
}

function treeOfHead(): string {
  return Bun.spawnSync(["git", "rev-parse", "HEAD^{tree}"], { stdout: "pipe" }).stdout.toString().trim();
}

/** Every artifact with one of these names, with the run that uploaded it. */
function readProofs(repository: string, names: readonly string[]): Proof[] {
  const out: Proof[] = [];
  const runs = new Map<number, { html_url: string; status: string; conclusion: string | null; head_repository?: { full_name?: string } }>();
  for (const name of names) {
    const res = gh(["api", `repos/${repository}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100`]) as {
      artifacts: Array<{ name: string; expired: boolean; workflow_run?: { id?: number } }>;
    };
    for (const a of res.artifacts) {
      const id = a.workflow_run?.id;
      if (!id) continue;
      if (!runs.has(id)) runs.set(id, gh(["api", `repos/${repository}/actions/runs/${id}`]) as never);
      const run = runs.get(id)!;
      out.push({ name: a.name, expired: a.expired, runId: id, runUrl: run.html_url, runStatus: run.status, runConclusion: run.conclusion ?? "", headRepository: run.head_repository?.full_name ?? "" });
    }
  }
  return out;
}

function output(key: string, value: string): void {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

if (import.meta.main) {
  const mode = process.argv[2];
  const env = process.env;
  const repository = env.GITHUB_REPOSITORY ?? "";
  const workflow = env.GITHUB_WORKFLOW ?? "";
  const job = env.PROOF_JOB ?? "";
  if (!job || !workflow || !repository) {
    console.error("tree-proof: GITHUB_REPOSITORY, GITHUB_WORKFLOW and PROOF_JOB are required");
    process.exit(2);
  }
  const tree = treeOfHead();
  if (mode === "record") {
    const name = proofName(workflow, job, tree);
    const dir = join(env.RUNNER_TEMP ?? join(process.cwd(), ".tree-proof"), "tree-proof");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "proof.json"), `${JSON.stringify({ name, tree, workflow, job, run: `${env.GITHUB_SERVER_URL}/${repository}/actions/runs/${env.GITHUB_RUN_ID}`, sha: env.GITHUB_SHA }, null, 2)}\n`);
    output("name", name);
    output("dir", dir);
    console.log(`tree-proof: recorded ${name}`);
  } else if (mode === "check") {
    const required = [job, ...(env.PROOF_REQUIRE ?? "").split(/[\s,]+/).filter(Boolean).filter((j) => j !== job)];
    let decision: Decision;
    try {
      const proofs = NEVER_REUSE_EVENTS.includes(env.GITHUB_EVENT_NAME ?? "") ? [] : readProofs(repository, required.map((j) => proofName(workflow, j, tree)));
      decision = decide({ event: env.GITHUB_EVENT_NAME ?? "", repository, workflow, tree, required, proofs });
    } catch (e) {
      decision = { hit: false, reasons: [`the proof lookup failed, so this job runs in full: ${e instanceof Error ? e.message : String(e)}`] };
    }
    output("hit", decision.hit ? "true" : "false");
    output("source", decision.source ?? "");
    if (decision.hit) {
      console.log(`::notice::tree ${tree} already passed ${workflow} / ${job} in ${decision.source}; this job reuses that green result (D65 same-tree exception)`);
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `Reused: tree \`${tree}\` already passed in ${decision.source}\n`);
    } else {
      console.log(`tree-proof: full run of ${workflow} / ${job} on tree ${tree}: ${decision.reasons.join("; ")}`);
    }
  } else {
    console.error("usage: bun scripts/ci/tree-proof.ts check|record");
    process.exit(2);
  }
}
