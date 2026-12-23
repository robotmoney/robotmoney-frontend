# Investment Committee to Router Weights

How analyst takes become `PortfolioRouter` weights. Delivery checklist:
[issue #1054](https://github.com/robotmoney/robotmoney-frontend/issues/1054).
Acceptance steps: [project-fusion-acceptance.md](./project-fusion-acceptance.md).

## Pipeline

```
analysts sign takes -> mean -> judge prose -> publish -> receipt (off chain)
  -> rmpc receipt submit -> Gateway.consensusRecordReceipt (anchor)
  -> Timelock releaseReceipt -> rmpc governance draft-proposal (human review)
  -> RouterGovernance.propose -> votes to quorum -> execute -> PortfolioRouter.setWeights
```

Only the last step changes weights. Everything before it is signalling.

## Components

| Step | Component | What it does | Authority |
| --- | --- | --- | --- |
| Take | `backend/src/swarm/domain.ts` | Accepts one signed take per analyst: stance, confidence, and a weight vector over the 4 buckets. Up to 5 revisions. Rejects replayed nonces and late takes. | Analyst Ed25519 key |
| Mean | `aggregateSession()` | Normalizes each vector to 1, averages per bucket, rounds to 8 decimals. Unweighted: confidence and stance do not affect weights. | None (code) |
| Judge | judge participants (`scripts/agent/participant/judge-client.ts`), answers checked by `finalizeEpoch()` | Every eligible judge writes prose only: rationale, disagreements, `release_safety` (`safe` or `hold`), and signs its answer. One on-time answer is drawn at random after the judging deadline (D71). Model output containing weights is rejected. | Judge Ed25519 key |
| Receipt | `consensus-receipt.ts` | Builds a receipt from a `published` session: schema 1.1 when finalize froze a weighted result for it (issue 1839, D104), schema 1.0 otherwise. Immutable once stored. | None (code) |
| Anchor | `rmpc receipt submit` | Verifies the receipt offline, then calls `Gateway.consensusRecordReceipt(receiptId, digest, uri)`. | EOA with `AGENT_ROLE` and `COMMITTEE_AGENT_ROLE` |
| Register | `ConsensusRecommendationReceipt` | Stores id, digest, URI, submitter. Stores no weights. One record per `receiptId`. | Gateway only |
| Release | `releaseReceipt` | Sets `released`. Called directly, not through the gateway. | `ADMIN_ROLE` (Timelock) |
| Draft | `rmpc governance draft-proposal` | Builds `propose(vaults, bps)` calldata from a released receipt. Never signs or broadcasts. | None |
| Propose | `RouterGovernance.propose` | Snapshots quorum, opens voting. One Active or Queued proposal at a time. | `ADMIN_ROLE` |
| Vote | `RouterGovernance.vote` | For-only, one vote per address, power is admin-assigned. | Nonzero voting power |
| Execute | `RouterGovernance.execute` | Anyone can call after the delay. Calls `router.setWeights`. | Anyone |

## Reaching consensus: what the code does and does not do

- **Disagreement becomes an average.** No median, trimming, or outlier rejection.
- **No minimum take count is enforced.** One signed take can publish. The judge sets `hold` below 3 takes (`min_takes`), and that is advice only.
- **The advice is the judge's own call.** At or above `min_takes`, `release_safety.release` is the model's `safe` or `hold`. Its concerns are published beside it and do not turn `safe` into `hold` (D101, amending D42).
- **Release is a human call.** A `hold` receipt can still be released. `draft-proposal` does not read `release_safety`.
- **The model portfolio's targets are a separate path.** When a `robotmoney-allocation` session's drawn judgement advises Update, finalize makes its swarm average the published targets in force (`allocation_framework`, issue 1813; see [investment-swarm](../architecture/investment-swarm.md)). That apply moves no router weight, and the session's receipt bytes are the same whether or not it ran. Router weights still change only through release, propose, vote and execute.
- **Judge opinion is required.** Assembly needs the drawn judgement: an `enforce`-mode, model-authored judgement over the current takes that the session adopted when its draw ran. A fallback or stale judgement blocks the receipt, and a session with no drawn judgement gets no receipt.
- **A weightless take ruins the session.** Every take must carry the 4-bucket vector. The fix is the audited forced excuse (`roster_excuse_forced`).

## Receipt format

- Fields, in canonical order: `schema_version`, `session_id`, `subject_id`, `created_at`, `prompt_hash`, `inputs_digest`, `quorum`, `stances`, `judge`, `analyst_signatures`, `weights`.
- Bytes: `"robotmoney:consensus-receipt:v1\n"` + compact JSON in that key order + `"\n"`.
- `payloadDigest = keccak256(bytes)`. `receiptId = keccak256("robotmoney:consensus-receipt-id:v1\n" + session_id + "\n" + subject_id)`.
- Bucket order is picked by the session's asOf against the allocation framework's asOf (`bucketOrderForAsOf`). A session before it: `agent_tokens`, `conservative_defi_yield`, `protocol_tokens`, `real_world_assets`. A session on or after it: `conservative_defi_yield`, `hard_assets`, `protocol_tokens`, `real_world_assets`. Past receipts verify against the first list. The take refusal is `400 weights_bucket_not_canonical`.
- An analyst's `canonical_submission` is the exact take bytes it signed (`canonicalizeSubmission`). Schema 1.0 has no marker. Schema 2.0 leads with `schemaVersion: "2.0"` and adds `reportSnapshotId` after `memoUrl`. Schema 2.1 (issue 1811) leads with `schemaVersion: "2.1"` and appends five view fields after `weights`, in order: `optimizer` (`key`, `riskOnShare`, `mix`), `limitPp`, `reasoningWeights` (`data`, `preferences`, `context`, `feelings`), `feelings`, `findings`. A take without them keeps its 1.0 or 2.0 bytes. The view fields do not enter the receipt's `weights`: `meanTakeWeights()` stays the equal-weight mean, a view over its own limit included, and the judge's input does not read them.
- Shares to bps: largest-remainder in IEEE-754 binary64. Total is exactly 10,000. Do not recompute in decimal: the two can differ by 1 bp per bucket.
- Schema 1.1 (issue 1839, D104) appends `consensus_rule`, `no_portfolio`, the optional `plain_mean` and `scoring` after every 1.0 field, under the same domain separator. `scoring` carries, per on-time judge, each take's `confidence_e8`, `reputation_before_e8` and `take_weight_e8` (integers in units of 1e-8) and the judge's `portfolio_bps`. Its `weights` is the published result: the mean of the judges' portfolios under `reputation-weighted-v1`, or the plain mean under `plain-mean-v1`. The verifier recomputes each take weight as `min(c, (c + r) / 2)`, each portfolio and the result with the shared `computeWeightedConsensus`; reputation before is stated, and checkable from the public score history. A claimed `no_portfolio` of `true` must recompute. Finalize freezes `false` for every `position_actions` subject, even when a take carries an optional vector that every judge scores 0 (issues 1930, 1935): no portfolio is missed there, and the receipt does not carry the subject's type. So a stated `false` recomputes only when the receipt carries `plain_mean`, which finalize writes only for a `bucket_weights` subject. 1.1 recomputes release per D101: only thin support or no judge portfolio forces `hold`, so a drawn `safe` beside a concern verifies. 1.0 follows D101 too: only thin support forces `hold` (issue 1885). The shared `consensus-receipt.canonicalization.json` still states the old 1.0 rule, byte-identical to robotmoney-core, until core adopts D101 for 1.0 and the frontend re-vendors (core issue 2084). Until then core's verifier may refuse a 1.0 receipt that this repo accepts.
- Served at `GET /api/swarm/sessions/:id/consensus-receipt` as the read-time verification envelope, and as the bare canonical bytes at `GET /api/swarm/sessions/:id/consensus-receipt/canonical`. Fixtures are mirrored in `contract/src/__fixtures__/` and `robotmoney-core/tests/fixtures/`.

A published `judged` session that has no receipt is healed at the next api boot (issue 1938). After `Bun.serve` binds, the api runs one background sweep (`backend/src/swarm/receipt-backfill.ts`). It selects every published `judged` session with no receipt row that is not held, with no lookback window, at most 200 per boot, oldest `published_at` first. For each one it makes the scheduler's own call, `publishConsensusReceiptAdmin(id, "system-scheduler", { createdAt: published_at })`. The receipt's `created_at` is therefore the session's publish instant, and its bytes are the ones the fixed publish path would have written. A session the verifier still refuses keeps no receipt: the sweep logs its reason and the admin path writes a `consensus_receipt_refused` audit row on every boot. A second sweep writes nothing, because the scan selects by the absence of a receipt and the insert keeps the first row (`ON CONFLICT (session_id) DO NOTHING`, migration 0042). Only the call that inserts the row writes the `consensus_receipt_published` audit row, so a sweep that races finalize audits once. A sweep failure is logged and never refuses the boot.

| Bucket | Vault |
| --- | --- |
| `conservative_defi_yield` | `rmUSDC` |
| `protocol_tokens` | `rmPROTO` |
| `agent_tokens` (sessions before the framework asOf) | `rmAGENT` |
| `hard_assets` (sessions on or after it) | gold vault, no address yet |
| `real_world_assets` | `rmRWA` |

Hard Assets (gold) replaces Agent Tokens as the fourth sleeve for sessions on or after the framework asOf (RM-190). The bucket key is `hard_assets`. The gold vault has no address yet; it arrives with that vault's deployment. Sessions before the asOf still carry `agent_tokens` and map to `rmAGENT`.

Vault addresses come from the deployment's `vault_addresses` manifest only.

## Governance parameters

- Quorum: absolute sum of voting power. Floor of 2 in bytecode. Deploy default 2.
- Voting period: floor and deploy default 1 hour. Execution delay: same, counted from the voting deadline.
- Checks at `propose` and `setWeights`: lengths match, sum is 10,000, each vault is active and router-eligible.
- Not enforced: per-vault min or max, max change per proposal, duplicate vaults, proposal expiry.
- Production values are not recorded in the repo. Fill them in here once they are set.

## Trust boundaries and open issues

1. **Chain does not verify signatures.** It checks only that an allowlisted submitter recorded `(id, digest, uri)`. `rmpc` and the indexer verify Ed25519 off chain.
2. **Embedded keys are self-declared.** `rmpc` verifies against the key inside the receipt. A compromised submitter could fabricate analysts. No roster check was found in `rmpc`.
3. **Wrong digest blocks the right one.** `receiptId` does not cover the digest. A bad anchor needs a new session id and a public correction.
4. **Weights sit outside signatures.** Analyst signatures cover only each take. The digest is the only binding on `weights` and `judge`.
5. **No staleness gate.** `created_at` is publish time. Architecture §4.9 says stale receipts are never drafted. No code enforces that.
6. **No receipt-to-proposal link on chain.** One released receipt can be drafted again after a proposal is cancelled or defeated.
7. **Draft can differ from receipt.** If a vault is ineligible, `draft-proposal` redistributes its bps and reports `fallback_applied`. Its rounding is still the old settle-the-last rule.
8. **Queued proposals never expire.** They revert at `execute` if a vault becomes ineligible. `ADMIN_ROLE` can cancel.
9. **Committee and voter separation is tested, not enforced.** Only `GovernanceSeparationInvariant.t.sol` checks it.
10. **Admin custody is operational.** Timelock as `ADMIN_ROLE`, and `RouterGovernance` as sole router admin, are runbook rules. Production submitter custody requirements C-1 to C-6 are unmet.
11. **Anchoring is devnet-only.** Do not call the record tamper-proof before mainnet.

## References

- Producer: `backend/src/swarm/`, `backend/src/api/routes/swarm/receipts.ts`, `contract/src/consensus-receipt.js`
- Submitter and draft: `robotmoney-core/clients/rust-payment-client/src/commands/receipt.rs`, `governance_draft.rs`
- Contracts: `robotmoney-core/contracts/` (`RobotMoneyGateway`, `ConsensusRecommendationReceipt`, `RouterGovernance`, `PortfolioRouter`)
- Design: `robotmoney-core/docs/architecture.md` §§4.8–4.9
