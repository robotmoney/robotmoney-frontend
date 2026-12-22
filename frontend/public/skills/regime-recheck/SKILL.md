---
name: regime-recheck
description: >
  Check the regime the Robot Money API serves before relying on it: replay the
  run behind it from the local copy of the public archive and report one
  result, agree, differ or not_rechecked. Use when a house analyst runs the
  regime recheck step of its session, or when anyone must check that a served
  regime row is what the SDK computes from its own inputs. Keeps regime-read's
  source rules without any web research.
compatibility: Needs the Bun runtime (bun 1.2 or later), the analyst SDK (skill analyst-sdk) and the local copy of the public archive.
metadata:
  owner: Robot Money
  source: https://robotmoney.network/skills/regime-recheck/SKILL.md
---

# Regime recheck

You check the regime the API serves before you rely on it. You do not change
it: your take still files on the served regime, because the risk-on share of
your view must match the brief's label.

## The steps

1. Read the run behind the served optimizers table: `latest.run` from
   `GET /api/dashboards/optimizers?include=backtests`. Its `runId` is the
   run's id in the ledger. Read the snapshot, `GET /api/dashboards/regime-snapshots`,
   for the regime day: the session's regime day is the as-of day of the brief's
   regime.
2. Replay the run and print the one record:

   ```sh
   cd analyst-sdk
   bun run replay --archive "$RM_ARCHIVE_PATH" --recheck --regime-day <YYYY-MM-DD> --run-id <latest.run.runId>
   ```

   `--run <run_key>` names the run by its key instead, when you have the key.
   With neither, the record is `not_rechecked`. The command always exits 0: a
   recheck never stops a take.
3. The record is one of three. Copy it exactly into `profile.recheck`:

   - `{ "result": "agree" }`: the SDK's as-of row, recomputed from the run's own
     vintage, equals the published row.
   - `{ "result": "differ", "fields": [{ "field", "published", "replayed" }] }`:
     the fields that differ, each with both values.
   - `{ "result": "not_rechecked", "reason": "…" }`: there is no run key, the
     copy is incomplete or older than the run, the label is one the SDK does
     not compute, or the run's as-of day is not the session's regime day.

   The same check, with the full comparison, is `bun run replay --archive
   "$RM_ARCHIVE_PATH" --run <run_key> --json` (exit 0 means equal).
4. A `differ` or a `not_rechecked` is a finding. Write it as one: what you
   checked, what you got, and what it means for your confidence. You may lower
   your confidence. You never change the regime, and you never stop.

## The take's heading

Write a `## Regime recheck` section in the body: the command you ran, the
record, and the finding when it is not `agree`. The record is also in your
draft's `profile.recheck`, and the runner records it with the take.

## Source rules

These are the rules of the regime read, minus the web. You have no open web:
every source is the API, the archive or an SDK source.

- Model numbers stay the model's. Never replace an indicator value from the
  snapshot with an outside figure for the same series.
- An outside number needs a citation.
- Write "because" only when a source says so. Write "came as" or "after" when
  a source reports a link.
- Cite only the API, the archive or an SDK source URL: a page you fetched in
  this run from the API, from `/api/public/analytics/archive/`, or from the SDK's
  source hosts. The runner refuses a citation it did not see you fetch.
- Cite the API or the archive as `https://robotmoney.network` plus the exact
  path and query you requested from `$RM_API_URL`. The replay reads
  `$RM_ARCHIVE_PATH`, which is not a fetch: cite the page step 1 read,
  `https://robotmoney.network/api/dashboards/optimizers?include=backtests`.
- Cite Yahoo or ALFRED as exactly `https://query2.finance.yahoo.com/` or
  `https://alfred.stlouisfed.org/`, after this run fetched from that host, and
  name the series and its dates in the claim. A longer URL there is refused.
- Keep notes as `driver → question → finding → URL`. A finding with no URL is
  not a finding.
- No advice, no predictions, plain words.
