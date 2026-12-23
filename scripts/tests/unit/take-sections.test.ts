// Issue 1974: a house take's ten sections (scripts/agent/participant/take-sections.ts).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TAKE_BODY_MAX_CHARS } from "@robotmoney/contract";
import { bodyProblems, joinSections, readSection, SECTION_FILE_MAX_BYTES, SECTION_SEPARATOR, sectionOf, TAKE_SECTIONS } from "../../agent/participant/take-sections.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const workspace = () => {
  const d = mkdtempSync(join(tmpdir(), "sections-"));
  dirs.push(d);
  mkdirSync(join(d, "sections"));
  return d;
};
const limit = TAKE_SECTIONS.find((s) => s.heading === "## Limit")!;
const full = (over = 0) => TAKE_SECTIONS.map((s) => `${s.heading}\n`.padEnd(s.max + over, "x"));

describe("the budgets", () => {
  test("ten full sections and their separators stay under the API's limit, and each target is about 15% under its budget", () => {
    const sum = TAKE_SECTIONS.reduce((a, s) => a + s.max, 0);
    expect(sum).toBe(9_650);
    expect(joinSections(full()).length).toBe(sum + 9 * SECTION_SEPARATOR.length);
    expect(joinSections(full()).length).toBeLessThan(TAKE_BODY_MAX_CHARS);
    expect(bodyProblems(joinSections(full()))).toEqual([]);
    for (const s of TAKE_SECTIONS) expect(s.target / s.max).toBeWithin(0.83, 0.87);
  });

  test("the recheck section holds the sentence the skill asks for", () => {
    const text = "The run behind the served regime is not in the published archive yet, so I did not replay it.";
    expect(sectionOf(TAKE_SECTIONS[2]!, text)).toEqual({ text: `## Regime recheck\n${text}` });
  });

  test("one character over a budget is named, in a file and in the joined text", () => {
    expect(bodyProblems(joinSections(full(1)))).toHaveLength(10);
    expect(sectionOf(limit, "x".repeat(limit.max))).toEqual({ problem: `is ${limit.max + 9} characters; its limit is 250, heading included` });
  });
});

describe("a section file", () => {
  const read = (make: (path: string, ws: string) => void) => {
    const ws = workspace();
    make(join(ws, "sections", limit.file), ws);
    return readSection(ws, limit);
  };
  test("is taken with or without its own heading, trimmed and otherwise unchanged", () => {
    for (const raw of ["10 pp.\n\n  An indent.", "## Limit\n10 pp.\n\n  An indent.\n", "\n ## Limit \n\n10 pp.\n\n  An indent."]) {
      expect(read((p) => writeFileSync(p, raw))).toEqual({ text: "## Limit\n10 pp.\n\n  An indent." });
    }
  });
  for (const [label, make, problem] of [
    ["missing", () => {}, "is missing"],
    ["empty", (p) => writeFileSync(p, " \n"), "is empty"],
    ["only its heading", (p) => writeFileSync(p, "## Limit\n"), "is empty"],
    ["a link, whatever it points at", (p, ws) => { writeFileSync(join(ws, "real"), "10 pp."); symlinkSync(join(ws, "real"), p); }, "cannot be read as a plain file"],
    ["a directory", (p) => mkdirSync(p), "cannot be read as a plain file"],
    ["a pipe, without waiting on it", (p) => void Bun.spawnSync(["mkfifo", p]), "cannot be read as a plain file"],
    ["huge", (p) => writeFileSync(p, "x".repeat(SECTION_FILE_MAX_BYTES + 1)), "is 32769 bytes, far over its limit of 250 characters"],
    ["another section's heading inside", (p) => writeFileSync(p, "10 pp.\n## Challenge\nx"), "holds the heading of another section"],
    ["the directory is a link", (_p, ws) => { rmSync(join(ws, "sections"), { recursive: true }); mkdirSync(join(ws, "other")); writeFileSync(join(ws, "other", limit.file), "10 pp."); symlinkSync(join(ws, "other"), join(ws, "sections")); }, "is missing: ./sections is not a directory"],
  ] as [string, (path: string, ws: string) => void, string][]) {
    test(`${label}: ${problem}`, () => {
      expect(read(make)).toEqual({ problem });
    });
  }
});
