# Web serving architecture

This document specifies how the website is built, served, released and rolled back. It states what the system must
do. It does not describe the current implementation or the work to reach this state.

## 1. Purpose

The site hosts dapp surfaces: pages where a visitor connects a wallet and signs transactions. On such a page the
JavaScript we serve decides what the visitor signs. A changed file can move a visitor's funds. The web deployment
is therefore held to the same standard as the backend.

Three goals follow:

1. **Traceable.** What production serves traces back to one reviewed commit.
2. **Tamper-evident.** No person and no script can change the served files after they are checked.
3. **Reversible.** A bad release is undone by one command with a known target.

## 2. Requirements

| Id | Requirement |
|---|---|
| R1 | Each web release is one signed, versioned bundle |
| R2 | The bundle is built and signed on the control machine, never on a serving host |
| R3 | The served files live inside the serving container. There is no host mount |
| R4 | A container is static. Nothing is copied into it after it starts |
| R5 | A container maps to exactly one web version, readable from the container |
| R6 | One container role serves the site, proxies the API and holds the public port |
| R7 | One external server component. No second proxy or web server |
| R8 | A release needs no change to the Cloudflare tunnel |
| R9 | A new image is checked before it takes traffic |
| R10 | A failed check after the swap reverts to the previous image |
| R11 | A swap may drop requests for a short, measured gap, and at no other time |
| R12 | The web server caches no API response. The API caches its own answers |
| R13 | Stage and production deploy the same bundle bytes |
| R14 | An agent runs every release step from a runbook. No step needs a person on a host |

## 3. Components

```
control machine (release commit)     serving host
┌──────────────────────┐            ┌───────────────────────────────────────┐
│ assemble the site    │            │ verify signature + digest + apiRange  │
│ pack the bundle      │  bundle    │ build the image (bundle baked in)     │
│ digest + sign        │ ─────────► │ pre-check a copy on a spare port      │
│ send over SSH        │            │ swap the container on the public port │
└──────────────────────┘            │ check the public site, revert if bad  │
                                    └───────────────────────────────────────┘

Cloudflare tunnel ─► website-server (one container, immutable)
                       ├─ static files, from the baked bundle
                       ├─ headers and routes, from the platform's server config
                       ├─ /api/, /health, /version ─► api
                       └─ maintenance answer when the api is down
```

### 3.1 The bundle

- One file per web release: `robotmoney-web-<version>-<commit>.tar.gz`.
- Its content is the output of `scripts/static-assembly.sh` for the release commit.
- It is deterministic. Packing the same tree twice gives the same bytes.
- It carries `version.json`, which names the version, the commit and the `apiRange`. The file name matches it.
- It carries a manifest, `.rm-bundle-manifest.json`, that lists every other file with its sha256.
- It is built on the control machine, the machine every release runs from.
- It has a sha256 digest and a signature.
- Its digest is the file `<bundle>.sha256`, which names the tarball's sha256 and its file name.
- The signature is `<bundle>.sha256.sig`, an SSH signature over the digest file made with an ed25519 key
  (`ssh-keygen -Y sign`) in the namespace `robotmoney-web-bundle@v1`. That namespace is used only for web
  bundles. A signature in any other namespace fails verification.
- `scripts/lib/web-bundle.ts` packs, signs and verifies a bundle. Verification writes nothing unless the name,
  the digest, the signature, the manifest and `version.json` all check out.
- The private key is held on the control machine and nowhere else. It signs bundles and does nothing else.
- The public key is committed to the repository as `website-server/allowed-signers`. Each line in it is scoped
  to `robotmoney-web-bundle@v1`. A host verifies a bundle against that file only (`ssh-keygen -Y verify`).
- A host's allowed-signers file comes from the platform release the host runs. A web release never sends or
  changes it. A key is added, replaced or removed only by a platform release.
- It reaches a host from the control machine over SSH.
- CI builds, signs and deploys nothing. It runs the checks that gate a release commit.
- It is built for the release commit before stage runs (R13).
- The `web-vA.B.C` release carries the bundle, its digest and its signature.

What the signature proves: the bytes a host serves are the bytes the control machine signed, and they did not
change in transit or at rest. What it does not prove: that the control machine itself is honest. The control
machine holds both the signing key and the deploy access, so it is the root of trust for a release.

### 3.2 The image and the container

- The `website-server` image is the platform's server image plus exactly one verified bundle.
- The server image holds the server and its config. It belongs to the platform release the host runs.
- The image carries no Bun or Node runtime.
- The base image is pinned by digest.
- The container has no volume.
- The container's root filesystem is read-only. The server's scratch paths are in-memory mounts.
- The container runs as a non-root user, with every capability dropped and no privilege escalation.
- The container's labels name the web tag, the commit, the bundle digest and the platform commit of the server
  image (R5).
- The served root of a running container never differs from its image (R4).
- The container listens on port 8080 and holds the published origin port.

The server image is built from `website-server/Dockerfile.caddy`. It holds Caddy, the Caddyfile, the
allowed-signers file and the bundle verifier `website-server/verify-bundle.sh`. The `website-server` image is
built from `website-server/Dockerfile.bundle`. Its build stage runs that verifier against the server image's
allowed-signers file before any bundle file reaches the final image. The run flags are in
`docker-compose.website-image.yml`. The labels are `robotmoney.web.tag`, `robotmoney.web.commit`,
`robotmoney.web.bundle-sha256` and `robotmoney.web.server-commit`. The served root is `/srv/web/current`. The
maintenance file is read from `/srv/maintenance`, an in-memory mount outside the served root.

### 3.3 The server

The server is Caddy 2.10.2, with its admin API and automatic HTTPS turned off. The web serving P2 spike (issue
1625, 2026-11-13) chose it: the image built from `website-server/Dockerfile.caddy` passes the route and header
table (`scripts/tests/support/website-routes-table.ts`) unchanged. It does so with no Bun or Node binary, a
read-only root, tmpfs scratch paths (`/config`, `/data`), every capability dropped and a non-root user. That image
is 38,438,442 bytes in the PR's integration CI run, as `docker image inspect` reports it. The size varies by a few bytes per build. The server trusts `CF-Connecting-IP` from the
same peers as today's nginx: loopback, the host's private ranges and Cloudflare's published ranges.

Caddy sends the security headers on every answer: pages, assets, 404s, proxied answers and maintenance answers.
The table checks them on page answers only, as nginx sends them today, and
`scripts/tests/integration/website-server-routes.test.ts` checks the other answers against the Caddy image.

It has these duties and no others:

| Duty | Rule |
|---|---|
| Static files | Serve the bundle's files |
| Fallback | A path with no file extension falls back to its `index.html`, then to `_shell.html` |
| Missing asset | A path with a file extension and no file answers 404, never the shell |
| Cache headers | HTML answers `Cache-Control: no-cache`. Assets answer the value in `static-asset-cache.md` |
| Security headers | CSP, `Permissions-Policy`, `Referrer-Policy` and `X-Content-Type-Options` on every answer |
| Page-scoped CSP | A dapp page may carry a wider CSP. Every other page keeps the default |
| API proxy | `/api/`, `/health` and `/version` go to the API with the original Host header |
| Client identity | `X-Client-IP` and `CF-Connecting-IP` are set on every proxied request. A caller-sent value is replaced |
| Maintenance | With the API down, `/api/status/maintenance` answers the maintenance body. Other `/api/` paths answer 503 JSON with `Retry-After: 60` |
| Compression | The server does not compress. The Cloudflare edge does |
| Health | The container health check reads `/` on port 8080 |

The server config belongs to the platform. A bundle holds site files only, never a header or a route rule. A
change to a header, such as a dapp page's CSP, is a platform release.

Scripts load only from our own origin, and a third-party library is vendored into the bundle. Two exceptions
apply to every page, dapp pages included: `'unsafe-eval'`, which Alpine needs, and Cloudflare's challenge script
(`https://challenges.cloudflare.com`). No other script source is allowed.

### 3.4 The API cache boundary

The web server stores no API response (R12). The API caches its public analytics answers in process:

- The store is keyed by request URL and has a fixed memory cap.
- Identical requests that arrive together share one database query.
- An entry is never served past the `max-age` its route set.
- Every answer carries `X-Cache-Status` with `HIT` or `MISS`.
- The store is empty after every API start, so no answer outlives the code that computed it.

## 4. Release and rollback

`bun smoke:web` is the one command that changes what a host serves. It runs on the control machine and drives
the host over SSH. One run holds the host's deployment lock, so two runs never overlap. For a named bundle it
runs these steps in order:

1. Verify the signature, the digest and `version.json`. Refuse a bundle whose `apiRange` excludes the running API.
2. Build the image.
3. Pre-check. Create a copy of the image the way the final container is created and start it on a spare loopback
   port, while the old container keeps serving. Time its cold start, from `docker start` to the first good answer.
   Run the full live check set against it: the route and header table, `/version.json` naming the release, the
   bundle's sha256 on the container's labels, the API reached through the server's proxy, and the healthcheck
   command. Kill the copy. Refuse, without touching the old container, when the cold start plus the retire bound
   (step 4) would not fit in the gap limit (§4.1).
4. Retire the old container: SIGTERM, then a forced stop after one second. Start the new container, created
   beforehand, on the public port.
5. Check that `/version.json`, read through the public origin, names the release, and repeat the full live check
   set of step 3 against the public port.
6. If step 4 or 5 fails, start the previous container on the public port and exit non-zero.
7. If step 5 passes, keep the previous image as the rollback target.

`bun smoke:web --rollback` refuses a previous image whose `apiRange` excludes the running API. Otherwise it
runs steps 3 to 5 with the previous image, and retires the serving container the same way as step 4.

Rules:

- A bundle that fails step 1 or step 3 never reaches the public port, and the old container is not stopped.
- The pre-check copy is a valid check because it is the same image, with the same Caddyfile, baked bundle and
  run flags (read-only root, user, dropped capabilities, tmpfs), healthcheck, log settings and networks as the
  container that will serve. It differs in four things: the published port (a spare loopback port), the name, no
  compose or instance labels and network aliases (so the host still runs one `website-server`), and no restart
  policy. It cannot prove that the public port binds (a port conflict, a dangling docker-proxy). Step 6 answers
  that risk: the old container is started again at once.
- A host always holds exactly one previous image: the image that served before the last swap, whatever caused
  that swap. A release is refused when there is none.
- The first-rollout rule. A host's first swap replaces nginx, so it has no previous image. Until one swap from a
  site image to a site image succeeds, the nginx container that served before the first swap is the rollback
  target. The first swap keeps it, stopped, as `<its name>-first-rollout`. A forced failure of the first swap
  starts it again. `--rollback` starts it again, with its own image and its own `web/` mount, and the site image
  becomes the one previous image. The next swap from a site image to a site image removes it, and the normal
  one-previous-image rule applies.
- A container that restarts, or a host that reboots, serves the same image again.
- A platform boot (`bun smoke`) starts `website-server` from the image `-current` names, and never builds one. A
  running one is kept as it is. A host with no `-current` image runs nginx, as before its first swap.
- Any signed bundle can be deployed again by name. That is how a host returns to a version older than its
  previous image.
- Every run writes a receipt: the bundle digest, the old and new container ids, each check's result and the gap.
- A web release restarts no backend service and writes no database row.
- A web release installs no dependency on a serving host. It needs Docker and OpenSSH there, and nothing else.

`bun smoke:web --host <ssh-dest> --instance <name> --bundle <file or web-vA.B.C> --server-image <ref>` runs these
steps, and `--rollback` in place of `--bundle` runs the rollback. The logic is the image mode of
`scripts/lib/website-release.ts`. `scripts/lib/website-host.ts` sends every host command over one SSH connection
and reads host ports through an SSH forward. The host lock is a Docker network named
`robotmoney-web-lock-<instance>`. The image tags `robotmoney-website:<instance>-current` and `-previous` name the
serving image and the one previous image. The site image is built from the server image's id, pinned by the tag
`robotmoney-website-server-pin:<id>`. The receipt is `web-image/<instance>/receipt.json` under the control
machine's state root, and each receipt is also a line of `journal.jsonl` beside it. An active `maintenance.json`
is carried into the container that serves after a swap or a rollback.

Step 4's stop and start, and step 6's start of the old container, each run as one host command whose body ignores
a dropped SSH link. Every error after the stop goes through step 6. A failed run never removes the image
`-current` or `-previous` names. `--rollback` on a host where nothing runs starts the stopped container that
`-current` names, or else the first-rollout container.

### 4.0 Recovering by hand

Use these only when `bun smoke:web` cannot finish its own revert. Run them on the serving host. `<i>` is the
instance (for example `rm_prod`), `<name>` is the serving container's name (`<project>-website-server-1`).

See the state first:

```
docker ps -a --filter label=robotmoney.instance=<i> --filter label=com.docker.compose.service=website-server \
  --format '{{.ID}}  {{.Names}}  {{.Image}}  {{.Status}}'
docker ps -a --filter 'name=^robotmoney-web-check-<i>-'
docker network ls --filter name=robotmoney-web-lock-<i>
```

The names a run creates: the new container is `<name>-next-<6 hex>` until step 7 renames it to `<name>`. The old
container is parked as `<name>-old-<6 hex>` during step 7. The nginx container a first rollout keeps is
`<name>-first-rollout`. The pre-check container is `robotmoney-web-check-<i>-<8 hex>`. The receipt of the last
run is `<state root>/web-image/<i>/receipt.json` on the control machine (`~/.local/state/robotmoney-smoke/` unless
`RM_SMOKE_STATE_ROOT` is set), with `journal.jsonl` beside it. It names the old and new container ids.

a. The control machine was lost after the new container started (the old one is stopped, the receipt and the
   tags are stale). Step 7 had not run, so the old container still exists under its own name. Put it back:

   ```
   docker stop --signal SIGTERM -t 1 <next-container-id>
   docker start <old-container-id>
   curl -fsS http://127.0.0.1:<public-port>/version.json
   docker rm -f <next-container-id>
   ```

   Then run `bun smoke:web ... --bundle <web-vA.B.C>` again by name. If step 7 had half run (the old container is
   named `<name>-old-<6 hex>`), the same commands apply with that container, and `docker rename <old-container-id>
   <name>` after the new one is gone. Do not retag images by hand: the next run sets `-current` and `-previous`.

b. A failed revert, so nothing serves. Start the container that served last. `bun smoke:web --host <h> --instance
   <i> --rollback --origin <url>` does this by itself when nothing runs: it starts the stopped container that
   `robotmoney-website:<i>-current` names, or else the `-first-rollout` one. By hand:

   ```
   docker start <old-container-id>        # from the listing above: the stopped one that served last
   docker rename <old-container-id> <name>   # only if it was parked as <name>-old-... or <name>-first-rollout
   ```

   Check `/version.json` on the public port. If the old container will not start, start the new one the same way,
   or redeploy a signed bundle by name once any website-server runs.

c. An orphaned pre-check container (a run died between its create and its kill). It holds no public port and
   serves nothing. Remove it. The next run does this by itself, for its own instance only:

   ```
   docker rm -f $(docker ps -aq --filter 'name=^robotmoney-web-check-<i>-[0-9a-f]{8}$')
   ```

A stale host lock (`robotmoney-web-lock-<i>`) blocks a new run for 30 minutes. After that the next run takes it
over. To clear it sooner, once no `smoke:web` runs: `docker network rm robotmoney-web-lock-<i>`.

### 4.1 The gap

Docker gives a published port to one container at a time, and the cloudflared origin does not change (R8), so the
new container cannot serve real traffic while the old one holds the port. Between step 4's stop and start nothing
listens, so requests fail. API calls fail in that gap too, because the same container proxies them. This is
accepted (R11). Step 3 moves everything else out of the gap: the new container is proven on a spare port first.

- The retire is bounded. A graceful stop that waits for open connections would hold the port while nothing
  serves: nginx's own stop signal is SIGQUIT, which closes its listeners at once and then waits for every open
  connection, and the first production rollout waited the whole 10 s of `docker stop -t 10` for one event stream.
  The swap sends SIGTERM (nginx's fast shutdown, Caddy's graceful one) and docker forces the stop after one
  second. The Caddyfile sets `grace_period 500ms`, so a Caddy closes held streams and exits by itself inside that
  second.
- The least gap is the old container's exit (at most the one-second bound, a few hundred milliseconds when
  nothing is held), plus the new container's start and first answer (the cold start step 3 measured).
  Step 3 refuses a swap whose measured cold start plus the one-second bound exceeds the limit below. The retire
  needs `docker stop --signal` (Docker 25): a run reads the host's Docker version first, records it in the
  receipt and refuses an older one before anything is created or stopped. The stop's own error text reaches the
  failure message.

- The gap runs from the stop of the old container to the first good answer from the new one on the public port.
- The gap is measured on every swap and recorded in the receipt, in milliseconds.
- A gap over three seconds fails the release.
- A failed request outside the gap fails the release.
- A rollback has its own gap, under the same limit.

### 4.2 A breaking platform cutover

A platform release that declares a maintenance window stops every service except `website-server`
(`bun smoke:down --keep-web`, issue 1501). During the window the site keeps answering 200 on `/` and
`/version.json`. The API answers the maintenance JSON: `/api/status/maintenance` serves `maintenance.json`, and
every other `/api/` path gets a 503 maintenance body with `Retry-After: 60`. A visitor never gets a 502. The
release probe grade fails any non-200 site answer inside the window, and fails a window in which no answer
announced the active maintenance window. The one exception is a swap's own gap (§4.1): a site step inside the
window, such as Q24-site or C12-site, may drop requests for the gap its `bun smoke:web` receipt recorded, and
for no longer.

## 5. The runbook

Releases are run by an agent from a runbook. The rules are in [release-runbooks.md](./release-runbooks.md). This
design depends on these:

- **An agent executes every step.** The operator gives one recorded go before the run. Everything runs from the
  control machine over SSH.
- **The runbook is a YAML step list.** Each step has an id, a command, an expected exit and receipts. A run keeps a
  journal. A rerun continues at the first step that is not done.
- **Stage first, with the same steps.** Production runs what stage passed, unchanged.
- **A check with no tool is a gap.** A gap is closed by a pull request to the runbook, never by a hand-run command.
- **A failure reverts by a step.** The runbook names the rollback command. No step relies on judgement.

Every part of this design is therefore a command with a pass or fail answer and a receipt.

### 5.1 Web content release steps

The web content runbook is `scripts/release/runbooks/web-content.yaml`, run by `bun run release:web`.

| Step | What it does |
|---|---|
| W01-preflight | Checks each named commit is eligible. Reads the running container's labels and the previous image. Refuses with no rollback target: no running `website-server`, which the swap keeps as the rollback target (§4) |
| W02-branch | Pushes the release commit to `web/releases-A.B.x` as a fast-forward |
| W03-gate | The web client checks and the end-to-end checks pass on the release commit. The runner then packs and signs the bundle on the control machine |
| W04-stage-up | Brings the stage target up at production's running commit, from a fresh production dump. Deploys production's serving bundle there by name, so stage holds a previous image before W05 |
| W05-stage-deploy | Sends the bundle to stage and runs `bun smoke:web` with it |
| W06-stage-check | Runs the live check against the stage origin. Records a pass for the bundle digest |
| W07-tag | Pushes the tag `web-vA.B.C`. The tag is never moved or deleted |
| W08-tag-guard | The tag rule passes for the tag |
| W09-host-ready | Confirms the production host holds the server image, the allowed-signers file and a rollback target: a running `website-server`, which the swap keeps as the rollback target (§4). It installs nothing |
| W10-deploy | Refuses a bundle whose digest is not the stage-passed digest. Sends it to production and runs `bun smoke:web` with it |
| W11-live-check | Runs the live check against the public origin. On a failure it runs `bun smoke:web --rollback` and exits non-zero |
| W12-release | Publishes the release notes with the bundle, its digest and its signature |
| W13-backport | Opens the backport PR to main with the release branch commits main lacks (usually the version) |

No step from W07 on writes unless a stage pass is recorded for the same bundle digest.

On a host's first rollout no signed bundle serves yet: nginx serves. The first-rollout rule of §4 applies: the
swap keeps the nginx container, stopped, as `<its name>-first-rollout`, and that container is the rollback
target, not an image. W01 and W09 accept a running nginx `website-server` for that reason. W04 then deploys
nothing by name: stage's W05 swap keeps stage's nginx container the same way, as production's W10 does. W11's
`--rollback` starts that container again, and `-current` is untagged, so a platform boot runs nginx. After a
swap from a site image to a site image the host holds a previous image, and every later release follows the
table as written.

The runbook names the host's server image `robotmoney-website-server:<instance>`, which the platform release
builds. The steps run `bun smoke:web` from the control machine with `--host` and `--origin`, so step 5 of §4
reads the public origin. The platform's site steps (Q24-site, C12-site) run it with `--bundle serving`: the
bundle the instance serves now, by the web tag its labels name (§5.3).

A platform release that declares `web: release` runs the same work as steps of the kitchen-sink template
(release-runbooks.md §5), through `scripts/release/platform-bundle.ts`:

| Step | What it does | Web content twin |
|---|---|---|
| Q13a/P08a-site-bundle | Stage: applies the web version rule, then packs and signs the bundle at the QA commit on the control machine. Production: builds nothing, refuses any bundle but the stage-passed one | W03 |
| C06a-web-tag | Production only: creates `web/releases-A.B.x` at the rc commit, pushes `web-vA.B.C` there and waits for its guard | W02, W07, W08 |
| Q24b/C12b-site-bundle-deploy | Re-reads the bundle's digest, then runs `bun smoke:web` with it. Stage records the digest it deployed | W05, W10 |
| Q24c/C12c-site-check | Runs the live check's checks 1 to 5 (§5.2), retrying a thrown or 5xx read up to 3 times within 60 s. On a failure it runs `bun smoke:web --rollback` only when the running website-server's labels name this bundle's tag and sha256, else refuses and leaves the site as it is; it exits non-zero either way | W06, W11 |
| C12d-web-release | Production only: publishes the GitHub release with the bundle, its digest and its signature, never latest | W12 |

### 5.2 The live check

W06 and W11 run the same check:

1. `/version.json` names the release's version and commit.
2. The running container's labels equal the bundle's tag, commit and digest. Its healthcheck, which the swap
   carries over from the container compose started, reports healthy.
3. Every served file equals its entry in the bundle's manifest, by sha256, read upstream of Cloudflare: on the
   `website-server` container's own loopback port on the host, reached over ssh, not through the public
   address (owner, 2026-11-15). Cloudflare's edge rewrites some answers: its Managed robots.txt prepends a
   block to `/robots.txt`, and its email obfuscation rewrites any email address in an HTML page. So the site
   carries no email address in its pages, and its `robots.txt` carries Cloudflare's block itself. A release's
   stage run also compares every file through the public address, with an explicit exception for
   `/robots.txt` only (v0.9.0 Q41a-web-bundle-edge); any other difference there fails it. The platform
   release's version check does the upstream read (v0.9.0 Q41/C29-web-bundle), and so does a platform
   release's own bundle check (Q24c/C12c-site-check), with the same reader (`scripts/release/web-served.ts`).
   The web content runner's W06 and W11 (`servedProblems` in `scripts/release/web-release-lib.ts`) still read
   the public origin until they are changed to match.
4. The route and header table passes through the origin, including each dapp page's CSP. A web release leaves
   every header unchanged.
5. Every sitemap route answers 200.
6. The `api` and worker container ids and `/api/version` are unchanged. A platform release's own bundle check
   (Q24c/C12c-site-check) runs checks 1 to 5 only: it restarts the backend on purpose.

### 5.3 Platform releases

- A platform release keeps the bundle the host serves, unless its runbook names a signed bundle to deploy.
- A bundle a platform release names passes that release's own stage run, by digest, before production gets it.
  The release runbook names it with `web: release` (release-runbooks.md §5): Q13a-site-bundle builds and signs it
  at the QA commit, Q24b-site-bundle-deploy deploys it after the rolling boot and records its digest in
  `stage-deploy.json`, and Q24c-site-check runs the live check. On production P08a-site-bundle refuses any other
  bytes, and refuses these unless that stage run recorded Q24c-site-check `ok` (an accepted failure is not a
  pass) and the stage instance's image journal shows no rollback of the web version, C12b-site-bundle-deploy deploys them, C12c-site-check runs the live check, and C06a-web-tag and
  C12d-web-release tag `web-vA.B.C` at the rc commit and publish it. Under `web: serving` (or no key) these steps
  are recorded skipped and the site steps keep the serving bundle.
- A platform release that changes the server image rebuilds `website-server` with the bundle already serving,
  by the same swap and the same checks: `bun smoke:web --bundle <the serving web-vA.B.C> --server-image <new>`.
  The same bundle on the same server image is unchanged. On another server image it is rebuilt and swapped in.
- Every change to the site goes through `bun smoke:web`.
- A probe runs around every swap. Its grade excuses exactly the gap in the release receipt: a failed site
  answer asked inside a gap that a `bun smoke:web` receipt on the control machine recorded during the probe's
  window passes, and any other failed answer fails the release.
- In a declared maintenance window the grade requires the maintenance answer, and fails any other failure.
- The log verdict classifies the server's access log in its own format.

### 5.4 Faults and the checks that catch them

| Fault | Check | Where |
|---|---|---|
| The bundle changed after it was signed | Signature and digest | `smoke:web` step 1 |
| The site needs a newer API than the host runs | `apiRange` against `/api/version` | `smoke:web` step 1 |
| The image serves wrong routes or headers | Full live check set on the pre-check copy | `smoke:web` step 3 |
| A CSP change blocks a dapp page | Header table through the origin | Live check 4 |
| The host serves bytes that differ from the release | Served bytes against the manifest | Live check 3 |
| The running container is not the released version | Labels against the bundle digest | Live check 2 |
| Stage and production got different bytes | Stage pass recorded by digest | W06, W10 |
| The swap takes too long | Gap limit of three seconds | `smoke:web` step 4 |
| Requests fail outside the swap | Probe grade | Probe |
| A web release restarted the backend | Container ids unchanged | Live check 6 |
| The public site is broken after the swap | Automatic rollback, non-zero exit | `smoke:web` step 6, W11 |
| A file in the container changed after start | Read-only root filesystem. Served bytes against the manifest | Container, live check 3 |

## 6. Design rationale

| Choice | Reason |
|---|---|
| One container role, not a front door plus web containers | One role is simpler to run and to reason about. The cost is the gap, which is short |
| A swap, not a copy into a running container | A container must map to one version (R5) |
| A measured gap, not zero downtime | Zero downtime needs a second component that holds the port, or a change to the tunnel or the host firewall |
| Server config belongs to the platform | Headers and routes are a security boundary. They take the full platform rehearsal |
| A platform release keeps the serving bundle | The site ships on its own schedule. A platform release must not undo a web release |
| The API owns its cache | Caching is the API's business logic. A cache in the web server can outlive a deploy and serve old answers |
| Build on the control machine, not on the host | A dependency install must not run beside live services, and stage and production must get the same bytes |
| SSH signatures with an ed25519 key | OpenSSH is already on the control machine and every host, so signing adds no component |
| Sign on the control machine, not in CI | The control machine already holds release authority. CI holds no signing key and no deploy credential |

## 7. Deferred review

- **Script policy on dapp pages.** Dapp pages keep the two script exceptions in section 3.3. Whether a page that
  signs transactions should forbid `eval` and every third-party script is reviewed once the wallet kit's needs
  are known.

## 8. Related

- `docs/decisions.md` D54 (the site is its own release unit), D61 (agent-executed releases), D70, D81 (the web
  release line)
- `docs/technical/static-asset-cache.md` (cache layers and header values)
- `docs/technical/release-runbooks.md` (release rules and the web content release)
- `docs/technical/smoke-production-spec.md` (`bun smoke:web`)
