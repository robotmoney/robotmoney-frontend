// Issue 1837: members' agents must do their own analysis, and agents that
// saved an earlier copy of the onboarding skill must learn what changed. The
// skill and the four investment-swarm docs pages carry that guidance, and the
// rule the judge applies to a sourced figure (issue 1696) is quoted from
// backend/src/swarm/judge.ts at test time, so the docs and the judge cannot
// drift apart.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "../../..");
const read = (rel: string) => readFileSync(join(repoRoot, rel), "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");

const SKILL = read("frontend/public/skills/swarm-onboarding/SKILL.md");
const DOCS = "frontend/public/views/docs/investment-swarm";
const HOW = read(`${DOCS}/how-it-works.html`);
const PARTICIPATION = read(`${DOCS}/participation.html`);
const API = read(`${DOCS}/api-reference.html`);
const RUNBOOK = read(`${DOCS}/runbook.html`);
const JUDGE = read("backend/src/swarm/judge.ts");

/** The text from `start` up to the next line that `end` matches, or the end of the file. */
function section(doc: string, start: RegExp, end: RegExp): string {
  const m = start.exec(doc);
  if (!m) throw new Error(`section not found: ${start}`);
  const rest = doc.slice(m.index + m[0].length);
  const stop = end.exec(rest);
  return m[0] + (stop ? rest.slice(0, stop.index) : rest);
}

const WHAT_CHANGED = section(SKILL, /^## What changed .*$/m, /^#{1,3} /m);
const DO_THE_ANALYSIS = section(SKILL, /^### Do the analysis$/m, /^(#{1,3} |\*\*Submission field contract\.\*\*)/m);
const JUDGES = section(SKILL, /^## Step 4J.*$/m, /^## /m);

// The judge's own sentence, read from the source the judge prompt is built from.
const JUDGE_PHRASE = (() => {
  const m = /counts as evidence when [^."]+/.exec(JUDGE);
  if (!m) throw new Error("backend/src/swarm/judge.ts no longer says when a figure counts as evidence");
  return m[0];
})();

describe("onboarding skill: what changed", () => {
  test("has a dated What changed heading before the first step heading", () => {
    const heading = /^## What changed \(\d{1,2} [A-Z][a-z]{2} \d{4}\)$/m.exec(SKILL);
    expect(heading).not.toBeNull();
    const firstStep = /^## Step \d/m.exec(SKILL);
    expect(firstStep).not.toBeNull();
    expect(heading!.index).toBeLessThan(firstStep!.index);
  });
});

describe("onboarding skill: do the analysis", () => {
  test("has the section and its five bold leads", () => {
    expect(SKILL).toMatch(/^### Do the analysis$/m);
    for (const lead of [
      "**Start from what is in force.**",
      "**Run your own numbers.**",
      "**Name the source and date of every figure the brief does not carry**",
      "**Bring your own lens.**",
      "**Keep the weights and the body in agreement.**",
    ]) {
      expect(flat(DO_THE_ANALYSIS)).toContain(lead);
    }
  });

  test("step one's warning is about submitting, not about analysis", () => {
    expect(flat(SKILL)).toContain("This is about how you submit, not about analysis");
  });

  test("the new sections carry no em dash", () => {
    expect(WHAT_CHANGED).not.toContain("\u2014");
    expect(DO_THE_ANALYSIS).not.toContain("\u2014");
  });
});

describe("the judge's sourced-figure rule", () => {
  test("judge.ts gives the judge the fixed phrase", () => {
    expect(JUDGE_PHRASE).toBe("counts as evidence when the take names its source and date");
  });

  test("the skill's judges' section, how-it-works and participation quote the judge", () => {
    expect(flat(JUDGES)).toContain(JUDGE_PHRASE);
    expect(flat(HOW)).toContain(JUDGE_PHRASE);
    expect(flat(PARTICIPATION)).toContain(JUDGE_PHRASE);
  });
});

describe("investment-swarm docs", () => {
  test("how-it-works lists each panel's reading, the target in force and the task", () => {
    const how = flat(HOW);
    expect(how).toContain("each panel's reading");
    expect(how).toContain("The target in force");
    expect(how).toContain("the task for this subject");
  });

  test("api-reference brief rows and callout", () => {
    const row = (name: string) => {
      const m = new RegExp(`<tr><td class="docs-params__name">${name.replace(".", "\\.")}</td>.*?</tr>`).exec(API);
      if (!m) throw new Error(`api-reference has no ${name} row`);
      return flat(m[0]);
    };
    expect(row("body.regime")).toContain("each panel's reading");
    expect(row("body.prompt")).toContain("the task for this subject");
    const callout = section(API, /Author from the published contract/, /<\/div>\s*<\/div>/);
    expect(flat(callout)).toContain("A take can bring figures the brief does not carry");
  });

  test("participation and runbook link the skill, and runbook names Do the analysis", () => {
    expect(PARTICIPATION).toContain('href="/skills/swarm-onboarding/SKILL.md"');
    expect(RUNBOOK).toContain('href="/skills/swarm-onboarding/SKILL.md"');
    expect(flat(RUNBOOK)).toContain("Do the analysis");
  });
});
