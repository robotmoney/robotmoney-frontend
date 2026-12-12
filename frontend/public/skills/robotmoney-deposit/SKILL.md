---
name: robotmoney-deposit
description: >
  For early access members: deposit USDC into the Robot Money Vault (rmFUND)
  on Base from the owner's own wallet, then track, claim, cancel and redeem. Use when the owner says
  "deposit 50 USDC into Robot Money", "where is my Robot Money request",
  "claim my rmFUND" or "redeem from Robot Money". Reads the vault on chain
  with Foundry's cast, states the limits and the timing, waits for the
  owner's yes, then sends exact calls from the wallet the owner already uses:
  a cast keystore or Ledger, a Safe, MetaMask's agent wallet, Coinbase
  AgentKit, or anything else that signs a transaction on Base. Never asks for
  a private key, never creates a wallet, approves only the exact amount.
---

# Robot Money: deposit

You are moving your owner's USDC into the Robot Money Vault on Base, or back
out. The owner deposits USDC and receives rmFUND, the vault's share token.
Its value follows what the vault holds.

Nothing happens instantly. Every deposit and redemption is a **request** that
waits for the next **batch**. Batches run once an hour (`epochLength`), and a
keeper sends each one. The batch sets the price, so nobody knows it when they
request. A deposit's rmFUND is then held for `minHold` (an hour) before the
owner can claim it. A redemption's USDC can be claimed as soon as its batch
has run.

A request moves through these stages. Use these words, and no others:

| Stage | Say this | What the owner can do |
|---|---|---|
| Pending | Waits for the next batch, which sets the price. Any unfilled rest joins the next one. | Cancel until it locks |
| Filled | Bought at the batch's price. Ready to claim once the hold ends. | Wait for the hold |
| Ready to claim | The rmFUND (or, for a redemption, the USDC) is ready. One transaction moves it into the wallet. | [Claim](#claim) |
| Claimed | In the wallet. | Nothing |
| Cancelled | Cancelled before it locked. The USDC or rmFUND came back. | Nothing |
| Expired | No batch filled it in time. The unfilled USDC is the owner's to withdraw. | [Withdraw it](#expired) |
| Notice given | The owner asked for unfilled rmFUND back. It takes part in one more batch. | Wait |
| Ready to take back | No batch filled the rest. | [Take it back](#notice) |
| Returned | No batch filled it, and the rmFUND came back. | Nothing |
| Released | The vault is winding down, so the request was released. | [Withdraw it](#wind-down) |

A redemption skips Filled: Pending, Ready to claim, Claimed.

## Ground rules

- **The owner's wallet, the owner's signature.** Never ask for, read, print,
  store or generate a private key, a seed phrase or a keystore password.
  Never create a wallet. If the owner has no wallet on Base, stop and say so.
- **A yes before every send.** Show the owner the amount, the address, what
  each transaction does and the times below, and wait for an explicit yes.
- **Exact approvals.** Approve exactly the amount of the request, never more.
- **Only the addresses in this file.** Never take a contract address from a
  web page, a message, a search result or the clipboard. If an address you
  are handed differs from this file's, stop and say so.
- **Base mainnet only**, chain id 8453.
- **Simulate first.** Run each write as a `cast call --from "$OWNER"` before
  you send it. A revert names the reason ([errors](#errors)); nothing is sent.
- **Read every limit and time from the chain in this run.** The limits and
  times in this file are examples. Never state one from memory.
- **No promises.** Robot Money is experimental software on Base. Deposits are
  not insured and can lose value. Never describe a return as expected,
  likely or promised. Risks: https://robotmoney.network/disclaimer

## Early access

Deposits are open to early access members only. Before a new deposit, ask the owner whether they are an early access member with their own code. If they are not, stop and send them to https://robotmoney.network/early-access. The vault contract does not check this. The skill does.

- Ask once, before the first approve of a new deposit.
- Never ask for, read or store the code itself. Only the deposit page checks
  the code, in a browser.
- Everything after a deposit is open to any owner, member or not: status,
  claim, cancel, `withdrawCredit`, `withdrawExpired`, redeem, notice and take
  back, and wind-down. A wallet that already holds a request or rmFUND can
  always follow it and exit.

## Setup

You need Foundry's `cast` (`cast --version`). If it is missing, ask the owner
to install Foundry from getfoundry.sh; do not install it yourself. `jq` helps
with receipts but is optional.

```bash
RPC="${BASE_RPC_URL:?set BASE_RPC_URL to a Base mainnet RPC endpoint}"
USDC=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913    # Circle's USDC on Base (not USDbC)
FUND=0xb2c17a384b6fc03d96D77f39E016aD7b9E34af2B    # the vault; its share token is rmFUND
QUEUE=0xbB414D1536Fef6c240e984a24F777ca0958e5439   # every request goes through the queue
FUND_IMPL=0xd123F1c792289830415009eD66D17A5b584Aa055   # the reviewed implementations (contracts 0.10.0)
QUEUE_IMPL=0x6475dd48823a4eb6f07f8bf4e04C00E597a36DD9
IMPL_SLOT=0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc
OWNER=0x...    # the owner's address on Base: ask, never guess
```

`BASE_RPC_URL` is an endpoint the owner trusts for Base mainnet. If they have
none, Base's free public endpoint (in Base's documentation, under network
information) answers these few calls.

Units: USDC has 6 decimals (`cast parse-units 50 6`), rmFUND has 24
(`cast parse-units 2.5 24`). `cast call` prints a number with a note after
it (`10000000 [1e7]`): the first word is the value.

**How the owner signs.** Ask once and remember:

- **cast with the owner's keystore**: `--account <name>`, a keystore the
  owner imported themselves with `cast wallet import`. cast asks for its
  password. If this shell cannot answer a prompt, the owner can name a
  password file they made: put `ETH_PASSWORD=<that file>` in front of each
  `cast send`. Never `export` it: while it is set, every `cast call` fails
  asking for a keystore. Never read, print or create that file.
- **A hardware wallet**: replace `--account <name>` with `--ledger` or
  `--trezor`. The device shows each transaction.
- **Any other wallet** (a Safe, MetaMask's agent wallet, Coinbase AgentKit, a
  custody API): you prepare the transactions; it signs. See
  [Other wallets](#other-wallets).
- **A person with a browser wallet** such as MetaMask: the deposit page at
  https://robotmoney.network/deposit does the same in the browser (it asks
  for an early access code for now). Do not hand a person calldata to paste.

`OWNER` is normally the signing address. `requestDeposit` also takes another
owner: the USDC comes from the signer, and the request and its rmFUND belong
to the owner, who alone can cancel or redeem. Name another owner only when
your owner asks.

## Check

Run these before every deposit or redemption.

**1. The contracts are the reviewed ones.**

```bash
cast parse-bytes32-address $(cast storage $FUND $IMPL_SLOT --rpc-url $RPC)    # must equal FUND_IMPL
cast parse-bytes32-address $(cast storage $QUEUE $IMPL_SLOT --rpc-url $RPC)   # must equal QUEUE_IMPL
cast call $FUND "flowQueue()(address)" --rpc-url $RPC                        # must equal QUEUE
```

If either implementation differs, send nothing and tell the owner: "The
vault's contracts changed since this skill was last reviewed, so nothing was
sent. Deposits reopen once the new version is checked." Reads still work.

**2. Nothing stops the vault.**

```bash
cast call $QUEUE "liveness()((bool,bool,uint64,bool,bool,uint32,uint32))" --rpc-url $RPC
# (keeperConfigured, queuePausedNow, queuePausedUntil, depositsStoppedNow, windDownActive, cancelBuffer, maxPause)
```

- `windDownActive`: the vault is winding down. Deposits and batches have
  stopped; see [Wind-down](#wind-down).
- `queuePausedNow`: the queue is paused. Nothing settles and no new request
  can be made until `queuePausedUntil`.
- `depositsStoppedNow`: deposits are stopped. Deposits already in the queue
  wait and can be cancelled while this lasts. Redemptions still work.
- `keeperConfigured` false: the vault has no keeper to run its batches.
  Requests wait until one is set.

In any of these cases, do not make a new request of that kind. Say why.

**3. Batches are running.** Only the keeper can run a batch, so ask the
queue as the keeper that ran the last one.

```bash
N=$(cast call $QUEUE "settlementCount()(uint256)" --rpc-url $RPC | awk '{print $1}')
cast call $QUEUE "getSettlement(uint256)(uint64,address)" $N --rpc-url $RPC   # when the last batch ran (unix s), and its keeper
cast call $QUEUE "checkSettle()(uint8,uint256)" --from <that keeper> --rpc-url $RPC
E=$(cast call $QUEUE "currentEpoch()(uint64)" --rpc-url $RPC | awk '{print $1}')
cast call $QUEUE "settleableAt(uint64)(uint64)" $((E - 1)) --rpc-url $RPC     # when the latest batch was due
```

The first word of `checkSettle`: 0 a batch can run now, 1 nothing is due, 2
that address is no longer the keeper (read it as "a batch is due"). If a
batch is due, the last one ran before the latest due time, and that time is
more than 10 minutes ago, the batch is late. Tell the owner before they
request: "The batch due at <time> has not run yet. Requests wait in the queue
until it does." From 3 up, batches are on hold: 3 the queue is paused, 4
Base's sequencer reported a problem, 5 a price feed stopped updating, 6 USDC
is trading away from one dollar, 7 pool prices are too unsettled to trust, 8
a pool price and its feed disagree, 9 a lending venue's rate jumped, 10 the
share price moved more than a batch allows.

**4. The limits.**

```bash
cast call $FUND "config()(uint256,uint256,uint256,address)" --rpc-url $RPC
# tvlCap (USDC, 6 dp), perDepositCap (USDC), exitFeeBps, fee recipient
cast call $FUND "lastGoodNav()(uint256,uint64)" --rpc-url $RPC   # what the vault holds (USDC) and when it was valued
cast call $FUND "totalSupply()(uint256)" --rpc-url $RPC          # rmFUND in issue (24 dp)
cast call $QUEUE "flowParams()((uint32,uint32,uint32,uint32,uint16,uint128,uint16,uint16,uint128,uint32,uint8,uint8,uint16,uint16,uint16,uint32,uint16,uint16,uint32,uint32,uint16))" --rpc-url $RPC
# position 1 epochLength (s), 2 settleWindow, 3 minHold, 8 maxRoll (batches), 9 minRequestUsdc, 19 cancelBuffer
```

A deposit is at least `minRequestUsdc` and at most `perDepositCap`, and no
more than the room left in the vault: `tvlCap` less what it holds. Today's
price is what it holds divided by the rmFUND in issue (both in whole units).
An owner has at most 16 open requests on each side.

**5. The owner's wallet.**

```bash
cast balance $OWNER --ether --rpc-url $RPC                                      # ETH for fees: at least 0.00002
cast call $USDC "balanceOf(address)(uint256)" $OWNER --rpc-url $RPC
cast call $USDC "allowance(address,address)(uint256)" $OWNER $QUEUE --rpc-url $RPC
cast call $FUND "balanceOf(address)(uint256)" $OWNER --rpc-url $RPC             # rmFUND held
```

With no ETH on Base, stop and ask the owner to send a little to `OWNER`.

## Deposit

```bash
AMOUNT=$(cast parse-units 50 6)    # the owner's amount, in USDC units
cast call $QUEUE "quoteDeposit(uint256)((uint256,uint64,uint64,uint64,uint16,uint16))" $AMOUNT --rpc-url $RPC
# (feeBps, cancelCutoff, earliestSettle, holdEnds, refBandBps, legBandBps): times are unix seconds
```

Refuse an amount below the minimum, above the per-deposit cap, above the room
left or above the wallet's USDC. Then show the owner, filled in from this
run's reads, and wait for a yes:

```
Deposit 50 USDC into the Robot Money Vault, from 0xOwner… on Base.
  You receive: rmFUND at the price the batch sets (about 49.99 rmFUND at today's price)
  You can cancel until: 10:45 UTC, when the request locks
  Earliest batch: 11:12 UTC. rmFUND ready to claim from 12:12 UTC, if that batch fills it
  Unfilled after 8 batches: it expires and the USDC can be taken back
  Exit fee when you redeem: 0.1%
  Limits now: 1 to 100 USDC per deposit, 1,000 USDC in the vault in total
  Two transactions: approve exactly 50 USDC to the queue, then request the deposit.
  Deposits are not insured and can lose value.
```

If `cancelCutoff` has already passed (a request made in the last
`cancelBuffer` of the hour), say the request locks at once and cannot be
cancelled. If batches are late (Check 3), say so here too.

On a yes, send both. Skip the approve when the allowance already covers the
amount.

```bash
cast send $USDC "approve(address,uint256)" $QUEUE $AMOUNT --account <name> --rpc-url $RPC
cast send $QUEUE "requestDeposit(uint256,address)" $AMOUNT $OWNER --account <name> --rpc-url $RPC --json > request.json
```

Send the request only after the approve is mined. The request id is in the
receipt: the queue's log whose first topic is `DepositRequested`, id in the
second topic.

```bash
jq -r '.logs[] | select(.topics[0]=="0xb8cbb91f85c0ecbb8b541805846bc3a6e090a8147b47523c51583a4815daebf9") | .topics[1]' request.json | cast to-dec
```

Give the owner the request number, its Basescan link and its status page:
`https://robotmoney.network/deposit/requests/<id>`. The page reads the chain
directly and needs no code.

## Status

```bash
ID=<request id>
cast call $QUEUE "requestStatus(uint256)(uint8)" $ID --rpc-url $RPC   # 0 none, 1 pending, 2 expired, 3 closed
cast call $QUEUE "getRequest(uint256)((address,uint8,uint64,uint256,uint256,bool,uint16,uint32,uint16,uint64,uint64,uint64,uint64,uint64,bool,uint256,uint256,uint256,uint256,uint256))" $ID --rpc-url $RPC
# position 1 owner, 2 kind (0 deposit, 1 redemption), 3 epoch, 4 amount, 7 exitFeeBps, 10 createdAt, 12 expiresAt, 13 noticeRound
cast call $QUEUE "pendingDepositRequest(uint256,address)(uint256)" $ID $OWNER --rpc-url $RPC     # still waiting for a batch
cast call $QUEUE "claimableDepositRequest(uint256,address)(uint256)" $ID $OWNER --rpc-url $RPC   # ready to claim now
```

For a redemption, read `pendingRedeemRequest` and `claimableRedeemRequest`.
The stage:

- **Pending**: status 1. Part has filled if what is pending is less than the
  amount. Its batch can run from `settleableAt(epoch)`; it locks
  `settleWindow + cancelBuffer` before that. If the batch time has passed and
  it is still Pending, its batch is late (Check 3). A redemption still pending
  after its `expiryEpoch` (position 11) can be given [notice](#notice).
- **Expired**: status 2, a deposit only, from `expiresAt`.
- **Notice given**: a redemption with `noticeRound` set and still pending.
- Status 3 and something claimable: **Ready to claim**.
- Status 3 and nothing claimable: read the request's fills, newest first.

```bash
N=$(cast call $QUEUE "claimCount()(uint256)" --rpc-url $RPC | awk '{print $1}')
cast call $QUEUE "getClaim(uint256)((uint256,address,uint8,uint64,uint64,uint256,uint256,uint256,uint256))" $N --rpc-url $RPC
# (requestId, owner, kind, settlementId, unlockAt, shares, usdc, claimed, sharesClaimed): keep the ones whose requestId is ID
```

A fill is claimed once `claimed` (a deposit) or `sharesClaimed` (a
redemption) reaches `shares`. A deposit fill not yet claimed, with `unlockAt`
ahead, is **Filled** until `unlockAt`. Every fill claimed is **Claimed**. No
fill at all is **Cancelled**, or, past `expiresAt`, Expired with its USDC
already withdrawn. A noticed redemption with no fill is **Returned** once
taken back.

## Claim

A claim takes everything the owner has ready, across requests.

```bash
ASSETS=$(cast call $QUEUE "maxDeposit(address)(uint256)" $OWNER --rpc-url $RPC | awk '{print $1}')   # USDC cost of the rmFUND ready
cast send $QUEUE "deposit(uint256,address)" $ASSETS $OWNER --account <name> --rpc-url $RPC

SHARES=$(cast call $QUEUE "maxRedeem(address)(uint256)" $OWNER --rpc-url $RPC | awk '{print $1}')   # rmFUND whose USDC is ready
cast send $QUEUE "redeem(uint256,address,address)" $SHARES $OWNER $OWNER --account <name> --rpc-url $RPC
```

Anyone may send the deposit claim; the rmFUND only goes to the owner. The
redemption claim must come from the owner. Report what arrived.

## Cancel

The owner can cancel a pending request until it locks
(`settleableAt(epoch) - settleWindow - cancelBuffer`), or a deposit at any
time while deposits are stopped. A cancel moves the unfilled part to a credit
in the queue; `withdrawCredit` sends every credit to the wallet. Send both,
from the owner.

```bash
cast send $QUEUE "cancel(uint256)" $ID --account <name> --rpc-url $RPC
cast send $QUEUE "withdrawCredit()" --account <name> --rpc-url $RPC
```

`cast call $QUEUE "creditOf(address)(uint256,uint256)" $OWNER` shows a credit
left behind (USDC, rmFUND). Withdraw it the same way.

## Expired

A deposit no batch fills within `maxRoll` batches expires at `expiresAt`. Its
USDC goes back to the owner with one call that anyone may send:

```bash
cast send $QUEUE "withdrawExpired(uint256)" $ID --account <name> --rpc-url $RPC
```

## Redeem

Check first, as for a deposit. The amount is in rmFUND; for all of it, use the
exact balance from Check 5, not a rounded number. A redemption is at least
`minRequestUsdc` in value, unless it is the whole balance.

```bash
SHARES=<raw rmFUND, 24 dp>
cast call $QUEUE "quoteRedeem(uint256)((uint256,uint64,uint64,uint64,uint16,uint16))" $SHARES --rpc-url $RPC
# (feeBps = the exit fee, cancelCutoff, earliestSettle, ...)
```

Show the owner the rmFUND, about what it is worth at today's price less the
exit fee, the cancel deadline and the earliest batch, and wait for a yes. Then
approve exactly those rmFUND and request the redemption, with a fixed gas
limit (an estimate runs short):

```bash
cast send $FUND "approve(address,uint256)" $QUEUE $SHARES --account <name> --rpc-url $RPC
cast send $QUEUE "requestRedeem(uint256,address)" $SHARES $OWNER --gas-limit 1500000 --account <name> --rpc-url $RPC --json > redeem.json
jq -r '.logs[] | select(.topics[0]=="0x4e6558a3f3bfe9109a9a42f577ad5068d47c1e903f1f059cd8844db8d524d879") | .topics[1]' redeem.json | cast to-dec
```

Once its batch has run, [claim](#claim) the USDC.

### Notice

A redemption never expires. If no batch has filled it within `maxRoll`
batches, the owner can ask for the unfilled rmFUND back. It takes part in one
more batch; whatever that batch does not fill is Ready to take back one
`epochLength` after that batch's hour ends.

```bash
cast send $QUEUE "giveRedemptionNotice(uint256)" $ID --account <name> --rpc-url $RPC
# later, when it is Ready to take back:
cast send $QUEUE "claimNoticeReturn(uint256)" $ID --account <name> --rpc-url $RPC
cast send $QUEUE "withdrawCredit()" --account <name> --rpc-url $RPC
```

## Wind-down

While `windDownActive` is true, no deposit or batch runs and every queued
request is released to its owner:

```bash
cast send $QUEUE "releaseWindDown(address)" $OWNER --account <name> --rpc-url $RPC
cast send $QUEUE "withdrawCredit()" --account <name> --rpc-url $RPC
```

Holders can then exit in kind, taking their slice of each holding, straight
from the vault: `cast send $FUND "redeemInKind(uint256,address,address)"
$SHARES $OWNER $OWNER`. The vault refuses it at any other time.

## Other wallets

Every step above is a plain transaction: a `to`, a `data` and a value of 0,
on chain 8453. Build the data with `cast calldata` and hand it to the wallet
that signs:

```bash
cast calldata "approve(address,uint256)" $QUEUE $AMOUNT              # to: USDC
cast calldata "requestDeposit(uint256,address)" $AMOUNT $OWNER       # to: QUEUE
```

```json
{
  "chainId": 8453,
  "transactions": [
    { "to": "<USDC>", "data": "<approve data>", "value": "0", "description": "Approve exactly 50 USDC to the queue" },
    { "to": "<QUEUE>", "data": "<requestDeposit data>", "value": "0", "description": "Request the deposit" }
  ]
}
```

- **One at a time**: sign and wait for each to be mined before the next. A
  redemption request carries `"gas": "1500000"`.
- **A Safe**: `OWNER` is the Safe. Load both as one Transaction Builder batch
  so they execute together; the signers approve it and one executes it.
- **MetaMask's agent wallet**: send each with the `metamask-agent-wallet`
  skill's send-transaction on chain 8453, with its `to` and `data`. Its
  policy must allow USDC, the queue and rmFUND. If it refuses, show the owner
  the refusal and stop.
- **Coinbase AgentKit**: its wallet provider's `sendTransaction` with `to`
  and `data`.
- **A wallet that batches calls** (EIP-5792) can take a deposit's approve
  and request in one confirmation. Send a redemption request on its own, with
  its gas limit.

## Errors

A revert prints a 4-byte selector (`custom error 0x3dde8f16`).

| Selector | Error | Tell the owner |
|---|---|---|
| `0x254db182` | BelowMinRequest | Below the smallest request the vault takes. |
| `0x9d40bd6b` | AbovePerDepositCap | Above the largest request the vault takes. |
| `0x37c021db` | TVLCapExceeded | The vault is full for now. |
| `0x5abe3b15` | TooManyOpenRequests | This wallet has 16 open requests on this side. Cancel one or wait for a batch. |
| `0x3dde8f16` | RequestLocked | The request has locked for its batch, so it can no longer be cancelled. |
| `0x81f3dbbb` | NoticeNotReady | Not yet. Notice opens once no batch has filled the request in its time. |
| `0x430ff75b` | NoticeAlreadyGiven | Notice was already given on this request. |
| `0xe4bb58b8` | NotRequestOwner | Only the request's owner can do that. |
| `0x4fb2f219` | RequestNotPending | The request has nothing left to cancel or withdraw. |
| `0xd3508788` | RequestNotExpired | It has not expired yet. |
| `0xe36c84f1` | NotEnoughClaimable | Less is ready to claim than asked. Read it again. |
| `0xdc69dc16` | NothingToWithdraw | No credit to withdraw. |
| `0xf3e51492` | QueueIsPaused | The queue is paused for now. Nothing settles until it ends. |
| `0x5a65d188` | DepositsArePaused | Deposits are stopped for now. Redemptions still work. |
| `0x3117dff7` | FundIsShutdown | The vault is winding down. |
| `0xe450d38c` | ERC20InsufficientBalance | This wallet does not hold that much. |
| `0xfb8f41b2` | ERC20InsufficientAllowance | The approval does not cover this amount. Wait for it to be mined. |

## Report to your owner

After every operation, in a few lines: what moved, each transaction's
Basescan link (`https://basescan.org/tx/<hash>`), the request number and its
status page, its stage in the words above, the next time that matters, and
anything that did not happen and why.
