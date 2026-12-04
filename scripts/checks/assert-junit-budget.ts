// CI guard (docs/plans/ci-reduction-engineering.md, part 4): the unit tier stays
// fast. Reads the JUnit report `bun test --reporter=junit` wrote and fails when
// the whole run took longer than the total budget, or one file took longer than
// the per-file budget. It names every slow file, slowest first, so a slow test
// goes red the day it lands instead of lengthening every run after it.
//
//   bun scripts/checks/assert-junit-budget.ts <report.xml> [--total <s>] [--per-file <s>]
//
// A file's time is its file-level <testsuite> time, which includes its hooks.
// Dependency-free (node:fs only).
import { readFileSync } from "node:fs";

export interface Budget {
  /** Seconds the whole report may take. */
  readonly total: number;
  /** Seconds one file may take. */
  readonly perFile: number;
}

export const UNIT_BUDGET: Budget = Object.freeze({ total: 180, perFile: 20 });

const attrs = (s: string) => new Map([...s.matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1]!, a[2]!]));

/** PURE. Each file's seconds, from its file-level <testsuite>. */
export function fileTimes(xml: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of xml.matchAll(/<testsuite\s([^>]*)>/g)) {
    const a = attrs(m[1]!);
    const file = a.get("file");
    if (!file || a.get("name") !== file) continue;
    out.set(file, (out.get(file) ?? 0) + Number(a.get("time") ?? 0));
  }
  return out;
}

/** PURE. Every way the report breaks the budget; empty when it holds. */
export function budgetViolations(xml: string, budget: Budget = UNIT_BUDGET): string[] {
  const head = /<testsuites\s([^>]*)>/.exec(xml);
  if (!head) return ["the report has no <testsuites> element: no run was recorded"];
  const total = Number(attrs(head[1]!).get("time") ?? NaN);
  const out: string[] = [];
  if (!Number.isFinite(total)) out.push("the report records no total time");
  else if (total > budget.total) out.push(`the run took ${total.toFixed(1)} s, over the ${budget.total} s budget`);
  const slow = [...fileTimes(xml)].filter(([, t]) => t > budget.perFile).sort((a, b) => b[1] - a[1]);
  for (const [file, t] of slow) out.push(`${file}: took ${t.toFixed(1)} s, over the ${budget.perFile} s per-file budget`);
  return out;
}

function flag(args: string[], name: string, fallback: number): number {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const v = Number(args[i + 1]);
  if (!Number.isFinite(v) || v <= 0) throw new Error(`${name} needs a positive number of seconds`);
  return v;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const report = args[0];
  if (!report || report.startsWith("--")) {
    console.error("usage: bun scripts/checks/assert-junit-budget.ts <report.xml> [--total <s>] [--per-file <s>]");
    process.exit(2);
  }
  const budget = { total: flag(args, "--total", UNIT_BUDGET.total), perFile: flag(args, "--per-file", UNIT_BUDGET.perFile) };
  let xml: string;
  try {
    xml = readFileSync(report, "utf8");
  } catch {
    console.error(`::error::no JUnit report at ${report}: the test step did not produce one`);
    process.exit(1);
  }
  const problems = budgetViolations(xml, budget);
  for (const p of problems) console.error(`::error::${p}`);
  if (problems.length > 0) process.exit(1);
  const slowest = [...fileTimes(xml)].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([f, t]) => `${f} ${t.toFixed(1)} s`).join(", ");
  console.log(`[assert-junit-budget] within ${budget.total} s total and ${budget.perFile} s per file; slowest: ${slowest}`);
}
