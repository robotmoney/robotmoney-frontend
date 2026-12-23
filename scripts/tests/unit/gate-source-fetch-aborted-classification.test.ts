// Issue 1907 (with 1908): the SDK aborts a source fetch after 15 s and bun
// words it "The operation was aborted.", which no rule matched. One such fetch
// is external: the run uses the stored rows. A rule on the line alone would
// hide a dead source, so it holds only while that source has a successful fetch
// in the last 24 hours, read from the acquisition ledger.
//
// Both lines are the `sample` fields of the C20-soak-gate receipt
// (prod-gate-watch.json, production run 20261215T224500Z), copied verbatim;
// P08-log-baseline of the same run holds the same BTC_ACTIVE line.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, inventory, inventoryVerdict, readSourceFetches, validateRules, type SourceFetchRow } from "../../lib/gate/log-inventory.ts";

const raw = JSON.parse(readFileSync(join(import.meta.dir, "../../lib/gate/log-classifications.json"), "utf8"));
const committed = validateRules(raw);
const PRODUCER = "rm_smoke_stack_d8f827cd30-analytics-producer-1";
const MODES = ["baseline", "post-release"] as const;
const groupsOf = (lines: string[], source = PRODUCER) => classify(inventory(source, lines.map((text) => ({ ts: null, text }))), committed);

const AAPL = "[extract] AAPL FAILED: The operation was aborted.";
const BTC_ACTIVE = "[extract] fetch BTC_ACTIVE (blockchain_com) FAILED: The operation was aborted.";
const row = (provider: string, cache_identity: string, age_hours: number): SourceFetchRow => ({ provider, cache_identity, last_success: "2026-12-15 21:00:12.5+00", age_hours });
const RECORDED = [
  { line: AAPL, id: "external-aapl-fetch-aborted", provider: "yahoo", identity: "AAPL:2010-01-01" },
  { line: BTC_ACTIVE, id: "external-btc-active-fetch-aborted", provider: "blockchain_com", identity: '"n-unique-addresses"' },
];

describe("a recorded abort line is external while its source is alive", () => {
  for (const { line, id, provider, identity } of RECORDED) {
    const groups = groupsOf([line]);

    test(`${id} matches the recorded line`, () => {
      expect(groups.map((g) => [g.level, g.rule?.id, g.rule?.class])).toEqual([["ERROR", id, "external"]]);
      expect(groups[0]!.rule!.sourceFetch).toEqual({ provider, cacheIdentity: identity });
    });

    for (const mode of MODES) {
      test(`${id}: ${mode} passes with a successful fetch in the last 24 hours`, () => {
        for (const age of [0.1, 24]) {
          expect(inventoryVerdict(groups, mode, "v0.14.0", [row(provider, identity, age)])).toEqual({ failures: [], warnings: [], unclassifiedErrors: 0 });
        }
      });

      test(`${id}: ${mode} fails and names the source when the fetch is old, absent or not supplied`, () => {
        const old = inventoryVerdict(groups, mode, "v0.14.0", [row(provider, identity, 24.5)]);
        expect(old.failures).toHaveLength(1);
        expect(old.failures[0]).toContain(`source ${provider} ${identity} last fetched successfully at 2026-12-15 21:00:12.5+00, 24.5 h ago`);
        // Another source's success is not this one's.
        const others = [row("yahoo", "SPY:2010-01-01", 1), row(provider, "other", 1), row("other", identity, 1)];
        for (const fetches of [[], others, undefined]) {
          const v = inventoryVerdict(groups, mode, "v0.14.0", fetches);
          expect(v.failures).toHaveLength(1);
          expect(v.failures[0]).toContain(`source ${provider} ${identity} has no successful fetch on record`);
        }
      });
    }
  }
});

describe("RED CONTROLS: these abort lines stay unclassified", () => {
  const fresh = RECORDED.map((r) => row(r.provider, r.identity, 1));
  for (const line of [
    AAPL.replace("AAPL", "MSFT"),
    AAPL.replace("AAPL", "FRED UMCSENT"),
    AAPL.replace("AAPL", "model portfolio AAPL"),
    AAPL.replace("AAPL", "fetch leg yahoo:AAPL"),
    BTC_ACTIVE.replace("BTC_ACTIVE", "MVRV"),
    BTC_ACTIVE.replace("blockchain_com", "coinmetrics"),
    BTC_ACTIVE.replace("fetch BTC_ACTIVE (blockchain_com)", "model portfolio BTC_ACTIVE"),
    AAPL.replace("was aborted.", "was aborted by the user"),
  ]) {
    test(line, () => {
      const groups = groupsOf([line]);
      expect(groups.map((g) => g.rule)).toEqual([null]);
      for (const mode of MODES) expect(inventoryVerdict(groups, mode, "v0.14.0", fresh).unclassifiedErrors).toBe(1);
    });
  }

  test("the recorded lines from another container", () => {
    for (const { line } of RECORDED) expect(groupsOf([line], "rm_smoke_stack_d8f827cd30-api-1")[0]!.rule).toBeNull();
  });
});

describe("the gates read the ledger", () => {
  test("only when such a line was logged, and only for its source", () => {
    const asked: string[] = [];
    const query = (sql: string) => { asked.push(sql); return [row("yahoo", "AAPL:2010-01-01", 1)]; };
    expect(readSourceFetches(groupsOf([AAPL.replace("AAPL", "MSFT")]), query)).toEqual([]);
    expect(asked).toEqual([]);
    expect(readSourceFetches(groupsOf([AAPL]), query)).toHaveLength(1);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("('yahoo', 'AAPL:2010-01-01')");
    expect(asked[0]).not.toContain("n-unique-addresses");
  });

  test("both gates pass what they read to the inventory verdict", () => {
    for (const gate of ["prod-gate.ts", "twin-gate.ts"]) {
      const src = readFileSync(join(import.meta.dir, "../..", gate), "utf8");
      expect(src).toMatch(/inventoryVerdict\(classified,[^;]*readSourceFetches\(classified, \(q\) => dbQuery<SourceFetchRow>\(/);
    }
  });

  test("a rule may name a source only when it is external, and must name it whole", () => {
    const rule = { id: "x", match: "x", class: "external", reason: "a long enough reason", sourceFetch: { provider: "yahoo", cacheIdentity: "x" } };
    expect(() => validateRules([rule])).not.toThrow();
    expect(() => validateRules([{ ...rule, class: "expected" }])).toThrow("sourceFetch is for an external rule");
    expect(() => validateRules([{ ...rule, sourceFetch: { provider: "yahoo" } }])).toThrow("needs a provider and a cacheIdentity");
  });
});
