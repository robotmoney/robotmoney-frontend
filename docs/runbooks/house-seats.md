# House seats: provisioning, rotation and the optional twin run

The twelve house seats are ten analysts and two persona judges (J1, J2). They join Themis, the four seats that predate the
roster, in the in-house source (`swarm_members.in_house`, migration 0150), which the roster migration 0151 fills. Each seat
runs in its own container from its own `credential.json` entry. The design is
[the house swarm seats spec](../technical/house-swarm-seats-spec.md), D103 and D104. This runbook is how an operator seats
them on a host and rotates one. It also holds an optional tool: a twin run that checks the seats and measures their spend.

Every in-house seat, the four older ones included, runs on one shared model key. It sits in the `modelKey` field of each
`credential.json` entry. The boot gives a house seat's key to the egress proxy, never to the seat's container. Keys never go into the repository, an issue or a log. The seat file below holds no key. It is a 0600
file the script reads and never copies.

## 1. Provision the twelve entries

1. Choose each seat's model from the registry (`scripts/lib/model-registry.ts`): a model verified for tool calling
   (`toolCalling`), not keyless. The roster runs whole on `deepseek/v4-flash`, Themis included, on every host. The owner
   chose DeepSeek for production (2026-12-22). The exact model there and Themis's inclusion are proposed
   ([D104](../decisions.md#d104)). Any other roster keeps two family rules: at most four analysts share a family, and J1, J2 and Themis run on
   three different families.
2. Write the seat file, mode 0600, one object per seat handle that the in-house source holds beyond the four:

   ```json
   {
     "<analyst handle>": { "model": "deepseek/v4-flash", "persona": "<analyst handle>", "dailyTokenCap": 12000000, "takeTimeoutMs": 900000 },
     "<judge handle>": { "model": "deepseek/v4-flash", "persona": "<judge handle>", "dailyTokenCap": 12000000, "takeTimeoutMs": 780000 }
   }
   ```

   A judge's timeout is 780000 or less: with 120 seconds more it must fit the 900 seconds of judging time (section 3).

   These caps and timeouts are operator choices, on production too. They are not measured over full sessions.
   For comparison with the cap of 12000000 tokens a day, the workbench's session of 2 July 2026 used about 1.2 million tokens a
   seat. That session predates takes written in sections and judges that read each take as a file, and both add model calls, so
   a seat's use today is not known. Production's model portfolio convenes once a day. The judge's timeout comes from the judging time. The analyst's 900000 fits production's day: ten analysts on two slots,
   each run twice, take 2.5 hours. An optional twin run (section 3) can replace these values with measured ones.
3. Run the database migration (0151) before seedLiveRoster, because seedLiveRoster first would make 0151 abort. Then run the credential step after the migration that seats the roster:

   ```bash
   bun scripts/release/credentials-init.ts --receipt-dir <dir> --seat-file ~/.config/robotmoney/house-seats.json
   ```

   It reads the roster from the database's in-house source, not from a list in the script. For each seat with no entry it
   writes one: a fresh Ed25519 identity, a placeholder bearer (`unbound-...`), the shared model key, and that seat's own
   model, persona, cap and timeout. Every existing entry stays as it is. It refuses, and writes nothing, when the seat file
   still has a `modelKey`, names an unknown, keyless or not tool-calling-verified model, omits a seat the database holds,
   puts five analysts on one family, or puts two of J1, J2 and Themis on one family. Its output names handles and field
   names only.

   **The single-model roster.** The two family rules do not apply when every house seat and Themis run exactly
   `deepseek/v4-flash`. The host does not matter. One seat on any other model, another deepseek member included, brings both
   rules back. A Themis entry with no `model` runs `deepseek/v4-flash`. athena, noop-analyst and robot-money are not house
   seats, so their models do not count. The credential step, the boot and the house-seats check ask the same question
   (`scripts/lib/family-rules.ts`). The receipts of the step and the check record `familyRules: single-model-roster`, or
   `applied` for any other roster. Every other rule stays: tool calling, no keyless model, persona, cap and timeout.

   A second run with the same seat file changes nothing.

   The shared key has one source for each case:

   | Run | Source |
   |---|---|
   | `credential.json` exists and lacks house seats | The `modelKey` its existing entries carry. An `OPENCODE_API_KEY` in `~/.env` or the process environment is ignored |
   | No `credential.json` yet, on a new non-production host | The `OPENCODE_API_KEY` line in `~/.env` |
   | `--twin` (section 3) | `OPENCODE_API_KEY` in the process environment |

   When a seat must be added and the existing entries carry more than one key, the step refuses, writes nothing and names the
   handles that share each key. Put one key in every entry first (section 2).
4. Rebind every entry onto its public key, which writes each real bearer into its entry:

   ```bash
   bun scripts/prod-init.ts rebind-members --instance <name> --confirm-target <host:port/database>
   ```

   The rebind also sets the login keys of the four older seats again and gives each a new token. The owner accepted
   the login keys of the twelve new seats and of these four ([D66](../decisions.md#d66) item 5).

5. Boot. Each seat's container gets its own entry and no database credential or Docker socket.

## 2. Rotate one seat without touching another

- An identity and bearer: delete that seat's entry and the `house-seats.seated` marker beside the file, then run the credential
  step (section 1, step 3) and the rebind (step 4), and boot the instance again. The step rewrites the one missing entry
  and leaves every other entry's values unchanged (the file is re-serialised). The rebind then writes a new bearer for every entry, so each running participant
  gets 401 until the boot recreates it.
- A model, persona, cap or timeout: edit those fields in that seat's entry, then boot the instance again. Keep the
  roster single-model, or keep the family rules of section 1.

The boot command is step 3 of the next section. A plain container restart loads none of these changes.

### Rotate the shared model key

The model key belongs to no single seat. A leaked or revoked key affects every in-house seat, so its rotation covers
them all.

1. Set the new key as `modelKey` in every entry of `credential.json`, under both `agents` and `judges`. Keep the file at mode
   0600.
2. Run the key count of section 4. It must print 1.
3. Boot the instance again, with the host's `RM_ENV`:

   ```bash
   bun run smoke --static-port --instance <name>
   ```

   The boot renders each env file, and compose recreates each container whose env changed. For a new key those are the egress
   proxy, which holds the house seats' key, and the four seats that predate the roster. A house seat holds no key and is not
   recreated. A house run that is open when the proxy restarts is lost and tried again. A plain container restart does not
   read the new key.

## 3. Optional: check the seats and size the caps on a twin

This run is optional. Neither the stage run nor production waits for it. The owner decided it on 2026-12-23: "you don't need
the 6.6 hour test, that's confabulated" ([D104](../decisions.md#d104)). Use it when you want a measurement. It grades three
consecutive model portfolio sessions on the seats' own models. A cap or a timeout measured on one model sizes only a seat that runs that
model: a run on `deepseek/v4-flash` sizes production too, whose seats all run it. The sessions need not be three days. They run on a twin: a throwaway copy of
production on the stage host, with accelerated sessions. The stage target keeps production's epochs. Every session spends
real inference credits.

The twin has its own instance name, `house_seats_twin` here. Run every command with `RM_ENV=stage`. Use a dump captured for
this run ([release runbooks section 4.3](../technical/release-runbooks.md#43-backup-restore-proof-and-dumps)).

1. Boot the twin with an explicit empty roster file. `--migrate` applies migration 0151, which seats the twelve members. The
   empty roster starts no participant.

   ```bash
   echo '{ "agents": {}, "judges": {} }' > <empty roster file>
   bun smoke --local dump --migrate --instance house_seats_twin --credentials <empty roster file>
   ```

2. Write the twin's credential file. Export `OPENCODE_API_KEY` first: every member of the twin runs on it, and
   the step refuses without it.

   ```bash
   bun scripts/release/credentials-init.ts --twin --instance house_seats_twin --seat-file ~/.config/robotmoney/house-seats.json
   ```

   It reads the members from the twin, not from `~/.env`. It writes `rehearsal-credential.json`, mode 0600, in the instance's
   state directory (`~/.local/state/robotmoney-smoke/house_seats_twin/`). The file seats every active member, outside members
   included. The house seats take their settings from the seat file, under the refusals of section 1. It never writes `~/.env`,
   the file `RM_CREDENTIALS` names or the `house-seats.seated` marker. It refuses `RM_ENV=prod` and a stack that is not a
   twin. A rerun writes the whole file again, so it also applies a changed seat file. Repeat step 3 after it.
3. Boot again on the same twin with that file. `--spoof-keys` replaces each signing key and bearer. Every member keeps
   the shared model key, and each house seat keeps its own model, persona, cap and timeout.

   ```bash
   bun smoke --local dump --reuse --spoof-keys --instance house_seats_twin --credentials ~/.local/state/robotmoney-smoke/house_seats_twin/rehearsal-credential.json
   ```

   A roster file that names some active members and not all of them refuses.
4. Accelerate the sessions.

   ```bash
   bun run twin:accelerate --instance house_seats_twin
   ```

   At most four seats run at once, two of the four places are the judges', and a seat that waits logs `waiting for a harness slot`.
   So ten analysts run in five waves. The epoch is at least twice the largest analyst timeout per wave plus 120 seconds,
   because the runner may run a take twice. The judging time is at least the largest judge timeout plus 120 seconds. With
   900000 ms for analysts and 780000 ms for judges that is 9120 and 900 seconds, so three sessions take about eight hours. A shorter `--epoch` or
   `--judging` refuses and names the minimum.
5. Wait until three model portfolio sessions have published. A window that was already about to close at step 4 stays short.
   If the seats missed that session, wait for one more. Then run the check:

   ```bash
   bun scripts/release/version-check.ts --release v0.14.0 --check house-seats --instance house_seats_twin --twin --credentials ~/.local/state/robotmoney-smoke/house_seats_twin/rehearsal-credential.json --run <run-ts> --receipt-dir <dir>
   ```

**The first caps cover the whole day.** A cap counts one UTC day. On a twin a seat runs many sessions in one day, on every
active subject, not only the model portfolio. A seat at its cap files nothing until the next day, and the check fails. So the
first cap must cover every session the twin runs that day. The example in section 1 allows more than three large runs. Raise
it when the twin runs longer.

`--twin` reads the named instance's own twin as `rm_readonly`, and its api on its live local port. It never falls back to
`~/.env`. The check is read only. It grades the newest published model portfolio session and the ones right before it, three
in all. `--sessions 1` grades only the newest. Each session must be the successor of the one before it. The session still
open is reported and not graded. It exits 0 only with no problem. Every problem about a session names the session id, with its
date beside it.

Its receipt, `version-check-house-seats.json`, holds per seat and session the model, tokens, wall time, tool calls, retries
and recheck result, the number of sessions on each UTC day, and per seat the largest run, the suggested daily cap (1.5 times
the largest run times one session a day, which is production's pace) and the suggested take timeout (1.5 times the largest
wall time, in whole seconds). `rechecks` counts each session's recheck results with their reasons. Every one is
`not_rechecked`, because no house analyst rechecks the regime ([D104](../decisions.md#d104)).
That fails nothing. A take with no recheck record fails. `familyRules` is `single-model-roster` when every graded take and
judgement ran `deepseek/v4-flash`, else `applied`.

6. Copy each seat's suggested cap into `dailyTokenCap` and its timeout into `takeTimeoutMs`, in the stage host's seat file.
   Copy them into production's seat file too, which names the same model. Do it before the stage run starts: the run copies the file from the login user's home into the
   stage target's home. For a seat that is already seated, edit its entry in `credential.json` and boot the instance again
   (`bun run smoke --static-port --instance <name>`, with the target file's `bootEnv`). A container restart does not load
   the edit, because the boot renders each participant's settings from `credential.json`.
7. Stop the twin before any stage run starts. The slot limit is per stack, so a twin beside the stage stack doubles the runs
   open on the host, and it spends inference credits while it runs.

   ```bash
   bun smoke:down --instance house_seats_twin
   ```

**Judge times against production.** This holds with or without a twin run. Read production's judging time as `rm_readonly`:

```sql
SELECT judging_duration_seconds FROM swarm_subjects WHERE id = 'robotmoney-allocation';
```

The largest judge timeout plus 120 seconds must fit in it. The default is 900 seconds, so a judge timeout above 780 seconds
does not fit. The runner then cuts a late judge run to the time left, and a run with too little time files nothing. Lower the
timeout, or raise `judging_duration_seconds` by migration before the cutover. After a twin run, the receipt's rows for J1 and
J2 give each judge run's wall time: a lower timeout should still hold 1.5 times the largest.

**Where waits and memory kills show.** An analyst that waits for a slot logs `waiting for a harness slot for <session>` in its own
container's log. A waiting judge shows only in the `egress-proxy` container's log, as `"slot":"waiting"` with its member id. A run that lost its slot logs `the run lost its harness slot and was killed`. A run stopped by the 1.5 GB
limit shows in the seat's log as a crashed run with no draft. The host's kernel log gives the cause:

```bash
journalctl -k --since "<start of the run>" | grep -i "out of memory"
```

**Where a refused model call shows.** The `egress-proxy` container logs one line per call. A line with `"egress":"refuse"` is
the proxy's own refusal, and its `reason` says why. A line with `"egress":"allow"` says only that the proxy sent the call on.
It does not hold the provider's answer. An `allow` line followed by `the agent harness exited 1:` with nothing after it in the
seat's log can mean that the provider refused the call or could not be reached. The tool call command of section 4 prints the
provider's HTTP status for the key.

On production the same check, with `--origin <url>`, `--sessions 1` and no `--twin`, is a report after the cutover, not a
gate. The release runbook's `notes` give the exact command.

## 4. Seat production

Production needs its own seat file, with each seat's cap and timeout (section 1) and no key. The house seats take the key production's
existing entries carry. Make the three checks below after a green preflight and before the cutover run, in the release checkout
on the production host. The cutover run migrates (C05-migrate) before it reads the file or the key, so a wrong one found later
stops a half-done release.

**The seat file.** It checks the file's form, that it names exactly the twelve house seats, and that each model is eligible. It
prints the number of seats, or each problem by handle and field. A handle it does not know is given by its position:

```bash
bun -e 'import { readSeatFile, seatFileProblems } from "./scripts/release/credentials-init.ts"; import { HOUSE_SEATS } from "./scripts/release/version-checks/v0.14.0/house-roster.ts"; const r = readSeatFile(`${process.env.HOME}/.config/robotmoney/house-seats.json`); const problems = "problems" in r ? r.problems : seatFileProblems(HOUSE_SEATS.map((s) => ({ ...s, status: "active" })), r.seats); console.log(problems.length > 0 || "problems" in r ? problems.join("\n") : `${Object.keys(r.seats).length} seats`); process.exit(problems.length > 0 ? 1 : 0)'
```

The answer must be `12 seats`. Fix a named model or handle first: lines about one model family can follow from it. The credential step later compares the handles with the database.

**The key count.** Count the distinct model keys in the credential file. Run this from the
repository root on the host. Like the credential step, it reads the path from the `RM_CREDENTIALS` line of `~/.env`, never
from the shell, and takes `~/.config/robotmoney/credential.json` when there is no such line. It only reads, and it prints
only the number:

```bash
bun -e 'import { homeEnvFilePath, loadEnvFile } from "./scripts/lib/env-role.ts"; import { defaultCredentialPath } from "./scripts/release/credentials-init.ts"; try { const home = process.env.HOME; const path = (loadEnvFile(homeEnvFilePath(home))?.RM_CREDENTIALS ?? "").trim() || defaultCredentialPath(home); const f = JSON.parse(require("fs").readFileSync(path, "utf8")); console.log(new Set([...Object.values(f.agents), ...Object.values(f.judges)].map((e) => e.modelKey)).size) } catch { console.error("The credential file cannot be read as a roster. No key was counted."); process.exit(1) }'
```

A file it cannot read or parse prints a fixed message with no value from the file, and the command exits 1.

The answer must be 1. With any other answer the step refuses: put one key in every entry first (section 2).

**One tool call on that key.** It makes one small paid call to `deepseek/v4-flash` with the first entry's key. It prints the
HTTP status and whether the model called the tool, never the key or the provider's text:

```bash
bun -e 'import { homeEnvFilePath, loadEnvFile } from "./scripts/lib/env-role.ts"; import { HOUSE_ROSTER_MODEL, resolveAgentModel, ZEN_PREFIX } from "./scripts/lib/model-registry.ts"; import { ZEN_API_BASE_URL } from "./scripts/lib/opencode-key.ts"; import { defaultCredentialPath } from "./scripts/release/credentials-init.ts"; try { const home = process.env.HOME; const path = (loadEnvFile(homeEnvFilePath(home))?.RM_CREDENTIALS ?? "").trim() || defaultCredentialPath(home); const key = Object.values(JSON.parse(require("fs").readFileSync(path, "utf8")).agents)[0].modelKey; const r = await fetch(`${ZEN_API_BASE_URL}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ model: resolveAgentModel({ AGENT_MODEL: HOUSE_ROSTER_MODEL }).slice(ZEN_PREFIX.length), messages: [{ role: "user", content: "Call the tool ping." }], tools: [{ type: "function", function: { name: "ping", description: "Answers pong.", parameters: { type: "object", properties: {} } } }] }), signal: AbortSignal.timeout(60000) }); const called = r.ok && ((await r.json()).choices?.[0]?.message?.tool_calls?.length ?? 0) > 0; console.log(`HTTP ${r.status}, tool call: ${called ? "yes" : "no"}`); process.exitCode = called ? 0 : 1 } catch { console.error("The call did not complete. No key is shown."); process.exitCode = 1 }'
```

The answer must be `HTTP 200, tool call: yes`. With any other answer do not cut over: the key, its balance or the model does not
work.

Then run the step
after the migration and before the rebind of section 1:

```bash
RM_ENV=prod \
bun scripts/release/credentials-init.ts --receipt-dir <dir> --seat-file ~/.config/robotmoney/house-seats.json --instance rm_prod --confirm-target <host:port/database>
```

A run is a production run when `RM_ENV` is `prod`, the database's `deployment_identity` is `production`, or the instance is
`rm_prod`. Signals that disagree refuse. `--confirm-target` must equal the target `~/.env` resolves to, exactly. A missing or
wrong one refuses, and the credential file, `~/.env` and the marker stay as they are. The credential file `RM_CREDENTIALS`
names must exist already. The step only adds the house seats it lacks. Each existing entry keeps its values. A second run
changes nothing. A stage run needs no confirmation, and one that is given must match.

## 5. The release runbook runs these steps

The v0.14.0 release runbook, [`v0.14.0.yaml`](../../scripts/release/runbooks/releases/v0.14.0.yaml), holds the step
entries: the seat file, the credential step, the rebind before the rolling boot, and the `house-roster` check after
READY. An operator runs none of them by hand in a release. This document holds what comes before and after them: the
seat file (section 1), rotation (section 2) and the optional twin run (section 3).

Place each host's seat file before its run starts. The runbook refuses a missing or empty one, on production in the
preflight.

The credential step is gated on the `house-seats.seated` marker beside `credential.json`, so a rerun of the release skips
it. The rebind rotates every entry, and each running participant gets 401 until the rolling boot recreates it.

The twin run of section 3 is optional and no runner step. Short-epoch checks run on a twin
([release runbooks section 4.4](../technical/release-runbooks.md#44-stage-qa)), and `release:precheck` would repeat hours of
paid inference.
