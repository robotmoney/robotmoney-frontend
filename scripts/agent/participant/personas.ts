// HOUSE SEAT PERSONAS: the versioned character of each house seat, keyed by its
// member handle (house swarm seats spec §4; D104; issue 1913).
//
// A persona is repo data, one file per seat at scripts/agent/personas/<handle>.json,
// baked into the participant image beside this loader. It replaced
// `IN_HOUSE_PERSONAS` (take-prompt.ts), which was keyed by placeholder ids and
// ran every seat it did not name at bias 0 without a word.
//
// The loader is strict: a missing or unknown field, a `limitPp` outside
// (0, 200] or not equal to 200 × (1 − base rule following), a `params` entry for
// an optimizer the persona does not allow, a bound with min above max, and a
// handle that differs from its file name are each refused, naming the field.
// A persona that loads wrong is a seat that would run on a character nobody
// reviewed.
//
// It ships in the participant image, so it imports only node builtins and the
// contract.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TAKE_VIEW_OPTIMIZER_KEYS } from "@robotmoney/contract";

/** Where the persona files live: scripts/agent/personas/, beside this directory. */
export const PERSONA_DIR = join(import.meta.dir, "..", "personas");

/** The asset classes of the catalog (the SDK's OPTIMIZERS_PRESET classes, plus cash). One belief and one multiplier each. */
export const PERSONA_ASSET_CLASSES = ["crypto", "us_equities", "gold", "cash"] as const;

/** The four reasoning parts a base setting weighs (spec §7 step 4). */
export const PERSONA_REASONING_PARTS = ["reason", "preference", "context", "feelings"] as const;

export type PersonaRole = "analyst" | "judge";
export type OptimizerKey = (typeof TAKE_VIEW_OPTIMIZER_KEYS)[number];

/** One optimizer parameter: a fixed value or a `[min, max]` bound. */
export type PersonaParam = number | readonly [number, number];

export interface PersonaBase {
  reasoningWeights: Record<(typeof PERSONA_REASONING_PARTS)[number], number>;
  riskTolerance: number;
  ruleFollowing: number;
  classMultipliers: Record<(typeof PERSONA_ASSET_CLASSES)[number], number>;
}

/** The machine form of the hard rules the final gate enforces (issue 1917). */
export interface PersonaMachineRules {
  /** Sleeve name to the least final weight the seat may file. */
  minWeights?: Record<string, number>;
  /** Optimizer key to the parameter names its draft must state. */
  requiredParams?: Partial<Record<OptimizerKey, string[]>>;
}

/** A house seat persona (spec §4). */
export interface HousePersona {
  handle: string;
  version: number;
  role: PersonaRole;
  represents: { kind: string; horizon: string; policy: string; lossCapacity: string; heldElsewhere: string };
  mandate: string;
  beliefs: Record<(typeof PERSONA_ASSET_CLASSES)[number], string>;
  temperament: { crash: string; rally: string; surprise: string };
  voice: string;
  bias: number;
  hardRules: string[];
  interests: string[];
  /** Analysts: the question it puts to the room. */
  challengeJob?: string;
  /** Analysts only. */
  base?: PersonaBase;
  limitPp?: number;
  tiltRule?: string;
  reactionRules?: string;
  /** Analysts only, optional: the optimizers it may choose. A persona that lists them runs the agent harness. */
  optimizers?: OptimizerKey[];
  /** Per allowed optimizer, each parameter fixed or bounded. */
  params?: Partial<Record<OptimizerKey, Record<string, PersonaParam>>>;
  /**
   * Analysts only, optional: the hard rules a machine can check (issue 1917). The final gate reads them:
   * `minWeights` holds a sleeve's final weight at or above a floor, and `requiredParams` names the optimizer
   * parameters a draft that chooses that optimizer must state in `optimizerParams`.
   */
  machineRules?: PersonaMachineRules;
  /** Judges only, optional: the text layered after the judge template. A judge that has one runs the agent harness. */
  judgeBlock?: string;
}

/** A persona file that does not load, naming the handle and the field. */
export class PersonaError extends Error {
  constructor(readonly handle: string, readonly field: string, detail: string) {
    super(`persona "${handle}": ${field} ${detail}`);
    this.name = "PersonaError";
  }
}

const COMMON_FIELDS = ["handle", "version", "role", "represents", "mandate", "beliefs", "temperament", "voice", "bias", "hardRules", "interests"] as const;
const ANALYST_REQUIRED = ["challengeJob", "base", "limitPp", "tiltRule", "reactionRules"] as const;
const ANALYST_OPTIONAL = ["optimizers", "params", "machineRules"] as const;
const JUDGE_OPTIONAL = ["judgeBlock"] as const;
const REPRESENTS_FIELDS = ["kind", "horizon", "policy", "lossCapacity", "heldElsewhere"] as const;
const TEMPERAMENT_FIELDS = ["crash", "rally", "surprise"] as const;
const BASE_FIELDS = ["reasoningWeights", "riskTolerance", "ruleFollowing", "classMultipliers"] as const;

/** `limitPp` and 200 × (1 − rule following) may differ by float noise, never more. */
const LIMIT_TOLERANCE = 1e-9;

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

/** An object holding exactly `fields`, each a non-empty string. */
function stringRecord<const K extends readonly string[]>(handle: string, field: string, v: unknown, fields: K): Record<K[number], string> {
  if (!isObject(v)) throw new PersonaError(handle, field, "is not an object");
  exactKeys(handle, field, v, fields);
  for (const k of fields) if (!nonEmptyString(v[k])) throw new PersonaError(handle, `${field}.${k}`, "is not a non-empty string");
  return v as Record<K[number], string>;
}

/** Refuse a missing or an unknown key, naming it. */
function exactKeys(handle: string, field: string, v: Record<string, unknown>, fields: readonly string[], optional: readonly string[] = []): void {
  for (const k of fields) if (!(k in v)) throw new PersonaError(handle, field === "" ? k : `${field}.${k}`, "is missing");
  for (const k of Object.keys(v)) {
    if (!fields.includes(k) && !optional.includes(k)) throw new PersonaError(handle, field === "" ? k : `${field}.${k}`, "is not a persona field");
  }
}

function numberIn(handle: string, field: string, v: unknown, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) throw new PersonaError(handle, field, `must be a number in [${min}, ${max}]`);
  return v;
}

function stringList(handle: string, field: string, v: unknown): string[] {
  if (!Array.isArray(v) || !v.every(nonEmptyString)) throw new PersonaError(handle, field, "is not a list of non-empty strings");
  return v as string[];
}

/**
 * Validate one persona document read from `<fileHandle>.json`. Pure: the
 * caller reads the file. Throws `PersonaError` naming the field.
 */
export function parsePersona(raw: unknown, fileHandle: string): HousePersona {
  const h = fileHandle;
  if (!isObject(raw)) throw new PersonaError(h, "document", "is not a JSON object");
  const role = raw.role;
  if (role !== "analyst" && role !== "judge") throw new PersonaError(h, "role", "must be analyst or judge");
  const required = role === "analyst" ? [...COMMON_FIELDS, ...ANALYST_REQUIRED] : [...COMMON_FIELDS];
  const optional = role === "analyst" ? [...ANALYST_OPTIONAL] : [...JUDGE_OPTIONAL];
  exactKeys(h, "", raw, required, optional);
  if (raw.handle !== fileHandle) throw new PersonaError(h, "handle", `is "${String(raw.handle)}", not its file name "${fileHandle}"`);
  if (typeof raw.version !== "number" || !Number.isSafeInteger(raw.version) || raw.version < 1) throw new PersonaError(h, "version", "must be a positive integer");
  for (const f of ["mandate", "voice"] as const) if (!nonEmptyString(raw[f])) throw new PersonaError(h, f, "is not a non-empty string");
  const persona: HousePersona = {
    handle: fileHandle,
    version: raw.version,
    role,
    represents: stringRecord(h, "represents", raw.represents, REPRESENTS_FIELDS),
    mandate: raw.mandate as string,
    beliefs: stringRecord(h, "beliefs", raw.beliefs, PERSONA_ASSET_CLASSES),
    temperament: stringRecord(h, "temperament", raw.temperament, TEMPERAMENT_FIELDS),
    voice: raw.voice as string,
    bias: numberIn(h, "bias", raw.bias, -1, 1),
    hardRules: stringList(h, "hardRules", raw.hardRules),
    interests: stringList(h, "interests", raw.interests),
  };
  if (role === "judge") {
    if (raw.judgeBlock !== undefined) {
      if (!nonEmptyString(raw.judgeBlock)) throw new PersonaError(h, "judgeBlock", "is not a non-empty string");
      persona.judgeBlock = raw.judgeBlock;
    }
    return persona;
  }
  for (const f of ["challengeJob", "tiltRule", "reactionRules"] as const) if (!nonEmptyString(raw[f])) throw new PersonaError(h, f, "is not a non-empty string");
  persona.challengeJob = raw.challengeJob as string;
  persona.tiltRule = raw.tiltRule as string;
  persona.reactionRules = raw.reactionRules as string;
  persona.base = parseBase(h, raw.base);
  if (typeof raw.limitPp !== "number" || !Number.isFinite(raw.limitPp) || raw.limitPp <= 0 || raw.limitPp > 200) {
    throw new PersonaError(h, "limitPp", "must be in (0, 200]");
  }
  const expected = 200 * (1 - persona.base.ruleFollowing);
  if (Math.abs(raw.limitPp - expected) > LIMIT_TOLERANCE) {
    throw new PersonaError(h, "limitPp", `is ${raw.limitPp}, not 200 × (1 − base.ruleFollowing) = ${Number(expected.toFixed(9))}`);
  }
  persona.limitPp = raw.limitPp;
  if (raw.optimizers !== undefined) {
    if (!Array.isArray(raw.optimizers) || raw.optimizers.length === 0) throw new PersonaError(h, "optimizers", "must be a non-empty list");
    for (const key of raw.optimizers) {
      if (!(TAKE_VIEW_OPTIMIZER_KEYS as readonly unknown[]).includes(key)) throw new PersonaError(h, "optimizers", `names "${String(key)}", which is not one of ${TAKE_VIEW_OPTIMIZER_KEYS.join(", ")}`);
    }
    if (new Set(raw.optimizers).size !== raw.optimizers.length) throw new PersonaError(h, "optimizers", "lists an optimizer twice");
    persona.optimizers = raw.optimizers as OptimizerKey[];
  }
  if (raw.params !== undefined) persona.params = parseParams(h, raw.params, persona.optimizers ?? []);
  if (raw.machineRules !== undefined) persona.machineRules = parseMachineRules(h, raw.machineRules, persona.optimizers ?? []);
  return persona;
}

function parseBase(h: string, v: unknown): PersonaBase {
  if (!isObject(v)) throw new PersonaError(h, "base", "is not an object");
  exactKeys(h, "base", v, BASE_FIELDS);
  const weights = v.reasoningWeights;
  if (!isObject(weights)) throw new PersonaError(h, "base.reasoningWeights", "is not an object");
  exactKeys(h, "base.reasoningWeights", weights, PERSONA_REASONING_PARTS);
  for (const k of PERSONA_REASONING_PARTS) numberIn(h, `base.reasoningWeights.${k}`, weights[k], 0, 1);
  const multipliers = v.classMultipliers;
  if (!isObject(multipliers)) throw new PersonaError(h, "base.classMultipliers", "is not an object");
  exactKeys(h, "base.classMultipliers", multipliers, PERSONA_ASSET_CLASSES);
  for (const k of PERSONA_ASSET_CLASSES) numberIn(h, `base.classMultipliers.${k}`, multipliers[k], 0, 10);
  return {
    reasoningWeights: weights as PersonaBase["reasoningWeights"],
    riskTolerance: numberIn(h, "base.riskTolerance", v.riskTolerance, 0, 100),
    ruleFollowing: numberIn(h, "base.ruleFollowing", v.ruleFollowing, 0, 1),
    classMultipliers: multipliers as PersonaBase["classMultipliers"],
  };
}

function parseMachineRules(h: string, v: unknown, allowed: readonly OptimizerKey[]): PersonaMachineRules {
  if (!isObject(v)) throw new PersonaError(h, "machineRules", "is not an object");
  exactKeys(h, "machineRules", v, [], ["minWeights", "requiredParams"]);
  const out: PersonaMachineRules = {};
  if (v.minWeights !== undefined) {
    if (!isObject(v.minWeights)) throw new PersonaError(h, "machineRules.minWeights", "is not an object");
    out.minWeights = {};
    for (const [sleeve, floor] of Object.entries(v.minWeights)) out.minWeights[sleeve] = numberIn(h, `machineRules.minWeights.${sleeve}`, floor, 0, 1);
  }
  if (v.requiredParams !== undefined) {
    if (!isObject(v.requiredParams)) throw new PersonaError(h, "machineRules.requiredParams", "is not an object");
    out.requiredParams = {};
    for (const [optimizer, names] of Object.entries(v.requiredParams)) {
      if (!allowed.includes(optimizer as OptimizerKey)) throw new PersonaError(h, `machineRules.requiredParams.${optimizer}`, "is for an optimizer this persona does not allow");
      out.requiredParams[optimizer as OptimizerKey] = stringList(h, `machineRules.requiredParams.${optimizer}`, names);
    }
  }
  return out;
}

function parseParams(h: string, v: unknown, allowed: readonly OptimizerKey[]): NonNullable<HousePersona["params"]> {
  if (!isObject(v)) throw new PersonaError(h, "params", "is not an object");
  const out: NonNullable<HousePersona["params"]> = {};
  for (const [optimizer, params] of Object.entries(v)) {
    if (!allowed.includes(optimizer as OptimizerKey)) throw new PersonaError(h, `params.${optimizer}`, "is for an optimizer this persona does not allow");
    if (!isObject(params)) throw new PersonaError(h, `params.${optimizer}`, "is not an object");
    const entry: Record<string, PersonaParam> = {};
    for (const [name, value] of Object.entries(params)) {
      const field = `params.${optimizer}.${name}`;
      if (typeof value === "number" && Number.isFinite(value)) {
        entry[name] = value;
        continue;
      }
      if (!Array.isArray(value) || value.length !== 2 || !value.every((x) => typeof x === "number" && Number.isFinite(x))) {
        throw new PersonaError(h, field, "must be a number or a [min, max] bound");
      }
      if (value[0] > value[1]) throw new PersonaError(h, field, `has min ${value[0]} above max ${value[1]}`);
      entry[name] = [value[0], value[1]] as const;
    }
    out[optimizer as OptimizerKey] = entry;
  }
  return out;
}

/** Load `<dir>/<handle>.json`. A missing file refuses naming the handle and the field `persona`. */
export function loadPersona(handle: string, dir: string = PERSONA_DIR): HousePersona {
  const path = join(dir, `${handle}.json`);
  if (!existsSync(path)) throw new PersonaError(handle, "persona", `has no file at ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new PersonaError(handle, "persona", `file is not JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parsePersona(raw, handle);
}

/**
 * Whether a persona runs the agent harness (spec §2; issue 1913): an analyst
 * that lists `optimizers`, or a judge with a `judgeBlock`. Every other seat
 * keeps today's one-shot.
 */
export function runsHarness(persona: HousePersona | null | undefined): boolean {
  if (!persona) return false;
  return persona.role === "analyst" ? (persona.optimizers?.length ?? 0) > 0 : persona.judgeBlock !== undefined;
}
