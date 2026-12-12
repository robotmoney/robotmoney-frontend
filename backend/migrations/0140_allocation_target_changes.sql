-- compat: additive
-- metadata_version: 1
--
-- The record of applied changes to the targets in force (issue 1786, RM-224).
--
-- WHY. The targets in force live in the single allocation_framework row (id =
-- 1), which a migration or the seed rewrites in place. No earlier set survives
-- a rewrite, so /model-portfolio could only guess when the targets changed,
-- to what, who signed it and which session it came from.
--
-- WHAT IT ADDS.
--   * allocation_target_changes: one row a change, append-only. Its buckets
--     have the shape of allocation_framework.buckets (sleeve id, name,
--     target_weight, items). The signer is never empty. A session applies at
--     most one change (session_id UNIQUE).
--   * UPDATE, DELETE and TRUNCATE on it are refused by a trigger, the pattern
--     of rm_source_ledger_immutable (migration 0057). No runtime role writes
--     it: rm_app and rm_readonly hold SELECT (schema/grants.sql,
--     read_only_for_runtime). Its one writer is the trigger below.
--   * The write path: a trigger AFTER INSERT OR UPDATE OF asof, buckets ON
--     allocation_framework appends one entry from the new row, in the same
--     transaction. The signer comes from the transaction setting
--     rm.target_change_signer and the session from rm.target_change_session.
--     With no signer the trigger raises and the whole write rolls back, so
--     every writer, present or future, records its change or makes none. The
--     trigger function is the owner's SECURITY DEFINER, as 0128's capture is,
--     so a writer of allocation_framework needs no grant on the record. An
--     UPDATE that leaves asof and buckets as they were is not a change: it
--     appends nothing and needs no signer.
--   * The first entry: the row as it stands, signed `migration 0129`, the
--     migration that set 50 / 7 / 29 / 14 (D66). A clean database has no row
--     here; db/seed.ts inserts it with the signer `seed`, and the trigger
--     records it.
--
-- Targets from before the current row (the Small Cap Tokens era) are not in
-- the record: 0129 rewrote the row in place, so no applied set survives.
--
-- IDEMPOTENT. The table, its index and the functions are created only when
-- absent or replaced in place; the triggers are dropped IF EXISTS before they
-- are created; the first entry is written only into an empty record.
CREATE TABLE IF NOT EXISTS allocation_target_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  effective_date date NOT NULL,
  buckets jsonb NOT NULL,
  signer text NOT NULL CHECK (signer <> ''),
  session_id uuid NULL UNIQUE REFERENCES swarm_sessions(id),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE allocation_target_changes IS 'Append-only record of applied changes to the targets in force (allocation_framework), one row a change, with its signer and the session it applied (issue 1786).';

CREATE OR REPLACE FUNCTION public.rm_allocation_target_changes_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION 'allocation target changes are immutable: % is not permitted on %', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'feature_not_supported';
END;
$fn$;
REVOKE ALL ON FUNCTION public.rm_allocation_target_changes_immutable() FROM PUBLIC;

DROP TRIGGER IF EXISTS allocation_target_changes_immutable ON allocation_target_changes;
CREATE TRIGGER allocation_target_changes_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON allocation_target_changes
  FOR EACH STATEMENT EXECUTE FUNCTION public.rm_allocation_target_changes_immutable();
ALTER TABLE allocation_target_changes ENABLE ALWAYS TRIGGER allocation_target_changes_immutable;
DROP TRIGGER IF EXISTS allocation_target_changes_immutable_row ON allocation_target_changes;
CREATE TRIGGER allocation_target_changes_immutable_row BEFORE UPDATE OR DELETE ON allocation_target_changes
  FOR EACH ROW EXECUTE FUNCTION public.rm_allocation_target_changes_immutable();
ALTER TABLE allocation_target_changes ENABLE ALWAYS TRIGGER allocation_target_changes_immutable_row;

CREATE OR REPLACE FUNCTION public.rm_record_allocation_target_change() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_signer text := nullif(current_setting('rm.target_change_signer', true), '');
  v_session text := nullif(current_setting('rm.target_change_session', true), '');
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.asof IS NOT DISTINCT FROM OLD.asof AND NEW.buckets IS NOT DISTINCT FROM OLD.buckets THEN
    RETURN NULL;
  END IF;
  IF v_signer IS NULL THEN
    RAISE EXCEPTION 'a change to the targets in force needs a signer: set rm.target_change_signer in the same transaction'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.allocation_target_changes (effective_date, buckets, signer, session_id)
  VALUES (coalesce(NEW.asof, (now() AT TIME ZONE 'UTC')::date), NEW.buckets, v_signer, v_session::uuid);
  RETURN NULL;
END;
$fn$;
REVOKE ALL ON FUNCTION public.rm_record_allocation_target_change() FROM PUBLIC;

DROP TRIGGER IF EXISTS allocation_framework_records_change ON allocation_framework;
CREATE TRIGGER allocation_framework_records_change AFTER INSERT OR UPDATE OF asof, buckets ON allocation_framework
  FOR EACH ROW EXECUTE FUNCTION public.rm_record_allocation_target_change();
ALTER TABLE allocation_framework ENABLE ALWAYS TRIGGER allocation_framework_records_change;

INSERT INTO allocation_target_changes (effective_date, buckets, signer)
SELECT coalesce(f.asof, (now() AT TIME ZONE 'UTC')::date), f.buckets, 'migration 0129'
  FROM allocation_framework f
 WHERE f.id = 1
   AND NOT EXISTS (SELECT 1 FROM allocation_target_changes);

REVOKE ALL ON allocation_target_changes FROM PUBLIC, rm_worker;
GRANT SELECT ON allocation_target_changes TO rm_app;
GRANT SELECT ON allocation_target_changes TO rm_readonly;
