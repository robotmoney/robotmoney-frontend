// The integration suite's subject groups (docs/plans/ci-reduction-engineering.md,
// part 9). Each group is its own shard set with its own path list, so a change
// runs only the groups whose inputs it touches: a change under scripts/release/
// runs the rest group alone. integration.yml's changes job builds its path
// filter and its shard matrix from this file:
//
//   bun scripts/tests/integration/groups.ts filters          (dorny/paths-filter YAML, one key per group)
//   bun scripts/tests/integration/groups.ts outputs <groups> ($GITHUB_OUTPUT lines: groups, matrix, proofs, ...; groups as a JSON list)
//   bun scripts/tests/integration/groups.ts files <group>    (the group's test files, one per line)
//
// scripts/tests/unit/integration-groups.test.ts holds that every test file here
// is in exactly one group, and that every file a group's tests import is on that
// group's path list. Rollback: one group holding every file.
import { readdirSync } from "node:fs";

export type GroupName = "smoke" | "website" | "rest";

export interface Group {
  /** Test files (basenames in scripts/tests/integration) of this group. */
  readonly files: (file: string) => boolean;
  readonly shards: number;
  /** dorny/paths-filter globs whose change selects this group on a pull request. */
  readonly paths: readonly string[];
}

/** Every input the stack-booting suites read. A some-filter cannot subtract, so it lists positively. */
const COMMON: readonly string[] = [
  "scripts/*",
  "scripts/agent/**",
  "scripts/audits/**",
  "scripts/checks/**",
  "scripts/fusion/**",
  "scripts/lib/**",
  "scripts/ops/**",
  "scripts/stack/**",
  // scripts/stack/ports.ts takes the stage target's static web port from it (issue 1969).
  "scripts/release/targets/stage.json",
  "scripts/web-client/**",
  "scripts/tests/fixtures/**",
  "scripts/tests/integration/**",
  "scripts/tests/support/**",
  "scripts/tests/unit/support/**",
  "evals/**",
  // The api image onboarding-eval-infra.test.ts builds takes its inputs from
  // both trees (issue 1040). The backend is listed positively, every entry but
  // backend/tests, which no service runs (part 5).
  "backend/Dockerfile",
  "backend/package.json",
  "backend/bun.lock",
  "backend/bunfig.toml",
  "backend/tsconfig.json",
  "backend/migrations/**",
  "backend/schema/**",
  "backend/scripts/**",
  "backend/seed-data/**",
  "backend/src/**",
  "contract/**",
  ".github/**",
  "tsconfig.json",
  "package.json",
  "bun.lock",
  "docker-compose*.yml",
  "website-server/**",
  "stacks/**",
  "test-fixtures/**",
  "shared-fixtures/**",
  "packages/analyst-sdk/**",
  // Same-tree reuse (part 8): the proof action's decision.
  "scripts/ci/tree-proof.ts",
];

/** The website server, its images and the web release's host swaps. */
const WEBSITE = (f: string) =>
  f.startsWith("website-server-") || f.startsWith("smoke-web-") ||
  ["public-archive-proxy.test.ts", "prerender-static-dir.test.ts"].includes(f);

/** The release scripts' suites: they import scripts/release, so only they list it. */
const RELEASE = ["sdk-checks.test.ts", "analyst-sdk-readme-commands.test.ts", "web-content-release.test.ts"];

/** The stack boots: smoke instances, their lifecycles and the runtime images. */
const SMOKE = (f: string) =>
  !WEBSITE(f) && !RELEASE.includes(f) &&
  (f.startsWith("smoke-") || ["credential-file-runtime.test.ts", "scheduler-api-runtime.test.ts", "images-override-compose.test.ts", "verify-live.test.ts",
    "prod-init-runtime.test.ts", "spoof-keys-recovery.test.ts", "onboarding-eval-infra.test.ts", "system-scheduler-image.test.ts",
    // Boots a stack through the harness, and runs the backend preload (issue 1868).
    "test-run-cleanup.test.ts"].includes(f));

export const GROUPS: Readonly<Record<GroupName, Group>> = Object.freeze({
  // test-run-cleanup.test.ts runs the backend preload and the root preload (issue 1868).
  // prod-init-runtime.test.ts runs prod-init.ts, which opens its reads through db-read.ts (issue 1960).
  smoke: { files: SMOKE, shards: 4, paths: [...COMMON, "backend/tests/preload.ts", "bunfig.toml", "scripts/release/db-read.ts"] },
  // smoke-web-lifecycle.test.ts runs the maintenance switch, the one release script it spawns.
  website: { files: WEBSITE, shards: 1, paths: [...COMMON, "scripts/release/maintenance.ts"] },
  // The SDK suites run csvb (packages/csvb) as well as the release scripts.
  rest: { files: (f: string) => !SMOKE(f) && !WEBSITE(f), shards: 2, paths: [...COMMON, "scripts/release/**", "packages/csvb/**"] },
});
export const GROUP_NAMES = Object.keys(GROUPS) as GroupName[];

const dir = import.meta.dir;

/** Every integration test file, by basename. */
export function integrationFiles(): string[] {
  return readdirSync(dir).filter((f) => f.endsWith(".test.ts")).sort();
}

/** PURE. The groups each file belongs to. */
export function membership(files: readonly string[]): Map<string, GroupName[]> {
  return new Map(files.map((f) => [f, GROUP_NAMES.filter((g) => GROUPS[g].files(f))]));
}

/** The group's test files, as repo paths. */
export function groupFiles(group: GroupName): string[] {
  return integrationFiles().filter((f) => GROUPS[group].files(f)).map((f) => `scripts/tests/integration/${f}`);
}

/** PURE. The dorny/paths-filter text: one key per group. */
export function filtersYaml(): string {
  return GROUP_NAMES.map((g) => `${g}:\n${GROUPS[g].paths.map((p) => `  - '${p}'`).join("\n")}`).join("\n") + "\n";
}

/** PURE. The fan-in's proof name for a set of groups. */
export const fanInProof = (groups: readonly GroupName[]) => `integration-${[...groups].sort().join("-")}`;

export interface Plan {
  readonly groups: GroupName[];
  readonly matrix: { include: Array<{ group: GroupName; shard: number; of: number }> };
  /** Every proof the jobs of this run require (tree-proof), space-separated. */
  readonly proofs: string;
  readonly fanIn: string;
  readonly website: boolean;
}

/** PURE. The changes job's outputs for a plan, as $GITHUB_OUTPUT lines. */
export function outputLines(p: Plan): string {
  const total = p.groups.reduce((n, g) => n + GROUPS[g].shards, 0);
  return [
    `any=${p.groups.length > 0}`,
    `groups=${JSON.stringify(p.groups)}`,
    `matrix=${JSON.stringify(p.matrix)}`,
    `proofs=${p.proofs}`,
    `fanin=${p.fanIn}`,
    `website=${p.website}`,
    `shards=${total}`,
  ].join("\n") + "\n";
}

/** PURE. The shard matrix and the proof names for the selected groups, in GROUP_NAMES order. */
export function plan(selected: readonly string[]): Plan {
  const groups = GROUP_NAMES.filter((g) => selected.includes(g));
  const include = groups.flatMap((g) => Array.from({ length: GROUPS[g].shards }, (_, i) => ({ group: g, shard: i + 1, of: GROUPS[g].shards })));
  const website = groups.includes("website");
  const fanIn = groups.length > 0 ? fanInProof(groups) : "";
  const proofs = [...(website ? ["integration-setup"] : []), ...include.map((m) => `integration-${m.group}-${m.shard}`), ...(fanIn ? [fanIn] : [])].join(" ");
  // An empty matrix is an Actions error even on a skipped job, so a run that
  // selects no group carries one placeholder entry; every job skips on any=false.
  const matrix = { include: include.length > 0 ? include : [{ group: "none" as GroupName, shard: 0, of: 0 }] };
  return { groups, matrix, proofs, fanIn, website };
}

if (import.meta.main) {
  const [mode, arg] = process.argv.slice(2);
  if (mode === "filters") process.stdout.write(filtersYaml());
  else if (mode === "outputs") process.stdout.write(outputLines(plan(JSON.parse(arg ?? "[]") as string[])));
  else if (mode === "files" && arg && arg in GROUPS) console.log(groupFiles(arg as GroupName).join("\n"));
  else {
    console.error("usage: groups.ts filters | outputs '<json groups>' | files <smoke|website|rest>");
    process.exit(2);
  }
}
