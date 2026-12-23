// A take and its harness slot (issue 1974): waiting costs no take time, a lost slot ends the run, and a late run gets only
// the time left. The proxy is the real one on loopback.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { takeSlot, timeLeftFor } from "../../agent/participant/harness-slot.ts";
import { harnessTimeoutMs, oneShotEnv, runTake } from "../../agent/participant/take-runner.ts";
import { analysts, cleanup, config, dir, proxy, work } from "../support/harness-slot-proxy.ts";

afterEach(cleanup);

describe("a take", () => {
  test("waiting longer than the take timeout does not time the take out, and the slot is free afterwards", async () => {
    const { url } = await proxy({ harnessSlots: 1, harnessJudgeSlots: 0 });
    const held = await takeSlot({ url, token: analysts[1]! });
    setTimeout(held.release, 2_500);
    const outcome = await runTake(config(url), work);
    expect(outcome.durationMs).toBeGreaterThan(2_000);
    // The one-shot ran to its end: it is refused for making no tool call, not for its time.
    expect(outcome.reason).toContain("made no tool call");
    expect(outcome.usage!.wallMs!).toBeLessThan(1_500);
    // A failed take holds nothing during its retry delay.
    (await takeSlot({ url, token: analysts[2]!, maxWaitMs: 5_000 })).release();
  }, 30_000);

  test("a seat stops waiting when the session closes, and its run never starts", async () => {
    const { url } = await proxy({ harnessSlots: 1, harnessJudgeSlots: 0 });
    const held = await takeSlot({ url, token: analysts[1]! });
    const outcome = await runTake(config(url), { ...work, windowClosesAt: new Date(Date.now() + 400).toISOString() });
    expect({ usage: outcome.usage, submission: outcome.submission }).toEqual({ usage: undefined, submission: null });
    expect(outcome.reason).toContain("no harness slot");
    held.release();
  }, 30_000);

  test("losing the slot kills the run at once", async () => {
    const { p, url } = await proxy();
    // The proxy comes back, as after a restart, so the failed take's own key check gets its answer at once.
    setTimeout(() => void p.close().then(() => proxy({}, p.port)), 500);
    const outcome = await runTake(config(url, { takeCommand: ["/bin/sh", "-c", "sleep 30"], takeTimeoutMs: 25_000 }), work);
    expect(outcome.reason).toContain("lost its harness slot");
    expect(outcome.durationMs).toBeLessThan(15_000);
  }, 30_000);

  test("the harness stops before its runner does, for a long and for a very short timeout", () => {
    expect([900_000, 10_000, 9_999, 100, 1].map(harnessTimeoutMs)).toEqual([895_000, 5_000, 4_999, 50, 1]);
    const ws = { path: "/w", dispose: () => {} };
    expect(oneShotEnv(config("http://p:1"), work, ws, "r", undefined, 40_000).RM_HARNESS_TIMEOUT_MS).toBe("35000");
    expect(oneShotEnv(config("http://p:1", { harness: false }), work, ws).RM_HARNESS_TIMEOUT_MS).toBeUndefined();
  });

  test("a late run gets only the time left, and does not start with too little", async () => {
    const at = 1_000_000;
    expect(timeLeftFor(900_000, Number.NaN, at)).toBe(900_000);
    expect(timeLeftFor(900_000, at + 2_000_000, at)).toBe(900_000);
    expect(timeLeftFor(900_000, at + 100_000, at)).toBe(85_000);
    expect(() => timeLeftFor(900_000, at + 44_999, at)).toThrow("too_late: 45 s are left before the deadline");
    const { url } = await proxy();
    const mark = join(dir(), "ran");
    const outcome = await runTake(config(url, { takeTimeoutMs: 900_000, takeCommand: ["/bin/sh", "-c", `touch ${mark}`] }), { ...work, windowClosesAt: new Date(Date.now() + 20_000).toISOString() });
    expect(outcome).toMatchObject({ submission: null, reason: expect.stringContaining("too_late:") });
    expect(existsSync(mark)).toBe(false);
  }, 30_000);
});
