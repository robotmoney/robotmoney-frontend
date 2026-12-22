// Issue 1917: the ten analyst personas and two judge personas (house swarm seats
// spec §§3 and 4; D104).
//
// Each persona file loads through the real loader with every field the spec
// names. The table of §3 is held to the files. The final gate passes a draft
// equal to each analyst's reference and refuses one moved just past its limit.
// A8's cash floor, A6's expected returns and A4's crypto share are the persona's
// machine-checkable hard rules, which the gate reads.
//
// The drafts are CONSTRUCTED from the recorded /optimizers answer
// (frontend/public/data/optimizers.json) by the SDK's own solver, not model
// output: they prove what the gate accepts and refuses, nothing about inference.
//
// Cost class `unit`: files only.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TAKE_VIEW_OPTIMIZER_KEYS } from "@robotmoney/contract";
import { OPTIMIZERS_PRESET } from "../../../packages/analyst-sdk/src/allocate/weighting-rules.ts";
import { optimizerMix, solveInputOf, solveOptimizer, type OptimizerParams, type WeightingRuleKey } from "../../../packages/analyst-sdk/src/allocate/weighting-rules.ts";
import { runFinalGate, type GateContext } from "../../agent/participant/final-gate.ts";
import { judgePromptHash } from "../../agent/participant/judge-prompt.ts";
import { loadPersona, PERSONA_ASSET_CLASSES, runsHarness, type HousePersona } from "../../agent/participant/personas.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const OPTIMIZERS = JSON.parse(readFileSync(join(ROOT, "frontend", "public", "data", "optimizers.json"), "utf8"));
const FIXTURE = JSON.parse(readFileSync(join(import.meta.dir, "..", "fixtures", "house-take", "constructed-draft.json"), "utf8")) as { draft: Record<string, unknown> };
const SLEEVES = ["conservative_defi_yield", "hard_assets", "protocol_tokens", "real_world_assets"];
const API = "http://api:8787";
const ALL_SIX = [...TAKE_VIEW_OPTIMIZER_KEYS].sort();

/** Spec §3, by seat: its handle, optimizers, bias, rule following and limit in points. */
const TABLE = {
  A1: { handle: "evenfold", optimizers: ["naive"], bias: 0, ruleFollowing: 0.9, limitPp: 20 },
  A2: { handle: "steadyhand", optimizers: ["inverse_vol"], bias: -0.1, ruleFollowing: 0.85, limitPp: 30 },
  A3: { handle: "ballast", optimizers: ["equal_risk"], bias: 0, ruleFollowing: 0.85, limitPp: 30 },
  A4: { handle: "emberline", optimizers: ["risk_budget"], bias: 0.15, ruleFollowing: 0.7, limitPp: 60 },
  A5: { handle: "stillwater", optimizers: ["min_variance"], bias: -0.15, ruleFollowing: 0.85, limitPp: 30 },
  A6: { handle: "curvewright", optimizers: ["markowitz"], bias: 0.1, ruleFollowing: 0.75, limitPp: 50 },
  A7: { handle: "hardcap", optimizers: ALL_SIX, bias: 0.15, ruleFollowing: 0.5, limitPp: 100 },
  A8: { handle: "ironoak", optimizers: ALL_SIX, bias: 0, ruleFollowing: 0.6, limitPp: 80 },
  A9: { handle: "dripfeed", optimizers: ALL_SIX, bias: 0, ruleFollowing: 0.95, limitPp: 10 },
  A10: { handle: "blazewick", optimizers: ALL_SIX, bias: 0.15, ruleFollowing: 0.3, limitPp: 140 },
} as const;
const JUDGES = { J1: "ledgerlaw", J2: "touchstone" } as const;
const SEATS = Object.entries(TABLE) as Array<[keyof typeof TABLE, (typeof TABLE)[keyof typeof TABLE]]>;
const persona = (handle: string): HousePersona => loadPersona(handle);

const nonEmpty = (v: unknown): boolean => (typeof v === "string" ? v.trim() !== "" : Array.isArray(v) ? v.length > 0 && v.every(nonEmpty) : v !== null && typeof v === "object" ? Object.values(v).length > 0 && Object.values(v).every(nonEmpty) : v !== undefined && v !== null);

describe("each of the twelve personas loads with every spec section 4 field", () => {
  for (const [seat, row] of SEATS) {
    test(`${seat} (${row.handle}) is an analyst whose every field is non-empty, with one belief per asset class`, () => {
      const p = persona(row.handle);
      expect(p.role).toBe("analyst");
      for (const field of ["represents", "mandate", "beliefs", "temperament", "voice", "challengeJob", "hardRules", "interests", "base", "tiltRule", "reactionRules", "optimizers"] as const) {
        expect(nonEmpty(p[field]), `${row.handle}.${field}`).toBe(true);
      }
      expect(Object.keys(p.beliefs).sort()).toEqual([...PERSONA_ASSET_CLASSES].sort());
      expect(Object.keys(p.base!.classMultipliers).sort()).toEqual([...PERSONA_ASSET_CLASSES].sort());
      expect(p.interests.join(" ")).toContain("Robot Money");
      expect(runsHarness(p)).toBe(true);
    });
  }
  for (const [seat, handle] of Object.entries(JUDGES)) {
    test(`${seat} (${handle}) is a judge with a judge block and every common field non-empty`, () => {
      const p = persona(handle);
      expect(p.role).toBe("judge");
      for (const field of ["represents", "mandate", "beliefs", "temperament", "voice", "hardRules", "interests", "judgeBlock"] as const) {
        expect(nonEmpty(p[field]), `${handle}.${field}`).toBe(true);
      }
      expect(Object.keys(p.beliefs).sort()).toEqual([...PERSONA_ASSET_CLASSES].sort());
      expect(p.interests.join(" ")).toContain("Robot Money");
      expect(runsHarness(p)).toBe(true);
    });
  }

  test("A7 to A10 hold distinct beliefs, one asset class each against the others", () => {
    const beliefs = ["A7", "A8", "A9", "A10"].map((s) => persona(TABLE[s as keyof typeof TABLE].handle).beliefs);
    for (const cls of PERSONA_ASSET_CLASSES) expect(new Set(beliefs.map((b) => b[cls])).size).toBe(4);
    expect(persona("hardcap").beliefs.crypto).toMatch(/fixed-supply/i);
    expect(persona("hardcap").beliefs.cash).toMatch(/loses/i);
    expect(persona("ironoak").beliefs.us_equities).toMatch(/core/i);
    expect(persona("ironoak").beliefs.cash).toMatch(/fear/i);
    expect(persona("dripfeed").beliefs.crypto).toMatch(/no one forecasts/i);
    expect(persona("blazewick").beliefs.crypto).toMatch(/conviction/i);
  });

  test("every analyst's class multipliers are above 0", () => {
    for (const [, row] of SEATS) for (const m of Object.values(persona(row.handle).base!.classMultipliers)) expect(m).toBeGreaterThan(0);
  });
});

describe("the ten analysts equal the table of spec section 3", () => {
  for (const [seat, row] of SEATS) {
    test(`${seat} (${row.handle}): optimizers, bias, rule following and limitPp`, () => {
      const p = persona(row.handle);
      expect([...p.optimizers!].sort()).toEqual([...row.optimizers].sort());
      expect(p.bias).toBe(row.bias);
      expect(p.base!.ruleFollowing).toBe(row.ruleFollowing);
      expect(p.limitPp).toBe(row.limitPp);
      expect(p.limitPp).toBeCloseTo(200 * (1 - row.ruleFollowing), 9);
    });
  }

  test("A1 to A6 allow only their own optimizer, A7 to A10 allow all six", () => {
    for (const s of ["A1", "A2", "A3", "A4", "A5", "A6"] as const) expect(persona(TABLE[s].handle).optimizers).toHaveLength(1);
    for (const s of ["A7", "A8", "A9", "A10"] as const) expect([...persona(TABLE[s].handle).optimizers!].sort()).toEqual(ALL_SIX);
  });

  test("A4's crypto share is fixed at the preset's 0.9", () => {
    const p = persona("emberline");
    expect(OPTIMIZERS_PRESET.weightingRules.riskBudget.crypto).toBe(0.9);
    expect(p.params).toEqual({ risk_budget: { cryptoRiskBudget: OPTIMIZERS_PRESET.weightingRules.riskBudget.crypto } });
  });

  test("A6's expected-return bounds are crypto 0.05 to 0.40, US equities 0.03 to 0.12, gold 0.01 to 0.10", () => {
    expect(persona("curvewright").params).toEqual({ markowitz: { "expectedReturn.crypto": [0.05, 0.4], "expectedReturn.us_equities": [0.03, 0.12], "expectedReturn.gold": [0.01, 0.1] } });
  });

  test("the four analysts without a stated parameter carry none, and A1 to A3 and A5 carry no params", () => {
    for (const h of ["evenfold", "steadyhand", "ballast", "stillwater", "hardcap", "ironoak", "dripfeed", "blazewick"]) expect(persona(h).params).toBeUndefined();
  });

  test("the machine rules are A8's cash floor of 0.05, A6's expected returns and A4's crypto share, and no other seat's", () => {
    expect(persona("ironoak").machineRules).toEqual({ minWeights: { conservative_defi_yield: 0.05 } });
    expect(persona("curvewright").machineRules).toEqual({ requiredParams: { markowitz: ["expectedReturn.crypto", "expectedReturn.us_equities", "expectedReturn.gold"] } });
    expect(persona("emberline").machineRules).toEqual({ requiredParams: { risk_budget: ["cryptoRiskBudget"] } });
    for (const h of ["evenfold", "steadyhand", "ballast", "stillwater", "hardcap", "dripfeed", "blazewick"]) expect(persona(h).machineRules).toBeUndefined();
  });
});

describe("the judges", () => {
  const j1 = persona(JUDGES.J1);
  const j2 = persona(JUDGES.J2);

  test("J1's and J2's judge blocks differ, and each states its scoring character and that a judge authors no weight", () => {
    expect(j1.judgeBlock).not.toBe(j2.judgeBlock);
    for (const p of [j1, j2]) expect(p.judgeBlock).toMatch(/scores honesty, never agreement, and authors no weight/);
    expect(j1.judgeBlock).toMatch(/limit/);
    expect(j1.judgeBlock).toMatch(/quote the rule/i);
    expect(j2.judgeBlock).toMatch(/who benefits/);
    expect(j2.judgeBlock).toMatch(/source/);
  });

  test("their prompt hashes differ from each other and from Themis's", () => {
    const themis = persona("themis");
    expect(themis.judgeBlock).toBeUndefined();
    const hashes = [judgePromptHash(j1.judgeBlock), judgePromptHash(j2.judgeBlock), judgePromptHash(themis.judgeBlock)];
    expect(new Set(hashes).size).toBe(3);
  });
});

// ── The final gate ───────────────────────────────────────────────────────────

/** The parameters an analyst states for its first optimizer: the persona's fixed values, and the middle of each bound. */
function statedParams(p: HousePersona, key: WeightingRuleKey): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, bound] of Object.entries(p.params?.[key] ?? {})) out[name] = Array.isArray(bound) ? (bound[0]! + bound[1]!) / 2 : (bound as number);
  return out;
}

const ctxFor = (p: HousePersona): GateContext => ({
  persona: p, bucketOrder: SLEEVES, regimeLabel: "neutral", optimizers: OPTIMIZERS, fetchLog: [`${API}/api/dashboards/optimizers?include=backtests`], apiOrigin: API,
});

/** A draft whose weights equal its optimizer's reference, built with the SDK's own solve. Constructed test data, not model output. */
function referenceDraft(p: HousePersona, key: WeightingRuleKey = p.optimizers![0] as WeightingRuleKey): Record<string, any> {
  const params = statedParams(p, key);
  const mix = optimizerMix(solveOptimizer(key, solveInputOf(OPTIMIZERS), params as OptimizerParams), 0.5, SLEEVES);
  const draft = structuredClone(FIXTURE.draft) as Record<string, any>;
  draft.optimizer = { key, riskOnShare: 0.5, mix: mix.map((m) => ({ bucket: m.bucket, weight: m.weight })) };
  draft.weights = mix.map((m) => ({ bucket: m.bucket, weight: m.weight }));
  draft.limitPp = p.limitPp;
  draft.optimizerParams = params;
  draft.profile = { ...draft.profile, ruleFollowing: p.base!.ruleFollowing, riskBudget: p.base!.riskTolerance, classMultipliers: { ...p.base!.classMultipliers } };
  return draft;
}

/** The reference moved toward its smallest sleeve until it sits `pp` points away (the contract's measure: 100 × Σ|difference|). */
function movedBy(draft: Record<string, any>, pp: number): Record<string, any> {
  const moved = structuredClone(draft);
  const ref = draft.optimizer.mix as Array<{ bucket: string; weight: number }>;
  const j = ref.reduce((lo, m, i) => (m.weight < ref[lo]!.weight ? i : lo), 0);
  const t = pp / (200 * (1 - ref[j]!.weight));
  expect(t).toBeLessThanOrEqual(1);
  moved.weights = ref.map((m, i) => ({ bucket: m.bucket, weight: (1 - t) * m.weight + (i === j ? t : 0) }));
  return moved;
}

const failing = (draft: Record<string, unknown>, p: HousePersona) => runFinalGate(draft, ctxFor(p)).checks.filter((c) => !c.ok).map((c) => c.name);

describe("the final gate, per analyst", () => {
  for (const [seat, row] of SEATS) {
    test(`${seat} (${row.handle}): a draft equal to its reference passes, one moved just past its limitPp fails the gap check`, () => {
      const p = persona(row.handle);
      const draft = referenceDraft(p);
      const ok = runFinalGate(draft, ctxFor(p));
      expect(ok.refusal).toBeNull();
      expect(ok.gapPp).toBe(0);

      const inside = runFinalGate(movedBy(draft, p.limitPp! - 0.01), ctxFor(p));
      expect(inside.checks.find((c) => c.name === "gap")!.ok).toBe(true);
      const past = runFinalGate(movedBy(draft, p.limitPp! + 0.01), ctxFor(p));
      expect(past.checks.find((c) => c.name === "gap")!.ok).toBe(false);
      expect(past.ok).toBe(false);
    });
  }

  test("A7 to A10 pass with each of the six optimizers as their reference", () => {
    for (const s of ["A7", "A8", "A9", "A10"] as const) {
      const p = persona(TABLE[s].handle);
      for (const key of p.optimizers!) {
        const r = runFinalGate(referenceDraft(p, key), ctxFor(p));
        expect({ s, key, refusal: r.refusal }).toEqual({ s, key, refusal: null });
      }
    }
  });

  test("an analyst whose optimizer is another seat's is refused", () => {
    const evenfold = persona("evenfold");
    const draft = referenceDraft(persona("steadyhand"));
    draft.limitPp = evenfold.limitPp;
    expect(failing(draft, evenfold)).toContain("optimizer");
  });
});

describe("the final gate reads a persona's machine-checkable hard rules", () => {
  test("A8: a draft whose conservative_defi_yield is below 0.05 is refused, and exactly 0.05 passes", () => {
    const p = persona("ironoak");
    const draft = referenceDraft(p);
    const withCash = (cash: number) => {
      const d = structuredClone(draft);
      const others = d.weights.filter((w: any) => w.bucket !== "conservative_defi_yield");
      const rest = 1 - cash;
      const total = others.reduce((a: number, w: any) => a + w.weight, 0);
      d.weights = d.weights.map((w: any) => ({ bucket: w.bucket, weight: w.bucket === "conservative_defi_yield" ? cash : (w.weight / total) * rest }));
      return d;
    };
    const low = runFinalGate(withCash(0.04), ctxFor(p));
    expect(low.checks.find((c) => c.name === "weights_sleeves")!.ok).toBe(false);
    expect(low.refusal).toContain("conservative_defi_yield must hold at least 0.05");
    expect(runFinalGate(withCash(0.05), ctxFor(p)).checks.find((c) => c.name === "weights_sleeves")!.ok).toBe(true);
    // The same draft passes for a persona with no such rule.
    expect(runFinalGate(withCash(0.04), ctxFor(persona("hardcap"))).checks.find((c) => c.name === "weights_sleeves")!.ok).toBe(true);
  });

  test("A6: a draft with no expected returns in its usage parameters is refused, and one that states them passes", () => {
    const p = persona("curvewright");
    const draft = referenceDraft(p);
    expect(Object.keys(draft.optimizerParams).sort()).toEqual(["expectedReturn.crypto", "expectedReturn.gold", "expectedReturn.us_equities"]);
    expect(runFinalGate(draft, ctxFor(p)).refusal).toBeNull();
    const none = { ...draft, optimizerParams: {} };
    const r = runFinalGate(none, ctxFor(p));
    expect(r.checks.find((c) => c.name === "optimizer")!.ok).toBe(false);
    expect(r.refusal).toContain("must state expectedReturn.crypto, expectedReturn.us_equities, expectedReturn.gold");
    const partial = { ...draft, optimizerParams: { "expectedReturn.crypto": 0.2 } };
    expect(failing(partial, p)).toContain("optimizer");
    const absent = structuredClone(draft);
    delete absent.optimizerParams;
    expect(failing(absent, p)).toContain("optimizer");
  });

  test("A6: an expected return outside its bound is refused", () => {
    const p = persona("curvewright");
    for (const [name, value] of [["expectedReturn.crypto", 0.45], ["expectedReturn.us_equities", 0.02], ["expectedReturn.gold", 0.2]] as const) {
      const draft = referenceDraft(p);
      draft.optimizerParams = { ...draft.optimizerParams, [name]: value };
      expect(failing(draft, p), name).toContain("optimizer");
    }
  });

  test("A4: a draft whose crypto share is not 0.9 is refused, whether it states another value or none", () => {
    const p = persona("emberline");
    const draft = referenceDraft(p);
    expect(draft.optimizerParams).toEqual({ cryptoRiskBudget: 0.9 });
    expect(runFinalGate(draft, ctxFor(p)).refusal).toBeNull();
    expect(failing({ ...draft, optimizerParams: { cryptoRiskBudget: 0.8 } }, p)).toContain("optimizer");
    expect(failing({ ...draft, optimizerParams: { cryptoRiskBudget: 0.95 } }, p)).toContain("optimizer");
    const none = { ...draft, optimizerParams: {} };
    const r = runFinalGate(none, ctxFor(p));
    expect(r.checks.find((c) => c.name === "optimizer")!.ok).toBe(false);
    expect(r.refusal).toContain("must state cryptoRiskBudget");
  });
});
