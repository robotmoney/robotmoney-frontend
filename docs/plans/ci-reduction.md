# Plan: less CI on the way to a release

This is a proposal. It changes no workflow. Measurements were read from GitHub Actions on
2026-12-02, at main commit `fffb26d8b`.

## Goal

| Measure | Today | Target |
|---|---|---|
| Wall time for one commit that runs everything | about 45 min | about 10 min |
| A push of a file tree that already passed | full rerun | under 2 min |
| A new push to a PR while old runs are going | both finish | old runs stop |

## What was measured

The sample is the last 1000 workflow runs, 2026-11-29 20:57Z to 2026-12-02 17:13Z. Minutes are
run duration from creation to last update, so they include queue time. Runs under 1.2 min or over
180 min are left out. The sum is 5864 min. The repository is public, so the cost is mostly waiting,
not money.

### Where the minutes go, by trigger

| Trigger | Minutes | Share |
|---|---|---|
| Pull request | 2285 | 39% |
| Push to `qa/**` | 1921 | 33% |
| Push to `main` | 1020 | 17% |
| Push to `releases-*` | 314 | 5% |
| Nightly schedule | 286 | 5% |
| Push to analyst SDK branches | 38 | 1% |

### Waste found

| Waste | Minutes | Share |
|---|---|---|
| Same workflow ran again on a commit tree that had already passed it | about 1570 | 27% |
| Runs that kept going after a newer commit was pushed to the same branch | about 720 | 12% |

The two rows overlap, so do not add them. The first row compares head commit trees. A pull request
run tests the merge commit, so that row is an estimate. No run in the sample was cancelled. No
workflow declares a `concurrency` group.

One example: commit `fffb26d8b` was pushed to `main`, `releases-0.12.x`,
`analyst-sdk/releases-0.10.x` and an SDK tag, and the nightly ran on it too.

### Job times

| Job | Job time | Longest step |
|---|---|---|
| `integration` | 44 to 47 min | the test step, 47 files, run one after another |
| `backend` | 26 to 33 min | the test step, 425 files, run one after another |
| `e2e-web` | 18 to 22 min | boot 3 min, swarm session 5 min, Playwright 10 to 13 min |
| `analyst-sdk` | 15 to 18 min | the test step, 60 files |
| `web-client` | 9 to 12 min | view specs, 8 to 10 min |
| `e2e-swarm` | 9 min | boot 3 min, swarm session 5 min |
| `unit` | 7 to 9 min | the test step, 309 files |
| `e2e-lifecycle` | 7 min | boot 3 min, lifecycle 3 min |

### Slowest test files

| Job | File | Time |
|---|---|---|
| integration | `smoke-instance-isolation.test.ts` | 480 s |
| integration | `smoke-e2e.test.ts` | 311 s |
| integration | `credential-file-runtime.test.ts` | 275 s |
| integration | `smoke-lifecycle.test.ts` | 267 s |
| integration | `smoke-journal-lifecycle.test.ts` | 234 s |
| integration | `smoke-volume-lifecycle.test.ts` | 216 s |
| analyst-sdk | `asof-labels.test.ts` | 275 s |
| analyst-sdk | `regime-rules.test.ts` | 129 s |
| unit | `sdk-checks.test.ts` | 199 s of 394 s |
| backend | `public-archive-step-plans.test.ts` | 140 s |

Six smoke boot files are about 1780 s of the 2555 s integration test time.

## Step 1: stop running the same test twice

These four changes need no new decision.

### 1.1 Cancel superseded pull request runs

Add a `concurrency` group per workflow and PR number, with `cancel-in-progress` for
`pull_request` only. Pushes to `main`, `releases-*` and `qa/**` are not cancelled. `P.ci` can read
the stage commit's check runs, so a cancelled QA run could remove release evidence.

`e2e-onboarding` also fires on `labeled`. Its group must not let an unrelated label cancel a real
evaluation.

Saves up to about 330 min in the sample (about 6%).

### 1.2 `e2e-web` runs only the specs that need a live api

`e2e-web` runs `bun run test:browser`, which is all 600 Playwright tests. `web-client` already runs
the specs that stub the api. Only five spec files need a live api, listed in
`scripts/web-client/static-specs.ts` (`NOT_STATIC`): `admin-live`, `analytics-views`,
`hero-width`, `spa`, `swarm-receipts`. They hold about 43 tests.

- Make the `browser` check in `scripts/smoke-ci-checks.ts` run those five files.
- Keep the preview specs in `web-client`, where they run today.
- Add `contract/**` to the `web-client` path filter, because `e2e-web` was covering it.
- Add a unit test that fails if a spec file is run by neither workflow.

Saves about 9 min of `e2e-web` wall time. The web release gate (W03) still dispatches the same
workflow and job.

### 1.3 Remove the `e2e-lifecycle` workflow

`e2e-lifecycle` runs `scripts/smoke-e2e.ts --attached` on a booted stack.
`scripts/tests/integration/smoke-e2e.test.ts` runs the same script with its own boot, and checks
that each named check was reached. So the workflow proves nothing the integration suite does not.
No release gate reads it: `P.ci` needs one `e2e-*` check run, and `e2e-swarm` and `e2e-web` remain.

- Delete `.github/workflows/e2e-lifecycle.yml`.
- Check that the integration filter selects every path the lifecycle filter listed. It already
  takes `scripts/*`, `backend/**`, `contract/**`, compose and the lockfiles.
- Update the unit tests that name the workflow: `ci-gate-path-filters`, `ci-workflows-structure`,
  `e2e-split-structure` and `evals-guard`.
- Update the e2e split text in `docs/decisions.md` and the other `e2e-*.yml` headers, which call
  it domain 1 of 4.

Saves one stack boot and about 7 min of runner time on every run that selected it.

### 1.5 The unit tier finishes in under 5 minutes

The unit job takes 7 to 9 min. Its test step took 394 s, and two files took 268 s of it:

| File | Time | What it does |
|---|---|---|
| `sdk-checks.test.ts` | 199 s | sparse clones, real `bun`, `git` and `curl` against a fake api |
| `analyst-sdk-readme-commands.test.ts` | 69 s | exports the SDK package and runs its README |

Both spawn real processes and installs, so they are integration-class work.

- Move both files to `scripts/tests/integration/`, or into the `analyst-sdk` job.
- Move their suite-count guards out of `unit.yml` with them.
- Add a budget guard to `unit.yml`: the job fails when the test step runs over 3 min, or when
  one file in the JUnit report runs over 20 s. A slow test then goes red at once.

Expected job time: about 2 min of tests and 1 min of setup.

### 1.4 Backend test changes stop booting e2e stacks

`backend/**` selects `e2e-swarm`, `e2e-web` and `integration` on a pull request.
A change only under `backend/tests/**` cannot change how the stack runs. The backend image copies
that folder, but no service runs it.

List the backend paths each of those filters needs, without `backend/tests/**`. Filters use
dorny's `some` rule, which cannot subtract, so list folders positively. Extend
`ci-gate-path-filters.test.ts` to fail when a new backend folder is in no list.

## Step 2: split the long jobs

Bun 1.4.4 has `--shard=i/n` and `--timings`. Commit one timings file per suite. A committed file is
not a CI cache, so the no-cache rule (D65) holds. Playwright has `--shard` too.

| Job | Shards | Expected wall time |
|---|---|---|
| `integration` | 5 | about 10 min, bounded by the 480 s isolation file |
| `backend` | 4 | about 9 min |
| `analyst-sdk` | 4 | about 6 min, bounded by the 275 s labels file |
| `web-client` view specs | 4 | about 4 min |

These are estimates from one run's file times plus setup. Measure after the first sharded run.

### Rules for every sharded job

1. A final job keeps the old check name: `unit`, `backend`, `analyst-sdk`, `integration`. The
   `default` ruleset requires the first three by name.
2. The final job runs with `if: always()`. It fails unless every shard passed, or the whole job was
   skipped by its path filter.
3. The "this proof file ran" guards move to the final job. Shards upload JUnit and log files.
   `assert-junit-suites.ts` must accept several reports.
4. The integration guards that grep console lines read the joined shard logs.
5. The one-off steps run once, not per shard: image build, typecheck, route table runs, red
   control, standalone SDK install.
6. `ci-workflows-structure.test.ts` pins one non-`changes` job in path-gated workflows. Change that
   pin in the same PR.

A fan-in job inside one workflow is not the removed cross-workflow `ci-gate` (PR 316 incident,
tracked in issue 348). Confirm that reading in review.

### Split the integration suite by subject

After sharding works, divide `integration` into three groups with their own input lists:

| Group | Holds | Selected by |
|---|---|---|
| smoke boot | the large lifecycle, isolation, journal, volume and credential files | backend, contract, stacks, compose, smoke scripts |
| website server | route table, image, swap, rollout and web release proofs | `website-server/**`, site assembly scripts, web release scripts |
| rest | everything else | today's `scripts` filter |

Today a one-file change under `scripts/release/` runs all 45 minutes. A file in no group must fail
a unit test.

### Split the slow files

Splitting lowers the floor that sharding cannot pass. Split `smoke-instance-isolation.test.ts` and
`asof-labels.test.ts` first. Then find out why `sdk-checks.test.ts` takes half of `unit`.

## Step 3: do not rerun a job whose inputs already passed

This step covers duplicate trees. It also covers needless job types on `main`, `releases-*` and
`qa/**` pushes, which are never path-filtered today.

### How it works

1. Move each job's input path list into one committed file. The PR path filter and the reuse key
   both read it.
2. The job computes an input hash from `git ls-tree -r HEAD` over those paths. The workflow file
   and the composite actions are part of the hash.
3. It looks for a proof for that hash. A proof is a small artifact uploaded only after the job
   passed.
4. With a proof, the job prints the source run's link and ends green. Without one, it runs.

A path filter compares with the previous push, which may have been red. The input hash asks whether
these exact inputs ever passed. So it is safe on release and QA branches.

### Safety rules

- The job must conclude `success`, never `skipped`. `P.ci` accepts `skipped`, so a skip would pass
  a release with nothing proven.
- Proofs count only from runs of this repository. Fork runs never count.
- Proofs expire after 24 hours, because base images and live providers move.
- The nightly never reuses. A manual dispatch never reuses, which keeps the web release gate real.
- `unit` takes the whole tree as input, because its tests read docs and workflows.
- `contract` and `docs-lint` never reuse. They read history or the actor, and take seconds.
- A shard reuses only when its whole job's inputs match.

### Decision needed from the owner

The no-cache rule (D65) says CI caches nothing, because a hit can hide a changed dependency.
Reusing a green result is a form of cache. Step 3 needs a written amendment to that rule. The
24 hour limit and the fresh nightly are the proposed guard.

These texts also need an edit in the same PR:

- the web gate decision (D45 amendment): "A push, the nightly and a dispatch are never filtered";
- the release rules, section 2: every workflow runs on a `qa/**` push, so the stage commit carries
  its own green CI (SP.7). The workflow still runs, but a job may pass by proof.

### What it saves on a release

| Event | Today | With reuse |
|---|---|---|
| PR merged while `main` had not moved | full rerun on `main` | proofs hit |
| New QA branch from the release tip | full run | proofs hit |
| QA patch touching only release scripts | full run | only jobs that list those paths |
| QA squash onto the release branch (same tree by the release rules, D70) | full run | proofs hit |
| SDK branch and tag push of a passed commit | full run | proofs hit |
| Docs-only push | full run | only `unit`, `repo-guards`, `docs-lint` |

## Step 4: smaller items

- Move the advisory production and stage sweeps in `web-client` to the nightly. Saves about 45 s a
  run. The web gate decision (D45) places them on every PR, so it needs an edit.
- Review narrow filters for markdown under `backend/` and `packages/`. The SDK README is executed
  by tests, so it stays an input.
- Consider running the five live specs inside `e2e-swarm`, which has the same stack and session.
  This removes one boot and one swarm session. The web release gate names `e2e-web.yml`, and the
  release tree carries production's workflows, so do this only with a gate change.

## Step 5: CI runs beside the release runbook

Goal: a stage run never waits for CI, and CI never waits for a stage run. They meet once, when the
rc tag is cut.

### The sequence today

| Order | Event | CI it causes | Gate that reads CI |
|---|---|---|---|
| 1 | Each patch pushed to `qa/A.B.x-<date>` | every workflow, unfiltered | none |
| 2 | Stage run starts on a QA tip | none, and it does not wait for CI | none |
| 3 | Check-only fix during the stage run (`CHECK_ONLY_PATHS`, issue 1684); stage resumes in place | every workflow again | none |
| 4 | Squash onto `releases-A.B.x`; same tree as the stage tip (D70) | every workflow again | none |
| 5 | `tag.ts rc` cuts `vA.B.C-rc.N` | none | none: it reads no CI |
| 6 | Production preflight | none | `P.ci`: rc commit, else stage commit of the same tree |
| 7 | Cutover soak: `C25-sdk-tests` | none | the step itself |

The stage run already starts without waiting for CI. The waste is in rows 1, 3, 4 and 7. The risk
is in row 5.

### Duplicates and fixes

1. **Superseded QA pushes.** No gate reads CI on a QA commit that a newer push replaced. `P.ci`
   reads the rc commit, or the stage commit of the same tree. Cancel a running `qa/**` workflow
   when a newer commit lands on the same QA branch. This reverses the caution in 1.1 for `qa/**`
   only. `main` and `releases-*` are never cancelled.

2. **Check-only commits.** Stage treats a commit that changes only `CHECK_ONLY_PATHS`
   (`scripts/release/journal.ts`) as no product change, and resumes in place. CI reruns every
   heavy job for it. On `qa/**`, when every changed path since the last green tip is in
   `CHECK_ONLY_PATHS`, a job whose inputs include none of those paths reuses that tip's result.
   Jobs that test those files, such as `unit`, still run. The owner already keeps this list
   narrow: it excludes the runner and every product path. One list then governs both stage and CI.

3. **The squash push.** The release rules (D70) require the squash tree to equal the stage tree.
   Its CI reuses the QA tip's results by exact tree (step 3). `P.ci` already accepts the stage
   commit's CI for the same tree, so nothing new is trusted.

4. **SDK package tests run three times.** `Q37-sdk-tests` and its twin `C25-sdk-tests` run
   `bun test` in `packages/analyst-sdk` from a sparse clone of the release commit, up to 30 min
   each. The `analyst-sdk` CI job runs the same suite on the same tree. Change both twins to read
   the `analyst-sdk` check run for the release tree instead (`changedSince`). This changes how the
   standing check SV.8 is met, so the owner decides.

5. **Join at the tag, not at preflight.** `tag.ts rc` reads no CI. A red CI found at preflight
   stops that rc, so the release needs a new rc number (release rules, section 3, step 7). Make
   `tag.ts rc` refuse unless CI is green on the stage tree. It reads check runs the same way `P.ci`
   does. `P.ci` stays as the backstop.

### Where the heaviest tests run in a release

Tests that cannot finish in 5 minutes run on the QA tip, beside the stage run. They do not run on
the rc tag. The tag comes after the stage run passes, so a tag-only run would put CI after hours of
stage. A failure there would force a new QA branch, a new stage run and a new rc number.

Beside the stage run, the heaviest job finishes in about 45 minutes today, or about 10 after
step 2. A stage run lasts hours, because of the soak. So CI is green long before the tag, and the
join at the tag costs no waiting.

| Event | Heavy jobs |
|---|---|
| QA push that changes product paths | run; a newer push cancels them |
| QA push that changes only `CHECK_ONLY_PATHS` | reuse, except the jobs that test those paths |
| Squash push to `releases-*` | reuse by exact tree |
| rc tag | none; `tag.ts` reads the QA tip's CI by tree |
| Backport PR to `main` | the merge queue rules, as for any PR |

### Not deduplicated on purpose

- `Q27-verify-product` runs `verify:live` on stage, and `e2e-swarm` runs it in CI. Stage reads a
  restored production dump. CI reads a blank seeded stack. They test different data.
- `Q01-lockfile` checks a fresh resolve. CI installs frozen. They answer different questions.

## Order of work

| Order | Change | Risk | Needs a decision |
|---|---|---|---|
| 1 | Cancel superseded PR runs (1.1) | low | no |
| 2 | Live-only specs in `e2e-web` (1.2) | low | no |
| 3 | Remove `e2e-lifecycle` (1.3) | low | no |
| 3a | Unit tier under 5 minutes (1.5) | low | no |
| 4 | Shard `integration` | medium | no |
| 5 | Shard `backend`, `analyst-sdk`, `web-client` | medium | no |
| 6 | Narrow backend filters (1.4) | medium | no |
| 7 | Input-hash reuse (step 3) | high | yes, the no-cache rule (D65) |
| 8 | Integration subject groups and file splits | medium | no |
| 9 | Cancel superseded `qa/**` runs; `tag.ts rc` checks CI (step 5, items 1 and 5) | low | no |
| 10 | Check-only reuse on `qa/**` (step 5, item 2) | medium | yes, with step 3 |
| 11 | SDK test twins read CI (step 5, item 4) | low | yes, standing check SV.8 |

Each row is one PR.

## Not proposed

- Build or dependency caching. The no-cache rule (D65) rejects it.
- Dropping the nightly. It must stay equal to the merge set (D26) and catches outside changes.
- Running e2e only after merge. The web gate decision (D45 amendment) rejected it.
- Merging all workflows behind one orchestrator. The same amendment rejected it.

## Found on the way

- `tag.ts rc` cuts an rc without reading CI. A red CI is found only at production preflight.

- The `default` ruleset requires only `unit`, `backend` and `analyst-sdk`. Several workflow
  headers say `integration` and others are directly required. They are not. Either add them or fix
  the headers.
- `P.ci` treats a `skipped` check run as green. This is harmless while release pushes are
  unfiltered. It matters for any future push filter.

## How to check the result

Rerun the same measurement one week after each step: minutes by trigger, same-tree reruns,
superseded runs, and the longest job per commit. Compare test counts per suite before and after
sharding. The counts must match.
