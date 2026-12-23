// The single-model roster rule (issue 1974, scripts/lib/family-rules.ts), and the boot's use of it. The credential
// step's use is in release-credentials-init.test.ts, the version check's in version-checks-v0140.test.ts and
// house-seats-check.test.ts. Constructed test data: no key or member below is real.
import { afterEach, describe, expect, test } from "bun:test";
import { PINNED_JUDGE_MODEL } from "../../../backend/src/swarm/judge-model-policy.ts";
import { familyRules } from "../../lib/family-rules.ts";
import { DEFAULT_AGENT_MODEL, HOUSE_ROSTER_MODEL, houseSeatModelProblem } from "../../lib/model-registry.ts";
import { renderParticipantServices } from "../../lib/participant-compose.ts";
import type { CredentialEntry, CredentialFile } from "../../lib/swarm/credential-file.ts";
import { rosterEntries } from "../../lib/swarm/credential-file.ts";

const ANALYSTS = ["ballast", "blazewick", "curvewright", "dripfeed", "emberline", "evenfold", "hardcap", "ironoak", "steadyhand", "stillwater"];
const HOUSE_JUDGES = ["ledgerlaw", "touchstone"];
const FLASH = "deepseek/v4-flash";
const seat = (h: string, model: string): CredentialEntry => ({ memberId: `m-${h}`, publicKeyB64: "cHVi", privateJwk: { d: "x" }, bearer: `b-${h}`, modelKey: "constructed", model, persona: h, dailyTokenCap: 1000, takeTimeoutMs: 1000 });
/** An older seat: no persona, and a model only when one is given. */
const older = (h: string, model?: string): CredentialEntry => ({ memberId: `m-${h}`, publicKeyB64: "cHVi", privateJwk: { d: "x" }, bearer: `b-${h}`, modelKey: "constructed", ...(model === undefined ? {} : { model }) });
/** The whole roster on one model, with `over` naming the seats on another. Themis has no model unless `over` gives one. */
const roster = (over: Record<string, string> = {}): CredentialFile => ({
  agents: Object.fromEntries([...ANALYSTS.map((h) => [h, seat(h, over[h] ?? FLASH)] as const), ["athena", older("athena", "kimi/k3")] as const]),
  judges: Object.fromEntries([...HOUSE_JUDGES.map((h) => [h, seat(h, over[h] ?? FLASH)] as const), ["themis", older("themis", over.themis)] as const]),
});
const refusedBy = (file: CredentialFile) =>
  renderParticipantServices(rosterEntries(file), { instance: "x", envDir: "/nowhere", apiUrl: "http://api:8787", inference: { wireId: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/v1" }, image: "img" }).refused;

const savedEnv = process.env.RM_ENV;
afterEach(() => {
  if (savedEnv === undefined) delete process.env.RM_ENV;
  else process.env.RM_ENV = savedEnv;
});

describe("familyRules", () => {
  test("a roster whole on deepseek/v4-flash is a single-model roster, by selector or by recorded id", () => {
    expect(HOUSE_ROSTER_MODEL).toBe(FLASH);
    expect(familyRules([FLASH, "deepseek-v4.1-flash", "opencode/deepseek-v4.1-flash", "deepseek"])).toBe("single-model-roster");
  });
  test("a Themis entry with no model runs that same model: the judge's pin and the shared default both name it", () => {
    expect(familyRules([PINNED_JUDGE_MODEL, DEFAULT_AGENT_MODEL])).toBe("single-model-roster");
  });
  test("red: one seat on another model, another deepseek member, an unknown one or none keeps the rules; so does an empty roster", () => {
    for (const m of ["kimi/k3", "deepseek/v4-pro", "deepseek-v4-pro", "nosuch/model", "", null, undefined]) expect(familyRules([FLASH, FLASH, m]), String(m)).toBe("applied");
    expect(familyRules([])).toBe("applied");
  });
  test("the roster model passes every other seat rule: known, not keyless, verified for tool calling, with a cutoff", () => {
    expect(houseSeatModelProblem(HOUSE_ROSTER_MODEL)).toBeNull();
  });
});

describe("the boot", () => {
  test("renders a single-model roster whole on stage, on production and with RM_ENV unset; athena is no house seat and counts for nothing", () => {
    for (const env of ["stage", "prod", undefined]) {
      if (env === undefined) delete process.env.RM_ENV;
      else process.env.RM_ENV = env;
      expect(refusedBy(roster()), String(env)).toEqual([]);
    }
  });
  test("red: one analyst, one house judge or Themis on another model brings the rules back", () => {
    for (const h of ["ballast", "ledgerlaw", "themis"]) {
      const names = refusedBy(roster({ [h]: "kimi/k3" })).map((r) => r.name);
      expect(names, h).toContain("blazewick");
      expect(names, h).not.toContain(h);
    }
  });
  test("red: Themis counts among the three judge families though he has no persona", () => {
    const mixed = roster({ ...Object.fromEntries(ANALYSTS.slice(4, 8).map((h) => [h, "kimi/k3"])), ...Object.fromEntries(ANALYSTS.slice(8).map((h) => [h, "claude/sonnet-5-6"])), ledgerlaw: "kimi/k3" });
    expect(refusedBy(mixed).map((r) => r.name).sort()).toEqual(["themis", "touchstone"]);
  });
});
