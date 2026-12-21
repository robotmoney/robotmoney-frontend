// W4.2 settlement — issue #1026.
//
// AUTHORITY: docs/technical/system-scheduler-spec.md §4.4, plus §10's "Judge
// off", "Deadline", "Eligibility is decided by stored time", "Early finalize",
// "Late consensus after publish" and "Judge of record" gates, D48 (judge mode
// is `off | enforce`) and D53.
//
//   "Judge mode and judging duration are captured at turnover."
//
//   "`enforce`: … The API records the request instant and the absolute
//    deadline (request instant plus the judging duration captured at
//    turnover), moves the session to `judging`, returns the deadline".
//
//   "Finalize is one API call and decides the judging outcome atomically from
//    stored data ... `judged` — a consensus was recorded at or before the
//    deadline; `no_consensus` — no consensus was recorded at or before the
//    deadline; `not_judged` — mode was `off`."
//
//   "Under `enforce`, the API accepts finalize before the deadline only if an
//    eligible consensus is already recorded ... With no eligible consensus it
//    refuses finalize as a reasoned no-op until the deadline has passed by the
//    database clock ... At the exact deadline instant: a consensus recorded
//    *at or before* it is eligible, and finalize is accepted *at or after* it."
//
//   "An eligible judgement is signed by an active member holding the `judge`
//    role that has no take in that session, and it passes the third-party
//    gate … the judge of record is chosen deterministically by member id."
//
//   "Nothing is fabricated: no template opinion, no placeholder certificate,
//    no default verdict."
//
// HOW TIME IS CONTROLLED. The judging duration is a subject column captured on
// the session at turnover, so the capture is asserted against a value the test
// chose. The BOUNDARY cases then move the STORED deadline or acceptance
// instant, which is exactly the fact finalize reads and the only way to test
// an exact instant deterministically.
import { test, expect } from "bun:test";
import { sql } from "../src/db/client.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import * as epoch from "../src/swarm/domain.ts";
import * as admin from "../src/swarm/admin.ts";
import * as verbs from "./support/session-verbs.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import {
  activeMember,
  activeSubject,
  refusedByDatabase,
  sessionDate,
  sessionRow,
  setJudgeMode,
  submitTake,
} from "./support/epoch-fixtures.ts";
import { drawNow, inHouseJudge, seatJudge, submitSigned, type TestJudge } from "./support/stub-judge.ts";
import * as mp from "./support/model-portfolio-session.ts";
import { setJudgeDrawSourceForTests } from "../src/swarm/judge-draw.ts";

// Per TEST: a judge of record is the LOWEST-id eligible judge in the whole
// database, and the eligibility cases below seat extra judges — a judge left
// behind by one test would silently become another test's judge of record.
useCleanDatabasePerTest(import.meta.file);

/** Open an epoch, turn it over, and hand back the CLOSED epoch that now settles. */
async function closedEpoch(prefix: string, mode: "off" | "enforce", judgingSeconds = 900) {
  await setJudgeMode(mode);
  const subjectId = await activeSubject(prefix, 600);
  await sql`UPDATE swarm_subjects SET judging_duration_seconds = ${judgingSeconds} WHERE id = ${subjectId}`;
  const opened = await epoch.openEpoch(subjectId);
  if (!opened.ok) throw new Error(`openEpoch: ${JSON.stringify(opened)}`);
  const turned = await epoch.turnOverEpoch(subjectId, opened.sessionId);
  if (!turned.ok) throw new Error(`turnOverEpoch: ${JSON.stringify(turned)}`);
  return { subjectId, sessionId: turned.closedSessionId, successorId: turned.openedSessionId! };
}

async function setDeadline(sessionId: string, at: Date) {
  await sql`UPDATE swarm_sessions SET judging_deadline_at = ${at} WHERE id = ${sessionId}`;
}

const OPINION = '{"rationale":"r","disagreements":[],"release_safety":{"release":"safe","concerns":[]}}';

/**
 * An answer row by `judge`, filed the way `submitJudgement` files it (D71): an
 * enforce, model-authored row, `applied = false`, tagged by WHEN it was accepted.
 * `awaiting_draw` is an on-time answer; `after_deadline` and `late_evidence`
 * are late ones. `at` is its accepted time: now, exactly the judging deadline, or
 * a microsecond after it.
 */
async function plantJudgement(
  sessionId: string,
  judge?: TestJudge,
  o: { reason?: string; at?: "now" | "deadline" | "deadline+1us" } = {},
): Promise<number> {
  const by = judge ?? await inHouseJudge();
  const [j] = await sql<{ id: string }[]>`
    INSERT INTO swarm_session_judgements
      (session_id, mode, source, model, prompt_hash, inputs_digest, take_count, min_takes, opinion,
       judged_by, judged_by_member_id, applied, applied_skipped_reason, created_at)
    VALUES (${sessionId}, 'enforce', 'model', 'test/epoch-fixture-judge', 'ph', 'id', 1, 1, ${OPINION}::jsonb,
            ${by.id}, ${by.id}, false, ${o.reason ?? "awaiting_draw"},
            CASE ${o.at ?? "now"}::text
              WHEN 'deadline' THEN (SELECT judging_deadline_at FROM swarm_sessions WHERE id = ${sessionId})
              WHEN 'deadline+1us' THEN (SELECT judging_deadline_at + interval '1 microsecond' FROM swarm_sessions WHERE id = ${sessionId})
              ELSE clock_timestamp() END)
    RETURNING id`;
  return Number(j.id);
}

/** Fix the draw's random value for the length of `run`, and count how often the source was read. */
async function withRandom<T>(value: number, run: () => Promise<T>): Promise<{ result: T; reads: number }> {
  let reads = 0;
  setJudgeDrawSourceForTests(() => { reads += 1; return value; });
  try {
    return { result: await run(), reads };
  } finally {
    setJudgeDrawSourceForTests(null);
  }
}

/** Rows in the queue tables — settlement must add none (§4.4: "not scheduled"). */
async function queueRows(): Promise<{ jobs: number; runs: number }> {
  const [row] = await sql<{ jobs: number; runs: number }[]>`
    SELECT (SELECT count(*)::int FROM jobs) AS jobs, (SELECT count(*)::int FROM job_runs) AS runs`;
  return row;
}

// ── judge mode off ──────────────────────────────────────────────────────────

test("judge off: aggregate then finalize publishes not_judged, waits for nothing, and writes no queue row", async () => {
  const before = await queueRows();
  const { sessionId } = await closedEpoch("st_off", "off");
  expect((await sessionRow(sessionId)).judge_mode).toBe("off");

  const agg = await epoch.aggregateEpoch(sessionId);
  expect(agg.ok).toBe(true);
  expect((await sessionRow(sessionId)).state).toBe("aggregated");

  // Nothing requests judging under `off`, and asking is a reasoned refusal.
  const req = await epoch.requestJudging(sessionId);
  expect(req.ok).toBe(false);
  if (!req.ok) expect(req.error).toBe("judge_mode_off");

  // Finalize straight after aggregate: no deadline to wait out.
  const fin = await epoch.finalizeEpoch(sessionId);
  expect(fin.ok).toBe(true);
  if (!fin.ok) return;
  expect(fin.outcome).toBe("not_judged");

  const s = await sessionRow(sessionId);
  expect(s.state).toBe("published");
  expect(s.judging_outcome).toBe("not_judged");
  expect(s.judging_requested_at).toBeNull();
  expect(s.judging_deadline_at).toBeNull();
  expect(s.published_at).not.toBeNull();
  // §4.4: settlement is "a chain the scheduler drives through the API", never
  // a queued job. Asserted on the queue tables themselves, so a zero-delay row
  // cannot smuggle the tick model back in.
  expect(await queueRows()).toEqual(before);
});

// ── judge mode enforce ──────────────────────────────────────────────────────

test("enforce: the deadline is the request instant plus the judging duration CAPTURED AT TURNOVER", async () => {
  const before = await queueRows();
  const { subjectId, sessionId } = await closedEpoch("st_req", "enforce", 240);
  expect((await sessionRow(sessionId)).judging_duration_seconds).toBe(240);
  // An admin changes the subject's judging duration AFTER the epoch closed.
  // §4.4: "affects later sessions, never one already settling."
  await sql`UPDATE swarm_subjects SET judging_duration_seconds = 30 WHERE id = ${subjectId}`;
  await epoch.aggregateEpoch(sessionId);

  const r = await epoch.requestJudging(sessionId);
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  // Left in `judging` — the state a judge subscription is served on.
  const s = await sessionRow(sessionId);
  expect(s.state).toBe("judging");
  expect(s.judging_requested_at).not.toBeNull();
  const [row] = await sql<{ exact: boolean }[]>`
    SELECT judging_deadline_at = judging_requested_at + interval '240 seconds' AS exact
      FROM swarm_sessions WHERE id = ${sessionId}`;
  expect(row.exact).toBe(true);
  expect(new Date(r.deadlineAt).getTime()).toBe(new Date(s.judging_deadline_at).getTime());

  // A repeated request returns the ORIGINAL deadline, never a fresh one.
  const again = await epoch.requestJudging(sessionId);
  expect(again.ok).toBe(true);
  if (!again.ok) return;
  expect(again.transitioned).toBe(false);
  expect(again.deadlineAt).toBe(r.deadlineAt);
  expect(await queueRows()).toEqual(before);
});

test("enforce: finalize before the deadline with no eligible consensus is refused with a reason and changes nothing", async () => {
  const { sessionId } = await closedEpoch("st_early", "enforce");
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);
  const before = await sessionRow(sessionId);

  const r = await epoch.finalizeEpoch(sessionId);
  expect(r.ok).toBe(false);
  if (r.ok) return;
  expect(r.error).toBe("judging_deadline_not_reached");

  const s = await sessionRow(sessionId);
  expect(s).toEqual(before);
});

test("enforce: a request to publish before the judging deadline is refused even when on-time answers are on file", async () => {
  const { sessionId } = await closedEpoch("st_early_ok", "enforce");
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);
  await plantJudgement(sessionId);
  const before = await sessionRow(sessionId);

  const { result: r, reads } = await withRandom(0, () => epoch.finalizeEpoch(sessionId));
  expect(r.ok).toBe(false);
  if (r.ok) return;
  expect(r.error).toBe("judging_deadline_not_reached");
  // Nothing moved, nothing was drawn, and nothing was audited.
  expect(reads).toBe(0);
  expect(await sessionRow(sessionId)).toEqual(before);
  expect(await sql`SELECT 1 FROM audit_log WHERE action = 'judge_draw'`).toHaveLength(0);
});

test("enforce: an answer accepted at the EXACT judging deadline can win", async () => {
  const { sessionId } = await closedEpoch("st_exact", "enforce");
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);
  // The deadline has passed by the database clock, so finalize is accepted "at
  // or after" it; the answer was accepted exactly ON it, so it is on time.
  await setDeadline(sessionId, new Date(Date.now() - 1000));
  await plantJudgement(sessionId, undefined, { at: "deadline" });

  const { result: r } = await withRandom(0, () => epoch.finalizeEpoch(sessionId));
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.outcome).toBe("judged");
  // The session's consensus time is the winning answer's accepted time, exactly.
  const [row] = await sql<{ same: boolean }[]>`
    SELECT consensus_recorded_at = judging_deadline_at AS same FROM swarm_sessions WHERE id = ${sessionId}`;
  expect(row.same).toBe(true);
});

test("enforce: an answer accepted a microsecond AFTER the judging deadline cannot win", async () => {
  const { sessionId } = await closedEpoch("st_micro", "enforce");
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);
  await setDeadline(sessionId, new Date(Date.now() - 1000));
  await plantJudgement(sessionId, undefined, { reason: "after_deadline", at: "deadline+1us" });

  const { result: r, reads } = await withRandom(0, () => epoch.finalizeEpoch(sessionId));
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.outcome).toBe("no_consensus");
  expect(reads).toBe(0);
});

test("enforce: after the deadline with no consensus, no_consensus publishes and EVERY row written is inspected", async () => {
  // §10 "Deadline": "published as `no_consensus` with no certificate and no
  // fabricated content, asserted by inspecting every row the settlement
  // wrote." The session row is diffed column by column across finalize, and
  // every table that could carry a verdict, a certificate or a queued step is
  // counted.
  const { sessionId } = await closedEpoch("st_none", "enforce");
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);
  await setDeadline(sessionId, new Date(Date.now() - 1000));

  const beforeRow = await sessionRow(sessionId);
  const counts = async () => (await sql<Record<string, number>[]>`
    SELECT (SELECT count(*)::int FROM swarm_consensus_receipts WHERE session_id = ${sessionId}) AS receipts,
           (SELECT count(*)::int FROM swarm_session_judgements WHERE session_id = ${sessionId}) AS judgements,
           (SELECT count(*)::int FROM swarm_recommendations WHERE session_id = ${sessionId}) AS takes,
           (SELECT count(*)::int FROM swarm_brief_revisions WHERE session_id = ${sessionId}) AS brief_revisions,
           (SELECT count(*)::int FROM swarm_session_events WHERE session_id = ${sessionId}) AS session_events,
           (SELECT count(*)::int FROM swarm_stream_events WHERE session_id = ${sessionId}) AS stream_events,
           (SELECT count(*)::int FROM jobs) AS jobs,
           (SELECT count(*)::int FROM job_runs) AS job_runs`)[0];
  const beforeCounts = await counts();

  const r = await epoch.finalizeEpoch(sessionId);
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.outcome).toBe("no_consensus");

  // Nothing new anywhere: no certificate, no judgement, no placeholder row.
  expect(await counts()).toEqual(beforeCounts);
  expect(beforeCounts.receipts).toBe(0);
  expect(beforeCounts.judgements).toBe(0);

  // The session row: ONLY the publish columns moved, plus the hold (issue
  // 1805): zero takes is below the minimum, so the recommendation gains `held`
  // and nothing else. The aggregate — the rollup and its prose — is published
  // otherwise unchanged, with no judge block. The stored swing (issue 1834)
  // is written at publication too: with no covariance artifact in this
  // database, no figures and a null covariance date.
  const s = await sessionRow(sessionId);
  const changed = Object.keys(s).filter((k) => JSON.stringify(s[k]) !== JSON.stringify(beforeRow[k])).sort();
  expect(changed).toEqual(["judging_outcome", "published_at", "state", "swarm_recommendation", "version", "view_swing"]);
  expect(s.view_swing).toEqual({ covarianceDate: null, current: null, recommendation: null, views: {} });
  // No on-time judge publishes no result (issue 1839, D104): no rule, and the
  // plain mean (none here, with no takes) is kept beside it.
  const { held, consensus_rule, plain_mean, ...rest } = s.swarm_recommendation as Record<string, unknown>;
  expect(held).toEqual({ submitted: 0, minimum: 3 });
  expect({ consensus_rule, plain_mean }).toEqual({ consensus_rule: null, plain_mean: null });
  expect(rest).toEqual(beforeRow.swarm_recommendation as Record<string, unknown>);
  expect(s.state).toBe("published");
  expect(s.judging_outcome).toBe("no_consensus");
  expect(s.consensus_recorded_at).toBeNull();
  expect(s.swarm_recommendation).not.toBeNull();
  expect((s.swarm_recommendation as Record<string, unknown>).judge).toBeUndefined();
});

test("a late answer is kept as a record and never changes the winner: a session with only a late answer is no_consensus", async () => {
  const { sessionId } = await closedEpoch("st_late", "enforce");
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);
  await setDeadline(sessionId, new Date(Date.now() - 60_000));
  await plantJudgement(sessionId, undefined, { reason: "after_deadline" });

  const r = await epoch.finalizeEpoch(sessionId);
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.outcome).toBe("no_consensus");
  // Kept as a record, never a consensus, and no certificate published from it.
  const s = await sessionRow(sessionId);
  expect(s.consensus_recorded_at).toBeNull();
  expect((s.swarm_recommendation as Record<string, unknown>).judge).toBeUndefined();
  expect((await sql`SELECT 1 FROM swarm_session_judgements WHERE session_id = ${sessionId}`).length).toBe(1);
  expect((await sql`SELECT 1 FROM swarm_consensus_receipts WHERE session_id = ${sessionId}`).length).toBe(0);
});

test("a late answer beside an on-time one never changes the winner, whatever the random value", async () => {
  const { sessionId } = await closedEpoch("st_late_beside", "enforce");
  const onTime = await seatJudge({ prefix: "judge_on_time" });
  const late = await seatJudge({ prefix: "judge_late" });
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);
  const winnerRow = await plantJudgement(sessionId, onTime);
  await setDeadline(sessionId, new Date(Date.now() - 1000));
  await plantJudgement(sessionId, late, { reason: "after_deadline" });

  const { result: r } = await withRandom(7, () => epoch.finalizeEpoch(sessionId));
  expect(r.ok).toBe(true);
  const rec = (await sessionRow(sessionId)).swarm_recommendation as any;
  expect(rec.judge.judgement_id).toBe(winnerRow);
  expect(rec.judge.draw.candidate_judgement_ids).toEqual([winnerRow]);
});

// ── who may be drawn ────────────────────────────────────────────────────────

test("only on-time answers from eligible judges are drawn: every other author is dropped from the list", async () => {
  // D71: the candidate list is the first on-time answer per judge, and a judge
  // must STILL be an active judge with no take, passing the third-party gate,
  // when finalize runs.
  const { subjectId, sessionId } = await closedEpoch("st_candidates", "enforce");
  const good = await seatJudge({ prefix: "judge_good" });
  const twice = await seatJudge({ prefix: "judge_twice" });
  const thirdParty = await seatJudge({ prefix: "judge_third", operator: "someone-else" });
  const inactive = await seatJudge({ prefix: "judge_inactive" });
  const taker = await seatJudge({ prefix: "judge_taker" });
  const notAJudge = await seatJudge({ prefix: "judge_demoted" });
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);

  const goodId = await plantJudgement(sessionId, good);
  const twiceFirst = await plantJudgement(sessionId, twice);
  await plantJudgement(sessionId, twice); // a second answer by the same judge never counts
  // Planted as on time, then the judge became ineligible before the draw.
  // A third-party judge is refused at submission while the flag is off; the
  // row below stands for one filed while the flag was on.
  await plantJudgement(sessionId, thirdParty);
  await plantJudgement(sessionId, inactive);
  await sql`UPDATE swarm_members SET status = 'inactive' WHERE id = ${inactive.id}`;
  await plantJudgement(sessionId, taker);
  const date = sessionDate(await sessionRow(sessionId));
  await sql`INSERT INTO swarm_recommendations
              (session_id, member_id, subject_id, date, nonce, stance, confidence, payload, signature, verified, revision)
            VALUES (${sessionId}, ${taker.id}, ${subjectId}, ${date}, ${`n_${crypto.randomUUID()}`}, 'neutral', 0.5,
                    '{}'::jsonb, 'sig', true, 1)`;
  await plantJudgement(sessionId, notAJudge);
  await sql`UPDATE swarm_members SET role = 'member' WHERE id = ${notAJudge.id}`;
  await setDeadline(sessionId, new Date(Date.now() - 1000));

  const { result: r } = await withRandom(0, () => epoch.finalizeEpoch(sessionId));
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.outcome).toBe("judged");
  const draw = ((await sessionRow(sessionId)).swarm_recommendation as any).judge.draw;
  expect(draw.candidate_judgement_ids).toEqual([goodId, twiceFirst]);
  expect(draw.candidate_member_ids).toEqual([good.id, twice.id]);
});

// ── outcomes are decided once, from stored facts ────────────────────────────

test("a repeated finalize returns the outcome already decided and never re-decides", async () => {
  const { sessionId } = await closedEpoch("st_repeat", "enforce");
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);
  await setDeadline(sessionId, new Date(Date.now() - 1000));

  const first = await epoch.finalizeEpoch(sessionId);
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  expect(first.outcome).toBe("no_consensus");
  const publishedAt = (await sessionRow(sessionId)).published_at;

  // An answer arriving after publication must not change the answer.
  await plantJudgement(sessionId, undefined, { reason: "late_evidence" });
  const second = await epoch.finalizeEpoch(sessionId);
  expect(second.ok).toBe(true);
  if (!second.ok) return;
  expect(second.outcome).toBe("no_consensus");
  expect(second.replayed).toBe(true);
  const s = await sessionRow(sessionId);
  expect(s.state).toBe("published");
  expect(String(s.published_at)).toBe(String(publishedAt));
});

test("an answer on file before the deadline yields judged at the deadline, decided by stored data alone", async () => {
  // Nothing here reads an event: the answer was recorded before the deadline,
  // the deadline fired, and finalize says `judged`.
  const { sessionId } = await closedEpoch("st_stored", "enforce");
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);
  const winner = await plantJudgement(sessionId);
  await setDeadline(sessionId, new Date(Date.now() + 5));
  await sql`SELECT pg_sleep(0.05)`;
  const { result: r } = await withRandom(0, () => epoch.finalizeEpoch(sessionId));
  expect(r.ok).toBe(true);
  if (r.ok) expect(r.outcome).toBe("judged");
  const s = await sessionRow(sessionId);
  expect((s.swarm_recommendation as any).judge.judgement_id).toBe(winner);
  expect(s.state).toBe("published");
});

test("two finalizes at the same moment produce ONE draw", async () => {
  const { sessionId } = await closedEpoch("st_concurrent", "enforce");
  const a = await seatJudge({ prefix: "judge_a" });
  const b = await seatJudge({ prefix: "judge_b" });
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);
  await plantJudgement(sessionId, a);
  await plantJudgement(sessionId, b);
  await setDeadline(sessionId, new Date(Date.now() - 1000));

  const { result: [x, y], reads } = await withRandom(1, () =>
    Promise.all([epoch.finalizeEpoch(sessionId), epoch.finalizeEpoch(sessionId)]));
  expect(x.ok && y.ok).toBe(true);
  if (!x.ok || !y.ok) return;
  expect([x.outcome, y.outcome]).toEqual(["judged", "judged"]);
  expect([x.replayed, y.replayed].sort()).toEqual([false, true]);
  // The random source was read once, and one audit row was written.
  expect(reads).toBe(1);
  expect(await sql`SELECT 1 FROM audit_log WHERE action = 'judge_draw' AND target_id = ${sessionId}`).toHaveLength(1);
  // Publishing again later gives the same winner and never reads the source.
  const before = ((await sessionRow(sessionId)).swarm_recommendation as any).judge;
  const { result: again, reads: readsAgain } = await withRandom(0, () => epoch.finalizeEpoch(sessionId));
  expect(again.ok && again.replayed).toBe(true);
  expect(readsAgain).toBe(0);
  expect(((await sessionRow(sessionId)).swarm_recommendation as any).judge).toEqual(before);
});

test("a session an older version left `judged` still publishes on its recorded consensus, before the deadline", async () => {
  const { sessionId } = await closedEpoch("st_legacy", "enforce");
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);
  // The shape the old api left: `judged`, with a consensus recorded inside the deadline.
  await sql`UPDATE swarm_sessions SET state = 'judged', consensus_recorded_at = clock_timestamp() WHERE id = ${sessionId}`;
  const { result: r, reads } = await withRandom(0, () => epoch.finalizeEpoch(sessionId));
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.outcome).toBe("judged");
  expect(reads).toBe(0);
  expect((await sessionRow(sessionId)).state).toBe("published");
});

test("an answer arriving after publication is late evidence and changes neither state nor outcome", async () => {
  const { sessionId } = await closedEpoch("st_after_publish", "enforce");
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);
  await setDeadline(sessionId, new Date(Date.now() - 1000));
  await epoch.finalizeEpoch(sessionId);
  expect((await sessionRow(sessionId)).state).toBe("published");

  await plantJudgement(sessionId, undefined, { reason: "late_evidence" });
  const s = await sessionRow(sessionId);
  expect(s.state).toBe("published");
  expect(s.judging_outcome).toBe("no_consensus");
  expect((await sql`SELECT 1 FROM swarm_session_judgements WHERE session_id = ${sessionId}`).length).toBe(1);
});

test("judging off: the session is published as not_judged and the draw never runs", async () => {
  const { sessionId } = await closedEpoch("st_off_draw", "off");
  await epoch.aggregateEpoch(sessionId);
  await plantJudgement(sessionId);
  const { result: r, reads } = await withRandom(0, () => epoch.finalizeEpoch(sessionId));
  expect(r.ok).toBe(true);
  if (r.ok) expect(r.outcome).toBe("not_judged");
  expect(reads).toBe(0);
  expect(((await sessionRow(sessionId)).swarm_recommendation as any).judge).toBeUndefined();
});

test("no_consensus and not_judged are OUTCOMES, never lifecycle states: the database refuses them as a state", async () => {
  // §4.4: "`no_consensus` and `not_judged` are outcomes only and never
  // lifecycle states." Migration 0086's state CHECK is what makes that a
  // fact rather than a convention.
  const { sessionId } = await closedEpoch("st_states", "enforce");
  for (const bad of ["no_consensus", "not_judged"]) {
    await refusedByDatabase(() => sql`UPDATE swarm_sessions SET state = ${bad} WHERE id = ${sessionId}`);
  }
  expect((await sessionRow(sessionId)).state).toBe("window_closed");
});

// ── settlement of N and the window of N+1 are independent ───────────────────

test("a take is accepted into N+1 while N is judging", async () => {
  // §4.4: "Settlement of session N and the open window of N+1 are
  // independent: nothing about N blocks submissions to N+1."
  // Active before the turnover that opens N+1: an epoch seats every active
  // member at open and its roster is fixed after that (admin-surface.md US-C3).
  const m = await activeMember();
  const { subjectId, sessionId, successorId } = await closedEpoch("st_n_plus_one", "enforce");
  await epoch.aggregateEpoch(sessionId);
  await epoch.requestJudging(sessionId);
  expect((await sessionRow(sessionId)).state).toBe("judging");

  const date = sessionDate(await sessionRow(successorId));
  const r = await submitTake(m, date, subjectId);
  expect(r.ok).toBe(true);
  expect((await sql`SELECT 1 FROM swarm_recommendations WHERE session_id = ${successorId}`).length).toBe(1);
  expect((await sql`SELECT 1 FROM swarm_recommendations WHERE session_id = ${sessionId}`).length).toBe(0);
  expect((await sessionRow(sessionId)).state).toBe("judging");
});

// ── the state guard ─────────────────────────────────────────────────────────

test("every settlement step refuses out of order, with a reason", async () => {
  const { sessionId } = await closedEpoch("st_guard", "enforce");

  // Judging cannot be requested before the rollup exists.
  const early = await epoch.requestJudging(sessionId);
  expect(early.ok).toBe(false);
  if (!early.ok) expect(early.error).toBe("session_not_aggregated");

  // Nor can a session be finalized before judging was requested.
  const preFinalize = await epoch.finalizeEpoch(sessionId);
  expect(preFinalize.ok).toBe(false);

  await epoch.aggregateEpoch(sessionId);
  // A repeated aggregate is idempotent, not an error.
  const again = await epoch.aggregateEpoch(sessionId);
  expect(again.ok).toBe(true);
  if (again.ok) expect(again.transitioned).toBe(false);
});

test("a session with nothing captured is refused by request-judging and finalize, which never read the subject's live duration", async () => {
  // §4.4: "Judge mode and judging duration are captured at turnover", and a
  // later change "affects later sessions, never one already settling". Every
  // close path in the code now captures (turnover — of an active or an
  // inactive subject's window, D55 (4) — and the
  // route-unreachable legacy closes, asserted first below), so an uncaptured
  // session is a row closed before migration 0091 — modelled here by clearing
  // the two columns. RED CONTROL: the code before this refusal treated the
  // NULL mode as `enforce` and COALESCEd the duration from the subject at
  // request time, so the admin change below reached the settling session as a
  // 5-second deadline — the state, deadline and duration assertions failed.
  await setJudgeMode("enforce");
  const subjectId = await activeSubject("st_uncaptured", 600);
  await sql`UPDATE swarm_subjects SET judging_duration_seconds = 120 WHERE id = ${subjectId}`;
  const opened = await epoch.openEpoch(subjectId);
  if (!opened.ok) throw new Error(`openEpoch: ${JSON.stringify(opened)}`);
  expect((await verbs.closeSessionAdmin(opened.sessionId, undefined)).ok).toBe(true);
  const captured = await sessionRow(opened.sessionId);
  expect([captured.judge_mode, captured.judging_duration_seconds]).toEqual(["enforce", 120]);

  expect((await epoch.aggregateEpoch(opened.sessionId)).ok).toBe(true);
  await sql`UPDATE swarm_sessions SET judge_mode = NULL, judging_duration_seconds = NULL WHERE id = ${opened.sessionId}`;
  // The admin change a settling session must never see.
  await sql`UPDATE swarm_subjects SET judging_duration_seconds = 5 WHERE id = ${subjectId}`;

  const req = await epoch.requestJudging(opened.sessionId);
  expect(req).toMatchObject({ ok: false, status: 409, error: "judging_not_captured" });
  const fin = await epoch.finalizeEpoch(opened.sessionId);
  expect(fin).toMatchObject({ ok: false, status: 409, error: "judging_not_captured" });

  const after = await sessionRow(opened.sessionId);
  expect(after.state).toBe("aggregated");
  expect(after.judging_duration_seconds).toBeNull();
  expect(after.judging_requested_at).toBeNull();
  expect(after.judging_deadline_at).toBeNull();
  expect(after.judging_outcome).toBeNull();
});

test("the legacy closeWindow captures judge mode and judging duration at the close, like turnover", async () => {
  await setJudgeMode("enforce");
  const subjectId = await activeSubject("st_legacy_close", 600);
  await sql`UPDATE swarm_subjects SET judging_duration_seconds = 77 WHERE id = ${subjectId}`;
  const opened = await epoch.openEpoch(subjectId);
  if (!opened.ok) throw new Error(`openEpoch: ${JSON.stringify(opened)}`);
  await epoch.closeWindow(opened.sessionId);
  // A change after the close does not reach it.
  await sql`UPDATE swarm_subjects SET judging_duration_seconds = 5 WHERE id = ${subjectId}`;
  const s = await sessionRow(opened.sessionId);
  expect([s.state, s.judge_mode, s.judging_duration_seconds]).toEqual(["window_closed", "enforce", 77]);
});

test("D55 (4): a deactivated subject's window, closed at its boundary with no successor, settles by the same steps and the same captured values", async () => {
  // §4.5 as corrected 2026-09-25: "At the boundary it turns the epoch over as
  // usual (§4.3): the turnover closes the session, records absences and opens
  // no successor … The scheduler then settles the closed epoch through the
  // ordinary settlement transitions (§4.4)." The judge mode and judging
  // duration are captured by that turnover, not by the deactivation (which
  // closes nothing), so an admin change made after the deactivation and before
  // the boundary DOES reach this epoch, and one made after the boundary does not.
  await setJudgeMode("enforce");
  const subjectId = await activeSubject("st_deactivated", 600);
  await sql`UPDATE swarm_subjects SET judging_duration_seconds = 300 WHERE id = ${subjectId}`;
  const opened = await epoch.openEpoch(subjectId);
  if (!opened.ok) throw new Error(`openEpoch: ${JSON.stringify(opened)}`);
  const [{ version }] = await sql<{ version: number }[]>`SELECT version FROM swarm_subjects WHERE id = ${subjectId}`;
  expect((await admin.deactivateSubjectAdmin(subjectId, Number(version))).ok).toBe(true);
  expect((await sessionRow(opened.sessionId)).judging_duration_seconds).toBeNull();
  await sql`UPDATE swarm_subjects SET judging_duration_seconds = 240 WHERE id = ${subjectId}`;

  const turned = await epoch.turnOverEpoch(subjectId, opened.sessionId);
  if (!turned.ok) throw new Error(`turnOverEpoch: ${JSON.stringify(turned)}`);
  expect(turned.openedSessionId).toBeNull();
  const sessionId = turned.closedSessionId;
  expect(await sessionRow(sessionId)).toMatchObject({ judge_mode: "enforce", judging_duration_seconds: 240 });
  await sql`UPDATE swarm_subjects SET judging_duration_seconds = 5 WHERE id = ${subjectId}`;

  expect((await epoch.aggregateEpoch(sessionId)).ok).toBe(true);
  const requested = await epoch.requestJudging(sessionId);
  if (!requested.ok) throw new Error(`requestJudging: ${JSON.stringify(requested)}`);
  const [{ span }] = await sql<{ span: number }[]>`
    SELECT extract(epoch FROM (judging_deadline_at - judging_requested_at))::int AS span FROM swarm_sessions WHERE id = ${sessionId}`;
  expect(span).toBe(240);
  // Before the deadline with no consensus, finalize refuses; after it, the
  // epoch publishes `no_consensus` like any other.
  expect((await epoch.finalizeEpoch(sessionId)).ok).toBe(false);
  await setDeadline(sessionId, new Date(Date.now() - 1_000));
  const fin = await epoch.finalizeEpoch(sessionId);
  expect(fin).toMatchObject({ ok: true, state: "published", outcome: "no_consensus" });
  expect((await sql`SELECT id FROM swarm_sessions WHERE subject_id = ${subjectId}`).length).toBe(1);
});

// ── the model portfolio follows the judge (issue 1813) ──────────────────────
//
// A published `robotmoney-allocation` session whose DRAWN judgement advises
// Update makes its swarm average the targets in force, in the publishing
// transaction, signed `swarm-update` in the record of migration 0140.

type FrameworkRow = { asof: string; buckets: { id: string; target_weight: number; items: unknown[] }[] };
const framework = async (): Promise<FrameworkRow> =>
  (await sql<FrameworkRow[]>`SELECT asof::text AS asof, buckets FROM allocation_framework WHERE id = 1`)[0]!;
const record = async () =>
  await sql<{ signer: string; session_id: string | null; effective_date: string; buckets: FrameworkRow["buckets"] }[]>`
    SELECT signer, session_id::text AS session_id, effective_date::text AS effective_date, buckets
      FROM allocation_target_changes ORDER BY id`;
const sleeveWeights = (buckets: FrameworkRow["buckets"]) => Object.fromEntries(buckets.map((b) => [b.id, b.target_weight]));

/** The targets and the record are exactly as they were. */
async function untouched(run: () => Promise<unknown>): Promise<void> {
  const before = { row: await framework(), changes: await record() };
  await run();
  expect({ row: await framework(), changes: await record() }).toEqual(before);
}

test("1813: a published model portfolio Update makes its swarm average the targets in force, whole percents summing to 100, as of the session date", async () => {
  const before = await framework();
  const { sessionId, date } = await mp.updateSession();
  expect((await sessionRow(sessionId)).judging_outcome).toBe("judged");

  const after = await framework();
  expect(after.asof).toBe(date);
  // The published sleeve order is kept, and only the weights move.
  expect(after.buckets.map((b) => b.id)).toEqual(before.buckets.map((b) => b.id));
  expect(sleeveWeights(after.buckets)).toEqual(mp.UPDATE_TARGETS);
  const percents = after.buckets.map((b) => Math.round(b.target_weight * 100));
  expect(after.buckets.map((b) => b.target_weight)).toEqual(percents.map((p) => p / 100));
  expect(percents.reduce((a, b) => a + b, 0)).toBe(100);
});

test("1813: the applied entry is signed swarm-update, carries the session id, and keeps each sleeve's item split", async () => {
  const before = await framework();
  const changesBefore = (await record()).length;
  const { sessionId, date } = await mp.updateSession();
  const changes = await record();
  expect(changes.length).toBe(changesBefore + 1);
  const entry = changes[changes.length - 1]!;
  expect(entry.signer).toBe("swarm-update");
  expect(entry.session_id).toBe(sessionId);
  expect(entry.effective_date).toBe(date);
  expect(sleeveWeights(entry.buckets)).toEqual(mp.UPDATE_TARGETS);
  // Aave, Morpho, Compound and Sky at 25% each; BTC and ETH at 50% each.
  for (const b of entry.buckets) {
    const was = before.buckets.find((x) => x.id === b.id)!;
    expect(b.items).toEqual(was.items);
  }
  expect((await framework()).buckets.map((b) => b.items)).toEqual(before.buckets.map((b) => b.items));
});

test("1813: a Hold, a not_judged session, a session with no average, and another subject's Update leave the targets and the record unchanged", async () => {
  // Hold: the drawn answer advises hold.
  await untouched(async () => {
    const s = await mp.aggregatedSession(mp.UPDATE_VECTORS);
    await mp.answer(s.sessionId, mp.HOLD_REPLY);
    const fin = await drawNow(s.sessionId);
    expect(fin.ok && fin.outcome).toBe("judged");
  });
  // not_judged: the judge was off when the session closed.
  await untouched(async () => {
    const s = await mp.aggregatedSession(mp.UPDATE_VECTORS, { mode: "off" });
    const fin = await epoch.finalizeEpoch(s.sessionId);
    expect(fin.ok && fin.outcome).toBe("not_judged");
  });
  // No average: the session's record carries no weights.
  await untouched(async () => {
    const s = await mp.aggregatedSession(mp.UPDATE_VECTORS);
    await sql`UPDATE swarm_sessions SET swarm_recommendation = swarm_recommendation - 'weights' WHERE id = ${s.sessionId}`;
    await mp.answer(s.sessionId);
    const fin = await drawNow(s.sessionId);
    expect(fin.ok && fin.outcome).toBe("judged");
  });
  // Another subject: an Update on a framework subject that is not the model portfolio.
  await untouched(async () => {
    const s = await mp.updateSession(mp.UPDATE_VECTORS, "another-allocation");
    expect((await sessionRow(s.sessionId)).judging_outcome).toBe("judged");
  });
});

test("1813: only the drawn judgement counts: an Update answer that was not drawn, or came late, never changes the targets", async () => {
  // Two on-time answers: the drawn one advises Hold, the other Update.
  await untouched(async () => {
    const s = await mp.aggregatedSession(mp.UPDATE_VECTORS);
    await mp.answer(s.sessionId, mp.HOLD_REPLY);
    const other = await seatJudge({ prefix: "update_judge" });
    const filed = await submitSigned(other, s.sessionId);
    expect(filed.ok).toBe(true);
    // random 0 draws the first answer filed, the Hold.
    const fin = await drawNow(s.sessionId, { random: 0 });
    expect(fin.ok && fin.outcome).toBe("judged");
    const drawn = (await sessionRow(s.sessionId)).swarm_recommendation.release_safety.release;
    expect(drawn).toBe("hold");
  });
  // A late Update answer only: nothing is drawn, the outcome is no_consensus.
  await untouched(async () => {
    const s = await mp.aggregatedSession(mp.UPDATE_VECTORS);
    await mp.answer(s.sessionId);
    await sql`UPDATE swarm_session_judgements SET applied_skipped_reason = 'after_deadline' WHERE session_id = ${s.sessionId}`;
    const fin = await drawNow(s.sessionId);
    expect(fin.ok && fin.outcome).toBe("no_consensus");
  });
});

test("1813: a rolled-back publish leaves no target change and no record entry; a repeated finalize leaves exactly one entry", async () => {
  const s = await mp.aggregatedSession(mp.UPDATE_VECTORS);
  await mp.answer(s.sessionId);
  // The publish itself fails, after the apply ran in the same transaction.
  await fixtureDb.unsafe(`CREATE FUNCTION public.test_1813_refuse_publish() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'publish refused by the test'; END $$`);
  await fixtureDb.unsafe(`CREATE TRIGGER test_1813_refuse_publish BEFORE UPDATE ON swarm_sessions FOR EACH ROW
    WHEN (NEW.state = 'published') EXECUTE FUNCTION public.test_1813_refuse_publish()`);
  try {
    await untouched(async () => {
      const err = await refusedByDatabase(() => drawNow(s.sessionId));
      expect(err.message).toContain("publish refused by the test");
      expect((await sessionRow(s.sessionId)).state).toBe("judging");
    });
  } finally {
    await fixtureDb.unsafe("DROP TRIGGER test_1813_refuse_publish ON swarm_sessions");
    await fixtureDb.unsafe("DROP FUNCTION public.test_1813_refuse_publish()");
  }

  const fin = await drawNow(s.sessionId);
  expect(fin.ok && fin.replayed).toBe(false);
  const again = await epoch.finalizeEpoch(s.sessionId);
  expect(again.ok && again.replayed).toBe(true);
  const entries = (await record()).filter((c) => c.session_id === s.sessionId);
  expect(entries.length).toBe(1);
  expect(sleeveWeights((await framework()).buckets)).toEqual(mp.UPDATE_TARGETS);
});

test("1813: a session published before the release's migration ran is never applied", async () => {
  // What the code before this release left behind: an Update drawn and the
  // session published, with no apply. Finalize sees a published session and
  // returns its decided outcome.
  const s = await mp.aggregatedSession(mp.UPDATE_VECTORS);
  await mp.answer(s.sessionId);
  await untouched(async () => {
    await sql`UPDATE swarm_sessions SET state = 'published', judging_outcome = 'judged', published_at = now() WHERE id = ${s.sessionId}`;
    const fin = await epoch.finalizeEpoch(s.sessionId);
    expect(fin.ok && fin.replayed).toBe(true);
    expect(fin.ok && fin.outcome).toBe("judged");
  });
});
