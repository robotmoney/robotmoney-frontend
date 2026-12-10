// The integration suite's subject groups (docs/plans/ci-reduction-engineering.md,
// part 9; scripts/tests/integration/groups.ts). Every integration test file is
// in exactly one group, every release script a group's tests import or spawn
// is on that group's path list (the groups share every other input, so the
// release scripts are where they differ), and a change under scripts/release/
// selects the rest group alone.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { filtersYaml, GROUP_NAMES, GROUPS, groupFiles, integrationFiles, membership, outputLines, plan, type GroupName } from "../integration/groups.ts";

const repoRoot = resolve(import.meta.dir, "..", "..", "..");
const matches = (path: string, globs: readonly string[]) => globs.some((g) => new Bun.Glob(g).match(path));

/** PURE. Each file in no group, or in more than one. */
export function membershipProblems(m: Map<string, readonly string[]>): string[] {
  return [...m].filter(([, g]) => g.length !== 1).map(([f, g]) => (g.length === 0 ? `${f} is in no group` : `${f} is in ${g.join(" and ")}`));
}

/** Every repo file a test file imports (relative, transitively) or names as a scripts/ .ts path it spawns. */
function closure(start: string): Set<string> {
  const seen = new Set<string>();
  const todo = [join(repoRoot, start)];
  while (todo.length > 0) {
    const abs = todo.pop()!;
    const rel = relative(repoRoot, abs);
    if (seen.has(rel) || !existsSync(abs)) continue;
    seen.add(rel);
    // Comments name files the code never reads; only code lines count.
    const text = readFileSync(abs, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    for (const m of text.matchAll(/(?:from\s+|import\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) todo.push(resolve(dirname(abs), m[1]!));
    for (const m of text.matchAll(/["'`](scripts\/[\w./-]+\.ts)["'`]/g)) todo.push(join(repoRoot, m[1]!));
  }
  return seen;
}

describe("integration subject groups", () => {
  test("every integration test file is in exactly one group, and each group is non-empty", () => {
    const files = integrationFiles();
    expect(files.length).toBeGreaterThan(40);
    expect(membershipProblems(membership(files))).toEqual([]);
    for (const g of GROUP_NAMES) expect(groupFiles(g).length, g).toBeGreaterThan(0);
  });

  test("red control: a planted file in no group, and one in two, are named", () => {
    const m = new Map<string, readonly string[]>([["planted.test.ts", []], ["twice.test.ts", ["smoke", "rest"]], ["ok.test.ts", ["rest"]]]);
    expect(membershipProblems(m)).toEqual(["planted.test.ts is in no group", "twice.test.ts is in smoke and rest"]);
    // The real rest group catches any unnamed file, so a planted name lands there and nowhere else.
    expect(membership(["planted-new-subject.test.ts"]).get("planted-new-subject.test.ts")).toEqual(["rest"]);
  });

  test("every release script a group's tests import or spawn is on that group's path list", () => {
    const lost: string[] = [];
    for (const g of GROUP_NAMES) {
      for (const f of groupFiles(g)) {
        for (const dep of closure(f)) if (dep.startsWith("scripts/release/") && !matches(dep, GROUPS[g].paths)) lost.push(`${g}: ${f} reads ${dep}`);
      }
    }
    expect(lost).toEqual([]);
  });

  test("red control: a group without scripts/release/** misses web-content-release's import", () => {
    const deps = [...closure("scripts/tests/integration/web-content-release.test.ts")];
    expect(deps).toContain("scripts/release/web-release-lib.ts");
    const without = GROUPS.rest.paths.filter((p) => p !== "scripts/release/**");
    expect(deps.filter((d) => !matches(d, without))).toContain("scripts/release/web-release-lib.ts");
  });

  test("a one-file change under scripts/release/ selects the rest group alone", () => {
    const sel = GROUP_NAMES.filter((g) => matches("scripts/release/tag.ts", GROUPS[g].paths));
    expect(sel).toEqual(["rest"]);
    const p = plan(sel);
    expect(p.website).toBe(false);
    expect(p.matrix.include.map((m) => `${m.group}-${m.shard}/${m.of}`)).toEqual(["rest-1/2", "rest-2/2"]);
  });

  test("the plan names every shard's proof, the fan-in's, and the setup's only with the website group", () => {
    const all = plan(["rest", "smoke", "website", "bogus"]);
    expect(all.groups).toEqual(["smoke", "website", "rest"]);
    expect(all.proofs.split(" ")).toEqual([
      "integration-setup",
      ...GROUP_NAMES.flatMap((g: GroupName) => Array.from({ length: GROUPS[g].shards }, (_, i) => `integration-${g}-${i + 1}`)),
      "integration-rest-smoke-website",
    ]);
    expect(outputLines(all)).toContain(`shards=${GROUP_NAMES.reduce((n, g) => n + GROUPS[g].shards, 0)}\n`);
    const none = plan([]);
    expect(outputLines(none)).toContain("any=false\n");
    expect(none.matrix.include.length, "a skipped matrix job still needs one entry").toBe(1);
  });

  test("integration.yml builds its filter and its matrix from groups.ts, never a hand copy", () => {
    const wf = readFileSync(join(repoRoot, ".github/workflows/integration.yml"), "utf8");
    expect(wf).toContain("bun scripts/tests/integration/groups.ts filters");
    expect(wf).toContain("filters: ${{ steps.groups.outputs.filters }}");
    expect(wf).toContain("bun scripts/tests/integration/groups.ts outputs");
    expect(wf).toContain("matrix: ${{ fromJSON(needs.changes.outputs.matrix) }}");
    expect(wf).toContain('files=$(bun scripts/tests/integration/groups.ts files "$GROUP")');
    expect(Object.keys(Bun.YAML.parse(filtersYaml()) as object)).toEqual(GROUP_NAMES);
  });
});
