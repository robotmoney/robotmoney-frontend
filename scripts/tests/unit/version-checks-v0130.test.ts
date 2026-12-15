// v0.13.0 version checks Q38 to Q47 (C26 to C35) and Q34a-analytics-load-check (scripts/release/version-checks/v0.13.0/,
// tracking issue 1860): each check runs against a fixture context (its database and HTTP answers) with a passing case
// (exit 0: no problem) and a red control (exit 1: a problem), and its pure decisions are tested. flow-settlement keeps
// its own file (flow-settlement-check.test.ts). Then the runbook's scope and added steps.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VersionCheckContext, VersionCheckResult } from "../../release/version-check.ts";
import allocationTargetChanges, { percentsOf, recordProblems, servedProblems as allocationServedProblems, sleeveWeights, type AllocationRead } from "../../release/version-checks/v0.13.0/allocation-target-changes.ts";
import analyticsLoadCheck, { routeProblems, ROUTES_1829 } from "../../release/version-checks/v0.13.0/analytics-load-check.ts";
import apiContract, { apiContractProblems, EXPECTED_CONTRACT } from "../../release/version-checks/v0.13.0/api-contract.ts";
import coinLiquidity, { liquidityProblems, servedCoinProblem, type LiquidityRead } from "../../release/version-checks/v0.13.0/coin-liquidity.ts";
import collectingSession, { seatProblems } from "../../release/version-checks/v0.13.0/collecting-session.ts";
import judgeConcerns, { concernProblem, siteProblems, storedProblems, WEB_VERSION } from "../../release/version-checks/v0.13.0/judge-concerns.ts";
import memberHoldings, { holdingsProblems } from "../../release/version-checks/v0.13.0/member-holdings.ts";
import modelPortfolioOnly, { OPERATOR_NOTES, portfolioProblems, type PortfolioRead } from "../../release/version-checks/v0.13.0/model-portfolio-only.ts";
import paperTrackRecord, { trackRecordProblems } from "../../release/version-checks/v0.13.0/paper-track-record.ts";
import vaultRoutes, { dbProblems, FUND, historyProblems, QUEUE, rebalancesProblems, routesProblems, vaultProblems } from "../../release/version-checks/v0.13.0/vault-routes.ts";
import { BASE_TAG, INTERIM_VERSION, interimDiffProblems, parseDiff, READER_FILE } from "../../release/version-checks/v0.13.0/interim-concern-text.ts";
import { NO_REGIME_ASOF } from "../../release/analytics-load-check.ts";
import { loadReleaseRunbook, loadTemplate, READY_STEPS, sideBySideProblems } from "../../release/runbook.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const SHA = "a".repeat(40);
const exitOf = (r: VersionCheckResult) => (r.problems.length === 0 ? 0 : 1);

type Answer = { status: number; text: string };
interface Fixture {
  http?: Record<string, Answer>;
  db?: (text: string) => unknown[];
  commit?: string;
  receiptDir?: string;
  /** The api container's environment lines; absent: docker answers nothing (no container). */
  apiEnv?: string[];
}
/** A VersionCheckContext whose reads answer from the fixture: HTTP by path (the query string dropped), SQL by a matcher. */
function ctxOf(f: Fixture): VersionCheckContext {
  return {
    release: "v0.13.0", instance: "stage_target", origin: "https://stage.example", runTs: "t",
    ...(f.commit ? { commit: f.commit } : {}),
    ...(f.receiptDir ? { receiptDir: f.receiptDir } : {}),
    async db() {
      return { target: "fixture", close: async () => {}, query: async <T>(text: string) => (f.db ? f.db(text) : []) as T[] };
    },
    async http(path) {
      return f.http?.[path.split("?")[0]!] ?? { status: 404, text: "" };
    },
    docker: (args) => {
      if (f.apiEnv === undefined) return { code: 1, stdout: "", stderr: "no docker" };
      return args[0] === "ps" ? { code: 0, stdout: "abc123\n", stderr: "" } : { code: 0, stdout: `${f.apiEnv.join("\n")}\n`, stderr: "" };
    },
    hostOrigin: async (port) => `http://127.0.0.1:${port}`,
    project: () => "rm_smoke_stack_fixture",
  };
}
const json = (body: unknown, status = 200): Answer => ({ status, text: JSON.stringify(body) });
/** A SQL matcher: the first key the statement contains names the rows it answers. */
const sql = (table: [string, unknown[]][]) => (text: string) => table.find(([k]) => text.includes(k))?.[1] ?? [];
const LEDGER = ["0137_portfolio_backtests_artifact", "0138_vault_subject_rmfund", "0139_swarm_member_holdings", "0140_allocation_target_changes", "0141_only_model_portfolio_convenes", "0142_allocation_bucket_switch_date", "0143_flow_vault_samples", "0144_model_portfolio_operator_notes", "0145_lobster_coins_liquidity"].map((name) => ({ name }));

describe("Q38-api-contract/C26-api-contract", () => {
  test("the expected contract is the one contract/package.json carried at v0.13.0", () => {
    // On main, contract/package.json has moved past v0.13.0 (PRs 1874 and 1875), so the check is
    // pinned to the version the v0.13.0 release commit shipped, not compared with the live file.
    expect(EXPECTED_CONTRACT).toBe("0.5.25");
  });
  test("exit 0: this release's contract and the release commit", async () => {
    const r = await apiContract(ctxOf({ commit: SHA, http: { "/api/version": json({ api: EXPECTED_CONTRACT, commit: SHA }) } }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: v0.12.0's contract, another commit, a non-200 and a non-JSON body", async () => {
    const r = await apiContract(ctxOf({ commit: SHA, http: { "/api/version": json({ api: "0.5.15", commit: "b".repeat(40) }) } }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain("reports api 0.5.15");
    expect(r.problems.join()).toContain("not the release commit");
    expect(apiContractProblems({ status: 503, text: "" }, SHA).problems.join()).toContain("503");
    expect(apiContractProblems({ status: 200, text: "<html>" }, SHA).problems.join()).toContain("not JSON");
  });
});

describe("Q40-judge-concerns/C28-judge-concerns (PR 1847)", () => {
  const SESSION = "11111111-1111-1111-1111-111111111111";
  const objectConcern = { text: "Two views rest on one stale price.", about: ["alpha", "beta"] };
  const site = { "/version.json": json({ version: WEB_VERSION, commit: "abc1234" }), "/assets/js/app/lib/judgements.js": { status: 200, text: "export function concernText(c) {}\nconst x = rs.concerns.map(concernText);" } };
  const fixture = (concerns: unknown[], served: unknown[] = concerns, extra: Record<string, Answer> = {}): Fixture => ({
    db: sql([["swarm_session_judgements", [{ id: "9", sessionId: SESSION, concerns }, { id: "8", sessionId: SESSION, concerns: ["a legacy string concern"] }]]]),
    http: { [`/api/swarm/sessions/${SESSION}/judgements`]: json({ judgements: [{ releaseSafety: { concerns: served } }] }), ...site, ...extra },
  });
  test("exit 0: object and legacy string concerns, stored and served, on web 0.6.0 with concernText()", async () => {
    const r = await judgeConcerns(ctxOf(fixture([objectConcern, { text: "Thinly supported.", about: "session" }])));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
    expect(r.found.objectConcerns).toBe(2);
  });
  test("exit 1: a malformed stored concern, a served one, web 0.5.1 and a reader that coerces", async () => {
    expect(exitOf(await judgeConcerns(ctxOf(fixture([{ text: "", about: "session" }]))))).toBe(1);
    expect(exitOf(await judgeConcerns(ctxOf(fixture([objectConcern], [{ text: "x", about: [] }]))))).toBe(1);
    const old = await judgeConcerns(ctxOf(fixture([objectConcern], [objectConcern], { "/version.json": json({ version: "0.5.1", commit: "1858445" }) })));
    expect(old.problems.join()).toContain("not 0.6.0");
    expect(siteProblems(json({ version: WEB_VERSION }), { status: 200, text: "String(c ?? '')" }).join()).toContain("[object Object]");
    expect(storedProblems([])).toEqual(["swarm_session_judgements holds no judgement, so no concern can be read"]);
    expect(concernProblem(7)).toContain("neither a string nor an object");
    expect(concernProblem({ text: "x", about: "everyone" })).toContain("neither \"session\" nor a list");
    expect(concernProblem("fine")).toBeNull();
  });
});

describe("Q41-collecting-session/C29-collecting-session (PR 1846)", () => {
  const SESSION = "22222222-2222-2222-2222-222222222222";
  const seat = (handle: string) => ({ handle, name: handle.toUpperCase() });
  const db = sql([
    ["s.state = 'collecting'", [{ id: SESSION }]],
    ["swarm_recommendations", [{ handle: "alpha" }]],
    ["swarm_session_members", [{ handle: "alpha" }, { handle: "beta" }, { handle: "gamma" }]],
  ]);
  test("exit 0: seated is the roster, stillToFile the seats with no final take", async () => {
    const r = await collectingSession(ctxOf({ db, http: { [`/api/swarm/sessions/${SESSION}`]: json({ session: { state: "collecting", seated: [seat("alpha"), seat("beta"), seat("gamma")], stillToFile: [seat("beta"), seat("gamma")] }, takes: [] }) } }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: an api before PR 1846, a wrong still-to-file list, and no collecting session", async () => {
    const before = await collectingSession(ctxOf({ db, http: { [`/api/swarm/sessions/${SESSION}`]: json({ session: { state: "collecting" }, takes: [] }) } }));
    expect(exitOf(before)).toBe(1);
    expect(before.problems.join()).toContain("older than PR 1846");
    const wrong = seatProblems({ sessionId: SESSION, seats: ["alpha", "beta"], filed: ["alpha"] }, json({ session: { seated: [seat("alpha"), seat("beta")], stillToFile: [seat("alpha"), seat("beta")] } }));
    expect(wrong.join()).toContain("still to file");
    expect(exitOf(await collectingSession(ctxOf({ db: () => [] })))).toBe(1);
  });
});

describe("Q42-model-portfolio-only/C30-model-portfolio-only (PRs 1848, 1855, 1859)", () => {
  const CLOSE = "2026-12-14T15:00:00.000Z";
  const read = (over: Partial<PortfolioRead> = {}): PortfolioRead => ({
    ledger: LEDGER.map((l) => l.name),
    statuses: { "robotmoney-allocation": "active", "robotmoney-vault": "inactive", "robotmoney-treasury": "inactive", woon: "inactive" },
    lateSessions: [], notes: [...OPERATOR_NOTES], nextClose: CLOSE, ...over,
  });
  const sessions = (v: unknown) => json({ sessions: [], nextCursor: null, nextSessionAt: CLOSE, subjectNextSessionAt: v });
  test("exit 0 through the check: the three retired, no late session, 0144's notes, the subject's next close", async () => {
    const db = sql([
      ["schema_migrations WHERE name", []],
      ["FROM schema_migrations", LEDGER],
      ["FROM swarm_subjects", [{ id: "robotmoney-allocation", status: "active", notes: [...OPERATOR_NOTES] }, { id: "robotmoney-vault", status: "inactive", notes: [] }, { id: "woon", status: "inactive", notes: [] }]],
      ["min(window_closes_at)", [{ at: CLOSE }]],
    ]);
    const r = await modelPortfolioOnly(ctxOf({ db, http: { "/api/swarm/sessions": sessions("2026-12-14T15:00:00Z") } }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: an active retired subject, a late session, old notes, a missing ledger row, no subjectNextSessionAt, another close", () => {
    expect(portfolioProblems(read({ statuses: { ...read().statuses, woon: "active" } }), sessions(CLOSE)).join()).toContain("woon is still active");
    expect(portfolioProblems(read({ lateSessions: ["robotmoney-vault x"] }), sessions(CLOSE)).join()).toContain("opened a session after 0141");
    expect(portfolioProblems(read({ notes: ["old note"] }), sessions(CLOSE)).join()).toContain("0144's four notes");
    expect(portfolioProblems(read({ ledger: ["0140_allocation_target_changes"] }), sessions(CLOSE)).join()).toContain("does not record 0141_only_model_portfolio_convenes.sql");
    expect(portfolioProblems(read(), json({ sessions: [] })).join()).toContain("older than PR 1855");
    expect(portfolioProblems(read(), sessions("2026-12-15T15:00:00.000Z")).join()).toContain("closes at");
    expect(portfolioProblems(read({ nextClose: null }), sessions(null))).toEqual([]);
  });
});

describe("Q43-allocation-target-changes/C31-allocation-target-changes (PRs 1841, 1853)", () => {
  const S = "33333333-3333-3333-3333-333333333333";
  const old = [{ id: "risk-off", target_weight: 0.5 }, { id: "crypto", target_weight: 0.07 }, { id: "equities", target_weight: 0.29 }, { id: "gold", target_weight: 0.14 }];
  const now = [{ id: "risk-off", target_weight: 0.45 }, { id: "crypto", target_weight: 0.12 }, { id: "equities", target_weight: 0.29 }, { id: "gold", target_weight: 0.14 }];
  const always = { allocation_target_changes_immutable: "A", allocation_target_changes_immutable_row: "A" };
  const read = (over: Partial<AllocationRead> = {}): AllocationRead => ({
    ledger: LEDGER.map((l) => l.name), recordTriggers: always, frameworkTriggers: { allocation_framework_records_change: "A" },
    framework: { asof: "2026-12-10", buckets: now, bucketSwitchDate: "2026-11-04" },
    changes: [
      { id: "1", effectiveDate: "2026-11-04", buckets: old, signer: "migration 0129", sessionId: null, session: null },
      { id: "2", effectiveDate: "2026-12-10", buckets: now, signer: "swarm-update", sessionId: S, session: { subject: "robotmoney-allocation", state: "published", date: "2026-12-10" } },
    ],
    ...over,
  });
  const w = (b: { id: string; target_weight: number }[]) => Object.fromEntries(b.map((x) => [x.id, Math.round(x.target_weight * 10000) / 100]));
  // The route's real shape (backend/src/chain/allocation-framework.ts): the sleeve weights are in `strategy`, in bucket
  // order; each bucket carries key, label and items, no targetPct (issue 1860, stage run 20261213T234028Z).
  const shaped = (b: { id: string; target_weight: number }[]) => ({
    strategy: b.map((x) => ({ label: `Sleeve ${x.id}`, targetPct: Math.round(x.target_weight * 10000) / 100 })),
    buckets: b.map((x) => ({ key: x.id, label: `Sleeve ${x.id}`, items: [{ label: "item", targetPct: 100 }] })),
  });
  const served = json({
    ...shaped(now),
    changes: [
      { effectiveDate: "2026-11-04", weights: w(old), from: null, signer: "migration 0129", sessionId: null },
      { effectiveDate: "2026-12-10", weights: w(now), from: w(old), signer: "swarm-update", sessionId: S },
    ],
  });
  test("exit 0 through the check: the record, its triggers, the targets in force and the served chain", async () => {
    const db = sql([
      ["FROM schema_migrations", LEDGER],
      ["public.allocation_target_changes'", Object.entries(always).map(([name, enabled]) => ({ name, enabled }))],
      ["public.allocation_framework'", [{ name: "allocation_framework_records_change", enabled: "A" }]],
      ["FROM allocation_framework WHERE", [{ asof: "2026-12-10", buckets: now, bucketSwitchDate: "2026-11-04" }]],
      ["FROM allocation_target_changes c", read().changes.map((c) => ({ id: c.id, effectiveDate: c.effectiveDate, buckets: c.buckets, signer: c.signer, sessionId: c.sessionId, subject: c.session?.subject ?? null, state: c.session?.state ?? null, date: c.session?.date ?? null }))],
    ]);
    const r = await allocationTargetChanges(ctxOf({ db, http: { "/api/dashboards/allocation": served } }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: a disabled trigger, a newest change that is not in force, an Update with no published session or not whole percents, and a broken served chain", () => {
    expect(recordProblems(read({ recordTriggers: { ...always, allocation_target_changes_immutable_row: "O" } })).join()).toContain("not ALWAYS");
    expect(recordProblems(read({ framework: { asof: "2026-12-11", buckets: old, bucketSwitchDate: null } })).join()).toContain("not the buckets in force");
    expect(recordProblems(read({ framework: { asof: "2026-12-10", buckets: now, bucketSwitchDate: null } })).join()).toContain("bucket_switch_date is null");
    const unpublished = read().changes.map((c) => (c.id === "2" ? { ...c, session: { subject: "robotmoney-allocation", state: "collecting", date: "2026-12-10" } } : c));
    expect(recordProblems(read({ changes: unpublished })).join()).toContain("not a published model portfolio session");
    const fractional = read().changes.map((c) => (c.id === "2" ? { ...c, buckets: [{ id: "risk-off", target_weight: 0.455 }, { id: "crypto", target_weight: 0.545 }] } : c));
    expect(recordProblems(read({ changes: fractional, framework: { asof: "2026-12-10", buckets: fractional[1]!.buckets, bucketSwitchDate: "2026-11-04" } })).join()).toContain("whole-percent");
    expect(recordProblems(read({ changes: [] })).join()).toContain("holds no change");
    expect(allocationServedProblems(read(), json({ buckets: [] })).join()).toContain("older than PR 1841");
    const broken = json({ ...shaped(now.map((b) => ({ ...b, target_weight: 0.01 }))), changes: [{ effectiveDate: "2026-11-04", weights: w(old), from: null, signer: "s", sessionId: null }, { effectiveDate: "2026-12-10", weights: w(now), from: null, signer: "s", sessionId: S }] });
    const p = allocationServedProblems(read(), broken).join();
    expect(p).toContain("from is not the weights before it");
    expect(p).toContain("are not the served sleeve weights");
    expect(percentsOf([{ id: "x", target_weight: 0.5 }])).toEqual({ x: 50 });
  });
  test("the sleeve weights join strategy to buckets by index, as the route builds them (issue 1860)", () => {
    const body = {
      strategy: [{ label: "Conservative DeFi Yield", targetPct: 50 }, { label: "Protocol Tokens", targetPct: 7 }, { label: "Real World Assets", targetPct: 29 }, { label: "Hard Assets", targetPct: 14 }],
      buckets: [
        { key: "defi-yield", label: "Conservative DeFi Yield", items: [{ label: "Aave USDC", targetPct: 60 }, { label: "Morpho USDC", targetPct: 40 }] },
        { key: "protocol-tokens", label: "Protocol Tokens", items: [{ label: "ROBOTMONEY", targetPct: 100 }] },
        { key: "rwa", label: "Real World Assets", items: [{ label: "Treasuries", targetPct: 100 }] },
        { key: "hard-assets", label: "Hard Assets", items: [{ label: "Gold", targetPct: 100 }] },
      ],
    };
    expect(sleeveWeights(body)).toEqual({ "defi-yield": 50, "protocol-tokens": 7, rwa: 29, "hard-assets": 14 });
    const weights = { "defi-yield": 50, "protocol-tokens": 7, rwa: 29, "hard-assets": 14 };
    const one = read({ changes: [{ id: "1", effectiveDate: "2026-11-04", buckets: old, signer: "migration 0129", sessionId: null, session: null }] });
    expect(allocationServedProblems(one, json({ ...body, changes: [{ effectiveDate: "2026-11-04", weights, from: null, signer: "migration 0129", sessionId: null }] }))).toEqual([]);
    // red: the stage run's reading of buckets[].targetPct (all null) is gone; a short strategy list cannot be joined.
    expect(sleeveWeights({ ...body, strategy: body.strategy.slice(1) })).toBeNull();
    expect(sleeveWeights({ buckets: body.buckets })).toBeNull();
    expect(allocationServedProblems(one, json({ buckets: body.buckets, changes: [{ effectiveDate: "2026-11-04", weights, from: null, signer: "s", sessionId: null }] })).join()).toContain("not two lists of the same length");
  });
});

describe("Q44-member-holdings/C32-member-holdings (PR 1849)", () => {
  const AT = "2026-12-12T10:00:00.123Z";
  const db = sql([
    ["FROM schema_migrations", LEDGER],
    ["information_schema.columns", [{ name: "holdings", type: "text" }, { name: "holdings_set_at", type: "timestamp with time zone" }]],
    ["FROM swarm_members", [{ id: "alpha", holdings: "1 ETH", setAt: AT }, { id: "beta", holdings: null, setAt: null }]],
  ]);
  const members = (alpha: Record<string, unknown>) => json({ members: [{ id: "alpha", ...alpha }, { id: "beta", holdings: null, holdingsSetAt: null }] });
  test("exit 0: both columns, paired on every row, served equal to the rows", async () => {
    const r = await memberHoldings(ctxOf({ db, http: { "/api/swarm/members": members({ holdings: "1 ETH", holdingsSetAt: AT }) } }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: an api before PR 1849, a served value that is not the row's, a missing column and an unpaired row", async () => {
    const before = await memberHoldings(ctxOf({ db, http: { "/api/swarm/members": json({ members: [{ id: "alpha" }] }) } }));
    expect(exitOf(before)).toBe(1);
    expect(before.problems.join()).toContain("older than PR 1849");
    expect(exitOf(await memberHoldings(ctxOf({ db, http: { "/api/swarm/members": members({ holdings: "2 ETH", holdingsSetAt: AT }) } })))).toBe(1);
    const base = { ledger: LEDGER.map((l) => l.name), columns: { holdings: "text" }, unpaired: ["gamma"], rows: {} };
    const p = holdingsProblems(base, json({ members: [] })).join();
    expect(p).toContain("no column holdings_set_at");
    expect(p).toContain("member gamma");
    expect(p).toContain("serves no member");
  });
});

describe("Q45-vault-routes/C33-vault-routes (PRs 1842, 1845, 1852, 1854, 1856)", () => {
  const holding = { index: 0, symbol: "USDC", decimals: 6, valueUsdc: "1000000", priceUsdc: "1000000", apyBps: 412 };
  const vault = json({ schemaVersion: 1, vault: { sharePriceUsdc: "1001234", inception: { block: 1 }, holdings: [holding, { ...holding, index: 1, apyBps: null }] }, state: { depositsPaused: false } });
  const rebalances = json({ schemaVersion: 1, rebalances: [{ id: "r2", openedAt: "2026-12-12T00:00:00Z", status: "open", legs: [] }, { id: "r1", openedAt: "2026-12-10T00:00:00Z", status: "settled", legs: [] }] });
  const history = json({ schemaVersion: 1, days: [{ date: "2026-12-11", price: 1.0012, nav: 1000.5, weights: { 0: 9000, idle: 1000 } }, { date: "2026-12-12", price: null, nav: 1001, weights: {} }] });
  const db = sql([
    ["FROM schema_migrations", LEDGER],
    ["FROM swarm_subjects", [{ wallets: [{ address: FUND, vault: "rmfund" }, { address: QUEUE }], source: { feed: "/api/public/flow/vault" } }]],
    ["FROM job_schedules", [{ kind: "flow.index", enabled: true }, { kind: "flow.vault_sample", enabled: true }]],
    ["public.flow_vault_samples'", [{ name: "flow_vault_samples_immutable", enabled: "A" }, { name: "flow_vault_samples_immutable_row", enabled: "A" }]],
  ]);
  const http = { "/api/public/flow/vault": vault, "/api/public/flow/vault/rebalances": rebalances, "/api/public/flow/vault/history": history };
  const KEYS = ["FLOW_QUEUE_ADDRESS=0xbb414d15", "FLOW_FUND_ADDRESS=0xb2c17a38"];
  test("exit 0 with both FLOW keys: rmFUND in the subject and schedules, the feed, the rebalances and the daily history", async () => {
    const r = await vaultRoutes(ctxOf({ db, http, apiEnv: KEYS }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: an unconfigured answer with the keys set, the rmUSDC subject, a disabled schedule, a feed before PRs 1845 and 1856, and out-of-order lists", async () => {
    const off = await vaultRoutes(ctxOf({ db, http: { ...http, "/api/public/flow/vault": { status: 404, text: "" } }, apiEnv: KEYS }));
    expect(exitOf(off)).toBe(1);
    expect(off.problems.join()).toContain("with both FLOW keys set");
    const p = dbProblems({ ledger: LEDGER.map((l) => l.name), subject: { wallets: [{ address: "0x4f835c9f00000000000000000000000000000000" }], source: { type: "vault_tvl" } }, schedules: { "flow.index": false }, sampleTriggers: {} }).join();
    for (const s of ["rmFUND fund", "rmFUND queue", "not the flow vault feed", "flow.index schedule is disabled", "no flow.vault_sample", "flow_vault_samples_immutable on"]) expect(p, s).toContain(s);
    const old = vaultProblems(json({ vault: { holdings: [{ index: 0 }] }, state: {} })).join();
    for (const s of ["sharePriceUsdc", "inception", "carries no symbol", "valueUsdc", "depositsPaused"]) expect(old, s).toContain(s);
    expect(rebalancesProblems(json({ rebalances: [{ id: "r1", openedAt: "2026-12-10", status: "settled", legs: [] }, { id: "r2", openedAt: "2026-12-12", status: "open", legs: [] }] })).join()).toContain("newest first");
    expect(historyProblems(json({ days: [{ date: "2026-12-12", price: 1, nav: 1, weights: {} }, { date: "2026-12-11", price: 1, nav: 1, weights: {} }] })).join()).toContain("oldest first");
    expect(historyProblems({ status: 503, text: "" }).join()).toContain("503");
  });

  // Issue 1860: production has no FLOW_* keys (owner, 2026-11-19, issue 1693). Stage run 20261213T234028Z read this.
  const dormant = json({ schemaVersion: 1, enabled: false, error: "flow feature is not enabled" }, 404);
  const idleHttp = { "/api/public/flow/vault": dormant, "/api/public/flow/vault/rebalances": dormant, "/api/public/flow/vault/history": dormant };
  const prodDb = sql([
    ["FROM schema_migrations", LEDGER],
    ["FROM swarm_subjects", [{ wallets: [{ address: FUND, vault: "rmfund" }, { address: QUEUE }], source: { feed: "/api/public/flow/vault" } }]],
    ["FROM job_schedules", [{ kind: "flow.vault_sample", enabled: true }]],
    ["public.flow_vault_samples'", [{ name: "flow_vault_samples_immutable", enabled: "A" }, { name: "flow_vault_samples_immutable_row", enabled: "A" }]],
  ]);
  test("exit 0 without the FLOW keys: a production-shaped database with no flow.index row, and every data route the dormant 404", async () => {
    const r = await vaultRoutes(ctxOf({ db: prodDb, http: idleHttp, apiEnv: ["PORT=3000"] }));
    expect(r.problems).toEqual([]);
    expect(r.found).toMatchObject({ configured: false });
    // A flow.index row that exists is enabled by 0138, keys or not.
    expect(exitOf(await vaultRoutes(ctxOf({ db, http: idleHttp, apiEnv: ["FLOW_QUEUE_ADDRESS=0xbb", "FLOW_FUND_ADDRESS="] })))).toBe(0);
  });
  test("exit 1 without the FLOW keys: a served route, another 404 body, a disabled flow.index row, a missing flow.vault_sample, or an unread container", async () => {
    const served = await vaultRoutes(ctxOf({ db: prodDb, http: { ...idleHttp, "/api/public/flow/vault": vault }, apiEnv: [] }));
    expect(served.problems).toEqual(["GET /api/public/flow/vault answered 200 with the FLOW keys unset, not the dormant 404"]);
    const other = await vaultRoutes(ctxOf({ db: prodDb, http: { ...idleHttp, "/api/public/flow/vault/history": { status: 404, text: "Not Found" } }, apiEnv: [] }));
    expect(other.problems.join()).toContain("GET /api/public/flow/vault/history answered 404 but not the dormant body");
    const read = { ledger: LEDGER.map((l) => l.name), subject: null, schedules: { "flow.index": false }, sampleTriggers: { flow_vault_samples_immutable: "A", flow_vault_samples_immutable_row: "A" } };
    const p = dbProblems(read, false).join();
    expect(p).toContain("flow.index schedule is disabled");
    expect(p).toContain("no flow.vault_sample");
    expect(dbProblems({ ...read, schedules: { "flow.vault_sample": true } }, false)).toEqual([]);
    expect(dbProblems({ ...read, schedules: { "flow.vault_sample": true } }, true)).toEqual(["job_schedules holds no flow.index schedule"]);
    expect(routesProblems({ ...read, schedules: { "flow.vault_sample": true } }, null, dormant, dormant, dormant).join()).toContain("could not be read");
  });
});

describe("Q46-paper-track-record/C34-paper-track-record (PR 1857)", () => {
  const days = (n: number, start = "2026-11-04") => Array.from({ length: n }, (_, i) => ({ date: new Date(Date.parse(`${start}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10), value: i === 0 ? 100.2 : 100 + i }));
  const portfolio = (id: string, values = days(3)) => ({ id, asof: values.at(-1)!.date, methodVersion: "track-record-v1", values, maxDrawdown: -0.01, targets: [{ date: "2026-11-04", sessionId: null, weights: {} }] });
  const body = (portfolios = [portfolio("swarm-average"), portfolio("swarm-average-on-update")]) => json({ subjectId: "robotmoney-allocation", start: "2026-11-04", asof: "2026-11-06", methodVersion: "track-record-v1", costBps: 10, base: 100, portfolios });
  const http = (tr: Answer, other: Answer = { status: 404, text: "" }) => ({ "/api/swarm/subjects/robotmoney-allocation/track-record": tr, "/api/swarm/subjects/robotmoney-vault/track-record": other });
  test("exit 0: two daily series from 2026-11-04, and 404 for another subject", async () => {
    const r = await paperTrackRecord(ctxOf({ http: http(body()) }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
  });
  test("exit 1: no route (an api before PR 1857), another subject served, a missing portfolio, a gap in the days, a positive drawdown", async () => {
    expect(exitOf(await paperTrackRecord(ctxOf({ http: {} })))).toBe(1);
    expect(trackRecordProblems(body(), { status: 200 }).join()).toContain("not 404");
    expect(trackRecordProblems(body([portfolio("swarm-average")]), { status: 404 }).join()).toContain("not swarm-average, swarm-average-on-update");
    const gap = [...days(2), { date: "2026-11-07", value: 101 }];
    expect(trackRecordProblems(body([portfolio("swarm-average", gap), portfolio("swarm-average-on-update")]), { status: 404 }).join()).toContain("does not follow");
    expect(trackRecordProblems(body([{ ...portfolio("swarm-average"), maxDrawdown: 0.2 }, portfolio("swarm-average-on-update")]), { status: 404 }).join()).toContain("not 0 or below");
    expect(trackRecordProblems(body([portfolio("swarm-average", days(2, "2026-11-05")), portfolio("swarm-average-on-update")]), { status: 404 }).join()).toContain("does not start near 100 on 2026-11-04");
  });
});

describe("Q47-coin-liquidity/C35-coin-liquidity (PR 1871, migration 0145)", () => {
  const AT = "2026-12-13T06:00:00.000Z";
  const db = sql([
    ["FROM schema_migrations", LEDGER],
    ["information_schema.columns", [{ type: "numeric" }]],
    ["FROM lobster_coins", [
      { id: "c1", liquidity: "125000.50", refreshedAt: AT, active: true },
      { id: "c2", liquidity: null, refreshedAt: null, active: true },
      { id: "c3", liquidity: "9", refreshedAt: AT, active: false },
    ]],
  ]);
  const coin = (id: string, liquidityUsd: unknown, refreshedAt: string | null = AT) => ({ id, name: id, liquidityUsd, refreshedAt, stale: false });
  const coins = (c1: unknown = 125000.5) => json({ coins: [coin("c1", c1), coin("c2", null, null)] });
  const projects = (c1: Record<string, unknown> = coin("c1", 125000.5)) => json({ projects: [{ slug: "alpha", coins: [c1, coin("c2", null, null)] }] });
  test("exit 0: 0145 recorded, the numeric column, every served coin's liquidityUsd its row's (null stays null)", async () => {
    const r = await coinLiquidity(ctxOf({ db, http: { "/api/dashboards/coins": coins(), "/api/projects": projects() } }));
    expect(r.problems).toEqual([]);
    expect(exitOf(r)).toBe(0);
    // a coin the worker refreshed between the two reads is not compared
    const read: LiquidityRead = { ledger: LEDGER.map((l) => l.name), columnType: "numeric", rows: { c1: { liquidity: "1", refreshedAt: AT } }, negative: [] };
    expect(servedCoinProblem("x", coin("c1", 2, "2026-12-13T07:00:00.000Z"), read.rows)).toBeNull();
  });
  test("exit 1: an api before PR 1871, a value that is not the row's, a 0 for unknown, a missing migration and column", async () => {
    const before = await coinLiquidity(ctxOf({ db, http: { "/api/dashboards/coins": json({ coins: [{ id: "c1", refreshedAt: AT }, coin("c2", null, null)] }), "/api/projects": projects() } }));
    expect(exitOf(before)).toBe(1);
    expect(before.problems.join()).toContain("older than PR 1871");
    const wrong = await coinLiquidity(ctxOf({ db, http: { "/api/dashboards/coins": coins(), "/api/projects": projects(coin("c1", 99)) } }));
    expect(exitOf(wrong)).toBe(1);
    expect(wrong.problems.join()).toContain("GET /api/projects (alpha): coin c1's liquidityUsd 99 is not its row's 125000.50");
    const zero = await coinLiquidity(ctxOf({ db, http: { "/api/dashboards/coins": json({ coins: [coin("c1", 125000.5), coin("c2", 0, null)] }), "/api/projects": projects() } }));
    expect(zero.problems.join()).toContain("coin c2's liquidityUsd 0 is not its row's null");
    expect(exitOf(await coinLiquidity(ctxOf({ db, http: { "/api/dashboards/coins": coins("lots"), "/api/projects": projects() } })))).toBe(1);
    const none: LiquidityRead = { ledger: ["0144_model_portfolio_operator_notes"], columnType: null, rows: {}, negative: [] };
    const p = liquidityProblems(none, { status: 503, text: "" }, { status: 200, text: "<html>" }).join();
    expect(p).toContain("does not record 0145_lobster_coins_liquidity.sql");
    expect(p).toContain("no column liquidity_usd");
    expect(p).toContain("answered 503");
    expect(p).toContain("/api/projects is not JSON");
    const neg: LiquidityRead = { ledger: LEDGER.map((l) => l.name), columnType: "double precision", rows: { c1: { liquidity: "1", refreshedAt: AT } }, negative: ["c9"] };
    const q = liquidityProblems(neg, json({ coins: [] }), json({ projects: [] })).join();
    expect(q).toContain("is double precision, not numeric");
    expect(q).toContain("coin c9: stored liquidity_usd is negative");
    expect(q).toContain("serves 0 coin(s), lobster_coins has 1 active");
  });
});

describe("Q13b-interim-concern-text/P08b-interim-concern-text: web 0.5.2 changes only concernText() (issue 1860)", () => {
  // The 0.5.2 review branch's diff from web-v0.5.1, as `git diff --no-renames --unified=0` prints it.
  const PASS = [
    "diff --git a/frontend/package.json b/frontend/package.json",
    "index ab4e7fa56..89a825dc1 100644",
    "--- a/frontend/package.json",
    "+++ b/frontend/package.json",
    "@@ -3 +3 @@",
    '-  "version": "0.5.1",',
    '+  "version": "0.5.2",',
    "diff --git a/frontend/public/assets/js/app/alpine/views/admin/swarm-session.js b/frontend/public/assets/js/app/alpine/views/admin/swarm-session.js",
    "--- a/frontend/public/assets/js/app/alpine/views/admin/swarm-session.js",
    "+++ b/frontend/public/assets/js/app/alpine/views/admin/swarm-session.js",
    "@@ -43,0 +44 @@",
    '+import { concernText } from "../../../lib/judgements.js";',
    "@@ -105,0 +107 @@",
    "+    concernText,",
    `diff --git a/${READER_FILE} b/${READER_FILE}`,
    `--- a/${READER_FILE}`,
    `+++ b/${READER_FILE}`,
    "@@ -207,0 +208,12 @@",
    "+/**",
    "+ * A concern's words, whichever shape it was stored in.",
    "+ */",
    "+export function concernText(c) {",
    '+  const text = c !== null && typeof c === "object" ? c.text : c;',
    '+  return String(text ?? "").trim();',
    "+}",
    "@@ -226 +238 @@",
    '-    .map((c) => String(c ?? "").trim())',
    "+    .map(concernText)",
    "diff --git a/frontend/public/views/admin/swarm-session.html b/frontend/public/views/admin/swarm-session.html",
    "--- a/frontend/public/views/admin/swarm-session.html",
    "+++ b/frontend/public/views/admin/swarm-session.html",
    "@@ -186 +186 @@",
    '-  <template x-for="c in concerns" :key="c"><li x-text="c"></li></template>',
    '+  <template x-for="(c, ci) in concerns" :key="ci"><li x-text="concernText(c)"></li></template>',
    "diff --git a/frontend/test/unit.list b/frontend/test/unit.list",
    "--- a/frontend/test/unit.list",
    "+++ b/frontend/test/unit.list",
    "@@ -43,0 +44 @@",
    "+scripts/tests/unit/judgements-cutover-shapes.test.ts",
    "diff --git a/scripts/tests/unit/judgements-cutover-shapes.test.ts b/scripts/tests/unit/judgements-cutover-shapes.test.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/scripts/tests/unit/judgements-cutover-shapes.test.ts",
    "@@ -0,0 +1,2 @@",
    '+import { test } from "bun:test";',
    "+test.todo(\"anything\");",
    "",
  ].join("\n");
  const without = (path: string) => parseDiff(PASS).filter((f) => f.path !== path);

  test("the review branch's diff passes: the version line, the reader, concernText call sites and tests", () => {
    expect(BASE_TAG).toBe("web-v0.5.1");
    expect(INTERIM_VERSION).toBe("0.5.2");
    const files = parseDiff(PASS);
    expect(files.map((f) => f.path)).toEqual([
      "frontend/package.json",
      "frontend/public/assets/js/app/alpine/views/admin/swarm-session.js",
      READER_FILE,
      "frontend/public/views/admin/swarm-session.html",
      "frontend/test/unit.list",
      "scripts/tests/unit/judgements-cutover-shapes.test.ts",
    ]);
    expect(files.find((f) => f.path === "scripts/tests/unit/judgements-cutover-shapes.test.ts")!.status).toBe("added");
    expect(interimDiffProblems(files)).toEqual([]);
  });
  test("refuses a head that is still 0.5.1, or names another version, or changes more of the manifest", () => {
    expect(interimDiffProblems(without("frontend/package.json")).join()).toContain("frontend/package.json is unchanged");
    expect(interimDiffProblems(parseDiff(PASS.replace('+  "version": "0.5.2",', '+  "version": "0.5.3",'))).join()).toContain("names version 0.5.3, not 0.5.2");
    expect(interimDiffProblems(parseDiff(PASS.replace('+  "version": "0.5.2",', '+  "version": "0.5.2",\n+  "apiRange": "^0.6.0",'))).join()).toContain("changes more than its version line");
  });
  test("refuses a head without the reader", () => {
    expect(interimDiffProblems(without(READER_FILE)).join()).toContain("does not gain export function concernText(");
  });
  test("refuses a view line that is not a concernText call site, and a view that loses lines", () => {
    const extra = PASS.replace("+    concernText,", "+    concernText,\n+    showVaultPage: true,");
    expect(interimDiffProblems(parseDiff(extra)).join()).toContain("swarm-session.js adds 1 line(s) that do not mention concernText");
    const lost = PASS.replace("@@ -105,0 +107 @@", "@@ -104,3 +107 @@\n-    error: null,\n-    fmtUtc,\n-    fmtLocal,");
    expect(interimDiffProblems(parseDiff(lost)).join()).toContain("removes 3 line(s) and adds 2");
  });
  test("refuses any other file, and a deletion outside the tests", () => {
    const other = `${PASS}diff --git a/backend/src/swarm/judge.ts b/backend/src/swarm/judge.ts\n--- a/backend/src/swarm/judge.ts\n+++ b/backend/src/swarm/judge.ts\n@@ -1 +1 @@\n-a\n+concernText\n`;
    expect(interimDiffProblems(parseDiff(other)).join()).toContain("backend/src/swarm/judge.ts changes");
    const css = `${PASS}diff --git a/frontend/public/assets/css/app.css b/frontend/public/assets/css/app.css\n--- a/frontend/public/assets/css/app.css\n+++ b/frontend/public/assets/css/app.css\n@@ -1 +1 @@\n-a\n+b\n`;
    expect(interimDiffProblems(parseDiff(css)).join()).toContain("app.css changes");
    const gone = `${PASS}diff --git a/frontend/public/views/swarm/vault.html b/frontend/public/views/swarm/vault.html\ndeleted file mode 100644\n--- a/frontend/public/views/swarm/vault.html\n+++ /dev/null\n@@ -1 +0,0 @@\n-concernText\n`;
    expect(interimDiffProblems(parseDiff(gone)).join()).toContain("vault.html is deleted");
    const testGone = `${PASS}diff --git a/frontend/test/browser/retired.spec.ts b/frontend/test/browser/retired.spec.ts\ndeleted file mode 100644\n--- a/frontend/test/browser/retired.spec.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n`;
    expect(interimDiffProblems(parseDiff(testGone))).toEqual([]);
  });
});

describe("Q34a-analytics-load-check (issue 1829, PR 1858)", () => {
  const row = (route: string, count: number, saturated = 0) => ({ route, count, p50Ms: 6000, p95Ms: 6000, maxMs: count ? 6900 : 0, saturated, gates: [] });
  const receipt = (rows: unknown[], over: Record<string, unknown> = {}) => ({ step: "analytics-load-check", window: { since: "2026-12-14T00:15:00Z", until: "2026-12-14T00:40:00Z" }, rows, problems: [], ok: true, ...over });
  const withReceipt = async (body: unknown, fn: (dir: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), "rm-v0130-load-"));
    try {
      writeFileSync(join(dir, "analytics-load-check.json"), JSON.stringify(body));
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  test("exit 0: a scheduled run with no slow request to the three routes (another route's slow request is the wider step's)", async () => {
    await withReceipt(receipt([row("/api/analytics/source-acquisitions", 1)]), async (dir) => {
      const r = await analyticsLoadCheck(ctxOf({ receiptDir: dir }));
      expect(r.problems).toEqual([]);
      expect(exitOf(r)).toBe(0);
    });
  });
  test("exit 1: a slow raw-history, committed-inputs or vintages request, a db_saturated answer, no tick, no receipt", async () => {
    for (const route of ROUTES_1829) {
      await withReceipt(receipt([row(`${route}?asof=x`, 2)]), async (dir) => {
        const r = await analyticsLoadCheck(ctxOf({ receiptDir: dir }));
        expect(exitOf(r), route).toBe(1);
        expect(r.problems.join(), route).toContain(`${route}: 2 request(s) took 5 s or more`);
      });
    }
    expect(routeProblems(receipt([row("/api/analytics/vintages", 0, 3)])).join()).toContain("db_saturated");
    expect(routeProblems(receipt([], { problems: [NO_REGIME_ASOF] })).join()).toContain("no complete scheduled run");
    expect(routeProblems(receipt([], { window: null })).join()).toContain("names no window");
    expect(routeProblems({ rows: [] }).join()).toContain("not Q34a-analytics-load's receipt");
    expect(routeProblems(receipt([row("/api/analytics/vintages/lookup", 4)]))).toEqual([]);
    const missing = mkdtempSync(join(tmpdir(), "rm-v0130-load-"));
    try {
      expect(exitOf(await analyticsLoadCheck(ctxOf({ receiptDir: missing })))).toBe(1);
    } finally {
      rmSync(missing, { recursive: true, force: true });
    }
    expect(exitOf(await analyticsLoadCheck(ctxOf({})))).toBe(1);
  });
});

describe("the v0.13.0 runbook's scope and added steps (issue 1860)", () => {
  const rb = loadReleaseRunbook("v0.13.0");
  test("the scope names every migration added to backend/migrations since v0.12.0, 0145 included, each with a check", () => {
    const at0120 = 137; // the newest migration v0.12.0 shipped: 0137_portfolio_backtests_artifact
    const at0130 = 145; // the newest migration v0.13.0 shipped: 0145_lobster_coins_liquidity (main has moved past it)
    const pending = readdirSync(join(repoRoot, "backend/migrations")).filter((f) => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) > at0120 && Number(f.slice(0, 4)) <= at0130).map((f) => f.replace(/\.sql$/, "")).sort();
    expect(pending).toEqual([
      "0138_vault_subject_rmfund", "0139_swarm_member_holdings", "0140_allocation_target_changes", "0141_only_model_portfolio_convenes",
      "0142_allocation_bucket_switch_date", "0143_flow_vault_samples", "0144_model_portfolio_operator_notes", "0145_lobster_coins_liquidity",
    ]);
    expect(rb.scope.find((e) => e.pr === 1871)!.check).toBe("Q47-coin-liquidity");
    // Every migration in range is additive: the rolling upgrade applies and an older image never names the new column.
    for (const m of pending) expect(readFileSync(join(repoRoot, "backend/migrations", `${m}.sql`), "utf8"), m).toMatch(/^-- compat: additive$/m);
    for (const m of pending) expect(rb.scope.some((e) => e.what.includes(m) && e.check !== undefined), m).toBe(true);
    // No migration in range needs the production admin.
    for (const m of pending) expect(readFileSync(join(repoRoot, "backend/migrations", `${m}.sql`), "utf8"), m).not.toMatch(/create role|alter role|create extension/i);
  });
  test("the scope lists the 41 PRs from v0.12.0 to main 67ee4b5f, none pending; every check names a step, every none a reason", () => {
    expect(rb.scope.filter((e) => /TODO|pending merge/i.test(e.what) || /^pending/.test(e.none ?? "")).map((e) => e.pr)).toEqual([]);
    expect(rb.scope.length).toBe(41);
    expect(new Set(rb.scope.map((e) => e.pr)).size).toBe(41);
    const ids = new Set(rb.steps.map((s) => s.id));
    for (const e of rb.scope) {
      if (e.check !== undefined) expect(ids.has(e.check), `${e.pr} ${e.check}`).toBe(true);
      else expect((e.none ?? "").length, String(e.pr)).toBeGreaterThan(5);
    }
    expect(rb.scope.find((e) => e.pr === 1858)!.check).toBe("Q34a-analytics-load-check");
  });
  test("every added step carries added: v0.13.0, every added step after READY declares after, and each version check has its file and test", () => {
    const template = new Set(loadTemplate().steps.map((s) => s.id));
    const added = rb.steps.filter((s) => !template.has(s.id));
    expect(added.map((s) => s.id)).toEqual([
      "Q13b-interim-concern-text", "Q13c-interim-site-bundle", "Q16a-csvb-install", "Q16b-server-image-build", "Q21a-interim-site-bundle-deploy", "Q21b-interim-site-check",
      "Q34a-analytics-load-check",
      "Q38-api-contract", "Q39-flow-settlement", "Q40-judge-concerns", "Q41-collecting-session", "Q42-model-portfolio-only", "Q43-allocation-target-changes",
      "Q44-member-holdings", "Q45-vault-routes", "Q46-paper-track-record", "Q47-coin-liquidity",
      "P08b-interim-concern-text", "P08c-interim-site-bundle",
      "C03a-csvb-install", "C03b-server-image-build", "C09a-interim-site-bundle-deploy", "C09b-interim-site-check",
      "C26-api-contract", "C27-flow-settlement", "C28-judge-concerns", "C29-collecting-session", "C30-model-portfolio-only", "C31-allocation-target-changes",
      "C32-member-holdings", "C33-vault-routes", "C34-paper-track-record", "C35-coin-liquidity",
    ]);
    for (const s of added) expect(s.added, s.id).toBe("v0.13.0");
    expect(sideBySideProblems(rb)).toEqual([]);
    for (const s of added) {
      const ready = READY_STEPS[s.phase];
      if (ready !== undefined && rb.steps.indexOf(s) > rb.steps.findIndex((x) => x.id === ready)) expect(s.after, s.id).toContain(ready);
    }
    const files = readdirSync(join(repoRoot, "scripts/release/version-checks/v0.13.0")).filter((f) => !f.startsWith("_")).sort();
    const named = added.filter((x) => x.cmds[0]?.includes("scripts/release/version-check.ts")).map((s) => `${s.cmds[0]![s.cmds[0]!.indexOf("--check") + 1]!}.ts`);
    expect([...new Set(named)].sort()).toEqual(files);
    const thisFile = readFileSync(import.meta.path, "utf8");
    const flowTest = readFileSync(join(import.meta.dir, "flow-settlement-check.test.ts"), "utf8");
    for (const f of files) expect(thisFile + flowTest, f).toContain(`version-checks/v0.13.0/${f}`);
  });
  test("every check through the public origin waits for the release's own site check", () => {
    for (const s of rb.steps.filter((x) => x.added === "v0.13.0" && x.cmds[0]?.includes("--origin") && x.cmds[0]?.includes("scripts/release/version-check.ts") && x.id !== "Q34a-analytics-load-check" && !x.id.endsWith("-interim-concern-text"))) {
      expect(s.after, s.id).toContain(s.phase === "qa" ? "Q24c-site-check" : "C12c-site-check");
    }
  });
  test("the notes name the cut and the QA branch with a complete scope and record the interim bundle and the [object Object] rule; the recovery covers the interim site", () => {
    expect(rb.notes ?? "").not.toContain("TODO pending merge");
    for (const s of ["qa/0.13.x-2026-12-13", "Its scope is complete", "67ee4b5f", "41 PRs", "0145_lobster_coins_liquidity", "0.5.25", "[object Object]", "web 0.5.2", "concernText()", "0.5.15", "6913eb99", "1858445d", "web 0.6.0"]) expect(rb.notes ?? "", s).toContain(s);
    // Issue 1860: production has no FLOW keys (owner, 2026-11-19, issue 1693); the flow checks assert the idle lane there.
    for (const s of ["no FLOW_* keys", "2026-11-19", "issue 1693", "assert the idle lane", '"the release runbook sets the keys" is not acted on']) expect(rb.notes ?? "", s).toContain(s);
    for (const s of ["C09a-interim-site-bundle-deploy", "C09b-interim-site-check", "--rollback", "C10-rolling-boot"]) expect(rb.recovery, s).toContain(s);
  });
});
