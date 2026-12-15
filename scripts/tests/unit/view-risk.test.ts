// A set of weights' risk-on share and expected yearly swing (RM-225), and the
// sections of a signed view's body: the two shared libs every swarm page reads
// a view through.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { regimeShare, riskOnShare, viewRisk, yearlySwing } from "../../../frontend/public/assets/js/app/lib/view-risk.js";
import { headOf, quoteOf, sectionLines, viewSections } from "../../../frontend/public/assets/js/app/lib/view-sections.js";
import { yearlySwing as storedSwing } from "../../../packages/analyst-sdk/src/report/view-swing.ts";

const data = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "frontend", "public", "data", "optimizers.json"), "utf8"));
const MODEL = { assets: data.assets, cov: data.covariance_1y };
// A view the way the live API serves one: fractions, by bucket id.
const VIEW = [
  { bucket: "conservative_defi_yield", weight: 0.46 },
  { bucket: "protocol_tokens", weight: 0.06 },
  { bucket: "real_world_assets", weight: 0.24 },
  { bucket: "hard_assets", weight: 0.24 },
];

describe("a view's risk, from its own weights", () => {
  test("risk-on is every sleeve but the risk-off one, whatever shape the weights arrive in", () => {
    expect(riskOnShare(VIEW)).toBe(54);
    expect(riskOnShare({ conservative_defi_yield: 0.5, protocol_tokens: 0.07, real_world_assets: 0.29, hard_assets: 0.14 })).toBe(50);
    expect(riskOnShare(null)).toBeNull();
  });

  test("the regime sets 5%, 50% or 95%, as /optimizers states it", () => {
    expect(regimeShare("risk_off")).toBe(5);
    expect(regimeShare("neutral")).toBe(50);
    expect(regimeShare("risk-on")).toBe(95);
    expect(regimeShare("sideways")).toBeNull();
  });

  test("the yearly swing is sqrt(wᵀΣw) on the published covariance, the risk-off sleeve as cash", () => {
    expect(yearlySwing(VIEW, MODEL)).toBe(9.9);
    // The targets in force, 50 / 7 / 29 / 14.
    expect(yearlySwing({ conservative_defi_yield: 0.5, protocol_tokens: 0.07, real_world_assets: 0.29, hard_assets: 0.14 }, MODEL)).toBe(8.3);
    // All in crypto swings as crypto does: its own volatility.
    expect(yearlySwing({ protocol_tokens: 1 }, MODEL)).toBeCloseTo(data.volatility_1y.crypto * 100, 0);
    // All in the risk-off sleeve does not swing.
    expect(yearlySwing({ conservative_defi_yield: 1 }, MODEL)).toBe(0);
  });

  test("no swing without a model, or for a sleeve the covariance does not cover", () => {
    expect(yearlySwing(VIEW, null)).toBeNull();
    expect(yearlySwing({ conservative_defi_yield: 0.9, agent_tokens: 0.1 }, MODEL)).toBeNull();
    // The retired sleeve still counts as risk-on.
    expect(riskOnShare({ conservative_defi_yield: 0.9, agent_tokens: 0.1 })).toBe(10);
  });

  test("viewRisk sets the share against the regime's", () => {
    expect(viewRisk(VIEW, "risk_off", MODEL)).toEqual({ riskOn: 54, regimeSets: 5, gap: 49, swing: 9.9 });
    expect(viewRisk(VIEW, null, MODEL).gap).toBeNull();
  });
});

// Issue 1834: a published session stores the swing the SDK works out at
// publish time. It is the page's figure on the same weights and covariance,
// over the shared fixture the SDK's own test reads.
describe("the swing a published session stores is the page's yearlySwing", () => {
  const shared = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "packages", "analyst-sdk", "tests", "fixtures", "view-swing-cases.json"), "utf8")) as {
    model: { assets: string[]; cov: number[][] };
    cases: { name: string; weights: unknown; swing: number | null }[];
  };

  test("every shared case gives the same figure from both, risk-off counted as cash", () => {
    for (const c of shared.cases) {
      expect({ name: c.name, page: yearlySwing(c.weights, shared.model) }).toEqual({ name: c.name, page: c.swing });
      expect({ name: c.name, stored: storedSwing(c.weights as never, shared.model) }).toEqual({ name: c.name, stored: c.swing });
    }
    expect(shared.cases.some((c) => c.swing === null)).toBe(true);
  });

  test("on the published covariance, the stored figure is the page's for the views above", () => {
    for (const w of [VIEW, { conservative_defi_yield: 0.5, protocol_tokens: 0.07, real_world_assets: 0.29, hard_assets: 0.14 }, { protocol_tokens: 1 }, { conservative_defi_yield: 1 }, { conservative_defi_yield: 0.9, agent_tokens: 0.1 }]) {
      expect(storedSwing(w as never, MODEL)).toBe(yearlySwing(w, MODEL));
    }
  });
});

describe("a signed view's sections, in every format analysts file", () => {
  const HOUSE = "**REGIME**\n- Macro at the 3rd percentile.\n\n**ALLOCATION**\n- Hold the targets.\n\n**SUBJECT**\n- Woon is concentrated.";
  const PLAIN = "DISCLOSURE\nI hold WOON.\n\nSUBJECT\nWoon is a tokenized agent.\n\nALLOCATION\nHold. No trims.";
  const NONE = "The brief ties Woon's pay to peaq.\nA second line.\nA third.\nA fourth.";

  test("bold and plain headings both open a section; a token alone on a line does not", () => {
    expect(viewSections(HOUSE).map((s) => s.key)).toEqual(["REGIME", "ALLOCATION", "SUBJECT"]);
    expect(viewSections(PLAIN).map((s) => s.key)).toEqual(["DISCLOSURE", "SUBJECT", "ALLOCATION"]);
    expect(headOf("USDC")).toBeNull();
    expect(headOf("Subject: Woon Treasury.")).toBeNull();
    expect(sectionLines(PLAIN, "ALLOCATION")).toEqual(["Hold. No trims."]);
  });

  test("a quote is never empty: the section asked for, else Allocation, else the opening lines", () => {
    expect(quoteOf(HOUSE, ["SUBJECT"])).toEqual({ key: "SUBJECT", lines: ["- Woon is concentrated."] });
    expect(quoteOf("**ALLOCATION**\nHold every position.", ["SUBJECT"])).toEqual({ key: "ALLOCATION", lines: ["Hold every position."] });
    expect(quoteOf(NONE, ["SUBJECT"])).toEqual({ key: "", lines: ["The brief ties Woon's pay to peaq.", "A second line.", "A third."] });
  });

  test("a line that only cites a route or a timestamp is skipped, unless nothing else is left", () => {
    const cited = "**SUBJECT**\n- Live wallets as of 2026-11-30T12:20:40Z (/api/dashboards/wallets).\n- Woon is concentrated.";
    expect(quoteOf(cited, ["SUBJECT"]).lines).toEqual(["- Woon is concentrated."]);
    expect(quoteOf("**SUBJECT**\n- Read /api/dashboards/allocation.", ["SUBJECT"]).lines).toEqual(["- Read /api/dashboards/allocation."]);
  });
});
