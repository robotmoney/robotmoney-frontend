// `bun run weighting --optimizer <key> --risk-on-share <0.05|0.5|0.95> --optimizers <file> [--param <name>=<value>]... [--sleeves a,b,c,d] [--json]`
// Runs ONE of the six optimizers of the optimizers page on what
// GET /api/dashboards/optimizers serves (issue 1914) and prints its class
// weights and its mix on the four sleeves, in the session's sleeve order,
// summing to 1. `--optimizers` is a saved answer of that route (the whole body
// or its `latest`). With no --param it runs the preset: its class weights equal
// the answer's `engines[].money`. The work is the SDK's one solve function per
// optimizer (src/allocate/weighting-rules.ts), which the house runner calls too.
//
//   --optimizer <key>      naive, inverse_vol, equal_risk, risk_budget, min_variance or markowitz.
//   --risk-on-share <x>    the regime's risk-on share: 0.05 (risk_off), 0.5 (neutral) or 0.95 (risk_on).
//   --optimizers <file>    a saved GET /api/dashboards/optimizers answer.
//   --param <name>=<value> an optimizer parameter (repeatable): risk_budget takes cryptoRiskBudget,
//                          markowitz takes expectedReturn.<class>; the other four take none.
//   --sleeves <list>       the session's sleeves in the brief's order (default: the Hard Assets order).
//   --json                 print the result as one JSON object (the default prints the same).
//
// Exit status: 0 on success; 2 for a usage error, an unknown optimizer or a
// parameter the optimizer does not take; 1 for an unreadable or unsuitable file.
import { readFileSync } from "node:fs";
import { CLASS_TO_SLEEVE, DEFAULT_SLEEVE_ORDER, WEIGHTING_RULE_KEYS, optimizerMix, solveInputOf, solveOptimizer, type OptimizerParams, type OptimizerSolveInput, type WeightingRuleKey } from "../src/allocate/weighting-rules.ts";
import { parseArgs, resolveFromCaller, UsageError } from "./args.ts";

const USAGE = "usage: bun run weighting --optimizer <key> --risk-on-share <0.05|0.5|0.95> --optimizers <file> [--param <name>=<value>]... [--sleeves a,b,c,d] [--json]";
const RISK_ON_SHARES = [0.05, 0.5, 0.95];

function fail(e: unknown, code: number): never {
  console.error(`${(e as Error).name}: ${(e as Error).message}`);
  if (code === 2) console.error(USAGE);
  process.exit(code);
}

/** Pull every `--param name=value` out of argv (parseArgs takes each option once). */
function takeParams(argv: readonly string[]): { rest: string[]; params: Record<string, number> } {
  const rest: string[] = [];
  const params: Record<string, number> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--param") {
      rest.push(argv[i]!);
      continue;
    }
    const pair = argv[++i];
    const eq = pair === undefined ? -1 : pair.indexOf("=");
    if (pair === undefined || pair.startsWith("--") || eq < 1) throw new UsageError("--param needs <name>=<value>");
    const name = pair.slice(0, eq);
    const value = Number(pair.slice(eq + 1));
    if (pair.slice(eq + 1).trim() === "" || !Number.isFinite(value)) throw new UsageError(`--param ${name} needs a finite number, got ${JSON.stringify(pair.slice(eq + 1))}`);
    if (Object.hasOwn(params, name)) throw new UsageError(`--param ${name} given more than once`);
    params[name] = value;
  }
  return { rest, params };
}

let optimizer: WeightingRuleKey;
let riskOnShare: number;
let file: string;
let params: OptimizerParams;
let sleeves: readonly string[] = DEFAULT_SLEEVE_ORDER;
try {
  const taken = takeParams(process.argv.slice(2));
  params = taken.params;
  const args = parseArgs(taken.rest, { flags: ["--json"], values: ["--optimizer", "--risk-on-share", "--optimizers", "--sleeves"], maxPositionals: 0 });
  for (const required of ["--optimizer", "--risk-on-share", "--optimizers"]) if (!args.values.has(required)) throw new UsageError(`${required} is required`);
  const key = args.values.get("--optimizer")!;
  if (!(WEIGHTING_RULE_KEYS as readonly string[]).includes(key)) throw new UsageError(`--optimizer is one of ${WEIGHTING_RULE_KEYS.join(", ")}, got ${JSON.stringify(key)}`);
  optimizer = key as WeightingRuleKey;
  riskOnShare = Number(args.values.get("--risk-on-share"));
  if (!RISK_ON_SHARES.includes(riskOnShare)) throw new UsageError(`--risk-on-share is one of ${RISK_ON_SHARES.join(", ")}, got ${JSON.stringify(args.values.get("--risk-on-share"))}`);
  file = resolveFromCaller(args.values.get("--optimizers")!, "weighting");
  const list = args.values.get("--sleeves");
  if (list !== undefined) sleeves = list.split(",").map((s) => s.trim());
} catch (e) {
  fail(e, 2);
}

let input: OptimizerSolveInput;
try {
  input = solveInputOf(JSON.parse(readFileSync(file, "utf8")));
} catch (e) {
  fail(e, 1);
}

try {
  const classWeights = solveOptimizer(optimizer, input, params);
  const mix = optimizerMix(classWeights, riskOnShare, sleeves);
  console.log(JSON.stringify({ optimizer, riskOnShare, params, classWeights, classToSleeve: CLASS_TO_SLEEVE, mix }));
} catch (e) {
  // A parameter the optimizer does not take, a sleeve list that lacks a sleeve, an input the solver refuses.
  fail(e, e instanceof RangeError ? 2 : 1);
}
