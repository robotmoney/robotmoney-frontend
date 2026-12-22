// prod:gate's pure decisions (scripts/prod-gate.ts). Each case is something
// production actually did on 2026-09-24/25 that no runbook step caught.
import { describe, expect, test } from "bun:test";
import { evaluateCapacity, parseProdGateArgs, renderProdReport, sessionGradeOptions, sessionsQuery, type ProdGateArgs } from "../../prod-gate.ts";
import { evaluateSessions, type SessionRow } from "../../lib/gate/grade.ts";
import type { ConveningSubject } from "../../lib/gate/subjects.ts";
import { sessionsQuery as twinSessionsQuery, toSessionRow } from "../../twin-gate.ts";

const GB = 1024 ** 3;

describe("evaluateCapacity (report-only)", () => {
  test("no stated capacity still reports the size, as a warning", () => {
    const v = evaluateCapacity(8 * GB, undefined, null, "2026-09-25T17:00:00Z");
    expect(v.status).toBe("WARN");
    expect(v.detail.join("\n")).toContain("8.00 GB");
  });

  test("a tight disk warns and never fails", () => {
    expect(evaluateCapacity(8.5 * GB, 10, null, "2026-09-25T17:00:00Z").status).toBe("WARN");
    expect(evaluateCapacity(5 * GB, 30, null, "2026-09-25T17:00:00Z").status).toBe("PASS");
  });

  test("steep growth is reported with its projection, as a warning", () => {
    const v = evaluateCapacity(8.2 * GB, 30, { sizeBytes: 6.5 * GB, at: "2026-09-25T09:00:00Z" }, "2026-09-25T17:00:00Z");
    expect(v.status).toBe("WARN");
    expect(v.detail.join("\n")).toContain("GB/day");
  });

  test("slow growth on a roomy disk passes", () => {
    expect(evaluateCapacity(2 * GB, 30, { sizeBytes: 1.99 * GB, at: "2026-09-24T17:00:00Z" }, "2026-09-25T17:00:00Z").status).toBe("PASS");
  });
});

describe("parseProdGateArgs", () => {
  test("defaults to a 24 h baseline, which grades no release", () => {
    expect(parseProdGateArgs([])).toMatchObject({ mode: "baseline", windowHours: 24, stuckAfterMin: 120 });
    expect((parseProdGateArgs([]) as { release?: string }).release).toBeUndefined();
  });

  // Issue 1684: the post-release verdict grades the release it runs for; the "v0.6.0" default is gone.
  test("post-release needs --release, and grades the release it names", () => {
    const missing = parseProdGateArgs(["--mode", "post-release"]);
    expect(missing).toHaveProperty("error");
    expect((missing as { error: string }).error).toContain("--release");
    expect(parseProdGateArgs(["--mode", "post-release", "--release", "v0.9.1"])).toMatchObject({ mode: "post-release", release: "v0.9.1" });
    expect(parseProdGateArgs(["--release", "v0.9.1", "--mode", "post-release"])).toMatchObject({ release: "v0.9.1" });
  });

  test("rejects an unknown mode, a bad capacity and a non-markdown report", () => {
    expect(parseProdGateArgs(["--mode", "later"])).toHaveProperty("error");
    expect(parseProdGateArgs(["--db-capacity-gb", "-1"])).toHaveProperty("error");
    expect(parseProdGateArgs(["--report", "/tmp/x.txt"])).toHaveProperty("error");
  });

  test("--defer-sessions is a flag", () => {
    expect(parseProdGateArgs(["--mode", "post-release", "--release", "v0.9.1", "--defer-sessions", "--db-capacity-gb", "25"])).toMatchObject({ mode: "post-release", deferSessions: true, capacityGb: 25 });
  });

  test("--sessions graded|deferred is the value form the release run renders from target data", () => {
    expect(parseProdGateArgs(["--mode", "post-release", "--release", "v0.9.1", "--sessions", "deferred"])).toMatchObject({ deferSessions: true });
    expect(parseProdGateArgs(["--mode", "post-release", "--release", "v0.9.1", "--sessions", "graded"])).toMatchObject({ deferSessions: false });
    expect(parseProdGateArgs(["--mode", "post-release", "--release", "v0.9.1", "--defer-sessions", "--sessions", "deferred"])).toMatchObject({ deferSessions: true });
    // red: an unknown value, or a contradiction, refuses.
    expect(parseProdGateArgs(["--sessions", "later"])).toHaveProperty("error");
    expect(parseProdGateArgs(["--sessions", "graded", "--defer-sessions"])).toHaveProperty("error");
    expect(parseProdGateArgs(["--defer-sessions", "--sessions", "graded"])).toHaveProperty("error");
  });

  test("selects the stack by --instance; the old state-file, driver-log and SMOKE_PROJECT routes are gone", () => {
    expect(parseProdGateArgs(["--instance", "rm_prod", "--mode", "post-release", "--release", "v0.9.1"])).toMatchObject({ mode: "post-release" });
    expect(parseProdGateArgs(["--state-file", "/x/smoke-state.json"])).toEqual({ error: 'unknown argument "--state-file".' });
    expect(parseProdGateArgs(["--driver-log", "/x.log"])).toEqual({ error: 'unknown argument "--driver-log".' });
  });
});

describe("known issues after the release", () => {
  test("only a known issue THIS release fixes fails; issue 1035 is a warning", async () => {
    const { classify, inventory, inventoryVerdict } = await import("../../lib/gate/log-inventory.ts");
    const rules = [
      { id: "wallet", match: "permission denied for table wallet_backfill_state", class: "known-issue" as const, issue: "D2", fixedIn: "0.5.1", reason: "rm_worker lacked the grants, fixed by 0061" },
      { id: "ledger", match: "upstream prematurely closed", class: "known-issue" as const, issue: "1035", reason: "ledger load, not this release" },
    ];
    const g = classify(inventory("x", [{ ts: null, text: "PostgresError: permission denied for table wallet_backfill_state" }, { ts: null, text: "[error] upstream prematurely closed connection" }]), rules);
    const v = inventoryVerdict(g, "post-release", "v0.5.1");
    expect(v.failures.join("\n")).toContain("known issue wallet (D2, fixed in 0.5.1) still present after the release that fixes it");
    expect(v.warnings.join("\n")).toContain("known issue ledger (1035), not fixed by v0.5.1 or earlier");
  });

  test("the release the gate is given is the one the warning names (issue 1684: never v0.6.0 by default)", async () => {
    const { classify, inventory, inventoryVerdict } = await import("../../lib/gate/log-inventory.ts");
    const rules = [{ id: "ledger", match: "upstream prematurely closed", class: "known-issue" as const, issue: "1035", reason: "ledger load, not this release" }];
    const g = classify(inventory("x", [{ ts: null, text: "[error] upstream prematurely closed connection" }]), rules);
    const args = parseProdGateArgs(["--mode", "post-release", "--release", "v0.9.1"]) as { release: string };
    const v = inventoryVerdict(g, "post-release", args.release);
    expect(v.warnings.join("\n")).toContain("not fixed by v0.9.1 or earlier");
    expect(v.warnings.join("\n")).not.toContain("v0.6.0");
  });
});

describe("fixedByOrBefore", () => {
  test("fixed in this release or an earlier one counts; a later one does not (semver)", async () => {
    const { fixedInOrBefore } = await import("../../lib/gate/log-inventory.ts");
    expect(fixedInOrBefore("0.5.1", "v0.5.2")).toBe(true);
    expect(fixedInOrBefore("0.5.2", "0.5.2")).toBe(true);
    expect(fixedInOrBefore("0.5.3", "v0.5.2")).toBe(false);
    expect(fixedInOrBefore("0.4.9", "0.5.0")).toBe(true);
    expect(fixedInOrBefore("0.10.0", "0.9.9")).toBe(false);
  });

  test("a rule must keep the version out of its issue id and write fixedIn as plain semver", async () => {
    const { validateRules } = await import("../../lib/gate/log-inventory.ts");
    const base = { id: "x", match: "y", class: "known-issue", reason: "a reason long enough" };
    expect(() => validateRules([{ ...base, issue: "v0.5.2-1035" }])).toThrow("not a version");
    expect(() => validateRules([{ ...base, issue: "1035", fixedIn: "v0.5.2" }])).toThrow("plain semver");
    expect(() => validateRules([{ ...base, issue: "1035", fixedIn: "0.5.2" }])).not.toThrow();
  });
});

describe("the report", () => {
  test("names the instance, the outcome of each session and the participants", () => {
    const md = renderProdReport({
      mode: "post-release", verdict: "FAIL", host: "h", commit: "v0.6.0", instance: "rm_prod", project: "p", since: "2026-10-03T00:00:00Z",
      finishedAt: "2026-10-03T01:00:00Z", dbSizeBytes: 2 * GB,
      checks: [{ id: "sessions", title: "sessions", status: "FAIL", detail: ["session s1 (a) published unjudged (judging outcome 'no_consensus')"] }],
      sessions: [{ id: "s1", subject: "a", state: "published", outcome: "no_consensus", ageMin: 120, publishedAtMs: 1, takes: 3, judged: false, receipt: false }],
      containers: [{ name: "p-participant-judge-1", running: true, health: "none", restarts: 0, startedAt: "t", oneShot: false, participantKind: "judge" }],
      inventory: [],
    });
    expect(md).toContain("| Instance | `rm_prod` |");
    expect(md).toContain("| a | published | no_consensus |");
    expect(md).toContain("participant (judge)");
  });
});

describe("the prod gate's sessions query", () => {
  test("judged is the shared applied predicate: applied, or the judgement the session's draw picked", () => {
    const q = sessionsQuery("2026-10-20T00:00:00.000Z");
    expect(q).toContain("AND j.source = 'model' AND j.mode = 'enforce'");
    expect(q).toContain("AND (j.applied OR j.id = (s.swarm_recommendation->'judge'->>'judgement_id')::bigint)) AS judged");
  });

  test("it carries the same predicate text as the twin gate", () => {
    const predicate = (q: string) => /EXISTS \(SELECT 1 FROM swarm_session_judgements j WHERE j\.session_id = s\.id[\s\S]*?\) AS judged/.exec(q)?.[0];
    expect(predicate(sessionsQuery("2026-10-20T00:00:00.000Z"))).toBeDefined();
    expect(predicate(sessionsQuery("2026-10-20T00:00:00.000Z"))).toBe(predicate(twinSessionsQuery("2026-10-20T00:00:00.000Z")));
  });

  test("both gates read the newest receipt refusal for a receiptless session (issue 1885)", () => {
    const q = sessionsQuery("2026-10-20T00:00:00.000Z");
    expect(q).toContain("a.action = 'consensus_receipt_refused'");
    expect(q).toContain("AS receipt_refusal");
    expect(twinSessionsQuery("2026-10-20T00:00:00.000Z")).toContain("AS receipt_refusal");
    expect(toSessionRow({ id: "s", subject: "a", state: "published", outcome: "judged", age: "1", pub: "1", takes: "3", judged: true, receipt: false, receipt_refusal: "semantics_invalid: x" }).receiptRefusal)
      .toBe("semantics_invalid: x");
  });

  test("it grades sessions published in the window or still open", () => {
    const q = sessionsQuery("2026-10-20T00:00:00.000Z");
    expect(q).toContain("WHERE s.published_at >= '2026-10-20T00:00:00.000Z'::timestamptz OR s.state NOT IN ('published', 'cancelled')");
    expect(q).toContain("s.judging_outcome AS outcome");
  });
});

describe("liveness follows each active subject's own epoch (issues 1701, 1911)", () => {
  const H = 3_600_000;
  const NOW = Date.parse("2026-12-17T01:52:00Z");
  const args = (...argv: string[]): ProdGateArgs => {
    const a = parseProdGateArgs(argv);
    if ("error" in a) throw new Error(a.error);
    return a;
  };
  const post = (...argv: string[]) => args("--mode", "post-release", "--release", "v0.13.1", ...argv);
  const startedAgo = (h: number) => [{ startedAt: new Date(NOW - h * H).toISOString() }];
  const daily = (idleH: number): ConveningSubject => ({ id: "robotmoney-allocation", epochSeconds: 86_400, judgingSeconds: 900, lastPublishedAtMs: NOW - idleH * H });
  const open: SessionRow = { id: "s1", subject: "robotmoney-allocation", state: "collecting", outcome: null, ageMin: 780, overdueMin: -660, publishedAtMs: null, takes: 6, judged: false, receipt: false };
  const grade = (a: ProdGateArgs, stackAgeH: number, idleH: number, rows: SessionRow[] = []) =>
    evaluateSessions(rows, [daily(idleH)], 8, sessionGradeOptions(a, NOW, startedAgo(stackAgeH))).failures;

  test("--liveness-hours has no default; given, it is read as a number", () => {
    expect(args().livenessHours).toBeUndefined();
    expect(post().livenessHours).toBeUndefined();
    expect(args("--liveness-hours", "6").livenessHours).toBe(6);
    expect(parseProdGateArgs(["--liveness-hours", "0"])).toHaveProperty("error");
  });

  test("--liveness-hours N replaces the derived limit in both modes", () => {
    for (const mode of [args, post]) {
      const idle = (idleH: number, ...argv: string[]) => grade(mode(...argv), 100, idleH).filter((f) => f.includes("limit"));
      expect(idle(25)).toEqual([]);
      expect(idle(25, "--liveness-hours", "12")).toEqual([
        "subject robotmoney-allocation: idle for 25.0 h (limit 12 h) with no open session on schedule: its sessions have stopped"]);
      expect(idle(30, "--liveness-hours", "48")).toEqual([]);
      expect(idle(30).join()).toContain("limit 26.25 h");
    }
  });

  test("a baseline passes a healthy 24 h cadence on a stack up for days, its last publish outside the 24 h window", () => {
    expect(grade(args(), 96, 24.2, [open])).toEqual([]);
    expect(grade(args(), 96, 24.2)).toEqual([]);
  });

  test("a baseline of a stopped subject on an old stack fails; a stack started an hour ago has time to convene", () => {
    expect(grade(args(), 96, 30)).toEqual(["subject robotmoney-allocation: idle for 30.0 h (limit 26.25 h) with no open session on schedule: its sessions have stopped"]);
    expect(grade(args(), 1, 30)).toEqual([]);
  });

  test("a post-release grade measures from the last publish, whenever the stack started, and needs the minimum", () => {
    expect(grade(post(), 1, 30).join()).toContain("idle for 30.0 h");
    expect(grade(post(), 1, 13, [open])).toEqual(["subject robotmoney-allocation: 0 published, judged, attended session(s) in the window; need 1"]);
  });

  test("the gate reads its subjects from the shared query, in both modes, never a fixed list", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../../prod-gate.ts", import.meta.url), "utf8");
    expect(src).not.toContain("SMOKE_SUBJECTS");
    expect(src).toContain("dbQuery<ConveningSubjectRaw>(api, CONVENING_SUBJECTS_SQL).map(toConveningSubject)");
    expect(src.match(/evaluateSessions\(rows, subjects, active, gradeOpts\)/g)).toHaveLength(2);
  });
});
