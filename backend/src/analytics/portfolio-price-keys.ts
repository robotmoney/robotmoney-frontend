// The five prices a model-portfolio backtest marks with, each under the storage
// key the price archive holds it at and the input id a run reads it as. Kept
// in its own pure module (no I/O, no acquisition import) so the read-time
// track record (report/track-record.ts, issue 1772) shares the keys with the
// portfolio backtests stage without reaching that stage's acquisition imports
// (the issue 1421 downstream rule in scripts/tests/unit/analyst-sdk-purity.test.ts).
import { LEDGER_EXTRA_KEYS, PORTFOLIO_INPUT_IDS } from "./extras.ts";

/** The five prices the stage reads, each under the storage key the run's committed read returned it from. */
export const PORTFOLIO_PRICE_KEYS = Object.freeze({
  btc: { storageKey: "research:BTC-USD", inputId: PORTFOLIO_INPUT_IDS.btc },
  eth: { storageKey: LEDGER_EXTRA_KEYS.eth.ledgerKey, inputId: LEDGER_EXTRA_KEYS.eth.inputId },
  sp500: { storageKey: LEDGER_EXTRA_KEYS.spx.ledgerKey, inputId: LEDGER_EXTRA_KEYS.spx.inputId },
  gld: { storageKey: "yahoo:GLD", inputId: PORTFOLIO_INPUT_IDS.gld },
  cash: { storageKey: LEDGER_EXTRA_KEYS.tbill3m.ledgerKey, inputId: LEDGER_EXTRA_KEYS.tbill3m.inputId },
} as const);

export type PortfolioPriceName = keyof typeof PORTFOLIO_PRICE_KEYS;
