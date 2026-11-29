// Issue 1767: the backend stage module (analytics/portfolio-backtests.ts) on
// issue 1766's committed fixture, packages/analyst-sdk/tests/fixtures/
// optimizers-page/: the five price series as stored in csv-backups backup
// 2026-11-17T000000Z up to 2026-11-16, and Lex's reference-optimizers.json.
// The labels are the v5 labels of the committed lex-equity-golden outputs.json
// on the daily axis from its first day to its last (a day the golden does not
// serve has no label and keeps the last one).
//
// Under the v5 row the served figures stay within the workbench's tolerance of
// Lex's file, not equal to it: the preset trades a session later on each
// asset's own calendar and earns the discount quote's yield. A copy of the file
// with one Sharpe ratio moved by 0.06 fails (the negative control). The
// stage's element equals issue 1766's functions called directly, every number
// equal as a double, and a planted violation from each output check makes the
// stage throw. No file of the fixture is copied: a missing one fails loudly.
import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { computePortfolioBacktests, portfolioBacktestsSeams, type PortfolioBacktestsStageInput } from "../src/analytics/portfolio-backtests.ts";
import { REGIME_PORTFOLIO_BACKTESTS } from "../src/analytics/analyze/regime-versions.ts";
import { sha256Hex } from "../src/analytics/run-ledger.ts";
import { canonicalArtifactBytes } from "../src/analytics/output-snapshots.ts";
import { labelStrategyCurves } from "../../packages/analyst-sdk/src/analyze/equity-curves.ts";
import { computePortfolioWeighting, WEIGHTING_RULE_KEYS } from "../../packages/analyst-sdk/src/allocate/weighting-rules.ts";
import { crossCurveViolations, equityCurveViolations, weightingRuleViolations } from "../../packages/analyst-sdk/src/analyze/curve-checks.ts";
import { shapeOptimizers, type OptimizersSnapshot, type PortfolioBacktestsElement } from "../../packages/analyst-sdk/src/report/optimizers.ts";
import type { Point } from "../src/analytics/types.ts";

setDefaultTimeout(300_000);

const SDK_TESTS = join(import.meta.dir, "../../packages/analyst-sdk/tests");
const FIXTURE = join(SDK_TESTS, "fixtures/optimizers-page");
const GOLDEN = join(SDK_TESTS, "fixtures/lex-equity-golden/outputs.json");
const REFERENCE_SHA256 = "49995e9081ddbda834ee9e53552bfec80d9ffd2503f54b45d17731cfee1b7905";
/** The workbench's tolerance against Lex's file, since inception. */
const TOLERANCE = { sharpe: 0.05, cagr: 0.01, final_value: 0.06 } as const;
const ROW = REGIME_PORTFOLIO_BACKTESTS.v5!;

const read = (name: string) => readFileSync(join(FIXTURE, name));
type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

interface ReferenceLine {
  key: string;
  money?: Record<string, number>;
  risk?: Record<string, number>;
  stats: { final_value: number; cagr: number; sharpe: number };
}
interface Reference {
  engines: ReferenceLine[];
  benchmarks: ReferenceLine[];
  covariance_1y: number[][];
  covariance_full: number[][];
}

/** The stage's input from the fixture: the golden's v5 labels on a full daily axis and the five stored price series. */
function fixtureInput(): PortfolioBacktestsStageInput {
  const prices = JSON.parse(read("prices.json").toString("utf8")) as { keys: Record<string, string>; series: Record<string, [string, number][]> };
  const series = (id: string): Point[] => prices.series[prices.keys[id]!]!.map(([date, value]) => ({ date, value }));
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as {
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

/** Every key path of a JSON value with its JSON type; an array's elements share the path `[]`. */
function keyPaths(v: Json, path = "$", out = new Map<string, string>()): Map<string, string> {
  const type = v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
  out.set(path, type);
  if (Array.isArray(v)) for (const x of v) keyPaths(x, `${path}[]`, out);
  else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) keyPaths(x, `${path}.${k}`, out);
  return out;
}

/** Every gap past the tolerance between the served snapshot and Lex's file, one sentence each. */
function referenceGaps(snap: OptimizersSnapshot, ref: Reference): string[] {
  const gaps: string[] = [];
  const served = new Map<string, { stats: { final_value: number; cagr: number; sharpe: number }; money?: Record<string, number>; risk?: Record<string, number> }>(
    [...snap.engines, ...snap.benchmarks].map((l) => [l.key, l]),
  );
  for (const line of [...ref.engines, ...ref.benchmarks]) {
    const s = served.get(line.key);
    if (!s) {
      gaps.push(`no served ${line.key}`);
      continue;
    }
    if (Math.abs(s.stats.sharpe - line.stats.sharpe) > TOLERANCE.sharpe) gaps.push(`${line.key}: Sharpe ratio ${s.stats.sharpe} against ${line.stats.sharpe}`);
    if (Math.abs(s.stats.cagr - line.stats.cagr) > TOLERANCE.cagr) gaps.push(`${line.key}: CAGR ${s.stats.cagr} against ${line.stats.cagr}`);
    if (Math.abs(s.stats.final_value / line.stats.final_value - 1) > TOLERANCE.final_value) gaps.push(`${line.key}: final value ${s.stats.final_value} against ${line.stats.final_value}`);
  }
  for (const line of ref.engines) {
    const s = served.get(line.key)!;
    const tol = line.key === "markowitz" ? 0.03 : 1e-4;
    for (const part of ["money", "risk"] as const) {
      for (const [cls, want] of Object.entries(line[part] ?? {})) if (!(Math.abs(s[part]![cls]! - want) <= tol)) gaps.push(`${line.key}: ${part} share of ${cls} ${s[part]![cls]} against ${want}`);
    }
  }
  for (const k of ["covariance_1y", "covariance_full"] as const) {
    snap[k].forEach((row, i) => row.forEach((x, j) => {
      if (!(Math.abs(x - ref[k][i]![j]!) <= 1e-6)) gaps.push(`${k}[${i}][${j}] ${x} against ${ref[k][i]![j]}`);
    }));
  }
  return gaps;
}

const original = { ...portfolioBacktestsSeams };
afterEach(() => Object.assign(portfolioBacktestsSeams, original));

let input: PortfolioBacktestsStageInput;
let element: PortfolioBacktestsElement;
let snap: OptimizersSnapshot;
let ref: Reference & Json;

beforeAll(() => {
  expect(sha256Hex(new Uint8Array(read("reference-optimizers.json")))).toBe(REFERENCE_SHA256);
  ref = JSON.parse(read("reference-optimizers.json").toString("utf8"));
  input = fixtureInput();
  element = computePortfolioBacktests(input, ROW);
  const checksum = sha256Hex(canonicalArtifactBytes([element]));
  snap = shapeOptimizers(element, { checksum, run: { runId: "1", artifactId: "1", vintageId: "1", methodology: "v5" } });
});

describe("the stage on issue 1766's optimizers-page fixture, under the v5 row (issue 1767)", () => {
  test("the element is the golden's last day under methodology v5", () => {
    expect(element.asof).toBe("2026-11-16");
    expect(element.methodology).toBe("v5");
    expect(element.optimizers.rebalance_date).toBe("2026-11-01");
    expect(element.regime_model.state).toBe("risk_off");
  });

  test("shapeOptimizers has every key path of reference-optimizers.json with the same JSON type", () => {
    const want = keyPaths(ref as Json);
    const got = keyPaths(snap as unknown as Json);
    const missing = [...want].filter(([p, t]) => got.get(p) !== t).map(([p, t]) => `${p}: ${t} against ${got.get(p) ?? "absent"}`);
    expect(missing).toEqual([]);
    expect(snap.engines.map((e) => e.key)).toEqual((ref.engines as ReferenceLine[]).map((e) => e.key));
    expect(snap.benchmarks.map((e) => e.key)).toEqual((ref.benchmarks as ReferenceLine[]).map((e) => e.key));
  });

  test("each engine and benchmark, the risk rules' shares, Markowitz's and both covariances stay within the tolerance of Lex's file", () => {
    expect(referenceGaps(snap, ref)).toEqual([]);
  });

  test("a copy of the file with one Sharpe ratio moved by 0.06 fails", () => {
    const tampered = structuredClone(ref);
    // naive's Sharpe ratio sits above Lex's: moving his up by 0.06 could close the gap, so it moves down
    tampered.engines[0]!.stats.sharpe -= 0.06;
    const gaps = referenceGaps(snap, tampered);
    expect(gaps.length).toBe(1);
    expect(gaps[0]).toMatch(/^naive: Sharpe ratio/);
  });

  test("the element's groups and figures deep-equal labelStrategyCurves and computePortfolioWeighting called directly, every number equal as a double", () => {
    const P = ROW.preset;
    const options = { trading: P.trading, sampling: P.sampling, windows: P.windows };
    const px = input.prices;
    const markets = labelStrategyCurves(input.dateAxis, { regime: input.regime, panelRegimes: input.panelRegimes }, { eth: px.eth as Point[], sp500: px.sp500 as Point[] }, px.cash as Point[], options);
    const weighting = computePortfolioWeighting(input.dateAxis, input.regime, { btc: px.btc as Point[], eth: px.eth as Point[], sp500: px.sp500 as Point[], gld: px.gld as Point[] }, px.cash as Point[], { ...options, ...P.weightingRules });
    expect(Object.keys(element.backtest)).toEqual(["eth", "sp500", "mixed", "portfolio_weighting_rules"]);
    expect(element.backtest.eth).toEqual(markets.eth!);
    expect(element.backtest.sp500).toEqual(markets.sp500!);
    expect(element.backtest.mixed).toEqual(markets.mixed!);
    expect(element.backtest.portfolio_weighting_rules).toEqual(weighting.curves);
    expect(element.optimizers).toEqual(weighting.figures);
    // toEqual compares numbers with Object.is: the same doubles, byte for byte once canonical.
    expect(new TextDecoder().decode(canonicalArtifactBytes([element.backtest.portfolio_weighting_rules]))).toBe(new TextDecoder().decode(canonicalArtifactBytes([weighting.curves])));
    for (const [g, curves] of Object.entries(element.backtest)) {
      expect({ g, n: Object.keys(curves).length }).toEqual({ g, n: 9 });
      for (const [n, c] of Object.entries(curves)) expect({ c: `${g}.${n}`, w: Object.keys(c.windows) }).toEqual({ c: `${g}.${n}`, w: ["since_inception", "trailing_12m", "trailing_36m", "trailing_60m"] });
    }
    expect(Object.keys(element.backtest.portfolio_weighting_rules)).toEqual([...WEIGHTING_RULE_KEYS, "stables_only", "sp500_hodl", "eth_hodl"]);
  });

  test("a planted violation from each output check makes the stage throw", () => {
    const planted = [
      ["equityCurveViolations", () => ["planted curve violation"]],
      ["crossCurveViolations", () => ["planted cross-curve violation"]],
      ["weightingRuleViolations", () => ["planted weighting-rule violation"]],
    ] as const;
    for (const [name, fn] of planted) {
      Object.assign(portfolioBacktestsSeams, original, { [name]: fn });
      expect(() => computePortfolioBacktests(input, ROW)).toThrow(new RegExp(fn()[0]!));
    }
    // The checks the stage calls are issue 1766's own.
    expect(original.equityCurveViolations).toBe(equityCurveViolations);
    expect(original.crossCurveViolations).toBe(crossCurveViolations);
    expect(original.weightingRuleViolations).toBe(weightingRuleViolations);
  });

  test("a price key with no rows and an invalid price fail the stage, naming the storage key", () => {
    expect(() => computePortfolioBacktests({ ...input, prices: { ...input.prices, btc: [] } }, ROW)).toThrow(/research:BTC-USD has no rows/);
    const gld = input.prices.gld.map((p, i) => (i === 10 ? { ...p, value: NaN } : p));
    expect(() => computePortfolioBacktests({ ...input, prices: { ...input.prices, gld } }, ROW)).toThrow(/yahoo:GLD has the invalid price NaN/);
  });
});
