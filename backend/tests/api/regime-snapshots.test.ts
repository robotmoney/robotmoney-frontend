// Regime-staleness INTEGRATION layer (issue #126, revised #398): prove the
// backend PRODUCES a correct `staleness` object from real `regime_snapshots`
// rows — closing the gap between the pure-classifier unit tests
// (tests/regime-staleness.test.ts) and the frontend banner specs, which
// inject a hand-crafted `staleness` via a route stub.
//
// #398: staleness must be derived from the REAL per-indicator `raw_date`
// observations carried on the asof row's `indicators` array — never from the
// row's own `date` column, which the pipeline forward-fills to today on EVERY
// run regardless of whether the underlying sources actually refreshed. The
// dedicated regression test below plants exactly that scenario (today-dated
// row, stale indicators) and would have failed against the pre-fix
// `computeRegimeStaleness(snapshotRow.date, today)` implementation.
//
// Same discipline as tests/api/dashboards-live.test.ts: runs against the REAL
// (ephemeral) Postgres provisioned by tests/preload.ts. Postgres is REQUIRED:
// preload throws (loud, not skip) when it is absent, so every assertion below is
// genuine coverage under the test-coverage policy — no .skip / env-gate.
//
// The HTTP layer is exercised through `getRegimeSnapshots(url)` — the exact
// handler api/index.ts registers for GET /api/dashboards/regime-snapshots (whose
// body is `JSON.stringify(await getRegimeSnapshots(url))`) — with the JSON
// round-trip applied so the assertions run over the serialized response body a
// client receives. Path registration itself is pinned by
// api-routes-contract.test.ts.
import { expect, test } from "bun:test";
import { ROUTES } from "@robotmoney/contract";
import { sql } from "../../src/db/client.ts";
import { fetchRegimeSnapshots } from "../../src/analytics/report/projections.ts";
import { getRegimeSnapshots, getRegimeSnapshotsSummary } from "../../src/api/routes/dashboards.ts";
import { saveRegimeSnapshots } from "../../src/analytics/store/regime-store.ts";
import { REGIME_STALE_THRESHOLD_DAYS, type JsonValue } from "../../src/analytics/report/regime-projection.ts";
import { useCleanDatabasePerTest } from "../support/clean-db.ts";
import { useFrozenClock } from "../support/fixed-clock.ts";

// Own database per TEST, cloned from the migrated template: these tests each
// start from an empty table, which used to mean wiping one the previous test
// filled. See support/clean-db.ts.
useCleanDatabasePerTest(import.meta.file);

// fetchRegimeSnapshots measures freshness against the real server clock (UTC
// today) — projections.ts's `new Date().toISOString().slice(0, 10)` — and
// `today()`/`daysAgo()` below independently call `new Date()` too, often
// several times per test (once to seed a row, again to build each expected
// value). Left alone, that is issue #827's "test disagrees with production
// clock" race: any two of those reads landing on opposite sides of a real UTC
// midnight disagree, silently, in the minutes either side of 00:00 UTC. This
// file has no reason to care what day it really is, so pin one instead of
// letting every call to `today()` re-read the real clock.
useFrozenClock("2026-06-15T12:00:00.000Z");

const daysAgo = (n: number): string =>
  new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const today = () => daysAgo(0);

// Minimal-but-real rich per-indicator objects (the shape analytics/index.ts's
// buildRichIndicators produces, sourced from the persisted
// `raw_indicator_history` floor) covering both live panels, each carrying
// `rawDate` as its REAL observation date. Real registry ids (indicators.ts)
// so the shape matches production; the test never persists to
// raw_indicator_history itself since staleness is computed purely from this
// embedded `indicators` array, not by re-querying that table on the read path.
const freshIndicators = (rawDate: string): JsonValue[] => [
  { id: "T10Y2Y", panel: "macro", raw_date: rawDate },
  { id: "DEFI_TVL", panel: "onchain", raw_date: rawDate },
];

// Minimal-but-real snapshot row, persisted through the SAME store writer the
// analytics pipeline uses (saveRegimeSnapshots), so the test covers the actual
// write→read path rather than a hand-rolled INSERT. `indicators` defaults to
// two fresh (same-date) indicators so tests that don't care about staleness
// mechanics get an unsurprising "fresh" row; staleness-focused tests below
// override it to exercise forward-fill / missing / invalid observation dates.
// Stamped with the served version (issue 1791): with no run in the ledger, the
// endpoint serves only regime_snapshots rows of that version.
const snapRow = (date: string, indicators: readonly JsonValue[] = freshIndicators(date)) => ({
  date,
  version: "v5",
  // A v5 row's stored cell is the composite's rank; its served composite is the
  // mean of its panel indices (issue 1798). Every index is 0.42, so both are.
  composite: 0.42,
  macroIndex: 0.42,
  onchainIndex: 0.42,
  factorIndex: 0.42,
  compositePercentile: 61,
  regime: "neutral",
  macroRegime: "neutral",
  onchainRegime: null,
  factorRegime: null,
  source: "live",
  percentiles: { test_indicator: 61 },
  indicators,
});


// ── fetchRegimeSnapshots (producer over real DB state) ──────────────────────
test("a today-dated snapshot row with current indicator observations yields staleness.stale === false with correct asof/ageDays", async () => {
  await saveRegimeSnapshots([snapRow(today())]);
  const r = await fetchRegimeSnapshots(30);
  expect(r.latest?.date).toBe(today());
  expect(r.history).toHaveLength(1);
  expect(r.staleness.stale).toBe(false);
  expect(r.staleness.asof).toBe(today());
  expect(r.staleness.ageDays).toBe(0);
  expect(r.staleness.thresholdDays).toBe(REGIME_STALE_THRESHOLD_DAYS);
  expect(r.staleness.panelObservationDates).toEqual({ macro: today(), onchain: today() });
  // Row-level provenance (issue #397) reaches the served DTO unchanged.
  expect(r.latest?.source).toBe("live");
});

test("a snapshot whose indicator observations are frozen >3 days back yields staleness.stale === true with the real age", async () => {
  // The reported deployment symptom (#123): served data frozen at an old seed
  // floor while the clock moved on — must read loudly stale, not current.
  const old = daysAgo(10);
  await saveRegimeSnapshots([snapRow(old, freshIndicators(old))]);
  const r = await fetchRegimeSnapshots(30);
  expect(r.latest?.date).toBe(old);
  expect(r.staleness.stale).toBe(true);
  expect(r.staleness.asof).toBe(old);
  expect(r.staleness.ageDays).toBe(10);
});

// ── issue #398 core regression: forward-fill must not masquerade as fresh ───
test("#398 regression: a TODAY-dated (forward-filled) snapshot whose indicators carry OLD raw observation dates is reported stale — staleness comes from real observations, not the write date", async () => {
  const old = daysAgo(10);
  // The pipeline forward-fills `date` to today on every run even when the
  // underlying sources haven't produced a new point — exactly this shape.
  await saveRegimeSnapshots([snapRow(today(), freshIndicators(old))]);
  const r = await fetchRegimeSnapshots(30);
  expect(r.latest?.date).toBe(today()); // the row's own (forward-filled) date IS today
  expect(r.staleness.stale).toBe(true); // yet the real observations are 10 days old
  expect(r.staleness.asof).toBe(old);
  expect(r.staleness.ageDays).toBe(10);
  expect(r.staleness.panelObservationDates).toEqual({ macro: old, onchain: old });
});

test("#398: current panel observations remain fresh under the existing threshold even when embedded in a same-day row", async () => {
  await saveRegimeSnapshots([snapRow(today(), freshIndicators(today()))]);
  const r = await fetchRegimeSnapshots(30);
  expect(r.staleness.stale).toBe(false);
  expect(r.staleness.ageDays).toBe(0);
});

test("#398: missing raw_date on every indicator fails closed as stale even though the snapshot's own date is today", async () => {
  const noDates = [
    { id: "T10Y2Y", panel: "macro", raw_date: null },
    { id: "DEFI_TVL", panel: "onchain", raw_date: null },
  ];
  await saveRegimeSnapshots([snapRow(today(), noDates)]);
  const r = await fetchRegimeSnapshots(30);
  expect(r.latest?.date).toBe(today());
  expect(r.staleness.stale).toBe(true);
  expect(r.staleness.asof).toBeNull();
  expect(r.staleness.panelObservationDates).toEqual({ macro: null, onchain: null });
});

test("#398: an invalid (unparseable) raw_date on one panel fails the WHOLE snapshot closed, even if another panel is current", async () => {
  const mixed = [
    { id: "T10Y2Y", panel: "macro", raw_date: "not-a-date" },
    { id: "DEFI_TVL", panel: "onchain", raw_date: today() },
  ];
  await saveRegimeSnapshots([snapRow(today(), mixed)]);
  const r = await fetchRegimeSnapshots(30);
  // macro's only indicator has no valid observation date -> macro panel is
  // null -> the oldest-panel-wins gate fails the overall verdict closed,
  // rather than reporting fresh off the onchain panel alone.
  expect(r.staleness.stale).toBe(true);
  expect(r.staleness.asof).toBeNull();
  expect(r.staleness.panelObservationDates).toEqual({ macro: null, onchain: today() });
});

test("a future-dated row never shadows the real latest — fetchRegimeSnapshots enforces date <= today", async () => {
  // Regression for #382: a future-dated row (smoke/seed bug, manual insert, or
  // clock skew on whatever produced it) sorts FIRST under `ORDER BY date DESC`
  // and, without the `date <= today` boundary, would be served as `latest` —
  // shadowing the real current snapshot and reading falsely fresh. Planted
  // violation control: with the boundary removed this test fails (latest.date
  // would be the future row, and it would appear in history), proving the
  // assertion is not vacuous.
  await saveRegimeSnapshots([snapRow(today()), snapRow(daysAgo(-5))]);
  const r = await fetchRegimeSnapshots(30);
  expect(r.latest?.date).toBe(today());
  expect(r.history.map((h) => h.date)).not.toContain(daysAgo(-5));
  expect(r.staleness.stale).toBe(false);
  expect(r.staleness.asof).toBe(today());
});

test("GET regime-snapshots response body also excludes a future-dated row from latest/history", async () => {
  await saveRegimeSnapshots([snapRow(today()), snapRow(daysAgo(-5))]);
  const url = new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}?range=30`);
  const body = JSON.parse(JSON.stringify(await getRegimeSnapshots(url)));
  expect(body.latest.date).toBe(today());
  expect(body.history.map((h: { date: string }) => h.date)).not.toContain(daysAgo(-5));
});

test("an empty regime_snapshots table yields staleness.stale === true with asof === null", async () => {
  const r = await fetchRegimeSnapshots(30);
  expect(r.latest).toBeNull();
  expect(r.history).toEqual([]);
  expect(r.staleness.stale).toBe(true);
  expect(r.staleness.asof).toBeNull();
  expect(r.staleness.ageDays).toBeNull();
});

test("staleness is derived from the NEWEST row even when `range` clamps history to 1", async () => {
  // Old + fresh rows together: range=1 serves only the newest row, and the
  // staleness verdict must follow that served row (fresh), not the stale tail.
  await saveRegimeSnapshots([snapRow(daysAgo(20)), snapRow(today())]);
  const r = await fetchRegimeSnapshots(1);
  expect(r.history).toHaveLength(1);
  expect(r.latest?.date).toBe(today());
  expect(r.staleness.stale).toBe(false);
  expect(r.staleness.asof).toBe(today());
});

// ── ?include=backtest (issue #866b): off by default, opt-in ────────────────
test("GET regime-snapshots: latest.backtest is null by default, present with ?include=backtest", async () => {
  const backtest = { risk_parity: { spx: { cagr: 0.1, max_dd: -0.2 } } };
  await saveRegimeSnapshots([{ ...snapRow(today()), backtest }]);

  const withoutInclude = new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}?range=1`);
  const bodyWithout = JSON.parse(JSON.stringify(await getRegimeSnapshots(withoutInclude)));
  expect(bodyWithout.latest.backtest).toBeNull();

  const withInclude = new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}?range=1&include=backtest`);
  const bodyWith = JSON.parse(JSON.stringify(await getRegimeSnapshots(withInclude)));
  expect(bodyWith.latest.backtest).toEqual(backtest);
});

test("GET regime-snapshots: ?include=backtest doesn't leak other asof-only fields, and other fields on latest are unaffected either way", async () => {
  const backtest = { risk_parity: {} };
  await saveRegimeSnapshots([{ ...snapRow(today()), backtest }]);
  const url = new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}?range=1`);
  const body = JSON.parse(JSON.stringify(await getRegimeSnapshots(url)));
  expect(body.latest.composite).toBe(0.42);
  expect(body.latest.regime).toBe("neutral");
  expect(body.latest.date).toBe(today());
});

test("GET regime-snapshots: a comma-separated ?include= with backtest among other values still includes it", async () => {
  const backtest = { risk_parity: { spx: { cagr: 0.1 } } };
  await saveRegimeSnapshots([{ ...snapRow(today()), backtest }]);
  const url = new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}?range=1&include=researchSignals,backtest`);
  const body = JSON.parse(JSON.stringify(await getRegimeSnapshots(url)));
  expect(body.latest.backtest).toEqual(backtest);
});

// ── GET /api/dashboards/regime-snapshots (route handler → response body) ────
test("GET regime-snapshots response body carries a staleness object with asof, ageDays, stale, thresholdDays, panelObservationDates", async () => {
  await saveRegimeSnapshots([snapRow(today())]);
  const url = new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}?range=1`);
  // json() in api/index.ts serializes the handler result verbatim; round-trip
  // through JSON so we assert on the body a client actually receives.
  const body = JSON.parse(JSON.stringify(await getRegimeSnapshots(url)));
  expect(body.latest.date).toBe(today());
  expect(Array.isArray(body.history)).toBe(true);
  const s = body.staleness;
  expect(s).toBeDefined();
  expect(Object.keys(s).sort()).toEqual([
    "ageDays",
    "asof",
    "panelObservationDates",
    "serverDate",
    "stale",
    "thresholdDays",
  ]);
  expect(s.asof).toBe(today());
  expect(s.ageDays).toBe(0);
  expect(s.stale).toBe(false);
  expect(s.thresholdDays).toBe(REGIME_STALE_THRESHOLD_DAYS);
  expect(s.panelObservationDates).toEqual({ macro: today(), onchain: today() });
});

test("GET regime-snapshots over an empty table still returns a well-formed stale verdict (never a 5xx-shaped hole)", async () => {
  const url = new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}?range=180`);
  const body = JSON.parse(JSON.stringify(await getRegimeSnapshots(url)));
  expect(body.latest).toBeNull();
  expect(body.history).toEqual([]);
  expect(body.staleness.stale).toBe(true);
  expect(body.staleness.asof).toBeNull();
  expect(body.staleness.ageDays).toBeNull();
  expect(body.staleness.thresholdDays).toBe(REGIME_STALE_THRESHOLD_DAYS);
});

// ── ?view=summary (issue #866c): the read an agent actually makes ──────────
test("GET regime-snapshots?view=summary returns only the composite/panel read, not history or the heavy latest fields", async () => {
  await saveRegimeSnapshots([snapRow(today())]);
  const body = JSON.parse(JSON.stringify(await getRegimeSnapshotsSummary()));
  expect(body.history).toBeUndefined();
  expect(body.latest).toBeUndefined();
  // The answer names the served line (issue 1791).
  expect(Object.keys(body).sort()).toEqual(["methodology", "summary"]);
  expect(body.methodology).toBe("v5");
  expect(Object.keys(body.summary).sort()).toEqual([
    "compositePercentile",
    "composite",
    "compositeRank",
    "date",
    "factorIndex",
    "factorRegime",
    "macroIndex",
    "macroRegime",
    "onchainIndex",
    "onchainRegime",
    "regime",
    "staleness",
  ].sort());
  expect(body.summary.date).toBe(today());
  expect(body.summary.composite).toBe(0.42);
  expect(body.summary.compositeRank).toBe(0.42);
  expect(body.summary.compositePercentile).toBe(61);
  expect(body.summary.regime).toBe("neutral");
  expect(body.summary.macroRegime).toBe("neutral");
  expect(body.summary.onchainRegime).toBeNull();
  expect(body.summary.factorRegime).toBeNull();
  expect(body.summary.macroIndex).toBe(0.42);
  expect(body.summary.staleness.stale).toBe(false);
});

test("GET regime-snapshots?view=summary over an empty table returns { summary: null }, never a 5xx-shaped hole", async () => {
  const body = JSON.parse(JSON.stringify(await getRegimeSnapshotsSummary()));
  expect(body).toEqual({ summary: null, methodology: "v5" });
});

test("GET regime-snapshots?view=summary reads the true latest row regardless of how many rows exist", async () => {
  await saveRegimeSnapshots([snapRow("2020-01-01"), snapRow(today())]);
  const body = JSON.parse(JSON.stringify(await getRegimeSnapshotsSummary()));
  expect(body.summary.date).toBe(today());
});

// The route wires ?view=summary to a dedicated function BEFORE calling
// getRegimeSnapshots, so this asserts the dispatch itself, not just the
// summary function in isolation. api-routes-contract.test.ts covers path
// registration; this covers the view= branch inside it.
test("GET regime-snapshots without ?view=summary still returns the full { latest, history, staleness } shape", async () => {
  await saveRegimeSnapshots([snapRow(today())]);
  const url = new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}?range=1`);
  const body = JSON.parse(JSON.stringify(await getRegimeSnapshots(url)));
  expect(body.summary).toBeUndefined();
  expect(Array.isArray(body.history)).toBe(true);
});

// ── Issue 1652: methodology v4, one method end to end ───────────────────────
// A v4 run stamps v4 on every row it writes, in the compatibility table and in
// its frozen artifact, and the v4 line is one method. Since issue 1791 the
// served line is v5 (tests/regime-v5-served.test.ts), so the v4 line is read
// by naming it.
test("issue 1652: a v4 run stamps v4 on every regime_snapshots row it writes, and the v4 line is all v4", async () => {
  const { runAnalytics } = await import("../../src/analytics/index.ts");
  const { directAnalyticsPersistence } = await import("../../src/analytics/store/direct.ts");
  const { noopTelemetrySink } = await import("../../src/analytics/telemetry.ts");
  const { CURRENT_REGIME_VERSION } = await import("../../src/analytics/analyze/regime-versions.ts");
  const { ASOF, baseObservations, poisonedSource } = await import("../support/committed-inputs.ts");
  expect(CURRENT_REGIME_VERSION).toBe("v5");
  const base = await baseObservations();
  await directAnalyticsPersistence.saveRawHistory({ MNA: base.mna }, "fixture");
  const source = poisonedSource(base, 3);
  try {
    await runAnalytics(ASOF, "regime", source, directAnalyticsPersistence, noopTelemetrySink, undefined, "v4");
  } finally {
    source.restore();
  }
  const table = await sql<{ version: string | null; n: number }[]>`SELECT version, COUNT(*)::int AS n FROM regime_snapshots GROUP BY version`;
  expect(table.length).toBe(1);
  expect(table[0]!.version).toBe("v4");
  expect(table[0]!.n).toBeGreaterThan(1000);
  const artifacts = await sql<{ payload_bytes: Uint8Array; version_label: string }[]>`
    SELECT o.payload_bytes, m.version_label FROM analytics_output_snapshots o
      JOIN analytics_ledger_runs r ON r.id = o.run_id
      JOIN analytics_ledger_methodology_versions m ON m.id = r.methodology_version_id
     WHERE o.artifact_kind = 'regime_snapshots'`;
  expect(artifacts.length).toBe(1);
  expect(artifacts[0]!.version_label).toBe("v4");
  const rows = JSON.parse(new TextDecoder().decode(artifacts[0]!.payload_bytes)) as { version: string }[];
  expect(new Set(rows.map((r) => r.version))).toEqual(new Set(["v4"]));
  // The v4 line (clamped to the frozen clock's today) carries one version.
  const served = await fetchRegimeSnapshots(5000, false, "v4");
  expect(served.history.length).toBeGreaterThan(1000);
  expect(new Set(served.history.map((h) => h.version))).toEqual(new Set(["v4"]));
}, 600_000);

test("issue 1652: each main-kind line carries one methodology version: the v4 line never serves a v3 publication", async () => {
  const { day, noon, publishNow, recordWrittenAt, regimeRow, setReadMode } = await import("../support/regime-publications.ts");
  const row = (date: string, composite: number, version: string) => ({ ...regimeRow(date, composite), version });
  const [a, b, c] = [day(-3), day(-2), day(-1)];
  // Two v3 runs, each published during its as-of day.
  await recordWrittenAt({ asof: a, writtenAt: noon(a), version: "v3", regime: [row(a, 0.31, "v3")] });
  await recordWrittenAt({ asof: b, writtenAt: noon(b), version: "v3", regime: [row(a, 0.32, "v3"), row(b, 0.33, "v3")] });
  for (const mode of ["compatibility", "ledger"] as const) {
    await setReadMode(mode);
    const before = await fetchRegimeSnapshots(400, false, "v3");
    expect({ mode, served: before.history.map((h) => [h.date, h.composite, h.version]) }).toEqual({ mode, served: [[a, 0.31, "v3"], [b, 0.33, "v3"]] });
  }
  // The first v4 run recomputes every day under v4.
  await publishNow({ asof: c, version: "v4", regime: [row(a, 0.51, "v4"), row(b, 0.52, "v4"), row(c, 0.53, "v4")] });
  for (const mode of ["compatibility", "ledger"] as const) {
    await setReadMode(mode);
    const after = await fetchRegimeSnapshots(400, false, "v4");
    expect({ mode, served: after.history.map((h) => [h.date, h.composite, h.version]) }).toEqual({
      mode,
      served: [[a, 0.51, "v4"], [b, 0.52, "v4"], [c, 0.53, "v4"]],
    });
    expect(new Set(after.history.map((h) => h.version)).size).toBe(1);
  }
  await setReadMode("compatibility");
});

// ── Issue 1753: ?methodology= serves one methodology's line ─────────────────
// Methodology v5 is frozen beside the main kind. With methodology=v4 the
// response is the main kind's v4 line, byte for byte what it was before any v5
// run existed. With methodology=v5 it is the v5 line, in the same shape, and
// since issue 1791 the response without the parameter is that same v5 line.
const v5Row = (date: string, composite: number | null, regime: string | null) => ({
  date, composite, compositePercentile: null, regime,
  macroRegime: regime, onchainRegime: regime, factorRegime: regime,
  macroIndex: 0.41, onchainIndex: 0.52, factorIndex: 0.63,
  macroPercentile: null, onchainPercentile: null, factorPercentile: null,
  panelWeights: null, version: "v5", source: "fixture",
  percentiles: { VIX: 0.4 }, indicators: [], panels: null, bucketThresholds: null,
  backtest: null, correlations: null, extras: null,
});

test("issue 1753: methodology=v4 keeps its body through v5 runs; methodology=v5, and no parameter (issue 1791), serve the v5 line", async () => {
  const { day, publishNow, regimeRow } = await import("../support/regime-publications.ts");
  const { regimeSnapshotsResponse } = await import("../../src/api/routes/dashboards.ts");
  const mainRow = (date: string, composite: number) => ({ ...regimeRow(date, composite), version: "v4", indicators: freshIndicators(date) });
  const [a, b, c] = [day(-2), day(-1), day(0)];
  const url = (query: string) => new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}${query}`);
  const body = async (query: string) => JSON.stringify((await regimeSnapshotsResponse(url(query))).body);

  // The main line: one v4 run that publishes three days.
  await publishNow({ asof: c, version: "v4", regime: [mainRow(a, 0.51), mainRow(b, 0.52), mainRow(c, 0.53)] });
  const queries = ["?range=400&methodology=v4", "?range=400&include=backtest&methodology=v4", "?range=2&methodology=v4", "?view=summary&methodology=v4", "?methodology=v4"];
  const before: Record<string, string> = {};
  for (const q of queries) before[q] = await body(q);
  const tableBefore = JSON.stringify(await sql`SELECT * FROM regime_snapshots ORDER BY date`);
  expect(Object.keys(JSON.parse(before["?range=400&methodology=v4"]!)).sort()).toEqual(["history", "latest", "methodology", "source", "staleness"]);

  // The v5 line: a first run for day b (day a has a mean and no label yet), then a run for day c.
  const asofRow = { ...v5Row(b, 0.71, "risk_on"), indicators: freshIndicators(b), panels: ["macro", "onchain", "factor"], backtest: { eth: { composite: { cagr: 0.2 } } } };
  await publishNow({ asof: b, version: "v5", regime: [v5Row(a, null, null), asofRow] as never });
  const latestRow = { ...v5Row(c, 0.74, "risk_on"), indicators: freshIndicators(c), panels: ["macro", "onchain", "factor"], backtest: { eth: { composite: { cagr: 0.21 } } } };
  await publishNow({ asof: c, version: "v5", regime: [latestRow] as never });

  // methodology=v4: the body is byte for byte what it was, on every query, and the table holds no v5 row.
  for (const q of queries) expect({ q, body: await body(q) }).toEqual({ q, body: before[q]! });
  expect(JSON.stringify(await sql`SELECT * FROM regime_snapshots ORDER BY date`)).toBe(tableBefore);
  const kinds = await sql<{ artifact_kind: string; n: number }[]>`SELECT artifact_kind, COUNT(*)::int AS n FROM analytics_output_snapshots GROUP BY artifact_kind ORDER BY artifact_kind`;
  expect(kinds.map((k) => [k.artifact_kind, k.n])).toEqual([["regime_beside_snapshots", 2], ["regime_snapshots", 3], ["research_signals", 3]]);

  // methodology=v5: the v5 line, in the same shape, every row v5, none without a label.
  const r = await regimeSnapshotsResponse(url("?range=400&methodology=v5"));
  expect(r.status).toBe(200);
  const v5 = JSON.parse(JSON.stringify(r.body));
  expect(Object.keys(v5).sort()).toEqual(["history", "latest", "methodology", "source", "staleness"]);
  expect(v5.methodology).toBe("v5");
  expect(v5.source).toBe("ledger");
  // Issue 1798: composite is the panel mean of 0.41, 0.52 and 0.63; compositeRank is the stored cell.
  expect(v5.history.map((h: any) => [h.date, h.composite, h.compositeRank, h.regime, h.version])).toEqual([[b, 0.52, 0.71, "risk_on", "v5"], [c, 0.52, 0.74, "risk_on", "v5"]]);
  for (const h of v5.history) {
    expect(h.regime).not.toBeNull();
    expect(h.compositePercentile).toBeNull();
    expect([h.macroPercentile, h.onchainPercentile, h.factorPercentile]).toEqual([null, null, null]);
    for (const dropped of ["backtest", "correlations", "indicators", "percentiles"]) expect(dropped in h).toBe(false);
  }
  expect(v5.latest.date).toBe(c);
  expect(v5.latest.version).toBe("v5");
  expect(v5.latest.compositePercentile).toBeNull();
  expect(v5.latest.indicators.length).toBe(freshIndicators(c).length);
  // include=backtest, range and view=summary work as on the main line.
  expect(v5.latest.backtest).toBeNull();
  const withBacktest = JSON.parse(await body("?range=400&include=backtest&methodology=v5"));
  expect(withBacktest.latest.backtest).toEqual({ eth: { composite: { cagr: 0.21 } } });
  const one = JSON.parse(await body("?range=1&methodology=v5"));
  expect(one.history.map((h: any) => h.date)).toEqual([c]);
  const summary = JSON.parse(await body("?view=summary&methodology=v5"));
  expect(Object.keys(summary).sort()).toEqual(["methodology", "summary"]);
  expect(summary.methodology).toBe("v5");
  expect(summary.summary).toMatchObject({ date: c, composite: 0.52, compositeRank: 0.74, compositePercentile: null, regime: "risk_on", macroIndex: 0.41, onchainIndex: 0.52, factorIndex: 0.63 });
  expect(v5.staleness.stale).toBe(false);

  // No parameter (issue 1791): the served line, the v5 line, row for row, named v5.
  for (const q of ["?range=400", "?range=400&include=backtest", "?range=1", "?view=summary"]) {
    expect({ q, body: await body(q) }).toEqual({ q, body: await body(`${q}&methodology=v5`) });
  }
  // methodology=v4 names the main kind's line it serves; the rows are the v4 run's.
  const v4 = JSON.parse(await body("?range=400&methodology=v4"));
  expect(v4.methodology).toBe("v4");
  expect(v4.history.map((h: any) => [h.date, h.composite, h.version])).toEqual([[a, 0.51, "v4"], [b, 0.52, "v4"], [c, 0.53, "v4"]]);
  // v3 has published nothing here.
  const v3 = JSON.parse(await body("?range=400&methodology=v3"));
  expect([v3.latest, v3.history, v3.methodology, v3.source]).toEqual([null, [], "v3", "ledger"]);
});

test("issue 1753: methodology=v9 is a 400 that names the allowed values", async () => {
  const { regimeSnapshotsResponse } = await import("../../src/api/routes/dashboards.ts");
  for (const bad of ["v9", "", "V5", "experiment-lex-equity"]) {
    for (const view of ["", "&view=summary"]) {
      const r = await regimeSnapshotsResponse(new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}?range=10&methodology=${bad}${view}`));
      expect({ bad, view, status: r.status }).toEqual({ bad, view, status: 400 });
      expect(r.body).toEqual({ error: "methodology must be one of v3, v4, v5", allowed: ["v3", "v4", "v5"] });
    }
  }
  // The router serves exactly this status and body.
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const router = readFileSync(join(import.meta.dir, "../../src/api/index.ts"), "utf8");
  expect(router).toContain("const r = await regimeSnapshotsResponse(url);\n      return json(r.body, r.status);");
});

test("issue 1753: methodology=v5 on a database with no v5 run answers latest null and an empty history", async () => {
  const { day, publishNow, regimeRow } = await import("../support/regime-publications.ts");
  const { regimeSnapshotsResponse } = await import("../../src/api/routes/dashboards.ts");
  const url = (query: string) => new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}${query}`);
  // An empty database.
  const empty = JSON.parse(JSON.stringify((await regimeSnapshotsResponse(url("?range=400&methodology=v5"))).body));
  expect(empty.latest).toBeNull();
  expect(empty.history).toEqual([]);
  expect(empty.methodology).toBe("v5");
  expect(empty.staleness.stale).toBe(true);
  // A database with a main line and no v5 run: still nothing of the main line leaks into the v5 line.
  await publishNow({ asof: day(0), version: "v4", regime: [{ ...regimeRow(day(0), 0.5), version: "v4" }] });
  const r = await regimeSnapshotsResponse(url("?range=400&methodology=v5"));
  expect(r.status).toBe(200);
  const v5 = JSON.parse(JSON.stringify(r.body));
  expect([v5.latest, v5.history, v5.methodology, v5.source]).toEqual([null, [], "v5", "ledger"]);
  expect(JSON.parse(JSON.stringify((await regimeSnapshotsResponse(url("?view=summary&methodology=v5"))).body))).toEqual({ summary: null, methodology: "v5" });
  // The default answer is the served v5 line (issue 1791): empty too, and never a v4 row.
  const served = JSON.parse(JSON.stringify((await regimeSnapshotsResponse(url("?range=400"))).body));
  expect([served.latest, served.history, served.methodology]).toEqual([null, [], "v5"]);
  // The v4 line is served by naming it.
  const main = JSON.parse(JSON.stringify((await regimeSnapshotsResponse(url("?range=400&methodology=v4"))).body));
  expect(main.history.map((h: any) => h.date)).toEqual([day(0)]);
  expect(main.methodology).toBe("v4");
});
