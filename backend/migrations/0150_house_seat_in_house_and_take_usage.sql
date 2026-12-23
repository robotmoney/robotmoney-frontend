-- compat: additive
-- metadata_version: 1
--
-- House seats: one in-house source, and a usage record on every take
-- (issue 1913; house swarm seats spec §§4, 15; D104).
--
-- WHY. In-house membership was a four-handle literal in the code
-- (IN_HOUSE_SEAT_HANDLES) beside the operator literal. Twelve new house seats
-- would each need a code change, and the release baseline repeated the list.
-- One column only a migration writes replaces both. A take recorded no model,
-- tokens or wall time, while a judgement already did (D55 (3), migration 0059).
--
-- WHAT IT DOES.
--   1. swarm_members gains `in_house boolean NOT NULL DEFAULT false`, set true
--      for every member whose operator is the in-house literal and for the
--      four seats production's admin relabelled (themis's operator became
--      "RM Protocol Labs" on 2026-09-29). No route writes the column: a later
--      roster migration sets it for each new house seat.
--   2. swarm_recommendations gains `usage jsonb`: the take's unsigned usage
--      record (model, tokens, cost, wall time, tool calls, persona version,
--      optimizer, recheck, gate, fetch log, refusals), validated by the submit
--      route and stored outside the signed bytes. NULL for a take with none.
--   3. swarm_session_judgements gains the judgement usage fields 0059 lacked:
--      usage_wall_ms, usage_tool_calls, usage_persona_version, usage_fetch_log.
--
-- NO ROW IS REWRITTEN except the in_house seed. Takes and judgements already
-- written keep NULL usage. ADD COLUMN with a constant default is catalog-only.
--
-- LOCKS. Each ADD COLUMN takes ACCESS EXCLUSIVE for the catalog change;
-- lock_timeout 2s bounds the wait, the same rule as 0136 and 0146.
--
-- ADDITIVE. An older image never names the columns: its INSERTs take the
-- defaults and its reads select columns it knows. Until this image serves,
-- the older image's gate still reads the operator and the four handles, which
-- the seed below matches exactly. IDEMPOTENT: every column is added IF NOT
-- EXISTS and the seed only moves rows still false.
SET LOCAL lock_timeout = '2s';

ALTER TABLE swarm_members ADD COLUMN IF NOT EXISTS in_house boolean NOT NULL DEFAULT false;

UPDATE swarm_members
   SET in_house = true
 WHERE NOT in_house
   AND (lower(trim(operator)) = 'robotmoney'
        OR handle IN ('athena', 'noop-analyst', 'robot-money', 'themis'));

COMMENT ON COLUMN swarm_members.in_house IS 'A house seat (issue 1913). Written only by migrations; read by the third-party judge gate, dormancy, the draw candidates and the release baseline.';

ALTER TABLE swarm_recommendations ADD COLUMN IF NOT EXISTS usage jsonb;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'swarm_recommendations_usage_object_check') THEN
    ALTER TABLE swarm_recommendations
      ADD CONSTRAINT swarm_recommendations_usage_object_check CHECK (usage IS NULL OR jsonb_typeof(usage) = 'object');
  END IF;
END $$;

COMMENT ON COLUMN swarm_recommendations.usage IS 'The take''s unsigned usage record (issue 1913), outside the signed bytes. NULL for a take that sent none.';

ALTER TABLE swarm_session_judgements
  ADD COLUMN IF NOT EXISTS usage_wall_ms integer,
  ADD COLUMN IF NOT EXISTS usage_tool_calls integer,
  ADD COLUMN IF NOT EXISTS usage_persona_version integer,
  ADD COLUMN IF NOT EXISTS usage_fetch_log jsonb;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'swarm_session_judgements_usage_detail_check') THEN
    ALTER TABLE swarm_session_judgements
      ADD CONSTRAINT swarm_session_judgements_usage_detail_check CHECK (
        (usage_wall_ms IS NULL OR usage_wall_ms >= 0)
        AND (usage_tool_calls IS NULL OR usage_tool_calls >= 0)
        AND (usage_persona_version IS NULL OR usage_persona_version >= 1)
        AND (usage_fetch_log IS NULL OR jsonb_typeof(usage_fetch_log) = 'array'));
  END IF;
END $$;
