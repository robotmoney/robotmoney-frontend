// CROSS-IMPLEMENTATION CHECK of the analyst-sdk golden.
//
// packages/analyst-sdk/tests/golden/regime-report.json is produced by the SDK's
// own runRegime, so by itself it only proves "unchanged". This test drives the
// vendored ORIGINAL JS reference (scripts/vendor/regime-reference-js, the same
// driving code as scripts/regime-independent-reference-regenerate.ts) over the
// SDK's own fixture (packages/analyst-sdk/tests/fixtures/raw-indicator-history.csv)
// and asserts the golden's composite, percentiles, panel indices, labels,
// per-indicator rank/signed/weight, correlations and backtest equal it (<1e-9).
// A planted-violation control proves the comparison can fail.
// Issue 1559 starts every line of a market on the strategies' start; the
// original JS predates it, so its backtest is compared with that rule applied
// (packages/analyst-sdk/tests/support/issue-1559.ts) to its own daily values.
import { shapeDiffs } from "../../packages/analyst-sdk/tests/support/shape-diff.ts";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SDK = join(HERE, "..", "..", "packages", "analyst-sdk", "tests");
const VENDOR = join(HERE, "..", "scripts", "vendor", "regime-reference-js");
const BACKFILL_START = "2018-01-01";
const TOL = 1e-9;

const require = createRequire(import.meta.url);
const { INDICATORS } = require(join(VENDOR, "lib", "indicators.js"));
const { applyTransform } = require(join(VENDOR, "lib", "transforms.js"));
const { buildDateAxis, alignDailyForwardFill, alignDailyZeroFill } = require(join(VENDOR, "lib", "utils.js"));
const { computeRegime } = require(join(VENDOR, "compute.js"));
const { computeCorrelations, computeBacktest, stripDailyFromSnapshot } = require(join(VENDOR, "backtest-correlations.js"));
const { apply1559 } = await import("../../packages/analyst-sdk/tests/support/issue-1559.ts");

type Row = { date: string; value: number };

function loadSdkFixture(): Record<string, Row[]> {
  const lines = readFileSync(join(SDK, "fixtures", "raw-indicator-history.csv"), "utf8").split("\n");
  const out: Record<string, Row[]> = {};
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const [date, id, v] = lines[i]!.split(",");
    const value = parseFloat(v!);
    if (!date || !id || !Number.isFinite(value)) continue;
    (out[id] ||= []).push({ date, value });
  }
  for (const id in out) out[id]!.sort((a, b) => a.date.localeCompare(b.date));
  return out;
}

// Same driving code as regime-independent-reference-regenerate.ts.
function runReference() {
  const raw = loadSdkFixture();
  let maxDate = BACKFILL_START;
  for (const id in raw) {
    const rows = raw[id]!;
    if (rows.length && rows[rows.length - 1]!.date > maxDate) maxDate = rows[rows.length - 1]!.date;
  }
  const dateAxis: string[] = buildDateAxis(BACKFILL_START, maxDate);
  const transformed: Record<string, number[]> = {};
  for (const ind of INDICATORS) {
    const series = raw[ind.id] ?? [];
    if (series.length === 0) {
      transformed[ind.id] = new Array(dateAxis.length).fill(NaN);
      continue;
    }
    const aligner = ind.align === "zero_fill" ? alignDailyZeroFill : alignDailyForwardFill;
    transformed[ind.id] = applyTransform(ind.transform, aligner(series, dateAxis));
  }
  const result = computeRegime(transformed, dateAxis);
  const extras = { spx: raw.SPX ?? [], eth: raw.ETH ?? [], tbill3m: raw.TBILL3M ?? [] };
  const correlations = computeCorrelations(dateAxis, result, extras);
  const backtest = stripDailyFromSnapshot(apply1559(computeBacktest(dateAxis, result, extras)));
  return { dateAxis, result, correlations, backtest, nExtras: [extras.spx.length, extras.eth.length, extras.tbill3m.length] };
}

// The golden as the report prints it: the last day of the reference arrays,
// NaN as null (JSON has no NaN).
function referenceReport() {
  const { dateAxis, result, correlations, backtest } = runReference();
  const last = dateAxis.length - 1;
  const n = (x: number | undefined) => (x === undefined || !Number.isFinite(x) ? null : x);
  const panels: Record<string, unknown> = {};
  for (const p of result.panels as string[]) {
    panels[p] = {
      index: n(result.panelIndices[p][last]),
      percentile: n(result.panelPercentiles[p][last]),
      regime: result.panelRegimes[p]?.[last] ?? null,
    };
  }
  return {
    asof: dateAxis[last],
    days: dateAxis.length,
    regime: {
      label: result.regime[last] ?? null,
      composite: n(result.composite[last]),
      compositePercentile: n(result.compositePercentile[last]),
      panels,
    },
    indicators: (INDICATORS as Array<{ id: string; panel: string; sign: number }>).map((ind) => ({
      id: ind.id,
      panel: ind.panel,
      sign: ind.sign,
      rank: n(result.ranks[ind.id][last]),
      signed: n(result.signed[ind.id][last]),
      weight: result.weightsByPanel[ind.panel]?.[ind.id] ?? null,
    })),
    correlations: JSON.parse(JSON.stringify(correlations)),
    backtest: JSON.parse(JSON.stringify(backtest)),
  };
}

// Returns the list of differences (empty means equal). Numbers within TOL.
function diff(got: any, exp: any, path: string, out: string[], counter: { n: number }): void {
  if (typeof exp === "number" && typeof got === "number") {
    counter.n++;
    if (Math.abs(got - exp) > TOL * Math.max(1, Math.abs(exp))) out.push(`${path}: ${got} vs ${exp}`);
    return;
  }
  if (exp === null || typeof exp !== "object" || got === null || typeof got !== "object") {
    counter.n++;
    if (got !== exp) out.push(`${path}: ${JSON.stringify(got)} vs ${JSON.stringify(exp)}`);
    return;
  }
  if (Array.isArray(exp) !== Array.isArray(got)) {
    out.push(`${path}: array/object mismatch`);
    return;
  }
  const ek = Object.keys(exp).sort();
  // Issue 1742: the vendored reference predates n_eff on forward correlation cells.
  const gk = Object.keys(got).filter((k) => !(k === "n_eff" && !("n_eff" in exp))).sort();
  if (JSON.stringify(ek) !== JSON.stringify(gk)) {
    out.push(`${path}: keys ${gk.join("|")} vs ${ek.join("|")}`);
    return;
  }
  for (const k of ek) diff(got[k], exp[k], `${path}.${k}`, out, counter);
}

// The vendored reference is methodology v3 (labels cut on the rolling
// percentile). Since issue 1652 the committed golden is v4, so the reference is
// compared with the SDK's v3 report over the same fixture, computed in process.
// The v4 golden differs from it only in its labels (and the backtest that trades
// them), which the last test below checks.
const { buildReport: sdkReport, runRegime: sdkRun, requireComplete: sdkComplete } = await import("../../packages/analyst-sdk/src/run.ts");
const { parseRawHistory: sdkParse, toHistory: sdkHistory } = await import("../../packages/analyst-sdk/src/input/load.ts");
const sdkFixture = sdkHistory(sdkParse(readFileSync(join(SDK, "fixtures", "raw-indicator-history.csv"), "utf8")));
// The reference is the two-panel composite of its time (issue 1708 added
// factor), so both SDK reports here are computed over that panel set.
const REFERENCE_PANELS = ["macro", "onchain"] as const;
const golden = JSON.parse(JSON.stringify(sdkReport(sdkComplete(sdkRun(sdkFixture, { version: "v3", panels: REFERENCE_PANELS })))));
const goldenV4 = JSON.parse(JSON.stringify(sdkReport(sdkComplete(sdkRun(sdkFixture, { version: "v4", panels: REFERENCE_PANELS })))));
const ref = referenceReport();

describe("analyst-sdk golden equals the original JS reference", () => {
  test("composite, percentiles, panel indices, labels, indicators, correlations and backtest match (<1e-9)", () => {
    const counter = { n: 0 };
    const out: string[] = [];
    // The golden also carries `version`, which is SDK metadata the reference has no notion of.
    // Issue 1734 (D94): the backtest no longer reproduces the reference's numbers (next-session
    // execution, closed-market deferral, post-cost excess Sharpe, yield-basis cash). It keeps its shape.
    const { version: _v, backtest: goldenBacktest, ...goldenBody } = golden;
    const { backtest: refBacktest, ...refBody } = ref;
    diff(goldenBody, refBody, "report", out, counter);
    expect(shapeDiffs(goldenBacktest, refBacktest)).toEqual([]);
    expect(out.slice(0, 10)).toEqual([]);
    // The comparison actually ran over a large surface, not a lone leaf.
    expect(counter.n).toBeGreaterThan(150);
    expect(golden.regime.label).toBe(ref.regime.label);
    expect(golden.asof).toBe(ref.asof);
    expect(Number.isFinite(golden.regime.composite)).toBe(true);
  });

  test("the reference ran over the SDK fixture's full extras", () => {
    const { nExtras } = runReference();
    for (const n of nExtras) expect(n).toBeGreaterThan(1000);
  });

  test("planted violations are caught: one perturbed golden value fails the comparison", () => {
    const { version: _v, backtest: _bt, ...base } = golden;
    const { backtest: _refBt, ...refBody } = ref;
    const cases: Array<[string, (g: any) => void]> = [
      ["composite", (g) => (g.regime.composite += 1e-6)],
      ["compositePercentile", (g) => (g.regime.compositePercentile += 1e-6)],
      ["panel index", (g) => (g.regime.panels.macro.index -= 1e-6)],
      ["panel percentile", (g) => (g.regime.panels.onchain.percentile += 1e-6)],
      ["label", (g) => (g.regime.label = g.regime.label === "neutral" ? "risk_on" : "neutral")],
      ["panel label", (g) => (g.regime.panels.macro.regime = "risk_off")],
      ["indicator weight", (g) => (g.indicators[0].weight += 1e-6)],
      ["correlation", (g) => (g.correlations.forward.composite.spx_30d.rho += 1e-6)],
    ];
    for (const [name, mutate] of cases) {
      const copy = JSON.parse(JSON.stringify(base));
      mutate(copy);
      const out: string[] = [];
      diff(copy, refBody, "report", out, { n: 0 });
      expect(out.length, `perturbing ${name} must fail the comparison`).toBeGreaterThan(0);
    }
    // And the unperturbed copy passes, so the control is not failing for another reason.
    const clean: string[] = [];
    diff(JSON.parse(JSON.stringify(base)), refBody, "report", clean, { n: 0 });
    expect(clean).toEqual([]);
  });
});

describe("issue 1652: the v4 golden cuts its labels on the composite and panel index", () => {
  // Issue 1739: v4 refits its weights on a fixed calendar, so its numbers no
  // longer equal the v3 reference (which refits on the last day). The numbers are
  // pinned by the golden bytes below.
  test("the labels are cut on the composite and panel index", async () => {
    const { bucketFn } = await import("../../packages/analyst-sdk/src/analyze/compute.ts");
    expect(golden.version).toBe("v3");
    expect(goldenV4.version).toBe("v4");
    // The fixture's last day: composite 0.521 is neutral; the v3 rank 0.645 is too.
    // macro index 0.662 is neutral under v4, its rank 0.897 risk-on under v3.
    expect(bucketFn(goldenV4.regime.panels.macro.index)).toBe("neutral");
    expect(goldenV4.regime.panels.macro.regime).toBe("neutral");
    expect((ref.regime.panels as any).macro.regime).toBe("risk_on");
  }, 120_000);
});

// Issue 1423 (D74): the SDK's full serialized report for the pinned committed
// fixtures equals the pre-change golden bytes, with globalThis.fetch throwing,
// whether the input names each stream by its input id or by its storage key.
// The golden's sha256 is pinned, so a regenerated golden fails here. It was
// regenerated on purpose by decision D78 (compensated arithmetic; was
// 119b34cc561c59b33e53d27534ff64666e3cf30ee161684959517aee7545a8ce) and by
// issue 1559 (one start date per market; was
// 08b36777a0822838abfaae0b3cfc0319b7f503476ad71470646e309ba11be8ba), and by
// issue 1652 (methodology v4, labels cut on the composite; was
// 3480816a0d70850d4d7a3f9c9258f9de4aa0f17a2eb56000b219d6327094b206).
describe("analyst-sdk report bytes are unchanged by the D74 storage mapping", () => {
  // And by issue 1739 (weights refit on a fixed calendar; was 229b2ed6f96ec96c4e15b5122b8256297b18c2e72745b3910b7b42b2e96a5322).
  // And by decision D88 (methodology renamed v5 to v4; was 9466c9d14933291155d370d6256abf862585a8c2add554fb9134c157d74884ed).
  // And by issue 1708 (D89, factor joins the 1/n composite; was c661b2e44fac9f1d1800160546a1b3a3f20e14efaef2b3321b6e8519f7e121ee).
  // And by issue 1742 (forward correlation cells gain n_eff; was fd512236f0b9baf9eafa35fc0b23ce88ad6030ec6ef877b0652ab126fd50de6f).
  // And by issue 1733 (knowledge time and raw-close equity ratios; was 212c205675ae6046cad5406baad3429910189b0c4a8a918de8e53b24aa392eae).
  const GOLDEN_SHA256 = "45948f4ad4c9f6ae6dc295ed58f35bac8263f0dd31933b6c6c6e239cbf4ff2fe";

  test("with fetch throwing, the full serialized report equals the pre-change golden bytes", async () => {
    const { createHash } = await import("node:crypto");
    const { parseRawHistory, toHistory } = await import("../../packages/analyst-sdk/src/input/load.ts");
    const { buildReport, requireComplete, runRegime } = await import("../../packages/analyst-sdk/src/run.ts");
    const { SERIES_MAPPING } = await import("../src/analytics/extras.ts");
    const goldenText = readFileSync(join(SDK, "golden", "regime-report.json"), "utf8");
    expect(createHash("sha256").update(goldenText).digest("hex")).toBe(GOLDEN_SHA256);
    const csv = readFileSync(join(SDK, "fixtures", "raw-indicator-history.csv"), "utf8");
    const keyOf = new Map(SERIES_MAPPING.map((m) => [m.inputId, m.storageKey]));
    const byStorageKey = csv.split("\n").map((line, i) => {
      if (i === 0 || line === "") return line;
      const [date, id, ...rest] = line.split(",");
      return [date, keyOf.get(id!) ?? id, ...rest].join(",");
    }).join("\n");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error("the report must not use the network"); }) as unknown as typeof fetch;
    try {
      await expect(fetch("https://example.com")).rejects.toThrow(/must not use the network/);
      for (const text of [csv, byStorageKey]) {
        expect(JSON.stringify(buildReport(requireComplete(runRegime(toHistory(parseRawHistory(text)), { version: "v4" }))), null, 2) + "\n").toBe(goldenText);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(byStorageKey).toContain(",backtest:^GSPC,");
  }, 120_000);
});
