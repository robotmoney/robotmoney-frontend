// CI guard (issue 1421): a named test suite that is absent, runs zero tests,
// runs fewer tests than it has behaviour cases, or skips one, is a red job,
// never a green one. Reads the JUnit report `bun test --reporter=junit` wrote.
//
//   bun scripts/checks/assert-junit-suites.ts <report.xml|dir> [<report.xml|dir> ...] <file>:<min> [<file>:<min> ...]
//
// Several reports, or a folder of them (every *.xml under it), are read as one
// run: a sharded job's fan-in passes every shard's report
// (docs/plans/ci-reduction-engineering.md, part 6). A file's counts add up
// across reports, so a suite split across two shards counts once, whole.
//
// <file> is the path as bun reports it (relative to the directory bun test ran
// in); <min> is the number of test cases the file must execute. For every named
// file the file-level <testsuite> must exist with tests >= min, skipped == 0
// and failures == 0, and the report as a whole must have run at least one test
// with nothing skipped in the named files. Dependency-free (node:fs only), so
// it runs in a job that installed nothing but bun.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface SuiteCounts {
  tests: number;
  failures: number;
  skipped: number;
}

/** File-level <testsuite> counts, keyed by file. Nested describe suites are ignored. */
export function fileSuites(xml: string): Map<string, SuiteCounts> {
  const out = new Map<string, SuiteCounts>();
  for (const m of xml.matchAll(/<testsuite\s([^>]*)>/g)) {
    const attrs = new Map([...m[1]!.matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1]!, a[2]!]));
    const file = attrs.get("file");
    if (!file || attrs.get("name") !== file) continue;
    out.set(file, {
      tests: Number(attrs.get("tests") ?? 0),
      failures: Number(attrs.get("failures") ?? 0) + Number(attrs.get("errors") ?? 0),
      skipped: Number(attrs.get("skipped") ?? 0),
    });
  }
  return out;
}

/** PURE. Several reports read as one run: each file's counts summed across them. */
export function mergedSuites(xmls: readonly string[]): Map<string, SuiteCounts> {
  const out = new Map<string, SuiteCounts>();
  for (const xml of xmls) {
    for (const [file, c] of fileSuites(xml)) {
      const prev = out.get(file) ?? { tests: 0, failures: 0, skipped: 0 };
      out.set(file, { tests: prev.tests + c.tests, failures: prev.failures + c.failures, skipped: prev.skipped + c.skipped });
    }
  }
  return out;
}

/** PURE. The tests a set of reports executed in all. */
export function totalTests(xmls: readonly string[]): number {
  return xmls.reduce((n, xml) => n + Number(/<testsuites\s[^>]*\btests="(\d+)"/.exec(xml)?.[1] ?? 0), 0);
}

export function junitViolations(report: string | readonly string[], expected: ReadonlyArray<{ file: string; min: number }>): string[] {
  const xmls = typeof report === "string" ? [report] : report;
  const problems: string[] = [];
  if (totalTests(xmls) === 0) problems.push(xmls.length > 1 ? `the ${xmls.length} reports record zero executed tests` : "the report records zero executed tests");
  const suites = mergedSuites(xmls);
  for (const { file, min } of expected) {
    const s = suites.get(file);
    if (!s) {
      problems.push(`${file}: absent from the run (renamed, excluded, or failed to load)`);
      continue;
    }
    if (s.tests === 0) problems.push(`${file}: ran zero tests`);
    else if (s.tests < min) problems.push(`${file}: ran ${s.tests} test(s), expected at least ${min}`);
    if (s.skipped > 0) problems.push(`${file}: skipped ${s.skipped} test(s); a behaviour case may not be skipped`);
    if (s.failures > 0) problems.push(`${file}: ${s.failures} failure(s)`);
  }
  return problems;
}

function parseExpected(args: string[]): { file: string; min: number }[] {
  return args.map((a) => {
    const i = a.lastIndexOf(":");
    const file = i > 0 ? a.slice(0, i) : a;
    const min = i > 0 ? Number(a.slice(i + 1)) : 1;
    if (!file || !Number.isInteger(min) || min < 1) throw new Error(`bad suite argument ${JSON.stringify(a)}: expected <file>:<min> with min >= 1`);
    return { file, min };
  });
}

/** Every *.xml under a folder, sorted; a file path as itself. */
function reportFiles(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? reportFiles(join(path, e.name)) : e.name.endsWith(".xml") ? [join(path, e.name)] : []))
    .sort();
}

const isReportArg = (a: string) => {
  if (a.endsWith(".xml")) return true;
  try { return statSync(a).isDirectory(); } catch { return false; }
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  const split = args.findIndex((a) => !isReportArg(a));
  const reports = split < 0 ? args : args.slice(0, split);
  const rest = split < 0 ? [] : args.slice(split);
  if (reports.length === 0 || rest.length === 0) {
    console.error("usage: bun scripts/checks/assert-junit-suites.ts <report.xml|dir> [...] <file>:<min> [...]");
    process.exit(2);
  }
  const xmls: string[] = [];
  for (const report of reports) {
    let files: string[];
    try {
      files = reportFiles(report);
    } catch {
      console.error(`::error::no JUnit report at ${report}: the test step did not produce one`);
      process.exit(1);
    }
    if (files.length === 0) {
      console.error(`::error::no JUnit report under ${report}: the test step did not produce one`);
      process.exit(1);
    }
    for (const f of files) xmls.push(readFileSync(f, "utf8"));
  }
  const problems = junitViolations(xmls, parseExpected(rest));
  for (const p of problems) console.error(`::error::${p}`);
  if (problems.length > 0) process.exit(1);
  console.log(`[assert-junit-suites] ${rest.length} named suite(s) ran with nonzero, unskipped case counts`);
}
