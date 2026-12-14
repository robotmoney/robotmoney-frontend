// Issue 1834: a published session stores its views' expected yearly swing, as
// of the session's day.
//
//   * Publishing through finalizeEpoch stores one figure per view (keyed by
//     take id), one for the weights in force (the brief's targets) and one for
//     the swarm recommendation, plus the covariance's date.
//   * The covariance is the newest portfolio_backtests artifact dated on or
//     before the session's day: never a later one; with none, no figures and a
//     null covariance date.
//   * The session reads by id and by date and subject serve the stored figures.
//   * A newer artifact written after publication, and a repeated finalize,
//     leave the served figures as they were.
//
// Sessions run through the real ladder (support/model-portfolio-session.ts):
// signed takes with weight vectors, the real aggregator, the real finalize.
import { describe, expect, test } from "bun:test";
import { ROUTES, type SwarmSession, type SwarmSessionViewSwing } from "@robotmoney/contract";
import { sql } from "../src/db/client.ts";
import * as epoch from "../src/swarm/domain.ts";
import { handleSwarm } from "../src/api/routes/swarm.ts";
import { viewSwingOf } from "../src/swarm/view-swing.ts";
import { directAnalyticsPersistence } from "../src/analytics/store/direct.ts";
import { beginRun } from "../src/analytics/store/run-ledger-store.ts";
import { canonicalStringify } from "../src/analytics/output-snapshots.ts";
import type { PortfolioBacktestsElement } from "../../packages/analyst-sdk/src/report/optimizers.ts";
import { yearlySwing } from "../../packages/analyst-sdk/src/report/view-swing.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import * as mp from "./support/model-portfolio-session.ts";
import { drawNow } from "./support/stub-judge.ts";

// Per test: each case freezes its own set of artifacts.
useCleanDatabasePerTest(import.meta.file);

const ASSETS = ["crypto", "us_equities", "gold"];
// The 2026-11-16 covariance /optimizers published (frontend/public/data/optimizers.json).
const COV = [
  [0.26004675049075177, 0.024610885830400955, 0.03715880721199345],
  [0.024610885830400955, 0.01644140797761031, 0.0118083125891105],
  [0.03715880721199345, 0.0118083125891105, 0.08165231276678123],
];
const scaled = (k: number) => COV.map((row) => row.map((v) => v * k));

const shift = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * A v5 run as of `asof` whose terminal package freezes a portfolio_backtests
 * element carrying `cov` as its covariance_1y. Only the covariance and its
 * assets are read by the swing, so the rest of the element is left out.
 */
async function covarianceArtifact(asof: string, cov: number[][]): Promise<void> {
  const element = { asof, methodology: "v5", optimizers: { asof, assets: ASSETS, covariance_1y: cov } } as unknown as PortfolioBacktestsElement;
  const { runId, methodologyVersionId } = await beginRun({
    runKey: crypto.randomUUID(), asof, toolId: "regime", sourceLabel: "fixture",
    methodology: { toolId: "regime", versionLabel: "v5", config: { toolId: "regime", regimeVersion: "v5" } }, buildIdentity: "issue-1834-view-swing",
  });
  await directAnalyticsPersistence.freezeVintage({ runId, toolId: "regime", knowledgeTimeCutoff: new Date().toISOString(), marketTimeCutoff: asof, methodologyVersionId, buildIdentity: "issue-1834-view-swing" });
  await directAnalyticsPersistence.submitTerminalRunPackage({
    runId, asof, status: "succeeded", regimeSnapshots: [], researchSignals: [], portfolioBacktests: [element],
    reportBytes: new TextEncoder().encode(canonicalStringify({ asof, toolId: "regime", results: {} })),
  });
}

/** The figures the session should carry with `cov`, worked out from its own rows with the SDK's yearlySwing. */
async function expectedFigures(sessionId: string, cov: number[][], covarianceDate: string): Promise<SwarmSessionViewSwing> {
  const model = { assets: ASSETS, cov };
  const takes = await sql<{ id: string; payload: { weights?: { bucket: string; weight: number }[] } }[]>`
    SELECT id::text AS id, payload FROM swarm_recommendations WHERE session_id = ${sessionId} AND final`;
  const [brief] = await sql<{ buckets: { id: string; target_weight: number }[] }[]>`
    SELECT body -> 'allocation' -> 'buckets' AS buckets FROM swarm_briefs WHERE session_id = ${sessionId}`;
  const [s] = await sql<{ rec: { weights?: { bucket: string; weight: number }[] } }[]>`
    SELECT swarm_recommendation AS rec FROM swarm_sessions WHERE id = ${sessionId}`;
  const views: Record<string, number> = {};
  for (const t of takes) views[t.id] = yearlySwing(t.payload.weights!, model)!;
  return {
    covarianceDate,
    current: yearlySwing(brief!.buckets.map((b) => ({ bucket: b.id, weight: b.target_weight })), model),
    recommendation: yearlySwing(s!.rec.weights!, model),
    views,
  };
}

const stored = async (sessionId: string): Promise<SwarmSessionViewSwing | null> =>
  (await sql<{ view_swing: SwarmSessionViewSwing | null }[]>`SELECT view_swing FROM swarm_sessions WHERE id = ${sessionId}`)[0]!.view_swing;

/** A session aggregated under judge mode off, then finalized: the outcome is not_judged. */
async function publishedOff(vectors: mp.SleeveWeights[] = mp.UPDATE_VECTORS) {
  const s = await mp.aggregatedSession(vectors, { mode: "off" });
  expect(await stored(s.sessionId)).toBeNull();
  const fin = await epoch.finalizeEpoch(s.sessionId);
  expect(fin.ok && fin.outcome).toBe("not_judged");
  return s;
}

const read = async (path: string) => {
  const url = new URL(`http://localhost${path}`);
  const res = (await handleSwarm(new Request(url), url)) as { status: number; body: { session: SwarmSession } };
  expect(res.status).toBe(200);
  return res.body.session;
};

describe("a published session stores its views' expected yearly swing (issue 1834)", () => {
  test("finalize stores a figure per view, for the weights in force and for the swarm recommendation, and the covariance date", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await covarianceArtifact(today, COV);
    // A judged session: the drawn Update moves the targets in force in the same
    // transaction; the stored current figure is still the brief's targets.
    const s = await mp.updateSession();
    expect(s.date).toBe(today);
    const figures = await stored(s.sessionId);
    const want = await expectedFigures(s.sessionId, COV, today);
    expect(figures).toEqual(want);
    expect(Object.keys(figures!.views)).toHaveLength(mp.UPDATE_VECTORS.length);
    for (const v of [figures!.current, figures!.recommendation, ...Object.values(figures!.views)]) {
      expect(typeof v).toBe("number");
      expect(v! > 0).toBe(true);
    }
    // The swarm average 45 / 7.5 / 27.5 / 20 on the published covariance.
    expect(figures!.recommendation).toBe(yearlySwing({ conservative_defi_yield: 0.45, hard_assets: 0.075, protocol_tokens: 0.275, real_world_assets: 0.2 }, { assets: ASSETS, cov: COV }));

    // Under judge mode off as well.
    const off = await publishedOff();
    expect(await stored(off.sessionId)).toEqual(await expectedFigures(off.sessionId, COV, today));
  });

  test("with artifacts on the session's day and on a later day, the figures and the date are the session day's", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await covarianceArtifact(today, COV);
    await covarianceArtifact(shift(today, 1), scaled(4));
    const s = await publishedOff();
    const figures = await stored(s.sessionId);
    expect(figures!.covarianceDate).toBe(today);
    expect(figures).toEqual(await expectedFigures(s.sessionId, COV, today));
    expect(figures).not.toEqual(await expectedFigures(s.sessionId, scaled(4), today));
  });

  test("with artifacts only before and after the day, the newest before is used; with none on or before it, no figures and a null date", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await covarianceArtifact(shift(today, -5), scaled(9));
    await covarianceArtifact(shift(today, -3), COV);
    await covarianceArtifact(shift(today, 2), scaled(4));
    const s = await publishedOff();
    expect(await stored(s.sessionId)).toEqual(await expectedFigures(s.sessionId, COV, shift(today, -3)));
  });

  test("with no artifact on or before the session's day, the session stores no figures and a null covariance date", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await covarianceArtifact(shift(today, 1), COV);
    const s = await publishedOff();
    expect(await stored(s.sessionId)).toEqual({ covarianceDate: null, current: null, recommendation: null, views: {} });
  });

  test("a view with no weights, or with a sleeve the covariance does not cover, has no figure (viewSwingOf)", () => {
    // Takes on a live session cannot name a retired sleeve (the canonical
    // bucket check refuses agent_tokens), so the rule is held on the pure step
    // finalize stores the output of.
    const model = { assets: ASSETS, cov: COV, asof: "2026-11-16" };
    const covered = mp.UPDATE_VECTORS[0]!;
    const figures = viewSwingOf({
      takes: [
        { id: "covered", weights: Object.entries(covered).map(([bucket, weight]) => ({ bucket, weight })) },
        { id: "uncovered", weights: [{ bucket: "conservative_defi_yield", weight: 0.8 }, { bucket: "agent_tokens", weight: 0.2 }] },
        { id: "no-weights", weights: null },
        { id: "empty", weights: [] },
      ],
      current: { conservative_defi_yield: 0.9, agent_tokens: 0.1 },
      recommendation: undefined,
      model,
    });
    expect(figures).toEqual({ covarianceDate: "2026-11-16", current: null, recommendation: null, views: { covered: yearlySwing(covered, model)! } });
    // Risk-off only is cash: a figure of 0, not a missing one.
    expect(viewSwingOf({ takes: [{ id: "cash", weights: { conservative_defi_yield: 1 } }], current: null, recommendation: null, model }).views).toEqual({ cash: 0 });
    // With no covariance there are no figures at all.
    expect(viewSwingOf({ takes: [{ id: "covered", weights: covered }], current: covered, recommendation: covered, model: null }))
      .toEqual({ covarianceDate: null, current: null, recommendation: null, views: {} });
  });

  test("the session reads by id and by date and subject serve the stored figures and covariance date", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await covarianceArtifact(today, COV);
    const s = await publishedOff();
    const figures = await stored(s.sessionId);
    expect(figures!.covarianceDate).toBe(today);
    const byId = await read(ROUTES.swarm.sessionById.replace(":id", s.sessionId));
    const byDate = await read(ROUTES.swarm.session.replace(":date", s.date).replace(":subject", encodeURIComponent(s.subjectId)));
    expect(byId.id).toBe(s.sessionId);
    expect(byDate.id).toBe(s.sessionId);
    expect(byId.viewSwing).toEqual(figures);
    expect(byDate.viewSwing).toEqual(figures);
  });

  test("a newer artifact written after publication, and a repeated finalize, leave the served figures as they were", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await covarianceArtifact(shift(today, -1), COV);
    const s = await mp.updateSession();
    const path = ROUTES.swarm.sessionById.replace(":id", s.sessionId);
    const before = (await read(path)).viewSwing;
    expect(before!.covarianceDate).toBe(shift(today, -1));

    // A newer artifact, on the session's own day: it was not there at publication.
    await covarianceArtifact(today, scaled(4));
    expect((await read(path)).viewSwing).toEqual(before);

    const again = await epoch.finalizeEpoch(s.sessionId);
    expect(again.ok && again.replayed).toBe(true);
    const drawn = await drawNow(s.sessionId);
    expect(drawn.ok && drawn.replayed).toBe(true);
    expect((await read(path)).viewSwing).toEqual(before);
    expect(await stored(s.sessionId)).toEqual(before);
  });

  test("a session that has not published serves no figures", async () => {
    await covarianceArtifact(new Date().toISOString().slice(0, 10), COV);
    const s = await mp.aggregatedSession(mp.UPDATE_VECTORS, { mode: "off" });
    expect((await read(ROUTES.swarm.sessionById.replace(":id", s.sessionId))).viewSwing).toBeNull();
  });
});
