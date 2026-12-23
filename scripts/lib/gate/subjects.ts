// The subjects both gates require sessions of (twin:gate, prod:gate): the active
// rows of `swarm_subjects`, the same rows system-scheduler convenes. Never a
// fixed list: migration 0141 retired three of the four archive subjects, and a
// gate that still named them failed a healthy production (issue 1911).

/** An active subject: one that should convene. */
export interface ConveningSubject {
  id: string;
  epochSeconds: number;
  judgingSeconds: number;
  /** Epoch ms of its newest published session, whatever the grading window; null when it never published. */
  lastPublishedAtMs: number | null;
}

export interface ConveningSubjectRaw { id: string; epoch_seconds: number; judging_seconds: number; last_pub: string | null }

/** One row per active subject. The durations are the live columns, so an accelerated twin reads its shortened epochs. */
export const CONVENING_SUBJECTS_SQL = `SELECT t.id, t.epoch_duration_seconds AS epoch_seconds, t.judging_duration_seconds AS judging_seconds,
            (SELECT (extract(epoch FROM max(s.published_at)) * 1000)::text
               FROM swarm_sessions s WHERE s.subject_id = t.id AND s.state = 'published') AS last_pub
       FROM swarm_subjects t
      WHERE t.status = 'active'
      ORDER BY t.id`;

/** PURE. A database row as a ConveningSubject. */
export function toConveningSubject(r: ConveningSubjectRaw): ConveningSubject {
  return {
    id: r.id, epochSeconds: Number(r.epoch_seconds), judgingSeconds: Number(r.judging_seconds),
    lastPublishedAtMs: r.last_pub === null ? null : Number(r.last_pub),
  };
}
