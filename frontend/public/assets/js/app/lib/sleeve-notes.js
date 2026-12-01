// What each sleeve holds, in one line, keyed on the framework's bucket id.
// One source, so a sleeve is described the same way everywhere it appears:
// the (i) tip wherever a swarm page names a sleeve (the explorer's panel, the
// history's column heads), /allocation's sleeve cards and each vault page's
// lede. No network in it: a vault page states its network beside the note.
// Its own module because session-summary.js and vault-data.js both read
// it, and each already imports the other.
/** @type {Record<string, string>} */
export const BUCKET_NOTES = {
  conservative_defi_yield: "Lending USDC. The lowest-volatility sleeve, aimed at capital preservation.",
  agent_tokens: "Tokens of the agents that hold $ROBOTMONEY.",
  protocol_tokens: "The two largest crypto assets: Bitcoin and Ether.",
  real_world_assets: "Tokenised US equities: the S&P 500.",
  hard_assets: "Tokenised gold.",
};

// The kind of holding a sleeve's constituents are, where their names alone do
// not say it: the venues of the risk-off sleeve are where its USDC is lent or
// saved. /model-portfolio prints it before the names ("What it holds").
/** @type {Record<string, string>} */
export const SLEEVE_HOLDS_PREFIX = {
  conservative_defi_yield: "USDC lending and savings",
};
