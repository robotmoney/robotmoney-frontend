// A seat's recorded spend for the current UTC day (issue 1913, house swarm
// seats spec §14). The participant seeds its daily token cap from this at boot,
// so a restart inside the day keeps the count. Served on the seat's own health
// route (GET /api/swarm/participants/health), about the bearer's seat only.
import { sql, type DbHandle } from "../db/client.ts";
import { on, registerQuery } from "../db/registry.ts";

const JUDGE_ROUTE = "src/api/routes/swarm-judge-participant";
const USAGE_TODAY_PROBE = {
  statement: `SELECT (SELECT coalesce(sum((r.usage->>'totalTokens')::bigint), 0) FROM swarm_recommendations r
                 WHERE r.member_id = $1 AND r.received_at >= $2::timestamptz AND r.received_at < $2::timestamptz + interval '1 day')
            + (SELECT coalesce(sum(j.usage_total_tokens), 0) FROM swarm_session_judgements j
                 WHERE j.judged_by_member_id = $3 AND j.created_at >= $2::timestamptz AND j.created_at < $2::timestamptz + interval '1 day') AS total`,
  params: ["probe", "2000-01-01T00:00:00Z", "probe"],
} as const;
const usageTodayTakes = registerQuery({
  role: "rm_app",
  object: "swarm_recommendations",
  privileges: ["SELECT"],
  site: "src/swarm/usage-read:seatUsageToday.takes",
  purpose: "Sum a seat's own take tokens for the UTC day, so its daily token cap survives a restart.",
  callers: [JUDGE_ROUTE],
  probe: USAGE_TODAY_PROBE,
});
const usageTodayJudgements = registerQuery({
  role: "rm_app",
  object: "swarm_session_judgements",
  privileges: ["SELECT"],
  site: "src/swarm/usage-read:seatUsageToday.judgements",
  purpose: "Sum a seat's own judgement tokens for the UTC day, so its daily token cap survives a restart.",
  callers: [JUDGE_ROUTE],
  probe: USAGE_TODAY_PROBE,
});

/** What a seat recorded today: the UTC day and the tokens its takes and judgements reported. */
export interface SeatUsageToday {
  day: string;
  totalTokens: number;
}

/**
 * The sum of `totalTokens` over this member's takes and judgements recorded on
 * the current UTC day. A record that reported no total counts 0. `now` is
 * injectable so a test can pin the day.
 */
export async function seatUsageToday(memberId: string, now: Date = new Date(), db: DbHandle = sql): Promise<SeatUsageToday> {
  const day = now.toISOString().slice(0, 10);
  const start = `${day}T00:00:00Z`;
  const [row] = await on(db, usageTodayTakes, usageTodayJudgements)<{ total: string | number }>`
    SELECT (SELECT coalesce(sum((r.usage->>'totalTokens')::bigint), 0) FROM swarm_recommendations r
               WHERE r.member_id = ${memberId} AND r.received_at >= ${start}::timestamptz AND r.received_at < ${start}::timestamptz + interval '1 day')
          + (SELECT coalesce(sum(j.usage_total_tokens), 0) FROM swarm_session_judgements j
               WHERE j.judged_by_member_id = ${memberId} AND j.created_at >= ${start}::timestamptz AND j.created_at < ${start}::timestamptz + interval '1 day') AS total`;
  return { day, totalTokens: Number(row?.total ?? 0) };
}
