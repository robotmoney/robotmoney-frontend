// The stage and twin waiver of the model family rules (issue 1974, scripts/lib/family-rules.ts), and the boot's use of
// it. The credential step's use is in release-credentials-init.test.ts, the version check's in version-checks-v0140.test.ts
// and house-seats-check.test.ts. Constructed test data: no key or member below is real.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { familyRulesOutcome, familyWaiver, familyWaiverLine, type FamilyRuleSignals } from "../../lib/family-rules.ts";
import { houseSeatModelProblem } from "../../lib/model-registry.ts";
import { renderParticipantServices } from "../../lib/participant-compose.ts";
import type { CredentialEntry, CredentialFile } from "../../lib/swarm/credential-file.ts";
import { rosterEntries } from "../../lib/swarm/credential-file.ts";

const ANALYSTS = ["ballast", "blazewick", "curvewright", "dripfeed", "emberline", "evenfold", "hardcap", "ironoak", "steadyhand", "stillwater"];
const JUDGES = ["ledgerlaw", "touchstone", "themis"];
const entry = (h: string): CredentialEntry => ({ memberId: `m-${h}`, publicKeyB64: "cHVi", privateJwk: { d: "x" }, bearer: `b-${h}`, modelKey: "constructed", model: "deepseek/v4-flash", persona: h, dailyTokenCap: 1000, takeTimeoutMs: 1000 });
const ONE_FAMILY: CredentialFile = { agents: Object.fromEntries(ANALYSTS.map((h) => [h, entry(h)])), judges: Object.fromEntries(JUDGES.map((h) => [h, entry(h)])) };
const render = (signals: FamilyRuleSignals) => {
  const waiver = familyWaiver(signals);
  const rendered = renderParticipantServices(rosterEntries(ONE_FAMILY), {
    instance: "x", envDir: "/nowhere", apiUrl: "http://api:8787", inference: { wireId: "deepseek-v4.1-flash", baseUrl: "https://zen.invalid/v1" }, image: "img",
    ...(waiver === undefined ? {} : { familyWaiver: waiver }),
  });
  return { rendered, waiver };
};

describe("familyWaiver", () => {
  test("only an explicit stage or a twin waives", () => {
    expect(familyWaiver({ rmEnv: ["stage"] })).toEqual([]);
    expect(familyWaiver({ rmEnv: [undefined, "stage"], identity: "rehearsal", instance: "stage_target" })).toEqual([]);
    expect(familyWaiver({ rmEnv: [undefined], twin: true })).toEqual([]);
  });
  test("red: unset, unknown and production keep the rules, and a production signal beats every other", () => {
    for (const s of [
      { rmEnv: [] }, { rmEnv: [undefined, ""] }, { rmEnv: [undefined], identity: "rehearsal" }, { rmEnv: [undefined], twin: false },
      { rmEnv: ["staging"] }, { rmEnv: ["Stage"] }, { rmEnv: ["staging"], twin: true },
      { rmEnv: ["prod"] }, { rmEnv: ["stage", "prod"] }, { rmEnv: ["prod"], twin: true }, { rmEnv: ["PROD"], twin: true },
      { rmEnv: ["stage"], identity: "production" }, { rmEnv: ["stage"], twin: true, identity: "production" }, { rmEnv: ["stage"], instance: "rm_prod" },
    ] satisfies FamilyRuleSignals[]) expect(familyWaiver(s), JSON.stringify(s)).toBeUndefined();
  });
  test("a waiver is claimed only when a broken rule was let through", () => {
    for (const w of [undefined, []]) expect([familyRulesOutcome(w), familyWaiverLine(w)]).toEqual(["applied", null]);
    expect(familyRulesOutcome(["x"])).toBe("waived-on-stage");
    expect(familyWaiverLine(["x"])).toStartWith("familyRules: waived-on-stage; not proof of a production roster: x");
  });
  test("the stage model passes every other seat rule: known, not keyless, verified for tool calling, with a cutoff", () => {
    expect(houseSeatModelProblem("deepseek/v4-flash")).toBeNull();
  });
});

describe("the boot", () => {
  test("a one-family roster renders whole on stage and on a twin, and the waiver says what was let through", () => {
    for (const s of [{ rmEnv: ["stage"] }, { rmEnv: [undefined], twin: true }]) {
      const { rendered, waiver } = render(s);
      expect(rendered.refused).toEqual([]);
      expect(rendered.services).toHaveLength(13);
      expect(waiver).toHaveLength(2);
      expect(rendered.waived).toBe(familyWaiverLine(waiver));
      expect(familyWaiverLine(waiver)).toMatch(/10 house analysts run on the deepseek family.*3 house judges/);
    }
  });
  test("red: the same roster is refused on production and with RM_ENV unset", () => {
    for (const s of [{ rmEnv: ["prod"] }, { rmEnv: [undefined] }]) {
      const { rendered, waiver } = render(s);
      expect(rendered.refused).toHaveLength(13);
      expect(rendered.services).toEqual([]);
      expect(waiver).toBeUndefined();
    }
  });
  test("smoke passes the declared RM_ENV and the twin data path, never the policy an unset RM_ENV resolves to", () => {
    const src = readFileSync(join(import.meta.dir, "../../lib/smoke-main.ts"), "utf8");
    expect(src).toContain('familyWaiver({ rmEnv: [declaredRmEnv], twin: requestedDataPath.kind === "smoke-twin", instance: instance.name })');
    expect(src).toContain("dropRefusedParticipants(planned, running, rendered.refused, log, rendered.waived)");
  });
});
