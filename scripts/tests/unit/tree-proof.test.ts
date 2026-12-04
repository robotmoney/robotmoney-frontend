// Same-tree reuse's pure decision (docs/plans/ci-reduction-engineering.md,
// part 8): a green result counts again only for the identical tree, from a
// green run of this repository, with every required proof present, and never
// on the nightly or a dispatch.
import { describe, expect, test } from "bun:test";
import { decide, proofName, type DecideInput, type Proof } from "../../ci/tree-proof.ts";

const REPO = "robotmoney/robotmoney-frontend";
const TREE = "a".repeat(40);
const OTHER = "b".repeat(40);
const proof = (job: string, o: Partial<Proof> = {}): Proof => ({
  name: proofName("integration", job, TREE), expired: false, runId: 100, runUrl: "https://github.com/x/actions/runs/100",
  runStatus: "completed", runConclusion: "success", headRepository: REPO, ...o,
});
const input = (o: Partial<DecideInput> = {}): DecideInput => ({
  event: "push", repository: REPO, workflow: "integration", tree: TREE, required: ["integration"], proofs: [proof("integration")], ...o,
});

describe("same-tree reuse decision", () => {
  test("a proof from a green run of this repository, for this tree, is a hit with the source run", () => {
    expect(decide(input())).toEqual({ hit: true, source: "https://github.com/x/actions/runs/100", reasons: [] });
    expect(decide(input({ event: "pull_request" })).hit).toBe(true);
  });

  test("the proof name carries the workflow, the job and the tree", () => {
    expect(proofName("analyst-sdk", "analyst-sdk-shard-2", TREE)).toBe(`tree-proof-analyst-sdk-analyst-sdk-shard-2-${TREE}`);
  });

  test("red control: a proof for a different tree is never a hit", () => {
    const d = decide(input({ proofs: [{ ...proof("integration"), name: proofName("integration", "integration", OTHER) }] }));
    expect(d.hit).toBe(false);
    expect(d.reasons[0]).toContain("none exists");
  });

  test("red control: a proof from a fork's run is never a hit", () => {
    const d = decide(input({ proofs: [proof("integration", { headRepository: "someone/robotmoney-frontend" })] }));
    expect(d.hit).toBe(false);
    expect(d.reasons[0]).toContain("from someone/robotmoney-frontend, not robotmoney/robotmoney-frontend");
  });

  test("red control: a proof from a failed, cancelled or unfinished run is never a hit", () => {
    for (const [status, conclusion, said] of [["completed", "failure", "concluded failure"], ["completed", "cancelled", "concluded cancelled"], ["in_progress", "", "in_progress"]] as const) {
      const d = decide(input({ proofs: [proof("integration", { runStatus: status, runConclusion: conclusion })] }));
      expect(d.hit).toBe(false);
      expect(d.reasons[0]).toContain(said);
    }
    expect(decide(input({ proofs: [proof("integration", { expired: true })] })).hit).toBe(false);
  });

  test("red control: a missing shard proof is never a hit", () => {
    const required = ["integration-shard-1", "integration-shard-1", "integration-shard-2", "integration-shard-3", "integration"].filter((j, i, a) => a.indexOf(j) === i);
    const all = required.map((j) => proof(j));
    expect(decide(input({ required, proofs: all })).hit).toBe(true);
    const missing = all.filter((p) => p.name !== proofName("integration", "integration-shard-3", TREE));
    const d = decide(input({ required, proofs: missing }));
    expect(d.hit).toBe(false);
    expect(d.reasons).toEqual([`no usable proof ${proofName("integration", "integration-shard-3", TREE)} (none exists)`]);
  });

  test("red control: the nightly and a dispatch never reuse, even with a good proof", () => {
    for (const event of ["schedule", "workflow_dispatch"]) {
      const d = decide(input({ event }));
      expect(d.hit).toBe(false);
      expect(d.reasons[0]).toContain("never reuses");
    }
  });

  test("red control: no tree, or no named proof, is a full run", () => {
    expect(decide(input({ tree: "" })).hit).toBe(false);
    expect(decide(input({ required: [] })).hit).toBe(false);
  });
});
