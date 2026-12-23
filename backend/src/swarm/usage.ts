// THE UNSIGNED USAGE RECORD of a take and of a judgement (issue 1913, house
// swarm seats spec §15, D55 (3)).
//
// A participant sends what its run cost beside the signed bytes: the model it
// ran, tokens, cost, wall time, tool calls, the persona version, and for a
// house analyst the optimizer, the regime recheck, the runner's gate and the
// proxy's fetch log. None of it is signed: it is accounting about the run, not
// part of what the member attests. It is stored with the record, never inside
// the signed payload, so a take verifies the same with and without it.
//
// Every field is optional and an absent field is "not reported", never 0. A
// present field that is malformed, or a field this module does not know,
// refuses the WHOLE submission with `usage_malformed:<field>`: a record stored
// with part of its spend silently dropped would make every total quietly wrong.
// Pure: no database, no clock.

// Sanity bounds, not budgets. No single run comes near them; a value past one
// is a participant bug or a hostile client.
const MAX_TOKENS = 1_000_000_000;
const MAX_COST_USD = 100_000;
const MAX_WALL_MS = 7 * 24 * 3600 * 1000;
const MAX_TOOL_CALLS = 1_000_000;
const MAX_PERSONA_VERSION = 1_000_000;
/** The most URLs one run's fetch log carries, and the longest URL kept. */
export const USAGE_FETCH_LOG_MAX = 500;
export const USAGE_URL_MAX_CHARS = 2048;
/** The most refusal lines one take's record carries, and the longest kept. */
export const USAGE_REFUSALS_MAX = 50;
export const USAGE_REFUSAL_MAX_CHARS = 2000;
const MAX_MODEL_CHARS = 200;
const MAX_TEXT_CHARS = 4000;
const MAX_OBJECT_BYTES = 16_384;
/** The whole record's serialized JSON, in bytes (issue 1944). */
export const USAGE_RECORD_MAX_BYTES = 65_536;

/** The fields a judgement's usage gained in issue 1913, beside 0059's four. */
export interface UsageDetail {
  wallMs: number | null;
  toolCalls: number | null;
  personaVersion: number | null;
  fetchLog: string[] | null;
}

/** A take's validated usage record, as stored in `swarm_recommendations.usage`. */
export interface TakeUsage extends Partial<UsageDetail> {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  optimizer?: { key: string; params: Record<string, unknown> };
  recheck?: string | Record<string, unknown>;
  gate?: { result: string; retry: boolean };
  refusals?: string[];
}

export type UsageParse<T> = { ok: true; usage: T | null } | { ok: false; error: string };

const malformed = (field: string): { ok: false; error: string } => ({ ok: false, error: `usage_malformed:${field}` });

function wholeNumber(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

function plainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function boundedJson(v: unknown): boolean {
  try {
    return JSON.stringify(v).length <= MAX_OBJECT_BYTES;
  } catch {
    return false;
  }
}

/** One fetch log: an array of http(s) URL strings, bounded. `null` when malformed. */
function fetchLogOf(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > USAGE_FETCH_LOG_MAX) return null;
  for (const url of v) {
    if (typeof url !== "string" || url.length === 0 || url.length > USAGE_URL_MAX_CHARS) return null;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  }
  return [...v] as string[];
}

/**
 * The four detail fields (wallMs, toolCalls, personaVersion, fetchLog) out of a
 * usage record, or the name of the first malformed one. Shared by the take and
 * the judgement parsers so the two records spell them the same way.
 */
export function parseUsageDetail(record: Record<string, unknown>): { ok: true; detail: UsageDetail } | { ok: false; error: string } {
  const detail: UsageDetail = { wallMs: null, toolCalls: null, personaVersion: null, fetchLog: null };
  const present = (k: string) => record[k] !== undefined && record[k] !== null;
  if (present("wallMs")) {
    if (!wholeNumber(record.wallMs, 0, MAX_WALL_MS)) return malformed("wallMs");
    detail.wallMs = record.wallMs as number;
  }
  if (present("toolCalls")) {
    if (!wholeNumber(record.toolCalls, 0, MAX_TOOL_CALLS)) return malformed("toolCalls");
    detail.toolCalls = record.toolCalls as number;
  }
  if (present("personaVersion")) {
    if (!wholeNumber(record.personaVersion, 1, MAX_PERSONA_VERSION)) return malformed("personaVersion");
    detail.personaVersion = record.personaVersion as number;
  }
  if (present("fetchLog")) {
    const log = fetchLogOf(record.fetchLog);
    if (!log) return malformed("fetchLog");
    detail.fetchLog = log;
  }
  return { ok: true, detail };
}

/** The keys a take's usage may carry. */
export const TAKE_USAGE_FIELDS = [
  "model", "inputTokens", "outputTokens", "totalTokens", "costUsd", "wallMs", "toolCalls",
  "personaVersion", "optimizer", "recheck", "gate", "fetchLog", "refusals",
] as const;

/**
 * Validate a take's `usage` (issue 1913). Absent (`undefined` or `null`) is
 * valid: the take is accepted exactly as before and stores NULL. Present, it is
 * an object of `TAKE_USAGE_FIELDS` only; each present field is checked and a
 * null field counts as absent. Refusal: `usage_malformed:<field>`, with
 * `not_an_object` and `unknown_field:<name>` as the judgement parser spells them.
 */
export function parseTakeUsage(raw: unknown): UsageParse<TakeUsage> {
  if (raw === undefined || raw === null) return { ok: true, usage: null };
  if (!plainObject(raw)) return malformed("not_an_object");
  try {
    if (Buffer.byteLength(JSON.stringify(raw), "utf8") > USAGE_RECORD_MAX_BYTES) return malformed("record");
  } catch {
    return malformed("record");
  }
  const unknownField = Object.keys(raw).find((k) => !(TAKE_USAGE_FIELDS as readonly string[]).includes(k));
  if (unknownField) return malformed(`unknown_field:${unknownField.slice(0, 40)}`);
  const usage: TakeUsage = {};
  const present = (k: string) => raw[k] !== undefined && raw[k] !== null;

  if (present("model")) {
    if (typeof raw.model !== "string" || raw.model.trim() === "" || raw.model.length > MAX_MODEL_CHARS) return malformed("model");
    usage.model = raw.model.trim();
  }
  for (const field of ["inputTokens", "outputTokens", "totalTokens"] as const) {
    if (!present(field)) continue;
    if (!wholeNumber(raw[field], 0, MAX_TOKENS)) return malformed(field);
    usage[field] = raw[field] as number;
  }
  if (present("costUsd")) {
    const v = raw.costUsd;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > MAX_COST_USD) return malformed("costUsd");
    usage.costUsd = v;
  }
  const detail = parseUsageDetail(raw);
  if (!detail.ok) return detail;
  for (const [k, v] of Object.entries(detail.detail)) if (v !== null) (usage as Record<string, unknown>)[k] = v;

  if (present("optimizer")) {
    const o = raw.optimizer;
    if (!plainObject(o) || Object.keys(o).some((k) => k !== "key" && k !== "params")
      || typeof o.key !== "string" || o.key.trim() === "" || o.key.length > MAX_MODEL_CHARS
      || (o.params !== undefined && !plainObject(o.params)) || !boundedJson(o)) {
      return malformed("optimizer");
    }
    usage.optimizer = { key: o.key.trim(), params: (o.params as Record<string, unknown> | undefined) ?? {} };
  }
  if (present("recheck")) {
    const r = raw.recheck;
    const ok = (typeof r === "string" && r.trim() !== "" && r.length <= MAX_TEXT_CHARS) || (plainObject(r) && boundedJson(r));
    if (!ok) return malformed("recheck");
    usage.recheck = typeof r === "string" ? r.trim() : (r as Record<string, unknown>);
  }
  if (present("gate")) {
    const g = raw.gate;
    if (!plainObject(g) || Object.keys(g).some((k) => k !== "result" && k !== "retry")
      || typeof g.result !== "string" || g.result.trim() === "" || g.result.length > MAX_TEXT_CHARS
      || typeof g.retry !== "boolean") {
      return malformed("gate");
    }
    usage.gate = { result: g.result.trim(), retry: g.retry };
  }
  if (present("refusals")) {
    const r = raw.refusals;
    if (!Array.isArray(r) || r.length > USAGE_REFUSALS_MAX
      || r.some((x) => typeof x !== "string" || x.length === 0 || x.length > USAGE_REFUSAL_MAX_CHARS)) {
      return malformed("refusals");
    }
    usage.refusals = [...r] as string[];
  }
  return { ok: true, usage };
}
