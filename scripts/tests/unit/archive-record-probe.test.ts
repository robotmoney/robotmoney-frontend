// Issue 1514: the archive record probe's reporting, with a fake store in place
// of the restored production copy. No Docker, no database.
import { describe, expect, test } from "bun:test";
import { runProbe, sealedIds, slowStatementLines, type ProbeStore } from "../../ops/archive-record-probe.ts";
import { FIRST_DAY_ID, LEGACY_JUNCTION } from "../../../packages/analyst-sdk/src/archive/format1-legacy.ts";

const enc = new TextEncoder();

function fakeStore(failing: Record<string, string> = {}): ProbeStore & { built: string[] } {
  const built: string[] = [];
  return {
    built,
    recordFor: async (id) => {
      built.push(id);
      if (failing[id]) throw new Error(failing[id]);
      return { bytes: enc.encode(`{"backup":"${id}"}\n`), sha256: `sha-${id}` };
    },
  };
}

/** 2026-09-24 00:30 UTC: production's first day (FIRST_DAY_ID) through 2026-09-23 are sealed. */
const NOW = Date.UTC(2026, 8, 24, 0, 30);

async function run(store: ProbeStore, ids: string[] = [], slow: string[] = [], nowMs = NOW) {
  let out = "";
  let t = 0;
  const code = await runProbe({
    store,
    ids,
    nowMs,
    log: () => {},
    write: (text) => {
      out += text;
    },
    slowStatements: () => slow,
    now: () => (t += 100),
  });
  return { code, report: JSON.parse(out) };
}

describe("archive-record-probe (issue 1514)", () => {
  test("the default ids are derived with planCuts from production's first day, with the junction in its place (issue 1689)", () => {
    expect(sealedIds(FIRST_DAY_ID, NOW)).toEqual(["2026-09-22T000000Z", "2026-09-23T000000Z"]);
    const later = sealedIds(FIRST_DAY_ID, Date.UTC(2026, 9, 30, 0, 30));
    expect(later[0]).toBe(FIRST_DAY_ID);
    expect(later.at(-1)).toBe("2026-10-29T000000Z");
    expect(later).toContain(LEGACY_JUNCTION.id);
    expect(sealedIds(FIRST_DAY_ID, Date.UTC(2026, 8, 22, 0, 30))).toEqual([]);
  });

  test("every build succeeds: exit 0 and one JSON result naming each build's size and SHA-256", async () => {
    const store = fakeStore();
    const { code, report } = await run(store, [], ["LOG: duration: 812.3 ms statement: SELECT 1"], Date.UTC(2026, 8, 25, 0, 30));
    expect(code).toBe(0);
    // No backup named: the first and the newest, derived from the date.
    expect(store.built).toEqual(["2026-09-22T000000Z", "2026-09-24T000000Z"]);
    expect(report).toEqual({
      ok: true,
      backups: 3,
      first: "2026-09-22T000000Z",
      last: "2026-09-24T000000Z",
      builds: [
        { backup: "2026-09-22T000000Z", ok: true, ms: 100, bytes: 32, sha256: "sha-2026-09-22T000000Z" },
        { backup: "2026-09-24T000000Z", ok: true, ms: 100, bytes: 32, sha256: "sha-2026-09-24T000000Z" },
      ],
      slowStatements: ["LOG: duration: 812.3 ms statement: SELECT 1"],
    });
  });

  test("a failed build: exit non-zero, its error in the JSON, and the next named backup is still built", async () => {
    const store = fakeStore({
      "2026-09-22T000000Z": "canceling statement due to statement timeout",
    });
    const { code, report } = await run(store, ["2026-09-22T000000Z", "2026-10-01T000000Z"]);
    expect(code).not.toBe(0);
    expect(report.ok).toBe(false);
    expect(report.builds).toEqual([
      { backup: "2026-09-22T000000Z", ok: false, ms: 100, error: "canceling statement due to statement timeout" },
      { backup: "2026-10-01T000000Z", ok: true, ms: 100, bytes: 32, sha256: "sha-2026-10-01T000000Z" },
    ]);
  });

  test("no sealed backup to build is a failure, not a green run", async () => {
    const { code, report } = await run(fakeStore(), [], [], Date.UTC(2026, 8, 22, 0, 30));
    expect(code).not.toBe(0);
    expect(report).toMatchObject({ ok: false, backups: 0, first: null, last: null, builds: [] });
  });

  test("slow-statement lines: durations and cancellations only, whitespace folded", () => {
    const log = [
      "2026-10-28 18:00:01 UTC [61] LOG:  duration: 3912.114 ms  execute s1: WITH w AS (\n",
      "2026-10-28 18:00:02 UTC [61] LOG:  checkpoint starting: time",
      "2026-10-28 18:00:09 UTC [62] ERROR:  canceling statement due to statement timeout",
    ].join("\n");
    expect(slowStatementLines(log)).toEqual([
      "2026-10-28 18:00:01 UTC [61] LOG: duration: 3912.114 ms execute s1: WITH w AS (",
      "2026-10-28 18:00:09 UTC [62] ERROR: canceling statement due to statement timeout",
    ]);
  });
});
