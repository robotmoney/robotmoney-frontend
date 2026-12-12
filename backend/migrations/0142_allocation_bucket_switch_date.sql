-- compat: additive
-- metadata_version: 1
--
-- The day the session bucket list switched, kept apart from the targets'
-- as-of (issue 1813, RM-230).
--
-- WHY. A session's bucket list is picked by comparing its date with one day:
-- before it, the Agent Tokens list; on or after it, the Hard Assets list
-- (bucketOrderForAsOf, issue 1496). Until now that day was
-- allocation_framework.asof, the targets' as-of. Issue 1813 makes an applied
-- Update move the as-of to the session's date. Read as the switch day, the
-- moved as-of would re-bucket every past session dated before it, and their
-- receipts would stop verifying.
--
-- WHAT IT DOES. Adds allocation_framework.bucket_switch_date and sets it to
-- the row's current asof, the day the switch took effect. The bucket list
-- reads this column from now on, and nothing writes it again. An applied
-- Update moves asof only.
--
-- NOT A TARGET CHANGE. The record trigger of migration 0140 fires on an UPDATE
-- of asof or buckets. This UPDATE sets bucket_switch_date alone, so it appends
-- nothing to allocation_target_changes and needs no signer.
--
-- IDEMPOTENT. The column is added only when absent, and only a NULL is filled.
-- A database with no row (a clean one) is left alone: db/seed.ts writes the
-- column with the row.
ALTER TABLE allocation_framework ADD COLUMN IF NOT EXISTS bucket_switch_date date;

COMMENT ON COLUMN allocation_framework.bucket_switch_date IS 'The day the session bucket list switched to Hard Assets (issue 1496). Fixed: an applied Update moves asof, never this (issue 1813).';

UPDATE allocation_framework
   SET bucket_switch_date = asof
 WHERE id = 1 AND bucket_switch_date IS NULL;
