// Version check flow-settlement (scripts/release/version-checks/v0.13.0/flow-settlement.ts, issue 1825): the check's
// pure decision, with passing cases and red controls. The read (one GET) is thin.
import { describe, expect, test } from "bun:test";
import { settlementProblems } from "../../release/version-checks/v0.13.0/flow-settlement.ts";

const answer = (body: Record<string, unknown>, status = 200) => ({ status, text: JSON.stringify(body) });
const settlement = { status: "ok", lastSettledAt: "2026-12-11T10:00:01.000Z", oldestOpenRequestAt: null, graceSeconds: 7200 };
const health = { schemaVersion: 1, status: "ok", indexedThrough: { block: 1, hash: "0x1", time: "2026-12-11T10:59:00.000Z" }, ageSeconds: 30, maxAgeSeconds: 300, settlement };

describe("flow-settlement: the flow health settlement block", () => {
  test("passes: ok, late and unknown, on a fresh, stale or unavailable index", () => {
    expect(settlementProblems(answer(health))).toEqual([]);
    expect(settlementProblems(answer({ ...health, status: "stale", settlement: { ...settlement, status: "late", oldestOpenRequestAt: "2026-12-11T07:00:00.000Z" } }))).toEqual([]);
    expect(settlementProblems(answer({ schemaVersion: 1, status: "unavailable", settlement: { status: "unknown", lastSettledAt: null, oldestOpenRequestAt: null, graceSeconds: 7200 } }, 503))).toEqual([]);
  });
  test("red: an api before issue 1825 serves no settlement block", () => {
    const { settlement: _dropped, ...before } = health;
    expect(settlementProblems(answer(before))).toEqual(['flow health ("ok") carries no settlement block']);
  });
  test("red: an idle, unconfigured index cannot prove the change", () => {
    expect(settlementProblems(answer({ schemaVersion: 1, status: "idle", enabled: false })).join()).toContain("not configured on this target");
  });
  test("red: a malformed settlement block", () => {
    expect(settlementProblems(answer({ ...health, settlement: { ...settlement, status: "stale" } }))).toEqual(['settlement.status is "stale", not ok, late or unknown']);
    expect(settlementProblems(answer({ ...health, settlement: { ...settlement, lastSettledAt: "yesterday" } })).join()).toContain("lastSettledAt");
    expect(settlementProblems(answer({ ...health, settlement: { ...settlement, oldestOpenRequestAt: undefined } })).join()).toContain("oldestOpenRequestAt");
    expect(settlementProblems(answer({ ...health, settlement: { ...settlement, graceSeconds: 0 } })).join()).toContain("graceSeconds");
  });
  test("red: another status and a non-JSON body", () => {
    expect(settlementProblems({ status: 502, text: "" })).toEqual(["flow health answered 502, not 200 or 503"]);
    expect(settlementProblems({ status: 200, text: "<html>" })).toEqual(["flow health is not JSON"]);
  });
});
