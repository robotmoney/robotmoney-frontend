-- compat: additive
-- metadata_version: 1
--
-- The vault subject and the vault feed describe rmFUND (issue 1787, RM-224).
--
-- WHY. Since 20 Nov 2026 there is one vault on Base, rmFUND (fund
-- 0xb2c17a38..., queue 0xbb414d15...; DEPLOY_4_PROXIES in
-- frontend/public/assets/js/app/lib/deposit/manifest.js). The subject
-- `robotmoney-vault` still named the rmUSDC vault 0x4f835c9f... and its four
-- buckets at 95 / 5 / 0 / 0. The /vault page (PR 1827) shows the subject's
-- record and reads GET /api/public/flow/vault, so both must name the vault
-- that exists. D66 makes every production data change a migration.
--
-- WHAT IT DOES.
--   1. Rewrites the profile fields of `robotmoney-vault` (wallets, thesis,
--      structural notes, homepage, source) to rmFUND's. No other column moves.
--      `version` and `updated_at` move as an admin edit moves them, so a stale
--      admin write (409 stale_version) cannot overwrite this. No
--      `subject.changed` event is written: no scheduling column changes.
--   2. Enables the `flow.index` schedule. With FLOW_QUEUE_ADDRESS and
--      FLOW_FUND_ADDRESS empty its handler logs one idle line and does nothing,
--      so this is safe on every deployment. The release runbook sets the keys.
--
-- Published sessions, takes and receipts are not touched: they keep what they
-- were published with.
--
-- ADDITIVE. No column, table, row or grant is removed. An older image reads
-- the same columns.
--
-- IDEMPOTENT. Each statement matches only a row not already in its end state,
-- so a second run changes no row and no version. A database with no
-- `robotmoney-vault` row is left without one.

UPDATE swarm_subjects
   SET wallets = '[{"address":"0xb2c17a384b6fc03d96d77f39e016ad7b9e34af2b","chain":"base","label":"fund","kind":"vault","vault":"rmfund"},{"address":"0xbb414d1536fef6c240e984a24f777ca0958e5439","chain":"base","label":"queue"}]'::jsonb,
       thesis_blurb = 'rmFUND, the Robot Money fund (0xb2c17a38…) on Base. Holds depositor capital, lends USDC through its Aave, Moonwell and Compound adapters and may hold WETH and cbBTC, against target weights set in the fund. Distinct from the treasury wallet, which holds protocol-owned capital.',
       structural_notes = '["depositor capital, not protocol capital: the IC opines on allocation strategy, not protocol mechanics", "deposits and redemptions go through the queue 0xbb414d15… in hourly batches; the fund 0xb2c17a38… holds the assets", "holdings, target weights and net assets are served by GET /api/public/flow/vault at the indexed block", "replaces the rmUSDC vault 0x4f835c9f…, which takes no deposits since 20 Nov 2026"]'::jsonb,
       homepage = 'https://robotmoney.network/vault',
       source = '{"type":"vault_tvl","feed":"/api/public/flow/vault"}'::jsonb,
       version = version + 1,
       updated_at = now()
 WHERE id = 'robotmoney-vault'
   AND (wallets, thesis_blurb, structural_notes, homepage, source) IS DISTINCT FROM (
         '[{"address":"0xb2c17a384b6fc03d96d77f39e016ad7b9e34af2b","chain":"base","label":"fund","kind":"vault","vault":"rmfund"},{"address":"0xbb414d1536fef6c240e984a24f777ca0958e5439","chain":"base","label":"queue"}]'::jsonb,
         'rmFUND, the Robot Money fund (0xb2c17a38…) on Base. Holds depositor capital, lends USDC through its Aave, Moonwell and Compound adapters and may hold WETH and cbBTC, against target weights set in the fund. Distinct from the treasury wallet, which holds protocol-owned capital.'::text,
         '["depositor capital, not protocol capital: the IC opines on allocation strategy, not protocol mechanics", "deposits and redemptions go through the queue 0xbb414d15… in hourly batches; the fund 0xb2c17a38… holds the assets", "holdings, target weights and net assets are served by GET /api/public/flow/vault at the indexed block", "replaces the rmUSDC vault 0x4f835c9f…, which takes no deposits since 20 Nov 2026"]'::jsonb,
         'https://robotmoney.network/vault'::text,
         '{"type":"vault_tvl","feed":"/api/public/flow/vault"}'::jsonb
       );

UPDATE job_schedules
   SET enabled = true
 WHERE kind = 'flow.index' AND NOT enabled;
