// Issue 1872: a postgres connect timeout the api answers with 503 is a degraded
// db-connection outcome (the analytics load of issue 1829), classified by an
// `expected` rule. The api now names the driver's code on its headline
// (dbFailureLogPrefix), so the rule reads the code, not bun's source excerpt.
// RED CONTROLS: a 500, a 503 naming another code, and the old source-excerpt
// headline stay unclassified.
//
// The lines are the shape api/index.ts logs, as the v0.13.0 preflight baseline
// saw them on production at 2026-12-13T07:10:44Z (P08-log-baseline,
// preflight-20261214T043749Z).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, inventory, inventoryVerdict, validateRules } from "../../lib/gate/log-inventory.ts";

const committed = validateRules(JSON.parse(readFileSync(join(import.meta.dir, "../../lib/gate/log-classifications.json"), "utf8")));
const SOURCE = "rm_prod_stack-api-1";
const groupsOf = (lines: string[]) => classify(inventory(SOURCE, lines.map((text) => ({ ts: null, text }))), committed);
const RULE = "expected-api-db-connect-timeout-503";
const PATH = "/api/swarm/participants/pending";

// The production headline: the prefix, then bun's code frame of the driver.
const OLD_HEADLINE = `api error (503 ${PATH}): 260 |     chunk = nextWriteTimer = null`;
const NEW_HEADLINE = `api error (503 ${PATH}) CONNECT_TIMEOUT: 260 |     chunk = nextWriteTimer = null`;
const FRAGMENTS = [
  "264 |   function connectTimedOut() {",
  "265 |     errored(Errors.connection('CONNECT_TIMEOUT', options, socket))",
];

describe("a 503 for a postgres connect timeout classifies as expected (issue 1872)", () => {
  test("the production line shape, with the driver's code on the headline", () => {
    const groups = groupsOf([NEW_HEADLINE, ...FRAGMENTS]);
    const headline = groups.find((g) => g.sample.startsWith("api error"))!;
    expect(headline.rule?.id).toBe(RULE);
    expect(headline.rule?.class).toBe("expected");
    expect(headline.rule?.reason).toContain("1829");
    expect(headline.rule?.reason).toContain("1872");
    for (const g of groups.filter((g) => g !== headline)) expect(g.rule?.class).toBe("fragment");
    for (const mode of ["baseline", "post-release"] as const) {
      const v = inventoryVerdict(groups, mode, "v0.13.1");
      expect(v.unclassifiedErrors).toBe(0);
      expect(v.failures).toEqual([]);
    }
  });

  test("any route, and the error without a code frame", () => {
    expect(groupsOf([`api error (503 /api/analytics/vintages) CONNECT_TIMEOUT: Error: write CONNECT_TIMEOUT db:25060`])[0]!.rule?.id).toBe(RULE);
  });

  test("it is ordered ahead of known-db-connection-dropped, which also matches CONNECT_TIMEOUT", () => {
    const ids = committed.map((r) => r.id);
    expect(ids.indexOf(RULE)).toBeLessThan(ids.indexOf("known-db-connection-dropped"));
  });
});

describe("RED CONTROLS: the rule matches nothing else", () => {
  const matchesRule = (line: string) => groupsOf([line])[0]!.rule?.id === RULE;

  test("a 500 api error line", () => {
    expect(matchesRule("api error: 260 |     chunk = nextWriteTimer = null CONNECT_TIMEOUT")).toBe(false);
    expect(matchesRule(`api error (500 ${PATH}) CONNECT_TIMEOUT: 260 |     chunk = nextWriteTimer = null`)).toBe(false);
  });

  test("a 503 naming another code", () => {
    for (const code of ["ECONNRESET", "CONNECTION_CLOSED", "57P03", "08006"]) {
      expect(matchesRule(`api error (503 ${PATH}) ${code}: 260 |     chunk = nextWriteTimer = null`)).toBe(false);
    }
    expect(matchesRule(`api error (503 ${PATH}) db_saturated gate=request: DbSaturatedError: CONNECT_TIMEOUT`)).toBe(false);
  });

  test("the old source-excerpt headline stays unclassified, so the gate still fails on it", () => {
    const groups = groupsOf([OLD_HEADLINE]);
    expect(groups[0]!.rule).toBeNull();
    expect(inventoryVerdict(groups, "baseline", "v0.13.1").unclassifiedErrors).toBe(1);
  });
});
