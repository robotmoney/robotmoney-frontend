# Analyst SDK requirements

Owner: Lucas. Package: `packages/analyst-sdk`. Terms are defined in [`../definitions.md`](../definitions.md). The module the SDK exposes is specified in [`analytics-requirements.md`](analytics-requirements.md). This document specifies the client side: how an analyst gets source data onto their machine and runs the module on it.

## 1. Purpose and users

The analyst SDK lets anyone check the published regime and rebuild it, and build their own analysis on the same calculations. It is the analytics module (same code as the backend, D57) plus the tools to fetch source data and run it. An analyst runs it with Bun on their own machine.

It works with two kinds of source data ([D79](../decisions.md#d79)):

- **Supported series.** The platform collects these. The public API and the csv-backups repo serve them cleaned, versioned and in the input file format, so an analyst can use them with no extra work (section 3).
- **Supplementary series.** The platform cannot cover the full history of every asset an analyst may want. For anything else, the SDK gives the analyst a format to store series they fetch themselves, so those series work in the same calculations. It also ships fetchers for common providers (Yahoo and FRED), so the analyst does not have to write their own (section 4).

Users:

- An outside analyst who wants to download the source data and rerun the regime.
- A member's agent that wants to call regime and backtest functions with JSON in and JSON out.
- An in-house swarm seat's agent, which runs the SDK commands (regime replay, backtest, the weighting rules) in its sandboxed workspace on a local copy of the public archive, and its participant runner, which recomputes the chosen rule to check the draft (planned for v0.14, issue 1912; [house swarm seats spec §5](house-swarm-seats-spec.md#5-tools), D104). The pure-function boundary of D57 is unchanged: the agent or runner fetches, and the SDK only computes.
- An analyst who studies assets or dates the platform does not carry, with the SDK's calculations.

Non-goals:

- Anything listed as a non-goal in the analytics requirements.
- Running the backend, or writing to the production database.

## 2. Principles

- **One shared calculation.** Identical effective inputs and report options produce byte-identical report payloads in backend and SDK, and a payload published before D78 replays up to rounding: the same structure, field order, labels and nulls, with numbers that differ only in their last bits. Existing dates, nulls, field order and number formatting are preserved. This refactor introduces no alternative calculation methodology or backend-only compatibility engine; the compensated arithmetic of D78 is a separate, deliberate change.
- **Pure computation.** The computation calls no network, reads no database and reads no environment. Only the source clients in `src/extract/` fetch, and only through `src/extract/http.ts`. Tests run with `fetch` replaced by a thrower.
- **Files only at the edge.** The command line is the only place that reads or writes a file.
- **Install alone.** The package installs from a sparse clone of its own directory.
- **No archive import.** The SDK never imports the archive tool. The archive tool may import the SDK.
- **The archive tool fetches supported series.** csvb (`packages/csvb`) owns the local copy, every fill and the download client. The SDK's `fetch` command owns the supplementary directory: it fetches with the source clients in `src/extract/` and writes nowhere else. Provider collection, archive downloads and supplementary fetches are extract-stage acquisition, completed before downstream execution. The SDK run reads supplied local inputs.
- **Two directories.** Supported series live in the local copy. Supplementary series live in the supplementary directory. The two are separate directories, and neither is inside the other. Nothing writes a supplementary series into the local copy, and a fill never writes into the supplementary directory.
- **No HTTP after extract.** Preparation, transforms, regime and research calculations, allocation, backtesting and reporting, including callbacks and dependencies, make no HTTP requests. A run never downloads a missing series or invokes csvb or a source client. Missing required inputs fail explicitly; optional missing inputs produce the documented missing result.
- **No series is filled without a declared fill policy.** Each regime indicator declares its own (issue 1655), and so does each price series and the cash rate a backtest simulation reads (issue 1554): through the simulator's `fill` option, the declared `DEFAULT_SIMULATOR_FILL`, or `REFERENCE_FILL_POLICIES` for the reference backtest. A gap the policy does not cover is a missing value; a held day that needs one is refused with an error naming the series, the date and the policy. The shipped backtest policies are `forward` with no age limit, the former carry, so no published number changes until an analyst edits a declaration.
- **Clients can tune every analysis.** Constants are options with defaults: each is an optional field of one options object whose default is today's value, and an unknown option key throws `RangeError` naming the key. Strategy steps are callbacks: expected returns, covariance, solver, the mapping onto holdings, the re-optimisation dates and the simulator are functions a client passes. Building blocks are exported: the solvers, the covariance, the schedule, the simulators and the statistics are exported from the package entry and return plain data, so a client composes its own analysis from them or extends the SDK's types.

## 3. The local copy

The local copy is a set of backups on the analyst's machine, in the archive format of [analytics requirements section 4.5](analytics-requirements.md). It holds every collected version of source data and every published report, with the vintages that link them. An analyst can therefore compare a rerun with the report the run published.

**Default fill, for holders of repo access.** The recommended path has two steps:

1. Download the backups from the robotmoney/csv-backups repo. It holds data only; csvb lives in `packages/csvb` of this repo. A clone brings every backup up to the newest one.
2. Resume from the checkpoint with `csvb backup --source api`. The tool reads the newest backup's watermarks and fetches only what is newer, as archives from the public API.

The two steps join: the repo's snapshot-time chain and the API's day-cut chain meet at the legacy junction backup, and both writers cut the same day-cut backups after it (D80). The default exists so an analyst gets up and running faster. The repo gives the bulk in one transfer, with no long run of paced API requests. The API gives the increment, so a second run costs only what changed. A past state is pinned by naming a backup id.

**Other fills:**

| Fill | When | How |
| ---- | ---- | --- |
| API only | No access to the repo. This is the path for outside analysts. | `csvb backup --source api` into an empty directory fetches every archive from the public API, within the client rules in section 6. There is no listing (issue 1689): the backup ids are derived from the date, starting at `--from` (a day cut, default the first day the public archive serves). |
| Replica | Operators only. | `csvb backup`. Reading the database is the default source. |
| Original sources | To audit the API. | The source clients in `src/extract/` fetch source data directly and return it to the caller. They write no archives. |

SDK computation never fetches from original sources or the public API. An analyst invokes acquisition separately to collect or download the inputs before running computation. Optional source clients support that extract stage only. The API serves source data that the backend has already cleaned.

**Access.** The csv-backups repo is private and holds production data. Only holders of read access use the default fill. Everyone else uses the API-only fill. The two fills produce the same local copy.

**Reading the local copy.** The SDK exports one reader for the local copy, `openArchive(files, asOf?)`, and `openBackupsDir(dir, asOf?)` for a folder on disk. The reader reads the backups folder in place and copies nothing. It takes the folder's files through an injected reader, so the reader itself touches no filesystem (section 2). It opens the archive as of a backup id, or as of the newest backup. Opening reads and checks only the `backup.json` files: the backup selection, the watermark chain, the revision keys and the file paths. Each listed data or revision file is read the first time a call needs it, and before any of its rows are returned the reader checks its inflated size, its SHA-256 and its row count. A file no call needs is never read. Every file is strict UTF-8 with no byte order mark. A `source_value_versions` row with a missing or non-integer id, an empty `source_key`, an empty value, or not exactly one of `market_date` and `market_instant` is corruption, and the reader refuses it with the file and the row number. A client reads these things from an open archive:

- **A table's rows.** `table(name)` returns the rows of a table's data files, for example the run-ledger tables, read once and kept.
- **A run's inputs.** The values in the run's frozen vintage, the input file of section 5.
- **A revised table as of the backup.** These tables are `regime_snapshots`, `raw_indicator_history` and `asset_prices`. The reader applies every selected backup's revisions file in backup order. Each change upserts or deletes the row named by the key columns in the backup record. Deleted rows are gone, the `_backup` and `_op` columns are dropped, and rows sort by key column by column. A backup record whose revision names no key, an empty key or a key column that is not a non-empty string is refused when the archive opens.
- **The latest values of chosen storage keys.** For each storage key and market date, the reader returns the version with the highest id, comparing ids as integers of any size. Each value is tagged with the input id it is read under. A key no input id is read under is refused, and so is a `market_instant` row of a requested key. These are the newest values, not a run's vintage, so they do not reproduce a published run.

The SDK never writes flat copies of revised tables to disk.

## 4. Supplementary series

A supplementary series is source data an analyst collects outside the platform, for an asset or a date range the platform does not carry. The source data rules of [analytics requirements sections 4.1 and 4.2](analytics-requirements.md) apply: one source id, `<provider>:<symbol>` (D74), and values stored as the provider gives them.

**The supplementary directory.** One directory on the analyst's machine holds every supplementary series. The analyst chooses its path. It is never the local copy, never inside it and never around it. The SDK refuses a directory that is, contains or lies inside a format 1 local copy. Keeping the two apart means a supplementary series can never be mistaken for a supported one, and a fill can never overwrite one.

**Format.** One series per file:

- **Path.** `<dir>/<provider>/<symbol>.csv`, with the symbol percent-encoded (`yahoo:GC=F` is `yahoo/GC%3DF.csv`, `yahoo:^GSPC` is `yahoo/%5EGSPC.csv`).
- **File.** The source input contract: the header `date,series,value`, the series' source id on every row, real calendar dates strictly ascending, plain decimal values. A file is therefore also a valid input file.
- **Manifest.** Beside each file, `<symbol>.manifest.json` records the source id, what the values are (`field`, for example the adjusted close), the row count, the first and last date, the SHA-256 of the file, when it was fetched (`fetched_at`) and by what (`fetched_by`: tool, version, endpoint). A reader checks the file against its manifest and refuses a mismatch.
- **Code.** `src/input/supplementary.ts` is the format and the pure reader `openSupplementary(files)`, which reads through an injected `SupplementaryFiles`. `node/supplementary-dir.ts` (the package's node:fs edge, imported as `@robotmoney/analyst-sdk/node`) supplies the node:fs `SupplementaryFiles` and writes the directory.

**Fetchers.** `bun run fetch --into <dir> [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--replace] <source id>...` fetches each series with the SDK's source client for its provider and writes it with its manifest. Yahoo (`yahoo:<symbol>`, the adjusted close) and FRED (`fred:<series>`) are supported. `--start` defaults to 2016-01-01, the collection floor proposed for the platform. `--end` defaults to today. The command checks every id before the first request, writes each file beside its target and renames it into place, keeps an existing series unless `--replace` is given, and reports each series that fails while it still fetches the rest. The fetch follows the client rules of the source clients (`src/extract/http.ts`). `fetchSupplementary(id, { start, end })` in `src/extract/supplementary.ts` is the same fetch for code, and it writes nothing.

**Other sources.** An analyst may store a series from any provider in the same format, by writing the file and its manifest with `writeSupplementary`. The provider name is lowercase letters, digits and dashes.

**Reading.** Code reads a supplementary series by source id from the supplementary directory (`openSupplementary(files).read(id)`, or `readSupplementary(dir, id)` on disk). The SDK has no merged view of the two directories. When a supported series and a supplementary series share a source id, the reading code names the directory it reads. Nothing substitutes one for the other.

**Not the record.** A supplementary series has no vintage and no platform provenance. A report computed from one is not a published report and cannot be checked against the platform's record. Its manifest is the only provenance, and it travels with the analyst's results.

## 5. The input file

The SDK computes from a derived report of source data, not from the archives.

- **Format.** A CSV with exactly the header `date,series,value`, or the same rows as JSON. Each `series` is a source id. Dates are real calendar dates and values are plain decimals. The rules are in [analytics requirements sections 4.1 and 4.2](analytics-requirements.md).
- **Content.** `csvb inputs --archive <dir> --run <run_key>` writes the source data in a run's vintage, under canonical source ids, using the shared storage mapping when archives carry historical keys. Historical replay also preserves original calculated ratio inputs through the replay contract defined in the analytics requirements; it does not invent missing legs. The series the correlations and the backtest read are rows in the same file.
- **Committed values.** Input generation copies the exact committed values and versions for the run. Source-update jitter filtering is completed during ingestion; no tolerance, rounding or substitution is applied to downloaded inputs, calculations or report comparisons.
- **Coverage.** The supplied inputs cover the requested date range and all required source series, including ratio legs, prices, yields, benchmarks and research inputs used by the workflow. Report missing required coverage explicitly before the dependent calculation; never fetch it during a run.
- **Legs.** A ratio indicator is two rows of source data, one per leg ([section 4.3 of the analytics requirements](analytics-requirements.md)). A leg is named `yahoo:<SYMBOL>.adjclose` (adjusted close) or `yahoo:<SYMBOL>.close` (raw close). The ratio's `ratioInput` and `ratioClose`, declared in `analyze/indicators.ts`, select whether the run reads a stored ratio and which close it divides. An adjusted leg may also be named `yahoo:<SYMBOL>` as before.
- **Manifest.** The input file gets a sidecar `inputs.manifest.json`. It records the backup id, the run key, the as-of date, the source (`api` or `db`), the row count, the sha256 of the input file, the methodology id and exact code revision. The command line reads it at the edge and uses the recorded identity as provenance, not as a choice between different backend and SDK calculations. The computation does not read the sidecar. Provenance accompanies the report in an explicit envelope; the original report payload retains its shape.
- **Why the file is derived.** It is cheap to regenerate from the backups, and the backups are the record. A file without a manifest still runs. Its provenance envelope says the source data is not pinned.

## 6. Download client

The download client is a polite, resumable reader. It fetches archives under the server limits in [analytics requirements section 4.8](analytics-requirements.md).

- **One at a time.** One request in flight, at most 1 request a second.
- **Retries.** Honour `Retry-After` exactly on 429 and 503. Otherwise back off with full jitter from 1 to 60 seconds, at most 5 retries per request. Do not retry any other 4xx.
- **Identity.** Send a `User-Agent` that names the tool and its version. The version is read from the tool's `package.json`. The SDK's source clients follow the same rule with the SDK's version. A released SDK version is tagged `analyst-sdk-vA.B.C` on its own release line (accepted in [D77](../decisions.md#d77)).
- **Estimate first.** Print the number of requests before the first one. Refuse a plan over `--max-requests` (default 500).
- **Resumable.** An interrupted download adds no partial archive. The next run starts from the last committed watermark.
- **Verified.** Each archive is checked against its served checksum before it joins the local copy.
- **Derived ids.** There is no listing route (issue 1689). The client derives the candidate backup ids with format 1's `planCuts`: from `--from` (or the first served day) for an empty copy, else after the newest local backup, through the newest day sealed one settle hour after its boundary, with the legacy junction between the day cuts it falls between. It prints the candidate count before the first request.
- **404 rules.** A 404 for the newest candidate means the server has not sealed it yet: the run stops cleanly. A 404 for the junction id means no rows follow it: the run skips it. A 404 for any other candidate while a later day is due is a gap in the server's chain: the run fails naming the id.
- **Chain check.** Each new `backup.json` must chain from the local copy (each table's `watermark_before` equals the previous backup's `watermark_after`). A record that does not chain fails the run before any of its files is fetched.

## 7. Command line

`bun run regime <input-file>` reads one file and prints the regime report as JSON. It takes `--start`, `--asof`, `--factor` and `--full`. The package README documents the options. A run with `--asof` replays the regime as of that day.

- **Paths.** A relative path resolves from the folder the analyst ran the command in.
- **Bad arguments.** The command exits non-zero with a message on any of these: a second input file, a repeated option, an unknown option, a `--start` after every input row, or an input with no series the run reads.
- **Pinning.** An explicit provenance output envelope carries the report and its `manifest`. With no manifest the envelope carries `pinned: false`. The existing report-only output retains its shape.
- **Replay in one command.** `bun run replay --archive <copy> --run <run_key>` replays one published run of a local copy under its methodology label and compares the as-of row the SDK computes with the published one over the compared fields. `--print-row` prints the computed row, `--json` prints the result as one object, and `--version <tag>` replays under another version. It exits 0 when the rows are equal, 1 when they differ or the copy is corrupt, and 2 for a usage error or a run key that is not in the copy.
- **Calculation identity.** Replay records the original methodology and code revision for audit. Backend and SDK use the same shared calculation; no methodology-selection option is introduced by this refactor. With identical pinned inputs and options, replay through the refactored module preserves a serialized report computed with the D78 arithmetic byte for byte, and a payload published before D78 replays up to rounding with the same labels, nulls and fields.

## 8. Success criteria and tests

Package paths are relative to `packages/analyst-sdk/`. csvb paths are relative to `packages/csvb/`.

| Criterion | Test |
| --------- | ---- |
| From a clean sparse clone, `bun install` and `bun run regime <file>` return a regime report. | `scripts/tests/unit/analyst-sdk-sparse-install.test.ts` |
| The command line, run as a process with `--methodology v4`, prints the report in `tests/golden/regime-report.json`. | `tests/cli.test.ts` |
| The command line rejects bad arguments and resolves relative paths from the caller's folder. | `tests/cli.test.ts` |
| Two runs on the same input file give the same output, and the provenance envelope names the manifest or says `pinned: false`, without changing the report payload. | `tests/cli.test.ts` |
| `bun test` passes with `fetch` replaced by a thrower. | `tests/no-network.ts` (preload) |
| `bunx tsc --noEmit` is clean. | the package `typecheck` script |
| A supplied-input workflow completes after extract with HTTP disabled across all downstream stages and callbacks. Missing inputs cause explicit errors or documented missing results without fetching. | `tests/no-network.ts` (preload), `tests/input-rule.test.ts`, `tests/cli.test.ts` |
| The SDK never imports csvb, downstream modules never import acquisition clients or HTTP APIs, and SDK provider requests go only through `src/extract/http.ts`. | `scripts/tests/unit/analyst-sdk-purity.test.ts` |
| A supplementary series round-trips through its file to the same doubles, its manifest pins the file's bytes, its path encodes the source id reversibly, and an existing series is kept unless replaced. | `tests/supplementary.test.ts` |
| The supplementary directory is refused when it is, contains or lies inside a local copy, by the library and by `bun run fetch`. | `tests/supplementary.test.ts` |
| `fetchSupplementary` fetches Yahoo and FRED through `src/extract/http.ts`, cuts to the window, and fails on an empty window or a provider with no client. `bun run fetch` rejects bad arguments before its first request. | `tests/supplementary.test.ts` |
| Each covariance entry is the correctly rounded exact sample covariance of the doubles, also near 1e160 and 1e-155; each correlation is the exact Pearson value; the refined solve returns the correctly rounded exact solution or throws `UnsupportedError` when the matrix is singular, non-square, non-finite or too ill-conditioned for one certain digit. | `tests/linalg.test.ts` |
| The optimizers (budgeted ERC, minimum variance, mean-variance with a slack or binding budget, maximum Sharpe) return a certified optimum at rounding-size residual, no 0.001 grid point beats them, ties break to the lower index, and each residual scores an infeasible point at least at its infeasibility; otherwise they throw `UnsupportedError`. | `tests/optimizers.test.ts` |
| The shrunk covariance keeps the diagonal bit for bit, multiplies each off-diagonal entry by `1 - s`, and annualizes the exact covariance by `periodsPerYear`. | `tests/optimizers.test.ts` |
| Markowitz sizing returns certified tangency and mean-variance books from closes; the schedule re-optimises on the first axis date of each month from the history strictly before it, never sees a later return, and its backtest equals `simulatePortfolio` (or `simulateDrift`) and `periodStats` run on its own schedule. | `tests/markowitz.test.ts` |
| Every backtest option (simulator, expansion, re-optimisation dates, covariance and lookback, solver, and each constant) changes the result as named, defaults to today's value, and an unknown option key throws `RangeError` naming it; the building blocks are exported from the package entry. | `tests/markowitz.test.ts`, `tests/exports.test.ts` |
| The schedule callbacks carry what they read: `cov(history, context)` and `solve(mu, S, rf, context)` get `RebalanceContext` (`date`, `historyDates`, `trailing(n)`), `mu` gets `rf`, `expand(weights, date, rebalance)` runs once per axis date in ascending order with a copy of the re-optimisation in force, and each rebalance records `vol`; callbacks with the old arities give the default results; `dot2` and `twoProd` follow IEEE arithmetic on an infinite factor. | `tests/markowitz.test.ts`, `tests/exact-numerics.test.ts` |
| The archive reader opens by reading only `backup.json`, verifies each file lazily on its first read, refuses a bad `source_value_versions` row, invalid UTF-8 and a byte order mark with the file named, and `openBackupsDir` reads the same as `openArchive`. | `tests/archive-reader.test.ts`, `tests/inputs.test.ts` |
| An API-only fill and a repo fill give the same local copy for the same backup id. | `scripts/tests/integration/analyst-sdk-readme-commands.test.ts`, csvb `tests/api-fill.test.ts` |
| The download client never has two requests in flight, waits `Retry-After`, stays inside the retry bounds, and adds no partial archive when interrupted. | csvb `tests/api-fill.test.ts` |
| Canonical input generation preserves stored values, dates and vintage membership, including historical replay inputs. | csvb `tests/audit.test.ts`, `tests/inputs.test.ts` |
| Identical pinned inputs and options produce byte-identical report payloads through backend and SDK, and payloads published before D78 replay up to rounding, including all backtest statistics; daily simulation values also match. | `tests/regime.test.ts`, `tests/backtest.test.ts` |
| A rerun with the original effective inputs produces the published report byte for byte when it was computed with the D78 arithmetic, and up to rounding when it was published before D78. Backend and SDK use the same committed observations; ingestion tolerances provide no downstream exception. | csvb `tests/audit.test.ts`, `tests/inputs.test.ts` |
| `cashBasis` on both simulators compounds the quote as a yearly yield or converts a discount quote first (the default); `sharpeBasis` on `periodStats` reads `excess`, the post-cost returns minus cash (the default), or `returns`, the simulation's pre-cost daily returns with no cash subtraction, for the whole window and both sample blocks, and adds no series to `SimulationResult`; the reference backtest passes `lagSessions`, `calendars`, `cashBasis` and `sharpeBasis` to every line; an unknown option key throws `RangeError` naming it (D95). | `tests/backtest.test.ts`, `tests/backtest-drift.test.ts` |
| A `RegimeRules` object states every engine rule; `REGIME_RULES.v3` and `REGIME_RULES.v4` equal the runs of those versions; one changed rule changes only what it decides; `runRegime` `inSampleEnd` follows the version computed only when asked (D95). | `tests/regime-rules.test.ts` |
| `fitPanelWeights` and `weightedMeanOnDay` reproduce every weight fit and panel index of a full run exactly, from scores computed once (D95). | `tests/panel-fit.test.ts`, `tests/exports.test.ts` |
| `computeCorrelations` accepts just the composite, the panel indices and the panel list (D95). | `tests/correlations-n-eff.test.ts` |
| The publication rule, canonical JSON, the regime-snapshots shaping and the per-indicator rows are pure SDK functions, and the backend holds no second copy (D95). | `tests/report-functions.test.ts`, `scripts/tests/unit/analyst-sdk-report-one-copy.test.ts`, backend `tests/regime-history-projection.test.ts` |
| A `calendar-days` publication rule adds calendar days; `deriveSeries` computes a level, a ratio, a rolling sum over the latest public level and an up-volume share from supplementary series, exactly as doubles; a calendar or publication rule is checked only when the rules in force read it (D95). | `tests/derived-series.test.ts`, `tests/knowledge-time.test.ts` |
| `fetchSupplementary` and `bun run fetch` store a Yahoo `close` or `volume` as its own series; the default adjusted close is unchanged (D95). | `tests/supplementary.test.ts` |
| `collectRunInputs` reads the vintage member files one at a time, keeps the run's rows, and returns the same inputs (D95). | `tests/archive-reader.test.ts` |
| A ratio calculated from legs whose input carries only the stored ratio is listed in `droppedRatios`, and throws `StoredRatioOnlyError` only under `storedOnlyRatio: "error"` (D95). | `tests/ratio-close.test.ts` |
| Methodology `v5` is the served version: `REGIME_VERSIONS` is `v3`, `v4`, `v5`, `CURRENT_REGIME_VERSION` is `v5`, `REGIME_LINE` freezes its rows `beside` the main line, and every per-version table has a `v5` row (D96). | `tests/regime-versions.test.ts` |
| A call that names no version computes `CURRENT_REGIME_VERSION` (`v5`): `runRegime`, `runModel` with a model whose id is not a published tag, `computeRegime`, `regimeLabels`, `regimeRulesOf`, the point-in-time labels and `bun run regime`. It is the only default; a published run with no methodology label replays under `UNLABELLED_REPLAY_VERSION` (`v4`), and `BACKTEST_IN_SAMPLE_END` is `v4`'s adoption date. The `v4` golden is `bun run regime --methodology v4` byte for byte. | `tests/regime.test.ts`, `tests/regime-rules.test.ts`, `tests/model-equivalence.test.ts`, `tests/cli.test.ts`, `tests/asof-labels.test.ts`, `tests/exports.test.ts` |
| The `v5` registry has 30 indicators with VIX in the factor panel, and `INDICATORS` is unchanged; each derived declaration computes its series with its publication lag, and a day reads no derived value dated after it (D96). | `tests/regime-v5.test.ts` |
| The kept record scores a day, fits its weights on the day, and derives the composite mean, the since-inception composite and the labels from kept days; a day computed alone equals the same day inside a longer walk-forward; the module holds no private copy of an SDK function (D96). | `tests/regime-v5.test.ts` |
| `runRegime` and `bun run regime --methodology v5` compute `v5`, and equal `computeRegime` under `REGIME_RULES.v5` day for day (D96). | `tests/regime-v5.test.ts` |
| Methodology `v5` reproduces the downstream golden byte for byte from the committed fixture: 3,124 days, 30 indicator series, the backtest block under `REGIME_BACKTEST_RULES.v5`, with negative controls (D96). | `tests/regime-v5-golden.test.ts` |
| The five raw series of the `v5` derived indicators are collected series; `SPX_VOLUME` reads the volume field; no main-line reader includes them (D96). | `tests/collected-series.test.ts` |
| `replayRun` over a committed v4 run and a committed v5 run gives an empty diff; the v5 run's published rows come from its line's artifact kind; a tampered derived-indicator percentile and each tampered compared field are reported by field name. | `tests/replay.test.ts` |
| `bun run replay --archive <copy> --run <run_key> --json`, run as a process, exits 0 with an empty diff for the v4 and v5 runs, exits 1 naming the field for a tampered copy, and exits 2 for a missing `--run` or a run key that is not in the copy. | `tests/replay-cli.test.ts` |
| A methodology is one model value: `runModel` over `MODELS.v3`, `MODELS.v4` and `MODELS.v5` equals `computeRegime` under `REGIME_RULES.v3` and `.v4` and `computeKeptRegime` under `.v5` day for day; the v4 report equals `tests/golden/regime-report.json` byte for byte; each per-version table is the matching `MODELS` field; `modelOf('v4')` is `MODELS.v4`. | `tests/model-equivalence.test.ts` |
| `screen` runs a rule grid through `runModel` with one shared stage cache, scores the registry once for a grid that changes only later stages, ranks the variants by the metric, and each variant equals `runModel` on its merged rules; a custom derived series reads no value dated after its lag. | `tests/research-driver.test.ts` |
| The package entries `.`, `./replay`, `./archive` and `./node` resolve by package name from a consumer; `.` never carries the node:fs edge; every value the README imports from `.` is exported, and every type name it imports compiles. | `tests/exports.test.ts` |
| Every TypeScript block in the package README runs against an export of the package, from committed fixtures, with HTTP disabled, and fails on any thrown error. | `scripts/tests/integration/analyst-sdk-readme-commands.test.ts` |
| `simulateDrift` with no new option, and with `lagCount`, `execution`, `calendarDay` and `missingTarget` given at their defaults, equals the 0.9.0 result on every fixture of its suite (D98). | `tests/backtest-drift.test.ts` |
| Under `execution` `per-asset` with lag 0, every market continuous, `calendarDay` `axis-day` and `missingTarget` `skip`, `simulateDrift` equals whole-book execution exactly as doubles (D98). | `tests/backtest-drift.test.ts` |
| Per-asset trading on hand fixtures: each asset follows a target at its own session lag, a calendar rebalance falls on each asset's own first open day, a target change trades every asset back to its target, a purchase larger than the cash on hand fills pro rata and stays open until a sale funds it, and `missingTarget` `hold` keeps a day with no target; a bad pairing or value throws `RangeError` naming the option (D98). | `tests/backtest-drift.test.ts` |
| `dailyCashRate` is on the package entry and is the rate both simulators compound (D98). | `tests/backtest.test.ts`, `tests/exports.test.ts` |
| `latestStoredSeries` reads any storage key's newest stored version per market date (ids compared as BigInt), cut at `notAfter`, and refuses a key with no rows, a `market_instant` row, a non-finite value and, under `positive`, a value at or below 0; `latestValues` still refuses a key no input id maps to (D98). | `tests/archive-reader.test.ts` |
| `periodStats` `sampling` keeps the 0.9.0 month-end curve by default and samples a weekday on request; `sampleEquityCurve` is the same sampling; `evaluateEquityCurve` and `monthsBefore` give the since-inception and trailing windows; `labelStrategyCurves` builds every market's label strategies, benchmark and one cash curve (D98). | `tests/equity-curves.test.ts` |
| The six weighting rules: `weightingRuleSchedule` equals `markowitzSchedule` with each rule's solver, each rule meets its rule, `assetClassReturns` and `labelScaledTargets` hold, and `OPTIMIZERS_PRESET` is frozen at every depth and accepted by `simulateDrift` (D98). | `tests/weighting-rules.test.ts` |
| `equityCurveViolations`, `crossCurveViolations` and `weightingRuleViolations` pass clean outputs and name each planted fault (D98). | `tests/curve-checks.test.ts` |
| `computePortfolioWeighting` under `OPTIMIZERS_PRESET`, from the committed fixture alone, stays within the reference tolerance of Lex's published optimizers file and passes the three output checks; a tampered reference fails (D98). | `tests/optimizers-page.test.ts` |
| `REGIME_PORTFOLIO_BACKTESTS` has a row per version, null for `v3` and `v4`, and `OPTIMIZERS_PRESET` itself for `v5` (D99). | `tests/regime-versions.test.ts` |
| `portfolioBacktestsArtifact` and `shapeOptimizers` map `stables_only`, `sp500_hodl` and `eth_hodl` to `cash`, `sp500` and `eth`, keep Lex's engine order, take stats from the since-inception window and the regime bands from the naive curve's dates; the `v5` mapping reads `research:BTC-USD` as `BTC` and `yahoo:GLD` as `GLD`, and the main-line mapping reads neither (D99). | `tests/optimizers-report.test.ts` |
| `REGIME_PORTFOLIO_BACKTESTS`, `portfolioBacktestsArtifact` and `shapeOptimizers` are on the package entry (D99). | `tests/exports.test.ts` |

## 9. Open decisions

None beyond those in the analytics requirements.

## 10. References

- [`../definitions.md`](../definitions.md)
- [`analytics-requirements.md`](analytics-requirements.md)
- `packages/analyst-sdk/README.md`
- Decisions D57 (the package as a shared seam), D58 (data terms), D72 (archive format 1), D73 (the public analytics API serves the record), D74 (one source id), D79 (supported and supplementary series, two directories), D95 (engine rules and backtest choices as options with 0.8.0 defaults), D96 (methodology `v5`, computed and published beside the main line)
