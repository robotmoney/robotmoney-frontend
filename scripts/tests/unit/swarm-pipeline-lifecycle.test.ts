import { describe, expect, test } from "bun:test";
import { classifyNoWeightsSession } from "../../lib/verify/legs/swarm-pipeline.ts";

// Issue 1939: `swarm:lifecycle-complete` read every published bucket_weights
// session with no weights and weighted takes on file as a partial row, so a
// session held below its minimum (issue 1805) or with no judge portfolio
// (issue 1922) turned the live e2e-swarm run red.
const weighted = [
  { weights: [{ bucket: "hard_assets", weight: 0.6 }, { bucket: "agent_tokens", weight: 0.4 }] },
  { weights: [{ bucket: "hard_assets", weight: 0.5 }, { bucket: "agent_tokens", weight: 0.5 }] },
];

describe("swarm:lifecycle-complete no-weights classification (issue 1939)", () => {
  test("a held session with weighted takes on file passes", () => {
    expect(classifyNoWeightsSession(
      { id: "s1", swarmRecommendation: { type: "bucket_weights", held: { submitted: 2, minimum: 3 } }, scoring: { held: true, noPortfolio: false } },
      weighted,
    )).toEqual({ kind: "held" });
    // The recommendation's marker alone is enough (a session with no frozen scoring row).
    expect(classifyNoWeightsSession(
      { id: "s1", swarmRecommendation: { type: "bucket_weights", held: { submitted: 2, minimum: 3 } } },
      weighted,
    )).toEqual({ kind: "held" });
  });

  test("a session with no judge portfolio passes", () => {
    expect(classifyNoWeightsSession(
      { id: "s2", swarmRecommendation: { type: "bucket_weights" }, scoring: { noPortfolio: true, held: false } },
      weighted,
    )).toEqual({ kind: "no-portfolio" });
  });

  test("an empty epoch is counted as one, and a position_actions session is not weighted", () => {
    expect(classifyNoWeightsSession({ id: "s3", swarmRecommendation: { type: "bucket_weights" } }, [{ weights: null }, {}]))
      .toEqual({ kind: "empty-epoch" });
    expect(classifyNoWeightsSession({ id: "s4", swarmRecommendation: { type: "position_actions" } }, weighted))
      .toEqual({ kind: "not-weighted" });
  });

  test("any other session with no weights and weighted takes on file still fails", () => {
    const message = "s5: bucket_weights session published no weights though 2 weighted take(s) are on file";
    expect(classifyNoWeightsSession(
      { id: "s5", swarmRecommendation: { type: "bucket_weights" }, scoring: { noPortfolio: false, held: false } },
      weighted,
    )).toEqual({ kind: "incomplete", message });
    expect(classifyNoWeightsSession({ id: "s5", swarmRecommendation: { type: "bucket_weights", held: null } }, weighted))
      .toEqual({ kind: "incomplete", message });
  });
});
