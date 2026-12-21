// The e2e-only stub model is reachable ONLY in the e2e stack (issue 1928): the
// model registry refuses its id elsewhere, no compose file selects its service,
// the renderer starts it only for a stub roster entry on an e2e boot, the
// egress proxy admits its host:port, and the backend judge policy admits its
// judge id only past an explicit flag.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  E2E_STUB_ENV,
  E2E_STUB_MODELS,
  houseSeatModelProblem,
  isStubModelId,
  MODEL_FAMILIES,
  resolveAgentModel,
} from "../../lib/model-registry.ts";
import {
  renderParticipantServices,
  STUB_MODEL_BASE_URL,
  STUB_MODEL_BOOT_ENV,
  STUB_MODEL_SERVICE,
  stubModelOption,
} from "../../lib/participant-compose.ts";
import { egressDecision, type EgressConfig, type EgressIdentity } from "../../agent/participant/egress-proxy.ts";
import { assertJudgeModelAllowed, E2E_STUB_JUDGE_MODEL } from "../../../backend/src/swarm/judge-model-policy.ts";
import { buildHarnessConfig } from "../../agent/participant/agent-harness.ts";
import { stubBootEnv } from "../../lib/swarm/stub-session.ts";
import type { RosterEntry } from "../../lib/swarm/credential-file.ts";
import { CHECK_NAMES } from "../../lib/smoke-ci-check-select.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..");

describe("the model registry admits the stub model id only in the e2e stack", () => {
  test("it is no registry family, and its selector throws without the e2e flag", () => {
    expect(Object.keys(MODEL_FAMILIES)).not.toContain("stub");
    for (const f of Object.values(MODEL_FAMILIES)) for (const id of Object.values(f.models)) expect(isStubModelId(id)).toBe(false);
    expect(() => resolveAgentModel({ AGENT_MODEL: "stub/analyst" })).toThrow(/only the e2e stack admits/);
    expect(() => resolveAgentModel({ AGENT_MODEL: "stub/analyst", [E2E_STUB_ENV]: "0" })).toThrow(/only the e2e stack admits/);
    expect(houseSeatModelProblem("stub/analyst")).toMatch(/unknown/);
  });

  test("with the flag it resolves each stub member and refuses an unknown one", () => {
    expect(resolveAgentModel({ AGENT_MODEL: "stub/analyst", [E2E_STUB_ENV]: "1" })).toBe(`opencode/${E2E_STUB_MODELS.analyst}`);
    expect(resolveAgentModel({ AGENT_MODEL: "stub/judge", [E2E_STUB_ENV]: "1" })).toBe(`opencode/${E2E_STUB_MODELS.judge}`);
    expect(() => resolveAgentModel({ AGENT_MODEL: "stub/nope", [E2E_STUB_ENV]: "1" })).toThrow(/unknown stub model/);
    expect(houseSeatModelProblem("stub/analyst", { [E2E_STUB_ENV]: "1" })).toBeNull();
  });

  test("the raw escape hatch does not make a stub id a house seat model", () => {
    expect(houseSeatModelProblem(`opencode/${E2E_STUB_MODELS.analyst}`, { [E2E_STUB_ENV]: "1" })).toMatch(/not a registry model/);
  });
});

describe("no compose file starts the stub service", () => {
  test("no docker-compose*.yml names it, and the one that starts services holds no stub image or command", () => {
    const files = readdirSync(repoRoot).filter((f) => /^docker-compose.*\.ya?ml$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = readFileSync(join(repoRoot, f), "utf8");
      expect(text, f).not.toContain(STUB_MODEL_SERVICE);
      expect(text, f).not.toContain("scripts/stub-model");
    }
  });

  test("scripts/stack/config.ts lists it in no service profile", () => {
    const text = readFileSync(join(repoRoot, "scripts/stack/config.ts"), "utf8");
    expect(text).not.toContain("stub-model");
  });
});

describe("the participants renderer starts the stub only for a stub entry on the e2e boot", () => {
  const entry = (kind: "agent" | "judge", name: string, extra: Record<string, unknown>): RosterEntry => ({
    name,
    kind,
    credential: { memberId: `m-${name}`, publicKeyB64: "p", privateJwk: { d: "x" }, bearer: `b-${name}`, modelKey: `fixture-model-key-${name}`, ...extra },
  });
  const analyst = entry("agent", "stubanalyst", { model: "stub/analyst", persona: "e2e-stub-analyst", dailyTokenCap: 1000 });
  const judge = entry("judge", "stubjudgea", { model: "stub/judge" });
  const live = entry("agent", "livea", {});
  const base = () => ({
    instance: "rm_t",
    envDir: mkdtempSync(join(tmpdir(), "rm-stub-")),
    apiUrl: "http://api:8787",
    inference: { wireId: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/v1" },
    image: "img",
  });

  test("an e2e boot renders the stub service, points the stub seats at it and lets the proxy reach it; a live seat stays on its provider", () => {
    const r = renderParticipantServices([analyst, judge, live], { ...base(), stubModel: { baseUrl: STUB_MODEL_BASE_URL } });
    expect(r.refused).toEqual([]);
    expect(r.supportServices).toContain(STUB_MODEL_SERVICE);
    expect(r.compose.services[STUB_MODEL_SERVICE]!.command).toEqual(["bun", "run", "scripts/stub-model/server.ts"]);
    const env = (service: string) => r.envFiles[r.compose.services[service]!.env_file[0]!]!;
    expect(env("participant-agent-stubanalyst")).toContain(`RM_INFERENCE_URL='${STUB_MODEL_BASE_URL}'`);
    expect(env("participant-agent-stubanalyst")).toContain(`${E2E_STUB_ENV}='1'`);
    expect(env("participant-judge-stubjudgea")).toContain(`${E2E_STUB_ENV}='1'`);
    expect(env("participant-judge-stubjudgea")).toContain(STUB_MODEL_BASE_URL);
    expect(env("participant-agent-livea")).not.toContain(E2E_STUB_ENV);
    expect(env("participant-agent-livea")).toContain("https://opencode.ai/zen/v1");
    expect(env("egress-proxy")).toContain("RM_EGRESS_INFERENCE_HOSTS='opencode.ai,stub-model:8099'");
    // The stub seats read no model credential: only their fixture key is in their env.
    for (const s of ["participant-agent-stubanalyst", "participant-judge-stubjudgea"]) expect(env(s)).not.toContain("OPENCODE_API_KEY");
  });

  test("any other boot refuses the stub entries, renders no stub service, and keeps the live seat", () => {
    const r = renderParticipantServices([analyst, judge, live], base());
    expect(r.refused.map((x) => x.name).sort()).toEqual(["stubanalyst", "stubjudgea"]);
    expect(r.refused[0]!.reason).toMatch(/e2e-only stub model/);
    expect(r.compose.services[STUB_MODEL_SERVICE]).toBeUndefined();
    expect(r.supportServices).not.toContain(STUB_MODEL_SERVICE);
    expect(r.compose.services["participant-agent-livea"]).toBeDefined();
  });

  test("a boot is given the stub only in CI, on a local stack, told it is the e2e stack", () => {
    const e2e = { CI: "true", [STUB_MODEL_BOOT_ENV]: "1" };
    expect(stubModelOption(e2e, { standingStack: false, acceptanceBoot: false })).toEqual({ baseUrl: STUB_MODEL_BASE_URL });
    expect(stubModelOption(e2e, { standingStack: true, acceptanceBoot: false })).toBeUndefined();
    expect(stubModelOption(e2e, { standingStack: false, acceptanceBoot: true })).toBeUndefined();
    expect(stubModelOption({ [STUB_MODEL_BOOT_ENV]: "1" }, { standingStack: false, acceptanceBoot: false })).toBeUndefined();
    expect(stubModelOption({ CI: "true" }, { standingStack: false, acceptanceBoot: false })).toBeUndefined();
  });

  test("the check's boot env carries no model credential and the e2e flag", () => {
    const env = stubBootEnv({ OPENCODE_API_KEY: "sk-real", PATH: "/bin" });
    expect(env.OPENCODE_API_KEY).toBeUndefined();
    expect(env[STUB_MODEL_BOOT_ENV]).toBe("1");
    expect(env.CI).toBe("true");
    expect(CHECK_NAMES).toContain("stub-model-session");
  });
});

describe("the egress proxy and the harness config admit the stub, and only the stub", () => {
  const config: EgressConfig = { apiOrigin: "http://api:8787", inferenceHosts: ["opencode.ai", `${STUB_MODEL_SERVICE}:8099`], seats: {} };
  const run: EgressIdentity = { seat: { memberId: "m", role: "analyst" }, user: { kind: "run", runId: "r1" } };
  const participant: EgressIdentity = { seat: { memberId: "m", role: "analyst" }, user: { kind: "participant" } };
  const req = (host: string, port: number) => ({ method: "POST", scheme: "http" as const, host, port, pathname: "/v1/chat/completions" });

  test("a host:port entry admits that port for a run and for the participant, and no other", () => {
    for (const who of [run, participant]) {
      expect(egressDecision(config, who, req("stub-model", 8099))).toEqual({ allow: true });
      expect(egressDecision(config, who, req("stub-model", 443)).allow).toBe(false);
      expect(egressDecision(config, who, req("stub-model", 8100)).allow).toBe(false);
    }
    expect(egressDecision(config, run, req("opencode.ai", 443))).toEqual({ allow: true });
    expect(egressDecision(config, run, req("opencode.ai", 8099)).allow).toBe(false);
  });

  test("the harness declares a stub model to OpenCode and never a real one", () => {
    const stub = buildHarnessConfig({ model: E2E_STUB_MODELS.analyst, baseUrl: STUB_MODEL_BASE_URL }) as any;
    expect(stub.model).toBe(`opencode/${E2E_STUB_MODELS.analyst}`);
    expect(stub.provider.opencode.models[E2E_STUB_MODELS.analyst].tool_call).toBe(true);
    const real = buildHarnessConfig({ model: "kimi-k2.7-code", baseUrl: "https://opencode.ai/zen/v1" }) as any;
    expect(real.provider.opencode.models).toBeUndefined();
  });
});

describe("the backend judge policy admits the stub judge id only past the e2e flag", () => {
  test("lockstep with the registry, and refused without the flag", () => {
    expect(E2E_STUB_JUDGE_MODEL).toBe(E2E_STUB_MODELS.judge);
    expect(() => assertJudgeModelAllowed(E2E_STUB_JUDGE_MODEL, { seatModel: true })).toThrow(/not verified for tool calling/);
    expect(() => assertJudgeModelAllowed(E2E_STUB_JUDGE_MODEL, { seatModel: true, e2eStub: true })).not.toThrow();
    // Not a way around the pin for a judge with no seat model, nor for any other id.
    expect(() => assertJudgeModelAllowed(E2E_STUB_JUDGE_MODEL, { e2eStub: true })).toThrow(/pinned/);
    expect(() => assertJudgeModelAllowed("stub-analyst", { seatModel: true, e2eStub: true })).toThrow(/not verified/);
  });
});
