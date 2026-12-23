// Issue #978 AC6: a take submitted against a session whose brief IS bound to
// an analytics report snapshot must name that exact snapshot. Exercises the
// real HTTP-adjacent submitRecommendation path (not a unit test of the
// canonicalizer alone — that lives in tests/signing.test.ts) against real
// ephemeral Postgres.
import { test, expect } from "bun:test";
import * as ic from "../src/swarm/domain.ts";
import { generateKeyPair, signMessage } from "../src/lib/signing.ts";
import { canonicalizeSubmission, ROUTES } from "@robotmoney/contract";
import { handleSwarm } from "../src/api/routes/swarm.ts";
import { sql } from "../src/db/client.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
// ic.ensureSubject() defaults recommendation_type to 'bucket_weights' (T17),
// which now REQUIRES a weight vector on every take — a rule this file's own
// fixtures never carry, since it tests reportSnapshotId, an axis independent
// of recommendationType. ensureProseSubject flips the subject to
// 'position_actions' so these tests exercise reportSnapshotId in isolation,
// the same way swarm.test.ts's other prose-only fixtures already do.
import { ensureProseSubject } from "./support/prose-subject.ts";

useCleanDatabasePerTest(import.meta.file);

const rid = (p: string) => `${p}_${crypto.randomUUID().slice(0, 8)}`;

const sessionDate = (s: Record<string, unknown>): string =>
  s.date instanceof Date ? s.date.toISOString().slice(0, 10) : String(s.date).slice(0, 10);

async function activeMember() {
  const id = rid("m");
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const r = await ic.registerMember({ memberId: id, name: id, publicKey: publicKeyB64 });
  if (!("token" in r) || !r.token) throw new Error(`activeMember(): registerMember failed: ${JSON.stringify(r)}`);
  return { id, token: r.token, privateKey };
}

// Freeze one terminal run's report snapshot the way a run of the served
// version does (issue 1791: v5, its rows frozen as regime_beside_snapshots and
// none written to the regime_snapshots table). Unless `publishCurrentView` is
// false the artifact carries the run's labelled as-of row, which the served
// line then publishes. publishBrief shows the served line's newest row and
// binds the report of the run that froze it, so `publishCurrentView: false`
// (an empty artifact) models a run whose numbers were never published — a
// report that exists and satisfies the foreign key, but is not a binding
// candidate.
async function freezeReportSnapshot(
  asof: string,
  toolId: string,
  { publishCurrentView = true }: { publishCurrentView?: boolean } = {},
): Promise<string> {
  const [methodology] = (await sql`
    INSERT INTO analytics_ledger_methodology_versions (tool_id, version_label, config, config_digest)
    VALUES (${toolId}, 'v5', '{"k":"v"}'::jsonb, ${"9".repeat(64)})
    RETURNING id
  `) as unknown as { id: string }[];
  const [run] = (await sql`
    INSERT INTO analytics_ledger_runs (run_key, asof, tool_id, source_label, methodology_version_id, build_identity)
    VALUES (${crypto.randomUUID()}, ${asof}::date, ${toolId}, 'fixture', ${methodology!.id}::bigint, 'take-signing-test')
    RETURNING id
  `) as unknown as { id: string }[];
  const regimeBytes = new TextEncoder().encode(
    publishCurrentView ? `[{"composite":12,"compositePercentile":null,"date":"${asof}","regime":"risk_on","tool":"${toolId}","version":"v5"}]` : "[]",
  );
  await sql`
    INSERT INTO analytics_output_snapshots (run_id, artifact_kind, payload_bytes, checksum)
    VALUES (${run!.id}::bigint, 'regime_beside_snapshots', ${Buffer.from(regimeBytes)},
            ${new Bun.CryptoHasher("sha256").update(regimeBytes).digest("hex")})`;
  const bytes = new TextEncoder().encode(`report for ${toolId}`);
  const checksum = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const [report] = (await sql`
    INSERT INTO analytics_report_snapshots (run_id, asof, report_bytes, checksum)
    VALUES (${run!.id}::bigint, ${asof}::date, ${Buffer.from(bytes)}, ${checksum})
    RETURNING id
  `) as unknown as { id: string }[];
  return String(report!.id);
}

async function openSessionBoundToReport(prefix: string) {
  const subj = rid(prefix);
  await ensureProseSubject(subj, `${prefix} subject`);
  const s = await ic.openSession(subj);
  const date = sessionDate(s);
  const reportSnapshotId = await freezeReportSnapshot(date, rid(`${prefix}-tool`));
  await ic.publishBrief(s.id, 60);
  return { subj, session: s, date, reportSnapshotId };
}

async function submitSigned(
  m: Awaited<ReturnType<typeof activeMember>>,
  date: string,
  subjectId: string,
  reportSnapshotId: string | undefined,
  overrides: { signedReportSnapshotId?: string; nonce?: string } = {},
) {
  const sub = {
    memberId: m.id,
    date,
    subjectId,
    nonce: overrides.nonce ?? rid("n"),
    stance: "neutral",
    confidence: 0.5,
    body: "a take",
    reportSnapshotId,
  };
  // Sign over whatever `signedReportSnapshotId` says (defaults to the same
  // value being submitted) — lets a test sign one value and submit another,
  // proving that mismatch is caught by the SIGNATURE, not the business rule.
  const signedSub = overrides.signedReportSnapshotId !== undefined
    ? { ...sub, reportSnapshotId: overrides.signedReportSnapshotId }
    : sub;
  const signature = await signMessage(canonicalizeSubmission(signedSub), m.privateKey);
  return ic.submitRecommendation(m.token, { ...sub, signature });
}

test("a take naming the SAME reportSnapshotId as the session's brief is accepted and persisted", async () => {
  const { subj, session, date, reportSnapshotId } = await openSessionBoundToReport("take-sig-match");
  const m = await activeMember();
  const res = await submitSigned(m, date, subj, reportSnapshotId);
  expect((res as { ok?: boolean }).ok).not.toBe(false);
  expect((res as { status?: number }).status).toBe(201);
  const [row] = await sql`SELECT report_snapshot_id FROM swarm_recommendations WHERE session_id = ${session.id} AND member_id = ${m.id}`;
  expect(String(row.report_snapshot_id)).toBe(reportSnapshotId);
});

// Issue 1811: 2.1 only appends. A 2.0 take on file still canonicalizes to its
// 2.0 bytes, still verifies, and is served with no view key.
test("a stored 2.0 take keeps its 2.0 bytes, still verifies and serves no view", async () => {
  const { subj, session, date, reportSnapshotId } = await openSessionBoundToReport("take-sig-v2-stays");
  const m = await activeMember();
  expect((await submitSigned(m, date, subj, reportSnapshotId) as { status?: number }).status).toBe(201);
  const [row] = await sql`SELECT id, payload FROM swarm_recommendations WHERE session_id = ${session.id} AND member_id = ${m.id}`;
  const canonical = canonicalizeSubmission(row.payload);
  expect(canonical.startsWith('{"schemaVersion":"2.0",')).toBe(true);
  expect(canonical.endsWith(`"reportSnapshotId":"${reportSnapshotId}"}`)).toBe(true);
  // Read as the author: the session still collects (issue 1921).
  const receipt = await ic.getTakeReceipt(String(row.id), m.id);
  expect(receipt!.take.verified).toBe(true);
  expect("view" in receipt!.take).toBe(false);
});

test("a take naming a DIFFERENT reportSnapshotId than the session's brief is rejected (409), before signature verification even matters", async () => {
  const { subj, date, reportSnapshotId } = await openSessionBoundToReport("take-sig-mismatch");
  const m = await activeMember();
  const wrongId = String(Number(reportSnapshotId) + 1);
  const res = await submitSigned(m, date, subj, wrongId);
  expect((res as { ok: boolean }).ok).toBe(false);
  expect((res as { status: number }).status).toBe(409);
  expect((res as { error: string }).error).toMatch(/reportSnapshotId does not match/);
});

test("a take naming NO reportSnapshotId when the session's brief HAS one bound is rejected (409)", async () => {
  const { subj, date } = await openSessionBoundToReport("take-sig-missing");
  const m = await activeMember();
  const res = await submitSigned(m, date, subj, undefined);
  expect((res as { ok: boolean }).ok).toBe(false);
  expect((res as { status: number }).status).toBe(409);
  expect((res as { error: string }).error).toMatch(/reportSnapshotId does not match/);
});

test("a take signed over a DIFFERENT reportSnapshotId than the one submitted fails signature verification (400), not the business rule (409)", async () => {
  const { subj, date, reportSnapshotId } = await openSessionBoundToReport("take-sig-tampered");
  const m = await activeMember();
  const otherId = String(Number(reportSnapshotId) + 1);
  // Submit the CORRECT id in the body, but the signature covers a DIFFERENT
  // one — the canonical bytes disagree, so verification must fail.
  const res = await submitSigned(m, date, subj, reportSnapshotId, { signedReportSnapshotId: otherId });
  expect((res as { ok: boolean }).ok).toBe(false);
  expect((res as { status: number }).status).toBe(400);
  expect((res as { error: string }).error).toBe("signature verification failed");
});

test("a session with NO analytics report snapshot bound accepts a legacy (schema 1.0) take with no reportSnapshotId at all", async () => {
  const subj = rid("take-sig-no-report");
  await ensureProseSubject(subj, "no report subject");
  const s = await ic.openSession(subj);
  await ic.publishBrief(s.id, 60);
  const date = sessionDate(s);
  const m = await activeMember();
  const res = await submitSigned(m, date, subj, undefined);
  expect((res as { status?: number }).status).toBe(201);
});

// The other half of AC6, and the case the unbound brief used to wave through:
// the guard only fired when the brief HAD a binding, so a session published
// before that date's analytics run (report_snapshot_id NULL — the normal
// morning case) accepted a take naming ANY real snapshot. The signature
// verifies over schema 2.0's canonical bytes, so the arbitrary binding was
// stored `verified = true` and carried into the consensus receipt.
test("a session with NO analytics report snapshot bound REJECTS (409) a take that nonetheless names one", async () => {
  // A real, FK-satisfying snapshot from a run whose numbers never reached the
  // current view, so this session's brief has nothing to bind to and the
  // refusal is the business rule rather than an incidental foreign-key error.
  const otherDate = "2026-01-15";
  const foreignReportSnapshotId = await freezeReportSnapshot(otherDate, rid("take-sig-foreign-tool"), { publishCurrentView: false });

  const subj = rid("take-sig-unbound-with-id");
  await ensureProseSubject(subj, "unbound brief subject");
  const s = await ic.openSession(subj);
  await ic.publishBrief(s.id, 60);
  const date = sessionDate(s);
  const [brief] = await sql`SELECT report_snapshot_id FROM swarm_briefs WHERE session_id = ${s.id}`;
  expect(brief.report_snapshot_id).toBeNull(); // the precondition this test is about

  const m = await activeMember();
  const res = await submitSigned(m, date, subj, foreignReportSnapshotId);
  expect((res as { ok: boolean }).ok).toBe(false);
  expect((res as { status: number }).status).toBe(409);
  expect((res as { error: string }).error).toMatch(/bound to no analytics report snapshot/);
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM swarm_recommendations WHERE session_id = ${s.id}`;
  expect(n).toBe(0); // nothing was stored, so nothing can reach a receipt
});

// The secondary half of the same finding — a nonexistent id reaching the
// INSERT and raising FK error 23503 as a 500 — is now unreachable through
// this path rather than merely mapped: with both branches of the guard armed,
// the only value that can reach the INSERT is `null` or the brief's OWN bound
// id, which swarm_briefs' own foreign key already proved exists. This test
// pins that closure, so a future relaxation of the guard fails here first.
test("no reportSnapshotId that the session's brief does not already vouch for can reach the INSERT", async () => {
  const { subj, session, date, reportSnapshotId } = await openSessionBoundToReport("take-sig-fk-closed");
  const [{ max }] = await sql`SELECT COALESCE(MAX(id), 0)::text AS max FROM analytics_report_snapshots`;
  const ghostId = String(Number(max) + 1000); // no such row: the FK would raise 23503
  const m = await activeMember();
  const res = await submitSigned(m, date, subj, ghostId);
  // Refused by the business rule, BEFORE the database is asked — a 409, never
  // the 500 an unhandled 23503 produced.
  expect((res as { status: number }).status).toBe(409);
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM swarm_recommendations WHERE session_id = ${session.id}`;
  expect(n).toBe(0);
  // And the honest submission — the brief's own id — still lands.
  const ok = await submitSigned(await activeMember(), date, subj, reportSnapshotId);
  expect((ok as { status?: number }).status).toBe(201);
});

test("signing-payload returns byte-identical canonical bytes with and without sessionId in the draft (issue #1249)", async () => {
  // sessionId routes a take to its session; it is not part of what the member
  // signs. Pinned through the route itself, on both schema versions.
  const subj = rid("sid");
  await ensureProseSubject(subj, "sessionId signing subject");
  const canonicalFor = async (draft: Record<string, unknown>): Promise<string> => {
    const url = `http://localhost${ROUTES.swarm.signingPayload}`;
    const res = await handleSwarm(
      new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(draft) }),
      new URL(url),
    );
    if (!res || res instanceof Response) throw new Error("signing-payload was not handled");
    expect(res.status).toBe(200);
    return (res.body as { canonical: string }).canonical;
  };
  const sessionId = crypto.randomUUID();
  for (const extra of [{}, { reportSnapshotId: "7" }]) {
    const draft = {
      memberId: "m1", date: "2026-10-14", subjectId: subj, nonce: "n1",
      stance: "neutral", confidence: 0.5, body: "a take", ...extra,
    };
    const without = await canonicalFor(draft);
    const withId = await canonicalFor({ ...draft, sessionId });
    expect(withId).toBe(without);
    expect(withId).not.toContain(sessionId);
  }
});
