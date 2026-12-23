-- compat: additive
-- metadata_version: 1
--
-- Judges score every final take for honesty, and a published session freezes
-- its reputation-weighted result (issue 1839, decision D104 items 5 to 7,
-- docs/technical/house-swarm-seats-spec.md sections 10 and 11).
--
-- WHY TWO NEW TABLES AND NOT A COLUMN. `swarm_session_judgements.opinion` has a
-- recursive CHECK refusing any weight-like key at any depth (0039, D42), and
-- the judgement table is append-only. Scores are a judge's honesty numbers, not
-- weights, but each frozen session record carries take weights and portfolios,
-- which that CHECK would refuse by name. So:
--
--   swarm_judgement_scores            one row per judgement and member: the
--                                     score a judge gave one final take, with
--                                     its deduction split, signals, evidence
--                                     and the supplied figure it quotes.
--                                     Written by submitJudgement in the
--                                     transaction that records the judgement.
--   swarm_session_weighted_consensus  one row per published session: the rule,
--                                     the on-time candidate judgements, each
--                                     judge's per-take reputation before, take
--                                     weight and portfolio, the plain mean and
--                                     the result. Written by weightedConsensus
--                                     in the finalize transaction.
--
-- NEITHER IS EVER RECOMPUTED INTO A PUBLISHED SESSION. Both refuse UPDATE,
-- DELETE and TRUNCATE through their own trigger (the 0143 pattern), and
-- rm_app holds SELECT and INSERT only (grants.sql insert_only_for_runtime).
--
-- NO ROW IS WRITTEN HERE. Nothing is backfilled: every judge and analyst pair
-- starts at reputation 1 at cutover (D104, spec section 11.1).
--
-- ADDITIVE. An older image never names either table. IDEMPOTENT: every object
-- is created IF NOT EXISTS or guarded.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS swarm_judgement_scores (
  judgement_id bigint NOT NULL REFERENCES swarm_session_judgements (id),
  session_id uuid NOT NULL REFERENCES swarm_sessions (id),
  member_id text NOT NULL,
  confidence double precision NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  honesty double precision NOT NULL CHECK (honesty >= 0 AND honesty <= 1),
  soundness double precision NOT NULL CHECK (soundness >= 0 AND soundness <= 0.3),
  signals jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(signals) = 'array'),
  evidence text NOT NULL,
  figure text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (judgement_id, member_id)
);
CREATE INDEX IF NOT EXISTS swarm_judgement_scores_session ON swarm_judgement_scores (session_id);

COMMENT ON TABLE swarm_judgement_scores IS
  'Append-only honesty scores, one per judgement and final take (issue 1839, D104). A judge authors scores, never weights.';

CREATE TABLE IF NOT EXISTS swarm_session_weighted_consensus (
  session_id uuid PRIMARY KEY REFERENCES swarm_sessions (id),
  rule text NOT NULL CHECK (rule IN ('reputation-weighted-v1', 'plain-mean-v1')),
  candidate_judgement_ids bigint[] NOT NULL DEFAULT '{}',
  judges jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(judges) = 'array'),
  plain_mean jsonb,
  result jsonb,
  no_portfolio boolean NOT NULL DEFAULT false,
  held boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE swarm_session_weighted_consensus IS
  'The frozen reputation-weighted result of each published session, written at finalize (issue 1839, D104). Never recomputed.';

DO $create$
BEGIN
  IF to_regprocedure('public.rm_swarm_scoring_immutable()') IS NULL THEN
CREATE FUNCTION public.rm_swarm_scoring_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION 'judge scores and frozen weighted results are immutable: % is not permitted on %', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'feature_not_supported';
END;
$fn$;
  END IF;
END;
$create$;
REVOKE ALL ON FUNCTION public.rm_swarm_scoring_immutable() FROM PUBLIC;

DO $$
DECLARE
  t text;
  protected text[] := ARRAY['swarm_judgement_scores', 'swarm_session_weighted_consensus'];
BEGIN
  FOREACH t IN ARRAY protected LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_immutable', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE OR TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.rm_swarm_scoring_immutable()', t || '_immutable', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER %I', t, t || '_immutable');
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_immutable_row', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.rm_swarm_scoring_immutable()', t || '_immutable_row', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER %I', t, t || '_immutable_row');
  END LOOP;
END;
$$;

REVOKE ALL ON swarm_judgement_scores, swarm_session_weighted_consensus FROM PUBLIC, rm_worker;
GRANT SELECT, INSERT ON swarm_judgement_scores, swarm_session_weighted_consensus TO rm_app;
GRANT SELECT ON swarm_judgement_scores, swarm_session_weighted_consensus TO rm_readonly;
