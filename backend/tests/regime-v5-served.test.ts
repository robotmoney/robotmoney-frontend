// Issue 1791 (D96 amended): methodology v5 is the served regime line on every
// surface. Three production producer ticks (runProducerOnce -> runRegimeTick)
// run over the committed-input fixture source, after v4 main-kind artifacts
// and their regime_snapshots table rows were published for days before the
// first v5 artifact. Each tick begins one regime run, stamped v5, and writes
// no row to the main kind or the table. The served history is the v5 line as
// those runs published it, selected at read time: the default regime answer
// equals ?methodology=v5 row for row, every row v5 and labelled, while
// ?methodology=v4 still answers the v4 line unchanged. The swarm brief, the
// session regime summary, the admin overview and the summary view read the
// v5 line; the provider door refuses a v5 day; each tick logs the line the
// standing soak check (R8.x) reads.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { ROUTES } from "@robotmoney/contract";
import { sql } from "../src/db/client.ts";
import { getRegimeSnapshotsSummary, regimeSnapshotsResponse } from "../src/api/routes/dashboards.ts";
import { handleSwarm } from "../src/api/routes/swarm.ts";
import { directAnalyticsPersistence } from "../src/analytics/store/direct.ts";
import { noopTelemetrySink } from "../src/analytics/telemetry.ts";
import { runProducerOnce } from "../src/producer/index.ts";
import { CURRENT_REGIME_VERSION, REGIME_ARTIFACT_KIND } from "../src/analytics/analyze/regime-versions.ts";
import { computeRegimeSnapshotStaleness, type RegimeSnapshotRow } from "../src/analytics/report/regime-projection.ts";
import { panelMean } from "../../packages/analyst-sdk/src/engine/combine.ts";
import { getOverviewProjection } from "../src/admin/overview.ts";
import * as epoch from "../src/swarm/domain.ts";
import { buildBriefBody, buildRegimeSummary } from "../src/swarm/domain.ts";
import { evalRegimeDay } from "../../scripts/lib/gate/standing.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { liveOn } from "./support/committed-inputs.ts";
import { activeSubject } from "./support/epoch-fixtures.ts";
import { bearerHeaders, provisionAnalyticsToken } from "./support/automation-auth.ts";
import { publishNow, richRegimeRow } from "./support/regime-publications.ts";
import { DAYS, addDays, regimeTable, sourceFor, v5Observations } from "./support/regime-v5.ts";

useCleanDatabase(import.meta.file);

const TODAY = new Date().toISOString().slice(0, 10);
// Days before the first v5 artifact's as-of day (DAYS[0]), published by v4 runs.
const V4_DAYS = [addDays(DAYS[0], -3), addDays(DAYS[0], -2), addDays(DAYS[0], -1)] as const;

const regimeAnswer = async (query: string): Promise<{ status: number; body: any }> =>
  regimeSnapshotsResponse(new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}${query}`));

/** A v4 row for a v4 run: every rich column, stamped v4, its indicators observed today (so a v4 read would look fresh). */
function v4Row(date: string, composite: number): RegimeSnapshotRow {
  const r = richRegimeRow(date, composite);
  return { ...r, version: "v4", indicators: r.indicators.map((i) => ({ ...(i as object), panel: "macro", raw_date: TODAY })) as RegimeSnapshotRow["indicators"] };
}

interface Tick {
  day: string;
  /** Regime ledger runs the tick began: id and methodology label. */
  runs: { id: string; label: string }[];
  /** console.log lines the tick wrote. */
  logs: string[];
}

const ticks: Tick[] = [];
let tableBefore = "";
let v4Before: { status: number; body: any };
let mainKindBefore = 0;
let v5Rows: any[] = [];

const regimeRuns = () =>
  sql<{ id: string; label: string }[]>`
    SELECT r.id::text AS id, m.version_label AS label FROM analytics_ledger_runs r
      JOIN analytics_ledger_methodology_versions m ON m.id = r.methodology_version_id
     WHERE r.tool_id = 'regime' ORDER BY r.id`;

const mainKindRows = async (): Promise<number> => {
  const [{ n }] = await sql<{ n: number }[]>`
    SELECT COALESCE(SUM(cardinality(natural_keys)), 0)::int AS n FROM analytics_output_snapshots WHERE artifact_kind = 'regime_snapshots'`;
  return n;
};

beforeAll(async () => {
  expect(CURRENT_REGIME_VERSION).toBe("v5");
  // The v4 line: three v4 runs, each publishing its own day through the
  // production writer, which also upserts their rows into regime_snapshots.
  for (const [i, d] of V4_DAYS.entries()) {
    await publishNow({ asof: d, version: "v4", regime: [v4Row(d, 0.71 + i / 100)] });
  }
  tableBefore = await regimeTable();
  v4Before = await regimeAnswer("?range=3650&methodology=v4");
  mainKindBefore = await mainKindRows();

  const obs = await v5Observations();
  await directAnalyticsPersistence.saveRawHistory({ MNA: obs.mna }, "fixture");
  const source = sourceFor(obs);
  try {
    for (const day of DAYS) {
      const before = new Set((await regimeRuns()).map((r) => r.id));
      const logs: string[] = [];
      const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
      try {
        await runProducerOnce("regime", day, { source, persistence: directAnalyticsPersistence, tick: { telemetry: noopTelemetrySink, ...liveOn(day) } });
      } finally {
        spy.mockRestore();
      }
      ticks.push({ day, runs: (await regimeRuns()).filter((r) => !before.has(r.id)), logs });
    }
  } finally {
    source.restore();
  }
  v5Rows = ((await regimeAnswer("?range=3650&methodology=v5")).body as any).history;
}, 900_000);

afterAll(() => {
  ticks.length = 0;
});

describe("the producer tick runs the served version alone (issue 1791)", () => {
  test("each of three ticks begins exactly one regime ledger run, stamped v5", () => {
    expect(ticks.map((t) => t.day)).toEqual([...DAYS]);
    for (const t of ticks) {
      expect({ day: t.day, labels: t.runs.map((r) => r.label) }).toEqual({ day: t.day, labels: ["v5"] });
    }
  });

  test("no tick writes a row to the regime_snapshots kind or table", async () => {
    expect(await regimeTable()).toBe(tableBefore);
    expect(await mainKindRows()).toBe(mainKindBefore);
    // Each v5 run's regime_snapshots artifact is the empty list; its rows are frozen beside the main kind.
    for (const t of ticks) {
      const kinds = await sql<{ artifact_kind: string; natural_keys: string[] | null }[]>`
        SELECT artifact_kind, natural_keys FROM analytics_output_snapshots WHERE run_id = ${t.runs[0]!.id}::bigint ORDER BY artifact_kind`;
      expect(kinds.find((k) => k.artifact_kind === REGIME_ARTIFACT_KIND.main)?.natural_keys).toEqual([]);
      expect(kinds.some((k) => k.artifact_kind === REGIME_ARTIFACT_KIND.beside && (k.natural_keys?.length ?? 0) > 0)).toBe(true);
    }
  });

  test("each tick logs `[analytics] regime asof D`, and R8.x passes on those lines", () => {
    const lines: { ts: string; text: string }[] = [];
    for (const t of ticks) {
      const served = t.logs.filter((l) => l.startsWith(`[analytics] regime asof ${t.day}:`));
      expect({ day: t.day, served: served.length }).toEqual({ day: t.day, served: 1 });
      expect(t.logs.some((l) => /\[analytics\] regime v\d+ asof/.test(l))).toBe(false);
      // A producer ticking on its as-of day writes the line that day (Docker's timestamp).
      lines.push({ ts: `${t.day}T22:30:05Z`, text: served[0]! });
    }
    expect(evalRegimeDay(lines, 30).status).toBe("PASS");
  });
});

describe("the default regime answer is the v5 line (issue 1791, the restatement)", () => {
  test("the default history equals ?methodology=v5 row for row; every row is v5 and labelled; the body names v5", async () => {
    const dflt = await regimeAnswer("?range=3650");
    const v5 = await regimeAnswer("?range=3650&methodology=v5");
    expect(dflt.status).toBe(200);
    expect(dflt.body.methodology).toBe("v5");
    expect(dflt.body.source).toBe("ledger");
    expect(dflt.body.history.length).toBeGreaterThan(1000);
    expect(JSON.stringify(dflt.body.history)).toBe(JSON.stringify(v5.body.history));
    expect(JSON.stringify(dflt.body.latest)).toBe(JSON.stringify(v5.body.latest));
    for (const h of dflt.body.history) expect({ date: h.date, version: h.version, labelled: h.regime != null }).toEqual({ date: h.date, version: "v5", labelled: true });
    expect(dflt.body.latest.date).toBe(DAYS[2]);
    expect(dflt.body.latest.version).toBe("v5");
    // The v4 days are v5's own walk-forward rows, never the v4 rows.
    for (const d of V4_DAYS) {
      const row = dflt.body.history.find((h: any) => h.date === d);
      expect(row?.version).toBe("v5");
    }
  });

  test("?methodology=v4 still answers the seeded v4 line unchanged, and ?methodology=v9 is a 400 naming v3, v4 and v5", async () => {
    const v4 = await regimeAnswer("?range=3650&methodology=v4");
    expect(v4.status).toBe(200);
    expect(JSON.stringify(v4.body)).toBe(JSON.stringify(v4Before.body));
    expect(v4.body.methodology).toBe("v4");
    expect(v4.body.history.map((h: any) => h.date)).toEqual([...V4_DAYS]);
    expect(v4.body.history.every((h: any) => h.version === "v4")).toBe(true);
    const bad = await regimeAnswer("?methodology=v9");
    expect(bad.status).toBe(400);
    expect(bad.body.allowed).toEqual(["v3", "v4", "v5"]);
    for (const v of ["v3", "v4", "v5"]) expect(bad.body.error).toContain(v);
  });

  test("the summary view is the v5 line's newest row, named v5", async () => {
    const latest = v5Rows.at(-1);
    const r = await getRegimeSnapshotsSummary(new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}?view=summary`));
    expect(r.methodology).toBe("v5");
    expect(r.summary).toMatchObject({ date: latest.date, composite: latest.composite, regime: latest.regime });
  });
});

describe("every other reader reads the served v5 line, with v4 rows in regime_snapshots (issue 1791)", () => {
  test("the table still holds the v4 rows", async () => {
    const rows = await sql<{ date: string; version: string }[]>`SELECT date::text AS date, version FROM regime_snapshots ORDER BY date`;
    expect([...rows]).toEqual(V4_DAYS.map((date) => ({ date, version: "v4" })));
  });

  test("the swarm brief's regime is the v5 line's newest row, bound to the report of the v5 run that froze it", async () => {
    const latest = v5Rows.at(-1);
    await sql`UPDATE swarm_judge_config SET model = 'deepseek-v4.1-flash' WHERE id = 1`;
    const subjectId = await activeSubject(`v5_served_${crypto.randomUUID().slice(0, 8)}`, 1800);
    const session = await epoch.openSession(subjectId);
    const [s] = await sql<any[]>`SELECT * FROM swarm_sessions WHERE id = ${session.id}`;
    const { body, reportSnapshotId } = await buildBriefBody(s, new Date().toISOString(), undefined, sql);
    const regime = body["regime"] as Record<string, unknown>;
    expect({ date: String(regime.date), composite: regime.composite, regime: regime.regime }).toEqual({ date: latest.date, composite: latest.composite, regime: latest.regime });
    const [report] = await sql<{ id: string }[]>`
      SELECT rs.id::text AS id FROM analytics_report_snapshots rs WHERE rs.run_id = ${ticks[2]!.runs[0]!.id}::bigint`;
    expect(reportSnapshotId).toBe(report!.id);
  });

  test("buildRegimeSummary's history is the v5 line's newest fourteen labelled rows", async () => {
    const summary = await buildRegimeSummary(DAYS[2]);
    const want = v5Rows.slice(-14);
    expect(summary.history.map((h) => h.date)).toEqual(want.map((r: any) => r.date));
    expect(summary.history.map((h) => h.composite)).toEqual(want.map((r: any) => Math.round(r.composite * 1e4) / 1e4));
    expect(summary.regime).toBe(want.at(-1).regime);
  });

  test("the admin overview's regime staleness is read from the v5 line's newest indicators", async () => {
    const overview = await getOverviewProjection();
    const dflt = await regimeAnswer("?range=1");
    const serverDate = new Date().toISOString().slice(0, 10);
    expect(overview.regime).toEqual(computeRegimeSnapshotStaleness(dflt.body.latest.indicators, serverDate));
    expect(overview.regime).toEqual(dflt.body.staleness);
    // The v4 rows' indicators were observed today: read from them, the regime would be fresh.
    expect(computeRegimeSnapshotStaleness(JSON.parse(tableBefore).at(-1).indicators, serverDate).stale).toBe(false);
    expect(overview.regime.stale).toBe(true);
  });

  test("POST /api/swarm/regime answers 409 for a day the v5 line published, and writes nothing", async () => {
    const token = await provisionAnalyticsToken();
    for (const d of [DAYS[1], v5Rows[0].date as string]) {
      const res = await handleSwarm(
        new Request("http://x/api/swarm/regime", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...bearerHeaders(token) },
          body: JSON.stringify({ snapshots: [v4Row(d, 0.99)] }),
        }),
        new URL("http://x/api/swarm/regime"),
      );
      expect({ d, status: res!.status }).toEqual({ d, status: 409 });
      expect((res!.body as { dates: string[] }).dates).toEqual([d]);
    }
    expect(await regimeTable()).toBe(tableBefore);
  });
});

// Issue 1798 (D100): the v5 composite is the 1/n panel mean, and its rank since
// inception is a separate field, compositeRank. The stored cell keeps the rank:
// servedComposite maps it at read time on every reader.
describe("every served v5 row carries the panel mean as composite and the stored rank as compositeRank (issue 1798)", () => {
  const storedRows = async (): Promise<Map<string, RegimeSnapshotRow>> => {
    const [art] = await sql<{ payload_bytes: Uint8Array }[]>`
      SELECT payload_bytes FROM analytics_output_snapshots WHERE run_id = ${ticks[0]!.runs[0]!.id}::bigint AND artifact_kind = ${REGIME_ARTIFACT_KIND.beside}`;
    const rows = JSON.parse(new TextDecoder().decode(art!.payload_bytes)) as RegimeSnapshotRow[];
    return new Map(rows.map((r) => [r.date, r]));
  };

  test("on every served day the composite is panelMean of the panel indices, bit for bit, and compositeRank is the stored cell", async () => {
    const stored = await storedRows();
    const dflt = await regimeAnswer("?range=3650");
    const served = [...dflt.body.history, dflt.body.latest];
    let checked = 0;
    for (const h of served) {
      const indices = [h.macroIndex, h.onchainIndex, h.factorIndex].map((v: number | null) => (v == null ? NaN : v));
      expect(Object.is(h.composite, panelMean(indices, "rebase")), h.date).toBe(true);
      const s = stored.get(h.date);
      if (s) {
        expect(Object.is(h.compositeRank, s.composite), h.date).toBe(true);
        checked += 1;
      }
      expect(h.compositeRank).toBeGreaterThanOrEqual(0);
      expect(h.compositeRank).toBeLessThanOrEqual(1);
      expect(h.compositePercentile).toBeNull();
    }
    expect(checked).toBeGreaterThan(1000);
    // Two figures, not one: the stored rank is not the mean.
    expect(served.some((h) => h.composite !== h.compositeRank)).toBe(true);
    const keys = Object.keys(dflt.body.latest);
    expect(keys.indexOf("compositeRank")).toBe(keys.indexOf("composite") + 1);
  });

  test("the summary view, the swarm brief and the session summary carry the same two figures", async () => {
    const latest = v5Rows.at(-1);
    const r = await getRegimeSnapshotsSummary(new URL(`http://backend.test${ROUTES.dashboards.regimeSnapshots}?view=summary`));
    expect(r.summary).toMatchObject({ composite: latest.composite, compositeRank: latest.compositeRank });
    const subjectId = await activeSubject(`v5_rank_${crypto.randomUUID().slice(0, 8)}`, 1800);
    const session = await epoch.openSession(subjectId);
    const [s] = await sql<any[]>`SELECT * FROM swarm_sessions WHERE id = ${session.id}`;
    const { body } = await buildBriefBody(s, new Date().toISOString(), undefined, sql);
    const regime = body["regime"] as Record<string, unknown>;
    expect({ composite: regime.composite, composite_rank: regime.composite_rank }).toEqual({ composite: latest.composite, composite_rank: latest.compositeRank });
    const summary = await buildRegimeSummary(DAYS[2]);
    const round4 = (v: number) => Math.round(v * 1e4) / 1e4;
    expect({ composite: summary.composite, composite_rank: summary.composite_rank }).toEqual({ composite: round4(latest.composite), composite_rank: round4(latest.compositeRank) });
  });

  test("v4 keeps its composite and compositePercentile, with compositeRank null", async () => {
    const v4 = await regimeAnswer("?range=3650&methodology=v4");
    const before = v4Before.body as { history: Record<string, unknown>[]; latest: Record<string, unknown> };
    for (const [i, h] of (v4.body.history as Record<string, unknown>[]).entries()) {
      expect({ composite: h.composite, compositePercentile: h.compositePercentile, compositeRank: h.compositeRank }).toEqual({ composite: before.history[i]!.composite, compositePercentile: before.history[i]!.compositePercentile, compositeRank: null });
    }
    expect(v4.body.latest.compositeRank).toBeNull();
  });
});
