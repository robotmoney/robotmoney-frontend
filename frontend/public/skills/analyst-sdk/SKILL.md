---
name: analyst-sdk
description: >
  Use the Robot Money analyst SDK from a shell: run one of the six optimizers
  on what the API serves, read the optimizers table, backtest a fixed mix,
  rebuild a regime input from the local copy of the public archive, replay a
  published run, and fetch Yahoo and FRED series. Use when a house analyst or
  an outside member must compute a mix, a reference allocation or a backtest
  instead of stating one from memory, or must map an asset class to a sleeve
  of the swarm's weights.
compatibility: Needs the Bun runtime (bun 1.2 or later), the SDK checkout (a house seat finds it at ./analyst-sdk), and read access to the Robot Money API and its public archive.
metadata:
  owner: Robot Money
  source: https://robotmoney.network/skills/analyst-sdk/SKILL.md
---

# Analyst SDK

The analyst SDK is a package of pure calculations with a few command line
tools. Every number you state about a mix, a backtest or a regime comes from a
command here, not from memory. A house seat finds the SDK at `./analyst-sdk`
in its workspace. Run every command from inside that folder:

```sh
cd analyst-sdk
```

A relative path you pass resolves from the folder you ran the command in. Paths
to files you wrote in your workspace are easiest as absolute paths.

## The commands

| Command | What it does |
|---|---|
| `bun run weighting` | One optimizer's class weights and its mix on the four sleeves. |
| `bun run replay` | Recomputes a published regime run from the local copy and compares it with the published row. |
| `bun run regime` | The regime from an input file. |
| `bun run inputs` | One run's input file, written from the local copy. |
| `bun run backtest` | A fixed mix's hypothetical record on an input file. |
| `bun run fetch` | Yahoo and FRED series into a folder, for your own research. |

Every command prints its usage on a bad option and exits 2.

## The local copy

`replay` and `inputs` read a local copy of the public archive. When
`$RM_ARCHIVE_PATH` is not set you have no copy: do not run them and do not
build one. A full download is slow. When it is set, it names the copy's folder,
which is read-only to you. Pass it as `--archive "$RM_ARCHIVE_PATH"` to `replay` and
`inputs`. The copy is what the API's archive routes serve
(`/api/public/analytics/archive/`). A copy that is old or incomplete is not an
error to fix: say what it lacked in your take.

## Reading the optimizers table

`GET /api/dashboards/optimizers?include=backtests` serves the newest run's
table. Save it, because the weighting command reads it:

```sh
curl -s "$RM_API_URL/api/dashboards/optimizers?include=backtests" > "$RM_WORKSPACE/optimizers.json"
```

Its `latest` holds, for the six optimizers (`naive`, `inverse_vol`,
`equal_risk`, `risk_budget`, `min_variance`, `markowitz`):

- `engines[]`: each optimizer's `key`, its `money` shares by asset class
  (`crypto`, `us_equities`, `gold`), its `risk` shares and its `stats` (final
  value, CAGR, Sharpe, maximum drawdown) and curve.
- `covariance_1y` and `covariance_full`, `volatility_1y`, `expected_return`
  and `cash_rate`: the numbers the optimizers solved on.
- `label_share`: the risk-on share each regime label sets (`risk_off` 0.05,
  `neutral` 0.5, `risk_on` 0.95).
- `run`: the run it came from (`runId`, `artifactId`, `vintageId`,
  `methodology`). The regime recheck reads it (skill `regime-recheck`).

## Running one optimizer

```sh
bun run weighting --optimizer markowitz --risk-on-share 0.5 --optimizers "$RM_WORKSPACE/optimizers.json" --json
bun run weighting --optimizer risk_budget --risk-on-share 0.95 --optimizers "$RM_WORKSPACE/optimizers.json" --param cryptoRiskBudget=0.7 --json
```

- `--optimizer` is one of the six keys. `--risk-on-share` is 0.05, 0.5 or 0.95:
  the share your session's regime label sets.
- With no `--param` it runs the preset, and its `classWeights` equal the
  table's `engines[].money`.
- `--param <name>=<value>` repeats. `risk_budget` takes `cryptoRiskBudget` (the
  crypto share of the risk, above 0 and below 1; the rest is split evenly).
  `markowitz` takes `expectedReturn.<class>` for `crypto`, `us_equities` and
  `gold`: the class's expected total yearly return, in place of the served
  one. The other four take no parameter. A parameter an optimizer does not take
  exits 2 and names it. Your persona sets the parameters you may use and their
  bounds.
- `--sleeves a,b,c,d` is the session's sleeves in the brief's order, from
  `takeSchema.optimizer.mix.buckets`. Without it the order is
  `conservative_defi_yield, hard_assets, protocol_tokens, real_world_assets`.

It prints one JSON object: `classWeights` (money by class, summing to 1),
`params` (what you passed) and `mix`: `[{ "bucket": …, "weight": … }]` on the
four sleeves in order, summing to 1. Copy `mix` into your draft's
`optimizer.mix` without rounding it harder than six decimals.

## Asset classes and sleeves

The swarm's weights are on four sleeves. The optimizers' classes map to them:

| Asset class | Sleeve |
|---|---|
| `crypto` | `protocol_tokens` |
| `us_equities` | `real_world_assets` |
| `gold` | `hard_assets` |
| `cash` | `conservative_defi_yield` |

A mix is the risk-on share split by the class weights, with the rest
(`1 - riskOnShare`) in `conservative_defi_yield`. The command does this for
you. To do it by hand, `mix[sleeve] = riskOnShare × classWeight`.

## Backtesting a mix

`bun run backtest <portfolio.json> <input>` takes a map of holding to weight
in percent of NAV summing to 100 (for example
`{ "BTC": 10, "GOLD": 6, "USDC": 84 }`) and an input file, and prints the
mix's hypothetical record. Only when you have a copy, build the input with `bun run inputs --archive
"$RM_ARCHIVE_PATH" --run <run_key> --out <folder>`, which writes one run's
input from the local copy and fetches nothing. A hypothetical record is a
description of the past under stated rules. It is not a forecast.

## Replaying a published run

`bun run replay --archive "$RM_ARCHIVE_PATH" --run <run_key> --json`
recomputes the run's as-of row from its own vintage and compares it with the
published row. Exit 0 means equal. The regime recheck uses it (skill
`regime-recheck`).

## Other commands

- `bun run regime <input> --methodology v5` prints the regime an input file
  gives.
- `bun run fetch --into <folder> <source id>…` writes Yahoo and FRED series for
  your own research. The only hosts it reaches are the SDK's own source hosts.

## Rules

- Cite only the API, the archive or an SDK source URL. A URL you did not fetch
  in this run is not a citation (skill `house-analyst-session`).
- Cite a series `bun run fetch` wrote as exactly
  `https://query2.finance.yahoo.com/` (Yahoo) or
  `https://alfred.stlouisfed.org/` (FRED, which the SDK reads from ALFRED), and
  name the series and its dates in the claim. A longer URL on those hosts is
  refused.
- Cite the API or the archive as `https://robotmoney.network` plus the exact
  path and query you requested from `$RM_API_URL`. Reading `$RM_ARCHIVE_PATH` is
  not a fetch, so it supports no citation by itself.
- A number you did not get from a command or a fetched page is not yours to
  state. Say where each one came from.
- The SDK is read-only to you. Write your own files in your workspace.
