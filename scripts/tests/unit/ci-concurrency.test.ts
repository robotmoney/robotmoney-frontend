// Every workflow with a pull_request trigger cancels its own superseded PR runs
// and its superseded qa/** pushes, and never cancels a push to main or
// releases-*, the nightly or a dispatch
// (docs/plans/ci-reduction-engineering.md, parts 1 and 10). The concurrency block is
// read semantically: its `group` and `cancel-in-progress` expressions are
// evaluated against each event, so a reworded but equivalent block passes and
// a block that shares a key across main runs is named.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { interpolate, truthy, type Ctx } from "../../ci/gh-expr.ts";

const wfDir = join(import.meta.dir, "..", "..", "..", ".github", "workflows");
const files = () => readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f)).sort();

interface Wf {
  name?: string;
  on?: Record<string, unknown>;
  true?: Record<string, unknown>;
  concurrency?: { group?: string; "cancel-in-progress"?: unknown } | string;
}
const parse = (text: string) => Bun.YAML.parse(text) as Wf;
const triggers = (wf: Wf) => (wf.on ?? wf.true ?? {}) as Record<string, unknown>;

let runIds = 1000;
const base = (wf: string, event_name: string, extra: Record<string, unknown>): Ctx => ({ github: { workflow: wf, event_name, run_id: String(runIds++), ...extra } });
const pr = (wf: string, n: number, action = "synchronize", label?: string) =>
  base(wf, "pull_request", { ref: `refs/pull/${n}/merge`, event: { action, pull_request: { number: n }, ...(label ? { label: { name: label } } : {}) } });
const push = (wf: string, branch: string) => base(wf, "push", { ref: `refs/heads/${branch}`, ref_name: branch, event: {} });
const schedule = (wf: string) => base(wf, "schedule", { ref: "refs/heads/main", ref_name: "main", event: {} });
const dispatch = (wf: string) => base(wf, "workflow_dispatch", { ref: "refs/heads/main", ref_name: "main", event: {} });

/** The branches whose pushes keep a run-id key and are never cancelled. */
const NEVER_CANCELLED = ["main", "releases-0.12.x", "analyst-sdk/releases-0.10.x", "web/releases-0.5.x"];

/** PURE. Every way a workflow's concurrency block breaks the rule; empty when it holds or has no PR trigger. */
export function concurrencyProblems(label: string, text: string): string[] {
  const wf = parse(text);
  if (!("pull_request" in triggers(wf))) return [];
  const c = wf.concurrency;
  if (!c || typeof c !== "object" || !c.group) return [`${label}: has a pull_request trigger and no concurrency block`];
  const name = wf.name ?? label;
  const group = (ctx: Ctx) => String(interpolate(c.group, ctx));
  const cancel = (ctx: Ctx) => truthy(interpolate(c["cancel-in-progress"] ?? false, ctx));
  const out: string[] = [];

  // A pull request: one group per PR, cancelled by the next push to it.
  const a = pr(name, 7), b = pr(name, 7), other = pr(name, 8);
  if (group(a) !== group(b)) out.push(`${label}: two pushes to one pull request get different groups, so neither cancels the other`);
  if (group(a) === group(other)) out.push(`${label}: two pull requests share a group`);
  if (!cancel(a)) out.push(`${label}: cancel-in-progress is not true for a pull request`);

  // A qa/** push: one group per QA branch, cancelled by the next push to it (part 10).
  const q1 = push(name, "qa/0.12.x-2026-12-02"), q2 = push(name, "qa/0.12.x-2026-12-02"), q3 = push(name, "qa/0.12.x-2026-12-02-2");
  if (group(q1) !== group(q2)) out.push(`${label}: two pushes to one qa/** branch get different groups, so neither cancels the other`);
  if (group(q1) === group(q3)) out.push(`${label}: two qa/** branches share a group`);
  if (!cancel(q1)) out.push(`${label}: cancel-in-progress is not true for a qa/** push`);
  if (group(q1) === group(a)) out.push(`${label}: a qa/** push shares the pull request's group`);

  // Pushes, the nightly and dispatches: the key holds the run id, nothing is cancelled.
  const cases: Array<[string, () => Ctx]> = [
    ...NEVER_CANCELLED.map((br) => [`a push to ${br}`, () => push(name, br)] as [string, () => Ctx]),
    ["the nightly", () => schedule(name)],
    ["a dispatch", () => dispatch(name)],
  ];
  for (const [what, make] of cases) {
    const x = make(), y = make();
    if (group(x) === group(y)) out.push(`${label}: ${what} shares one group across runs; its key must hold github.run_id`);
    if (!group(x).includes(String((x.github as { run_id: string }).run_id))) out.push(`${label}: ${what} key does not contain github.run_id`);
    if (cancel(x)) out.push(`${label}: cancel-in-progress is true for ${what}`);
    if (group(x) === group(a)) out.push(`${label}: ${what} shares the pull request's group`);
  }
  return out;
}

const PR_WORKFLOWS = files().filter((f) => "pull_request" in triggers(parse(readFileSync(join(wfDir, f), "utf8"))));

describe("superseded pull request runs are cancelled; main, releases-*, nightly and dispatch runs never are", () => {
  test("the scan is not vacuous: the PR-triggered workflows are the expected set", () => {
    expect(PR_WORKFLOWS.length).toBeGreaterThanOrEqual(14);
    for (const f of ["unit.yml", "backend.yml", "analyst-sdk.yml", "integration.yml", "contract.yml", "docs-lint.yml", "e2e-onboarding.yml"]) expect(PR_WORKFLOWS).toContain(f);
  });

  for (const f of PR_WORKFLOWS) {
    test(`${f} cancels only superseded PR runs`, () => {
      expect(concurrencyProblems(f, readFileSync(join(wfDir, f), "utf8"))).toEqual([]);
    });
  }

  test("e2e-onboarding: a label event keys by label name, so an unrelated label never cancels a running eval", () => {
    const text = readFileSync(join(wfDir, "e2e-onboarding.yml"), "utf8");
    const g = String(parse(text).concurrency && (parse(text).concurrency as { group: string }).group);
    const key = (ctx: Ctx) => String(interpolate(g, ctx));
    const eval_ = key(pr("e2e-onboarding", 9, "labeled", "real-eval"));
    expect(key(pr("e2e-onboarding", 9, "labeled", "docs"))).not.toBe(eval_);
    expect(key(pr("e2e-onboarding", 9, "synchronize"))).not.toBe(eval_);
    expect(key(pr("e2e-onboarding", 9, "labeled", "real-eval"))).toBe(eval_);
    expect(key(pr("e2e-onboarding", 9, "labeled", "docs"))).not.toBe(key(pr("e2e-onboarding", 9, "synchronize")));
  });

  const head = "name: planted\non:\n  push:\n    branches: [main]\n  pull_request:\n    types: [opened]\n";
  test("red control: a PR workflow without the block is named", () => {
    expect(concurrencyProblems("planted.yml", `${head}jobs: {}\n`)).toEqual(["planted.yml: has a pull_request trigger and no concurrency block"]);
  });

  test("red control: a shared push key is named for main and releases-*", () => {
    const shared = `${head}concurrency:\n  group: \${{ github.workflow }}-\${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.ref }}\n  cancel-in-progress: \${{ github.event_name == 'pull_request' }}\njobs: {}\n`;
    const problems = concurrencyProblems("planted.yml", shared);
    expect(problems).toContain("planted.yml: a push to main shares one group across runs; its key must hold github.run_id");
    expect(problems).toContain("planted.yml: a push to releases-0.12.x shares one group across runs; its key must hold github.run_id");
  });

  test("red control: cancel-in-progress true for every event is named for main and the nightly", () => {
    const always = `${head}concurrency:\n  group: \${{ github.workflow }}-\${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.run_id }}\n  cancel-in-progress: true\njobs: {}\n`;
    const problems = concurrencyProblems("planted.yml", always);
    expect(problems).toContain("planted.yml: cancel-in-progress is true for a push to main");
    expect(problems).toContain("planted.yml: cancel-in-progress is true for the nightly");
  });

  test("red control: a branch key that also covers releases-* is named, and a missing qa case is named", () => {
    const anyBranch = `${head}concurrency:\n  group: \${{ github.workflow }}-\${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.event_name == 'push' && startsWith(github.ref, 'refs/heads/') && github.ref || github.run_id }}\n  cancel-in-progress: \${{ github.event_name == 'pull_request' || github.event_name == 'push' }}\njobs: {}\n`;
    const problems = concurrencyProblems("planted.yml", anyBranch);
    expect(problems).toContain("planted.yml: a push to releases-0.12.x shares one group across runs; its key must hold github.run_id");
    expect(problems).toContain("planted.yml: cancel-in-progress is true for a push to releases-0.12.x");
    const noQa = `${head}concurrency:\n  group: \${{ github.workflow }}-\${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.run_id }}\n  cancel-in-progress: \${{ github.event_name == 'pull_request' }}\njobs: {}\n`;
    expect(concurrencyProblems("planted.yml", noQa)).toEqual([
      "planted.yml: two pushes to one qa/** branch get different groups, so neither cancels the other",
      "planted.yml: cancel-in-progress is not true for a qa/** push",
    ]);
  });

  test("red control: one group for every pull request is named", () => {
    const one = `${head}concurrency:\n  group: \${{ github.workflow }}-\${{ github.event_name == 'pull_request' && 'pr' || github.run_id }}\n  cancel-in-progress: \${{ github.event_name == 'pull_request' }}\njobs: {}\n`;
    expect(concurrencyProblems("planted.yml", one)).toContain("planted.yml: two pull requests share a group");
  });
});
