// Same-tree reuse is wired so a hit can only end a job green, never skipped,
// and never stands in for a run that must be fresh
// (docs/plans/ci-reduction-engineering.md, part 8; D65, its one exception).
// Each reusing job checks out, then runs `.github/actions/tree-proof` in check
// mode as step id `proof`; every later step carries
// `steps.proof.outputs.hit != 'true'`; the job records its proof last, only on
// success. contract, docs-lint and the other fresh-only workflows never reuse;
// the nightly and every dispatch never reuse (scripts/ci/tree-proof.ts).
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NEVER_REUSE_EVENTS } from "../../ci/tree-proof.ts";

const root = join(import.meta.dir, "..", "..", "..");
const wfDir = join(root, ".github", "workflows");
const ACTION = "./.github/actions/tree-proof";
const HIT = "steps.proof.outputs.hit != 'true'";

interface Step { id?: string; name?: string; uses?: string; run?: string; if?: string; with?: Record<string, unknown> }
interface Job { if?: string; permissions?: Record<string, string>; steps?: Step[] }

/** The jobs that reuse a green result for the same tree, by workflow. */
export const REUSING: Record<string, readonly string[]> = {
  "unit.yml": ["unit"],
  "backend.yml": ["backend-setup", "backend-shard", "backend"],
  "analyst-sdk.yml": ["analyst-sdk-setup", "analyst-sdk-shard", "analyst-sdk"],
  "integration.yml": ["integration-setup", "integration-shard", "integration"],
  "web-client.yml": ["web-client-setup", "web-client-shard", "web-client", "deposit-fork"],
  "e2e-swarm.yml": ["e2e-swarm"],
  "e2e-web.yml": ["e2e-web"],
  "csvb.yml": ["csvb"],
  "research-pipeline.yml": ["research-pipeline"],
};
/** Fresh every time: the contract and docs checks, external state, and the cheap or label-driven jobs. */
export const NEVER_REUSING = ["contract.yml", "docs-lint.yml", "fusion-cross-repo-drift.yml", "repo-guards.yml", "e2e-onboarding.yml"];

const isProof = (s: Step) => s.uses === ACTION;

/** PURE. Every way one job's reuse wiring could end it skipped or reuse wrongly; empty when sound. */
export function wiringProblems(label: string, job: Job): string[] {
  const steps = job.steps ?? [];
  const out: string[] = [];
  const ci = steps.findIndex((s) => isProof(s) && s.with?.mode === "check");
  if (ci === -1) return [`${label}: no tree-proof check step`];
  const check = steps[ci]!;
  if (check.id !== "proof") out.push(`${label}: the check step's id is ${check.id}, not proof`);
  if (check.if) out.push(`${label}: the check step is conditional`);
  if (!steps.slice(0, ci).some((s) => (s.uses ?? "").startsWith("actions/checkout@"))) out.push(`${label}: the check step runs before checkout`);
  for (const s of steps.slice(0, ci)) if (s.if?.includes("steps.proof")) out.push(`${label}: ${s.name ?? s.uses} reads the proof before the check`);
  for (const s of steps.slice(ci + 1)) {
    if (!(s.if ?? "").includes(HIT)) out.push(`${label}: ${s.name ?? s.uses ?? s.run?.slice(0, 40)} runs on a hit (no \`${HIT}\`)`);
  }
  const records = steps.filter((s) => isProof(s) && s.with?.mode === "record");
  if (records.length !== 1) out.push(`${label}: ${records.length} record steps, not 1`);
  else {
    const r = records[0]!;
    if (!/^success\(\) && /.test(r.if ?? "")) out.push(`${label}: the record step does not run only on success`);
    if (r.with?.job !== check.with?.job) out.push(`${label}: records ${String(r.with?.job)} but checks ${String(check.with?.job)}`);
    const after = steps.slice(steps.indexOf(r) + 1);
    for (const s of after) if (!/always\(\)/.test(s.if ?? "") || /assert-junit|jq -e|grep -q/.test(s.run ?? "")) out.push(`${label}: ${s.name ?? s.uses} runs after the proof is recorded, and is not a teardown`);
  }
  if (/steps\.proof|hit/.test(job.if ?? "")) out.push(`${label}: the job-level if reads the proof, so a hit could skip the job`);
  if (job.permissions?.actions !== "read") out.push(`${label}: no actions: read to list the proofs`);
  return out;
}

const parse = (f: string) => Bun.YAML.parse(readFileSync(join(wfDir, f), "utf8")) as { jobs: Record<string, Job> };

describe("same-tree reuse wiring", () => {
  for (const [file, jobs] of Object.entries(REUSING)) {
    for (const id of jobs) {
      test(`${file}: ${id} checks after checkout, guards every later step and records last`, () => {
        const job = parse(file).jobs[id];
        expect(job, `${file} has job ${id}`).toBeDefined();
        expect(wiringProblems(`${file}:${id}`, job!)).toEqual([]);
      });
    }
  }

  test("a sharded workflow's jobs each require every proof in the workflow", () => {
    for (const [file, jobs] of Object.entries(REUSING)) {
      const shardJob = jobs.find((j) => j.endsWith("-shard"));
      if (!shardJob) continue;
      const wf = parse(file);
      const fan = shardJob.replace(/-shard$/, "");
      if (file === "integration.yml") {
        // The subject groups (part 9): every job requires the plan's proof
        // list, which integration-groups.test.ts holds to name every shard,
        // the fan-in and the setup.
        for (const id of [`${fan}-setup`, shardJob, fan]) {
          const c = wf.jobs[id]!.steps!.find((s) => isProof(s) && s.with?.mode === "check")!;
          expect(String(c.with!.require), `${file}:${id}`).toBe("${{ needs.changes.outputs.proofs }}");
        }
        continue;
      }
      const n = (wf.jobs[shardJob] as { strategy?: { matrix?: { shard?: number[] } } }).strategy!.matrix!.shard!;
      const group = [`${fan}-setup`, ...n.map((i) => `${fan}-shard-${i}`), fan];
      for (const id of [`${fan}-setup`, shardJob, fan]) {
        const c = wf.jobs[id]!.steps!.find((s) => isProof(s) && s.with?.mode === "check")!;
        const named = [String(c.with!.job), ...String(c.with!.require ?? "").split(/\s+/)];
        const missing = group.filter((g) => !named.includes(g));
        expect(missing, `${file}:${id}`).toEqual([]);
      }
    }
  });

  test("contract, docs-lint and the other fresh-only workflows never reuse", () => {
    const all = readdirSync(wfDir).filter((f) => f.endsWith(".yml"));
    for (const f of NEVER_REUSING) {
      expect(all, f).toContain(f);
      expect(readFileSync(join(wfDir, f), "utf8"), f).not.toContain("tree-proof");
    }
    for (const f of all) {
      if (f in REUSING) continue;
      expect(readFileSync(join(wfDir, f), "utf8"), `${f} uses tree-proof but is not listed in REUSING`).not.toContain("tree-proof");
    }
  });

  test("the nightly and every dispatch never reuse, and the action passes the real event", () => {
    expect([...NEVER_REUSE_EVENTS].sort()).toEqual(["schedule", "workflow_dispatch"]);
    const action = readFileSync(join(root, ".github", "actions", "tree-proof", "action.yml"), "utf8");
    expect(action).not.toContain("GITHUB_EVENT_NAME");
    expect(action).toContain("bun scripts/ci/tree-proof.ts check");
    expect(action).toContain("retention-days: 90");
  });

  const job = (steps: string, extra = "") => (Bun.YAML.parse(`jobs:\n  j:\n    permissions: { actions: read, contents: read }\n${extra}    steps:\n${steps}`) as { jobs: { j: Job } }).jobs.j;
  const check = `      - uses: actions/checkout@v4\n      - id: proof\n        uses: ${ACTION}\n        with: { mode: check, job: j }\n`;
  const record = `      - if: success() && ${HIT}\n        uses: ${ACTION}\n        with: { mode: record, job: j }\n`;
  const guarded = `      - if: ${HIT}\n        run: bun test\n`;

  test("a sound planted job passes", () => {
    expect(wiringProblems("p", job(check + guarded + record))).toEqual([]);
  });

  test("red control: a step after the check without the hit guard is named", () => {
    expect(wiringProblems("p", job(check + "      - run: bun test\n" + record))).toEqual(["p: bun test runs on a hit (no `steps.proof.outputs.hit != 'true'`)"]);
  });

  test("red control: a job-level if on the proof, which would skip the job on a hit, is named", () => {
    expect(wiringProblems("p", job(check + guarded + record, "    if: steps.proof.outputs.hit != 'true'\n"))).toEqual(["p: the job-level if reads the proof, so a hit could skip the job"]);
  });

  test("red control: a record step that is not success-only is named", () => {
    const bad = `      - if: always() && ${HIT}\n        uses: ${ACTION}\n        with: { mode: record, job: j }\n`;
    expect(wiringProblems("p", job(check + guarded + bad))).toEqual(["p: the record step does not run only on success"]);
  });

  test("red control: a check before checkout is named", () => {
    const early = `      - id: proof\n        uses: ${ACTION}\n        with: { mode: check, job: j }\n`;
    expect(wiringProblems("p", job(early + guarded + record))).toEqual(["p: the check step runs before checkout"]);
  });
});
