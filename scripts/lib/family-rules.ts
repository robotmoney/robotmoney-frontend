// scripts/lib/family-rules.ts — when the model family rules of D104 item 8 do not apply (issue 1974).
//
// The rules: at most four house analysts on one family; J1, J2 and Themis on three different families. The credential
// step (scripts/release/credentials-init.ts), the boot (participant-compose.ts) and the house-seats version check each
// enforce them, and each asks this one question first. A roster whose every house seat, Themis included, runs exactly
// ROSTER_MODEL is allowed. One seat on any other model, another deepseek member included, brings the rules back. The
// answer comes from the roster alone and is the same on every host.
import { AGENT_MODEL_ENV, resolveAgentModel } from "./model-registry.ts";

/** The one model a whole house roster may share (owner, 2026-12-22). */
export const ROSTER_MODEL = "deepseek/v4-flash";
export const SINGLE_MODEL_ROSTER = "single-model-roster";
export const FAMILY_RULES_APPLIED = "applied";
export type FamilyRules = typeof SINGLE_MODEL_ROSTER | typeof FAMILY_RULES_APPLIED;

const bare = (id: string): string => id.slice(id.indexOf("/") + 1);
const ROSTER_MODEL_ID = bare(resolveAgentModel({ [AGENT_MODEL_ENV]: ROSTER_MODEL }));

/** PURE. Whether a selector (`deepseek/v4-flash`) or a recorded model id (`deepseek-v4.1-flash`) is the roster model. */
function isRosterModel(model: string | null | undefined): boolean {
  const m = (model ?? "").trim();
  if (m === "") return false;
  if (m === ROSTER_MODEL_ID) return true;
  try {
    return bare(resolveAgentModel({ [AGENT_MODEL_ENV]: m })) === ROSTER_MODEL_ID;
  } catch {
    return false;
  }
}

/** PURE. The rule a roster falls under, from the model of each house seat and Themis. An unknown model counts as another. */
export function familyRules(models: readonly (string | null | undefined)[]): FamilyRules {
  return models.length > 0 && models.every(isRosterModel) ? SINGLE_MODEL_ROSTER : FAMILY_RULES_APPLIED;
}
