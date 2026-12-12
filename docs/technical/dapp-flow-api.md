# Deposit flow API

The flow indexer scans the configured Base fund and queue from the earliest
contract deployment block. It uses confirmed blocks and records block hashes,
transaction logs, and checkpoints through the existing pipeline API. A run reads a
window of up to 2,000 confirmed blocks in about five RPC calls: the window's
tip hash before and after its `eth_getLogs`, and one header batch for the
blocks that carry logs. Only those blocks and each window's tip are stored as
checkpoints. A reorg
marks orphaned blocks and logs noncanonical before replay. The worker does not
hold a database credential.

Configure `FLOW_QUEUE_ADDRESS` and `FLOW_FUND_ADDRESS` for the API and worker.
Optional `FLOW_EXPLORER_ADDRESSES` is a comma-separated list of additional
legacy explorer contracts; automatic registry discovery and legacy projections
are not yet implemented. The worker discovers the first block containing code at any configured address and
stores those floors using the existing address-floor cache. An optional
`FLOW_INDEX_DEPLOY_BLOCK` overrides the earliest block; an operator supplying
it must ensure it is no later than any configured deployment. The `flow.index` job is
enabled by migration 0138 (issue 1787). Without the two addresses it logs one idle
line and does nothing. The deployed values are rmFUND's proxies: queue
`0xbb414d1536fef6c240e984a24f777ca0958e5439`, fund
`0xb2c17a384b6fc03d96d77f39e016ad7b9e34af2b`. The release runbook writes them to
the host's `~/.env`.
The analytics worker claims `flow.%` jobs in a second drain loop of its own
(lane `flow`), so a long wallet backfill on its main loop never starves the
per-minute index.
The index is bound to the complete configured set; changing it requires a
deliberate reindex and is refused by the worker. A configured job with missing
or invalid addresses fails rather than claiming it indexed anything.

Public GET routes under `/api/public/flow/`:

- `health`: the indexed block, hash and time, `ageSeconds` since that block and
  `status`. `status` is `ok`, or `stale` once the block is older than
  `maxAgeSeconds` (300). It answers 503 with `status: "unavailable"` while the
  index is unconfigured, bound to other contracts or empty.
  `settlement` reports whether the keeper settles the hourly batches (issue 1825).
  It is read from canonical indexed logs only, with no RPC call. `lastSettledAt`
  is the block time of the newest `Settled` log, or null. `oldestOpenRequestAt`
  is the block time of the oldest request with no fill, cancel, expiry or
  notice-return log, or null. `settlement.status` is `late` once an open
  request with no later `Settled` log is older than `graceSeconds`
  (`FLOW_SETTLEMENT_GRACE_SECONDS`, 7,200 s, two hourly batches, baked in code).
  That is the oldest open request at or after the newest `Settled` block, or
  any open request when there is no `Settled` log. An older request left open,
  such as an expired deposit nobody withdrew, never masks a stopped keeper.
  Otherwise it is `ok` (a partial fill counts). It is `unknown` on the 503
  answers for an index bound to other contracts or empty, and when the
  settlement read itself fails. An unconfigured index answers 200
  `enabled: false` with no `settlement` block. `settlement` never changes the
  top-level `status`, so readiness probes and the vault page read as before.
- `vault`: fund NAV, supply, caps, current holdings and target weights, queue
  liveness, epoch timing and a non-binding share price. NAV has its own
  `navObservedAt`; cap room is explicitly relative to that last good NAV.
  `sharePriceUsdc` is the USDC base units of one whole share,
  `convertToAssets(10^shareDecimals)` read at the indexed block, where
  `shareDecimals` is the fund's own `decimals()` (24 for rmFUND).
  `pricePerMillionSharesUsdc` (the same read for 10^6 share base units) stays
  for compatibility. Each `holdings` entry carries its token's `symbol` and
  `decimals`, read from the token. `inception` is the vault's first settled
  deposit: the first queue `Settled` event that minted shares, with its
  `block`, `time`, `transactionHash`, `settlementId`, raw `sharePrice` (scaled
  by 10^36, as in `prices`) and `sharePriceUsdc` for one whole share. It is
  `null` before any deposit settles. A value that cannot be read
  (`shareDecimals`, `sharePriceUsdc`, a token's `symbol` or `decimals`) is
  `null`, never zero, and the feed still answers 200.
- `vault` holding figures (issue 1790), all read at the indexed block. Each
  `holdings` entry also carries:
  - `valueUsdc`: decimal string, USDC base units (6 decimals), the fund's own
    `assetValue(index)`. `"0"` when `held` is zero.
  - `priceUsdc`: decimal string, USDC per one whole token, at most 6 decimal
    places (floored). Kind `0` (USDC lent through an adapter) is `"1"`, par.
    Kind `1` (a token held in the vault) is `valueUsdc` over `held` in whole
    tokens, using the token's `decimals()`, so it agrees with the fund's NAV;
    no spot price source is used. `null` when `held` is zero.
  - `priceAt`: ISO time of the indexed block.
  - `apyBps`: integer basis points, kind `0` only, or `null`. The venue is the
    `adapter` matched to `VENUES` (`frontend/public/assets/js/app/lib/deposit/manifest.js`),
    read at the asset's `pool`: Aave `getReserveData(USDC).currentLiquidityRate`
    (ray, a yearly rate, divided by 31,536,000 for a per-second rate),
    Compound `getSupplyRate(getUtilization())` and Moonwell
    `supplyRatePerTimestamp()` (per second, scaled by 10^18). The per-second
    rate compounds each second over 31,536,000 seconds and rounds to whole bps.
    A token holding, an adapter not in `VENUES` or a failed rate read is `null`.
  - `apyAt`: ISO time of the indexed block, or `null` with `apyBps`.

  `vault.navGapUsdc` is a signed decimal string in USDC base units:
  `navUsdc` minus the sum of every holding's `valueUsdc` minus `idleUsdc`. It is
  `null` when any `valueUsdc` is `null`. No tolerance applies: `navUsdc` is the
  fund's last good NAV (`navObservedAt`), which can be older than the indexed
  block, so a non-zero gap is expected between NAV updates. A value, price or
  yield that cannot be read is `null`, never `"0"`, and the feed still answers
  200. Code: `backend/src/chain/flow-venue-rates.ts`.
- `owners/{address}`: paginated request-creation events for an owner.
- `owners/{address}/claims`: paginated owner-level `SharesDelivered`,
  `RedeemClaimed`, `CreditAdded`, `CreditWithdrawn` and `WindDownReleased`
  events in chain order. The queue emits claims per owner, not per request.
- `owners/{address}/position`: wallet, queued and ledger shares, credits and
  currently claimable quantities.
- `requests/{id}`: contract request status, pending and claimable quantities,
  snapshotted terms and the original epoch's cutoff.
- `requests/{id}/history`: paginated request-specific emitted events. Its
  `attribution` is `request-events-only`: lazy matched allocations and
  owner-level FIFO claims are not yet attributed to individual requests.
- `prices`: paginated settlement price events and their block times. A price is
  the contract's raw USDC/share ratio scaled by `priceScale` (10^36).
- `events`: paginated canonical queue and fund logs, including raw topics and
  data for events without a decoder.
- `vault/rebalances`: the bound fund's rebalances, newest first, decoded from
  the canonical index (see "Vault state and rebalances" below).
- `vault/history`: one reading per UTC day of the fund's share price, net
  assets and holding weights, oldest first (see "Vault history" below).
- `transactions`: unsigned request, cancel, expiry, notice and claim calls.
  Pass `action`, `owner` and, where needed, `amount` or `requestId`; optional
  `sender` defaults to `owner`. Deposit and redemption requests include a
  token approval only when the sender's indexed-block allowance is too small.
  Claims consume the owner's oldest eligible claims, not necessarily the
  request named in the URL. The response reports that FIFO scope explicitly.

Amounts are decimal strings in base units. Request `amountUnit` identifies USDC
or share base units; owner position field names identify the unit. Every data
response names the indexed block, hash and time. Contract views used for vault,
position, request and transaction terms are read at that block and checked
against its canonical hash; they are not a guarantee about a future transaction.
An unavailable index, changed chain or failed contract view returns 503 rather
than invented state. List cursors use `afterBlock` and `afterLogIndex`.

### Vault state and rebalances (issue 1789)

The `vault` response carries a `state` object beside `vault`, read at the same
indexed block:

- `depositsPaused` and `depositsPausedUntil` (unix seconds) are the fund's
  `depositsPaused()` and `depositsPausedUntil()` views.
- `depositsPausedSince` is the block time of the newest indexed
  `DepositsPaused` log from the fund with no later `DepositsUnpaused` log. When
  deposits are paused and no such log is indexed it is `null` and
  `depositsPausedSinceReason` is `"pause not in the indexed logs"`. When
  deposits are not paused both are `null`.
- `rebalancePaused` and `driftBandBps` are `null`, with `rebalancePausedReason`
  and `driftBandReason` `"not exposed by the fund"`: no fund call, constant or
  event reports either today. Whether redemptions stay open while deposits are
  paused is not answered here; `vault.queuePaused` and `vault.depositsStopped`
  are served separately.

`vault/rebalances` answers `{ schemaVersion: 1, indexedThrough, rebalances }`.
The fund's canonical `Allocated`, `Pulled` and `Rebalanced` logs are read in
(block, log index) order. A rebalance's legs are the `Allocated` and `Pulled`
logs after the previous `Rebalanced` log, up to and including the transaction
of the next `Rebalanced` log. A `Pulled` leg is `direction: "from"`, an
`Allocated` leg `direction: "to"`. Legs in a transaction that also carries a
queue `Settled` log fund that settlement and belong to no rebalance. Each
rebalance has:

- `id`: the closing `Rebalanced` log as `0x<tx hash>:<log index>`.
- `openedAt` (its first log's block time), `closedAt` (its `Rebalanced` log's
  block time) and `status: "settled"`.
- `totalMovedUsdc`: the `Rebalanced` log's `totalMoved`, USDC base units.
- `tradesDone` and `tradesTotal`: the number of legs.
- `legs`: `{ direction, index, adapter, amountUsdc, txHash, block }` each.
- `txs`: the distinct transaction hashes of its legs and its close.

Legs after the newest `Rebalanced` log form one rebalance with
`status: "open"`, `closedAt: null` and `totalMovedUsdc: null`, whose `id` is
its first leg's log. With no such legs no open rebalance is served. No
`reason` is served. The route is gated like `vault`: 404
`{"enabled":false}` while the flow keys are empty, 503 while the index is bound
to other contracts or has no checkpoint.

### Vault history (issue 1788)

The `flow.vault_sample` job runs every hour (`0 * * * *`, UTC). It reads the
fund at the newest indexed checkpoint, at that block number with its hash
checked, as the vault feed does: `lastGoodNav()`, `totalSupply()`,
`decimals()` and `currentWeightsBps()`. It records one row in
`flow_vault_samples` for the UTC hour of that block's time. A retried or
overlapping run in the same hour writes nothing (`ON CONFLICT DO NOTHING`), and
a recorded sample is never changed. There is no backfill: the series starts at
the first hour the job writes. While the flow keys are empty the job is idle
and writes nothing.

`vault/history` answers `{ schemaVersion: 1, days }`. Each entry of `days` is
the last stored sample of one UTC day, oldest first, from the first sample's
day to today:

- `date`: the UTC day, `YYYY-MM-DD`.
- `price`: USDC per one whole share, a JSON number with 6 decimals:
  `lastGoodNav` over `totalSupply` in whole shares (base units over
  10^`decimals()`), rounded half up. `null` when supply is zero or
  `decimals()` is unreadable.
- `nav`: net assets in USDC from `lastGoodNav`, a JSON number with 2 decimals,
  rounded half up.
- `weights`: integer basis points of net assets from `currentWeightsBps()`,
  keyed by the vault feed's holding `index` as a string, plus `"idle"`.

A day with no sample is left out of `days`, never filled from a neighbouring
day. The same stored samples always give the same body. The route is gated
like `vault`: 404 `{"enabled":false}` while the flow keys are empty.

## Smoke and CI

The v0.9 queue and fund are not on Base mainnet yet. A local `bun smoke` boot
that is neither the standing stack nor `RM_ENV=prod` therefore indexes the
live deploy-2 gateway and rmUSD vault as stand-ins, from 60 blocks below the
head the boot read (`scripts/lib/smoke-env.ts`). The public `mainnet.base.org` answers every
`eth_getLogs` with 429, so the stand-in scans through `FLOW_RPC_URL`
(`https://base-rpc.publicnode.com`) unless `BASE_RPC_URL` or `FLOW_RPC_URL` is
exported. `FLOW_RPC_URL` is optional everywhere; unset, the indexer uses
`BASE_RPC_URL`. The smoke seed enables the
`flow.index` schedule. The live-smoke check (`bun --no-env-file
scripts/smoke-ci-checks.ts --check live-smoke`, run by `e2e-swarm`) fails unless
`health` answers 200 with `status: "ok"`. The stand-ins exercise the deployed
scan, the migrated tables and the health route on the real chain, but not the
queue views. An exported `FLOW_QUEUE_ADDRESS` replaces the stand-ins, and a
standing or prod boot indexes only the addresses its operator exports.
