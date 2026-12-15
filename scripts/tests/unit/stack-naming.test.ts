// Pure unit tests for scripts/stack/naming.ts — the environment-scoped name and
// label scheme every container spawner in this repo now shares.
//
// The property under test is attribution: given a stray container on the shared
// host (which is simultaneously the stage smoke box and the self-hosted Actions
// runner), can tooling tell WHICH environment created it — and can it tell
// safely, by label rather than by guessing at a name substring? Four families
// used to mint four private name shapes and the answer was no, which is why
// nothing could be reaped without risking the live site.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CI_IDENTITY_VARS,
  CI_PROJECT_PREFIX,
  dockerLabelFlags,
  ENV_CLASS_COMPOSE_VAR,
  ENV_CLASS_LABEL,
  ENV_HASH_COMPOSE_VAR,
  ENV_HASH_LABEL,
  isGithubActions,
  LOCAL_PROJECT_PREFIX,
  MANAGED_NETWORK_LABEL,
  OWNER_COMPOSE_VAR,
  OWNER_LABEL,
  PROJECT_LABEL,
  projectPrefix,
  resolveStackEnvironment,
  shortHash,
  stackLabels,
  stackProjectName,
  testOwnerComposeEnv,
  type StackRole,
} from "../../stack/naming.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..");

// A representative Actions environment. Every field matters to the hash, so
// each test below perturbs exactly one of them.
const ACTIONS_ENV = {
  GITHUB_ACTIONS: "true",
  GITHUB_WORKFLOW: "e2e",
  GITHUB_RUN_ID: "12345",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_JOB: "e2e",
};

const ROLES: StackRole[] = ["stack", "eval", "eval-swarm", "infra", "pgtest"];

describe("environment class", () => {
  test("GITHUB_ACTIONS === 'true' is CI; everything else is local", () => {
    expect(isGithubActions(ACTIONS_ENV)).toBe(true);
    expect(isGithubActions({})).toBe(false);
    // Exact comparison on purpose: a truthy-but-not-"true" value means
    // something is impersonating the runner and must not take the CI path.
    expect(isGithubActions({ GITHUB_ACTIONS: "1" })).toBe(false);
    expect(isGithubActions({ GITHUB_ACTIONS: "TRUE" })).toBe(false);
    expect(isGithubActions({ GITHUB_ACTIONS: "false" })).toBe(false);
  });

  test("the class picks the prefix: rm_ci under Actions, rm_smoke otherwise", () => {
    expect(projectPrefix(resolveStackEnvironment(ACTIONS_ENV))).toBe(CI_PROJECT_PREFIX);
    expect(projectPrefix(resolveStackEnvironment({}))).toBe(LOCAL_PROJECT_PREFIX);
    expect(CI_PROJECT_PREFIX).toBe("rm_ci");
    expect(LOCAL_PROJECT_PREFIX).toBe("rm_smoke");
  });
});

describe("the CI hash identifies one JOB EXECUTION", () => {
  test("stable: the same job resolves the same environment every time it is asked", () => {
    const a = resolveStackEnvironment(ACTIONS_ENV);
    const b = resolveStackEnvironment({ ...ACTIONS_ENV });
    expect(a).toEqual(b);
    expect(a.class).toBe("ci");
    // This is what lets the boot step and its `always()` teardown step name the
    // same project without passing anything between them.
    expect(stackProjectName("stack", a)).toBe(stackProjectName("stack", b));
  });

  test("distinct: changing ANY of the four identity vars changes the hash", () => {
    const base = resolveStackEnvironment(ACTIONS_ENV).hash;
    const seen = new Set([base]);
    for (const v of CI_IDENTITY_VARS) {
      const h = resolveStackEnvironment({ ...ACTIONS_ENV, [v]: "perturbed" }).hash;
      expect(h).not.toBe(base);
      seen.add(h);
    }
    // …and each perturbation is distinct from the others, so a re-attempt of
    // run 42 cannot collide with a different job of the same run.
    expect(seen.size).toBe(CI_IDENTITY_VARS.length + 1);
  });

  test("a seed can never override the CI identity", () => {
    const a = resolveStackEnvironment(ACTIONS_ENV, { seed: "one" });
    const b = resolveStackEnvironment(ACTIONS_ENV, { seed: "two" });
    expect(a.hash).toBe(b.hash);
  });

  test("the identity var list is exactly the documented quadruple, in order", () => {
    expect([...CI_IDENTITY_VARS]).toEqual([
      "GITHUB_WORKFLOW",
      "GITHUB_RUN_ID",
      "GITHUB_RUN_ATTEMPT",
      "GITHUB_JOB",
    ]);
  });
});

describe("the local hash is per-boot random", () => {
  test("two resolutions of the same local environment differ", () => {
    // There is no workflow identity outside Actions, so uniqueness has to come
    // from somewhere — and per-boot randomness is what stops two concurrent
    // `bun smoke` runs from sharing a compose project.
    const hashes = new Set(Array.from({ length: 8 }, () => resolveStackEnvironment({}).hash));
    expect(hashes.size).toBe(8);
  });

  test("an explicit seed makes it deterministic (for tests only)", () => {
    expect(resolveStackEnvironment({}, { seed: "s" })).toEqual(resolveStackEnvironment({}, { seed: "s" }));
    expect(resolveStackEnvironment({}, { seed: "s" }).hash).not.toBe(resolveStackEnvironment({}, { seed: "t" }).hash);
  });

  test("the hash is short lowercase hex — readable in `docker ps`", () => {
    for (const env of [ACTIONS_ENV, {}]) {
      expect(resolveStackEnvironment(env).hash).toMatch(/^[0-9a-f]{10}$/);
    }
    expect(shortHash("x")).toMatch(/^[0-9a-f]{10}$/);
  });
});

describe("project names", () => {
  const ci = resolveStackEnvironment(ACTIONS_ENV);
  const local = resolveStackEnvironment({}, { seed: "fixed-local-seed" });

  test("concrete shape: <prefix>_<role>_<hash>", () => {
    expect(stackProjectName("stack", ci)).toBe(`rm_ci_stack_${ci.hash}`);
    expect(stackProjectName("pgtest", local)).toBe(`rm_smoke_pgtest_${local.hash}`);
  });

  test("all five families are distinguishable inside ONE ci job, where the hash is identical", () => {
    const names = ROLES.map((r) => stackProjectName(r, ci));
    expect(new Set(names).size).toBe(ROLES.length);
    for (const n of names) expect(n.startsWith(`${CI_PROJECT_PREFIX}_`)).toBe(true);
  });

  test("every generated name is a VALID compose project name", () => {
    // docker compose rejects anything outside [a-z0-9][a-z0-9_-]*; an invalid
    // name would only surface at bring-up time, in CI, minutes in.
    for (const env of [ci, local]) {
      for (const role of ROLES) {
        expect(stackProjectName(role, env)).toMatch(/^[a-z0-9][a-z0-9_-]*$/);
      }
    }
  });

  test("a ci name and a local name can never be confused for one another", () => {
    for (const role of ROLES) {
      expect(stackProjectName(role, ci).startsWith("rm_smoke")).toBe(false);
      expect(stackProjectName(role, local).startsWith("rm_ci")).toBe(false);
    }
  });
});

describe("labels — the channel tooling selects on", () => {
  const ci = resolveStackEnvironment(ACTIONS_ENV);

  test("every container carries project + env class + env hash", () => {
    const project = stackProjectName("stack", ci);
    expect(stackLabels(ci, project)).toEqual({
      "robotmoney.smoke.project": project,
      "robotmoney.env": "ci",
      "robotmoney.env.hash": ci.hash,
    });
  });

  test("a test run's resources also carry the owner label; a standing stack's do not (issue 1868)", () => {
    const project = stackProjectName("pgtest", ci);
    expect(stackLabels(ci, project, "host:42:1234")).toEqual({
      "robotmoney.smoke.project": project,
      "robotmoney.env": "ci",
      "robotmoney.env.hash": ci.hash,
      "robotmoney.test.owner": "host:42:1234",
    });
    expect(OWNER_LABEL in stackLabels(ci, project)).toBe(false);
    expect(OWNER_LABEL in stackLabels(ci, project, "")).toBe(false);
    expect(dockerLabelFlags(stackLabels(ci, project, "host:42:1234"))).toContain("robotmoney.test.owner=host:42:1234");
  });

  test("the owner reaches compose only when the caller's environment carries one", () => {
    expect(testOwnerComposeEnv({ [OWNER_COMPOSE_VAR]: "host:42:1234" })).toEqual({ RM_STACK_TEST_OWNER: "host:42:1234" });
    expect(testOwnerComposeEnv({})).toEqual({});
    expect(testOwnerComposeEnv({ [OWNER_COMPOSE_VAR]: "" })).toEqual({});
  });

  test("the label keys are the documented constants (a rename would silently orphan a reaper)", () => {
    expect(OWNER_LABEL).toBe("robotmoney.test.owner");
    expect(PROJECT_LABEL).toBe("robotmoney.smoke.project");
    expect(ENV_CLASS_LABEL).toBe("robotmoney.env");
    expect(ENV_HASH_LABEL).toBe("robotmoney.env.hash");
    expect(MANAGED_NETWORK_LABEL).toBe("robotmoney.smoke.network");
  });


// ── Wiring guards ───────────────────────────────────────────────────────────
// Executed assertions against the real on-disk compose files, workflows and
// spawners: these are the places the scheme has to be APPLIED, and none of them
// is reachable from a unit test any other way (each one needs Docker to run).
describe("the scheme is actually wired into every spawner", () => {
  test("docker-compose.yml stamps attribution on services, pgdata, and the managed default network", () => {
    // The overlay that used to carry these was deleted (issue #1026 wave 6, P1).
    // The three stamps are defined ONCE, as the `x-smoke-labels` anchor, and
    // every stamped object refers to it: postgres, api, website-server,
    // worker-analytics, system-scheduler, analytics-producer, csvb-backup, member-agent, the
    // pgdata and csvb_backup_clone volumes and the default network.
    expect(existsSync(join(repoRoot, "docker-compose.smoke.yml"))).toBe(false);
    const compose = readFileSync(join(repoRoot, "docker-compose.yml"), "utf8");
    const classLines = compose.split("\n").filter((l) => l.includes(`${ENV_CLASS_LABEL}:`));
    const hashLines = compose.split("\n").filter((l) => l.includes(`${ENV_HASH_LABEL}:`));
    expect(classLines.length).toBe(1);
    expect(hashLines.length).toBe(1);
    expect(classLines[0]).toContain(`\${${ENV_CLASS_COMPOSE_VAR}`);
    expect(hashLines[0]).toContain(`\${${ENV_HASH_COMPOSE_VAR}`);
    // 9 before csvb-backup (issue 1608), which adds its service and its clone
    // volume; 7 more since issue 1868, one per `build:` block, so each built
    // image carries the project and owner labels.
    expect(compose.match(/\*smoke-labels/g)?.length).toBe(14);
    // website-server's container, both volumes and the default network take the stamps without the owner label
    // (issue 1878), so a standing stack's rolling boot finds them unchanged; smoke-labels merges the same three
    // stamps. The definition plus those four uses.
    expect(compose.match(/\*site-labels/g)?.length).toBe(5);
    for (const block of ["  csvb_backup_clone:\n    labels:\n      <<: *site-labels", "  pgdata:\n    labels:\n      <<: *site-labels", "  default:\n    labels:\n      <<: *site-labels"]) {
      expect(compose).toContain(block);
    }
    const builds = compose.split("\n").filter((l) => l.trim() === "build:").length;
    expect(builds).toBe(7);
    // The owner label is in the shared block, read from the compose variable.
    const ownerLines = compose.split("\n").filter((l) => l.includes(`${OWNER_LABEL}:`));
    expect(ownerLines.length).toBe(1);
    expect(ownerLines[0]).toContain(`\${${OWNER_COMPOSE_VAR}:-}`);
    expect(compose).toContain(`${MANAGED_NETWORK_LABEL}: "1"`);
  });

  test("no spawner keeps a private ad-hoc name shape", () => {
    const files = [
      ["scripts", "lib", "smoke-main.ts"],
      ["scripts", "onboarding-eval-local.ts"],
      ["scripts", "swarm-eval-local.ts"],
      ["scripts", "tests", "integration", "onboarding-eval-infra.test.ts"],
      ["backend", "tests", "preload.ts"],
    ];
    for (const parts of files) {
      const src = readFileSync(join(repoRoot, ...parts), "utf8");
      expect({ file: parts.join("/"), usesHelper: src.includes("stackProjectName(") }).toEqual({
        file: parts.join("/"),
        usesHelper: true,
      });
      // The four retired shapes.
      for (const legacy of ["rmsmoke_", "rmeval_local_", "rm_onboarding_infra_", "rmtest_pg_"]) {
        expect({ file: parts.join("/"), legacy, found: src.includes(legacy) }).toEqual({
          file: parts.join("/"), legacy, found: false,
        });
      }
    }
  });

  test("backend/tests/preload.ts passes labels explicitly — it is a raw `docker run`, not compose", () => {
    const src = readFileSync(join(repoRoot, "backend", "tests", "preload.ts"), "utf8");
    expect(src).toContain("dockerLabelFlags");
    expect(src).toContain("...labelFlags");
    // …with the run's owner (issue 1868), so a killed run's container is sweepable.
    expect(src).toContain("stackLabels(environment, name, scope.owner)");
  });

  test("the workflows NAME the boot's project through the helper, and never pin it into the boot", () => {
    // Spec §1 retires SMOKE_PROJECT with no alias (issue #1026): the boot
    // derives its project from the job's identity and refuses an exported one.
    // So the shared e2e-setup action resolves the name with the SAME helper
    // before the boot and returns it as an output; the shared e2e-teardown action
    // (billing diagnostic, always() teardown) reads it back through an input.
    // Every e2e-*.yml only passes that output along. The e2e-*.yml set is the
    // only place that boots a smoke (issue #373 retired swarm-opencode-nightly.yml).
    const actions = join(repoRoot, ".github", "actions");
    const setup = readFileSync(join(actions, "e2e-setup", "action.yml"), "utf8");
    const teardown = readFileSync(join(actions, "e2e-teardown", "action.yml"), "utf8");

    const pinned = (src: string): string[] => {
      const values: string[] = [];
      for (const line of src.split("\n")) {
        const m = /^\s*SMOKE_PROJECT:\s*(\S.*)$/.exec(line);
        if (m) values.push(m[1]!.trim());
      }
      return values;
    };
    // The diagnostic and the teardown each read the resolved name, and nothing
    // else sets it: a literal would drift from what the boot derived.
    expect(pinned(teardown)).toEqual(["${{ inputs.smoke-project }}", "${{ inputs.smoke-project }}"]);
    expect(pinned(setup)).toEqual([]);
    expect(setup).toContain("id: smoke-project");
    expect(setup).toContain("scripts/stack/print-project-name.ts");
    expect(setup).toContain("value: ${{ steps.smoke-project.outputs.name }}");
    // The boot step itself carries no SMOKE_PROJECT: its env block ends at the
    // end of the action, and the boot would refuse the variable anyway.
    const boot = setup.slice(setup.indexOf("- name: Full-stack smoke"));
    expect(boot).toContain("scripts/smoke.ts --local blank");
    expect(boot).not.toMatch(/^\s*SMOKE_PROJECT:/m);

    const workflows = readdirSync(join(repoRoot, ".github", "workflows")).filter((f) => /^e2e-.+\.ya?ml$/.test(f));
    expect(workflows.length).toBeGreaterThan(1);
    for (const f of workflows) {
      const text = readFileSync(join(repoRoot, ".github", "workflows", f), "utf8");
      expect({ workflow: f, pins: pinned(text) }).toEqual({ workflow: f, pins: [] });
      expect({ workflow: f, boots: text.includes("uses: ./.github/actions/e2e-setup") }).toEqual({ workflow: f, boots: true });
      expect({ workflow: f, passes: text.includes("smoke-project: ${{ steps.stack.outputs.smoke-project }}") }).toEqual({ workflow: f, passes: true });
    }
  });

  test("the helper the workflow runs prints the boot's exact CI project, which carries the CI prefix", () => {
    const ci = { GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: "e2e", GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "2", GITHUB_JOB: "e2e" };
    const r = Bun.spawnSync(["bun", "--no-env-file", join(repoRoot, "scripts", "stack", "print-project-name.ts")], {
      env: { PATH: process.env.PATH ?? "", ...ci },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(0);
    const expected = stackProjectName("stack", resolveStackEnvironment(ci));
    expect(r.stdout.toString().trim()).toBe(`name=${expected}`);
    // A CI project name that did NOT say `rm_ci` would be indistinguishable
    // from the standing stage smoke to anything sweeping this host.
    expect(expected.startsWith(`${CI_PROJECT_PREFIX}_`)).toBe(true);
  });

  test("red control: outside Actions the helper refuses rather than print a name no boot will use", () => {
    const r = Bun.spawnSync(["bun", "--no-env-file", join(repoRoot, "scripts", "stack", "print-project-name.ts")], {
      env: { PATH: process.env.PATH ?? "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout.toString()).toBe("");
  });
});
});
