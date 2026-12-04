// The six optimizers by the API's keys, as /optimizers names them (Lex's page,
// #1756), and the sleeve each risk-on asset belongs to. One source for the
// optimizers page and the home page's teaser, so a method keeps one name.

/** @type {Record<string, string>} */
export const ENGINE_LABEL = {
  naive: "Equal weight",
  inverse_vol: "Inverse volatility",
  equal_risk: "Risk budget: parity",
  risk_budget: "Risk budget: crypto",
  min_variance: "Minimum variance",
  markowitz: "Markowitz",
};

// The API's risk-on assets as the model portfolio's sleeves, so each wears
// its sleeve's name and hue (lib/session-summary.js bucketLabel, bucketHue).
/** @type {Record<string, string>} */
export const ASSET_SLEEVE = {
  crypto: "protocol_tokens",
  us_equities: "real_world_assets",
  gold: "hard_assets",
};
