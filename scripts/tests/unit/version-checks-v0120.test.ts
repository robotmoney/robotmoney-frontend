// v0.12.0 version checks Q38 to Q45 (C26 to C33) (scripts/release/version-checks/v0.12.0/, tracking issue 1785): each
// check runs against a fixture context (its database, HTTP and docker answers) with a passing case (exit 0: no
// problem) and a red control (exit 1: a problem), and its pure decisions are tested. Then the runbook's scope and
// added steps.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { VersionCheckContext, VersionCheckResult } from "../../release/version-check.ts";
import apiContract, { apiContractProblems, EXPECTED_CONTRACT } from "../../release/version-checks/v0.12.0/api-contract.ts";
import analystSdkOptions, { headProblems, sdkProblems } from "../../release/version-checks/v0.12.0/analyst-sdk-options.ts";
import depositEarlyAccess, { depositProblems, GATE_LINE } from "../../release/version-checks/v0.12.0/deposit-early-access.ts";
import modelSelection, { modelSelectionProblems, wireIdOf } from "../../release/version-checks/v0.12.0/model-selection.ts";
import optimizers, { apiProblems, ENGINES, viewProblems } from "../../release/version-checks/v0.12.0/optimizers.ts";
import { portfolioBacktestsCheck, schemaProblems, frozenProblems, MIGRATION } from "../../release/version-checks/v0.12.0/portfolio-backtests.ts";
import { regimeEngineCheck, regimeEngineProblems, startedAtOf, settled, type PostBootRun } from "../../release/version-checks/v0.12.0/regime-engine.ts";
import regimeServedV5 from "../../release/version-checks/v0.12.0/regime-served-v5.ts";
import * as sdk from "../../../packages/analyst-sdk/src/index.ts";
import { loadReleaseRunbook, loadTemplate, READY_STEPS, sideBySideProblems } from "../../release/runbook.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const SHA = "a".repeat(40);
const exitOf = (r: VersionCheckResult) => (r.problems.length === 0 ? 0 : 1);

type Answer = { status: number; text: string };
interface Fixture {
  http?: Record<string, Answer>;
  db?: (text: string) => unknown[];
  docker?: (args: readonly string[]) => { code: number; stdout: string; stderr: string };
  commit?: string;
}
/** A VersionCheckContext whose reads answer from the fixture: HTTP by path (the query string dropped), SQL by a matcher. */
function ctxOf(f: Fixture): VersionCheckContext {
  return {
    release: "v0.12.0", instance: "stage_target", origin: "https://stage.example", runTs: "t",
    ...(f.commit ? { commit: f.commit } : {}),
    async db() {
      return { target: "fixture", close: async () => {}, query: async <T>(text: string) => (f.db ? f.db(text) : []) as T[] };
    },
    async http(path) {
      return f.http?.[path.split("?")[0]!] ?? { status: 404, text: "" };
    },
    docker: (args) => (f.docker ? f.docker(args) : { code: 1, stdout: "", stderr: "no docker" }),
    hostOrigin: async (port) => `http://127.0.0.1:${port}`,
    project: () => "rm_smoke_stack_fixture",
  };
}
const json = (body: unknown, status = 200): Answer => ({ status, text: JSON.stringify(body) });

/** docker for the regime checks: one analytics-producer that started at `startedAt`. */
const producerDocker = (startedAt: string) => (args: readonly string[]) => {
  if (args[0] === "ps") return { code: 0, stdout: "rm_smoke_stack_fixture-analytics-producer-1\n", stderr: "" };
  if (args[0] === "inspect") return { code: 0, stdout: `${startedAt}\n`, stderr: "" };
  return { code: 1, stdout: "", stderr: "unexpected" };
};
const BOOT = "2026-12-01T10:00:00.123456789Z";
const run = (id: string, label: string, outcome: string | null): PostBootRun => ({ id, label, outcome });

describe("Q38-api-contract/C26-api-contract (PRs 1782, 1792, 1799)", () => {
  test("the expected contract is the one contract/package.json carried at v0.12.0", () => {
    // On main, contract/package.json has moved past v0.12.0 (0.5.17 from issue 1808), so the check is
    // pinned to the version the v0.12.0 release commit shipped, not compared with the live file.
    expect(EXPECTED_CONTRACT).toBe("0.5.15");
  });
  test("exit 0: api 0.5.15 and the release commit", async () => {
    const r = await apiContract(ctxOf({ commit: SHA, http: { "/api/version": json({ api: "0.5.15", commit: SHA }) } }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: v0.11.0's contract, another commit, a non-200 and a non-JSON body", async () => {
    const r = await apiContract(ctxOf({ commit: SHA, http: { "/api/version": json({ api: "0.5.12", commit: "b".repeat(40) }) } }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain("reports api 0.5.12");
    expect(r.problems.join()).toContain("not the release commit");
    expect(apiContractProblems({ status: 503, text: "" }, SHA).problems.join()).toContain("503");
    expect(apiContractProblems({ status: 200, text: "<html>" }, SHA).problems.join()).toContain("not JSON");
    expect(apiContractProblems(json({ api: "0.5.13" }), undefined).problems.join()).toContain("reports api 0.5.13");
    // The QA tip before PR 1799 (releases-0.12.x at 15f85410) spoke 0.5.14.
    expect(apiContractProblems(json({ api: "0.5.14" }), undefined).problems.join()).toContain("reports api 0.5.14");
  });
});

/** SQL fixture for the ledger reads after the boot. */
const ledgerDb = (runs: PostBootRun[], more: (text: string) => unknown[] | undefined = () => undefined) => (text: string) => {
  const m = more(text);
  if (m !== undefined) return m;
  if (text.includes("FROM analytics_ledger_runs r") && text.includes("created_at >=")) return runs;
  return [];
};

describe("Q39-regime-engine/C27-regime-engine (PRs 1768, 1792)", () => {
  const fast = { waitMs: 0, pollMs: 1 };
  test("exit 0: the new producer's tick ran v5 alone and it succeeded", async () => {
    const r = await regimeEngineCheck(ctxOf({ docker: producerDocker(BOOT), db: ledgerDb([run("41", "v5", "succeeded")]) }), fast);
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
    expect(r.found).toMatchObject({ producerStartedAt: "2026-12-01T10:00:00.123Z" });
  });
  test("exit 1: a v4 run after the boot, a failed run, nothing yet, no producer", async () => {
    const v4 = await regimeEngineCheck(ctxOf({ docker: producerDocker(BOOT), db: ledgerDb([run("40", "v4", "succeeded"), run("41", "v5", "succeeded")]) }), fast);
    expect(exitOf(v4)).toBe(1);
    expect(v4.problems.join()).toContain("stamped v4");
    const failed = await regimeEngineCheck(ctxOf({ docker: producerDocker(BOOT), db: ledgerDb([run("41", "v5", "failed")]) }), fast);
    expect(failed.problems.join()).toContain("failed");
    const none = await regimeEngineCheck(ctxOf({ docker: producerDocker(BOOT), db: ledgerDb([]) }), fast);
    expect(none.problems.join()).toContain("no regime run began after");
    const noProducer = await regimeEngineCheck(ctxOf({ docker: () => ({ code: 0, stdout: "", stderr: "" }) }), fast);
    expect(noProducer.problems.join()).toContain("expected one running analytics-producer");
  });
  test("the pure decisions: start time, settling, a run still running", () => {
    expect(startedAtOf("0001-01-01T00:00:00Z\n")).toHaveProperty("error");
    expect(startedAtOf("")).toHaveProperty("error");
    expect(startedAtOf(BOOT)).toEqual({ at: "2026-12-01T10:00:00.123Z" });
    expect(settled([run("1", "v5", null)])).toBe(false);
    expect(settled([run("1", "v5", "degraded")])).toBe(false);
    expect(settled([run("1", "v5", "succeeded")])).toBe(true);
    expect(regimeEngineProblems([run("1", "v5", null)], "x").join()).toContain("no regime run that began after x succeeded");
  });
});

const KIND_CHECK = "CHECK ((artifact_kind = ANY (ARRAY['regime_snapshots'::text, 'regime_beside_snapshots'::text, 'research_signals'::text, 'warnings'::text, 'logs'::text, 'exceptions'::text, 'portfolio_backtests'::text])))";

describe("Q40-portfolio-backtests/C28-portfolio-backtests (PR 1782, migration 0137, D99)", () => {
  const fast = { waitMs: 0, pollMs: 1 };
  const schema = (ledger: string[], def: string | null, validated = true) => (text: string) => {
    if (text.startsWith("SELECT name FROM schema_migrations")) return ledger.map((name) => ({ name }));
    if (text.includes("FROM pg_constraint")) return def === null ? [] : [{ def, validated }];
    return undefined;
  };
  const frozen = (rows: unknown[]) => (text: string) => (text.includes("artifact_kind = 'portfolio_backtests'") ? rows : undefined);
  const both = (...fs: ((t: string) => unknown[] | undefined)[]) => (t: string) => { for (const f of fs) { const r = f(t); if (r !== undefined) return r; } return undefined; };
  test("migration 0137 is in backend/migrations", () => {
    expect(readdirSync(join(repoRoot, "backend/migrations"))).toContain(MIGRATION);
  });
  test("exit 0: 0137 recorded, the CHECK widened and validated, the v5 run froze one artifact of one element", async () => {
    const db = ledgerDb([run("41", "v5", "succeeded")], both(schema(["0136_regime_beside_snapshots.sql", MIGRATION], KIND_CHECK), frozen([{ id: "9", elements: 1, asof: "2026-11-30" }])));
    const r = await portfolioBacktestsCheck(ctxOf({ docker: producerDocker(BOOT), db }), fast);
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: 0137 unrecorded, the CHECK old or not valid, no artifact, two artifacts, a malformed payload", async () => {
    const db = ledgerDb([run("41", "v5", "succeeded")], both(schema(["0136_regime_beside_snapshots.sql"], KIND_CHECK.replace(", 'portfolio_backtests'::text", ""), false), frozen([])));
    const r = await portfolioBacktestsCheck(ctxOf({ docker: producerDocker(BOOT), db }), fast);
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain(`does not record ${MIGRATION}`);
    expect(r.problems.join()).toContain("does not accept portfolio_backtests");
    expect(r.problems.join()).toContain("NOT VALID");
    expect(r.problems.join()).toContain("froze 0 portfolio_backtests artifacts");
    expect(schemaProblems({ ledger: [MIGRATION], kindCheck: KIND_CHECK.replace("'logs'::text, ", ""), kindCheckValidated: true }).join()).toContain("no longer accepts logs");
    expect(schemaProblems({ ledger: [MIGRATION.replace(/\.sql$/, "")], kindCheck: null, kindCheckValidated: false }).join()).toContain("does not exist");
    expect(frozenProblems({ runId: "4", artifacts: 2, elements: 1, asof: "2026-11-30" }, "x").join()).toContain("froze 2");
    expect(frozenProblems({ runId: "4", artifacts: 1, elements: 3, asof: null }, "x").join()).toContain("3 array element(s)");
    expect(frozenProblems({ runId: null, artifacts: 0, elements: null, asof: null }, "x").join()).toContain("no v5 regime run");
  });
});

const optimizersBody = (over: Record<string, unknown> = {}) => ({
  latest: { run: { runId: "41", artifactId: "9", vintageId: null, methodology: "v5" }, engines: ENGINES.map((key) => ({ key })), benchmarks: ["cash", "sp500", "eth"].map((key) => ({ key })) },
  staleness: {}, source: "ledger", methodology: "v5", ...over,
});
const optimizersHttp = (body: unknown): Record<string, Answer> => ({
  "/optimizers": { status: 200, text: "<html>" },
  "/views/optimizers.html": { status: 200, text: '<section x-data="optimizersView()">' },
  "/api/dashboards/optimizers": json(body),
});

describe("Q41-optimizers/C29-optimizers (PRs 1756, 1782)", () => {
  const newest = (id: string | null) => (text: string) => (text.includes("artifact_kind = 'portfolio_backtests'") && id !== null ? [{ id }] : []);
  test("exit 0: the view, and the route serving the newest v5 artifact with six engines and three benchmarks", async () => {
    // A 400 for the unknown methodology: the fixture answers by path, so the red control below overrides it.
    const http = optimizersHttp(optimizersBody());
    const ctx = ctxOf({ http, db: newest("9") });
    const real = ctx.http;
    ctx.http = async (p) => (p.includes("methodology=v0") ? json({ error: "x", allowed: ["v3", "v4", "v5"] }, 400) : real(p));
    const r = await optimizers(ctx);
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: no view, a v4 answer, a stale artifact, the engines out of order, no 400", async () => {
    const r = await optimizers(ctxOf({ http: { "/api/dashboards/optimizers": json(optimizersBody({ methodology: "v4" })) }, db: newest("10") }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain("/optimizers answered 404");
    expect(r.problems.join()).toContain('not "v5"');
    expect(r.problems.join()).toContain("not the newest portfolio_backtests artifact 10");
    expect(r.problems.join()).toContain("an unknown methodology answered");
    const engines = optimizersBody();
    (engines.latest as { engines: { key: string }[] }).engines.reverse();
    expect(apiProblems(json(engines), json({ allowed: ["v5"] }, 400), "9").join()).toContain("the engines are");
    expect(apiProblems(json(optimizersBody({ latest: null })), json({ allowed: ["v5"] }, 400), null).join()).toContain("serves no latest snapshot");
    expect(viewProblems({ status: 200, text: "" }, { status: 200, text: "<div>" }).join()).toContain("does not mount optimizersView()");
  });
});

describe("Q42-regime-served-v5/C30-regime-served-v5 (PRs 1792, 1799; its pure decisions are also in regime-served-v5-check.test.ts)", () => {
  // The 2026-11-30 stage row (issue 1798): composite the 1/n panel mean, compositeRank the label series.
  const STAGE = { macroIndex: 0.33213364572366744, onchainIndex: 0.29613291189648355, factorIndex: 0.3326220106105975, composite: 0.3202961894102495, compositeRank: 0.018465909090909092 };
  const row = (date: string, version = "v5") => ({ date, version, regime: "neutral", ...STAGE });
  const served = { latest: row("2026-12-01"), history: [row("2026-11-30"), row("2026-12-01")], staleness: {}, source: "ledger", methodology: "v5" };
  const db = (label: string) => (text: string) => (text.includes("version_label AS label") ? [{ label }] : []);
  test("exit 0: the newest regime run is v5 and the default answer is the v5 line", async () => {
    const r = await regimeServedV5(ctxOf({ db: db("v5"), http: { "/api/dashboards/regime-snapshots": json(served) } }));
    expect(r.problems).toEqual([]);
  });
  test("exit 1: the newest run is v4 and the default answer is v0.11.0's (no methodology, a v4 latest)", async () => {
    const r = await regimeServedV5(ctxOf({ db: db("v4"), http: { "/api/dashboards/regime-snapshots": json({ latest: row("2026-12-01", "v4"), history: [] }) } }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain("stamped v4");
  });
  test("exit 1: the default answer of the QA tip before PR 1799, whose composite is the rank and which has no compositeRank", async () => {
    const { compositeRank: rank, ...noRank } = row("2026-12-01");
    const before = { ...served, latest: { ...noRank, composite: rank }, history: [{ ...noRank, composite: rank }] };
    const r = await regimeServedV5(ctxOf({ db: db("v5"), http: { "/api/dashboards/regime-snapshots": json(before) } }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain("compositeRank is null, not a number in [0, 1]");
    expect(r.problems.join()).toContain("is not the 1/n mean");
  });
});

describe("Q43-deposit-early-access/C31-deposit-early-access (PR 1656)", () => {
  const access = readFileSync(join(repoRoot, "frontend/public/assets/js/app/lib/deposit/access.js"), "utf8");
  const view = readFileSync(join(repoRoot, "frontend/public/views/deposit.html"), "utf8");
  const http = (accessText: string): Record<string, Answer> => ({
    "/deposit": { status: 200, text: "<html>" },
    "/views/deposit.html": { status: 200, text: view },
    "/assets/js/app/lib/deposit/access.js": { status: 200, text: accessText },
  });
  test("exit 0: the release's own files, served: the view mounts the gate and GATE_ON is true", async () => {
    const r = await depositEarlyAccess(ctxOf({ http: http(access) }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: the gate off, the page missing (web-v0.4.0 serves no deposit view)", async () => {
    const off = await depositEarlyAccess(ctxOf({ http: http(access.replace(GATE_LINE, "export const GATE_ON = false;")) }));
    expect(exitOf(off)).toBe(1);
    expect(off.problems.join()).toContain("the gate is off");
    expect(depositProblems({ status: 404, text: "" }, { status: 404, text: "" }, { status: 404, text: "" })).toHaveLength(3);
    expect(depositProblems({ status: 200, text: "" }, { status: 200, text: "<div>" }, { status: 200, text: GATE_LINE }).join()).toContain("does not mount the early access gate");
  });
});

describe("Q44-model-selection/C32-model-selection (PR 1777)", () => {
  const docker = (wireIds: Record<string, string | null>) => (args: readonly string[]) => {
    if (args[0] === "ps") return { code: 0, stdout: Object.keys(wireIds).join("\n"), stderr: "" };
    const name = args[args.length - 1]!;
    const env = ["RM_INFERENCE_KEY=secret-never-read", ...(wireIds[name] ? [`RM_INFERENCE_WIRE_ID=${wireIds[name]}`] : [])];
    return { code: 0, stdout: JSON.stringify(env), stderr: "" };
  };
  const judge = (model: string | null) => (text: string) => (text.includes("swarm_judge_config") ? [{ model }] : []);
  test("exit 0: the release's registry refuses free, the agents run paid models, the judge is paid", async () => {
    const r = await modelSelection(ctxOf({ docker: docker({ "participant-agent-athena": "deepseek-v4.1-flash" }), db: judge("kimi-k2.7-code") }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
    expect(JSON.stringify(r.found)).not.toContain("secret-never-read");
  });
  test("exit 1: a keyless agent, an agent with no model, a keyless judge, no agent at all", async () => {
    const r = await modelSelection(ctxOf({ docker: docker({ a: "nemotron-3-ultra-free", b: null }), db: judge("big-pickle") }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain("a runs the keyless model nemotron-3-ultra-free");
    expect(r.problems.join()).toContain("b names no RM_INFERENCE_WIRE_ID");
    expect(r.problems.join()).toContain("stored judge model big-pickle is keyless");
    expect(modelSelectionProblems({ families: ["deepseek", "free"], free: { resolved: "opencode/big-pickle" } }, [], null).join()).toContain("still lists the free family");
    expect(modelSelectionProblems({ families: [], free: { resolved: "opencode/big-pickle" } }, [], null).join()).toContain("must throw");
    expect(modelSelectionProblems({ families: [], free: { threw: "x" } }, [], null).join()).toContain("no running agent participant");
    expect(wireIdOf(["RM_INFERENCE_WIRE_ID=  "])).toBeNull();
  });
});

describe("Q45-analyst-sdk-options/C33-analyst-sdk-options (PRs 1780, 1782, 1796)", () => {
  test("exit 0: the checkout's SDK (the release commit's) and its HEAD", async () => {
    expect(sdkProblems(sdk as unknown as Record<string, unknown>)).toEqual([]);
    const r = await analystSdkOptions(ctxOf({}));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: another commit, a missing export, DEFAULT_COMPUTE_VERSION back, a v4 default", async () => {
    const r = await analystSdkOptions(ctxOf({ commit: "0".repeat(40) }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain("not the release commit");
    const { OPTIMIZERS_PRESET: _gone, ...noPreset } = sdk as unknown as Record<string, unknown>;
    expect(sdkProblems(noPreset).join()).toContain("does not export OPTIMIZERS_PRESET");
    const s = sdk as unknown as Record<string, unknown>;
    expect(sdkProblems({ ...s, DEFAULT_COMPUTE_VERSION: "v4" }).join()).toContain("still exports DEFAULT_COMPUTE_VERSION");
    expect(sdkProblems({ ...s, CURRENT_REGIME_VERSION: "v4", regimeRulesOf: () => (s.REGIME_RULES as Record<string, unknown>).v4 }).join()).toContain("CURRENT_REGIME_VERSION is v4");
    expect(sdkProblems({ ...s, regimeRulesOf: () => (s.REGIME_RULES as Record<string, unknown>).v4 }).join()).toContain("does not return REGIME_RULES.v5");
    expect(headProblems(null, SHA).join()).toContain("could not be read");
    expect(headProblems("b".repeat(40), undefined)).toEqual([]);
  });
});

describe("the v0.12.0 runbook's scope and added steps (issue 1785)", () => {
  const rb = loadReleaseRunbook("v0.12.0");
  test("the scope names every migration the range adds, each with a check", () => {
    const at0110 = 136; // the newest migration v0.11.0 shipped: 0136_regime_beside_snapshots
    const at0120 = 137; // the newest migration v0.12.0 ships. Bounded so a later migration on main does not turn this release's test red.
    const pending = readdirSync(join(repoRoot, "backend/migrations")).filter((f) => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) > at0110 && Number(f.slice(0, 4)) <= at0120).map((f) => f.replace(/\.sql$/, "")).sort();
    expect(pending).toEqual(["0137_portfolio_backtests_artifact"]);
    for (const m of pending) expect(rb.scope.some((e) => e.what.includes(m) && e.check !== undefined), m).toBe(true);
  });
  test("the scope lists the 17 PRs from v0.11.0 to the scope commit; every check names a step, every none a reason", () => {
    expect(rb.scope.map((e) => e.pr).sort((a, b) => a - b)).toEqual([1656, 1756, 1762, 1768, 1770, 1774, 1775, 1777, 1779, 1780, 1781, 1782, 1784, 1792, 1796, 1799, 1801]);
    const ids = new Set(rb.steps.map((s) => s.id));
    for (const e of rb.scope) {
      if (e.check !== undefined) expect(ids.has(e.check), `${e.pr} ${e.check}`).toBe(true);
      else expect((e.none ?? "").length, String(e.pr)).toBeGreaterThan(5);
    }
  });
  test("every added step carries added: v0.12.0, every added step after READY declares after, and each version check has its file and test", () => {
    const template = new Set(loadTemplate().steps.map((s) => s.id));
    const added = rb.steps.filter((s) => !template.has(s.id));
    expect(added.map((s) => s.id)).toEqual([
      "Q16a-csvb-install", "Q16b-server-image-build", "Q38-api-contract", "Q39-regime-engine", "Q40-portfolio-backtests", "Q41-optimizers", "Q42-regime-served-v5",
      "Q43-deposit-early-access", "Q44-model-selection", "Q45-analyst-sdk-options",
      "C03a-csvb-install", "C03b-server-image-build", "C26-api-contract", "C27-regime-engine", "C28-portfolio-backtests", "C29-optimizers", "C30-regime-served-v5",
      "C31-deposit-early-access", "C32-model-selection", "C33-analyst-sdk-options",
    ]);
    for (const s of added) expect(s.added, s.id).toBe("v0.12.0");
    expect(sideBySideProblems(rb)).toEqual([]);
    for (const s of added) {
      const ready = READY_STEPS[s.phase];
      if (ready !== undefined && rb.steps.indexOf(s) > rb.steps.findIndex((x) => x.id === ready)) expect(s.after, s.id).toContain(ready);
    }
    const files = readdirSync(join(repoRoot, "scripts/release/version-checks/v0.12.0")).sort();
    const named = added.filter((x) => x.cmds[0]?.includes("scripts/release/version-check.ts")).map((s) => `${s.cmds[0]![s.cmds[0]!.indexOf("--check") + 1]!}.ts`);
    expect([...new Set(named)].sort()).toEqual(files);
    const thisFile = readFileSync(import.meta.path, "utf8");
    for (const f of files) expect(thisFile, f).toContain(`version-checks/v0.12.0/${f}`);
  });
  test("the checks through the public origin wait for the release's own bundle; the regime checks wait for the new producer's tick", () => {
    const step = (id: string) => rb.steps.find((s) => s.id === id)!;
    // Every added check that reads the public origin waits for the site check, which ends after any swap (issue 1785,
    // stage run 20261130T223819Z: Q36 read the origin inside Q24b's swap and got a 502).
    for (const id of ["Q38-api-contract", "Q41-optimizers", "Q42-regime-served-v5", "Q43-deposit-early-access"]) expect(step(id).after, id).toContain("Q24c-site-check");
    for (const id of ["C26-api-contract", "C29-optimizers", "C30-regime-served-v5", "C31-deposit-early-access"]) expect(step(id).after, id).toContain("C12c-site-check");
    for (const id of ["Q40-portfolio-backtests", "Q42-regime-served-v5"]) expect(step(id).after, id).toContain("Q39-regime-engine");
    expect(step("Q41-optimizers").after).toContain("Q40-portfolio-backtests");
  });
  test("the v0.11.0 main-line regime check is not carried: it fails by design once v5 is served", () => {
    expect(rb.steps.some((s) => s.cmds.flat().includes("regime-main-line"))).toBe(false);
  });
  test("the recovery decides the site in a backend-only rollback, and the notes record the owner items and the known gap", () => {
    expect(rb.recovery).toContain("A backend-only rollback is not done on its own");
    expect(rb.recovery).toContain("--rollback");
    for (const s of ["D99 is Accepted", "regime_model", "D94", "D96", "issue 1794", "regime-main-line"]) expect(rb.notes ?? "", s).toContain(s);
  });
});

// Stage run 20261130T213134Z failed Q24b: PR 1656 changed website-server/Caddyfile, no boot builds the server image, and the
// bundle swap ran on the previous release's image with its CSP. The release builds the image before each site swap.
describe("Q16b/C03b-server-image-build (issue 1785, PR 1656's Caddyfile)", () => {
  const rb = loadReleaseRunbook("v0.12.0");
  const BUILD = ["docker", "build", "--pull", "-f", "website-server/Dockerfile.caddy", "--build-arg", "PLATFORM_COMMIT={commit}", "-t", "robotmoney-website-server:{instance}", "website-server"];
  const buildsBefore = (steps: readonly { id: string; cmds: readonly (readonly string[])[] }[], build: string, swap: string): boolean => {
    const b = steps.findIndex((s) => s.id === build);
    return b >= 0 && b < steps.findIndex((s) => s.id === swap) && JSON.stringify(steps[b]!.cmds) === JSON.stringify([BUILD]);
  };
  test("each target builds this release's server image on the host before its site steps, with the same command", () => {
    expect(buildsBefore(rb.steps, "Q16b-server-image-build", "Q24b-site-bundle-deploy")).toBe(true);
    expect(buildsBefore(rb.steps, "C03b-server-image-build", "C12b-site-bundle-deploy")).toBe(true);
    for (const id of ["Q16b-server-image-build", "C03b-server-image-build"]) {
      const s = rb.steps.find((x) => x.id === id)!;
      expect([s.host, s.irreversible, s.added], id).toEqual(["target", false, "v0.12.0"]);
    }
    // red: a runbook without the build, or with it after the swap, fails.
    expect(buildsBefore(rb.steps.filter((s) => s.id !== "C03b-server-image-build"), "C03b-server-image-build", "C12b-site-bundle-deploy")).toBe(false);
    const late = [...rb.steps.filter((s) => s.id !== "Q16b-server-image-build"), rb.steps.find((s) => s.id === "Q16b-server-image-build")!];
    expect(buildsBefore(late, "Q16b-server-image-build", "Q24b-site-bundle-deploy")).toBe(false);
  });
});
