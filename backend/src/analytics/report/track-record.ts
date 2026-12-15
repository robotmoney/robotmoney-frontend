// The model portfolio's paper track record (issue 1772; analytics requirements
// section 5.8), served by GET /api/swarm/subjects/:id/track-record.
//
// Two daily paper portfolios, recomputed at read time from published sessions,
// their drawn judgements, the record of applied target changes and the price
// archive, with no stored result:
//   swarm-average            moves to each published session's swarm average.
//   swarm-average-on-update  moves to a session's swarm average only when the
//                            drawn judgement advised Update
//                            (release_safety.release is `safe`).
// Both start at 100 on TRACK_RECORD_START on the targets in force that day.
// Beside them (issue 1812) it serves the targets in force themselves, moving
// to each applied target change from the day it takes effect, and two held
// benchmarks over the same days: the S&P 500 and 3-month T-bills.
// Sessions dated before it are left out. A session's weights are known on the
// UTC day it was published and trade at the next day's close at the earliest.
//
// NO PORTFOLIO MATH HERE (D57): trackRecordSeries in the analyst SDK values
// each schedule. This module only reads the rows and builds the schedules.
// It lives in report/ because it reads the database: the analytics persistence
// boundary (issue 106, backend/tests/analytics-api-boundary.test.ts) lets only
// the API-owned store/, report/ and cutover/ projections hold SQL.
import { sql, type DbHandle } from "../../db/client.ts";
import { on, registerQuery } from "../../db/registry.ts";
import { PORTFOLIO_PRICE_KEYS, type PortfolioPriceName } from "../portfolio-price-keys.ts";
import {
  TRACK_RECORD_BASE,
  TRACK_RECORD_COST_BPS,
  TRACK_RECORD_METHOD_VERSION,
  TRACK_RECORD_REBALANCE_FREQUENCY,
  TRACK_RECORD_START,
  sleeveHoldings,
  targetsInForceSeries,
  trackRecordBenchmarks,
  trackRecordSeries,
  type BenchmarkFigures,
  type SleeveChange,
  type SleeveWeights,
  type TargetsInForceFigures,
  type TrackRecordFigures,
} from "../../../../packages/analyst-sdk/src/analyze/track-record.ts";
import type { Point } from "../types.ts";

export { TRACK_RECORD_METHOD_VERSION };

/** The one subject with a track record: the model portfolio. */
export const TRACK_RECORD_SUBJECT = "robotmoney-allocation";

export type TrackRecordPortfolioId = "swarm-average" | "swarm-average-on-update";

/** One weight set a portfolio moved to: the date it was known, the session that set it (null for the starting targets), sleeve id to fraction. */
export interface TrackRecordTarget {
  date: string;
  sessionId: string | null;
  weights: SleeveWeights;
}

export interface TrackRecordPortfolio extends TrackRecordFigures {
  id: TrackRecordPortfolioId;
  asof: string;
  methodVersion: string;
  targets: TrackRecordTarget[];
}

/** The targets in force (issue 1812): the starting targets, then each applied change by the day it took effect. */
export interface TrackRecordTargetsInForce extends TargetsInForceFigures {
  asof: string;
  methodVersion: string;
  targets: { date: string; weights: SleeveWeights }[];
}

export interface TrackRecord {
  subjectId: string;
  start: string;
  asof: string;
  methodVersion: string;
  costBps: number;
  base: number;
  /** How often each series trades back to its targets (issue 1812). */
  rebalanceFrequency: typeof TRACK_RECORD_REBALANCE_FREQUENCY;
  portfolios: TrackRecordPortfolio[];
  targetsInForce: TrackRecordTargetsInForce;
  benchmarks: { sp500: BenchmarkFigures; tbills: BenchmarkFigures };
}

/** The read cannot be served: no targets in force or no price. */
export class TrackRecordUnavailable extends Error {
  override readonly name = "TrackRecordUnavailable";
}

const CALLERS = ["src/api/routes/swarm"];
// Prices are read from a month before the start, so every series has a value
// to carry into the first day (GLD and the S&P 500 skip weekends and holidays).
const PRICE_LOOKBACK_DAYS = 31;

const SESSIONS_PROBE = {
  statement: `SELECT s.id::text AS id, s.date::text AS date,
      ((COALESCE(s.published_at, s.convened_at) AT TIME ZONE 'UTC')::date)::text AS published_on,
      s.swarm_recommendation->'weights' AS weights,
      s.swarm_recommendation->'release_safety'->>'release' AS release,
      (SELECT b.allocation FROM swarm_briefs b WHERE b.session_id = s.id) AS reference_allocation
    FROM swarm_sessions s
    WHERE s.subject_id = $1 AND s.state = 'published' AND s.date >= $2::date
    ORDER BY published_on, s.published_at NULLS FIRST, s.id`,
  params: [TRACK_RECORD_SUBJECT, TRACK_RECORD_START],
} as const;
const readSessions = registerQuery({
  role: "rm_app",
  object: "swarm_sessions",
  privileges: ["SELECT"],
  site: "src/analytics/report/track-record:readSessions",
  purpose: "Read the model portfolio's published sessions from the track record's start: publish day, swarm average and the drawn judgement's advice.",
  callers: CALLERS,
  probe: SESSIONS_PROBE,
});
const readSessionBriefs = registerQuery({
  role: "rm_app",
  object: "swarm_briefs",
  privileges: ["SELECT"],
  site: "src/analytics/report/track-record:readSessions.briefs",
  purpose: "Read the targets in force each session's own brief carried, for the track record's starting weights.",
  callers: CALLERS,
  probe: SESSIONS_PROBE,
});
const readChanges = registerQuery({
  role: "rm_app",
  object: "allocation_target_changes",
  privileges: ["SELECT"],
  site: "src/analytics/report/track-record:readTargetChanges",
  purpose: "Read the record of applied target changes, oldest first, for the targets in force on the track record's start.",
  callers: CALLERS,
  probe: { statement: "SELECT effective_date::text AS effective_date, buckets FROM allocation_target_changes ORDER BY effective_date, id" },
});
const readPrices = registerQuery({
  role: "rm_app",
  object: "source_value_versions",
  privileges: ["SELECT"],
  site: "src/analytics/report/track-record:readPrices",
  purpose: "Read the head value per day of the five series the track record marks with, from a month before its start.",
  callers: CALLERS,
  probe: {
    statement: `SELECT DISTINCT ON (source_key, market_date) source_key, market_date::text AS market_date, value
      FROM source_value_versions
      WHERE source_key = ANY($1::text[]) AND market_date IS NOT NULL AND market_date >= $2::date
      ORDER BY source_key, market_date, knowledge_time DESC, id DESC`,
    params: ["{}", "2026-10-04"],
  },
});

interface SessionRow {
  id: string;
  date: string;
  published_on: string;
  weights: unknown;
  release: string | null;
  reference_allocation: { buckets?: unknown } | null;
}

/** Sleeve id to fraction from a list of {key: id, value: weight} rows; null when the list is not one. */
function sleeveWeights(rows: unknown, key: "bucket" | "id", value: "weight" | "target_weight"): SleeveWeights | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const out: SleeveWeights = {};
  for (const r of rows) {
    const id = (r as Record<string, unknown> | null)?.[key];
    const w = (r as Record<string, unknown> | null)?.[value];
    if (typeof id !== "string" || typeof w !== "number" || !Number.isFinite(w)) return null;
    out[id] = w;
  }
  return sleeveHoldings(out) ? out : null;
}

const dayBefore = (iso: string, days: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

/** Build the model portfolio's track record from the database. Throws TrackRecordUnavailable when no targets or no price can be read. */
export async function getTrackRecord(db: DbHandle = sql): Promise<TrackRecord> {
  const start = TRACK_RECORD_START;
  const sessions = await on(db, readSessions, readSessionBriefs)<SessionRow>`SELECT s.id::text AS id, s.date::text AS date,
      ((COALESCE(s.published_at, s.convened_at) AT TIME ZONE 'UTC')::date)::text AS published_on,
      s.swarm_recommendation->'weights' AS weights,
      s.swarm_recommendation->'release_safety'->>'release' AS release,
      (SELECT b.allocation FROM swarm_briefs b WHERE b.session_id = s.id) AS reference_allocation
    FROM swarm_sessions s
    WHERE s.subject_id = ${TRACK_RECORD_SUBJECT} AND s.state = 'published' AND s.date >= ${start}::date
    ORDER BY published_on, s.published_at NULLS FIRST, s.id`;
  const changes = await on(db, readChanges)<{ effective_date: string; buckets: unknown }>`SELECT effective_date::text AS effective_date, buckets FROM allocation_target_changes ORDER BY effective_date, id`;
  const keys = Object.values(PORTFOLIO_PRICE_KEYS).map((k) => k.storageKey);
  const priceRows = await on(db, readPrices)<{ source_key: string; market_date: string; value: number }>`SELECT DISTINCT ON (source_key, market_date) source_key, market_date::text AS market_date, value
      FROM source_value_versions
      WHERE source_key = ANY(${keys}::text[]) AND market_date IS NOT NULL AND market_date >= ${dayBefore(start, PRICE_LOOKBACK_DAYS)}::date
      ORDER BY source_key, market_date, knowledge_time DESC, id DESC`;

  // The targets in force on the start: the last applied change on or before
  // it; before the record's first entry, the earliest session's own brief;
  // with neither, the record's first entry.
  const recorded = changes.map((c) => ({ date: c.effective_date, weights: sleeveWeights(c.buckets, "id", "target_weight") }));
  const inForce =
    recorded.filter((c) => c.date <= start && c.weights).pop()?.weights ??
    sessions.map((s) => sleeveWeights(s.reference_allocation?.buckets, "id", "target_weight")).find((w) => w) ??
    recorded.find((c) => c.weights)?.weights;
  if (!inForce) throw new TrackRecordUnavailable("no targets in force can be read for the track record's start");

  const prices = { btc: [], eth: [], sp500: [], gld: [], cash: [] } as Record<PortfolioPriceName, Point[]>;
  const nameOf = new Map<string, PortfolioPriceName>(Object.entries(PORTFOLIO_PRICE_KEYS).map(([name, k]) => [k.storageKey, name as PortfolioPriceName]));
  let asof = "";
  for (const r of priceRows) {
    prices[nameOf.get(r.source_key)!].push({ date: r.market_date, value: Number(r.value) });
    if (r.market_date > asof) asof = r.market_date;
  }
  if (!asof) throw new TrackRecordUnavailable("the price archive holds no price for the track record");

  const moves: { session: SessionRow; change: SleeveChange }[] = [];
  for (const s of sessions) {
    const w = sleeveWeights(s.weights, "bucket", "weight");
    if (w) moves.push({ session: s, change: { date: s.published_on, weights: w } });
  }
  const portfolio = (id: TrackRecordPortfolioId, picked: typeof moves): TrackRecordPortfolio => {
    const kept = picked.filter((m) => m.change.date <= asof);
    const figures = trackRecordSeries(inForce, kept.map((m) => m.change), prices, { start, asof });
    const targets = [{ date: start, sessionId: null, weights: inForce }, ...kept.map((m) => ({ date: m.change.date, sessionId: m.session.id, weights: m.change.weights }))];
    return { id, asof, methodVersion: TRACK_RECORD_METHOD_VERSION, ...figures, targets };
  };
  // The targets in force move to each applied change from the day it takes
  // effect, after the start and up to the as-of day.
  const applied = recorded.filter((c): c is { date: string; weights: SleeveWeights } => c.date > start && c.date <= asof && c.weights != null);
  const window = { start, asof };
  const targetsInForce: TrackRecordTargetsInForce = {
    asof,
    methodVersion: TRACK_RECORD_METHOD_VERSION,
    ...targetsInForceSeries(inForce, applied, prices, window),
    targets: [{ date: start, weights: inForce }, ...applied],
  };
  return {
    subjectId: TRACK_RECORD_SUBJECT,
    start,
    asof,
    methodVersion: TRACK_RECORD_METHOD_VERSION,
    costBps: TRACK_RECORD_COST_BPS,
    base: TRACK_RECORD_BASE,
    rebalanceFrequency: TRACK_RECORD_REBALANCE_FREQUENCY,
    portfolios: [
      portfolio("swarm-average", moves),
      portfolio("swarm-average-on-update", moves.filter((m) => m.session.release === "safe")),
    ],
    targetsInForce,
    benchmarks: trackRecordBenchmarks(prices, window),
  };
}
