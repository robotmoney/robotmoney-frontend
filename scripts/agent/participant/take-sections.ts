// A house take's text, written in sections (issue 1974; owner, 2026-12-23: "I
// think the problem shouldn't be solved by increasing the limit, but by chunking
// the inference requests"). The budgets are measured from four real takes and
// are drafted by the agent, proposed.
//
// The agent writes one file per section. The harness reads them, checks each
// budget and joins them, and the runner's final gate checks the joined text
// again. Nothing here cuts a text: a section over its budget is a problem to
// report, never one to repair.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The directory, inside the workspace, the section files are in. */
export const SECTIONS_DIR = "sections";

/** One section: its file, its heading, the characters it may take (heading included) and what the skill aims at. */
export interface TakeSection { file: string; heading: string; max: number; target: number }

/** The ten sections in the order the text carries them. The skill's table states the same numbers (house-skills.test.ts). */
export const TAKE_SECTIONS: readonly TakeSection[] = Object.freeze([
  { file: "01-inputs.txt", heading: "## Inputs", max: 1_400, target: 1_190 },
  { file: "02-research.txt", heading: "## Research", max: 2_400, target: 2_040 },
  { file: "03-regime-recheck.txt", heading: "## Regime recheck", max: 200, target: 170 },
  { file: "04-reasoning.txt", heading: "## Reasoning", max: 2_200, target: 1_870 },
  { file: "05-settings-update.txt", heading: "## Settings update", max: 650, target: 550 },
  { file: "06-optimizer-choice.txt", heading: "## Optimizer choice", max: 800, target: 680 },
  { file: "07-reference.txt", heading: "## Reference", max: 500, target: 420 },
  { file: "08-veering.txt", heading: "## Veering", max: 600, target: 510 },
  { file: "09-limit.txt", heading: "## Limit", max: 250, target: 210 },
  { file: "10-challenge.txt", heading: "## Challenge", max: 650, target: 550 },
]);

/** What stands between two sections in the joined text. */
export const SECTION_SEPARATOR = "\n\n";
/** A section file over this many bytes is not read at all. */
export const SECTION_FILE_MAX_BYTES = 32 * 1024;

/** The draft field the harness states its section problems in, for the gate to refuse. It is never signed. */
export const SECTION_PROBLEMS_FIELD = "sectionProblems";

const HEADINGS: ReadonlySet<string> = new Set(TAKE_SECTIONS.map((s) => s.heading));

export type SectionRead = { text: string } | { problem: string };

/** PURE. A section's text under its heading, or why it does not pass. The heading may be in the file or left out. */
export function sectionOf(section: TakeSection, raw: string): SectionRead {
  const lines = raw.trim().split("\n");
  if (lines[0]!.trim() === section.heading) lines.shift();
  const content = lines.join("\n").trim();
  if (content === "") return { problem: "is empty" };
  if (content.split("\n").some((l) => HEADINGS.has(l.trim()))) return { problem: "holds the heading of another section" };
  const text = `${section.heading}\n${content}`;
  if (text.length > section.max) return { problem: `is ${text.length} characters; its limit is ${section.max}, heading included` };
  return { text };
}

/** Read one section file. Only a regular file of a bounded size, never through a link, and never waiting on a pipe. */
export function readSection(workspace: string, section: TakeSection): SectionRead {
  let fd: number;
  try {
    if (!lstatSync(join(workspace, SECTIONS_DIR)).isDirectory()) return { problem: `is missing: ./${SECTIONS_DIR} is not a directory` };
    fd = openSync(join(workspace, SECTIONS_DIR, section.file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    return { problem: (err as NodeJS.ErrnoException).code === "ENOENT" ? "is missing" : "cannot be read as a plain file" };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { problem: "cannot be read as a plain file" };
    if (st.size > SECTION_FILE_MAX_BYTES) return { problem: `is ${st.size} bytes, far over its limit of ${section.max} characters` };
    return sectionOf(section, readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

/** PURE. The text of a take from its ten sections, in the fixed order. */
export function joinSections(texts: readonly string[]): string {
  return texts.join(SECTION_SEPARATOR);
}

/** PURE. Why a joined text is not the ten sections in order, each within its budget. Empty when it is. */
export function bodyProblems(body: string): string[] {
  const lines = body.trim().split("\n");
  const at = lines.flatMap((l, i) => (HEADINGS.has(l.trim()) ? [i] : []));
  const found = at.map((i) => lines[i]!.trim());
  if (at[0] !== 0 || found.join("\n") !== TAKE_SECTIONS.map((s) => s.heading).join("\n")) {
    return [`the text must be the ten sections, once each and in order (${TAKE_SECTIONS.map((s) => s.heading).join(", ")}); it has ${found.join(", ") || "none of them"}`];
  }
  return TAKE_SECTIONS.flatMap((s, i) => {
    const read = sectionOf(s, lines.slice(at[i], at[i + 1]).join("\n"));
    return "problem" in read ? [`${s.heading} ${read.problem}`] : [];
  });
}
