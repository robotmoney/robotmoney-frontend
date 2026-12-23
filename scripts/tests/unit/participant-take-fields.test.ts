// Issue 1974: who sets each field of a house take (scripts/agent/participant/take-fields.ts).
import { describe, expect, test } from "bun:test";
import { validateSigningDraft, validateSubmission } from "../../../backend/src/api/validation.ts";
import type { SubmissionInput } from "../../../backend/src/swarm/domain.ts";
import { MODEL_FIELDS, ownTake, RUNNER_FIELDS } from "../../agent/participant/take-fields.ts";

/**
 * Who sets each field of a submission. Typed by the API's own input, so a field
 * added there fails the typecheck until someone decides who sets it.
 */
const SET_BY: Record<keyof SubmissionInput, "model" | "runner" | "nobody"> = {
  stance: "model", confidence: "model", body: "model", weights: "model",
  optimizer: "model", limitPp: "model", reasoningWeights: "model", feelings: "model", findings: "model", profile: "model",
  memberId: "runner", date: "runner", subjectId: "runner", sessionId: "runner", nonce: "runner",
  reportSnapshotId: "runner", memoUrl: "runner", usage: "runner", signature: "runner",
  // The route refuses it as an unknown field: a take's citations are in its findings.
  cites: "nobody",
};
const fields = (who: string) => Object.entries(SET_BY).filter(([, w]) => w === who).map(([k]) => k).sort();

describe("the fields of a house take", () => {
  test("the two lists are exactly the API's fields, by who sets them", () => {
    expect([...MODEL_FIELDS].sort()).toEqual(fields("model"));
    expect([...RUNNER_FIELDS].sort()).toEqual(fields("runner"));
  });

  test("the API knows every listed field, and refuses the others", () => {
    const unknownTo = (validate: (b: Record<string, unknown>) => { ok: boolean }, keys: string[]) =>
      keys.filter((k) => ((validate({ [k]: 1 }) as { error?: string }).error ?? "").startsWith("unknown field"));
    const sent = [...MODEL_FIELDS, ...RUNNER_FIELDS];
    expect(unknownTo(validateSubmission, sent)).toEqual([]);
    expect(unknownTo(validateSigningDraft, sent)).toEqual(["signature"]);
    expect(unknownTo(validateSubmission, [...fields("nobody"), "gapPp", "schemaVersion"])).toEqual(["cites", "gapPp", "schemaVersion"]);
  });

  test("identity comes from the seat and the work; the runner's other fields go, and an unknown one stays for the gate to refuse", () => {
    const work = { sessionId: "s-1", subjectId: "robotmoney-allocation", date: "2026-12-23" };
    const claimed = Object.fromEntries(RUNNER_FIELDS.map((k) => [k, "claimed"]));
    expect(ownTake({ stance: "neutral", optimizerParams: { x: 1 }, other: 1, ...claimed }, "m-1", work)).toEqual({ stance: "neutral", optimizerParams: { x: 1 }, other: 1, memberId: "m-1", ...work });
  });
});
