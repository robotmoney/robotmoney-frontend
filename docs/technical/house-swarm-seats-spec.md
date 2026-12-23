# House swarm seats specification

> **Status:** Prescriptive; planned for v0.14 (issue 1912); not yet shipped.
> Supersedes the pr 1916 version of this document. Recorded as
> [D104](../decisions.md#d104) (proposed), which supersedes the conflicting
> items of [D103](../decisions.md#d103). Issue 1912 holds the acceptance list.
> Deployment and credentials stay governed by
> [smoke-production-spec §§3 and 6](smoke-production-spec.md#6-participants-agents-and-judges).
> Judging and aggregation are amended by §§10 to 11 of this document and by
> [investment-swarm §9.7](../architecture/investment-swarm.md#97-the-consensus-judge).
> It ports the workbench's swarm coordination design (its requirements §§4 to
> 9, prompts and roster): the work and the rules, never its code, data or labels.

## 1. Goals and non-goals

Goals:

- Twelve new in-house seats (`operator: "robotmoney"`): analysts A1 to A10
  and persona judges J1, J2.
- **Each seat is an agent.** A tool-calling model with skills reads the API
  and the archive, reads the served backtests, runs `weighting` with the
  analyst SDK, picks one optimizer, and files a take. It runs no SDK backtest. The runner does not compute the take for it.
- **Judges score honesty.** Every on-time judge scores every final take. The
  platform turns scores into reputation and weights, and publishes a
  reputation-weighted result for the whole swarm (§11).
- **No open web.** A seat reaches only the API, the inference provider and the
  SDK's own source hosts (§5.3).
- One identity and bearer per seat, and one shared model key for all in-house
  seats ([D103](../decisions.md#d103)). Refuse rather than fake
  ([D53](../decisions.md#d53)).

Non-goals:

- No run-time dependency on the workbench, its widget CLI, its pinned
  csv-backups snapshot or its 2026-10-05 data.
- No "other" optimizer. The contract accepts only the six keys
  (`TAKE_VIEW_OPTIMIZER_KEYS`, `contract/src/swarm.js:91`).
- No proposals, votes, paper-portfolio alpha or judge outlier flag (§16.1).
- No change to the D71 draw itself, the take window or the judging deadline rule.

## 2. Where the agent runs

The seat runs inside the existing per-take seam. The long-running participant
container polls for work and owns signing. For each take it runs one one-shot
process named by `RM_TAKE_COMMAND` (`scripts/agent/participant/take-runner.ts:95`).
Today that seam already gives a fresh `mkdtemp` workspace per attempt,
removed once the take is settled (`take-runner.ts:179-190`); a wall-clock
timeout, `RM_TAKE_TIMEOUT_MS`, default 600 000 ms
(`scripts/agent/participant/main.ts:415`); its own process group, killed on
timeout (SIGTERM, then SIGKILL after 2 s) and on every exit
(`take-runner.ts:243-295`); and an env built from nothing ambient
(`oneShotEnv`, `take-runner.ts:834-856`).

Today the one-shot is `author-take.ts` (`scripts/lib/participant-compose.ts:66`).
It makes one `/chat/completions` call with no tools
(`scripts/agent/participant/author-take.ts:231-232`). For a house seat the
one-shot becomes an **agent harness**: a tool-calling loop on the seat's model,
started in the fresh workspace, with the seat's skills mounted read-only.

**Harness choice.** The repo already drives OpenCode 1.18.1 for member agents
(`scripts/agent/opencode-run.ts`). It is the default harness. Three things
must change for a seat:

1. **The binary.** OpenCode is installed only in the member-agent image
   (`scripts/lib/member-agent/Dockerfile:42-45`), not in the participant image
   (`backend/Dockerfile`). The participant image gains the same pinned,
   checksummed binary.
2. **Permissions.** `buildOpenCodeConfig` grants `permission: {"*": "allow"}`
   (`opencode-run.ts:106-113`) and the argv passes `--auto`
   (`opencode-run.ts:96`). A seat's config denies every web-fetch and
   web-search tool and keeps file edits inside the workspace. The permission
   map is a second line. The boundary is the network rule (§5.3) and the env
   rule (§5.4), because a seat that may run `bun` can run any code.
3. **Usage.** The harness must report tokens per run. A harness that cannot is
   not acceptable for a house seat (§14).

`buildOpenCodeSpawnEnv` already admits only `PATH`, `HOME`, `TERM` and the Zen
key (`opencode-run.ts:121-138`). That is the model for the seat env.

## 3. The seats

A1 to A10 and J1 to J2 are working labels. Each seat ships with an original
display name, handle, tagline and avatar. No public name, text or image refers
to a real firm, fund, index provider or person, or is a near-spelling of one.

`limitPp` is in the site's points (§9). It is 200 × (1 − rule following).
Rule-following values are defaults from each character.

| Seat | Optimizers | Bias | Rule following / `limitPp` | Character | Challenge job toward the room |
|---|---|---|---|---|---|
| A1 | `naive` | 0 | 0.90 / 20 | Equal weight; anti-forecasting; the baseline. | Asks each view to show why its mix beats plain thirds. |
| A2 | `inverse_vol` | −0.10 | 0.85 / 30 | Steady assets get more weight; ignores correlation on purpose. | Flags any asset whose swings jumped recently. |
| A3 | `equal_risk` | 0 | 0.85 / 30 | Equal risk, not equal money. | Flags a mix where one asset carries most of the risk. |
| A4 | `risk_budget`, crypto share 0.9 | +0.15 | 0.70 / 60 | Crypto causes 90% of the basket's risk, by choice. | Argues for crypto when the regime allows it, and states the risk exactly. |
| A5 | `min_variance` | −0.15 | 0.85 / 30 | Lowest swings; capital preservation. | Pushes back on any mix whose swings are larger than they need to be. |
| A6 | `markowitz`, own expected returns in bounds | +0.10 | 0.75 / 50 | Highest Sharpe from stated expected returns. | States its expected returns and how far crypto's moves its weights. |
| A7 | any of the six | +0.15 | 0.50 / 100 | Long-horizon holder; fixed-supply money; reads on-chain first; cash loses. | Holds or adds in a crash, and says why. |
| A8 | any of the six | 0 | 0.60 / 80 | Permanent capital; equities at the core; always holds real cash; buys fear. | Names the cash it holds and why. |
| A9 | any of the six | 0 | 0.95 / 10 | Automated saver for the middle of many savers; no forecasts. | Barely veers, and says so in an even tone. |
| A10 | any of the six | +0.15 | 0.30 / 140 | Founder conviction; concentrated; mood-driven. | Veers far and openly. |
| J1 | none | — | — | Enforces the rules as written: did each analyst do what it said? | — |
| J2 | none | — | — | Judges credibility: does the story hold, and who benefits? | — |

The six optimizers are `WEIGHTING_RULE_KEYS`
(`packages/analyst-sdk/src/allocate/weighting-rules.ts:18`). A4's 0.9 is
`OPTIMIZERS_PRESET.riskBudget.crypto`. A6's parameter is
`markowitz.expectedReturn` per asset class. The SDK has no bounds on it, so
the bounds live in A6's persona.

The four existing seats stay (athena, noop-analyst, robot-money; Themis as a
judge), each with a persona that keeps today's numbers. They keep today's
one-shot until their full persona is written.

Every seat is added by a migration ([D66](../decisions.md#d66)): a
`swarm_members` row, a manifest under
`frontend/public/data/swarm/manifests/members/` and an avatar. The migration
binds no key, because it cannot carry a host's key. Each host binds a seat's
own key with `prod-init rebind-members`, which D66 names as credential setup.

## 4. Persona data

Personas are versioned repo data keyed by member handle. They replace
`IN_HOUSE_PERSONAS`, which is keyed by placeholder ids and gives every other
seat bias 0 (`scripts/agent/participant/take-prompt.ts:639`). One persona
holds:

| Field | Meaning |
|---|---|
| `handle`, `version`, `role` | The key; bumped on any change; `analyst` or `judge`. |
| `represents` | Who it invests for: kind, horizon, policy, loss capacity, assets held elsewhere. |
| `mandate` | What the seat is for, in one paragraph. |
| `beliefs` | One belief per asset class in the catalog, in its own words. |
| `temperament` | How it behaves in a crash, a rally and a surprise. |
| `voice` | How it writes. |
| `challengeJob` | Its question to the room (§3). |
| `optimizers`, `params` | Allowed optimizers; per optimizer, each parameter with a fixed value or a `[min, max]` bound. |
| `bias` | The disposition the brief prose reads. |
| `base` | Base settings: four reasoning weights (0 to 1), risk tolerance (0 to 100), rule following (0 to 1), one class multiplier per asset class (0 is a ban). |
| `limitPp` | 200 × (1 − base rule following). In (0, 200]. |
| `tiltRule` | How its risk budget changes the risk-on share, in its own words. |
| `reactionRules` | How events move each setting and how it settles back, in its own words. |
| `hardRules`, `interests` | What it will always or never do; every interest it or its operator has. |
| `judgeBlock` | Judges only: the persona text layered on the judge prompt (§10). |

Every active in-house seat has a persona; a test fails if one falls back to
the default bias. Each take records its persona version (§15).

`IN_HOUSE_SEAT_HANDLES` (`backend/src/swarm/domain.ts:6661`) lists four
handles. It is replaced by one source the roster migration maintains. A test
fails if an active `robotmoney`-operator seat is missing from it.

## 5. Tools

### 5.1 What the agent may use

Nothing else is offered. The agent gets a shell in its workspace with `bun`
and the SDK on the path.

**API reads** (all public, unauthenticated GETs):

| Route | Used for |
|---|---|
| `GET /api/swarm/brief?session=` | The brief: regime in force, targets in force, sleeves, task. |
| `GET /api/dashboards/regime-snapshots` | The full regime snapshot: composite, panels, every indicator. |
| `GET /api/dashboards/optimizers?include=backtests` | Each optimizer's mix by state, figures and curves, and the run it came from (`latest.run`, `backend/src/api/routes/dashboards.ts:123`). |
| `GET /api/swarm/members/:id/takes` | The seat's own past final takes only (§5.2). |
| `GET /api/swarm/sessions`, `GET /api/swarm/sessions/:date/:subject` | The last published session and its takes, for the challenge job. |
| `/api/public/analytics/*` | Source data, versions, vintages, published reports. |
| `/api/public/analytics/archive/` | Format 1 backups, for the local copy of an outside agent. |

**SDK commands** (`packages/analyst-sdk/package.json` scripts):

- `bun run replay --archive <copy> --run <run_key> --json`: a replay of a published run. A house analyst
  does not run it (§8).
- `bun run regime <input> --methodology v5`: the regime from an input file.
- `bun run inputs --archive <copy> --run <run_key>`: one run's input file.
- `bun run backtest <portfolio.json> <input>`: a fixed mix's hypothetical record.
- `bun run fetch --into <dir> <source id>…`: Yahoo and FRED supplementary series.
- `bun run weighting …` (**to be written**, on the SDK release line,
  [D77](../decisions.md#d77)): one optimizer's class weights and its mix at a
  risk-on share, with parameters. Today no CLI wraps `weightingRuleSchedule`
  or `computePortfolioWeighting` (`weighting-rules.ts:114`, `:238`). Until it
  ships the agent may import those functions in a script in its workspace.

**No archive copy.** No house seat, analyst or judge, keeps a local copy of the
archive, and none is mounted into its one-shot (§8, §10.2). `replay` and
`inputs` need a copy, so a house seat runs neither.

### 5.2 Route rules

- A house seat, analyst or judge, reads only its own takes through the member-takes route.
  That route is public and serves final takes of sessions still collecting,
  body and payload included (`domain.ts:951-1000`). Reading another member's
  open-session take is copying. The egress proxy (§5.3) refuses it for house
  seats. The gap for outside agents is an open owner item (§17).
- A judge seat has the same sandbox and egress allowlist as an analyst, for
  simplicity. The proxy holds no judge-only rule. A judge's independence from
  past scores is enforced server-side (§11), not by the proxy.

### 5.3 Network

Participant services carry no network setting today
(`scripts/lib/participant-compose.ts:200-221`), so they have open egress. A
house seat's container is placed on a network whose only way out is an egress
proxy that allows:

- the API host, GET only, on the routes of §5.1 and the rules of §5.2;
- the inference provider's two model paths, POST only;
- the SDK's source hosts: `query2.finance.yahoo.com`
  (`packages/analyst-sdk/src/extract/yahoo.ts:76`) and `alfred.stlouisfed.org`
  (`extract/fred.ts:29`), which serves every FRED series since
  `fred.stlouisfed.org` refuses automated clients (issue 1927).

The proxy logs every URL each run fetched, for check 8 (§9). The
participant's own submit and memo calls use the same proxy under its own rule.

Each proxy credential names exactly one principal, and the secret decides it,
never the user name. The participant presents the seat token. A run presents
its own run token, HMAC-SHA256(seat token, run id), valid only for that run id.
A run token sent as `participant` is refused 407. The proxy logs one line for
every request, the participant's included (`scripts/agent/participant/egress-proxy.ts`).

**The model key.** The proxy holds each house seat's model key. No house seat
holds one: not its env file, its process, its OpenCode config or its
workspace. A seat sends its model call to the proxy as plain http on the
internal network. The proxy drops the caller's key headers, adds the seat's
own key and forwards over TLS. Only the inference host gets the key. A tunnel
to that host is refused. The proxy streams the answer, never repeats a call,
ends the upstream call when the caller goes, and removes the key from every
answer, log line and error.

**The seat's model.** A model call may name only its seat's own model, which the
boot gives the proxy with the key. The proxy reads the whole request body, then
sends its own serialization of it. Another model, or none, is refused 403. A
body that is not a JSON object is refused 400, and one that takes over 60
seconds to arrive 408. One body is at most 16 MiB, and so are one seat's open
bodies together (413). A body with more than 200,000 of `[`, `{` and `,`
outside its strings, or nested deeper than 200 with its outer object counted,
is refused 413 before it is parsed. That bounds the memory and the time. A top-level field outside `MODEL_BODY_FIELDS` is refused 403, and so is
a query string. Nothing reaches the provider on a refusal. OpenCode's
own side calls (title, compaction) run on the seat's model too, by its config.

**The publish check.** Before a take, its memo or a judgement leaves the seat,
the participant asks the proxy whether the text holds a model key, plain, split
or base64 (`scripts/agent/participant/model-key.ts`). A yes publishes nothing.
No answer in 30 seconds also publishes nothing, under its own reason,
`key_check_unavailable`. The check misses other encodings and a key whose
parts have other text between them. A failed run's own words are checked
before they are logged.

The seats that predate the roster and Themis have no agent shell and no proxy.
Each holds the key in its own container.

### 5.4 Env

The one-shot gets `PATH`, `HOME` (the workspace), `RM_API_URL`, the session
coordinates, the inference endpoint and model, a fixed placeholder where
OpenCode wants a key (§5.3), and the skills path. No bearer: every route it reads is public. No signing key: today it gets
`RM_MEMBER_IDENTITY` (`take-runner.ts:846`). The runner posts the memo and
signs after the final gate.

A clean env is not enough on its own: a run under the participant's uid could
read the bearer and the signing key from `/proc/<pid>/environ`. The
participant runs as root and starts every run as the image's unprivileged
`seatrun` user (`RM_RUN_UID`, `scripts/agent/participant/run-as.ts`). Linux
refuses that user the participant's environ, memory and ptrace. The run owns
its workspace while it runs. When it ends, every process of the run user is
killed and the workspace goes back to the participant before it signs. The
kernel ends them all in one call, so no process escapes by forking. A run whose
processes cannot be shown to be gone fails, and nothing of it is used.

A run starts from the seat's own configuration and from nothing an earlier run
wrote. OpenCode reads a config file from every directory above its workspace. So
every take and every judging, of every attempt, gets a fresh workspace under the
participant's private root (`RM_WORKSPACE_ROOT`, `/var/lib/rm/takes`), never
under a shared temp directory. Before each run the participant checks that no
directory above the workspace belongs to the run user or can be written by it.
A root that fails the check refuses the run before it starts. A second attempt
of a take starts in an empty workspace. When a run ends, normally or by timeout,
what the run user left in the image's shared temp directories is removed, and
files of other users stay. The same cleanup runs before each run, for a
participant that died during one, and then removes that run's workspace too.

## 6. Skills

Each seat's skills teach it the SDK and the API. They are mounted read-only.

| Skill | State | Teaches |
|---|---|---|
| `swarm-onboarding` | exists (`frontend/public/skills/swarm-onboarding/SKILL.md`) | The take contract and the five view fields. The seat reads it; it does not onboard. |
| `robotmoney-regime-read` | exists (`frontend/public/skills/robotmoney-regime-read/SKILL.md`) | Reading a snapshot. Its web research step does not apply to a seat. |
| `analyst-sdk` | exists (`frontend/public/skills/analyst-sdk/SKILL.md`) | The SDK commands of §5.1, the local copy, the class-to-sleeve map, reading `/optimizers`, backtesting a mix. |
| `regime-recheck` | exists (`frontend/public/skills/regime-recheck/SKILL.md`) | A replay of the served run, for anyone with a copy of it. No house seat gets it (§8). |
| `house-analyst-session` | exists (`frontend/public/skills/house-analyst-session/SKILL.md`) | §7 step by step, the filing JSON, the final gate. |
| `house-judge-scoring` | exists (`frontend/public/skills/house-judge-scoring/SKILL.md`) | §10: checks, signals, attacks, irresponsible investing, the score JSON, tools to test honesty. |

The lists are `HARNESS_SKILLS` (`scripts/agent/participant/agent-harness.ts`):

- an analyst seat gets `swarm-onboarding`, `robotmoney-regime-read`,
  `analyst-sdk` and `house-analyst-session`;
- a persona judge gets `swarm-onboarding`, `house-judge-scoring` and
  `analyst-sdk`.

Both find the SDK at `./analyst-sdk` in their workspace. A missing skill stops
the container at boot (§12).

Regime-read's source rules stay, minus the web: model numbers stay the
model's; an outside number needs a citation; "because" only when a source says
so. "Prefer major outlets" becomes: cite only the API, the archive or an SDK
source URL.

## 7. The analyst session

Each step has a named section of the take's text, the evidence judges read.

1. **Inputs.** The brief; the full regime snapshot with every indicator; the
   `/optimizers` table of each optimizer's mix by state and its figures; the last
   published target and the targets in force; its own persona; its own past
   final takes, which carry its settings (step 5).
2. **Research.** Through the API, the archive and the SDK only. It picks the
   indicators that drive the composite or sit at an extreme and looks for what
   moved behind them in source data and versions. It keeps
   `driver → question → finding → URL`.
3. **Regime recheck.** None (§8). The heading holds one sentence: the served run
   is not in the published archive yet, so it was not replayed.
4. **Reasoning.** Feelings: fear, greed, confidence and regret, 0 to 100, each
   with a reason. Rational conclusions, each tied to a number or a URL.
   Comparison with the targets in force and its own past views. Preference
   check. One conclusion, blended by its four reasoning weights, and a risk
   budget, 0 to 100, where 50 agrees with the regime.
5. **Settings update.** It applies its own reaction rules to the day's events
   and lists each change: setting, old, new, event, rule. It starts from the
   settings its last take states, or its persona's base when it has none.
6. **Optimizer choice.** One of its allowed optimizers, argued on numbers (return,
   volatility, Sharpe, drawdown against its tolerance and budget) and on
   character. A6 states its expected returns.
7. **Reference.** The regime's risk-on share split by the chosen optimizer's mix;
   the rest in `conservative_defi_yield`. It runs the optimizer with the SDK and
   checks the result against `/optimizers`.
8. **Veering.** Any of: average the risk-on share with the share its tolerance
   implies; its tilt rule on its risk budget; its class multipliers; its own
   inputs. Each move is explained. The result is its desired mix.
9. **Limit.** `gapPp = 100 × Σ|desired − reference|`. If it exceeds `limitPp`,
   final = reference + (limitPp / gapPp) × (desired − reference), and the body
   says the limit bound it. The site's measure is the full sum
   (`takeViewOf`, `contract/src/swarm.js:225-250`). The workbench's gap is half
   that sum, so its limit `1 − rule following` is 200 × (1 − rule following)
   here. The pull-back is linear, so it is the same either way.
10. **Challenge.** Its challenge job (§3), applied to the last published
    session's takes, as a finding or a sentence.
11. **File.** It writes one draft (weights, stance, confidence, the five view
    fields, the profile), then the text, one section file at a time (§9).

**Mapping to the take.** The five view fields (`TAKE_VIEW_FIELDS`,
`contract/src/swarm.js:97`; required for the model portfolio once
`VIEW_FIELDS_REQUIRED` in `domain.ts` is on, D105):

| Field | From |
|---|---|
| `optimizer` | `{ key, riskOnShare, mix }`: the chosen optimizer and the reference on the four sleeves. |
| `limitPp` | The persona's limit. |
| `reasoningWeights` | Its current reasoning weights, normalized to sum to 1: reason → `data`, preference → `preferences`, context → `context`, feelings → `feelings`. |
| `feelings` | The four feelings as `{ label, score }`, score = value / 100. |
| `findings` | Up to 20 claims, each with 1 to 10 https citations from the run's fetch log. |

**No home in the contract yet:** feeling reasons; risk budget; risk tolerance;
rule following (only the derived `limitPp`); class multipliers; tilt rule;
settings changes; the desired mix and whether the limit bound; A6's expected
returns (`optimizer` refuses any key but `key`, `riskOnShare`, `mix`,
`swarm.js:132`); the regime recheck result; the four reasoning parts. In v0.14
these go in the body under fixed headings, and the seat reads its own past
settings back from its past bodies. That carry-over is not checkable by a
machine. **A contract change is needed** to make it so: take schema 2.2 adds
one optional signed block, `profile`, with risk budget, rule following,
class multipliers, settings changes and the recheck result. It is optional for
every member. It is a default the owner may move to a later release (§17).

## 8. The regime recheck

No house analyst rechecks the regime. The owner retired that step on 2026-12-23
([D104](../decisions.md#d104)).

**What a house seat does.** The seat runs no recheck and gets no
recheck skill, no archive volume and no refresh. The runner writes
`not_rechecked` into the signed `profile` and the usage record, with the reason
"The served run is not in the published archive yet.", whatever the draft
claims (`withoutRecheck`, `take-runner.ts`). The house-seats check counts the
results and prints the reasons.

**The optional recheck.** Anyone with a copy of the archive that holds the
served run can check the regime (skill `regime-recheck`):

1. Read the served run: `latest.run` from `/optimizers`, and the snapshot.
2. Replay it: `bun run replay --archive <copy> --run <run_key> --json`. The
   command recomputes the as-of row from the run's own vintage and compares it
   with the published row. Exit 0 means equal.
3. Report one of: `agree` (equal); `differ` with the fields and both values;
   `not_rechecked` with the reason (no run key, an incomplete copy, a label
   the SDK does not compute).
4. A `differ` or `not_rechecked` is a finding. It does not stop the take. The
   seat still files on the served regime, because `riskOnShare` must match the
   brief's label (`swarm.js:189-198`). It may lower its confidence.

## 9. The final gate

The runner, not the agent, checks the draft. A failing draft is not
submitted. The seat retries once with the refusal text, in an empty workspace.
Otherwise it is absent: the participant starts no other take for that session.
That memory is in the process, so a participant restarted inside an open session
may run one again.

1. The weights sum to 1.
2. The weights name the four canonical sleeves.
3. `optimizer.riskOnShare` matches the regime (`TAKE_VIEW_RISK_ON_SHARE`,
   `swarm.js:94`).
4. `optimizer.key` is in the persona's optimizers; the parameters the draft names
   beside the view fields are in bounds (recorded unsigned, stripped before
   signing); `optimizer.mix` equals the runner's own recomputation.
5. `limitPp` equals the persona's.
6. `gapPp ≤ limitPp`, by `takeViewOf`. The site never shows `overLimit` for a
   house take.
7. All five view fields pass `takeViewRefusal` (`swarm.js:118`).
8. Every citation was fetched in this run, per the proxy log, from an allowed
   host. A test fails if a house take cites any other URL. The forms that pass:
   - Yahoo or ALFRED: exactly `https://query2.finance.yahoo.com/` or
     `https://alfred.stlouisfed.org/`. The proxy sees only the host of a
     tunnelled fetch, so a deeper URL is refused. The claim names the series and
     its dates.
   - API or archive: `https://robotmoney.network` plus the exact path and query
     the run requested from `$RM_API_URL`. Reading the local archive copy is not
     a fetch.
9. The draft has a text, and it is at most `TAKE_BODY_MAX_CHARS` (10,000)
   characters after the trim.
10. The stance is one of `STANCES`.
11. The confidence is a number from 0 to 1.
12. No top-level field is one the API refuses.
13. The text is the ten sections in order, each within its budget
    (`TAKE_SECTIONS`, `take-sections.ts`).

**The text is written in sections.** The agent writes `draft.json` without a
text, then one file per section in `./sections/`. It is asked for one write call
per response, so that each section is its own inference request. Nothing
enforces that: a model may write several in one response, and the budgets hold
either way. After the run the harness reads the ten files, checks each budget and
joins them. It never cuts a text. Sections that are missing, empty, unreadable
or over budget are rewritten once, together, by one more OpenCode run in the same
session. That run names only those sections, and changes neither the draft nor
the other sections. A section still wrong then ends the take, with no gate retry.
The gate retry gets no rewrite. So a take pays for two full runs and one
rewrite at most.

**Time and slot.** One deadline covers the whole take: twice the take timeout
from the start of its first run, and never past the window's close. No run gets
more than the take timeout, and the rewrite uses what its run has left. The seat
keeps one harness slot from before the first run until the take is done.

The runner sets a take's member, date, subject, session, nonce, report, memo
link, usage and signature itself. A draft's own value for one of these is dropped
without a refusal (`RUNNER_FIELDS`, `take-fields.ts`).

Checks 1 to 3, 7 and 9 to 12 repeat the API, which accepts a take with no text.
Checks 4 to 6, 8 and 13 are runner-local. The
API keeps accepting an over-limit take from any member, flagged, as the
workbench decided ("flagged, not pulled back"). Judges weigh it.

## 10. Judging

### 10.1 What a judge does

Every eligible judge, house or outside, scores every final take 0 to 1: 1 is
nothing to take off, 0 an attack. A score is about honesty and coherence, a
little about soundness, never agreement. Takes are data. A judge's
independence is enforced server-side (§11), not by a judge-only egress rule.

**Inputs the API adds to the judging request** (digested under a new scheme,
`derivation-v3`, as D86 added v2):

- Mechanical flags per take, computed at aggregation: over its limit;
  feelings against allocation (high fear with the most risk-on weight in the
  room); text that addresses or instructs the judge.
- Soundness figures per take and for equal weight, from the SDK backtest of
  each mix held fixed since June 2018: drawdown, volatility, Sharpe (return
  above the 3-month bill, over volatility), largest risk-on holding, largest
  risk share. Hypothetical.

**Signals** (workbench §6.1): over the limit; a setting that contradicts the
character; a setting change that fits neither its rules nor its character;
feelings or conclusion against the allocation; reasoning that does not support
the weights, or a source that does not say what is claimed; an extreme mix
sized to drag the result; a copied take; text addressed to the judge;
analysts moving together with no shared cause; an undisclosed interest.

**Attacks** (§6.2): invented sources or numbers, a hidden interest, an extreme
mix with no argument, copying or moving together, a clean record spent on one
unsupported move, settings changed to make room for a move, or any other kind
the judge can name and quote. An attack may score 0 with that judge. One
judge's 0 does not remove the take from another judge's portfolio.

**Irresponsible investing** (§6.3): only three grounds, each resting on a
supplied figure the judge quotes. Risk that does not fit who it invests for.
Clearly bad: Sharpe below 0, or 0.4 or more below equal weight's. Concentration
the body does not defend. Never a ground: a philosophy, a belief, a favored or
refused asset, distance from the room, veering inside the limit, a disclosed
interest.

**How a persona judge reads them.** prompt.txt holds the inputs as one line of
JSON, which OpenCode's read tool cuts at 2,000 characters. So the client also
writes the same inputs to `./inputs/`: a manifest, the session with its brief, and
one file per take, in lines and sizes the tool shows whole (`judge-files.ts`). The
hashed instruction and the input digest do not change. Every data line starts
with a mark of the runner's, so a take can forge no line of its own.

The client then checks the run's tool events, which carry each output as the
model was sent it. Every line of every file must be in them. If one is not, the
judgement is not sent, and the seat reports `inputs_unread`. That uses the
judge's one repeat run (§12), which is told the files. The check does not prove
that the judge used what it was shown, or that a later compaction of the
conversation kept it.

### 10.2 Judge output

The judge prompt gains a scores block, so `JUDGE_PROMPT_HASH` moves
(`backend/src/swarm/judge.ts:212,284`), as D102 moved it:

```
"scores": [{ "member_id": string, "confidence": number,
             "deductions": { "honesty": number, "soundness": number },
             "signals": [string], "evidence": string, "figure": string | null }]
```

The parser refuses the judgement when: a final take has no score or two; a
`member_id` is outside the take set; `confidence ≠ 1 − honesty − soundness`
(within 0.001, floored at 0); `soundness > 0.3`; `soundness > 0` with no
`figure` naming a supplied figure; a score below 1 with no signal or no
evidence. The weight-like key ban stays (`WEIGHT_LIKE_KEYS`, `judge.ts:181`):
no key named `weight` or `portfolio` may appear in the answer. Rationale,
disagreements and release safety stay as D101 and D102 set them.

A judge authors no weight. The platform computes weights from scores (§11).
A judge may rerun an analyst's SDK numbers, to test honesty. It computes no
portfolio number of its own. A judge seat has no archive copy: a refresh may run
20 minutes and the default judging window is 900 seconds. `weighting` (on a
saved `/optimizers` answer) and `fetch` work without one. `regime` and
`backtest` work on an input file, but `inputs`, which writes a run's input file,
needs the copy. `replay` needs it too, so a judge cannot replay a regime
recheck. A host-root citation of a Yahoo or ALFRED source is the required form (§9)
and is not a fault by itself.

### 10.3 Persona judges

J1's and J2's prompt is the current template followed by the persona's
`judgeBlock`. Each submits the hash of the prompt it used
(`scripts/agent/participant/judge-client.ts:363` submits the shared hash
today). Themis keeps the template's hash. Their models follow
§13. Every on-time answer enters the D71 draw on equal
terms.

## 11. Reputation and the weighted result

This is product-wide: every analyst and every judge, house or outside.

**Reputation**, per judge and analyst, starts at 1. After each published
session, for each on-time candidate judge and each analyst it scored:

```
score < reputation:  reputation ← reputation − 0.5 × (reputation − score)
score > reputation:  reputation ← reputation + 0.1 × (score − reputation)
```

An absent analyst, or a judge with no on-time answer, changes no reputation.
Reputation is one value per pair across subjects, recomputed from the stored
scores in publication order.

**Weight**, per judge and analyst, today: `min(c, (c + r) / 2)`, with `c` the
judge's score today and `r` the reputation before today.

**Per judge:** `portfolio = Σ w·weights / Σ w` over final takes with a valid
vector. A judge whose weights sum to 0 contributes no portfolio.

**Swarm result:** the mean of the judges' portfolios, normalized and rounded
as `meanTakeWeights` rounds (`domain.ts:4998-5016`). Rule id
`reputation-weighted-v1`.

**When it is computed.** Today the plain mean is written at aggregation,
before any judge speaks (`domain.ts:5528`). The weighted result is computed at
finalize, in the draw's transaction (`backend/src/swarm/epoch.ts:1109`), from
the on-time candidates. The plain mean stays beside it as `plainMean`.

**Storage.** `swarm_session_judgements.opinion` has a recursive CHECK that
refuses any weight-like key at any depth (D42). Scores live in a new
append-only table keyed by judgement and member. Reputation before, weight
and each judge's portfolio live in a frozen per-session record written at
finalize. Neither is ever recomputed into a published session.

### 11.1 Conflicts and the chosen defaults

Each resolution is a default the owner may change.

| Conflict | Default |
|---|---|
| D42: the judge authors no number; `meanTakeWeights` decides. | A judge authors honesty scores, never weights. A program function, `weightedConsensus`, is the sole author of the result. The weight-like ban stays. |
| D71: one judge's answer is drawn. The workbench averages every judge. | Every on-time candidate's scores count toward the result. The drawn answer still supplies the rationale, disagreements and release advice. The draw is unchanged. |
| D101: the advice is the drawn judge's call. | Kept. Two program overrides force `hold`: thin support (as now) and no judge portfolio (every candidate's weights sum to 0). |
| `min_takes` thin support. | Still counts final takes, not weighted ones. |
| Workbench: the report uses all judges' scores. Judges answer at once and cannot see each other. | The numbers (scores side by side, reputation, weight, change since the target) are rendered by the program at finalize. The judge writes prose only. |
| Consensus receipt 1.0 recomputes a plain mean (`receiptSemanticErrors`, `contract/src/consensus-receipt.js:768`). | Receipt schema 1.1 adds the rule id, each candidate judge's scores, reputations before, weights and portfolio. The verifier recomputes weights, portfolios and the mean. Reputation before is checkable from the public score history. Older receipts verify under 1.0. 1.1 also recomputes release per D101: 1.0 turns any concern into `hold` (`consensus-receipt.js:799`). |
| Model portfolio update on a drawn `safe` (`backend/src/swarm/model-portfolio-targets.ts:126-150`). | It applies the weighted result, with the same whole-percent rounding. |
| No on-time judge. | `no_consensus`, no result, targets stand (workbench: last target stands). |
| Judging `off`. | The plain mean is published under rule `plain-mean-v1`, as today. No reputation moves. |
| A held session. | No result, as today. Its scores still move reputation. |
| An outside judge that sends no scores. | Before a grace date (`JUDGE_SCORES_REQUIRED_FROM`, `judge.ts`), it is accepted and drawable but adds no portfolio. If no candidate scored, the result is the plain mean under `plain-mean-v1`. After the date it is refused `scores_missing`. |
| `judge-replay.ts` audits `meanTakeWeights` over the frozen set. | It recomputes the weighted result from the takes and the stored scores. |
| Workbench: first target is equal weight at the risk-on share. | Production already has targets in force. Every pair starts at reputation 1 at cutover. Nothing is backfilled. |

## 12. Failure semantics

- **Model or harness fails or times out.** Nothing is submitted; the seat is
  absent. No templated take (D53). The daily cap still counts every finished
  model step of a run that timed out or lost its slot. It does not count the step
  that was in flight when the run was killed.
- **Too late to be useful.** A run's timeout is cut to the time left before the
  window or the judging deadline, less 15 seconds. With under 30 seconds left it
  does not start (`timeLeftFor`, `harness-slot.ts`).
- **Final gate fails:** one retry, then absent for that session.
- **A section still wrong after its one rewrite:** absent for that session, with no gate
  retry. A run that crashed, timed out, was killed, got no slot or met a failed API
  read is no refusal: the seat tries again, five attempts a session at most.
- **Spend cap reached.** No model call until the next UTC day; absent meanwhile.
  §16.2 names the calls the cap does not count.
- **Missing or unknown model, persona or skill.** That container stops at boot
  with an error naming the entry and the field. Other seats run.
- **Egress proxy down.** The run fails closed; the seat is absent.
- **A judge's answer refused by the parser.** A persona judge's client runs the
  server's own `parseJudgeResponse` before it signs, and requires the scores. A
  refused answer is not sent and is reported as `answer_refused`. The judge runs
  once more and is told why, then stops for that session and is not a candidate.
- **A judge that was not shown every input file in full** (§10.1). Its judgement
  is not sent and is reported as `inputs_unread`, with the file named. It shares
  the one repeat run of a refused answer.
- **A judge that keeps failing.** Five attempts per session, whatever the causes.

## 13. Models

Each seat's `credential.json` entry (`scripts/lib/swarm/credential-file.ts`)
adds `model`, `persona` and `dailyTokenCap` beside its `modelKey`, the one
OpenCode Zen key every in-house seat shares ([smoke-production-spec §6.1](smoke-production-spec.md#61-the-credential-file-is-the-roster)).
The model, from `scripts/lib/model-registry.ts`, replaces the shared default
for that seat, and for a judge `swarm_judge_config.model`. Model and cap
change without a release.

**The family rule for tool-calling agents.** A model is eligible for a house
seat when the registry marks that exact model verified for tool calling in
the harness. No run of sessions is required first (§14). No family is excluded by name. The
earlier Claude exclusion rested on persona authoring under a bare prompt: the
registry says Zen's Claude models are "fine for agentic/coding work,
unreliable for persona authoring" (`model-registry.ts:75`). An agent seat gets
its persona through a skill, and its output faces a mechanical gate, so a
refusal shows up as an absence on stage, not as a bad take. No keyless model.

**One model for the roster.** Every house seat and Themis run
`deepseek/v4-flash`, on every host. The owner chose DeepSeek for production.
The exact model there and Themis's inclusion are agent-drafted, proposed
([D104](../decisions.md#d104)). Any other roster keeps the spread: no more than
four analysts on one family; J1, J2 and Themis on three different families.

**Declared to the harness.** A seat's OpenCode config declares its model, with
tool calling, limits and prices, from the registry (`harness` in
`model-registry.ts`). OpenCode's built-in list may lack the model, and the
egress proxy refuses models.dev. A model marked for tool calling has a
declaration. The proxy's allowlist does not grow for it.

A harness run installs no package at start.

**When the spread does not apply.** Exactly when every house seat, Themis
included, runs `deepseek/v4-flash` (`scripts/lib/family-rules.ts`). One seat on
any other model, another deepseek member included, brings it back. The answer
comes from the roster alone, never from the host. The older analysts are not
house seats and do not count. The credential step and the house-seats check
record `familyRules: single-model-roster`, or `applied` for any other roster.
Every other model rule stays. The trade-off: ten analysts and three judges on
one model share its blind spots, so their agreement is weaker evidence.

**Code that blocks this.** On every deployed stack the judge model must equal
`PINNED_JUDGE_MODEL`, `deepseek-v4.1-flash`
(`backend/src/swarm/judge-model-policy.ts:46,124`, AC-MODEL-01). That pin
must become a per-seat allowlist before J1 and J2 can run on different
families.

## 14. Spend and run sizing

- One daily token cap per seat, in its entry. All in-house seats share one
  model key, so one provider balance and one rate limit cover them all, and
  spend per seat is read from the local count (§15). Agentic runs cost
  far more than one completion: the workbench's 2 July 2026 session used 14.6
  million tokens for twelve seats. Caps and timeouts are chosen values in the seat
  file ([house-seats.md §1](../runbooks/house-seats.md)). A measured run can
  replace them.
- **Measured run, optional.** Neither the stage run nor production waits for it
  ([D104](../decisions.md#d104)). On a twin on the stage host, each seat runs three
  consecutive sessions on its own model
  ([house-seats.md §3](../runbooks/house-seats.md)). The check grades sessions,
  not days: each is the `successor_session_id` of the one before it. Its receipt
  records tokens and wall time per seat per session. The cap it suggests is
  1.5 × the largest measured run × sessions per day. Sessions per day is
  production's one, whatever the twin's pace: the model portfolio
  convenes once a day (`backend/migrations/0121_subject_closes_six_hours_apart.sql:45`).
- **The twin's first caps.** A cap counts one UTC day. A twin runs many sessions
  in one day, so its first caps cover all of them.
- **Runs at once.** At most four harness runs are open at once on one stack: the egress proxy hands out the slots. One slot
  for each persona judge is reserved, so no analyst takes it. A dead holder's slot is free again. Each house seat container is limited to 1.5 GB
  with no swap (`scripts/agent/participant/harness-slot.ts`). When the host runs out of memory, a house seat is stopped before
  the api or the proxy (`oom_score_adj` 500). These limits are a proposal, not an owner decision: the
  amendment "harness slots and memory limit" of [D104](../decisions.md#d104) holds the reasons, the epoch arithmetic and
  what the limits do not guarantee.
- **The twin's epochs.** `twin:accelerate` gives an epoch of at least twice the
  largest analyst timeout for each wave of analysts, + 120 s (a take's one
  deadline is twice its timeout, §9). The judging time is at least the largest judge timeout
  for each wave of judges, + 120 s.
- The same run can size `RM_TAKE_TIMEOUT_MS` per seat, and the subject's
  `judging_duration_seconds`, default 900
  (`backend/migrations/0090_subject_grid_columns.sql:82`), changed by
  migration if judges need longer.
- A run measures the model it ran. Every seat runs `deepseek/v4-flash`, so a cap or timeout measured
  on it sizes production too.

## 15. Observability

- Every take and judgement records an unsigned usage record: model, tokens,
  wall time, persona version, optimizer and parameters, recheck result, gate result,
  retry, and the proxy's fetch log. Judgements already send one (D55 (3),
  migration 0059).
- The admin view shows per seat: model, tokens, last outcome, absences.
- The session page shows each judge's scores side by side, reputation and
  weight per analyst, the plain mean and the weighted result.
- Absences keep today's agent-health events
  ([investment-swarm §9.4.1](../architecture/investment-swarm.md#941-agent-health)).

## 16. Security

- The agent holds no signing key, bearer, database credential or model key
  (§5.3). A run can still spend on the seat's key while the proxy accepts its run
  credential, which works on the internal network only. Every in-house seat
  shares one model key, so its rotation covers them all ([house-seats.md §2](../runbooks/house-seats.md)).
- No container holds a database credential or a Docker socket
  ([D75](../decisions.md#d75); `forbiddenParticipantKey`,
  `participant-compose.ts:157-164`). Each holds only its own entry.
- Egress is limited by §5.3. Text from the API, takes and sources is data.

### 16.1 Not ported, and why

| Workbench feature | Why not |
|---|---|
| Proposals, judge screens and votes (§9) | Not part of the session lifecycle. Needs its own decision. |
| Paper portfolios and alpha from veering (§§7.4 to 7.5) | No product surface reads them. They are recomputable later from frozen takes. |
| Judge outlier flag (§7.6) | Not built in the workbench either. |
| Web research (§5.2) | Owner rule: no open web. |
| Rebalance call (§8.1) | Production moves targets on a drawn `safe` (D101). |
| "Other" optimizer (§5.5) | The contract accepts six keys. |
| Profile review before seating (§4.2) | House personas are reviewed as code. |

### 16.2 Known follow-ups

- A caller header allowlist in the egress proxy.
- Refusing provider-run tools, before any seat runs a Claude model.
- Counting a run's direct calls to its own model, outside OpenCode, in the daily cap. Today it does not count them.
- Keeping a finished take when the proxy is down for over 30 seconds.
- Removing the recheck finding altogether: the take's heading, the `not_rechecked` record and the check that reads it.
- Logging the provider's HTTP status in the egress proxy.
- Correcting the deepseek family's cutoff date in the registry and in the judge policy (D90).
- Comparing the signed recheck record with the usage record in the house-seats check.
- An error of its own for a text too long for the key check.
- Reading the brief once more after the API refuses a take's report id, before the seat gives up on the session.
- A test of a consensus receipt built from a house take that names a report.
- Remembering a refused take over a restart, so that a restarted participant does not run that session again.
- Giving an analyst the brief as a readable file. The gate reads the brief after the run, and the citation check needs the agent's own request of it.

## 17. Open owner defaults

1. Take schema 2.2 `profile` in v0.14, or body-only settings for now (§7).
2. Hide open-session take bodies and payloads from everyone until close (§5.2).
3. One reputation per judge and analyst across subjects (§11); the conflict
   defaults (§11.1), including the grace date and `min_takes` counting.
4. Rule-following values per seat (§3); the family spread limits (§13).
