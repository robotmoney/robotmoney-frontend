// The portfolio backtests stage of a regime run (issue 1767; analytics
// requirements section 5.6). A run whose methodology version has a row in
// REGIME_PORTFOLIO_BACKTESTS (v5) computes every backtest of the /optimizers
// page inside that run, after its kept record, its reference backtest and its
// rows are built, and freezes the result as its `portfolio_backtests` artifact.
//
// NO PORTFOLIO MATH HERE (D57). The stage only calls the SDK: labelStrategyCurves
// and computePortfolioWeighting under the row's preset, then the three output
// checks (equityCurveViolations, crossCurveViolations, weightingRuleViolations)
// with the arguments the workbench's build passes them, and
// portfolioBacktestsArtifact to assemble the element. Any check sentence fails
// the stage.
//
// FAILURE ISOLATION. runPortfolioBacktests catches every failure (a throw, a
// price key with no rows, an invalid price, a check sentence) and records a
// warn stage whose message starts 'portfolio backtests failed'. The run keeps
// its rows and its reference backtest unchanged, still succeeds, and freezes
// no portfolio_backtests artifact.
import { cutAtAsof } from "./prepare.ts";
import { LEDGER_EXTRA_KEYS, PORTFOLIO_INPUT_IDS } from "./extras.ts";
import { REGIME_PORTFOLIO_BACKTESTS, type PortfolioBacktestsRow, type RegimeVersion } from "./analyze/regime-versions.ts";
import { buildOutputArtifact } from "./output-snapshots.ts";
import { labelStrategyCurves, carryForward, type CurveGroup } from "../../../packages/analyst-sdk/src/analyze/equity-curves.ts";
import { computePortfolioWeighting } from "../../../packages/analyst-sdk/src/allocate/weighting-rules.ts";
import { crossCurveViolations, equityCurveViolations, weightingRuleViolations } from "../../../packages/analyst-sdk/src/analyze/curve-checks.ts";
import { portfolioBacktestsArtifact, type PortfolioBacktestsElement } from "../../../packages/analyst-sdk/src/report/optimizers.ts";
import type { Point, RawIndicatorHistory } from "./types.ts";
import type { Logger } from "./access/data-source.ts";
import type { LedgerRun } from "./publish.ts";

/**
 * The functions the stage calls, read through this object so a test can plant
 * a stage that throws or a check that returns a violation. Production never
 * replaces them.
 */
export const portfolioBacktestsSeams = {
  equityCurveViolations,
  crossCurveViolations,
  weightingRuleViolations,
  compute: (input: PortfolioBacktestsStageInput, row: PortfolioBacktestsRow): PortfolioBacktestsElement => computePortfolioBacktests(input, row),
};

/** The five prices the stage reads, each under the storage key the run's committed read returned it from. */
export const PORTFOLIO_PRICE_KEYS = Object.freeze({
  btc: { storageKey: "research:BTC-USD", inputId: PORTFOLIO_INPUT_IDS.btc },
  eth: { storageKey: LEDGER_EXTRA_KEYS.eth.ledgerKey, inputId: LEDGER_EXTRA_KEYS.eth.inputId },
  sp500: { storageKey: LEDGER_EXTRA_KEYS.spx.ledgerKey, inputId: LEDGER_EXTRA_KEYS.spx.inputId },
  gld: { storageKey: "yahoo:GLD", inputId: PORTFOLIO_INPUT_IDS.gld },
  cash: { storageKey: LEDGER_EXTRA_KEYS.tbill3m.ledgerKey, inputId: LEDGER_EXTRA_KEYS.tbill3m.inputId },
} as const);

export type PortfolioPriceName = keyof typeof PORTFOLIO_PRICE_KEYS;

/** What the stage computes from: the run's kept record and its committed prices. */
export interface PortfolioBacktestsStageInput {
  methodology: string;
  /** The record's axis: a full daily calendar ending on the run's as-of day. */
  dateAxis: readonly string[];
  /** The composite label and value, and each panel's label, on every axis day. */
  regime: readonly (string | null)[];
  composite: readonly number[];
  panelRegimes: Readonly<Record<string, readonly (string | null)[]>>;
  /** The five prices, by name (cash: the DTB3 discount quotes, percent). */
  prices: Readonly<Record<PortfolioPriceName, readonly Point[]>>;
}

/**
 * Compute the element under `row`: every curve group, the weighting figures,
 * and the output checks. Throws on a price key with no rows on or before the
 * last axis day, an invalid price, or any check sentence (the first few are
 * named).
 */
export function computePortfolioBacktests(input: PortfolioBacktestsStageInput, row: PortfolioBacktestsRow): PortfolioBacktestsElement {
  const P = row.preset;
  const { dateAxis } = input;
  const asof = dateAxis[dateAxis.length - 1];
  if (asof === undefined) throw new RangeError("the kept record has no axis day");
  const px = {} as Record<PortfolioPriceName, Point[]>;
  for (const [name, key] of Object.entries(PORTFOLIO_PRICE_KEYS) as [PortfolioPriceName, (typeof PORTFOLIO_PRICE_KEYS)[PortfolioPriceName]][]) {
    const pts = cutAtAsof(input.prices[name] ?? [], asof);
    if (pts.length === 0) throw new RangeError(`${key.storageKey} has no rows on or before ${asof}`);
    const bad = pts.find((p) => !Number.isFinite(p.value) || (name !== "cash" && !(p.value > 0)));
    if (bad) throw new RangeError(`${key.storageKey} has the invalid price ${bad.value} on ${bad.date}`);
    px[name] = pts.map((p) => ({ date: p.date, value: p.value }));
  }
  const cashQuotes = px.cash;
  const groupOptions = { trading: P.trading, sampling: P.sampling, windows: P.windows };
  const markets = labelStrategyCurves(dateAxis, { regime: input.regime, panelRegimes: input.panelRegimes }, { eth: px.eth, sp500: px.sp500 }, cashQuotes, groupOptions);
  const weighting = computePortfolioWeighting(dateAxis, input.regime, { btc: px.btc, eth: px.eth, sp500: px.sp500, gld: px.gld }, cashQuotes, { ...groupOptions, ...P.weightingRules });
  const carried = carryForward(input.regime);
  const groups: Record<string, CurveGroup> = { eth: markets.eth!, sp500: markets.sp500!, mixed: markets.mixed!, portfolio_weighting_rules: weighting.curves };

  const { trailingMonths, commonPeriodMonths } = P.windows;
  const negativeQuoteDays = cashQuotes.filter((q) => q.value < 0).map((q) => q.date);
  const { riskBudget, riskOnShare, markowitz } = P.weightingRules;
  const checks = portfolioBacktestsSeams;
  const violations = [
    ...Object.entries(groups).flatMap(([g, curves]) => Object.entries(curves).flatMap(([n, c]) => checks.equityCurveViolations(`${g}.${n}`, c, { trailingMonths, sampling: P.sampling, negativeQuoteDays }))),
    ...checks.crossCurveViolations(groups, { lastAxisDay: asof, trailingMonths, commonPeriodMonths }),
    ...checks.weightingRuleViolations(weighting.figures, { riskBudget, expectedReturn: markowitz.expectedReturn, riskOnShare, label: carried[carried.length - 1] ?? null }),
  ];
  if (violations.length > 0) throw new Error(`${violations.length} output check(s) failed: ${violations.slice(0, 3).join("; ")}`);

  return portfolioBacktestsArtifact({ asof, methodology: input.methodology, dateAxis, labels: carried, composite: input.composite, markets, weighting });
}

/** The kept record a run computed from (a RunResult's non-enumerable keptRun). */
export interface KeptRecordLike {
  dateAxis: string[];
  regime: (string | null)[];
  composite: number[];
  /** The series the label is cut on under v5 (issue 1798); the frozen element's `composite` is it. */
  compositeRank?: number[];
  panelRegimes: Record<string, (string | null)[]>;
}

/**
 * The stage inside one run. Does nothing for a version with no row. Otherwise
 * computes the element from the run's kept record and its committed prices,
 * captures it for the run's terminal package and records the outcome and the
 * artifact checksum in the run's report; or, on any failure, records a warn
 * stage 'portfolio backtests failed: ...' and captures nothing.
 */
export function runPortfolioBacktests(
  run: LedgerRun,
  x: { version: RegimeVersion; record: KeptRecordLike | undefined; extras: { spx: Point[]; eth: Point[]; tbill3m: Point[] }; portfolioPrices: RawIndicatorHistory; logger: Logger },
): void {
  const row = REGIME_PORTFOLIO_BACKTESTS[x.version];
  if (!row) return;
  const t0 = new Date();
  try {
    const r = x.record;
    if (!r) throw new Error(`regime methodology ${x.version} produced no kept record`);
    const element = portfolioBacktestsSeams.compute(
      {
        methodology: x.version,
        dateAxis: r.dateAxis,
        regime: r.regime,
        // The label series (compositeRank under v5, issue 1798), so the frozen artifact is unchanged.
        composite: r.compositeRank ?? r.composite,
        panelRegimes: r.panelRegimes,
        prices: {
          btc: x.portfolioPrices[PORTFOLIO_PRICE_KEYS.btc.inputId] ?? [],
          eth: x.extras.eth,
          sp500: x.extras.spx,
          gld: x.portfolioPrices[PORTFOLIO_PRICE_KEYS.gld.inputId] ?? [],
          cash: x.extras.tbill3m,
        },
      },
      row,
    );
    const rows = [element];
    const artifact = buildOutputArtifact("portfolio_backtests", rows);
    run.portfolioBacktests = rows;
    run.results.portfolioBacktests = { status: "ok", asof: element.asof, sha256: artifact.checksum, bytes: artifact.bytes.length };
    run.collector.stage("analyze", "ok", `computed the portfolio backtests of ${element.asof} (${artifact.bytes.length} bytes, sha256 ${artifact.checksum})`, t0);
  } catch (e: any) {
    const message = `portfolio backtests failed: ${e?.message ?? e}`;
    run.portfolioBacktests = null;
    run.results.portfolioBacktests = { status: "failed", error: String(e?.message ?? e) };
    x.logger.error?.(`[analytics] regime ${x.version} ${message}`);
    run.collector.stage("analyze", "warn", message, t0);
  }
}
