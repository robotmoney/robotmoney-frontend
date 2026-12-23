# Stage target: production's pre-cutover shape on `rm-frontend-stage-1`

> **Authority.** [D61](../decisions.md) rule 2: the production runbook is
> rehearsed unmodified on stage. Only the target file differs.
> Tool: `scripts/release/stage-target.ts`. Pure parts:
> `scripts/release/stage-target-lib.ts`. The control machine's forward:
> `scripts/release/stage-forward.ts`. Both are tested by
> `scripts/tests/unit/stage-target.test.ts`.

## What it is

The stage target is a copy of production as it stands before the next patch. It lives on
`rm-frontend-stage-1`. The release runner's QA phase runs against it with `bun run release:run --target stage`: stage's
preparation (Q01-lockfile to Q05-scope: the lockfile, the dump, this target, its role passwords, the
scope), then the whole upgrade and the soak as production will run them (Q06-checkout to
Q34-collect-logs), then the release's version checks. Every production step (P and C) has a Q twin
of the same commands. Production skips the Q steps, stage skips the P and C steps, and the
step-list hash is the same for both.

The tool holds no past-upgrade fact (issue 1272). The tag and commit come from production's
`/api/version`; the ledger comes from the dump itself; the stack is booted the production way
from a checkout at that tag. There is no previous commit, no fixed ledger list and no driver
script in `scripts/release/stage-target-lib.ts`; a unit test keeps the exported constants so.

The target file names these fields:

| Field | Stage target | Production |
|---|---|---|
| host | `rm-frontend-stage-1` (user `root`) | `rm-frontend-prod-1` (user `root`) |
| `HOME` | `/root/stage-target` | `/root` |
| checkout | `/root/rm-stage-target` | the release checkout |
| running checkout (built by `up`, not a target field) | `/root/rm-stage-running` at the tag production reports | the previous release's checkout, whatever `/api/version` reports |
| capture checkout | `/root/rm-capture`, owned by the release runner, not by the stage target | the same folder on `rm-frontend-stage-1`: production's backup is taken there |
| instance | `stage_target` | `rm_prod` |
| web port (`webPort`) | 48787 | 48787, the default |
| origin (`publicOrigin`) | `http://127.0.0.1:48787` | `https://robotmoney.network` |
| `RM_ENV` | `stage` | `prod` |

## The host, and how to swap it

**To swap the host, change `host` in `scripts/release/targets/stage.json`.** That is the only place
that names it. The stage tool and the capture host of both targets read it from there. A `capture`
block may still name its own `host`. The new host needs a root login, Docker,
the repository's Bun at `/root/.bun/bin/bun`, a `/root/.env` and the capture checkout. `up` refuses without that Bun: an
older one in `/usr/local/bin` cannot read `bun.lock`. The control machine needs an ssh alias for it.

Production's backup moves with it. The capture steps of a production release (C01-backup to
C03-restore-proof) run on this same host.

**Stage and production both run as root (owner, 2026-12-22).** Both hosts have `/root`, so no user name and no
home folder tells them apart. These checks do:

- A target file refuses when stage names production's host, or production names the stage host.
- Every stage command refuses on a machine that holds `/root/.local/state/robotmoney-smoke/rm_prod`, the state of
  production's stack.
- A stage target refuses a `home` that is the capture home. `/root/.env` on the stage host names production's read
  replica; the stage target's own `.env` names the stage database.
- Host identity (Q07 and P02) compares `~/.env` with `confirmTarget`. Never put an `rm_owner` or an `RM_CREDENTIALS`
  line in the stage host's `/root/.env`: P02 refuses that host because they are absent.

**What shares the host.** The stage target is the only stack on `rm-frontend-stage-1` (owner, 2026-12-23), so it
serves the default port 48787. The host's `cloudflared` service serves that port at `preview.robotmoney-labs.dev`.
Outside visitors can reach a running stage target there. It has its own project, its own database port (25060) and its
own folders. `up` and `down` find containers, networks, volumes and images by its own project, labels and names.
A step that looks for a container on this host must name the instance or the project. It
must never take the first match.

**The port.** `bun smoke --static-port --instance stage_target` pins `webPort` from `stage.json`.
Every other instance pins 48787. The port follows from the instance's name. No environment variable
changes it.

## The origin and the forward

The stage origin is `http://127.0.0.1:48787`. On the stage host that is the site itself. On the
control machine it is an ssh forward to the same port:

- `up` opens the forward after the site is up. It waits until the site answers through it. If it
  cannot open, `up` fails and names the port and the host.
- The forward runs detached. It connects again by itself when the connection drops.
- `down` closes it. It stops the one process it recorded, and that process's ssh. The record is
  `~/.local/state/robotmoney-release/stage-forward.json` (pid and process start). ssh's last
  message is in `stage-forward.log` beside it.
- After a restart of the control machine, open it again:

```bash
bun scripts/release/stage-target.ts forward
```

`up` refuses before it builds anything when another process holds the port on the control machine.
To use a named tunnel later, change `publicOrigin`. No forward is opened for an origin that is not
on loopback.

## What it builds

`bun scripts/release/stage-target.ts up --dump <dir>` runs on the control machine.
It copies itself to the stage host and does the work there over ssh, with stdin closed.
It builds these pieces, in order:

1. **What production runs.** It reads `https://robotmoney.network/api/version` (the
   prod target file's `publicOrigin`) and takes the commit and, when the boot carried one,
   the tag. A body with `+dirty` or `+unknown` refuses.
2. **The running checkout.** `rm-stage-running`, detached at that tag (else that commit),
   with `bun install` in root and backend. It never creates the release checkout:
   P01-checkout clones that one.
   **The port edit.** v0.13.2 and older know only port 48787. When `webPort` is another port, `up` writes that
   port into two files of this checkout: `scripts/stack/ports.ts` and `docker-compose.stage.yml`. So the running checkout is the previous release with one local port
   edit. The release checkout, the code under test, is never edited. The edit is hidden from
   `git status` (`git update-index --skip-worktree`), so `/api/version` still reports production's
   commit and tag, which Q05-scope needs. `up` logs the edit and records it in
   `stage-target.json` (`runningCheckoutPortEdit`). A file with another shape refuses. A release
   that has the per-instance port is left alone.
3. **The database.** One Postgres 18 container, `rm-stage-target-pg`. It listens on
   `172.17.0.1:25060`. Its data lives in the named volume `rm-stage-target-pgdata`.
   It restarts with Docker.
4. **TLS.** The tool makes a self-signed certificate on the host. Every network
   login must use TLS and a password. The container superuser cannot log in over
   the network.
5. **Roles.** The tool reads the roles from the dump's own globals file. It keeps
   every role that is not a superuser, with DigitalOcean's exact attribute line.
   `doadmin` is `LOGIN CREATEROLE CREATEDB`, never a superuser. It holds ADMIN over
   `rm_owner`, `rm_app`, `rm_worker` and `rm_readonly`. `rm_owner` carries
   production's login attribute. The tool generates every password on the host.
   It holds the `doadmin` password in memory for the checks and then drops it:
   doadmin is stored in no file ([D61](../decisions.md), owner 2026-10-08).
6. **The data.** The tool decrypts the dump with the passphrase in the dump
   directory. It restores it with the same pipeline `bun smoke --local dump` uses
   (`restorePipelineArgv` in `scripts/lib/restore-container.ts`). Then it reads the
   restored `schema_migrations` back, in applied order: that list is the dump's own
   ledger, and the only ledger the tool knows.
7. **Owners and grants.** The capture carries no owners and no grants. So the tool
   replays exactly the dump's ledger, in the dump's order, from the running checkout's
   `backend/migrations` in a scratch database, the way the migrate applied them: as
   `doadmin`, with `SET LOCAL ROLE rm_owner` from 0054 on (0053 created the role), then
   `backend/schema/grants.sql` as the migrate reconciles it. A ledger name the running
   checkout lacks refuses (`upPlan` in `stage-target-lib.ts`). It copies the resulting
   owners, grants and default privileges onto the restored copy, compares the two line by
   line and stops on any difference. The identity row is enrolled `rehearsal`.
8. **The checks.** The ledger equals what the replay applied. The `deployment_identity`
   table exists. `doadmin` is not a superuser and holds `CREATEROLE`. Each login role
   connects over TLS from the host. A login without TLS fails. The tool writes no env
   file until every check passes.
9. **`~/.env`.** The file `/root/stage-target/.env` has mode 0600. It
   holds production's key names in production's order: `rm_app`, `rm_worker`,
   `rm_readonly`, `SWARM_SCHEDULES_ENABLED`, `host`, `port`, `database`, `sslmode`,
   `OPENCODE_API_KEY`, `COINGECKO_API_KEY`, plus the `rm_owner` line production's
   `role-passwords` wrote. The two model and data keys come from the stage host's own `~/.env`.
10. **The stack.** From the running checkout, under `env -i` with the stage `HOME`, the
    production boot sequence: the credential file for the in-house members
    (`scripts/release/credentials-init.ts`, fresh stage keys, `RM_CREDENTIALS` appended
    to `~/.env`),
    which seats only the four seats the dump's database holds (the twelve house seats are seated by the release's own
    `credentials-init --seat-file` step after its migrate, [house-seats.md](house-seats.md)), the env rewrite, the service tokens, `bun smoke --static-port --instance
    stage_target`, the rebind of the in-house members onto the stage keys (the dump holds
    production's), and a second boot. Docker keeps the stack running, as on production.
    The boot writes the instance's smoke state under `HOME`, which the release's rolling boot
    (C10-rolling-boot) replaces one service at a time.
    The site answers on `:48787`, and `/api/version` reports the tag and commit.

`bun scripts/release/stage-target.ts status` reports each piece.
`bun scripts/release/stage-target.ts down` removes each piece.
`bun scripts/release/stage-target.ts doadmin` gives the stage `doadmin` a fresh
password and prints it, alone, to stdout, for a pipe into `role-passwords`. It
sets the password through the container's local superuser socket and writes it to
no file. It exists only because the stage database is disposable. Production has
no such command: there the admin types the doadmin password.

## How production runs its stack

Since the v0.6.0 cutover (2026-10-08) production's stack is the one `bun smoke --static-port
--instance rm_prod` booted from the release checkout of the running version, with `HOME=/root`.
Docker keeps it running. Its smoke state lives under `/root/.local/state/robotmoney-smoke/rm_prod/`;
A release never stops it: C10-rolling-boot replaces its services one at a time and keeps website-server up
(release policy §4.7).
`/api/version` reports the commit and, for a boot at a tag, the tag. No tmux session drives it.

## Rebuild it for each rehearsal

The release runbook's first QA steps rebuild the target, so QA is one command (policy section 4.4):

```bash
bun run release:run --target stage --go <stage go>
```

- **Q02-dump** (`stage-target dump`) reuses the newest dump on the stage host that is at most 24 hours old
  (manifest `capturedAt`) and logs which one and its age. With none, it captures a new dump from
  production's read replica as `rm_readonly`, with the capture checkout's `bun smoke:capture`,
  into a new `~/rm-backup-prod-*` directory. A dump with no readable or a future `capturedAt` is
  never reused. The release's own C01-backup
  still captures a new backup during the run.
- **Q03-stage-up** (`stage-target up --dump newest --replace`) rebuilds the target from the
  newest dump, which is the one Q02 used.
- **Q04-role-passwords** (`stage-target doadmin | bun run role-passwords --target stage --doadmin-stdin`) sets
  the role passwords, the same precondition production runs before its release. It keeps the
  working runtime lines, makes `rm_owner` LOGIN, generates its password and writes the
  `rm_owner` line into the stage `~/.env`. A rerun keeps every role.

Stage has no preflight and no cutover: the QA run is every Q step. Read
`bun scripts/release/stage-target.ts status` when something looks wrong.

`up` refuses a dump older than 24 hours. `up` refuses when any piece already exists,
unless `--replace` is given. `--replace` runs `down` first. `down` stops the instance's
stack with `bun smoke:down`, then removes its containers, networks, volumes and images, the
Postgres container, the volume, the running checkout `rm-stage-running`, the release checkout
`rm-stage-target` and the target `HOME`. It never touches `/root` itself, the stage host's own `/root/.env`,
the capture checkout `/root/rm-capture`, other checkouts, a twin or the dump directories.

The capture checkout belongs to the release runner, for both targets. Its P04-capture-checkout
clones it when it is missing. `up` never creates it. `down` refuses to remove it, or
any folder holding it (`removalRefusal` in `stage-target-lib.ts`). See
the capture checkout convention (`CAPTURE_CHECKOUT` in `scripts/release/target.ts`).

A full `up` takes about 15 minutes. The restore takes about 3. The image build and the
two boots take most of the rest.

## What differs from production, and why

| Difference | Why |
|---|---|
| The certificate is self-signed. | No CA signs a stage container. Production's `~/.env` says `sslmode = require`, which does not verify the certificate either. |
| `host` is `172.17.0.1`, an address, not a hostname. | The containers and the host both reach the bridge address. No tool adds a DNS name to a host. |
| No DigitalOcean pooler, no replica, no `_dodb` or `postgres` superuser. | The release path uses the direct port only. The capture keeps reading production's own replica. The platform superusers belong to DigitalOcean. |
| Per-role settings and extension parameter grants (`pgaudit.*`, `anon.*`) are left out. | Those extensions do not exist in the stock image. |
| Owners and grants come from a replay of the dump's ledger, then the grants reconcile. | The capture is taken with `--no-owner --no-privileges`. The tool never reads production's catalog. The migrate reconciles `grants.sql` at the end of every run, so the replay ends the same way. Any grant made on production by hand is not reproduced. |
| Extensions are owned by the container superuser. | `pg_restore` creates them. DigitalOcean's are owned by the role that created them. |
| `defaultdb` is owned by `doadmin`. | This is DigitalOcean's default. It was not read from production. |
| The stage host's `/etc/environment` is left alone. | Production's exports a `doadmin` `DATABASE_URL`; stage's exports nothing. Every release step runs under `env -i`, so neither host's login environment reaches a command. |
| The in-house members run on stage keys. | The dump holds production's member keys; `up` writes a fresh credential file and rebinds the in-house members onto it, so the stage agents can file. |
| `stage-target doadmin` prints a doadmin password. | The stage database is disposable. Production has no such command; its admin types the password at `role-passwords`' hidden prompt. |
| The model key is the stage host's own key. | No production secret leaves production. |
| The container has 1 GB of shared memory and the stage host's CPUs and memory. | Production's managed primary is sized by DigitalOcean. |
