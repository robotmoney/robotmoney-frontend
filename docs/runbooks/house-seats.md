# House seats: provisioning, rotation and the measured run

The twelve house seats are ten analysts and two persona judges (J1, J2). They join Themis, the four seats that predate the
roster, in the in-house source (`swarm_members.in_house`, migration 0150), which the roster migration 0151 fills. Each seat
runs in its own container from its own `credential.json` entry. The design is
[the house swarm seats spec](../technical/house-swarm-seats-spec.md), D103 and D104. This runbook is how an operator seats
them on a host, rotates one, proves them on a twin, and sizes the caps from that run.

Every in-house seat, the four older ones included, runs on one shared model key. It sits in the `modelKey` field of each
`credential.json` entry. Keys never go into the repository, an issue or a log. The seat file below holds no key. It is a 0600
file the script reads and never copies.

## 1. Provision the twelve entries

1. Choose each seat's model from the registry (`scripts/lib/model-registry.ts`): a model verified for tool calling
   (`toolCalling`), not keyless. At most four analysts share a family. J1, J2 and Themis run on three different families.
2. Write the seat file, mode 0600, one object per seat handle that the in-house source holds beyond the four:

   ```json
   { "<handle>": { "model": "<family>/<model>", "persona": "<handle>", "dailyTokenCap": 12000000, "takeTimeoutMs": 900000 } }
   ```

   The first caps are generous: they cover every session a twin runs in one UTC day (section 3). The receipt of the measured
   run replaces them before production.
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

5. Boot. Each seat's container gets its own entry and no database credential or Docker socket.

## 2. Rotate one seat without touching another

- An identity and bearer: delete that seat's entry and the `house-seats.seated` marker beside the file, then run the credential
  step (section 1, step 3) and the rebind (step 4), and boot the instance again. The step rewrites the one missing entry
  and keeps every other entry's values. The rebind then writes a new bearer for every entry, so each running participant
  gets 401 until the boot recreates it.
- A model, persona, cap or timeout: edit those fields in that seat's entry, then boot the instance again. Keep the family
  spread of section 1.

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

   The boot renders each participant's env file, and compose recreates each container whose env changed. A plain container
   restart does not read the new key.

## 3. Prove the seats and size the caps on a twin

A seat with no measured run does not go to production (spec section 14). The proof is three consecutive model portfolio
sessions on the seats' own models (D104 item 8). They need not be three days. They run on a twin: a throwaway copy of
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

   It reads the house seats' take timeouts. The epoch is at least twice the largest analyst timeout plus 120 seconds, because
   the runner may run a take twice. The judging time is at least the largest judge timeout plus 120 seconds. With 900000 ms
   timeouts that is 1920 and 1020 seconds. A shorter `--epoch` or `--judging` refuses and names the minimum.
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
wall time, in whole seconds). Before production, copy each seat's suggested cap into `dailyTokenCap` and its timeout into
`takeTimeoutMs` in the production seat file. For a seat that is already seated, edit its entry in `credential.json` and
restart its container.

On production the same check, with `--origin <url>` and no `--twin`, is a report after the cutover, not a gate.

## 4. Seat production

Production needs its own seat file, with the measured caps and timeouts and no key. The house seats take the key production's
existing entries carry. Before the cutover, count the distinct model keys in the credential file. Run this from the
repository root on the host. Like the credential step, it reads the path from the `RM_CREDENTIALS` line of `~/.env`, never
from the shell, and takes `~/.config/robotmoney/credential.json` when there is no such line. It only reads, and it prints
only the number:

```bash
bun -e 'import { homeEnvFilePath, loadEnvFile } from "./scripts/lib/env-role.ts"; import { defaultCredentialPath } from "./scripts/release/credentials-init.ts"; try { const home = process.env.HOME; const path = (loadEnvFile(homeEnvFilePath(home))?.RM_CREDENTIALS ?? "").trim() || defaultCredentialPath(home); const f = JSON.parse(require("fs").readFileSync(path, "utf8")); console.log(new Set([...Object.values(f.agents), ...Object.values(f.judges)].map((e) => e.modelKey)).size) } catch { console.error("The credential file cannot be read as a roster. No key was counted."); process.exit(1) }'
```

A file it cannot read or parse prints a fixed message with no value from the file, and the command exits 1.

The answer must be 1. With any other answer the step refuses: put one key in every entry first (section 2). Then run the step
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

## 5. The release's step entries

These entries parse under the runner's own step parser (`parseStep`). They live here until the release's runbook file exists.
Then they go into it with `added: v0.14.0`, and this document points at them. The credential step runs once: it is gated on
the marker the credential step leaves beside `credential.json` once every house seat has an entry. The check is the stage-only
observation. It runs against the twin of section 3, on the stage host, once three sessions have published there. All three
entries are `onlyFor: stage`. The production steps belong to the release's runbook file.

```yaml house-seats-steps
- id: "Q18d-house-seats-credentials"
  standing: ["SC.5"]
  host: "target"
  phase: "qa"
  added: "v0.14.0"
  description: "Seat the house seats' credential.json entries (issue 1918): one entry per in-house seat with none, each with its own identity, placeholder bearer, model, persona, cap and timeout from the 0600 seat file, on the model key the existing entries share; every existing entry keeps its values unchanged (the file is re-serialised). Skipped once the house-seats marker exists. Handles and field names only"
  cmds:
    - ["bun", "scripts/release/credentials-init.ts", "--receipt-dir", "{home}/.local/state/robotmoney-release/{target}/{runTs}", "--seat-file", "{home}/.config/robotmoney/house-seats.json", "--instance", "{instance}", "--confirm-target", "{confirmTarget}"]
  expectExit: 0
  receipts:
    - {"dir": "{home}/.local/state/robotmoney-release/{target}/{runTs}", "pattern": "credentials-init.json", "required": true}
  irreversible: false
  onlyFor: "stage"
  gateAbsent: "{home}/.config/robotmoney/house-seats.seated"
  after: ["Q18-migrate"]
- id: "Q21a-house-seats-rebind"
  standing: ["SC.5"]
  host: "target"
  phase: "qa"
  added: "v0.14.0"
  description: "Rebind every credential.json entry onto its public key and write the bearer the API returns into it (prod-init rebind-members), so the house seats' containers can authenticate at the rolling boot"
  cmds:
    - ["bun", "scripts/prod-init.ts", "rebind-members", "--instance", "{instance}", "--confirm-target", "{confirmTarget}"]
  expectExit: 0
  receipts:
    - {"dir": "{home}/.local/state/robotmoney-smoke/{instance}/prod-init", "pattern": "rebind-members-*.json", "required": true}
  irreversible: false
  onlyFor: "stage"
  after: ["Q21-tokens", "Q18d-house-seats-credentials"]
- id: "Q48-house-seats"
  standing: ["SV.7"]
  host: "target"
  phase: "qa"
  added: "v0.14.0"
  description: "The twelve house seats work and the measured run is recorded (issue 1918): over the last three consecutive model portfolio sessions of the accelerated twin house_seats_twin each is published with a drawn judgement, every analyst filed an accepted take with the five view fields, a tool call, the brief and /optimizers reads, a recheck result and a passed final gate, J1, J2 and Themis scored every take on time on three families, the result is reputation-weighted-v1 with a schema 1.1 receipt that recomputes, and every seat stayed under its daily cap. Reads only. Its receipt sizes each seat's cap and timeout"
  cmds:
    - ["bun", "scripts/release/version-check.ts", "--release", "{release}", "--check", "house-seats", "--instance", "house_seats_twin", "--twin", "--credentials", "{home}/.local/state/robotmoney-smoke/house_seats_twin/rehearsal-credential.json", "--run", "{runTs}", "--receipt-dir", "{home}/.local/state/robotmoney-release/{target}/{runTs}"]
  expectExit: 0
  receipts:
    - {"dir": "{home}/.local/state/robotmoney-release/{target}/{runTs}", "pattern": "version-check-house-seats.json", "required": true}
  irreversible: false
  onlyFor: "stage"
  after: ["Q23-ready", "Q24c-site-check"]
  maxMinutes: 5
```
