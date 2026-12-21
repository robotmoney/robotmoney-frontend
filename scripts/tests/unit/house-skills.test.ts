// Issue 1839 (D104): the house-judge-scoring skill, the onboarding skill and
// the API reference name the scores block's fields, the grace date and the
// weighted result, and every field they name exists in the contract or in the
// server's parser. Read from the shipped files, not restated.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONSENSUS_RULE_PLAIN, CONSENSUS_RULE_WEIGHTED } from "../../../contract/src/weighted-consensus.js";
import { JUDGE_SCORES_REQUIRED_FROM, MECHANICAL_FLAGS, SOUNDNESS_CAP, SOUNDNESS_FIGURE_NAMES } from "../../../backend/src/swarm/judge.ts";

const repoRoot = join(import.meta.dir, "../../..");
const read = (rel: string) => readFileSync(join(repoRoot, rel), "utf8");

const SCORING_SKILL = read("frontend/public/skills/house-judge-scoring/SKILL.md");
const ONBOARDING = read("frontend/public/skills/swarm-onboarding/SKILL.md");
const API_REFERENCE = read("frontend/public/views/docs/investment-swarm/api-reference.html");
const PARTICIPATION = read("frontend/public/views/docs/investment-swarm/participation.html");
const SWARM_DTS = read("contract/src/swarm.d.ts");
const JUDGE = read("backend/src/swarm/judge.ts");
const DOMAIN = read("backend/src/swarm/domain.ts");
const SCHEMA_11 = JSON.parse(read("contract/src/__fixtures__/consensus-receipt.schema-1.1.json"));

/** The field names of one interface in contract/src/swarm.d.ts. */
function interfaceFields(name: string): string[] {
  const at = SWARM_DTS.indexOf(`export interface ${name} {`);
  expect(at, `contract/src/swarm.d.ts declares ${name}`).toBeGreaterThan(-1);
  const body = SWARM_DTS.slice(at, SWARM_DTS.indexOf("\n}", at));
  return [...body.matchAll(/^\s+([a-zA-Z]+)\??:/gm)].map((m) => m[1]!);
}

const SCORE_FIELDS = ["member_id", "confidence", "deductions", "honesty", "soundness", "signals", "evidence", "figure"];

describe("the judge scoring docs agree with the contract (issue 1839)", () => {
  test("the scores block's fields are what the server's parser reads", () => {
    const parser = JUDGE.slice(JUDGE.indexOf("export function parseJudgeScores("), JUDGE.indexOf("\n}\n", JUDGE.indexOf("export function parseJudgeScores(")));
    for (const f of ["member_id", "confidence", "deductions", "honesty", "soundness", "signals", "evidence", "figure"]) {
      expect(parser, `parseJudgeScores reads ${f}`).toContain(f === "member_id" ? "e.member_id" : f);
    }
    // And the prompt template states the same shape.
    expect(JUDGE).toContain('"scores": [{ "member_id": string, "confidence": number, "deductions": { "honesty": number, "soundness": number }, "signals": [string], "evidence": string, "figure": string | null }]');
  });

  for (const [label, text] of [["house-judge-scoring", SCORING_SKILL], ["swarm-onboarding", ONBOARDING], ["participation.html", PARTICIPATION]] as const) {
    test(`${label} names every scores block field, the grace date and the weighted result`, () => {
      for (const f of SCORE_FIELDS) expect(text, `${label} names ${f}`).toContain(f);
      expect(text).toContain(JUDGE_SCORES_REQUIRED_FROM);
      expect(text).toContain("scores_missing");
      expect(text).toContain(CONSENSUS_RULE_WEIGHTED);
      expect(text).toContain("min(c, (c + r) / 2)");
    });
  }

  test("the API reference names the session read's scoring fields and the 1.1 receipt fields, each of which the contract declares", () => {
    const scoring = interfaceFields("SwarmSessionScoring");
    const judge = interfaceFields("SwarmSessionScoringJudge");
    const take = interfaceFields("SwarmSessionScoredTake");
    expect(interfaceFields("SwarmSession")).toContain("scoring");
    expect(API_REFERENCE).toContain("scoring");
    for (const f of [...scoring, ...judge, ...take]) expect(API_REFERENCE, `api-reference names ${f}`).toContain(f);
    expect(API_REFERENCE).toContain(CONSENSUS_RULE_WEIGHTED);
    expect(API_REFERENCE).toContain(CONSENSUS_RULE_PLAIN);
    // The receipt fields it names are the 1.1 schema's.
    for (const f of ["consensus_rule", "no_portfolio", "plain_mean", "scoring"]) {
      expect(Object.keys(SCHEMA_11.properties)).toContain(f);
      expect(API_REFERENCE).toContain(`<code>${f}</code>`);
    }
    for (const f of ["confidence_e8", "reputation_before_e8", "take_weight_e8"]) {
      expect(Object.keys(SCHEMA_11.definitions.scored_take.properties)).toContain(f);
      expect(API_REFERENCE).toContain(f);
    }
    expect(Object.keys(SCHEMA_11.definitions.scoring_judge.properties)).toContain("portfolio_bps");
    expect(API_REFERENCE).toContain("portfolio_bps");
  });

  test("the scoring skill names every refusal the parser raises for a scores block, the cap, every flag and every figure", () => {
    const codes = new Set([...JUDGE.matchAll(/new JudgeResponseError\(["`](scores?_[a-z_]+)/g)].map((m) => m[1]!));
    expect(codes.size).toBeGreaterThanOrEqual(9);
    for (const code of codes) expect(SCORING_SKILL, `the skill names ${code}`).toContain(code);
    expect(DOMAIN).toContain("judgement_refused:scores_missing");
    expect(SCORING_SKILL).toContain("scores_missing");
    expect(SCORING_SKILL).toContain(String(SOUNDNESS_CAP));
    for (const flag of MECHANICAL_FLAGS) expect(SCORING_SKILL).toContain(flag);
    for (const name of SOUNDNESS_FIGURE_NAMES) expect(SCORING_SKILL).toContain(name);
    expect(SCORING_SKILL).toContain("judgingInputs");
  });

  test("the scoring skill is published beside the others", () => {
    expect(SCORING_SKILL.startsWith("---\nname: house-judge-scoring\n")).toBe(true);
    expect(read("frontend/public/llms.txt")).toContain("https://robotmoney.network/skills/house-judge-scoring/SKILL.md");
    expect(ONBOARDING).toContain("house-judge-scoring");
  });
});
