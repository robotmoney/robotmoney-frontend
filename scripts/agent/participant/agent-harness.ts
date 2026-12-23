#!/usr/bin/env bun
// THE AGENT HARNESS: the one-shot a house seat runs instead of a single
// completion call (house swarm seats spec §2; D104 items 1, 4 and 8; issue 1913).
//
// A harness seat is an analyst whose persona lists `optimizers`, or a judge
// whose persona has a `judgeBlock` (personas.ts `runsHarness`). For a take, the
// take runner starts this file as its one-shot in the fresh per-attempt
// workspace; for a persona judge, judge-client.ts calls `runHarness` itself.
// Either way it runs OpenCode, the repo's own harness, on the seat's model:
//
//   - The seat's OpenCode config DENIES every web-fetch and web-search tool,
//     keeps file edits inside the workspace (`external_directory: deny`) and
//     never grants `"*": "allow"`. That map is the second line; the boundary
//     is the egress proxy (§5.3) and the env rule (§5.4), because a seat that
//     may run `bun` can run any code.
//   - The seat's skill directories are mounted read-only into the container
//     (participant-compose.ts) and linked into the workspace for OpenCode.
//   - The run's tokens and tool calls are read off OpenCode's own `--format
//     json` events and printed as one `RM_TAKE_USAGE` line.
//   - A run that made NO tool call is a failed run: nothing is filed (D53).
//
// Swap the harness by swapping this module; the tests pin the behaviour, not
// the binary. It ships in the participant image, so it imports only node
// builtins, the contract, the model registry and its own directory.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOST_SLOT } from "./harness-slot.ts";
import { INFERENCE_KEY_ENV, INFERENCE_URL_ENV, INFERENCE_WIRE_ID_ENV, SKILLS_PATH_ENV, TAKE_DRAFT_TAG, TAKE_USAGE_TAG, ARCHIVE_PATH_ENV, GATE_REFUSAL_ENV, GATE_REFUSAL_MAX_CHARS, HARNESS_TIMEOUT_EXIT, parseDraftLine } from "./take-runner.ts";
import { harnessModels } from "../../lib/model-registry.ts";
import { loadPersona, type HousePersona, type PersonaRole } from "./personas.ts";
import { handOverWorkspace, reclaimWorkspace, spawnIdentity, type RunAs } from "./run-as.ts";

/** The one-shot argv a harness analyst runs per take (resolved against /app by the take runner). */
export const HARNESS_COMMAND: readonly string[] = Object.freeze(["bun", "run", "scripts/agent/participant/agent-harness.ts"]);

/**
 * The skills each harness role is given, by directory name under the skills
 * mount. An analyst's two (issue 1914: analyst-sdk and house-analyst-session)
 * join the two that existed; it gets no regime-recheck, because it has no copy
 * of the served run (issue 1974). A persona judge scores with
 * house-judge-scoring and tests claims with analyst-sdk (issue 1959). A missing
 * one stops the seat's container at boot (main.ts).
 */
export const HARNESS_SKILLS: Readonly<Record<PersonaRole, readonly string[]>> = Object.freeze({
  analyst: Object.freeze(["swarm-onboarding", "robotmoney-regime-read", "analyst-sdk", "house-analyst-session"]),
  judge: Object.freeze(["swarm-onboarding", "house-judge-scoring", "analyst-sdk"]),
});

/** The env name that points the harness at the analyst SDK's package directory (default: the image's own). */
export const SDK_PATH_ENV = "RM_SDK_PATH";
/** Where the image carries the analyst SDK (backend/Dockerfile). */
export const IMAGE_SDK_PATH = "/packages/analyst-sdk";
/** The image's path when it exists, else this checkout's own package (a host run, the tests). */
export const DEFAULT_SDK_PATH = existsSync(join(IMAGE_SDK_PATH, "package.json")) ? IMAGE_SDK_PATH : join(import.meta.dir, "..", "..", "..", "packages", "analyst-sdk");
/** The directory, inside the workspace, the SDK is linked at: `cd analyst-sdk && bun run weighting ...`. */
export const SDK_LINK = "analyst-sdk";

/** The env name a test (or an operator) points the harness at a different OpenCode binary with. */
export const HARNESS_BIN_ENV = "RM_HARNESS_BIN";
/** The file, inside the workspace, an analyst writes its draft to. */
export const HARNESS_DRAFT_FILE = "draft.json";
/** How OpenCode prefixes a Zen model id. */
const ZEN_PREFIX = "opencode/";

/**
 * The tools a seat may never use, whatever OpenCode version names them: every
 * web fetch and web search. Denied explicitly, and the default is deny too.
 */
export const HARNESS_DENIED_TOOLS: readonly string[] = Object.freeze(["webfetch", "websearch", "codesearch", "task"]);

/** The tools a seat uses: read and edit its workspace, run bun and the SDK, read its skills. */
export const HARNESS_ALLOWED_TOOLS: readonly string[] = Object.freeze(["read", "list", "glob", "grep", "edit", "write", "patch", "bash", "skill", "todowrite", "todoread"]);

/**
 * The seat's OpenCode config. Pure. `model` is the wire id (no `opencode/`
 * prefix); `baseUrl` is the inference endpoint the seat's key is spent at. The
 * registry's declaration of the model goes in with it: OpenCode's built-in list
 * lacks it, and the egress proxy refuses the list OpenCode would fetch.
 */
export function buildHarnessConfig(options: { model: string; baseUrl?: string }): Record<string, unknown> {
  const model = options.model.trim();
  if (model === "") throw new Error("the harness needs the seat's model");
  const permission: Record<string, string> = { "*": "deny" };
  for (const tool of HARNESS_ALLOWED_TOOLS) permission[tool] = "allow";
  for (const tool of HARNESS_DENIED_TOOLS) permission[tool] = "deny";
  // Edits and reads stay inside the workspace (OpenCode's cwd). The skills are
  // linked into it, and their mount is read-only underneath.
  permission.external_directory = "deny";
  const own = model.startsWith(ZEN_PREFIX) ? model : `${ZEN_PREFIX}${model}`;
  return {
    $schema: "https://opencode.ai/config.json",
    model: own,
    // Without it OpenCode writes a title on another model of its built-in list, which the egress proxy refuses.
    small_model: own,
    autoupdate: false,
    share: "disabled",
    permission,
    provider: { opencode: { models: harnessModels(model), ...(options.baseUrl ? { options: { baseURL: options.baseUrl } } : {}) } },
  };
}

/**
 * Link each skill directory into the workspace where OpenCode looks for project
 * skills. Throws naming the skill when one is missing: a seat without its
 * skills would run on a guess.
 */
export function linkSkills(workspace: string, skillsPath: string, skills: readonly string[]): string[] {
  const target = join(workspace, ".opencode", "skill");
  mkdirSync(target, { recursive: true });
  const linked: string[] = [];
  for (const name of skills) {
    const source = join(skillsPath, name);
    if (!existsSync(join(source, "SKILL.md"))) throw new Error(`skill "${name}" has no SKILL.md under ${skillsPath}`);
    symlinkSync(source, join(target, name), "dir");
    linked.push(name);
  }
  return linked;
}

/**
 * Link the analyst SDK into the workspace so `bun run` finds its scripts
 * (issue 1914). The link is read-only in effect: the SDK's own files belong to
 * the image. Throws naming the path when the SDK is not there.
 */
export function linkSdk(workspace: string, sdkPath: string): string {
  if (!existsSync(join(sdkPath, "package.json"))) throw new Error(`the analyst SDK is not at ${sdkPath} (no package.json)`);
  const link = join(workspace, SDK_LINK);
  symlinkSync(sdkPath, link, "dir");
  return link;
}

/**
 * Stop OpenCode's own npm install (issue 1814 did it in the member-agent image). On each start OpenCode 1.18.1 installs
 * `@opencode-ai/plugin` into both of a run's config directories, inside its own process: with open internet one take
 * reached 6.6 GB and the kernel killed it. It skips a directory that has a `node_modules` and a lockfile naming the
 * package (packages/core/src/npm.ts `install`). A seat loads no plugin, so the package itself is not needed.
 */
export function skipPluginInstall(workspace: string): void {
  for (const dir of [join(workspace, ".opencode"), join(workspace, ".config", "opencode")]) {
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(join(dir, "package-lock.json"), `${JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { "@opencode-ai/plugin": "*" } } } })}\n`);
  }
}

/** What one harness run reported, read off OpenCode's JSON events. */
export interface HarnessReport {
  toolCalls: number;
  /** Every prompt token, cache reads and writes included. */
  inputTokens: number;
  /** Reasoning included. */
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  /** Steps that reported tokens; 0 means the run reported no spend. */
  steps: number;
  /** Every assistant text part, in order. */
  texts: string[];
}

function finite(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

/**
 * Read OpenCode's `--format json` NDJSON: `tool_use` events are tool calls,
 * `step_finish` events carry the provider's tokens and cost, `text` events the
 * assistant's words. Schema-light: an unreadable line contributes nothing.
 */
export function readHarnessEvents(stdout: string): HarnessReport {
  const report: HarnessReport = { toolCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, steps: 0, texts: [] };
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const part = ev?.part ?? ev;
    if (ev?.type === "tool_use" || part?.type === "tool") report.toolCalls += 1;
    else if (ev?.type === "step_finish") {
      const tokens = part?.tokens ?? {};
      report.steps += 1;
      // OpenCode's five parts do not overlap: it takes the cached tokens out of `input` and the reasoning out of
      // `output` (v1.18.1, packages/opencode/src/session/session.ts getUsage). Their sum is its own total.
      report.inputTokens += finite(tokens.input) + finite(tokens.cache?.read) + finite(tokens.cache?.write);
      report.outputTokens += finite(tokens.output) + finite(tokens.reasoning);
      report.costUsd += finite(part?.cost);
    } else if (ev?.type === "text" && typeof part?.text === "string") report.texts.push(part.text);
  }
  report.totalTokens = report.inputTokens + report.outputTokens;
  report.costUsd = Number(report.costUsd.toFixed(8));
  return report;
}

/** Everything one harness run needs. */
export interface HarnessRunOptions {
  workspace: string;
  /** The seat's model, as the endpoint spells it. */
  model: string;
  apiKey: string;
  baseUrl?: string;
  prompt: string;
  skillsPath: string;
  skills: readonly string[];
  timeoutMs: number;
  /** Env the agent's own tools read: the API, the session, the proxy. Never a bearer or a signing key. */
  passEnv?: Record<string, string>;
  /** The OpenCode binary. Default `opencode` on PATH. */
  executable?: string;
  /** The analyst SDK's package directory, linked into the workspace as `./analyst-sdk` (issue 1914). */
  sdkPath?: string;
  /**
   * The uid and gid OpenCode starts as, when the caller is the root
   * participant (a persona judge). A take's harness is already the run user:
   * the take runner started it as one.
   */
  runAs?: RunAs;
  /** Aborted when the run loses its harness slot (harness-slot.ts) or its runner stops it: the run is killed at once. */
  signal?: AbortSignal;
}

/** The runner stopped this run with a SIGTERM. */
class HarnessStopped extends Error {}

export interface HarnessRunResult {
  status: "ok" | "timeout" | "crashed";
  exitCode: number | null;
  report: HarnessReport;
  stderr: string;
  durationMs: number;
}

/**
 * Run OpenCode once in the workspace, in its own process group, under a
 * wall-clock timeout (SIGTERM, then SIGKILL after 2 s). Returns a status and
 * the run's report; never throws for a failed run.
 */
export async function runHarness(options: HarnessRunOptions): Promise<HarnessRunResult> {
  const started = Date.now();
  const configPath = join(options.workspace, ".opencode-seat.json");
  writeFileSync(configPath, `${JSON.stringify(buildHarnessConfig({ model: options.model, baseUrl: options.baseUrl }), null, 2)}\n`, { mode: 0o600 });
  linkSkills(options.workspace, options.skillsPath, options.skills);
  skipPluginInstall(options.workspace);
  if (options.sdkPath !== undefined) linkSdk(options.workspace, options.sdkPath);
  const model = options.model.startsWith(ZEN_PREFIX) ? options.model : `${ZEN_PREFIX}${options.model}`;
  const args = ["run", "--model", model, "--format", "json", "--title", "house-seat", "--dir", options.workspace, options.prompt];
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: options.workspace,
    OPENCODE_API_KEY: options.apiKey,
    OPENCODE_CONFIG: configPath,
    ...(options.passEnv ?? {}),
  };
  // The run owns the workspace while it runs (its config, its skill links, the
  // prompt), and the participant takes it back when it ends (run-as.ts).
  if (options.runAs !== undefined) handOverWorkspace(options.workspace, options.runAs);
  return new Promise<HarnessRunResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let status: HarnessRunResult["status"] = "ok";
    let settled = false;
    const child = spawn(options.executable ?? "opencode", args, {
      cwd: options.workspace,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...spawnIdentity(options.runAs),
    });
    child.stdout?.on("data", (c: Buffer) => {
      if (stdout.length < 8 * 1024 * 1024) stdout += c.toString();
    });
    child.stderr?.on("data", (c: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += c.toString().split(options.apiKey).join("[redacted]");
    });
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      status = "timeout";
      killGroup(child.pid, "SIGTERM");
      killTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), 2_000);
    }, options.timeoutMs);
    const lost = (): void => {
      status = "crashed";
      stderr += `\n${options.signal?.reason instanceof HarnessStopped ? options.signal.reason.message : LOST_SLOT}`;
      killGroup(child.pid, "SIGKILL");
    };
    if (options.signal?.aborted) lost();
    else options.signal?.addEventListener("abort", lost, { once: true });
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", lost);
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      killGroup(child.pid, "SIGKILL");
      if (options.runAs !== undefined) reclaimWorkspace(options.workspace, options.runAs);
      resolve({ status, exitCode: code, report: readHarnessEvents(stdout), stderr, durationMs: Date.now() - started });
    };
    child.on("error", (err: Error) => {
      stderr += err.message;
      if (status === "ok") status = "crashed";
      finish(null);
    });
    child.on("close", (code: number | null) => {
      if (status === "ok" && code !== 0) status = "crashed";
      finish(code);
    });
  });
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/** The usage line's object for a run (issue 1913): the model, tokens, cost and tool calls. */
export function usageOfRun(model: string, report: HarnessReport): Record<string, unknown> {
  return {
    model,
    inputTokens: report.inputTokens,
    outputTokens: report.outputTokens,
    totalTokens: report.totalTokens,
    ...(report.costUsd > 0 ? { costUsd: report.costUsd } : {}),
    toolCalls: report.toolCalls,
  };
}

/**
 * The analyst's take prompt. Short on purpose: the session skill (issue 1914)
 * carries the procedure. It names the seat, its persona and where to write.
 */
export function harnessTakePrompt(persona: HousePersona, env: { memberId: string; sessionId: string; subjectId: string; date: string }, gateRefusal?: string): string {
  return [
    `You are ${persona.handle}, a house analyst of the Robot Money investment swarm. Your persona, version ${persona.version}:`,
    JSON.stringify(persona),
    "",
    `Session ${env.sessionId}, subject ${env.subjectId}, dated ${env.date}. Your member id is ${env.memberId}.`,
    "Read the brief and the data through the API at $RM_API_URL with your shell tools, follow your skills, and use only the API, the public archive and the analyst SDK's sources: you have no open web.",
    "Follow the skill house-analyst-session step by step: it names every tool, every heading of the body and the shape of the draft. The SDK is linked at ./analyst-sdk. You have no local copy of the archive, so do not try to recheck or replay the regime: the runner records why.",
    `When you are done, write your take as JSON to ./${HARNESS_DRAFT_FILE}: memberId, date, subjectId, stance, confidence, body, weights, the five view fields (optimizer, limitPp, reasoningWeights, feelings, findings), profile, and optimizerParams (the optimizer parameters you ran). The runner checks the draft against its final gate before anything is signed.`,
    ...(gateRefusal === undefined || gateRefusal === ""
      ? []
      : ["", "YOUR PREVIOUS DRAFT WAS REFUSED by the runner's final gate. This is your one retry. Fix every failure named below, write ./draft.json again, and do not repeat the refused draft:", gateRefusal]),
  ].join("\n");
}

/** The draft: `draft.json` in the workspace when the agent wrote one, else the last `RM_TAKE_DRAFT` line in its words. */
export function readHarnessDraft(workspace: string, report: HarnessReport): Record<string, unknown> | null {
  const file = join(workspace, HARNESS_DRAFT_FILE);
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // A draft that does not parse is not a draft.
    }
    return null;
  }
  return parseDraftLine(report.texts.join("\n"));
}

/**
 * The take one-shot: read the env the take runner built (no bearer, no signing
 * key), run the harness on the seat's persona, print the usage line, then the
 * draft. Returns the exit code: 0 with a draft, 3 with no tool call, 4 with no
 * draft, 5 for a failed run, 6 for a timed-out one.
 */
export async function runTakeHarness(env: Record<string, string | undefined>, executable?: string): Promise<number> {
  const need = (key: string): string => {
    const v = (env[key] ?? "").trim();
    if (v === "") throw new Error(`${key} was not handed to the agent harness`);
    return v;
  };
  const workspace = need("RM_WORKSPACE");
  const persona = loadPersona(need("RM_PERSONA"));
  const model = need(INFERENCE_WIRE_ID_ENV);
  const passEnv: Record<string, string> = {};
  for (const key of ["RM_API_URL", "RM_MEMBER_ID", "RM_MEMBER_NAME", "RM_SESSION_ID", "RM_SUBJECT_ID", "RM_SESSION_DATE", "RM_WORKSPACE", SKILLS_PATH_ENV, ARCHIVE_PATH_ENV, "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
    const v = env[key];
    if (v !== undefined && v !== "") passEnv[key] = v;
  }
  // A runner that stops this run sends SIGTERM and waits 2 s: OpenCode dies at once, and its spend is still reported.
  const stop = new AbortController();
  const onTerm = (): void => stop.abort(new HarnessStopped("the runner stopped the run"));
  process.on("SIGTERM", onTerm);
  const result = await runHarness({
    signal: stop.signal,
    workspace,
    model,
    apiKey: need(INFERENCE_KEY_ENV),
    ...((env[INFERENCE_URL_ENV] ?? "").trim() === "" ? {} : { baseUrl: (env[INFERENCE_URL_ENV] as string).trim() }),
    prompt: harnessTakePrompt(persona, { memberId: need("RM_MEMBER_ID"), sessionId: need("RM_SESSION_ID"), subjectId: need("RM_SUBJECT_ID"), date: need("RM_SESSION_DATE") }, (env[GATE_REFUSAL_ENV] ?? "").slice(0, GATE_REFUSAL_MAX_CHARS)),
    sdkPath: (env[SDK_PATH_ENV] ?? "").trim() || DEFAULT_SDK_PATH,
    skillsPath: need(SKILLS_PATH_ENV),
    skills: HARNESS_SKILLS.analyst,
    // The take runner's wall clock is the real ceiling; this one only keeps the
    // group from outliving it.
    timeoutMs: Number.parseInt(env.RM_HARNESS_TIMEOUT_MS ?? "", 10) > 0 ? Number.parseInt(env.RM_HARNESS_TIMEOUT_MS as string, 10) : 3_600_000,
    passEnv,
    executable: executable ?? ((env[HARNESS_BIN_ENV] ?? "").trim() || undefined),
  }).finally(() => process.off("SIGTERM", onTerm));
  // Spend is reported whatever happened: the cap counts a failed run too.
  console.log(`${TAKE_USAGE_TAG} ${JSON.stringify(usageOfRun(model, result.report))}`);
  if (result.status !== "ok") {
    console.error(`the agent harness ${result.status === "timeout" ? "timed out" : `exited ${result.exitCode}`}: ${result.stderr.slice(-400)}`);
    return result.status === "timeout" ? HARNESS_TIMEOUT_EXIT : 5;
  }
  if (result.report.toolCalls === 0) {
    console.error("the agent harness made no tool call; a seat that did not read the API, the archive or the SDK files nothing");
    return 3;
  }
  const draft = readHarnessDraft(workspace, result.report);
  if (!draft) {
    console.error(`the agent harness printed no draft (no ./${HARNESS_DRAFT_FILE} and no ${TAKE_DRAFT_TAG} line)`);
    return 4;
  }
  console.log(`${TAKE_DRAFT_TAG} ${JSON.stringify(draft)}`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await runTakeHarness(process.env));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
