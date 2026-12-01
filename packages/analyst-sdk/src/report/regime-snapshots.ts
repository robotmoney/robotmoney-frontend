// The regime-snapshots response shaping (issue 1751): stored row → served
// snapshot, the history projection, staleness, and the { latest, history,
// staleness } response. Pure: the backend reads the rows and calls these.
// The served shapes are declared here because the SDK installs alone; a backend
// test asserts they and the contract package's shapes are assignable both ways.
import type { CorrelationsPayload } from "../analyze/correlations.ts";
import { isRegimeVersion, REGIME_COMPOSITE_NORMALISATION, REGIME_MISSING_PANEL, REGIME_PUBLISHED_PANELS } from "../analyze/regime-versions.ts";
import { panelMean } from "../engine/combine.ts";
import { SNAPSHOT_COLUMNS, type SnapshotColumn } from "./snapshot-columns.ts";

export type AnalyticsProvenance = "live" | "hermetic" | "fixture" | "seed";

// One enriched per-indicator object inside a RegimeSnapshot (asof row).
export interface RegimeIndicator {
  id: string;
  name: string;
  panel: "macro" | "onchain" | "factor";
  source?: string;
  source_url?: string | null;
  description?: string | null;
  sign?: number;
  transform?: string;
  unit?: string | null;
  raw_value: number | null;
  raw_date: string | null;
  transformed_value: number | null;
  percentile: number | null;
  signed_percentile: number | null;
  panel_weight: number | null;
  forward_fill_age_days: number | null;
  forward_fill_expired: boolean;
  sparkline: (number | null)[];
}

// One dated equity point, and one strategy's metrics, as served.
export interface ServedEquityPoint {
  date: string;
  value: number;
}
export interface ServedBacktestMetrics {
  final_value: number | null;
  cagr: number | null;
  cagr_in_sample: number | null;
  cagr_out_sample: number | null;
  sharpe: number | null;
  max_drawdown: number | null;
  transitions: number;
  n_days: number;
  start_date: string;
  end_date: string;
  equity_curve: ServedEquityPoint[];
}

export interface RegimeSnapshot {
  date: string;
  /** The composite: the 1/n mean of the included panel indices (issue 1798). */
  composite: number | null;
  /** The composite's mid-rank among every kept mean since inception, the series the label is cut on (v5); null under v3 and v4. */
  compositeRank: number | null;
  compositePercentile: number | null;
  regime: string | null;
  macroRegime: string | null;
  onchainRegime: string | null;
  factorRegime: string | null;
  macroIndex?: number | null;
  onchainIndex?: number | null;
  factorIndex?: number | null;
  macroPercentile?: number | null;
  onchainPercentile?: number | null;
  factorPercentile?: number | null;
  panelWeights?: Record<string, Record<string, number> | string | null> | null;
  version?: string | null;
  source?: AnalyticsProvenance | null;
  percentiles: Record<string, number>;
  // Rich per-indicator objects on the asof row; [] on historical rows.
  indicators: RegimeIndicator[] | Record<string, unknown>;
  // Asof-only blobs: null on historical rows.
  backtest?: Record<string, Record<string, ServedBacktestMetrics>> | null;
  correlations?: CorrelationsPayload | null;
  panels?: string[] | null;
  bucketThresholds?: { risk_off: number; risk_on: number } | null;
  extras?: Record<string, ServedEquityPoint[]> | null;
}

// A RegimeSnapshot as it appears in the response's `history` array (issue #866a).
export type RegimeHistoryPoint = Omit<RegimeSnapshot, "backtest" | "correlations" | "indicators" | "percentiles">;

// A stored row as rowToSnapshot reads it: one key per SNAPSHOT_COLUMNS entry,
// before servedComposite (a v5 row's `composite` cell still holds the rank).
export type StoredRegimeSnapshot = Omit<RegimeSnapshot, "compositeRank">;

// ─── The served composite (issue 1798) ───────────────────────────────────────
// A v5 row stores the composite's since-inception rank in its `composite`
// cell (D96 item 4; no artifact byte changes). Every reader of a stored row
// serves two figures instead: `composite`, the 1/n mean of the row's included
// panel indices (panelMean under the version's missing-panel rule, over the
// panels its published runs averaged, in order: the exact numbers the kept
// record averaged, so the mean is bit-identical to its `composite`), and
// `compositeRank`, the stored cell. A v3 or v4 row's `composite` is already
// the mean: it is served as is, with compositeRank null.

/** The two composite figures a stored row is served with. */
export interface ServedComposite {
  composite: number | null;
  compositeRank: number | null;
}

/** What servedComposite reads of a stored row. */
export interface StoredCompositeCells {
  version?: string | null;
  composite: number | null;
  macroIndex?: number | null;
  onchainIndex?: number | null;
  factorIndex?: number | null;
}

/** Whether a version's stored `composite` cell holds the composite's rank (composite normalisation "percentile": v5). */
export function storesCompositeRank(version: unknown): boolean {
  return isRegimeVersion(version) && REGIME_COMPOSITE_NORMALISATION[version] === "percentile";
}

/** The served composite and compositeRank of one stored row (issue 1798). */
export function servedComposite(row: StoredCompositeCells): ServedComposite {
  const version = row.version;
  if (!isRegimeVersion(version) || !storesCompositeRank(version)) return { composite: row.composite, compositeRank: null };
  const cells: Record<string, number | null | undefined> = { macro: row.macroIndex, onchain: row.onchainIndex, factor: row.factorIndex };
  const indices = REGIME_PUBLISHED_PANELS[version].map((p) => {
    const v = cells[p];
    return typeof v === "number" ? v : NaN;
  });
  const mean = panelMean(indices, REGIME_MISSING_PANEL[version]);
  return { composite: Number.isFinite(mean) ? mean : null, compositeRank: row.composite };
}

/**
 * A stored snapshot as served: servedComposite applied once, compositeRank
 * placed right after `composite`. A snapshot that already has compositeRank is
 * returned as is.
 */
export function servedSnapshot<T extends StoredRegimeSnapshot>(s: T): T & { compositeRank: number | null } {
  if ((s as { compositeRank?: unknown }).compositeRank !== undefined) return s as T & { compositeRank: number | null };
  const served = servedComposite(s);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (k !== "composite") out[k] = v;
    else {
      out.composite = served.composite;
      out.compositeRank = served.compositeRank;
    }
  }
  return out as T & { compositeRank: number | null };
}

// Postgres hands numerics back as text; coerce to number|null. `null`/undefined
// stay null so the DTO's nullable panel fields are honest.
export const num = (v: unknown): number | null => (v == null ? null : Number(v));

// A stored row (snake_case columns, as Postgres returns them) to the served
// snapshot: one key per SNAPSHOT_COLUMNS entry, in its order (issue 1765). A
// number cell goes through num(), a date to its YYYY-MM-DD day, a label as read,
// and any other empty cell to the column's empty value (null, {} or [], fresh
// for each row). The dashboard-level blobs carry data only on the as-of row.
export function rowToSnapshot(r: any): StoredRegimeSnapshot {
  const out: Record<string, unknown> = {};
  for (const c of SNAPSHOT_COLUMNS) {
    const v = r[c.column];
    if (c.kind === "date") out[c.key] = typeof v === "string" ? v : new Date(v).toISOString().slice(0, 10);
    else if (c.kind === "number") out[c.key] = num(v);
    else if (c.kind === "label") out[c.key] = v;
    else out[c.key] = v ?? freshEmpty(c.empty);
  }
  return out as unknown as StoredRegimeSnapshot;
}

const freshEmpty = (empty: SnapshotColumn["empty"]): null | Record<string, never> | never[] => (empty === null ? null : Array.isArray(empty) ? [] : {});

// A history row does not need the fields that only ever carry data on the
// asof/latest row (`backtest`, `correlations`, `indicators` — the DB columns
// behind all three are NULL on every non-asof row, so this is a type-safety
// and wire-cleanliness fix more than a byte one) plus one that IS genuinely
// per-row but that no consumer reads off a history entry (`percentiles`, the
// real weight: ~510 bytes/row). Verified against every history-row field
// access in frontend/, scripts/, mcp/, evals/ and backend/.
// `computeRegimeSnapshotStaleness` reads `latest.indicators`, never a
// history row's, so dropping `indicators` here cannot affect staleness
// either way (issue #866a).
//
// Shared by BOTH producers of this DTO (fetchRegimeSnapshots over Postgres
// rows, and regime-eq-map.ts's mapEqSnapshotToDto over eq-snapshot rows) so
// the live endpoint and the Playwright stub project history identically —
// the parity this file's header promises, enforced by construction rather
// than by two call sites staying in sync by hand.
export function forHistory<T extends StoredRegimeSnapshot>(s: T): Omit<T, "backtest" | "correlations" | "indicators" | "percentiles"> {
  const { backtest: _backtest, correlations: _correlations, indicators: _indicators, percentiles: _percentiles, ...rest } = s;
  return rest;
}

// ─── Freshness / staleness ───────────────────────────────────────────────────
// The regime pipeline forward-fills its date axis to `asof=today` on EVERY run
// (analytics/index.ts) REGARDLESS of whether the underlying indicator sources
// actually produced a new observation — a symbol whose upstream feed silently
// stopped updating still gets carried forward under today's date. So the
// snapshot's own `date` column can NEVER be used to detect staleness (issue
// #398): it reads "fresh" indefinitely as long as the pipeline job keeps
// running on schedule, even when the real data it's forward-filling from is
// frozen. The symptom is otherwise silent because the frontend faithfully
// renders whatever history[] it receives.
//
// The fix: derive freshness from the REAL observation dates already carried on
// each rich per-indicator object (`indicators[].raw_date`, `indicators[].panel`
// — report/indicator-rows.ts buildRichIndicators, sourced from the persisted
// `raw_indicator_history` floor), never from the row's own `date`/write time.
// This mirrors the `stale:true` honesty convention already used by
// token-metrics / wallet-balances, so the API and UI can flag it loudly
// instead of serving frozen data as current.
//
// Threshold: 3 days. Daily EOD data can legitimately be 1 day old (today's close
// not yet settled) and up to ~2 over a weekend; >3 days means no real
// observation has landed.
export const REGIME_STALE_THRESHOLD_DAYS = 3;

export interface RegimeStaleness {
  asof: string | null; // the gating REAL observation date (see overallObservationDate) — NEVER the pipeline's forward-filled snapshot `date`, YYYY-MM-DD
  serverDate: string; // the "today" (UTC) the age was measured against
  ageDays: number | null; // whole days from asof → serverDate; null when no data
  stale: boolean; // ageDays == null (no data) OR ageDays > thresholdDays
  thresholdDays: number;
  // Per-panel newest REAL raw observation date, so a `stale` verdict is
  // explainable (issue #398 AC2) without the caller re-deriving it from the
  // full `indicators` array. Empty `{}` for callers that don't provide
  // per-indicator data (e.g. a bare asof string via computeRegimeStaleness).
  panelObservationDates: Record<string, string | null>;
}

// Pure: given a gating observation date and the server's "today" (both
// YYYY-MM-DD, UTC), classify freshness. No data at all is treated as stale (a
// deployment serving zero real observations is not fresh). Unparseable dates
// → stale. `panelObservationDates` is passed through as-is (defaults to `{}`)
// so panel-aware callers (computeRegimeSnapshotStaleness) can attach the
// explanatory per-panel breakdown while non-panel callers (e.g. the research
// pipeline run-freshness check in api/routes/admin.ts, which has a single
// `asof` and no panel concept) are unaffected.
export function computeRegimeStaleness(
  asof: string | null,
  serverDate: string,
  thresholdDays: number = REGIME_STALE_THRESHOLD_DAYS,
  panelObservationDates: Record<string, string | null> = {},
): RegimeStaleness {
  if (!asof) return { asof: null, serverDate, ageDays: null, stale: true, thresholdDays, panelObservationDates };
  const a = Date.parse(`${asof}T00:00:00Z`);
  const t = Date.parse(`${serverDate}T00:00:00Z`);
  const ageDays =
    Number.isFinite(a) && Number.isFinite(t) ? Math.round((t - a) / 86_400_000) : null;
  const stale = ageDays == null || ageDays > thresholdDays;
  return { asof, serverDate, ageDays, stale, thresholdDays, panelObservationDates };
}

function isIsoDateString(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

// Per-panel newest REAL raw observation date, derived from the asof
// snapshot's rich `indicators` array (each `{panel, raw_date, ...}`). An
// indicator with a missing/invalid `raw_date` never counts toward its panel's
// freshness — fail-closed, it can't make a panel look fresher than the real
// data backing it. `indicators` is `unknown` because it comes straight off a
// Postgres jsonb column / a bare HTTP response body, not a trusted type.
export function panelObservationDates(indicators: unknown): Record<string, string | null> {
  const byPanel: Record<string, string | null> = {};
  if (!Array.isArray(indicators)) return byPanel;
  for (const raw of indicators) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const ind = raw as Record<string, unknown>;
    const panel = typeof ind.panel === "string" ? ind.panel : null;
    if (!panel) continue;
    if (!(panel in byPanel)) byPanel[panel] = null;
    if (isIsoDateString(ind.raw_date)) {
      const d = ind.raw_date;
      const cur = byPanel[panel];
      if (cur == null || d > cur) byPanel[panel] = d;
    }
  }
  return byPanel;
}

// The single date that gates OVERALL regime freshness: the OLDEST of each
// panel's newest real observation. Deliberately NOT the newest date found
// anywhere — picking the freshest date across all panels would let one
// panel's silently-frozen data source hide behind another panel that's still
// updating, which is exactly the failure mode issue #398 exists to catch. A
// panel with zero valid observation dates (empty indicators / all
// missing-or-invalid raw_date) fails the whole snapshot closed by forcing the
// gating date to null (→ stale, see computeRegimeStaleness).
export function overallObservationDate(byPanel: Record<string, string | null>): string | null {
  const dates = Object.values(byPanel);
  if (dates.length === 0) return null;
  let min: string | null = null;
  for (const d of dates) {
    if (d == null) return null; // any panel missing a real observation date fails closed
    if (min == null || d < min) min = d;
  }
  return min;
}

// Regime-snapshot-specific staleness: derives the gating `asof` from the asof
// row's rich `indicators` (max real raw_date per panel, oldest-panel-wins
// overall) instead of accepting a pre-computed date. This is what
// fetchRegimeSnapshots / the admin overview call, replacing the old
// `computeRegimeStaleness(snapshotRow.date, today)` call that measured the
// pipeline's forward-filled write date instead of real observations.
export function computeRegimeSnapshotStaleness(
  indicators: unknown,
  serverDate: string,
  thresholdDays: number = REGIME_STALE_THRESHOLD_DAYS,
): RegimeStaleness {
  const byPanel = panelObservationDates(indicators);
  const asof = overallObservationDate(byPanel);
  return computeRegimeStaleness(asof, serverDate, thresholdDays, byPanel);
}

// The pure part of GET /api/dashboards/regime-snapshots: `full` is the served
// window, oldest first. `latest` keeps every field except backtest, which the
// caller opts into (issue #866b); history rows are projected via forHistory
// (issue #866a), so `latest` and `history[-1]` are separate objects. Every
// row is served through servedSnapshot (issue 1798): `composite` is the panel
// mean and `compositeRank` the rank under v5.
export function shapeRegimeSnapshots(
  stored: readonly StoredRegimeSnapshot[],
  serverDate: string,
  includeBacktest = false,
): { latest: RegimeSnapshot | null; history: RegimeHistoryPoint[]; staleness: RegimeStaleness } {
  const full = stored.map(servedSnapshot);
  const latestFull = full.length ? full[full.length - 1]! : null;
  const staleness = computeRegimeSnapshotStaleness(latestFull?.indicators ?? null, serverDate);
  const latest = latestFull && !includeBacktest ? { ...latestFull, backtest: null } : latestFull;
  return { latest, history: full.map(forHistory), staleness };
}
