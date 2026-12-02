# Engineering plan: CI reduction

This plan builds [the CI reduction plan](./ci-reduction.md). That plan says what changes and why.
This one says how: the files, the tests, the proof that each change works, and how to undo it.

The work ships as one issue and one PR. Each section below is one part of that PR. Each part lands
as its own commit, in the order below, so a part can be reverted alone.

## Rules for every part

- Every new guard is a pure function with a unit test and a red control. The red control plants a
  violation and expects it named.
- A workflow change keeps its `CI_CLASS` and its draft and ready-for-review gating. Run the CI
  taxonomy audit on it before review.
- A workflow change keeps the nightly mirror equal to the merge set (D26). The test
  `nightly-mirrors-merge-set.test.ts` must stay green.
- No CI cache of any kind (D65). The only exception is same-tree reuse, added in part 8.
- The required check names stay: `unit`, `backend`, `analyst-sdk` (the `default` ruleset), and the
  names `P.ci` reads in `scripts/release/preflight.ts` (`REQUIRED_CI`).
- Acceptance is read from real runs with the report script from part 0, never from a single run.

## Facts the plan depends on

These were read from the code on `main` (fffb26d8b).

| Fact | Where | Why it matters |
|---|---|---|
| No workflow has a `concurrency` block | `.github/workflows/*.yml` | part 1 adds the first ones |
| `P.ci` matches a required name exactly, or as a prefix with `-` | `ciProblems`, `scripts/release/preflight.ts` | A shard named `integration-shard-1` counts as `integration` |
| `P.ci` fails on any check run that is not completed, or is `cancelled` or `failure` | same function | A cancelled run on the rc commit blocks the release |
| `P.ci` accepts `skipped` | `CI_OK`, same file | Reuse must conclude `success`, never `skipped` |
| `unit.yml` pins suite counts for the two slow files | the "Analytics engine guards ran (issue 1765)" step | part 4 moves these pins |
| `e2e-web` runs every Playwright spec | `browser()` in `scripts/smoke-ci-checks.ts` | part 2 narrows it |
| `tag.ts rc` checks the stage journal and the tree, never CI | `scripts/release/tag.ts` | part 10 adds the CI check |
| `e2e-onboarding` fires on `labeled`, and ignores labels other than `real-eval` | `.github/workflows/e2e-onboarding.yml` | part 1 must not let a label cancel a run |
| Four unit tests name `e2e-lifecycle` | `ci-gate-path-filters`, `ci-workflows-structure`, `e2e-split-structure`, `evals-guard` | part 3 updates them |

## Dependencies

```text
part 0 measure
 ├─ part 1 cancel superseded PR runs
 ├─ part 2 e2e-web live specs only
 ├─ part 3 remove e2e-lifecycle
 ├─ part 4 unit under 5 minutes
 ├─ part 5 narrow backend filters
 └─ part 6 sharding base + integration
     └─ part 7 shard backend, analyst-sdk, web-client
         ├─ part 8 same-tree reuse
         └─ part 9 integration subject groups
part 1 ── part 10 cancel qa runs, tag.ts reads CI
part 8 ── part 11 SDK twins read CI (needs the owner's decision on SV.8)
```

Parts 1 to 5 are independent. Their commits may land in any order.

## Part 0: a report script for CI minutes

The baseline in the main plan came from 1000 runs read by hand. Each later part needs the same
numbers.

**Changes**

- New `scripts/ci/minutes-report.ts`. It reads `gh run list` and the jobs of each run for a date
  range. It prints:
  - minutes by trigger (pull request, `main`, `releases-*`, `qa/**`, schedule, dispatch);
  - minutes by job;
  - minutes spent on a tree that already had a green run of the same workflow;
  - minutes of runs superseded by a newer push on the same branch;
  - the wall time from push to the last required check, per PR.
- The pure parts (grouping, tree matching, supersede detection) live in
  `scripts/ci/minutes-report-lib.ts`.

**Tests**

- `scripts/tests/unit/ci-minutes-report.test.ts` runs the pure parts on fixed run lists. One case
  has a duplicate tree. Another has a superseded run.

**Acceptance**

- The script reproduces the baseline within 5%: 5864 minutes from 2026-11-29 to 2026-12-02, with
  about 1570 on repeated trees.

**Rollback**

- Delete the script. Nothing reads it.

## Part 1: cancel superseded pull request runs

Main plan: step 1.1.

**Changes**

Add this block to every workflow that has a `pull_request` trigger:

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.run_id }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

- A push, a schedule and a dispatch get their own group, keyed by run id. GitHub cancels a waiting
  run when a newer run joins its group, even without `cancel-in-progress`. A shared key on `main`
  would drop real runs.
- `e2e-onboarding` adds the label name to its pull request key on a `labeled` event. An unrelated
  label then never cancels a running evaluation.

**Tests**

- New `scripts/tests/unit/ci-concurrency.test.ts`:
  - every workflow with a `pull_request` trigger has the block;
  - the non-PR key contains `github.run_id`;
  - `cancel-in-progress` is true only for `pull_request`;
  - red controls: a workflow without the block, and one with a shared push key.

**Acceptance**

- On a test PR, push twice within a minute. The first run shows `cancelled` and the second runs.
- Superseded PR minutes in the part 0 report fall by at least 80% over one week.

**Rollback**

- Remove the blocks. No gate reads PR runs.

## Part 2: `e2e-web` runs only the live specs

Main plan: step 1.2.

**Changes**

- `browser()` in `scripts/smoke-ci-checks.ts` runs `bun run test:browser` with the `NOT_STATIC`
  files from `scripts/web-client/static-specs.ts`. Today they are `admin-live`, `analytics-views`,
  `hero-width`, `spa` and `swarm-receipts`.
- Keep one live route sweep in `e2e-web`. It is the only test of the security headers (CSP) served
  by the real nginx in front of a live api. Check whether `spa` already covers it. If not, add the
  sweep to the live list.
- Add `contract/**` to the `web-client` path filter in `.github/workflows/web-client.yml`.

**Tests**

- Extend `web-client-static-specs.test.ts`: every spec file runs in `web-client` or in `e2e-web`,
  and none runs in both. The red control is a planted spec in neither list.
- Extend `smoke-ci-check-select.test.ts`: the browser check passes exactly the live list.
- Add a suite-count pin for the live specs to `e2e-web.yml`, so an empty selection goes red.

**Acceptance**

- `e2e-web` job time falls from 18 to 22 minutes to under 12.
- The web release gate (W03) dispatches the same workflow and job name.

**Rollback**

- Restore the full `test:browser` call. The filter change can stay.

## Part 3: remove the `e2e-lifecycle` workflow

Main plan: step 1.3.

**Changes**

- Delete `.github/workflows/e2e-lifecycle.yml`.
- Update the four unit tests that name it.
- Update the e2e split text in `docs/decisions.md`. Update the headers of `e2e-swarm.yml`,
  `e2e-web.yml` and `e2e-onboarding.yml`, which call it "domain 1 of 4".

**Tests**

- A new case in `ci-gate-path-filters.test.ts`: every path in the deleted lifecycle filter is
  selected by the `integration` filter. Write this case first, against the old file. It must pass
  before the delete.
- `scripts/tests/integration/smoke-e2e.test.ts` keeps its check that each named smoke check was
  reached.

**Acceptance**

- `P.ci` on a release commit still finds an `e2e-*` run (`e2e-swarm`, `e2e-web`).
- No `e2e-lifecycle` run appears in a week of the part 0 report.

**Rollback**

- Restore the file from git. The tests revert with it.

## Part 4: the unit tier finishes in under 5 minutes

Main plan: step 1.5.

**Changes**

- Move `scripts/tests/unit/sdk-checks.test.ts` and
  `scripts/tests/unit/analyst-sdk-readme-commands.test.ts` to `scripts/tests/integration/`. Their
  imports may need new relative paths.
- Move their two suite-count pins (32 and 22 tests) from the "Analytics engine guards ran" step in
  `unit.yml` to `integration.yml`.
- Add a budget step to `unit.yml` after the test step. It runs a new
  `scripts/checks/assert-junit-budget.ts` on the JUnit report. It fails when the total runs over
  180 seconds, or one file runs over 20 seconds. It names the slow files.
- Check that `unit-workflow-tier-boundary.test.ts` still holds.

**Tests**

- `scripts/tests/unit/assert-junit-budget.test.ts`: a report under budget passes. Red controls: a
  slow file, and a slow total.

**Acceptance**

- `unit` job time under 5 minutes on three runs in a row.
- `integration` still reports the moved suites with their pinned counts.

**Rollback**

- Move the files back and remove the budget step.

## Part 5: backend test changes stop booting e2e stacks

Main plan: step 1.4.

**Changes**

- In `e2e-swarm.yml`, `e2e-web.yml` and `integration.yml`, replace `backend/**` with the list of
  backend folders the stack runs. Leave out `backend/tests/**`.
- `dorny/paths-filter` cannot subtract paths, so the list is positive.

**Tests**

- Extend `ci-gate-path-filters.test.ts`: every folder under `backend/` other than `tests` appears in
  each of the three filters. The red control is a planted new folder in none.

**Acceptance**

- A PR that changes only `backend/tests/` runs `backend` and skips the three stack workflows.

**Rollback**

- Restore `backend/**` in the three filters.

## Part 6: the sharding base, and `integration` in 5 shards

Main plan: step 2.

**Changes**

- `scripts/checks/assert-junit-suites.ts` accepts several report files, or a folder of them.
- Commit `scripts/tests/integration/.timings.json` from `bun test --timings`. A committed file is
  not a cache (D65).
- `integration.yml` gets three kinds of jobs:
  - `integration-setup`: the one-off steps (image build, typecheck, red control);
  - `integration-shard`: a matrix of 5, each running `bun test --shard=i/5`, uploading its JUnit
    report and its log;
  - `integration`: the fan-in. It has `if: always()`. It fails unless every shard passed, or the
    whole workflow was skipped by its filter. It downloads every report and runs the suite-count
    pins and the console-line checks.
- The fan-in keeps the name `integration`. `P.ci` reads it by name.
- Change the pin in `ci-workflows-structure.test.ts` that allows one non-`changes` job.

**Tests**

- `assert-junit-suites.test.ts` gains cases for several reports. A suite split across two reports
  counts once.
- A new `scripts/tests/unit/ci-shard-fan-in.test.ts`:
  - every sharded workflow has a fan-in job with the old name and `if: always()`;
  - the fan-in `needs` every shard;
  - every suite-count pin sits in the fan-in, not in a shard;
  - red control: a fan-in without `if: always()`.

**Concurrent job limit**

- Five shards and the other workflows may hit the plan's concurrent job limit. Read the limit in
  the organization settings before merging. A queued shard adds wall time, so the part 0 report
  must show the real wall time, not the job time.

**Acceptance**

- `integration` wall time under 15 minutes.
- The suite counts in the fan-in equal the counts before the split.
- A planted failing test in one shard turns the fan-in red.

**Rollback**

- Restore the single job. The multi-report change to `assert-junit-suites.ts` can stay.

## Part 7: shard `backend`, `analyst-sdk` and the `web-client` view specs

Main plan: step 2.

**Changes**

- Apply the part 6 pattern: `backend` in 4 shards, `analyst-sdk` in 4, the `web-client` view specs in
  4 with Playwright's `--shard`.
- `backend.yml` has nine `assert-junit-suites.ts` steps. All of them move to the fan-in.
- The fan-in names stay `backend`, `analyst-sdk` and `web-client`. The ruleset requires the first
  two by name.
- `web-client`'s fan-in keeps the job name the web release gate (W03) reads, through `GATE_RUNS` in
  `scripts/release/web-release-lib.ts`.

**Tests**

- `ci-shard-fan-in.test.ts` covers the three new workflows.

**Acceptance**

- `backend` under 10 minutes, `analyst-sdk` under 8, `web-client` under 6.
- A PR shows exactly one check named `backend` and one named `analyst-sdk`. The ruleset accepts it.

**Rollback**

- Per workflow: restore the single job.

## Part 8: same-tree reuse

Main plan: step 3. Owner rule, 2026-12-02: a green result counts again only for an identical tree.

**Changes**

- New composite action `.github/actions/tree-proof/action.yml`, with two modes:
  - `check`: reads `git rev-parse HEAD^{tree}`. It searches the repository's artifacts for
    `tree-proof-<workflow>-<job>-<tree>`. It sets `hit=true` only when:
    - the artifact's run concluded `success`;
    - that run's head repository is this repository, not a fork;
    - for a shard, every shard of the job has a proof.
  - `record`: uploads the proof artifact. It runs as the last step, only on success.
- New `scripts/ci/tree-proof.ts` holds the pure decision. The action calls it.
- Each reusing job adds `tree-proof check` as its second step. Every later step carries
  `if: steps.proof.outputs.hit != 'true'`. On a hit the job prints the source run's link and
  concludes `success`.
- These never reuse: the nightly (`schedule`), every `workflow_dispatch`, `contract` and
  `docs-lint`.
- The jobs need `actions: read` to list artifacts.
- Set the proof artifacts' retention to the repository maximum. An expired proof means a full run,
  which is safe.

**Texts to amend in the same part**

- The no-cache rule (D65) in `docs/decisions.md`, and `ci-no-cache.test.ts`: one exception, a green
  result for the identical tree.
- The web gate decision (D45 amendment): "A push, the nightly and a dispatch are never filtered".
- The release rules, section 2 (SP.7): a `qa/**` job may pass by a proof for its own tree.

**Tests**

- `scripts/tests/unit/tree-proof.test.ts` on the pure decision. Red controls:
  - a proof for a different tree;
  - a proof from a fork run;
  - a proof from a failed run;
  - a missing shard proof;
  - a schedule or dispatch event.
- New `scripts/tests/unit/ci-tree-proof-wiring.test.ts`:
  - every step after the check step carries the `if:`;
  - `contract`, `docs-lint` and every schedule or dispatch path never reuse;
  - no reusing job can conclude `skipped` on a hit.

**Acceptance**

- A no-op merge to `main` shows every reusing job green within 2 minutes, each with a link to its
  source run.
- A one-line docs change runs every job in full.
- The QA squash onto `releases-*` reuses the QA tip's results. `P.ci` passes on the rc commit.
- The repeated-tree minutes in the part 0 report fall from about 27% to under 3%.

**Rollback**

- Make `check` always return `hit=false`. Every job then runs in full. Delete the action later.

## Part 9: split `integration` by subject

Main plan: step 2, "Split the integration suite by subject".

**Changes**

- Three groups, each a shard set with its own path list: smoke boot, website server, and the
  rest.
- The group lists live in one file, `scripts/tests/integration/groups.ts`. The workflow filter
  reads them.
- Split `smoke-instance-isolation.test.ts` and `asof-labels.test.ts` into smaller files.

**Tests**

- Every file under `scripts/tests/integration/` belongs to exactly one group. The red control is a
  planted file in none.

**Acceptance**

- A one-file change under `scripts/release/` runs the rest group only, in under 10 minutes.

**Rollback**

- One group holding every file.

## Part 10: cancel superseded `qa/**` runs, and `tag.ts rc` reads CI

Main plan: step 5, items 1 and 5.

**Changes**

- The concurrency key from part 1 gains a third case. A `qa/**` push uses the branch name as its key,
  with `cancel-in-progress`. `main` and `releases-*` keep the run id key.
- `tag.ts rc` reads the check runs of the commit it tags, with the same `gh api` call as
  `checkRuns` in `preflight.ts`. Move that call and `ciProblems` to a shared
  `scripts/release/ci-status.ts`.
- When the rc commit has no runs yet, `tag.ts` reads the stage commit of the same tree, as `P.ci`
  does (issue 1568).
- It refuses while any run is pending, and names the runs.
- `P.ci` stays as the backstop.

**Tests**

- `ci-concurrency.test.ts` gains the `qa/**` case. The red control is a shared key on `releases-*`.
- `release-run.test.ts`, which tests `tag.ts` today, gains:
  - a refusal on a red run;
  - a refusal on a pending run;
  - a pass on the stage commit's green runs for the same tree.

**Acceptance**

- Two quick pushes to a test `qa/` branch leave one cancelled run and one complete run.
- `tag.ts rc` refuses a commit with a red `integration`.

**Rollback**

- Remove the `qa/**` case. Remove the CI check from `tag.ts`.

## Part 11: the SDK test twins read CI

Main plan: step 5, item 4. The owner decides first how standing check SV.8 is met.

**Changes**

- `Q37-sdk-tests` and `C25-sdk-tests` in `scripts/release/runbooks/templates/kitchen-sink.yaml`
  read the `analyst-sdk` check run for the release tree through `ci-status.ts`. They stop running
  `bun test` in a sparse clone.
- `scripts/release/sdk-check.ts --check package-tests` gains a `--from-ci` mode.

**Tests**

- The runbook template tests pin the new command.
- A red control: a red or missing `analyst-sdk` run fails the step.

**Acceptance**

- Stage and cutover each save up to 30 minutes.

**Rollback**

- Restore the old command in the template.

## Delivery

One issue and one PR hold every part. The PR body is only `Closes #N`. Part 11 waits for the
owner's decision on SV.8. If that decision is not made when parts 0 to 10 are done, part 11 leaves
the PR and becomes its own feature request.

## Not in this plan

- The merge queue. It has its own [design](./merge-queue-rules.md), and starts after this PR merges.
- Step 4 of the main plan (smaller items). Each needs a decision text change first.
