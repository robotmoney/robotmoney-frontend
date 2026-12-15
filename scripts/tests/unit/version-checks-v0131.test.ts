// v0.13.1 version checks Q38 to Q43 (C26 to C31) and Q34a-analytics-load-check (scripts/release/version-checks/v0.13.1/,
// tracking issue 1878): each check runs against a fixture context (its database, HTTP and docker answers) with a passing
// case (exit 0: no problem) and a red control (exit 1: a problem), and its pure decisions are tested. Then the runbook's
// scope and added steps.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VersionCheckContext, VersionCheckResult } from "../../release/version-check.ts";
import analyticsLoadCheck, { RECEIPT, ROUTES_1829 } from "../../release/version-checks/v0.13.1/analytics-load-check.ts";
import apiContract, { apiContractProblems, EXPECTED_CONTRACT } from "../../release/version-checks/v0.13.1/api-contract.ts";
import archiveRecordBuild, { buildProblems, failedBuildLines } from "../../release/version-checks/v0.13.1/archive-record-build.ts";
import connectTimeoutLog, { EXCERPT, PATH, prefixProblems, PROBE, RULE, ruleOf, WANT_BUG, WANT_TIMEOUT } from "../../release/version-checks/v0.13.1/connect-timeout-log.ts";
import targetsInForce, { START, targetsInForceProblems } from "../../release/version-checks/v0.13.1/targets-in-force.ts";
import vintageMemberKeys, { DROPPED_INDEX, DROPPED_KEYS, keysProblems, type KeysRead } from "../../release/version-checks/v0.13.1/vintage-member-keys.ts";
import viewSwing, { swingProblems, swingShapeProblem, type SwingRead } from "../../release/version-checks/v0.13.1/view-swing.ts";
import { loadReleaseRunbook, loadTemplate, READY_STEPS, sideBySideProblems } from "../../release/runbook.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const SHA = "a".repeat(40);
const exitOf = (r: VersionCheckResult) => (r.problems.length === 0 ? 0 : 1);

type Answer = { status: number; text: string };
type DockerAnswer = { code: number; stdout: string; stderr: string };
interface Fixture {
  http?: Record<string, Answer>;
  db?: (text: string) => unknown[];
  commit?: string;
  receiptDir?: string;
  /** docker answers by subcommand (`ps`, `inspect`, `logs`, `exec`); absent: docker answers nothing. */
  docker?: Partial<Record<string, DockerAnswer>>;
}
/** A VersionCheckContext whose reads answer from the fixture: HTTP by path (the query string dropped), SQL by a matcher. */
function ctxOf(f: Fixture): VersionCheckContext {
  return {
    release: "v0.13.1", instance: "stage_target", origin: "https://stage.example", runTs: "t",
    ...(f.commit ? { commit: f.commit } : {}),
    ...(f.receiptDir ? { receiptDir: f.receiptDir } : {}),
    async db() {
      return { target: "fixture", close: async () => {}, query: async <T>(text: string) => (f.db ? f.db(text) : []) as T[] };
    },
    async http(path) {
      return f.http?.[path.split("?")[0]!] ?? { status: 404, text: "" };
    },
    docker: (args) => f.docker?.[args[0]!] ?? { code: 1, stdout: "", stderr: "no docker" },
    hostOrigin: async (port) => `http://127.0.0.1:${port}`,
    project: () => "rm_smoke_stack_fixture",
  };
}
const json = (body: unknown, status = 200): Answer => ({ status, text: JSON.stringify(body) });
/** A SQL matcher: the first key the statement contains names the rows it answers. */
const sql = (table: [string, unknown[]][]) => (text: string) => table.find(([k]) => text.includes(k))?.[1] ?? [];
const LEDGER = ["0145_lobster_coins_liquidity", "0146_swarm_session_view_swing", "0147_vintage_members_drop_version_fkeys"].map((name) => ({ name }));
const ok = (stdout: string): DockerAnswer => ({ code: 0, stdout, stderr: "" });
const API_STARTED = "2026-12-15T10:00:00.000Z";
const apiDocker = (more: Partial<Record<string, DockerAnswer>> = {}) => ({ ps: ok("abc123\n"), inspect: ok(`${API_STARTED}\n`), ...more });

describe("Q38-api-contract/C26-api-contract", () => {
  test("the expected contract is contract/package.json on this branch (the QA tip carries it to the release commit)", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "contract", "package.json"), "utf8")) as { version: string };
    expect(EXPECTED_CONTRACT).toBe(pkg.version);
  });
  test("exit 0: this release's contract and the release commit", async () => {
    const r = await apiContract(ctxOf({ commit: SHA, http: { "/api/version": json({ api: EXPECTED_CONTRACT, commit: SHA }) } }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: v0.13.0's contract, another commit, a non-200 and a non-JSON body", async () => {
    const r = await apiContract(ctxOf({ commit: SHA, http: { "/api/version": json({ api: "0.5.25", commit: "b".repeat(40) }) } }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain("0.5.25");
    expect(r.problems.join()).toContain("not the release commit");
    expect(apiContractProblems({ status: 503, text: "" }, SHA).problems).toEqual(["GET /api/version answered 503, not 200"]);
    expect(apiContractProblems({ status: 200, text: "<html>" }, SHA).problems).toEqual(["GET /api/version is not JSON"]);
  });
});

describe("Q39-view-swing/C27-view-swing (PR 1875, issue 1834, migration 0146)", () => {
  const SWING = { covarianceDate: "2026-12-14", current: 12.3, recommendation: 10.1, views: { t1: 9.8, t2: 14 } };
  const NEW = "11111111-1111-1111-1111-111111111111", OLD = "22222222-2222-2222-2222-222222222222";
  const rows = (newSwing: unknown) => [
    { id: NEW, publishedAt: "2026-12-15T12:00:00.000Z", swing: newSwing === null ? null : JSON.stringify(newSwing) },
    { id: OLD, publishedAt: "2026-12-14T12:00:00.000Z", swing: null },
  ];
  const db = (newSwing: unknown, ledger = LEDGER, type = "jsonb") => sql([["schema_migrations", ledger], ["information_schema.columns", [{ type }]], ["FROM swarm_sessions", rows(newSwing)]]);
  const served = (viewSwing: unknown) => ({ [`/api/swarm/sessions/${NEW}`]: json({ session: { id: NEW, viewSwing }, takes: [] }) });

  test("exit 0: 0146 recorded, jsonb column, the session published after the api started stores and serves its figures", async () => {
    const r = await viewSwing(ctxOf({ db: db(SWING), http: served(SWING), docker: apiDocker() }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
    expect(r.found.publishedSinceApiStart).toEqual([NEW]);
  });
  test("exit 0: no session published since the api started, and the newest serves viewSwing null as stored", async () => {
    const before = sql([["schema_migrations", LEDGER], ["information_schema.columns", [{ type: "jsonb" }]], ["FROM swarm_sessions", [{ id: NEW, publishedAt: "2026-12-14T12:00:00.000Z", swing: null }]]]);
    const r = await viewSwing(ctxOf({ db: before, http: served(null), docker: apiDocker() }));
    expect(r.problems).toEqual([]);
  });
  test("exit 1: an api older than PR 1875 serves no viewSwing key; a session published since the api started stores none", async () => {
    const r = await viewSwing(ctxOf({ db: db(null), http: { [`/api/swarm/sessions/${NEW}`]: json({ session: { id: NEW }, takes: [] }) }, docker: apiDocker() }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain("older than PR 1875");
    expect(r.problems.join()).toContain(`session ${NEW} was published at`);
  });
  test("exit 1: 0146 not recorded, no column, a served value unlike the stored one, an unreadable api start", async () => {
    const r = await viewSwing(ctxOf({ db: sql([["schema_migrations", LEDGER.slice(0, 1)], ["FROM swarm_sessions", rows(SWING)]]), http: served({ ...SWING, current: 1 }), docker: { ps: ok("abc\n") } }));
    expect(r.problems.join()).toContain("does not record 0146_swarm_session_view_swing.sql");
    expect(r.problems.join()).toContain("has no column view_swing");
    expect(r.problems.join()).toContain("is not the stored");
    expect(r.problems.join()).toContain("start cannot be read");
  });
  test("swingShapeProblem holds the contract's shape", () => {
    expect(swingShapeProblem("s", SWING)).toBeNull();
    expect(swingShapeProblem("s", { covarianceDate: null, current: null, recommendation: null, views: {} })).toBeNull();
    expect(swingShapeProblem("s", { ...SWING, covarianceDate: "14 Dec" })).toContain("covarianceDate");
    expect(swingShapeProblem("s", { ...SWING, current: "12" })).toContain("current");
    expect(swingShapeProblem("s", { ...SWING, views: { t1: "x" } })).toContain("views");
    expect(swingShapeProblem("s", { covarianceDate: null, current: 1, recommendation: null, views: {} })).toContain("figures are stored");
    expect(swingShapeProblem("s", [])).toContain("not an object");
    const read: SwingRead = { ledger: LEDGER.map((l) => l.name), columnType: "jsonb", published: [{ id: NEW, publishedAt: null, swing: JSON.stringify({ ...SWING, recommendation: "x" }) }] };
    expect(swingProblems(read, API_STARTED, null).join()).toContain("recommendation");
  });
});

describe("Q40-targets-in-force/C28-targets-in-force (PR 1874, issue 1812)", () => {
  const days = (n: number) => Array.from({ length: n }, (_, i) => new Date(Date.parse(`${START}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10));
  const series = (n: number) => days(n).map((date, i) => ({ date, value: 100 + i * 0.1 }));
  const returns = { oneMonth: 0.01, threeMonths: null, sinceStart: 0.02 };
  const ASOF = days(42).at(-1)!;
  const body = (over: Record<string, unknown> = {}) => ({
    subjectId: "robotmoney-allocation", start: START, asof: ASOF, methodVersion: "track-record-v1", costBps: 10, base: 100, rebalanceFrequency: "daily", portfolios: [],
    targetsInForce: { asof: ASOF, methodVersion: "track-record-v1", values: series(42), cumulativeReturn: 0.02, annualisedVolatility: 0.3, maxDrawdown: -0.05, sharpe: 0.4, turnover: 0.2, rebalances: 2, returns, targets: [{ date: START, weights: { crypto: 0.6, real_world_assets: 0.4 } }, { date: days(10).at(-1), weights: { crypto: 0.5, real_world_assets: 0.5 } }] },
    benchmarks: { sp500: { values: series(42), returns }, tbills: { values: series(42), returns } },
    ...over,
  });
  const at = (b: unknown, status = 200) => ({ "/api/swarm/subjects/robotmoney-allocation/track-record": json(b, status) });

  test("exit 0: the targets in force and both benchmarks, one value a day from 4 Nov to asof", async () => {
    const r = await targetsInForce(ctxOf({ http: at(body()) }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: an api older than PR 1874 serves neither block nor rebalanceFrequency", async () => {
    const { targetsInForce: _t, benchmarks: _b, rebalanceFrequency: _f, ...old } = body();
    const r = await targetsInForce(ctxOf({ http: at(old) }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems.filter((p) => p.includes("older than PR 1874"))).toHaveLength(3);
  });
  test("exit 1: a gap in a series, a short benchmark, a positive drawdown, targets after asof, bad window returns, a 503", () => {
    const b = body();
    const t = b.targetsInForce as Record<string, unknown>;
    const gapped = [...series(42)]; gapped.splice(5, 1);
    const p = targetsInForceProblems(json({ ...b, targetsInForce: { ...t, values: gapped, maxDrawdown: 0.1, targets: [{ date: START, weights: {} }, { date: "2027-01-01", weights: {} }], returns: { oneMonth: "x" } }, benchmarks: { sp500: { values: series(40), returns }, tbills: { values: series(42) } } }));
    expect(p.join()).toContain("one value per calendar day");
    expect(p.join()).toContain("maxDrawdown is 0.1");
    expect(p.join()).toContain("is after the asof");
    expect(p.join()).toContain("returns.oneMonth");
    expect(p.join()).toContain(`benchmarks.sp500's last value is ${days(40).at(-1)}`);
    expect(p.join()).toContain("benchmarks.tbills serves no window returns");
    expect(targetsInForceProblems({ status: 503, text: "" })).toEqual(["GET /api/swarm/subjects/robotmoney-allocation/track-record answered 503, not 200"]);
  });
});

describe("Q41-vintage-member-keys/C29-vintage-member-keys (PR 1880, issue 1876, migration 0147)", () => {
  const after = { analytics_vintage_members_vintage_id_fkey: "analytics_data_vintages" };
  const before = { ...after, [DROPPED_KEYS[0]]: "source_value_versions", [DROPPED_KEYS[1]]: "source_value_versions" };
  const db = (fks: Record<string, string>, idx: string[], ledger = LEDGER) => sql([
    ["schema_migrations", ledger], ["to_regclass", [{ ok: true }]],
    ["pg_constraint", Object.entries(fks).map(([name, ref]) => ({ name, ref: `public.${ref}` }))], ["pg_indexes", idx.map((name) => ({ name }))],
  ]);

  test("exit 0: 0147 recorded, no key into source_value_versions, the vintage key kept, the index gone", async () => {
    const r = await vintageMemberKeys(ctxOf({ db: db(after, ["analytics_vintage_members_pkey"]) }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: the v0.13.0 schema keeps both keys and the index, and 0147 is not recorded", async () => {
    const r = await vintageMemberKeys(ctxOf({ db: db(before, ["analytics_vintage_members_pkey", DROPPED_INDEX], LEDGER.slice(0, 2)) }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain("does not record 0147_vintage_members_drop_version_fkeys.sql");
    for (const k of DROPPED_KEYS) expect(r.problems.join()).toContain(k);
    expect(r.problems.join()).toContain(`${DROPPED_INDEX} still exists`);
  });
  test("exit 1: the key into analytics_data_vintages lost, or no table", () => {
    const read: KeysRead = { ledger: LEDGER.map((l) => l.name), table: true, foreignKeys: {}, indexes: [] };
    expect(keysProblems(read).join()).toContain("lost its foreign key into analytics_data_vintages");
    expect(keysProblems({ ...read, table: false }).join()).toContain("does not exist");
  });
});

describe("Q42-archive-record-build/C30-archive-record-build (PR 1881, issue 1877)", () => {
  const OLD = "2026-12-14T17:14:19.037Z [public-archive] backup 2026-12-14T000000Z: the record build failed: canceling statement due to statement timeout";
  const NEW = "2026-12-15T10:04:00.000Z [public-archive] backup 2026-12-15T000000Z: the record build failed: analytics_vintage_members chain step at 2026-12-15T000000Z: canceling statement due to statement timeout";
  const CLEAN = "2026-12-15T10:01:00.000Z [api] listening\n2026-12-15T10:02:00.000Z [public-archive] backup 2026-12-15T000000Z: record built in 812 ms";

  test("exit 0: the api's log since its start holds no failed record build", async () => {
    const r = await archiveRecordBuild(ctxOf({ docker: apiDocker({ logs: ok(CLEAN) }) }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: a failed build in the v0.13.0 shape or PR 1881's, no api container, an unreadable log", async () => {
    const r = await archiveRecordBuild(ctxOf({ docker: apiDocker({ logs: { code: 0, stdout: `${CLEAN}\n${NEW}`, stderr: OLD } }) }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems).toHaveLength(2);
    expect(failedBuildLines(`${OLD}\n${CLEAN}\n${NEW}`)).toEqual([OLD, NEW]);
    expect(buildProblems(null)).toEqual(["there is not exactly one api container, so its log cannot be read"]);
    expect(buildProblems({ code: 1, text: "" })).toEqual(["docker logs of the api container exited 1"]);
    expect(exitOf(await archiveRecordBuild(ctxOf({ docker: { ps: ok("a\nb\n") } })))).toBe(1);
  });
});

describe("Q43-connect-timeout-log/C31-connect-timeout-log (PR 1879, issue 1872)", () => {
  const printed = (timeout: string, bug = WANT_BUG) => ok(`${JSON.stringify({ timeout, bug })}\n`);

  test("exit 0: the running api names CONNECT_TIMEOUT on a 503 and the gate classifies it as expected", async () => {
    const r = await connectTimeoutLog(ctxOf({ docker: apiDocker({ exec: printed(WANT_TIMEOUT) }) }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: a v0.13.0 api keeps the bare prefix, which the gate does not classify; a failed probe; no container", async () => {
    const r = await connectTimeoutLog(ctxOf({ docker: apiDocker({ exec: printed(`api error (503 ${PATH}):`) }) }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain("older than PR 1879");
    expect(r.problems.join()).toContain(`not ${RULE}`);
    expect(prefixProblems({ code: 1, stdout: "", stderr: "error: Cannot find module" }).join()).toContain("exited 1");
    expect(prefixProblems(null)).toEqual(["there is not exactly one api container, so its code cannot be asked"]);
    expect(prefixProblems(printed(WANT_TIMEOUT, `api error (500 ${PATH}) CONNECT_TIMEOUT:`)).join()).toContain("handler bug");
  });
  test("the committed gate rules: the served headline with bun's excerpt is the 1872 rule, the old headline is unclassified", () => {
    expect(ruleOf(`${WANT_TIMEOUT} ${EXCERPT}`)).toBe(RULE);
    expect(ruleOf(`api error (503 ${PATH}): ${EXCERPT}`)).not.toBe(RULE);
  });
  test("the probe imports the api's own dbFailureLogPrefix and prints one JSON line", () => {
    expect(PROBE).toContain('from "/app/src/api/db-failure.ts"');
    expect(PROBE).toContain('code: "CONNECT_TIMEOUT"');
    // The api image copies backend/ to /app (backend/Dockerfile), so the path names the served module.
    expect(readFileSync(join(repoRoot, "backend", "Dockerfile"), "utf8")).toMatch(/^COPY backend\/ \/app\/$/m);
    expect(readFileSync(join(repoRoot, "backend", "src", "api", "db-failure.ts"), "utf8")).toContain("export function dbFailureLogPrefix");
  });
});

describe("Q34a-analytics-load-check (issue 1876, PR 1880)", () => {
  const withReceipt = async (receipt: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "v0131-load-"));
    try {
      writeFileSync(join(dir, RECEIPT), JSON.stringify(receipt));
      return await analyticsLoadCheck(ctxOf({ receiptDir: dir }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  test("exit 0: a scheduled run's window with no slow request to the three routes", async () => {
    const r = await withReceipt({ step: "analytics-load-check", window: { from: "a", to: "b" }, rows: [{ route: "/api/analytics/latest", count: 1, saturated: 0, maxMs: 6000 }], problems: [] });
    expect(r.problems).toEqual([]);
  });
  test("exit 1: a slow vintages freeze, as production saw after the v0.13.0 swap (issue 1876)", async () => {
    expect(ROUTES_1829).toContain("/api/analytics/vintages");
    const r = await withReceipt({ step: "analytics-load-check", window: { from: "a", to: "b" }, rows: [{ route: "/api/analytics/vintages", count: 1, saturated: 0, maxMs: 20200 }], problems: [] });
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain("/api/analytics/vintages: 1 request(s) took 5 s or more");
  });
});

describe("the v0.13.1 runbook's scope and added steps (issue 1878)", () => {
  const rb = loadReleaseRunbook("v0.13.1");
  test("web: serving: no file under frontend/ changed since web-v0.6.0, so frontend/package.json stays 0.6.0", () => {
    expect(rb.web).toBe("serving");
    expect(rb.template).toBe("kitchen-sink");
    expect((JSON.parse(readFileSync(join(repoRoot, "frontend", "package.json"), "utf8")) as { version: string }).version).toBe("0.6.0");
  });
  test("the scope names every migration added to backend/migrations since v0.13.0, each with a check, all additive and admin-free", () => {
    const at0130 = 145; // the newest migration v0.13.0 shipped: 0145_lobster_coins_liquidity
    const at0131 = 147; // the newest migration in this release's range (main may move past it)
    const pending = readdirSync(join(repoRoot, "backend/migrations")).filter((f) => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) > at0130 && Number(f.slice(0, 4)) <= at0131).map((f) => f.replace(/\.sql$/, "")).sort();
    expect(pending).toEqual(["0146_swarm_session_view_swing", "0147_vintage_members_drop_version_fkeys"]);
    for (const m of pending) expect(readFileSync(join(repoRoot, "backend/migrations", `${m}.sql`), "utf8"), m).toMatch(/^-- compat: additive$/m);
    for (const m of pending) expect(rb.scope.some((e) => e.what.includes(m) && e.check !== undefined), m).toBe(true);
    for (const m of pending) expect(readFileSync(join(repoRoot, "backend/migrations", `${m}.sql`), "utf8"), m).not.toMatch(/create role|alter role|create extension/i);
  });
  test("the scope lists the 7 PRs from v0.13.0 to main bd5dcd64; every check names a step, every none a reason", () => {
    expect(rb.scope.map((e) => e.pr).sort()).toEqual([1869, 1874, 1875, 1879, 1880, 1881, 1883]);
    const ids = new Set(rb.steps.map((s) => s.id));
    for (const e of rb.scope) {
      if (e.check !== undefined) expect(ids.has(e.check), `${e.pr} ${e.check}`).toBe(true);
      else expect((e.none ?? "").length, String(e.pr)).toBeGreaterThan(5);
    }
    expect(Object.fromEntries(rb.scope.filter((e) => e.check).map((e) => [e.pr, e.check]))).toEqual({
      1874: "Q40-targets-in-force", 1875: "Q39-view-swing", 1879: "Q43-connect-timeout-log", 1880: "Q41-vintage-member-keys", 1881: "Q42-archive-record-build",
    });
  });
  test("every added step carries added: v0.13.1, every added step after READY declares after, and each version check has its file and test", () => {
    const template = new Set(loadTemplate().steps.map((s) => s.id));
    const added = rb.steps.filter((s) => !template.has(s.id));
    expect(added.map((s) => s.id)).toEqual([
      "Q16a-csvb-install", "Q16b-server-image-build", "Q34a-analytics-load-check",
      "Q38-api-contract", "Q39-view-swing", "Q40-targets-in-force", "Q41-vintage-member-keys", "Q42-archive-record-build", "Q43-connect-timeout-log",
      "C03a-csvb-install", "C03b-server-image-build",
      "C26-api-contract", "C27-view-swing", "C28-targets-in-force", "C29-vintage-member-keys", "C30-archive-record-build", "C31-connect-timeout-log",
    ]);
    for (const s of added) expect(s.added, s.id).toBe("v0.13.1");
    expect(sideBySideProblems(rb)).toEqual([]);
    for (const s of added) {
      const ready = READY_STEPS[s.phase];
      if (ready !== undefined && rb.steps.indexOf(s) > rb.steps.findIndex((x) => x.id === ready)) expect(s.after, s.id).toContain(ready);
    }
    const files = readdirSync(join(repoRoot, "scripts/release/version-checks/v0.13.1")).filter((f) => !f.startsWith("_")).sort();
    const named = added.filter((x) => x.cmds[0]?.includes("scripts/release/version-check.ts")).map((s) => `${s.cmds[0]![s.cmds[0]!.indexOf("--check") + 1]!}.ts`);
    expect([...new Set(named)].sort()).toEqual(files);
    const thisFile = readFileSync(import.meta.path, "utf8");
    for (const f of files) expect(thisFile, f).toContain(`version-checks/v0.13.1/${f}`);
  });
  test("each check through the public origin waits for the site check, and the archive check for the SDK checks", () => {
    for (const s of rb.steps.filter((x) => x.added === "v0.13.1" && x.cmds[0]?.includes("--origin") && x.cmds[0]?.includes("scripts/release/version-check.ts") && x.id !== "Q34a-analytics-load-check")) {
      expect(s.after, s.id).toContain(s.phase === "qa" ? "Q24c-site-check" : "C12c-site-check");
    }
    expect(rb.steps.find((s) => s.id === "Q42-archive-record-build")!.after).toEqual(["Q23-ready", "Q24c-site-check", "Q35-archive-routes", "Q36-sdk-quickstart", "Q37-sdk-tests"]);
    expect(rb.steps.find((s) => s.id === "C30-archive-record-build")!.after).toEqual(["C11-ready", "C12c-site-check", "C23-archive-routes", "C24-sdk-quickstart", "C25-sdk-tests"]);
    const load = rb.steps.find((s) => s.id === "Q34a-analytics-load-check") as { after?: string[]; stageOnly?: boolean };
    expect(load.stageOnly).toBe(true);
    expect(load.after).toEqual(["Q23-ready", "Q34a-analytics-load"]);
  });
  test("the notes name the cut, the QA branch, a complete scope and the web decision; the recovery names the rollback", () => {
    for (const s of ["qa/0.13.x-2026-12-14", "Its scope is complete", "70d5a287", "bd5dcd64", "7 PRs", "0146_swarm_session_view_swing", "0147_vintage_members_drop_version_fkeys", "0.5.26", "0.5.25", "cf49d227", "web-v0.6.0", "1835", "1873", "/root/rm-0131", "CONNECT_TIMEOUT db:25060"]) expect(rb.notes ?? "", s).toContain(s);
    for (const s of ["C05-migrate", "--rollback", "v0.13.2"]) expect(rb.recovery, s).toContain(s);
  });
});
