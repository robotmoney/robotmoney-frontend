// scripts/release/runbook.ts — the release runbooks as YAML (D61, D70).
//
// A template (runbooks/templates/<name>.yaml) is the general runbook: every
// step a kind of release runs, in order. `kitchen-sink`, the full-stack
// release, is the default. A release's own runbook
// (runbooks/releases/vA.B.C.yaml) names one template and holds a full copy of
// its steps, plus the steps and checks only that release needs. It only adds:
// every template step stays, unchanged and in the template's order. An added
// step may sit anywhere, and carries `added: <its release>`. `web` is the
// kitchen-sink subset a web-only release runs (owner, 2026-11-11): each release
// runbook is held to the template it names.
//
// The runner runs the release's runbook (./run.ts). It refuses one that drops,
// edits or reorders a template step, so a release can never silently skip a
// standing check. The step-list hash (./steps.ts stepListHash) is taken over
// the release runbook's steps, so a copy with no additions has the template's
// hash.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NotBeforeTemplate, ReceiptSpec, StepHost, StepPhase, StepTemplate } from "./steps.ts";

/** Where the templates and the release runbooks live. */
export const RUNBOOKS_DIR = join(dirname(fileURLToPath(import.meta.url)), "runbooks");

/**
 * The templates a release may name. `kitchen-sink` is the full-stack release.
 * `web` is the kitchen-sink subset for a release that ships only the website
 * through this runner (owner, 2026-11-11: "The web release is a variation of
 * the kitchen sink release"). ./runbooks/web-content.yaml, run by
 * ./web-release.ts on its own release line (D81), is no template: this loader
 * never reads it.
 */
export const TEMPLATE_NAMES = ["kitchen-sink", "web"] as const;
export type TemplateName = (typeof TEMPLATE_NAMES)[number];

/** The values of a release runbook's `web:` key: ship the release's own signed bundle, or keep the serving one. */
export const WEB_MODES = ["release", "serving"] as const;
export type WebMode = (typeof WEB_MODES)[number];

/** The template a release runbook uses when it names none. */
export const DEFAULT_TEMPLATE: TemplateName = "kitchen-sink";

/** A step of a release runbook: a template step, or one the release added. */
export interface RunbookStep extends StepTemplate {
  /** The release that added this step; absent on a template step. */
  readonly added?: string;
}

export interface Template {
  readonly name: TemplateName;
  readonly steps: readonly StepTemplate[];
}

export interface ReleaseRunbook {
  readonly release: string;
  readonly template: TemplateName;
  /** The release's prose: identity, migrations, exceptions and owner decisions. The runner reads none of it. */
  readonly notes?: string;
  /**
   * Pending migrations the release declares `compat: breaking` and carries on purpose (spec §8.5: bun smoke:down,
   * bun run migrate, bun smoke --static-port). Q12-state-baseline and P07-state-baseline refuse any breaking pending migration the release
   * does not name here. Absent: every pending migration must be additive.
   */
  readonly breaking?: readonly string[];
  /**
   * How the release's site step goes (web-serving-architecture.md §5.3, D81 amendment 2026-11-30). `serving`, the
   * default when absent: Q24-site and C12-site keep the bundle the host serves, and every `webRelease` step is
   * skipped. `release`: the release builds, signs and deploys its own bundle (Q13a/P08a-site-bundle,
   * Q24b/C12b-site-bundle-deploy, Q24c/C12c-site-check), tags `web-vA.B.C` (C06a-web-tag) and publishes it
   * (C12d-web-release); Q24-site and C12-site are skipped. The step list and its hash are the same for both.
   */
  readonly web?: WebMode;
  /** The recovery decision (SC.1): what to do before, at and after the first irreversible step. Required; the runner journals its sha256. */
  readonly recovery: string;
  /** Every PR the release ships, each with the step that checks it or why none does (Q05-scope proves the list complete). */
  readonly scope: readonly ScopeEntry[];
  readonly steps: readonly RunbookStep[];
}

/**
 * One change a release ships: its PR, in a few words, and either the step that
 * checks it landed (`check`, a step id of this runbook) or the reason no step
 * does (`none`: docs only, CI only, release tooling the run itself exercises).
 */
export interface ScopeEntry {
  readonly pr: number;
  readonly what: string;
  readonly check?: string;
  readonly none?: string;
}

/** PURE. Why a release's scope list is not one: every entry a PR with a check step of this runbook or a reason. */
export function scopeProblems(scope: unknown, steps: readonly Pick<RunbookStep, "id">[], where: string): string[] {
  if (!Array.isArray(scope) || scope.length === 0) return [`${where}: scope lists every PR the release ships, each with check: <step> or none: <reason>`];
  const out: string[] = [];
  const ids = new Set(steps.map((s) => s.id));
  const seen = new Set<number>();
  for (const e of scope) {
    if (!isObject(e) || !Number.isInteger(e.pr) || (e.pr as number) <= 0 || typeof e.what !== "string" || e.what.trim() === "") {
      out.push(`${where}: a scope entry is {pr, what, check | none}; got ${JSON.stringify(e)}`);
      continue;
    }
    const at = `${where}: scope PR ${e.pr as number}`;
    for (const k of Object.keys(e)) if (!["pr", "what", "check", "none"].includes(k)) out.push(`${at}: unknown key ${k}`);
    if (seen.has(e.pr as number)) out.push(`${at} appears twice`);
    seen.add(e.pr as number);
    const hasCheck = typeof e.check === "string" && e.check !== "";
    const hasNone = typeof e.none === "string" && e.none.trim() !== "";
    if (hasCheck === hasNone) out.push(`${at}: names exactly one of check: <step> or none: <reason>`);
    if (hasCheck && !ids.has(e.check as string)) out.push(`${at}: check ${e.check as string} is no step of this runbook`);
  }
  return out;
}

const STEP_KEYS = new Set([
  "id", "standing", "description", "host", "phase", "cmds", "env", "bootEnv", "expectExit", "receipts", "irreversible",
  "onlyFor", "notBefore", "triage", "maxMinutes", "cloneFrom", "gateAbsent", "added", "since", "stageOnly", "breakingOnly", "webRelease",
  "after", "afterSince", "changedSince", "before", "afterChangedSince", "afterBefore",
]);
const HOSTS: readonly StepHost[] = ["target", "capture", "control"];
/** The three phases, in the order they run (owner, 2026-10-16): QA is every stage step, preflight and cutover are production's. */
export const PHASES: readonly StepPhase[] = ["qa", "preflight", "cutover"];
/** A step's id names its phase: Q06-checkout (stage), P02-host-identity and C10-rolling-boot (production). */
export const PHASE_PREFIX: Readonly<Record<StepPhase, string>> = Object.freeze({ qa: "Q", preflight: "P", cutover: "C" });
/** The target each phase runs on: QA on stage only, preflight and cutover on production only. */
export const PHASE_TARGET: Readonly<Record<StepPhase, "stage" | "prod">> = Object.freeze({ qa: "stage", preflight: "prod", cutover: "prod" });

/** A step's name: its id without the phase letter and number (`Q18-migrate` and `C05-migrate` are both `migrate`). */
export const stepNameOf = (id: string): string => id.replace(/^[A-Z]\d{2}[a-z]?-/, "");

/** The QA steps with no production twin: stage's own preparation. */
export const QA_ONLY_NAMES: readonly string[] = ["lockfile", "dump", "stage-up", "role-passwords", "scope"];
/** The production steps with no QA twin: stage tags nothing and publishes no web release, and stage holds no paid CoinGecko key (issue 1664). */
export const PROD_ONLY_NAMES: readonly string[] = ["version-tag", "coingecko-credit", "web-tag", "web-release"];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** PURE. One step from its parsed YAML, or the reasons it is not one. */
export function parseStep(raw: unknown, where: string): { step: RunbookStep } | { errors: string[] } {
  if (!isObject(raw)) return { errors: [`${where}: a step is a mapping`] };
  const errors: string[] = [];
  const at = `${where} ${typeof raw.id === "string" ? raw.id : "(no id)"}`;
  for (const k of Object.keys(raw)) if (!STEP_KEYS.has(k)) errors.push(`${at}: unknown key ${k}`);
  if (typeof raw.id !== "string" || raw.id === "") errors.push(`${at}: id is a non-empty string`);
  if (!isStringArray(raw.standing)) errors.push(`${at}: standing is a list of standing check ids`);
  if (typeof raw.description !== "string" || raw.description === "") errors.push(`${at}: description is a non-empty string`);
  if (!HOSTS.includes(raw.host as StepHost)) errors.push(`${at}: host is one of ${HOSTS.join(", ")}`);
  if (!PHASES.includes(raw.phase as StepPhase)) errors.push(`${at}: phase is one of ${PHASES.join(", ")}`);
  else if (typeof raw.id === "string" && !raw.id.startsWith(PHASE_PREFIX[raw.phase as StepPhase])) errors.push(`${at}: a ${raw.phase as string} step's id starts with ${PHASE_PREFIX[raw.phase as StepPhase]}`);
  if (!Array.isArray(raw.cmds) || raw.cmds.length === 0 || !raw.cmds.every((c) => isStringArray(c) && c.length > 0)) {
    errors.push(`${at}: cmds is a non-empty list of argv lists`);
  }
  if (raw.env !== undefined && !(isObject(raw.env) && Object.values(raw.env).every((v) => typeof v === "string"))) errors.push(`${at}: env maps names to strings`);
  if (raw.bootEnv !== undefined && typeof raw.bootEnv !== "boolean") errors.push(`${at}: bootEnv is a boolean`);
  if (!Number.isInteger(raw.expectExit)) errors.push(`${at}: expectExit is an integer`);
  if (!Array.isArray(raw.receipts) || !raw.receipts.every((r) => isObject(r) && typeof r.dir === "string" && typeof r.pattern === "string" && typeof r.required === "boolean" && Object.keys(r).length === 3)) {
    errors.push(`${at}: receipts is a list of {dir, pattern, required}`);
  }
  if (typeof raw.irreversible !== "boolean") errors.push(`${at}: irreversible is a boolean`);
  if (raw.onlyFor !== undefined && raw.onlyFor !== "prod" && raw.onlyFor !== "stage") errors.push(`${at}: onlyFor is prod or stage`);
  else if (PHASES.includes(raw.phase as StepPhase) && raw.onlyFor !== PHASE_TARGET[raw.phase as StepPhase]) {
    errors.push(`${at}: a ${raw.phase as string} step runs on ${PHASE_TARGET[raw.phase as StepPhase]} only: onlyFor: "${PHASE_TARGET[raw.phase as StepPhase]}"`);
  }
  if (raw.stageOnly !== undefined && raw.stageOnly !== true) errors.push(`${at}: stageOnly is true or absent`);
  if (raw.stageOnly === true && raw.phase !== "qa") errors.push(`${at}: only a qa step is stageOnly`);
  const nb = raw.notBefore;
  if (nb !== undefined && !(isObject(nb) && typeof nb.afterStep === "string" && (nb.hours === "watchHours" || (typeof nb.hours === "number" && nb.hours > 0)) && Object.keys(nb).length === 2)) {
    errors.push(`${at}: notBefore is {afterStep, hours} with hours a positive number or watchHours`);
  }
  if (raw.triage !== undefined && typeof raw.triage !== "boolean") errors.push(`${at}: triage is a boolean`);
  if (raw.maxMinutes !== undefined && !(Number.isInteger(raw.maxMinutes) && (raw.maxMinutes as number) > 0)) errors.push(`${at}: maxMinutes is a positive integer`);
  for (const k of ["cloneFrom", "gateAbsent", "added", "since"] as const) {
    if (raw[k] !== undefined && (typeof raw[k] !== "string" || raw[k] === "")) errors.push(`${at}: ${k} is a non-empty string`);
  }
  if (raw.breakingOnly !== undefined && typeof raw.breakingOnly !== "boolean") errors.push(`${at}: breakingOnly is a boolean`);
  if (raw.webRelease !== undefined && typeof raw.webRelease !== "boolean") errors.push(`${at}: webRelease is a boolean`);
  if (raw.since !== undefined && typeof raw.since === "string" && !/^v\d+\.\d+\.\d+$/.test(raw.since)) errors.push(`${at}: since is a release name (vA.B.C)`);
  if (raw.after !== undefined && !(isStringArray(raw.after) && raw.after.length > 0 && raw.after.every((a) => a !== ""))) errors.push(`${at}: after is a non-empty list of earlier step ids`);
  if (raw.after !== undefined && raw.irreversible === true) errors.push(`${at}: an irreversible step carries no after; it waits for every earlier step`);
  if (raw.afterSince !== undefined && !(typeof raw.afterSince === "string" && /^v\d+\.\d+\.\d+$/.test(raw.afterSince))) errors.push(`${at}: afterSince is a release name (vA.B.C)`);
  if (raw.afterSince !== undefined && raw.after === undefined) errors.push(`${at}: afterSince goes with after`);
  if (raw.afterChangedSince !== undefined && !(typeof raw.afterChangedSince === "string" && /^v\d+\.\d+\.\d+$/.test(raw.afterChangedSince))) errors.push(`${at}: afterChangedSince is a release name (vA.B.C)`);
  if ((raw.afterChangedSince === undefined) !== (raw.afterBefore === undefined)) errors.push(`${at}: afterChangedSince and afterBefore go together`);
  if (raw.afterBefore !== undefined && !(isStringArray(raw.afterBefore) && raw.afterBefore.length > 0 && raw.afterBefore.every((a) => a !== ""))) errors.push(`${at}: afterBefore is a non-empty list of earlier step ids`);
  if (raw.afterChangedSince !== undefined && raw.after === undefined) errors.push(`${at}: afterChangedSince goes with after`);
  if (raw.changedSince !== undefined && !(typeof raw.changedSince === "string" && /^v\d+\.\d+\.\d+$/.test(raw.changedSince))) errors.push(`${at}: changedSince is a release name (vA.B.C)`);
  if ((raw.changedSince === undefined) !== (raw.before === undefined)) errors.push(`${at}: changedSince and before go together`);
  const b = raw.before;
  const beforeOk = isObject(b) && Object.keys(b).every((k) => ["description", "cmds", "host", "notBefore", "maxMinutes"].includes(k))
    && typeof b.description === "string" && b.description !== "" && Array.isArray(b.cmds) && b.cmds.length > 0 && b.cmds.every((c) => isStringArray(c) && c.length > 0)
    && (b.host === undefined || HOSTS.includes(b.host as StepHost))
    && (b.notBefore === undefined || (isObject(b.notBefore) && typeof b.notBefore.afterStep === "string" && (b.notBefore.hours === "watchHours" || (typeof b.notBefore.hours === "number" && b.notBefore.hours > 0)) && Object.keys(b.notBefore).length === 2))
    && (b.maxMinutes === undefined || (Number.isInteger(b.maxMinutes) && (b.maxMinutes as number) > 0));
  if (b !== undefined && !beforeOk) {
    errors.push(`${at}: before is {description, cmds} (and host when it moved, notBefore when the change dropped it, maxMinutes when it moved), the step as an earlier release ran it`);
  }
  if (errors.length > 0) return { errors };

  // Fixed key order inside receipts and notBefore: the hash sees them as the code wrote them before the YAML did.
  const step: Record<string, unknown> = {
    id: raw.id, standing: raw.standing, description: raw.description, host: raw.host, phase: raw.phase, cmds: raw.cmds,
    expectExit: raw.expectExit,
    receipts: (raw.receipts as ReceiptSpec[]).map((r) => ({ dir: r.dir, pattern: r.pattern, required: r.required })),
    irreversible: raw.irreversible,
  };
  for (const k of ["env", "bootEnv", "onlyFor", "triage", "maxMinutes", "cloneFrom", "gateAbsent", "added", "since", "stageOnly", "breakingOnly", "webRelease", "after", "afterSince", "changedSince", "before", "afterChangedSince", "afterBefore"] as const) {
    if (raw[k] !== undefined) step[k] = raw[k];
  }
  if (nb !== undefined) step.notBefore = { afterStep: (nb as NotBeforeTemplate).afterStep, hours: (nb as NotBeforeTemplate).hours };
  return { step: step as unknown as RunbookStep };
}

/**
 * PURE. Why a step list is not a rehearsal: every production step (preflight or
 * cutover) has a QA step of the same name and body, in the same order, so what
 * stage ran is what production runs. Preparation (QA_ONLY_NAMES) and the version
 * tag (PROD_ONLY_NAMES) have no twin; a QA step marked `stageOnly` (it writes
 * where production must not) has none either. Ids, phase, onlyFor, added and
 * descriptions differ by construction and are not compared; every other field
 * is, with phase letters and numbers stripped from the step ids it names.
 */
/**
 * Step names whose QA step and production twin may run different commands (owner, 2026-11-20): stage's
 * backup hard-links the dump Q02-dump used, so a stage run takes no second capture of production; the
 * production backup still captures fresh. The order and the twin pairing still hold.
 */
export const TWIN_COMMANDS_MAY_DIFFER: readonly string[] = ["backup"];

export function twinProblems(steps: readonly RunbookStep[], where: string): string[] {
  const out: string[] = [];
  const norm = (v: unknown): unknown => {
    if (typeof v === "string") return v.replace(/\b[QPC]\d{2}[a-z]?-/g, "");
    if (Array.isArray(v)) return v.map(norm);
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)]));
    return v;
  };
  const body = (s: RunbookStep) => {
    const { id: _id, phase: _phase, onlyFor: _onlyFor, added: _added, stageOnly: _stageOnly, description: _description, ...rest } = s as RunbookStep & { stageOnly?: boolean };
    // A QA step may wait for stage's own preparation (Q01 to Q05), which production has no twin of (issue 1785):
    // those names drop out of its after list before the compare, and a list left empty means its twin carries no
    // after. The preflight runs its steps in order whatever they declare.
    if (s.phase === "qa" && rest.after !== undefined) {
      const kept = rest.after.filter((a) => !QA_ONLY_NAMES.includes(stepNameOf(a)));
      if (kept.length === 0) {
        const { after: _after, afterSince: _afterSince, ...noAfter } = rest;
        return stable(norm(noAfter));
      }
      return stable(norm({ ...rest, after: kept }));
    }
    return stable(norm(rest));
  };
  const qa = steps.filter((s) => s.phase === "qa");
  const prod = steps.filter((s) => s.phase !== "qa");
  const qaByName = new Map(qa.map((s) => [stepNameOf(s.id), s]));
  const prodByName = new Map(prod.map((s) => [stepNameOf(s.id), s]));
  if (qaByName.size !== qa.length) out.push(`${where}: two qa steps share a name`);
  if (prodByName.size !== prod.length) out.push(`${where}: two production steps share a name`);
  for (const s of prod) {
    const n = stepNameOf(s.id);
    if (PROD_ONLY_NAMES.includes(n)) continue;
    const twin = qaByName.get(n);
    if (twin === undefined) out.push(`${where}: ${s.id} has no QA twin named ${n}; production runs only what stage ran`);
    else if (!TWIN_COMMANDS_MAY_DIFFER.includes(n) && body(twin) !== body(s)) out.push(`${where}: ${twin.id} and ${s.id} differ; a QA step and its production twin run the same commands`);
  }
  for (const s of qa) {
    const n = stepNameOf(s.id);
    const stageOnly = QA_ONLY_NAMES.includes(n) || (s as RunbookStep & { stageOnly?: boolean }).stageOnly === true;
    if (!stageOnly && !prodByName.has(n)) out.push(`${where}: ${s.id} has no production twin named ${n}; mark it stageOnly if it must not run on production`);
    if (stageOnly && prodByName.has(n)) out.push(`${where}: ${s.id} is stage-only but production has a step named ${n}`);
  }
  const order = (list: readonly RunbookStep[]) => list.map((s) => stepNameOf(s.id));
  const qaOrder = order(qa).filter((n) => prodByName.has(n));
  const prodOrder = order(prod).filter((n) => qaByName.has(n));
  if (qaOrder.join(",") !== prodOrder.join(",")) out.push(`${where}: the QA steps run in a different order than their production twins`);
  return out;
}

function parseSteps(raw: unknown, where: string, errors: string[]): RunbookStep[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    errors.push(`${where}: steps is a non-empty list`);
    return [];
  }
  const steps: RunbookStep[] = [];
  for (const r of raw) {
    const p = parseStep(r, where);
    if ("errors" in p) errors.push(...p.errors);
    else steps.push(p.step);
  }
  const ids = steps.map((s) => s.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup !== undefined) errors.push(`${where}: step id ${dup} appears twice`);
  // The phases run in order: QA (stage), then preflight, then cutover (both production). A step out of its phase's place refuses.
  for (let i = 1; i < steps.length; i++) {
    if (PHASES.indexOf(steps[i]!.phase) < PHASES.indexOf(steps[i - 1]!.phase)) errors.push(`${where}: ${steps[i]!.id} (${steps[i]!.phase}) comes after ${steps[i - 1]!.id} (${steps[i - 1]!.phase}); the phases run ${PHASES.join(", ")}`);
  }
  if (dup === undefined) errors.push(...afterProblems(steps, where));
  return steps;
}

/**
 * PURE. The steps that have surely ended before each step starts (issue 1557):
 * every earlier step for a step with no `after`; for one with `after`, the
 * steps it names and, through them, what they wait for. Unknown ids are left out.
 */
export function endedBefore(steps: readonly Pick<StepTemplate, "id" | "after">[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  steps.forEach((s, i) => {
    const before = new Set<string>();
    if (s.after === undefined) for (const e of steps.slice(0, i)) before.add(e.id);
    else for (const a of s.after) {
      if (!out.has(a)) continue;
      before.add(a);
      for (const x of out.get(a)!) before.add(x);
    }
    out.set(s.id, before);
  });
  return out;
}

/**
 * PURE. Why a step list's after lists are not safe (issue 1557): each names
 * earlier steps of the step's own phase, never the step itself, and never lets
 * a step start before an earlier irreversible step ends.
 */
export function afterProblems(steps: readonly RunbookStep[], where: string): string[] {
  const out: string[] = [];
  const index = new Map(steps.map((s, i) => [s.id, i]));
  steps.forEach((s, i) => {
    for (const a of s.after ?? []) {
      const at = index.get(a);
      if (a === s.id) out.push(`${where} ${s.id}: after names the step itself`);
      else if (at === undefined) out.push(`${where} ${s.id}: after names ${a}, which is no step of this list`);
      else if (at > i) out.push(`${where} ${s.id}: after names ${a}, which comes later; a step waits only for earlier steps`);
      else if (steps[at]!.phase !== s.phase) out.push(`${where} ${s.id}: after names ${a}, a ${steps[at]!.phase} step; it names steps of its own phase (${s.phase})`);
    }
  });
  if (out.length > 0) return out;
  const before = endedBefore(steps);
  steps.forEach((s, i) => {
    if (s.after === undefined) return;
    const open = steps.slice(0, i).filter((e) => e.irreversible && !before.get(s.id)!.has(e.id)).map((e) => e.id);
    if (open.length > 0) out.push(`${where} ${s.id}: its after list lets it start before the irreversible step ${open.join(", ")} ends; name a step that waits for it`);
    const anchor = s.notBefore?.afterStep;
    if (anchor !== undefined && !before.get(s.id)!.has(anchor)) out.push(`${where} ${s.id}: its notBefore counts from ${anchor}, which its after list does not wait for`);
  });
  return out;
}

const isTemplateName = (v: unknown): v is TemplateName => TEMPLATE_NAMES.includes(v as TemplateName);

/** PURE. A template from its YAML text. Throws with every reason it is not one. */
export function parseTemplate(text: string, name: TemplateName): Template {
  const doc = Bun.YAML.parse(text) as unknown;
  const where = `template ${name}`;
  const errors: string[] = [];
  if (!isObject(doc)) throw new Error(`${where}: not a mapping`);
  for (const k of Object.keys(doc)) if (k !== "template" && k !== "steps") errors.push(`${where}: unknown key ${k}`);
  if (doc.template !== name) errors.push(`${where}: names itself ${String(doc.template)}`);
  const steps = parseSteps(doc.steps, where, errors);
  for (const s of steps) if (s.added !== undefined) errors.push(`${where} ${s.id}: a template step carries no added`);
  errors.push(...twinProblems(steps, where));
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return { name, steps: deepFreeze(steps) };
}

/** PURE. A release runbook from its YAML text, before the add-only check. Throws with every reason it is not one. */
export function parseReleaseRunbook(text: string, release: string): ReleaseRunbook {
  const doc = Bun.YAML.parse(text) as unknown;
  const where = `runbook ${release}`;
  const errors: string[] = [];
  if (!isObject(doc)) throw new Error(`${where}: not a mapping`);
  for (const k of Object.keys(doc)) if (!["release", "template", "notes", "recovery", "scope", "breaking", "web", "steps"].includes(k)) errors.push(`${where}: unknown key ${k}`);
  if (doc.web !== undefined && !WEB_MODES.includes(doc.web as WebMode)) errors.push(`${where} (releases/${release}.yaml): web is ${WEB_MODES.join(" or ")} (absent means serving), got ${JSON.stringify(doc.web)}`);
  if (typeof doc.recovery !== "string" || doc.recovery.trim() === "") errors.push(`${where}: recovery is the release's recovery decision, as text (SC.1)`);
  if (doc.notes !== undefined && typeof doc.notes !== "string") errors.push(`${where}: notes is text`);
  if (doc.release !== release) errors.push(`${where}: names release ${String(doc.release)}`);
  const template = doc.template ?? DEFAULT_TEMPLATE;
  if (!isTemplateName(template)) errors.push(`${where}: template ${String(template)} is not one of ${TEMPLATE_NAMES.join(", ")}`);
  if (doc.breaking !== undefined && !(isStringArray(doc.breaking) && doc.breaking.length > 0 && doc.breaking.every((n) => /^\d{4}_[a-z0-9_]+\.sql$/.test(n)))) {
    errors.push(`${where}: breaking is a non-empty list of migration file names (NNNN_name.sql)`);
  }
  const steps = parseSteps(doc.steps, where, errors);
  errors.push(...twinProblems(steps, where));
  errors.push(...scopeProblems(doc.scope, steps, where));
  if (errors.length > 0) throw new Error(errors.join("\n"));
  const scope = (doc.scope as Record<string, unknown>[]).map((e) => ({ pr: e.pr as number, what: e.what as string, ...(typeof e.check === "string" ? { check: e.check } : {}), ...(typeof e.none === "string" ? { none: e.none } : {}) }));
  return { release, template: template as TemplateName, ...(typeof doc.notes === "string" ? { notes: doc.notes } : {}), ...(doc.breaking !== undefined ? { breaking: doc.breaking as string[] } : {}), ...(doc.web !== undefined ? { web: doc.web as WebMode } : {}), recovery: doc.recovery as string, scope: deepFreeze(scope), steps: deepFreeze(steps) };
}

/** PURE. The recovery decision a release runbook's YAML text holds, or undefined. Reads that one key only. */
export function recoveryOf(text: string): string | undefined {
  try {
    const doc = Bun.YAML.parse(text) as unknown;
    const r = isObject(doc) ? doc.recovery : undefined;
    return typeof r === "string" && r.trim() !== "" ? r : undefined;
  } catch {
    return undefined;
  }
}

/** Stable JSON: object keys sorted, so equality never depends on the order a file wrote them. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (isObject(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/**
 * PURE. Why a release runbook is not its template plus additions; empty when it
 * is. Every template step must appear, unchanged, in the template's order. Every
 * other step must carry `added: <the release>` and an id the template lacks.
 */
export function checkAddOnly(fullTemplate: Template, runbook: ReleaseRunbook): string[] {
  const out: string[] = [];
  const where = `runbook ${runbook.release}`;
  // A template step with `since` binds the releases from that one on; an earlier release's runbook stays as it ran.
  const template: Template = { ...fullTemplate, steps: fullTemplate.steps.filter((s) => s.since === undefined || !releaseBefore(runbook.release, s.since)) };
  if (runbook.template !== template.name) out.push(`${where}: uses template ${runbook.template}, checked against ${template.name}`);
  const templateIds = new Set(template.steps.map((s) => s.id));
  let next = 0;
  for (const step of runbook.steps) {
    if (templateIds.has(step.id)) {
      const t = template.steps.findIndex((s) => s.id === step.id);
      if (t < next) out.push(`${where}: ${step.id} is out of the template's order`);
      else if (t > next) for (const missed of template.steps.slice(next, t)) out.push(`${where}: template step ${missed.id} is missing (a release never deletes a step)`);
      if (t >= next) next = t + 1;
      if (step.added !== undefined) out.push(`${where}: ${step.id} is a template step, so it carries no added`);
      const { added: _added, since: _since, afterSince: _afterSince, changedSince: _changedSince, before: _before, afterChangedSince: _afterChangedSince, afterBefore: _afterBefore, ...body } = step;
      const { since: _tsince, afterSince: tAfterSince, changedSince: tChangedSince, before: tBefore, afterChangedSince: tAfterChangedSince, afterBefore: tAfterBefore, ...templateFull } = template.steps[t]!;
      // A template step's after binds the releases from its afterSince on; an earlier release's runbook may keep the step as it ran, without it.
      const { after: _tafter, ...templateNoAfter } = templateFull;
      const accepted: object[] = [templateFull];
      // A template step whose after list changed from afterChangedSince on (issue 1785): an earlier release may keep the list it ran, afterBefore.
      if (tAfterChangedSince !== undefined && tAfterBefore !== undefined && releaseBefore(runbook.release, tAfterChangedSince)) accepted.push({ ...templateFull, after: tAfterBefore });
      if (tAfterSince !== undefined && releaseBefore(runbook.release, tAfterSince)) accepted.push(templateNoAfter);
      // Likewise a template step changed from changedSince on (issue 1501): an earlier release may keep the description and commands it ran.
      if (tChangedSince !== undefined && tBefore !== undefined && releaseBefore(runbook.release, tChangedSince)) accepted.push(...accepted.map((a) => ({ ...a, ...tBefore })));
      if (!accepted.some((a) => stable(body) === stable(a))) out.push(`${where}: ${step.id} differs from the template's step (a release never edits a template step; add a step instead)`);
    } else if (step.added !== runbook.release) {
      out.push(`${where}: ${step.id} is not a template step, so it carries added: ${runbook.release}`);
    }
  }
  for (const missed of template.steps.slice(next)) out.push(`${where}: template step ${missed.id} is missing (a release never deletes a step)`);
  out.push(...sideBySideProblems(runbook));
  return out;
}

/** The READY step of each phase that has one: the checks after it run side by side (issue 1684). */
export const READY_STEPS: Readonly<Partial<Record<StepPhase, string>>> = Object.freeze({ qa: "Q23-ready", cutover: "C11-ready" });

/** The first release whose added steps after READY must declare `after` (issue 1684). */
export const SIDE_BY_SIDE_SINCE = "v0.9.2";

/**
 * PURE. From SIDE_BY_SIDE_SINCE on, a step a release adds after its phase's
 * READY step declares `after`: it names READY, and any step whose output it
 * reads, so it never queues behind the soak (issue 1684). An earlier
 * release's runbook stays as it ran.
 */
export function sideBySideProblems(runbook: Pick<ReleaseRunbook, "release" | "steps">): string[] {
  if (releaseBefore(runbook.release, SIDE_BY_SIDE_SINCE)) return [];
  const out: string[] = [];
  runbook.steps.forEach((s, i) => {
    const ready = READY_STEPS[s.phase];
    if (s.added === undefined || s.after !== undefined || ready === undefined) return;
    const at = runbook.steps.findIndex((x) => x.id === ready);
    if (at >= 0 && i > at) out.push(`runbook ${runbook.release}: ${s.id} is added after ${ready} and declares no after; from ${SIDE_BY_SIDE_SINCE} on it names what it waits for (after: ["${ready}"], plus any step whose output it reads), so it never queues behind the soak`);
  });
  return out;
}

/** PURE. True when release `a` (vA.B.C) is older than release `b`. */
export function releaseBefore(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.replace(/^v/, "").split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return x![i]! < y![i]!;
  return false;
}

/** The path of a template. */
export function templatePath(name: TemplateName, dir: string = RUNBOOKS_DIR): string {
  return join(dir, "templates", `${name}.yaml`);
}

/** The path of a release's runbook. */
export function releaseRunbookPath(release: string, dir: string = RUNBOOKS_DIR): string {
  return join(dir, "releases", `${release}.yaml`);
}

/** Read and parse a template. */
export function loadTemplate(name: TemplateName = DEFAULT_TEMPLATE, dir: string = RUNBOOKS_DIR): Template {
  return parseTemplate(readFileSync(templatePath(name, dir), "utf8"), name);
}

/**
 * Read a release's runbook and prove it only adds to its template. Throws when
 * the file is missing or the check fails: the runner never runs a release
 * without its own runbook, and never runs one that drops a template step.
 */
export function loadReleaseRunbook(release: string, dir: string = RUNBOOKS_DIR): ReleaseRunbook {
  const path = releaseRunbookPath(release, dir);
  if (!existsSync(path)) throw new Error(`release ${release} has no runbook at ${path}; copy a template there (${TEMPLATE_NAMES.join(", ")}) and add only its own steps`);
  const runbook = parseReleaseRunbook(readFileSync(path, "utf8"), release);
  const errors = checkAddOnly(loadTemplate(runbook.template, dir), runbook);
  if (errors.length > 0) throw new Error(`release ${release}'s runbook does not only add to template ${runbook.template}:\n  - ${errors.join("\n  - ")}`);
  return runbook;
}

/** The releases that have a runbook file, by name. */
export function releaseRunbookNames(dir: string = RUNBOOKS_DIR): string[] {
  const d = join(dir, "releases");
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => f.endsWith(".yaml")).map((f) => f.slice(0, -".yaml".length)).sort();
}

function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}
