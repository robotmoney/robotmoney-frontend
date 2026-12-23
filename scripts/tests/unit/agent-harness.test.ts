// The agent harness a house seat runs (scripts/agent/participant/agent-harness.ts;
// house swarm seats spec §2, §5.3, §5.4; D104 items 1 and 4; issue 1913).
//
// The tests pin behaviour, not the binary: OpenCode is replaced by a stub
// "model" — a shell script that speaks OpenCode's `--format json` events — so
// the harness's real argv, config, env, skills link, tool-call rule and token
// report are executed.
//
// Cost class `unit`: child processes in temp directories, no Docker, no network.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildHarnessConfig,
  HARNESS_DENIED_TOOLS,
  HARNESS_SKILLS,
  readHarnessEvents,
  runHarness,
  runTakeHarness,
  skipPluginInstall,
} from "../../agent/participant/agent-harness.ts";
import { TAKE_SECTIONS } from "../../agent/participant/take-sections.ts";
import { renderParticipantServices, SKILLS_MOUNT } from "../../lib/participant-compose.ts";
import { MODEL_FAMILIES, resolveAgentModel } from "../../lib/model-registry.ts";
import { PERSONA_DIR } from "../../agent/participant/personas.ts";
import type { RosterEntry } from "../../lib/swarm/credential-file.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "rm-harness-"));
  dirs.push(d);
  return d;
};

/** A skills root holding every skill a harness role needs. */
function skillsRoot(): string {
  const root = dir();
  for (const skill of new Set([...HARNESS_SKILLS.analyst, ...HARNESS_SKILLS.judge])) {
    mkdirSync(join(root, skill));
    writeFileSync(join(root, skill, "SKILL.md"), `# ${skill}\n`);
  }
  return root;
}

/**
 * A stub OpenCode: records its argv, env and config, then emits the events a
 * run with `toolCalls` tool calls would, and (when `draft`) writes draft.json
 * in its working directory as a tool-using agent would.
 */
function stubOpenCode(markers: string, opts: { toolCalls: number; draft?: Record<string, unknown>; exit?: number }): string {
  const bin = join(markers, "opencode");
  const events: string[] = [JSON.stringify({ type: "step_start", part: { type: "step-start" } })];
  for (let i = 0; i < opts.toolCalls; i++) events.push(JSON.stringify({ type: "tool_use", part: { type: "tool", tool: "bash", state: { status: "completed" } } }));
  events.push(JSON.stringify({ type: "text", part: { type: "text", text: "done" } }));
  events.push(JSON.stringify({ type: "step_finish", part: { type: "step_finish", tokens: { input: 900, output: 200, reasoning: 50, cache: { read: 5000, write: 40 } }, cost: 0.0012 } }));
  events.push(JSON.stringify({ type: "step_finish", part: { type: "step_finish", tokens: { input: 300, output: 100, reasoning: 0 }, cost: 0.0003 } }));
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" > '${markers}/argv'`,
      `env > '${markers}/env'`,
      `cp "$OPENCODE_CONFIG" '${markers}/config.json'`,
      `pwd > '${markers}/cwd'`,
      ...(opts.draft ? [`printf '%s' '${JSON.stringify(opts.draft)}' > draft.json`, "mkdir -p sections", ...TAKE_SECTIONS.map((s) => `echo 'A line.' > sections/${s.file}`)] : []),
      ...events.map((e) => `printf '%s\\n' '${e}'`),
      `exit ${opts.exit ?? 0}`,
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe("the seat's OpenCode config", () => {
  const config = buildHarnessConfig({ model: "kimi-k3", baseUrl: "https://opencode.ai/zen/v1" });
  const permission = config.permission as Record<string, string>;

  test("denies every web-fetch and web-search tool", () => {
    for (const tool of ["webfetch", "websearch", "codesearch"]) expect(permission[tool]).toBe("deny");
    for (const tool of HARNESS_DENIED_TOOLS) expect(permission[tool]).toBe("deny");
  });

  test("holds no `\"*\": \"allow\"`: the default is deny", () => {
    expect(permission["*"]).toBe("deny");
    expect(JSON.stringify(config)).not.toContain('"*":"allow"');
  });

  test("limits edits to the workspace: no directory outside it", () => {
    expect(permission.external_directory).toBe("deny");
    expect(permission.edit).toBe("allow");
  });

  test("runs the seat's model, on Zen's namespace", () => {
    expect(config.model).toBe("opencode/kimi-k3");
    expect(config.autoupdate).toBe(false);
  });

  test("declares every tool-calling member, with tool calling, limits and prices (issue 1974)", () => {
    for (const [family, f] of Object.entries(MODEL_FAMILIES)) {
      expect(Object.keys(f.harness ?? {}).sort(), family).toEqual([...(f.toolCalling ?? [])].sort());
      for (const member of f.toolCalling ?? []) {
        const id = f.models[member]!;
        // An analyst's wire id and a judge's model reach the harness as the bare id; the prefixed form declares the same.
        for (const model of [id, resolveAgentModel({ AGENT_MODEL: `${family}/${member}` })]) {
          const { provider } = buildHarnessConfig({ model, baseUrl: "https://opencode.ai/zen/v1" }) as { provider: { opencode: { models: Record<string, any>; options: unknown } } };
          expect(Object.keys(provider.opencode.models), model).toEqual([id]);
          const declared = provider.opencode.models[id];
          expect(declared, model).toMatchObject({ tool_call: true });
          for (const n of [declared.limit.context, declared.limit.output, declared.cost.input, declared.cost.output, declared.cost.cache_read]) expect(n, model).toBeGreaterThan(0);
          expect(provider.opencode.options).toEqual({ baseURL: "https://opencode.ai/zen/v1" });
        }
      }
    }
    expect(resolveAgentModel({ AGENT_MODEL: "deepseek/v4-flash" })).toBe("opencode/deepseek-v4.1-flash");
  });
});

describe("OpenCode's own npm install (issue 1974)", () => {
  test("both of a run's config directories hold what makes OpenCode skip it, and the skills stay", async () => {
    const workspace = dir();
    const r = await runHarness({ workspace, model: "kimi-k3", apiKey: "k", prompt: "p", skillsPath: skillsRoot(), skills: ["analyst-sdk"], timeoutMs: 20_000, executable: stubOpenCode(dir(), { toolCalls: 1 }) });
    expect(r.status).toBe("ok");
    for (const d of [join(workspace, ".opencode"), join(workspace, ".config", "opencode")]) {
      expect(existsSync(join(d, "node_modules")), d).toBe(true);
      expect(JSON.parse(readFileSync(join(d, "package-lock.json"), "utf8")).packages[""].dependencies, d).toHaveProperty("@opencode-ai/plugin");
    }
    expect(existsSync(join(workspace, ".opencode", "skill", "analyst-sdk", "SKILL.md"))).toBe(true);
    expect(() => skipPluginInstall(workspace)).not.toThrow();
  });
});

describe("the seat's skills are mounted read-only", () => {
  const entry = (persona: string, kind: "agent" | "judge" = "agent"): RosterEntry => ({
    name: persona,
    kind,
    credential: { memberId: `m-${persona}`, publicKeyB64: "p", privateJwk: { d: "x" }, bearer: `b-${persona}`, modelKey: "k", persona, dailyTokenCap: 1000 },
  });
  const options = (skills: string) => ({
    instance: "rm_t",
    envDir: dir(),
    apiUrl: "http://api:8787",
    inference: { wireId: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/v1" },
    image: "img",
    skillsRoot: skills,
  });

  test("a harness seat gets each skill directory bind-mounted read-only; a persona with no optimizers gets none", () => {
    const skills = skillsRoot();
    const personaDir = dir();
    const athena = JSON.parse(readFileSync(join(PERSONA_DIR, "athena.json"), "utf8"));
    writeFileSync(join(personaDir, "a1.json"), JSON.stringify({ ...athena, handle: "a1", optimizers: ["naive"] }));
    writeFileSync(join(personaDir, "athena.json"), JSON.stringify(athena));
    const rendered = renderParticipantServices([entry("a1"), entry("athena")], { ...options(skills), personaDir });
    const harness = rendered.compose.services["participant-agent-a1"]!;
    // The skills read-only, and nothing else: no archive copy, volume or refresh (issue 1974).
    expect(harness.volumes).toEqual([
      ...HARNESS_SKILLS.analyst.map((skill) => ({ type: "bind" as const, source: join(skills, skill), target: `${SKILLS_MOUNT}/${skill}`, read_only: true as const })),
    ]);
    expect(rendered.compose.volumes).toBeUndefined();
    expect(rendered.envFiles[harness.env_file[0]!]).not.toContain("RM_ARCHIVE_PATH");
    expect(rendered.envFiles[harness.env_file[0]!]).toContain(`RM_SKILLS_PATH='${SKILLS_MOUNT}'`);
    expect(rendered.compose.services["participant-agent-athena"]?.volumes).toBeUndefined();
  });

  test("each shipped persona judge gets its three skills read-only and no archive volume (issue 1959)", () => {
    const skills = skillsRoot();
    const seat = (name: string, model: string): RosterEntry => ({ ...entry(name, "judge"), credential: { ...entry(name, "judge").credential, model } });
    const rendered = renderParticipantServices([seat("ledgerlaw", "kimi/k3"), seat("touchstone", "claude/sonnet-5-6")], options(skills));
    expect(rendered.refused).toEqual([]);
    for (const name of ["ledgerlaw", "touchstone"]) {
      const service = rendered.compose.services[`participant-judge-${name}`]!;
      expect(service.volumes).toEqual(
        ["swarm-onboarding", "house-judge-scoring", "analyst-sdk"].map((skill) => ({ type: "bind" as const, source: join(skills, skill), target: `${SKILLS_MOUNT}/${skill}`, read_only: true as const })),
      );
      expect(rendered.envFiles[service.env_file[0]!]).not.toContain("RM_ARCHIVE_PATH");
    }
    expect(rendered.compose.volumes).toBeUndefined();
  });
});

describe("runHarness and the take one-shot, on a stub model", () => {
  test("a character cut in two between two writes of the harness is read whole", async () => {
    const ws = mkdtempSync(join(tmpdir(), "split-"));
    try {
      const bin = join(ws, "opencode");
      writeFileSync(bin, `#!/bin/bash\nprintf '{"type":"text","part":{"type":"text","text":"caf\\xc3'; sleep 0.3; printf '\\xa9"}}\\n'\n`, { mode: 0o755 });
      const r = await runHarness({ workspace: ws, model: "kimi-k3", apiKey: "k", baseUrl: "http://127.0.0.1:1", prompt: "p", skillsPath: ws, skills: [], timeoutMs: 10_000, executable: bin });
      expect(r.report.texts).toEqual(["caf\u00e9"]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  const baseEnv = (workspace: string, skills: string): Record<string, string> => ({
    RM_WORKSPACE: workspace,
    RM_PERSONA: "athena",
    RM_INFERENCE_WIRE_ID: "kimi-k3",
    RM_INFERENCE_KEY: "seat-key-0123456789",
    RM_INFERENCE_URL: "http://model.test/v1",
    RM_API_URL: "http://api:8787",
    RM_MEMBER_ID: "m-a1",
    RM_MEMBER_NAME: "a1",
    RM_SESSION_ID: "s-1",
    RM_SUBJECT_ID: "robotmoney-allocation",
    RM_SESSION_DATE: "2026-12-17",
    RM_SKILLS_PATH: skills,
    // The analyst SDK the harness links into the workspace (issue 1914).
    RM_SDK_PATH: join(import.meta.dir, "..", "..", "..", "packages", "analyst-sdk"),
    HTTPS_PROXY: "http://run-r1:tok@egress-proxy:3128",
  });

  async function captured(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void err.push(a.join(" "));
    try {
      return { code: await fn(), out: out.join("\n"), err: err.join("\n") };
    } finally {
      console.log = log;
      console.error = error;
    }
  }

  test("a run that makes no tool call prints no draft, exits non-zero, and still reports its spend", async () => {
    const workspace = dir();
    const markers = dir();
    const bin = stubOpenCode(markers, { toolCalls: 0, draft: { memberId: "m-a1", stance: "neutral" } });
    const r = await captured(() => runTakeHarness(baseEnv(workspace, skillsRoot()), bin));
    expect(r.code).toBe(3);
    expect(r.out).not.toContain("RM_TAKE_DRAFT");
    expect(r.err).toContain("no tool call");
    expect(r.out).toContain('RM_TAKE_USAGE {"model":"kimi-k3","inputTokens":6240,"outputTokens":350,"totalTokens":6590,"costUsd":0.0015,"toolCalls":0}');
  });

  test("a run that calls tools and writes a draft hands that draft on, with its tokens and tool calls", async () => {
    const workspace = dir();
    const markers = dir();
    const skills = skillsRoot();
    const draft = { memberId: "m-a1", date: "2026-12-17", subjectId: "robotmoney-allocation", stance: "neutral", confidence: 0.6, body: "a text in the draft is not used" };
    const bin = stubOpenCode(markers, { toolCalls: 3, draft });
    const r = await captured(() => runTakeHarness(baseEnv(workspace, skills), bin));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`RM_TAKE_DRAFT ${JSON.stringify({ ...draft, body: TAKE_SECTIONS.map((s) => `${s.heading}\nA line.`).join("\n\n") })}`);
    expect(r.out).toContain('"toolCalls":3');
    // OpenCode ran in the workspace, on the seat's model, with JSON events.
    expect(readFileSync(join(markers, "cwd"), "utf8").trim()).toBe(workspace);
    const argv = readFileSync(join(markers, "argv"), "utf8").split("\n");
    expect(argv.slice(0, 5)).toEqual(["run", "--model", "opencode/kimi-k3", "--format", "json"]);
    expect(argv).not.toContain("--auto");
    // Its config is the seat config: web tools denied, no allow-all.
    const config = JSON.parse(readFileSync(join(markers, "config.json"), "utf8"));
    expect(config.permission.webfetch).toBe("deny");
    expect(config.permission["*"]).toBe("deny");
    // The skills are linked into the workspace from the read-only mount.
    for (const skill of HARNESS_SKILLS.analyst) {
      const link = join(workspace, ".opencode", "skill", skill);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe(join(skills, skill));
    }
  });

  test("OpenCode's env holds the seat key and the proxy, and no bearer or signing key", async () => {
    const workspace = dir();
    const markers = dir();
    const bin = stubOpenCode(markers, { toolCalls: 1, draft: { memberId: "m-a1" } });
    await captured(() => runTakeHarness({ ...baseEnv(workspace, skillsRoot()), RM_MEMBER_TOKEN: "bearer-xyz", RM_MEMBER_IDENTITY: '{"d":"secret"}' }, bin));
    const env = readFileSync(join(markers, "env"), "utf8");
    expect(env).toContain("OPENCODE_API_KEY=seat-key-0123456789");
    expect(env).toContain(`HOME=${workspace}`);
    expect(env).toContain("HTTPS_PROXY=http://run-r1:tok@egress-proxy:3128");
    expect(env).not.toContain("bearer-xyz");
    expect(env).not.toContain("RM_MEMBER_IDENTITY");
    expect(env).not.toContain("RM_MEMBER_TOKEN");
  });

  test("a missing skill directory stops the run naming the skill", async () => {
    const empty = dir();
    await expect(runHarness({ workspace: dir(), model: "m", apiKey: "k", prompt: "p", skillsPath: empty, skills: ["swarm-onboarding"], timeoutMs: 5_000, executable: "/bin/true" }))
      .rejects.toThrow(/skill "swarm-onboarding" has no SKILL.md/);
  });

  test("a run past its wall clock is a timeout and its process group is killed", async () => {
    const markers = dir();
    const bin = join(markers, "opencode");
    writeFileSync(bin, "#!/bin/sh\nsleep 30 &\necho $! > '" + markers + "/child'\nwait\n");
    chmodSync(bin, 0o755);
    const result = await runHarness({ workspace: dir(), model: "m", apiKey: "k", prompt: "p", skillsPath: skillsRoot(), skills: [], timeoutMs: 300, executable: bin });
    expect(result.status).toBe("timeout");
    const child = Number(readFileSync(join(markers, "child"), "utf8"));
    await new Promise((r) => setTimeout(r, 300));
    let alive = true;
    try {
      process.kill(child, 0);
      const stat = `/proc/${child}/stat`;
      if (existsSync(stat) && /\) Z /.test(readFileSync(stat, "utf8"))) alive = false;
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });
});

describe("readHarnessEvents", () => {
  test("counts tool calls, sums tokens over steps, and keeps the assistant's words", () => {
    const report = readHarnessEvents([
      '{"type":"tool_use","part":{"type":"tool","tool":"read","state":{"status":"completed","input":{"filePath":"a"},"output":"1: x"}}}',
      '{"type":"tool_use","part":{"type":"tool","tool":"read","state":{"status":"error","input":{"filePath":"b"},"error":"File not found"}}}',
      "not json",
      '{"type":"text","part":{"type":"text","text":"hello"}}',
      '{"type":"step_finish","part":{"tokens":{"input":10,"output":5,"reasoning":1},"cost":0.5}}',
    ].join("\n"));
    expect(report).toEqual({ toolCalls: 2, inputTokens: 10, outputTokens: 6, totalTokens: 16, costUsd: 0.5, steps: 1, texts: ["hello"], toolOutputs: [{ tool: "read", input: { filePath: "a" }, output: "1: x" }] });
  });

  test("red: cached tokens count once, so the total is the one OpenCode reports for the run (issue 1974)", () => {
    // Constructed numbers in the shape OpenCode 1.18.1 emits: its five parts do not overlap, and `total` is their sum.
    const steps = [
      { total: 1160, input: 20, output: 30, reasoning: 10, cache: { read: 0, write: 1100 } },
      { total: 1250, input: 15, output: 25, reasoning: 10, cache: { read: 1100, write: 100 } },
    ];
    const report = readHarnessEvents(steps.map((tokens) => JSON.stringify({ type: "step_finish", part: { type: "step-finish", tokens, cost: 0.001 } })).join("\n"));
    expect(report.totalTokens).toBe(steps[0]!.total + steps[1]!.total);
    expect(report).toMatchObject({ inputTokens: 2335, outputTokens: 75, steps: 2 });
  });
});
