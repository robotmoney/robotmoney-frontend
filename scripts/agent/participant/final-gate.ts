// THE FINAL GATE (house swarm seats spec §9; D104 items 3 and 9; issue 1914).
//
// The runner, not the agent, checks the agent's draft before the participant
// signs it. A draft that fails any of the thirteen checks is not submitted: the
// agent gets ONE retry carrying the refusal text, and a second failure files
// nothing and leaves the seat absent. No templated or fallback take is ever
// submitted in its place (D53).
//
//   1. the weights sum to 1;
//   2. they name the four canonical sleeves;
//   3. `optimizer.riskOnShare` matches the regime;
//   4. `optimizer.key` is in the persona's optimizers, the parameters the draft
//      states (`optimizerParams`, beside the view fields) are parameters that
//      optimizer takes and are in the persona's bounds, and `optimizer.mix`
//      equals the runner's own recomputation with the SDK's shared solve
//      function on the same /optimizers answer;
//   5. `limitPp` equals the persona's;
//   6. `gapPp` is at most `limitPp`, measured by the contract's `takeViewOf`;
//   7. all five view fields and `profile` pass the contract's refusal functions;
//   8. every citation is an https URL the run fetched from an allowed host, per
//      the egress proxy's fetch log;
//   9. the text is one the API stores (`TAKE_BODY_MAX_CHARS`, measured after
//      the trim as the API measures it), and there is one;
//   10. the stance is one of the contract's;
//   11. the confidence is a number from 0 to 1;
//   12. the draft carries no field the API would refuse;
//   13. the text is the ten sections in order, each within its budget (take-sections.ts).
//
// A persona's machine rules (issue 1917) add to checks 2 and 4: a sleeve held at
// or above a floor, and the optimizer parameters a draft must state.
//
// Pure: it reads nothing and fetches nothing; the runner hands it the brief's
// facts, the /optimizers answer and the fetch log. It ships in the participant
// image, so it imports only the contract, the SDK's pure solver module and the
// participant's own files.
import { STANCES, TAKE_BODY_MAX_CHARS,
  isHttpsUrl, takeProfileRefusal, takeViewOf, takeViewRefusal, TAKE_VIEW_RISK_ON_SHARE,
} from "@robotmoney/contract";
import { MODEL_FIELDS, RUNNER_FIELDS } from "./take-fields.ts";
import { bodyProblems, SECTION_PROBLEMS_FIELD } from "./take-sections.ts";
import {
  checkOptimizerParams, optimizerMix, solveInputOf, solveOptimizer, WEIGHTING_RULE_KEYS, type OptimizerParams, type WeightingRuleKey,
} from "../../../packages/analyst-sdk/src/allocate/weighting-rules.ts";
import { SDK_SOURCE_HOSTS } from "./egress-proxy.ts";
import type { HousePersona, PersonaParam } from "./personas.ts";

/** The weights sum to 1 within this (agents round; a sum off by more is a draft that did not normalize). */
export const WEIGHT_SUM_TOLERANCE = 1e-6;
/** The stated mix equals the recomputation within this per sleeve: finer than the site's 0.01 pp gap, coarser than a pasted double. */
export const MIX_TOLERANCE = 1e-6;
/** The persona's limit equals the draft's within this (float noise only). */
export const LIMIT_TOLERANCE = 1e-9;
/** The origins the public site serves the API under; a citation of a route the run read from the API names one of these. */
export const DEFAULT_PUBLIC_ORIGINS: readonly string[] = Object.freeze(["https://robotmoney.network"]);

/** The draft's own field for the parameters the optimizer ran with. It is stripped before signing and recorded in `usage.optimizer`. */
export const OPTIMIZER_PARAMS_FIELD = "optimizerParams";

/** Each check's number and name, as the refusal text and the usage record spell them. */
export const GATE_CHECKS = [
  "weights_sum", "weights_sleeves", "risk_on_share", "optimizer", "limit_pp", "gap", "view_fields", "citations", "body", "stance", "confidence", "fields", "sections",
] as const;
export type GateCheckName = (typeof GATE_CHECKS)[number];

export interface GateContext {
  persona: Pick<HousePersona, "handle" | "limitPp" | "optimizers" | "params" | "machineRules">;
  /** The session's sleeves in the brief's order (`takeSchema.optimizer.mix.buckets`). */
  bucketOrder: readonly string[];
  /** The brief's regime label, or null when it carries none (any of the three shares is then accepted). */
  regimeLabel: string | null;
  /** The body of GET /api/dashboards/optimizers (the whole answer or its `latest`). */
  optimizers: unknown;
  /** Every URL the run fetched, per the egress proxy's fetch log. */
  fetchLog: readonly string[];
  /** The API origin the fetch log names (the compose-internal one). */
  apiOrigin: string;
  /** The origins a citation names the API under. Default `DEFAULT_PUBLIC_ORIGINS`. */
  publicOrigins?: readonly string[];
  /** The SDK source hosts a citation may name. Default `SDK_SOURCE_HOSTS`. */
  sourceHosts?: readonly string[];
}

export interface GateCheck {
  /** 1 to 13. */
  n: number;
  name: GateCheckName;
  ok: boolean;
  /** The refusal, when `ok` is false. */
  reason?: string;
}

export interface GateResult {
  ok: boolean;
  checks: GateCheck[];
  /** The draft as it is signed: every field but the optimizer parameters. */
  signed: Record<string, unknown>;
  /** The optimizer parameters the draft stated (recorded unsigned in `usage.optimizer`). */
  optimizerParams: Record<string, number>;
  /** The draft's `gapPp` by the contract's `takeViewOf`, when it has a view. */
  gapPp: number | null;
  /** The refusal text the agent gets on its retry: every failing check by number and name. Null when the draft passes. */
  refusal: string | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** One persona parameter against a stated value: a fixed value must equal it, a bound must contain it. */
function inBounds(bound: PersonaParam, value: number): boolean {
  return Array.isArray(bound) ? value >= bound[0]! && value <= bound[1]! : Math.abs(value - (bound as number)) <= 1e-12;
}

function paramsOf(draft: Record<string, unknown>): { params: Record<string, number>; problem?: string } {
  const raw = draft[OPTIMIZER_PARAMS_FIELD];
  if (raw === undefined) return { params: {} };
  if (!isObj(raw)) return { params: {}, problem: `${OPTIMIZER_PARAMS_FIELD} must be an object of name: number` };
  const params: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isNum(v)) return { params: {}, problem: `${OPTIMIZER_PARAMS_FIELD}.${k} must be a finite number` };
    params[k] = v;
  }
  return { params };
}

/** The citations of every finding, in order. */
function citationsOf(draft: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (Array.isArray(draft.findings)) for (const f of draft.findings) if (isObj(f) && Array.isArray(f.citations)) for (const c of f.citations) out.push(String(c));
  return out;
}

function withoutFragment(url: string): string {
  const at = url.indexOf("#");
  return at < 0 ? url : url.slice(0, at);
}

/**
 * Whether `citation` was fetched by the run from an allowed host. A request the
 * run made to the API (a plain http URL on the compose network) is the public
 * site's URL for the same path; a request to an SDK source host is its own URL;
 * a CONNECT tunnel is logged as `https://<host>/` (the proxy cannot read the
 * path inside it, issue 1913), so it vouches for its host's root only; a deeper path needs its own logged fetch.
 */
export function citationFetched(citation: string, ctx: Pick<GateContext, "fetchLog" | "apiOrigin" | "publicOrigins" | "sourceHosts">): { ok: boolean; reason?: string } {
  if (!isHttpsUrl(citation)) return { ok: false, reason: `${JSON.stringify(citation.slice(0, 120))} is not an https:// address` };
  const publicOrigins = (ctx.publicOrigins ?? DEFAULT_PUBLIC_ORIGINS).map((o) => new URL(o).origin);
  const sourceHosts = (ctx.sourceHosts ?? SDK_SOURCE_HOSTS).map((h) => h.toLowerCase());
  const cited = new URL(withoutFragment(citation));
  const publicSite = publicOrigins.includes(cited.origin);
  if (!publicSite && !sourceHosts.includes(cited.hostname.toLowerCase())) {
    return { ok: false, reason: `${cited.hostname} is not an allowed host (the API's public site or ${sourceHosts.join(", ")})` };
  }
  const api = new URL(ctx.apiOrigin);
  const fetched = new Set<string>();
  const tunnelled = new Set<string>();
  for (const raw of ctx.fetchLog) {
    let u: URL;
    try {
      u = new URL(withoutFragment(raw));
    } catch {
      continue;
    }
    if (u.origin === api.origin) {
      for (const o of publicOrigins) fetched.add(`${o}${u.pathname}${u.search}`);
    } else if (u.protocol === "https:" && u.pathname === "/" && u.search === "") {
      tunnelled.add(u.hostname.toLowerCase());
      fetched.add(u.href);
    } else {
      fetched.add(u.href);
    }
  }
  if (fetched.has(cited.href) || fetched.has(cited.href.replace(/\/$/, ""))) return { ok: true };
  if (!publicSite && tunnelled.has(cited.hostname.toLowerCase()) && cited.pathname === "/" && cited.search === "") return { ok: true };
  return { ok: false, reason: `${citation.slice(0, 160)} is not in this run's fetch log` };
}

/** The draft without the optimizer parameters: the bytes the member signs. */
export function signedDraftOf(draft: Record<string, unknown>): Record<string, unknown> {
  const { [OPTIMIZER_PARAMS_FIELD]: _params, ...signed } = draft;
  return signed;
}

/**
 * Run the thirteen checks. Never throws on a bad draft: every problem is a failing
 * check with its reason, so the refusal text names all of them at once.
 */
export function runFinalGate(draft: Record<string, unknown>, ctx: GateContext): GateResult {
  const checks: GateCheck[] = GATE_CHECKS.map((name, i) => ({ n: i + 1, name, ok: true }));
  const fail = (name: GateCheckName, reason: string): void => {
    const c = checks[GATE_CHECKS.indexOf(name)]!;
    if (c.ok) {
      c.ok = false;
      c.reason = reason;
    }
  };
  const signed = signedDraftOf(draft);
  const { params, problem } = paramsOf(draft);

  // 1 and 2: the weights.
  const weights = Array.isArray(draft.weights) ? (draft.weights as unknown[]) : null;
  if (weights === null || weights.length === 0) {
    fail("weights_sum", "the draft carries no weights");
    fail("weights_sleeves", "the draft carries no weights");
  } else {
    const entries = weights.filter(isObj);
    const total = entries.reduce((a, e) => a + (isNum(e.weight) ? e.weight : NaN), 0);
    if (entries.length !== weights.length || !Number.isFinite(total) || Math.abs(total - 1) > WEIGHT_SUM_TOLERANCE) {
      fail("weights_sum", `the weights sum to ${Number.isFinite(total) ? total : "a value that is not a number"}, not 1 (within ${WEIGHT_SUM_TOLERANCE})`);
    }
    const named = entries.map((e) => String(e.bucket));
    const missing = ctx.bucketOrder.filter((b) => !named.includes(b));
    const foreign = named.filter((b) => !ctx.bucketOrder.includes(b));
    const repeated = named.filter((b, i) => named.indexOf(b) !== i);
    if (missing.length > 0 || foreign.length > 0 || repeated.length > 0 || entries.some((e) => !isNum(e.weight) || e.weight < 0)) {
      fail("weights_sleeves", `the weights must name exactly ${ctx.bucketOrder.join(", ")}, once each, each at least 0${missing.length ? `; missing ${missing.join(", ")}` : ""}${foreign.length ? `; foreign ${foreign.join(", ")}` : ""}${repeated.length ? `; repeated ${repeated.join(", ")}` : ""}`);
    }
  }

  // A persona's machine-checkable hard rule on the final weights (issue 1917): a sleeve held at or above its floor.
  for (const [sleeve, floor] of Object.entries(ctx.persona.machineRules?.minWeights ?? {})) {
    const held = Array.isArray(draft.weights) ? (draft.weights as unknown[]).filter(isObj).find((e) => e.bucket === sleeve) : undefined;
    const weight = held !== undefined && isNum(held.weight) ? held.weight : 0;
    if (weight < floor - 1e-12) fail("weights_sleeves", `${ctx.persona.handle}'s hard rule: ${sleeve} must hold at least ${floor}, the draft holds ${weight}`);
  }

  const optimizer = isObj(draft.optimizer) ? draft.optimizer : null;

  // 3: the risk-on share matches the regime.
  const shares = TAKE_VIEW_RISK_ON_SHARE as Readonly<Record<string, number>>;
  const expected = ctx.regimeLabel !== null && Object.hasOwn(shares, ctx.regimeLabel) ? shares[ctx.regimeLabel]! : null;
  const share = optimizer?.riskOnShare;
  if (!isNum(share)) fail("risk_on_share", "optimizer.riskOnShare is missing or not a number");
  else if (expected !== null ? share !== expected : !Object.values(shares).includes(share)) {
    fail("risk_on_share", expected !== null ? `optimizer.riskOnShare is ${share}; the session's regime (${ctx.regimeLabel}) sets ${expected}` : `optimizer.riskOnShare is ${share}; it must be one of ${Object.values(shares).join(", ")}`);
  }

  // 4: the optimizer, its parameters and its mix.
  const key = optimizer?.key;
  const allowed = ctx.persona.optimizers ?? [];
  if (typeof key !== "string" || !(WEIGHTING_RULE_KEYS as readonly string[]).includes(key)) {
    fail("optimizer", `optimizer.key ${JSON.stringify(key)} is not one of ${WEIGHTING_RULE_KEYS.join(", ")}`);
  } else if (!allowed.includes(key as WeightingRuleKey)) {
    fail("optimizer", `optimizer.key ${key} is not among ${ctx.persona.handle}'s optimizers (${allowed.join(", ")})`);
  } else if (problem !== undefined) {
    fail("optimizer", problem);
  } else {
    const bounds = ctx.persona.params?.[key as WeightingRuleKey] ?? {};
    // A persona's machine-checkable hard rule on the parameters (issue 1917): the draft states each one it names.
    const missingParams = (ctx.persona.machineRules?.requiredParams?.[key as WeightingRuleKey] ?? []).filter((name) => !(name in params));
    if (missingParams.length > 0) fail("optimizer", `${ctx.persona.handle}'s hard rule: a ${key} draft must state ${missingParams.join(", ")} in ${OPTIMIZER_PARAMS_FIELD}`);
    let solveInput: ReturnType<typeof solveInputOf> | null = null;
    try {
      solveInput = solveInputOf(ctx.optimizers);
    } catch (e) {
      fail("optimizer", `the runner cannot recompute the mix: ${(e as Error).message}`);
    }
    if (solveInput !== null) {
      try {
        checkOptimizerParams(key as WeightingRuleKey, params, solveInput.assets);
        for (const [name, value] of Object.entries(params)) {
          const bound = bounds[name];
          if (bound === undefined) throw new RangeError(`parameter ${JSON.stringify(name)} of ${key} is not one ${ctx.persona.handle} may set (persona params: ${Object.keys(bounds).join(", ") || "none"})`);
          if (!inBounds(bound, value)) throw new RangeError(`parameter ${JSON.stringify(name)} of ${key} is ${value}, outside ${ctx.persona.handle}'s bound ${Array.isArray(bound) ? `[${bound[0]}, ${bound[1]}]` : `fixed ${bound}`}`);
        }
        // The persona's fixed values stand for the parameters the draft does not state.
        const effective: Record<string, number> = {};
        for (const [name, bound] of Object.entries(bounds)) if (!Array.isArray(bound)) effective[name] = bound as number;
        Object.assign(effective, params);
        const recomputed = optimizerMix(solveOptimizer(key as WeightingRuleKey, solveInput, effective as OptimizerParams), isNum(share) ? share : 0, ctx.bucketOrder);
        const stated = Array.isArray(optimizer?.mix) ? (optimizer!.mix as unknown[]) : [];
        const gaps = recomputed.filter((r, i) => {
          const s = stated[i];
          return !isObj(s) || s.bucket !== r.bucket || !isNum(s.weight) || Math.abs(s.weight - r.weight) > MIX_TOLERANCE;
        });
        if (stated.length !== recomputed.length || gaps.length > 0) {
          fail("optimizer", `optimizer.mix is not what the SDK's ${key} solve gives on the served /optimizers answer at riskOnShare ${share} (it differs on ${(gaps.length ? gaps.map((g) => g.bucket) : ctx.bucketOrder).join(", ")}; expected ${JSON.stringify(recomputed.map((r) => ({ bucket: r.bucket, weight: Number(r.weight.toPrecision(9)) })))})`);
        }
      } catch (e) {
        fail("optimizer", (e as Error).message);
      }
    }
  }

  // 5: the limit is the persona's.
  if (!isNum(draft.limitPp) || ctx.persona.limitPp === undefined || Math.abs(draft.limitPp - ctx.persona.limitPp) > LIMIT_TOLERANCE) {
    fail("limit_pp", `limitPp is ${JSON.stringify(draft.limitPp)}; ${ctx.persona.handle}'s limit is ${ctx.persona.limitPp}`);
  }

  // 6: the gap is within the limit, by the contract's own measure.
  const view = takeViewOf(signed);
  const gapPp = view === null ? null : view.gapPp;
  if (view === null) fail("gap", "the draft states no optimizer mix to measure the gap from");
  else if (isNum(draft.limitPp) && view.gapPp > draft.limitPp) {
    fail("gap", `the weights are ${view.gapPp} pp from optimizer.mix, above limitPp ${draft.limitPp}: pull them back toward the mix`);
  }

  // 7: the five view fields and the profile pass the contract's rules.
  const viewRefusal = takeViewRefusal(signed, { weightsAllowed: weights !== null && weights.length > 0, bucketOrder: ctx.bucketOrder, regimeLabel: ctx.regimeLabel });
  if (viewRefusal !== null && viewRefusal.code !== "view_risk_on_share_mismatch") fail("view_fields", viewRefusal.error);
  if (draft.profile === undefined) fail("view_fields", "profile_required: a house analyst states its profile (risk budget, rule following, class multipliers, settings changes and the recheck result)");
  else {
    const profileRefusal = takeProfileRefusal(signed);
    if (profileRefusal !== null) fail("view_fields", profileRefusal.error);
  }

  // 8: every citation was fetched in this run from an allowed host.
  const cited = citationsOf(draft);
  for (const citation of cited) {
    const r = citationFetched(citation, ctx);
    if (!r.ok) {
      fail("citations", r.reason!);
      break;
    }
  }

  // 13: the sections. The harness joins no text when one of them is not right, so it states why instead.
  const stated = draft[SECTION_PROBLEMS_FIELD];
  if (stated !== undefined) fail("sections", Array.isArray(stated) ? stated.map(String).join("; ") : `${SECTION_PROBLEMS_FIELD} is the runner's own field`);

  // 9 to 12: what the API would refuse or could not store.
  const text = typeof draft.body === "string" ? draft.body.trim() : "";
  if (text === "" && stated === undefined) fail("body", "the draft carries no text");
  else if (text.length > TAKE_BODY_MAX_CHARS) fail("body", `the text is ${text.length} characters; the limit is ${TAKE_BODY_MAX_CHARS}`);
  const misshapen = text === "" ? [] : bodyProblems(text);
  if (misshapen.length > 0) fail("sections", misshapen.join("; "));
  const said = (v: unknown): string => (JSON.stringify(v) ?? "missing").slice(0, 60);
  if (typeof draft.stance !== "string" || !(STANCES as readonly string[]).includes(draft.stance.trim())) {
    fail("stance", `stance is ${said(draft.stance)}; it must be one of ${STANCES.join(", ")}`);
  }
  if (!isNum(draft.confidence) || draft.confidence < 0 || draft.confidence > 1) {
    fail("confidence", `confidence is ${said(draft.confidence)}; it must be a number from 0 to 1`);
  }
  const unknown = Object.keys(draft).filter((k) => k !== OPTIMIZER_PARAMS_FIELD && k !== SECTION_PROBLEMS_FIELD && !MODEL_FIELDS.includes(k) && !RUNNER_FIELDS.includes(k));
  if (unknown.length > 0) fail("fields", `the draft carries fields no take has: ${unknown.slice(0, 10).map((k) => k.slice(0, 40)).join(", ")}`);

  const failing = checks.filter((c) => !c.ok);
  return {
    ok: failing.length === 0,
    checks,
    signed,
    optimizerParams: params,
    gapPp,
    refusal: failing.length === 0 ? null : `final gate refused the draft: ${failing.map((c) => `check ${c.n} (${c.name}): ${c.reason}`).join("; ")}`,
  };
}
