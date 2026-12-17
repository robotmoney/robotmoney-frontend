# House swarm seats specification

> **Status:** Prescriptive; planned for v0.14 (issue 1912); not yet shipped.
> Recorded as [D103](../decisions.md#d103) (proposed). The release spec, issue
> 1912, holds the product intent and the acceptance list; this document says
> how the seats must behave. Deployment, credentials and participants stay
> governed by [smoke-production-spec §§3 and 6](smoke-production-spec.md#6-participants-agents-and-judges).
> Judging stays governed by [investment-swarm §9.7](../architecture/investment-swarm.md#97-the-consensus-judge).

## 1. Goals and non-goals

The model portfolio needs real diversity of method. Today every house analyst
writes from one shared prompt on one shared model. It names an optimizer
without running one: the prompt only asks it to state one
(`scripts/agent/participant/take-prompt.ts:559-565`). From 2026-12-29 a model
portfolio take must carry five view fields (`VIEW_FIELDS_REQUIRED_FROM`,
`backend/src/swarm/domain.ts:1669`).

Goals:

- Add twelve in-house seats: ten analysts (A1 to A10) and two persona judges
  (J1, J2). Each seat is a swarm member with `operator: "robotmoney"`.
- Each analyst computes its constructor with the analyst SDK before it writes
  its take. The take states that constructor and every departure from it.
- Each seat has its own Ed25519 identity, its own bearer token and its own
  OpenCode Zen key. Rotating one seat touches no other.
- Each seat runs a model chosen for it. The roster spans several non-Claude
  Zen families. The two persona judges run on different families.
- A seat that cannot produce an honest filing files nothing ([D53](../decisions.md#d53)).

Non-goals:

- No change to aggregation. The published weights stay the mean of final takes
  (`meanTakeWeights`, `backend/src/swarm/domain.ts:4998`).
- No change to the judge's role. A judge explains and never decides
  ([D42](../decisions.md)). The draw among on-time judges is unchanged
  ([D71](../decisions.md#d71)).
- No change to the submit contract's checks. `takeViewRefusal`
  (`contract/src/swarm.js`) keeps its current rules. The runner adds its own
  checks before it submits (§6).
- No run-time dependency on the research workbench. Its roster is the source
  of each character. Nothing in this repo reads it, its widget CLI or a pinned
  csv-backups snapshot at run time.
- Not ported: see §11.

## 2. The seats

Labels A1 to A10 and J1 to J2 are working labels. Each seat ships with an
original display name, handle, tagline and avatar. No public name, text or
image refers to a real firm, fund, index provider or person, or is a
near-spelling of one. A mandate may name its method, for example "minimum
variance".

| Seat | Role | SDK rule and parameters | Bias | Character |
|---|---|---|---|---|
| A1 | analyst | `naive` only | 0 | Equal weight; the bar every other method must beat. |
| A2 | analyst | `inverse_vol` only | −0.10 | Weights by 1/volatility; flags volatility jumps. |
| A3 | analyst | `equal_risk` only | 0 | Equal risk contribution. |
| A4 | analyst | `risk_budget` only; crypto risk share fixed at 0.9 | +0.15 | Crypto carries 90% of the risk. |
| A5 | analyst | `min_variance` only | −0.15 | Lowest variance; pushes back on big swings. |
| A6 | analyst | `markowitz` only; may set its expected returns inside persona bounds | +0.10 | Highest Sharpe; always states its expected returns. |
| A7 | analyst | any of the six | +0.15 | Long-horizon crypto holder; distrusts cash. |
| A8 | analyst | any of the six | 0 | Permanent capital, value and patience; equities at the core. |
| A9 | analyst | any of the six | 0 | Automated diversified saver; makes no forecasts. |
| A10 | analyst | any of the six | +0.15 | Founder conviction; concentrated and mood-driven. |
| J1 | judge | none | — | Literal rule enforcer: did each analyst do what it said? |
| J2 | judge | none | — | Credibility: does each take's reasoning hold together? |

The six rules are `WEIGHTING_RULE_KEYS` in
`packages/analyst-sdk/src/allocate/weighting-rules.ts`. They run on
`OPTIMIZERS_PRESET`, whose risk-on shares are 0.05, 0.5 and 0.95. A4's 0.9 is
the preset's own `riskBudget.crypto`. A6's parameter is the SDK's
`markowitz.expectedReturn` per asset class. The SDK itself has no bounds on it,
so the bounds live in A6's persona (§3).

Each seat's rule-following limit is a persona field (§3). It is fixed per
persona and chosen to suit the character.

The four existing seats stay: athena, noop-analyst and robot-money as
analysts, and Themis as a judge. Themis becomes the third in-house judge in
the D71 draw. Retiring any of them is a later migration.

Every seat is added by a migration ([D66](../decisions.md#d66)) as a
`swarm_members` row (`role: "member"` for analysts, `role: "judge"` for
judges) with its key in `swarm_member_keys`. Each has a manifest under
`frontend/public/data/swarm/manifests/members/` and an avatar.

## 3. Persona data

Personas are versioned data in the repo, keyed by member handle. They replace
the `IN_HOUSE_PERSONAS` map, which is keyed by placeholder ids (athena,
boreas, cygnus, draco) and gives every other seat bias 0
(`take-prompt.ts:639-644`).

One persona holds:

| Field | Meaning |
|---|---|
| `handle` | The member handle. The key. |
| `version` | Bumped on every change to any other field. |
| `role` | `analyst` or `judge`. |
| `mandate` | What the seat is for, in one paragraph. |
| `voice` | How it writes. |
| `bias` | The numeric disposition the take prompt reads. Analysts only. |
| `rules` | The allowed SDK rules. Analysts only. |
| `params` | Per rule, each parameter it may set, with a fixed value or a `[min, max]` bound. Analysts only. |
| `limitPp` | The rule-following limit, in the points the site serves (§6). In (0, 200]. Analysts only. |
| `judgeBlock` | The persona text layered on the judge prompt (§7). Judges only. |

Rules:

- Every active in-house seat has a persona. A test fails if any active
  `robotmoney`-operator seat falls back to the default bias.
- Each take records the persona version it was written under (§9).
- The four existing seats get personas that keep today's numbers: athena
  keeps bias −0.10, and the others keep bias 0.

**In-house membership.** The literal `IN_HOUSE_SEAT_HANDLES`
(`backend/src/swarm/domain.ts:6661`) lists four handles. It is used by the
third-party judge gate, dormancy and the epoch roster. It is replaced by one
source that the roster migration maintains. A test fails if any active
`robotmoney`-operator seat is missing from it.

## 4. Credentials and containers

Each seat has one entry in `credential.json`, under `agents` for an analyst or
`judges` for a judge ([smoke-production-spec §6.1](smoke-production-spec.md#61-the-credential-file-is-the-roster)).
Today an entry holds `memberId`, `publicKeyB64`, `privateJwk`, `bearer` and
`modelKey` (`scripts/lib/swarm/credential-file.ts`). An in-house seat's entry
adds:

| Field | Meaning |
|---|---|
| `modelKey` | This seat's own OpenCode Zen key. Never shared with another entry. |
| `model` | The seat's Zen model, as `scripts/lib/model-registry.ts` names it. Non-Claude families only. |
| `persona` | The persona handle this seat runs (§3). |
| `dailyTokenCap` | The seat's daily inference token cap (§8). |

The `model` replaces the shared `AGENT_MODEL` default for this seat. For a
persona judge it also replaces `swarm_judge_config.model`, which today is
served with each judging request (issue 1118). A judge entry with no `model`
keeps today's behaviour. Zen's Claude family is refused because it fights
persona prompts (`scripts/lib/model-registry.ts:75`).

`bun smoke` renders one standing participant container per entry
(`scripts/lib/participant-compose.ts`). A container's env is the names
`participantEnv` renders plus the persona and model fields. It holds no
database credential and no Docker socket ([D75](../decisions.md#d75)).

Because the model and cap live in `credential.json`, they change without a
release.

## 5. The take pipeline

An analyst runs inside the existing participant loop:

1. **Read.** The participant polls for a `collecting` session it has not
   taken. It reads the brief and `GET /api/dashboards/optimizers`
   ([D99](../decisions.md)) over REST. It records every https URL these
   inputs contain.
2. **Construct.** The runner runs the seat's constructor tool (§6.1). It gets
   the reference mix on the four canonical sleeves at the regime's risk-on
   share. A7 to A10 choose a rule first. The choice and its parameters must
   pass the allowlist.
3. **Author.** The one-shot asks the seat's model for the take. The prompt
   holds the persona, the constructor output and the brief. The one-shot
   holds no signing key.
4. **Check.** The runner applies the filing checks (§6.2). A failed take is not
   submitted. The seat retries once. Otherwise it is absent for the session.
5. **Sign and submit.** The long-running participant signs the take and sends
   it through `POST /api/swarm/submit`. The signed bytes are unchanged.

The runner fills `optimizer` and `limitPp` from computed values, never from the
model's text. The model writes `reasoningWeights`, `feelings`, `findings` and
the body.

## 6. The constructor tool and filing checks

### 6.1 The constructor tool

A tool is an analyst SDK function that the runner calls in process. It is
never a shell command.

- The inputs are the REST answers for the session date. The tool makes no
  network call of its own. It writes no file. It runs no shell.
- The SDK's purity rules apply unchanged ([D57](../decisions.md);
  [analyst-sdk-requirements §2](analyst-sdk-requirements.md#2-principles)).
- The allowlist is the persona's `rules` and `params`. A rule outside `rules`,
  an unlisted parameter, or a value outside its bound is refused by the
  runner. The refusal is recorded in the take's usage record (§9).
- The output is the rule key, the parameters used, the risk-on share and the
  mix on the session's sleeves in canonical order.

The class-to-sleeve map is fixed: crypto to `protocol_tokens`, us_equities to
`real_world_assets`, gold to `hard_assets`, cash to `conservative_defi_yield`.

The signed `optimizer` field holds only `key`, `riskOnShare` and `mix`.
`takeViewRefusal` refuses any other key. The parameters are recorded in the
usage record, not in `optimizer`.

### 6.2 Filing checks

The runner refuses to submit a take unless all of these hold:

1. The weights sum to 1.
2. The weights name the four canonical sleeves.
3. `optimizer.riskOnShare` matches the session's regime: 0.05, 0.5 or 0.95
   (`TAKE_VIEW_RISK_ON_SHARE`).
4. `optimizer.key` and `optimizer.mix` equal the constructor's output.
5. `limitPp` equals the persona's limit.
6. The gap is at most the limit.
7. All five view fields are present and pass `takeViewRefusal`.
8. Every `findings` citation is an https URL from the inputs read in step 1.
   A test fails if a take cites any other URL.

**The gap.** Let `w` be the take's weights and `m` the reference mix, each
normalised to sum to 1. The site serves

```
gapPp = 100 × Σ |w_b − m_b|      over every sleeve b
```

(`takeViewOf`, `contract/src/swarm.js`), and flags `overLimit` when
`gapPp > limitPp`. The runner uses this same measure, so a filed take is never
shown over its limit.

**Open point.** Issue 1912 writes the gap as ½Σ|final − reference|. That is
half the figure the site serves. This spec follows the served measure. The
persona limits are set in served points. The owner confirms this before F3
sets the limits.

Checks 1 to 3 and 7 repeat what the API already checks on submit. Checks 4 to
6 and 8 are runner-local. The API contract does not change.

## 7. Persona judges

J1 and J2 run the existing judge loop
([smoke-production-spec §6.2](smoke-production-spec.md#62-standing-participant-containers)).

- Each judge's prompt is `JUDGE_PROMPT_TEMPLATE`
  (`backend/src/swarm/judge.ts:212`) followed by that judge's `judgeBlock`.
  The block sits on top of whichever template is current. D101 and D102 are
  not prerequisites.
- Today every judge submits the one `JUDGE_PROMPT_HASH`
  (`scripts/agent/participant/judge-client.ts:363`). A persona judge submits
  the sha256 of the prompt it actually used. Themis, with no block, keeps the
  template's hash.
- The output schema is unchanged: rationale, disagreements, release_safety.
  A judge authors no weight and no score.
- J1 and J2 run on different model families.
- Themis, J1 and J2 are the three in-house judges. Every on-time answer enters
  the D71 draw on equal terms.

## 8. Failure semantics

- **Model call fails.** The seat submits nothing for that session. The session
  records it absent. No templated or fallback take is ever submitted (D53).
- **Filing check fails.** One retry. Otherwise absent.
- **Spend cap reached.** The seat stops calling its model for the rest of the
  UTC day. It is recorded absent for every session it misses.
- **Missing or unknown model.** That seat's container stops at boot with an
  error naming the entry and the field. Other seats keep running. A Claude
  model counts as unknown for an in-house seat.
- **Missing persona.** Same as a missing model.
- **Absent seat.** An absent seat changes nothing else. Sessions run, aggregate
  and publish on the takes actually filed.

## 9. Observability

- Every take and every judgement records the model it ran on and its token
  usage. Judgements already send an unsigned `usage` block beside the signed
  answer (D55 (3), migration 0059). Takes gain the same unsigned record. It
  also holds the persona version, the rule and parameters run, and any
  allowlist refusal.
- The admin view shows, per seat, the model and token usage of the last
  session.
- Absences keep today's agent-health events
  ([investment-swarm §9.4.1](../architecture/investment-swarm.md#941-agent-health)).

## 10. Security

- The one-shot take process no longer receives `RM_MEMBER_IDENTITY`
  (`scripts/agent/participant/take-runner.ts:846`). Signing happens only in
  the long-running participant. The one-shot keeps its bearer and its model
  key.
- No container holds a database credential or a Docker socket (D75). The
  renderer refuses such a key (`forbiddenParticipantKey`,
  `scripts/lib/participant-compose.ts`).
- A container's env is the participant allowlist plus the persona and model
  fields. Nothing else reaches it.
- Each container holds only its own entry. A leaked seat leaks one key.
- The constructor tool calls only the API. No open web research.

## 11. Not ported, and why

| Workbench feature | Why not |
|---|---|
| Honesty scores (0 to 1) by judges | A judge explains and never decides (D42). |
| Reputation weighting of analysts | Conflicts with mean-of-takes aggregation (`meanTakeWeights`) and D42. Needs its own decision and release. |
| Proposals and votes | Not part of the session lifecycle. |
| Paper-portfolio alpha | No product surface consumes it. |
| Open web research | The tool calls only the API (§10). |
| Feelings state carried across sessions | Each take stands alone. |

## 12. Acceptance

Issue 1912 holds the acceptance list. It is checked on the release runbook
before the release is tagged.

Must ship (issue 1912):

- Ten analyst and two judge seats, added by migration, with manifests and
  avatars (§2).
- Original public names; no workbench label in served files (§2).
- One `credential.json` entry per seat with its own identity, bearer and Zen
  key (§4).
- A non-Claude Zen model per seat; a missing or unknown model stops only that
  container (§§4, 8).
- The two persona judges on different families (§7).
- One standing container per seat with the allowlisted env (§4).
- Handle-keyed versioned personas; every take records its persona version;
  no seat falls back to the default bias (§3).
- The per-seat rule and parameter allowlist (§6.1).
- The constructor tool runs in process on REST inputs only (§6.1).
- The five view fields on every analyst take, accepted before and after
  2026-12-29 (§6.2).
- The gap check before submit, one retry, then absent (§6.2).
- Citations only from the session's inputs (§6.2).
- Judge persona block, matching promptHash, unchanged output schema (§7).
- Every new seat in-house for the third-party gate and the 0101 exemptions
  (§3).
- No fallback take on a failed model call (§8).
- Model and token usage per take and judgement, shown in the admin view (§9).
- A daily spend cap per seat (§8).
- Three consecutive stage sessions with all twelve seats filing and both
  judges on time.

Must be removed (issue 1912):

- `RM_MEMBER_IDENTITY` from the one-shot take process (§10).
- The `IN_HOUSE_PERSONAS` map (§3).
- The `IN_HOUSE_SEAT_HANDLES` code literal (§3).
- Any run-time read of the workbench, its widget CLI or a pinned csv-backups
  snapshot (§1).
