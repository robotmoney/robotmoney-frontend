// Version check flow-settlement (scripts/release/version-checks/v0.13.0/flow-settlement.ts, issue 1825): the check's
// pure decision, with passing cases and red controls. The read (one GET) is thin.
import { describe, expect, test } from "bun:test";
import flowSettlement, { healthProblems, idleProblems, settlementProblems } from "../../release/version-checks/v0.13.0/flow-settlement.ts";
import { envMap, flowKeysSet } from "../../release/version-checks/v0.13.0/_flow.ts";
import type { VersionCheckContext } from "../../release/version-check.ts";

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
  test("red: an idle answer on an api with both FLOW keys set", () => {
    expect(settlementProblems(answer({ schemaVersion: 1, status: "idle", enabled: false })).join()).toContain("idle on an api with both FLOW keys set");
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

// Issue 1860: production has no FLOW_* keys (owner, 2026-11-19, issue 1693), so the check reads the api container's
// environment and, without the keys, requires the idle answer exactly, as v0.10.0's flow-index check did.
const IDLE = { schemaVersion: 1, status: "idle", enabled: false, reason: "flow index is not configured" };
/** A context whose api container carries `env` (null: no api container), and whose health route answers `health`. */
function ctxOf(env: string[] | null, health: { status: number; text: string }): VersionCheckContext {
  return {
    release: "v0.13.0", instance: "stage_target", origin: "https://stage.example", runTs: "t",
    db: async () => { throw new Error("no db read"); },
    http: async (path) => (path.startsWith("/api/public/flow/health") ? health : { status: 404, text: "" }),
    docker: (args) => {
      if (env === null) return { code: 0, stdout: "", stderr: "" };
      return args[0] === "ps" ? { code: 0, stdout: "abc123\n", stderr: "" } : { code: 0, stdout: `${env.join("\n")}\n`, stderr: "" };
    },
    hostOrigin: async (port) => `http://127.0.0.1:${port}`,
    project: () => "stage_target",
  };
}

describe("flow-settlement on an api without the FLOW keys: the idle lane (issue 1860)", () => {
  test("the keys are set only when both are non-empty", () => {
    expect(flowKeysSet(envMap(["FLOW_QUEUE_ADDRESS=0xbb", "FLOW_FUND_ADDRESS=0xb2"]))).toBe(true);
    expect(flowKeysSet(envMap(["FLOW_QUEUE_ADDRESS=0xbb", "FLOW_FUND_ADDRESS="]))).toBe(false);
    expect(flowKeysSet(envMap(["FLOW_QUEUE_ADDRESS=0xbb"]))).toBe(false);
    expect(flowKeysSet(envMap(["FLOW_QUEUE_ADDRESS= ", "FLOW_FUND_ADDRESS=0xb2"]))).toBe(false);
  });
  test("exit 0 through the check: production's answer on an api with no FLOW keys", async () => {
    const r = await flowSettlement(ctxOf(["PORT=3000"], answer(IDLE)));
    expect(r.problems).toEqual([]);
    expect(r.found).toMatchObject({ configured: false, healthStatus: 200 });
  });
  test("exit 0 through the check: a settlement block on an api with both keys", async () => {
    const r = await flowSettlement(ctxOf(["FLOW_QUEUE_ADDRESS=0xbb", "FLOW_FUND_ADDRESS=0xb2"], answer(health)));
    expect(r.problems).toEqual([]);
  });
  test("red: an idle answer on a configured api, and a settlement answer on an unconfigured one", async () => {
    expect((await flowSettlement(ctxOf(["FLOW_QUEUE_ADDRESS=0xbb", "FLOW_FUND_ADDRESS=0xb2"], answer(IDLE)))).problems.join()).toContain("idle on an api with both FLOW keys set");
    expect((await flowSettlement(ctxOf([], answer(health)))).problems.join()).toContain('not "idle" enabled false');
  });
  test("red: the idle answer must be exact: 200, enabled false, the reason, no settlement block", () => {
    expect(idleProblems(answer(IDLE))).toEqual([]);
    expect(idleProblems(answer(IDLE, 503)).join()).toContain("answered 503");
    expect(idleProblems(answer({ ...IDLE, enabled: true })).join()).toContain("enabled true");
    expect(idleProblems(answer({ ...IDLE, reason: "other" })).join()).toContain('"other"');
    expect(idleProblems(answer({ ...IDLE, settlement })).join()).toContain("carries a settlement block");
    expect(idleProblems({ status: 200, text: "<html>" }).join()).toContain("not JSON");
  });
  test("red: an api container that cannot be read", async () => {
    expect(healthProblems(null, answer(IDLE)).join()).toContain("could not be read");
    expect((await flowSettlement(ctxOf(null, answer(IDLE)))).problems.join()).toContain("could not be read");
  });
});
