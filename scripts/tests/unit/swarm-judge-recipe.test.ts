// Issue 1660 (D86), then issue 1839 (derivation-v3): an external judge computes `inputsDigest` from the recipe
// in the swarm-onboarding skill. Under `derivation-v2` that recipe digests
// `regimeSummary.composite`, so the `jq` command it prints must give the
// digest the server computes, or every external judge is refused 409.
//
// The recipe is RUN, not grepped: the skill's bash block is executed over a
// judge input shaped as the API serves it, and compared with
// `inputsDigest(input, "derivation-v2")` from backend/src/swarm/judge.ts.
// jq and shasum are on the ubuntu-latest runner unit.yml uses; a missing one
// fails the test loudly.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inputsDigest, type JudgeInput } from "../../../backend/src/swarm/judge.ts";

const repoRoot = join(import.meta.dir, "../../..");
const read = (rel: string) => readFileSync(join(repoRoot, rel), "utf8");

const SKILL = read("frontend/public/skills/swarm-onboarding/SKILL.md");
const PARTICIPATION = read("frontend/public/views/docs/investment-swarm/participation.html");
const DECISIONS = read("docs/decisions.md");

// A judge input as served: the stored regime_summary whole (history and all),
// a brief object, member weights, and stance counts in jsonb's own key order.
const SERVED: JudgeInput = JSON.parse(JSON.stringify({
  sessionId: "1dacd25a-ed31-475a-a7a3-2ec686056290",
  date: "2026-11-16",
  subjectId: "treasury",
  subjectLabel: "Treasury",
  brief: { regime: { composite: 0.3767, regime: "risk_off" }, note: "a brief" },
  takes: [
    {
      member_id: "m_a", member_name: "Alpha", revision: 2, stance: "cautious", confidence: 0.7,
      body: "risk is rising; \"quotes\" and unicode é stay exact",
      weights: [{ bucket: "hard_assets", weight: 40 }, { bucket: "real_world_assets", weight: 60 }],
    },
    { member_id: "m_b", member_name: null, revision: 1, stance: "neutral", confidence: null, body: "hold", weights: null },
  ],
  minTakes: 3,
  byStance: { neutral: 1, cautious: 5 },
  meanConfidence: 0.6,
  regimeSummary: {
    composite: 0.3767,
    composite_percentile: null,
    regime: "risk_off",
    macro_percentile: 0.41,
    history: [{ date: "2026-11-15", composite: 0.39, composite_percentile: null, regime: "risk_off" }],
    method: "v4",
  },
}));

/** The bash block that follows "With the item's `input` saved to `./input.json`". */
function skillRecipe(): string {
  const at = SKILL.indexOf("With the item's `input` saved to `./input.json`");
  expect(at, "the skill no longer introduces the digest recipe").toBeGreaterThan(-1);
  const block = /```bash\n([\s\S]*?)```/.exec(SKILL.slice(at));
  expect(block, "no bash block follows the digest recipe").not.toBeNull();
  return block![1]!;
}

function runRecipe(input: unknown): string {
  // The recipe reads ./input.json; it is fed the same bytes on stdin instead,
  // so the jq program and the hash pipeline run exactly as printed.
  const recipe = skillRecipe();
  expect(recipe).toContain(" ./input.json");
  const proc = Bun.spawnSync(["bash", "-euo", "pipefail", "-c", recipe.replace(" ./input.json", "")], {
    stdin: new TextEncoder().encode(JSON.stringify(input)),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(proc.exitCode, `recipe failed: ${proc.stderr.toString()}`).toBe(0);
  return proc.stdout.toString().trim();
}

// Issue 1839 (D104): derivation-v3 adds the judging inputs, served as
// `input.judgingInputs` and digested as `judging_inputs`, in the served order.
const JUDGING_INPUTS = {
  hypothetical: true, since: "2018-06-01", asof: "2026-11-16",
  equal_weight: { drawdown: -0.4127, volatility: 0.2311, sharpe: 0.48, largest_risk_on_holding: { bucket: "hard_assets", share: 0.25 }, largest_risk_share: { bucket: "protocol_tokens", share: 0.6123 } },
  takes: [
    { member_id: "m_a", flags: ["over_limit", "fear_against_allocation"], figures: { drawdown: -0.3, volatility: 0.1, sharpe: -0.21, largest_risk_on_holding: { bucket: "real_world_assets", share: 0.6 }, largest_risk_share: null } },
    { member_id: "m_b", flags: [], figures: null },
  ],
};
const SERVED_V3: JudgeInput = JSON.parse(JSON.stringify({ ...SERVED, judgingInputs: JUDGING_INPUTS }));

describe("the judge digest recipe (derivation-v3)", () => {
  test("the skill's jq recipe gives the digest the server computes under derivation-v3, judging inputs included", () => {
    const digest = runRecipe(SERVED_V3);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).toBe(inputsDigest(SERVED_V3, "derivation-v3"));
    expect(digest).not.toBe(inputsDigest(SERVED_V3, "derivation-v2"));
    expect(digest).not.toBe(inputsDigest(SERVED_V3, "derivation-v1"));
  });

  test("it agrees when the session has no judging inputs, no brief and no regime summary", () => {
    expect(runRecipe(SERVED)).toBe(inputsDigest(SERVED, "derivation-v3"));
    const bare = { ...SERVED, brief: null, regimeSummary: null };
    expect(runRecipe(bare)).toBe(inputsDigest(bare, "derivation-v3"));
  });

  test("participation.html's sample digests the judging inputs after the takes", () => {
    expect(PARTICIPATION).toContain("judging_inputs: i.judgingInputs ?? null,");
    expect(SKILL).toContain("judging_inputs: .judgingInputs,");
  });

  test("the skill and participation.html name regimeSummary.composite, not its percentile", () => {
    expect(SKILL).toContain("`input.regimeSummary.composite`, or `null`");
    expect(SKILL).not.toContain("regimeSummary.composite_percentile");
    expect(PARTICIPATION).toContain("regimeComposite: i.regimeSummary?.composite ?? null");
    expect(PARTICIPATION).not.toContain("regimeSummary?.composite_percentile");
  });

  test("docs/decisions.md records derivation-v2 and regimeSummary.composite", () => {
    const heading = /^## D\d+ — Digest scheme `derivation-v2`[^\n]*$/m.exec(DECISIONS);
    expect(heading, "no decisions entry for derivation-v2").not.toBeNull();
    const entry = DECISIONS.slice(heading!.index, DECISIONS.indexOf("\n## ", heading!.index + 1) >>> 0);
    expect(entry).toContain("derivation-v2");
    expect(entry).toContain("regimeSummary.composite");
  });
});
