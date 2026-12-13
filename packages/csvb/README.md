# @robotmoney/csvb

csvb makes and reads the format 1 backups of the Robot Money regime and analytics tables (decisions D72 and D80).
The tool lives here, in robotmoney-frontend. The data lives in a checkout of the private robotmoney/csv-backups
repo, which holds backups and nothing else. Every command takes that checkout with `--repo`. csvb refuses to write
backups inside a robotmoney-frontend checkout.

Format 1 is defined once, in `packages/analyst-sdk/src/archive/format1.ts`: the record, file names, COPY CSV text,
part splitting, the table catalog and the backup cut rule. csvb, the public archive routes and the SDK's reader all
use it. The SDK never imports csvb; csvb imports the SDK (a path dependency on `../analyst-sdk`).

## The one rule

**Files in a backup repo are write-once. A backup only ever adds files.** Nothing is overwritten. Anything the
database rewrites in place is stored as a *revision* (a new file), and the tool finds the version you ask for.

## Layout of a backup repo

```
csv/<backup id>/                  one directory per backup; self-contained, written once, never touched again
    backup.json                   the record: what this backup added, watermarks, database totals, anomalies
    data/                         rows this backup added to the append-only tables
        <table>.<start>_<end>.csv.gz        <start> and <end> are the earliest and latest row time in the file (UTC)
        <table>.late.<start>_<end>.csv.gz   rows that committed late (see Anomalies)
    revisions/                    rows of the revised tables that are new or changed since the previous backup
        <table>.csv.gz
reports/                          generated audit reports; gitignored in robotmoney/csv-backups, never committed
```

**File names.** A data file is named `<table>.<start>_<end>.csv.gz`, where `<start>` and `<end>` are the earliest and
latest time of its rows, in UTC to the second (`YYYY-MM-DDTHHMMSSZ`). Which time counts is per table (`created_at`,
`recorded_at`, `knowledge_time`, `observed_at`; for `analytics_vintage_members`, which carries none, the time of its
vintage) and is recorded in `backup.json`. If two files of one table in one backup cover the same period, the second
gets `-2` before `.csv.gz`. The id range of each file is in `backup.json`, not in the name.

## Backup ids: the day cut and the legacy junction

A **backup id** is a UTC day boundary, `YYYY-MM-DDT000000Z`. csvb and the public archive routes cut by the same rule.
A boundary is cut once it is an hour in the past. Per append-only table, its watermark is the largest id below the
first row stamped at or after the boundary. Vintage members follow their vintage, so one vintage's members are never
split between backups. A run that finds several sealed boundaries since the repo's newest backup writes one backup
per boundary, all from one snapshot. A revised table's state is recorded in the newest of them, because its past
states are not in the database.

Before the day cut, csvb named a backup by its replica snapshot time. Those backups stay in robotmoney/csv-backups byte
for byte, and `csvb verify` keeps verifying them. Their ids are a closed list in
`packages/analyst-sdk/src/archive/format1-legacy.ts`. The newest, `2026-10-28T180400Z`, is the **junction**. The API
serves it too, with the same watermarks, between its day cuts. Both writers cut the next day from it, so a clone of
the repo plus an API increment join there. csvb continues only from the junction or from a day-cut backup.

## Two kinds of table

**Append-only** tables only ever gain rows. Each backup adds only rows whose `id` is above the highest id already held.

| table | what it is |
|---|---|
| `analytics_output_snapshots` | **what was actually published**: each run's frozen output (JSON text in `payload_json`, with `payload_sha256`, the SHA-256 of the stored bytes) |
| `analytics_report_snapshots` | one frozen report per run |
| `source_value_versions` | every value the pipeline ever observed, with its revision lineage |
| `analytics_ledger_runs`, `analytics_ledger_run_events`, `analytics_ledger_methodology_versions` | the run ledger |
| `analytics_data_vintages`, `analytics_vintage_members` | frozen input sets for each run |
| `analytics_overwrite_events` | every in-place change the database made to a stored row, with the row before and after |
| `analytics_parity_observations` | legacy-versus-ledger comparisons |

**Revised** tables are rewritten in place by the database. Each backup adds one revision file holding only the rows
that are new or changed since the previous backup, plus a `delete` marker for rows that vanished. The state at any
backup is the replay of the revision files up to it.

| table | key |
|---|---|
| `regime_snapshots` | `date` |
| `raw_indicator_history` | `indicator, date` |
| `asset_prices` | `price_date, symbol, time_basis` |
| `analytics_read_mode` | `id` |

`regime_snapshots` is a *current view*, not a snapshot: every run recomputes the whole history and overwrites the
rows. **What was published on a given day is in `analytics_output_snapshots`**, frozen per run.

## Reading the backups

```
cd packages/csvb && bun install
bun run csvb list    --repo ~/csv-backups                                          # every backup, and what each added
bun run csvb resolve --repo ~/csv-backups --table regime_snapshots --as-of 2026-10-05   # the table as of a backup
bun run csvb history --repo ~/csv-backups --table regime_snapshots --where date=2026-09-26
bun run csvb diff    --repo ~/csv-backups --table raw_indicator_history --from 2026-10-05T1454Z --to latest
bun run csvb verify  --repo ~/csv-backups                                          # prove the repo is intact, from the files alone
```

`--as-of` takes `latest`, a backup id, a date (the newest backup that day or before), or a date and time.

## Auditing

```
bun run csvb audit runs      --repo ~/csv-backups   # run-ledger health: failure streaks, days with no successful run
bun run csvb audit drift     --repo ~/csv-backups   # how published figures moved after they were published
bun run csvb audit revisions --repo ~/csv-backups   # what the database revised in place, and how much
bun run csvb audit replay    --repo ~/csv-backups [--sdk DIR] [--reference-js DIR] [--run ID]
bun run csvb audit all       --repo ~/csv-backups
```

They read the backups, never the database, and write a report to `--out`, by default `<repo>/reports/<backup id>/`.
The replay rebuilds a run's exact inputs from its frozen vintage and runs the analyst SDK; `--sdk` defaults to
`../analyst-sdk`, the package beside this one.

The replay is the SDK's own replay module (`src/replay`, issue 1765): the backups are opened with that SDK's archive
reader, the run replays under its methodology label over the panels that version's published runs average, and every
published day (its payload checked against `payload_sha256`) is compared with the row the SDK computes for that day.
Without `--run` it takes the newest succeeded run with a vintage on the main line: the line of the run's methodology
label, so a beside run (v5) is never taken, and every run of a copy with no methodology table. The choice reads the
ledger tables only; the artifacts, which hold every payload, are read for the one run replayed. An `--sdk` commit older than that module has no `src/replay/index.ts` and is refused:
`this SDK predates its replay module (issue 1765); audit replay needs an SDK commit that has src/replay`. To audit
with such a commit, use a csvb of the same age.

## Making a backup

```
cd packages/csvb && bun install
bun run csvb backup --repo ~/csv-backups     # reads ~/.env, connects as rm_readonly to the read replica
bun run csvb verify --repo ~/csv-backups
cd ~/csv-backups && git add -A && git commit -m "backup <id>" && git push
```

The connection comes from `~/.env`: the `host`, `port`, `database` and `sslmode` tokens and the `rm_readonly`
password line. A file that also holds an `rm_owner` or `doadmin` line is refused. The password is never printed.
`RM_REPLICA_URL` overrides the file.

The backup refuses a server that is not a replica. It reads in one READ ONLY, REPEATABLE READ transaction, pages by id
with a statement timeout, retries a failed page smaller without poisoning the snapshot, pauses between pages, stops
after a time budget and rolls back cleanly on SIGINT or SIGTERM. Options: `--part-mb` (default 64, at most 90, since
GitHub rejects files over 100 MB), `--pause-ms`, `--max-seconds`, `--statement-timeout-s`, `--max-rss-mb`,
`--only table,table`, `--env-file`. The staged files are verified before they join the repo; `csvb finish` completes
a run interrupted after staging.

### From the public archive API (`--source api`)

Anyone can fill a backup repo from the public archive routes, with no credentials (issue 1436):

```
bun run csvb backup --source api --repo ~/robotmoney-archives/api-copy [--api https://robotmoney.network] [--from YYYY-MM-DDT000000Z] [--max-requests 500]
bun run csvb verify --repo ~/robotmoney-archives/api-copy
```

`--source` is `db` (the default, the replica backup above) or `api`. The API source reads only
`GET /api/public/analytics/archive/<path>`. There is no listing (issue 1689): it derives the candidate backup ids from
the date with format 1's `planCuts`, from `--from <YYYY-MM-DDT000000Z>` (default `FIRST_DAY_ID`, the first day the
public archive serves) into an empty repo, else after the repo's newest backup, through the newest sealed UTC day, with
the legacy junction between the day cuts it falls between. It prints the candidate count before the first request, then
fetches each candidate oldest first: the record, then every file the record lists. A local backup id that is neither a
day cut nor a legacy backup stops the run before any request. A 404 for the newest candidate ends the run cleanly (the
server has not sealed it yet), a 404 for the junction skips it (no rows follow it), and a 404 for any other candidate
fails the run (a gap in the server's chain). Each record must chain from the local copy (each table's
`watermark_before` equals the previous `watermark_after`), or the run fails before any of its files is fetched.
`--from` is refused with `--source db`.
Like the database source, it refuses a `--repo` inside a robotmoney-frontend checkout. It writes files only and never
runs git. The replica options (`--env-file`, `--statement-timeout-s`, `--part-mb`, `--only`, `--pause-ms`,
`--max-seconds`, `--max-rss-mb`) are refused with `--source api`, and `--api` and `--max-requests` with `--source db`
(exit 2).

- **Verification.** Each file's gzip size must equal `bytes_gz` when the record carries it (the API's records do not:
  gzip bytes depend on the encoder). Its inflated size must equal `bytes_raw`, its inflated SHA-256 `sha256_raw`, and
  its row count `rows`. A file that fails is fetched again, within the retry limit.
- **Atomic backups.** A backup is assembled in `<repo>/.api-fill` and renamed to `csv/<backup id>` only after every
  file verifies, so no partial backup is ever under `csv/`. The record is kept byte for byte as served
  (`source: "api"`, `consistency: "paged"`). SIGINT or SIGTERM removes the temporary directory and exits 1. A later
  run resumes at the first missing backup.
- **Pacing.** One request at a time, starts at least 1 second apart, and within the public budgets of
  `@robotmoney/contract` in any minute: `PUBLIC_ANALYTICS_TOKENS_PER_MINUTE` (an archive body costs
  `PUBLIC_ANALYTICS_HEAVY_COST`, a record `PUBLIC_ANALYTICS_LIST_COST`) and
  `PUBLIC_ANALYTICS_BYTES_PER_MINUTE`. A request that would pass a budget waits. Every request carries the User-Agent
  `csvb/<package version>`.
- **Retries.** A 429 or 503 waits its `Retry-After`. A network error or another 5xx waits a full-jitter backoff of 1 to
  60 seconds. Any other 4xx fails the run at once. A request is retried at most 5 times; the sixth failure fails the run.
- **Request cap.** `--max-requests` (default 500) counts every request, retries included. The run stops before the
  request that would pass it, keeps every complete backup, prints how many backups remain and exits 3. Run it again
  to continue.

Exit codes: 0 the repo holds every sealed backup the server serves, 1 a failure (earlier complete backups stay), 2 a refused option,
3 the request cap stopped the run. The API source needs the `contract` folder beside `packages/` (it reads the
budgets there), so a sparse clone adds `packages/csvb contract`. The scheduled backup image holds no `contract` and runs
only the database source.

## Scheduled backups

The `csvb-backup` container (`docker-compose.yml`, `Dockerfile` here, issue 1608, D82) runs `csvb serve` so no one
has to make the backups by hand. The manual three-step recipe above stays.

Each hourly wake fast-forwards its clone of robotmoney/csv-backups, finds every sealed UTC day boundary newer than the
clone's newest backup, runs `csvb backup` against the read replica, verifies, commits `csv/**` only and pushes without
force. A failed wake adds nothing, rolls the clone back and leaves the remote ref unchanged. Nothing in the clone is
ever run, and the image holds only `packages/csvb` and `packages/analyst-sdk`.

```
bun run csvb serve --repo DIR --remote URL --once          # one wake (tests, a manual catch-up)
bun run csvb serve --repo DIR --remote URL                 # the loop; GET :8091/health
bun run csvb stale --repo DIR --max-days 3                 # exit 1 naming the newest id and its age when older
```

The container holds one read-only mount, its credential directory: `replica.env` (host, port, database, sslmode and the
`rm_readonly` line, made by `bun smoke` from `~/.env`, with `host` taken from `replica_host`) and `push-key` (a GitHub
deploy key with write access to robotmoney/csv-backups only, placed by the operator). The serve reader refuses a file
that also holds an `rm_owner`, `rm_app` or `doadmin` line. An instance without the two files runs idle.

The container is optional and non-gating: no boot, rollout or readiness check waits on it, and a failed wake (backup,
verify or push) is caught, leaves the clone clean and is retried after a bounded wait of at least 60 seconds. Wakes use
one replica connection, a statement timeout, a 250 ms pause between pages (`--pause-ms`), a time budget
(`--max-seconds`, 1800) and a lock, so they never overlap.

Health is 200 while the newest backup is within `CSVB_STALE_DAYS` (default 3) and 503 after. `bun smoke:status` prints
the container's health and the reason. Settings: `CSVB_REMOTE`, `CSVB_INTERVAL_S` (3600), `CSVB_MAX_RSS_MB` (3000, with
`mem_limit: 4g`), `CSVB_HEALTH_PORT` (8091).

## Anomalies

A backup never stops because the database looks different from what the repo expects. It records the difference,
carries on, and exits with status 3.

- **Deleted rows:** rows the repo holds that the database no longer has. The repo keeps its copy.
- **Late rows:** rows with ids at or below the watermark that were not in the repo. They are captured in a `late.` file.

The tool stops, and adds nothing, when the server is not a replica, a column layout changed, a payload does not match
its hash, or the new files fail verification.

## Tests

`bun test` needs Docker: `tests/pg.ts` starts one named Postgres container per suite and removes exactly that
container. `.github/workflows/csvb.yml` runs the suite. `tests/fixtures/legacy/` is a synthetic chain of snapshot-time
backups (never production data), written once by csvb before the day cut (robotmoney/csv-backups `d60f710`) from the
rows of the SDK's synthetic `repo-plus-increment` archive fixture; `packages/analyst-sdk/tests/fixtures/archive/legacy-snapshot/`
is a copy of it. The byte parity between csvb and the archive routes is `backend/tests/csvb-api-archive-parity.test.ts`.
`tests/api-fill.test.ts` runs the API source against a fake archive replaying the SDK's recording of the real routes,
and `backend/tests/csvb-api-parity.test.ts` checks an API fill over HTTP against a replica backup of one database.
