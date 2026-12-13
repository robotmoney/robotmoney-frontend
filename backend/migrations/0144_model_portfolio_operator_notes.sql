-- compat: additive
-- metadata_version: 1
--
-- The model portfolio's operator notes describe today's subject (issue 1838).
--
-- WHY. Every model portfolio brief hands the analysts the subject's operator
-- notes (`structuralNotes`), and the session and view pages show them. The
-- four notes on `robotmoney-allocation` predate the current subject: they cite
-- a between-bucket split retired on 4 Nov 2026, use the retired name for the
-- members, and name a vault subject review that no longer runs. Analysts read
-- them as instructions. D66 makes every production data change a migration,
-- so the edit ships here, not through the admin PATCH route.
--
-- WHAT IT DOES. Replaces `structural_notes` of `robotmoney-allocation` with
-- four notes about the four sleeves and the swarm. `version` and `updated_at`
-- move as an admin edit moves them, so a stale admin write (409
-- stale_version) cannot overwrite this. No other column moves. No
-- `subject.changed` event is written: no scheduling column changes.
--
-- Briefs, sessions, takes and receipts already written are not touched: a
-- brief keeps the notes it was handed. Only briefs built after the migrate
-- step carry the new notes.
--
-- ADDITIVE. No column, table, row or grant is removed. An older image reads
-- the same columns.
--
-- IDEMPOTENT. The WHERE clause matches only a row whose notes differ, so a
-- second run changes no row and no version. A database with no
-- `robotmoney-allocation` row is left without one.

UPDATE swarm_subjects
   SET structural_notes = '["no portfolio to scrape: the subject is the model portfolio''s target weights in force across four sleeves: risk-off assets, crypto, US equities and gold", "the swarm reviews whether the weights in force still fit the regime; never treat a target as right because it is the target", "a view covers the sleeve mix: how the four sleeves should split, read against the regime, the research and market conditions", "the brief carries the weights in force and the regime; a view that moves a sleeve says what it reads that the targets do not"]'::jsonb,
       version = version + 1,
       updated_at = now()
 WHERE id = 'robotmoney-allocation'
   AND structural_notes IS DISTINCT FROM '["no portfolio to scrape: the subject is the model portfolio''s target weights in force across four sleeves: risk-off assets, crypto, US equities and gold", "the swarm reviews whether the weights in force still fit the regime; never treat a target as right because it is the target", "a view covers the sleeve mix: how the four sleeves should split, read against the regime, the research and market conditions", "the brief carries the weights in force and the regime; a view that moves a sleeve says what it reads that the targets do not"]'::jsonb;
