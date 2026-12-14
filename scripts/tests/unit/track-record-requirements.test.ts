// Issue 1772: section 5.8 of the analytics requirements ("Paper track record")
// names the proxies, the cost per trade, the start and the method version the
// track-record route serves, and the version it names is the one the backend
// serves. The backend module opens the database on import, so it is read as
// text here: it must serve the SDK's TRACK_RECORD_METHOD_VERSION, which
// backend/tests/api/swarm-track-record.test.ts asserts on the live response.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TRACK_RECORD_COST_BPS, TRACK_RECORD_METHOD_VERSION, TRACK_RECORD_REBALANCE_FREQUENCY, TRACK_RECORD_START } from "../../../packages/analyst-sdk/src/analyze/track-record.ts";

const backend = readFileSync(join(import.meta.dir, "../../../backend/src/analytics/report/track-record.ts"), "utf8");
const doc = readFileSync(join(import.meta.dir, "../../../docs/technical/analytics-requirements.md"), "utf8");
const at = doc.indexOf("\n### 5.8 Paper track record\n");
const section = at < 0 ? "" : doc.slice(at + 1, doc.indexOf("\n## ", at + 1));

describe("analytics requirements section 5.8, the paper track record", () => {
  test("the section exists", () => {
    expect(at).toBeGreaterThan(0);
    expect(section.length).toBeGreaterThan(200);
  });

  test("it names fred:DTB3, 10 bps and the 4 Nov 2026 start", () => {
    expect(section).toContain("`fred:DTB3`");
    expect(section).toContain("10 bps");
    expect(TRACK_RECORD_COST_BPS).toBe(10);
    expect(section).toContain("4 Nov 2026");
    expect(section).toContain(TRACK_RECORD_START);
    expect(TRACK_RECORD_START).toBe("2026-11-04");
  });

  test("its method version is the version the backend serves", () => {
    const m = /^Method version: `([^`]+)`\.$/m.exec(section);
    expect(m?.[1]).toBe(TRACK_RECORD_METHOD_VERSION);
    expect(TRACK_RECORD_METHOD_VERSION).toBe("track-record-v1");
    // The backend serves the SDK's constant on the response and on each portfolio, and defines no version of its own.
    expect(backend).toMatch(/TRACK_RECORD_METHOD_VERSION,[\s\S]*from "\.\.\/\.\.\/\.\.\/\.\.\/packages\/analyst-sdk\/src\/analyze\/track-record\.ts"/);
    expect(backend.match(/methodVersion: TRACK_RECORD_METHOD_VERSION/g)?.length).toBe(3);
    expect(backend).not.toMatch(/track-record-v\d/);
  });

  test("issue 1812: it names the targets-in-force series, its benchmarks, the windows and the daily rebalance the backend serves", () => {
    for (const name of ["`targetsInForce`", "`benchmarks.sp500`", "`benchmarks.tbills`", "`allocation_target_changes`", "`rebalanceFrequency`", "`costBps`", "`targetsInForceSeries`", "`trackRecordBenchmarks`"]) expect(section).toContain(name);
    expect(TRACK_RECORD_REBALANCE_FREQUENCY).toBe("daily");
    expect(section).toContain(`\`${TRACK_RECORD_REBALANCE_FREQUENCY}\``);
    expect(backend).toContain("rebalanceFrequency: TRACK_RECORD_REBALANCE_FREQUENCY");
    expect(backend).toContain("targetsInForceSeries(");
    expect(backend).toContain("trackRecordBenchmarks(");
  });
});
