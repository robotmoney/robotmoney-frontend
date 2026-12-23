// v0.13.2 version checks Q38 to Q41 (C26 to C29) (scripts/release/version-checks/v0.13.2/, tracking issue 1906): each
// check runs against a fixture context with a passing case (exit 0) and a red control (exit 1). Then the runbook's scope
// and added steps.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { VersionCheckContext, VersionCheckResult } from "../../release/version-check.ts";
import apiContract, { apiContractProblems, EXPECTED_CONTRACT } from "../../release/version-checks/v0.13.2/api-contract.ts";
import briefRegime, { briefProblems, regimeProblem } from "../../release/version-checks/v0.13.2/brief-regime-v5.ts";
import subjectText, { BLURB, HOMEPAGE } from "../../release/version-checks/v0.13.2/subject-text.ts";
import viewFields, { noticeProblems, REQUIRED_FROM } from "../../release/version-checks/v0.13.2/view-fields-notice.ts";
import { loadReleaseRunbook, loadTemplate, READY_STEPS, sideBySideProblems } from "../../release/runbook.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const SHA = "a".repeat(40);
const exitOf = (r: VersionCheckResult) => (r.problems.length === 0 ? 0 : 1);
type Answer = { status: number; text: string };
type DockerAnswer = { code: number; stdout: string; stderr: string };
interface Fixture { http?: Record<string, Answer>; db?: (text: string) => unknown[]; commit?: string; docker?: Partial<Record<string, DockerAnswer>> }
function ctxOf(f: Fixture): VersionCheckContext {
  return {
    release: "v0.13.2", instance: "stage_target", origin: "https://stage.example", runTs: "t", ...(f.commit ? { commit: f.commit } : {}),
    async db() { return { target: "fixture", close: async () => {}, query: async <T>(text: string) => (f.db ? f.db(text) : []) as T[] }; },
    async http(path) { return f.http?.[path.split("?")[0]!] ?? { status: 404, text: "" }; },
    docker: (args) => f.docker?.[args[0]!] ?? { code: 1, stdout: "", stderr: "no docker" },
    hostOrigin: async (port) => `http://127.0.0.1:${port}`,
    project: () => "rm_smoke_stack_fixture",
  };
}
const json = (body: unknown, status = 200): Answer => ({ status, text: JSON.stringify(body) });
const sql = (table: [string, unknown[]][]) => (text: string) => table.find(([k]) => text.includes(k))?.[1] ?? [];
const ok = (stdout: string): DockerAnswer => ({ code: 0, stdout, stderr: "" });
const API_STARTED = "2026-12-16T10:00:00.000Z";
const apiDocker = (more: Partial<Record<string, DockerAnswer>> = {}) => ({ ps: ok("abc123\n"), inspect: ok(`${API_STARTED}\n`), ...more });
const LEDGER = ["0147_vintage_members_drop_version_fkeys", "0148_model_portfolio_subject_text"].map((name) => ({ name }));

describe("Q38-api-contract/C26-api-contract", () => {
  test("the expected contract is the one contract/package.json carried at v0.13.2", () => {
    // On main, contract/package.json has moved past v0.13.2 (issue 1921), so the check is
    // pinned to the version the v0.13.2 release commit shipped, not compared with the live file.
    expect(EXPECTED_CONTRACT).toBe("0.5.26");
  });
  test("exit 0 for the contract and the release commit; exit 1 for an old api, another commit, a non-200", async () => {
    const good = json({ api: EXPECTED_CONTRACT, commit: SHA });
    expect(exitOf(await apiContract(ctxOf({ http: { "/api/version": good }, commit: SHA })))).toBe(0);
    expect(exitOf(await apiContract(ctxOf({ http: { "/api/version": json({ api: "0.5.25", commit: SHA }) }, commit: SHA })))).toBe(1);
    expect(exitOf(await apiContract(ctxOf({ http: { "/api/version": json({ api: EXPECTED_CONTRACT, commit: "b".repeat(40) }) }, commit: SHA })))).toBe(1);
    expect(apiContractProblems({ status: 500, text: "" }, undefined).problems.join()).toContain("500");
    expect(apiContractProblems({ status: 200, text: "x" }, undefined).problems.join()).toContain("not JSON");
  });
});

describe("Q39-brief-regime-v5/C27-brief-regime-v5 (PR 1900, issue 1896)", () => {
  const V5 = JSON.stringify({ macro_index: 61.2, onchain_index: null, factor_index: 40, method: "v5", regime: "neutral" });
  const OLD = JSON.stringify({ macro_percentile: null, onchain_percentile: null, factor_percentile: null, method: "v4" });
  const SRC = "macro_index: reading(regimeRow.macro_index),\nonchain_index: reading(regimeRow.onchain_index),\nfactor_index: reading(regimeRow.factor_index),";
  const rows = (regime: string) => [{ id: "b2", createdAt: "2026-12-16T11:00:00.000Z", regime }, { id: "b1", createdAt: "2026-12-15T11:00:00.000Z", regime: OLD }];
  test("exit 0: the api's source builds the indices and a brief since its start has the v5 block; an older brief keeps its shape", async () => {
    const r = await briefRegime(ctxOf({ db: sql([["swarm_briefs", rows(V5)]]), docker: apiDocker({ exec: ok(SRC) }) }));
    expect(r.problems).toEqual([]);
    expect(r.found.briefsSinceApiStart).toEqual(["b2"]);
  });
  test("exit 0: no brief since the api started", async () => {
    expect((await briefRegime(ctxOf({ db: sql([["swarm_briefs", rows(V5).slice(1)]]), docker: apiDocker({ exec: ok(SRC) }) }))).problems).toEqual([]);
  });
  test("exit 1: an old api source, an old-shaped brief written since the start, an unreadable start", async () => {
    const r = await briefRegime(ctxOf({ db: sql([["swarm_briefs", rows(OLD)]]), docker: apiDocker({ exec: ok("macro_percentile: reading(x)") }) }));
    expect(exitOf(r)).toBe(1);
    expect(r.problems.join()).toContain("older than PR 1900");
    expect(r.problems.join()).toContain("brief b2");
    expect(briefProblems(ok(SRC), null, []).join()).toContain("start cannot be read");
    expect(briefProblems(null, API_STARTED, []).join()).toContain("not exactly one api");
  });
  test("regimeProblem holds the v5 shape", () => {
    expect(regimeProblem("x", V5)).toBeNull();
    expect(regimeProblem("x", null)).toContain("no regime");
    expect(regimeProblem("x", JSON.stringify({ macro_index: "1", onchain_index: 1, factor_index: 1, method: "v5" }))).toContain("macro_index");
    expect(regimeProblem("x", JSON.stringify({ macro_index: 1, onchain_index: 1, factor_index: 1, method: "v5", macro_percentile: null }))).toContain("macro_percentile");
    expect(regimeProblem("x", JSON.stringify({ macro_index: 1, onchain_index: 1, factor_index: 1, method: "v4" }))).toContain("method");
  });
});

describe("Q40-subject-text/C28-subject-text (PR 1901, issue 1897, migration 0148)", () => {
  const db = (subject: unknown[], ledger = LEDGER) => sql([["schema_migrations", ledger], ["swarm_subjects", subject]]);
  test("exit 0: 0148 recorded and the subject carries its text", async () => {
    expect((await subjectText(ctxOf({ db: db([{ blurb: BLURB, homepage: HOMEPAGE }]) }))).problems).toEqual([]);
  });
  test("exit 1: not recorded, old text, and no row", async () => {
    const r = await subjectText(ctxOf({ db: db([{ blurb: "old. The vault subject reviews holdings", homepage: "https://old" }], LEDGER.slice(0, 1)) }));
    expect(r.problems.join()).toContain("does not record 0148");
    expect(r.problems.join()).toContain("thesis_blurb");
    expect(r.problems.join()).toContain("homepage");
    expect((await subjectText(ctxOf({ db: db([]) }))).problems.join()).toContain("no robotmoney-allocation row");
  });
  test("the text equals the migration's, character for character", () => {
    const sqlText = readFileSync(join(repoRoot, "backend/migrations/0148_model_portfolio_subject_text.sql"), "utf8");
    expect(sqlText).toContain(BLURB.replace(/'/g, "''"));
    expect(sqlText).toContain(HOMEPAGE);
  });
});

describe("Q41-view-fields-notice/C29-view-fields-notice (PR 1902, issue 1898)", () => {
  const SRC = `export const VIEW_FIELDS_REQUIRED_FROM = "${REQUIRED_FROM}";\nconst VIEW_FIELDS_WARNING_CODE = "view_fields_required_from";\n code: "view_fields_required",`;
  const rows = (task: string) => [{ id: "b2", createdAt: "2026-12-16T11:00:00.000Z", task }, { id: "b1", createdAt: "2026-12-15T11:00:00.000Z", task: "old" }];
  test("exit 0: the api carries the date and codes, and a new brief names the date", async () => {
    const r = await viewFields(ctxOf({ db: sql([["swarm_briefs", rows(`From ${REQUIRED_FROM} (UTC) a view must`)]]), docker: apiDocker({ exec: ok(SRC) }) }));
    expect(r.problems).toEqual([]);
  });
  test("exit 1: an old api, a brief without the date", async () => {
    const r = await viewFields(ctxOf({ db: sql([["swarm_briefs", rows("no date")]]), docker: apiDocker({ exec: ok("nothing") }) }));
    expect(r.problems.join()).toContain("VIEW_FIELDS_REQUIRED_FROM");
    expect(r.problems.join()).toContain("older than PR 1902");
    expect(r.problems.join()).toContain("brief b2");
    expect(noticeProblems(null, API_STARTED, []).join()).toContain("not exactly one api");
  });
  test("the constant the check expects is the one v0.13.2 shipped", () => {
    // On main a switch replaced the date (D105), so the check is pinned to the value the
    // v0.13.2 release shipped, not compared with the live domain.ts.
    expect(REQUIRED_FROM).toBe("2026-12-29");
  });
});

describe("the v0.13.2 runbook's scope and added steps (issue 1906)", () => {
  const rb = loadReleaseRunbook("v0.13.2");
  test("web: serving over kitchen-sink", () => {
    expect(rb.web).toBe("serving");
    expect(rb.template).toBe("kitchen-sink");
  });
  test("migration 0148 is the only one since v0.13.1, additive, role-free, with a check", () => {
    const pending = readdirSync(join(repoRoot, "backend/migrations")).filter((f) => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) > 147 && Number(f.slice(0, 4)) <= 148).map((f) => f.replace(/\.sql$/, ""));
    expect(pending).toEqual(["0148_model_portfolio_subject_text"]);
    const text = readFileSync(join(repoRoot, "backend/migrations/0148_model_portfolio_subject_text.sql"), "utf8");
    expect(text).toMatch(/^-- compat: additive$/m);
    expect(text).not.toMatch(/create role|alter role|create extension/i);
    expect(rb.scope.some((e) => e.what.includes("0148_model_portfolio_subject_text") && e.check !== undefined)).toBe(true);
  });
  test("the scope lists the 7 PRs from v0.13.1 to main faa622e1; every check names a step, every none a reason", () => {
    expect(rb.scope.map((e) => e.pr).sort()).toEqual([1835, 1873, 1889, 1894, 1900, 1901, 1902]);
    const ids = new Set(rb.steps.map((s) => s.id));
    for (const e of rb.scope) {
      if (e.check !== undefined) expect(ids.has(e.check), `${e.pr} ${e.check}`).toBe(true);
      else expect((e.none ?? "").length, String(e.pr)).toBeGreaterThan(5);
    }
    expect(Object.fromEntries(rb.scope.filter((e) => e.check).map((e) => [e.pr, e.check]))).toEqual({ 1900: "Q39-brief-regime-v5", 1901: "Q40-subject-text", 1902: "Q41-view-fields-notice" });
  });
  test("every added step carries added: v0.13.2, declares after past READY, and each version check has its file and test", () => {
    const template = new Set(loadTemplate().steps.map((s) => s.id));
    const added = rb.steps.filter((s) => !template.has(s.id));
    expect(added.map((s) => s.id)).toEqual([
      "Q16a-csvb-install", "Q16b-server-image-build",
      "Q38-api-contract", "Q39-brief-regime-v5", "Q40-subject-text", "Q41-view-fields-notice",
      "C03a-csvb-install", "C03b-server-image-build",
      "C26-api-contract", "C27-brief-regime-v5", "C28-subject-text", "C29-view-fields-notice",
    ]);
    for (const s of added) expect(s.added, s.id).toBe("v0.13.2");
    expect(sideBySideProblems(rb)).toEqual([]);
    for (const s of added) {
      const ready = READY_STEPS[s.phase];
      if (ready !== undefined && rb.steps.indexOf(s) > rb.steps.findIndex((x) => x.id === ready)) expect(s.after, s.id).toContain(ready);
    }
    const files = readdirSync(join(repoRoot, "scripts/release/version-checks/v0.13.2")).filter((f) => !f.startsWith("_")).sort();
    const named = added.filter((x) => x.cmds[0]?.includes("scripts/release/version-check.ts")).map((s) => `${s.cmds[0]![s.cmds[0]!.indexOf("--check") + 1]!}.ts`);
    expect([...new Set(named)].sort()).toEqual(files);
    const thisFile = readFileSync(import.meta.path, "utf8");
    for (const f of files) expect(thisFile, f).toContain(`version-checks/v0.13.2/${f}`);
  });
  test("the notes name the cut, the QA branch and the web decision; the recovery names the rollback", () => {
    for (const s of ["qa/0.13.x-2026-12-15", "Its scope is complete", "b62b426b", "faa622e1", "7 PRs", "0148_model_portfolio_subject_text", "0.5.26", "web-v0.7.0", "1899", "/root/rm-0132"]) expect(rb.notes ?? "", s).toContain(s);
    for (const s of ["C05-migrate", "--rollback", "v0.13.3"]) expect(rb.recovery, s).toContain(s);
  });
});
