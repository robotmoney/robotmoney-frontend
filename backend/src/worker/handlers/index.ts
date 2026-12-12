// Registry mapping job `kind` → handler. A handler receives the job payload and
// does its work (idempotently, upserting on natural keys). Returns optional JSON
// recorded in job_runs.
import { makeAnalyticsHandlers } from "./analytics.ts";
import { refreshFlowIndex } from "./flow-index.ts";
import { sampleFlowVault } from "./flow-vault-sample.ts";
import * as projects from "./projects.ts";
import { backfillWalletDay, backfillWalletWindow, repairGaps } from "./repair.ts";
import { sampleSharePrice, sampleVaultAdapters } from "./vault.ts";
import { sampleWalletBalances, sampleWalletSleeves } from "./wallet.ts";
import { sampleTokenMarket } from "./token-market.ts";
import { backfillAssetPricesForCleanDays } from "../../ops/asset-price-backfill.ts";
// Issue #979 fix: NEVER import analytics/cutover/parity.ts here — it imports
// db/client.ts (the rm_app-credentialed API pool), and worker/** must never
// hold that pool, even transitively (see db migration 0060's REVOKE + the
// analytics-api-boundary transitive-reachability test). triggerParitySweep()
// is the authenticated-HTTP call to the API process instead, the same
// worker→API pattern analyticsApiClient() already uses for #977/#978.
import { AnalyticsApiUnreachableError, triggerParitySweep, type ParityDomainSummary } from "../../analytics/api-client.ts";
import { PipelineUnreachableError, pipelineIngest } from "../pipeline-client.ts";

// `jobId` is the claimed job's row id (loop.ts passes `job.id`). It is optional
// and source-compatible: existing handlers that only take `payload` remain
// valid JobHandlers (JS ignores the extra arg), while handlers that need to
// link their output back to the originating job (e.g. analytics telemetry,
// issue #179) can accept it as a second parameter.
export type JobHandler = (payload: Record<string, unknown>, jobId?: number) => Promise<unknown>;

const analytics = makeAnalyticsHandlers();

export const handlers: Record<string, JobHandler> = {
  // smoke-test handler
  noop: async (payload) => ({ noop: true, echo: payload }),
  // regime-only classification → regime_snapshots (analytics lane). The old
  // combined `analytics.run` kind is RETIRED (issue #107): regime and research
  // are distinct kinds so a slow research fetch can never starve regime work.
  "regime.classify": analytics.regimeClassify,
  // research signals only → research_signals (legacy rows; only the `generic` lane claims them)
  "research.refresh": analytics.researchRefresh,
  // hourly vault share-price sample (feeds the 7-day APY calc)
  "vault.sample_share_price": sampleSharePrice,
  "vault.sample_adapters": sampleVaultAdapters,
  // daily prop-wallet balance sample (feeds the /performance history + last-live fallback)
  //
  // The same tick then samples the token page's market reading (prices and the
  // pool, token-market.ts), so the api serves it from Postgres and never calls
  // GeckoTerminal itself (v0.6.0 release finding, 2026-10-08). It rides this
  // existing, already-scheduled kind on purpose: a new kind would need a new
  // job_schedules row on every live database. It runs after the wallet sample,
  // whose price reads it reuses from the 30-second cache, and it runs even when
  // the wallet sample throws. Its own failure is recorded in the result and
  // never fails the wallet job.
  "wallet.sample_balances": async (payload) => {
    let tokenMarket: unknown;
    let balances: unknown;
    try {
      balances = await sampleWalletBalances(payload);
    } finally {
      // In finally so a wallet failure still samples the market, and the
      // wallet error stays what the job records.
      tokenMarket = await sampleTokenMarket().catch((err) => ({ error: String(err) }));
    }
    // The wallet result keeps its shape; the market outcome is one more field.
    return balances !== null && typeof balances === "object" ? { ...balances, tokenMarket } : { result: balances, tokenMarket };
  },
  "wallet.sample_sleeves": sampleWalletSleeves,
  // The self-healing pair (issue #709). `ops.repair_gaps` is the dispatcher of
  // docs/technical/markets-asset-pricing-ingest.md §4.1 — it asks the gap detector what is
  // missing and dispatches by remediationClass, which is what turns that field
  // from a label into behaviour. `wallet.backfill_window` is the Class C
  // executor: a window of days per job, each read at its OWN block and written
  // only if that whole day read honestly.
  //
  // The window is a BATCHING unit, not a blast radius — the provider meters HTTP
  // hits, so a window resolves its blocks in lockstep and loads its price range
  // once, while each day keeps its own transaction, its own checkpoint and its
  // own failure. `wallet.backfill_day` is retained (unchanged, and now the N=1
  // case of the same executor) so rows enqueued by a pre-upgrade dispatcher
  // still drain.
  "ops.repair_gaps": repairGaps,
  "wallet.backfill_window": backfillWalletWindow,
  "wallet.backfill_day": backfillWalletDay,
  // Retroactive asset_prices coverage backfill (issue #927): the live
  // sampler's dual-write (below) only covers days sampled AFTER this ships,
  // so existing history still has the #849 coverage gap until something
  // walks it. SELF-HEALING MEANS SCHEDULED, NOT MANUAL, same as
  // `ops.repair_gaps` above — a one-shot script run by hand would never
  // reach a day added by a future rebuild or an outage backfill, so this is
  // a cron row (db/seed.ts) instead. Bounded per run
  // (ops/asset-prices.ts::ASSET_PRICE_BACKFILL_MAX_DAYS_PER_RUN); an
  // already-covered day is never re-selected, so a caught-up deployment's
  // run is just the anti-join query.
  "ops.backfill_asset_prices": () => backfillAssetPricesForCleanDays(),
  // Issue #979 AC2: the dual-write parity sweep. recordParityObservation()
  // (analytics/cutover/parity.ts) is the ONLY thing that populates
  // analytics_parity_observations, which is the evidence
  // analytics-ledger-cutover-gate.ts later reads — that CLI only evaluates
  // existing observations and flips analytics_read_mode, it never records
  // one. Without a real recurring caller here, that table stays permanently
  // empty and ledger-mode reads can never be armed.
  //
  // ONCE A DAY, ONE REQUEST PER DOMAIN (issue 1375). The schedule row
  // (db/seed.ts, migration 0123) fires at 04:47 UTC, when no producer run
  // or projects job is due. triggerParitySweep()
  // (analytics/api-client.ts) posts each domain in turn over the SAME
  // authenticated HTTP boundary the retained analytics handlers above use; the
  // api runs that domain's one set-based statement in Postgres. This handler
  // never touches Postgres itself.
  //
  // AN UNREADY API DEGRADES, IT DOES NOT FAIL (issue 1378). On the v0.6.2
  // stage boot of 2026-10-15 the lane claimed a sweep at 21:07:29.62, before
  // the api listened (21:07:30.47), and spent the attempt as a hard failure
  // ('Unable to connect'). A refused connection or a gateway 502/504 now returns
  // { ok: false }, which loop.ts records as a 'degraded' run and retries after
  // its backoff. Any other error (a 4xx, a bad answer) still fails the job.
  "analytics.parity_sweep": async () => {
    try {
      // One pipeline ingestion request per domain (issue 1034): the worker
      // presents its pipeline-worker token, never the analytics one.
      return await triggerParitySweep(null, console.log, (domain) =>
        pipelineIngest<ParityDomainSummary>("analytics.parity_sweep", domain),
      );
    } catch (err) {
      const cause = err instanceof Error ? err.cause : undefined;
      if (err instanceof AnalyticsApiUnreachableError || cause instanceof PipelineUnreachableError) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      throw err;
    }
  },
  // NO "buybacks.refresh" (issue 1184). Its log scan halved an eth_getLogs
  // range over and over from a scan position behind the chain head and held
  // the analytics lane past its heartbeat budget. handlers/buybacks.ts stays
  // for reference. A stray job of that kind fails on "no handler registered".
  "flow.index": refreshFlowIndex,
  // Issue 1788: rmFUND's hourly share price, net assets and weights.
  "flow.vault_sample": sampleFlowVault,
  // NO SESSION-LIFECYCLE KINDS ARE REGISTERED HERE. Session work is not queue
  // work any more: system-scheduler-spec.md §4 gives the lifecycle a different
  // shape — the `system-scheduler` container drives a subject's epoch through
  // the API, and §1/§7 put every step that needs a model in a participant
  // container, because the scheduler "calls no model, so it has no model key".
  // A registration here would put one back inside a process that holds the
  // database credential.
  // The three swarm email delivery kinds (application receipt, activation
  // approval, waitlist seat-open) were REMOVED with the swarm email feature
  // itself — issue #1026 W5, decision D50 reversing D30. Nothing enqueues them
  // any more and migration 0084 drops the outbox they delivered from; 0084 is
  // also the one place their names still appear, because it settles any row a
  // pre-0084 deployment left queued. Leaving the kinds unregistered is the right
  // end state: loop.ts fails a job whose kind has no handler.
  // projects "Agentic Economy Ecosystem" data pipelines (issue #87). Ported from
  // the deprecated bot-analytics edge functions onto the kind→handler pattern.
  // discover/refreshCoins/refreshWallets/syncRevenue/fetchVaults each already
  // declare their OWN second parameter — a `ProjectsDataSource` test-injection
  // seam (default `selectProjectsDataSource()`), unrelated to the job id — so
  // they are wrapped down to single-arity here rather than passed directly:
  // registering them as-is would let loop.ts's `job.id` (a number) flow into
  // that `source` slot, which is both a type error against the widened
  // `JobHandler` and a runtime miswiring.
  "projects.discover": (payload) => projects.discover(payload),
  "projects.refresh_coins": (payload) => projects.refreshCoins(payload),
  "projects.refresh_wallets": (payload) => projects.refreshWallets(payload),
  "projects.sync_revenue": (payload) => projects.syncRevenue(payload),
  "projects.snapshot_daily": projects.snapshotDaily,
  "projects.fetch_vaults": (payload) => projects.fetchVaults(payload),
  "projects.recompute_coverage": projects.recomputeCoverage,
};

export function getHandler(kind: string): JobHandler | undefined {
  return handlers[kind];
}
