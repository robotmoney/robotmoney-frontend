// Q37/C25 run the SDK package's tests from a sparse clone, which holds the package and TEST_REPO_DIRS (issue 1976, found
// by the v0.14.0 stage run 20261223T122425Z: weighting-cli.test.ts read a file the clone did not hold).
// Every repository file a package test names by a relative path must be in one of those folders.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { TEST_REPO_DIRS } from "../../release/sdk-lib.ts";

const ROOT = join(import.meta.dir, "../../..");
const PKG = join(ROOT, "packages/analyst-sdk");

/** PURE. The existing repository files outside the package that `text`, a file in `dir`, names by a relative path. */
function outsideFiles(text: string, dir: string): string[] {
  const named = [...text.matchAll(/["'`]((?:\.\.\/)+[A-Za-z0-9_./-]+)["'`]/g)].map((m) => m[1]!);
  // A test joins a path to its own folder or to the package folder.
  const paths = named.flatMap((n) => [resolve(dir, n), resolve(PKG, n)]);
  return [...new Set(paths.filter((p) => !p.startsWith(`${PKG}/`) && p.startsWith(`${ROOT}/`) && existsSync(p)).map((p) => relative(ROOT, p)))];
}
const cloned = (path: string, dirs: readonly string[]) => dirs.some((d) => path.startsWith(`${d}/`));

test("the sparse clone holds every repository file the SDK's tests name", () => {
  const found = [...new Bun.Glob("tests/*.test.ts").scanSync(PKG)].flatMap((f) => outsideFiles(readFileSync(join(PKG, f), "utf8"), join(PKG, "tests")));
  // The two known readers are found, so an empty scan cannot pass.
  expect(found).toContain("frontend/public/data/optimizers.json");
  expect(found).toContain("backend/src/analytics/source-tolerance.ts");
  expect(found.filter((p) => !cloned(p, TEST_REPO_DIRS))).toEqual([]);
  // RED CONTROL: the list as it was before misses the data file.
  expect(found.filter((p) => !cloned(p, ["backend/src/analytics", "backend/scripts"]))).toContain("frontend/public/data/optimizers.json");
});
