// Per-seat activity for the admin swarm pages (issue 1913, house swarm seats
// spec §15): the model a seat last ran, the tokens of its last session, how its
// last session ended and how often it was absent. A member seat is read from
// its takes and its agent-health events; a judge seat from its judgements and
// the judging sessions it left unanswered. Read on the admin members list only.
import { sql, type DbHandle } from "../db/client.ts";
import { on, registerQuery } from "../db/registry.ts";
import { refusalsForMember } from "./judge-refusals.ts";
import type { AdminSeatActivity } from "@robotmoney/contract";

const ADMIN_CALLERS = ["src/api/routes/swarm-admin"];

const TAKE_ACTIVITY_STATEMENT = `SELECT m.id AS member_id,
       (SELECT r.usage->>'model' FROM swarm_recommendations r
         WHERE r.member_id = m.id AND r.usage ? 'model' ORDER BY r.received_at DESC LIMIT 1) AS model,
       lt.session_id AS take_session_id, lt.at AS take_at,
       (SELECT sum((r.usage->>'totalTokens')::bigint) FROM swarm_recommendations r
         WHERE r.member_id = m.id AND r.session_id = lt.session_id) AS tokens,
       la.session_id AS absent_session_id, la.at AS absent_at,
       lr.session_id AS refused_session_id, lr.at AS refused_at,
       (SELECT count(*)::int FROM swarm_agent_health_events e
         WHERE e.member_id = m.id AND e.event_type = 'absent') AS absences
  FROM swarm_members m
  LEFT JOIN LATERAL (SELECT r.session_id, r.received_at AS at FROM swarm_recommendations r
                      WHERE r.member_id = m.id ORDER BY r.received_at DESC LIMIT 1) lt ON true
  LEFT JOIN LATERAL (SELECT e.session_id, e.created_at AS at FROM swarm_agent_health_events e
                      WHERE e.member_id = m.id AND e.event_type = 'absent' ORDER BY e.created_at DESC LIMIT 1) la ON true
  LEFT JOIN LATERAL (SELECT e.session_id, e.created_at AS at FROM swarm_agent_health_events e
                      WHERE e.member_id = m.id AND e.event_type = 'rejected_take' ORDER BY e.created_at DESC LIMIT 1) lr ON true
 WHERE m.role = 'member'`;
const TAKE_PROBE = { statement: TAKE_ACTIVITY_STATEMENT, params: [] } as const;
const TAKE_PURPOSE = "Read each member seat's last model, last-session tokens, last outcome and absences for the admin list.";
const takeActivityMembers = registerQuery({
  role: "rm_app", object: "swarm_members", privileges: ["SELECT"],
  site: "src/swarm/seat-activity:takes.members", purpose: TAKE_PURPOSE, callers: ADMIN_CALLERS, probe: TAKE_PROBE,
});
const takeActivityTakes = registerQuery({
  role: "rm_app", object: "swarm_recommendations", privileges: ["SELECT"],
  site: "src/swarm/seat-activity:takes.takes", purpose: TAKE_PURPOSE, callers: ADMIN_CALLERS, probe: TAKE_PROBE,
});
const takeActivityEvents = registerQuery({
  role: "rm_app", object: "swarm_agent_health_events", privileges: ["SELECT"],
  site: "src/swarm/seat-activity:takes.events", purpose: TAKE_PURPOSE, callers: ADMIN_CALLERS, probe: TAKE_PROBE,
});

// A judge is absent from a session it was owed: judging ran (not `off`), the
// deadline passed after it was seated, there were takes to judge, and it filed
// no judgement at all.
const MISSED_JUDGING = `FROM swarm_sessions s
   WHERE s.judging_deadline_at IS NOT NULL AND s.judging_deadline_at < now()
     AND s.judge_mode IS DISTINCT FROM 'off'
     AND (m.activated_at IS NULL OR s.judging_deadline_at > m.activated_at)
     AND EXISTS (SELECT 1 FROM swarm_recommendations r WHERE r.session_id = s.id)
     AND NOT EXISTS (SELECT 1 FROM swarm_session_judgements j WHERE j.session_id = s.id AND j.judged_by_member_id = m.id)`;
const JUDGE_ACTIVITY_STATEMENT = `SELECT m.id AS member_id,
       lj.model, lj.tokens, lj.session_id AS judgement_session_id, lj.at AS judgement_at, lj.applied_skipped_reason,
       lm.id AS absent_session_id, lm.at AS absent_at,
       (SELECT count(*)::int ${MISSED_JUDGING}) AS absences
  FROM swarm_members m
  LEFT JOIN LATERAL (SELECT j.model, j.usage_total_tokens AS tokens, j.session_id, j.created_at AS at, j.applied_skipped_reason
                       FROM swarm_session_judgements j WHERE j.judged_by_member_id = m.id ORDER BY j.id DESC LIMIT 1) lj ON true
  LEFT JOIN LATERAL (SELECT s.id, s.judging_deadline_at AS at ${MISSED_JUDGING}
                      ORDER BY s.judging_deadline_at DESC LIMIT 1) lm ON true
 WHERE m.role = 'judge'`;
const JUDGE_PROBE = { statement: JUDGE_ACTIVITY_STATEMENT, params: [] } as const;
const JUDGE_PURPOSE = "Read each judge seat's last model, last-session tokens, last outcome and missed judging sessions for the admin list.";
const judgeActivityMembers = registerQuery({
  role: "rm_app", object: "swarm_members", privileges: ["SELECT"],
  site: "src/swarm/seat-activity:judgements.members", purpose: JUDGE_PURPOSE, callers: ADMIN_CALLERS, probe: JUDGE_PROBE,
});
const judgeActivityJudgements = registerQuery({
  role: "rm_app", object: "swarm_session_judgements", privileges: ["SELECT"],
  site: "src/swarm/seat-activity:judgements.judgements", purpose: JUDGE_PURPOSE, callers: ADMIN_CALLERS, probe: JUDGE_PROBE,
});
const judgeActivitySessions = registerQuery({
  role: "rm_app", object: "swarm_sessions", privileges: ["SELECT"],
  site: "src/swarm/seat-activity:judgements.sessions", purpose: JUDGE_PURPOSE, callers: ADMIN_CALLERS, probe: JUDGE_PROBE,
});
const judgeActivityTakes = registerQuery({
  role: "rm_app", object: "swarm_recommendations", privileges: ["SELECT"],
  site: "src/swarm/seat-activity:judgements.takes", purpose: JUDGE_PURPOSE, callers: ADMIN_CALLERS, probe: JUDGE_PROBE,
});

type Stamp = { kind: AdminSeatActivity["lastOutcome"]; sessionId: string | null; at: Date };
const outcomeAt = (kind: Stamp["kind"], sessionId: string | null, at: Date | string | null): Stamp | null =>
  at == null ? null : { kind, sessionId, at: new Date(at) };
/** The newest of the candidate outcomes; ties go to the earlier candidate (a filed record beats an event at the same instant). */
function newest(...candidates: (Stamp | null)[]): Stamp | null {
  let best: Stamp | null = null;
  for (const c of candidates) if (c && (!best || c.at.getTime() > best.at.getTime())) best = c;
  return best;
}
const tokensOf = (v: unknown): number | null => (v == null ? null : Number(v));
/** A fixed statement as a template with no values: the registered runner issues it verbatim. */
const fixed = (statement: string) => Object.assign([statement], { raw: [statement] }) as unknown as TemplateStringsArray;

/**
 * Every member and judge seat's activity, by member id. A member seat with no
 * take, absence or refusal, or a judge with no judgement or miss, reports
 * nulls and zero absences.
 */
export async function seatActivityByMember(db: DbHandle = sql): Promise<Map<string, AdminSeatActivity>> {
  const out = new Map<string, AdminSeatActivity>();
  const takes = await on(db, takeActivityMembers, takeActivityTakes, takeActivityEvents)<Record<string, any>>(fixed(TAKE_ACTIVITY_STATEMENT));
  for (const r of takes) {
    const last = newest(outcomeAt("filed", r.take_session_id, r.take_at), outcomeAt("refused", r.refused_session_id, r.refused_at), outcomeAt("absent", r.absent_session_id, r.absent_at));
    out.set(r.member_id, {
      kind: "takes",
      model: r.model ?? null,
      lastSessionId: last?.sessionId ?? null,
      lastSessionTokens: last?.kind === "filed" ? tokensOf(r.tokens) : null,
      lastOutcome: last?.kind ?? null,
      lastAt: last ? last.at.toISOString() : null,
      absences: Number(r.absences ?? 0),
    });
  }
  const judges = await on(db, judgeActivityMembers, judgeActivityJudgements, judgeActivitySessions, judgeActivityTakes)<Record<string, any>>(fixed(JUDGE_ACTIVITY_STATEMENT));
  for (const r of judges) {
    const late = r.applied_skipped_reason === "after_deadline" || r.applied_skipped_reason === "late_evidence";
    const reported = refusalsForMember(r.member_id, 1)[0];
    const last = newest(
      outcomeAt(late ? "late" : "filed", r.judgement_session_id, r.judgement_at),
      reported ? outcomeAt("refused", reported.sessionId, reported.at) : null,
      outcomeAt("absent", r.absent_session_id, r.absent_at),
    );
    out.set(r.member_id, {
      kind: "judgements",
      model: r.model ?? null,
      lastSessionId: last?.sessionId ?? null,
      lastSessionTokens: last && (last.kind === "filed" || last.kind === "late") ? tokensOf(r.tokens) : null,
      lastOutcome: last?.kind ?? null,
      lastAt: last ? last.at.toISOString() : null,
      absences: Number(r.absences ?? 0),
    });
  }
  return out;
}
