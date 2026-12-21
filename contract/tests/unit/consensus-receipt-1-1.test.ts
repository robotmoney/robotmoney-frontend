// Consensus receipt schema 1.1 (issue 1839, decision D104): 1.0 plus the
// reputation-weighted result. The verifier recomputes every take weight from
// its score and stated reputation, every judge's portfolio from those weights
// and the embedded signed vectors, and the result from the portfolios. It
// accepts a drawn `safe` with a concern (D101). Every 1.0 fixture keeps
// verifying under 1.0's own rules.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  RECEIPT_SCHEMA_VERSION,
  RECEIPT_SCHEMA_VERSION_1_1,
  canonicalizeReceipt,
  receiptSemanticErrors,
  validateReceipt,
} from "../../src/consensus-receipt.js";

const FIXTURES = join(import.meta.dir, "../../src/__fixtures__");
const readJson = (name: string): any => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));

describe("consensus receipt 1.1", () => {
  const schema11 = readJson("consensus-receipt.schema-1.1.json");
  const schema10 = readJson("consensus-receipt.schema.json");
  const spec10 = readJson("consensus-receipt.canonicalization.json");
  const valid11 = readJson("consensus-receipt.valid-1.1.json");
  const ok = (r: any) => [...validateReceipt(r, schema11), ...receiptSemanticErrors(r)];

  test("a 1.1 receipt validates, verifies and canonicalizes under the 1.1 pin", () => {
    expect(RECEIPT_SCHEMA_VERSION_1_1).toBe("1.1");
    expect(valid11.schema_version).toBe("1.1");
    expect(ok(valid11)).toEqual([]);
    const bytes = canonicalizeReceipt(valid11);
    expect(bytes.startsWith(spec10.domain_separator)).toBe(true);
    const parsed = JSON.parse(bytes.slice(spec10.domain_separator.length));
    expect(Object.keys(parsed).slice(-5)).toEqual(["weights", "consensus_rule", "no_portfolio", "plain_mean", "scoring"]);
    // The weighted result differs from the plain mean it is carried beside.
    expect(valid11.weights).not.toEqual(valid11.plain_mean);
    // The 1.0 rules refuse it, by version, never silently.
    expect(() => canonicalizeReceipt(valid11, spec10)).toThrow(/schema_version "1\.1"/);
    expect(validateReceipt(valid11, schema10).length).toBeGreaterThan(0);
  });

  test("changing one score, one reputation before, one take weight or one portfolio makes the verifier refuse it", () => {
    const tampered = (edit: (r: any) => void) => { const r = structuredClone(valid11); edit(r); return receiptSemanticErrors(r); };
    expect(tampered((r) => { r.scoring[0].takes[1].confidence_e8 = 60_000_000; }).some((e) => e.includes("take_weight_e8"))).toBe(true);
    expect(tampered((r) => { r.scoring[0].takes[0].reputation_before_e8 = 50_000_000; }).some((e) => e.includes("take_weight_e8"))).toBe(true);
    expect(tampered((r) => { r.scoring[1].takes[0].take_weight_e8 = 70_000_000; }).some((e) => e.includes("take_weight_e8"))).toBe(true);
    expect(tampered((r) => { r.scoring[1].portfolio_bps[0].weight_bps += 1; r.scoring[1].portfolio_bps[1].weight_bps -= 1; })
      .some((e) => e.includes("portfolio_bps"))).toBe(true);
    // A score and its take weight edited together still moves the portfolio.
    expect(tampered((r) => { r.scoring[0].takes[1].confidence_e8 = 90_000_000; r.scoring[0].takes[1].take_weight_e8 = 90_000_000; })
      .some((e) => e.includes("portfolio_bps"))).toBe(true);
    // The result itself.
    expect(tampered((r) => { r.weights[0].weight_bps += 1; r.weights[1].weight_bps -= 1; })
      .some((e) => e.includes("mean of the judges' portfolios"))).toBe(true);
    // The plain mean beside it, and the rule.
    expect(tampered((r) => { r.plain_mean[0].weight_bps += 1; r.plain_mean[1].weight_bps -= 1; }).some((e) => e.startsWith("plain_mean"))).toBe(true);
    expect(tampered((r) => { r.consensus_rule = "plain-mean-v1"; }).some((e) => e.includes("plain-mean-v1 with a scoring judge"))).toBe(true);
    // A judge's scored takes must be exactly the final takes.
    expect(tampered((r) => { r.scoring[0].takes.pop(); }).some((e) => e.includes("exactly the receipt's final takes"))).toBe(true);
  });

  test("the verifier accepts a drawn safe with a concern (D101), and refuses a safe that is thin or has no judge portfolio", () => {
    const withConcern = structuredClone(valid11);
    withConcern.judge.release_safety.concerns = ["One analyst's sources could not be checked."];
    expect(ok(withConcern)).toEqual([]);
    const hold = structuredClone(withConcern);
    hold.judge.release_safety.release = "hold";
    expect(ok(hold)).toEqual([]);
    // 1.0 keeps its own rule: there a concern forces the recomputed hold (issue 1885 is not folded in).
    const v10 = readJson("consensus-receipt.valid.json");
    v10.judge.release_safety.concerns = ["a concern"];
    expect(receiptSemanticErrors(v10, spec10)).toContain("release_safety: release is not recomputable from thin support and concerns");

    // No judge portfolio: every take weight 0, no result, and the advice must be hold.
    const none = structuredClone(valid11);
    for (const j of none.scoring) {
      for (const t of j.takes) { t.confidence_e8 = 0; t.take_weight_e8 = 0; }
      delete j.portfolio_bps;
    }
    delete none.weights;
    none.no_portfolio = true;
    none.judge.release_safety.concerns = ["No judge portfolio."];
    expect(receiptSemanticErrors(none)).toContain("release_safety: a thin session or one with no judge portfolio must be a hold");
    none.judge.release_safety.release = "hold";
    expect(ok(none)).toEqual([]);
    const lying = structuredClone(none);
    lying.no_portfolio = false;
    expect(receiptSemanticErrors(lying).some((e) => e.startsWith("no_portfolio"))).toBe(true);
  });

  test("no_portfolio is checked both ways, and a weightless (position_actions) session is not a no-portfolio hold (issue 1930)", () => {
    // Claiming no portfolio while the judges recompute one is refused.
    const claimed = structuredClone(valid11);
    claimed.no_portfolio = true;
    claimed.judge.release_safety.release = "hold";
    expect(receiptSemanticErrors(claimed)).toContain("no_portfolio: is true, but recomputes to false");

    // A position_actions subject: no take carries a vector, so no judge can have
    // a portfolio. Finalize freezes no_portfolio false and publishes no weights.
    const weightless = structuredClone(valid11);
    for (const a of weightless.analyst_signatures) {
      const p = JSON.parse(a.canonical_submission);
      delete p.weights;
      a.canonical_submission = JSON.stringify(p);
    }
    for (const j of weightless.scoring) delete j.portfolio_bps;
    delete weightless.weights;
    delete weightless.plain_mean;
    expect(weightless.no_portfolio).toBe(false);
    expect(receiptSemanticErrors(weightless)).toEqual([]);
    // Either value is consistent there: the receipt does not carry the subject's type.
    const weightlessHold = structuredClone(weightless);
    weightlessHold.no_portfolio = true;
    weightlessHold.judge.release_safety.release = "hold";
    expect(receiptSemanticErrors(weightlessHold)).toEqual([]);
  });

  test("a stated no_portfolio=false recomputes only when plain_mean marks a weighted subject (issue 1935)", () => {
    // Every judge scores every take 0: no judge portfolio, so it recomputes true.
    const zeroScored = (r: any) => {
      for (const j of r.scoring) {
        for (const t of j.takes) { t.confidence_e8 = 0; t.take_weight_e8 = 0; }
        delete j.portfolio_bps;
      }
      delete r.weights;
    };

    // A position_actions subject whose takes carry the optional vector: finalize
    // writes no plain_mean and freezes no_portfolio false. It verifies.
    const positionActions = structuredClone(valid11);
    zeroScored(positionActions);
    delete positionActions.plain_mean;
    expect(positionActions.analyst_signatures.every((a: any) => JSON.parse(a.canonical_submission).weights)).toBe(true);
    expect(positionActions.no_portfolio).toBe(false);
    expect(receiptSemanticErrors(positionActions)).toEqual([]);
    expect(ok(positionActions)).toEqual([]);

    // Only one take carries a vector, still scored 0 by every judge.
    const oneVector = structuredClone(positionActions);
    for (const a of oneVector.analyst_signatures.slice(1)) {
      const p = JSON.parse(a.canonical_submission);
      delete p.weights;
      a.canonical_submission = JSON.stringify(p);
    }
    expect(receiptSemanticErrors(oneVector)).toEqual([]);

    // A bucket_weights subject (plain_mean present) that recomputes true is refused.
    const bucketWeights = structuredClone(valid11);
    zeroScored(bucketWeights);
    bucketWeights.judge.release_safety.release = "hold";
    expect(bucketWeights.plain_mean).toBeDefined();
    expect(receiptSemanticErrors(bucketWeights)).toContain("no_portfolio: is false, but recomputes to true");

    // A claimed true that recomputes false is refused, with or without plain_mean.
    for (const plainMean of [true, false]) {
      const claimed = structuredClone(valid11);
      if (!plainMean) delete claimed.plain_mean;
      claimed.no_portfolio = true;
      claimed.judge.release_safety.release = "hold";
      expect(receiptSemanticErrors(claimed)).toContain("no_portfolio: is true, but recomputes to false");
    }
  });

  test("a 1.1 receipt under the plain rule carries the plain mean as its weights and no scoring judge", () => {
    const plain = structuredClone(valid11);
    plain.consensus_rule = "plain-mean-v1";
    plain.scoring = [{ judgement_id: 11, member_id: "judge-one", scored: false, takes: [] }];
    plain.weights = structuredClone(plain.plain_mean);
    expect(ok(plain)).toEqual([]);
    plain.weights = structuredClone(valid11.weights);
    expect(receiptSemanticErrors(plain).some((e) => e.startsWith("weights: entry"))).toBe(true);
  });

  test("every existing 1.0 fixture receipt still verifies under 1.0", () => {
    expect(RECEIPT_SCHEMA_VERSION).toBe("1.0");
    for (const name of ["consensus-receipt.valid.json", "consensus-receipt.valid-no-weights.json", "consensus-receipt.escaping.json"]) {
      const r = readJson(name);
      expect(r.schema_version).toBe("1.0");
      expect(validateReceipt(r, schema10)).toEqual([]);
      expect(() => canonicalizeReceipt(r, spec10)).not.toThrow();
      expect(canonicalizeReceipt(r)).toBe(canonicalizeReceipt(r, spec10));
    }
    expect(receiptSemanticErrors(readJson("consensus-receipt.valid.json"), spec10)).toEqual([]);
    expect(canonicalizeReceipt(readJson("consensus-receipt.valid.json"), spec10)).toBe(readFileSync(join(FIXTURES, "consensus-receipt.valid.canonical.txt"), "utf8"));
  });

  test("the 1.1 schema's $id ends in its version, and adds only the weighted fields to 1.0", () => {
    expect(schema11.$id).toBe("https://robotmoney.net/schemas/consensus-receipt/1.1");
    expect(schema11.properties.schema_version.const).toBe("1.1");
    const added = Object.keys(schema11.properties).filter((k) => !(k in schema10.properties));
    expect(added.sort()).toEqual(["consensus_rule", "no_portfolio", "plain_mean", "scoring"]);
    expect(schema11.required.filter((k: string) => !schema10.required.includes(k)).sort()).toEqual(["consensus_rule", "no_portfolio", "scoring"]);
  });
});
