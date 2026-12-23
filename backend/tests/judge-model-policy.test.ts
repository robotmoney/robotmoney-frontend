// The judge model policy (backend/src/swarm/judge-model-policy.ts; D104 item 8;
// issue 1913). A judge seat whose credential entry names its own model runs it
// when it is verified for tool calling and has a known cutoff, on every path
// including acceptance. A judge with no entry model is held to the pinned
// model on an acceptance path, as before. Keyless models are refused always.
//
// Cost class `unit`: pure functions, no database.
import { describe, expect, test } from "bun:test";
import {
  assertJudgeModelAllowed,
  MODEL_CUTOFF_DATES,
  PINNED_JUDGE_MODEL,
  TOOL_CALLING_MODELS,
} from "../src/swarm/judge-model-policy.ts";

const NON_PINNED = TOOL_CALLING_MODELS.find((m) => m !== PINNED_JUDGE_MODEL)!;

describe("a judge seat's own model (seatModel)", () => {
  test("an eligible non-pinned model is allowed on the acceptance path", () => {
    expect(NON_PINNED).toBeDefined();
    expect(() => assertJudgeModelAllowed(NON_PINNED, { seatModel: true })).not.toThrow();
    expect(() => assertJudgeModelAllowed(NON_PINNED, { standingStack: true, seatModel: true })).not.toThrow();
  });

  test("every allowlisted model has a cutoff date", () => {
    for (const m of TOOL_CALLING_MODELS) expect(MODEL_CUTOFF_DATES[m]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("a model not verified for tool calling is refused, on every path", () => {
    for (const path of [{}, { path: "development" as const }, { standingStack: true }]) {
      expect(() => assertJudgeModelAllowed("kimi-k2.5", { ...path, seatModel: true })).toThrow();
    }
  });

  test("a keyless model is refused even as a seat model", () => {
    expect(() => assertJudgeModelAllowed("nemotron-3-ultra-free", { seatModel: true })).toThrow();
  });
});

describe("a judge with no entry model", () => {
  test("is refused anything but the pinned model on the acceptance path", () => {
    expect(() => assertJudgeModelAllowed(NON_PINNED, {})).toThrow();
    expect(() => assertJudgeModelAllowed(PINNED_JUDGE_MODEL, {})).not.toThrow();
  });
});
