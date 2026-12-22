// external-geckoterminal is held to the prefixes the code logs with: the
// "geckoterminal: " error message (backend/src/chain/token-prices.ts,
// backend/src/chain/historical-prices.ts, backend/src/analytics/extract/geckoterminal.ts)
// and the "[geckoterminal] " sweep line. The lines are `sample` fields of
// production's log-gate receipts, copied verbatim.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, inventory, validateRules } from "../../lib/gate/log-inventory.ts";

const committed = validateRules(JSON.parse(readFileSync(join(import.meta.dir, "../../lib/gate/log-classifications.json"), "utf8")));
const ruleOf = (line: string) => classify(inventory("rm-worker-1", [{ ts: null, text: line }]), committed).map((g) => g.rule?.id ?? null);

const RECORDED = [
  "[geckoterminal] new_pools page 1: HTTP 429 — retrying in 1000ms (attempt 1/5)",
  "[geckoterminal] new_pools page 7: HTTP 429 (error_code 429: You've exceeded the Rate Limit. Please visit https://www.coingecko.com/en/api/pricing to subscribe to our API plans for higher rate limits and use the onchain endpoints: https://docs.coingecko.com/reference/endpoint-overview) — retrying in 500ms (attempt 1/5)",
  "[geckoterminal] new_pools page 6 failed (geckoterminal: still throttled (HTTP 429) at page 6 after 5 attempt(s) — retry budget exhausted, degrading to last-persisted NEW_TOKENS) — partial 24h count from 5 page(s)",
  "[extract] fetch NEW_TOKENS (geckoterminal_newpools) FAILED: geckoterminal: still throttled (HTTP 429) at page 1 after 5 attempt(s) — retry budget exhausted, degrading to last-persisted NEW_TOKENS",
  "error: geckoterminal: 30-day volume for 0xcece56fd6eb8fcbc6c45af8181bfe71ea6057770630490cac36dbbc4aa27a4a6 retry budget exhausted after HTTP 429",
  "error: geckoterminal: pool 0xcece56fd6eb8fcbc6c45af8181bfe71ea6057770630490cac36dbbc4aa27a4a6 retry budget exhausted after HTTP 429",
  "error: geckoterminal: price for 0x4200000000000000000000000000000000000006 retry budget exhausted after HTTP 429",
  "[projects.refresh_wallets] wallet cdafa333-5268-4ff7-979a-7038e54a9010 live read failed, keeping last-persisted balance (degraded): geckoterminal: price for 0x4200000000000000000000000000000000000006 retry budget exhausted after HTTP 429",
];

describe("the recorded GeckoTerminal rate-limit lines are external", () => {
  for (const line of RECORDED) test(line.slice(0, 90), () => expect(ruleOf(line)).toEqual(["external-geckoterminal"]));
});

describe("RED CONTROLS: these lines stay unclassified", () => {
  for (const line of [
    "api error (503 /api/projects/geckoterminal-throttled): 92 |           grant: () => resolve(permit()),",
    "api error (503 /api/projects/geckoterminal:throttled) db_saturated gate=request: 92 |           grant: () => resolve(permit()),",
    "[geckoterminal] new_pools page 4 failed (The operation was aborted.) — partial 24h count from 3 page(s)",
    "error: geckoterminal: price for 0x4200000000000000000000000000000000000006 answered no price",
  ]) test(line.slice(0, 90), () => expect(ruleOf(line)).toEqual([null]));
});
