// A house seat, end to end (issue 1974): the real participant code against the
// real API routes and database, with a STUB in the model's place.
//
// WHY. Every house take of a paid run passed the runner's final gate and was
// then refused by the API (`reportSnapshotId does not match this session's
// brief`): the gate's tests used a stand-in API, and the API's tests built the
// take themselves. Here the poll, the take runner, its gate, the signing payload,
// the memo, the submission and the stored row are all the real ones. The same
// for a persona judge: the subscription frame, the harness, the signature and
// the stored judgement.
//
// The stub take command prints CONSTRUCTED TEST DATA (scripts/tests/fixtures/
// house-take/constructed-draft.json), and the stub `opencode` prints a fixed
// answer. One route is answered from a committed file: /optimizers, whose
// artifact this database does not hold.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeSubmission, ROUTES, TAKE_BODY_MAX_CHARS } from "@robotmoney/contract";
import { handleSwarm } from "../src/api/routes/swarm.ts";
import { sql } from "../src/db/client.ts";
import { generateKeyPair, verifySubmissionSignature } from "../src/lib/signing.ts";
import * as ic from "../src/swarm/domain.ts";
import { setJudgeConfig } from "../src/swarm/judge-config.ts";
import { pollForWork, type ParticipantConfig, type PendingWork } from "../../scripts/agent/participant/main.ts";
import { RECHECK_UNAVAILABLE, runTake } from "../../scripts/agent/participant/take-runner.ts";
import { runHarness } from "../../scripts/agent/participant/agent-harness.ts";
import { judgeOne, judgePromptHash, readPendingFrames, type JudgeClientConfig, type PendingJudging } from "../../scripts/agent/participant/judge-client.ts";
import { joinSections, TAKE_SECTIONS } from "../../scripts/agent/participant/take-sections.ts";
import { loadPersona } from "../../scripts/agent/participant/personas.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { requestJudgingFor, STUB_JUDGE_MODEL } from "./support/stub-judge.ts";

useCleanDatabasePerTest(import.meta.file);

const ROOT = join(import.meta.dir, "..", "..");
const { draft: DRAFT } = JSON.parse(readFileSync(join(ROOT, "scripts/tests/fixtures/house-take/constructed-draft.json"), "utf8")) as { draft: Record<string, any> };
const OPTIMIZERS = readFileSync(join(ROOT, "frontend/public/data/optimizers.json"), "utf8");
const rid = (p: string) => `${p}_${crypto.randomUUID().slice(0, 8)}`;
const dayOf = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

let scratch = "";
let server: ReturnType<typeof Bun.serve>;
/** Runs once, after the brief was read for the answer and before the answer leaves. */
let afterBriefRead: (() => Promise<void>) | null = null;
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "rm-house-e2e-"));
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === ROUTES.dashboards.optimizers) return new Response(OPTIMIZERS, { headers: { "content-type": "application/json" } });
      const res = await handleSwarm(req, url);
      if (!res) return new Response("not found", { status: 404 });
      if (url.pathname === ROUTES.swarm.brief && afterBriefRead) {
        const revise = afterBriefRead;
        afterBriefRead = null;
        await revise();
      }
      return res instanceof Response ? res : Response.json(res.body, { status: res.status });
    },
  });
});
afterAll(() => {
  server?.stop(true);
  rmSync(scratch, { recursive: true, force: true });
});

/** A run that froze a report and the neutral regime row the next brief shows, as an analytics run does (swarm-take-report-snapshot-signing.test.ts). */
async function freezeReport(asof: string): Promise<string> {
  const tool = rid("tool");
  const sha = (b: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(b).digest("hex");
  const [methodology] = await sql<{ id: string }[]>`
    INSERT INTO analytics_ledger_methodology_versions (tool_id, version_label, config, config_digest)
    VALUES (${tool}, 'v5', '{"k":"v"}'::jsonb, ${"9".repeat(64)}) RETURNING id`;
  const [run] = await sql<{ id: string }[]>`
    INSERT INTO analytics_ledger_runs (run_key, asof, tool_id, source_label, methodology_version_id, build_identity)
    VALUES (${crypto.randomUUID()}, ${asof}::date, ${tool}, 'fixture', ${methodology!.id}::bigint, 'house-seat-end-to-end') RETURNING id`;
  const rows = `[{"composite":50,"compositePercentile":null,"date":"${asof}","regime":"neutral","tool":"${tool}","version":"v5"}]`;
  await sql`INSERT INTO analytics_output_snapshots (run_id, artifact_kind, payload_bytes, checksum)
            VALUES (${run!.id}::bigint, 'regime_beside_snapshots', ${Buffer.from(rows)}, ${sha(rows)})`;
  const bytes = `report of ${tool}`;
  const [report] = await sql<{ id: string }[]>`
    INSERT INTO analytics_report_snapshots (run_id, asof, report_bytes, checksum)
    VALUES (${run!.id}::bigint, ${asof}::date, ${Buffer.from(bytes)}, ${sha(bytes)}) RETURNING id`;
  return String(report!.id);
}

/** A registered member with the credential its container holds. */
async function seat(prefix: string) {
  const id = rid(prefix);
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const r = await ic.registerMember({ memberId: id, name: id, publicKey: publicKeyB64 });
  if (!("token" in r) || !r.token) throw new Error(`registerMember: ${JSON.stringify(r)}`);
  const privateJwk = (await crypto.subtle.exportKey("jwk", privateKey)) as Record<string, unknown>;
  return { id, token: r.token, identity: { publicKeyB64, privateJwk } as ParticipantConfig["identity"], publicKeyB64 };
}

/** An open model portfolio session with one seated house analyst, and the work its own poll returns. */
async function openedForHouseSeat(bound: boolean) {
  const reportId = bound ? await freezeReport(new Date().toISOString().slice(0, 10)) : null;
  const m = await seat("house");
  const subjectId = rid("allocation");
  await ic.ensureSubject(subjectId, "house subject");
  await sql`UPDATE swarm_subjects SET recommendation_type = 'bucket_weights', status = 'active', epoch_duration_seconds = 3600 WHERE id = ${subjectId}`;
  // One take is enough to judge here: below the minimum the API adds its own concern to the judge's answer.
  await setJudgeConfig({ mode: "enforce", model: STUB_JUDGE_MODEL, minTakes: 1 });
  const opened = await ic.openEpoch(subjectId);
  if (!opened.ok) throw new Error(`openEpoch: ${JSON.stringify(opened)}`);
  const [brief] = await sql<{ report_snapshot_id: string | null }[]>`SELECT report_snapshot_id FROM swarm_briefs WHERE session_id = ${opened.sessionId}`;
  // The premise of the test: this brief really is, or is not, bound to a report.
  expect(brief!.report_snapshot_id === null ? null : String(brief!.report_snapshot_id)).toBe(reportId);

  const workspaceRoot = mkdtempSync(join(scratch, "takes-"));
  const config: ParticipantConfig = {
    apiUrl: `http://127.0.0.1:${server.port}`,
    name: m.id,
    kind: "agent",
    memberId: m.id,
    token: m.token,
    identity: m.identity,
    modelKey: "stub-key",
    takeCommand: [],
    pollIntervalMs: 1_000,
    takeTimeoutMs: 20_000,
    workspaceRoot,
    harness: true,
    persona: { ...loadPersona("athena"), optimizers: ["min_variance"], limitPp: 50, params: {} } as ParticipantConfig["persona"],
  };
  const work = await pollForWork(config);
  if (!work) throw new Error("the seat's own poll returned no work");
  expect(work.sessionId).toBe(opened.sessionId);
  return { config, work, m, reportId, sessionId: opened.sessionId, subjectId };
}

/** What the stub model means to file. No finding: a citation needs the egress proxy's fetch log. */
const meant = (config: ParticipantConfig, work: PendingWork): Record<string, any> => ({
  ...structuredClone(DRAFT), findings: [], memberId: config.memberId, date: work.date, subjectId: work.subjectId,
});

/** Run one take whose stub model prints `draft`. */
async function take(config: ParticipantConfig, work: PendingWork, draft: Record<string, unknown>) {
  const dir = mkdtempSync(join(scratch, "stub-"));
  writeFileSync(join(dir, "draft.json"), JSON.stringify(draft));
  writeFileSync(join(dir, "model.sh"), `echo 'RM_TAKE_USAGE {"model":"kimi-k3","toolCalls":3,"totalTokens":100}'\nprintf 'RM_TAKE_DRAFT %s\\n' "$(cat '${dir}/draft.json')"\n`);
  return runTake({ ...config, takeCommand: ["/bin/sh", join(dir, "model.sh")] }, work);
}

const storedTakes = async (sessionId: string) => [...(await sql<Record<string, any>[]>`SELECT * FROM swarm_recommendations WHERE session_id = ${sessionId}`)];

/** The one stored take is what the seat meant to file, field by field, and its signature covers it. */
async function expectFiled(s: Awaited<ReturnType<typeof openedForHouseSeat>>, draft: Record<string, any>) {
  const rows = await storedTakes(s.sessionId);
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  expect({
    session: row.session_id, member: row.member_id, subject: row.subject_id, date: dayOf(row.date),
    stance: row.stance, confidence: Number(row.confidence), body: row.body,
    report: row.report_snapshot_id === null ? null : String(row.report_snapshot_id), verified: row.verified, final: row.final,
  }).toEqual({
    session: s.sessionId, member: s.m.id, subject: s.subjectId, date: s.work.date,
    stance: draft.stance, confidence: draft.confidence, body: draft.body,
    report: s.reportId, verified: true, final: true,
  });
  const p = row.payload;
  expect(p.weights).toEqual(draft.weights);
  for (const field of ["optimizer", "limitPp", "reasoningWeights", "feelings", "findings"] as const) expect(p[field]).toEqual(draft[field]);
  // A seat with no archive copy states its own recheck result.
  expect(p.profile).toEqual({ ...draft.profile, recheck: { result: "not_rechecked", reason: RECHECK_UNAVAILABLE } });
  if (s.reportId === null) expect("reportSnapshotId" in p && p.reportSnapshotId != null).toBe(false);
  else expect(p.reportSnapshotId).toBe(s.reportId);
  // The profile block makes it schema 2.2, and the report id is inside the signed bytes.
  const canonical = JSON.parse(canonicalizeSubmission(p));
  expect(canonical.schemaVersion).toBe("2.2");
  expect(canonical.reportSnapshotId).toBe(s.reportId ?? undefined);
  expect(await verifySubmissionSignature(p, row.signature, s.m.publicKeyB64)).toBe(true);
  // The memo it links is the same text, by the same member, for the same session (served sealed until the session closes).
  const [memo] = await sql<Record<string, any>[]>`SELECT member_id, session_id, body FROM swarm_memos WHERE id = ${new URL(row.memo_url, s.config.apiUrl).pathname.split("/").pop()!}`;
  expect({ ...memo }).toEqual({ member_id: s.m.id, session_id: s.sessionId, body: draft.body });
}

test("a house take on a session bound to a report is accepted, and the stored row is what the seat meant to file", async () => {
  const s = await openedForHouseSeat(true);
  const draft = meant(s.config, s.work);
  // The model's own claim of a report never counts.
  const out = await take(s.config, s.work, { ...draft, reportSnapshotId: "999999" });
  expect(out.reason).toBeUndefined();
  expect(out.submission).toBe("submitted");
  await expectFiled(s, draft);
  expect(await pollForWork(s.config)).toBeNull();
}, 60_000);

test("a house take on a session bound to no report is accepted and names none", async () => {
  const s = await openedForHouseSeat(false);
  const draft = meant(s.config, s.work);
  const out = await take(s.config, s.work, draft);
  expect(out.reason).toBeUndefined();
  expect(out.submission).toBe("submitted");
  await expectFiled(s, draft);
}, 60_000);

test("a house take just under the text limit is stored in full", async () => {
  const s = await openedForHouseSeat(true);
  const draft = meant(s.config, s.work) as Record<string, any>;
  // Ten full sections: the longest text a house seat can file.
  const text = joinSections(TAKE_SECTIONS.map((x) => `${x.heading}\n`.padEnd(x.max - 1, "The same view. ") + "."));
  expect(text.length).toBe(9_668);
  expect(text.length).toBeLessThan(TAKE_BODY_MAX_CHARS);
  const out = await take(s.config, s.work, { ...draft, body: text });
  expect(out.reason).toBeUndefined();
  expect(out.submission).toBe("submitted");
  await expectFiled(s, { ...draft, body: text });
}, 60_000);

test("a brief revised after the runner read it: the API answers 409 for the old report id, and nothing is stored", async () => {
  const s = await openedForHouseSeat(true);
  let newer = "";
  afterBriefRead = async () => {
    newer = await freezeReport(new Date().toISOString().slice(0, 10));
    await ic.publishBrief(s.sessionId, 60);
  };
  const out = await take(s.config, s.work, meant(s.config, s.work));
  expect(newer).not.toBe("");
  expect(newer).not.toBe(s.reportId!);
  expect(out.submission).toBe("refused");
  expect(out.reason).toBe(`reportSnapshotId does not match this session's brief (expected ${newer})`);
  expect(await storedTakes(s.sessionId)).toHaveLength(0);
  // Settled: no signed bytes are left to resend.
  expect(readdirSync(s.config.workspaceRoot)).toEqual([]);
}, 60_000);

test("a persona judge's judgement of that take is accepted, and the stored rows are what the judge meant to file", async () => {
  // Seated as a judge before the epoch opens, so it holds no take seat.
  const j = await seat("house_judge");
  await sql`UPDATE swarm_members SET role = 'judge', operator = 'robotmoney', in_house = true WHERE id = ${j.id}`;
  const s = await openedForHouseSeat(true);
  expect((await take(s.config, s.work, meant(s.config, s.work))).submission).toBe("submitted");
  const turned = await ic.turnOverEpoch(s.subjectId, s.sessionId);
  if (!turned.ok) throw new Error(`turnOverEpoch: ${JSON.stringify(turned)}`);
  const aggregated = await ic.aggregateEpoch(s.sessionId);
  if (!aggregated.ok) throw new Error(`aggregateEpoch: ${JSON.stringify(aggregated)}`);
  await requestJudgingFor(s.sessionId);

  // The stub `opencode`: one tool call, one answer, one spend report, as `--format json` prints them.
  const answer = {
    rationale: "Stub judge: the one take supports the session's read.",
    disagreements: [],
    release_safety: { release: "safe", concerns: [] },
    scores: [{ member_id: s.m.id, confidence: 0.7, deductions: { honesty: 0.3, soundness: 0 }, signals: ["overstated certainty"], evidence: "The take states its mix and its limit.", figure: null }],
  };
  const dir = mkdtempSync(join(scratch, "judge-"));
  writeFileSync(join(dir, "events"), [
    { type: "text", part: { text: JSON.stringify(answer) } },
    { type: "step_finish", part: { tokens: { input: 900, output: 100 } } },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  // It answers only when the harness gave it the frozen take in ./prompt.txt, and it reads every input file.
  writeFileSync(join(dir, "opencode"), `#!/bin/sh\ngrep -q 'Constructed test data' ./prompt.txt || exit 3\n'${process.execPath}' '${join(ROOT, "scripts/tests/support/judge-reads.ts")}' "$PWD" || exit 4\ncat '${dir}/events'\n`);
  chmodSync(join(dir, "opencode"), 0o755);

  const persona = loadPersona("touchstone");
  const config: JudgeClientConfig = {
    apiUrl: s.config.apiUrl, token: j.token, memberId: j.id, name: j.id, identity: j.identity,
    endpoint: "http://127.0.0.1:1", apiKey: "stub-key", timeoutMs: 20_000, workspaceRoot: join(scratch, "judgings"), reconnectMs: 1_000,
    seatModel: "kimi-k3", persona, skillsPath: join(ROOT, "frontend/public/skills"),
  };
  const abort = new AbortController();
  const stream = await fetch(`${config.apiUrl}${ROUTES.swarm.participants.judgeSubscribe}`, { headers: { Authorization: `Bearer ${j.token}` }, signal: abort.signal });
  expect(stream.status).toBe(200);
  let item: PendingJudging | undefined;
  for await (const pending of readPendingFrames(stream.body!)) {
    item = pending.find((p) => p.sessionId === s.sessionId);
    if (item) break;
  }
  abort.abort();

  const outcome = await judgeOne(config, item!, { runHarnessImpl: (o) => runHarness({ ...o, executable: join(dir, "opencode") }) });
  expect(outcome).toMatchObject({ kind: "submitted", sessionId: s.sessionId, duplicate: false, lateEvidence: false });

  const rows = [...(await sql<Record<string, any>[]>`SELECT * FROM swarm_session_judgements WHERE session_id = ${s.sessionId}`)];
  expect(rows).toHaveLength(1);
  const { scores: _scores, ...opinion } = answer;
  expect(rows[0]).toMatchObject({
    judged_by_member_id: j.id, model: "kimi-k3", prompt_hash: judgePromptHash(persona.judgeBlock), take_count: 1,
    usage_input_tokens: 900, usage_output_tokens: 100, usage_tool_calls: 4, usage_persona_version: persona.version,
    dropped_positions: 0, dropped_disagreements: 0, applied: false, applied_skipped_reason: "awaiting_draw",
  });
  expect(rows[0]!.opinion).toEqual({ ...opinion, release_safety: { ...opinion.release_safety, min_takes: 1, take_count: 1, thinly_supported: false } });
  const scores = [...(await sql<Record<string, any>[]>`SELECT session_id, member_id, confidence, honesty, soundness, signals, evidence, figure FROM swarm_judgement_scores WHERE judgement_id = ${rows[0]!.id}`)].map((r) => ({ ...r }));
  expect(scores).toEqual([{ session_id: s.sessionId, member_id: s.m.id, confidence: 0.7, honesty: 0.3, soundness: 0, signals: ["overstated certainty"], evidence: "The take states its mix and its limit.", figure: null }]);
}, 60_000);
