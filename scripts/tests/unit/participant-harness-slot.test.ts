// The harness slots (issue 1974): at most four runs at once on one egress proxy, freed when the holder's connection
// closes, two of them the judges'. The proxy is the real one on loopback, and the crash case kills a real process.
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEgressProxy, egressRunToken, readEgressConfig, type EgressConfig, type EgressProxy } from "../../agent/participant/egress-proxy.ts";
import { EGRESS_SLOT_PATH, HARNESS_SLOTS, HarnessSlots, judgeSlotsFor, takeSlot, timeLeftFor, withSlot } from "../../agent/participant/harness-slot.ts";
import { judgeOne, type JudgeClientConfig, type PendingJudging } from "../../agent/participant/judge-client.ts";
import type { ParticipantConfig } from "../../agent/participant/main.ts";
import { harnessTimeoutMs, oneShotEnv, runTake } from "../../agent/participant/take-runner.ts";
import { HARNESS_SKILLS, runHarness, type HarnessRunOptions } from "../../agent/participant/agent-harness.ts";
import { loadPersona } from "../../agent/participant/personas.ts";
import { HOUSE_SEAT_MEM_LIMIT, renderParticipantServices } from "../../lib/participant-compose.ts";
import type { RosterEntry } from "../../lib/swarm/credential-file.ts";

const analysts = Array.from({ length: 10 }, (_, i) => `analyst-token-${i}`);
const judges = ["judge-token-0", "judge-token-1"];
const seats: EgressConfig["seats"] = Object.fromEntries([
  ...analysts.map((t) => [t, { memberId: t, role: "analyst" as const }]),
  ...judges.map((t) => [t, { memberId: t, role: "judge" as const }]),
]);
const open: EgressProxy[] = [];
const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  await Promise.all(open.splice(0).map((p) => p.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const proxy = async (over: Partial<EgressConfig> = {}, port = 0) => {
  const p = await createEgressProxy({ apiOrigin: "http://api:8787", inferenceHosts: [], seats, harnessSlots: 4, harnessJudgeSlots: 2, onLog: () => {}, ...over }, port, "127.0.0.1");
  open.push(p);
  return { p, url: `http://127.0.0.1:${p.port}` };
};
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "slot-"));
  dirs.push(d);
  return d;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the limit", () => {
  test("twelve seats start at once: never more than four run, never more than two analysts, and all of them run", async () => {
    const { url } = await proxy();
    const running = new Set<string>();
    let most = 0;
    let mostAnalysts = 0;
    let ran = 0;
    await Promise.all([...analysts, ...judges].map((token) => withSlot({ url, token }, {}, async () => {
      running.add(token);
      most = Math.max(most, running.size);
      mostAnalysts = Math.max(mostAnalysts, [...running].filter((t) => t.startsWith("analyst")).length);
      await sleep(60);
      running.delete(token);
      ran += 1;
    })));
    expect({ most: most <= 4 && most >= 2, mostAnalysts, ran }).toEqual({ most: true, mostAnalysts: 2, ran: 12 });
  }, 30_000);

  test("a run token takes no slot; a seat's second request replaces its first and frees no other seat's", async () => {
    const { url } = await proxy({ harnessSlots: 2, harnessJudgeSlots: 0 });
    const runToken = egressRunToken(analysts[0]!, "r1");
    for (const user of ["run-r1", "participant"]) {
      const res = await fetch(`${url}${EGRESS_SLOT_PATH}`, { headers: { authorization: `Basic ${Buffer.from(`${user}:${runToken}`).toString("base64")}` } });
      expect(res.status).toBe(407);
    }
    const first = await takeSlot({ url, token: analysts[0]! });
    const other = await takeSlot({ url, token: analysts[1]! });
    const second = await takeSlot({ url, token: analysts[0]!, maxWaitMs: 5_000 });
    await sleep(50);
    expect([first.signal.aborted, other.signal.aborted, second.signal.aborted]).toEqual([true, false, false]);
    // Still two held: a third seat waits.
    await expect(takeSlot({ url, token: analysts[2]!, maxWaitMs: 200 })).rejects.toThrow("no harness slot");
    other.release();
    second.release();
  }, 30_000);
});

describe("a slot is freed when its holder dies", () => {
  test("a killed process frees its slot for the next seat", async () => {
    const { url } = await proxy({ harnessSlots: 1, harnessJudgeSlots: 0 });
    const src = `import { takeSlot } from ${JSON.stringify(join(import.meta.dir, "../../agent/participant/harness-slot.ts"))};
      await takeSlot({ url: ${JSON.stringify(url)}, token: ${JSON.stringify(analysts[0])} }); console.log("held"); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["-e", src], { stdio: ["ignore", "pipe", "ignore"] });
    children.push(child);
    await new Promise<void>((r) => child.stdout.on("data", (c: Buffer) => { if (c.toString().includes("held")) r(); }));
    let got = false;
    const next = takeSlot({ url, token: analysts[1]!, maxWaitMs: 20_000 }).then((s) => { got = true; return s; });
    await sleep(300);
    expect(got).toBe(false);
    child.kill("SIGKILL");
    (await next).release();
    expect(got).toBe(true);
  }, 60_000);
});

describe("the proxy stops", () => {
  test("the holder's run is killed, and a seat with no proxy fails in bounded time and never runs", async () => {
    const { p, url } = await proxy();
    const workspace = dir();
    const executable = join(workspace, "opencode");
    writeFileSync(executable, "#!/bin/sh\nexec sleep 25\n", { mode: 0o755 });
    setTimeout(() => void p.close(), 500);
    const result = await withSlot({ url, token: analysts[0]! }, {}, (signal) => runHarness({ workspace, model: "m", apiKey: "a-model-key", prompt: "p", skillsPath: workspace, skills: [], timeoutMs: 24_000, executable, signal: signal! }));
    expect(result.status).toBe("crashed");
    expect(result.stderr).toContain("lost its harness slot");
    let ran = false;
    const started = Date.now();
    await expect(withSlot({ url, token: analysts[1]! }, { unreachableMs: 300 }, async () => { ran = true; })).rejects.toThrow("the run did not start");
    expect({ ran, bounded: Date.now() - started < 10_000 }).toEqual({ ran: false, bounded: true });
  }, 30_000);

  test("a waiting seat reaches the proxy again after a restart", async () => {
    const { p, url } = await proxy({ harnessSlots: 1, harnessJudgeSlots: 0 });
    const held = await takeSlot({ url, token: analysts[0]! });
    const next = takeSlot({ url, token: analysts[1]!, maxWaitMs: 20_000 });
    await sleep(100);
    await p.close();
    await proxy({ harnessSlots: 1, harnessJudgeSlots: 0 }, p.port);
    (await next).release();
    expect(held.signal.aborted).toBe(true);
  }, 30_000);
});

describe("a take", () => {
  const config = (url: string, over: Partial<ParticipantConfig> = {}): ParticipantConfig => ({
    apiUrl: "http://127.0.0.1:9", name: "a1", kind: "agent", memberId: "m-a1", token: "bearer",
    identity: { publicKeyB64: "p", privateJwk: {} } as unknown as ParticipantConfig["identity"],
    modelKey: "key", inferenceUrl: "https://models.example/v1", inferenceWireId: "kimi-k3",
    takeCommand: ["/bin/sh", "-c", "echo done"], pollIntervalMs: 1_000, takeTimeoutMs: 1_500, workspaceRoot: dir(),
    harness: true, egress: { url, token: analysts[0]! }, ...over,
  });
  const work = { sessionId: "11111111-1111-4111-8111-111111111111", subjectId: "robotmoney-allocation", date: "2026-12-22" };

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
    setTimeout(() => void p.close(), 500);
    const outcome = await runTake(config(url, { takeCommand: ["/bin/sh", "-c", "sleep 30"], takeTimeoutMs: 25_000 }), work);
    expect(outcome.reason).toContain("lost its harness slot");
    expect(outcome.durationMs).toBeLessThan(15_000);
  }, 30_000);

  /** The real harness entrypoint on a stub OpenCode that spends 1500 tokens, calls a tool and then hangs. */
  const spending = (url: string, over: Partial<ParticipantConfig> = {}): { cfg: ParticipantConfig; alive: () => boolean } => {
    const box = dir();
    const bin = join(box, "opencode");
    writeFileSync(bin, `#!/bin/sh\necho $$ > ${box}/pid\nprintf '%s\\n' '{"type":"tool_use","part":{"type":"tool","tool":"bash"}}' '{"type":"step_finish","part":{"tokens":{"input":1000,"output":500}}}'\nexec sleep 60\n`, { mode: 0o755 });
    const skills = dir();
    for (const s of HARNESS_SKILLS.analyst) {
      mkdirSync(join(skills, s));
      writeFileSync(join(skills, s, "SKILL.md"), "# skill\n");
    }
    const alive = () => { try { process.kill(Number(readFileSync(join(box, "pid"), "utf8")), 0); return true; } catch { return false; } };
    return { alive, cfg: config(url, { persona: loadPersona("evenfold"), skillsPath: skills, takeCommand: ["/usr/bin/env", `RM_HARNESS_BIN=${bin}`, `RM_SDK_PATH=${join(import.meta.dir, "..", "..", "..", "packages", "analyst-sdk")}`, "bun", "run", join(import.meta.dir, "..", "..", "agent", "participant", "agent-harness.ts")], ...over }) };
  };

  test("a timed-out run is a timeout and reports what it spent, so the daily cap counts it", async () => {
    const { url } = await proxy();
    const { cfg, alive } = spending(url, { takeTimeoutMs: 16_000 });
    const outcome = await runTake(cfg, work);
    expect(outcome).toMatchObject({ oneShot: "timeout", submission: null, usage: { totalTokens: 1_500, toolCalls: 1 } });
    expect(outcome.usage!.wallMs!).toBeLessThan(16_000);
    expect(alive()).toBe(false);
  }, 40_000);

  test("a run killed for a lost slot reports what it spent", async () => {
    const { p, url } = await proxy();
    const { cfg, alive } = spending(url, { takeTimeoutMs: 60_000 });
    const taking = runTake(cfg, work);
    for (let i = 0; i < 400 && !alive(); i += 1) await Bun.sleep(50);
    await Bun.sleep(500);
    await p.close();
    const outcome = await taking;
    expect(outcome.reason).toContain("lost its harness slot");
    expect(outcome.usage).toMatchObject({ totalTokens: 1_500 });
    expect(alive()).toBe(false);
  }, 60_000);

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

describe("judges", () => {
  /** Virtual time: ten analysts of two 900 s runs each at 0 s, two judges at 1 s. Returns each judge's wait. */
  const judgeWaits = (judgeSlots: number): { waits: number[]; analystsDone: number } => {
    const slots = new HarnessSlots(HARNESS_SLOTS, judgeSlots);
    const events: Array<{ at: number; run: () => void }> = [];
    let now = 0;
    let analystsDone = 0;
    const waits: number[] = [];
    const analyst = (id: string, left: number): void => {
      const leave = slots.enter(id, false, () => events.push({ at: now + 900, run: () => {
        leave();
        analystsDone = now;
        if (left > 1) analyst(id, left - 1);
      } }), () => {});
    };
    analysts.forEach((a) => analyst(a, 2));
    events.push({ at: 1, run: () => judges.forEach((j) => {
      const leave = slots.enter(j, true, () => {
        waits.push(now - 1);
        events.push({ at: now + 900, run: () => leave() });
      }, () => {});
    }) });
    while (events.length > 0) {
      events.sort((a, b) => a.at - b.at);
      const e = events.shift()!;
      now = e.at;
      e.run();
    }
    return { waits, analystsDone };
  };

  test("with two slots of their own no judge waits; priority alone would cost one 899 s of a 900 s window", () => {
    expect(judgeSlotsFor(HARNESS_SLOTS, 2)).toBe(2);
    expect(judgeWaits(2)).toEqual({ waits: [0, 0], analystsDone: 9_000 });
    expect(judgeWaits(0).waits).toEqual([899, 899]);
  });

  test("a persona judge runs its harness inside a slot, and refuses when none is free before its deadline", async () => {
    const { url } = await proxy({ harnessSlots: 1, harnessJudgeSlots: 0 });
    const cfg = {
      apiUrl: "http://127.0.0.1:9", token: "b", memberId: "j", name: "ledgerlaw", endpoint: "https://models.example/v1", apiKey: "k", timeoutMs: 1_000, reconnectMs: 1,
      seatModel: "claude-sonnet-5-6", persona: loadPersona("ledgerlaw"), skillsPath: "/skills", egress: { url, token: judges[0]! },
    } as unknown as JudgeClientConfig;
    const pending = (ms: number) => ({ sessionId: "s", subjectId: "robotmoney-allocation", date: "2026-12-22", judgingDeadlineAt: new Date(Date.now() + ms).toISOString(), judgingRequestedAt: null, input: { takes: [] } }) as unknown as PendingJudging;
    let signalled = false;
    const harness = (async (o: HarnessRunOptions) => {
      signalled = o.signal !== undefined;
      return { status: "timeout", exitCode: null, stderr: "", durationMs: 1, report: { texts: [], toolCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 } };
    }) as unknown as typeof runHarness;
    const ok = await judgeOne(cfg, pending(20_000), { runHarnessImpl: harness });
    expect({ signalled, kind: ok.kind }).toEqual({ signalled: true, kind: "refused" });
    const held = await takeSlot({ url, token: analysts[0]! });
    signalled = false;
    const late = await judgeOne(cfg, pending(300), { runHarnessImpl: harness });
    expect(signalled).toBe(false);
    // A judge that gets its slot late is given only the time left, or does not start.
    held.release();
    const given: number[] = [];
    const timed = (async (o: HarnessRunOptions) => { given.push(o.timeoutMs); return harness(o); }) as unknown as typeof runHarness;
    await judgeOne({ ...cfg, timeoutMs: 900_000 }, pending(100_000), { runHarnessImpl: timed });
    expect(given[0]!).toBeLessThanOrEqual(85_000);
    expect(given[0]!).toBeGreaterThan(60_000);
    expect(JSON.stringify(await judgeOne({ ...cfg, timeoutMs: 900_000 }, pending(20_000), { runHarnessImpl: timed }))).toContain("too_late:");
    expect(given).toHaveLength(1);
    expect(JSON.stringify(late)).toContain("no harness slot");
    held.release();
  }, 30_000);
});

describe("the rendering", () => {
  const entry = (kind: "agent" | "judge", name: string, persona?: string): RosterEntry => ({
    kind, name,
    credential: { memberId: `m-${name}`, publicKeyB64: `pub-${name}`, privateJwk: { kty: "OKP", d: "d" }, bearer: `bearer-${name}`, modelKey: `zen-${name}`, ...(persona ? { persona } : {}) },
  });
  const rendered = renderParticipantServices([entry("agent", "athena"), entry("agent", "evenfold", "evenfold"), entry("judge", "ledgerlaw", "ledgerlaw"), entry("judge", "touchstone", "touchstone"), entry("judge", "themis")], {
    instance: "t", envDir: "/env", apiUrl: "http://api:8787", inference: { wireId: "deepseek-v4.1-flash", baseUrl: "https://zen.example/v1" }, image: "img",
  });
  test("each house seat container has the memory limit with no swap beside it, and the other seats have none", () => {
    const limits = Object.fromEntries(Object.entries(rendered.compose.services).map(([k, s]) => [k, [s.mem_limit, s.memswap_limit, s.oom_score_adj]]));
    const capped = [HOUSE_SEAT_MEM_LIMIT, HOUSE_SEAT_MEM_LIMIT, 500];
    const none = [undefined, undefined, undefined];
    expect(HOUSE_SEAT_MEM_LIMIT).toBe("1536m");
    expect(limits).toEqual({ "participant-agent-athena": none, "participant-agent-evenfold": capped, "participant-judge-ledgerlaw": capped, "participant-judge-touchstone": capped, "participant-judge-themis": none, "egress-proxy": none });
    expect(rendered.compose.services["participant-agent-evenfold"]!.restart).toBe("unless-stopped");
  });
  test("the proxy is given four slots, one of them kept per persona judge", () => {
    const env = Object.fromEntries(rendered.envFiles["/env/t.egress-proxy.env"]!.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 2, -1)]));
    expect(readEgressConfig(env).config).toMatchObject({ harnessSlots: 4, harnessJudgeSlots: 2 });
    expect(() => readEgressConfig({ ...env, RM_EGRESS_HARNESS_JUDGE_SLOTS: "4" })).toThrow("leave the analysts a slot");
    expect(readEgressConfig({ RM_EGRESS_API_ORIGIN: "http://api:8787" }).config.harnessSlots).toBe(4);
  });
});
