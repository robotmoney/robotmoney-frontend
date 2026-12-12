-- compat: additive
-- metadata_version: 1
--
-- rmFUND's hourly samples (issue 1788, RM-224).
--
-- WHAT IT ADDS.
--   * flow_vault_samples: one row per fund and UTC hour, read at the newest
--     indexed checkpoint by `flow.vault_sample` (worker/handlers/
--     flow-vault-sample.ts). It keeps the fund's lastGoodNav (nav_usdc, USDC
--     base units), totalSupply (total_shares, share base units), decimals(),
--     the whole-share price in USDC base units, currentWeightsBps() keyed by
--     holding index plus "idle", and the block number, hash and time it was
--     read at. sample_hour is that block's time truncated to the UTC hour.
--     GET /api/public/flow/vault/history serves the last sample of each day.
--   * Append-only: a sample is written once (ON CONFLICT DO NOTHING) and never
--     changed. UPDATE, DELETE and TRUNCATE are refused by the family trigger,
--     the pattern of migration 0060 (LEDGER_IMMUTABLE_FAMILIES in
--     src/db/append-only-guard.ts). rm_app holds SELECT and INSERT.
--   * The `flow.vault_sample` schedule, hourly and enabled. With
--     FLOW_QUEUE_ADDRESS and FLOW_FUND_ADDRESS empty its handler logs one idle
--     line and writes nothing, so this is safe on every deployment.
--
-- No backfill: the series starts at the first hour the job writes.
--
-- Every statement is safe to run twice: the operator baseline applies the
-- newest pending file over a schema that may already carry it. The table is
-- created only when absent; the guard function is created only when absent
-- (a plain CREATE FUNCTION inside an IF, as the append-only test pins that
-- statement and a later replace of a guard body is refused); the triggers are
-- dropped IF EXISTS before they are created; the schedule row is inserted ON
-- CONFLICT DO NOTHING. The schedule insert runs only where 0034's
-- catchup_policy column exists, as 0125 does: the v0.3.0 preflight test
-- replays every later file onto a v0.2.2 baseline that lacks it, and seed()
-- adds the row on boot there.
CREATE TABLE IF NOT EXISTS flow_vault_samples (
  fund_address text NOT NULL CHECK (fund_address ~ '^0x[0-9a-f]{40}$'),
  sample_hour timestamptz NOT NULL,
  block_number bigint NOT NULL CHECK (block_number >= 0),
  block_hash text NOT NULL,
  block_time timestamptz NOT NULL,
  nav_usdc numeric(78,0) NOT NULL CHECK (nav_usdc >= 0),
  total_shares numeric(78,0) NOT NULL CHECK (total_shares >= 0),
  share_decimals smallint NULL,
  share_price_usdc numeric(78,0) NULL,
  weights_bps jsonb NOT NULL,
  sampled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (fund_address, sample_hour)
);

COMMENT ON TABLE flow_vault_samples IS 'Append-only hourly samples of rmFUND at the indexed block: net assets, supply, whole-share price and holding weights (issue 1788).';

DO $create$
BEGIN
  IF to_regprocedure('public.rm_flow_vault_samples_immutable()') IS NULL THEN
CREATE FUNCTION public.rm_flow_vault_samples_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION 'flow vault samples are immutable: % is not permitted on %', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'feature_not_supported';
END;
$fn$;
  END IF;
END;
$create$;
REVOKE ALL ON FUNCTION public.rm_flow_vault_samples_immutable() FROM PUBLIC;

DO $$
DECLARE
  t text;
  protected text[] := ARRAY['flow_vault_samples'];
BEGIN
  FOREACH t IN ARRAY protected LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_immutable', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE OR TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.rm_flow_vault_samples_immutable()', t || '_immutable', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER %I', t, t || '_immutable');
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_immutable_row', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.rm_flow_vault_samples_immutable()', t || '_immutable_row', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER %I', t, t || '_immutable_row');
  END LOOP;
END;
$$;

REVOKE ALL ON flow_vault_samples FROM PUBLIC, rm_worker;
GRANT SELECT, INSERT ON flow_vault_samples TO rm_app;
GRANT SELECT ON flow_vault_samples TO rm_readonly;

DO $schedule$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'job_schedules' AND column_name = 'catchup_policy'
  ) THEN
    INSERT INTO job_schedules (kind, cron, payload, timezone, enabled, catchup_policy)
    VALUES ('flow.vault_sample', '0 * * * *', '{}'::jsonb, 'UTC', true, 'latest-only')
    ON CONFLICT (kind, cron) DO NOTHING;
  END IF;
END;
$schedule$;
