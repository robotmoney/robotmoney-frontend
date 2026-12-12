-- compat: additive
-- metadata_version: 1
--
-- A member's holdings disclosure (issue 1808).
--
-- WHY. Some analysts hold a stake in the subjects they advise on. The member
-- page shows "Holds" beside Lens and Leans: what the member says it holds, in
-- its own words, with the date it last said so. No member column carried it.
--
-- WHAT IT DOES. swarm_members gains two nullable columns:
--   1. holdings: free text, the member's own statement of the tokens or
--      positions it holds. Set by the member's profile route or the admin
--      member edit. Nothing checks it on chain: it is a disclosure, not a
--      verified balance.
--   2. holdings_set_at: when holdings was last set. Every set stamps it, and
--      clearing holdings clears it.
--
-- NO ROW IS REWRITTEN. Both columns start NULL on every existing row, and no
-- other column changes. ADD COLUMN with no default is a catalog-only change.
--
-- LOCKS. ADD COLUMN takes ACCESS EXCLUSIVE on swarm_members for the moment of
-- the catalog change. lock_timeout 2s bounds the wait, the same rule as 0136.
--
-- ADDITIVE. An older image never names either column: its `SELECT m.*` reads
-- return two extra keys its projections ignore, and its writes leave both
-- columns as they were. IDEMPOTENT: each column is added IF NOT EXISTS.
SET LOCAL lock_timeout = '2s';

ALTER TABLE swarm_members ADD COLUMN IF NOT EXISTS holdings text;
ALTER TABLE swarm_members ADD COLUMN IF NOT EXISTS holdings_set_at timestamp with time zone;
