// What a run spent is counted when it is stopped early (issue 1974): the real harness entrypoint on a stub OpenCode, stopped
// by its timeout and by a lost slot.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HARNESS_SKILLS } from "../../agent/participant/agent-harness.ts";
import type { ParticipantConfig } from "../../agent/participant/main.ts";
import { loadPersona } from "../../agent/participant/personas.ts";
import { runTake } from "../../agent/participant/take-runner.ts";
import { cleanup, config, dir, proxy, work } from "../support/harness-slot-proxy.ts";

afterEach(cleanup);

describe("a take", () => {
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
    const { cfg, alive } = spending(url, { takeTimeoutMs: 12_000 });
    const outcome = await runTake(cfg, work);
    expect(outcome).toMatchObject({ oneShot: "timeout", submission: null, usage: { totalTokens: 1_500, toolCalls: 1 } });
    expect(outcome.usage!.wallMs!).toBeLessThan(12_000);
    expect(alive()).toBe(false);
  }, 40_000);

  test("a run killed for a lost slot reports what it spent", async () => {
    const { p, url } = await proxy();
    const { cfg, alive } = spending(url, { takeTimeoutMs: 60_000 });
    const taking = runTake(cfg, work);
    for (let i = 0; i < 400 && !alive(); i += 1) await Bun.sleep(50);
    await Bun.sleep(500);
    // The proxy comes back, as after a restart, so the failed take's own key check gets its answer at once.
    await p.close();
    await proxy({}, p.port);
    const outcome = await taking;
    expect(outcome.reason).toContain("lost its harness slot");
    expect(outcome.usage).toMatchObject({ totalTokens: 1_500 });
    expect(alive()).toBe(false);
  }, 60_000);
});
