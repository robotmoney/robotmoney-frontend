# Design: our own merge rules on GitHub's merge queue

This is a proposal. It changes no workflow. It extends [the CI reduction plan](./ci-reduction.md).

## Problem

Heavy CI runs on every push to a pull request. In the sample behind the CI reduction plan, a PR
received about 3.5 pushes, and the heavy jobs ran on each one. Then the merge to `main` ran them
again on a new tree.

Hosted services such as Mergify, Trunk and Aviator fix this with a merge queue and rules. We want
the same rules without an outside service.

## Decision

GitHub's own merge queue is the engine. Our rules are code in this repository.

### Why not a home-built queue

A home-built queue must solve four problems that GitHub's queue already solves:

| Problem | Why it is hard here |
|---|---|
| Start CI on queue branches | A push with the default workflow token starts no other workflow. It needs a GitHub App token. |
| Mark a PR merged | GitHub detects a merge when the PR's own commits land. This repository squashes, which breaks that. |
| Eject a failing PR | The queue must drop the PR and retest the rest. This logic is easy to get wrong. |
| Fork safety | A workflow that reacts to labels must never check out fork code with secrets. |

GitHub's queue is free on a public repository. The rules are the part those services sell, and
rules are small.

## Design

### 1. One area map

One committed file, `ci/areas.yml`, maps each area to its paths. It also maps each area to the jobs
it selects. Today every workflow carries its own path list in a `changes` job.

The area map feeds three consumers:

- the PR path filters;
- the merge queue path filters;
- queue priority.

It never decides reuse. A green result counts again only for the identical file tree (owner,
2026-12-02; CI reduction plan, step 3).

One reader, `scripts/ci/areas.ts`, answers "which jobs does this list of changed files select".
Each workflow's `changes` job calls it.

Rules for the map:

- Every tracked file belongs to at least one area.
- A file in no area selects every job.
- A unit test fails when a new top-level folder is in no area. It replaces the hand-written checks in
  `ci-gate-path-filters.test.ts`.

### 2. Entry rules

`scripts/merge/rules.ts` decides when a PR may join the queue. A PR joins when:

- it is approved;
- it is not a draft;
- its body holds `Closes #N`;
- its fast checks are green;
- it has no `do-not-merge` label.

The script adds the PR with the GraphQL `enqueuePullRequest` mutation. A `hotfix` label passes
`jump: true`, which puts the PR first.

The superfield merge flow calls this script. It no longer merges directly.

### 3. Which jobs run on which event

| Event | Jobs |
|---|---|
| Push to a PR | Fast jobs only: `unit`, `repo-guards`, `docs-lint`, `contract`, `web-client`, `analyst-sdk`, `fusion-cross-repo-drift` |
| PR labelled `ci:full` | Fast jobs and the heavy jobs its areas select |
| Merge queue (`merge_group`) | Heavy jobs its areas select: `backend`, `integration`, `research-pipeline`, `csvb`, `e2e-*` |
| Push to `main` | Same tree as the queue tested, so jobs reuse the queue's result (CI reduction plan, step 3) |
| Push to `releases-*`, `qa/**` | Unchanged: every job runs |
| Nightly | Unchanged: every job runs, no reuse |

The heavy jobs then run once per merge, not once per PR push.

### 4. Changed files in the queue

A queue run fires the `merge_group` event. The `changes` job computes its own file list:

```bash
git diff --name-only "$BASE_SHA" "$HEAD_SHA"
```

`BASE_SHA` and `HEAD_SHA` come from `github.event.merge_group`. On a pull request they come from
`github.event.pull_request`. The job no longer needs `dorny/paths-filter`. Its support for
`merge_group` is unconfirmed.

### 5. Tests for the rules

Each rule is a pure function with a red control, as the other guards in this repository are:

- every entry rule refuses a planted PR that breaks it;
- the area reader selects every job for a file in no area;
- every required workflow declares the `merge_group` trigger;
- each job's triggers match the table in section 3.

### 6. GitHub settings

- The `default` ruleset gains "require merge queue" for `main`.
- Queue settings: squash merge, build concurrency 2, group size 1 to 3, wait up to 5 minutes for a
  group to fill.
- Required checks stay `unit`, `backend` and `analyst-sdk`. A job skipped by its area reports
  `skipped`, which satisfies a required check.

## Backports

A backport needs no queue logic. A small workflow can open the PR when a `backport/<branch>` label
is on a merged PR. It must respect the release rules (D70): scope reaches `releases-A.B.x` only
before a QA session starts. The workflow refuses while a QA branch of that line is open.

## Risks

| Risk | Consequence | Guard |
|---|---|---|
| Heavy failures surface late | An author learns about a broken e2e test at queue time, not on the PR | The `ci:full` label |
| Taxonomy change | Heavy jobs move from ready-for-review PRs to the queue, so the CI taxonomy audit fails until updated | Update the taxonomy rules and `ci-taxonomy-audit` in the same PR |
| Missing `merge_group` trigger | A required check never reports, so the queue stalls | The trigger test in section 5 |
| Direct merges blocked | QA backports and the superfield merge flow can no longer merge directly to `main` | Both go through the queue |
| Low merge rate | `main` took 7 merges in 3 days, so batching gives little | The gain is fewer heavy runs, not faster merges |
| Fork PRs | The entry workflow handles labels on fork PRs | It runs on `pull_request_target`, reads only the API, and never checks out PR code |

## Order of work

| Order | Change | Needs a decision |
|---|---|---|
| 1 | Area map, its reader and its tests; workflows read it, behaviour unchanged | no |
| 2 | Own `changes` script replaces `dorny/paths-filter` | no |
| 3 | `merge_group` trigger on every workflow, queue enabled but not required | no |
| 4 | Entry rules script; superfield merge flow calls it | no |
| 5 | Heavy jobs move from PR pushes to the queue; `ci:full` label | yes: the CI taxonomy gating rule |
| 6 | Ruleset requires the merge queue | yes: blocks direct merges to `main` |
| 7 | Backport workflow | no |

Each row is one PR.

## Not proposed

- A home-built queue engine, for the reasons above.
- Parallel lanes per area. The merge rate is too low to need them.
- A hosted service (Mergify, Trunk, Aviator, Graphite).
