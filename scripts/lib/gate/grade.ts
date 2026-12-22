// The pure decisions both gates share (twin:gate, prod:gate). No IO.
//
// The model-outcome rule lives here and in log-classifications.json, and both
// halves say the same thing:
//   - a model timing out, or returning a take the server rejects, is a model
//     outcome (owner, 2026-09-25): the member is absent from that session, the
//     gate reports it and does not fail on it;
//   - a dead judge, or a session that published without a model judgement and a
//     receipt, is a platform failure and always fails.

import { describeLastStop, type ContainerState } from "./io.ts";
import type { ConveningSubject } from "./subjects.ts";

export type CheckStatus = "PASS" | "FAIL" | "WARN";
export interface CheckRecord { id: string; title: string; status: CheckStatus; detail: string[] }

/** A session as the database records it. */
export interface SessionRow {
  id: string;
  subject: string;
  state: string;
  /** `swarm_sessions.judging_outcome`: judged | no_consensus | not_judged, null until published. */
  outcome: string | null;
  /** Minutes since the session convened. */
  ageMin: number;
  /**
   * Minutes past the session's own deadline: its judging deadline once judging
   * was requested, else its window close. Negative while the deadline is ahead;
   * null when the session stores neither (a hand-opened session).
   */
  overdueMin?: number | null;
  /** Epoch ms the session published at, or null. */
  publishedAtMs: number | null;
  /** Distinct members with a signed take (swarm_recommendations). */
  takes: number;
  /** An applied model/enforce judgement exists. */
  judged: boolean;
  /** A consensus receipt exists. */
  receipt: boolean;
  /** The newest `consensus_receipt_refused` audit for a receiptless session: "<reason>: <first detail>" (issue 1885). */
  receiptRefusal?: string | null;
  /** Finalize held the session below its minimum (issue 1805): no swarm average, no receipt owed. */
  held?: boolean;
}

/** Grace past a session's own deadline before it counts as stuck: aggregation and judging settle within minutes of it. */
export const DEFAULT_STUCK_AFTER_MIN = 120;

export interface SessionGradeOptions {
  minSessions: number;
  /** N good sessions in total, whatever their subjects, instead of minSessions per subject. */
  totalSessions?: number;
  minAttendance: number;
  /** Minutes a session may stay open past its own deadline (see SessionRow.overdueMin). */
  stuckAfterMin: number;
  /** Grade that each active subject still convenes. Omit to skip (twin:gate). */
  liveness?: {
    /** Replaces each subject's derived limit (its epoch, plus its judging duration, plus stuckAfterMin). */
    limitHours?: number;
    /** Baseline: the stack's earliest container start; idle time runs from the later of this and the last publish. */
    sinceMs?: number;
  };
  nowMs: number;
}

/** PURE. The earliest container start of the stack under grade, in ms; undefined when none is readable. */
export function stackStartMs(containers: readonly { startedAt: string }[]): number | undefined {
  const t = containers.map((c) => Date.parse(c.startedAt)).filter((n) => Number.isFinite(n) && n > 0);
  return t.length ? Math.min(...t) : undefined;
}

export interface SessionVerdict {
  failures: string[];
  warnings: string[];
  goodBySubject: Map<string, number>;
}

/**
 * PURE. Grade the sessions of the window.
 *
 *  - published `no_consensus` is an acceptable outcome (owner, 2026-10-06; runbook
 *    R7.6): it is a WARNING, it needs no judgement or receipt, and it is never
 *    counted as a good session, so a judge that never forms a consensus still
 *    fails the per-subject minimum and the participants check;
 *  - published with any other outcome than `judged` (judge off, `not_judged`, none)
 *    FAILS, as does `judged` without an applied model judgement or a consensus
 *    receipt: an unjudged publish is a platform failure;
 *  - a session still open more than `stuckAfterMin` past its own deadline (its
 *    window close, or its judging deadline once judging was requested) FAILS.
 *    A session that stores neither is measured from when it convened. The
 *    deadline, not the age: a 24 h epoch (migration 0117) collects for 24 h,
 *    and a fixed age limit set for 6 h epochs failed every healthy session
 *    (stage practice run 2026-10-14);
 *  - a session under the attendance bar is a WARNING, not a failure: a take that
 *    timed out or was rejected is a model outcome;
 *  - `subjects` are the ACTIVE subjects, and none at all FAILS. An inactive
 *    subject's session is graded by every rule above but it has no minimum;
 *  - an active subject needs `minSessions` good (judged, receipted, attended)
 *    sessions, or the window `totalSessions` good sessions across all subjects;
 *  - with `liveness`, an active subject is live while it has an open session at
 *    most `stuckAfterMin` past its stored deadline (a first epoch can run longer
 *    than one epoch). Without one it FAILS once it has been idle for longer than
 *    its own epoch, judging duration and `stuckAfterMin` together, or
 *    `limitHours` when given. Idle time runs from the later of its last publish
 *    and `sinceMs` (a restored dump's last session ages with the dump).
 */
export function evaluateSessions(
  rows: readonly SessionRow[],
  subjects: readonly ConveningSubject[],
  activeAnalysts: number,
  opts: SessionGradeOptions,
): SessionVerdict {
  const failures: string[] = [];
  const warnings: string[] = [];
  const need = Math.max(1, Math.ceil(activeAnalysts * opts.minAttendance));
  const goodBySubject = new Map(subjects.map((s) => [s.id, 0]));
  for (const r of rows) {
    if (r.state === "published") {
      if (r.outcome === "no_consensus") {
        warnings.push(`session ${r.id} (${r.subject}) published no_consensus: an acceptable outcome, not counted as a good session`);
      } else if (r.held) {
        warnings.push(`session ${r.id} (${r.subject}) was held below its minimum takes: an acceptable outcome with no receipt owed, not counted as a good session`);
      } else {
        if (r.outcome !== "judged") failures.push(`session ${r.id} (${r.subject}) published unjudged (judging outcome '${r.outcome ?? "none"}')`);
        if (!r.judged) failures.push(`session ${r.id} (${r.subject}) published without a judged model/enforce answer (applied or drawn)`);
        if (!r.receipt) {
          const refused = r.receiptRefusal ? ` (refused: ${r.receiptRefusal})` : "";
          failures.push(`session ${r.id} (${r.subject}) published without a consensus receipt${refused}`);
        }
      }
      if (r.takes < need) warnings.push(`session ${r.id} (${r.subject}) published with ${r.takes} take(s), under ${need} of ${activeAnalysts} active`);
      if (r.outcome === "judged" && r.judged && r.receipt && r.takes >= need) goodBySubject.set(r.subject, (goodBySubject.get(r.subject) ?? 0) + 1);
    } else if (r.state !== "cancelled") {
      const pastDeadline = r.overdueMin != null;
      const late = pastDeadline ? (r.overdueMin as number) : r.ageMin;
      if (late > opts.stuckAfterMin) {
        failures.push(pastDeadline
          ? `session ${r.id} (${r.subject}) stuck in '${r.state}' ${Math.round(late)} min past its deadline`
          : `session ${r.id} (${r.subject}) stuck in '${r.state}' for ${Math.round(late)} min (no deadline stored)`);
      }
    }
  }
  if (subjects.length === 0) failures.push("no active subject in swarm_subjects: no session can convene");
  if (opts.totalSessions !== undefined) {
    const n = [...goodBySubject.values()].reduce((a, b) => a + b, 0);
    if (n < opts.totalSessions) failures.push(`${n} published, judged, attended session(s) in the window; need ${opts.totalSessions}`);
  } else {
    for (const { id } of subjects) {
      const n = goodBySubject.get(id) ?? 0;
      if (n < opts.minSessions) failures.push(`subject ${id}: ${n} published, judged, attended session(s) in the window; need ${opts.minSessions}`);
    }
  }
  if (opts.liveness) {
    for (const s of subjects) {
      const onSchedule = rows.some((r) => r.subject === s.id && r.state !== "published" && r.state !== "cancelled"
        && r.overdueMin != null && r.overdueMin <= opts.stuckAfterMin);
      if (onSchedule) continue;
      const limitH = opts.liveness.limitHours ?? (s.epochSeconds + s.judgingSeconds) / 3600 + opts.stuckAfterMin / 60;
      const from = Math.max(s.lastPublishedAtMs ?? 0, opts.liveness.sinceMs ?? 0);
      const idleH = from ? (opts.nowMs - from) / 3_600_000 : Infinity;
      if (idleH > limitH) {
        const idle = Number.isFinite(idleH) ? `idle for ${idleH.toFixed(1)} h` : "has never published";
        failures.push(`subject ${s.id}: ${idle} (limit ${Number(limitH.toFixed(2))} h) with no open session on schedule: its sessions have stopped`);
      }
    }
  }
  return { failures, warnings, goodBySubject };
}

/**
 * PURE. The standing participants: at least one judge and one agent must be a
 * running, unrestarted container. A crash-looping judge restarts under
 * `restart: unless-stopped`, so a restart count is how a dead judge shows here.
 */
export function evaluateParticipants(containers: readonly ContainerState[], strictRestarts = true): { failures: string[]; detail: string[] } {
  const failures: string[] = [];
  const kinds = ["judge", "agent"] as const;
  const detail: string[] = [];
  for (const kind of kinds) {
    const of = containers.filter((c) => c.participantKind === kind);
    detail.push(`${of.length} ${kind} participant container(s)`);
    if (of.length === 0) failures.push(`no ${kind} participant container in the project: ${kind === "judge" ? "no session can be judged" : "no session can gather a take"}`);
    for (const c of of) {
      if (!c.running) failures.push(`${c.name}: ${kind} participant not running`);
      else if (strictRestarts && c.restarts > 0) failures.push(`${c.name}: ${kind} participant restarted ${c.restarts} time(s)`);
    }
  }
  return { failures, detail };
}

/**
 * PURE. The judge config row. On main the judge is a participant, and a session
 * is judged only while the config is `enforce`; `off` publishes every session
 * `not_judged`, which is not what production does.
 */
export function evaluateJudgeConfig(row: { mode: string } | undefined): { status: CheckStatus; detail: string[] } {
  if (!row) return { status: "FAIL", detail: ["swarm_judge_config has no row"] };
  if (row.mode !== "enforce") return { status: "FAIL", detail: [`mode=${row.mode}: every session publishes unjudged; production runs enforce`] };
  return { status: "PASS", detail: ["mode=enforce"] };
}

/**
 * PURE. Where a website-server's log window starts in a post-release grade without `--since`. The window
 * starts at the api container's start, but the api listens about a second later; a proxy request asked
 * in between is refused (nginx: `connect() failed (111: Connection refused) while connecting to
 * upstream`) and answered from the maintenance fallback. That refusal is the rolling boot's own api
 * swap (release-runbooks.md section 4.7), not the release's state, so a website-server's window starts
 * when the api logged `api listening`. Every other source keeps the api's start (stage run
 * 20261115T034457Z, Q28).
 */
export function logWindowStart(source: string, since: string, apiListeningAt: string | null): string {
  if (apiListeningAt === null || !/-website-server-\d+(-first-rollout)?$/.test(source)) return since;
  return Date.parse(apiListeningAt) > Date.parse(since) ? apiListeningAt : since;
}

/** Every service container of a project: running, healthy where it has a check, and (strict) never restarted. */
export function evaluateContainers(containers: readonly ContainerState[], project: string, strictRestarts: boolean): { failures: string[]; warnings: string[]; services: ContainerState[] } {
  const services = containers.filter((c) => !c.oneShot);
  const failures = services.length ? [] : [`no service containers found for project ${project}`];
  const warnings: string[] = [];
  for (const c of services) {
    if (!c.running) failures.push(`${c.name}: not running`);
    if (c.health !== "none" && c.health !== "healthy") failures.push(`${c.name}: health '${c.health}'`);
    if (c.restarts > 0) (strictRestarts ? failures : warnings).push(`${c.name}: restarted ${c.restarts} time(s) (${describeLastStop(c)})`);
  }
  return { failures, warnings, services };
}
