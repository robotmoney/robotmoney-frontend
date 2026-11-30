// v0.12.0 version check regime-served-v5 (scripts/release/version-checks/v0.12.0/regime-served-v5.ts, issue 1791): the
// check's pure decisions, each with a passing case and red controls. The reads (the ledger, one GET) are thin.
import { describe, expect, test } from "bun:test";
import { SERVED, servedAnswerProblems, servedLedgerProblems } from "../../release/version-checks/v0.12.0/regime-served-v5.ts";

const row = (date: string, version = "v5", regime: string | null = "neutral") => ({ date, version, regime, composite: 0.5 });
const answer = (body: Record<string, unknown>, status = 200) => ({ status, text: JSON.stringify(body) });
const served = { latest: row("2026-12-01"), history: [row("2026-11-29"), row("2026-11-30"), row("2026-12-01")], staleness: {}, source: "ledger", methodology: "v5" };

describe("regime-served-v5: the ledger's newest regime run", () => {
  test("passes: the newest succeeded regime run is stamped v5", () => {
    expect(SERVED).toBe("v5");
    expect(servedLedgerProblems({ newestLabel: "v5" })).toEqual([]);
  });
  test("red: the newest regime run is v4, or there is none", () => {
    expect(servedLedgerProblems({ newestLabel: "v4" })).toEqual(["the newest succeeded regime run is stamped v4, not v5"]);
    expect(servedLedgerProblems({ newestLabel: null })).toEqual(["the ledger holds no succeeded regime run"]);
  });
});

describe("regime-served-v5: the default regime-snapshots answer", () => {
  test("passes: methodology v5, a labelled v5 latest and a labelled v5 history", () => {
    expect(servedAnswerProblems(answer(served))).toEqual([]);
  });
  test("red: the default answer omits methodology v5 (an API before issue 1791) or names v4", () => {
    const { methodology: _omitted, ...withoutMethodology } = served;
    expect(servedAnswerProblems(answer(withoutMethodology))).toEqual(['the default answer names methodology null, not "v5"']);
    expect(servedAnswerProblems(answer({ ...served, methodology: "v4" })).join()).toContain('names methodology "v4"');
  });
  test("red: a v4 latest, a mixed history, an unlabelled row", () => {
    expect(servedAnswerProblems(answer({ ...served, latest: row("2026-12-01", "v4") })).join()).toContain("stamped v4, not v5");
    expect(servedAnswerProblems(answer({ ...served, history: [row("2026-11-29", "v4"), ...served.history] })).join()).toContain("1 history row(s) are not stamped v5, the first 2026-11-29 (v4)");
    expect(servedAnswerProblems(answer({ ...served, history: [row("2018-04-01", "v5", null), ...served.history] })).join()).toContain("1 history row(s) have no label, the first 2018-04-01");
    expect(servedAnswerProblems(answer({ ...served, latest: row("2026-12-01", "v5", null) })).join()).toContain("has no label");
    expect(servedAnswerProblems(answer({ ...served, latest: null })).join()).toContain("serves no latest snapshot");
  });
  test("red: a non-200 and a non-JSON body", () => {
    expect(servedAnswerProblems({ status: 503, text: "" })).toEqual(["regime-snapshots answered 503, not 200"]);
    expect(servedAnswerProblems({ status: 200, text: "<html>" })).toEqual(["regime-snapshots is not JSON"]);
  });
});
