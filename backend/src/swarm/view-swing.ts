// The expected yearly swing a published session stores (issue 1834, RM-235):
// one figure per view (each final take's weights), one for the weights in
// force (the targets the session's brief handed its analysts) and one for the
// swarm recommendation, with the covariance as of the session's day and that
// covariance's date. Recorded by finalizeEpoch in the publishing transaction
// and never again: a repeated finalize returns at its published replay, so the
// figures never change after publication, whatever artifact is written later.
//
// THE COVARIANCE is the newest portfolio_backtests artifact dated on or before
// the session's day (fetchPortfolioBacktestsOnOrBefore). With none, the session
// stores no figures and a null covariance date: nothing is filled in from a
// later day. The arithmetic is the SDK's yearlySwing (D57).
import type { SwarmSessionViewSwing } from "@robotmoney/contract";
import { type DbHandle, sql } from "../db/client.ts";
import { on, registerQuery } from "../db/registry.ts";
import { fetchPortfolioBacktestsOnOrBefore } from "../analytics/report/projections.ts";
import { normalizedTakeWeights } from "./domain.ts";
import { yearlySwing, type SwingModel } from "../../../packages/analyst-sdk/src/report/view-swing.ts";

const ADMIN_ROUTE = "src/api/routes/swarm-admin";
const SAMPLE_UUID = "00000000-0000-0000-0000-000000000000";

const readSession = registerQuery({
  role: "rm_app",
  object: "swarm_sessions",
  privileges: ["SELECT"],
  site: "src/swarm/view-swing:recordViewSwing.session",
  purpose: "Read the publishing session's day and swarm average, for the swing it stores (issue 1834).",
  callers: [ADMIN_ROUTE],
  probe: { statement: "SELECT date::text AS date, swarm_recommendation FROM swarm_sessions WHERE id = $1", params: [SAMPLE_UUID] },
});

const readTakes = registerQuery({
  role: "rm_app",
  object: "swarm_recommendations",
  privileges: ["SELECT"],
  site: "src/swarm/view-swing:recordViewSwing.takes",
  purpose: "Read the publishing session's final takes and their weights, for each view's swing (issue 1834).",
  callers: [ADMIN_ROUTE],
  probe: { statement: "SELECT id::text AS id, payload FROM swarm_recommendations WHERE session_id = $1 AND final ORDER BY received_at", params: [SAMPLE_UUID] },
});

const readBrief = registerQuery({
  role: "rm_app",
  object: "swarm_briefs",
  privileges: ["SELECT"],
  site: "src/swarm/view-swing:recordViewSwing.brief",
  purpose: "Read the targets the publishing session's brief handed its analysts, for the swing of the weights in force (issue 1834).",
  callers: [ADMIN_ROUTE],
  probe: { statement: "SELECT body -> 'allocation' AS allocation FROM swarm_briefs WHERE session_id = $1", params: [SAMPLE_UUID] },
});

const writeSwing = registerQuery({
  role: "rm_app",
  object: "swarm_sessions",
  privileges: ["UPDATE", "SELECT"],
  site: "src/swarm/view-swing:recordViewSwing.write",
  purpose: "Store the publishing session's swing figures and covariance date, in the publishing transaction (issue 1834).",
  callers: [ADMIN_ROUTE],
  probe: { statement: "UPDATE swarm_sessions SET view_swing = $1::jsonb WHERE id = $2", params: ["{}", SAMPLE_UUID] },
});

/**
 * The figures for one session from its weights and a covariance: a figure for
 * each take that has one, the weights in force and the swarm recommendation.
 * With no covariance, no figures and a null date.
 */
export function viewSwingOf(input: {
  takes: readonly { id: string; weights: unknown }[];
  current: unknown;
  recommendation: unknown;
  model: (SwingModel & { asof: string }) | null;
}): SwarmSessionViewSwing {
  const { model } = input;
  if (!model) return { covarianceDate: null, current: null, recommendation: null, views: {} };
  const swing = (w: unknown) => yearlySwing(w as Parameters<typeof yearlySwing>[0], model);
  const views: Record<string, number> = {};
  for (const t of input.takes) {
    const v = swing(t.weights);
    if (v != null) views[t.id] = v;
  }
  return { covarianceDate: model.asof, current: swing(input.current), recommendation: swing(input.recommendation), views };
}

/**
 * Record the session's swing figures. Call inside the publishing transaction,
 * after the session is held or not (a held session carries no average, so its
 * recommendation has no figure).
 */
export async function recordViewSwing(tx: DbHandle, sessionId: string): Promise<SwarmSessionViewSwing> {
  const [s] = await on(tx, readSession)<{ date: string; swarm_recommendation: { weights?: unknown } | null }>`
    SELECT date::text AS date, swarm_recommendation FROM swarm_sessions WHERE id = ${sessionId}`;
  if (!s) throw new Error(`recordViewSwing: no session ${sessionId}`);
  const takes = await on(tx, readTakes)<{ id: string; payload: { weights?: unknown } | null }>`
    SELECT id::text AS id, payload FROM swarm_recommendations WHERE session_id = ${sessionId} AND final ORDER BY received_at`;
  const [brief] = await on(tx, readBrief)<{ allocation: { buckets?: unknown } | null }>`
    SELECT body -> 'allocation' AS allocation FROM swarm_briefs WHERE session_id = ${sessionId}`;
  const found = await fetchPortfolioBacktestsOnOrBefore(s.date, tx);
  const optimizers = found?.element.optimizers;
  const model = found && Array.isArray(optimizers?.assets) && Array.isArray(optimizers?.covariance_1y)
    ? { assets: optimizers.assets, cov: optimizers.covariance_1y, asof: found.asof }
    : null;
  // The brief's targets as { bucket, weight } entries: target_weight per sleeve id.
  const buckets = Array.isArray(brief?.allocation?.buckets) ? brief.allocation.buckets as { id?: unknown; target_weight?: unknown }[] : [];
  const current = buckets.map((b) => ({ bucket: b?.id, weight: b?.target_weight }));
  const figures = viewSwingOf({
    // As the session read serves a take's weights (toTake), so a view's figure is of the weights the page shows.
    takes: takes.map((t) => ({ id: t.id, weights: normalizedTakeWeights(t.payload?.weights) })),
    current,
    recommendation: s.swarm_recommendation?.weights,
    model,
  });
  await on(tx, writeSwing)`UPDATE swarm_sessions SET view_swing = ${sql.json(figures as never)}::jsonb WHERE id = ${sessionId}`;
  return figures;
}
