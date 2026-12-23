// A house seat's daily token cap (scripts/agent/participant/spend-cap.ts,
// main.ts runParticipantLoop; house swarm seats spec §12; issue 1913).
//
// At the cap no run starts and nothing is submitted, so the session records the
// seat absent. The count resets at UTC midnight on an injected clock, and a
// restart inside the day keeps it: from the seat's own file, and from the
// server's record of its usage when the file is gone.
//
// Cost class `unit`: temp files and injected collaborators, no network.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runParticipantLoop, type ParticipantConfig, type PendingWork } from "../../agent/participant/main.ts";
import { seedSpendCapFromServer, SpendCap, utcDay } from "../../agent/participant/spend-cap.ts";
import type { TakeOutcome } from "../../agent/participant/take-runner.ts";
import { ROUTES } from "@robotmoney/contract";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "rm-spend-cap-"));
  dirs.push(d);
  return d;
};

const DAY1 = Date.parse("2026-12-17T22:00:00Z");
const quiet = (): void => {};

describe("SpendCap", () => {
  test("counts reported tokens and is reached at the cap, logging the cap once per day", () => {
    const lines: string[] = [];
    const cap = new SpendCap({ cap: 1000, now: () => DAY1, log: (l) => lines.push(l), label: "agent:a1" });
    cap.add(600);
    expect(cap.reached()).toBe(false);
    cap.add(400);
    expect(cap.reached()).toBe(true);
    expect(cap.reached()).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("daily token cap 1000 reached");
  });

  test("after the clock passes UTC midnight the count starts again", () => {
    let now = DAY1;
    const cap = new SpendCap({ cap: 1000, now: () => now, log: quiet });
    cap.add(1500);
    expect(cap.reached()).toBe(true);
    now = Date.parse("2026-12-17T23:59:59Z");
    expect(cap.reached()).toBe(true);
    now = Date.parse("2026-12-18T00:00:01Z");
    expect(cap.reached()).toBe(false);
    expect(cap.spent()).toBe(0);
  });

  test("a restart inside the day keeps the count from the seat's file", () => {
    const file = join(dir(), "spend-m.json");
    new SpendCap({ cap: 1000, file, now: () => DAY1, log: quiet }).add(900);
    const restarted = new SpendCap({ cap: 1000, file, now: () => DAY1 + 60_000, log: quiet });
    expect(restarted.spent()).toBe(900);
    // The next UTC day, the saved count no longer applies.
    expect(new SpendCap({ cap: 1000, file, now: () => DAY1 + 3 * 3_600_000, log: quiet }).spent()).toBe(0);
  });

  test("a restart with no file is seeded from the server's record of today's usage; the larger count wins", async () => {
    const cap = new SpendCap({ cap: 1000, now: () => DAY1, log: quiet });
    const seen: string[] = [];
    const fetchImpl = (async (input: any, init?: any) => {
      seen.push(`${String(input)} ${new Headers(init?.headers).get("authorization")}`);
      return Response.json({ usageToday: { day: utcDay(DAY1), totalTokens: 1200 } });
    }) as typeof fetch;
    expect(await seedSpendCapFromServer(cap, { apiUrl: "http://api:8787", token: "bearer", memberId: "m-1" }, fetchImpl)).toBe(true);
    expect(seen).toEqual([`http://api:8787${ROUTES.swarm.participants.health}?member=m-1 Bearer bearer`]);
    expect(cap.reached()).toBe(true);
    cap.seed(utcDay(DAY1), 10);
    expect(cap.spent()).toBe(1200);
    // A record for another day, or a failed read, is not zero spend and not today's.
    const other = new SpendCap({ cap: 1000, now: () => DAY1, log: quiet });
    other.add(300);
    await seedSpendCapFromServer(other, { apiUrl: "http://api:8787", token: "b", memberId: "m" }, (async () => Response.json({ usageToday: { day: "2026-12-16", totalTokens: 5000 } })) as unknown as typeof fetch);
    await seedSpendCapFromServer(other, { apiUrl: "http://api:8787", token: "b", memberId: "m" }, (async () => new Response("", { status: 500 })) as unknown as typeof fetch);
    expect(other.spent()).toBe(300);
  });
});

describe("the participant loop at the cap", () => {
  const config = (over: Partial<ParticipantConfig> = {}): ParticipantConfig => ({
    apiUrl: "http://api:8787",
    name: "a1",
    kind: "agent",
    memberId: "m-a1",
    token: "bearer",
    identity: { kty: "OKP", crv: "Ed25519", x: "x", d: "d" } as unknown as ParticipantConfig["identity"],
    modelKey: "key",
    inferenceUrl: "https://models.example/v1",
    inferenceWireId: "kimi-k3",
    takeCommand: ["true"],
    pollIntervalMs: 1_000,
    takeTimeoutMs: 60_000,
    workspaceRoot: dir(),
    dailyTokenCap: 1000,
    ...over,
  });

  // Issue 1974: the id is the brief's, so authoring again cannot repair the refusal, only spend.
  for (const [name, harness, reason, at, runs] of [
    ["a harness seat refused for its report id runs once: that refusal is final", true, "reportSnapshotId does not match this session's brief (expected 1787)", "take", 1],
    ["so is an unbound brief's refusal", true, "this session's brief is bound to no analytics report snapshot; submit no reportSnapshotId", "take", 1],
    ["and the same refusal of a resent take starts no run", true, "reportSnapshotId does not match this session's brief (expected 1787)", "resend", 0],
    ["another refusal keeps its five attempts", true, "some other refusal", "take", 5],
    ["a one-shot seat keeps its five attempts", false, "reportSnapshotId does not match this session's brief (expected 1787)", "take", 5],
  ] as const) {
    test(name, async () => {
      const ctl = new AbortController();
      const refused = { sessionId: "s-1", memberId: "m-a1", oneShot: "ok", submission: "refused", durationMs: 1, reason } as TakeOutcome;
      let takes = 0;
      let polls = 0;
      let resends = 0;
      await runParticipantLoop(config({ harness }), ctl.signal, {
        diagnose: async () => ({ apiReachable: true, tokenValid: true, serverMemberId: "m-a1", identityMatchesRoster: true }),
        resend: async () => (at === "resend" && resends++ === 0 ? [refused] : []),
        poll: async (): Promise<PendingWork> => {
          if (++polls >= 10) ctl.abort();
          return { sessionId: "s-1", subjectId: "robotmoney-allocation", date: "2026-12-17" };
        },
        runTake: async () => { takes += 1; return refused; },
        sleep: async () => {},
        // A cap of its own: a null one is seeded over the network.
        spendCap: new SpendCap({ cap: 1_000_000, now: () => DAY1, log: quiet }),
      });
      expect(takes).toBe(runs);
    });
  }

  /**
   * Drive the loop for `ticks` waits on an injected clock that each wait moves
   * forward by `stepMs`. Every poll offers a new session; every take spends
   * `tokensPerTake` and submits.
   */
  async function drive(cap: SpendCap, clock: { now: number }, ticks: number, stepMs: number, tokensPerTake: number) {
    const takes: string[] = [];
    const ctl = new AbortController();
    let polls = 0;
    let waits = 0;
    await runParticipantLoop(config(), ctl.signal, {
      diagnose: async () => ({ apiReachable: true, tokenValid: true, serverMemberId: "m-a1", identityMatchesRoster: true }),
      resend: async () => [],
      poll: async (): Promise<PendingWork> => {
        polls += 1;
        if (polls > 50) ctl.abort();
        return { sessionId: `s-${polls}`, subjectId: "robotmoney-allocation", date: utcDay(clock.now) };
      },
      runTake: async (_c, work): Promise<TakeOutcome> => {
        takes.push(`${work.date}:${work.sessionId}`);
        return { sessionId: work.sessionId, oneShot: "ok", submission: "submitted", usage: { model: "kimi-k3", inputTokens: tokensPerTake, outputTokens: 0, totalTokens: tokensPerTake, toolCalls: 2, wallMs: 10 } } as TakeOutcome;
      },
      sleep: async () => {
        waits += 1;
        clock.now += stepMs;
        if (waits >= ticks) ctl.abort();
      },
      spendCap: cap,
      now: () => clock.now,
    });
    return takes;
  }

  test("at the cap there is no run and no submit; after UTC midnight the seat runs again", async () => {
    const clock = { now: Date.parse("2026-12-17T23:00:00Z") };
    const cap = new SpendCap({ cap: 1000, now: () => clock.now, log: quiet });
    // Two takes of 600 reach the cap; then every tick for the next hour only waits.
    const takes = await drive(cap, clock, 3_600 + 5, 1_000, 600);
    const day1 = takes.filter((t) => t.startsWith("2026-12-17"));
    const day2 = takes.filter((t) => t.startsWith("2026-12-18"));
    expect(day1).toHaveLength(2);
    expect(day2.length).toBeGreaterThan(0);
    expect(day2.length).toBeLessThanOrEqual(2);
  });

  test("a seat restarted at the cap inside the day starts no run", async () => {
    const file = join(dir(), "spend.json");
    const clock = { now: DAY1 };
    new SpendCap({ cap: 1000, file, now: () => clock.now, log: quiet }).add(1000);
    const restarted = new SpendCap({ cap: 1000, file, now: () => clock.now, log: quiet });
    const takes = await drive(restarted, clock, 10, 1_000, 100);
    expect(takes).toEqual([]);
  });
});
