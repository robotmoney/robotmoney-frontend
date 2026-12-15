// Issue 1877: the api's background build of a backup record failed on the
// public read's 5 s statement timeout during the v0.13.0 production cutover
// (run 20261214T161720Z), and C16-log-verdict failed on the unclassified line.
// A failed build now names the table and the statement (chain step or page)
// beside the driver's message (backend/src/analytics/store/public-archive-store.ts,
// ArchiveStatementError). The rule classifies that line, and only that line with
// the statement timeout, as the known issue 1877, fixed in 0.13.1.
// RED CONTROLS: the old line without the table, a failed build with another
// driver message, any other [public-archive] error, and the line from another
// container stay unclassified.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, inventory, inventoryVerdict, validateRules } from "../../lib/gate/log-inventory.ts";

const committed = validateRules(JSON.parse(readFileSync(join(import.meta.dir, "../../lib/gate/log-classifications.json"), "utf8")));
const RULE = "known-public-archive-record-build-statement-timeout";
const API = "rm_smoke_stack_d8f827cd30-api-1";
const groupsOf = (lines: string[], source = API) => classify(inventory(source, lines.map((text) => ({ ts: null, text }))), committed);
const TIMEOUT = "canceling statement due to statement timeout";
const failed = (detail: string, backup = "2026-12-14T000000Z") => `[public-archive] backup ${backup}: the record build failed: ${detail}`;

const TABLES = [
  "analytics_output_snapshots",
  "analytics_report_snapshots",
  "source_value_versions",
  "analytics_ledger_runs",
  "analytics_ledger_methodology_versions",
  "analytics_data_vintages",
  "analytics_vintage_members",
  "analytics_overwrite_events",
];

describe("a record build that fails on the statement timeout classifies to issue 1877", () => {
  for (const table of TABLES) {
    for (const kind of ["chain step at 2026-12-12T000000Z", "page after id 38916286"]) {
      test(`${table} ${kind.split(" ")[0]}`, () => {
        const [g] = groupsOf([failed(`${table} ${kind}: ${TIMEOUT}`)]);
        expect(g!.level).toBe("ERROR");
        expect(g!.rule?.id).toBe(RULE);
        expect(g!.rule?.issue).toBe("1877");
      });
    }
  }

  test("with the docker timestamp in front, as the gate reads the api log", () => {
    const [g] = groupsOf([`2026-12-14T17:14:19.037Z ${failed(`analytics_vintage_members chain step at 2026-12-12T000000Z: ${TIMEOUT}`)}`]);
    expect(g!.rule?.id).toBe(RULE);
  });

  test("the rule is a known issue fixed in 0.13.1: on v0.13.1 or later a recurrence fails the post-release gate", () => {
    const rule = committed.find((r) => r.id === RULE)!;
    expect(rule.class).toBe("known-issue");
    expect(rule.fixedIn).toBe("0.13.1");
    expect(rule.tolerateAfterRelease).toBeUndefined();
    const groups = groupsOf([failed(`analytics_vintage_members page after id 1: ${TIMEOUT}`)]);
    for (const release of ["v0.13.1", "0.13.2", "v0.14.0"]) {
      const v = inventoryVerdict(groups, "post-release", release);
      expect(v.unclassifiedErrors).toBe(0);
      expect(v.failures.join("\n")).toContain(RULE);
      expect(v.failures.join("\n")).toContain("still present after the release that fixes it");
    }
  });

  test("before 0.13.1 (the v0.13.0 cutover) it only warns, and a baseline only warns", () => {
    const groups = groupsOf([failed(`analytics_vintage_members chain step at 2026-12-12T000000Z: ${TIMEOUT}`)]);
    const before = inventoryVerdict(groups, "post-release", "v0.13.0");
    expect(before.failures).toEqual([]);
    expect(before.warnings.join("\n")).toContain("not fixed by v0.13.0 or earlier");
    const baseline = inventoryVerdict(groups, "baseline", "v0.13.1");
    expect(baseline.failures).toEqual([]);
    expect(baseline.warnings.join("\n")).toContain("1877");
  });
});

describe("RED CONTROLS: every other [public-archive] error stays unclassified", () => {
  const unclassified: [string, string][] = [
    ["the v0.13.0 line, which names no table or statement", failed(TIMEOUT)],
    ["a chain step that fails with another driver message", failed("analytics_vintage_members chain step at 2026-12-12T000000Z: connection terminated unexpectedly")],
    ["a page that fails with another driver message", failed("analytics_overwrite_events page after id 5: invalid byte sequence for encoding \"UTF8\"")],
    ["a table the archive does not serve", failed(`analytics_parity_observations chain step at 2026-12-12T000000Z: ${TIMEOUT}`)],
    ["a statement kind the build does not run", failed(`analytics_vintage_members follow probe: ${TIMEOUT}`)],
    ["an archive body that fails", `[public-archive] backups/2026-12-14T000000Z/analytics_vintage_members.20261213T010000Z_20261213T230000Z.csv.gz: analytics_vintage_members page after id 5: ${TIMEOUT}`],
    ["a build that fails outside a statement", failed("2026-12-14T000000Z is not a sealed backup")],
    ["text after the driver's message", `${failed(`analytics_vintage_members page after id 5: ${TIMEOUT}`)} (retrying)`],
  ];
  for (const [name, line] of unclassified) {
    test(name, () => {
      const [g] = groupsOf([line]);
      expect(g!.level).toBe("ERROR");
      expect(g!.rule).toBeNull();
      expect(inventoryVerdict([g!], "post-release", "v0.13.1").unclassifiedErrors).toBe(1);
    });
  }

  test("the same line from a container other than the api", () => {
    const [g] = groupsOf([failed(`analytics_vintage_members page after id 5: ${TIMEOUT}`)], "rm_smoke_stack_d8f827cd30-worker-analytics-1");
    expect(g!.rule).toBeNull();
  });
});
