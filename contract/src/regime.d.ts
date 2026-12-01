// Types for the canonical regime-classification module (see regime.js).

export type RegimeLabel = "risk_off" | "neutral" | "risk_on";

export const REGIME_RISK_OFF: number;
export const REGIME_RISK_ON: number;

export interface RegimeMethod {
  readonly id: "composite-v1";
  readonly inputs: readonly ["macro", "onchain"];
  readonly context: "trailing-3y-rolling-percentile";
  readonly basis: "utc-daily-close";
  readonly cuts: {
    readonly risk_off: 0.33;
    readonly risk_on: 0.67;
  };
}

export const REGIME_METHOD: RegimeMethod;

/**
 * Classify the series the regime label is cut on into its canonical label:
 * the composite under v4, its rank since inception (compositeRank) under v5
 * (issue 1798). value < REGIME_RISK_OFF → "risk_off"; value >= REGIME_RISK_ON → "risk_on"; else "neutral".
 */
export function classifyRegime(composite: number): RegimeLabel;

