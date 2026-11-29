-- compat: additive
-- metadata_version: 1
--
-- The artifact kind `portfolio_backtests` (issue 1767).
--
-- WHY. A regime run whose methodology version declares portfolio backtests
-- (REGIME_PORTFOLIO_BACKTESTS in
-- packages/analyst-sdk/src/analyze/regime-versions.ts: v5) computes every
-- backtest of the /optimizers page from its own kept record and committed
-- prices, and freezes the result with its vintage. Its terminal package
-- carries one more artifact, `portfolio_backtests`: an array of one element.
-- The API adds the kind from the run's methodology label
-- (analytics/store/output-snapshot-store.ts), never from the client.
--
-- WHAT IT DOES. analytics_output_snapshots.artifact_kind accepts the new kind.
-- Every kind it accepted before is still accepted, and any other is still
-- refused. rm_analytics_output_natural_keys is not changed: it returns NULL for
-- a kind it does not name, so a `portfolio_backtests` row has natural_keys
-- NULL, and no publication selection reads it.
--
-- NO ROW IS REWRITTEN. Only the CHECK changes.
--
-- LOCKS. The CHECK is replaced NOT VALID and then validated: the validation
-- reads artifact_kind of every row (no payload is read) under a SHARE UPDATE
-- EXCLUSIVE lock. The constraint swap takes an ACCESS EXCLUSIVE lock for the
-- moment of the catalog change. lock_timeout 2s bounds the wait for either,
-- the same rule as 0136.
--
-- ADDITIVE. An older image writes only the kinds it knew and never reads a
-- row of the new kind. IDEMPOTENT: the constraint is dropped IF EXISTS before
-- it is added.
SET LOCAL lock_timeout = '2s';

ALTER TABLE analytics_output_snapshots
  DROP CONSTRAINT IF EXISTS analytics_output_snapshots_artifact_kind_check;

ALTER TABLE analytics_output_snapshots
  ADD CONSTRAINT analytics_output_snapshots_artifact_kind_check
  CHECK (artifact_kind IN ('regime_snapshots', 'regime_beside_snapshots', 'research_signals', 'warnings', 'logs', 'exceptions', 'portfolio_backtests')) NOT VALID;

ALTER TABLE analytics_output_snapshots
  VALIDATE CONSTRAINT analytics_output_snapshots_artifact_kind_check;
