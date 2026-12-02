// A sharded workflow keeps its old check name on a fan-in job
// (docs/plans/ci-reduction-engineering.md, parts 6 and 7). The fan-in runs
// under always(), needs every shard and the one-off setup job, fails unless
// they all passed, and holds every suite-count pin and console-line check, so
// a pin can never sit in one shard and miss the suites another shard ran. The
// ruleset requires `unit`, `backend` and `analyst-sdk` by name, and P.ci
// (scripts/release/preflight.ts) reads `integration` and `web-client`, so a
// shard must never carry the fan-in's name.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const wfDir = join(import.meta.dir, "..", "..", "..", ".github", "workflows");

interface Step { name?: string; uses?: string; run?: string; if?: string }
interface Job {
  name?: string;
  if?: string;
  needs?: string | string[];
  strategy?: { matrix?: { shard?: unknown[] } | string };
  steps?: Step[];
}
interface Wf { jobs?: Record<string, Job> }

export interface ShardSpec {
  /** The fan-in job id, which is also its check name. */
  readonly fanIn: string;
  readonly shard: string;
  readonly setup: string;
}

/** The sharded workflows and their jobs. */
export const SHARDED: Record<string, ShardSpec> = {
  "integration.yml": { fanIn: "integration", shard: "integration-shard", setup: "integration-setup" },
  "backend.yml": { fanIn: "backend", shard: "backend-shard", setup: "backend-setup" },
  "analyst-sdk.yml": { fanIn: "analyst-sdk", shard: "analyst-sdk-shard", setup: "analyst-sdk-setup" },
  "web-client.yml": { fanIn: "web-client", shard: "web-client-shard", setup: "web-client-setup" },
};

const needsOf = (j: Job) => (Array.isArray(j.needs) ? j.needs : j.needs ? [j.needs] : []);
const isPin = (s: Step) => /assert-junit-suites\.ts|grep [^\n]*-bun-test\.log"|jq [^\n]*\.expected/.test(s.run ?? "");

/** PURE. Every way a workflow breaks the fan-in shape; empty when it holds. */
export function fanInProblems(label: string, text: string, spec: ShardSpec): string[] {
  const wf = Bun.YAML.parse(text) as Wf;
  const jobs = wf.jobs ?? {};
  const out: string[] = [];
  const fan = jobs[spec.fanIn], shard = jobs[spec.shard], setup = jobs[spec.setup];
  if (!fan) return [`${label}: no fan-in job ${spec.fanIn}`];
  if (!shard) return [`${label}: no shard job ${spec.shard}`];
  if (!setup) out.push(`${label}: no setup job ${spec.setup}`);
  if (fan.name !== undefined && fan.name !== spec.fanIn) out.push(`${label}: the fan-in is named ${fan.name}, not ${spec.fanIn}`);
  if (!/\balways\(\)/.test(fan.if ?? "")) out.push(`${label}: the fan-in ${spec.fanIn} does not run under always(), so a failed shard would skip it`);
  for (const need of [spec.shard, spec.setup]) if (!needsOf(fan).includes(need)) out.push(`${label}: the fan-in does not need ${need}`);
  const gate = (fan.steps ?? [])[0]?.run ?? "";
  for (const need of [spec.shard, spec.setup]) {
    if (!gate.includes(`needs.${need}.result`)) out.push(`${label}: the fan-in's first step does not check that ${need} passed`);
  }
  const matrix = shard.strategy?.matrix;
  const shardRun = (shard.steps ?? []).map((s) => s.run ?? "").join("\n");
  if (typeof matrix === "string") {
    // A generated matrix (integration's subject groups, part 9): each entry
    // carries its shard and its group's shard count.
    if (!/fromJSON\(needs\.changes\.outputs\.matrix\)/.test(matrix)) out.push(`${label}: ${spec.shard}'s matrix is not the changes job's plan`);
    if (!shardRun.includes("--shard=${{ matrix.shard }}/${{ matrix.of }}")) out.push(`${label}: ${spec.shard} does not run --shard=<shard>/<of>`);
  } else {
    const shards = matrix?.shard ?? [];
    if (shards.length < 2) out.push(`${label}: ${spec.shard} has no shard matrix`);
    const n = /--shard=\$\{\{ matrix\.shard \}\}\/(\d+)/.exec(shardRun)?.[1];
    if (Number(n) !== shards.length) out.push(`${label}: ${spec.shard} runs --shard=…/${n ?? "?"} over ${shards.length} shards`);
  }
  const shardName = shard.name ?? spec.shard;
  if (shardName === spec.fanIn || shardName.replace(/\$\{\{[^}]*\}\}/g, "") === spec.fanIn) out.push(`${label}: the shard job carries the fan-in's check name`);
  for (const id of [spec.shard, spec.setup]) {
    for (const s of jobs[id]?.steps ?? []) if (isPin(s)) out.push(`${label}: ${id} holds a suite-count pin or console-line check (${s.name ?? s.run?.slice(0, 40)}); it belongs in the fan-in`);
  }
  if (!(fan.steps ?? []).some(isPin)) out.push(`${label}: the fan-in holds no suite-count pin`);
  return out;
}

describe("every sharded workflow fans in under its old check name", () => {
  for (const [file, spec] of Object.entries(SHARDED)) {
    test(`${file}: ${spec.fanIn} needs every shard, runs under always() and holds every pin`, () => {
      expect(fanInProblems(file, readFileSync(join(wfDir, file), "utf8"), spec)).toEqual([]);
    });
  }

  test("integration keeps its pins: the moved SDK suites and every console-line proof", () => {
    const text = readFileSync(join(wfDir, "integration.yml"), "utf8");
    const fan = (Bun.YAML.parse(text) as Wf).jobs!.integration!;
    const runs = (fan.steps ?? []).map((s) => s.run ?? "").join("\n");
    expect(runs).toContain("scripts/tests/integration/sdk-checks.test.ts:32");
    expect(runs).toContain("scripts/tests/integration/analyst-sdk-readme-commands.test.ts:22");
    for (const f of ["public-archive-proxy", "web-content-release", "website-server-maintenance", "website-server-routes", "website-server-bundle-image", "smoke-web-first-rollout", "smoke-web-held-stream"]) {
      expect(runs).toContain(`scripts/tests/integration/${f}.test.ts`);
    }
  });

  test("web-client pins the view-spec count over every shard's report, and W03 still reads the web-client job", () => {
    const fan = (Bun.YAML.parse(readFileSync(join(wfDir, "web-client.yml"), "utf8")) as Wf).jobs!["web-client"]!;
    const pin = (fan.steps ?? []).find((s) => s.name === "View specs ran (count pinned)");
    expect(pin?.run).toContain("(map(.expected + .flaky) | add) >= 491");
    expect(pin?.run).toContain("(map(.skipped) | add) == 0");
    const lib = readFileSync(join(wfDir, "..", "..", "scripts", "release", "web-release-lib.ts"), "utf8");
    expect(lib).toContain(`{ workflow: "web-client.yml", job: "web-client", event: "push" }`);
  });

  test("backend and analyst-sdk keep every suite pin in the fan-in, reading the joined shard reports", () => {
    for (const [file, id] of [["backend.yml", "backend"], ["analyst-sdk.yml", "analyst-sdk"]] as const) {
      const text = readFileSync(join(wfDir, file), "utf8");
      const fan = (Bun.YAML.parse(text) as Wf).jobs![id]!;
      const pins = (fan.steps ?? []).filter((s) => /assert-junit-suites\.ts/.test(s.run ?? ""));
      expect(pins.length, file).toBeGreaterThanOrEqual(9);
      for (const s of pins) expect(s.run, `${file}: ${s.name}`).toContain(`"$RUNNER_TEMP/shards"`);
    }
  });

  const planted = (fanIf: string, extra = "", shardPin = "") => `
jobs:
  changes: {}
  x-setup:
    steps: [{ run: "echo once" }]
  x-shard:
    name: x-shard-\${{ matrix.shard }}
    strategy: { matrix: { shard: [1, 2] } }
    steps:
      - run: bun test --shard=\${{ matrix.shard }}/2
${shardPin}
  x:
    needs: [changes, x-setup${extra}]
    if: ${fanIf}
    steps:
      - run: echo "\${{ needs.x-shard.result }} \${{ needs.x-setup.result }}"
      - run: bun scripts/checks/assert-junit-suites.ts r a.test.ts:1
`;
  const spec: ShardSpec = { fanIn: "x", shard: "x-shard", setup: "x-setup" };

  test("a clean planted workflow passes", () => {
    expect(fanInProblems("p.yml", planted("${{ always() }}", ", x-shard"), spec)).toEqual([]);
  });

  test("red control: a fan-in without always() is named", () => {
    expect(fanInProblems("p.yml", planted("${{ github.event_name != 'pull_request' }}", ", x-shard"), spec))
      .toEqual(["p.yml: the fan-in x does not run under always(), so a failed shard would skip it"]);
  });

  test("red control: a fan-in that does not need the shards is named", () => {
    expect(fanInProblems("p.yml", planted("${{ always() }}"), spec)).toEqual(["p.yml: the fan-in does not need x-shard"]);
  });

  test("red control: a pin left in a shard is named", () => {
    const pin = "      - run: bun scripts/checks/assert-junit-suites.ts r b.test.ts:1";
    expect(fanInProblems("p.yml", planted("${{ always() }}", ", x-shard", pin), spec)[0]).toContain("x-shard holds a suite-count pin");
  });
});
