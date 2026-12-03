// Q44-analyst-sdk-options/C32-analyst-sdk-options (PR 1780, issue 1766, D98; PR 1782, D99; PR 1796, issue 1795;
// tracking issue 1785): the release commit's Analyst SDK exports the options and building blocks a multi-portfolio
// regime backtest needs, and a call that names no regime version computes v5, the served methodology. Read-only: it
// imports packages/analyst-sdk/src/index.ts from the release checkout the step runs in (the SDK has no runtime
// dependency) and reads that checkout's HEAD.
//
// WHAT IT REQUIRES:
//   - when the step passes --commit, the checkout's HEAD is that release commit;
//   - the SDK exports OPTIMIZERS_PRESET and the building blocks of PR 1780 (equity curves, weighting rules, curve
//     checks, latestStoredSeries, dailyCashRate, sampleEquityCurve) and the portfolio backtests of PR 1782
//     (portfolioBacktestsArtifact, shapeOptimizers, OPTIMIZER_BENCHMARKS, REGIME_PORTFOLIO_BACKTESTS);
//   - WEIGHTING_RULE_KEYS are the six optimizers in the /optimizers order, and REGIME_PORTFOLIO_BACKTESTS.v5 is the
//     OPTIMIZERS_PRESET while v3 and v4 declare none;
//   - CURRENT_REGIME_VERSION is v5, DEFAULT_COMPUTE_VERSION is no longer exported (PR 1796), and regimeRulesOf() with
//     no version returns REGIME_RULES.v5.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { VersionCheck } from "../../version-check.ts";

export const FUNCTIONS = [
  "evaluateEquityCurve", "monthsBefore", "trailingKey", "labelStrategyCurves",
  "assetClassReturns", "weightingRuleSchedule", "labelScaledTargets", "classWeightsInForce", "yearlyCashRateBefore", "computePortfolioWeighting",
  "equityCurveViolations", "crossCurveViolations", "weightingRuleViolations",
  "latestStoredSeries", "dailyCashRate", "sampleEquityCurve",
  "portfolioBacktestsArtifact", "shapeOptimizers", "regimeRulesOf",
] as const;
export const VALUES = ["OPTIMIZERS_PRESET", "WEIGHTING_RULE_KEYS", "OPTIMIZER_BENCHMARKS", "REGIME_PORTFOLIO_BACKTESTS", "REGIME_RULES", "CURRENT_REGIME_VERSION"] as const;
export const ENGINES = ["naive", "inverse_vol", "equal_risk", "risk_budget", "min_variance", "markowitz"] as const;
export const SERVED = "v5";

/** PURE. Why the SDK module is not this release's; empty when it is. */
export function sdkProblems(sdk: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const f of FUNCTIONS) if (typeof sdk[f] !== "function") out.push(`the SDK does not export the function ${f}`);
  for (const v of VALUES) if (sdk[v] === undefined) out.push(`the SDK does not export ${v}`);
  if (out.length > 0) return out;
  if (JSON.stringify(sdk.WEIGHTING_RULE_KEYS) !== JSON.stringify(ENGINES)) out.push(`WEIGHTING_RULE_KEYS is ${JSON.stringify(sdk.WEIGHTING_RULE_KEYS)}, not ${JSON.stringify(ENGINES)}`);
  const pb = sdk.REGIME_PORTFOLIO_BACKTESTS as Record<string, { preset?: unknown } | null>;
  if (pb.v5?.preset !== sdk.OPTIMIZERS_PRESET) out.push("REGIME_PORTFOLIO_BACKTESTS.v5 does not declare the OPTIMIZERS_PRESET");
  for (const v of ["v3", "v4"]) if (pb[v] !== null) out.push(`REGIME_PORTFOLIO_BACKTESTS.${v} declares portfolio backtests; only v5 does`);
  if (sdk.CURRENT_REGIME_VERSION !== SERVED) out.push(`CURRENT_REGIME_VERSION is ${String(sdk.CURRENT_REGIME_VERSION)}, not ${SERVED}`);
  if ("DEFAULT_COMPUTE_VERSION" in sdk) out.push(`the SDK still exports DEFAULT_COMPUTE_VERSION (${String(sdk.DEFAULT_COMPUTE_VERSION)}): a call that names no version must compute ${SERVED}`);
  const rules = sdk.REGIME_RULES as Record<string, unknown>;
  let dflt: unknown;
  try {
    dflt = (sdk.regimeRulesOf as () => unknown)();
  } catch (error) {
    out.push(`regimeRulesOf() threw: ${error instanceof Error ? error.message : String(error)}`);
    return out;
  }
  if (JSON.stringify(dflt) !== JSON.stringify(rules[SERVED])) out.push(`regimeRulesOf() with no version does not return REGIME_RULES.${SERVED}`);
  return out;
}

/** PURE. Why the checkout is not at the release commit; empty when it is or no commit is named. */
export function headProblems(head: string | null, commit: string | undefined): string[] {
  if (commit === undefined) return [];
  if (head === null) return ["the release checkout's HEAD could not be read"];
  return head === commit ? [] : [`the release checkout is at ${head}, not the release commit ${commit}`];
}

export const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");

export default (async (ctx) => {
  const git = spawnSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" });
  const head = git.status === 0 ? git.stdout.trim() : null;
  const sdk = (await import(join(REPO_ROOT, "packages", "analyst-sdk", "src", "index.ts"))) as Record<string, unknown>;
  return {
    found: { head, commit: ctx.commit ?? null, currentRegimeVersion: sdk.CURRENT_REGIME_VERSION ?? null, weightingRuleKeys: sdk.WEIGHTING_RULE_KEYS ?? null },
    problems: [...headProblems(head, ctx.commit), ...sdkProblems(sdk)],
  };
}) satisfies VersionCheck;
