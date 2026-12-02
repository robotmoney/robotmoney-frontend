// projects.sync_revenue calls DexScreener once per active virtuals agent (545 on production's
// data), and each call aborts after 8 s (backend/src/projects/access/live-source.ts timedFetch).
// DexScreener throttles that volume: on production it answers 429, and at the v0.12.0 QA
// baseline (stage run 20261201T181017Z, production's v0.11.0 stack) it stalled one request past
// the abort on three attempts in a row. The handler keeps the last-persisted revenue rows,
// marks the run degraded and retries the job, so the line is an external outcome (owner,
// 2026-12-01: classify, fix the call volume later).
// RED CONTROL: a timeout on another projects job, or any other error text, stays unclassified.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, inventory, inventoryVerdict, validateRules } from "../../lib/gate/log-inventory.ts";

const committed = validateRules(JSON.parse(readFileSync(join(import.meta.dir, "../../lib/gate/log-classifications.json"), "utf8")));
const RULE_IDS = ["external-dexscreener-timeout-extractor", "external-dexscreener-timeout-job-degraded"];
const TIMEOUT = "The operation timed out.";
const extractor = (kind: string, why: string) => `[projects.${kind}] extractor failed — keeping last-persisted rows (degraded): ${why}`;
const job = (kind: string, why: string) => `job 71560983 (projects.${kind}) DEGRADED — kept last-persisted, retry in 2s: ${why}`;
const groupsOf = (lines: string[]) => classify(inventory("worker-analytics", lines.map((text) => ({ ts: null, text }))), committed);

test("a DexScreener timeout on sync_revenue is external, in the extractor line and the job line", () => {
  const groups = groupsOf([extractor("sync_revenue", TIMEOUT), job("sync_revenue", TIMEOUT)]);
  expect(groups.map((g) => g.rule?.id)).toEqual(RULE_IDS);
  for (const g of groups) expect(g.rule?.class).toBe("external");
});

test("it is a warning in a baseline and after the release, never a failure", () => {
  const groups = groupsOf([extractor("sync_revenue", TIMEOUT), job("sync_revenue", TIMEOUT)]);
  for (const mode of ["baseline", "post-release"] as const) {
    expect(inventoryVerdict(groups, mode, "v0.12.0").failures).toEqual([]);
  }
});

test("red: a timeout on another projects job stays unclassified and fails", () => {
  const groups = groupsOf([extractor("refresh_coins", TIMEOUT), job("refresh_coins", TIMEOUT)]);
  expect(groups.map((g) => g.rule)).toEqual([null, null]);
  expect(inventoryVerdict(groups, "baseline", "v0.12.0").failures.length).toBeGreaterThan(0);
});

test("red: other text after the timeout stays unclassified and fails", () => {
  const groups = groupsOf([extractor("sync_revenue", `${TIMEOUT} (and more)`)]);
  expect(groups.map((g) => g.rule)).toEqual([null]);
  expect(inventoryVerdict(groups, "baseline", "v0.12.0").failures.length).toBeGreaterThan(0);
});
