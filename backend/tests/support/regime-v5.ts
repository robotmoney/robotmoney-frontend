// Issue 1753: the shared harness of the methodology v5 backend tests
// (tests/regime-v5-ledger.test.ts, tests/regime-v5-sdk-equivalence.test.ts,
// tests/api/regime-snapshots.test.ts). It drives the production orchestrator
// over the real persistence (the ledger, the vintage, the terminal package)
// with the committed-input fixture source, plus the five collected series
// v5's derived indicators read. Those five are deterministic series built on
// the fixture's own dates: no network, and nothing is skipped.
import { sql } from "../../src/db/client.ts";
import { runAnalytics } from "../../src/analytics/index.ts";
import { directAnalyticsPersistence } from "../../src/analytics/store/direct.ts";
import { noopTelemetrySink } from "../../src/analytics/telemetry.ts";
import type { AnalyticsPersistence } from "../../src/analytics/persistence.ts";
import type { RegimeVersion } from "../../src/analytics/analyze/regime-versions.ts";
import type { Point, RawIndicatorHistory } from "../../src/analytics/types.ts";
import { ASOF, baseObservations, liveOn, poisonedSource, type Observations, type PoisonedSource } from "./committed-inputs.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { captureSourceAcquisition } from "../../src/analytics/source-ledger.ts";
import type { ModelPortfolioCollection } from "../../src/analytics/access/data-source.ts";
import type { PortfolioBacktestsStageInput } from "../../src/analytics/portfolio-backtests.ts";
import { hermeticDataSource } from "../../src/analytics/access/hermetic-source.ts";
import { STORED_UNDER } from "../../src/analytics/extras.ts";
import { readFixture, readSupplementaryInputs, servingInputs, servingRuns } from "../../../packages/analyst-sdk/tests/support/lex-golden.ts";

export { ASOF };

const DAY_MS = 86_400_000;
export const addDays = (iso: string, n: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** Three consecutive as-of days ending on the fixture's last day. */
export const DAYS: readonly [string, string, string] = [addDays(ASOF, -2), addDays(ASOF, -1), ASOF];

export const FIVE = ["FED_SURPLUS_MONTHLY", "US_GDP", "CBOE_VIX3M", "CBOE_SKEW", "SPX_VOLUME"] as const;
export const FIVE_KEYS: readonly string[] = FIVE.map((id) => `raw_indicator_history:${id}`);

/** The five collected series, on the fixture's own dates. */
export function fiveSeries(base: Observations): Record<(typeof FIVE)[number], Point[]> {
  const vix = base.registry["VIX"]!;
  const months: Point[] = [];
  for (let k = 0; ; k++) {
    const date = `${2020 + Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, "0")}-01`;
    if (date > ASOF) break;
    months.push({ date, value: -(150_000 + Math.round(40_000 * Math.sin(k / 5)) + 900 * k) });
  }
  const quarters: Point[] = [];
  for (let k = 0; ; k++) {
    const date = `${2019 + Math.floor(k / 4)}-${String((k % 4) * 3 + 1).padStart(2, "0")}-01`;
    if (date > ASOF) break;
    quarters.push({ date, value: 21_000 + 310 * k });
  }
  return {
    FED_SURPLUS_MONTHLY: months,
    US_GDP: quarters,
    CBOE_VIX3M: vix.map((p, i) => ({ date: p.date, value: Number((p.value * (1.06 + 0.09 * Math.sin(i / 37))).toFixed(4)) })),
    CBOE_SKEW: vix.map((p, i) => ({ date: p.date, value: Number((128 + 14 * Math.sin(i / 53) + 3 * Math.cos(i / 7)).toFixed(2)) })),
    SPX_VOLUME: base.extras.spx.map((p, i) => ({ date: p.date, value: 3_000_000_000 + Math.round(900_000_000 * Math.abs(Math.sin(i / 11))) })),
  };
}

/** The base observations with the five collected series in the registry fetch, as production acquires them. */
export async function v5Observations(): Promise<Observations> {
  const base = await baseObservations();
  return { ...base, registry: { ...base.registry, ...fiveSeries(base) } };
}

/** The whole input a run reads, by the name it is acquired under: what the SDK is given for the same inputs. */
export function sdkInput(obs: Observations): RawIndicatorHistory {
  return { ...obs.registry, SPX: obs.extras.spx, ETH: obs.extras.eth, TBILL3M: obs.extras.tbill3m };
}

export interface LedgerRun {
  runId: string;
  results: Record<string, any>;
}

/**
 * One regime run of `version` (default v4, the newest version frozen on the
 * main kind; issue 1791: the served v5 is named) for `asof`, live on that day,
 * through the real persistence. `source` acquires through the production
 * capture path, so the run computes from the ledger.
 */
export async function runRegime(asof: string, source: PoisonedSource, version: RegimeVersion = "v4", persistence: AnalyticsPersistence = directAnalyticsPersistence): Promise<LedgerRun> {
  const results = await runAnalytics(asof, "regime", source, persistence, noopTelemetrySink, undefined, version, liveOn(asof));
  const ledger = (results as { __runLedger?: { runId: string } }).__runLedger!;
  return { runId: ledger.runId, results };
}

/** A fixture source for one run: it never poisons (two runs of a tick may share it). */
export const sourceFor = (obs: Observations): PoisonedSource => poisonedSource(obs, 99);

/** The frozen artifact of one kind for a run: its text, and its rows. null when the run froze none of that kind. */
export async function artifact(runId: string, kind: string): Promise<{ id: string; text: string; rows: Record<string, any>[]; naturalKeys: string[] | null } | null> {
  const [row] = await sql<{ id: string; payload_bytes: Uint8Array; natural_keys: string[] | null }[]>`
    SELECT id::text AS id, payload_bytes, natural_keys FROM analytics_output_snapshots WHERE run_id = ${runId}::bigint AND artifact_kind = ${kind}`;
  if (!row) return null;
  const text = new TextDecoder().decode(row.payload_bytes);
  return { id: row.id, text, rows: JSON.parse(text) as Record<string, any>[], naturalKeys: row.natural_keys };
}

/** Every artifact kind a run froze, sorted. */
export async function artifactKinds(runId: string): Promise<string[]> {
  const rows = await sql<{ artifact_kind: string }[]>`SELECT artifact_kind FROM analytics_output_snapshots WHERE run_id = ${runId}::bigint ORDER BY artifact_kind`;
  return rows.map((r) => r.artifact_kind);
}

/** The regime_snapshots table as text, every column of every row in date order. */
export async function regimeTable(): Promise<string> {
  const rows = await sql`SELECT * FROM regime_snapshots ORDER BY date`;
  return JSON.stringify(rows);
}

// Issue 1767: the portfolio backtests' own prices. BTC-USD and GLD are the
// closes of issue 1766's committed optimizers-page fixture (csv-backups backup
// 2026-11-17T000000Z), cut at the fixture's last as-of day, so no value is
// dated after a run's day.
const OPTIMIZERS_PRICES = join(import.meta.dir, "../../../packages/analyst-sdk/tests/fixtures/optimizers-page/prices.json");

/** The fixture's BTC-USD and GLD closes, up to `asof`. */
export function portfolioPrices(asof: string = PORTFOLIO_ASOF): { btc: Point[]; gld: Point[] } {
  const p = JSON.parse(readFileSync(OPTIMIZERS_PRICES, "utf8")) as { keys: Record<string, string>; series: Record<string, [string, number][]> };
  const of = (id: string): Point[] => p.series[p.keys[id]!]!.filter(([d]) => d <= asof).map(([date, value]) => ({ date, value }));
  return { btc: of("btc"), gld: of("gld") };
}

// The portfolio backtests measure every curve over trailing 60 months, so
// their ledger tests need inputs whose v5 labels start years before the as-of
// day: the committed-input fixture above starts in 2022. These are the inputs
// of issue 1753's committed lex-equity-golden fixture (every serving run's
// series, merged by date, and the five supplementary series), from 2012 on,
// whose v5 labels start in 2018 as the golden's do. Its last day is
// 2026-11-16, the optimizers-page fixture's.
export const PORTFOLIO_ASOF = "2026-11-16";
/** Three consecutive as-of days ending on PORTFOLIO_ASOF. */
export const PORTFOLIO_DAYS: readonly [string, string, string] = [addDays(PORTFOLIO_ASOF, -2), addDays(PORTFOLIO_ASOF, -1), PORTFOLIO_ASOF];
const LONG_FROM = "2012-01-01";
const EXTRA_INPUTS = { SPX: "spx", ETH: "eth", TBILL3M: "tbill3m" } as const;

/** Observations from the lex-equity-golden fixture: the registry and the five collected series, and the backtest extras. */
export async function longObservations(): Promise<Observations> {
  const fixture = readFixture();
  const merged: Record<string, Map<string, number>> = {};
  for (const { history } of servingInputs(fixture, servingRuns(fixture.runs).serving)) {
    for (const [id, pts] of Object.entries(history)) {
      const m = (merged[id] ??= new Map());
      for (const p of pts) m.set(p.date, p.value);
    }
  }
  const series = (m: Map<string, number>): Point[] =>
    [...m].filter(([d]) => d >= LONG_FROM && d <= PORTFOLIO_ASOF).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, value]) => ({ date, value }));
  const registry: RawIndicatorHistory = {};
  const extras = { spx: [] as Point[], eth: [] as Point[], tbill3m: [] as Point[] };
  for (const [id, m] of Object.entries(merged)) {
    if (Object.hasOwn(STORED_UNDER, id)) continue;
    if (Object.hasOwn(EXTRA_INPUTS, id)) extras[EXTRA_INPUTS[id as keyof typeof EXTRA_INPUTS]] = series(m);
    else registry[id] = series(m);
  }
  // The five collected series; the VIX_TERM denominator is the stored yahoo:^VIX stream on the platform.
  for (const [id, pts] of Object.entries(readSupplementaryInputs())) {
    if (id === "VIX_TERM_DENOMINATOR") continue;
    registry[id] = series(new Map(pts.map((p) => [p.date, p.value])));
  }
  const r = await hermeticDataSource.fetchResearchInputs(PORTFOLIO_ASOF);
  return { registry, mna: r.mna, extras, research: { btc: r.btc, qqq: r.qqq, spy: r.spy, rsp: r.rsp, top7: r.top7, margin: r.margin, conf: r.conf } };
}

/**
 * A fixture source for the regime ticks of the portfolio backtests: sourceFor
 * plus the two acquisitions the live source makes, each through the
 * production capture path. research:BTC-USD under the research collector's
 * provider and cache identity, requested by the run id extract passes, and
 * yahoo:GLD as the model-portfolio inventory collects it. `btc: false` drops
 * the BTC-USD acquisition, as a failed fetch does.
 */
export function portfolioSourceFor(obs: Observations, opts: { btc?: boolean } = {}): PoisonedSource {
  const source = sourceFor(obs);
  const { btc, gld } = portfolioPrices();
  source.fetchPortfolioInputs = async (_logger, sink, requestedByRunId) => {
    if (opts.btc === false) return { btc: [] };
    const pts = await captureSourceAcquisition(
      { provider: "yahoo", sourceKey: "research:BTC-USD", parserVersion: "yahoo:1", cacheIdentity: "BTC-USD:2016-01-01", requestedByRunId },
      sink!,
      async () => btc.map((x) => ({ ...x })),
    );
    return { btc: pts };
  };
  source.collectModelPortfolioInputs = async (_logger, sink, requestedByRunId): Promise<ModelPortfolioCollection[]> => {
    const pts = await captureSourceAcquisition(
      { provider: "yahoo", sourceKey: "yahoo:GLD", parserVersion: "yahoo:1", cacheIdentity: "GLD:2016-01-01", requestedByRunId },
      sink!,
      async () => gld.map((x) => ({ ...x })),
    );
    return [{ id: "GLD", storageKey: "yahoo:GLD", rows: pts.length, limitations: [], error: null }];
  };
  return source;
}

/** The portfolio_backtests artifact of a run: its id, checksum, bytes and parsed rows; null when it froze none. */
export async function portfolioArtifact(runId: string): Promise<{ id: string; checksum: string; text: string; rows: Record<string, any>[]; naturalKeys: string[] | null } | null> {
  const [row] = await sql<{ id: string; checksum: string; payload_bytes: Uint8Array; natural_keys: string[] | null }[]>`
    SELECT id::text AS id, checksum, payload_bytes, natural_keys FROM analytics_output_snapshots WHERE run_id = ${runId}::bigint AND artifact_kind = 'portfolio_backtests'`;
  if (!row) return null;
  const text = new TextDecoder().decode(row.payload_bytes);
  return { id: row.id, checksum: row.checksum, text, rows: JSON.parse(text) as Record<string, any>[], naturalKeys: row.natural_keys };
}

const LEX_GOLDEN = join(import.meta.dir, "../../../packages/analyst-sdk/tests/fixtures/lex-equity-golden/outputs.json");

/** The portfolio backtests stage's input from issue 1766's optimizers-page fixture: the golden's v5 labels on a full daily axis and the five stored price series. */
export function optimizersFixtureInput(): PortfolioBacktestsStageInput {
  const prices = JSON.parse(readFileSync(OPTIMIZERS_PRICES, "utf8")) as { keys: Record<string, string>; series: Record<string, [string, number][]> };
  const series = (id: string): Point[] => prices.series[prices.keys[id]!]!.map(([date, value]) => ({ date, value }));
  const golden = JSON.parse(readFileSync(LEX_GOLDEN, "utf8")) as {
    dates: string[];
    composite: { value: (number | null)[]; regime: (string | null)[] };
    panels: Record<string, { regime: (string | null)[] }>;
  };
  const at = new Map(golden.dates.map((d, i) => [d, i]));
  const dateAxis: string[] = [];
  for (let t = Date.parse(`${golden.dates[0]}T00:00:00Z`); t <= Date.parse(`${golden.dates.at(-1)}T00:00:00Z`); t += 86_400_000) dateAxis.push(new Date(t).toISOString().slice(0, 10));
  const on = <T>(s: (T | null)[]) => dateAxis.map((d) => (at.has(d) ? (s[at.get(d)!] ?? null) : null));
  return {
    methodology: "v5",
    dateAxis,
    regime: on(golden.composite.regime),
    composite: on(golden.composite.value).map((v) => (v === null ? NaN : v)),
    panelRegimes: Object.fromEntries(Object.entries(golden.panels).map(([p, s]) => [p, on(s.regime)])),
    prices: { btc: series("btc"), eth: series("eth"), sp500: series("sp500"), gld: series("gld"), cash: series("tbill3m") },
  };
}

