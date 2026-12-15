-- compat: additive
-- metadata_version: 1
--
-- The model portfolio's subject text and homepage describe today's swarm
-- (issue 1897).
--
-- WHY. Every model portfolio brief hands the analysts the subject's
-- `thesis_blurb`, and the subject page links its `homepage`. The blurb ends
-- "The vault subject reviews holdings; this one reviews targets", but the vault
-- subject no longer convenes. The homepage is the old domain and the old page.
-- D66 makes every production data change a migration, so the edit ships here,
-- not through the admin PATCH route.
--
-- WHAT IT DOES. Sets `thesis_blurb` and `homepage` of `robotmoney-allocation`
-- and moves `version` and `updated_at` as an admin edit moves them, so a stale
-- admin write (409 stale_version) cannot overwrite this. No other column moves.
-- No `subject.changed` event is written: no scheduling column changes.
--
-- Briefs, sessions, takes and receipts already written are not touched: a
-- brief keeps the subject text it was handed.
--
-- ADDITIVE. No column, table, row or grant is removed.
--
-- IDEMPOTENT. The WHERE clause matches only a row whose values differ, so a
-- second run changes no row and no version. A database with no
-- `robotmoney-allocation` row is left without one.

UPDATE swarm_subjects
   SET thesis_blurb = 'The model portfolio''s target weights in force across four sleeves: risk-off assets, crypto, US equities and gold. The swarm reviews whether those weights still fit the regime.',
       homepage = 'https://robotmoney.network/model-portfolio',
       version = version + 1,
       updated_at = now()
 WHERE id = 'robotmoney-allocation'
   AND (thesis_blurb, homepage) IS DISTINCT FROM (
         'The model portfolio''s target weights in force across four sleeves: risk-off assets, crypto, US equities and gold. The swarm reviews whether those weights still fit the regime.'::text,
         'https://robotmoney.network/model-portfolio'::text);
