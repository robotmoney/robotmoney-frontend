# House seats: provisioning, rotation and the measured run

The twelve house seats are ten analysts and two persona judges (J1, J2). They join Themis, the four seats that predate the
roster, in the in-house source (`swarm_members.in_house`, migration 0150), which the roster migration 0151 fills. Each seat
runs in its own container from its own `credential.json` entry. The design is
[the house swarm seats spec](../technical/house-swarm-seats-spec.md), D103 and D104. This runbook is how an operator seats
them on a host, rotates one, proves them on a twin, and sizes the caps from that run.

Keys never go into the repository, an issue or a log. The seat file below is the only place the twelve Zen keys sit
beside each other, and it is a 0600 file the script reads and never copies.

## 1. Provision the twelve entries

1. Fund twelve Zen keys, one per seat. Choose each seat's model from the registry (`scripts/lib/model-registry.ts`): a
   model verified for tool calling (`toolCalling`), not keyless. At most four analysts share a family. J1, J2 and Themis run
   on three different families.
2. Write the seat file, mode 0600, one object per seat handle that the in-house source holds beyond the four:

   ```json
   { "<handle>": { "modelKey": "...", "model": "<family>/<model>", "persona": "<handle>", "dailyTokenCap": 12000000, "takeTimeoutMs": 900000 } }
   ```

   The first caps are generous: they cover every session a twin runs in one UTC day (section 3). The receipt of the measured
   run replaces them before production.
3. Run the database migration (0151) before seedLiveRoster, because seedLiveRoster first would make 0151 abort. Then run the credential step after the migration that seats the roster:

   ```bash
   bun scripts/release/credentials-init.ts --receipt-dir <dir> --seat-file ~/.config/robotmoney/house-seats.json
   ```

   It reads the roster from the database's in-house source, not from a list in the script. For each seat with no entry it
   writes one: a fresh Ed25519 identity, a placeholder bearer (`unbound-...`), and that seat's own key, model, persona, cap
   and timeout. Every existing entry stays as it is. It refuses, and writes nothing, when the seat file gives two seats one
   key, names an unknown, keyless or not tool-calling-verified model, omits a seat the database holds, puts five analysts on
   one family, or puts two of J1, J2 and Themis on one family. Its output names handles and field names only.
   A second run with the same seat file changes nothing.
4. Rebind every entry onto its public key, which writes each real bearer into its entry:

   ```bash
   bun scripts/prod-init.ts rebind-members --instance <name> --confirm-target <host:port/database>
   ```

5. Boot. Each seat's container gets its own entry and no database credential or Docker socket.

## 2. Rotate one seat without touching another

- A Zen key: edit that seat's `modelKey` in `credential.json`, then restart that seat's container only.
- An identity and bearer: delete that seat's entry and the `house-seats.seated` marker beside the file, then run the credential
  step (section 1, step 3) and the rebind (step 4). The step rewrites the one missing entry. Every other entry is
  values unchanged (the file is re-serialised), and its container is not restarted.
- A model, persona, cap or timeout: edit those fields in that seat's entry. Keep the family spread of section 1.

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

2. Write the twin's credential file. Export `OPENCODE_API_KEY` first: every member that is not a house seat runs on it.

   ```bash
   bun scripts/release/credentials-init.ts --twin --instance house_seats_twin --seat-file ~/.config/robotmoney/house-seats.json
   ```

   It reads the members from the twin, not from `~/.env`. It writes `rehearsal-credential.json`, mode 0600, in the instance's
   state directory (`~/.local/state/robotmoney-smoke/house_seats_twin/`). The file seats every active member, outside members
   included. The house seats take their settings from the seat file, under the refusals of section 1. It never writes `~/.env`,
   the file `RM_CREDENTIALS` names or the `house-seats.seated` marker. It refuses `RM_ENV=prod` and a stack that is not a
   twin. A rerun writes the whole file again, so it also applies a changed seat file. Repeat step 3 after it.
3. Boot again on the same twin with that file. `--spoof-keys` replaces each signing key and bearer. Each house seat keeps its
   own model key, model, persona, cap and timeout.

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
wall time, in whole seconds).

6. Copy each seat's suggested cap into `dailyTokenCap` and its timeout into `takeTimeoutMs`, in the stage host's seat file
   and in production's. Do it before the stage run starts: the run copies the file from the login user's home into the
   stage target's home. For a seat that is already seated, edit its entry in `credential.json` and boot the instance again
   (`bun run smoke --static-port --instance <name>`, with the target file's `bootEnv`). A container restart does not load
   the edit, because the boot renders each participant's settings from `credential.json`.
7. Name the receipt's path and result in the release runbook's `notes`. It is a precondition of the stage go.
8. Stop the twin, which spends inference credits while it runs.

   ```bash
   bun smoke:down --instance house_seats_twin
   ```

On production the same check, with `--origin <url>`, `--sessions 1` and no `--twin`, is a report after the cutover, not a
gate. The release runbook's `notes` give the exact command.

## 4. Seat production

Production needs its own seat file, with production's own Zen keys and the measured caps and timeouts. Run the step after the
migration and before the rebind of section 1:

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
seat file (section 1), the measured run (section 3) and rotation (section 2).

Place each host's seat file before its run starts. The runbook refuses a missing or empty one, on production in the
preflight.

The credential step is gated on the `house-seats.seated` marker beside `credential.json`, so a rerun of the release skips
it. The rebind rotates every entry, and each running participant gets 401 until the rolling boot recreates it.

The seat run is no runner step. Short-epoch checks run on a twin
([release runbooks section 4.4](../technical/release-runbooks.md#44-stage-qa)), `release:precheck` would repeat hours of
paid inference, and the caps it measures must be in the seat file before the stage run starts.
