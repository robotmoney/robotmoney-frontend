// Issue 1839 (D104): the house-judge-scoring skill, the onboarding skill and
// the API reference name the scores block's fields, the grace date and the
// weighted result, and every field they name exists in the contract or in the
// server's parser. Read from the shipped files, not restated.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONSENSUS_RULE_PLAIN, CONSENSUS_RULE_WEIGHTED } from "../../../contract/src/weighted-consensus.js";
import { ROUTES } from "../../../contract/src/routes.js";
import { HARNESS_SKILLS, harnessTakePrompt } from "../../agent/participant/agent-harness.ts";
import { loadPersona } from "../../agent/participant/personas.ts";
import { RECHECK_UNAVAILABLE } from "../../agent/participant/take-runner.ts";
import { SDK_SOURCE_HOSTS } from "../../agent/participant/egress-proxy.ts";
import { DEFAULT_PUBLIC_ORIGINS } from "../../agent/participant/final-gate.ts";
import { TAKE_SECTIONS } from "../../agent/participant/take-sections.ts";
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

// Issue 1914: the three analyst skills. Every command, flag and route they name exists.
describe("the house analyst skills name only what exists (issue 1914)", () => {
  const NAMES = ["analyst-sdk", "regime-recheck", "house-analyst-session"] as const;
  const SKILLS = Object.fromEntries(NAMES.map((n) => [n, read(`frontend/public/skills/${n}/SKILL.md`)])) as Record<(typeof NAMES)[number], string>;
  const SDK_PKG = JSON.parse(read("packages/analyst-sdk/package.json")) as { scripts: Record<string, string> };
  const BIN = (name: string) => read(`packages/analyst-sdk/bin/${name}.ts`);
  const flat = (o: unknown, out: string[] = []): string[] => {
    if (typeof o === "string") out.push(o);
    else if (o && typeof o === "object") for (const v of Object.values(o)) flat(v, out);
    return out;
  };
  // A route with `:param` segments matches any one segment there.
  const ROUTE_PATTERNS = flat(ROUTES).filter((r) => r.startsWith("/")).map((r) => new RegExp(`^${r.split("/").map((seg) => (seg.startsWith(":") ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/")}/?$`));

  for (const name of NAMES) {
    test(`${name} is a published skill with its front matter, named in llms.txt`, () => {
      expect(SKILLS[name].startsWith(`---\nname: ${name}\n`)).toBe(true);
      expect(read("frontend/public/llms.txt")).toContain(`https://robotmoney.network/skills/${name}/SKILL.md`);
      expect(SKILLS[name]).toContain(`source: https://robotmoney.network/skills/${name}/SKILL.md`);
    });

    test(`${name}: every \`bun run <command>\` it names is a script of the SDK`, () => {
      const named = [...SKILLS[name].matchAll(/bun run ([a-z:-]+)/g)].map((m) => m[1]!);
      for (const cmd of named) expect(SDK_PKG.scripts, `${name} names bun run ${cmd}`).toHaveProperty(cmd);
    });

    test(`${name}: every route it names is a route of the contract`, () => {
      const named = [...SKILLS[name].matchAll(/`?(\/api\/[A-Za-z0-9_\-/<>:.*]+)/g)].map((m) => m[1]!.replace(/<[^>]+>/g, "x").replace(/\*$/, "").replace(/\/$/, ""));
      expect(named.length).toBeGreaterThan(0);
      for (const route of named) {
        const ok = ROUTE_PATTERNS.some((re) => re.test(route)) || flat(ROUTES).some((r) => r.startsWith(`${route}/`));
        expect(ok, `${name} names ${route}`).toBe(true);
      }
    });
  }

  test("every --flag the skills name for weighting and replay is one the command reads", () => {
    const weighting = BIN("weighting");
    const replay = BIN("replay");
    for (const flag of ["--optimizer", "--risk-on-share", "--optimizers", "--param", "--sleeves", "--json"]) {
      expect(weighting, `weighting reads ${flag}`).toContain(flag);
      expect(SKILLS["analyst-sdk"]).toContain(flag);
    }
    for (const flag of ["--archive", "--recheck", "--regime-day", "--run-id", "--run"]) {
      expect(replay, `replay reads ${flag}`).toContain(flag);
      expect(SKILLS["regime-recheck"]).toContain(flag);
    }
    // Every option on a `bun run weighting ...` or `bun run replay ...` line is one of its.
    for (const [cmd, src] of [["weighting", weighting], ["replay", replay]] as const) {
      for (const text of Object.values(SKILLS)) {
        for (const line of text.split("\n").filter((l) => l.includes(`bun run ${cmd} `))) {
          for (const f of line.match(/--[a-z][a-z-]*/g) ?? []) expect(src, `${cmd} reads ${f}`).toContain(f);
        }
      }
    }
  });

  test("regime-recheck has no web search step and names the three results", () => {
    const text = SKILLS["regime-recheck"];
    expect(text).not.toMatch(/web search|search the web|search engine|WebSearch/i);
    expect(text).not.toMatch(/Research the moves/);
    for (const r of ["agree", "differ", "not_rechecked"]) expect(text).toContain(r);
  });

  test("the session skill's table is the sections' own: file, heading, target and limit, in order (issue 1974)", () => {
    const n = (v: number) => v.toLocaleString("en-US");
    const rows = SKILLS["house-analyst-session"].split("\n").filter((l) => l.startsWith("| `") && l.includes(".txt"));
    expect(rows).toEqual(TAKE_SECTIONS.map((s) => `| \`${s.file}\` | \`${s.heading}\` | ${n(s.target)} | ${n(s.max)} |`));
    // The harness's own prompt names the same files and limits, and no other form of them.
    const prompt = harnessTakePrompt(loadPersona("athena"), { memberId: "m", sessionId: "s", subjectId: "x", date: "2026-12-23" });
    for (const s of TAKE_SECTIONS) expect(prompt).toContain(`${s.file} ${s.max}`);
    for (const text of [prompt, SKILLS["house-analyst-session"]]) expect(text.replace(/\s+/g, " ")).toMatch(/two sections in one response/);
  });

  test("the session skill teaches the eleven steps' headings and the thirteen gate checks", () => {
    const text = SKILLS["house-analyst-session"];
    for (const h of ["## Inputs", "## Research", "## Regime recheck", "## Reasoning", "## Settings update", "## Optimizer choice", "## Reference", "## Veering", "## Limit", "## Challenge"]) expect(text).toContain(h);
    for (const f of ["riskBudget", "ruleFollowing", "classMultipliers", "settingsChanges", "recheck", "optimizerParams", "limitPp", "reasoningWeights"]) expect(text).toContain(f);
    expect(text).toContain("ONE retry");
    expect(text).toMatch(/seat\s+is absent/);
  });

  for (const name of NAMES) {
    test(`${name} states which citation passes: each source's host root, and the API's exact path and query (issue 1959)`, () => {
      const text = SKILLS[name].replace(/\s+/g, " ");
      for (const host of SDK_SOURCE_HOSTS) {
        expect(text, `${name} states the root form for ${host}`).toContain(`\`https://${host}/\``);
        // No other form for that host is stated.
        expect(text.split(`https://${host}`).length).toBe(text.split(`\`https://${host}/\``).length);
      }
      expect(text).toMatch(/exactly `https:\/\/query2/);
      expect(text).toContain("the series and its dates");
      for (const origin of DEFAULT_PUBLIC_ORIGINS) expect(text).toContain(`\`${origin}\` plus the exact path and query you requested from \`$RM_API_URL\``);
      // A house analyst has no copy, so its session skill never names one (issue 1974).
      if (name === "house-analyst-session") expect(text).not.toContain("RM_ARCHIVE_PATH");
      else expect(text).toMatch(/`\$RM_ARCHIVE_PATH`,?( is| which is)? not a fetch/);
    });
  }

  test("the judge skill: a host-root citation is no fault by itself, and a judge seat has no archive copy (issue 1959)", () => {
    const text = SCORING_SKILL.replace(/\s+/g, " ");
    for (const host of SDK_SOURCE_HOSTS) expect(text).toContain(`\`https://${host}/\``);
    expect(text).toContain("A host-root citation of these two sources is not a fault by itself");
    expect(text).toContain("A judge seat has no archive copy");
    expect(text).toContain("cannot replay a regime recheck.");
    for (const m of SCORING_SKILL.matchAll(/bun run ([a-z:-]+)/g)) expect(SDK_PKG.scripts).toHaveProperty(m[1]!);
    expect(HARNESS_SKILLS.judge).toEqual(["swarm-onboarding", "house-judge-scoring", "analyst-sdk"]);
  });

  test("an analyst seat is given the SDK and session skills, and nothing tells it to recheck the regime (issue 1974)", () => {
    expect(HARNESS_SKILLS.analyst).toEqual(["swarm-onboarding", "robotmoney-regime-read", "analyst-sdk", "house-analyst-session"]);
    const session = SKILLS["house-analyst-session"];
    expect(session).toContain("Do not run one.");
    expect(session).toContain(`"recheck": { "result": "not_rechecked", "reason": "${RECHECK_UNAVAILABLE}" }`);
    expect(session).not.toMatch(/bun run replay|"agree"|`agree`|`differ`/);
    const prompt = harnessTakePrompt(loadPersona("evenfold"), { memberId: "m", sessionId: "s", subjectId: "x", date: "2026-12-22" });
    expect(prompt).toContain("do not try to recheck or replay the regime");
    expect(prompt).not.toContain("RM_ARCHIVE_PATH");
    expect(SKILLS["regime-recheck"].replace(/\s+/g, " ")).toContain("no house analyst runs it in its session");
  });

  test("the onboarding skill and the API reference name the profile and its refusals", () => {
    for (const text of [ONBOARDING, API_REFERENCE]) {
      for (const t of ["profile", "2.2", "profile_needs_view_fields", "profile_invalid", "classMultipliers", "settingsChanges", "not_rechecked"]) expect(text).toContain(t);
    }
  });
});
