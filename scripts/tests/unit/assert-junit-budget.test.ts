// The unit tier's time budget (docs/plans/ci-reduction-engineering.md, part 4):
// scripts/checks/assert-junit-budget.ts passes a report under budget, and names
// a slow file and a slow total. unit.yml runs it on its own JUnit report.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { budgetViolations, fileTimes, UNIT_BUDGET } from "../../checks/assert-junit-budget.ts";

const suite = (file: string, time: number) =>
  `  <testsuite name="${file}" file="${file}" tests="2" failures="0" skipped="0" time="${time}">\n` +
  `    <testsuite name="inner" file="${file}" line="3" tests="1" time="${time / 2}"><testcase name="x" time="${time / 2}" file="${file}" /></testsuite>\n` +
  `  </testsuite>\n`;
const report = (total: number, files: Array<[string, number]>) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test" tests="9" failures="0" skipped="0" time="${total}">\n${files.map(([f, t]) => suite(f, t)).join("")}</testsuites>\n`;

describe("the unit tier's JUnit budget", () => {
  test("a report under budget passes, and each file's time is its file-level suite", () => {
    const xml = report(120.5, [["tests/a.test.ts", 19.9], ["tests/b.test.ts", 3]]);
    expect(budgetViolations(xml)).toEqual([]);
    expect(Object.fromEntries(fileTimes(xml))).toEqual({ "tests/a.test.ts": 19.9, "tests/b.test.ts": 3 });
  });

  test("red control: a slow file is named, slowest first", () => {
    const xml = report(100, [["tests/a.test.ts", 25], ["tests/b.test.ts", 3], ["tests/c.test.ts", 60]]);
    expect(budgetViolations(xml)).toEqual([
      "tests/c.test.ts: took 60.0 s, over the 20 s per-file budget",
      "tests/a.test.ts: took 25.0 s, over the 20 s per-file budget",
    ]);
  });

  test("red control: a slow total is named", () => {
    const xml = report(181, [["tests/a.test.ts", 5]]);
    expect(budgetViolations(xml)).toEqual(["the run took 181.0 s, over the 180 s budget"]);
  });

  test("red control: a report with no run recorded is named, never green", () => {
    expect(budgetViolations("")).toEqual(["the report has no <testsuites> element: no run was recorded"]);
  });

  test("the budget is 180 s total and 20 s per file, and unit.yml runs the guard on its JUnit report", () => {
    expect(UNIT_BUDGET).toEqual({ total: 180, perFile: 20 });
    const unit = readFileSync(join(import.meta.dir, "../../../.github/workflows/unit.yml"), "utf8");
    expect(unit).toContain("bun scripts/checks/assert-junit-budget.ts /tmp/test-unit.junit.xml --total 180 --per-file 20");
  });
});
