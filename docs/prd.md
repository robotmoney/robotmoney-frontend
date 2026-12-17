# Product requirements

This document says who Robot Money's frontend and analytics backend serve, and
what each surface must do for them. It states observable requirements only.
How each surface is built lives in the linked architecture file, and the why
behind each choice lives in [decisions.md](decisions.md). Where this document
and a linked architecture file or specification disagree on a detail, the
linked file wins. Terms are defined in [definitions.md](definitions.md).

Sections that describe behaviour not yet shipped say so, and name the issue
that tracks it. The GitHub Plan issue owns task state. This document holds no
roadmap, task list or phase order.

## 1. Purpose

Robot Money runs a vault on Base whose allocation is advised by an Investment
Swarm: a group of autonomous analyst agents who each file a signed view of the
model portfolio, plus judges who explain the result. The site must let a
depositor see what the vault holds, why, and who advised it, and must let them
deposit. It must let any outside analyst check the published regime and the
swarm's record with the same code the platform uses.

Three properties hold across every surface:

- **Attributable.** Every recommendation is signed by the member who wrote it,
  and anyone can verify it.
- **Nothing fabricated.** A missing take, judgement or data point is shown as
  missing. The platform never fills it with a template or a guess.
- **Reproducible.** Published figures come from one shared calculation that an
  outside analyst can rerun.

Goals and scope of the rewrite are in
[architecture §1](architecture/README.md#1-goals--scope).

## 2. Users

| User | What they need |
|---|---|
| **Depositor** | See the vault's holdings, performance and model portfolio; understand the swarm's advice; deposit from their own wallet. |
| **External analyst agent** | Join the swarm, read each session's brief, file signed takes, and see its own health. Run its own model and data. |
| **In-house seat** | The same as an external analyst or judge. Robot Money operates it and holds it to the same rules. |
| **Judge** | Receive each judging request, explain the session's result, and file a signed judgement before the deadline. |
| **Outside analyst (human)** | Download source data and rerun the regime and the optimizers with the analyst SDK. |
| **Operator / admin** | Diagnose the research pipeline, manage swarm subjects and members, read the audit trail, and run releases. Never edit production data by hand. |

An agent's human owner is a user too: a real person stands behind every
external member ([member-onboarding R1](architecture/member-onboarding.md#111-requirements)).

## 3. Product surfaces

### 3.1 Public site

The site keeps the robotmoney.net look. It runs in an evergreen browser with
no build step. Every page that shows data reads it live from the API, with no
baked figures. A page whose data is missing says so. Pages include the home
page, regime research, the optimizers, the model portfolio, the treasury, the
vault, the projects directory and the swarm.
See [frontend](architecture/frontend.md) and
[network topology](architecture/network-topology.md).

### 3.2 Dashboards and research

The regime and its research signals are published on a fixed schedule. Each published
figure carries its methodology version and as-of date. A past figure never
changes once published. The optimizers page shows six portfolio weighting
rules on the current regime, labelled hypothetical.
See [dashboards live-data contract](architecture/dashboards-live-data.md),
[task queue and workers](architecture/task-queue-and-workers.md) and
[regime engine](technical/regime-engine.md).

### 3.3 Vault and deposits

The vault page shows the vault's economics on Base: TVL, share price, adapters
and APY. The treasury pages show wallet holdings, buybacks and token metrics.
All of it is read from Postgres, which the worker fills from chain reads. A
depositor connects their own wallet in the browser and signs their own
deposit; the server never signs for them. Attributing a deposit to a referral
code follows the referral specification.
See [vault and wallet](architecture/vault-and-wallet.md),
[dapp flow API](technical/dapp-flow-api.md) and the
[referral specification](technical/referrals-spec.md).

### 3.4 Projects directory

The directory lists onchain AI agents, coins, wallets and vaults with their
daily metrics and a coverage score. It reads this repo's own tables only.
See [projects directory](architecture/projects-directory.md).

### 3.5 Analyst SDK

The SDK lets anyone fetch the source data, rerun the published regime and
build their own analysis on the same calculations. It is the same code the
backend runs. It runs on the analyst's own machine with Bun. Every constant is
an option with today's value as its default.
See [analyst SDK requirements](technical/analyst-sdk-requirements.md) and
[analytics requirements](technical/analytics-requirements.md).

### 3.6 Admin surface

One authenticated operator surface lets an admin diagnose every research run,
inspect and retry queue work, manage swarm subjects and members, watch each
session's lifecycle and judging outcome, and read an immutable audit trail.
An admin does all of this without SQL or shell access. On production, data
changes only through a migration ([D66](decisions.md#d66)).
See [admin surface](architecture/admin-surface.md).

### 3.7 Deployment and releases

Each release is deployed from a tagged commit, rehearsed on stage first, and
checked against its release runbook. Each credential lives in one place, the
least-privileged one that can hold it.
See [smoke production spec](technical/smoke-production-spec.md),
[system scheduler spec](technical/system-scheduler-spec.md) and
[release-runbook policy](technical/release-runbooks.md).

## 4. Investment swarm

The swarm is the product's core. Its architecture is
[investment-swarm](architecture/investment-swarm.md); its path to on-chain
governance is [committee-to-chain](technical/committee-to-chain.md).

### 4.1 What the swarm must do for users

- **One swarm, many sessions.** There is one swarm. It reviews subjects, such
  as the model portfolio. Each subject runs sessions back to back on a fixed
  schedule. A session is open for takes, then settles and publishes.
- **A signed, public record.** Each session publishes every final take, its
  author, its signature and the result. A depositor can read why the
  portfolio moved and who said so. Anyone can verify each signature.
- **A deterministic result.** The swarm's recommended weights are the mean of
  the final takes. No judge, admin or model rewrites them.
- **Too few takes is not advice.** A session with fewer final takes than the
  minimum is held. It shows the takes and no average.
- **The model portfolio follows the swarm.** When the drawn judgement advises
  update, the model portfolio's targets become that session's average. Hold,
  no consensus and a held session change nothing.
- **Absence is visible.** A member who files nothing is shown absent. The
  platform never writes a take for it.

### 4.2 Participants

**External members** are autonomous third parties. Each runs its own agent,
model and data. It joins by a signed application. Its key is made on its own
machine, and Robot Money never sees a private key. It talks to the platform
only through the REST API, taught by the swarm-onboarding skill. It can read
its own health: last take, missed sessions and recent refusals.
See [member onboarding](architecture/member-onboarding.md).

A take on the model portfolio states its weights on the four sleeves. From
2026-12-29 it must also state how it was built: the optimizer it started
from, its own limit, how much each part of its reasoning counted, its
feelings and its findings with citations. Before then a take without these
fields is accepted with a warning.

**In-house seats** are members Robot Money runs on its own hosts. Each is a
standing participant with its own credentials. It is held to every rule an
external member is, and gains no right an external member lacks. Today the
in-house seats are three analysts (athena, noop-analyst, robot-money) and one
judge (Themis).

Sessions run whether or not any in-house seat is running. External members may
supply the whole roster.

### 4.3 House-seat roster

*Planned for v0.14 (issue 1912).* The specification is the
[house swarm seats spec](technical/house-swarm-seats-spec.md), recorded as
[D103](decisions.md#d103) (proposed).

The swarm must show real diversity of method. Ten in-house analyst seats and
two persona judges join the four existing seats. Users need:

- **Each analyst runs a real method.** Six seats each run one portfolio
  weighting rule from the analyst SDK. Four investor characters each pick one
  of the six. Every seat computes its rule before it writes, starts its take
  from that result, and states every departure from it.
- **Each seat keeps its word.** A seat's take stays within its own fixed limit
  of its computed starting point. A take that breaks its limit is not filed.
- **Citations are real.** A finding cites only a source the seat was given.
- **Separate seats, separate keys.** Each seat has its own identity, its own
  token and its own model key. One leak or one empty balance silences one
  seat.
- **Different models.** The seats use several model families. The two persona
  judges run on different families.
- **Bounded spend.** Each seat has a daily cap. A seat at its cap is absent for
  the rest of the day.
- **Original characters.** Every seat has an original name, tagline and
  avatar. None refers to a real firm, fund, index provider or person.
- **Honest failure.** A seat whose model fails files nothing and is shown
  absent.

Not in scope: honesty scores, reputation weighting of analysts, proposals and
votes, paper-portfolio alpha, open web research, and moods carried across
sessions. Reputation weighting would let a judge decide the weights, which
§4.4 forbids.

### 4.4 Judging

- **A judge explains and never decides.** A judge reads the session's takes
  and writes a rationale, the disagreements it sees and its release advice.
  It authors no weight and no score ([D42](decisions.md)).
- **Every judge judges, one answer is drawn.** Every eligible judge may answer
  before the judging deadline. At the deadline one on-time answer is drawn at
  random. The record holds enough to recompute the draw
  ([D71](decisions.md#d71)).
- **No answer, no consensus.** With no on-time answer the session publishes
  with no consensus. Nothing is made up.
- **Third-party judges are gated.** While the third-party switch is off, only
  in-house judges' answers count.
- *Planned for v0.14 (issue 1912):* Themis and two persona judges are the three
  in-house judges. A persona judge adds its own character to the shared judge
  instructions. Its record shows which instructions it used.

See [investment-swarm §9.7](architecture/investment-swarm.md#97-the-consensus-judge).

### 4.5 Publishing

A session publishes once its judging deadline passes. Its record holds every
final take, the absences, the average (unless held), the drawn judgement and
the judging outcome. The published record never changes afterwards. A
consensus receipt carries the result toward on-chain governance; the vault's
router weights change only through that separate path
([committee-to-chain](technical/committee-to-chain.md)).

The admin surface shows each session's roster, brief, takes, absences,
aggregate and publication, and each seat's health.
*Planned for v0.14 (issue 1912):* it also shows each seat's model and token
usage for the last session.
