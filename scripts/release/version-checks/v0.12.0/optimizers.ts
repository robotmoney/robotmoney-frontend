// Q41-optimizers/C29-optimizers (PR 1756 the /optimizers page, PR 1782 GET /api/dashboards/optimizers; tracking issue
// 1785): the site serves the /optimizers view, and the api serves the newest frozen portfolio backtests shaped for it.
// Read-only: GETs through the public origin and one ledger read as rm_readonly. It runs after the site check and after
// portfolio-backtests, so the new bundle serves and a v5 run has frozen its artifact.
//
// WHAT IT REQUIRES:
//   - /optimizers and /views/optimizers.html answer 200, and the view mounts optimizersView();
//   - GET /api/dashboards/optimizers answers 200 naming methodology v5, with a latest snapshot whose run is v5 and is
//     the newest portfolio_backtests artifact in the ledger, its six engines in order (naive, inverse_vol, equal_risk,
//     risk_budget, min_variance, markowitz) and its three benchmarks (cash, sp500, eth);
//   - GET /api/dashboards/optimizers?methodology=<no such version> answers 400 naming v5 among the allowed values.
import type { VersionCheck } from "../../version-check.ts";

export const SERVED = "v5";
export const ENGINES = ["naive", "inverse_vol", "equal_risk", "risk_budget", "min_variance", "markowitz"] as const;
export const BENCHMARKS = ["cash", "sp500", "eth"] as const;
export const VIEW_MARKER = 'x-data="optimizersView()"';

type Answer = { status: number; text: string };

/** PURE. Why the site does not serve the /optimizers view; empty when it does. */
export function viewProblems(route: Answer, view: Answer): string[] {
  const out: string[] = [];
  if (route.status !== 200) out.push(`/optimizers answered ${route.status}, not 200`);
  if (view.status !== 200) out.push(`/views/optimizers.html answered ${view.status}, not 200`);
  else if (!view.text.includes(VIEW_MARKER)) out.push(`/views/optimizers.html does not mount optimizersView()`);
  return out;
}

/** PURE. Why the optimizers answers are not the served v5 backtests; empty when they are. */
export function apiProblems(res: Answer, unknown: Answer, newestArtifactId: string | null): string[] {
  const out: string[] = [];
  if (res.status !== 200) out.push(`/api/dashboards/optimizers answered ${res.status}, not 200`);
  else {
    let b: { methodology?: unknown; latest?: { run?: { methodology?: unknown; artifactId?: unknown }; engines?: { key?: unknown }[]; benchmarks?: { key?: unknown }[] } | null };
    try {
      b = JSON.parse(res.text) as typeof b;
    } catch {
      return ["/api/dashboards/optimizers is not JSON"];
    }
    if (b.methodology !== SERVED) out.push(`/api/dashboards/optimizers names methodology ${JSON.stringify(b.methodology ?? null)}, not "${SERVED}"`);
    const l = b.latest;
    if (!l) out.push("/api/dashboards/optimizers serves no latest snapshot (no portfolio_backtests artifact is frozen)");
    else {
      if (l.run?.methodology !== SERVED) out.push(`the latest optimizers snapshot comes from a ${String(l.run?.methodology ?? "(unnamed)")} run, not ${SERVED}`);
      if (newestArtifactId === null) out.push("the ledger holds no portfolio_backtests artifact");
      else if (String(l.run?.artifactId) !== newestArtifactId) out.push(`the latest optimizers snapshot is artifact ${String(l.run?.artifactId)}, not the newest portfolio_backtests artifact ${newestArtifactId}`);
      const engines = (l.engines ?? []).map((e) => e.key);
      if (JSON.stringify(engines) !== JSON.stringify(ENGINES)) out.push(`the engines are ${JSON.stringify(engines)}, not ${JSON.stringify(ENGINES)}`);
      const benchmarks = (l.benchmarks ?? []).map((e) => e.key);
      if (JSON.stringify(benchmarks) !== JSON.stringify(BENCHMARKS)) out.push(`the benchmarks are ${JSON.stringify(benchmarks)}, not ${JSON.stringify(BENCHMARKS)}`);
    }
  }
  if (unknown.status !== 400) out.push(`an unknown methodology answered ${unknown.status}, not 400`);
  else {
    try {
      const u = JSON.parse(unknown.text) as { allowed?: unknown };
      if (!Array.isArray(u.allowed) || !u.allowed.includes(SERVED)) out.push(`the 400 for an unknown methodology does not name ${SERVED} among the allowed values (${JSON.stringify(u.allowed)})`);
    } catch {
      out.push("the 400 for an unknown methodology is not JSON");
    }
  }
  return out;
}

export default (async (ctx) => {
  const t = Date.now();
  const route = await ctx.http(`/optimizers?rm-v0120-optimizers=${t}`);
  const view = await ctx.http(`/views/optimizers.html?rm-v0120-optimizers=${t}`);
  const db = await ctx.db();
  // The api's own selection (fetchNewestPortfolioBacktests): the newest as-of day, then the newest artifact.
  const [newest] = await db.query<{ id: string }>(
    "SELECT aos.id::text AS id FROM analytics_output_snapshots aos JOIN analytics_ledger_runs r ON r.id = aos.run_id WHERE aos.artifact_kind = 'portfolio_backtests' ORDER BY r.asof DESC, aos.id DESC LIMIT 1",
  );
  const res = await ctx.http(`/api/dashboards/optimizers?rm-v0120-optimizers=${t}`);
  const unknown = await ctx.http(`/api/dashboards/optimizers?methodology=v0&rm-v0120-optimizers=${t}`);
  const newestArtifactId = newest?.id ?? null;
  return {
    found: { routeStatus: route.status, viewStatus: view.status, apiStatus: res.status, unknownStatus: unknown.status, newestArtifactId },
    problems: [...viewProblems(route, view), ...apiProblems(res, unknown, newestArtifactId)],
  };
}) satisfies VersionCheck;
