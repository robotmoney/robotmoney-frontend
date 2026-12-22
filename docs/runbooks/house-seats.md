# House seats: provisioning, rotation and the measured run

The twelve house seats are ten analysts and two persona judges (J1, J2). They join Themis, the four seats that predate the
roster, in the in-house source (`swarm_members.in_house`, migration 0150), which the roster migration 0151 fills. Each seat
runs in its own container from its own `credential.json` entry. The design is
[the house swarm seats spec](../technical/house-swarm-seats-spec.md), D103 and D104. This runbook is how an operator seats
them on a host, rotates one, and sizes the caps from the stage run.

Keys never go into the repository, an issue or a log. The seat file below is the only place the twelve Zen keys sit
beside each other, and it is a 0600 file the script reads and never copies.

## 1. Provision the twelve entries

1. Fund twelve Zen keys, one per seat. Choose each seat's model from the registry (`scripts/lib/model-registry.ts`): a
   model verified for tool calling (`toolCalling`), not keyless. At most four analysts share a family. J1, J2 and Themis run
   on three different families.
2. Write the seat file, mode 0600, one object per seat handle that the in-house source holds beyond the four:

   ```json
   { "<handle>": { "modelKey": "...", "model": "<family>/<model>", "persona": "<handle>", "dailyTokenCap": 3000000, "takeTimeoutMs": 900000 } }
   ```

   The first caps are generous. The receipt of the measured run (section 3) replaces them before production.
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

## 3. Set the caps from the measured run

A seat with no measured run does not go to production (spec section 14). The measured run is the release's stage
run: three consecutive daily model portfolio sessions on the seats' own models. Then run the check:

```bash
bun scripts/release/version-check.ts --release v0.14.0 --check house-seats --instance <name> --origin <url> --run <run-ts> --receipt-dir <dir>
```

Add `--sessions 1` to read only the newest session. The check is read only: the database as `rm_readonly`, the public
origin and the handles, models and caps in `credential.json`. It exits 0 only with no problem, and every problem names the seat
and the session date. Its receipt, `version-check-house-seats.json`, holds per seat and session the model, tokens, wall
time, tool calls, retries and recheck result, and per seat the largest run, the suggested daily cap (1.5 times the largest run
times sessions per day) and the suggested take timeout (1.5 times the largest wall time, in whole seconds). Copy each seat's
suggested cap into `dailyTokenCap` and its timeout into `takeTimeoutMs` in `credential.json`, then restart that seat's container.
On production the same check is a report after the cutover, not a gate.

## 4. The release's step entries

These entries parse under the runner's own step parser (`parseStep`). They live here until the release's runbook file exists.
Then they go into it with `added: v0.14.0`, and this document points at them. The credential step runs once: it is gated on
the marker the credential step leaves beside `credential.json` once every house seat has an entry. The check is the stage-only
observation. It runs once three daily sessions have published after READY.

```yaml house-seats-steps
- id: "Q18d-house-seats-credentials"
  standing: ["SC.5"]
  host: "target"
  phase: "qa"
  added: "v0.14.0"
  description: "Seat the house seats' credential.json entries (issue 1918): one entry per in-house seat with none, each with its own identity, placeholder bearer, Zen key, model, persona, cap and timeout from the 0600 seat file; every existing entry keeps its values unchanged (the file is re-serialised). Skipped once the house-seats marker exists. Handles and field names only"
  cmds:
    - ["bun", "scripts/release/credentials-init.ts", "--receipt-dir", "{home}/.local/state/robotmoney-release/{target}/{runTs}", "--seat-file", "{home}/.config/robotmoney/house-seats.json", "--instance", "{instance}"]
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
  description: "The twelve house seats work and the measured run is recorded (issue 1918): over the last three consecutive daily model portfolio sessions each is published with a drawn judgement, every analyst filed an accepted take with the five view fields, a tool call, the brief and /optimizers reads, a recheck result and a passed final gate, J1, J2 and Themis scored every take on time on three families, the result is reputation-weighted-v1 with a schema 1.1 receipt that recomputes, and every seat stayed under its daily cap. Reads only. Its receipt sizes each seat's cap and timeout"
  cmds:
    - ["bun", "scripts/release/version-check.ts", "--release", "{release}", "--check", "house-seats", "--instance", "{instance}", "--origin", "{publicOrigin}", "--run", "{runTs}", "--receipt-dir", "{home}/.local/state/robotmoney-release/{target}/{runTs}"]
  expectExit: 0
  receipts:
    - {"dir": "{home}/.local/state/robotmoney-release/{target}/{runTs}", "pattern": "version-check-house-seats.json", "required": true}
  irreversible: false
  onlyFor: "stage"
  notBefore: {"afterStep": "Q23-ready", "hours": 72}
  after: ["Q23-ready", "Q24c-site-check"]
  maxMinutes: 5
```
