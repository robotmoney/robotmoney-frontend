-- compat: additive
-- metadata_version: 1
--
-- Drop analytics_vintage_members' two foreign keys into source_value_versions
-- and the index that served the second one (issue 1876).
--
-- WHY. POST /api/analytics/vintages ran 20.2 s on production about 90 s after
-- the v0.13.0 api swap, past the api's 10 s limit; 16.8 s of it was members_ms,
-- the transaction that inserts the vintage's ~24k member runs. Each run row
-- fired two foreign-key checks, and a foreign-key check is
-- `SELECT 1 FROM source_value_versions WHERE id = $1 FOR KEY SHARE`: a probe
-- of the primary key, then a row lock that writes the referenced heap tuple.
-- So every freeze read and DIRTIED the source_value_versions page of every
-- vintage head (they spread over most of the 102 MB heap), and wrote WAL for
-- each lock. The partial index analytics_vintage_members_last_version_idx
-- (0080), kept only so a check from the referenced side would not scan this
-- table, took one insert per run at a random place in a 107 MB index. With
-- the cache cold, as after a release's dump and swap, each of those pages is
-- a random read: on the production-shaped ledger of
-- backend/tests/vintage-freeze-cold-start-1876.test.ts the members insert
-- read and dirtied thousands of pages outside the members table's own right
-- edge, against 189 MB of shared_buffers on production. The other indexes on
-- this table take each new row at their right edge.
--
-- WHY IT IS SAFE. The keys guarded nothing the ledger does not already hold:
--   * source_value_versions is immutable (src/db/analytics-ledger-guard.ts):
--     UPDATE, DELETE and TRUNCATE raise, so a referenced row never goes away;
--   * freezeVintage writes only ids it has just read from that table (the
--     ledger heads, or regime ids checked by loadRegimeMembers or taken from a
--     committed read the api served), and loadFrozenVintage refuses a vintage
--     whose members no longer resolve to its member_count;
--   * nothing deletes or updates source_value_versions, so the referenced-side
--     check the index served never runs.
-- The foreign key to analytics_data_vintages stays: one row, one cached page.
--
-- NO ROW CHANGES. Dropping a constraint or an index rewrites nothing. Every
-- query an older image runs still succeeds with the same result: none reads
-- through the dropped index (the member reads go by vintage_id).
--
-- LOCKS. Each statement takes its lock for the moment of the catalog change
-- (ACCESS EXCLUSIVE on analytics_vintage_members, SHARE ROW EXCLUSIVE on
-- source_value_versions for the key drops). lock_timeout 2s bounds the wait,
-- the same rule as 0130, 0134 and 0135. IDEMPOTENT: IF EXISTS.
SET LOCAL lock_timeout = '2s';

ALTER TABLE analytics_vintage_members
  DROP CONSTRAINT IF EXISTS analytics_vintage_members_source_value_version_id_fkey,
  DROP CONSTRAINT IF EXISTS analytics_vintage_members_last_version_fkey;

DROP INDEX IF EXISTS analytics_vintage_members_last_version_idx;
