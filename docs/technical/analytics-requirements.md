# Analytics requirements

Owner: Lucas. Code: `packages/analyst-sdk` (shared), `backend/src/analytics/` (re-exports and the backend run). Terms are defined in [`../definitions.md`](../definitions.md): source data, calculated indicators, report and archive. The client side is in [`analyst-sdk-requirements.md`](analyst-sdk-requirements.md).

## 1. Scope

This document specifies the analytics module. It turns source data into calculated indicators, the calculated indicators into the regime, and the regime into backtests. The regime is one word per day: `risk_on`, `neutral` or `risk_off`. It says whether markets reward risk or punish it.

Two consumers use the module: the backend analytics run and the analyst SDK clients. The code is shared (D57). The backend's compute files are one-line re-exports of the package. The backend's source-client files re-export the package's clients and add the backend's cache, fetch ledger and host adapters. No backend file changes a computed number.

Non-goals:

- Changing any regime, correlation, research-signal or backtest calculation methodology, including correcting numerical edge cases as part of the refactor. The compensated arithmetic of D78 is a separate, deliberate change, not part of the refactor.
- Choosing weights with optimizers of its own, return forecasts, intraday data and live trading. The backend computes the six portfolio weighting rules of the /optimizers page only through the SDK's functions, under `OPTIMIZERS_PRESET` (section 5.6, D99).
- A user interface. Output is JSON and CSV.
- Scoring a swarm member's submission. That is a backend feature.

## 2. Principles

- **Pure.** The computation calls no network, reads no database and reads no environment.
- **HTTP only during extract.** Extract is the acquisition stage: it collects provider data or downloads archived data before computation starts. After extract, input preparation, alignment, transforms, ratio calculation, regime calculation, research signals, allocation policies, backtesting, statistics and report generation make no outbound HTTP requests. This applies to their callbacks, adapters and transitive dependencies, including when inputs are missing. SDK provider requests go only through `src/extract/http.ts`; csvb archive requests belong to the acquisition stage. A local input run does not start or invoke acquisition.
- **Committed inputs.** Source-update jitter handling belongs to ingestion. After the update commits, extract supplies the exact committed values and versions to every downstream consumer. Fresh provider values discarded as jitter never enter calculation. Backend, archives and SDK use the same committed observations for a run. The regime run computes from exactly the values its vintage pins: it reads the source ledger heads at one database-clock cutoff after every acquisition, builds the registry and the backtest series from them, and freezes its vintage at that same cutoff (owner decision, issue 1532, review finding AN-16). The vintage's members under the regime storage keys are the exact versions that read returned, never re-selected by the cutoff: a ledger row inserted before the cutoff and committed after the read is not a member (issue 1534). The recorded knowledge-time cutoff is the read's database clock. Members under every other storage key are selected at that cutoff. The raw indicator table is not a regime compute input. The floor seed and the raw-history seed route record ledger rows in the same transaction as their raw rows.
- **JSON in, JSON out.** Every function takes plain data and returns plain data.
- **Same inputs, same bytes.** Given identical effective input observations, dates, schedules and options, backend and SDK produce byte-identical report payloads, and a payload published before D78 replays up to rounding: the same structure, field order, labels and nulls, with numbers that differ only in their last bits.
- **One source of truth.** The backend runs the package's source files.
- **One calculation contract.** This refactor exposes and generalizes the established shared computation without changing its methodology. D78 changed its arithmetic separately: every published reduction is computed in error-free arithmetic and rounded once. There is no alternate methodology selector and no backend-only calculation retained to produce different numbers. Existing reports preserve every date, label, null and field, including field ordering and number formatting; a report published before D78 replays its numbers up to rounding. New inputs and APIs use these same rules; input mappings and preparation preserve the observations each existing calculation receives. Provenance is separate from the original report payload.
- **No retroactive change.** Stored rows, published reports, vintages and existing archives keep their bytes and meaning. Nothing is renamed, rewritten or re-chunked (D74 clarification, 2026-10-22). A backfill is allowed only as new versions stamped with the backfill's own `knowledge_time`, the database clock at write time, so no earlier run or vintage can appear to have read a backfilled row. A FRED backfill takes the ALFRED first-release value where ALFRED has a vintage for the date. A Yahoo backfill stores each close under its own leg key (D74 amendment, issue 1644). A backfill enters through the gap-filling seed ingestion, as versions with provenance `seed`; BAA10Y from 1986-01-02 was the first (D74 amendment, issue 1653).

## 3. Components

| Area | Where | What it does |
| ---- | ----- | ------------ |
| Regime | `src/analyze/compute.ts` | Calculated indicators (percentiles, panel indices, composite) and the label, from prepared source data. |
| Indicator registry | `src/analyze/indicators.ts` | 26 indicators in three panels: macro (8), onchain (10), factor (8). The composite is the 1/n mean of every included panel, and all three panels are included, factor among them (`PANEL_MEMBERSHIP`, `PANELS`, D89). Under `v5` the label is cut on `compositeRank`, the composite's rank among every kept mean since inception, served beside the composite (D100). |
| Correlations and backtest | `src/analyze/correlations.ts`, `backtest.ts` | Correlations, and the backtest (section 5). |
| Research signals | `src/analyze/research-signals.ts` | Channel divergence and late cycle. |
| Weighting comparison | `src/research/legacy/weighting-comparison.ts` | Weighting methods compared across market phases. |
| Transforms | `src/transform/` | Series math and the transforms that turn source data into calculated indicators. |
| Input loader | `src/input/load.ts` | CSV or JSON of source data. |
| Run entry | `src/run.ts`, `src/prepare.ts` | `runRegime`, and `prepareRegimeInputs`, the same function production calls. |
| Source clients | `src/extract/` | Keyless clients that fetch source data from FRED, Yahoo, DefiLlama, blockchain.com, Coin Metrics, Shiller and EDGAR. The backend uses them to fill its database. They are the only code in the package that touches the network, and only through `src/extract/http.ts`. |

## 4. Source data

### 4.1 Source ids

Every source series has one id, `<provider>:<symbol>`, for example `yahoo:^GSPC`, `fred:DTB3` or `yahoo:HG=F`. Computation, SDK input reports and new public API contracts use that id. No id names the code that reads it. Existing database keys and historical archive keys may remain unchanged. One shared mapping at the storage boundary translates them to canonical source ids; existing writes use the reverse mapping where needed. The mapping preserves values, dates, ordering, provenance and vintage membership. The mapping is per consumer: each consumer keeps reading the storage keys it reads today. Two storage keys may hold different streams for one source id, for example `raw_indicator_history:SPX_TREND` and `backtest:^GSPC` for `yahoo:^GSPC`. They are never merged, and the storage key travels with each observation as provenance. A mapping is ambiguous, and rejected, when one consumer would read two storage keys for one source id. Historical references and immutable archives are never rewritten merely to rename a series.

The indicator registry names the source ids each indicator reads. The correlations and the backtest name the source ids they read: `yahoo:^GSPC` and `yahoo:ETH-USD` (price levels) and `fred:DTB3` (a rate).

### 4.1.1 Collection floor

Every source series the background collection requests starts at 2016-01-01 (`COLLECTION_START` in `packages/analyst-sdk/src/inventory.ts`), or at the provider's first observation when that is later. A series a collector already requests from earlier keeps its earlier start (the 2010-01-01 starts of SPY, RSP, the top seven, `^GSPC` and `ETH-USD`). Every entry of a shipped inventory (`model-portfolio.json`, `research-series.json`) requests from `COLLECTION_START`, and a late inception is named in the entry's limitation.

Collection start and computation start are separate. The collection start sets how much history is stored. The computation start sets where a computation's date axis begins: the regime backfill and the research-signals axis start at 2018-01-01 and do not move. A computation reads only its axis dates, so a longer stored history changes no published output. Research needs history before the 2018 axis for trailing windows, such as a covariance window of up to two years, so a new consumer never needs a one-off backfill.

The inventory step collects each storage key once per run, even when two inventories list it, and never fetches a key another collector holds. Prices are Yahoo's adjusted close, recorded per key in the inventory's `units`.

### 4.2 Input report

The input is a report of source data. It is a CSV with exactly the header `date,series,value`, where `series` is a source id. The same rows as JSON give byte-identical output.

- **Dates.** A date is a real calendar date in `YYYY-MM-DD` form. Any other date rejects the file.
- **Values.** A value is a plain decimal number, with an optional sign and exponent. Hex, padding and non-finite values reject the file.
- **Unread series.** Source ids that no indicator, correlation or backtest reads are ignored. They do not set the date axis.
- **Date axis.** Without `asof`, the run ends on the latest date of any series the run reads.
- **Input coverage.** Extract supplies every source series required by the requested workflow and date range before downstream work begins. Coverage includes ratio legs, asset prices, lending yields, benchmark rates and research inputs wherever the workflow uses them. Missing data is an acquisition or input-coverage gap; downstream code never repairs it with an HTTP request. Required missing inputs cause an explicit error naming the missing series and affected range. Optional missing inputs follow the documented missing-result rules below.
- **Missing series.** An indicator with no rows for a source id it reads counts as missing and carries no weight.
- **Correlations and backtest.** The correlations need `yahoo:^GSPC` and `yahoo:ETH-USD`. The backtest also needs `fred:DTB3`. A section whose series are missing is `null`.

### 4.3 Ratios are calculated

The input holds source data only. A ratio of two source series is a calculated indicator, so the input holds both legs. The regime run calculates the ratio.

Eight indicators are ratios of two Yahoo series: `COPPER_GOLD`, `IWM_SPY`, `BTC_ETH`, `SPHB_SPLV`, `MTUM_SPY`, `IWF_IWD`, `XLU_SPY` and `XLP_XLY`. For each of them:

- each leg is its own source data, stored as two source series, one per Yahoo close: `yahoo:<SYMBOL>.close` (the raw close) and `yahoo:<SYMBOL>.adjclose` (the adjusted close), for example `yahoo:HG=F.close` and `yahoo:HG=F.adjclose`. Two per-ratio parameters in the registry (`analyze/indicators.ts`) select what the run reads: `ratioInput` (`stored` reads the stored ratio when the input carries one, `legs` always computes it from the legs) and `ratioClose` (`adjusted` or `raw`, the close both legs carry). All eight ratios declare `stored` and `adjusted` (issue 1644; the choices are research issue 1673),
- the transform step calculates the ratio on the dates both legs share, and skips any date where either leg is not a finite number or the denominator is 0,
- a missing leg is a missing input.

A row keyed by a ratio id is a calculated value, not source data. The loader rejects it. New source collections store and serve the legs. Historical stored ratios remain calculated indicators and are retained as original replay inputs with their provenance; they are never relabelled as source data or reconstructed from newly downloaded legs. The historical replay path accepts those inputs under the recorded methodology, separately from the source-only input contract.

Ratio calculation preserves the established operation order and precision, without additional rounding. Before changing production to calculation from legs, comparison against pinned original inputs must demonstrate identical ratios and complete reports. A difference in alignment, missing values, collection time or precision blocks the refactor cutover; it cannot be accepted by selecting another methodology or widening a tolerance. Missing historical legs are recorded as unavailable.

### 4.4 The public API

A free, tokenless, read-only JSON API under `/api/public/analytics/` serves the record as it was at each point in time. Every route is GET only.

The API serves two things, each with its revisions:

- **Source data as collected.** Each value is served as the external party published it when we collected it, with the time we observed it. A later revision is a new version next to the old one. It never replaces the old one.
- **Reports as published.** Each analytics run publishes its report once. The API serves that report byte for byte as the run created it. A later run that changes a past day publishes a new report. It does not edit the earlier one.

A vintage ties the two together: it names the source data versions a run read and the report the run published. The sequence of vintages is the revision history of the reports.

The routes are:

| Route | Serves |
| ----- | ------ |
| `raw-history` | Source data, current values, for every source id: indicator inputs, ratio legs, research inputs and the series the correlations and the backtest read. Filters: `series` (a source id), `from`, `to`. |
| `asset-prices` | Source data: daily asset closes in USD, current values. Filters: `series` (a source id), `from`, `to`. |
| `source-versions` | Every collected version of source data, with its observed time. Filters: `series` (a source id), `from`, `to`, `asof` (the versions in force at that time). |
| `vintages` | One entry per run: run, methodology, cutoffs, digest, the source data versions it read (members), and its published report. |
| `reports` | A run's published report, byte for byte, with its checksum. Filters: `run` or `vintage`. |
| `overwrite-events` | Every recorded revision of a stored row, source data and reports alike. |
| `archive/<path>` | Format 1 archives (section 4.6): `csv/<backup id>/backup.json` and every archive it lists. There is no listing route: `archive/backups` was removed (issue 1689) and answers 404. |

The API never recomputes a calculated indicator. Calculated indicators reach the API only inside a published report. The current regime view stays at `/api/dashboards/regime-snapshots?include=backtest`.

### 4.5 Archive format

There is one archive format: format 1, the layout csvb writes (decisions D72 and D80). The module adds no second format. One module, `packages/analyst-sdk/src/archive/format1.ts`, defines it; csvb (`packages/csvb`), the public archive routes and the SDK's reader all use it.

- **Backups.** One directory per backup, named by its backup id (`csv/<backup id>/`). Each holds `backup.json` and archives. Both writers cut a backup at each UTC day boundary, one settle hour after it (`YYYY-MM-DDT000000Z`). Snapshot-time backups written before the day cut stay valid history; the newest of them is the junction where a repo clone and the API chain meet (D80).
- **Write-once.** A backup only adds archives. Nothing is overwritten.
- **Two kinds of archive.** Data archives only gain rows. They hold every observed version of source data (`source_value_versions`), the run ledger, the vintages and the published reports (`analytics_output_snapshots`). Revision archives hold the rows that are new or changed since the last backup, with `_backup` and `_op` columns. They cover `raw_indicator_history`, `asset_prices` and `regime_snapshots`. The state at any backup is the replay of the revision archives up to it.
- **Pinning.** A backup id names an exact state. `csvb resolve --as-of <id>` returns a report as of that backup.
- **Identity.** An archive is identified by the SHA-256 of its uncompressed canonical bytes, recorded in `backup.json` as `sha256_raw` beside `bytes_raw`. Gzip is only a transport encoding: any runtime may produce any valid gzip of those bytes, and no gzip encoder, Bun version or container image is part of an archive's identity. A client decompresses an archive, then verifies the hash. `backup.json` records no hash or size of the gzip bytes.
- **Provenance.** `backup.json` records `source` (`db` or `api`) and `consistency` (`snapshot` or `paged`).
- **Location.** Backups live in robotmoney/csv-backups, outside this repo. The tool lives in this repo (`packages/csvb`) and refuses a backup directory inside a checkout of it.
- **Access.** The csv-backups repo is private and holds production data.

### 4.6 The API serves archives

The API serves archives in format 1. A client downloads archives and writes them into its local copy unchanged. It does not rebuild them from JSON pages.

- **Data archives.** Served as `<table>.<start>_<end>.csv.gz`, with the same columns and the same COPY CSV text as a backup.
- **Revision archives.** Served with the `_backup` and `_op` columns.
- **Backups.** Archives are grouped by backup id, and a `backup.json` describes each backup. There is no listing (issue 1689). A client derives the backup ids from the date: one day cut (`YYYY-MM-DDT000000Z`) per sealed UTC day, from the first day the archive holds to the newest day sealed one settle hour after its boundary, with the legacy junction (D80) between the day cuts it falls between (format 1's `planCuts`). The server decides whether it serves an id from the id itself with bounded probes: a day cut from the first day through the newest sealed day, the junction only when rows follow it. Any other id answers 404. A client fetches only the archives past its watermark, and checks that each new `backup.json` chains from its local copy (each table's `watermark_before` equals the previous backup's `watermark_after`).
- **Same content.** The API and the replica produce archives with byte-identical uncompressed content for the same state. Their gzip bytes may differ.
- **Coverage.** Every report in a backup is served with full history. That includes the source data the correlations and the backtest read (`yahoo:^GSPC`, `yahoo:ETH-USD` and `fred:DTB3`).

Model portfolio inputs (asset prices, lending yields and the T-bill rate) are source data under sections 4.1 and 4.2. Their versions are recorded in the existing `source_value_versions` table under their source ids. Any workflow using them receives them as supplied data and follows the same extract-only HTTP boundary; their absence never authorizes a downstream request.

### 4.7 Chunking

Archives are the unit of transfer. A chunk is one archive.

- **Size.** An archive is at most 90 MB, as csvb (`packages/csvb`) writes it (`--part-mb`, default 64), because GitHub rejects files over 100 MB.
- **Naming.** A data archive is named by the earliest and latest row time it holds. A client picks archives by name, without opening them.
- **Write-once.** A served archive never changes. Its content hash (`sha256_raw`) is its identity, never its gzip bytes.
- **Watermarks.** A client holds, per table, the last id or time it has. It asks only for archives past that point, so a second run costs only what changed.
- **Lists.** Listing the backups and their archives is a small request. Archive bodies are separate requests.

### 4.8 Server load protection

Public traffic must never starve the site. These limits apply to every public analytics route, archive routes included (decision D73).

- **Concurrency gate.** At most 2 public-analytics queries run at once, process-wide. Beyond that the API answers 503 with `Retry-After`. Public traffic holds at most 2 of the 10 pool connections.
- **Statement timeout.** Every public query runs with a 5 second timeout. A timed-out query answers 503 with `Retry-After`, never 500, and frees its connection.
- **Cost-weighted rate limit.** 100 tokens a minute per client ip. A list request costs 1. A heavy request costs 10: an archive of a large table, or a frozen run output.
- **Byte budget.** 50 MB served a minute per client ip. An archive request is admitted when the client has any budget left. The full archive is charged, by its uncompressed size because the gzip size depends on the encoder, and the budget may go negative; later requests answer 429 with `Retry-After` until it recovers. Existing archives are never re-chunked to fit the budget.
- **Async compression.** Gzip runs off the event loop, so a large response cannot stall other routes.
- **Caching.** A served archive is immutable. Its ETag is its content hash (`sha256_raw`, the hash of the uncompressed bytes), read by a metadata query before any bytes. A matching `If-None-Match` answers 304 without reading the archive. A 200 carries `Cache-Control: public, max-age=31536000, immutable`. Lists carry `max-age=300`.
- **Answer cache.** The API keeps its public analytics answers in process, keyed by URL, for each route's `max-age` and within a fixed byte cap (64 MB). Identical requests that arrive together share one database query. A `no-store` answer is never kept. Every answer carries `X-Cache-Status` with `HIT` or `MISS`. The store is empty after every API start. The web server stores no API response (`docs/technical/web-serving-architecture.md` §3.4).
- **Vendor-neutral client identity.** The rate limit keys on `X-Client-IP`, which the web server sets from its resolved address. The web server drops any `X-Client-IP` the caller sent. No CDN rule is involved.
- **One way in.** Only the web server can reach the api port. The api publishes no port on a public interface, so no caller can set its own client identity.

### 4.9 Data terms

Yahoo-sourced rows are served like every other row (D58). Check each provider's terms before you republish what you download.

## 5. Backtest

### 5.1 Purpose

The backtest replays a portfolio over past source data. It answers: what would the portfolio have been worth if it had held these weights on these dates? The result is a value series, which is a calculated indicator, plus period statistics.

The backtest does not choose weights. It takes them as input.

### 5.2 Calculation rules and weights

The backend and SDK run one shared backtest calculation. Generalizing the API preserves the established production results byte for byte for results computed with the D78 arithmetic, and a result published before D78 replays up to rounding with every label, null and field unchanged. The following behaviors are part of that contract, including numerical edge cases.

- **Weights.** Nonnegative shares per asset id, cash included, summing to 1. An asset id is any source id with supplied prices; the module has no fixed asset list.
- **Schedule.** Supplies the target weights for each date. Reference schedules preserve the existing label-to-weight mapping and dates with missing labels.
- **Returns.** Each active day's asset return uses the previous active target weights and that day's price change against the preceding calendar date. Target weights are reapplied in daily return calculations; holding drift is not carried between dates.
- **Missing weights.** A date with no applicable weights is skipped, including that day's market move. It does not acquire data or introduce a new hold-through-gap rule.
- **Trading costs.** A change in target weights at the close deducts one-sided turnover times the cost rate. Turnover is the sum of absolute target-weight changes, halved. Unchanged target weights incur no cost. Preserve the established operation order.
- **Fill policies.** No series is filled without a declared fill policy (issue 1554). Every price series and the cash rate a simulation reads has one: `none`, `forward` N days, `forward` with no age limit (`maxAgeDays: null`) or `zero`, the fill policy type of `regime-engine.md` section 8.1. A value on day d is the observation dated d. With none on d, `none` gives a missing value, `forward` N the latest observation dated d-1 to d-N, `forward` with no age limit the latest observation before d, and `zero` gives 0. Before a series' first observation `none` and both `forward` forms give a missing value. Only observations dated on axis dates are read.
- **Cash.** Uses the previous calendar day's annual yield in percent, converted with `(1 + yield / 100) ** (1 / 365) - 1`, under the cash rate's fill policy. Missing earlier yields earn zero: before the first observation the cash leg earns zero, and a non-finite observation earns zero. After it, a held day with a nonzero cash weight whose previous date has no value under the policy is refused with an error naming the cash rate, the date and the policy.
- **Prices.** Gaps are filled only as each series' declared policy allows. On a held day, each asset with a nonzero weight needs a value on the previous and the current date; a missing one is refused with an error naming the series, the date and the policy. An invalid observation (non-finite or nonpositive) is still an observation, and the existing treatment of invalid or nonpositive prices is preserved. The shipped policies are all `forward` with no age limit, the former undeclared carry, so every result is unchanged.
- **Start.** Values start at 1. Strategies begin on their first applicable labelled date. Within a reference portfolio every strategy and baseline begins on one date, the latest of the strategies' first labelled dates, so every line covers the same window (issue 1559). Before issue 1559 the baselines began on their first priced date.
- **End.** Each reference portfolio ends on its latest complete day: the last axis date on which each of its risky assets and the cash rate has a value under its policy. An invalid observation counts as a value, and the cash rate has a value on every date before its first observation. Every line of the portfolio is simulated over the axis cut at that day. A portfolio with no complete day at or after its first priced date is left out. Under policies with no age limit the latest complete day is the last axis date.

### 5.3 Simulator

`simulatePortfolio(dateAxis, schedule, prices, cashRate, options)` exposes the shared simulation for supplied schedules and assets, using section 5.2 without a methodology option.

| Input | Meaning |
| ----- | ------- |
| `dateAxis` | The days to replay. |
| `schedule` | Applicable target weights per date. |
| `prices` | Supplied daily price levels per asset id. |
| `cashRate` | Supplied 3-month T-bill quote in percent, on the DTB3 discount basis. Both simulators convert it to a bond-equivalent yield, 365 d / (360 - 91 d), before compounding it daily over 365 days (`discountToYield`, D94). `options.cashBasis: "yield"` compounds the quote as a yearly yield with no conversion; the default is `"discount"` (D95). |
| `options.costBps` | Cost in basis points. A number is the cost per unit of one-sided turnover (default 10, matching existing reports). A map of asset id to basis points charges each risky asset its own rate on the notional of its leg of a trade; an asset with no entry pays 10, and cash trades free (D94). |
| `options.lagSessions` | Axis days between the day a target is known and the day it trades, at that day's close. Default 1: a day's label trades no earlier than the next session. 0 is same-close execution. |
| `options.calendars` | Open days per asset id: `continuous`, `weekdays` or `observed` (the dates the asset's own series has a value; the default). A trade that changes an asset's weight waits for the next day that asset's market is open, so no trade executes in a closed market. The reference backtest declares ETH `continuous` and the S&P 500 `observed` (`REFERENCE_CALENDARS`). |
| `options.fill` | A declared fill policy (with its `reason`) per key of `prices`, and one under `cash` for `cashRate` (section 5.2). A series with no entry uses `DEFAULT_SIMULATOR_FILL`: `forward` with no age limit, which reproduces the former carry. At `null` every series must be declared, and a missing entry is refused naming the series. A key that names no series is refused. |

The result includes the daily value series, trade count, cost evidence, the pre-cost daily returns and the post-cost daily returns in excess of that day's cash return (`excess`) that period statistics need. Additional simulation evidence is exposed separately from the existing report payload. The established report fields and serialization are unchanged; the numbers of a payload published before D78 replay up to rounding.

A target set at a day's close trades at the close of the next session at the earliest (`lagSessions`, `calendars`), and its weights apply to later returns; changing a day's target cannot change that day's pre-cost return or earlier values. The weights of a schedule that is already dated by the day they take effect (the allocation path lags its as-of day) are simulated with `lagSessions` 0. Computation reads no file and makes no HTTP request.

`simulateDrift(dateAxis, schedule, prices, cashRate, options)` is the drift-aware variant for client research. It takes the same inputs, checks and start date as `simulatePortfolio`. Holdings drift between rebalances: each weight becomes w (1 + r_k) / (1 + r_p) after a day's return, rounded once (D78).

| Option | Meaning |
| ------ | ------- |
| `options.costBps`, `options.lagSessions`, `options.calendars` | As `simulatePortfolio`. |
| `options.freq` | Calendar rebalance: `daily` (default), `weekly` (the first date of a new Monday-to-Sunday week), `monthly` (a new YYYY-MM), `quarterly` (a new January, April, July or October) or `never`, each judged against the previous axis date. |
| `options.band` | Rebalance when any weight is more than this absolute distance from its target. Default: no band. |
| `options.fill` | Fill policy per series, as `simulatePortfolio`. |
| `options.cashBasis` | How the cash quote is read, as `simulatePortfolio`. Default `discount`. |
| `options.execution` | `whole-book` (default): a changed book trades once every changed asset's market is open, then the whole book trades. `per-asset`: each asset trades on its own open days and a closed asset keeps its weight while its order waits. Sales fill first and purchases share the cash on hand after them in proportion to their size. A purchase short by more than 1e-12 fills pro rata, cash ends at 0, and its order stays open: while any order is open, every asset that trades that day trades back to its target, so a sale funds it. Cash never falls below 0. When every asset fills in full to one target, the book after the trade is that target, cash included (issue 1766). |
| `options.lagCount` | What `lagSessions` counts: `axis-days` (default) or `asset-sessions`, each asset's own open days after the day a target is set (lag 0: that day's close for an open asset). Needs `execution` `per-asset`. |
| `options.calendarDay` | The day a calendar rebalance falls on: `axis-day` (default), the first axis day of the period, or `asset-session`, each asset's own first open day of the period. Needs `execution` `per-asset`. |
| `options.missingTarget` | A day with no target: `skip` (default) leaves it off the curve; `hold` keeps it, the book earning its returns, drifting and making its calendar rebalances while every asset keeps the target it follows. |

Under `per-asset` execution a target change (any weight, cash included, more than 1e-9 apart) trades each asset on its own open day at the lag. The curve starts on the first day, after its first target is known, on which every priced asset's market is open, holding the target known the day before (the day's own target under lag 0) at no cost. `band` needs `whole-book` execution, and the other pairings named above are refused with a `RangeError` naming the option, as is an unknown value. With lag 0, every market `continuous`, `calendarDay` `axis-day` and `missingTarget` `skip`, `per-asset` equals `whole-book` exactly. A buy-and-hold benchmark is a constant target with `freq` `never`, under either execution.

The book also rebalances when the target changes. A rebalance with turnover above 1e-9 costs turnover times `costBps` / 10000 and is recorded as a trade. The first date with weights sets the holdings at no cost. An unknown option key, or a bad `costBps`, `freq` or `band`, is refused with an error naming it. A day whose portfolio factor 1 + r_p is not positive is refused with an error naming the date. The result has the same shape as `simulatePortfolio`'s, so period statistics (section 5.4) accept it unchanged. With `costBps` 0 and `freq` daily its values and returns equal `simulatePortfolio`'s bit for bit. No report uses it.

### 5.4 Period statistics

`periodStats(valueSeries, from, to, options)` uses the same statistics calculation as production. `options` supplies the simulator's pre-cost daily returns (`returns`), its post-cost excess-of-cash daily returns (`excess`) and date-boundary evidence where required; there is no methodology selector.

- Total return and annualized growth use the established values, operation order and elapsed-time conventions. CAGR uses years of 365.25 days.
- Volatility and Sharpe use the post-cost daily returns minus the same day's cash return, and the sample standard deviation. Sharpe is annualized over 365 days and returns 0 when standard deviation is zero, so an all-cash portfolio scores 0 (D94). `sharpeBasis: "returns"` reads the simulation's pre-cost daily returns (`returns`) with no cash subtraction, for the whole window and both sample blocks; the default is `"excess"` (D95).
- Maximum drawdown uses the established net values and peak calculation.
- In-sample and out-of-sample growth (`cagr_in_sample`, `cagr_out_sample`) keep the existing boundary conventions. Out-of-sample growth uses the first value after the split date and elapsed time from the split date.
- Every report also carries `sample_split_date` and two labelled blocks, `in_sample` (up to and including the split date) and `out_of_sample` (after it), each with `start_date`, `end_date`, `n_days`, `cagr`, `sharpe`, `max_drawdown` and `transitions`. The split date defaults to the adoption date of the current methodology version (`REGIME_ADOPTION_DATE`, `BACKTEST_IN_SAMPLE_END`): the version was tuned on the data before it. A version with no adoption date is refused by name (`AdoptionDateError`). The weighting and regime-equal comparisons carry the same blocks on every strategy line.
- Maximum drawdown is measured on daily values. A value series whose median gap between consecutive values is more than one day (weekly, monthly) is refused with `SparseSeriesError`; a hole where no label applied is still daily.
- Empty, short and non-finite cases preserve existing zero/null behavior; the refactor does not standardize them to new defaults.
- The equity curve is the window's first value (1 at a simulation's start), then each month's last value. `sampling: { kind: "weekday", weekday }` (0 Sunday to 6 Saturday, UTC) gives instead the first value, the value on every day of that weekday and the last value, with no grid origin and no rebase (issue 1766). `sampleEquityCurve(values, sampling)` is the function `periodStats` calls.
- `evaluateEquityCurve(simulation, { kind, trailingMonths?, sampling?, sharpeBasis? })` measures one simulation since inception (`periodStats` over its own start and end) and over each trailing window of N months from `monthsBefore(end, N)` to the end, null when that day is before the start. It returns one `EquityCurve`: `kind` (`strategy`, `buy_and_hold_benchmark` or `cash`), `first_day`, `last_day`, `final_value`, `windows` (each with `first_day`, `last_day`, `final_value`, `cagr`, `sharpe`, `max_drawdown`, `trades` and `n_days`) and the sampled `equity_curve`. `labelStrategyCurves` runs every `referenceStrategies` line on every `PORTFOLIO_SPECS` market through `simulateDrift` and `evaluateEquityCurve`, with each market's buy-and-hold benchmark and one cash curve. `equityCurveViolations` and `crossCurveViolations` (`src/analyze/curve-checks.ts`) are the checks a curve passes before it is stored.

Windows and market phases are supplied date ranges. Additional statistics must not alter existing fields. Full-range values and every existing split statistic must exactly reproduce the established output through both backend and SDK entry points.

### 5.5 Reference portfolios

The reference portfolios are data: `eth`, `sp500` and `mixed`, with their existing regime weight tables and baselines, plus the all-cash baseline. Single-asset hold baselines retain their existing behavior. The mixed baseline retains the `blend_hodl` key and its existing fixed-target daily calculation without charging for daily resets; its descriptive meaning is constant mix.

`scheduleFromLabels(labels, table, options)` preserves the established label-to-weight mapping, including missing labels: a null label is a skipped day. A non-null label with no own row in the table follows `options.unknownLabel`, default `UNKNOWN_LABEL_RULE`. That rule is declared `"refuse"`: the label is refused with an error naming it and its index. `"skip"` gives a skipped day, the behaviour before issue 1554. Every label `computeRegime` produces has a row, so the reference backtest never meets an unknown one.

`referenceStrategies(labels)` returns the reference grid's label series (composite, one per panel, `macro_inverted` when a macro panel exists, conservative and aggressive) from `{ regime, panelRegimes, panels? }`. `computeBacktest` takes the same label shape, so a client with published label series needs no copy of the grid. `REFERENCE_FILL_POLICIES` (`spx`, `eth`, `tbill3m`, each `forward` with no age limit) is the one place the reference backtest's fill policies are declared. An analyst changes one by editing its row, in a reviewed diff that also regenerates the golden.

Running those schedules through `simulatePortfolio` (with `REFERENCE_CALENDARS`) and `periodStats`, each empty before the portfolio's start date (section 5.2), gives the same daily values, statistics and serialized reference report as `computeBacktest`.

`REGIME_BACKTEST_RULES` declares the options the reference backtest of each methodology version runs with (issue 1753): `lagSessions`, `calendars`, `cashBasis`, `sharpeBasis` and the split date. The backend and `runRegime` pass the row of the version they compute to `computeBacktest`. The `v3` and `v4` rows are the defaults of sections 5.3 and 5.4 (D94), so a run with the row passed equals a run with no options. Methodology `v5` is the one exception to D94 (D96): its figures are fixed by a frozen golden, and its row is the rule set that golden was published with. Since issue 1791 `v5` is the served methodology, and its served reference backtest keeps that row unchanged (D94 as amended: a served line's reference backtest follows its version's row). A label trades at the close of its own day (`lagSessions` 0). Every market trades on every axis day (`calendars` `continuous`). Cash earns the quote read as a yearly yield (`cashBasis` `yield`). The Sharpe ratio is taken on pre-cost daily returns (`sharpeBasis` `returns`). The in-sample period ends on 2024-01-31. The `v5` results are hypothetical: no real strategy could have traded at the close that set the label, and the `/regime` backtest panel says so. D94 keeps applying to `v3` and `v4` unchanged, and `BACKTEST_IN_SAMPLE_END` stays the `v4` adoption date, 2026-11-17.

### 5.6 Consumers

- **Backend.** It runs the reference portfolios on every analytics run. It stores the result on the latest snapshot row.
- **Backend, portfolio backtests (D99).** A regime run whose methodology version has a `REGIME_PORTFOLIO_BACKTESTS` row (`v5`) also computes every backtest of the /optimizers page from its own kept record and the five prices of its committed read (`research:BTC-USD`, `backtest:ETH-USD`, `backtest:^GSPC`, `yahoo:GLD`, `backtest:DTB3`), through `labelStrategyCurves`, `computePortfolioWeighting` and the three output checks, under the row's preset. Every curve trades next session on each asset's own calendar and earns the discount quote's yield, and reports since-inception and trailing 12-, 36- and 60-month windows with no split day. The result is frozen as the `portfolio_backtests` artifact and served by `GET /api/dashboards/optimizers`. A failure is a warn stage of that run only, and no regime figure moves.
- **SDK clients.** They pass any schedule and any assets they have prices for.

### 5.7 Outside this module

- Choosing weights: rules, signals, bands, tilts and optimizers. The analyst SDK's weight choosers that feed this backtest are the certified optimizers in `packages/analyst-sdk/src/allocate/optimize.ts`, the Markowitz sizing, point-in-time schedule and backtest in `packages/analyst-sdk/src/allocate/markowitz.ts`, and the six portfolio weighting rules of Lex's optimizers page in `packages/analyst-sdk/src/allocate/weighting-rules.ts` (`naive`, `inverse_vol`, `equal_risk`, `risk_budget`, `min_variance`, `markowitz`; `computePortfolioWeighting`, under `OPTIMIZERS_PRESET`, issue 1766); they produce a schedule and call the simulation of 5.2 and 5.3 and the statistics of 5.4 unchanged.
- Sourcing prices for assets.
- The command line and any file format.

### 5.8 Paper track record

Method version: `track-record-v1`.

`GET /api/swarm/subjects/:id/track-record` serves two daily paper portfolios for the model portfolio subject (`robotmoney-allocation`; any other subject is a 404). Issue 1772 added them. `swarm-average` moves to each published session's swarm average. `swarm-average-on-update` moves to a session's swarm average only when the session's drawn judgement advised Update (`release_safety.release` is `safe`); otherwise it holds its weights. A held session publishes no average, so neither portfolio moves on it.

- **Start.** Both start at 100 on 4 Nov 2026 (`TRACK_RECORD_START`, 2026-11-04) on the targets in force that day. The targets in force come from the last entry of `allocation_target_changes` on or before that day; before the record's first entry, from the `reference_allocation` of the session brief. Sessions dated before 4 Nov 2026 are left out, and no earlier history is served: their Small Cap Tokens sleeve has no price series in the model portfolio inventory.
- **Proxies.** Each sleeve is valued by the series the model portfolio inventory (`packages/analyst-sdk/inventory/model-portfolio.json`) names. Conservative DeFi Yield is cash at the 3-month T-bill rate (`fred:DTB3`, stored as `backtest:DTB3`, discount basis), the cash leg of section 5.3; the SDK has no lending-yield path. Protocol Tokens is BTC and ETH half each (`research:BTC-USD`, `backtest:ETH-USD`). Real World Assets is the S&P 500 (`yahoo:^GSPC`, stored as `backtest:^GSPC`). Hard Assets is gold (`yahoo:GLD`). Each price is the archive's head value for its day, carried forward over days with none. A weight vector that names another sleeve is not valued, and that session moves neither portfolio.
- **Cost and timing.** A trade costs 10 bps of one-sided turnover (`BACKTEST_COST_PER_REBALANCE`). A session's weights are known on the UTC day it was published and trade no earlier than the next day's close (`lagSessions` 1), on each asset's own calendar. No value reads a weight or a price from after its date.
- **Figures.** One value per calendar day from the start to the as-of day, the latest price day the archive holds. Each portfolio serves its cumulative return, annualised volatility (sample standard deviation of daily net returns times the square root of 365), largest drawdown, Sharpe ratio against 3-month T-bills (section 5.4, excess basis), summed one-sided turnover, rebalance count, the weight sets it moved to, its as-of date and the method version.
- **Reproducibility.** The figures are recomputed at each read from published sessions, judgements, the target change record and the price archive, with no stored result. `trackRecordSeries` (`packages/analyst-sdk/src/analyze/track-record.ts`) runs `simulatePortfolio` and `periodStats`; it is a pure function, so the same inputs give the same figures.

**Targets in force and benchmarks (issue 1812).** The same answer serves `targetsInForce`, the model portfolio's targets in force as a paper portfolio, and `benchmarks`, two held series over the same days.

- **Targets in force.** It starts at 100 on 4 Nov 2026 on the targets in force that day, as above. It moves to each later entry of `allocation_target_changes` from the day it takes effect (its `effective_date`, up to the as-of day): the book trades to the new targets at that day's close, so every value before that day is on the old targets and the next day's return is the first on the new ones. It serves the figures above, its targets by effective date, and its cumulative return over the last month, the last three months and since the start.
- **Benchmarks.** `benchmarks.sp500` holds the S&P 500 and `benchmarks.tbills` holds 3-month T-bills (`fred:DTB3`, discount basis), each from 100 on 4 Nov 2026 over the same days. Each serves the same three window returns.
- **Windows.** One month and three months are calendar months before the as-of day, the day of the month clamped to the earlier month's length. A window that opens before 4 Nov 2026 is null.
- **Method.** The answer states its as-of date, its rebalance frequency (`rebalanceFrequency`, `daily`: each series holds its target weights every day and pays the cost only when the targets change) and its cost per trade (`costBps`, 10 bps per D94). `targetsInForceSeries` and `trackRecordBenchmarks` in the SDK compute both, through `trackRecordSeries`.

## 6. Reproducibility

- **As-of runs.** `runRegime` takes `asof`. Source data dated after it is ignored. Missing values are forward-filled, capped at `MAX_FORWARD_FILL_DAYS` (120). Semantics are in `regime-engine.md` section 8.1.
- **Pinned source data.** A run is only reproducible against pinned source data. An unpinned read can differ from a published run, because external parties revise source data.
- **Run manifest.** A run records the input files it used and their hashes, its vintage id, methodology id and exact code revision. The code revision is the image's baked git commit (`RM_BUILD_COMMIT`), the value `/version` reports (AC-ID-03). Package and runtime versions are never part of it. An image built without a commit records `unavailable: RM_BUILD_COMMIT is unset or blank`. Historical runs retain their recorded identity, including the earlier `pkg:<version>+bun:<runtime>` label (issue 1442); any supplemental replay metadata is stored separately from immutable reports.
- **Compatibility evidence.** Representative published runs across market regimes, dates and missing-data patterns provide pinned inputs and complete expected outputs. Comparisons cover indicators, panel indices, composites, labels, correlations, daily portfolio values and every statistic. Identical inputs and report options must produce byte-identical serialized reports through the refactored backend and refactored SDK. Against reports from before D78 (the pre-refactor backend and SDK, the frozen originals and the published runs) the comparison is value by value: structure, field order, labels, nulls and integers must be identical, and a number may differ only by rounding, at most 1e-9 of its size. Changes to serialization, null handling or dates are regressions even when differences are small. A change of floating-point operation order changes the methodology and needs its own decision, as D78 did.
- **Replay.** The ledger starts on 2026-09-21. A published run is replayed from the source data in force at its vintage cutoff, not from the current table.
- **Source updates.** Ingestion applies D56 when deciding whether a provider value changes the stored record. Once committed, values are used exactly throughout preparation, calculation, archives and SDK inputs. No source-specific tolerance applies to downstream calculations or report comparison.
- **What changes after publication.** The current table is not the record. Source data lags and restatements by external parties, and the final-day weight refresh, can move a calculated indicator. Labels amplify small composite changes.

## 7. Success criteria and tests

Package paths are relative to `packages/analyst-sdk/`.

| Criterion | Test |
| --------- | ---- |
| The `v4` regime report matches `tests/golden/regime-report.json`. | `tests/regime.test.ts` |
| `bun test` passes with `fetch` replaced by a thrower. | `tests/no-network.ts` (preload) |
| `bunx tsc --noEmit` is clean. | the package `typecheck` script |
| After extract, all requested downstream stages complete from supplied data with HTTP disabled, including injected callbacks and dependencies. Missing required inputs fail explicitly and optional missing inputs return their documented missing results, with no acquisition fallback. | `tests/no-network.ts` (preload), `tests/input-rule.test.ts`, `scripts/tests/unit/analyst-sdk-purity.test.ts` |
| The computation reads no network, database or environment. Static checks forbid downstream imports of acquisition clients and HTTP APIs, not only direct calls to `fetch`; SDK provider HTTP goes through `src/extract/http.ts`. | `scripts/tests/unit/analyst-sdk-purity.test.ts` |
| The input rules of section 4.2 hold: bad dates and values reject the file, unread series are ignored and set no date axis, missing series give `null` sections. | `tests/input-rule.test.ts` |
| The source-only loader calculates ratios from legs and rejects ratio-id rows; historical replay preserves original ratio inputs. | `tests/prepare.test.ts` |
| Every exported function has a test. | `tests/*.test.ts` |
| Reference portfolios give byte-identical reports and identical daily values through backend and SDK, and match the pre-refactor originals published before D78 up to rounding with identical structure and labels, including `simulatePortfolio` and `computeBacktest`. | `tests/backtest.test.ts` |
| Complete serialized reports for representative pinned production inputs match byte for byte across backend and SDK, and reports published before D78 match up to rounding, including field order, formatting and nulls. | `backend/tests/regime-replay-published.test.ts` |
| Storage key translation preserves values, dates, ordering and vintage membership; each consumer reads the same storage keys as before; two streams for one source id stay separate; ambiguous mappings reject. | `tests/input-rule.test.ts` |
| Historical ratio inputs replay unchanged; calculation from pinned legs preserves ratios before production adoption. | `tests/prepare.test.ts` |
| Changing a date's weights does not change earlier values or that date's pre-cost return; its close-of-day cost follows the established rules. | `tests/backtest.test.ts` |
| A date with no applicable weights preserves the established skip behavior and daily return observations. | `tests/backtest.test.ts` |
| Reference baselines retain their existing target-weight behavior, keys and start dates without introducing holding drift. | `tests/backtest.test.ts` |
| `periodStats` computes Sharpe from post-cost daily returns minus that day's cash return (an all-cash portfolio scores 0), reports labelled in-sample and out-of-sample blocks, and refuses a series sparser than daily. | `tests/backtest.test.ts` |
| A target trades no earlier than the next session, a weekend label change defers the S&P 500 trade to the next open session, the cash leg uses the bond-equivalent yield, and `costBps` takes a per-asset map. | `tests/backtest.test.ts` |
| Every methodology version declares an adoption date and the loader refuses one without. | `tests/regime-versions.test.ts` |
| `REGIME_BACKTEST_RULES.v3` and `.v4` are `computeBacktest`'s defaults, and the `v5` row is the rule set its golden was published with (D96). | `tests/regime-v5.test.ts` |
| Methodology `v5` reproduces its frozen golden byte for byte from the committed fixture, backtest block included, with no csv-backups access (D96). | `tests/regime-v5-golden.test.ts` |
| A `v5` run goes through the ledger beside the main line: its rows are frozen as `regime_beside_snapshots`, the main-line table, response and brief lookup are byte-identical, and the published rows are the SDK's rows exactly (D96). | `backend/tests/regime-v5-ledger.test.ts`, `backend/tests/regime-v5-sdk-equivalence.test.ts` |
| `GET /api/dashboards/regime-snapshots` without `methodology` is the served line, `v5`, named in the answer; with `v4` it is the main kind's `v4` line; an unknown value is a 400 (D96). | `backend/tests/api/regime-snapshots.test.ts` |
| Methodology `v5` is the served line on every surface (issue 1791, D96 amended): three producer ticks each begin one regime run, stamped `v5`, and write no `regime_snapshots` artifact or table row; the default answer equals the `?methodology=v5` history row for row with every row labelled; `?methodology=v4` still answers the `v4` line; the swarm brief, the session summary, the admin overview and the summary view read the `v5` line; the provider door refuses a `v5` day; each tick logs `[analytics] regime asof D`. | `backend/tests/regime-v5-served.test.ts` |
| `CURRENT_REGIME_VERSION` is `v5`, `REGIME_LINE` is `{ v3: main, v4: main, v5: beside }`, `BESIDE_REGIME_VERSIONS` excludes the served version, and `BACKTEST_IN_SAMPLE_END` is 2026-11-17 (issue 1791). | `tests/regime-versions.test.ts` |
| The portfolio backtests stage on the committed optimizers-page fixture stays within the reference tolerance of Lex's file, equals the SDK functions called directly, and throws on a planted check violation (D99). | `backend/tests/portfolio-backtests-fixture.test.ts` |
| Each `v5` run of a regime tick freezes one `portfolio_backtests` artifact, acquires `research:BTC-USD` under its own id and pins the five prices in its vintage; a failed stage leaves the run succeeded and every regime figure and response byte-identical (D99). | `backend/tests/portfolio-backtests-ledger.test.ts` |
| The stored artifact equals the SDK functions on the run's own record and vintage prices, replays from the vintage, and stores one checksum through HTTP and direct persistence (D99). | `backend/tests/portfolio-backtests-sdk-equivalence.test.ts` |
| `GET /api/dashboards/optimizers` serves the newest artifact shaped by `shapeOptimizers`, with its cache headers, ETag and 304, and a 400 for an unknown methodology (D99). | `backend/tests/api/optimizers.test.ts` |
| A label with no weight row is refused by default and skipped under `unknownLabel: "skip"`; a null label is a skipped day under both. | `tests/backtest.test.ts` |
| Every simulator series has a declared fill policy: a covered gap runs, an uncovered gap on a held day is refused naming the series, the date and the policy, the cash rate earns zero before its first observation, and a missing or unknown `fill` entry is refused. The shipped default reproduces every existing call. | `tests/backtest.test.ts`, `tests/backtest-drift.test.ts` |
| The reference backtest over `{ regime, panelRegimes, panels }` equals it over a full result; `REFERENCE_FILL_POLICIES` reproduce the golden; a changed reference policy ends each portfolio on its latest complete day and equals the original cut there. | `tests/backtest.test.ts` |
| A replay with the original effective inputs reproduces the complete published report byte for byte when it was computed with the D78 arithmetic, and up to rounding with the same labels when it was published before D78. The run uses the exact committed input versions; source-update jitter handling provides no replay exception. | `backend/tests/regime-replay-published.test.ts` |
| As-of regime labels match the published record from 2026-09-21 (issue 1182). | `backend/tests/regime-replay-published.test.ts` |
| The API and the replica write byte-identical archives for the same state. | `backend/tests/api/public-analytics-archives.test.ts` |
| A report served for a run is byte-identical on every request, and its checksum matches the stored one. | `backend/tests/api/public-analytics.test.ts` |
| Source data served with `asof` equals the versions collected up to that time, and a later revision does not change it. | `backend/tests/api/public-analytics.test.ts` |
| Every vintage names its members and its published report, and both can be fetched. | `backend/tests/api/public-analytics.test.ts` |
| A vintage's build identity is the image's commit, the same across runtime versions, and `unavailable` without one; earlier vintages keep their rows. | `backend/tests/analytics-build-identity.test.ts` |
| Each limit of section 4.8 holds, and a timed-out query answers 503. | `backend/tests/api/public-analytics-limits.test.ts` |

## 8. Open decisions

None.

## 9. References

- [`../definitions.md`](../definitions.md)
- [`analyst-sdk-requirements.md`](analyst-sdk-requirements.md)
- `packages/analyst-sdk/README.md`
- Decisions D56 (persistence tolerance), D57 (the package as a shared seam), D58 (data terms), D72 (archive format 1), D73 (the public analytics API serves the record), D74 (one source id)
- `docs/technical/regime-engine.md` section 8.1
- `docs/technical/research-signals.md`
- Issue 1095 (the SDK and the four routes)
- Issue 1182 (frozen publications)
