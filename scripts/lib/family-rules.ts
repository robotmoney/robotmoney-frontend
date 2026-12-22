// scripts/lib/family-rules.ts — where the model family rules of D104 item 8 are waived (issue 1974).
//
// The rules: at most four house analysts on one family; J1, J2 and Themis on three different families. The credential
// step (scripts/release/credentials-init.ts), the boot (participant-compose.ts) and the house-seats version check each
// enforce them. A stage host or a twin may run the whole roster on one model, so each asks this one predicate.
//
// A caller holds a waiver as a list: with one, a broken rule is written to the list and refuses nothing. With none,
// it refuses. The list then says what was waived, so no output calls a one-family roster a mixed one.
import { PRODUCTION_INSTANCE } from "./smoke-state.ts";

export const FAMILY_RULES_WAIVED = "waived-on-stage";
export const FAMILY_RULES_APPLIED = "applied";

export interface FamilyRuleSignals {
  /** RM_ENV as each source declares it (the process, `~/.env`), never a default a tool resolved. */
  readonly rmEnv: readonly (string | undefined)[];
  /** The target is a smoke twin, by the tool's own explicit signal. */
  readonly twin?: boolean;
  /** The database's `deployment_identity.kind`, when the caller reads it. */
  readonly identity?: string;
  readonly instance?: string;
}

/**
 * PURE. An empty waiver list on an explicit stage or twin, else undefined. A production signal wins over every other
 * one. An RM_ENV other than exactly `stage` keeps the rules, and an unset one is no stage signal.
 */
export function familyWaiver(signals: FamilyRuleSignals): string[] | undefined {
  const declared = signals.rmEnv.map((v) => (v ?? "").trim()).filter((v) => v !== "");
  if (signals.identity === "production" || signals.instance === PRODUCTION_INSTANCE || declared.some((v) => v !== "stage")) return undefined;
  return signals.twin === true || declared.length > 0 ? [] : undefined;
}

/** What a receipt records: waived only when a broken rule was let through. */
export function familyRulesOutcome(waived: readonly string[] | undefined): typeof FAMILY_RULES_WAIVED | typeof FAMILY_RULES_APPLIED {
  return waived !== undefined && waived.length > 0 ? FAMILY_RULES_WAIVED : FAMILY_RULES_APPLIED;
}

/** The one line a tool prints when a rule was waived; null when none was. */
export function familyWaiverLine(waived: readonly string[] | undefined): string | null {
  return waived !== undefined && waived.length > 0 ? `familyRules: ${FAMILY_RULES_WAIVED}; not proof of a production roster: ${waived.join("; ")}` : null;
}
