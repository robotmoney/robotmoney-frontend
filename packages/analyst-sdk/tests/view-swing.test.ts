// Issue 1834: the expected yearly swing a published session stores, sqrt(wᵀΣw)
// over crypto, US equities and gold with the risk-off sleeve as cash. The
// cases and their figures are the shared fixture tests/fixtures/view-swing-cases.json,
// whose figures the session page's yearlySwing (view-risk.js) gives; the root
// unit test scripts/tests/unit/view-risk.test.ts holds both to it.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RISK_OFF_SLEEVE, SLEEVE_ASSET, yearlySwing, type SleeveWeightsInput } from "../src/report/view-swing.ts";

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "view-swing-cases.json"), "utf8")) as {
  model: { asof: string; assets: string[]; cov: number[][] };
  cases: { name: string; weights: SleeveWeightsInput; swing: number | null }[];
};

describe("yearlySwing (issue 1834)", () => {
  for (const c of fixture.cases) {
    test(`${c.name}: ${c.swing}`, () => {
      expect(yearlySwing(c.weights, fixture.model)).toBe(c.swing);
    });
  }

  test("the risk-off sleeve is cash and each risk-on sleeve has one asset", () => {
    expect(RISK_OFF_SLEEVE).toBe("conservative_defi_yield");
    expect(SLEEVE_ASSET).toEqual({ protocol_tokens: "crypto", real_world_assets: "us_equities", hard_assets: "gold" });
  });

  test("no figure without a covariance, or for a view with no weights or an uncovered sleeve", () => {
    const view = fixture.cases[0]!.weights;
    expect(yearlySwing(view, null)).toBeNull();
    expect(yearlySwing(view, { assets: [], cov: [] })).toBeNull();
    expect(yearlySwing(null, fixture.model)).toBeNull();
    expect(yearlySwing({ conservative_defi_yield: 0.5, agent_tokens: 0.5 }, fixture.model)).toBeNull();
    // A covariance without gold has no figure for a view holding hard assets.
    expect(yearlySwing({ hard_assets: 1 }, { assets: ["crypto", "us_equities"], cov: [[1, 0], [0, 1]] })).toBeNull();
  });

  test("the scale of the weights does not matter: fractions and percents give one figure", () => {
    const fractions = { conservative_defi_yield: 0.5, protocol_tokens: 0.07, real_world_assets: 0.29, hard_assets: 0.14 };
    const percents = Object.fromEntries(Object.entries(fractions).map(([k, v]) => [k, v * 100]));
    expect(yearlySwing(percents, fixture.model)).toBe(yearlySwing(fractions, fixture.model));
  });
});
