// Q43-model-selection/C31-model-selection (PR 1777, issue 1776, D22; tracking issue 1785): the keyless `free` model
// family and its `free` selector are retired, and nothing running uses a keyless model. Read-only: the release
// checkout's model registry, `docker inspect` of the instance's participant containers on this host (only the model-id
// names are read, never a key's value), and swarm_judge_config as rm_readonly.
//
// Where the registry is read: scripts/lib/model-registry.ts is control-plane code. No service image carries it (the
// backend image copies only scripts/agent/participant/ and the scheduler, backend/Dockerfile), so the check imports it
// from the release checkout the step runs in, which is the code that resolves AGENT_MODEL on this host.
//
// WHAT IT REQUIRES:
//   - the registry lists no `free` family, and resolving the `free` selector throws;
//   - every running agent participant (label robotmoney.participant.kind=agent) names its model in
//     RM_INFERENCE_WIRE_ID, and none is keyless (an id ending in -free, or big-pickle); at least one runs;
//   - the stored judge model (swarm_judge_config.model), when set, is not keyless.
import { AGENT_MODEL_ENV, isKeylessModel, MODEL_FAMILIES, resolveAgentModel } from "../../../lib/model-registry.ts";
import type { VersionCheck } from "../../version-check.ts";

export const WIRE_ID_ENV = "RM_INFERENCE_WIRE_ID";

export interface RegistryRead {
  readonly families: readonly string[];
  /** What resolving the retired `free` selector did: the id it returned, or the error it threw. */
  readonly free: { resolved: string } | { threw: string };
}

export interface ParticipantModel {
  readonly container: string;
  /** RM_INFERENCE_WIRE_ID's value, or null when the container carries none or could not be read. */
  readonly model: string | null;
}

/** PURE. The model id a participant's `Config.Env` lines name, and nothing else of them. */
export function wireIdOf(env: readonly string[]): string | null {
  const line = env.find((l) => l.startsWith(`${WIRE_ID_ENV}=`));
  const v = line === undefined ? "" : line.slice(WIRE_ID_ENV.length + 1).trim();
  return v === "" ? null : v;
}

/** PURE. Why the free family or a keyless model is still in use; empty when it is not. */
export function modelSelectionProblems(registry: RegistryRead, agents: readonly ParticipantModel[], judgeModel: string | null): string[] {
  const out: string[] = [];
  if (registry.families.includes("free")) out.push("the model registry still lists the free family");
  if ("resolved" in registry.free) out.push(`the retired free selector resolves to ${registry.free.resolved}; it must throw`);
  if (agents.length === 0) out.push("no running agent participant to read");
  for (const a of agents) {
    if (a.model === null) out.push(`${a.container} names no ${WIRE_ID_ENV}`);
    else if (isKeylessModel(a.model)) out.push(`${a.container} runs the keyless model ${a.model}`);
  }
  if (judgeModel !== null && isKeylessModel(judgeModel)) out.push(`the stored judge model ${judgeModel} is keyless`);
  return out;
}

export function readRegistry(): RegistryRead {
  let free: RegistryRead["free"];
  try {
    free = { resolved: resolveAgentModel({ [AGENT_MODEL_ENV]: "free" }) };
  } catch (error) {
    free = { threw: error instanceof Error ? error.message : String(error) };
  }
  return { families: Object.keys(MODEL_FAMILIES), free };
}

export default (async (ctx) => {
  const registry = readRegistry();
  const project = ctx.project();
  const ps = ctx.docker(["ps", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=robotmoney.participant.kind=agent", "--format", "{{.Names}}"]);
  const names = ps.stdout.split("\n").map((s) => s.trim()).filter(Boolean).sort();
  const agents: ParticipantModel[] = names.map((container) => {
    const env = ctx.docker(["inspect", "-f", "{{json .Config.Env}}", container]);
    let model: string | null = null;
    if (env.code === 0) {
      try {
        model = wireIdOf(JSON.parse(env.stdout) as string[]);
      } catch {
        model = null;
      }
    }
    return { container, model };
  });
  const db = await ctx.db();
  const [j] = await db.query<{ model: string | null }>("SELECT model FROM swarm_judge_config WHERE id = 1");
  const judgeModel = j?.model ?? null;
  return { found: { families: registry.families, free: registry.free, agents, judgeModel }, problems: modelSelectionProblems(registry, agents, judgeModel) };
}) satisfies VersionCheck;
