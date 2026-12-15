// Report stage: the read/projection layer over the persisted analytics. Owns all
// SQL reads + the row→DTO map for the dashboard surfaces, so the HTTP route is a
// thin adapter (parse/clamp `range`, call here). MCP and frontend stay consumers
// over the HTTP boundary; this is the single backend projection layer.
import { type DbHandle, sql } from "../../db/client.ts";
import type { RegimeHistoryPoint, RegimeSnapshot } from "@robotmoney/contract";
// The row→DTO projection lives in a pure, DB-free module so the offline
// eq-snapshot mapper can reuse the EXACT same projection (see regime-projection.ts).
import { rowToSnapshot, servedComposite, shapeRegimeSnapshots, type RegimeStaleness, type StoredRegimeSnapshot } from "./regime-projection.ts";
// Issue 1182 (D83): in BOTH read modes these two reads serve the PUBLISHED
// figures, selected from the frozen run ledger (cutover/ledger-current.ts),
// never the newest run's recomputation the compatibility tables hold. The
// tables are read only on a database where no run has published anything.
import { getAnalyticsReadMode } from "../cutover/read-mode.ts";
import { ledgerCurrentLatestResearchSignal, ledgerLabelledRegimeRows, ledgerPublishedRegimeHistory, regimeLineOf } from "../cutover/ledger-current.ts";
import { CURRENT_REGIME_VERSION, type RegimeVersion } from "../analyze/regime-versions.ts";
import type { RegimeSnapshotRow } from "./regime-projection.ts";
import { toDbRow } from "./regime-eq-map.ts";
import { on, registerQuery } from "../../db/registry.ts";
import type { PortfolioBacktestsElement } from "../../../../packages/analyst-sdk/src/report/optimizers.ts";

// Registered queries (smoke-production-spec.md §7.1): the compatibility-mode
// reads, reached only through the dashboards routes.
const latestSignal = registerQuery({
  role: "rm_app",
  object: "research_signals",
  privileges: ["SELECT"],
  site: "src/analytics/report/projections:fetchLatestResearchSignal",
  purpose: "Read the newest research-signal payload for a key, in compatibility read mode.",
  callers: ["src/api/routes/dashboards"],
  probe: {
    statement: "SELECT signal_key, date, payload FROM research_signals WHERE signal_key = $1 ORDER BY date DESC LIMIT 1",
    params: ["probe_signal"],
  },
});

const recentSnapshots = registerQuery({
  role: "rm_app",
  object: "regime_snapshots",
  privileges: ["SELECT"],
  site: "src/analytics/report/projections:fetchRegimeSnapshots",
  purpose: "Read the newest `range` regime snapshots of the served version dated no later than today, in compatibility read mode.",
  callers: ["src/api/routes/dashboards"],
  probe: {
    statement: "SELECT * FROM regime_snapshots WHERE date <= $1::date AND version = $2 ORDER BY date DESC LIMIT $3",
    params: ["2026-01-01", "v5", 30],
  },
});

// The read an agent actually makes: today's classifier read without the ~500
// KB of backtests/correlations/indicators/percentiles that ride along on the
// full response (issue #866c). Purely additive — a new response shape behind
// a new query param, nothing existing changes.
export interface RegimeSummary {
  date: string;
  // The 1/n panel mean, and under v5 its rank since inception, the series the label is cut on (issue 1798).
  composite: number | null;
  compositeRank: number | null;
  compositePercentile: number | null;
  regime: string | null;
  macroIndex: number | null;
  onchainIndex: number | null;
  factorIndex: number | null;
  macroRegime: string | null;
  onchainRegime: string | null;
  factorRegime: string | null;
  staleness: RegimeStaleness;
}

export function toRegimeSummary(latest: RegimeSnapshot | null, staleness: RegimeStaleness): RegimeSummary | null {
  if (!latest) return null;
  return {
    date: latest.date,
    composite: latest.composite,
    compositeRank: latest.compositeRank ?? null,
    compositePercentile: latest.compositePercentile,
    regime: latest.regime,
    macroIndex: latest.macroIndex ?? null,
    onchainIndex: latest.onchainIndex ?? null,
    factorIndex: latest.factorIndex ?? null,
    macroRegime: latest.macroRegime,
    onchainRegime: latest.onchainRegime,
    factorRegime: latest.factorRegime,
    staleness,
  };
}

// Latest research-signal payload for a key (or null).
//
// Issue 1182 (D83): the latest day's PUBLISHED payload, from the frozen
// ledger in both read modes, so a run written after that day never replaces
// what readers were shown. The research_signals table is read only when the
// ledger holds no publication of the key (compatibility mode; a database no
// run has written, or a key seeded outside the runs).
export async function fetchLatestResearchSignal(key: string) {
  const signal = await ledgerCurrentLatestResearchSignal(key);
  if (signal) return { signalKey: signal.signalKey, date: signal.date, payload: signal.payload };
  if ((await getAnalyticsReadMode()) === "ledger") return null;
  const rows = await on(sql, latestSignal)<{ signal_key: string; date: string | Date; payload: unknown }>`
    SELECT signal_key, date, payload FROM research_signals WHERE signal_key = ${key} ORDER BY date DESC LIMIT 1`;
  const r = rows[0];
  if (!r) return null;
  const date = typeof r.date === "string" ? r.date : new Date(r.date).toISOString().slice(0, 10);
  return { signalKey: r.signal_key, date, payload: r.payload };
}

// Normalize a ledger-replayed store row (camelCase, JS numbers already —
// JSON.parse's inverse of the exact canonicalStringify the ledger writer
// serialized) into the same DTO shape rowToSnapshot produces from a raw SQL
// row, so a caller cannot tell which mode answered it. By construction (issue
// 1765): the row as the table would hold it (toDbRow, one cell per
// SNAPSHOT_COLUMNS entry), through rowToSnapshot itself. The stored row: a v5
// row's `composite` cell is still the rank until shapeRegimeSnapshots serves
// it (servedComposite, issue 1798).
export function ledgerRowToSnapshot(r: RegimeSnapshotRow): StoredRegimeSnapshot {
  return rowToSnapshot(toDbRow(r)) as unknown as StoredRegimeSnapshot;
}

/**
 * The served composite (servedComposite, issue 1798: the 1/n panel mean) of
 * one methodology's published labelled row on `date`, read from the ledger;
 * null when that line has no labelled row on that day. The /optimizers answer
 * serves it beside the rank its frozen artifact holds.
 */
export async function fetchServedCompositeOn(version: RegimeVersion, date: string): Promise<number | null> {
  const rows = await ledgerLabelledRegimeRows(date, 1, { line: regimeLineOf(version) });
  const r = rows?.find((x) => x.date === date);
  return r ? servedComposite(r).composite : null;
}

// Which read path produced a regime response (issue #1095): the compatibility
// table or the immutable ledger. Stated in the response so an auditor pulling
// regime outputs from the dashboards endpoint knows what they are looking at.
export type RegimeReadSource = "regime_snapshots" | "ledger";

// The most recent `range` regime snapshots → { latest, history, staleness, source }
// (chronological). `staleness` flags whether the newest served snapshot is fresh
// enough to trust: a frozen snapshot (analytics job not running in the deployment)
// would otherwise be served silently as current — the frontend renders history[]
// verbatim. Additive: existing `latest`/`history` are unchanged.
//
// `date <= today` is enforced here as a read-side boundary (issue #382): a
// future-dated row — from a smoke/seed bug, a manual insert, or clock skew on
// whatever produced it — would otherwise sort first under `ORDER BY date DESC`
// and be served as `latest`, SHADOWING the real current snapshot and reading
// as fresh (`stale: false`) when the deployment's actual data may be stale or
// absent. This holds regardless of whether the row's producer is itself
// well-behaved, so it is not redundant with any upstream generator fix.
//
// `staleness` is derived from `latest.indicators[].raw_date` (the REAL
// per-panel observation dates), never from `latest.date` — the pipeline
// forward-fills that column to today on every run regardless of whether the
// underlying sources actually refreshed, so it can't detect a frozen source
// (issue #398). See computeRegimeSnapshotStaleness.
// `includeBacktest` (issue #866b): `latest.backtest` is ~126 KB and only
// /regime's backtest panel reads it. Off by default; the caller opts in with
// ?include=backtest. Do-not-ship-alone: regime.js has to start asking for it
// explicitly in the SAME release, or its backtest panel goes blank.
//
// `methodology` (issue 1753, decision D96): the line of one methodology
// version, named in the response's `methodology` field. A version frozen
// beside the main kind (v5) is read from its own frozen artifacts
// (`regime_beside_snapshots`); a main-kind version from the main kind's
// artifacts stamped with it. Only the ledger is read, and only rows that have
// a label are served (a beside line also keeps unlabelled rows, so a later run
// can rebuild its record). A version that has published nothing answers
// `latest` null and an empty history.
//
// Absent (issue 1791, D96 as amended): the served line, the line of
// CURRENT_REGIME_VERSION (v5), the same rows as naming it, and the response
// names it in `methodology`. The regime_snapshots table is read only on a
// database where the served line has published nothing (compatibility mode),
// and then only its rows stamped with the served version, so a v4 row is never
// the default answer.
export async function fetchRegimeSnapshots(
  range: number,
  includeBacktest = false,
  methodology?: RegimeVersion,
): Promise<{
  latest: RegimeSnapshot | null;
  history: RegimeHistoryPoint[];
  staleness: RegimeStaleness;
  source: RegimeReadSource;
  methodology?: RegimeVersion;
}> {
  const today = new Date().toISOString().slice(0, 10);
  const version = methodology ?? CURRENT_REGIME_VERSION;
  // Issue 1182 (D83): every day's PUBLISHED row, selected from the frozen
  // ledger in both read modes (cutover/ledger-current.ts states the rule).
  const published = await ledgerPublishedRegimeHistory(today, sql, regimeLineOf(version));
  if (methodology !== undefined) {
    const rows = (published ?? []).filter((r) => r.regime != null);
    return { ...shapeRegimeSnapshots(rows.slice(-range).map(ledgerRowToSnapshot), today, includeBacktest), source: "ledger", methodology };
  }
  // regime_snapshots, which every main-kind run rewrites for every day, is
  // read only when the served line has published nothing (compatibility mode).
  const mode = await getAnalyticsReadMode();
  const source: RegimeReadSource = published !== null || mode === "ledger" ? "ledger" : "regime_snapshots";
  const full =
    source === "ledger"
      ? (published ?? []).filter((r) => r.regime != null).slice(-range).map(ledgerRowToSnapshot)
      : (
          await on(sql, recentSnapshots)`
    SELECT * FROM regime_snapshots
    WHERE date <= ${today} AND version = ${version}
    ORDER BY date DESC
    LIMIT ${range}
  `
        ).map(rowToSnapshot).reverse(); // chronological
  // `latest` keeps every field except backtest, opt-in via includeBacktest
  // (issue #866b); history rows are projected via forHistory (issue #866a),
  // which also ends the double-serialization the old `history[-1] === latest`
  // aliasing caused — they're now separate objects, one full (minus backtest
  // unless asked for) and one projected, rather than the same object twice.
  // The shaping is the SDK's shapeRegimeSnapshots (issue 1751).
  return { ...shapeRegimeSnapshots(full, today, includeBacktest), source, methodology: version };
}

// ─── the /optimizers figures (issue 1767) ─────────────────────────────────
// The newest `portfolio_backtests` artifact: a separate, labelled view of the
// newest run's whole-history recomputation (D83 item 4), never a dated
// published line. Selected from artifact metadata (the run's as-of day, then
// the newest artifact), so a request parses a payload only when its checksum
// is not cached. An artifact never changes, so its parsed element is cached
// by checksum for the life of the process (D83 item 9).
const NEWEST_PORTFOLIO_PROBE = {
  statement: `SELECT aos.id::text AS id, aos.run_id::text AS run_id, aos.checksum, m.version_label AS methodology,
           (SELECT v.id::text FROM analytics_data_vintages v WHERE v.run_id = aos.run_id ORDER BY v.id DESC LIMIT 1) AS vintage_id
      FROM analytics_output_snapshots aos JOIN analytics_ledger_runs r ON r.id = aos.run_id
      JOIN analytics_ledger_methodology_versions m ON m.id = r.methodology_version_id
     WHERE aos.artifact_kind = 'portfolio_backtests' AND ($1::text IS NULL OR m.version_label = $1::text)
     ORDER BY r.asof DESC, aos.id DESC LIMIT 1`,
  params: ["v5"],
};
const NEWEST_PORTFOLIO_PURPOSE = "Find the newest portfolio_backtests artifact, optionally of one methodology version, with its run and vintage, without reading a payload (issue 1767).";
const newestPortfolio = registerQuery({
  role: "rm_app",
  object: "analytics_output_snapshots",
  privileges: ["SELECT"],
  site: "src/analytics/report/projections:fetchNewestPortfolioBacktests",
  purpose: NEWEST_PORTFOLIO_PURPOSE,
  callers: ["src/api/routes/dashboards"],
  probe: NEWEST_PORTFOLIO_PROBE,
});
const newestPortfolioRuns = registerQuery({
  role: "rm_app",
  object: "analytics_ledger_runs",
  privileges: ["SELECT"],
  site: "src/analytics/report/projections:fetchNewestPortfolioBacktests.runs",
  purpose: NEWEST_PORTFOLIO_PURPOSE,
  callers: ["src/api/routes/dashboards"],
  probe: NEWEST_PORTFOLIO_PROBE,
});
const newestPortfolioMethodology = registerQuery({
  role: "rm_app",
  object: "analytics_ledger_methodology_versions",
  privileges: ["SELECT"],
  site: "src/analytics/report/projections:fetchNewestPortfolioBacktests.methodology",
  purpose: NEWEST_PORTFOLIO_PURPOSE,
  callers: ["src/api/routes/dashboards"],
  probe: NEWEST_PORTFOLIO_PROBE,
});
const newestPortfolioVintage = registerQuery({
  role: "rm_app",
  object: "analytics_data_vintages",
  privileges: ["SELECT"],
  site: "src/analytics/report/projections:fetchNewestPortfolioBacktests.vintage",
  purpose: NEWEST_PORTFOLIO_PURPOSE,
  callers: ["src/api/routes/dashboards"],
  probe: NEWEST_PORTFOLIO_PROBE,
});
const portfolioPayload = registerQuery({
  role: "rm_app",
  object: "analytics_output_snapshots",
  privileges: ["SELECT"],
  site: "src/analytics/report/projections:fetchNewestPortfolioBacktests.payload",
  purpose: "Read one portfolio_backtests payload whose checksum is not cached yet (issue 1767).",
  callers: ["src/api/routes/dashboards"],
  probe: { statement: "SELECT payload_bytes FROM analytics_output_snapshots WHERE id = $1::bigint", params: [1] },
});

/** The newest portfolio_backtests artifact: its element and where it was frozen. */
export interface NewestPortfolioBacktests {
  element: PortfolioBacktestsElement;
  checksum: string;
  artifactId: string;
  runId: string;
  vintageId: string | null;
  methodology: string;
}

// Parsed elements by artifact checksum. A few entries: one per version
// filter a reader asks for, and the one before a new run's artifact lands.
const PORTFOLIO_CACHE_ENTRIES = 4;
const portfolioCache = new Map<string, PortfolioBacktestsElement>();
/** How many payloads this process has parsed: the test seam of the checksum cache. */
export const portfolioBacktestsParses = { count: 0 };

/** The newest portfolio_backtests artifact, of `methodology` when named; null when there is none. */
export async function fetchNewestPortfolioBacktests(methodology?: RegimeVersion): Promise<NewestPortfolioBacktests | null> {
  const [row] = await on(sql, newestPortfolio, newestPortfolioRuns, newestPortfolioMethodology, newestPortfolioVintage)<{
    id: string; run_id: string; checksum: string; methodology: string; vintage_id: string | null;
  }>`
    SELECT aos.id::text AS id, aos.run_id::text AS run_id, aos.checksum, m.version_label AS methodology,
           (SELECT v.id::text FROM analytics_data_vintages v WHERE v.run_id = aos.run_id ORDER BY v.id DESC LIMIT 1) AS vintage_id
      FROM analytics_output_snapshots aos JOIN analytics_ledger_runs r ON r.id = aos.run_id
      JOIN analytics_ledger_methodology_versions m ON m.id = r.methodology_version_id
     WHERE aos.artifact_kind = 'portfolio_backtests' AND (${methodology ?? null}::text IS NULL OR m.version_label = ${methodology ?? null}::text)
     ORDER BY r.asof DESC, aos.id DESC LIMIT 1`;
  if (!row) return null;
  const element = await portfolioElement(row, async () =>
    (await on(sql, portfolioPayload)<{ payload_bytes: Uint8Array }>`SELECT payload_bytes FROM analytics_output_snapshots WHERE id = ${row.id}::bigint`)[0]!.payload_bytes);
  return { element, checksum: row.checksum, artifactId: row.id, runId: row.run_id, vintageId: row.vintage_id, methodology: row.methodology };
}

// The artifact's parsed element, from the checksum cache, or read with
// `payload` and parsed once.
async function portfolioElement(row: { checksum: string }, payload: () => Promise<Uint8Array>): Promise<PortfolioBacktestsElement> {
  let element = portfolioCache.get(row.checksum);
  if (element === undefined) {
    const rows = JSON.parse(new TextDecoder().decode(await payload())) as PortfolioBacktestsElement[];
    portfolioBacktestsParses.count++;
    element = rows[0]!;
    portfolioCache.set(row.checksum, element);
    while (portfolioCache.size > PORTFOLIO_CACHE_ENTRIES) portfolioCache.delete(portfolioCache.keys().next().value!);
  }
  return element;
}

// ─── the covariance as of a day (issue 1834) ──────────────────────────────
// A published session stores its views' expected yearly swing with the
// covariance of the newest portfolio_backtests artifact dated on or before the
// session's day (the run's as-of day), the same rule as the optimizer mixes by
// date (issue 1806). Never one from a later day. Read inside the publishing
// transaction, so it takes the transaction's handle.
const SWARM_ADMIN_ROUTE = "src/api/routes/swarm-admin";
const PORTFOLIO_ON_OR_BEFORE_PROBE = {
  statement: `SELECT aos.id::text AS id, aos.checksum, r.asof::text AS asof
      FROM analytics_output_snapshots aos JOIN analytics_ledger_runs r ON r.id = aos.run_id
     WHERE aos.artifact_kind = 'portfolio_backtests' AND r.asof <= $1::date
     ORDER BY r.asof DESC, aos.id DESC LIMIT 1`,
  params: ["2026-01-01"],
};
const PORTFOLIO_ON_OR_BEFORE_PURPOSE = "Find the newest portfolio_backtests artifact dated on or before a session's day, for the swing a published session stores (issue 1834).";
const portfolioOnOrBefore = registerQuery({
  role: "rm_app",
  object: "analytics_output_snapshots",
  privileges: ["SELECT"],
  site: "src/analytics/report/projections:fetchPortfolioBacktestsOnOrBefore",
  purpose: PORTFOLIO_ON_OR_BEFORE_PURPOSE,
  callers: [SWARM_ADMIN_ROUTE],
  probe: PORTFOLIO_ON_OR_BEFORE_PROBE,
});
const portfolioOnOrBeforeRuns = registerQuery({
  role: "rm_app",
  object: "analytics_ledger_runs",
  privileges: ["SELECT"],
  site: "src/analytics/report/projections:fetchPortfolioBacktestsOnOrBefore.runs",
  purpose: PORTFOLIO_ON_OR_BEFORE_PURPOSE,
  callers: [SWARM_ADMIN_ROUTE],
  probe: PORTFOLIO_ON_OR_BEFORE_PROBE,
});
const portfolioOnOrBeforePayload = registerQuery({
  role: "rm_app",
  object: "analytics_output_snapshots",
  privileges: ["SELECT"],
  site: "src/analytics/report/projections:fetchPortfolioBacktestsOnOrBefore.payload",
  purpose: "Read the portfolio_backtests payload a publishing session takes its covariance from, when its checksum is not cached yet (issue 1834).",
  callers: [SWARM_ADMIN_ROUTE],
  probe: { statement: "SELECT payload_bytes FROM analytics_output_snapshots WHERE id = $1::bigint", params: [1] },
});

/**
 * The newest portfolio_backtests artifact dated (its run's as-of day) on or
 * before `day`, and that date; null when there is none.
 */
export async function fetchPortfolioBacktestsOnOrBefore(
  day: string,
  h: DbHandle = sql,
): Promise<{ element: PortfolioBacktestsElement; asof: string } | null> {
  const [row] = await on(h, portfolioOnOrBefore, portfolioOnOrBeforeRuns)<{ id: string; checksum: string; asof: string }>`
    SELECT aos.id::text AS id, aos.checksum, r.asof::text AS asof
      FROM analytics_output_snapshots aos JOIN analytics_ledger_runs r ON r.id = aos.run_id
     WHERE aos.artifact_kind = 'portfolio_backtests' AND r.asof <= ${day}::date
     ORDER BY r.asof DESC, aos.id DESC LIMIT 1`;
  if (!row) return null;
  const element = await portfolioElement(row, async () =>
    (await on(h, portfolioOnOrBeforePayload)<{ payload_bytes: Uint8Array }>`SELECT payload_bytes FROM analytics_output_snapshots WHERE id = ${row.id}::bigint`)[0]!.payload_bytes);
  return { element, asof: row.asof };
}
