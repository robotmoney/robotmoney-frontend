// The single authoritative map from a short, stable NAME an operator types to
// the exact OpenCode Zen model id we call — and the one env signal that selects
// between them.
//
// ── Why a registry instead of a raw model-id env var ────────────────────────
// Zen's catalogue churns: ids get version-bumped (`kimi-k2.6` → `kimi-k2.7-code`),
// models are retired upstream while still listed (`claude-sonnet-4` answers
// "not supported on the full model list"), and ids are removed outright (the
// whole keyless `-free` tier this registry once listed is gone). Spreading raw
// ids across workflows, compose files, and four call sites means each one rots
// independently and silently.
//
// So the values live HERE, in versioned source, and the environment carries
// only a selector — one signal, not a knob per property. A CI workflow or a
// container says `AGENT_MODEL=deepseek`; which deepseek that is remains a code
// review away, not an `export` someone did months ago.
//
// ── The selector ───────────────────────────────────────────────────────────
//   AGENT_MODEL unset          → DEFAULT_AGENT_MODEL (deepseek's own default)
//   AGENT_MODEL=deepseek       → that family's pinned default member
//   AGENT_MODEL=deepseek/v4-pro→ that exact member
//   AGENT_MODEL=opencode/<id>  → raw escape hatch, straight through unmapped
//
// The escape hatch exists because Zen ships models faster than we review this
// file; it is deliberately the only form that bypasses validation, and it is
// obvious at a glance that it has.
//
// An unknown family or member THROWS, listing what is valid. It never falls
// back to the default — silently running a different model than the one asked
// for is how a benchmark result becomes a lie.

/** Env var selecting the model. One signal; values live in this file. */
export const AGENT_MODEL_ENV = "AGENT_MODEL";
/** How the opencode CLI namespaces every OpenCode Zen model. */
export const ZEN_PREFIX = "opencode/";

/**
 * One model as the seat's OpenCode config declares it (`provider.opencode.models.<id>`). OpenCode 1.18.1's built-in
 * list predates these models, and a seat's egress refuses models.dev, so an undeclared one ends the run with no request.
 * Prices are US dollars per 1M tokens.
 */
export interface HarnessModel {
  name: string;
  family: string;
  release_date: string;
  attachment: boolean;
  reasoning: boolean;
  temperature: boolean;
  tool_call: true;
  interleaved?: { field: "reasoning_content" };
  modalities: { input: string[]; output: string[] };
  limit: { context: number; output: number };
  cost: { input: number; output: number; cache_read: number; cache_write?: number };
  /** The provider SDK the model answers on. OpenCode carries each of these in its binary. */
  provider: { npm: "@ai-sdk/openai-compatible" | "@ai-sdk/anthropic" };
}

export interface ModelFamily {
  /** Member key used when the operator names the family alone. */
  default: string;
  /** Short member name → Zen model id (without the `opencode/` prefix). */
  models: Record<string, string>;
  /**
   * Training cutoff (YYYY-MM-DD) every member of the family is treated as having.
   * A session dated before it is refused (issue 1742). No provider's published
   * cutoff is recorded here, so it is the date the registry first verified the
   * family's newest member, a safe upper bound for all of them. Kept in lockstep with MODEL_CUTOFF_DATES in
   * backend/src/swarm/judge-model-policy.ts by judge-model-policy-matches-registry.test.ts.
   */
  cutoff: string;
  /**
   * Member keys verified for tool calling in the agent harness (D104 item 8;
   * house swarm seats spec §13). Only these may run a house seat. A model is
   * added here once it has run OpenCode tools unaided; the stage acceptance
   * (three consecutive stage sessions whose takes pass the final gate) is the
   * release's check, not this file's. Absent means none.
   */
  toolCalling?: readonly string[];
  /** Each `toolCalling` member's declaration, by member key. Copied from https://models.dev/api.json (`opencode.models`). */
  harness?: Readonly<Record<string, HarnessModel>>;
  /** Why this family's default is what it is. */
  note: string;
}

const VERIFIED_ON = "2026-07-28";
/** claude-sonnet-5-6 first answered a request on this date, so the claude family's bound moved to it. */
const CLAUDE_VERIFIED_ON = "2026-12-22";

// Verified live against Zen on 2026-07-28 with a funded key: every id below
// returned a real completion through the opencode CLI. The exception is
// claude-sonnet-5-6, added 2026-12-22 (issue 1974). Removed on that date, because
// Zen no longer serves them to the house key: kimi-k2.7-code and kimi-k2.6
// ("Model is unavailable"), and claude-sonnet-5 (disabled in the workspace).
export const MODEL_FAMILIES: Record<string, ModelFamily> = {
  deepseek: {
    default: "v4-flash",
    models: { "v4-flash": "deepseek-v4.1-flash", "v4-pro": "deepseek-v4-pro" },
    cutoff: VERIFIED_ON,
    // v4-flash runs the OpenCode onboarding eval's tool calls (e2e-onboarding).
    toolCalling: ["v4-flash"],
    harness: {
      "v4-flash": {
        name: "DeepSeek V4.1 Flash", family: "deepseek-flash", release_date: "2026-12-14",
        attachment: true, reasoning: true, temperature: true, tool_call: true, interleaved: { field: "reasoning_content" },
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 1_000_000, output: 384_000 },
        cost: { input: 0.12, output: 0.48, cache_read: 0.0024 },
        provider: { npm: "@ai-sdk/openai-compatible" },
      },
    },
    note: "Repo default. Fast, cheap ($0.12/$0.48 per 1M, read 2026-12-22), and — unlike the Claude family on Zen — it does NOT refuse the swarm-take persona.",
  },
  kimi: {
    default: "k3",
    models: { k3: "kimi-k3", "k2.5": "kimi-k2.5" },
    cutoff: VERIFIED_ON,
    toolCalling: ["k3"],
    harness: {
      k3: {
        name: "Kimi K3", family: "kimi", release_date: "2026-07-16",
        attachment: true, reasoning: true, temperature: false, tool_call: true, interleaved: { field: "reasoning_content" },
        modalities: { input: ["text", "image", "video"], output: ["text"] },
        limit: { context: 1_048_576, output: 1_048_576 },
        cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3 },
        provider: { npm: "@ai-sdk/openai-compatible" },
      },
    },
    note: "k3 replaced k2.7-code, which Zen stopped serving. The agentic tool-use once recorded here was measured on k2.7-code, not on k3.",
  },
  claude: {
    default: "sonnet-5-6",
    models: { "sonnet-5-6": "claude-sonnet-5-6", "haiku-4-5": "claude-haiku-4-5", "opus-5": "claude-opus-5", "fable-5": "claude-fable-5" },
    cutoff: CLAUDE_VERIFIED_ON,
    toolCalling: ["sonnet-5-6"],
    harness: {
      "sonnet-5-6": {
        name: "Claude Sonnet 5.6", family: "claude-sonnet", release_date: "2026-12-21",
        attachment: true, reasoning: true, temperature: false, tool_call: true,
        modalities: { input: ["text", "image", "pdf"], output: ["text"] },
        limit: { context: 1_000_000, output: 128_000 },
        cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
        provider: { npm: "@ai-sdk/anthropic" },
      },
    },
    note: "CAUTION: Zen's Claude models carry an OpenCode coding-assistant framing that fights persona prompts — haiku-4-5 refused the swarm take outright, the retired sonnet-5 went off-format. Fine for agentic/coding work, unreliable for persona authoring.",
  },
  gpt: {
    default: "5.4",
    models: { "5.4": "gpt-5.4", "5.4-mini": "gpt-5.4-mini", "5.4-nano": "gpt-5.4-nano", "5.5": "gpt-5.5", "5-codex": "gpt-5-codex", "5.3-codex": "gpt-5.3-codex" },
    cutoff: VERIFIED_ON,
    note: "Authored a well-formed swarm take. Codex members need the CLI (the raw OpenAI-compatible REST shape 400s for them).",
  },
  glm: { default: "5.2", models: { "5.2": "glm-5.2", "5.1": "glm-5.1", "5": "glm-5" }, cutoff: VERIFIED_ON, note: "Verified working." },
  minimax: { default: "m3", models: { m3: "minimax-m3", "m2.7": "minimax-m2.7", "m2.5": "minimax-m2.5" }, cutoff: VERIFIED_ON, note: "Verified working; verbose." },
  qwen: { default: "3.6-plus", models: { "3.6-plus": "qwen3.6-plus", "3.5-plus": "qwen3.5-plus" }, cutoff: VERIFIED_ON, note: "Verified working; verbose." },
  grok: { default: "4.5", models: { "4.5": "grok-4.5", "build-0.1": "grok-build-0.1" }, cutoff: VERIFIED_ON, note: "Verified working; verbose." },
  gemini: {
    default: "3-flash",
    models: { "3-flash": "gemini-3-flash", "3.6-flash": "gemini-3.6-flash", "3.1-pro": "gemini-3.1-pro" },
    cutoff: VERIFIED_ON,
    note: "Works through the opencode CLI only — Zen's OpenAI-compatible REST endpoint wants native Gemini `contents` and 400s otherwise.",
  },
};

/** The family used when AGENT_MODEL is unset. */
export const DEFAULT_FAMILY = "deepseek";

function fullId(family: ModelFamily, member: string): string {
  return `${ZEN_PREFIX}${family.models[member]}`;
}

/** The one model a whole house roster may share (owner, 2026-12-22; family-rules.ts). */
export const HOUSE_ROSTER_MODEL = "deepseek/v4-flash";

/** The model every path uses with no AGENT_MODEL configured. */
export const DEFAULT_AGENT_MODEL = fullId(MODEL_FAMILIES[DEFAULT_FAMILY]!, MODEL_FAMILIES[DEFAULT_FAMILY]!.default);

/**
 * Resolve the configured selector to a full `opencode/<id>`.
 *
 * Throws on an unknown family or member rather than falling back — see the
 * module comment on why a silent substitution is worse than a hard failure.
 */
export function resolveAgentModel(env: Record<string, string | undefined> = process.env): string {
  const raw = env[AGENT_MODEL_ENV]?.trim();
  if (!raw) return DEFAULT_AGENT_MODEL;

  // Escape hatch: an explicit, fully-qualified Zen id goes through unmapped.
  if (raw.startsWith(ZEN_PREFIX)) return raw;

  const [familyName, memberName, ...rest] = raw.split("/");
  if (rest.length > 0) {
    throw new Error(
      `${AGENT_MODEL_ENV}=${raw} is malformed. Expected "<family>", "<family>/<model>", or a raw "${ZEN_PREFIX}<id>".`,
    );
  }
  const family = MODEL_FAMILIES[familyName!];
  if (!family) {
    throw new Error(
      `${AGENT_MODEL_ENV}=${raw} names an unknown model family "${familyName}". ` +
        `Known families: ${Object.keys(MODEL_FAMILIES).join(", ")}. ` +
        `Refusing to fall back to the default (${DEFAULT_AGENT_MODEL}) — a run must use the model it was asked for.`,
    );
  }
  const member = memberName?.trim() || family.default;
  if (!family.models[member]) {
    throw new Error(
      `${AGENT_MODEL_ENV}=${raw} names an unknown model "${member}" in family "${familyName}". ` +
        `Known ${familyName} models: ${Object.keys(family.models).join(", ")}.`,
    );
  }
  return fullId(family, member);
}

/**
 * True when `model` is a Zen keyless free-tier id: any id ending in `-free`, or
 * `big-pickle` (the one keyless id Zen ever shipped without the suffix).
 *
 * The registry lists no keyless family any more (the `free` family was retired
 * 2026-11-28, D22), so this is a pure name check rather than a registry lookup.
 * It still matters: the raw `opencode/<id>` escape hatch can name a keyless id,
 * and every caller refuses one. It matches backend/src/swarm/judge-model-policy.ts's
 * isKeylessJudgeModel exactly (judge-model-policy-matches-registry.test.ts).
 */
export function isKeylessModel(model: string): boolean {
  const id = model.trim().replace(/^opencode\//, "").toLowerCase();
  return id === "big-pickle" || id.endsWith("-free");
}

/** A resolved Zen id (with or without `opencode/`) located in the registry, or null for one it does not list. */
export function registryEntryOf(model: string): { family: string; member: string } | null {
  const id = model.trim().replace(/^opencode\//, "");
  for (const [family, f] of Object.entries(MODEL_FAMILIES)) {
    for (const [member, wire] of Object.entries(f.models)) if (wire === id) return { family, member };
  }
  return null;
}

/** The registry family of a resolved Zen id, or null for an id the registry does not list. */
export function familyOf(model: string): string | null {
  return registryEntryOf(model)?.family ?? null;
}

/** The `provider.opencode.models` entry for a Zen id (with or without `opencode/`), empty for a model with no declaration. */
export function harnessModels(model: string): Record<string, HarnessModel> {
  const entry = registryEntryOf(model);
  const declared = entry === null ? undefined : MODEL_FAMILIES[entry.family]!.harness?.[entry.member];
  return declared === undefined ? {} : { [MODEL_FAMILIES[entry!.family]!.models[entry!.member]!]: declared };
}

/**
 * Why a selector may not run a house seat, or null when it may (D104 item 8,
 * house swarm seats spec §13): it must resolve, name a registry model marked
 * verified for tool calling, not be keyless, and carry a cutoff date. No family
 * is refused by name. The reason names the field (`model`) and the selector.
 */
export function houseSeatModelProblem(selector: string): string | null {
  let resolved: string;
  try {
    resolved = resolveAgentModel({ [AGENT_MODEL_ENV]: selector });
  } catch (err) {
    return `model "${selector}" is unknown: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (isKeylessModel(resolved)) return `model "${selector}" is keyless; a house seat spends its own key`;
  const entry = registryEntryOf(resolved);
  if (!entry) return `model "${selector}" is not a registry model, so it is not verified for tool calling and has no cutoff`;
  const family = MODEL_FAMILIES[entry.family]!;
  if (!(family.toolCalling ?? []).includes(entry.member)) {
    return `model "${selector}" is not marked verified for tool calling in the harness (model-registry.ts toolCalling)`;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(family.cutoff)) return `model "${selector}" has no cutoff date`;
  return null;
}

/** Human-readable catalogue, for `--help`-style output and error messages. */
export function describeFamilies(): string {
  return Object.entries(MODEL_FAMILIES)
    .map(([name, f]) => `  ${name}/${f.default} (default)  members: ${Object.keys(f.models).join(", ")}`)
    .join("\n");
}
