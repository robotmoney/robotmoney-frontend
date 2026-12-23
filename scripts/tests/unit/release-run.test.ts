// scripts/tests/unit/release-run.test.ts — `bun run release:run` (D61), the
// agent-executed runbook runner (scripts/release/).
//
// What is pinned, each with a red control:
//   - the target schema: both committed targets are valid; an unknown key, a
//     release commit or tag pin, a secret boot setting and a prod target on
//     another instance refuse;
//   - D61 rule 2: the step list is one list, and its hash is the same for
//     stage and prod; the rendered commands differ only by target values;
//   - D61 rule 1: the go file must name this release and target, and its
//     ref is the one source of every {commit}: a stage go names a commit, a
//     production go names the rc tag, resolved on the control machine (D64);
//   - D64: the commit must be on origin/releases-A.B.x, in the preflight and
//     in the live run; the rc is no step;
//   - SP.8: prod refuses without a passed stage journal of the same step-list
//     hash at the same commit;
//   - resume: a failed run prints the resume command, and `--from` runs that
//     step onward and nothing before it;
//   - secret scrubbing of output, receipts and journals;
//   - the env rewrite's key partition, the baseline comparison, the host guards;
//   - issue 1272: the runner holds no past-upgrade fact. The ledger is judged
//     against backend/migrations by filename set, never against a baseline
//     constant or a count; a target carries no `legacy` block, previous commit
//     or tmux session; the cutover is rolling and stops nothing (owner,
//     2026-10-14); the one-time v0.6.0 cutover steps are gone from the list;
//     the recorded step-list hash in the runbook equals the computed one.
// Nothing here opens an ssh connection: the runner's exec is injected.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { originProblems, qaBranchPrefix, releaseBranch, validateGo } from "../../release/go.ts";
import { CHECK_ONLY_PATHS, checkResume, checkStageJournal, isCheckOnlyPath, runStamp, runStatus, selectSteps, stageAcceptances, type RunJournal } from "../../release/journal.ts";
import { lineScrubber, scrubSecrets, forbiddenReceiptPath } from "../../release/scrub.ts";
import { CONTROL_HOST, CONTROL_REPO, READY_PENDING, REMOTE_PATH, RELEASE_REPO_URL, RELEASE_STEPS, WINDOW_START_PENDING, fill, renderStep, stepIds, stepListHash, templateValues, windowStartIsoOf, type StepTemplate } from "../../release/steps.ts";
import { CAPTURE_CHECKOUT, CONFIRM_TARGET_PLACEHOLDER, PAST_FACT_KEYS, loadTarget, validateTarget } from "../../release/target.ts";
import { targetOrigin } from "../../release/sdk-check.ts";
import { newestFreshDump, STAGE_TARGET } from "../../release/stage-target-lib.ts";
import { parseArgs, receiptPathsInOutput, resolveGo, runRelease, type RunnerDeps } from "../../release/run.ts";
import { checkAfterPreflight, ciProblems, controlChangedPaths, laneOf, preflightOrder, preflightSteps, REQUIRED_CI, runPreflight, runsInFlight, type PreflightReport } from "../../release/preflight.ts";
import type { ReleaseTarget } from "../../release/target.ts";
import { classifyBlocked, TIMED_OUT } from "../../release/step-exec.ts";
import type { StopEvent } from "../../release/notify.ts";
import { cutoverSeconds, hostHasRoom, hostOf, MAX_SSH_STEPS_PER_HOST, skipReason, WEB_RELEASE_SKIP_REASON, WEB_SERVING_SKIP_REASON } from "../../release/run.ts";
import { DEFAULT_MAX_MINUTES, maxMillisOf } from "../../release/steps.ts";
import { partitionEnv } from "../../release/env-rewrite.ts";
import { compareBaseline } from "../../release/compare-baseline.ts";
import { exposesPostgresUrl, keysOutsideAllowlist, othersCanTraverse, scanForPostgresUrls, socketMounts, tokenFileProblems } from "../../release/host-guards.ts";
import type { StackStateRecord } from "../../lib/smoke-state.ts";
import { ledgerNotInRepo, ledgerProblems, parseRunningVersion, reconcileLedger, repoMigrations, runningPinRef } from "../../release/ledger.ts";
import { loadReleaseRunbook, checkAddOnly, loadTemplate, parseReleaseRunbook, releaseBefore, templatePath, type ReleaseRunbook, type RunbookStep } from "../../release/runbook.ts";
import { nextRcTag, rcCiProblems, rcStageProblems, rcTagsAt } from "../../release/tag.ts";
import { checkRunsGhArgs } from "../../release/ci-status.ts";
import { epochProblems, inFlightCloseProblems, inFlightProblems, inFlightProblemsFor, parseSessionsFlag, paritySweep, paritySweepScheduleProblems, regimeCronProblems } from "../../release/schedule-parity.ts";
import { baselineProblems, inHouseSeedHandles, inHouseSql, IN_HOUSE_MIGRATION, WOULD_CLEAR_SQL } from "../../release/baseline.ts";
import { identityProblems } from "../../release/identity-check.ts";
import { apiVersionBody } from "../../../backend/src/ops/api-version.ts";
import { buildIdentityJson, resolveBuildIdentity } from "../../../backend/src/ops/build-identity.ts";
import { IDENTITY_MIGRATION, preconditionProblems } from "../../release/precondition.ts";
import { D61_ENV_ALLOWLIST, D61_REQUIRED_KEYS, PRE_CUTOVER_REQUIRED_KEYS, RUN_WRITTEN_KEYS, confirmTargetOf, preCutoverKeyProblems } from "../../release/env-keys.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const targetsDir = join(repoRoot, "scripts", "release", "targets");
/** The release the committed targets name: the go files below must match it. */
const RELEASE = loadTarget(join(targetsDir, "prod.json")).release;
const SHA = "a502de30068e0c1cc2e232a76098364e0b709033";
const OTHER_SHA = "0".repeat(40);
const TREE = "7".repeat(40);
const OTHER_TREE = "8".repeat(40);
/** The rc tag a production go names (D64); the fake control machine resolves it to SHA. */
const TAG = `${RELEASE}-rc.0`;

// preflight.ts loads the backend config at import, so its check 4 list is read from the source text.
const ENV_FILE_ALLOWED_KEYS: string[] = (() => {
  const src = readFileSync(join(repoRoot, "backend", "src", "db", "preflight.ts"), "utf8");
  const body = /ENV_FILE_ALLOWED_KEYS: readonly string\[\] = Object\.freeze\(\[([\s\S]*?)\]\)/.exec(src)![1]!;
  return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
})();

const stageRaw = () => JSON.parse(readFileSync(join(targetsDir, "stage.json"), "utf8")) as Record<string, unknown>;
const prodRaw = () => JSON.parse(readFileSync(join(targetsDir, "prod.json"), "utf8")) as Record<string, unknown>;

describe("target schema", () => {
  test("the committed prod and stage targets are valid", () => {
    const prod = loadTarget(join(targetsDir, "prod.json"));
    const stage = loadTarget(join(targetsDir, "stage.json"));
    expect(prod.rmEnv).toBe("prod");
    expect(prod.confirmTarget).not.toBe(CONFIRM_TARGET_PLACEHOLDER);
    expect(prod.confirmTarget).toMatch(/^[a-z0-9.-]+:25060\/defaultdb$/);
    expect(stage.rmEnv).toBe("stage");
    expect(stage.release).toBe(prod.release);
    // The capture checkout convention: one runner-owned folder on the stage host for both targets.
    for (const t of [prod, stage]) {
      expect(t.capture.host).toBe(CAPTURE_CHECKOUT.host);
      expect(t.capture.checkout).toBe(CAPTURE_CHECKOUT.checkout);
    }
  });

  test("the stage host is one field: stage.json `host` moves the stage target, the stage tool and both capture hosts (issue 1969)", () => {
    const raw = stageRaw();
    for (const t of [loadTarget(join(targetsDir, "stage.json")), loadTarget(join(targetsDir, "prod.json"))]) expect(t.capture.host, t.name).toBe("rm-frontend-stage-1");
    expect(loadTarget(join(targetsDir, "stage.json")).host).toBe("rm-frontend-stage-1");
    // Neither target file repeats it, and no file under scripts/release names a stage host as a value (comments aside).
    expect(raw.capture).not.toHaveProperty("host");
    expect(prodRaw().capture).not.toHaveProperty("host");
    const releaseDir = join(targetsDir, "..");
    const naming = [...new Bun.Glob("**/*.{ts,json,yaml}").scanSync(releaseDir)]
      .filter((f) => readFileSync(join(releaseDir, f), "utf8").split("\n").some((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && /rm-frontend-stage-\d/.test(l)));
    expect(naming).toEqual(["targets/stage.json"]);
    // The swap itself: a copy of the tree's modules with only that one field changed.
    const dir = mkdtempSync(join(tmpdir(), "rm-one-host-"));
    try {
      cpSync(join(releaseDir, ".."), join(dir, "scripts"), { recursive: true, filter: (from) => from !== join(releaseDir, "..", "tests") });
      for (const linked of ["backend", "contract", "packages", "node_modules", "package.json", "tsconfig.json"]) symlinkSync(join(releaseDir, "..", "..", linked), join(dir, linked));
      writeFileSync(join(dir, "scripts/release/targets/stage.json"), JSON.stringify({ ...raw, host: "rm-frontend-swap-9" }));
      const probe = `import { loadTarget, CAPTURE_CHECKOUT } from "./scripts/release/target.ts"; import { STAGE_TARGET } from "./scripts/release/stage-target-lib.ts";
        const [s, p] = ["stage", "prod"].map((n) => loadTarget("./scripts/release/targets/" + n + ".json"));
        console.log(JSON.stringify([s.host, s.capture.host, p.capture.host, STAGE_TARGET.host, CAPTURE_CHECKOUT.host, p.host]));`;
      const r = Bun.spawnSync([process.execPath, "-e", probe], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      expect(r.stderr.toString()).toBe("");
      expect(JSON.parse(r.stdout.toString())).toEqual([...Array<string>(5).fill("rm-frontend-swap-9"), "rm-frontend-prod-1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a capture block may name its own host; webPort is a stage key, in range, and a loopback origin is that port", () => {
    const p = prodRaw();
    (p.capture as Record<string, unknown>).host = "rm-capture-7";
    const rp = validateTarget("prod", p);
    expect("target" in rp && rp.target.capture.host).toBe("rm-capture-7");
    const errorsOf = (name: string, raw: Record<string, unknown>) => { const r = validateTarget(name, raw); return "errors" in r ? r.errors : []; };
    expect(errorsOf("prod", { ...prodRaw(), capture: { ...(p.capture as object), host: "" } })).toEqual(["prod.capture.host must be a non-empty string"]);
    expect(errorsOf("prod", { ...prodRaw(), webPort: 28787 })).toEqual(["prod.webPort is a stage key: every other target serves on 48787"]);
    for (const bad of [80, 65536, 28787.5, "28787"]) expect(errorsOf("stage", { ...stageRaw(), webPort: bad })).toEqual(["stage.webPort must be an integer from 1024 to 65535"]);
    expect(errorsOf("stage", { ...stageRaw(), webPort: 28788 })).toEqual(["stage.publicOrigin http://127.0.0.1:28787 is on loopback and must be http://127.0.0.1:28788, the target's webPort"]);
    // A later named tunnel changes publicOrigin alone.
    expect(errorsOf("stage", { ...stageRaw(), publicOrigin: "https://stage.example.test" })).toEqual([]);
  });

  test("moving the stage host and port changes no committed runbook's step-list hash (issue 1969)", () => {
    // The hashes on main before the move. A host, a port or an origin is a target value, which the hash never sees.
    const before: Record<string, string> = {
      "v0.6.2": "f08607af8baef900f0a0ff610c6bfb5d747d24b9f72a0d61f0a0a9a5c55e2277",
      "v0.7.0": "51df66c60a62389fc2ae5769877a7679ed000801b04a8115c49554c240384c72",
      "v0.10.0": "1192e172e6a4c409c41f46e503b566a7fba4cc46cc6b63de1228e18c2cfdc539",
      "v0.11.0": "09d861b7c08c37fc31c98ab17ef2911eac7f676bebfc3d074af6acf492f1a690",
      "v0.12.0": "2c92a55d76ce00513b99d932ff00c0bc261807cf6d5c874ba9a15203c8d83c78",
      "v0.13.0": "ce2841e04551999c12b3a8742ebf5f3dab200b28df4e4e9433d66328cde3e44f",
      "v0.13.1": "0792cddfddb04cf1fd8cbd33f10c24f2852c37cadf9d62f114cb93af97ed392d",
      "v0.13.2": "abb53ed4e56cc961e79a7113000b64220d6103d9580699686278918b9e5b91b2",
    };
    for (const [release, hash] of Object.entries(before)) expect(stepListHash(loadReleaseRunbook(release).steps), release).toBe(hash);
  });

  test("sdk-check --target reads each origin from its target file", () => {
    expect(targetOrigin("stage")).toBe(loadTarget(join(targetsDir, "stage.json")).publicOrigin);
    expect(targetOrigin("prod")).toBe("https://robotmoney.network");
    expect(targetOrigin("../stage")).toBeUndefined();
  });

  test("red: a capture checkout that is the stage target's checkout or the target's own refuses, with the rule", () => {
    // prod: the stage target's checkout on the stage host (the 2026-10-08 P04-capture-checkout failure).
    const p = prodRaw();
    (p.capture as Record<string, unknown>).checkout = STAGE_TARGET.checkout;
    const rp = validateTarget("prod", p);
    expect("errors" in rp && rp.errors).toEqual([
      "prod.capture.checkout /root/rm-stage-target is the stage target's checkout, which stage-target down removes: " +
        `the capture checkout is a dedicated folder the release runner owns (convention: ${STAGE_TARGET.host}:/root/rm-capture), never a release checkout`,
    ]);
    // stage: the old stage.json named both rules at once.
    const s = JSON.parse(readFileSync(join(targetsDir, "stage.json"), "utf8")) as Record<string, unknown>;
    s.checkout = STAGE_TARGET.checkout;
    (s.capture as Record<string, unknown>).checkout = s.checkout;
    const rs = validateTarget("stage", s);
    const errs = "errors" in rs ? rs.errors : [];
    expect(errs).toHaveLength(2);
    expect(errs[1]).toContain(`stage.capture.checkout /root/rm-stage-target is this target's own checkout on ${STAGE_TARGET.host}`);
    // its own checkout on the same host, away from the stage target's path.
    const own = prodRaw();
    own.host = STAGE_TARGET.host;
    (own.capture as Record<string, unknown>).checkout = own.checkout;
    const ro = validateTarget("prod", own);
    expect("errors" in ro && ro.errors.join()).toContain(`is this target's own checkout on ${STAGE_TARGET.host}`);
    // green controls: the same path on another host is not the target's own; the convention passes.
    const other = prodRaw();
    (other.capture as Record<string, unknown>).checkout = other.checkout;
    expect("target" in validateTarget("prod", other)).toBe(true);
    expect("target" in validateTarget("prod", prodRaw())).toBe(true);
  });

  test("red: a target aimed at the other host refuses, and so does a stage home that is the capture home (both hosts run as root)", () => {
    const errorsOf = (name: string, raw: Record<string, unknown>) => { const r = validateTarget(name, raw); return "errors" in r ? r.errors : []; };
    expect(errorsOf("stage", { ...stageRaw(), host: "rm-frontend-prod-1" })).toEqual(["stage.host rm-frontend-prod-1 is production's host: a stage target never runs there"]);
    expect(errorsOf("prod", { ...prodRaw(), host: STAGE_TARGET.host })).toEqual([`prod.host ${STAGE_TARGET.host} is the stage host: a production target never runs there`]);
    expect(errorsOf("stage", { ...stageRaw(), home: "/root" })).toEqual([
      `stage.home /root is also the capture home on ${STAGE_TARGET.host}, whose ~/.env names production's replica: a stage target needs its own home`,
    ]);
    // green control: production's home is /root and its capture home is /root on the other host.
    const prod = loadTarget(join(targetsDir, "prod.json"));
    expect([prod.home, prod.capture.home]).toEqual(["/root", "/root"]);
    expect(prod.host).not.toBe(prod.capture.host);
  });

  test("red: an unknown key refuses, top level and nested", () => {
    const top = { ...prodRaw(), drainFirst: true };
    expect(validateTarget("prod", top)).toEqual({ errors: ['prod: unknown key "drainFirst"'] });
    const nested = prodRaw();
    (nested.capture as Record<string, unknown>).tmux = "driver";
    const r = validateTarget("prod", nested);
    expect("errors" in r && r.errors.join()).toContain('prod.capture: unknown key "tmux"');
  });

  test("a target holds no past-upgrade fact: no legacy block, no previous commit, no tmux session, no v0.5.4 (issue 1272)", () => {
    for (const name of ["prod", "stage"]) {
      const text = readFileSync(join(targetsDir, `${name}.json`), "utf8");
      const raw = JSON.parse(text) as Record<string, unknown>;
      expect(raw).not.toHaveProperty("legacy");
      expect(raw).not.toHaveProperty("commit");
      expect(raw).not.toHaveProperty("tag");
      expect(text).not.toMatch(/[0-9a-f]{40}/);
      expect(text).not.toContain("v0.5.4");
      expect(text).not.toMatch(/tmux|driver|smoke-archive/);
      expect("target" in validateTarget(name, raw)).toBe(true);
      expect(Object.keys(loadTarget(join(targetsDir, `${name}.json`)))).not.toContain("legacy");
    }
    // red controls: each past-fact key refuses by name, at the top level.
    for (const key of ["legacy", "commit", "tmuxSession"]) {
      const r = validateTarget("prod", { ...prodRaw(), [key]: key === "legacy" ? { checkout: "/root/rm-060" } : key === "commit" ? SHA : "driver" });
      expect("errors" in r && r.errors.join("\n"), key).toContain(`prod: "${key}" is not a target key`);
    }
    expect(Object.keys(PAST_FACT_KEYS).sort()).toEqual(["commit", "legacy", "tag", "tmuxSession"]);
  });

  test("red: a commit or tag pin, a prod target on another instance, a secret boot setting", () => {
    const bad = (patch: Record<string, unknown>) => validateTarget("prod", { ...prodRaw(), ...patch });
    expect(bad({ commit: SHA })).toEqual({ errors: ['prod: "commit" is not a target key; the release commit comes from the go file\'s commit: line'] });
    expect("errors" in bad({ tag: "v0.6.0" })).toBe(true);
    expect("errors" in bad({ instance: "stage_target" })).toBe(true);
    expect("errors" in bad({ bootEnv: { BASE_RPC_URL: "https://x" } })).toBe(true);
    expect("errors" in bad({ confirmTarget: "not a target" })).toBe(true);
    expect("errors" in bad({ checkout: "relative/path" })).toBe(true);
    // green control: a filled confirmTarget and a plain boot setting pass.
    expect("target" in bad({ confirmTarget: "db.example.com:25060/defaultdb", bootEnv: { WEBAUTHN_RP_ID: "robotmoney.network" } })).toBe(true);
  });
});

describe("one step list for every target (D61 rule 2)", () => {
  const prod = loadTarget(join(targetsDir, "prod.json"));
  const stage = loadTarget(join(targetsDir, "stage.json"));

  test("P01-checkout and P04-capture-checkout detach at the go's ref: the rc tag on prod, the commit on stage; one template, one hash (D64)", () => {
    for (const id of ["P01-checkout", "P04-capture-checkout"]) {
      const step = RELEASE_STEPS.find((s) => s.id === id)!;
      expect(step.cmds).toEqual([["git", "fetch", "--tags", "origin"], ["git", "-c", "advice.detachedHead=false", "checkout", "--detach", "{ref}"]]);
      expect(renderStep(step, prod, templateValues(prod, SHA, "20261008T000000Z", READY_PENDING, TAG)).remote).toContain(`checkout --detach ${TAG}`);
      expect(renderStep(step, stage, templateValues(stage, SHA, "20261008T000000Z", READY_PENDING, SHA)).remote).toContain(`checkout --detach ${SHA}`);
    }
    // The tag fetch precedes the detach, so the host holds the rc tag the boot reports as RM_BUILD_TAG.
    const r11 = renderStep(RELEASE_STEPS.find((s) => s.id === "P01-checkout")!, prod, templateValues(prod, SHA, "20261008T000000Z", READY_PENDING, TAG)).remote;
    expect(r11.indexOf("git fetch --tags origin")).toBeLessThan(r11.indexOf(`checkout --detach ${TAG}`));
    // red control: the ref defaults to the commit, and never to anything a target names.
    expect(templateValues(prod, SHA, "20261008T000000Z").ref).toBe(SHA);
    // C14-verify-version checks the ref: a production boot must serve the rc tag.
    expect(renderStep(RELEASE_STEPS.find((s) => s.id === "C14-verify-version")!, prod, templateValues(prod, SHA, "20261008T000000Z", READY_PENDING, TAG)).remote).toContain(`--commit ${SHA} --ref ${TAG}`);
  });

  test("P04-capture-checkout clones the capture checkout when it is missing, then fetches and detaches; the same command on both targets", () => {
    const r14 = RELEASE_STEPS.find((s) => s.id === "P04-capture-checkout")!;
    expect(r14.cloneFrom).toBe(RELEASE_REPO_URL);
    expect(RELEASE_STEPS.filter((s) => s.cloneFrom).map((s) => s.id)).toEqual(["Q06-checkout", "Q09-capture-checkout", "P01-checkout", "P04-capture-checkout"]);
    const env = `env -i HOME=/root PATH=${REMOTE_PATH} LANG=C.UTF-8`;
    const render = (t: typeof prod) => renderStep(r14, t, templateValues(t, SHA, "20261008T000000Z"));
    const rp = render(prod);
    expect(rp.host).toBe(STAGE_TARGET.host);
    expect(rp.remote).toBe([
      "mkdir -p /root/.local/state/robotmoney-release/prod/20261008T000000Z",
      "touch /root/.local/state/robotmoney-release/prod/20261008T000000Z/.step-P04-capture-checkout",
      `{ test -e /root/rm-capture/.git || ${env} git clone --quiet git@github.com:robotmoney/robotmoney-frontend.git /root/rm-capture; }`,
      "cd /root/rm-capture",
      `${env} git fetch --tags origin`,
      `${env} git -c advice.detachedHead=false checkout --detach ${SHA}`,
    ].join(" && "));
    // Stage renders the same command; only the run directory's target name differs.
    expect(render(stage).remote).toBe(rp.remote.replaceAll("/robotmoney-release/prod/", "/robotmoney-release/stage/"));
    // Idempotent: the clone runs only when .git is missing, the fetch and detach run every time.
    expect(rp.remote.indexOf("test -e")).toBeLessThan(rp.remote.indexOf("cd /root/rm-capture"));
  });

  test("P01-checkout clones the release checkout when it is missing, then fetches and detaches (the v0.6.1 preflight: cd /root/rm-061 failed, 2026-10-10)", () => {
    const r11 = RELEASE_STEPS.find((s) => s.id === "P01-checkout")!;
    expect(r11.cloneFrom).toBe(RELEASE_REPO_URL);
    const render = (t: typeof prod) => renderStep(r11, t, templateValues(t, SHA, "20261008T000000Z"));
    const rp = render(prod);
    expect(rp.host).toBe(prod.host);
    const envp = `env -i HOME=${prod.home} PATH=${REMOTE_PATH} LANG=C.UTF-8 RM_ENV=prod`;
    expect(rp.remote).toBe([
      `mkdir -p ${prod.home}/.local/state/robotmoney-release/prod/20261008T000000Z`,
      `touch ${prod.home}/.local/state/robotmoney-release/prod/20261008T000000Z/.step-P01-checkout`,
      `{ test -e ${prod.checkout}/.git || ${envp} git clone --quiet git@github.com:robotmoney/robotmoney-frontend.git ${prod.checkout}; }`,
      `cd ${prod.checkout}`,
      `${envp} git fetch --tags origin`,
      `${envp} git -c advice.detachedHead=false checkout --detach ${SHA}`,
    ].join(" && "));
    // A plain clone: never --reference another checkout.
    expect(rp.remote).not.toContain("--reference");
    // Stage renders the same shape on its own host and checkout.
    const rs = render(stage);
    expect(rs.host).toBe(stage.host);
    expect(rs.remote).toContain(`{ test -e ${stage.checkout}/.git || env -i HOME=${stage.home} PATH=${REMOTE_PATH} LANG=C.UTF-8 RM_ENV=stage git clone --quiet git@github.com:robotmoney/robotmoney-frontend.git ${stage.checkout}; } && cd ${stage.checkout} && `);
  });

  test("the clone source is part of the step-list hash", () => {
    const without = RELEASE_STEPS.map((s) => (s.id === "P04-capture-checkout" ? { ...s, cloneFrom: undefined } : s));
    expect(stepListHash(without)).not.toBe(stepListHash());
  });

  test("the hash is the same for stage and prod; the one-time v0.6.0 steps are gone (issue 1272)", () => {
    expect(stepListHash()).toMatch(/^[0-9a-f]{64}$/);
    expect(stepListHash([...RELEASE_STEPS])).toBe(stepListHash());
    const ids = stepIds();
    for (const gone of ["R6.2a", "R6.7c", "R6.7d", "S8.1", "R6.2b", "R5.rc"]) expect(ids).not.toContain(gone);
    // The one exception is a release that declares breaking: (issue 1484): its breakingOnly steps stop the stack inside the declared window, and no other release runs them.
    for (const s of RELEASE_STEPS.filter((x) => x.breakingOnly !== true)) {
      for (const c of s.cmds) expect(c.join(" "), s.id).not.toMatch(/credentials-init|rebind-members|\bretire\b|tmux|--legacy|--session(?!s)|--project\b/);
    }
    // red control: a stage journal at the previous list's hash no longer satisfies SP.8.
    const OLD_HASH = "7c8b4bd9a0a4c43ea92dbf4b7ef4b0c0d30c6a0a65ab6d1f40c8c7f5d0a1e9b2";
    expect(OLD_HASH).not.toBe(stepListHash());
    const journal: RunJournal = {
      version: 1, target: "stage", rmEnv: "stage", release: RELEASE, commit: SHA, tree: TREE, stepListHash: OLD_HASH, stepIds: ids, goSha256: "x", runTs: "20261008T000000Z",
      startedAt: "2026-10-08T00:00:00.000Z", updatedAt: "2026-10-08T00:00:00.000Z", status: "passed",
      steps: Object.fromEntries(ids.map((id) => [id, { id, status: "ok", exit: 0, expectExit: 0, startedAt: "2026-10-08T00:00:00.000Z", endedAt: "2026-10-08T00:00:01.000Z", receipts: [], attempt: 1 }])),
    };
    expect(checkStageJournal(journal, { stepListHash: stepListHash(), tree: TREE, stepIds: ids }).join()).toContain(`used step list ${OLD_HASH.slice(0, 12)}`);
    expect(checkStageJournal({ ...journal, stepListHash: stepListHash() }, { stepListHash: stepListHash(), tree: TREE, stepIds: ids })).toEqual([]);
  });

  test("no release script imports the supported-baseline constant (issue 1272)", () => {
    const dir = join(repoRoot, "scripts", "release");
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      expect(readFileSync(join(dir, f), "utf8"), f).not.toMatch(/from\s+["'][^"']*supported-releases(\.ts)?["']/);
    }
  });

  test("a one-time step a release's runbook adds is gated on a receipt's absence; the template holds none", () => {
    expect(RELEASE_STEPS.some((s) => s.gateAbsent !== undefined)).toBe(false);
    const prod = loadTarget(join(targetsDir, "prod.json"));
    const oneTime: RunbookStep = {
      id: "D6.2a", added: "v0.7.0", standing: [], description: "one-time credential file", host: "target", phase: "cutover", irreversible: false, expectExit: 0, receipts: [],
      gateAbsent: "{home}/.config/robotmoney/credential.json", cmds: [["bun", "scripts/release/credentials-init.ts", "--receipt-dir", "{home}/r"]],
    };
    // v0.7.0 carries the template's steps up to its own release (a later `since` binds later releases).
    const steps = RELEASE_STEPS.filter((s) => s.since === undefined || !releaseBefore("v0.7.0", s.since));
    const at = steps.findIndex((s) => s.id === "C07-env-rewrite") + 1;
    const runbook: ReleaseRunbook = { release: "v0.7.0", template: "kitchen-sink", recovery: "fix forward", scope: [], steps: [...steps.slice(0, at), oneTime, ...steps.slice(at)] };
    expect(checkAddOnly(loadTemplate(), runbook)).toEqual([]);
    expect(stepListHash(runbook.steps)).not.toBe(stepListHash());
    const r = renderStep(oneTime, prod, templateValues(prod, SHA, "20261008T000000Z"));
    expect(r.remote).toContain(`if test -e ${prod.home}/.config/robotmoney/credential.json; then echo`);
    expect(r.remote).toContain("credentials-init.ts");
  });

  test("the rendered commands differ only by the target's values", () => {
    // Drop every word that carries a target value (and every env assignment);
    // what is left is the commands' shape, which must be the same for both.
    const shape = (t: typeof prod, steps: readonly StepTemplate[] = RELEASE_STEPS) => {
      const values = templateValues(t, SHA, "20261008T000000Z");
      const own = [...Object.entries(values).filter(([k]) => k !== "target" && k !== "release").map(([, v]) => v), t.host, t.capture.host]
        .filter((v) => v.length >= 3);
      const carriesValue = (w: string) => /^[A-Z_]+=/.test(w) || /robotmoney-release\/|rm-backup-/.test(w) || w === t.name || own.some((v) => w.includes(v));
      return steps.map((s) => renderStep(s, t, values).remote.split(" && ").map((seg) => seg.split(" ").filter((w) => !carriesValue(w)).join(" ")));
    };
    expect(shape(prod)).toEqual(shape(stage));
    // red control: a list that adds one flag for one target is caught.
    const forked = RELEASE_STEPS.map((s) => (s.id === "C05-migrate" ? { ...s, cmds: [[...s.cmds[0]!, "--skip-identity"]] } : s));
    expect(shape(prod, forked)).not.toEqual(shape(stage));
  });

  test("red: changing the list changes the hash; an unknown placeholder throws", () => {
    const dropped = RELEASE_STEPS.filter((s) => s.id !== "P08-log-baseline");
    expect(stepListHash(dropped)).not.toBe(stepListHash());
    const reordered = [RELEASE_STEPS[1]!, RELEASE_STEPS[0]!, ...RELEASE_STEPS.slice(2)];
    expect(stepListHash(reordered)).not.toBe(stepListHash());
    expect(() => fill("bun x --db {databse}", templateValues(prod, SHA, "20261008T000000Z"))).toThrow("{databse}");
  });

  test("every remote command starts under env -i with HOME, the fixed PATH and LANG; no step carries a secret or -v", () => {
    const values = templateValues(prod, SHA, "20261008T000000Z");
    for (const s of RELEASE_STEPS) {
      const r = renderStep(s, prod, values);
      expect(r.remote).toContain("cd ");
      expect(r.remote).not.toMatch(/(^|\s)-v(\s|$)|--volumes|rm_owner=|doadmin=|PGPASSWORD|DATABASE_/);
      if (s.host === "control") continue;
      const commands = r.remote.split(" && ").filter((c) => c.startsWith("env "));
      expect(commands.length).toBe(s.cmds.length);
      for (const c of commands) {
        expect(c.startsWith(`env -i HOME=${s.host === "capture" ? prod.capture.home : prod.home} PATH=${REMOTE_PATH} LANG=C.UTF-8 `)).toBe(true);
      }
    }
  });

  test("a rendered command never inherits DATABASE_*: run it under a polluted environment", () => {
    const step: StepTemplate = { id: "X", standing: [], description: "x", host: "target", phase: "cutover", cmds: [["sh", "-c", "env"]], expectExit: 0, receipts: [], irreversible: false };
    const scratch = mkdtempSync(join(tmpdir(), "release-env-"));
    const t = { ...prod, home: scratch, checkout: scratch };
    const r = renderStep(step, t, templateValues(t, SHA, "20261008T000000Z"));
    const polluted = { ...process.env, DATABASE_URL: "postgres://doadmin:x@h/d", DATABASE_PASSWORD: "x" };
    const out = spawnSync("sh", ["-c", r.remote], { env: polluted, encoding: "utf8" });
    expect(out.status).toBe(0);
    expect(out.stdout).not.toContain("DATABASE_");
    expect(out.stdout).toContain(`HOME=${scratch}`);
    expect(out.stdout).toContain("RM_ENV=prod");
    // red control: the same command without env -i inherits it.
    const leaky = spawnSync("sh", ["-c", r.remote.replace(/env -i /g, "env ")], { env: polluted, encoding: "utf8" });
    expect(leaky.stdout).toContain("DATABASE_URL=");
  });

  test("the prod-only tag is data: the hash is shared, and dropping onlyFor changes it; the rc is no step (D64)", () => {
    // Every Q step runs on stage only, every P and C step on production only; the version tag is the one production step stage has no twin for.
    expect(RELEASE_STEPS.filter((s) => s.onlyFor === "stage").every((s) => /^Q\d\d[a-z]?-/.test(s.id))).toBe(true);
    expect(RELEASE_STEPS.filter((s) => s.onlyFor === "prod").every((s) => /^[PC]\d\d[a-z]?-/.test(s.id))).toBe(true);
    expect(RELEASE_STEPS.every((s) => s.onlyFor !== undefined)).toBe(true);
    const tags = RELEASE_STEPS.filter((s) => s.id.endsWith("-version-tag")).map((s) => s.id);
    expect(tags).toEqual(["C06-version-tag"]);
    expect(RELEASE_STEPS.filter((s) => s.host === "control").map((s) => s.id)).toEqual(["Q01-lockfile", "Q02-dump", "Q03-stage-up", "Q04-role-passwords", "Q05-scope", "Q13a-site-bundle", "Q17-probe-start", "Q24-site", "Q24b-site-bundle-deploy", "Q24c-site-check", "Q25-probe-grade", "Q35-archive-routes", "Q36-sdk-quickstart", "Q37-sdk-tests", "P08a-site-bundle", "C04-probe-start", "C06-version-tag", "C06a-web-tag", "C12-site", "C12b-site-bundle-deploy", "C12c-site-check", "C12d-web-release", "C13-probe-grade", "C23-archive-routes", "C24-sdk-quickstart", "C25-sdk-tests"]);
    expect(RELEASE_STEPS.some((s) => s.id === "R5.rc" || s.cmds.some((c) => c.includes("rc")))).toBe(false);
    const unmarked = RELEASE_STEPS.map((s) => (s.id === "C06-version-tag" ? { ...s, onlyFor: undefined } : s));
    expect(stepListHash(unmarked)).not.toBe(stepListHash());
    const ids = stepIds();
    // The preflight ends where the cutover's backup starts; the probe starts once the restore is proven.
    // P09-coingecko-credit (issue 1664) is the last preflight step.
    expect(ids.indexOf("P09-coingecko-credit")).toBe(ids.indexOf("C01-backup") - 1);
    // P08a-site-bundle (web: release, since v0.12.0) sits between the log baseline and the credit check.
    expect(ids.indexOf("P08-log-baseline")).toBe(ids.indexOf("P08a-site-bundle") - 1);
    expect(ids.indexOf("P08a-site-bundle")).toBe(ids.indexOf("P09-coingecko-credit") - 1);
    expect(ids.indexOf("C03-restore-proof")).toBe(ids.indexOf("C04-probe-start") - 1);
    expect(ids.indexOf("C03-restore-proof")).toBe(ids.indexOf("C02-backup-sums") + 1);
    expect(ids.slice(-7)).toEqual(["C20-soak-gate", "C21-soak-checks", "C22-collect-logs", "C23-archive-routes", "C24-sdk-quickstart", "C25-sdk-tests", "C25a-db-stats"]);
    expect(RELEASE_STEPS.filter((s) => s.notBefore).map((s) => [s.id, s.notBefore!.afterStep, s.notBefore!.hours])).toEqual([["Q32-soak-gate", "Q23-ready", "watchHours"], ["Q33-soak-checks", "Q23-ready", "watchHours"], ["Q34-collect-logs", "Q23-ready", "watchHours"], ["C20-soak-gate", "C11-ready", "watchHours"], ["C21-soak-checks", "C11-ready", "watchHours"], ["C22-collect-logs", "C11-ready", "watchHours"]]);
    // red control: C20-soak-gate never hard-codes deferral; the target's watchSessions decides, since READY.
    const w1 = RELEASE_STEPS.find((s) => s.id === "C20-soak-gate")!.cmds[0]!;
    expect(w1).not.toContain("--defer-sessions");
    expect(w1.join(" ")).toContain("--sessions {watchSessions}");
    expect(w1).toContain("{readyIso}");
  });
});

describe("P08-log-baseline grades the running stack from the release checkout; every target step runs there", () => {
  test("P08-log-baseline runs prod:gate --mode baseline for the instance from the release checkout, under RM_ENV, on both targets", () => {
    for (const t of [loadTarget(join(targetsDir, "prod.json")), loadTarget(join(targetsDir, "stage.json"))]) {
      const r = renderStep(RELEASE_STEPS.find((s) => s.id === "P08-log-baseline")!, t, templateValues(t, SHA, "20261008T000000Z"));
      expect(r.remote).toContain(`cd ${t.checkout} && env -i HOME=${t.home} PATH=${REMOTE_PATH} LANG=C.UTF-8 RM_ENV=${t.rmEnv} bun run prod:gate --mode baseline --instance ${t.instance}`);
    }
  });
  test("every target step runs from the release checkout; no step names another checkout", () => {
    const t = loadTarget(join(targetsDir, "prod.json"));
    const values = templateValues(t, SHA, "20261008T000000Z");
    for (const s of RELEASE_STEPS.filter((x) => x.host === "target")) {
      expect(renderStep(s, t, values).remote).toContain(`cd ${t.checkout} && `);
    }
  });
});

// The ledger is reconciled with backend/migrations and the bytes at the tag the
// running stack reports (D67; issues 1272, 1273): a 116-row ledger passes, an
// unknown name refuses by name, an edited applied file refuses with both
// hashes, a count never decides, and neither does the number order. P02-host-identity and
// P07-state-baseline share one helper; precondition.ts stays pure over its receipt.
describe("the ledger reconciliation (P02-host-identity, P07-state-baseline): 116 rows pass, an unknown name refuses, the bytes are pinned, no number order", () => {
  const repo = repoMigrations();
  /** A 116-row ledger: the first 116 repository files, as production held after v0.6.0. */
  const ledger116 = repo.slice(0, 116);
  const UNKNOWN = "0999_never_shipped.sql";
  /** The checkout's own tree, tagged, so check 3 has a pin to resolve. */
  const work = mkdtempSync(join(tmpdir(), "rm-release-ledger-"));
  const migrationsDir = join(work, "backend", "migrations");
  spawnSync("mkdir", ["-p", migrationsDir]);
  spawnSync("cp", ["-r", `${join(repoRoot, "backend", "migrations")}/.`, migrationsDir]);
  const vcs = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd: work, encoding: "utf8" });
  vcs("init", "-q", "-b", "main");
  vcs("add", ".");
  vcs("commit", "-q", "-m", "release");
  vcs("tag", "v0.6.0");
  const TAG_COMMIT = vcs("rev-parse", "v0.6.0^{commit}").stdout.trim();
  const at = (ledger: readonly string[], pinRef?: string) => reconcileLedger(ledger, { migrationsDir, ...(pinRef ? { pinRef } : {}) });

  test("the repository holds at least 116 migrations, so the fixture is a real prefix", () => {
    expect(repo.length).toBeGreaterThanOrEqual(116);
    expect(ledger116).toHaveLength(116);
    expect(ledger116).toContain(IDENTITY_MIGRATION);
  });

  test("a 116-row ledger passes P07-state-baseline against the tag, and P02-host-identity checks only the identity; the pending set is the rest of the repository", () => {
    const receipt = at(ledger116, "v0.6.0");
    expect(receipt.verdict).toBe("ok");
    expect(receipt.pinCommit).toBe(TAG_COMMIT);
    expect(receipt.perFile).toHaveLength(116);
    expect(receipt.pending).toEqual(repo.slice(116));
    expect(ledgerProblems(receipt)).toEqual([]);
    expect(preconditionProblems({ rmEnv: "prod", ledger: ledger116, identity: "production" })).toEqual([]);
    expect(preconditionProblems({ rmEnv: "stage", ledger: ledger116, identity: "rehearsal" })).toEqual([]);
    expect(baselineProblems(receipt, [])).toEqual([]);
    // The whole repository recorded: nothing pending. A shorter ledger passes too: the count never decides.
    expect(at(repo, "v0.6.0").pending).toEqual([]);
    expect(at(repo.slice(0, 76), "v0.6.0").verdict).toBe("ok");
  });

  test("red: one filename backend/migrations lacks refuses, naming it (P07-state-baseline, the one ledger check)", () => {
    const withUnknown = [...ledger116, UNKNOWN];
    const receipt = at(withUnknown, "v0.6.0");
    expect(receipt.verdict).toBe("ledger-not-subset");
    expect(ledgerProblems(receipt).join()).toContain(UNKNOWN);
    expect(baselineProblems(receipt, []).join()).toContain(UNKNOWN);
    expect(ledgerNotInRepo(withUnknown, repo)).toEqual([UNKNOWN]);
    // green control: an empty ledger reconciles; the identity rules still apply.
    expect(at([], "v0.6.0").verdict).toBe("ok");
  });

  test("no number order (D67): a ledger that skips a file below its newest row passes, and so does production's out-of-order set", () => {
    // The 1272 gap rule refused this; the issue 1273 rule reads no number.
    const gapped = ledger116.filter((n) => n !== ledger116[3]);
    const receipt = at(gapped, "v0.6.0");
    expect(receipt.verdict).toBe("ok");
    expect(receipt.pending).toContain(ledger116[3]!);
    // 0032 after 0033, 0061 after 0062, 0056 to 0062 after 0081: the names alone are read.
    const shuffled = [...ledger116].reverse();
    expect(at(shuffled, "v0.6.0").verdict).toBe("ok");
  });

  test("red: an applied file edited after the tag refuses with both hashes; a pending file edited does not", () => {
    const applied = ledger116[0]!;
    writeFileSync(join(migrationsDir, applied), `${readFileSync(join(migrationsDir, applied), "utf8")}\n-- edited after it ran\n`);
    try {
      const receipt = at(ledger116, "v0.6.0");
      expect(receipt.verdict).toBe("bytes-differ");
      const file = receipt.perFile.find((f) => f.name === applied)!;
      expect(file.verdict).toBe("bytes-differ");
      expect(file.pinSha256).not.toBeNull();
      expect(file.pinSha256).not.toBe(file.sha256);
      expect(ledgerProblems(receipt).join()).toContain(applied);
      // The same edit on a file the ledger does not record is not an applied-bytes difference.
      expect(at(ledger116.filter((n) => n !== applied), "v0.6.0").verdict).toBe("ok");
    } finally {
      vcs("checkout", "--", join("backend", "migrations", applied));
    }
  });

  test("red: an unresolvable pin ref refuses with pin-ref-unresolved and no fallback; no pin ref skips check 3 and says so", () => {
    const unresolved = at(ledger116, "v9.9.9");
    expect(unresolved.verdict).toBe("pin-ref-unresolved");
    expect({ pinCommit: unresolved.pinCommit, perFile: unresolved.perFile }).toEqual({ pinCommit: null, perFile: [] });
    const unpinned = at(ledger116);
    expect({ verdict: unpinned.verdict, pinRef: unpinned.pinRef, perFile: unpinned.perFile }).toEqual({ verdict: "ok", pinRef: null, perFile: [] });
  });

  test("the pin ref is the running stack's tag, else its commit; a stack reporting no version gives none", () => {
    const sha = "a".repeat(40);
    expect(runningPinRef({ commit: sha, tag: "v0.6.0" })).toBe("v0.6.0");
    expect(runningPinRef({ commit: sha, tag: null })).toBe(sha);
    const parsed = parseRunningVersion(JSON.stringify({ commit: sha, tag: "v0.6.0" }));
    expect("error" in parsed ? parsed : runningPinRef(parsed)).toBe("v0.6.0");
    expect(parseRunningVersion(null)).toHaveProperty("error");
    expect(parseRunningVersion(JSON.stringify({ commit: `${sha}+dirty` }))).toHaveProperty("error");
    // P07-state-baseline hands the running stack's origin to its script; P02-host-identity no longer reads the ledger, so it takes none.
    const baseline = RELEASE_STEPS.find((s) => s.id === "P07-state-baseline")!.cmds[0]!;
    expect(baseline[baseline.indexOf("--origin") + 1]).toBe("{publicOrigin}");
    expect(RELEASE_STEPS.find((s) => s.id === "P02-host-identity")!.cmds[0]).not.toContain("--origin");
  });

  test("red: the wrong identity, 0081 without a row, no RM_ENV", () => {
    const receipt = at(ledger116, "v0.6.0");
    expect(preconditionProblems({ rmEnv: "prod", ledger: ledger116, identity: "rehearsal" }).join()).toContain("rehearsal");
    expect(preconditionProblems({ rmEnv: "stage", ledger: ledger116, identity: "production" }).join()).toContain("production");
    expect(preconditionProblems({ rmEnv: "prod", ledger: ledger116, identity: null }).join()).toContain(`${IDENTITY_MIGRATION} but deployment_identity has no row`);
    expect(preconditionProblems({ rmEnv: undefined, ledger: ledger116, identity: null }).length).toBe(1);
    // A pre-identity ledger with no row passes: the first migrate writes the row.
    const before81 = repo.filter((n) => n < IDENTITY_MIGRATION);
    expect(preconditionProblems({ rmEnv: "prod", ledger: before81, identity: null })).toEqual([]);
  });
});

describe("the go file (D61 rule 1, D70): the ref, the operator, the date", () => {
  const expected = { release: "v0.6.0", target: "stage", rmEnv: "stage" as const };
  const good = `# owner go\ncommit: ${SHA}\noperator: lucas\ndate: 2026-10-14\n`;
  const prodExpected = { release: "v0.6.0", target: "prod", rmEnv: "prod" as const };
  const prodGood = good.replace(`commit: ${SHA}`, "tag: v0.6.0-rc.3");

  test("a stage go passes with its hash; the release and target come from the run, never the file", () => {
    const r = validateGo(good, expected);
    expect("go" in r && r.go.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect("go" in r && r.go.commit).toBe(SHA);
    expect("go" in r && r.go.tag).toBeUndefined();
    expect("go" in r && [r.go.release, r.go.target, r.go.operator, r.go.date]).toEqual(["v0.6.0", "stage", "lucas", "2026-10-14"]);
    const other = validateGo(good.replace(SHA, OTHER_SHA), expected);
    expect("go" in other && other.go.commit).toBe(OTHER_SHA);
  });

  test("a production go names the rc tag of its release, never a commit", () => {
    const r = validateGo(prodGood, prodExpected);
    expect("go" in r && r.go.tag).toBe("v0.6.0-rc.3");
    expect("go" in r && r.go.commit).toBeUndefined();
    const bare = validateGo(good, prodExpected);
    expect("errors" in bare && bare.errors.join()).toContain("a bare commit does not authorize a production run");
    expect((validateGo(`${prodGood}commit: ${SHA}\n`, prodExpected) as { errors: string[] }).errors.join()).toContain("both commit and tag");
    expect("errors" in validateGo(prodGood.replace(/tag: .*\n/, ""), prodExpected)).toBe(true);
    expect("errors" in validateGo(prodGood.replace("v0.6.0-rc.3", "v0.6.1-rc.0"), prodExpected)).toBe(true);
    expect("errors" in validateGo(prodGood.replace("v0.6.0-rc.3", "v0.6.0"), prodExpected)).toBe(true);
    expect("errors" in validateGo(prodGood.replace("v0.6.0-rc.3", "releases-0.6.x"), prodExpected)).toBe(true);
    const stageTag = validateGo(prodGood, expected);
    expect("errors" in stageTag && stageTag.errors.join()).toContain("never names a tag");
  });

  test("where a run's commit lives (D70): stage on a QA branch of the line, prod on the release branch", () => {
    expect(releaseBranch("v0.6.1")).toBe("releases-0.6.x");
    expect(releaseBranch("v1.12.0")).toBe("releases-1.12.x");
    expect(qaBranchPrefix("v0.6.2")).toBe("qa/0.6.x-");
    expect(() => releaseBranch("main")).toThrow();
    expect(originProblems("v0.6.1", SHA, "  origin/main\n  origin/releases-0.6.x\n")).toEqual([]);
    expect(originProblems("v0.6.1", SHA, "  origin/main\n").join()).toContain("not on origin/releases-0.6.x");
    expect(originProblems("v0.6.1", SHA, "  origin/qa/0.6.x-2026-10-10\n").join()).toContain("not on origin/releases-0.6.x");
    expect(originProblems("v0.6.1", SHA, "").join()).toContain("no branch of origin");
    expect(originProblems("v0.6.1", SHA, "  origin/qa/0.6.x-2026-10-10\n", "stage")).toEqual([]);
    expect(originProblems("v0.6.1", SHA, "  origin/qa/0.6.x-2026-10-10-2\n", "stage")).toEqual([]);
    // red controls: stage refuses the release branch alone, a PR head, and another line's QA branch.
    expect(originProblems("v0.6.1", SHA, "  origin/releases-0.6.x\n", "stage").join()).toContain("not on a QA branch");
    expect(originProblems("v0.6.1", SHA, "  origin/fix/x\n", "stage")).toHaveLength(1);
    expect(originProblems("v0.6.1", SHA, "  origin/qa/0.7.x-2026-10-10\n", "stage")).toHaveLength(1);
    expect(originProblems("v0.7.0", SHA, "  origin/releases-0.6.x\n")).toHaveLength(1);
  });

  test("red: retired keys, an unknown or missing key, a short sha, a bad date", () => {
    expect(validateGo(good.replace(/commit: .*\n/, ""), expected)).toEqual({ errors: ["the go names no commit; a stage go names a commit on a QA branch qa/0.6.x-<date> (D70)"] });
    for (const [key, where] of [["release: v0.6.0", "target file"], ["target: stage", "--target"], ["recovery: /root/m.md", "runbook YAML"]] as const) {
      const r = validateGo(`${good}${key}\n`, expected);
      expect("errors" in r && r.errors.join(), key).toContain(where);
    }
    expect("errors" in validateGo(`${good}skip: P08-log-baseline\n`, expected)).toBe(true);
    expect("errors" in validateGo(good.replace(SHA, "a502de30"), expected)).toBe(true);
    expect(validateGo(good.replace(/operator: .*\n/, ""), expected)).toEqual({ errors: ["the go names no operator"] });
    expect(validateGo(good.replace(/date: .*\n/, ""), expected)).toEqual({ errors: ["the go names no date"] });
    expect("errors" in validateGo(good.replace("2026-10-14", "14 Oct"), expected)).toBe(true);
  });
});

function journal(patch: Partial<RunJournal> = {}): RunJournal {
  const ids = stepIds();
  return {
    version: 1, target: "stage", rmEnv: "stage", release: "v0.6.0", commit: SHA, tree: TREE, stepListHash: stepListHash(), stepIds: ids,
    goSha256: "g", runTs: "20261008T000000Z", startedAt: "", updatedAt: "", status: "passed",
    steps: Object.fromEntries(ids.map((id) => [id, { id, status: "ok", exit: 0, expectExit: 0, startedAt: "", receipts: [], attempt: 1 }])),
    ...patch,
  } as RunJournal;
}

describe("SP.8: prod runs only what stage passed", () => {
  const expected = { stepListHash: stepListHash(), tree: TREE, stepIds: stepIds() };

  test("a passed stage journal on the same tree and hash lets prod start, whatever commit stage ran (D70)", () => {
    expect(checkStageJournal(journal(), expected)).toEqual([]);
    // Stage ran the QA commit; production runs the squash commit with the same tree.
    expect(checkStageJournal(journal({ commit: OTHER_SHA }), expected)).toEqual([]);
  });

  test("red: missing, another hash, another tree, no tree, a failed step, a prod journal", () => {
    expect(checkStageJournal(undefined, expected).join()).toContain("no stage run journal");
    expect(checkStageJournal(journal({ stepListHash: "f".repeat(64) }), expected).join()).toContain("step list");
    expect(checkStageJournal(journal({ tree: OTHER_TREE }), expected).join()).toContain("tree");
    expect(checkStageJournal(journal({ tree: undefined }), expected).join()).toContain("records no tree");
    const failed = journal();
    failed.steps["C05-migrate"]!.status = "failed";
    expect(checkStageJournal(failed, expected).join()).toContain("did not pass");
    const missingStep = journal();
    delete missingStep.steps["C19-host-guards"];
    expect(checkStageJournal(missingStep, expected).join()).toContain("C19-host-guards");
    expect(checkStageJournal(journal({ rmEnv: "prod" }), expected).join()).toContain("not a stage run");
  });
});

describe("step selection and resume rules", () => {
  const ids = ["A", "B", "C"];
  test("--from and --only select; unknown ids refuse", () => {
    expect(selectSteps(ids, {})).toEqual(ids);
    expect(selectSteps(ids, { from: "B" })).toEqual(["B", "C"]);
    expect(selectSteps(ids, { only: "C" })).toEqual(["C"]);
    expect(() => selectSteps(ids, { from: "Z" })).toThrow();
  });
  test("red: a resume that skips a step that is not ok refuses", () => {
    const j = journal();
    j.steps["P07-state-baseline"]!.status = "failed";
    const exp = { target: "stage", commit: SHA, stepListHash: stepListHash(), goSha256: "g", stepIds: stepIds() };
    expect(checkResume(j, exp, { from: "P07-state-baseline" })).toEqual([]);
    expect(checkResume(j, exp, { from: "P08-log-baseline" }).join()).toContain("P07-state-baseline");
    expect(checkResume(j, { ...exp, goSha256: "other" }, { from: "P07-state-baseline" }).join()).toContain("go");
    expect(runStatus(j, stepIds())).toBe("failed");
  });
  test("--from needs --run", () => {
    expect(parseArgs(["--target", "stage", "--from", "C05-migrate"])).toHaveProperty("error");
    expect(parseArgs(["--target", "stage", "--from", "C05-migrate", "--run", "20261008T000000Z"])).not.toHaveProperty("error");
  });
});

// ── the runner, end to end, against an injected exec ──────────────────────────
const TINY: StepTemplate[] = [
  { id: "T1", standing: [], description: "one", host: "target", phase: "preflight", cmds: [["echo", "{instance}"]], expectExit: 0, receipts: [], irreversible: false },
  { id: "T2", standing: [], description: "two", host: "target", phase: "cutover", cmds: [["echo", "two"]], expectExit: 0,
    receipts: [{ dir: "{home}/r", pattern: "receipt.json", required: true }], irreversible: true },
  { id: "T3", standing: [], description: "three", host: "capture", phase: "cutover", cmds: [["echo", "three"]], expectExit: 0, receipts: [], irreversible: false },
];

function fixture(rmEnv: "stage" | "prod" = "stage", overrides: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "release-run-"));
  const raw = rmEnv === "prod" ? prodRaw() : JSON.parse(readFileSync(join(targetsDir, "stage.json"), "utf8"));
  raw.confirmTarget = "db.example.com:25060/rm";
  Object.assign(raw, overrides);
  const name = rmEnv === "prod" ? "prod" : "stage";
  const targetFile = join(dir, `${name}.json`);
  writeFileSync(targetFile, JSON.stringify(raw));
  const goFile = join(dir, "go.txt");
  writeFileSync(goFile, `${rmEnv === "prod" ? `tag: ${TAG}` : `commit: ${SHA}`}\noperator: lucas\ndate: 2026-10-14\n`);
  return { dir, targetFile, goFile, journalRoot: join(dir, "journal") };
}

/** What the control machine and the live-checkout probe answer in a preflight, by command fragment. */
const GREEN_CI = REQUIRED_CI.map((n) => `${n}\tcompleted\tsuccess`).join("\n");
const PREFLIGHT_ANSWERS: Record<string, { code: number; stdout: string }> = {
  "git rev-parse HEAD": { code: 0, stdout: `${SHA}\n` },
  "git status --porcelain": { code: 0, stdout: "" },
  "git branch -r --contains": { code: 0, stdout: `  origin/${releaseBranch(RELEASE)}\n  origin/${qaBranchPrefix(RELEASE)}2026-10-14\n` },
  // The commit's tree (D70: SP.8 compares trees).
  "^{tree}": { code: 0, stdout: `${TREE}\n` },
  // The control machine resolves the production go's rc tag (D64).
  [`git rev-parse --verify --quiet '${TAG}^{commit}'`]: { code: 0, stdout: `${SHA}\n` },
  "gh api": { code: 0, stdout: `${GREEN_CI}\n` },
  "docker ps -q": { code: 0, stdout: "0\n" },
  // Stage's P.lockfile: a fresh resolve gives the committed lockfiles.
  "lockfile.ts check": { code: 0, stdout: "fresh\n" },
  // A new stage run's tracking issue (issue 1555): exactly one open issue carries release:<release>.
  "gh issue list --label": { code: 0, stdout: '[{"number":4242}]\n' },
  // A stage run that passes tears stage down on the control machine (issue 1684).
  "stage-target.ts down": { code: 0, stdout: "" },
};

function fakeDeps(opts: { fail?: Set<string>; out?: string; receipt?: string; answers?: Record<string, { code: number; stdout: string }>; recovery?: string | null } = {}) {
  const ran: string[] = [];
  const logs: string[] = [];
  const notified: StopEvent[] = [];
  const deps: RunnerDeps = {
    async exec(_host, remote, onStdout) {
      const id = (/\.step-([A-Za-z0-9.-]+)/.exec(remote) ?? /echo ([A-Za-z0-9.-]+)$/.exec(remote))![1]!;
      ran.push(id);
      if (opts.out) {
        onStdout(opts.out.slice(0, 7));
        onStdout(opts.out.slice(7));
      }
      return opts.fail?.has(id) ? 1 : 0;
    },
    async collect(_host, remote) {
      if (remote.startsWith("find ")) return { code: 0, stdout: opts.receipt === undefined ? "" : "/remote/r/receipt.json\n" };
      if (remote.startsWith("cat ")) return { code: 0, stdout: opts.receipt ?? "" };
      const answers = { ...PREFLIGHT_ANSWERS, ...opts.answers };
      // A test's own answers win over the defaults, so a specific fragment can override a general one.
      const hit = Object.keys(opts.answers ?? {}).find((k) => remote.includes(k)) ?? Object.keys(PREFLIGHT_ANSWERS).find((k) => remote.includes(k));
      if (hit !== undefined) return answers[hit]!;
      return { code: 1, stdout: "" };
    },
    readText: (p) => {
      // The release's runbook YAML (SC.1): the fixture's recovery decision, or none.
      if (p.endsWith(`/runbooks/releases/${RELEASE}.yaml`)) return opts.recovery === null ? `release: ${RELEASE}\n` : `release: ${RELEASE}\nrecovery: ${opts.recovery ?? "fix forward"}\n`;
      try { return readFileSync(p, "utf8"); } catch { return undefined; }
    },
    now: () => new Date("2026-10-08T12:00:00Z"),
    log: (l) => logs.push(l),
    error: (l) => logs.push(l),
    home: "/nonexistent",
    async notify(e) { notified.push(e); return { notified: true, issue: 4242 }; },
  };
  return { deps, ran, logs, notified };
}

/**
 * A green production preflight of `steps` in f's journal root, as production's cutover requires
 * (D70 as amended 2026-10-15). Returns its journal directory, for --after-preflight.
 */
async function greenPreflight(f: ReturnType<typeof fixture>, steps: readonly StepTemplate[], stageJournal: string, at = "2026-10-08T12:00:00Z"): Promise<string> {
  const d = fakeDeps({ receipt: "{}" });
  d.deps.now = () => new Date(at);
  const code = await runRelease(["--target", f.targetFile, "--preflight", "--go", f.goFile, "--journal-root", f.journalRoot, "--stage-journal", stageJournal], d.deps, [...steps]);
  if (code !== 0) throw new Error(`preflight not green:\n${d.logs.join("\n")}`);
  return join(f.journalRoot, "prod", `preflight-${runStamp(new Date(at))}`);
}

/** A passed stage QA run of `steps` at SHA; returns its journal directory. */
async function passedStage(steps: readonly StepTemplate[], journalRoot?: string): Promise<string> {
  const s = fixture("stage");
  const root = journalRoot ?? s.journalRoot;
  const st = fakeDeps({ receipt: "{}" });
  const code = await runRelease(["--target", s.targetFile, "--go", s.goFile, "--journal-root", root], st.deps, [...steps]);
  if (code !== 0) throw new Error(`stage run did not pass:\n${st.logs.join("\n")}`);
  return join(root, "stage", "20261008T120000Z");
}

describe("runRelease", () => {
  test("refuses without a go file, and with a production go on stage; --preflight needs none", async () => {
    const f = fixture();
    const a = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--journal-root", f.journalRoot], a.deps, TINY)).toBe(2);
    expect(a.ran).toEqual([]);
    expect(a.logs.join("\n")).toContain("no --go");
    writeFileSync(f.goFile, `tag: ${TAG}\noperator: lucas\ndate: 2026-10-14\n`);
    const b = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], b.deps, TINY)).toBe(2);
    expect(b.ran).toEqual([]);
    // Stage has no preflight: its QA run is one run.
    const c = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--preflight", "--journal-root", f.journalRoot], c.deps, TINY)).toBe(2);
    expect(c.ran).toEqual([]);
    expect(c.logs.join("\n")).toContain("refusing --preflight on stage");
    // Production's preflight needs no go, and runs only the preflight steps.
    const p = fixture("prod");
    const stageDir = await passedStage(TINY);
    const d = fakeDeps();
    expect(await runRelease(["--target", p.targetFile, "--preflight", "--journal-root", p.journalRoot, "--stage-journal", stageDir], d.deps, TINY)).toBe(0);
    expect(d.ran).toEqual(["T1"]);
    expect(d.logs.join("\n")).toMatch(/PENDING\s+P\.go/);
  });

  test("production's cutover refuses without a green preflight, and skips the preflight steps it carries", async () => {
    const p = fixture("prod");
    const stageDir = await passedStage(TINY);
    const none = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", p.targetFile, "--go", p.goFile, "--journal-root", p.journalRoot, "--stage-journal", stageDir], none.deps, TINY)).toBe(2);
    expect(none.ran).toEqual([]);
    expect(none.logs.join("\n")).toContain("continues from a green preflight");
    const preDir = await greenPreflight(p, TINY, stageDir);
    const run = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", p.targetFile, "--go", p.goFile, "--journal-root", p.journalRoot, "--stage-journal", stageDir, "--after-preflight", preDir], run.deps, TINY)).toBe(0);
    // T1 ran in the preflight; the cutover never runs it again.
    expect(run.ran).toEqual(["T2", "T3"]);
    const j = JSON.parse(readFileSync(join(p.journalRoot, "prod", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
    expect(j.status).toBe("passed");
    expect(j.steps.T1!.status).toBe("ok");
  });

  test("the go's commit is rendered into every {commit}; a preflight without a go uses the control checkout's HEAD", async () => {
    const CHECKOUT: StepTemplate[] = [
      { id: "P1", standing: [], description: "detach", host: "target", phase: "preflight", cmds: [["checkout", "--detach", "{commit}"]], expectExit: 0, receipts: [], irreversible: false },
    ];
    const p = fixture("prod");
    const stageDir = await passedStage(CHECKOUT);
    const seen: string[] = [];
    const a = fakeDeps();
    const exec = a.deps.exec;
    a.deps.exec = async (h, r, o, e) => { seen.push(r); return exec(h, r, o, e); };
    expect(await runRelease(["--target", p.targetFile, "--dry-run", "--journal-root", p.journalRoot, "--stage-journal", stageDir], a.deps, CHECKOUT)).toBe(0);
    expect(seen.join()).toContain(`--detach ${SHA}`);
    // A go whose rc names another commit than the control checkout's HEAD is red: the printed step list is not that commit's.
    const b = fakeDeps({ answers: { [`git rev-parse --verify --quiet '${TAG}^{commit}'`]: { code: 0, stdout: `${OTHER_SHA}\n` } } });
    expect(await runRelease(["--target", p.targetFile, "--go", p.goFile, "--preflight", "--journal-root", p.journalRoot, "--stage-journal", stageDir], b.deps, CHECKOUT)).toBe(2);
    expect(b.logs.join("\n")).toMatch(/RED\s+P\.commit/);
    // A live stage run journals the go's commit.
    const f = fixture();
    writeFileSync(f.goFile, `commit: ${OTHER_SHA}\noperator: lucas\ndate: 2026-10-14\n`);
    const c = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], c.deps, CHECKOUT)).toBe(0);
    const j = JSON.parse(readFileSync(join(f.journalRoot, "stage", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
    expect(j.commit).toBe(OTHER_SHA);
  });

  test("red: a placeholder confirmTarget refuses a live run", async () => {
    const f = fixture();
    const raw = JSON.parse(readFileSync(f.targetFile, "utf8"));
    raw.confirmTarget = CONFIRM_TARGET_PLACEHOLDER;
    writeFileSync(f.targetFile, JSON.stringify(raw));
    const a = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, TINY)).toBe(2);
    expect(a.ran).toEqual([]);
  });

  test("a stage run collects every error (owner, 2026-10-16): it goes on past a failed step, fails at the end, lists them all, and --from resumes at the first", async () => {
    const f = fixture();
    const first = fakeDeps({ fail: new Set(["T2"]), receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], first.deps, TINY)).toBe(1);
    expect(first.ran).toEqual(["T1", "T2", "T3"]);
    expect(first.logs.join("\n")).toContain("1 step(s) failed in this run, all of them listed here");
    const resume = first.logs.find((l) => l.includes("--from T2"));
    expect(resume).toContain("--run 20261008T120000Z");
    const runDir = join(f.journalRoot, "stage", "20261008T120000Z");
    const j1 = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as RunJournal;
    expect(j1.status).toBe("failed");
    expect(j1.steps.T1!.status).toBe("ok");
    expect(j1.steps.T2!.status).toBe("failed");
    expect(j1.steps.T3!.status).toBe("ok");

    const second = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", "20261008T120000Z", "--from", "T2"], second.deps, TINY)).toBe(0);
    expect(second.ran).toEqual(["T2", "T3"]);
    const j2 = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as RunJournal;
    expect(j2.status).toBe("passed");
    expect(j2.steps.T2!.attempt).toBe(2);

    // red control: --from past a step that is not ok refuses.
    const f2 = fixture();
    const third = fakeDeps({ fail: new Set(["T1"]) });
    await runRelease(["--target", f2.targetFile, "--go", f2.goFile, "--journal-root", f2.journalRoot], third.deps, TINY);
    const fourth = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", f2.targetFile, "--go", f2.goFile, "--journal-root", f2.journalRoot, "--run", "20261008T120000Z", "--from", "T3"], fourth.deps, TINY)).toBe(2);
    expect(fourth.ran).toEqual([]);
  });

  test("QA reports every failure: three failed steps are all in the journal and all in the closing list", async () => {
    const f = fixture();
    const a = fakeDeps({ fail: new Set(["T1", "T2", "T3"]), receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, TINY)).toBe(1);
    expect(a.ran).toEqual(["T1", "T2", "T3"]);
    const out = a.logs.join("\n");
    expect(out).toContain("3 step(s) failed in this run, all of them listed here");
    for (const id of ["T1", "T2", "T3"]) expect(out, id).toContain(`  - ${id}: `);
    const j = JSON.parse(readFileSync(join(f.journalRoot, "stage", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
    expect(j.status).toBe("failed");
    expect(["T1", "T2", "T3"].map((id) => j.steps[id]!.status)).toEqual(["failed", "failed", "failed"]);
  });

  test("a soak step whose READY step failed is recorded NOT RUN and failed, and the run goes on", async () => {
    const f = fixture();
    const LIST: StepTemplate[] = [
      { id: "Q23-ready", standing: [], description: "ready", host: "target", phase: "qa", cmds: [["echo", "ready"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "stage" },
      { id: "Q32-soak-gate", standing: [], description: "soak", host: "target", phase: "qa", notBefore: { afterStep: "Q23-ready", hours: 0.5 }, cmds: [["echo", "{readyIso}"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "stage" },
      { id: "Q34-collect-logs", standing: [], description: "logs", host: "target", phase: "qa", cmds: [["echo", "logs"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "stage" },
    ];
    const a = fakeDeps({ fail: new Set(["Q23-ready"]) });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, LIST)).toBe(1);
    expect(a.ran).toEqual(["Q23-ready", "Q34-collect-logs"]);
    const j = JSON.parse(readFileSync(join(f.journalRoot, "stage", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
    expect(j.steps["Q32-soak-gate"]!.status).toBe("failed");
    expect(j.steps["Q32-soak-gate"]!.error).toContain("not run: Q23-ready did not pass");
    expect(a.logs.join("\n")).toContain("Q32-soak-gate NOT RUN");
    expect(j.steps["Q34-collect-logs"]!.status).toBe("ok");
  });

  test("red: production's cutover still stops at its first failed step", async () => {
    const s = fixture("stage");
    const LIST: StepTemplate[] = [
      { id: "Q18-migrate", standing: [], description: "stage", host: "target", phase: "qa", cmds: [["echo", "q"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "stage" },
      { id: "C01-backup", standing: [], description: "one", host: "target", phase: "cutover", cmds: [["echo", "c1"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "prod" },
      { id: "C02-backup-sums", standing: [], description: "two", host: "target", phase: "cutover", cmds: [["echo", "c2"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "prod" },
    ];
    const st = fakeDeps();
    st.deps.now = () => new Date("2026-10-08T12:00:00Z");
    expect(await runRelease(["--target", s.targetFile, "--go", s.goFile, "--journal-root", s.journalRoot], st.deps, LIST)).toBe(0);
    const p = fixture("prod");
    const preDir = await greenPreflight(p, LIST, join(s.journalRoot, "stage", "20261008T120000Z"), "2026-10-08T19:00:00Z");
    const pr = fakeDeps({ fail: new Set(["C01-backup"]) });
    pr.deps.now = () => new Date("2026-10-08T19:00:00Z");
    expect(await runRelease(["--target", p.targetFile, "--go", p.goFile, "--journal-root", p.journalRoot, "--stage-journal", join(s.journalRoot, "stage", "20261008T120000Z"), "--after-preflight", preDir], pr.deps, LIST)).toBe(1);
    expect(pr.ran).toEqual(["C01-backup"]);
    expect(pr.logs.join("\n")).toContain("Nothing after it ran");
  });

  test("red: a required receipt that never appeared fails the step", async () => {
    const f = fixture();
    const a = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, TINY)).toBe(1);
    expect(a.ran).toEqual(["T1", "T2", "T3"]);
    expect(a.logs.join("\n")).toContain("required receipt missing");
  });

  test("secrets in output and receipts never reach the console or the journal", async () => {
    const f = fixture();
    const a = fakeDeps({ out: "rm_owner = hunter2-secret\npostgres://rm_owner:pw-secret@db:5432/x\n", receipt: '{"doadmin": "da-secret"}' });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, TINY)).toBe(0);
    const all: string[] = [a.logs.join("\n")];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p); else all.push(readFileSync(p, "utf8"));
      }
    };
    walk(f.journalRoot);
    const text = all.join("\n");
    expect(text).not.toContain("hunter2-secret");
    expect(text).not.toContain("pw-secret");
    expect(text).not.toContain("da-secret");
    expect(text).toContain("rm_owner = ***");
  });

  test("SP.8 through the runner: prod refuses without a stage journal, then starts with a passed one", async () => {
    const f = fixture("prod");
    // A passed stage run of the same tiny list at the same commit, and a green preflight of it.
    const stageDir = await passedStage(TINY);
    const preDir = await greenPreflight(f, TINY, stageDir);
    const a = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--after-preflight", preDir], a.deps, TINY)).toBe(2);
    expect(a.ran).toEqual([]);
    expect(a.logs.join("\n")).toContain("SP.8");

    const b = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--stage-journal", stageDir, "--after-preflight", preDir], b.deps, TINY)).toBe(0);
    expect(b.ran).toEqual(["T2", "T3"]);

    // red control: the same stage journal does not authorize a different list.
    const c = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", join(f.dir, "j2"), "--stage-journal", stageDir, "--after-preflight", preDir], c.deps, TINY.slice(0, 2))).toBe(2);
    expect(c.ran).toEqual([]);

    // red control: a prod go naming an rc at another commit than the stage run passed at refuses (SP.8).
    writeFileSync(f.goFile, `tag: ${RELEASE}-rc.1\noperator: lucas\ndate: 2026-10-14\n`);
    const d = fakeDeps({ receipt: "{}", answers: {
      [`git rev-parse --verify --quiet '${RELEASE}-rc.1^{commit}'`]: { code: 0, stdout: `${OTHER_SHA}\n` },
      [`${OTHER_SHA}^{tree}`]: { code: 0, stdout: `${OTHER_TREE}\n` },
    } });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", join(f.dir, "j3"), "--stage-journal", stageDir, "--after-preflight", preDir], d.deps, TINY)).toBe(2);
    expect(d.ran).toEqual([]);
    // That rc is not the commit the preflight (and the stage run) checked.
    expect(d.logs.join("\n")).toContain(`the preflight was at ${SHA}, the go names ${OTHER_SHA}`);
  });

  test("D64: a production go's tag resolves on the control machine; a tag origin lacks refuses before any step", async () => {
    const f = fixture("prod");
    const seen: string[] = [];
    const a = fakeDeps({ receipt: "{}" });
    const collect = a.deps.collect;
    a.deps.collect = async (h, r) => { seen.push(r); return collect(h, r); };
    const r = await resolveGo({ release: RELEASE, tag: TAG, target: "prod", operator: "lucas", date: "2026-10-14", sha256: "s" }, a.deps);
    expect("go" in r && r.go.commit).toBe(SHA);
    expect("go" in r && r.go.ref).toBe(TAG);
    expect(seen[0]).toContain("git fetch -q --tags origin");
    // A stage go resolves without git.
    expect(await resolveGo({ release: RELEASE, commit: SHA, target: "stage", operator: "lucas", date: "2026-10-14", sha256: "s" }, { collect: async () => { throw new Error("never"); } })).toEqual({ go: { release: RELEASE, commit: SHA, target: "stage", operator: "lucas", date: "2026-10-14", sha256: "s", ref: SHA } });
    // red control: an unknown tag refuses the run, and nothing ran.
    writeFileSync(f.goFile, `tag: ${RELEASE}-rc.9\noperator: lucas\ndate: 2026-10-14\n`);
    const b = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], b.deps, TINY)).toBe(2);
    expect(b.ran).toEqual([]);
    expect(b.logs.join("\n")).toContain(`${RELEASE}-rc.9, which origin has no tag for`);
  });

  test("D70: stage refuses a commit off a QA branch, prod one off the release branch; the journal records the tag and the tree", async () => {
    const s = fixture("stage");
    const off = fakeDeps({ receipt: "{}", answers: { "git branch -r --contains": { code: 0, stdout: `  origin/main\n  origin/${releaseBranch(RELEASE)}\n` } } });
    expect(await runRelease(["--target", s.targetFile, "--go", s.goFile, "--journal-root", s.journalRoot], off.deps, TINY)).toBe(2);
    expect(off.ran).toEqual([]);
    expect(off.logs.join("\n")).toContain("not on a QA branch");
    // Green: on a QA branch the stage run passes, and prod runs the rc on the same tree.
    const st = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", s.targetFile, "--go", s.goFile, "--journal-root", s.journalRoot], st.deps, TINY)).toBe(0);
    const stageDir = join(s.journalRoot, "stage", "20261008T120000Z");
    expect((JSON.parse(readFileSync(join(stageDir, "run.json"), "utf8")) as RunJournal).tag).toBeUndefined();
    const p = fixture("prod");
    const pOff = fakeDeps({ receipt: "{}", answers: { "git branch -r --contains": { code: 0, stdout: "  origin/main\n" } } });
    const preDir = await greenPreflight(p, TINY, stageDir);
    expect(await runRelease(["--target", p.targetFile, "--go", p.goFile, "--journal-root", p.journalRoot, "--stage-journal", stageDir, "--after-preflight", preDir], pOff.deps, TINY)).toBe(2);
    expect(pOff.ran).toEqual([]);
    const seen: string[] = [];
    const pr = fakeDeps({ receipt: "{}" });
    const exec = pr.deps.exec;
    pr.deps.exec = async (h, r, o, e) => { seen.push(r); return exec(h, r, o, e); };
    expect(await runRelease(["--target", p.targetFile, "--go", p.goFile, "--journal-root", p.journalRoot, "--stage-journal", stageDir, "--after-preflight", preDir], pr.deps, TINY)).toBe(0);
    const j = JSON.parse(readFileSync(join(p.journalRoot, "prod", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
    expect(j.commit).toBe(SHA);
    expect(j.tree).toBe(TREE);
    expect(j.tag).toBe(TAG);
    expect(pr.logs.join("\n")).toContain(`for ${RELEASE} ${TAG} (${SHA}) on prod`);
  });
});

describe("secret scrubbing", () => {
  test("known keys, URL passwords and bearer tokens are scrubbed", () => {
    expect(scrubSecrets("rm_owner=abc")).toBe("rm_owner=***");
    expect(scrubSecrets("export doadmin = 'x y'")).toBe("export doadmin = ***");
    expect(scrubSecrets('{"COINGECKO_API_KEY":"CG-123"}')).toBe('{"COINGECKO_API_KEY":"***"}');
    expect(scrubSecrets("postgres://rm_app:pa55@h:5432/d")).toBe("postgres://rm_app:***@h:5432/d");
    expect(scrubSecrets("Authorization: Bearer abc.def")).toBe("Authorization: ***");
    expect(scrubSecrets("sent Bearer abc.def")).toBe("sent Bearer ***");
  });
  test("red: harmless lines stay as they are", () => {
    for (const line of ["tokenValid=false", "target rm_readonly@db:5432/rm", "rm_owner login=true", "[migrate] 36 files applied"]) {
      expect(scrubSecrets(line)).toBe(line);
    }
  });
  test("a scrubbed docker inspect receipt is still JSON (a value running into its closing quote keeps the quote)", () => {
    const inspect = JSON.stringify({ HostConfig: { Binds: ["/s/tokens/analytics-producer:/run/rm-token:ro"] } }, null, 4);
    const scrubbed = scrubSecrets(inspect);
    expect(scrubbed).toContain('"/s/tokens/analytics-producer:/run/rm-token:***"');
    expect(() => JSON.parse(scrubbed)).not.toThrow();
    const oneLine = scrubSecrets('["/s/tokens/x:/run/rm-token:ro"]');
    expect(oneLine).toBe('["/s/tokens/x:/run/rm-token:***"]');
    expect(scrubSecrets(scrubbed)).toBe(scrubbed);
  });
  test("red: a quote inside an unquoted value never lets the rest of the value through", () => {
    expect(scrubSecrets('token=ab"cd')).toBe("token=***");
  });
  test("a secret split across stream chunks is still scrubbed", () => {
    const s = lineScrubber();
    const out = s.push("rm_ow") + s.push("ner=sec") + s.push("ret\nnext") + s.end();
    expect(out).toBe("rm_owner=***\nnext");
  });
  test("receipt paths: names in output are found; secret files are never copied", () => {
    expect(receiptPathsInOutput("[x] receipt: /a/b.json\nreport: /c/d.md (+ .json)")).toEqual(["/a/b.json", "/c/d.md"]);
    expect(forbiddenReceiptPath("/s/rm_prod/tokens/operator/token")).toBe(true);
    expect(forbiddenReceiptPath("/root/.env.retired-20261008T000000Z")).toBe(true);
    expect(forbiddenReceiptPath("/s/rm_prod/role-passwords.json")).toBe(true);
    expect(forbiddenReceiptPath("/s/rm_prod/migrate-receipt-1.json")).toBe(false);
  });
});

describe("env rewrite key partition (C07-env-rewrite)", () => {
  const text = [
    "# connection",
    "host = db.example.com",
    "port=25060",
    "database=rm",
    "sslmode=require",
    "rm_app=a", "rm_worker=w", "rm_readonly=r", "rm_owner=o", "doadmin=d",
    "RM_CREDENTIALS=/root/credential.json",
    "OPENCODE_API_KEY=z",
    "export ADMIN_TOKEN=t",
    "a bare value",
    "",
  ].join("\n");

  test("allowlisted keys and comments stay; everything else moves", () => {
    const p = partitionEnv(text);
    expect(p.keptKeys).toEqual(["host", "port", "database", "sslmode", "rm_app", "rm_readonly", "rm_owner", "RM_CREDENTIALS"]);
    // A stray doadmin line moves out like any other key off the list (D61 amendment),
    // and so does the retired rm_worker line (D75).
    expect(p.retiredKeys).toEqual(["rm_worker", "doadmin", "OPENCODE_API_KEY", "ADMIN_TOKEN", "(line 14)"]);
    expect(p.keptText).toContain("# connection");
    expect(p.keptText).not.toContain("doadmin");
    expect(p.retiredText).toBe("rm_worker=w\ndoadmin=d\nOPENCODE_API_KEY=z\nexport ADMIN_TOKEN=t\na bare value\n");
    expect(p.missingRequired).toEqual([]);
  });
  test("red: a file without rm_owner or RM_CREDENTIALS reports them; doadmin is never required", () => {
    const p = partitionEnv("host=h\ndatabase=d\nrm_readonly=r\ndoadmin=x\n");
    expect(p.missingRequired).toEqual(["rm_owner", "RM_CREDENTIALS"]);
    expect(partitionEnv("host=h\ndatabase=d\nrm_owner=o\nRM_CREDENTIALS=/c\n").missingRequired).toEqual([]);
  });
  test("the rm_owner line stays through C07-env-rewrite, so C05-migrate (the migrate) still finds it", () => {
    const p = partitionEnv("host=h\ndatabase=d\nrm_owner=o\nRM_CREDENTIALS=/c\n");
    expect(p.keptKeys).toContain("rm_owner");
    expect(p.retiredKeys).toEqual([]);
  });
  test("the D61 allowlist is exactly preflight check 4's list: rm_owner on it, doadmin off it", () => {
    expect([...D61_ENV_ALLOWLIST].sort()).toEqual([...ENV_FILE_ALLOWED_KEYS].sort());
    expect(D61_ENV_ALLOWLIST).toContain("rm_owner");
    expect(D61_ENV_ALLOWLIST).not.toContain("doadmin");
  });
  test("the confirm target is host:port/database from ~/.env", () => {
    expect(confirmTargetOf({ host: "h", port: "25060", database: "d" })).toBe("h:25060/d");
    expect(confirmTargetOf({ host: "h", dbname: "d" })).toBe("h:5432/d");
    expect(confirmTargetOf({ host: "h" })).toBeUndefined();
  });
});

describe("baseline and comparison (P07-state-baseline, C18-compare-baseline)", () => {
  const before = { counts: { swarm_sessions: 10, swarm_recommendations: 5, gone_later: 1, absent: null }, databaseSizeBytes: 1000 };
  test("growth within the size bound passes", () => {
    expect(compareBaseline(before, { counts: { swarm_sessions: 12, swarm_recommendations: 5, gone_later: 1, absent: 3 }, databaseSizeBytes: 1400 }, 1.5)).toEqual([]);
  });
  test("red: a shrunk count, a vanished table, an oversized database", () => {
    const after = { counts: { swarm_sessions: 9, swarm_recommendations: 5, absent: null }, databaseSizeBytes: 1600 };
    const p = compareBaseline(before, after, 1.5);
    expect(p.join("\n")).toContain("swarm_sessions: shrank from 10 to 9");
    expect(p.join("\n")).toContain("gone_later");
    expect(p.join("\n")).toContain("1.5x");
  });
  test("the baseline refuses an in-house seat and an unknown ledger name; a reconciled ledger passes", () => {
    const repo = repoMigrations();
    expect(baselineProblems(reconcileLedger(repo.slice(0, 100)), [])).toEqual([]);
    expect(baselineProblems(reconcileLedger([...repo.slice(0, 100), "0999_x.sql"]), []).join()).toContain("0999_x.sql");
    expect(baselineProblems(reconcileLedger(repo.slice(0, 100)), [{ handle: "themis" }]).join()).toContain("themis");
    // Issue 1913: in-house is the one migration-maintained source, never a list in the baseline.
    expect(baselineProblems(reconcileLedger(repo.slice(0, 100)), [{ handle: "new-house-seat", in_house: true }]).join()).toContain("new-house-seat");
    expect(baselineProblems(reconcileLedger(repo.slice(0, 100)), [{ handle: "outsider", in_house: false }])).toEqual([]);
    expect(WOULD_CLEAR_SQL).toContain(`NOT ${inHouseSql()}`);
    expect(WOULD_CLEAR_SQL).toContain("to_jsonb(m)->>'in_house'");
  });
  test("the baseline's in-house seed is read off the migration that writes swarm_members.in_house (issue 1913)", () => {
    expect(inHouseSeedHandles()).toEqual(["athena", "noop-analyst", "robot-money", "themis"]);
    const migration = readFileSync(join(import.meta.dir, "..", "..", "..", "backend", "migrations", IN_HOUSE_MIGRATION), "utf8");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS in_house boolean NOT NULL DEFAULT false");
    expect(() => inHouseSeedHandles("-- no seed here")).toThrow("seed clause");
    // No file under scripts/release spells the four handles as a list any more.
    const baselineSource = readFileSync(join(import.meta.dir, "..", "..", "release", "baseline.ts"), "utf8");
    expect(baselineSource).not.toContain('"athena", "noop-analyst"');
  });
});

describe("host guards, the rolling cutover and identity (C05-migrate, C14-verify-version, C19-host-guards)", () => {
  test("a container mounting the Docker socket is named; a clean one is not", () => {
    expect(socketMounts([
      { Name: "/rm_prod-api-1", Mounts: [{ Source: "/data", Destination: "/data" }] },
      { Name: "/rm_prod-agent-1", Mounts: [{ Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock" }] },
      { Name: "/rm_prod-x-1", HostConfig: { Binds: ["/run/docker.sock:/sock"] } },
    ])).toEqual(["rm_prod-agent-1", "rm_prod-x-1"]);
  });
  test("keys outside the allowlist and token files not 0600", () => {
    expect(keysOutsideAllowlist(["host", "rm_owner", "ADMIN_TOKEN"])).toEqual(["ADMIN_TOKEN"]);
    expect(tokenFileProblems([{ path: "a", mode: 0o100600 }, { path: "b", mode: 0o100644 }, { path: "c", mode: null }])).toEqual(["b is mode 644, not 600", "c is missing"]);
  });
  test("the upgrade is rolling on both targets: no step stops the stack, the probe brackets it, and the version tag follows production's migrate (owner, 2026-10-14)", () => {
    const ids = RELEASE_STEPS.map((s) => s.id);
    // The one exception is a release that declares breaking: (issue 1484): its breakingOnly steps stop the stack inside the declared window, and no other release runs them.
    for (const s of RELEASE_STEPS.filter((x) => x.breakingOnly !== true)) {
      for (const c of s.cmds) expect(c.join(" "), s.id).not.toMatch(/smoke:down|stop-legacy|compose down|\bdown\b/);
    }
    expect(ids).not.toContain("R6.1");
    // The first irreversible step of each target is its migrate, and nothing else is irreversible.
    expect(RELEASE_STEPS.filter((s) => s.irreversible && s.breakingOnly !== true).map((s) => s.id)).toEqual(["Q18-migrate", "C05-migrate"]);
    // A release that declares breaking: migrates at the breaking step instead, which is irreversible too (issue 1484).
    expect(RELEASE_STEPS.filter((s) => s.irreversible && s.breakingOnly === true).map((s) => s.id)).toEqual(["Q18c-migrate-breaking", "C05c-migrate-breaking"]);
    expect(RELEASE_STEPS.find((s) => s.irreversible)?.id).toBe("Q18-migrate");
    // Each target's probe starts before its migrate and is graded after the rolling boot and the site switch.
    for (const [probeStart, migrate, boot, site, grade] of [["Q17-probe-start", "Q18-migrate", "Q22-rolling-boot", "Q24-site", "Q25-probe-grade"], ["C04-probe-start", "C05-migrate", "C10-rolling-boot", "C12-site", "C13-probe-grade"]] as const) {
      expect(ids.indexOf(probeStart)).toBeLessThan(ids.indexOf(migrate));
      expect(ids.indexOf(grade)).toBeGreaterThan(ids.indexOf(site));
      expect(ids.indexOf(grade)).toBeGreaterThan(ids.indexOf(boot));
    }
    // The version tag is cut as soon as production's cutover starts (D70); stage tags nothing.
    // The breaking steps sit between the rolling migrate and the tag; a rolling release skips them, a breaking one tags right after its breaking migrate.
    expect(ids.indexOf("C06-version-tag")).toBe(ids.indexOf("C05c-migrate-breaking") + 1);
    expect(RELEASE_STEPS.find((s) => s.id === "C06-version-tag")!.onlyFor).toBe("prod");
    for (const [name, bootId] of [["prod", "C10-rolling-boot"], ["stage", "Q22-rolling-boot"]] as const) {
      const t = loadTarget(join(targetsDir, `${name}.json`));
      const boot = renderStep(RELEASE_STEPS.find((s) => s.id === bootId)!, t, templateValues(t, SHA, "20261008T000000Z")).remote;
      expect(boot).toContain(`bun run smoke --static-port --instance ${t.instance}`);
    }
  });

  test("identity: the commit must be served, without +dirty", () => {
    const site = `{"commit":"${SHA}"}`;
    expect(identityProblems(JSON.stringify({ api: "1.0.0", commit: SHA }), null, site, SHA)).toEqual([]);
    expect(identityProblems(JSON.stringify({ api: "1.0.0", commit: OTHER_SHA }), null, `{"commit":"${SHA}+dirty"}`, SHA).length).toBe(2);
    // The site stamps a short commit: a 7+ hex prefix of the release commit names it.
    expect(identityProblems(JSON.stringify({ api: "0.5.1", commit: SHA }), null, `{"version":"0.1.0","commit":"${SHA.slice(0, 8)}","apiRange":"^0.5.0"}`, SHA)).toEqual([]);
    // red controls: a short commit of another release, a 6-character prefix, a non-JSON body.
    expect(identityProblems(JSON.stringify({ api: "0.5.1", commit: SHA }), null, `{"commit":"${OTHER_SHA.slice(0, 8)}"}`, SHA)).toHaveLength(1);
    expect(identityProblems(JSON.stringify({ api: "0.5.1", commit: SHA }), null, `{"commit":"${SHA.slice(0, 6)}"}`, SHA)).toHaveLength(1);
    expect(identityProblems(JSON.stringify({ api: "0.5.1", commit: SHA }), null, `<html>${SHA}</html>`, SHA)).toHaveLength(1);
    expect(identityProblems(null, null, null, SHA).length).toBe(2);
  });

  // The web template (owner 2026-11-11): the backend is not restarted, so --site-only compares
  // only /version.json's commit; /api/version must still answer, clean, and /version's tag is not read.
  test("identity --site-only: the site names the release commit; the running api's commit and tag are not compared", () => {
    const site = `{"commit":"${SHA.slice(0, 8)}"}`;
    const runningApi = JSON.stringify({ api: "0.5.1", commit: OTHER_SHA });
    expect(identityProblems(runningApi, null, site, SHA, TAG, "site")).toEqual([]);
    expect(identityProblems(runningApi, null, site, SHA, SHA, "site")).toEqual([]);
    // red controls: without the flag the same bodies fail; the flag still needs the site's commit, a served api and no +dirty.
    expect(identityProblems(runningApi, null, site, SHA, SHA).join()).toContain(`/api/version commit is ${OTHER_SHA}`);
    expect(identityProblems(runningApi, null, `{"commit":"${OTHER_SHA.slice(0, 8)}"}`, SHA, TAG, "site")).toHaveLength(1);
    expect(identityProblems(null, null, site, SHA, TAG, "site")).toEqual(["/api/version did not answer 200"]);
    expect(identityProblems(JSON.stringify({ api: "0.5.1", commit: `${OTHER_SHA}+dirty` }), null, site, SHA, TAG, "site")).toEqual(["/api/version carries +dirty or +unknown"]);
  });

  // Kitchen-sink (issue 1754): a platform release keeps the serving web bundle, so --api-only compares
  // /api/version's commit and /version's tag; /version.json must answer clean with a commit, which is not compared.
  test("identity --api-only: the api names the release commit and tag; the serving web bundle's commit is not compared", () => {
    const api = JSON.stringify({ api: "0.5.12", commit: SHA });
    const version = JSON.stringify({ commit: SHA, tag: TAG });
    const webSite = `{"name":"@robotmoney/web-client","version":"0.4.0","commit":"${OTHER_SHA}"}`;
    expect(identityProblems(api, version, webSite, SHA, TAG, "api")).toEqual([]);
    expect(identityProblems(api, null, webSite, SHA, SHA, "api")).toEqual([]);
    // red controls: the default scope fails on the same site; --api-only still compares the api and the tag.
    expect(identityProblems(api, version, webSite, SHA, TAG).join()).toContain("does not name");
    expect(identityProblems(JSON.stringify({ api: "0.5.12", commit: OTHER_SHA }), version, webSite, SHA, TAG, "api")).toEqual([`/api/version commit is ${OTHER_SHA}, expected ${SHA}`]);
    expect(identityProblems(api, JSON.stringify({ commit: SHA, tag: "v0.0.1-rc.0" }), webSite, SHA, TAG, "api")).toHaveLength(1);
    expect(identityProblems(api, version, null, SHA, TAG, "api")).toEqual(["/version.json did not answer 200"]);
    expect(identityProblems(api, version, `{"commit":"${OTHER_SHA}+dirty"}`, SHA, TAG, "api")).toEqual(["/version.json carries +dirty or +unknown"]);
    expect(identityProblems(api, version, `{"version":"0.4.0"}`, SHA, TAG, "api")).toEqual(["/version.json commit is undefined, not a commit"]);
  });

  // Issue 1878: web: serving after a kitchen-sink web release. v0.13.0 built web 0.6.0 at its QA commit (de51572c) and
  // C06a-web-tag tagged web-v0.6.0 at the rc's squash (cf49d227), the same tree, so production's /version.json names a
  // commit that is neither the next release's nor the tag's. It passes when its site tree equals the tag commit's.
  test("identity --api-only under web: serving: a site commit with the web tag's tree passes; another tree is named", () => {
    const api = JSON.stringify({ api: "0.5.26", commit: SHA });
    const version = JSON.stringify({ commit: SHA, tag: TAG });
    const QA = "de51572c9";
    const TAG_COMMIT = "c".repeat(40);
    const site = `{"name":"@robotmoney/web-client","version":"0.6.0","commit":"${QA}"}`;
    const tagOf = (v: string) => (v === "0.6.0" ? TAG_COMMIT : null);
    const sameTree = (s: string, o: string) => s === QA && o === TAG_COMMIT;
    expect(identityProblems(api, version, site, SHA, TAG, "api", () => false, tagOf, sameTree)).toEqual([]);
    // red controls: without the tree match the commit names neither; a site of another version has no tag to match.
    expect(identityProblems(api, version, site, SHA, TAG, "api", () => false, tagOf).join()).toContain(`names neither the release commit ${SHA} nor web-v0.6.0's commit ${TAG_COMMIT}`);
    expect(identityProblems(api, version, site.replace("0.6.0", "0.6.9"), SHA, TAG, "api", () => false, tagOf, sameTree).join()).toContain("there is no web-v0.6.9 tag");
    expect(identityProblems(api, version, site, SHA, TAG, "api", () => false, tagOf, () => false)).toHaveLength(1);
  });

  // Issue 1613: {windowStartIso} is the run's probe-start step's start, from the journal, for stage and production.
  test("{windowStartIso} resolves from Q17-probe-start on stage and C04-probe-start on production, pending before it ran", () => {
    const steps = { "Q17-probe-start": { startedAt: "2026-11-12T15:00:00.000Z" }, "C04-probe-start": { startedAt: "2026-11-12T15:30:00.000Z" }, "C11-ready": { startedAt: "2026-11-12T16:00:00.000Z" } };
    expect(windowStartIsoOf(steps, "stage")).toBe("2026-11-12T15:00:00.000Z");
    expect(windowStartIsoOf(steps, "prod")).toBe("2026-11-12T15:30:00.000Z");
    expect(windowStartIsoOf({}, "prod")).toBe(WINDOW_START_PENDING);
    const prod = loadTarget(join(targetsDir, "prod.json"));
    const stage = loadTarget(join(targetsDir, "stage.json"));
    const step = { id: "Q28-log-verdict", standing: [], description: "d", host: "target", phase: "qa", cmds: [["bun", "run", "prod:gate", "--since", "{windowStartIso}"]], expectExit: 0, receipts: [], irreversible: false } as unknown as StepTemplate;
    for (const [target, iso] of [[stage, steps["Q17-probe-start"].startedAt], [prod, steps["C04-probe-start"].startedAt]] as const) {
      const values = templateValues(target, SHA, "20261008T000000Z", READY_PENDING, SHA, windowStartIsoOf(steps, target.rmEnv));
      expect(renderStep(step, target, values).remote).toContain(`--since ${iso}`);
    }
    // red control: with no journal record the plan shows the pending marker, not a date.
    expect(renderStep(step, prod, templateValues(prod, SHA, "20261008T000000Z")).remote).toContain(`--since ${WINDOW_START_PENDING}`);
  });

  // D64: with the rc tag as the ref, the tag is read from /version (buildIdentityJson, the
  // resolver /health uses). /api/version is {api, commit} (D55 (1)) and never carries it (issue 1389).
  test("identity: an rc ref reads the tag from /version, built from the real api bodies", () => {
    const env = { RM_BUILD_COMMIT: SHA, RM_BUILD_TAG: TAG };
    const apiText = JSON.stringify(apiVersionBody(env));
    expect(JSON.parse(apiText)).not.toHaveProperty("tag");
    const versionText = JSON.stringify(buildIdentityJson(resolveBuildIdentity(env)));
    const site = `{"commit":"${SHA}"}`;
    expect(identityProblems(apiText, versionText, site, SHA, TAG)).toEqual([]);
    // red: /version names another tag, or none; the problem names the served tag and the expected one.
    const other = `${RELEASE}-rc.1`;
    const wrong = identityProblems(apiText, JSON.stringify(buildIdentityJson(resolveBuildIdentity({ ...env, RM_BUILD_TAG: other }))), site, SHA, TAG);
    expect(wrong).toHaveLength(1);
    expect(wrong[0]).toContain(`/version tag is ${other}, expected ${TAG}`);
    const untagged = identityProblems(apiText, JSON.stringify(buildIdentityJson(resolveBuildIdentity({ RM_BUILD_COMMIT: SHA }))), site, SHA, TAG);
    expect(untagged.join()).toContain(`/version tag is null, expected ${TAG}`);
    expect(identityProblems(apiText, null, site, SHA, TAG).join()).toContain("/version did not answer 200");
    // A commit ref (stage) compares no tag: /version is not read.
    expect(identityProblems(apiText, null, site, SHA, SHA)).toEqual([]);
    expect(identityProblems(apiText, JSON.stringify(buildIdentityJson(resolveBuildIdentity({ RM_BUILD_COMMIT: SHA }))), site, SHA, SHA)).toEqual([]);
  });

  test("identity: main() fetches /version and writes its body to the receipt", async () => {
    const env = { RM_BUILD_COMMIT: SHA, RM_BUILD_TAG: TAG };
    const versionText = JSON.stringify(buildIdentityJson(resolveBuildIdentity(env)));
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/api/version") return Response.json(apiVersionBody(env));
        if (path === "/version") return new Response(versionText, { headers: { "content-type": "application/json" } });
        if (path === "/version.json") return Response.json({ commit: SHA.slice(0, 8) });
        return new Response("not found", { status: 404 });
      },
    });
    const receipts = mkdtempSync(join(tmpdir(), "rm-identity-check-"));
    try {
      const proc = Bun.spawn(["bun", join(repoRoot, "scripts/release/identity-check.ts"), "--origin", `http://127.0.0.1:${server.port}`, "--commit", SHA, "--ref", TAG, "--receipt-dir", receipts], { stdout: "pipe", stderr: "pipe" });
      const code = await proc.exited;
      expect(code, await new Response(proc.stderr).text()).toBe(0);
      const receipt = JSON.parse(readFileSync(join(receipts, "identity-check.json"), "utf8")) as { version: string | null; problems: string[] };
      expect(receipt.version).toBe(versionText);
      expect(receipt.problems).toEqual([]);
    } finally {
      server.stop(true);
    }
  });
});

// ── the three phases: QA (stage), preflight, cutover (D70 as amended 2026-10-15) ──
describe("the phases: QA on stage, production's preflight, the cutover", () => {
  test("the template runs qa (stage), then preflight and cutover (production); each id names its phase and its target", () => {
    const phases = RELEASE_STEPS.map((s) => s.phase);
    expect(new Set(phases)).toEqual(new Set(["qa", "preflight", "cutover"]));
    expect(phases.indexOf("preflight")).toBeGreaterThan(phases.lastIndexOf("qa"));
    expect(phases.indexOf("cutover")).toBeGreaterThan(phases.lastIndexOf("preflight"));
    for (const s of RELEASE_STEPS) {
      expect(s.id[0], s.id).toBe(({ qa: "Q", preflight: "P", cutover: "C" } as const)[s.phase]);
      expect(s.onlyFor, s.id).toBe(s.phase === "qa" ? "stage" : "prod");
    }
    const prep = RELEASE_STEPS.filter((s) => s.phase === "qa").slice(0, 5);
    expect(prep.map((s) => [s.id, s.host, s.onlyFor])).toEqual([["Q01-lockfile", "control", "stage"], ["Q02-dump", "control", "stage"], ["Q03-stage-up", "control", "stage"], ["Q04-role-passwords", "control", "stage"], ["Q05-scope", "control", "stage"]]);
    expect(prep.map((s) => s.standing)).toEqual([["SP.9"], ["SR.0"], ["SR.0"], ["SR.1"], ["SR.2"]]);
    expect(prep.every((s) => s.irreversible === false && s.expectExit === 0)).toBe(true);
    // Stage's upgrade, soak, then production's preflight and cutover, in the order they run.
    expect(RELEASE_STEPS.filter((s) => s.phase === "qa").map((s) => s.id).slice(5)).toEqual([
      "Q06-checkout", "Q07-host-identity", "Q08-install", "Q09-capture-checkout", "Q10-capture-identity", "Q11-capture-install", "Q12-state-baseline", "Q13-log-baseline",
      // The release's own signed bundle (web: release, since v0.12.0): skipped under web: serving.
      "Q13a-site-bundle",
      "Q14-backup", "Q15-backup-sums", "Q16-restore-proof", "Q17-probe-start", "Q18-migrate", "Q18a-maintenance-on", "Q18b-smoke-down", "Q18c-migrate-breaking", "Q19-env-rewrite", "Q20-set-identity", "Q21-tokens", "Q22-rolling-boot", "Q22a-full-boot", "Q23-ready", "Q24-site", "Q24b-site-bundle-deploy", "Q24c-site-check", "Q24a-maintenance-off", "Q25-probe-grade",
      "Q26-verify-version", "Q27-verify-product", "Q28-log-verdict", "Q29-soak-record", "Q30-compare-baseline", "Q31-host-guards", "Q32-soak-gate", "Q33-soak-checks", "Q34-collect-logs",
      // The analytics load check (issue 1514, since v0.7.1): stage only, no production twin.
      "Q34a-analytics-load",
      // The analyst SDK checks (since v0.7.0), on the control machine: read-only against the target, after the soak.
      "Q35-archive-routes", "Q36-sdk-quickstart", "Q37-sdk-tests",
      // Query statistics and the jobs-table plans (issue 1581, since v0.7.4); the plans are stage only.
      "Q37a-db-stats", "Q37b-jobs-plans",
    ]);
    expect(RELEASE_STEPS.filter((s) => s.phase === "preflight").map((s) => s.id)).toEqual(["P01-checkout", "P02-host-identity", "P03-install", "P04-capture-checkout", "P05-capture-identity", "P06-capture-install", "P07-state-baseline", "P08-log-baseline", "P08a-site-bundle", "P09-coingecko-credit"]);
    expect(RELEASE_STEPS.filter((s) => s.phase === "cutover").map((s) => s.id)).toEqual([
      "C01-backup", "C02-backup-sums", "C03-restore-proof", "C04-probe-start", "C05-migrate", "C05a-maintenance-on", "C05b-smoke-down", "C05c-migrate-breaking", "C06-version-tag", "C06a-web-tag", "C07-env-rewrite", "C08-set-identity", "C09-tokens", "C10-rolling-boot", "C10a-full-boot", "C11-ready", "C12-site", "C12b-site-bundle-deploy", "C12c-site-check", "C12d-web-release", "C12a-maintenance-off", "C13-probe-grade",
      "C14-verify-version", "C15-verify-product", "C16-log-verdict", "C17-soak-record", "C18-compare-baseline", "C19-host-guards", "C20-soak-gate", "C21-soak-checks", "C22-collect-logs",
      "C23-archive-routes", "C24-sdk-quickstart", "C25-sdk-tests", "C25a-db-stats",
    ]);
    // The backup and its restore proof are the cutover's first steps, before the first irreversible one.
    const ids = stepIds();
    expect(ids.slice(ids.indexOf("C01-backup"), ids.indexOf("C01-backup") + 5)).toEqual(["C01-backup", "C02-backup-sums", "C03-restore-proof", "C04-probe-start", "C05-migrate"]);
    expect(ids.slice(ids.indexOf("Q14-backup"), ids.indexOf("Q14-backup") + 5)).toEqual(["Q14-backup", "Q15-backup-sums", "Q16-restore-proof", "Q17-probe-start", "Q18-migrate"]);
    expect(RELEASE_STEPS.filter((s) => s.phase === "preflight").some((s) => s.irreversible)).toBe(false);
  });

  test("production skips the QA steps, stage runs them, and the hash is the same for both", () => {
    const q = RELEASE_STEPS.find((s) => s.id === "Q02-dump")!;
    expect(skipReason(q, { rmEnv: "prod" } as ReleaseTarget)).toBe("prod");
    expect(skipReason(q, { rmEnv: "stage" } as ReleaseTarget)).toBeUndefined();
    // The same holds for each upgrade step and its twin: stage runs the Q step and skips the C step, production the reverse.
    for (const [qId, cId] of [["Q18-migrate", "C05-migrate"], ["Q22-rolling-boot", "C10-rolling-boot"], ["Q32-soak-gate", "C20-soak-gate"]] as const) {
      const qs = RELEASE_STEPS.find((s) => s.id === qId)!;
      const cs = RELEASE_STEPS.find((s) => s.id === cId)!;
      expect(skipReason(qs, { rmEnv: "stage" } as ReleaseTarget)).toBeUndefined();
      expect(skipReason(qs, { rmEnv: "prod" } as ReleaseTarget)).toBe("prod");
      expect(skipReason(cs, { rmEnv: "prod" } as ReleaseTarget)).toBeUndefined();
      expect(skipReason(cs, { rmEnv: "stage" } as ReleaseTarget)).toBe("stage");
    }
    // red control: onlyFor is part of the hash, so dropping it from the list changes it.
    expect(stepListHash(RELEASE_STEPS.map((s) => (s.id === "Q02-dump" ? { ...s, onlyFor: undefined } : s)))).not.toBe(stepListHash());
    // and so is the phase.
    expect(stepListHash(RELEASE_STEPS.map((s) => (s.id === "C01-backup" ? { ...s, phase: "preflight" as const } : s)))).not.toBe(stepListHash());
  });

  test("--until is gone: a stage QA run is one run", () => {
    expect(parseArgs(["--target", "stage", "--until", "Q04-role-passwords", "--go", "g.txt"])).toHaveProperty("error");
  });
});

describe("stage's starting dump (SR.0): the newest one at most 24 h old", () => {
  const now = new Date("2026-10-15T20:00:00Z");
  const d = (dir: string, capturedAt?: string) => ({ dir, capturedAt });
  test("picks the newest fresh dump, never a stale or undated one", () => {
    expect(newestFreshDump([d("a", "2026-10-15T01:00:00Z"), d("b", "2026-10-15T19:13:00Z"), d("c", "2026-10-14T15:18:00Z")], now)).toBe("b");
    expect(newestFreshDump([d("a", "2026-10-14T15:18:00Z")], now)).toBeNull();
    expect(newestFreshDump([d("a"), d("b", "not a date")], now)).toBeNull();
    expect(newestFreshDump([], now)).toBeNull();
  });
  test("red: the 24 h edge, and a dump dated in the future, do not slip through", () => {
    expect(newestFreshDump([d("edge", "2026-10-14T20:00:00Z")], now)).toBe("edge");
    expect(newestFreshDump([d("old", "2026-10-14T19:59:59Z")], now)).toBeNull();
    expect(newestFreshDump([d("future", "2026-10-15T21:00:00Z")], now)).toBeNull();
  });
});

// ── the scripted watch, tags, recovery and the host guard ─────────────────────
const WATCHED: StepTemplate[] = [
  { id: "Q23-ready", standing: [], description: "ready", host: "target", phase: "qa", cmds: [["echo", "ready"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "stage" },
  { id: "Q32-soak-gate", standing: [], description: "watch", host: "target", phase: "qa", notBefore: { afterStep: "Q23-ready", hours: 6 }, cmds: [["echo", "{readyIso}"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "stage" },
  { id: "C11-ready", standing: [], description: "ready", host: "target", phase: "cutover", cmds: [["echo", "ready"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "prod" },
  { id: "C20-soak-gate", standing: [], description: "watch", host: "target", phase: "cutover", notBefore: { afterStep: "C11-ready", hours: 6 }, cmds: [["echo", "{readyIso}"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "prod" },
  { id: "C06-version-tag", standing: [], description: "tag", host: "control", phase: "cutover", onlyFor: "prod", cmds: [["echo", "C06-version-tag"]], expectExit: 0, receipts: [], irreversible: false },
];

describe("watch steps, prod-only steps and the recovery decision", () => {
  test("a failed stage check stops instead of auto-resuming a pending watch", async () => {
    const f = fixture("stage");
    const steps: StepTemplate[] = [
      { id: "Q13-check", standing: [], description: "check", host: "target", phase: "qa", cmds: [["echo", "Q13-check"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "stage" },
      ...WATCHED,
    ];
    const d = fakeDeps({ fail: new Set(["Q13-check"]) });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], d.deps, steps)).toBe(1);
    const j = JSON.parse(readFileSync(join(f.journalRoot, "stage", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
    expect(j.status).toBe("failed");
    expect(j.stopReason?.kind).toBe("failed");
    expect(j.pausedUntil).toBeUndefined();
    expect(j.steps["Q32-soak-gate"]).toBeUndefined();
  });
  test("a watch step waits for READY + 6 h, prints when it becomes runnable, and --run resumes it then", async () => {
    const f = fixture("stage");
    const early = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], early.deps, WATCHED)).toBe(3);
    expect(early.ran).toEqual(["Q23-ready"]);
    expect(early.logs.join("\n")).toContain("Q32-soak-gate becomes runnable at 2026-10-08T18:00:00.000Z");
    // red control: still early, a resume does not run it either.
    const again = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", "20261008T120000Z"], again.deps, WATCHED)).toBe(3);
    expect(again.ran).toEqual([]);
    const later = fakeDeps();
    later.deps.now = () => new Date("2026-10-08T18:00:01Z");
    const seen: string[] = [];
    const exec = later.deps.exec;
    later.deps.exec = async (h, r, o, e) => { seen.push(r); return exec(h, r, o, e); };
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", "20261008T120000Z"], later.deps, WATCHED)).toBe(0);
    expect(seen[0]).toContain("2026-10-08T12:00:00.000Z");
    const j = JSON.parse(readFileSync(join(f.journalRoot, "stage", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
    expect(j.status).toBe("passed");
    expect(j.steps["C06-version-tag"]!.status).toBe("skipped");
    expect(j.steps["C06-version-tag"]!.skipped).toBe("stage");
    expect(j.recovery?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a prod-only step runs on prod; a stage journal with it skipped still satisfies SP.8", async () => {
    const s = fixture("stage");
    const st = fakeDeps();
    st.deps.now = () => new Date("2026-10-08T12:00:00Z");
    await runRelease(["--target", s.targetFile, "--go", s.goFile, "--journal-root", s.journalRoot], st.deps, WATCHED);
    const st2 = fakeDeps();
    st2.deps.now = () => new Date("2026-10-08T19:00:00Z");
    expect(await runRelease(["--target", s.targetFile, "--go", s.goFile, "--journal-root", s.journalRoot, "--run", "20261008T120000Z"], st2.deps, WATCHED)).toBe(0);
    expect(st2.ran).toEqual(["Q32-soak-gate"]);
    const p = fixture("prod");
    const preDir = await greenPreflight(p, WATCHED, join(s.journalRoot, "stage", "20261008T120000Z"), "2026-10-08T19:00:00Z");
    const pr = fakeDeps();
    pr.deps.now = () => new Date("2026-10-08T19:00:00Z");
    expect(await runRelease(["--target", p.targetFile, "--go", p.goFile, "--journal-root", p.journalRoot, "--stage-journal", join(s.journalRoot, "stage", "20261008T120000Z"), "--after-preflight", preDir], pr.deps, WATCHED)).toBe(3);
    expect(pr.ran).toEqual(["C11-ready"]);
    const pr2 = fakeDeps();
    pr2.deps.now = () => new Date("2026-10-09T02:00:00Z");
    expect(await runRelease(["--target", p.targetFile, "--go", p.goFile, "--journal-root", p.journalRoot, "--stage-journal", join(s.journalRoot, "stage", "20261008T120000Z"), "--run", "20261008T190000Z"], pr2.deps, WATCHED)).toBe(0);
    expect(pr2.ran).toEqual(["C20-soak-gate", "C06-version-tag"]);
  });

  test("a watchHours wait takes the target's watch length: READY + 37 h, not + 6 h", async () => {
    const steps: StepTemplate[] = WATCHED.map((s) => (s.id === "Q32-soak-gate" ? { ...s, notBefore: { afterStep: "Q23-ready", hours: "watchHours" } } : s));
    // A graded watch at the derived length, as production runs it.
    const f = fixture("stage", { watchHours: 37, watchSessions: "graded" });
    const early = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], early.deps, steps)).toBe(3);
    expect(early.logs.join("\n")).toContain("Q32-soak-gate becomes runnable at 2026-10-10T01:00:00.000Z");
    expect(early.logs.join("\n")).toContain("+ 37 h");
    // red control: READY + 6 h is no longer enough.
    const six = fakeDeps();
    six.deps.now = () => new Date("2026-10-08T18:00:01Z");
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", "20261008T120000Z"], six.deps, steps)).toBe(3);
    expect(six.ran).toEqual([]);
    const later = fakeDeps();
    later.deps.now = () => new Date("2026-10-10T01:00:01Z");
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", "20261008T120000Z"], later.deps, steps)).toBe(0);
    expect(later.ran).toEqual(["Q32-soak-gate"]);
  });

  test("the committed stage target soaks 30 minutes (owner, 2026-10-14)", async () => {
    const steps: StepTemplate[] = WATCHED.map((s) => (s.id === "Q32-soak-gate" ? { ...s, notBefore: { afterStep: "Q23-ready", hours: "watchHours" } } : s));
    const f = fixture("stage");
    const early = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], early.deps, steps)).toBe(3);
    expect(early.logs.join("\n")).toContain("Q32-soak-gate becomes runnable at 2026-10-08T12:30:00.000Z");
    // red control: one second before READY + 30 min nothing runs.
    const before = fakeDeps();
    before.deps.now = () => new Date("2026-10-08T12:29:59Z");
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", "20261008T120000Z"], before.deps, steps)).toBe(3);
    expect(before.ran).toEqual([]);
    const later = fakeDeps();
    later.deps.now = () => new Date("2026-10-08T12:30:01Z");
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", "20261008T120000Z"], later.deps, steps)).toBe(0);
    expect(later.ran).toEqual(["Q32-soak-gate"]);
  });

  test("red: a release runbook with no recovery decision refuses before anything runs (SC.1)", async () => {
    const f = fixture("stage");
    const a = fakeDeps({ recovery: null });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, WATCHED)).toBe(2);
    expect(a.ran).toEqual([]);
    expect(a.logs.join("\n")).toContain("SC.1");
  });
});

// ── stage run liveness (issue 1555): a stop reason and one notification per invocation ──
describe("stage run liveness (issue 1555)", () => {
  const RUN = "20261008T120000Z";
  const runJson = (f: ReturnType<typeof fixture>) => JSON.parse(readFileSync(join(f.journalRoot, "stage", RUN, "run.json"), "utf8")) as RunJournal;

  test("a failed stage run records stopReason failed and notifies once with the run, the step, the kind and the resume command", async () => {
    const f = fixture();
    const a = fakeDeps({ fail: new Set(["T2"]), receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, TINY)).toBe(1);
    const j = runJson(f);
    expect(j.stopReason).toMatchObject({ kind: "failed", step: "T2", notified: true });
    expect(j.stopReason!.resume).toContain(`--run ${RUN} --from T2`);
    expect(a.notified).toHaveLength(1);
    expect(a.notified[0]).toMatchObject({ runTs: RUN, step: "T2", kind: "failed", resume: j.stopReason!.resume, release: RELEASE, target: "stage" });
  });

  test("a checkResume refusal records stopReason refused in run.json and notifies once, naming the first step that is not ok", async () => {
    const f = fixture();
    await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], fakeDeps({ fail: new Set(["T1"]), receipt: "{}" }).deps, TINY);
    const r = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", RUN, "--from", "T3"], r.deps, TINY)).toBe(2);
    expect(r.ran).toEqual([]);
    const j = runJson(f);
    expect(j.stopReason).toMatchObject({ kind: "refused", step: "T1" });
    expect(j.stopReason!.detail).toContain("--from T3 skips steps that are not ok: T1");
    expect(r.notified).toHaveLength(1);
    expect(r.notified[0]).toMatchObject({ runTs: RUN, step: "T1", kind: "refused" });
    expect(r.notified[0]!.resume).toContain(`--run ${RUN} --from T1`);
  });

  test("a notBefore pause records stopReason paused and pausedUntil = the anchor's endedAt + the step's hours; a resume clears them", async () => {
    const f = fixture("stage");
    const early = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], early.deps, WATCHED)).toBe(3);
    const j = runJson(f);
    expect(j.stopReason).toMatchObject({ kind: "paused", step: "Q32-soak-gate" });
    expect(j.pausedUntil).toBe(new Date(Date.parse(j.steps["Q23-ready"]!.endedAt!) + 6 * 3_600_000).toISOString());
    expect(j.pausedUntil).toBe("2026-10-08T18:00:00.000Z");
    expect(early.notified).toHaveLength(1);
    expect(early.notified[0]).toMatchObject({ runTs: RUN, step: "Q32-soak-gate", kind: "paused" });
    expect(early.notified[0]!.resume).toContain(`--run ${RUN} --from Q32-soak-gate`);
    // The resume does not repeat the label check: no labelled issue now, and the run still goes on.
    const later = fakeDeps({ answers: { "gh issue list --label": { code: 0, stdout: "[]" } } });
    later.deps.now = () => new Date("2026-10-08T18:00:01Z");
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", RUN], later.deps, WATCHED)).toBe(0);
    const j2 = runJson(f);
    expect(j2.pausedUntil).toBeUndefined();
    expect(j2.stopReason).toMatchObject({ kind: "passed" });
    expect(later.notified.map((e) => e.kind)).toEqual(["passed"]);
  });

  test("a passed stage run records stopReason passed and notifies once with its last step and the rc command", async () => {
    const f = fixture();
    const a = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, TINY)).toBe(0);
    expect(runJson(f).stopReason).toMatchObject({ kind: "passed", step: "T3" });
    expect(a.notified).toHaveLength(1);
    expect(a.notified[0]).toMatchObject({ runTs: RUN, step: "T3", kind: "passed" });
    expect(a.notified[0]!.resume).toContain(`tag.ts rc --release ${RELEASE} --commit ${SHA}`);
  });

  test("a notifier that cannot post records notified false with the reason; the exit code does not change", async () => {
    const f = fixture();
    const a = fakeDeps({ receipt: "{}" });
    a.deps.notify = async () => ({ notified: false, reason: "gh issue list exited 1" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, TINY)).toBe(0);
    expect(runJson(f).stopReason).toMatchObject({ kind: "passed", notified: false, notifiedReason: "gh issue list exited 1" });
    const b = fakeDeps({ receipt: "{}" });
    b.deps.notify = async () => { throw new Error("boom"); };
    const g = fixture();
    expect(await runRelease(["--target", g.targetFile, "--go", g.goFile, "--journal-root", g.journalRoot], b.deps, TINY)).toBe(0);
    expect(runJson(g).stopReason).toMatchObject({ kind: "passed", notified: false });
  });

  test("HTTP 402 / 'Insufficient account funds' marks the step blocked: one blocked notification when it ends, exec once, the run goes on", async () => {
    expect(classifyBlocked("error: Insufficient account funds [server_error, HTTP 402]")).toContain("unfunded");
    expect(classifyBlocked("HTTP 402 Payment Required")).toBeDefined();
    // red controls: other failures are not blocked.
    expect(classifyBlocked("HTTP 429 Too Many Requests")).toBeUndefined();
    expect(classifyBlocked("exit 1, HTTP 4020 bytes")).toBeUndefined();
    const f = fixture();
    const a = fakeDeps({ fail: new Set(["T1"]), receipt: "{}", out: "eval: Insufficient account funds [server_error, HTTP 402]\n" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, TINY)).toBe(1);
    expect(a.ran.filter((id) => id === "T1")).toHaveLength(1);
    expect(a.ran).toEqual(["T1", "T2", "T3"]);
    const j = runJson(f);
    expect(j.steps.T1!.cause).toBe("blocked");
    expect(j.steps.T1!.error).toContain("blocked: inference account unfunded");
    // red control: the steps that passed with the same output are not blocked.
    expect(j.steps.T2!.cause).toBeUndefined();
    const blocked = a.notified.filter((e) => e.kind === "blocked");
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ runTs: RUN, step: "T1" });
    expect(blocked[0]!.resume).toContain("--from T1");
    // The blocked notification comes when T1 ends, before the run's own stop.
    expect(a.notified.map((e) => e.kind)).toEqual(["blocked", "failed"]);
  });

  test("on a fake clock advanced 3 minutes during one step, heartbeatAt is written every 60 s with the driver", async () => {
    const f = fixture();
    const a = fakeDeps({ receipt: "{}" });
    let clock = Date.parse("2026-10-08T12:00:00Z");
    a.deps.now = () => new Date(clock);
    const beats: { ms: number; fn: () => void }[] = [];
    let stopped = 0;
    a.deps.every = (ms, fn) => { beats.push({ ms, fn }); return () => { stopped++; }; };
    const seen: (string | undefined)[] = [];
    const exec = a.deps.exec;
    a.deps.exec = async (h, r, o, e, t) => {
      if (r.includes(".step-T2")) {
        for (let i = 0; i < 3; i++) {
          clock += 60_000;
          beats.at(-1)!.fn();
          seen.push(runJson(f).heartbeatAt);
        }
      }
      return exec(h, r, o, e, t);
    };
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, TINY)).toBe(0);
    expect(beats.every((b) => b.ms === 60_000)).toBe(true);
    expect(stopped).toBe(beats.length);
    expect(new Set(seen).size).toBeGreaterThanOrEqual(2);
    expect(seen).toEqual(["2026-10-08T12:01:00.000Z", "2026-10-08T12:02:00.000Z", "2026-10-08T12:03:00.000Z"]);
    expect(runJson(f).driver?.pid).toBe(process.pid);
  });

  test("a new stage run refuses (exit 2) before any step unless exactly one open issue carries release:<release>; one lets it start", async () => {
    for (const answer of [{ code: 0, stdout: "[]" }, { code: 0, stdout: '[{"number":1},{"number":2}]' }, { code: 1, stdout: "" }]) {
      const f = fixture();
      const seen: string[] = [];
      const a = fakeDeps({ answers: { "gh issue list --label": answer } });
      const collect = a.deps.collect;
      a.deps.collect = async (h, r) => { seen.push(r); return collect(h, r); };
      expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, TINY)).toBe(2);
      expect(a.ran).toEqual([]);
      expect(seen.join("\n")).toContain(`gh issue list --label release:${RELEASE} --state open --json number`);
      expect(a.logs.join("\n")).toContain(`release:${RELEASE}`);
      expect(a.logs.join("\n")).toContain("policy section 6");
      // No journal exists, so the refusal is written to refused-<ts>.json, and notified once.
      expect(existsSync(join(f.journalRoot, "stage", RUN))).toBe(false);
      const refused = JSON.parse(readFileSync(join(f.journalRoot, "stage", `refused-${RUN}.json`), "utf8"));
      expect(refused).toMatchObject({ kind: "refused" });
      expect(a.notified).toHaveLength(1);
      expect(a.notified[0]).toMatchObject({ kind: "refused" });
    }
    const f = fixture();
    const one = fakeDeps({ receipt: "{}", answers: { "gh issue list --label": { code: 0, stdout: '[{"number":1555}]' } } });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], one.deps, TINY)).toBe(0);
    expect(one.ran).toEqual(["T1", "T2", "T3"]);
  });

  test("production gets no notifier, heartbeat or stop reason", async () => {
    const p = fixture("prod");
    const stageDir = await passedStage(TINY);
    const preDir = await greenPreflight(p, TINY, stageDir);
    const run = fakeDeps({ receipt: "{}" });
    let beats = 0;
    run.deps.every = () => { beats++; return () => {}; };
    expect(await runRelease(["--target", p.targetFile, "--go", p.goFile, "--journal-root", p.journalRoot, "--stage-journal", stageDir, "--after-preflight", preDir], run.deps, TINY)).toBe(0);
    expect(run.notified).toEqual([]);
    expect(beats).toBe(0);
    const j = JSON.parse(readFileSync(join(p.journalRoot, "prod", RUN, "run.json"), "utf8")) as RunJournal;
    expect(j.stopReason).toBeUndefined();
    expect(j.heartbeatAt).toBeUndefined();
  });
});

describe("release tags (tag.ts rc after stage, C06-version-tag)", () => {
  test("rc: the stage journal must have passed, for this release, on the squash commit's tree (D70)", () => {
    expect(rcStageProblems(journal(), "v0.6.0", TREE)).toEqual([]);
    expect(rcStageProblems(undefined, "v0.6.0", TREE).join()).toContain("no stage run journal");
    expect(rcStageProblems(journal(), "v0.6.0", OTHER_TREE).join()).toContain("is not this commit's tree");
    expect(rcStageProblems(journal({ tree: undefined }), "v0.6.0", TREE).join()).toContain("records no tree");
    expect(rcStageProblems(journal({ rmEnv: "prod" }), "v0.6.0", TREE).join()).toContain("not a stage run");
    expect(rcStageProblems(journal(), "v0.6.1", TREE).join()).toContain("not v0.6.1");
    const failed = journal();
    failed.steps["C05-migrate"]!.status = "failed";
    expect(rcStageProblems(failed, "v0.6.0", TREE).join()).toContain("did not pass");
  });

  test("the next rc number follows the existing tags; rc tags at a commit are found", () => {
    expect(nextRcTag("v0.6.0", [])).toBe("v0.6.0-rc.0");
    expect(nextRcTag("v0.6.0", ["v0.6.0-rc.0", "v0.6.0-rc.2", "v0.5.4-rc.7", "v0.6.0"])).toBe("v0.6.0-rc.3");
    expect(rcTagsAt("v0.6.0", ["v0.6.0-rc.1", "v0.6.0", "v0.6.01-rc.1"])).toEqual(["v0.6.0-rc.1"]);
    // red control: another release's rc never counts.
    expect(nextRcTag("v0.6.0", ["v0.6.1-rc.4"])).toBe("v0.6.0-rc.0");
  });

  // ci-reduction part 10: tag.ts rc reads the commit's CI, as P.ci does.
  describe("tag.ts rc reads CI", () => {
    const green = GREEN_CI.split("\n");
    test("green runs on the rc commit allow the tag", () => {
      expect(rcCiProblems(SHA, green, undefined)).toEqual([]);
    });
    test("red control: a red integration run refuses, naming it", () => {
      const red = green.map((l) => (l.startsWith("integration\t") ? "integration\tcompleted\tfailure" : l));
      expect(rcCiProblems(SHA, red, undefined)).toEqual([`${SHA.slice(0, 12)}: integration concluded failure`]);
    });
    test("red control: a pending run refuses, naming it, even with a green stage commit of the same tree", () => {
      const pending = [...green, "integration-smoke-2\tin_progress\tnull"];
      const stage = { commit: OTHER_SHA.replace(/^0/, "1"), sameTree: true, runs: green };
      expect(rcCiProblems(SHA, pending, stage)).toEqual([`${SHA.slice(0, 12)}: integration-smoke-2 is in_progress`]);
    });
    test("a commit with no run yet passes on the stage commit's green runs for the same tree", () => {
      const sc = "1".repeat(40);
      expect(rcCiProblems(SHA, [], { commit: sc, sameTree: true, runs: green })).toEqual([]);
      // red controls: another tree, a red stage commit, or no stage commit refuses.
      expect(rcCiProblems(SHA, [], { commit: sc, sameTree: false, runs: green })[0]).toContain("has another tree");
      expect(rcCiProblems(SHA, [], { commit: sc, sameTree: true, runs: green.map((l) => l.replace("success", "failure")) }).length).toBeGreaterThan(0);
      expect(rcCiProblems(SHA, [], undefined)[0]).toContain("no check run yet");
      expect(rcCiProblems(SHA, undefined, undefined)[0]).toContain("could not read");
    });
    test("tag.ts and preflight read check runs with the one shared gh call", () => {
      expect(checkRunsGhArgs(SHA).join(" ")).toBe(`api repos/{owner}/{repo}/commits/${SHA}/check-runs?per_page=100 --paginate --jq .check_runs[] | "\\(.name)\\t\\(.status)\\t\\(.conclusion)"`);
      const tag = readFileSync(join(import.meta.dir, "../../release/tag.ts"), "utf8");
      const pre = readFileSync(join(import.meta.dir, "../../release/preflight.ts"), "utf8");
      for (const src of [tag, pre]) expect(src).toContain(`import { checkRuns as readCheckRuns, ciProblems`);
    });
  });
});

describe("schedule parity (C23-subject-spacing)", () => {
  const close = "2026-10-08T12:00:00.000Z";
  const base = [{ id: "s1", subject: "eth", state: "collecting", window_closes_at: close }];
  test("24 h epochs, an on-time publish, a :30 regime cron and a live sweep pass", () => {
    expect(epochProblems([{ id: "eth", epoch_duration_seconds: 86400 }])).toEqual([]);
    expect(epochProblems([{ id: "eth", epoch_duration_seconds: 21600 }]).length).toBe(1);
    expect(inFlightProblems(base, [{ id: "s1", state: "published", window_closes_at: close, published_at: "2026-10-08T12:10:00.000Z", judging_duration_seconds: 900 }])).toEqual([]);
    expect(regimeCronProblems("30 */3 * * *", "0 */3 * * *")).toEqual([]);
    expect(paritySweep({ status: "succeeded", secs: 21.5 })).toEqual({ problems: [], detail: "last parity sweep succeeded in 21.5 s" });
  });
  test("red: a short epoch, a moved close, a late or missing publish, a :00 cron, a dead sweep", () => {
    expect(epochProblems([{ id: "eth", epoch_duration_seconds: 900 }]).length).toBe(1);
    expect(inFlightProblems(base, []).join()).toContain("gone");
    expect(inFlightProblems(base, [{ id: "s1", state: "collecting", window_closes_at: close, published_at: null, judging_duration_seconds: 900 }]).join()).toContain("not published");
    expect(inFlightProblems(base, [{ id: "s1", state: "published", window_closes_at: "2026-10-08T11:00:00.000Z", published_at: "2026-10-08T11:05:00.000Z", judging_duration_seconds: 900 }]).join()).toContain("close moved");
    expect(inFlightProblems(base, [{ id: "s1", state: "published", window_closes_at: close, published_at: "2026-10-08T14:00:00.000Z", judging_duration_seconds: 900 }]).join()).toContain("120 min after");
    expect(regimeCronProblems("0 */3 * * *", "0 */3 * * *").length).toBe(1);
    expect(paritySweep({ status: "dead", secs: 240 }).problems.length).toBe(1);
  });
  test("the parity sweep is scheduled exactly once, daily at 04:47 UTC (issue 1375)", () => {
    expect(paritySweepScheduleProblems(["47 4 * * *"])).toEqual([]);
    expect(paritySweepScheduleProblems(["20 * * * *"]).join()).toContain("not once");
    expect(paritySweepScheduleProblems(["20 * * * *", "47 4 * * *"]).length).toBe(1);
    expect(paritySweepScheduleProblems([]).length).toBe(1);
  });
  test("deferred (stage's 15-minute watch): a still-collecting in-flight session passes; graded fails it", () => {
    const collecting = [{ id: "s1", state: "collecting", window_closes_at: close, published_at: null, judging_duration_seconds: 900 }];
    expect(inFlightProblemsFor("deferred", base, collecting)).toEqual([]);
    expect(inFlightProblemsFor("graded", base, collecting).join()).toContain("not published");
  });
  test("red: deferred still fails a gone session and a moved close", () => {
    expect(inFlightCloseProblems(base, []).join()).toContain("gone");
    expect(inFlightCloseProblems(base, [{ id: "s1", state: "collecting", window_closes_at: "2026-10-08T13:00:00.000Z", published_at: null, judging_duration_seconds: 900 }]).join()).toContain("close moved");
    expect(inFlightCloseProblems(base, [{ id: "s1", state: "collecting", window_closes_at: null, published_at: null, judging_duration_seconds: 900 }]).join()).toContain("close moved");
  });
  test("--sessions: absent is graded; an unknown value refuses", () => {
    expect(parseSessionsFlag(undefined)).toBe("graded");
    expect(parseSessionsFlag("deferred")).toBe("deferred");
    expect(parseSessionsFlag("")).toHaveProperty("error");
    expect(parseSessionsFlag("skip")).toHaveProperty("error");
  });
});

describe("the postgres URL guard (C19-host-guards)", () => {
  test("C19-host-guards scans the home only: no retired checkout, no legacy argument", () => {
    const t = loadTarget(join(targetsDir, "prod.json"));
    const r = renderStep(RELEASE_STEPS.find((s) => s.id === "C19-host-guards")!, t, templateValues(t, SHA, "20261008T000000Z"));
    expect(r.remote).toContain(`bun scripts/release/host-guards.ts --instance ${t.instance} --receipt-dir`);
    expect(r.remote).not.toMatch(/--legacy-retired|-retired/);
  });
  test("a world-readable file with a postgres password is found; a 0600 one is not", () => {
    expect(exposesPostgresUrl(0o100644, "MIGRATE_DATABASE_URL=postgresql://doadmin:pw@h/d")).toBe(true);
    expect(exposesPostgresUrl(0o100600, "MIGRATE_DATABASE_URL=postgresql://doadmin:pw@h/d")).toBe(false);
    expect(exposesPostgresUrl(0o100644, "url=postgres://h:5432/d")).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "release-scan-"));
    writeFileSync(join(dir, "open.env"), "U=postgres://a:b@h/d\n", { mode: 0o644 });
    writeFileSync(join(dir, "closed.env"), "U=postgres://a:b@h/d\n", { mode: 0o600 });
    // red control: inside a 0700 directory even a 0644 file is not exposed.
    chmodSync(dir, 0o700);
    expect(scanForPostgresUrls([dir])).toEqual([]);
    // Opened up, the world-readable file is found, if this machine's tmpdir is itself traversable by others.
    chmodSync(dir, 0o755);
    const tmpTraversable = tmpdir().split("/").reduce<{ p: string; ok: boolean }>((acc, part) => {
      const p = part === "" ? "/" : join(acc.p, part);
      return { p, ok: acc.ok && (statSync(p).mode & 0o001) !== 0 };
    }, { p: "/", ok: true }).ok;
    if (tmpTraversable) expect(scanForPostgresUrls([dir])).toEqual([join(dir, "open.env")]);
  });
  test("a path is exposed only when every directory above it lets others traverse it", () => {
    expect(othersCanTraverse([0o40755, 0o41777, 0o40755])).toBe(true);
    // red controls: a 0700 home (prod's /root) or a 0750 home (stage-2) hides everything below it.
    expect(othersCanTraverse([0o40755, 0o40700, 0o40755])).toBe(false);
    expect(othersCanTraverse([0o40755, 0o40750, 0o40755])).toBe(false);
  });
});

describe("C20-soak-gate's attendance threshold is target data, not a template change", () => {
  const targetsDir = join(import.meta.dir, "../../release/targets");
  const w1 = RELEASE_STEPS.find((s) => s.id === "C20-soak-gate")!;
  const render = (name: string) => {
    const t = loadTarget(join(targetsDir, `${name}.json`));
    return renderStep(w1, t, templateValues(t, "a".repeat(40), "20261008T000000Z", "2026-10-08T00:00:00.000Z")).remote;
  };
  test("prod keeps the gate's default 0.5; stage passes 0.4, because external members never file against stage", () => {
    expect(render("prod")).toContain("--min-attendance 0.5");
    expect(render("stage")).toContain("--min-attendance 0.4");
  });
  test("red control: a threshold outside (0, 1] refuses the target file", () => {
    const raw = JSON.parse(readFileSync(join(targetsDir, "stage.json"), "utf8"));
    expect("errors" in validateTarget("stage", raw)).toBe(false);
    raw.watchMinAttendance = 0;
    expect("errors" in validateTarget("stage", raw)).toBe(true);
    raw.watchMinAttendance = 1.5;
    expect("errors" in validateTarget("stage", raw)).toBe(true);
  });
});


// P02-host-identity proves every ~/.env key the cutover needs before C05-migrate starts it:
// production's /root/.env once lacked rm_owner, and a run that migrated and
// then refused at C07-env-rewrite would have stopped mid-cutover. The runbook uses
// rm_owner only; no release step reads doadmin (D61 amendment, owner, 2026-10-08).
describe("the cutover's ~/.env keys are proven at P02-host-identity, before the first irreversible step", () => {
  const ENV_PATH = "/root/.env";
  const SECRET = "Sup3r-s3cret-value";

  test("a non-empty rm_owner line passes", () => {
    expect(preCutoverKeyProblems({ rm_owner: SECRET, RM_CREDENTIALS: "/root/.config/robotmoney/credential.json" }, ENV_PATH)).toEqual([]);
  });

  test("red: rm_owner missing, empty or blank refuses, naming the key, the file and the fix; doadmin alone does not satisfy it", () => {
    for (const env of [{}, { doadmin: SECRET }, { rm_owner: "" }, { rm_owner: "   " }]) {
      const problems = preCutoverKeyProblems(env, ENV_PATH);
      expect(problems.length, JSON.stringify(env)).toBe(1);
      expect(problems[0]).toContain("rm_owner");
      expect(problems[0]).toContain(ENV_PATH);
      expect(problems[0]).toContain("bun run role-passwords --target <target>");
    }
  });

  test("a refusal never holds a value", () => {
    for (const env of [{ doadmin: SECRET }, { rm_owner: "", doadmin: SECRET }]) {
      expect(preCutoverKeyProblems(env, ENV_PATH).join("\n")).not.toContain(SECRET);
    }
  });

  test("no release step reads doadmin, and R6.2b (enable-owner-login) is gone", () => {
    expect(stepIds()).not.toContain("R6.2b");
    // Stage's own preparation (Q04-role-passwords) sets the stage database's roles through its disposable doadmin; production skips it.
    for (const s of RELEASE_STEPS.filter((x) => x.onlyFor !== "stage")) {
      for (const c of s.cmds) expect(c.join(" "), s.id).not.toMatch(/doadmin|enable-owner-login|role-passwords/);
    }
    expect(RELEASE_STEPS.filter((s) => s.cmds.some((c) => /doadmin|role-passwords/.test(c.join(" ")))).map((s) => [s.id, s.onlyFor])).toEqual([["Q04-role-passwords", "stage"]]);
    const ids = stepIds();
    for (const [key, writer] of Object.entries(RUN_WRITTEN_KEYS)) expect(ids, key).toContain(writer);
  });

  /** The index of the step that checks the pre-cutover keys: host-identity with --confirm-target. `from` picks a target's family: Q (stage) or P and C (production). */
  const keyCheckIndex = (steps: readonly StepTemplate[], from = 0) =>
    steps.findIndex((s, i) => i >= from && s.cmds.some((c) => c.includes("scripts/release/host-identity.ts") && c.includes("--confirm-target")));
  const firstIrreversible = (steps: readonly StepTemplate[], from = 0) => steps.findIndex((s, i) => i >= from && s.irreversible);
  /** Whether the key check precedes the first irreversible step, in the family that starts at `from` (0 is stage's, the first P step is production's). */
  const keysCheckedFirst = (steps: readonly StepTemplate[], from = 0) => {
    const check = keyCheckIndex(steps, from);
    return check >= 0 && check < firstIrreversible(steps, from);
  };
  const prodStart = (steps: readonly StepTemplate[]) => steps.findIndex((s) => s.id === "P01-checkout");

  test("every precondition check precedes the first irreversible step: Q07-host-identity before Q18-migrate, P02-host-identity before C05-migrate", () => {
    expect(RELEASE_STEPS[keyCheckIndex(RELEASE_STEPS)]?.id).toBe("Q07-host-identity");
    expect(RELEASE_STEPS[firstIrreversible(RELEASE_STEPS)]?.id).toBe("Q18-migrate");
    expect(keysCheckedFirst(RELEASE_STEPS)).toBe(true);
    const p = prodStart(RELEASE_STEPS);
    expect(RELEASE_STEPS[keyCheckIndex(RELEASE_STEPS, p)]?.id).toBe("P02-host-identity");
    expect(RELEASE_STEPS[firstIrreversible(RELEASE_STEPS, p)]?.id).toBe("C05-migrate");
    expect(keysCheckedFirst(RELEASE_STEPS, p)).toBe(true);
    // C07-env-rewrite and Q19-env-rewrite, the defence-in-depth check, need only keys the host-identity step checked or the run wrote.
    for (const key of D61_REQUIRED_KEYS) expect(PRE_CUTOVER_REQUIRED_KEYS.includes(key) || key in RUN_WRITTEN_KEYS, key).toBe(true);
    for (const id of ["Q07-host-identity", "P02-host-identity"]) {
      const step = RELEASE_STEPS.find((s) => s.id === id)!;
      expect(step.description).toContain("rm_owner logs in");
      expect(step.description).toContain("RM_CREDENTIALS");
      expect(step.description).not.toContain("R6.2a");
    }
  });

  test("red: host-identity moved after the migrate, or without --confirm-target, fails the order check in each family", () => {
    for (const [identity, migrate, fromId] of [["Q07-host-identity", "Q18-migrate", "Q01-lockfile"], ["P02-host-identity", "C05-migrate", "P01-checkout"]] as const) {
      const from = RELEASE_STEPS.findIndex((s) => s.id === fromId);
      const step = RELEASE_STEPS.find((s) => s.id === identity)!;
      const without = RELEASE_STEPS.filter((s) => s.id !== identity);
      const at = without.findIndex((s) => s.id === migrate);
      const fromWithout = without.findIndex((s) => s.id === fromId);
      expect(from).toBeGreaterThanOrEqual(0);
      expect(keysCheckedFirst([...without.slice(0, at + 1), step, ...without.slice(at + 1)], fromWithout)).toBe(false);
      const noConfirm = { ...step, cmds: [step.cmds[0]!.filter((a, i, all) => a !== "--confirm-target" && all[i - 1] !== "--confirm-target")] };
      expect(keysCheckedFirst(RELEASE_STEPS.map((s) => (s.id === identity ? noConfirm : s)), from)).toBe(false);
    }
  });

  // The real script, end to end, against an unreachable database: the key
  // refusal and the rm_owner login failure print key names, never a value.
  describe("host-identity.ts prints key names, never values", () => {
    const OWNER = "owner-Pw-9f3a1c";
    const ADMIN = "admin-Pw-7b2e4d";
    function run(envText: string): { out: string; receipt: string; code: number | null } {
      const work = mkdtempSync(join(tmpdir(), "rm-host-identity-"));
      const home = join(work, "home");
      const repo = join(work, "repo");
      const receipts = join(work, "receipts");
      for (const d of [home, repo]) spawnSync("mkdir", ["-p", d]);
      writeFileSync(join(home, ".env"), envText, { mode: 0o600 });
      const vcs = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
      vcs("init", "-q");
      vcs("commit", "-q", "--allow-empty", "-m", "x");
      const sha = vcs("rev-parse", "HEAD").stdout.trim();
      const env: Record<string, string> = { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8", RM_ENV: "prod" };
      const r = spawnSync("bun", [join(repoRoot, "scripts/release/host-identity.ts"), "--commit", sha, "--confirm-target", "127.0.0.1:1/rm", "--receipt-dir", receipts],
        { cwd: repo, env, encoding: "utf8", timeout: 60_000 });
      let receipt = "";
      try { receipt = readFileSync(join(receipts, "host-identity.json"), "utf8"); } catch { /* none */ }
      return { out: `${r.stdout}\n${r.stderr}`, receipt, code: r.status };
    }
    const conn = "host=127.0.0.1\nport=1\ndatabase=rm\nsslmode=disable\nrm_readonly=ro-Pw-1\n";
    const clean = (x: { out: string; receipt: string }) => {
      for (const v of [OWNER, ADMIN, encodeURIComponent(OWNER), encodeURIComponent(ADMIN)]) {
        expect(x.out).not.toContain(v);
        expect(x.receipt).not.toContain(v);
      }
    };

    test("red: rm_owner missing refuses, naming rm_owner and the fix; a doadmin line is not read and never prints", () => {
      const x = run(`${conn}doadmin=${ADMIN}\n`);
      expect(x.code).toBe(1);
      expect(x.out).toMatch(/REFUSE: .*has no non-empty rm_owner.*; run `bun run role-passwords --target <target>` first/);
      expect(x.receipt).toContain(`"ownerLogin": "not-tried"`);
      clean(x);
    }, 60_000);

    test("red: an empty rm_owner line refuses like a missing one", () => {
      const x = run(`${conn}rm_owner=\n`);
      expect(x.out).toMatch(/REFUSE: .*has no non-empty rm_owner/);
      expect(x.receipt).toContain(`"ownerLogin": "not-tried"`);
      clean(x);
    }, 60_000);

    test("rm_owner present: no key refusal; the login is tried, and its failure names role-passwords for the target and holds no password", () => {
      const x = run(`${conn}rm_owner=${OWNER}\n`);
      expect(x.out).not.toMatch(/non-empty rm_owner line/);
      expect(x.out).toContain("REFUSE: rm_owner login: rm_owner cannot log in; run `bun run role-passwords --target prod` first");
      expect(x.receipt).toContain(`"ownerLogin": "failed"`);
      clean(x);
    }, 60_000);
  });
});

// ── the preflight (--preflight, alias --dry-run): every check green, nothing live changes ──
describe("preflight", () => {
  const LANES: StepTemplate[] = [
    { id: "A1", standing: [], description: "target one", host: "target", phase: "preflight", cmds: [["echo", "A1"]], expectExit: 0, receipts: [], irreversible: false },
    { id: "A2", standing: [], description: "target two", host: "target", phase: "preflight", cmds: [["echo", "A2"]], expectExit: 0, receipts: [], irreversible: false },
    { id: "B1", standing: [], description: "capture", host: "capture", phase: "preflight", cmds: [["echo", "B1"]], expectExit: 0, receipts: [], irreversible: false },
    { id: "K1", standing: [], description: "tag", host: "control", phase: "cutover", cmds: [["echo", "K1"]], expectExit: 0, receipts: [], irreversible: false },
    { id: "X1", standing: [], description: "cutover", host: "target", phase: "cutover", cmds: [["echo", "X1"]], expectExit: 0, receipts: [], irreversible: true },
    { id: "A3", standing: [], description: "after", host: "target", phase: "cutover", cmds: [["echo", "A3"]], expectExit: 0, receipts: [], irreversible: false },
  ];
  // A preflight is production's (D70 as amended 2026-10-15): every test here runs on the prod
  // fixture, with a passed stage run of the same list in the same journal root (P.stage green).
  const prodWithStage = async (steps: readonly StepTemplate[] = LANES) => {
    const f = fixture("prod");
    await passedStage(steps, f.journalRoot);
    return f;
  };
  const preflight = (f: ReturnType<typeof fixture>, deps: RunnerDeps, extra: string[] = [], steps = LANES) =>
    runRelease(["--target", f.targetFile, "--preflight", "--journal-root", f.journalRoot, ...extra], deps, steps);
  const report = (f: ReturnType<typeof fixture>, target = "prod") =>
    JSON.parse(readFileSync(join(f.journalRoot, target, "preflight-20261008T120000Z", "preflight.json"), "utf8")) as { exit: number; checks: { id: string; status: string; detail: string }[] };
  const status = (r: ReturnType<typeof report>, id: string) => r.checks.find((c) => c.id === id)?.status;

  test("the real step list: the preflight runs P01-checkout to P09-coingecko-credit, never the backup, the restore proof or anything after", () => {
    const ids = preflightSteps(RELEASE_STEPS).map((s) => s.id);
    expect(ids).toEqual(["P01-checkout", "P02-host-identity", "P03-install", "P04-capture-checkout", "P05-capture-identity", "P06-capture-install", "P07-state-baseline", "P08-log-baseline", "P08a-site-bundle", "P09-coingecko-credit"]);
    expect(preflightSteps(RELEASE_STEPS).some((s) => s.irreversible)).toBe(false);
    // The one control-machine preflight step reads the bundle store there (web: release); it builds nothing on production.
    expect(preflightSteps(RELEASE_STEPS).filter((s) => s.host === "control").map((s) => s.id)).toEqual(["P08a-site-bundle"]);
    // red control: the cutover's backup is never a preflight step.
    expect(ids).not.toContain("C01-backup");
    expect(ids).not.toContain("C03-restore-proof");
  });

  test("stage has no preflight: --preflight refuses on stage before any check or step", async () => {
    const f = fixture("stage");
    const a = fakeDeps();
    expect(await preflight(f, a.deps)).toBe(2);
    expect(a.ran).toEqual([]);
    expect(a.logs.join("\n")).toContain("refusing --preflight on stage");
    expect(existsSync(join(f.journalRoot, "stage"))).toBe(false);
  });

  test("without a go: runs only the preflight steps, the go is pending, exit 0, no run journal", async () => {
    const f = await prodWithStage();
    const a = fakeDeps();
    expect(await preflight(f, a.deps)).toBe(0);
    // The target lane first, then the capture lane, in the run's order; never a cutover step.
    expect(a.ran).toEqual(["A1", "A2", "B1"]);
    const r = report(f);
    expect(status(r, "P.go")).toBe("pending");
    expect(status(r, "P.recovery")).toBe("green");
    expect(status(r, "P.commit")).toBe("green");
    expect(status(r, "P.ci")).toBe("green");
    expect(status(r, "P.stage")).toBe("green");
    expect(r.checks.find((c) => c.id === "P.lockfile")).toBeUndefined();
    expect(readdirSync(join(f.journalRoot, "prod"))).toEqual(["preflight-20261008T120000Z"]);
  });

  test("with a valid go: the go and the recovery decision are green", async () => {
    const f = await prodWithStage();
    const a = fakeDeps();
    expect(await preflight(f, a.deps, ["--go", f.goFile])).toBe(0);
    expect(status(report(f), "P.go")).toBe("green");
    expect(status(report(f), "P.recovery")).toBe("green");
  });

  test("red: a release runbook with no recovery decision", async () => {
    const f = await prodWithStage();
    expect(await preflight(f, fakeDeps({ recovery: null }).deps, ["--go", f.goFile])).toBe(2);
    expect(status(report(f), "P.recovery")).toBe("red");
  });

  test("red: no CI on the commit, a commit on no origin branch, a dirty control checkout", async () => {
    const f = await prodWithStage();
    const a = fakeDeps({ answers: { "gh api": { code: 0, stdout: "" }, "git branch -r --contains": { code: 0, stdout: "" }, "git status --porcelain": { code: 0, stdout: " M x.ts\n" } } });
    expect(await preflight(f, a.deps)).toBe(2);
    const r = report(f);
    expect(status(r, "P.ci")).toBe("red");
    expect(status(r, "P.origin")).toBe("red");
    expect(status(r, "P.commit")).toBe("red");
  });

  // Issue 1568: the rc squash (OTHER_SHA here) has the QA commit's tree, and its push reruns CI.
  // Production's P.ci then reads the stage journal's commit (SHA), whose CI already passed.
  const PENDING_CI = REQUIRED_CI.map((n) => `${n}\tin_progress\tnull`).join("\n");
  const rcAtOtherSha = (extra: Record<string, { code: number; stdout: string }> = {}) => {
    const a = fakeDeps({ answers: {
      "git rev-parse HEAD": { code: 0, stdout: `${OTHER_SHA}\n` },
      [`commits/${OTHER_SHA}/check-runs`]: { code: 0, stdout: `${PENDING_CI}\n` },
      [`commits/${SHA}/check-runs`]: { code: 0, stdout: `${GREEN_CI}\n` },
      ...extra,
    } });
    const ghReads: string[] = [];
    const collect = a.deps.collect;
    a.deps.collect = async (host, remote) => {
      if (remote.includes("gh api")) ghReads.push(/commits\/([0-9a-f]{40})\/check-runs/.exec(remote)![1]!);
      return collect(host, remote);
    };
    return { ...a, ghReads };
  };

  test("prod: pending CI on the rc commit, green CI on the stage commit with the same tree: P.ci green, naming the stage commit", async () => {
    const f = await prodWithStage();
    const a = rcAtOtherSha();
    expect(await preflight(f, a.deps)).toBe(0);
    const ci = report(f).checks.find((c) => c.id === "P.ci")!;
    expect(ci.status).toBe("green");
    expect(ci.detail).toBe(`CI green on ${SHA} (same tree ${TREE})`);
    expect(status(report(f), "P.stage")).toBe("green");
    expect(a.ghReads).toEqual([OTHER_SHA, SHA]);
  });

  test("prod: the same case with the stage commit on another tree: P.ci red, and that commit's CI is never read", async () => {
    const f = await prodWithStage();
    const a = rcAtOtherSha({ [`${SHA}^{tree}`]: { code: 0, stdout: `${"8".repeat(40)}\n` } });
    expect(await preflight(f, a.deps)).toBe(2);
    const ci = report(f).checks.find((c) => c.id === "P.ci")!;
    expect(ci.status).toBe("red");
    expect(ci.detail).toContain("e2e is in_progress");
    expect(ci.detail).toContain(`has tree ${"8".repeat(40)}, not ${TREE}`);
    expect(a.ghReads).toEqual([OTHER_SHA]);
  });

  test("prod: red CI on both commits keeps P.ci red with both commits' problems", async () => {
    const f = await prodWithStage();
    const a = rcAtOtherSha({ [`commits/${SHA}/check-runs`]: { code: 0, stdout: GREEN_CI.replace("e2e\tcompleted\tsuccess", "e2e\tcompleted\tfailure") } });
    expect(await preflight(f, a.deps)).toBe(2);
    const ci = report(f).checks.find((c) => c.id === "P.ci")!;
    expect(ci.status).toBe("red");
    expect(ci.detail).toContain(`${OTHER_SHA.slice(0, 12)}: `);
    expect(ci.detail).toContain(`${SHA.slice(0, 12)}: e2e concluded failure`);
  });

  test("stage: pending CI on the commit is P.ci red, and no second commit's check runs are read", async () => {
    const s = fixture("stage");
    const stageDir = await passedStage(LANES, s.journalRoot);
    const a = rcAtOtherSha();
    const code = await runPreflight({
      target: loadTarget(s.targetFile), go: undefined, goPath: undefined, stageJournal: stageDir, triage: undefined,
      steps: LANES, ids: LANES.map((x) => x.id), hash: stepListHash(LANES), root: s.journalRoot, runTs: "20261008T130000Z", renderPlan: () => "",
    }, a.deps);
    expect(code).toBe(2);
    const r = JSON.parse(readFileSync(join(s.journalRoot, "stage", "preflight-20261008T130000Z", "preflight.json"), "utf8")) as ReturnType<typeof report>;
    expect(status(r, "P.ci")).toBe("red");
    expect(r.checks.find((c) => c.id === "P.stage")).toBeUndefined();
    expect(a.ghReads).toEqual([OTHER_SHA]);
  });

  test("red: a live release checkout blocks its steps on that host", async () => {
    const f = await prodWithStage();
    const a = fakeDeps({ answers: { "docker ps -q": { code: 0, stdout: "3\n" } } });
    expect(await preflight(f, a.deps)).toBe(2);
    expect(a.ran).toEqual([]);
    const r = report(f);
    expect(status(r, "P.live.target")).toBe("red");
    expect(status(r, "A1")).toBe("blocked");
    expect(status(r, "B1")).toBe("blocked");
  });

  test("red: a target file that still carries a legacy block refuses before any check", async () => {
    const f = fixture("stage", { legacy: { checkout: "/root/rm-stage-legacy", tmuxSession: "stage-driver" } });
    const a = fakeDeps();
    expect(await preflight(f, a.deps)).toBe(2);
    expect(a.ran).toEqual([]);
    expect(a.logs.join("\n")).toContain('"legacy" is not a target key');
  });

  test("red: a run of the same target in flight blocks every remote step", async () => {
    const f = await prodWithStage();
    // A production run killed mid-step reads running.
    const runDir = join(f.journalRoot, "prod", "20261008T110000Z");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "run.json"), JSON.stringify({ version: 1, target: "prod", runTs: "20261008T110000Z", status: "running", updatedAt: "2026-10-08T11:30:00Z", steps: {} }));
    const a = fakeDeps();
    a.deps.now = () => new Date("2026-10-08T12:00:01Z");
    expect(await preflight(f, a.deps)).toBe(2);
    expect(a.ran).toEqual([]);
    const rep = JSON.parse(readFileSync(join(f.journalRoot, "prod", "preflight-20261008T120001Z", "preflight.json"), "utf8")) as ReturnType<typeof report>;
    expect(status(rep, "P.busy")).toBe("red");
    expect(status(rep, "A1")).toBe("blocked");
    expect(status(rep, "B1")).toBe("blocked");
  });

  test("a failed step blocks the rest of its lane only (prod: the capture host is another lane)", async () => {
    const f = fixture("prod");
    const a = fakeDeps({ fail: new Set(["A1"]) });
    expect(await preflight(f, a.deps)).toBe(2);
    expect(a.ran).toEqual(["A1", "B1"]);
    const r = report(f, "prod");
    expect(status(r, "A1")).toBe("red");
    expect(status(r, "A2")).toBe("blocked");
    expect(status(r, "B1")).toBe("green");
  });

  test("lanes: host plus checkout path; cheap lanes first; the capture lane is its own on both targets", () => {
    const stage = loadTarget(join(targetsDir, "stage.json"));
    const prod = loadTarget(join(targetsDir, "prod.json"));
    expect(laneOf({ host: "target" }, stage)).not.toBe(laneOf({ host: "capture" }, stage));
    expect(laneOf({ host: "target" }, prod)).not.toBe(laneOf({ host: "capture" }, prod));
    expect(laneOf({ host: "capture" }, stage)).toBe(laneOf({ host: "capture" }, prod));
    expect(laneOf({ host: "target" }, prod)).toBe(`${prod.host}:${prod.checkout}`);
    // The preflight order: the target lane, then the capture lane (its checkout and install only; the backup is the cutover's).
    const order = ["P01-checkout", "P02-host-identity", "P03-install", "P07-state-baseline", "P08-log-baseline", "P08a-site-bundle", "P09-coingecko-credit", "P04-capture-checkout", "P05-capture-identity", "P06-capture-install"];
    expect(preflightOrder(RELEASE_STEPS, prod).map((s) => s.id)).toEqual(order);
  });

  test("the capture checkout steps run where their phase says: P04-capture-checkout to P06-capture-install on production, Q09-capture-checkout to Q11-capture-install on stage", async () => {
    const stage = loadTarget(join(targetsDir, "stage.json"));
    const prod = loadTarget(join(targetsDir, "prod.json"));
    for (const id of ["P04-capture-checkout", "P05-capture-identity", "P06-capture-install"]) {
      const step = RELEASE_STEPS.find((s) => s.id === id)!;
      expect(skipReason(step, prod)).toBeUndefined();
      expect(skipReason(step, stage)).toBe("stage");
    }
    for (const id of ["Q09-capture-checkout", "Q10-capture-identity", "Q11-capture-install"]) {
      const step = RELEASE_STEPS.find((s) => s.id === id)!;
      expect(skipReason(step, stage)).toBeUndefined();
      expect(skipReason(step, prod)).toBe("prod");
    }
    // Through the runner: a stage run runs its capture step.
    const SPLIT: StepTemplate[] = [
      { id: "T1", standing: [], description: "target", host: "target", phase: "cutover", cmds: [["echo", "T1"]], expectExit: 0, receipts: [], irreversible: false },
      { id: "C06-version-tag", standing: [], description: "capture", host: "capture", phase: "cutover", cmds: [["echo", "C06-version-tag"]], expectExit: 0, receipts: [], irreversible: false },
    ];
    const f = fixture("stage");
    const a = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, SPLIT)).toBe(0);
    expect(a.ran).toEqual(["T1", "C06-version-tag"]);
  });

  test("a step that runs past its bound is failed as timed out; the bound is in the rendered step", async () => {
    expect(maxMillisOf({})).toBe(DEFAULT_MAX_MINUTES * 60_000);
    expect(maxMillisOf({ maxMinutes: 30 })).toBe(30 * 60_000);
    expect(RELEASE_STEPS.find((s) => s.id === "C01-backup")!.maxMinutes).toBe(30);
    const f = fixture();
    const a = fakeDeps();
    const bounds: (number | undefined)[] = [];
    a.deps.exec = async (_h, _r, _o, _e, timeoutMs) => { bounds.push(timeoutMs); return TIMED_OUT; };
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, TINY)).toBe(1);
    expect(bounds).toEqual(TINY.map(() => DEFAULT_MAX_MINUTES * 60_000));
    const j = JSON.parse(readFileSync(join(f.journalRoot, "stage", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
    expect(j.steps.T1!.status).toBe("failed");
    expect(j.steps.T1!.error).toContain("timed out after 10 min");
  });

  test("--abandon marks a dead run failed, so P.busy clears; it refuses a run that is not running", async () => {
    const f = fixture();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], fakeDeps({ fail: new Set(["T2"]), receipt: "{}" }).deps, TINY)).toBe(1);
    const runFile = join(f.journalRoot, "stage", "20261008T120000Z", "run.json");
    const dead = JSON.parse(readFileSync(runFile, "utf8")) as RunJournal;
    dead.status = "running";
    dead.steps.T2!.status = "running";
    writeFileSync(runFile, JSON.stringify(dead));
    const a = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--journal-root", f.journalRoot, "--abandon", "20261008T120000Z"], a.deps, TINY)).toBe(0);
    const j = JSON.parse(readFileSync(runFile, "utf8")) as RunJournal;
    expect(j.status).toBe("failed");
    expect(j.steps.T2!.status).toBe("failed");
    expect(j.steps.T2!.error).toContain("abandoned");
    expect(await runRelease(["--target", f.targetFile, "--journal-root", f.journalRoot, "--abandon", "20261008T120000Z"], fakeDeps().deps, TINY)).toBe(2);
    // The abandoned run is no longer in flight, so a later run of the target is not blocked.
    expect(runsInFlight(f.journalRoot, "stage")).toEqual([]);
    expect(parseArgs(["--target", "stage", "--abandon", "20261008T120000Z", "--go", "x"])).toHaveProperty("error");
    expect(parseArgs(["--target", "stage", "--abandon", "nope"])).toHaveProperty("error");
  });

  test("--accept records the owner's acceptance of one failed step in the journal, and --from then runs past it (issue 1282)", async () => {
    const f = fixture();
    const first = fakeDeps({ fail: new Set(["T1"]), receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], first.deps, TINY)).toBe(1);
    expect(first.logs.join("\n")).toContain("--accept T1 --reason");
    const runDir = join(f.journalRoot, "stage", "20261008T120000Z");
    // red control: without an acceptance, --from past the failed step refuses and runs nothing.
    const refused = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", "20261008T120000Z", "--from", "T2"], refused.deps, TINY)).toBe(2);
    expect(refused.ran).toEqual([]);
    expect(refused.logs.join("\n")).toContain("skips steps that are not ok: T1");

    const accept = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--journal-root", f.journalRoot, "--run", "20261008T120000Z", "--accept", "T1", "--reason", "boot race, stack healthy", "--issue", "1280"], accept.deps, TINY)).toBe(0);
    expect(accept.ran).toEqual([]);
    const j1 = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as RunJournal;
    expect(j1.steps.T1!.status).toBe("accepted");
    expect(j1.steps.T1!.accepted).toEqual({ reason: "boot race, stack healthy", issue: 1280, at: "2026-10-08T12:00:00.000Z" });
    expect(j1.steps.T1!.exit).toBe(1);
    // QA collected the rest of the list in the first run, so only the accepted failure kept the run from passing.
    expect(j1.steps.T2!.status).toBe("ok");
    expect(j1.steps.T3!.status).toBe("ok");
    expect(j1.status).toBe("passed");
    const result = JSON.parse(readFileSync(join(runDir, "T1", "result.json"), "utf8")) as RunJournal["steps"][string];
    expect(result.status).toBe("accepted");
    expect(result.accepted?.issue).toBe(1280);

    const second = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", "20261008T120000Z", "--from", "T2"], second.deps, TINY)).toBe(0);
    expect(second.ran).toEqual(["T2", "T3"]);
    const j2 = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as RunJournal;
    expect(j2.status).toBe("passed");
    expect(j2.steps.T1!.status).toBe("accepted");

    // red controls: an ok step, an unknown step and an already accepted step refuse; the journal is unchanged.
    for (const step of ["T2", "T9", "T1"]) {
      const r = fakeDeps();
      expect(await runRelease(["--target", f.targetFile, "--journal-root", f.journalRoot, "--run", "20261008T120000Z", "--accept", step, "--reason", "x", "--issue", "1"], r.deps, TINY)).toBe(2);
    }
    expect(readFileSync(join(runDir, "run.json"), "utf8")).toBe(JSON.stringify(j2, null, 2) + "\n");
  });

  test("red: --accept refuses an irreversible step, a running run, a missing journal, and malformed arguments", async () => {
    const f = fixture();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], fakeDeps({ fail: new Set(["T2"]), receipt: "{}" }).deps, TINY)).toBe(1);
    const runFile = join(f.journalRoot, "stage", "20261008T120000Z", "run.json");
    const args = ["--target", f.targetFile, "--journal-root", f.journalRoot, "--run", "20261008T120000Z", "--accept", "T2", "--reason", "x", "--issue", "1"];
    const irreversible = fakeDeps();
    expect(await runRelease(args, irreversible.deps, TINY)).toBe(2);
    expect(irreversible.logs.join("\n")).toContain("irreversible");
    expect((JSON.parse(readFileSync(runFile, "utf8")) as RunJournal).steps.T2!.status).toBe("failed");
    const dead = JSON.parse(readFileSync(runFile, "utf8")) as RunJournal;
    dead.status = "running";
    dead.steps.T2!.status = "running";
    writeFileSync(runFile, JSON.stringify(dead));
    const running = fakeDeps();
    expect(await runRelease(args, running.deps, TINY)).toBe(2);
    expect(running.logs.join("\n")).toContain("running");
    expect(await runRelease([...args.slice(0, 5), "20261008T000000Z", ...args.slice(6)], fakeDeps().deps, TINY)).toBe(2);
    expect(parseArgs(["--target", "stage", "--accept", "T1", "--reason", "x", "--issue", "1"])).toHaveProperty("error");
    expect(parseArgs(["--target", "stage", "--run", "20261008T120000Z", "--accept", "T1", "--issue", "1"])).toHaveProperty("error");
    expect(parseArgs(["--target", "stage", "--run", "20261008T120000Z", "--accept", "T1", "--reason", "x", "--issue", "x"])).toHaveProperty("error");
    expect(parseArgs(["--target", "stage", "--run", "20261008T120000Z", "--accept", "T1", "--reason", "x", "--issue", "1", "--go", "g"])).toHaveProperty("error");
    expect(parseArgs(["--target", "stage", "--run", "20261008T120000Z", "--reason", "x"])).toHaveProperty("error");
    expect(parseArgs(["--target", "stage", "--run", "20261008T120000Z", "--accept", "T1", "--reason", "x", "--issue", "1"])).not.toHaveProperty("error");
  });

  test("SP.8: a stage step accepted without a recorded reason and issue does not authorize production", () => {
    const j = journal();
    j.steps["Q28-log-verdict"]!.status = "accepted";
    const refusals = checkStageJournal(j, { stepListHash: stepListHash(), tree: TREE, stepIds: stepIds() });
    expect(refusals.join("\n")).toContain("accepted Q28-log-verdict without a recorded reason and issue");
    expect(runStatus(j, stepIds())).toBe("passed");
  });

  test("--after-preflight continues a run from a green preflight within the hour: same run stamp, preflight steps carried, nothing repeated", async () => {
    const BEFORE_AND_AFTER: StepTemplate[] = [...TINY.slice(0, 1), { ...TINY[1]!, receipts: [] }, TINY[2]!];
    const f = await prodWithStage(BEFORE_AND_AFTER);
    const pre = fakeDeps();
    expect(await preflight(f, pre.deps, [], BEFORE_AND_AFTER)).toBe(0);
    expect(pre.ran).toEqual(["T1"]);
    const preDir = join(f.journalRoot, "prod", "preflight-20261008T120000Z");
    const run = fakeDeps();
    run.deps.now = () => new Date("2026-10-08T12:30:00Z");
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--stage-journal", join(f.journalRoot, "stage", "20261008T120000Z"), "--after-preflight", preDir], run.deps, BEFORE_AND_AFTER)).toBe(0);
    expect(run.ran).toEqual(["T2", "T3"]);
    const j = JSON.parse(readFileSync(join(f.journalRoot, "prod", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
    expect(j.runTs).toBe("20261008T120000Z");
    expect(j.status).toBe("passed");
    expect(j.steps.T1!.status).toBe("ok");
    expect(j.afterPreflight?.runTs).toBe("20261008T120000Z");
    // red controls: too old, another commit, another list, a red preflight.
    const rep = JSON.parse(readFileSync(join(preDir, "preflight.json"), "utf8")) as PreflightReport;
    const exp = { target: "prod", commit: SHA, stepListHash: rep.stepListHash, stepIds: ["T1", "T2", "T3"], preflightIds: ["T1"] };
    expect(checkAfterPreflight(rep, exp, new Date("2026-10-08T12:59:00Z"))).toEqual([]);
    expect(checkAfterPreflight(rep, exp, new Date("2026-10-08T13:01:00Z")).join()).toContain("more than 60 min");
    expect(checkAfterPreflight(rep, { ...exp, commit: OTHER_SHA }, new Date("2026-10-08T12:30:00Z")).join()).toContain("the go names");
    expect(checkAfterPreflight(rep, { ...exp, stepListHash: "0".repeat(64) }, new Date("2026-10-08T12:30:00Z")).join()).toContain("step list");
    expect(checkAfterPreflight({ ...rep, checks: [{ id: "P.ci", status: "red", detail: "" }] }, exp, new Date("2026-10-08T12:30:00Z")).join()).toContain("not green: P.ci");
    expect(checkAfterPreflight(undefined, exp, new Date()).join()).toContain("no preflight.json");
    // red control: a preflight that lacks one of the list's preflight steps does not carry the cutover.
    const { T1: _t1, ...withoutT1 } = rep.steps;
    expect(checkAfterPreflight({ ...rep, steps: withoutT1 }, exp, new Date("2026-10-08T12:30:00Z")).join()).toContain("preflight step T1 is missing");
    expect(checkAfterPreflight({ ...rep, steps: { ...rep.steps, T1: { ...rep.steps.T1!, status: "failed" } } }, exp, new Date("2026-10-08T12:30:00Z")).join()).toContain("preflight step T1 is failed");
    const late = fakeDeps();
    late.deps.now = () => new Date("2026-10-08T14:00:00Z");
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", join(f.dir, "j2"), "--after-preflight", preDir], late.deps, BEFORE_AND_AFTER)).toBe(2);
    expect(late.ran).toEqual([]);
    expect(parseArgs(["--target", "stage", "--after-preflight", "x", "--run", "20261008T000000Z"])).toHaveProperty("error");
  });

  test("the cutover window is the migrate's start to READY's end, journaled once both passed: Q18-migrate to Q23-ready on stage, C05-migrate to C11-ready on production", () => {
    const ok = (startedAt: string, endedAt: string) => ({ id: "x", status: "ok" as const, exit: 0, expectExit: 0, startedAt, endedAt, receipts: [], attempt: 1 });
    const prod = { "C05-migrate": ok("2026-10-08T12:00:00Z", "2026-10-08T12:00:27Z"), "C11-ready": ok("2026-10-08T12:02:26Z", "2026-10-08T12:02:29Z") };
    const stage = { "Q18-migrate": prod["C05-migrate"], "Q23-ready": prod["C11-ready"] };
    expect(cutoverSeconds({ steps: prod }, "prod")).toBe(149);
    expect(cutoverSeconds({ steps: stage }, "stage")).toBe(149);
    expect(cutoverSeconds({ steps: stage }, "prod")).toBeUndefined();
    expect(cutoverSeconds({ steps: { "C05-migrate": prod["C05-migrate"] } }, "prod")).toBeUndefined();
  });

  test("prod: P.stage is red without a passed stage run, green when one exists under the journal root", async () => {
    const f = fixture("prod");
    const a = fakeDeps({ receipt: "{}" });
    expect(await preflight(f, a.deps, [], TINY)).toBe(2);
    expect(status(report(f, "prod"), "P.stage")).toBe("red");
    // A passed stage run of the same list at the same commit, in the same journal root.
    const s = fixture("stage");
    expect(await runRelease(["--target", s.targetFile, "--go", s.goFile, "--journal-root", f.journalRoot], fakeDeps({ receipt: "{}" }).deps, TINY)).toBe(0);
    const b = fakeDeps({ receipt: "{}" });
    b.deps.now = () => new Date("2026-10-08T12:00:01Z");
    expect(await preflight(f, b.deps, [], TINY)).toBe(0);
    const r = JSON.parse(readFileSync(join(f.journalRoot, "prod", "preflight-20261008T120001Z", "preflight.json"), "utf8")) as ReturnType<typeof report>;
    expect(r.checks.find((c) => c.id === "P.stage")).toMatchObject({ status: "green" });
    expect(r.checks.find((c) => c.id === "P.stage")!.detail).toContain(join(f.journalRoot, "stage", "20261008T120000Z"));
  });

  test("a preflight journal is never a stage run: SP.8 refuses it", async () => {
    const f = await prodWithStage(TINY);
    expect(await preflight(f, fakeDeps({ receipt: "{}" }).deps, [], TINY)).toBe(0);
    const preDir = join(f.journalRoot, "prod", "preflight-20261008T120000Z");
    const a = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--stage-journal", preDir, "--after-preflight", preDir], a.deps, TINY)).toBe(2);
    expect(a.ran).toEqual([]);
    expect(a.logs.join("\n")).toContain("SP.8");
  });

  test("--preflight and --dry-run are one flag; neither takes --run or --only", () => {
    expect(parseArgs(["--target", "stage", "--dry-run"])).toMatchObject({ preflight: true });
    expect(parseArgs(["--target", "stage", "--preflight"])).toMatchObject({ preflight: true });
    expect(parseArgs(["--target", "stage", "--preflight", "--run", "20261008T000000Z"])).toHaveProperty("error");
    expect(parseArgs(["--target", "stage", "--preflight", "--only", "P02-host-identity"])).toHaveProperty("error");
  });

  test("ciProblems: green, a missing required workflow, a failure, a run still in progress", () => {
    const green = REQUIRED_CI.map((n) => `${n}\tcompleted\tsuccess`);
    expect(ciProblems(green)).toEqual([]);
    expect(ciProblems(["e2e-web\tcompleted\tsuccess", ...green.slice(1)])).toEqual([]);
    expect(ciProblems(green.slice(1)).join()).toContain("no e2e check run");
    expect(ciProblems([...green, "unit\tcompleted\tfailure"]).join()).toContain("unit concluded failure");
    expect(ciProblems([...green, "backend\tin_progress\t"]).join()).toContain("backend is in_progress");
    expect(ciProblems([])).toEqual(["no check run on the commit: CI never ran there"]);
  });
});

// ── concurrent steps: after lists (issue 1557) ────────────────────────────────
describe("the scheduler runs a step with after alongside a long waiting one (issue 1557)", () => {
  const step = (id: string, phase: "qa" | "cutover", extra: Partial<StepTemplate> = {}): StepTemplate => ({
    id, standing: [], description: id, host: "target", phase, cmds: [["echo", id]], expectExit: 0, receipts: [], irreversible: false,
    onlyFor: phase === "qa" ? "stage" : "prod", ...extra,
  });
  /** Stage: READY, a long waiter with no after, two checks that wait only for READY, one that waits for the first check, and one with no after. */
  const QA_LIST: StepTemplate[] = [
    step("Q23-ready", "qa"),
    step("Q34a-long", "qa"),
    step("Q35-quick", "qa", { after: ["Q23-ready"] }),
    step("Q35b-twin", "qa", { after: ["Q23-ready"] }),
    step("Q36-chain", "qa", { after: ["Q35-quick"] }),
    step("Q37-seq", "qa"),
  ];
  const ids = QA_LIST.map((s) => s.id);

  /**
   * fakeDeps with a clock that ticks one second per read, and an exec that holds `long` open
   * until `releaseAfter` has ended (or, with no releaseAfter, until the next macrotask).
   */
  function heldDeps(opts: { long: string; releaseAfter?: string; fail?: Set<string>; out?: string; start?: string }) {
    const base = fakeDeps({ fail: opts.fail, out: opts.out });
    let t = Date.parse(opts.start ?? "2026-10-08T12:00:00Z");
    base.deps.now = () => new Date((t += 1000));
    let release: (() => void) | undefined;
    const held = new Promise<void>((r) => { release = r; });
    const exec = base.deps.exec;
    // The start order: an id is recorded when its exec is called, before any hold.
    const ran: string[] = [];
    base.deps.exec = async (h, r, o, e, ms) => {
      const id = /\.step-([A-Za-z0-9.-]+)/.exec(r)![1]!;
      ran.push(id);
      if (id === opts.long) {
        if (opts.releaseAfter === undefined) setTimeout(() => release!(), 0);
        await held;
      }
      const code = await exec(h, r, o, e, ms);
      if (id === opts.releaseAfter) setTimeout(() => release!(), 0);
      return code;
    };
    return { ...base, ran };
  }
  const readRun = (root: string, target: "stage" | "prod") => {
    const dir = join(root, target);
    const run = readdirSync(dir).filter((n) => /^\d{8}T\d{6}Z$/.test(n)).sort().at(-1)!;
    return JSON.parse(readFileSync(join(dir, run, "run.json"), "utf8")) as RunJournal;
  };

  test("a step with after: [READY] starts before the long step ends; a step after it starts only once it ended; one with no after waits for all", async () => {
    const f = fixture();
    const a = heldDeps({ long: "Q34a-long", releaseAfter: "Q36-chain" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, QA_LIST)).toBe(0);
    expect(a.ran).toEqual(["Q23-ready", "Q34a-long", "Q35-quick", "Q35b-twin", "Q36-chain", "Q37-seq"]);
    const j = readRun(f.journalRoot, "stage");
    const at = (id: string, k: "startedAt" | "endedAt") => Date.parse(j.steps[id]![k]!);
    expect(at("Q35-quick", "startedAt")).toBeLessThan(at("Q34a-long", "endedAt"));
    expect(at("Q36-chain", "startedAt")).toBeLessThan(at("Q34a-long", "endedAt"));
    expect(at("Q36-chain", "startedAt")).toBeGreaterThanOrEqual(at("Q35-quick", "endedAt"));
    expect(at("Q37-seq", "startedAt")).toBeGreaterThanOrEqual(at("Q34a-long", "endedAt"));
    // Both READY-only checks started in the same pass and ended in the same tick: both are in the final run.json.
    expect(j.steps["Q35-quick"]!.status).toBe("ok");
    expect(j.steps["Q35b-twin"]!.status).toBe("ok");
    // run.json lists its steps in runbook order, whatever order they finished in.
    expect(Object.keys(j.steps)).toEqual(ids);
    expect(at("Q36-chain", "endedAt")).toBeLessThan(at("Q34a-long", "endedAt"));
    expect(j.status).toBe("passed");
    // The printed plan lists the steps in runbook order and names each after list.
    const plan = a.logs.find((l) => l.startsWith("release:run plan"))!;
    expect([...plan.matchAll(/^  \[([^\]]+)\]/gm)].map((m) => m[1])).toEqual(ids);
    expect(plan).toContain(`[Q36-chain] after Q35-quick on ${STAGE_TARGET.host}`);
  });

  test("a step list with no after runs one step at a time, in order, with the same run.json and output as the sequential runner", async () => {
    const SEQ = QA_LIST.map(({ after: _a, ...s }) => s);
    const f = fixture();
    const a = fakeDeps({ out: "line one\nline two\n" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, SEQ)).toBe(0);
    expect(a.ran).toEqual(ids);
    const j = readRun(f.journalRoot, "stage");
    const at = "2026-10-08T12:00:00.000Z";
    expect(j.steps).toEqual(Object.fromEntries(ids.map((id) => [id, { id, status: "ok", exit: 0, expectExit: 0, startedAt: at, receipts: [], attempt: 1, endedAt: at, durationMs: 0, commit: SHA }])));
    expect(Object.keys(j.steps)).toEqual(ids);
    // No step-id prefix on a list that runs one step at a time: the output is the sequential runner's.
    const lines = a.logs.join("\n").split("\n");
    expect(lines.filter((l) => l.startsWith("line "))).toEqual(ids.flatMap(() => ["line one", "line two"]));
    expect(lines.some((l) => /^\[Q\d/.test(l))).toBe(false);
    // The lines a step prints, in order: header, output, ok.
    const q35 = lines.findIndex((l) => l.includes("── Q35-quick"));
    expect(lines.slice(q35, q35 + 4)).toEqual([`[release:run] ── Q35-quick on ${STAGE_TARGET.host}: Q35-quick`, "line one", "line two", "[release:run] Q35-quick ok (0 s, 0 receipt(s))"]);
  });

  test("every streamed line of a step that runs alongside another carries that step's id", async () => {
    const f = fixture();
    const a = heldDeps({ long: "Q34a-long", releaseAfter: "Q36-chain", out: "hello\nworld\n" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, QA_LIST)).toBe(0);
    const streamed = a.logs.join("\n").split("\n").filter((l) => /hello|world/.test(l));
    expect(streamed.length).toBe(ids.length * 2);
    for (const l of streamed) expect(l).toMatch(/^\[(Q[0-9a-z]+-[a-z]+)\] (hello|world)$/);
    for (const id of ids) expect(streamed.filter((l) => l.startsWith(`[${id}] `)), id).toEqual([`[${id}] hello`, `[${id}] world`]);
  });

  test("only runRelease writes run.json during a run: a running step returns its record to it", () => {
    const stepExec = readFileSync(join(repoRoot, "scripts", "release", "step-exec.ts"), "utf8");
    expect(stepExec).not.toContain("writeJournal");
    const run = readFileSync(join(repoRoot, "scripts", "release", "run.ts"), "utf8");
    const start = run.indexOf("export async function runRelease(");
    const end = run.indexOf("\nexport ", start + 1);
    const total = run.match(/writeJournal\(/g)!.length;
    expect(run.slice(start, end).match(/writeJournal\(/g)!.length).toBe(total);
  });

  test("stage: a failure while another step runs leaves it to finish, records its dependents not run, and lists every failure in runbook order", async () => {
    const f = fixture();
    // Q35-quick fails at once; Q34a-long fails later, once Q36 is settled.
    const a = heldDeps({ long: "Q34a-long", releaseAfter: "Q35b-twin", fail: new Set(["Q35-quick", "Q34a-long"]) });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, QA_LIST)).toBe(1);
    expect(a.ran).toEqual(["Q23-ready", "Q34a-long", "Q35-quick", "Q35b-twin", "Q37-seq"]);
    const j = readRun(f.journalRoot, "stage");
    for (const id of ids) expect(j.steps[id]?.endedAt, id).toBeDefined();
    expect(j.steps["Q36-chain"]!.status).toBe("failed");
    expect(j.steps["Q36-chain"]!.error).toBe("not run: Q35-quick did not pass, and this step runs after it");
    expect(j.steps["Q37-seq"]!.status).toBe("ok");
    expect(j.status).toBe("failed");
    const out = a.logs.join("\n");
    expect(out).toContain("3 step(s) failed in this run, all of them listed here");
    const listed = a.logs.filter((l) => /^ {2}- Q/.test(l)).map((l) => l.slice(4, l.indexOf(":")));
    expect(listed).toEqual(["Q34a-long", "Q35-quick", "Q36-chain"]);
    expect(out).toContain("--from Q34a-long");
  });

  test("production: after a concurrent step fails no further step starts, in-flight steps settle, and the resume names the first failed step in runbook order", async () => {
    const PROD_LIST: StepTemplate[] = [
      step("C11-ready", "cutover"),
      step("C22-long", "cutover"),
      step("C23-quick", "cutover", { after: ["C11-ready"] }),
      step("C24-dep", "cutover", { after: ["C23-quick"] }),
      step("C25-seq", "cutover"),
    ];
    const stageDir = await passedStage(PROD_LIST);
    const p = fixture("prod");
    const preDir = await greenPreflight(p, PROD_LIST, stageDir);
    // C23-quick fails first; C22-long, already in flight, settles (and fails) afterwards.
    const a = heldDeps({ long: "C22-long", releaseAfter: "C23-quick", fail: new Set(["C23-quick", "C22-long"]) });
    expect(await runRelease(["--target", p.targetFile, "--go", p.goFile, "--journal-root", p.journalRoot, "--stage-journal", stageDir, "--after-preflight", preDir], a.deps, PROD_LIST)).toBe(1);
    expect(a.ran).toEqual(["C11-ready", "C22-long", "C23-quick"]);
    const j = readRun(p.journalRoot, "prod");
    expect(j.steps["C22-long"]!.status).toBe("failed");
    expect(j.steps["C22-long"]!.endedAt).toBeDefined();
    expect(Date.parse(j.steps["C22-long"]!.endedAt!)).toBeGreaterThan(Date.parse(j.steps["C23-quick"]!.endedAt!));
    expect(j.steps["C24-dep"]).toBeUndefined();
    expect(j.steps["C25-seq"]).toBeUndefined();
    const out = a.logs.join("\n");
    expect(out).toContain("C23-quick FAILED");
    expect(out).toContain("waiting for C22-long to settle");
    const resume = a.logs.filter((l) => l.includes("--from "));
    expect(resume).toHaveLength(1);
    expect(resume[0]).toContain("--from C22-long");
  });

  test("a step waiting on a future notBefore: the runner settles what runs, starts nothing early, exits 3, and --run / --from resume the same step set", async () => {
    const LIST: StepTemplate[] = [
      step("Q23-ready", "qa"),
      step("Q34a-long", "qa"),
      step("Q35-quick", "qa", { after: ["Q23-ready"], notBefore: { afterStep: "Q23-ready", hours: 1 } }),
      step("Q37-seq", "qa"),
    ];
    const f = fixture();
    const a = heldDeps({ long: "Q34a-long" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], a.deps, LIST)).toBe(3);
    expect(a.ran).toEqual(["Q23-ready", "Q34a-long"]);
    const j = readRun(f.journalRoot, "stage");
    expect(j.steps["Q34a-long"]!.status).toBe("ok");
    expect(j.steps["Q34a-long"]!.endedAt).toBeDefined();
    expect(j.steps["Q35-quick"]).toBeUndefined();
    const out = a.logs.join("\n");
    expect(out).toContain(`Q35-quick becomes runnable at ${new Date(Date.parse(j.steps["Q23-ready"]!.endedAt!) + 3_600_000).toISOString()}`);
    expect(out).toContain(`--run ${j.runTs} --from Q35-quick`);
    // red control: still early, a resume starts nothing.
    const early = fakeDeps();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", j.runTs], early.deps, LIST)).toBe(3);
    expect(early.ran).toEqual([]);
    // Once due: --run resumes at the first step not done, the same set selectSteps gives.
    const later = fakeDeps();
    later.deps.now = () => new Date("2026-10-08T13:00:10Z");
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", j.runTs], later.deps, LIST)).toBe(0);
    expect(later.ran).toEqual(selectSteps(LIST.map((s) => s.id), { from: "Q35-quick" }));
    // --from selects exactly what it did before the scheduler.
    const again = fakeDeps();
    again.deps.now = () => new Date("2026-10-08T13:00:20Z");
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot, "--run", j.runTs, "--from", "Q37-seq"], again.deps, LIST)).toBe(0);
    expect(again.ran).toEqual(["Q37-seq"]);
  });
});

// ── issue 1565: a stage run resumes in place at a commit that changes only check code ──
describe("resume in place at a check-only commit (issue 1565)", () => {
  const C2 = "c".repeat(40);
  const C2_TREE = "9".repeat(40);
  /** A test path no file backs (built from parts so the path-citation check does not read it as a citation). */
  const A_TEST = ["scripts", "tests", "unit", "a.test.ts"].join("/");
  const CHECK_ONLY = ["scripts/release/version-checks/v0.0.1/x.ts", "scripts/release/runbooks/releases/v0.0.1.yaml", "scripts/release/sdk-lib.ts"];
  const exp = (patch: Partial<Parameters<typeof checkResume>[1]> = {}) =>
    ({ target: "stage", commit: C2, stepListHash: stepListHash(), goSha256: "g2", stepIds: stepIds(), changedPaths: CHECK_ONLY, ...patch });

  test("CHECK_ONLY_PATHS is exactly the issue's set: check code, never the runner or a product path", () => {
    expect([...CHECK_ONLY_PATHS]).toEqual([
      "scripts/release/version-checks/**", "scripts/release/runbooks/**", "scripts/release/version-check.ts", "scripts/release/analytics-load-check.ts",
      "scripts/release/sdk-check.ts", "scripts/release/sdk-lib.ts", "scripts/release/public-analytics-read.ts", "scripts/release/replay-row.ts", "scripts/tests/**",
      // Issue 1684: docs, prose and the log classification rules never force a new stage run.
      "docs/**", "*.md", "scripts/lib/gate/log-classifications.json",
    ]);
  });

  test("checkResume on a stage journal admits commit C2 with a different go when every changed path is check-only", () => {
    expect(checkResume(journal(), exp(), {})).toEqual([]);
    // The same commit still needs the same go.
    expect(checkResume(journal(), exp({ commit: SHA }), {}).join()).toContain("different go file");
    // A changed step list still starts a new run.
    expect(checkResume(journal(), exp({ stepListHash: "f".repeat(64) }), {}).join()).toContain("different step list");
    // git could not list the paths: refused.
    expect(checkResume(journal(), exp({ changedPaths: undefined }), {}).join()).toContain("git could not list the paths");
  });

  test("red: checkResume refuses C2 when a changed path is product or runner code, naming the path", () => {
    for (const bad of ["backend/src/index.ts", "scripts/release/run.ts"]) {
      const out = checkResume(journal(), exp({ changedPaths: [...CHECK_ONLY, bad] }), {}).join();
      expect(out, bad).toContain(`not check-only: ${bad}`);
    }
    // A path that only starts like a check-only file is not one.
    expect(checkResume(journal(), exp({ changedPaths: ["scripts/release/sdk-lib.ts.bak"] }), {}).join()).toContain("sdk-lib.ts.bak");
  });

  test("red: checkResume on a prod journal refuses any different commit, even with check-only paths", () => {
    const out = checkResume(journal({ target: "prod", rmEnv: "prod" }), exp({ target: "prod" }), {});
    expect(out.join()).toContain(`the journal ran commit ${SHA}; this run is ${C2}`);
    expect(out.join()).toContain("different go file");
  });

  test("a resumed fake run at C2 appends one commits entry; the steps it runs record C2, earlier ok steps keep C1", async () => {
    const f = fixture();
    const first = fakeDeps({ fail: new Set(["T2"]), receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], first.deps, TINY)).toBe(1);
    const runDir = join(f.journalRoot, "stage", "20261008T120000Z");
    const j1 = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as RunJournal;
    expect(j1.commits).toHaveLength(1);
    expect(j1.commits![0]).toMatchObject({ commit: SHA, tree: TREE, goSha256: j1.goSha256, fromStep: "T1" });
    expect(Object.values(j1.steps).map((r) => r.commit)).toEqual([SHA, SHA, SHA]);

    // The fix: a new QA commit that changes only a check; its own go.
    const go2 = join(f.dir, "go2.txt");
    writeFileSync(go2, `commit: ${C2}\noperator: lucas\ndate: 2026-10-15\n`);
    const answers = { [`git diff --no-renames --name-only ${SHA} ${C2}`]: { code: 0, stdout: `${CHECK_ONLY.join("\n")}\n` }, [`${C2}^{tree}`]: { code: 0, stdout: `${C2_TREE}\n` } };
    // A step's maxMinutes is not in the step list hash: that change is check-only too.
    const TINY2 = TINY.map((s) => (s.id === "T2" ? { ...s, maxMinutes: 5 } : s));
    const second = fakeDeps({ receipt: "{}", answers });
    second.deps.now = () => new Date("2026-10-08T14:00:00Z");
    expect(await runRelease(["--target", f.targetFile, "--go", go2, "--journal-root", f.journalRoot, "--run", "20261008T120000Z", "--from", "T2"], second.deps, TINY2)).toBe(0);
    expect(second.ran).toEqual(["T2", "T3"]);
    expect(second.logs.join("\n")).toContain(`resuming in place at ${C2}`);
    const j2 = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as RunJournal;
    expect(j2.status).toBe("passed");
    expect(j2.commit).toBe(C2);
    expect(j2.tree).toBe(C2_TREE);
    expect(j2.goSha256).not.toBe(j1.goSha256);
    expect(j2.commits).toHaveLength(2);
    expect(j2.commits![0]).toEqual(j1.commits![0]!);
    expect(j2.commits![1]).toEqual({ commit: C2, tree: C2_TREE, goSha256: j2.goSha256, fromStep: "T2", at: "2026-10-08T14:00:00.000Z" });
    expect(j2.steps.T1).toEqual(j1.steps.T1!);
    expect(j2.steps.T2!.commit).toBe(C2);
    expect(j2.steps.T3!.commit).toBe(C2);

    // A further resume at C2 under its go appends nothing.
    const third = fakeDeps({ receipt: "{}", answers });
    expect(await runRelease(["--target", f.targetFile, "--go", go2, "--journal-root", f.journalRoot, "--run", "20261008T120000Z", "--only", "T3"], third.deps, TINY2)).toBe(0);
    expect((JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as RunJournal).commits).toHaveLength(2);
  });

  test("red: a resume at a commit that changes a product path refuses, runs nothing and leaves the journal as it was", async () => {
    const f = fixture();
    await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], fakeDeps({ fail: new Set(["T2"]), receipt: "{}" }).deps, TINY);
    const runDir = join(f.journalRoot, "stage", "20261008T120000Z");
    const before = readFileSync(join(runDir, "run.json"), "utf8");
    const go2 = join(f.dir, "go2.txt");
    writeFileSync(go2, `commit: ${C2}\noperator: lucas\ndate: 2026-10-15\n`);
    const r = fakeDeps({ receipt: "{}", answers: { [`git diff --no-renames --name-only ${SHA} ${C2}`]: { code: 0, stdout: "scripts/release/sdk-lib.ts\nbackend/src/index.ts\n" } } });
    expect(await runRelease(["--target", f.targetFile, "--go", go2, "--journal-root", f.journalRoot, "--run", "20261008T120000Z", "--from", "T2"], r.deps, TINY)).toBe(2);
    expect(r.ran).toEqual([]);
    expect(r.logs.join("\n")).toContain("not check-only: backend/src/index.ts");
    // The journal's records are as they were; only this invocation's stop reason is added (issue 1555).
    const after = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as RunJournal;
    expect(after.stopReason).toMatchObject({ kind: "refused", step: "T2" });
    expect(after.stopReason!.detail).toContain("not check-only: backend/src/index.ts");
    expect(r.notified).toHaveLength(1);
    expect(r.notified[0]).toMatchObject({ kind: "refused", runTs: "20261008T120000Z", step: "T2" });
    const { stopReason: _new, ...restAfter } = after;
    const { stopReason: _old, ...restBefore } = JSON.parse(before) as RunJournal;
    expect(restAfter).toEqual(restBefore);
  });

  test("red: a resume whose diff deletes a product path beside a scripts/tests change refuses, naming the deleted path", async () => {
    const f = fixture();
    await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], fakeDeps({ fail: new Set(["T2"]), receipt: "{}" }).deps, TINY);
    const go2 = join(f.dir, "go2.txt");
    writeFileSync(go2, `commit: ${C2}\noperator: lucas\ndate: 2026-10-15\n`);
    // A deletion lists only the old path; it is a product path, so the resume refuses.
    const r = fakeDeps({ receipt: "{}", answers: { [`git diff --no-renames --name-only ${SHA} ${C2}`]: { code: 0, stdout: `backend/src/routes.js\n${A_TEST}\n` } } });
    expect(await runRelease(["--target", f.targetFile, "--go", go2, "--journal-root", f.journalRoot, "--run", "20261008T120000Z", "--from", "T2"], r.deps, TINY)).toBe(2);
    expect(r.ran).toEqual([]);
    expect(r.logs.join("\n")).toContain("not check-only: backend/src/routes.js");
  });

  test("controlChangedPaths runs real git: a rename from backend/ into scripts/tests/ lists both paths and is refused", async () => {
    mkdirSync(join(process.env.HOME ?? tmpdir(), "tmp"), { recursive: true });
    const repo = mkdtempSync(join(process.env.HOME ?? tmpdir(), "tmp", "release-1565-git-"));
    const git = (...a: string[]) => {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
      return r.stdout.trim();
    };
    git("init", "-q");
    mkdirSync(join(repo, "backend", "src"), { recursive: true });
    writeFileSync(join(repo, "backend", "src", "moved.ts"), "export const x = 1;\n".repeat(20));
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    const c1 = git("rev-parse", "HEAD");
    mkdirSync(join(repo, "scripts", "tests", "unit"), { recursive: true });
    git("mv", "backend/src/moved.ts", "scripts/tests/unit/moved.ts");
    git("commit", "-q", "-m", "two");
    const c2 = git("rev-parse", "HEAD");
    // The control machine's command, run in the throwaway repo in place of the control checkout.
    const diff = controlChangedPaths({
      async collect(_host, remote) {
        const r = spawnSync("sh", ["-c", remote.replace(`cd '${CONTROL_REPO}'`, `cd '${repo}'`).replace(`cd ${CONTROL_REPO}`, `cd '${repo}'`)], { encoding: "utf8" });
        return { code: r.status ?? 1, stdout: r.stdout ?? "" };
      },
    });
    const paths = await diff(c1, c2);
    expect([...(paths ?? [])].sort()).toEqual(["backend/src/moved.ts", "scripts/tests/unit/moved.ts"]);
    expect(checkResume(journal({ commit: c1 }), exp({ commit: c2, changedPaths: paths }), {}).join()).toContain("not check-only: backend/src/moved.ts");
    // A commit git does not know gives no list, and a non-sha is never passed to git.
    expect(await diff(c1, "d".repeat(40))).toBeUndefined();
    expect(await diff(c1, "HEAD; rm -rf /")).toBeUndefined();
    rmSync(repo, { recursive: true, force: true });
  });

  test("SP.8: checkStageJournal refuses an earlier commit that differs from production in a product path, and passes one that differs only in a test", () => {
    const j = journal({
      commit: C2, tree: TREE,
      commits: [
        { commit: OTHER_SHA, tree: OTHER_TREE, goSha256: "g1", fromStep: stepIds()[0]!, at: "" },
        { commit: C2, tree: TREE, goSha256: "g2", fromStep: "C05-migrate", at: "" },
      ],
    });
    const expected = { stepListHash: stepListHash(), tree: TREE, stepIds: stepIds() };
    expect(checkStageJournal(j, { ...expected, earlierPaths: { [OTHER_SHA]: ["frontend/public/index.html"] } }).join()).toContain("outside the check-only paths: frontend/public/index.html");
    expect(checkStageJournal(j, { ...expected, earlierPaths: { [OTHER_SHA]: [A_TEST] } })).toEqual([]);
    // An earlier commit git could not diff refuses.
    expect(checkStageJournal(j, expected).join()).toContain("git could not diff");
    // The last tree still must equal production's.
    expect(checkStageJournal({ ...j, tree: OTHER_TREE }, { ...expected, earlierPaths: { [OTHER_SHA]: [] } }).join()).toContain("tree");
  });

  test("SP.8 end to end: the preflight's P.stage and the cutover diff each earlier stage commit against the production commit", async () => {
    // Stage ran C1 = OTHER_SHA, then resumed in place at SHA (the commit production's rc resolves to).
    const s = fixture();
    writeFileSync(s.goFile, `commit: ${OTHER_SHA}\noperator: lucas\ndate: 2026-10-14\n`);
    await runRelease(["--target", s.targetFile, "--go", s.goFile, "--journal-root", s.journalRoot], fakeDeps({ fail: new Set(["T2"]), receipt: "{}" }).deps, TINY);
    const go2 = join(s.dir, "go2.txt");
    writeFileSync(go2, `commit: ${SHA}\noperator: lucas\ndate: 2026-10-15\n`);
    const diffKey = `git diff --no-renames --name-only ${OTHER_SHA} ${SHA}`;
    const checkOnly = { [diffKey]: { code: 0, stdout: `${A_TEST}\n` } };
    expect(await runRelease(["--target", s.targetFile, "--go", go2, "--journal-root", s.journalRoot, "--run", "20261008T120000Z", "--from", "T2"], fakeDeps({ receipt: "{}", answers: checkOnly }).deps, TINY)).toBe(0);
    const stageDir = join(s.journalRoot, "stage", "20261008T120000Z");

    const p = fixture("prod");
    const preArgs = ["--target", p.targetFile, "--preflight", "--go", p.goFile, "--journal-root", p.journalRoot, "--stage-journal", stageDir];
    const red = fakeDeps({ receipt: "{}", answers: { [diffKey]: { code: 0, stdout: "frontend/public/index.html\n" } } });
    expect(await runRelease(preArgs, red.deps, TINY)).toBe(2);
    expect(red.logs.join("\n")).toMatch(/RED\s+P\.stage.*outside the check-only paths: frontend\/public\/index.html/);
    // Without --stage-journal the preflight searches the stage journals by the same rule.
    const search = fakeDeps({ receipt: "{}", answers: { [diffKey]: { code: 0, stdout: "frontend/public/index.html\n" } } });
    const searchArgs = ["--target", p.targetFile, "--preflight", "--go", p.goFile, "--journal-root", s.journalRoot];
    expect(await runRelease(searchArgs, search.deps, TINY)).toBe(2);
    expect(search.logs.join("\n")).toMatch(/RED\s+P\.stage\s+no passed stage run/);
    const found = fakeDeps({ receipt: "{}", answers: checkOnly });
    found.deps.now = () => new Date("2026-10-08T12:30:00Z");
    expect(await runRelease(searchArgs, found.deps, TINY)).toBe(0);

    const green = fakeDeps({ receipt: "{}", answers: checkOnly });
    expect(await runRelease(preArgs, green.deps, TINY)).toBe(0);
    const preDir = join(p.journalRoot, "prod", "preflight-20261008T120000Z");
    // The cutover checks SP.8 again, with the same diff.
    const cutArgs = ["--target", p.targetFile, "--go", p.goFile, "--journal-root", p.journalRoot, "--stage-journal", stageDir, "--after-preflight", preDir];
    const refused = fakeDeps({ receipt: "{}", answers: { [diffKey]: { code: 0, stdout: "backend/src/index.ts\n" } } });
    expect(await runRelease(cutArgs, refused.deps, TINY)).toBe(2);
    expect(refused.ran).toEqual([]);
    expect(refused.logs.join("\n")).toContain("outside the check-only paths: backend/src/index.ts");
    const cut = fakeDeps({ receipt: "{}", answers: checkOnly });
    expect(await runRelease(cutArgs, cut.deps, TINY)).toBe(0);
    expect(cut.ran).toEqual(["T2", "T3"]);
  });

  test("a new commit that changes only a step's maxMinutes in a fixture release runbook keeps the stepListHash and resumes in place", () => {
    const body = readFileSync(templatePath("kitchen-sink"), "utf8");
    const steps = body.slice(body.indexOf("\nsteps:") + 1);
    expect(steps).toContain("maxMinutes: 30");
    const text1 = `release: v0.0.1\nrecovery: fix forward\nscope:\n  - {pr: 1, what: a test change, none: a test}\n${steps}`;
    const text2 = text1.replace("maxMinutes: 30", "maxMinutes: 45");
    const r1 = parseReleaseRunbook(text1, "v0.0.1");
    const r2 = parseReleaseRunbook(text2, "v0.0.1");
    const changed = r2.steps.find((s, i) => s.maxMinutes !== r1.steps[i]!.maxMinutes);
    expect(changed?.maxMinutes).toBe(45);
    expect(stepListHash(r2.steps)).toBe(stepListHash(r1.steps));
    const j = journal({ stepListHash: stepListHash(r1.steps), stepIds: stepIds(r1.steps) });
    expect(checkResume(j, exp({ stepListHash: stepListHash(r2.steps), stepIds: stepIds(r2.steps), changedPaths: ["scripts/release/runbooks/releases/v0.0.1.yaml"] }), {})).toEqual([]);
  });

  // Issue 1585: the journal moved to C2, so the host's checkouts must move too, or the resumed check runs C1's file.
  test("a resume at C2 --from a check step runs Q06-checkout and Q09-capture-checkout first, at C2, then the check", async () => {
    const clone = "git@github.com:robotmoney/robotmoney-frontend.git";
    const CK: StepTemplate[] = [
      { id: "Q06-checkout", standing: [], description: "target checkout", host: "target", phase: "qa", cmds: [["git", "checkout", "--detach", "{ref}"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "stage", cloneFrom: clone },
      { id: "Q09-capture-checkout", standing: [], description: "capture checkout", host: "capture", phase: "qa", cmds: [["git", "checkout", "--detach", "{ref}"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "stage", cloneFrom: clone },
      { id: "Q34-check", standing: [], description: "a check reading the target checkout", host: "target", phase: "qa", cmds: [["echo", "check"]], expectExit: 0, receipts: [], irreversible: false },
    ];
    const f = fixture();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], fakeDeps({ fail: new Set(["Q34-check"]) }).deps, CK)).toBe(1);
    const go2 = join(f.dir, "go2.txt");
    writeFileSync(go2, `commit: ${C2}\noperator: lucas\ndate: 2026-10-15\n`);
    const answers = { [`git diff --no-renames --name-only ${SHA} ${C2}`]: { code: 0, stdout: `${CHECK_ONLY.join("\n")}\n` }, [`${C2}^{tree}`]: { code: 0, stdout: `${C2_TREE}\n` } };
    const r = fakeDeps({ answers });
    const remotes: string[] = [];
    const exec = r.deps.exec;
    r.deps.exec = (host, remote, ...rest) => { remotes.push(remote); return exec(host, remote, ...rest); };
    expect(await runRelease(["--target", f.targetFile, "--go", go2, "--journal-root", f.journalRoot, "--run", "20261008T120000Z", "--from", "Q34-check"], r.deps, CK)).toBe(0);
    expect(r.ran).toEqual(["Q06-checkout", "Q09-capture-checkout", "Q34-check"]);
    expect(remotes[0]).toContain(`checkout --detach ${C2}`);
    expect(remotes[1]).toContain(`checkout --detach ${C2}`);
    expect(r.logs.join("\n")).toContain(`moving the checkouts to ${C2} first: Q06-checkout, Q09-capture-checkout`);
    const j = JSON.parse(readFileSync(join(f.journalRoot, "stage", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
    expect(j.commits!.at(-1)!.fromStep).toBe("Q34-check");
    expect(j.steps["Q06-checkout"]!.commit).toBe(C2);
    expect(j.steps["Q34-check"]!.commit).toBe(C2);

    // A failed checkout leaves the check not run: it would read the old commit's file.
    const g = fixture();
    expect(await runRelease(["--target", g.targetFile, "--go", g.goFile, "--journal-root", g.journalRoot], fakeDeps({ fail: new Set(["Q34-check"]) }).deps, CK)).toBe(1);
    const bad = fakeDeps({ answers, fail: new Set(["Q09-capture-checkout"]) });
    expect(await runRelease(["--target", g.targetFile, "--go", go2, "--journal-root", g.journalRoot, "--run", "20261008T120000Z", "--from", "Q34-check"], bad.deps, CK)).toBe(1);
    expect(bad.ran).toEqual(["Q06-checkout", "Q09-capture-checkout"]);
    const jb = JSON.parse(readFileSync(join(g.journalRoot, "stage", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
    expect(jb.steps["Q34-check"]!.error).toContain("not run: Q09-capture-checkout did not pass");
  });
});

// ── issue 1684: the runner follows the owner's stage rules ─────────────────────
describe("an accepted stage step reaches production, reported (issue 1684)", () => {
  const REASON = "stage's analytics load tick ran on a cold cache; the owner accepts it";
  const AT = "2026-11-18T20:00:00.000Z";
  const accept = (j: RunJournal, id: string, a: Partial<{ reason: string; issue: number; at: string }> = {}) => {
    j.steps[id]!.status = "accepted";
    j.steps[id]!.exit = 1;
    j.steps[id]!.accepted = { reason: REASON, issue: 1555, at: AT, ...a } as { reason: string; issue: number; at: string };
    return j;
  };
  const expected = { stepListHash: stepListHash(), tree: TREE, stepIds: stepIds() };

  test("SP.8 passes a stage journal with Q28-log-verdict accepted, and refuses one whose acceptance lacks a reason or an issue, naming the step", () => {
    expect(checkStageJournal(accept(journal(), "Q28-log-verdict"), expected)).toEqual([]);
    for (const bad of [{ reason: "" }, { reason: "   " }, { issue: undefined }, { issue: 0 }, { issue: 1.5 }]) {
      const out = checkStageJournal(accept(journal(), "Q28-log-verdict", bad as Partial<{ reason: string; issue: number }>), expected).join();
      expect(out, JSON.stringify(bad)).toContain("accepted Q28-log-verdict without a recorded reason and issue");
    }
    // A failed step is still a refusal: an acceptance is the owner's record, never implied.
    const failed = journal();
    failed.steps["Q28-log-verdict"]!.status = "failed";
    expect(checkStageJournal(failed, expected).join()).toContain("did not pass");
  });

  test("stageAcceptances lists {step, reason, issue, at} in runbook order, whatever order they were accepted in", () => {
    const j = accept(accept(journal(), "Q28-log-verdict"), "Q02-dump", { issue: 1600, reason: "the dump host was slow", at: "2026-11-18T21:00:00.000Z" });
    expect(stageAcceptances(j, stepIds())).toEqual([
      { step: "Q02-dump", reason: "the dump host was slow", issue: 1600, at: "2026-11-18T21:00:00.000Z" },
      { step: "Q28-log-verdict", reason: REASON, issue: 1555, at: AT },
    ]);
    expect(stageAcceptances(journal(), stepIds())).toEqual([]);
    expect(stageAcceptances(undefined, stepIds())).toEqual([]);
  });

  /** Q28-log-verdict and its production twin C16-log-verdict, with one preflight step between. */
  const TWINS: StepTemplate[] = [
    { id: "Q28-log-verdict", standing: [], description: "stage verdict", host: "target", phase: "qa", onlyFor: "stage", cmds: [["echo", "Q28-log-verdict"]], expectExit: 0, receipts: [], irreversible: false },
    { id: "P01-checkout", standing: [], description: "preflight", host: "target", phase: "preflight", onlyFor: "prod", cmds: [["echo", "P01-checkout"]], expectExit: 0, receipts: [], irreversible: false },
    { id: "C16-log-verdict", standing: [], description: "production verdict", host: "target", phase: "cutover", onlyFor: "prod", cmds: [["echo", "C16-log-verdict"]], expectExit: 0, receipts: [], irreversible: false },
  ];

  test("the stage failure output names the accept command and says an acceptance carries to production", async () => {
    const s = fixture();
    const d = fakeDeps({ fail: new Set(["Q28-log-verdict"]) });
    expect(await runRelease(["--target", s.targetFile, "--go", s.goFile, "--journal-root", s.journalRoot], d.deps, TWINS)).toBe(1);
    const out = d.logs.join("\n");
    expect(out).toContain(acceptCommandFor(s, "Q28-log-verdict"));
    expect(out).toContain("carries to production");
  });

  const acceptCommandFor = (s: ReturnType<typeof fixture>, id: string) => `bun run release:run --target ${s.targetFile} --run 20261008T120000Z --accept ${id} --reason "<why>" --issue <n>`;

  test("preflight's P.stage reports the acceptance, preflight.json records it, and the production run journals it and still runs C16-log-verdict on its own", async () => {
    const s = fixture();
    expect(await runRelease(["--target", s.targetFile, "--go", s.goFile, "--journal-root", s.journalRoot], fakeDeps({ fail: new Set(["Q28-log-verdict"]) }).deps, TWINS)).toBe(1);
    const acc = fakeDeps();
    expect(await runRelease(["--target", s.targetFile, "--journal-root", s.journalRoot, "--run", "20261008T120000Z", "--accept", "Q28-log-verdict", "--reason", REASON, "--issue", "1555"], acc.deps, TWINS)).toBe(0);
    const stageDir = join(s.journalRoot, "stage", "20261008T120000Z");

    const p = fixture("prod");
    const preDir = await greenPreflight(p, TWINS, stageDir);
    const pre = JSON.parse(readFileSync(join(preDir, "preflight.json"), "utf8")) as PreflightReport;
    const stage = pre.checks.find((c) => c.id === "P.stage")!;
    expect(stage.status).toBe("green");
    expect(stage.detail).toContain(`; accepted: Q28-log-verdict (issue 1555: ${REASON})`);
    expect(pre.stageAccepted).toEqual([{ step: "Q28-log-verdict", reason: REASON, issue: 1555, at: "2026-10-08T12:00:00.000Z" }]);

    // The production twin runs, and an acceptance on stage never passes it: it fails on its own.
    const cut = fakeDeps({ fail: new Set(["C16-log-verdict"]) });
    expect(await runRelease(["--target", p.targetFile, "--go", p.goFile, "--journal-root", p.journalRoot, "--stage-journal", stageDir, "--after-preflight", preDir], cut.deps, TWINS)).toBe(1);
    expect(cut.ran).toEqual(["C16-log-verdict"]);
    expect(cut.logs.join("\n")).toContain("the stage run 20261008T120000Z accepted Q28-log-verdict (issue 1555");
    const j = JSON.parse(readFileSync(join(p.journalRoot, "prod", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
    expect(j.stageJournal?.accepted).toEqual([{ step: "Q28-log-verdict", reason: REASON, issue: 1555, at: "2026-10-08T12:00:00.000Z" }]);
    expect(j.steps["C16-log-verdict"]!.status).toBe("failed");
    expect(j.status).toBe("failed");
  });
});

describe("a doc or description fix keeps a stage run (issue 1684)", () => {
  const C2 = "c".repeat(40);
  const C2_TREE = "9".repeat(40);
  const DOCS = ["docs/technical/release-runbooks.md", "README.md", "packages/csvb/README.md", "scripts/lib/gate/log-classifications.json"];

  test("docs, any .md and the log classification rules are check-only; the site's markdown, the SDK README's fill block and gate code are not", () => {
    for (const p of DOCS) expect(isCheckOnlyPath(p), p).toBe(true);
    for (const p of ["frontend/public/skill.md", "frontend/public/data/swarm/manifests/members/athena.voice.md", "packages/analyst-sdk/README.md", "scripts/lib/gate/log-inventory.ts"]) {
      expect(isCheckOnlyPath(p), p).toBe(false);
    }
    // A name that only contains .md, or ends in it without the dot, is not markdown.
    expect(isCheckOnlyPath("scripts/release/md-check.ts")).toBe(false);
    expect(isCheckOnlyPath("backend/src/readmd")).toBe(false);
  });

  test("checkResume in place with only those paths changed returns []", () => {
    const exp = { target: "stage", commit: C2, stepListHash: stepListHash(), goSha256: "g2", stepIds: stepIds(), changedPaths: DOCS };
    expect(checkResume(journal(), exp, {})).toEqual([]);
    expect(checkResume(journal(), { ...exp, changedPaths: [...DOCS, "packages/analyst-sdk/README.md"] }, {}).join()).toContain("not check-only: packages/analyst-sdk/README.md");
  });

  test("a passed stage run resumed in place at a check-only commit runs no step, records the new commit and tree, and passes SP.8 against that tree", async () => {
    const f = fixture();
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], fakeDeps({ receipt: "{}" }).deps, TINY)).toBe(0);
    const runDir = join(f.journalRoot, "stage", "20261008T120000Z");
    const go2 = join(f.dir, "go2.txt");
    writeFileSync(go2, `commit: ${C2}\noperator: lucas\ndate: 2026-10-15\n`);
    const answers = { [`git diff --no-renames --name-only ${SHA} ${C2}`]: { code: 0, stdout: `${DOCS.join("\n")}\n` }, [`${C2}^{tree}`]: { code: 0, stdout: `${C2_TREE}\n` } };
    const later = fakeDeps({ receipt: "{}", answers });
    later.deps.now = () => new Date("2026-10-08T15:00:00Z");
    expect(await runRelease(["--target", f.targetFile, "--go", go2, "--journal-root", f.journalRoot, "--run", "20261008T120000Z"], later.deps, TINY)).toBe(0);
    expect(later.ran).toEqual([]);
    const j = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as RunJournal;
    expect(j).toMatchObject({ status: "passed", commit: C2, tree: C2_TREE });
    expect(j.commits!.map((c) => c.commit)).toEqual([SHA, C2]);
    const expected = { stepListHash: stepListHash(TINY), tree: C2_TREE, stepIds: stepIds(TINY) };
    expect(checkStageJournal(j, { ...expected, earlierPaths: { [SHA]: DOCS } })).toEqual([]);
    // red: production's tree is not the new commit's, or the earlier commit's diff is product code.
    expect(checkStageJournal(j, { ...expected, tree: TREE, earlierPaths: { [SHA]: DOCS } }).join()).toContain("tree");
    expect(checkStageJournal(j, { ...expected, earlierPaths: { [SHA]: ["frontend/public/skill.md"] } }).join()).toContain("outside the check-only paths: frontend/public/skill.md");
  });

  test("stepListHash ignores every description, and still changes with cmds, host, phase, env or expectExit", () => {
    const base = stepListHash(RELEASE_STEPS);
    expect(stepListHash(RELEASE_STEPS.map((s) => ({ ...s, description: `${s.description}, reworded` })))).toBe(base);
    const edit = (patch: (s: StepTemplate) => Partial<StepTemplate>) => stepListHash(RELEASE_STEPS.map((s) => (s.id === "Q28-log-verdict" ? { ...s, ...patch(s) } : s)));
    expect(edit((s) => ({ cmds: [[...s.cmds[0]!, "--x"]] }))).not.toBe(base);
    expect(edit(() => ({ host: "capture" }))).not.toBe(base);
    expect(edit(() => ({ phase: "cutover" }))).not.toBe(base);
    expect(edit(() => ({ env: { X: "1" } }))).not.toBe(base);
    expect(edit(() => ({ expectExit: 1 }))).not.toBe(base);
  });
});

describe("independent checks run side by side (issue 1684)", () => {
  test("a stage run starts Q34a-analytics-load and Q37a-db-stats while Q32-soak-gate still waits on its notBefore", async () => {
    // The template's QA steps, each on the target host so the injected exec sees its marker.
    const qa = RELEASE_STEPS.filter((s) => s.phase === "qa").map((s) => ({ ...s, host: "target" as const }));
    const f = fixture();
    const d = fakeDeps({ receipt: "{}" });
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], d.deps, qa)).toBe(3);
    for (const id of ["Q34a-analytics-load", "Q37a-db-stats", "Q37b-jobs-plans", "Q35-archive-routes", "Q36-sdk-quickstart", "Q37-sdk-tests"]) expect(d.ran, id).toContain(id);
    for (const id of ["Q32-soak-gate", "Q33-soak-checks", "Q34-collect-logs"]) expect(d.ran, id).not.toContain(id);
    const j = JSON.parse(readFileSync(join(f.journalRoot, "stage", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
    expect(j.steps["Q34a-analytics-load"]!.status).toBe("ok");
    expect(j.steps["Q32-soak-gate"]).toBeUndefined();
    expect(j.stopReason).toMatchObject({ kind: "paused", step: "Q32-soak-gate" });
  });
});

// Issue 1860: stage run 20261213T234028Z started ~15 remote steps at READY, each its own ssh, past sshd's MaxStartups;
// three failed with `kex_exchange_identification: Connection reset`. The runner caps the steps in flight per remote host.
describe("at most MAX_SSH_STEPS_PER_HOST steps run on one remote host at a time (issue 1860)", () => {
  test("the cap is 6; the control machine has none; capture and target hosts count apart", () => {
    expect(MAX_SSH_STEPS_PER_HOST).toBe(6);
    const target = { host: "rm-frontend-stage-2", capture: { host: "rm-capture" } } as ReleaseTarget;
    expect(hostOf({ host: "target" }, target)).toBe("rm-frontend-stage-2");
    expect(hostOf({ host: "capture" }, target)).toBe("rm-capture");
    expect(hostOf({ host: "control" }, target)).toBe(CONTROL_HOST);
    const six = Array<string>(6).fill("rm-frontend-stage-2");
    expect(hostHasRoom("rm-frontend-stage-2", six.slice(1))).toBe(true);
    expect(hostHasRoom("rm-frontend-stage-2", six)).toBe(false);
    expect(hostHasRoom("rm-capture", six)).toBe(true);
    expect(hostHasRoom(CONTROL_HOST, Array<string>(20).fill(CONTROL_HOST))).toBe(true);
  });

  test("ten checks after READY: never more than six run at once on the target, and they start in runbook order", async () => {
    const step = (id: string, extra: Partial<StepTemplate> = {}): StepTemplate => ({
      id, standing: [], description: id, host: "target", phase: "qa", cmds: [["echo", id]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "stage", ...extra,
    });
    const checks = Array.from({ length: 10 }, (_, k) => step(`Q${40 + k}-check`, { after: ["Q23-ready"] }));
    const list = [step("Q23-ready"), ...checks];
    const f = fixture();
    const d = fakeDeps();
    const exec = d.deps.exec;
    let running = 0;
    let most = 0;
    d.deps.exec = async (h, r, o, e, ms) => {
      running++;
      most = Math.max(most, running);
      // Held across a macrotask, so every step the runner would start in one pass is in flight together.
      await new Promise((res) => setTimeout(res, 5));
      const code = await exec(h, r, o, e, ms);
      running--;
      return code;
    };
    expect(await runRelease(["--target", f.targetFile, "--go", f.goFile, "--journal-root", f.journalRoot], d.deps, list)).toBe(0);
    expect(most).toBe(6);
    expect(d.ran).toEqual(list.map((s) => s.id));
  });
});

// Issue 1783: the release runbook's `web:` key picks the site path. Both values keep the same step list and hash;
// the runner records the other path's steps skipped, as it does for `breaking:`.
describe("the web key: skipReason and one hash for web: release and web: serving (issue 1783)", () => {
  const stage = { rmEnv: "stage" } as ReleaseTarget;
  const prod = { rmEnv: "prod" } as ReleaseTarget;
  const WEB_STEPS = ["Q13a-site-bundle", "Q24b-site-bundle-deploy", "Q24c-site-check", "P08a-site-bundle", "C06a-web-tag", "C12b-site-bundle-deploy", "C12c-site-check", "C12d-web-release"];
  const step = (id: string) => RELEASE_STEPS.find((s) => s.id === id)!;
  const side = (id: string) => (id.startsWith("Q") ? stage : prod);

  test("web: release skips Q24-site and C12-site and runs every webRelease step", () => {
    expect(skipReason(step("Q24-site"), stage, false, "release")).toBe(WEB_RELEASE_SKIP_REASON);
    expect(skipReason(step("C12-site"), prod, false, "release")).toBe(WEB_RELEASE_SKIP_REASON);
    expect(WEB_RELEASE_SKIP_REASON).toBe("the release declares web: release: the site ships the release's own signed bundle (site-bundle-deploy), not the serving one");
    for (const id of WEB_STEPS) expect(skipReason(step(id), side(id), false, "release"), id).toBeUndefined();
    // The onlyFor rule still comes first: a QA step on production is skipped as before.
    expect(skipReason(step("Q24b-site-bundle-deploy"), prod, false, "release")).toBe("prod");
  });

  test("web: serving, and no key, skip every webRelease step and run the site step", () => {
    for (const web of ["serving", undefined] as const) {
      for (const id of WEB_STEPS) expect(skipReason(step(id), side(id), false, web), id).toBe(WEB_SERVING_SKIP_REASON);
      expect(skipReason(step("Q24-site"), stage, false, web)).toBeUndefined();
      expect(skipReason(step("C12-site"), prod, false, web)).toBeUndefined();
    }
    expect(WEB_SERVING_SKIP_REASON).toBe("the release declares no web: release: the site keeps the bundle the host serves");
    // Every other template step runs or skips exactly as before under either value.
    for (const s of RELEASE_STEPS.filter((x) => x.webRelease !== true && !/-site$/.test(x.id))) {
      expect(skipReason(s, side(s.id), false, "release"), s.id).toBe(skipReason(s, side(s.id), false, "serving"));
    }
  });

  test("a stage run of the same list under web: release and web: serving journals one hash; only the skip records differ", async () => {
    const list: StepTemplate[] = [
      { id: "Q24-site", standing: [], description: "site", host: "target", phase: "qa", cmds: [["echo", "Q24-site"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "stage" },
      { id: "Q24b-site-bundle-deploy", standing: [], description: "deploy", host: "target", phase: "qa", cmds: [["echo", "Q24b-site-bundle-deploy"]], expectExit: 0, receipts: [], irreversible: false, onlyFor: "stage", webRelease: true },
    ];
    const runOnce = async (web: "release" | "serving") => {
      const s = fixture("stage");
      const d = fakeDeps({ receipt: "{}" });
      expect(await runRelease(["--target", s.targetFile, "--go", s.goFile, "--journal-root", s.journalRoot], d.deps, list, { web })).toBe(0);
      const j = JSON.parse(readFileSync(join(s.journalRoot, "stage", "20261008T120000Z", "run.json"), "utf8")) as RunJournal;
      const plan = d.logs.find((l) => l.startsWith("release:run plan"))!;
      return { j, ran: d.ran, planHash: /step list\s+([0-9a-f]{64})/.exec(plan)![1] };
    };
    const release = await runOnce("release");
    const serving = await runOnce("serving");
    expect(release.j.stepListHash).toBe(serving.j.stepListHash);
    expect(release.planHash).toBe(serving.planHash);
    expect(release.j.stepListHash).toBe(stepListHash(list));
    expect(release.ran).toEqual(["Q24b-site-bundle-deploy"]);
    expect(serving.ran).toEqual(["Q24-site"]);
    expect(release.j.steps["Q24-site"]).toMatchObject({ status: "skipped", skipped: WEB_RELEASE_SKIP_REASON });
    expect(serving.j.steps["Q24b-site-bundle-deploy"]).toMatchObject({ status: "skipped", skipped: WEB_SERVING_SKIP_REASON });
  });
});
