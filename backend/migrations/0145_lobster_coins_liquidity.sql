-- compat: additive
-- metadata_version: 1
--
-- Each token reports its onchain liquidity (issue 1363).
--
-- WHY. Market cap says how big a token is. Liquidity says whether a position
-- can be entered or exited. projects.refresh_coins already reads DexScreener
-- pairs that carry liquidity.usd, but lobster_coins had no column for it.
--
-- WHAT IT DOES. lobster_coins gains one nullable column, liquidity_usd: the
-- USD liquidity of the DexScreener pair dexScreenerBest selects for the coin.
-- projects.refresh_coins writes it in the same UPDATE as price and market cap,
-- so it shares refreshed_at. NULL means unknown (no contract address, no
-- qualifying pair, or never refreshed), never 0.
--
-- NO ROW IS REWRITTEN. The column starts NULL on every existing row. ADD
-- COLUMN with no default is a catalog-only change.
--
-- LOCKS. ADD COLUMN takes ACCESS EXCLUSIVE on lobster_coins for the moment of
-- the catalog change. lock_timeout 2s bounds the wait, the same rule as 0136.
--
-- ADDITIVE. An older image never names the column: its reads list columns by
-- name and its UPDATE leaves the column as it was. IDEMPOTENT: the column is
-- added IF NOT EXISTS.
SET LOCAL lock_timeout = '2s';

ALTER TABLE lobster_coins ADD COLUMN IF NOT EXISTS liquidity_usd numeric;
