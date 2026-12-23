// Issue 1914: `bun run weighting` and the one solve function per optimizer.
// The recorded /optimizers answer is frontend/public/data/optimizers.json, the
// committed data file the page ships (issue 1738), which the data-file test
// holds equal to the SDK's own computation: real figures, no fixture of mine.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CLASS_TO_SLEEVE, DEFAULT_SLEEVE_ORDER, OPTIMIZER_SOLVERS, WEIGHTING_RULE_KEYS, optimizerMix, solveInputOf, solveOptimizer, type OptimizerSolveInput, type WeightingRuleKey,
} from "../src/allocate/weighting-rules.ts";

const PKG = join(import.meta.dir, "..");
const ANSWER = join(PKG, "../../frontend/public/data/optimizers.json");
const recorded = JSON.parse(readFileSync(ANSWER, "utf8")) as { engines: { key: WeightingRuleKey; money: Record<string, number> }[]; assets: string[] };

async function weighting(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const p = Bun.spawn(["bun", "run", "weighting", ...args], { cwd: PKG, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr };
}

describe("bun run weighting (issue 1914)", () => {
  test("each of the six optimizers, with the preset's parameters, prints class shares equal to engines[].money and a mix summing to 1 at each risk-on share", async () => {
    for (const engine of recorded.engines) {
      for (const share of [0.05, 0.5, 0.95]) {
        const out = await weighting(["--optimizer", engine.key, "--risk-on-share", String(share), "--optimizers", ANSWER, "--json"]);
        expect({ key: engine.key, share, code: out.code }).toEqual({ key: engine.key, share, code: 0 });
        const body = JSON.parse(out.stdout.trim().split("\n").at(-1)!);
        for (const c of recorded.assets) expect(Math.abs(body.classWeights[c] - engine.money[c]!)).toBeLessThan(1e-9);
        expect(body.mix.map((e: { bucket: string }) => e.bucket)).toEqual([...DEFAULT_SLEEVE_ORDER]);
        expect(Math.abs(body.mix.reduce((a: number, e: { weight: number }) => a + e.weight, 0) - 1)).toBeLessThan(1e-12);
        // The class weight times the risk-on share lands on the class's sleeve; the rest is in cash.
        const sleeve = (b: string) => body.mix.find((e: { bucket: string }) => e.bucket === b).weight;
        expect(sleeve("conservative_defi_yield")).toBeCloseTo(1 - share, 12);
        for (const c of recorded.assets) expect(sleeve(CLASS_TO_SLEEVE[c]!)).toBeCloseTo(share * engine.money[c]!, 9);
      }
    }
  }, 120_000);

  test("a parameter the optimizer does not take is refused, naming it, with exit 2", async () => {
    const naive = await weighting(["--optimizer", "naive", "--risk-on-share", "0.5", "--optimizers", ANSWER, "--param", "cryptoRiskBudget=0.5"]);
    expect(naive.code).toBe(2);
    expect(naive.stderr).toContain('"cryptoRiskBudget"');
    const budget = await weighting(["--optimizer", "risk_budget", "--risk-on-share", "0.5", "--optimizers", ANSWER, "--param", "expectedReturn.crypto=0.1"]);
    expect(budget.code).toBe(2);
    expect(budget.stderr).toContain('"expectedReturn.crypto"');
  }, 60_000);

  test("a parameter the optimizer takes moves its weights; a bad risk-on share or key is a usage error", async () => {
    const base = JSON.parse((await weighting(["--optimizer", "risk_budget", "--risk-on-share", "0.5", "--optimizers", ANSWER])).stdout);
    const moved = JSON.parse((await weighting(["--optimizer", "risk_budget", "--risk-on-share", "0.5", "--optimizers", ANSWER, "--param", "cryptoRiskBudget=0.5"])).stdout);
    expect(moved.params).toEqual({ cryptoRiskBudget: 0.5 });
    expect(moved.classWeights.crypto).toBeLessThan(base.classWeights.crypto);
    const mk = JSON.parse((await weighting(["--optimizer", "markowitz", "--risk-on-share", "0.5", "--optimizers", ANSWER, "--param", "expectedReturn.gold=0.5"])).stdout);
    expect(mk.classWeights.gold).toBeGreaterThan(recorded.engines.find((e) => e.key === "markowitz")!.money.gold!);
    expect((await weighting(["--optimizer", "naive", "--risk-on-share", "0.3", "--optimizers", ANSWER])).code).toBe(2);
    expect((await weighting(["--optimizer", "kelly", "--risk-on-share", "0.5", "--optimizers", ANSWER])).code).toBe(2);
    expect((await weighting(["--optimizer", "naive", "--risk-on-share", "0.5"])).code).toBe(2);
  }, 60_000);
});

describe("one solve function per optimizer (issue 1914)", () => {
  const input: OptimizerSolveInput = solveInputOf(JSON.parse(readFileSync(ANSWER, "utf8")));
  test("the SDK exports one solver per key and solveOptimizer dispatches to it", () => {
    expect(Object.keys(OPTIMIZER_SOLVERS)).toEqual([...WEIGHTING_RULE_KEYS]);
    for (const key of WEIGHTING_RULE_KEYS) expect(solveOptimizer(key, input)).toEqual(OPTIMIZER_SOLVERS[key](input));
  });
  test("a parameter the optimizer does not take is a RangeError naming it", () => {
    expect(() => solveOptimizer("min_variance", input, { lookback: 3 })).toThrow('optimizer min_variance takes no parameter "lookback"');
    expect(() => solveOptimizer("risk_budget", input, { cryptoRiskBudget: 1 })).toThrow("cryptoRiskBudget");
    expect(() => solveOptimizer("markowitz", input, { "expectedReturn.btc": 0.1 })).toThrow('"expectedReturn.btc"');
  });
  test("optimizerMix refuses a class with no sleeve and a sleeve list that lacks one", () => {
    expect(() => optimizerMix({ stocks: 1 }, 0.5)).toThrow('"stocks"');
    expect(() => optimizerMix({ crypto: 1 }, 0.5, ["conservative_defi_yield", "hard_assets"])).toThrow("protocol_tokens");
  });
});
