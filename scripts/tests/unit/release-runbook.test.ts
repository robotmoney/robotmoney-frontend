// scripts/tests/unit/release-runbook.test.ts — the release runbooks as YAML
// (scripts/release/runbook.ts, D70): a template is the general runbook, and a
// release's runbook is a copy of one template that only adds steps.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_TEMPLATE, checkAddOnly, loadReleaseRunbook, loadTemplate, parseReleaseRunbook, parseTemplate, releaseBefore, releaseRunbookNames,
  releaseRunbookPath, templatePath, TEMPLATE_NAMES, type ReleaseRunbook, type RunbookStep,
  scopeProblems, parseStep, twinProblems,
} from "../../release/runbook.ts";
import { prsOf, scopeCoverage } from "../../release/scope.ts";
import { RELEASE_STEPS, renderStep, stepListHash, templateValues } from "../../release/steps.ts";
import { rollingMigrationProblems } from "../../release/baseline.ts";
import { loadTarget } from "../../release/target.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const template = loadTemplate();
/** The template's steps a release binds: those with no `since`, or a `since` at or before it. */
const boundBy = (release: string): RunbookStep[] => template.steps.filter((s) => s.since === undefined || !releaseBefore(release, s.since));
const added = (id: string, release = "v9.9.9"): RunbookStep => ({
  id, added: release, standing: [], description: `check ${id}`, host: "target", phase: "cutover", irreversible: false, expectExit: 0, receipts: [],
  cmds: [["bun", "scripts/release/schedule-parity.ts", "--instance", "{instance}"]],
});
const runbook = (steps: readonly RunbookStep[], release = "v9.9.9"): ReleaseRunbook => ({ release, template: "kitchen-sink", recovery: "fix forward", scope: [], steps });
/** A one-entry scope, for release runbook texts the tests build. */
const SCOPE = "scope:\n  - {pr: 1, what: a test change, none: a test}\n";
const ids = template.steps.map((s) => s.id);

/** PURE. Numeric compare of vA.B.C names. */
const semver = (v: string) => v.replace(/^v/, "").split(".").map(Number);
const atLeast = (a: string, b: string) => {
  const [x, y] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return true;
};

describe("the kitchen-sink template", () => {
  test("is the default and is the step list the runner and the runbook table read", () => {
    expect(DEFAULT_TEMPLATE).toBe("kitchen-sink");
    expect(template.steps).toEqual(RELEASE_STEPS);
    expect(template.steps.every((s) => (s as RunbookStep).added === undefined)).toBe(true);
  });

  test("refuses an unknown key, a missing field, an added step and a duplicate id", () => {
    const text = readFileSync(templatePath("kitchen-sink"), "utf8");
    expect(() => parseTemplate(text.replace('  - id: "P03-install"\n', '  - id: "P03-install"\n    bogus: 1\n'), "kitchen-sink")).toThrow("unknown key bogus");
    expect(() => parseTemplate(text.replace('  - id: "P03-install"\n', '  - id: "P03-install"\n    added: "v0.6.2"\n'), "kitchen-sink")).toThrow("carries no added");
    expect(() => parseTemplate(text.replace('  - id: "P03-install"', '  - id: "P02-host-identity"'), "kitchen-sink")).toThrow("P02-host-identity appears twice");
    expect(() => parseTemplate(text.replace(/\n    irreversible: true\n/, "\n"), "kitchen-sink")).toThrow("irreversible is a boolean");
 
  });

  test("the phases (owner, 2026-10-16): every step names one, its id says which, and they run qa (stage), preflight, cutover (production)", () => {
    const text = readFileSync(templatePath("kitchen-sink"), "utf8");
    const order = ["qa", "preflight", "cutover"];
    expect(template.steps.map((s) => s.phase)).toEqual([...template.steps.map((s) => s.phase)].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
    for (const s of template.steps) expect(s.onlyFor, s.id).toBe(s.phase === "qa" ? "stage" : "prod");
    // red: a missing or unknown phase.
    expect(() => parseTemplate(text.replace('  - id: "P03-install"\n    standing: ["SP.1"]\n    host: "target"\n    phase: "preflight"\n', '  - id: "P03-install"\n    standing: ["SP.1"]\n    host: "target"\n'), "kitchen-sink")).toThrow("phase is one of qa, preflight, cutover");
    expect(() => parseTemplate(text.replace('    phase: "preflight"\n', '    phase: "warmup"\n'), "kitchen-sink")).toThrow("phase is one of");
    expect(() => parseTemplate(text.replace('    phase: "preflight"\n', '    phase: "soak"\n'), "kitchen-sink")).toThrow("phase is one of qa, preflight, cutover");
    // red: an id whose letter is not its phase's.
    expect(() => parseTemplate(text.replace('  - id: "P03-install"', '  - id: "C99-install"'), "kitchen-sink")).toThrow("a preflight step's id starts with P");
    // red: a cutover step moved before a preflight one.
    const p08 = text.indexOf('  - id: "P08-log-baseline"');
    const c01 = text.indexOf('  - id: "C01-backup"');
    const c02 = text.indexOf('  - id: "C02-backup-sums"');
    const moved = text.slice(0, p08) + text.slice(c01, c02) + text.slice(p08, c01) + text.slice(c02);
    expect(() => parseTemplate(moved, "kitchen-sink")).toThrow("P08-log-baseline (preflight) comes after C01-backup (cutover)");
  });

  test("a step runs on one target: a qa step on stage only, a preflight or cutover step on production only", () => {
    const text = readFileSync(templatePath("kitchen-sink"), "utf8");
    expect(() => parseTemplate(text.replace('  - id: "Q06-checkout"', '  - id: "Q06-checkout"').replace(/(  - id: "Q08-install"[\s\S]*?onlyFor: )"stage"/, '$1"prod"'), "kitchen-sink")).toThrow("a qa step runs on stage only");
    expect(() => parseTemplate(text.replace(/(  - id: "C05-migrate"[\s\S]*?onlyFor: )"prod"/, '$1"stage"'), "kitchen-sink")).toThrow("a cutover step runs on prod only");
  });

  test("production runs only what stage ran: every P and C step has a Q twin of the same name and commands, in the same order", () => {
    const text = readFileSync(templatePath("kitchen-sink"), "utf8");
    // red: a production step whose stage twin is gone.
    const q = text.indexOf('  - id: "Q08-install"');
    const q2 = text.indexOf('  - id: "Q09-capture-checkout"');
    expect(() => parseTemplate(text.slice(0, q) + text.slice(q2), "kitchen-sink")).toThrow("P03-install has no QA twin named install");
    // red: a stage step with no production twin and no stageOnly mark.
    const p = text.indexOf('  - id: "P03-install"');
    const p2 = text.indexOf('  - id: "P04-capture-checkout"');
    expect(() => parseTemplate(text.slice(0, p) + text.slice(p2), "kitchen-sink")).toThrow("Q08-install has no production twin named install");
    // red: a twin whose commands differ.
    expect(() => parseTemplate(text.replace(/(  - id: "Q08-install"[\s\S]*?"--frozen-lockfile")/, '$1, "--silent"'), "kitchen-sink")).toThrow("Q08-install and P03-install differ");
    // the version tag is production's only step without a twin, and stage's preparation has none.
    const names = template.steps.map((st) => st.id);
    expect(names).toContain("C06-version-tag");
    expect(names.some((n) => n.endsWith("-version-tag") && n.startsWith("Q"))).toBe(false);
  });
});

describe("a release runbook only adds", () => {
  test("a full copy passes, and has the template's hash", () => {
    expect(checkAddOnly(template, runbook(template.steps))).toEqual([]);
  });

  test("an added step may sit anywhere: first, between two steps, last (after READY it names what it waits for, issue 1684)", () => {
    const steps = [added("X0"), ...template.steps.slice(0, 12), added("X1"), added("X2"), ...template.steps.slice(12), { ...added("X3"), after: ["C11-ready"] }];
    expect(checkAddOnly(template, runbook(steps))).toEqual([]);
    expect(stepListHash(steps)).not.toBe(stepListHash(template.steps));
  });

  test("red controls: a deletion, an edit, a reorder, and a step without its added mark each refuse", () => {
    const deleted = template.steps.filter((s) => s.id !== "P08-log-baseline");
    expect(checkAddOnly(template, runbook(deleted)).join()).toContain("template step P08-log-baseline is missing");
    const edited = template.steps.map((s) => (s.id === "C05-migrate" ? { ...s, cmds: [[...s.cmds[0]!, "--skip-identity"]] } : s));
    expect(checkAddOnly(template, runbook(edited)).join()).toContain("C05-migrate differs from the template's step");
    const softened = template.steps.map((s) => (s.id === "C05-migrate" ? { ...s, irreversible: false } : s));
    expect(checkAddOnly(template, runbook(softened)).join()).toContain("C05-migrate differs");
    const reordered = [template.steps[1]!, template.steps[0]!, ...template.steps.slice(2)];
    expect(checkAddOnly(template, runbook(reordered)).join()).toContain("out of the template's order");
    const { added: _a, ...unmarked } = added("X1");
    expect(checkAddOnly(template, runbook([...template.steps, unmarked])).join()).toContain("carries added: v9.9.9");
    expect(checkAddOnly(template, runbook([...template.steps, added("X1", "v0.0.1")])).join()).toContain("carries added: v9.9.9");
    const marked = template.steps.map((s) => (s.id === "C20-soak-gate" ? { ...s, added: "v9.9.9" } : s));
    expect(checkAddOnly(template, runbook(marked)).join()).toContain("C20-soak-gate is a template step, so it carries no added");
  });

  test("the key order a file writes never matters; the content does", () => {
    const reKeyed = template.steps.map((s) => Object.fromEntries(Object.entries(s).reverse()) as unknown as RunbookStep);
    expect(checkAddOnly(template, runbook(reKeyed))).toEqual([]);
  });

  test("the template defaults to kitchen-sink; an unknown template or release name refuses", () => {
    const body = readFileSync(templatePath("kitchen-sink"), "utf8");
    const steps = body.slice(body.indexOf("\nsteps:") + 1);
    expect(parseReleaseRunbook(`release: v9.9.9\nrecovery: fix forward\n${SCOPE}${steps}`, "v9.9.9").template).toBe("kitchen-sink");
    expect(() => parseReleaseRunbook(`release: v9.9.9\nrecovery: fix forward\ntemplate: website-only\n${SCOPE}${steps}`, "v9.9.9")).toThrow("template website-only is not one of kitchen-sink, web");
    expect(() => parseReleaseRunbook(`release: v9.9.8\nrecovery: fix forward\n${SCOPE}${steps}`, "v9.9.9")).toThrow("names release v9.9.8");
  });

  test("loading refuses a missing runbook and one that drops a step", () => {
    const dir = mkdtempSync(join(tmpdir(), "runbooks-"));
    mkdirSync(join(dir, "templates"));
    mkdirSync(join(dir, "releases"));
    const text = readFileSync(templatePath("kitchen-sink"), "utf8");
    writeFileSync(join(dir, "templates", "kitchen-sink.yaml"), text);
    expect(() => loadReleaseRunbook("v9.9.9", dir)).toThrow("has no runbook");
    const steps = text.slice(text.indexOf("\nsteps:") + 1);
    writeFileSync(releaseRunbookPath("v9.9.9", dir), `release: v9.9.9\nrecovery: fix forward\ntemplate: kitchen-sink\n${SCOPE}${steps}`);
    expect(loadReleaseRunbook("v9.9.9", dir).steps.map((s) => s.id)).toEqual(ids);
    // Q02-dump, not Q01-lockfile: from v0.12.0 Q13a-site-bundle waits for Q01 by name, so dropping Q01 refuses on its after list first.
    const q02 = steps.indexOf('  - id: "Q02-dump"');
    const q03 = steps.indexOf('  - id: "Q03-stage-up"');
    writeFileSync(releaseRunbookPath("v9.9.9", dir), `release: v9.9.9\nrecovery: fix forward\n${SCOPE}${steps.slice(0, q02)}${steps.slice(q03)}`);
    expect(() => loadReleaseRunbook("v9.9.9", dir)).toThrow("template step Q02-dump is missing");
  });
});

describe("the committed release runbooks", () => {
  // A runbook for the release the targets name, or a later one, is in flight:
  // a step added to the template must reach it in the same pull request.
  const current = loadTarget(join(repoRoot, "scripts", "release", "targets", "prod.json")).release;
  const inFlight = releaseRunbookNames().filter((r) => atLeast(r, current));

  test("at least the next release has a runbook", () => {
    expect(inFlight.length).toBeGreaterThan(0);
  });

  for (const release of inFlight) {
    test(`${release} only adds to its template`, () => {
      expect(() => loadReleaseRunbook(release)).not.toThrow();
    });
  }

  // Each release runbook is held to the template it names, not to kitchen-sink.
  for (const release of releaseRunbookNames()) {
    test(`${release} names a known template and only adds to that one`, () => {
      const rb = loadReleaseRunbook(release);
      expect(TEMPLATE_NAMES).toContain(rb.template);
      expect(checkAddOnly(loadTemplate(rb.template), rb)).toEqual([]);
    });
  }
});

// Issue 1630: the site step runs `bun smoke:web`'s image mode from the control machine, keeping the bundle the
// instance serves and checking the swap through the public origin (web-serving-architecture.md §4, §5.3).
describe("the site steps call the image-mode smoke:web (issue 1630)", () => {
  const SITE = ["Q24-site", "C12-site"];
  const WANT = ["bun", "run", "smoke:web", "--host", "{host}", "--instance", "{instance}", "--bundle", "serving", "--server-image", "robotmoney-website-server:{instance}", "--origin", "{publicOrigin}"];

  test("kitchen-sink and web name the same command on the control machine, with --origin, never the directory mode", () => {
    for (const t of [template, loadTemplate("web")]) {
      for (const id of SITE) {
        const step = t.steps.find((s) => s.id === id)!;
        expect([t.name, id, step.host, step.cmds]).toEqual([t.name, id, "control", [WANT]]);
        expect(step.changedSince).toBe("v0.7.5");
        expect(step.before?.host).toBe("target");
        expect(step.before?.cmds).toEqual([["bun", "run", "smoke:web", "--instance", "{instance}"]]);
      }
    }
  });

  test("renders against each target with the target's own ssh host, instance and origin", () => {
    for (const name of ["prod", "stage"] as const) {
      const target = loadTarget(join(import.meta.dir, "..", "..", "release", "targets", `${name}.json`));
      const id = name === "prod" ? "C12-site" : "Q24-site";
      const r = renderStep(template.steps.find((s) => s.id === id)!, target, templateValues(target, "a".repeat(40), "20261113T000000Z"));
      expect(r.hostRole).toBe("control");
      expect(r.remote).toContain(`bun run smoke:web --host ${target.host} --instance ${target.instance} --bundle serving --server-image robotmoney-website-server:${target.instance} --origin ${target.publicOrigin}`);
    }
  });
});

// ── the web template (owner, 2026-11-11: "The web release is a variation of the kitchen sink release") ──
describe("the web template", () => {
  const web = loadTemplate("web");
  /** The identity check reads the site only (the backend is not restarted). */
  const SITE_ONLY = ["Q26-verify-version", "C14-verify-version"];
  /** The log verdict grades since the run's window start: a web-only release has no READY (issue 1613). */
  const SINCE_WINDOW = ["Q28-log-verdict", "C16-log-verdict"];
  const KEPT = [
    "Q01-lockfile", "Q02-dump", "Q03-stage-up", "Q04-role-passwords", "Q05-scope", "Q06-checkout", "Q07-host-identity", "Q08-install",
    "Q13-log-baseline", "Q17-probe-start", "Q24-site", "Q25-probe-grade", "Q26-verify-version", "Q27-verify-product", "Q28-log-verdict",
    "P01-checkout", "P02-host-identity", "P03-install", "P08-log-baseline",
    "C04-probe-start", "C06-version-tag", "C12-site", "C13-probe-grade", "C14-verify-version", "C15-verify-product", "C16-log-verdict",
  ];

  test("is an ordered subset of kitchen-sink, every step identical but the documented adjustments", () => {
    expect(web.steps.map((s) => s.id)).toEqual(KEPT);
    const at = web.steps.map((s) => template.steps.findIndex((t) => t.id === s.id));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const s of web.steps) {
      const full = template.steps.find((t) => t.id === s.id)!;
      // The web template stays in sequence (it declares no after): kitchen-sink's side-by-side checks from v0.12.0
      // (issue 1785) are not part of the subset's comparison.
      const { after: _kAfter, afterSince: _kAfterSince, ...withoutAfter } = full;
      const k = full.afterSince === "v0.12.0" ? (withoutAfter as RunbookStep) : full;
      if (!SITE_ONLY.includes(s.id) && !SINCE_WINDOW.includes(s.id)) {
        expect(s).toEqual(k);
        continue;
      }
      const { cmds, description, before, changedSince, ...rest } = s;
      const { cmds: kCmds, description: _kDescription, before: kBefore, changedSince: kChangedSince, ...kRest } = k;
      expect(rest).toEqual(kRest);
      if (SITE_ONLY.includes(s.id)) {
        // Kitchen-sink's identity step changed to --api-only (issue 1754); the web step it mirrors did not.
        expect(before).toBeUndefined();
        expect(kChangedSince).toBe("v0.11.1");
        const flag = kCmds[0]!.indexOf("--api-only");
        expect(flag).toBeGreaterThan(0);
        expect(cmds).toEqual([[...kCmds[0]!.slice(0, flag), "--site-only", ...kCmds[0]!.slice(flag + 1)]]);
        continue;
      }
      // The step as earlier releases ran it (changedSince, issue 1684) carries the same adjustment.
      expect(changedSince).toBe(kChangedSince);
      expect(before === undefined).toBe(kBefore === undefined);
      const pairs: [readonly (readonly string[])[], readonly (readonly string[])[]][] = [[cmds, kCmds], ...(before && kBefore ? [[before.cmds, kBefore.cmds] as [readonly (readonly string[])[], readonly (readonly string[])[]]] : [])];
      for (const [c, kc] of pairs) {
        // the same step but for --since {windowStartIso} before --report (issue 1613).
        const flag = kc[0]!.indexOf("--report");
        expect(c).toEqual([[...kc[0]!.slice(0, flag), "--since", "{windowStartIso}", ...kc[0]!.slice(flag)]]);
      }
      expect(description).toContain(SITE_ONLY.includes(s.id) ? "site only" : "window start");
    }
  });

  test("the log verdicts pass --since the window start; kitchen-sink's carry none (they grade since their own READY)", () => {
    for (const id of SINCE_WINDOW) {
      const cmd = web.steps.find((s) => s.id === id)!.cmds[0]!;
      expect(cmd[cmd.indexOf("--since") + 1]).toBe("{windowStartIso}");
      expect(template.steps.find((s) => s.id === id)!.cmds[0]).not.toContain("--since");
    }
  });

  test("carries no database or backend step: no migrate, boot, READY, backup, soak or irreversible step", () => {
    expect(web.steps.some((s) => /migrate|boot|ready|backup|restore|soak|env-rewrite|tokens|capture|state-baseline|archive|sdk/.test(s.id))).toBe(false);
    expect(web.steps.some((s) => s.irreversible || s.breakingOnly === true || s.after !== undefined || s.notBefore !== undefined)).toBe(false);
  });
});

// ── scope: every PR a release ships, each with its check or a reason (owner, 2026-10-15) ──
describe("a release's scope", () => {
  const steps = [{ id: "Q35-a" }, { id: "C14-b" }];
  test("an entry names its PR and exactly one of check: <step of this runbook> or none: <reason>", () => {
    expect(scopeProblems([{ pr: 1, what: "x", check: "Q35-a" }, { pr: 2, what: "y", none: "docs only" }], steps, "w")).toEqual([]);
    // red: none at all, both, a check that is no step, a duplicate PR, an unknown key, an empty list.
    expect(scopeProblems([{ pr: 1, what: "x" }], steps, "w").join()).toContain("exactly one of");
    expect(scopeProblems([{ pr: 1, what: "x", check: "Q35-a", none: "r" }], steps, "w").join()).toContain("exactly one of");
    expect(scopeProblems([{ pr: 1, what: "x", check: "Q99-gone" }], steps, "w").join()).toContain("Q99-gone is no step");
    expect(scopeProblems([{ pr: 1, what: "x", none: "r" }, { pr: 1, what: "x", none: "r" }], steps, "w").join()).toContain("appears twice");
    expect(scopeProblems([{ pr: 1, what: "x", none: "r", owner: "z" }], steps, "w").join()).toContain("unknown key owner");
    expect(scopeProblems([], steps, "w").join()).toContain("scope lists every PR");
    expect(scopeProblems(undefined, steps, "w").join()).toContain("scope lists every PR");
  });

  test("the PRs a range ships are its subjects' (#n), and the scope must list exactly them", () => {
    expect(prsOf(["fix(x): a thing (#1338)", "Merge branch 'a' into b", "feat: two (#12) and (#13)", "again (#1338)"])).toEqual([12, 13, 1338]);
    const scope = [{ pr: 12, what: "a", none: "docs" }, { pr: 13, what: "b", check: "Q35-a" }];
    expect(scopeCoverage([12, 13], scope)).toEqual([]);
    // red: a shipped PR the scope misses, and a listed PR no commit carries.
    expect(scopeCoverage([12, 13, 14], scope).join()).toContain("PR 14 ships in this release");
    expect(scopeCoverage([12], scope).join()).toContain("scope lists PR 13");
  });

  test("v0.6.2's scope checks every product change with a version step: each is a Q step and a C twin, or a stage-only Q step", () => {
    const v062 = loadReleaseRunbook("v0.6.2");
    const addedSteps = v062.steps.filter((s) => (s as RunbookStep).added === "v0.6.2");
    expect(addedSteps.every((s) => s.phase === "qa" || s.phase === "cutover")).toBe(true);
    const qaChecks = addedSteps.filter((s) => s.phase === "qa");
    expect(qaChecks.length).toBeGreaterThanOrEqual(11);
    for (const s of qaChecks) expect(v062.scope.some((e) => e.check === s.id), s.id).toBe(true);
    // Production repeats every version check that does not write.
    const prodNames = new Set(addedSteps.filter((s) => s.phase === "cutover").map((s) => s.id.slice(4)));
    for (const s of qaChecks) expect(prodNames.has(s.id.slice(4)) !== ((s as { stageOnly?: boolean }).stageOnly === true), s.id).toBe(true);
    expect(template.steps.some((s) => (s as RunbookStep).added !== undefined)).toBe(false);
    // red: a release that drops a version check's production twin refuses.
    const text = readFileSync(join(repoRoot, "scripts", "release", "runbooks", "releases", "v0.6.2.yaml"), "utf8");
    const c23 = text.indexOf('  - id: "C23-subject-spacing"');
    const c24 = text.indexOf('  - id: "C24-maintenance-fallback"');
    expect(() => parseReleaseRunbook(text.slice(0, c23) + text.slice(c24), "v0.6.2")).toThrow("Q35-subject-spacing has no production twin named subject-spacing");
  });
});

// ── a template step with `since`: the release that gains it carries it, an earlier release's runbook stays as it ran (issue 1476) ──
describe("a template step's since", () => {
  // The breaking-cutover steps (issue 1484) are since v0.7.0 as well, so an earlier release does not carry them.
  const breakingSteps = ["Q18a-maintenance-on", "Q18b-smoke-down", "Q18c-migrate-breaking", "Q22a-full-boot", "Q24a-maintenance-off", "C05a-maintenance-on", "C05b-smoke-down", "C05c-migrate-breaking", "C10a-full-boot", "C12a-maintenance-off"];
  const sdkSteps = ["Q35-archive-routes", "Q36-sdk-quickstart", "Q37-sdk-tests", "C23-archive-routes", "C24-sdk-quickstart", "C25-sdk-tests"];
  // The analytics load check (issue 1514) is since v0.7.1, so no earlier release carries it.
  const laterSteps = template.steps.filter((s) => s.since !== undefined && releaseBefore("v0.7.0", s.since)).map((s) => s.id);

  test("the template's SDK steps name v0.7.0, and v0.6.2 (which predates them) still only adds", () => {
    for (const id of [...sdkSteps, ...breakingSteps]) expect(template.steps.find((s) => s.id === id)?.since).toBe("v0.7.0");
    expect(loadReleaseRunbook("v0.6.2").steps.some((s) => sdkSteps.includes(s.id))).toBe(false);
    expect(checkAddOnly(template, { ...runbook(template.steps.filter((s) => !sdkSteps.includes(s.id) && !breakingSteps.includes(s.id) && !laterSteps.includes(s.id)), "v0.6.9"), release: "v0.6.9" })).toEqual([]);
  });

  test("v0.7.0 carries the SDK steps unmarked, eleven added version checks, and every version step in its scope", () => {
    const v070 = loadReleaseRunbook("v0.7.0");
    for (const id of sdkSteps) expect(v070.steps.find((s) => s.id === id)?.added).toBeUndefined();
    const versions = v070.steps.filter((s) => s.added === "v0.7.0");
    expect(versions.length).toBe(22);
    expect(versions.map((s) => s.id.slice(0, 3))).toEqual([..."Q38 Q39 Q40 Q41 Q42 Q43 Q44 Q45 Q46 Q47 Q48 C26 C27 C28 C29 C30 C31 C32 C33 C34 C35 C36".split(" ")]);
    // Every version check is read-only against the target, so each QA step has a production twin of the same name.
    expect(versions.some((s) => (s as { stageOnly?: boolean }).stageOnly === true)).toBe(false);
    expect(versions.filter((s) => s.phase === "qa").map((s) => s.id.slice(4))).toEqual(versions.filter((s) => s.phase === "cutover").map((s) => s.id.slice(4)));
    // A scope entry names one check per PR. PR 1418 (D75) ships two: Q40 is its entry, Q41 is its second check (migrations 0126 and 0127).
    for (const s of versions.filter((x) => x.phase === "qa" && x.id !== "Q41-migration-ledger")) expect(v070.scope.some((e) => e.check === s.id), s.id).toBe(true);
    expect(v070.recovery.trim()).not.toBe("");
  });

  test("red: from v0.7.0 on, a runbook without an SDK step is refused; so is one that edits it; a bad since refuses", () => {
    const without = template.steps.filter((s) => s.id !== "Q36-sdk-quickstart");
    expect(checkAddOnly(template, runbook(without, "v0.7.0")).join()).toContain("template step Q36-sdk-quickstart is missing");
    expect(checkAddOnly(template, runbook(without, "v0.7.1")).join()).toContain("template step Q36-sdk-quickstart is missing");
    const edited = template.steps.map((s) => (s.id === "Q37-sdk-tests" ? { ...s, maxMinutes: 1 } : s));
    expect(checkAddOnly(template, runbook(edited, "v0.7.0")).join()).toContain("Q37-sdk-tests differs");
    const text = readFileSync(templatePath("kitchen-sink"), "utf8");
    expect(() => parseTemplate(text.replace('since: "v0.7.0"', 'since: "soon"'), "kitchen-sink")).toThrow("since is a release name");
  });

  test("a step the earlier release added under a template id it predates is still its own addition", () => {
    const early = [...template.steps.filter((s) => !sdkSteps.includes(s.id) && !breakingSteps.includes(s.id) && !laterSteps.includes(s.id)), { ...added("Q36-sdk-quickstart", "v0.6.9"), phase: "qa" as const }];
    expect(checkAddOnly(template, runbook(early, "v0.6.9"))).toEqual([]);
  });
});

// ── a release that declares a breaking migration (issue 1476; D75, spec 8.5) ──
describe("a release's breaking declaration", () => {
  const header = (compat: string) => `-- compat: ${compat}\n-- metadata_version: 1\nSELECT 1;\n`;
  const files: Record<string, string> = { "0126_a.sql": header("additive"), "0127_rm_worker_retired.sql": header("breaking") };
  const read = (n: string) => files[n]!;
  const pending = Object.keys(files);

  test("an undeclared breaking migration is still refused; the declared one passes; an additive one never needed it", () => {
    expect(rollingMigrationProblems(["0126_a.sql"], read)).toEqual([]);
    expect(rollingMigrationProblems(pending, read).join()).toContain("0127_rm_worker_retired.sql is breaking, not additive");
    expect(rollingMigrationProblems(pending, read, []).join()).toContain("names it in breaking:");
    expect(rollingMigrationProblems(pending, read, ["0127_rm_worker_retired.sql"])).toEqual([]);
    // red: naming another file does not pass this one; a declared file is honoured only if it is breaking, never to excuse an undeclared header.
    expect(rollingMigrationProblems(pending, read, ["0126_a.sql"]).join()).toContain("0127_rm_worker_retired.sql is breaking");
    files["0128_x.sql"] = "SELECT 1;\n";
    expect(rollingMigrationProblems([...pending, "0128_x.sql"], read, ["0127_rm_worker_retired.sql", "0128_x.sql"]).join()).toContain("0128_x.sql");
    delete files["0128_x.sql"];
  });

  test("the key parses on a release runbook and refuses a malformed list; a runbook without it declares nothing", () => {
    const body = readFileSync(templatePath("kitchen-sink"), "utf8");
    const steps = body.slice(body.indexOf("\nsteps:") + 1);
    const head = (extra: string) => `release: v9.9.9\nrecovery: fix forward\n${extra}${SCOPE}${steps}`;
    expect(parseReleaseRunbook(head("breaking:\n  - 0127_rm_worker_retired.sql\n"), "v9.9.9").breaking).toEqual(["0127_rm_worker_retired.sql"]);
    expect(parseReleaseRunbook(head(""), "v9.9.9").breaking).toBeUndefined();
    expect(() => parseReleaseRunbook(head("breaking: []\n"), "v9.9.9")).toThrow("breaking is a non-empty list");
    expect(() => parseReleaseRunbook(head("breaking:\n  - not a file\n"), "v9.9.9")).toThrow("breaking is a non-empty list");
  });

  test("v0.7.0 declares 0127, which is a real breaking file, and no earlier runbook declares anything; the runner exports RM_RELEASE", () => {
    const v070 = loadReleaseRunbook("v0.7.0");
    expect(v070.breaking).toEqual(["0127_rm_worker_retired.sql"]);
    const sql = readFileSync(join(repoRoot, "backend/migrations/0127_rm_worker_retired.sql"), "utf8");
    expect(sql.split("\n")[0]).toBe("-- compat: breaking");
    expect(loadReleaseRunbook("v0.6.2").breaking).toBeUndefined();
    const target = loadTarget(join(repoRoot, "scripts", "release", "targets", "stage.json"));
    // The baseline step reads it on stage and on production, so the QA run proves the declaration the cutover relies on;
    // the identity step reads the web: key the same way (issue 1783).
    for (const id of ["Q12-state-baseline", "P07-state-baseline", "Q26-verify-version", "C14-verify-version"]) {
      const rendered = renderStep(template.steps.find((s) => s.id === id)!, target, templateValues(target, "a".repeat(40), "20260101T000000Z"));
      expect(rendered.remote, id).toContain(`RM_RELEASE=${target.release}`);
    }
    // red: no other step gets the variable.
    const other = renderStep(template.steps.find((s) => s.id === "P08-log-baseline")!, target, templateValues(target, "a".repeat(40), "20260101T000000Z"));
    expect(other.remote).not.toContain("RM_RELEASE");
  });
});

// ── the analytics load check (issue 1514): a stage-only Q step with no production twin ──
describe("the template's analytics load step", () => {
  const LOAD = "Q34a-analytics-load";
  const step = template.steps.find((s) => s.id === LOAD)!;
  const text = readFileSync(templatePath("kitchen-sink"), "utf8");
  const block = text.slice(text.indexOf(`  - id: "${LOAD}"`), text.indexOf('  - id: "Q35-archive-routes"'));

  test("parses as a stage-only QA step on the target, after the soak's log collection, running the load check", () => {
    expect(step).toBeDefined();
    expect(step.phase).toBe("qa");
    expect(step.onlyFor).toBe("stage");
    expect(step.host).toBe("target");
    expect((step as { stageOnly?: boolean }).stageOnly).toBe(true);
    expect(step.since).toBe("v0.7.1");
    expect(step.cmds[0]!.slice(0, 2)).toEqual(["bun", "scripts/release/analytics-load-check.ts"]);
    expect(step.cmds[0]).toContain("--instance");
    // It starts no analytics run: the check only reads the api's log and /health.
    expect(step.cmds.flat().some((a) => /trigger|run-now|--run\b/.test(a))).toBe(false);
    expect(ids.indexOf(LOAD)).toBe(ids.indexOf("Q34-collect-logs") + 1);
    expect(step.receipts.map((r) => r.pattern)).toEqual(["analytics-load-check.*"]);
  });

  test("the runner accepts it without a C twin; a C twin, or the step without its stageOnly mark, refuses", () => {
    expect(template.steps.some((s) => s.phase !== "qa" && s.id.endsWith("-analytics-load"))).toBe(false);
    expect(() => parseTemplate(text, "kitchen-sink")).not.toThrow();
    expect(() => parseTemplate(text.replace(block, block.replace("    stageOnly: true\n", "")), "kitchen-sink")).toThrow(`${LOAD} has no production twin named analytics-load`);
    const twin = block.replace(`"${LOAD}"`, '"C22a-analytics-load"').replace('phase: "qa"', 'phase: "cutover"').replace('onlyFor: "stage"', 'onlyFor: "prod"').replace("    stageOnly: true\n", "");
    const withTwin = text.replace('  - id: "C23-archive-routes"', `${twin}  - id: "C23-archive-routes"`);
    expect(() => parseTemplate(withTwin, "kitchen-sink")).toThrow(`${LOAD} is stage-only but production has a step named analytics-load`);
  });

  test("a release from v0.7.1 on carries it, and v0.7.0's runbook, which predates it, still only adds", () => {
    expect(loadReleaseRunbook("v0.7.0").steps.some((s) => s.id === LOAD)).toBe(false);
    const without = template.steps.filter((s) => s.id !== LOAD);
    expect(checkAddOnly(template, runbook(without, "v0.7.1")).join()).toContain(`template step ${LOAD} is missing`);
    expect(checkAddOnly(template, runbook(boundBy("v0.7.1"), "v0.7.1"))).toEqual([]);
  });
});

// ── after: a step that waits only for the steps it names (issue 1557) ──
describe("a step's after list", () => {
  const text = readFileSync(templatePath("kitchen-sink"), "utf8");
  /** The template text with one more line in the step `id`, right after its id line. */
  const withLine = (src: string, id: string, line: string) => {
    const head = `  - id: "${id}"\n`;
    expect(src).toContain(head);
    return src.replace(head, `${head}${line}\n`);
  };
  /** The template text with step `id`'s after list replaced. */
  const setAfter = (src: string, id: string, after: string) => src.replace(new RegExp(`(  - id: "${id}"[\\s\\S]*?    after: )\\[[^\\]]*\\]`), `$1${after}`);
  const SDK = ["Q35-archive-routes", "Q36-sdk-quickstart", "Q37-sdk-tests", "C23-archive-routes", "C24-sdk-quickstart", "C25-sdk-tests"];

  test("parseStep accepts after as a list of step ids, and refuses anything else", () => {
    const raw = { ...template.steps.find((s) => s.id === "Q36-sdk-quickstart")! };
    const ok = parseStep({ ...raw, after: ["Q23-ready", "Q35-archive-routes"] }, "t");
    expect("step" in ok && ok.step.after).toEqual(["Q23-ready", "Q35-archive-routes"]);
    for (const bad of [[], "Q23-ready", [1], [""]]) {
      const r = parseStep({ ...raw, after: bad }, "t");
      expect("errors" in r && r.errors.join(), JSON.stringify(bad)).toContain("t Q36-sdk-quickstart: after is a non-empty list of earlier step ids");
    }
    const irr = parseStep({ ...template.steps.find((s) => s.id === "Q18-migrate")!, after: ["Q17-probe-start"] }, "t");
    expect("errors" in irr && irr.errors.join()).toContain("t Q18-migrate: an irreversible step carries no after");
    const since = parseStep({ ...raw, after: undefined, afterSince: "v0.7.3" }, "t");
    expect("errors" in since && since.errors.join()).toContain("afterSince goes with after");
  });

  test("the template's read-only SDK checks wait only for READY from release v0.7.3 on, and for the site check too from v0.12.0", () => {
    for (const id of SDK) {
      const s = template.steps.find((x) => x.id === id)!;
      const q = id.startsWith("Q");
      expect(s.after, id).toEqual(q ? ["Q23-ready", "Q24c-site-check"] : ["C11-ready", "C12c-site-check"]);
      expect(s.afterChangedSince, id).toBe("v0.12.0");
      expect(s.afterBefore, id).toEqual([q ? "Q23-ready" : "C11-ready"]);
      expect(s.afterSince, id).toBe("v0.7.3");
      expect(s.irreversible, id).toBe(false);
    }
    // From v0.9.2 (issue 1684) the analytics load watch and the database checks wait only for READY too. From v0.12.0
    // (issue 1785) the site bundle builds beside stage's preparation, the capture checkout beside the target's, and the
    // read-only checks after the probe grade side by side (the next describe). Every other template step waits for
    // every earlier one, as before.
    expect(template.steps.filter((s) => s.after !== undefined && s.afterSince !== "v0.12.0").map((s) => s.id)).toEqual([
      "Q34a-analytics-load", "Q35-archive-routes", "Q36-sdk-quickstart", "Q37-sdk-tests", "Q37a-db-stats", "Q37b-jobs-plans",
      "C23-archive-routes", "C24-sdk-quickstart", "C25-sdk-tests", "C25a-db-stats",
    ]);
    for (const id of ["Q34a-analytics-load", "Q37a-db-stats", "Q37b-jobs-plans", "C25a-db-stats"]) expect(template.steps.find((s) => s.id === id)!.afterSince, id).toBe("v0.9.2");
  });

  test("red: an after naming an unknown id, a later id, the step itself, or another phase's step refuses, naming the step", () => {
    const at = "template kitchen-sink";
    expect(() => parseTemplate(setAfter(text, "Q36-sdk-quickstart", '["Q99-nope"]'), "kitchen-sink")).toThrow(`${at} Q36-sdk-quickstart: after names Q99-nope, which is no step of this list`);
    expect(() => parseTemplate(setAfter(text, "Q35-archive-routes", '["Q36-sdk-quickstart"]'), "kitchen-sink")).toThrow(`${at} Q35-archive-routes: after names Q36-sdk-quickstart, which comes later`);
    expect(() => parseTemplate(setAfter(text, "Q36-sdk-quickstart", '["Q36-sdk-quickstart"]'), "kitchen-sink")).toThrow(`${at} Q36-sdk-quickstart: after names the step itself`);
    expect(() => parseTemplate(setAfter(text, "C24-sdk-quickstart", '["Q23-ready"]'), "kitchen-sink")).toThrow(`${at} C24-sdk-quickstart: after names Q23-ready, a qa step; it names steps of its own phase (cutover)`);
    expect(() => parseTemplate(withLine(text, "Q18-migrate", '    after: ["Q17-probe-start"]'), "kitchen-sink")).toThrow(`${at} Q18-migrate: an irreversible step carries no after`);
  });

  test("red: an after list that lets a step start before an earlier irreversible step ends refuses, naming both", () => {
    // Q24-site after Q17-probe-start could start while Q18-migrate (irreversible) runs.
    expect(() => parseTemplate(withLine(text, "Q24-site", '    after: ["Q17-probe-start"]'), "kitchen-sink"))
      .toThrow("template kitchen-sink Q24-site: its after list lets it start before the irreversible step Q18-migrate, Q18c-migrate-breaking ends");
    // Naming a step past the irreversible ones is safe: that step waited for them.
    expect(() => parseTemplate(setAfter(setAfter(text, "Q36-sdk-quickstart", '["Q35-archive-routes"]'), "C24-sdk-quickstart", '["C23-archive-routes"]'), "kitchen-sink")).not.toThrow();
    // A notBefore anchor the after list does not wait for refuses too.
    expect(() => parseTemplate(withLine(text, "Q33-soak-checks", '    after: ["Q22-rolling-boot"]'), "kitchen-sink")).toThrow("Q33-soak-checks: its notBefore counts from Q23-ready, which its after list does not wait for");
  });

  test("twinProblems passes twins whose after lists match once the phase prefixes are stripped, and refuses when they differ", () => {
    expect(twinProblems(template.steps, "t")).toEqual([]);
    const differ = template.steps.map((s) => (s.id === "Q36-sdk-quickstart" ? { ...s, after: ["Q35-archive-routes"] } : s));
    expect(twinProblems(differ, "t")).toEqual(["t: Q36-sdk-quickstart and C24-sdk-quickstart differ; a QA step and its production twin run the same commands"]);
    const both = differ.map((s) => (s.id === "C24-sdk-quickstart" ? { ...s, after: ["C23-archive-routes"] } : s));
    expect(twinProblems(both, "t")).toEqual([]);
    const dropped = template.steps.map((s) => (s.id === "C25-sdk-tests" ? { ...s, after: undefined } : s));
    expect(twinProblems(dropped, "t").join()).toContain("Q37-sdk-tests and C25-sdk-tests differ");
  });

  test("add-only under afterSince: a release before v0.7.3 keeps the steps as it ran, a later one carries the after lists", () => {
    const noAfter = boundBy("v0.7.3").map((s) => (s.after === undefined ? s : (({ after: _a, ...rest }) => rest)(s) as RunbookStep));
    for (const release of ["v0.6.2", "v0.7.0", "v0.7.1", "v0.7.2"]) {
      const kept = noAfter.filter((s) => s.since === undefined || !releaseBefore(release, s.since));
      expect(checkAddOnly(template, runbook(kept, release)), release).toEqual([]);
    }
    // A release before afterSince may also adopt them early.
    expect(checkAddOnly(template, runbook(boundBy("v0.7.2"), "v0.7.2"))).toEqual([]);
    // From v0.7.3 on, a copy without them edits the template.
    expect(checkAddOnly(template, runbook(noAfter, "v0.7.3")).join()).toContain("Q35-archive-routes differs from the template's step");
    expect(checkAddOnly(template, runbook(boundBy("v0.7.3"), "v0.7.3"))).toEqual([]);
    // The committed runbooks of releases before the side-by-side rules (issue 1684, v0.9.2 on) carry no after and still load.
    for (const release of releaseRunbookNames()) {
      const rb = loadReleaseRunbook(release);
      if (releaseBefore(release, "v0.9.2")) expect(rb.steps.filter((s) => s.after !== undefined).map((s) => s.id), release).toEqual([]);
    }
  });

  test("add-only under changedSince (issues 1501, 1630): a release before v0.7.5 keeps the smoke-down and site steps as it ran, a later one carries the change", () => {
    const changed = template.steps.filter((s) => s.changedSince === "v0.7.5").map((s) => s.id);
    expect(changed).toEqual(["Q18b-smoke-down", "Q24-site", "C05b-smoke-down", "C12-site"]);
    const asRan = (steps: readonly RunbookStep[]) => steps.map((s) => (s.before === undefined ? s : ({ ...s, ...s.before } as RunbookStep)));
    // v0.7.0 ran the plain smoke:down and still only adds; so may any release before v0.7.5.
    expect(checkAddOnly(template, loadReleaseRunbook("v0.7.0"))).toEqual([]);
    expect(checkAddOnly(template, runbook(asRan(boundBy("v0.7.4")), "v0.7.4"))).toEqual([]);
    // A release before v0.7.5 may also adopt the change early.
    expect(checkAddOnly(template, runbook(boundBy("v0.7.4"), "v0.7.4"))).toEqual([]);
    // red: from v0.7.5 on, a copy with the old commands edits the template.
    expect(checkAddOnly(template, runbook(asRan(boundBy("v0.7.5")), "v0.7.5")).join()).toContain("Q18b-smoke-down differs from the template's step");
    expect(checkAddOnly(template, runbook(asRan(boundBy("v0.7.5")), "v0.7.5")).join()).toContain("C12-site differs from the template's step");
    expect(checkAddOnly(template, runbook(boundBy("v0.7.5"), "v0.7.5"))).toEqual([]);
    // red: the site step's old commands on the new host are neither as it ran nor as it reads (issue 1630: before carries the host it ran on).
    const halfMoved = boundBy("v0.7.4").map((s) => (s.id === "Q24-site" ? ({ ...s, cmds: s.before!.cmds } as RunbookStep) : s));
    expect(checkAddOnly(template, runbook(halfMoved, "v0.7.4")).join()).toContain("Q24-site differs from the template's step");
    // changedSince and before never reach the hash.
    expect(stepListHash(template.steps.map((s) => (({ changedSince: _c, before: _b, ...rest }) => rest)(s) as RunbookStep))).toBe(stepListHash(template.steps));
  });

  test("red: changedSince without before, a malformed before, or a non-release changedSince refuses", () => {
    const raw = { ...template.steps.find((s) => s.id === "Q18b-smoke-down")! } as Record<string, unknown>;
    const errs = (over: Record<string, unknown>) => { const p = parseStep({ ...raw, ...over }, "t"); return "errors" in p ? p.errors.join() : ""; };
    expect(errs({ before: undefined })).toContain("changedSince and before go together");
    expect(errs({ before: { cmds: [["x"]] } })).toContain("before is {description, cmds}");
    expect(errs({ before: { description: "d", cmds: [] } })).toContain("before is {description, cmds}");
    expect(errs({ changedSince: "next" })).toContain("changedSince is a release name");
    expect(errs({ before: { description: "d", cmds: [["x"]], host: "moon" } })).toContain("before is {description, cmds}");
    expect(errs({ before: { description: "d", cmds: [["x"]], host: "target" } })).toBe("");
    // Issue 1684: before may also hold the notBefore a change dropped and the maxMinutes it moved, nothing else.
    expect(errs({ before: { description: "d", cmds: [["x"]], notBefore: { afterStep: "Q23-ready", hours: "watchHours" }, maxMinutes: 320 } })).toBe("");
    expect(errs({ before: { description: "d", cmds: [["x"]], notBefore: { afterStep: "Q23-ready" } } })).toContain("before is {description, cmds}");
    expect(errs({ before: { description: "d", cmds: [["x"]], maxMinutes: 0 } })).toContain("before is {description, cmds}");
    expect(errs({ before: { description: "d", cmds: [["x"]], after: ["Q23-ready"] } })).toContain("before is {description, cmds}");
    expect(errs({})).toBe("");
  });

  test("stepListHash: a list with no after hashes as before the key existed (pinned); adding after changes it", () => {
    // Pinned before issue 1557: the v0.6.2 and v0.7.0 runbooks, which declare no after. Re-pinned once by issue 1684,
    // whose hash no longer sees a step's description; nothing else in those lists changed.
    expect(stepListHash(loadReleaseRunbook("v0.6.2").steps)).toBe("f08607af8baef900f0a0ff610c6bfb5d747d24b9f72a0d61f0a0a9a5c55e2277");
    expect(stepListHash(loadReleaseRunbook("v0.7.0").steps)).toBe("51df66c60a62389fc2ae5769877a7679ed000801b04a8115c49554c240384c72");
    // The template without its after lists hashes as the template did before
    // them (and before the v0.7.4 steps of issue 1581, which bind later releases only,
    // and with the smoke-down steps issue 1501 changed as they read before it).
    const asRan = (s: RunbookStep): RunbookStep => (s.before === undefined ? s : (({ changedSince: _c, before: _b, ...rest }) => ({ ...rest, ...s.before }))(s) as RunbookStep);
    const noAfter = boundBy("v0.7.3").map(asRan).map((s) => (s.after === undefined ? s : (({ after: _a, afterSince: _s, ...rest }) => rest)(s) as RunbookStep));
    expect(stepListHash(noAfter)).toBe("4ba483d42665772252e7ae2d028ba731f4fa668c4efdd398e6832c33a92069a1");
    // red: one after changes it, and afterSince alone never does.
    const v070 = loadReleaseRunbook("v0.7.0").steps;
    const one = v070.map((s) => (s.id === "Q37-sdk-tests" ? { ...s, after: ["Q23-ready"] } : s));
    expect(stepListHash(one)).not.toBe(stepListHash(v070));
    expect(stepListHash(template.steps)).not.toBe(stepListHash(noAfter));
    expect(stepListHash(v070.map((s) => (s.id === "Q37-sdk-tests" ? { ...s, afterSince: "v9.9.9" } : s)))).toBe(stepListHash(v070));
  });
});

// Issue 1581: query statistics after every deploy, and the jobs-table plans on
// production's dump, from release v0.7.4 on.
describe("the template's database statistics and jobs-plan steps (issue 1581)", () => {
  const ids = ["Q37a-db-stats", "Q37b-jobs-plans", "C25a-db-stats"];

  test("they bind v0.7.4 on, and an earlier release keeps its runbook as it ran", () => {
    for (const id of ids) expect(template.steps.find((s) => s.id === id)?.since, id).toBe("v0.7.4");
    expect(boundBy("v0.7.3").some((s) => ids.includes(s.id))).toBe(false);
    expect(checkAddOnly(template, runbook(boundBy("v0.7.3"), "v0.7.3"))).toEqual([]);
    // A v0.7.4 runbook without them drops template steps; with them it only adds.
    expect(checkAddOnly(template, runbook(boundBy("v0.7.3"), "v0.7.4")).join()).toContain("template step Q37a-db-stats is missing");
    expect(checkAddOnly(template, runbook(boundBy("v0.7.4"), "v0.7.4"))).toEqual([]);
  });

  test("the postflight runs the stats check on stage and on production alike; the plan check is stage only", () => {
    const qa = template.steps.find((s) => s.id === "Q37a-db-stats")!;
    const prod = template.steps.find((s) => s.id === "C25a-db-stats")!;
    expect(qa.cmds).toEqual(prod.cmds);
    expect(qa.cmds[0]!.slice(0, 2)).toEqual(["bun", "scripts/release/db-stats-check.ts"]);
    expect([qa.onlyFor, prod.onlyFor, qa.expectExit, prod.expectExit]).toEqual(["stage", "prod", 0, 0]);
    const plans = template.steps.find((s) => s.id === "Q37b-jobs-plans")! as RunbookStep & { stageOnly?: boolean };
    expect(plans.stageOnly).toBe(true);
    expect(plans.cmds[0]!.slice(0, 2)).toEqual(["bun", "scripts/release/jobs-query-plans.ts"]);
    expect(twinProblems(template.steps, "t")).toEqual([]);
  });
});

// Issue 1664: production alone holds the paid CoinGecko key, so its preflight reads the account's credit once, and
// stage, which holds no key, runs nothing new.
describe("the CoinGecko credit preflight (issue 1664)", () => {
  test("a production-only preflight step runs coingecko-credit.ts", () => {
    const step = template.steps.find((s) => s.id === "P09-coingecko-credit");
    expect(step).toBeDefined();
    expect(step!.phase).toBe("preflight");
    expect(step!.onlyFor).toBe("prod");
    expect(step!.host).toBe("target");
    expect(step!.cmds).toEqual([["bun", "scripts/release/coingecko-credit.ts"]]);
    expect(step!.expectExit).toBe(0);
  });

  test("the stage QA step list is unchanged", () => {
    const text = readFileSync(templatePath("kitchen-sink"), "utf8");
    const start = text.indexOf('  - id: "P09-coingecko-credit"');
    const end = text.indexOf("  # ── Cutover: production only.");
    expect(start).toBeGreaterThan(0);
    const without = parseTemplate(text.slice(0, start) + text.slice(end), "kitchen-sink");
    const qa = (steps: readonly RunbookStep[]) => steps.filter((s) => s.onlyFor === "stage").map((s) => JSON.stringify(s));
    expect(qa(template.steps)).toEqual(qa(without.steps));
    expect(template.steps.filter((s) => s.onlyFor === "stage").some((s) => s.cmds.flat().join(" ").includes("coingecko"))).toBe(false);
  });
});

// Issue 1684: the runner and its templates follow the owner's stage rules. Each changed step binds v0.9.2 on
// (changedSince, afterSince); an earlier release's runbook keeps the step as it ran.
describe("the templates follow the owner's stage rules (issue 1684)", () => {
  const web = loadTemplate("web");
  const VF = "v0.9.2";
  const step = (t: { steps: readonly RunbookStep[] }, id: string) => t.steps.find((s) => s.id === id)!;
  /** The template's steps as a release before VF ran them: each VF change undone. */
  const asRanBeforeVF = (release: string): RunbookStep[] => boundBy(release).map((s) => {
    let out: RunbookStep = s;
    if (s.changedSince === VF && s.before !== undefined) out = { ...out, ...s.before } as RunbookStep;
    if (s.afterSince === VF) out = (({ after: _a, ...rest }) => rest)(out) as RunbookStep;
    return out;
  });

  test("Q02-dump reuses a dump at most 24 hours old, in both templates and in stage-target.ts (issue 1701); no command changes", () => {
    for (const t of [template, web]) {
      const q02 = step(t, "Q02-dump");
      expect(q02.description).toContain("at most 24 hours old");
      expect(q02.changedSince).toBeUndefined();
      expect(q02.cmds).toEqual([["bun", "scripts/release/stage-target.ts", "dump"]]);
    }
    const line5 = readFileSync(join(repoRoot, "scripts", "release", "stage-target.ts"), "utf8").split("\n")[4]!;
    expect(line5).toContain("at most 24 h");
    for (const release of ["v0.6.2", "v0.7.0"]) expect(() => loadReleaseRunbook(release), release).not.toThrow();
  });

  test("every post-release prod:gate command grades the release it runs for: --release {release}", () => {
    let seen = 0;
    for (const t of [template, web]) for (const s of t.steps) for (const cmd of s.cmds) {
      if (!cmd.includes("prod:gate") || !cmd.includes("post-release")) continue;
      seen++;
      expect(cmd[cmd.indexOf("--release") + 1], s.id).toBe("{release}");
      expect(s.changedSince, s.id).toBe(VF);
      expect(s.before!.cmds.flat(), s.id).not.toContain("--release");
    }
    // Q28, Q32, C16 and C20 in kitchen-sink; Q28 and C16 in web.
    expect(seen).toBe(6);
    for (const release of ["v0.6.2", "v0.7.0"]) expect(() => loadReleaseRunbook(release), release).not.toThrow();
  });

  test("Q34a-analytics-load allows 190 minutes: an hour to its tick, the 120-minute window and a margin", () => {
    const q34a = step(template, "Q34a-analytics-load");
    expect(q34a.maxMinutes).toBe(190);
    expect(q34a.before?.maxMinutes).toBe(320);
    expect(q34a.description).not.toContain("3-hour");
  });

  test("the checks that need only READY run beside the soak: after lists and no soak notBefore", () => {
    for (const id of ["Q34a-analytics-load", "Q37a-db-stats", "Q37b-jobs-plans"]) expect(step(template, id).after, id).toEqual(["Q23-ready"]);
    expect(step(template, "C25a-db-stats").after).toEqual(["C11-ready"]);
    for (const id of ["Q35-archive-routes", "Q36-sdk-quickstart", "Q37-sdk-tests", "C23-archive-routes", "C24-sdk-quickstart", "C25-sdk-tests"]) {
      expect(step(template, id).notBefore, id).toBeUndefined();
      expect(step(template, id).before?.notBefore, id).toEqual({ afterStep: id.startsWith("Q") ? "Q23-ready" : "C11-ready", hours: "watchHours" });
    }
  });

  test("a release before v0.9.2 keeps every changed step as it ran; from v0.9.2 on the old form is an edit", () => {
    expect(checkAddOnly(template, runbook(asRanBeforeVF("v0.9.1"), "v0.9.1"))).toEqual([]);
    expect(checkAddOnly(template, runbook(boundBy("v0.9.1"), "v0.9.1"))).toEqual([]);
    const old = checkAddOnly(template, runbook(asRanBeforeVF(VF), VF)).join("\n");
    for (const id of ["Q28-log-verdict", "Q34a-analytics-load", "Q35-archive-routes", "Q37a-db-stats", "C16-log-verdict", "C25a-db-stats"]) expect(old).toContain(`${id} differs from the template's step`);
    expect(checkAddOnly(template, runbook(boundBy(VF), VF))).toEqual([]);
    for (const release of ["v0.6.2", "v0.7.0"]) expect(checkAddOnly(template, loadReleaseRunbook(release)), release).toEqual([]);
  });

  test("from v0.9.2 the loader refuses an added step after READY that declares no after; earlier releases and steps before READY are unaffected", () => {
    const check = (id: string, extra: Partial<RunbookStep> = {}, release = VF): RunbookStep => ({
      id, added: release, standing: [], description: `check ${id}`, host: "target", phase: "qa", onlyFor: "stage", irreversible: false, expectExit: 0, receipts: [],
      cmds: [["bun", "scripts/release/version-check.ts", "--check", id]], ...extra,
    });
    const withCheck = (c: RunbookStep, release = VF, afterId = "Q37b-jobs-plans") => {
      const steps = release === VF ? boundBy(VF) : asRanBeforeVF(release);
      const at = steps.findIndex((s) => s.id === afterId) + 1;
      return runbook([...steps.slice(0, at), c, ...steps.slice(at)], release);
    };
    expect(checkAddOnly(template, withCheck(check("Q38-new"))).join()).toContain("Q38-new is added after Q23-ready and declares no after");
    expect(checkAddOnly(template, withCheck(check("Q38-new", { after: ["Q23-ready"] })))).toEqual([]);
    // A version check that reads what another builds names that step too.
    expect(checkAddOnly(template, withCheck(check("Q38-new", { after: ["Q23-ready", "Q36-sdk-quickstart"] })))).toEqual([]);
    // A cutover check after C11-ready is held to the same rule.
    const cut = check("C30-new", { phase: "cutover", onlyFor: "prod" });
    expect(checkAddOnly(template, withCheck(cut, VF, "C25a-db-stats")).join()).toContain("C30-new is added after C11-ready and declares no after");
    // Before READY, or in an earlier release, nothing changes.
    expect(checkAddOnly(template, withCheck(check("Q06a-new"), VF, "Q06-checkout"))).toEqual([]);
    expect(checkAddOnly(template, withCheck(check("Q38-new", {}, "v0.9.1"), "v0.9.1"))).toEqual([]);
  });

  test("the step-list hash never sees a description, nor changedSince or before", () => {
    const reworded = template.steps.map((s) => ({ ...s, description: `${s.description} (reworded)` }));
    expect(stepListHash(reworded)).toBe(stepListHash(template.steps));
  });
});

// Issue 1783: a kitchen-sink release can ship its own signed site bundle (`web: release`). The steps join the
// template from v0.12.0 (since); the runbooks before it stay as they ran, and the step list and its hash are
// the same for both values of the key.
describe("the release's own site bundle: the web key and the webRelease steps (issue 1783)", () => {
  const body = readFileSync(templatePath("kitchen-sink"), "utf8");
  const steps = body.slice(body.indexOf("\nsteps:") + 1);
  const head = (extra: string) => `release: v9.9.9\nrecovery: fix forward\n${extra}${SCOPE}${steps}`;
  const NEW = ["Q13a-site-bundle", "Q24b-site-bundle-deploy", "Q24c-site-check", "P08a-site-bundle", "C06a-web-tag", "C12b-site-bundle-deploy", "C12c-site-check", "C12d-web-release"];
  const step = (id: string) => template.steps.find((s) => s.id === id)!;

  test("parseReleaseRunbook accepts web: release, web: serving and no key, and refuses any other value naming the file", () => {
    expect(parseReleaseRunbook(head("web: release\n"), "v9.9.9").web).toBe("release");
    expect(parseReleaseRunbook(head("web: serving\n"), "v9.9.9").web).toBe("serving");
    expect(parseReleaseRunbook(head(""), "v9.9.9").web).toBeUndefined();
    for (const bad of ["web: bundle\n", "web: true\n", "web: [release]\n"]) {
      expect(() => parseReleaseRunbook(head(bad), "v9.9.9")).toThrow("releases/v9.9.9.yaml");
      expect(() => parseReleaseRunbook(head(bad), "v9.9.9")).toThrow("web is release or serving");
    }
  });

  test("kitchen-sink loads with the new steps: twins are command-identical, C06a-web-tag and C12d-web-release are production-only", () => {
    expect(twinProblems(template.steps, "template kitchen-sink")).toEqual([]);
    for (const id of NEW) {
      expect(step(id).webRelease, id).toBe(true);
      expect(step(id).since, id).toBe("v0.12.0");
      expect(step(id).host, id).toBe("control");
    }
    for (const [qa, prod] of [["Q13a-site-bundle", "P08a-site-bundle"], ["Q24b-site-bundle-deploy", "C12b-site-bundle-deploy"], ["Q24c-site-check", "C12c-site-check"]] as const) {
      expect(step(qa).cmds, `${qa} and ${prod}`).toEqual(step(prod).cmds);
    }
    expect(step("Q13a-site-bundle").cmds[0]).toEqual(["bun", "scripts/release/platform-bundle.ts", "build", "--release", "{release}", "--target", "{target}", "--commit", "{commit}", "--run", "{runTs}"]);
    expect(step("C06a-web-tag").cmds[0]!.slice(0, 3)).toEqual(["bun", "scripts/release/platform-bundle.ts", "tag"]);
    expect(step("C12d-web-release").cmds[0]!.slice(0, 3)).toEqual(["bun", "scripts/release/platform-bundle.ts", "publish"]);
    // The order the spec settles: after the log baseline; the site steps after READY, before maintenance-off and the probe grade.
    expect(ids.slice(ids.indexOf("Q13-log-baseline"), ids.indexOf("Q13-log-baseline") + 3)).toEqual(["Q13-log-baseline", "Q13a-site-bundle", "Q14-backup"]);
    expect(ids.slice(ids.indexOf("Q24-site"), ids.indexOf("Q24-site") + 5)).toEqual(["Q24-site", "Q24b-site-bundle-deploy", "Q24c-site-check", "Q24a-maintenance-off", "Q25-probe-grade"]);
    expect(ids.slice(ids.indexOf("C06-version-tag"), ids.indexOf("C06-version-tag") + 2)).toEqual(["C06-version-tag", "C06a-web-tag"]);
    expect(ids.slice(ids.indexOf("C12-site"), ids.indexOf("C12-site") + 6)).toEqual(["C12-site", "C12b-site-bundle-deploy", "C12c-site-check", "C12d-web-release", "C12a-maintenance-off", "C13-probe-grade"]);
    // red: a twinned step without its QA twin, or with other commands, refuses.
    expect(twinProblems(template.steps.map((s) => (s.id === "C12b-site-bundle-deploy" ? { ...s, cmds: [["true"]] } : s)), "t").join()).toContain("Q24b-site-bundle-deploy and C12b-site-bundle-deploy differ");
    expect(twinProblems(template.steps.filter((s) => s.id !== "Q24c-site-check"), "t").join()).toContain("C12c-site-check has no QA twin");
  });

  test("checkAddOnly passes v0.6.2, v0.7.0 and v0.10.0 unchanged; a v0.12.0 runbook that lacks a new step is refused", () => {
    for (const r of ["v0.6.2", "v0.7.0", "v0.10.0"]) {
      const rb = loadReleaseRunbook(r);
      expect(checkAddOnly(template, rb), r).toEqual([]);
      expect(rb.steps.some((s) => NEW.includes(s.id)), r).toBe(false);
    }
    expect(checkAddOnly(template, runbook(boundBy("v0.12.0"), "v0.12.0"))).toEqual([]);
    for (const id of NEW) {
      expect(checkAddOnly(template, runbook(boundBy("v0.12.0").filter((s) => s.id !== id), "v0.12.0")).join(), id).toContain(`template step ${id} is missing`);
    }
  });

  test("the pinned v0.10.0 hash is unchanged, and a step list hashes the same under web: release and web: serving", () => {
    expect(stepListHash(loadReleaseRunbook("v0.10.0").steps)).toBe("1192e172e6a4c409c41f46e503b566a7fba4cc46cc6b63de1228e18c2cfdc539");
    const release = parseReleaseRunbook(head("web: release\n"), "v9.9.9");
    const serving = parseReleaseRunbook(head("web: serving\n"), "v9.9.9");
    const absent = parseReleaseRunbook(head(""), "v9.9.9");
    expect(stepListHash(release.steps)).toBe(stepListHash(serving.steps));
    expect(stepListHash(absent.steps)).toBe(stepListHash(serving.steps));
    // red: the flag is part of the list it is on; dropping it from a step changes the hash.
    expect(stepListHash(template.steps.map((s) => (s.id === "Q24c-site-check" ? { ...s, webRelease: undefined } : s)))).not.toBe(stepListHash(template.steps));
  });

  test("webRelease is a boolean", () => {
    const raw = { ...step("Q24c-site-check"), webRelease: "yes" };
    expect(parseStep(raw, "t")).toEqual({ errors: ["t Q24c-site-check: webRelease is a boolean"] });
  });

  // The first runbook that declares `web: release` (tracking issue 1785): it carries every webRelease step, in the
  // template's order, unchanged; its hash is the one its file would have under web: serving.
  describe("v0.12.0 (issue 1785)", () => {
    const text = readFileSync(releaseRunbookPath("v0.12.0"), "utf8");
    const rb = loadReleaseRunbook("v0.12.0");
    test("loads, sets web: release, names kitchen-sink and only adds to it", () => {
      expect(rb.web).toBe("release");
      expect(rb.template).toBe("kitchen-sink");
      expect(checkAddOnly(template, rb)).toEqual([]);
      expect(twinProblems(rb.steps, "v0.12.0")).toEqual([]);
    });
    test("carries the eight webRelease steps of the template, unchanged and in the template's order", () => {
      const rbIds = rb.steps.map((s) => s.id);
      for (const id of NEW) {
        const s = rb.steps.find((x) => x.id === id);
        expect(s, id).toBeDefined();
        expect(s!.webRelease, id).toBe(true);
        expect(s!.added, id).toBeUndefined();
        expect(s!.cmds, id).toEqual(step(id).cmds);
      }
      expect(NEW.map((id) => rbIds.indexOf(id))).toEqual([...NEW.map((id) => rbIds.indexOf(id))].sort((a, b) => a - b));
      // red: the runbook without one of them is refused.
      expect(checkAddOnly(template, { ...rb, steps: rb.steps.filter((s) => s.id !== "C12c-site-check") }).join()).toContain("template step C12c-site-check is missing");
    });
    test("the step-list hash is a sha256 that the web key does not move, and an edit of a step does", () => {
      const h = stepListHash(rb.steps);
      expect(h).toMatch(/^[0-9a-f]{64}$/);
      expect(stepListHash(parseReleaseRunbook(text.replace("\nweb: release\n", "\nweb: serving\n"), "v0.12.0").steps)).toBe(h);
      expect(stepListHash(parseReleaseRunbook(text.replace("\nweb: release\n", "\n"), "v0.12.0").steps)).toBe(h);
      expect(stepListHash(rb.steps.map((s) => (s.id === "Q24b-site-bundle-deploy" ? { ...s, cmds: [["true"]] } : s)))).not.toBe(h);
    });
  });

  // The v0.13.0 pre-cut draft (tracking issue 1860): web 0.6.0 ships under web: release, and the interim web 0.5.2
  // bundle goes live before the api boot on both targets, so no cutover window renders [object Object].
  describe("v0.13.0 (issue 1860)", () => {
    const rb = loadReleaseRunbook("v0.13.0");
    const rbIds = rb.steps.map((s) => s.id);
    const at = (id: string) => rbIds.indexOf(id);
    const get = (id: string) => rb.steps.find((s) => s.id === id)!;
    test("loads, sets web: release, names kitchen-sink and only adds to it, twins command-identical", () => {
      expect(rb.web).toBe("release");
      expect(rb.template).toBe("kitchen-sink");
      expect(checkAddOnly(template, rb)).toEqual([]);
      expect(twinProblems(rb.steps, "v0.13.0")).toEqual([]);
    });
    test("carries the eight webRelease steps of the template, unchanged and in the template's order", () => {
      for (const id of NEW) {
        const s = rb.steps.find((x) => x.id === id);
        expect(s, id).toBeDefined();
        expect(s!.webRelease, id).toBe(true);
        expect(s!.added, id).toBeUndefined();
        expect(s!.cmds, id).toEqual(step(id).cmds);
      }
      expect(NEW.map(at)).toEqual([...NEW.map(at)].sort((a, b) => a - b));
    });
    test("the interim web 0.5.2 deploy and check come before C10-rolling-boot, and their stage twins before Q22-rolling-boot", () => {
      for (const [deploy, check, boot] of [["Q21a-interim-site-bundle-deploy", "Q21b-interim-site-check", "Q22-rolling-boot"], ["C09a-interim-site-bundle-deploy", "C09b-interim-site-check", "C10-rolling-boot"]] as const) {
        expect(at(deploy), deploy).toBeGreaterThan(0);
        expect(at(deploy), `${deploy} before ${check}`).toBeLessThan(at(check));
        expect(at(check), `${check} before ${boot}`).toBeLessThan(at(boot));
        expect(get(deploy).after, deploy).toBeUndefined();
        expect(get(check).after, check).toBeUndefined();
        for (const id of [deploy, check]) {
          expect(get(id).added, id).toBe("v0.13.0");
          expect(get(id).webRelease, id).toBe(true);
          expect(get(id).cmds[0]!.slice(-2), id).toEqual(["--interim", "web/releases-0.5.x"]);
        }
        expect(get(deploy).cmds[0]![2]).toBe("deploy");
        expect(get(check).cmds[0]![2]).toBe("check");
      }
      // The api boots after the interim bundle and after every step before it; the rolling boot's own body is the template's.
      expect(get("C10-rolling-boot").cmds).toEqual(step("C10-rolling-boot").cmds);
      // The interim bundle is built after the release's own on stage and checked after it in preflight, and the server image is built before any swap.
      // Right before each build, the check that web 0.5.2 changes only the concern reader reads the same head.
      expect(at("Q13b-interim-concern-text")).toBe(at("Q13a-site-bundle") + 1);
      expect(at("Q13c-interim-site-bundle")).toBe(at("Q13b-interim-concern-text") + 1);
      expect(get("Q13b-interim-concern-text").after).toEqual(["Q13a-site-bundle"]);
      expect(get("Q13c-interim-site-bundle").after).toEqual(["Q13a-site-bundle", "Q13b-interim-concern-text"]);
      expect(at("P08b-interim-concern-text")).toBe(at("P08a-site-bundle") + 1);
      expect(at("P08c-interim-site-bundle")).toBe(at("P08b-interim-concern-text") + 1);
      for (const id of ["Q13b-interim-concern-text", "P08b-interim-concern-text"]) {
        expect(get(id).added, id).toBe("v0.13.0");
        expect(get(id).host, id).toBe("control");
        expect(get(id).cmds[0]!.slice(4, 6), id).toEqual(["--check", "interim-concern-text"]);
      }
      expect(at("Q16b-server-image-build")).toBeLessThan(at("Q21a-interim-site-bundle-deploy"));
      expect(at("C03b-server-image-build")).toBeLessThan(at("C09a-interim-site-bundle-deploy"));
      // red: the QA and production orders must agree, so a production interim deploy moved after the boot is refused.
      const late = [...rb.steps.filter((x) => x.id !== "C09a-interim-site-bundle-deploy")];
      late.splice(late.findIndex((x) => x.id === "C10-rolling-boot") + 1, 0, get("C09a-interim-site-bundle-deploy"));
      expect(twinProblems(late, "v0.13.0").join()).toContain("different order");
    });
    test("issue 1829's stage proof waits for the analytics load step and has no production twin", () => {
      const s = get("Q34a-analytics-load-check") as RunbookStep & { stageOnly?: boolean };
      expect(s.stageOnly).toBe(true);
      expect(s.after).toEqual(["Q23-ready", "Q34a-analytics-load"]);
      expect(at("Q34a-analytics-load-check")).toBe(at("Q34a-analytics-load") + 1);
      expect(rbIds.some((id) => /^C\d{2}[a-z]?-analytics-load-check$/.test(id))).toBe(false);
    });
  });

  // The v0.13.1 patch (tracking issue 1878): no site file changed since web-v0.6.0, so web: serving keeps the bundle
  // production serves, and every webRelease step is recorded skipped by the same step list.
  describe("v0.13.1 (issue 1878)", () => {
    const text = readFileSync(releaseRunbookPath("v0.13.1"), "utf8");
    const rb = loadReleaseRunbook("v0.13.1");
    test("loads, sets web: serving, names kitchen-sink and only adds to it, twins command-identical", () => {
      expect(rb.web).toBe("serving");
      expect(rb.template).toBe("kitchen-sink");
      expect(checkAddOnly(template, rb)).toEqual([]);
      expect(twinProblems(rb.steps, "v0.13.1")).toEqual([]);
    });
    test("carries the template's webRelease steps unchanged; the web key does not move the step-list hash", () => {
      for (const id of NEW) {
        const s = rb.steps.find((x) => x.id === id);
        expect(s, id).toBeDefined();
        expect(s!.cmds, id).toEqual(step(id).cmds);
      }
      const h = stepListHash(rb.steps);
      expect(stepListHash(parseReleaseRunbook(text.replace("\nweb: serving\n", "\nweb: release\n"), "v0.13.1").steps)).toBe(h);
      expect(stepListHash(parseReleaseRunbook(text.replace("\nweb: serving\n", "\n"), "v0.13.1").steps)).toBe(h);
      // No interim bundle: the running site (web 0.6.0) reads the new api as it is.
      expect(rb.steps.some((s) => s.id.includes("interim"))).toBe(false);
    });
  });
});

// Issue 1785 (owner, 2026-11-30: "update this on the qa branch ... as we are optimizing the runbook"): independent steps run
// side by side from v0.12.0. Earlier runbooks keep them in sequence (afterSince), and their pinned hashes do not move.
describe("the steps that run side by side from v0.12.0 (issue 1785)", () => {
  const PARALLEL: Record<string, string[]> = {
    "Q13a-site-bundle": ["Q01-lockfile"],
    "Q09-capture-checkout": ["Q05-scope"], "Q10-capture-identity": ["Q09-capture-checkout"], "Q11-capture-install": ["Q10-capture-identity"],
    "P05-capture-identity": ["P04-capture-checkout"], "P06-capture-install": ["P05-capture-identity"],
    "Q26-verify-version": ["Q25-probe-grade"], "Q27-verify-product": ["Q25-probe-grade"], "Q28-log-verdict": ["Q25-probe-grade"],
    "Q29-soak-record": ["Q25-probe-grade"], "Q30-compare-baseline": ["Q25-probe-grade"], "Q31-host-guards": ["Q25-probe-grade"],
    "C14-verify-version": ["C13-probe-grade"], "C15-verify-product": ["C13-probe-grade"], "C16-log-verdict": ["C13-probe-grade"],
    "C17-soak-record": ["C13-probe-grade"], "C18-compare-baseline": ["C13-probe-grade"], "C19-host-guards": ["C13-probe-grade"],
  };
  test("kitchen-sink declares exactly these after lists, each afterSince v0.12.0, none on an irreversible step", () => {
    const got = Object.fromEntries(template.steps.filter((s) => s.afterSince === "v0.12.0").map((s) => [s.id, s.after]));
    expect(got).toEqual(PARALLEL);
    for (const id of Object.keys(PARALLEL)) expect(template.steps.find((s) => s.id === id)!.irreversible, id).toBe(false);
    expect(twinProblems(template.steps, "kitchen-sink")).toEqual([]);
  });
  test("a QA step that waits only for stage's preparation has a twin with no after; any other after list must match its twin's", () => {
    const tw = (fn: (s: RunbookStep) => RunbookStep) => twinProblems(template.steps.map(fn), "t").join();
    expect(tw((s) => (s.id === "P04-capture-checkout" ? { ...s, after: ["P03-install"], afterSince: "v0.12.0" } : s))).toContain("Q09-capture-checkout and P04-capture-checkout differ");
    expect(tw((s) => (s.id === "C16-log-verdict" ? { ...s, after: ["C12-site"] } : s))).toContain("Q28-log-verdict and C16-log-verdict differ");
  });
  test("v0.6.2, v0.7.0, v0.10.0 and v0.11.0 keep their steps in sequence and only add; v0.10.0's pinned hash is unchanged", () => {
    for (const r of ["v0.6.2", "v0.7.0", "v0.10.0", "v0.11.0"]) {
      const rb = loadReleaseRunbook(r);
      expect(checkAddOnly(template, rb), r).toEqual([]);
      for (const id of Object.keys(PARALLEL)) expect(rb.steps.find((s) => s.id === id)?.after, `${r} ${id}`).toBeUndefined();
    }
    expect(stepListHash(loadReleaseRunbook("v0.10.0").steps)).toBe("1192e172e6a4c409c41f46e503b566a7fba4cc46cc6b63de1228e18c2cfdc539");
  });
  test("v0.12.0 carries every after list; a v0.12.0 runbook without one is an edit", () => {
    const rb = loadReleaseRunbook("v0.12.0");
    for (const [id, after] of Object.entries(PARALLEL)) expect(rb.steps.find((s) => s.id === id)!.after, id).toEqual(after);
    expect(checkAddOnly(template, { ...rb, steps: rb.steps.map((s) => (s.id === "Q27-verify-product" ? { ...s, after: undefined, afterSince: undefined } : s)) }).join()).toContain("Q27-verify-product");
  });
});

// Stage run 20261130T223819Z (issue 1785): Q36-sdk-quickstart read the public origin inside Q24b's 1.3 s site swap and
// got a 502. From v0.12.0 the read-only checks through the public origin (Q35 to Q37, C23 to C25) also wait for the site
// check, which ends after any swap. afterChangedSince/afterBefore let an earlier runbook keep the after list it ran.
describe("afterChangedSince: a template step's after list changed from one release on (issue 1785)", () => {
  const SDK_CHECKS = ["Q35-archive-routes", "Q36-sdk-quickstart", "Q37-sdk-tests", "C23-archive-routes", "C24-sdk-quickstart", "C25-sdk-tests"];
  test("v0.12.0 carries the new lists; v0.9.2, v0.10.0 and v0.11.0 keep the old ones and still only add", () => {
    const rb = loadReleaseRunbook("v0.12.0");
    for (const id of SDK_CHECKS) expect(rb.steps.find((s) => s.id === id)!.after, id).toEqual(id.startsWith("Q") ? ["Q23-ready", "Q24c-site-check"] : ["C11-ready", "C12c-site-check"]);
    expect(checkAddOnly(template, rb)).toEqual([]);
    expect(twinProblems(rb.steps, "v0.12.0")).toEqual([]);
    for (const r of ["v0.10.0", "v0.11.0"]) {
      const old = loadReleaseRunbook(r);
      for (const id of SDK_CHECKS) expect(old.steps.find((s) => s.id === id)!.after, `${r} ${id}`).toEqual([id.startsWith("Q") ? "Q23-ready" : "C11-ready"]);
      expect(checkAddOnly(template, old), r).toEqual([]);
    }
    expect(stepListHash(loadReleaseRunbook("v0.10.0").steps)).toBe("1192e172e6a4c409c41f46e503b566a7fba4cc46cc6b63de1228e18c2cfdc539");
  });
  test("red: v0.12.0 with the old list is an edit, an older runbook with any third list is an edit, and the two fields go together", () => {
    const rb = loadReleaseRunbook("v0.12.0");
    const oldList = { ...rb, steps: rb.steps.map((s) => (s.id === "Q36-sdk-quickstart" ? { ...s, after: ["Q23-ready"] } : s)) };
    expect(checkAddOnly(template, oldList).join()).toContain("Q36-sdk-quickstart differs from the template's step");
    const v011 = loadReleaseRunbook("v0.11.0");
    const wrong = { ...v011, steps: v011.steps.map((s) => (s.id === "Q36-sdk-quickstart" ? { ...s, after: ["Q23-ready", "Q37-sdk-tests"] } : s)) };
    expect(checkAddOnly(template, wrong).join()).toContain("Q36-sdk-quickstart differs from the template's step");
    const q36 = template.steps.find((s) => s.id === "Q36-sdk-quickstart")!;
    const raw = { ...q36 } as Record<string, unknown>;
    delete raw.afterBefore;
    expect(JSON.stringify(parseStep(raw, "t"))).toContain("afterChangedSince and afterBefore go together");
    expect(JSON.stringify(parseStep({ ...q36, afterChangedSince: "next" }, "t"))).toContain("afterChangedSince is a release name");
  });
});
