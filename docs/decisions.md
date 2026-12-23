# Decisions

The significant architecture decisions for this rebuild, with the reasoning and
the alternatives that were rejected. Newest decisions can supersede older ones;
each entry stands on its own. See [architecture.md](./architecture.md) for how the
pieces fit together.

---

## D1 — Clean rewrite, drop React/Next.js

**Decision.** Rebuild robotmoney.net from scratch rather than refactor the
existing Next.js 16 / React 19 app.

**Why.** The old site had accreted many surfaces and a fragmented data layer
(committed CSV/JSON via 16 GitHub Actions crons, Upstash Redis, GitHub-as-DB). We
want a lean foundation and only two feature areas carried forward.

**Scope.** Preserve the marketing UI; cherry-pick the **regime/research** views
(the regime classifier + its regime-family research signals) and the **Investment
Committee**. Out of scope: allocation / vault / wallet dashboards, generative-art
visualizations, blog/media, other editorial pages. **Superseded in part by D15,
D16, and D17**: the `/allocation` page's vault-economics slice (TVL, share price,
adapters, 7-day APY) and the prop-wallet valuation feed (live holdings +
history) are each brought into scope with a live Base RPC pipeline, and D17
then retired the last baked literals (buybacks, token metrics, wallet sleeves)
the same way — nothing of this exclusion remains a static port.

---

## D2 — Buildless: no ahead-of-time transpile/compile/bundle

**Decision.** The browser does all the work at runtime; only evergreen browsers
are supported. No bundler, JSX, SFC compilation, TypeScript build, or Tailwind
compile.

**Allowed.** `<script type="module">`, import maps, prebuilt CDN library files,
and Bun's runtime TypeScript execution on the backend (no build artifact).

**Why.** Maximum simplicity and longevity; the source you write is the source that
runs. Eliminates build tooling and its maintenance.

---

## D3 — Alpine.js as the interactivity layer (not React/Lit/etc.)

**Decision.** Use **Alpine.js**, loaded as a single classic CDN `<script>`, for
all reactivity and binding, on plain HTML.

**Why.** HTML-first: markup stays as HTML and Alpine sprinkles behavior via
attributes (`x-data`, `x-for`, `@click`). No build, browser-native, mature.

**Alternatives rejected.**
- **Lit** — a real component engine and buildless-capable, but its model is "JS
  that emits HTML" (`html\`…\`` template literals). We want to author HTML directly.
- **dagger.js** — closest to the buildless ideal philosophically, but v0.9,
  single-maintainer; too immature to anchor a production site.
- **Vue/petite-vue** — viable, but Alpine fits the "HTML + sprinkles" shape best.
- **React/Preact** — require a build/JSX; ruled out by D1/D2.

---

## D4 — Single-page app (SPA), not multi-page (MPA)

**Decision.** One shell (`index.html`) + a small client-side history-API router;
routes map to HTML partial files under `frontend/public/views/` fetched into
`<main>`.

**Why.** Cleanly removes cross-page duplication of the nav/footer (rendered once
in the shell). The usual SPA downsides don't apply here:
- **SEO** — modern crawlers (Googlebot) execute JS and index client-rendered
  content, so indexing is a wash.
- **Social link previews** — these *would* favor MPA (unfurlers don't run JS), but
  per-link previews are not needed for this project.

**Alternatives rejected.** Static MPA (one HTML file per route) — would give
per-route social previews and instant first paint, but reintroduces shared-chrome
duplication; not worth it given previews don't matter here.

---

## D5 — No Web Components

**Decision.** Forbidden. No custom elements / `<template>`-based components.

**Why.** Their only real benefit here was reusing the nav/footer across pages —
which the SPA shell (D4) already solves by rendering chrome once. Lifecycle needs
(e.g. tearing down the hero's p5 sketch on view change) are handled by Alpine's
`init()` / `destroy()`. Removing them keeps one composition model (HTML + Alpine).

---

## D6 — Hand-written CSS, drop Tailwind

**Decision.** Author our own CSS (`tokens.css`, `design-system.css`,
`components.css`); no Tailwind.

**Why.** Tailwind needs a compile step to generate utility CSS, which violates D2.
The original `globals.css` design system (tokens, keyframes, utilities like
`text-gradient`/`glow`/`grid-pattern`/`prose-rm`) ports over verbatim; the only new
work is replacing utility-class soup with semantic classes during the markup port.

**Alternatives rejected.** Tailwind browser CDN (dev-only, FOUC, runtime cost);
one-shot Tailwind compile (adds a CSS build step).

---

## D7 — Libraries as plain CDN files (not a transpiling CDN)

**Decision.** Load Alpine, chart.js (+ datalabels), and p5 as **prebuilt files
from jsDelivr** (classic `<script>` globals / UMD).

**Why.** They run as-is in the browser; no transpiling service (e.g. esm.sh) and
no import map are needed. Keeps the runtime dependency to plain static files.

---

## D8 — One Postgres, run in Docker (not Supabase)

> **Environment selection superseded by D47.** The one-Postgres principle
> remains. The old `ephemeral`/`smoke`/`prod` mode selection and volume rules
> below describe the earlier implementation; use the adopted
> [smoke production spec](technical/smoke-production-spec.md) for target
> policy, identity, and local database modes.

**Decision.** Consolidate comments (was Upstash), committee (was GitHub-as-DB),
and dashboard data (was committed CSV/JSON) into a single Postgres owned by the
backend. CI and local rehearsal may use Docker; production uses a managed
Postgres cluster. The adopted deployment design defines target selection and
identity checks.

**Why.** One datastore, owned by the backend, portable across environments. Self-
hosted fits the single-box deployment (D11). Supabase was rejected to avoid a
third-party platform dependency and to keep the analytics backend self-contained.

---

## D9 — Custom Postgres-backed task queue (not GitHub Actions cron / pg_cron)

**Decision.** Rebuild the data pipeline as `jobs` / `job_schedules` / `job_runs`
tables plus a worker (claim loop with `FOR UPDATE SKIP LOCKED`, scheduler with
dedupe-key exactly-once enqueue, reaper for crashed jobs).

**Why.** Durable, observable, idempotent (upsert on natural keys), and concurrency-
safe — owned by us, portable, not tied to GitHub or a Postgres extension.

---

## D10 — Split-ready `frontend/` + `backend/` + `contract/`

**Decision.** Three top-level dirs in one repo now; designed to split into two
repos later (`git filter-repo`) with no source edits. The only coupling is the
HTTP API + the `contract` package (route paths + DTO types). Frontend is HTTP-only.

**Why.** Clean separation of the frontend from the analytics backend, with a
single versioned seam (the contract) that makes the eventual split mechanical.

---

## D11 — Single box, no reverse proxy

> **Deployment lifecycle superseded by D47.** D13 records production's
> vendor-split topology; D29 records the static `website-server` boundary.
> This entry preserves the no-reverse-proxy decision, not smoke commands or
> service boot behavior.

**Decision.** The application services can run on one host with host-based DNS
routing and no application-level reverse proxy. API and static frontend assets
may be separate services while remaining same-origin within each surface.

**Why.** Avoid adding routing software where the DNS/service boundaries already
provide the required separation. Production placement is described by D13 and
current deployment requirements by the [smoke production spec](technical/smoke-production-spec.md).
## D12 — Bun for the backend (not Node + a framework)

**Decision.** Run the backend on **Bun** with `Bun.serve` — no HTTP framework. Bun
executes the TypeScript sources directly; static files are served via `Bun.file`.

**Why.** Bun runs `.ts` with no build (satisfies D2), and `Bun.serve` covers both
API routing and static serving on its own, so a framework (Hono) and a separate
static server are unnecessary. Fewer dependencies, one runtime.

---

## D13 — Vendor-split tiered topology: Cloudflare (DNS+observability) + DO (compute+storage), surfaces on subdomains

**Decision.** For **production**, deploy `robotmoney.net` with a clean separation
of concerns across both **tiers** and **vendors**, with **no routing software
anywhere**. The full map is
[architecture.md § Network topology](architecture/network-topology.md#network-topology--dns-origins--vendors):

- **Cloudflare — DNS + observability only.** Authoritative DNS, proxied TLS/DDoS,
  and monitoring (Health Checks, analytics, Logpush). Configuration, not code — no
  Worker, no proxy.
- **DigitalOcean — compute + storage.** Droplets, Spaces (+CDN), Managed Postgres.
- **Surfaces on subdomains** (host-based DNS routing, since there is no routing
  software): marketing on the apex/`www` → **DO Spaces CDN** (DNS-only, native
  host-based CDN use, fail-open); `committee.robotmoney.net` → **DO droplet** (Bun
  `api`+`worker`); `app.robotmoney.net` → **DO droplet** (`rmpc`+gateway). App
  subdomains are Cloudflare-proxied with a DO Cloud Firewall limited to Cloudflare
  IPs (a Tunnel is optional hardening).
- **Data** — a **DO Managed Postgres HA cluster** (primary+standby failover,
  backups, PITR).

**Why.** Two preferences drive this: (1) keep **all deployable software on one
vendor** (DO), with Cloudflare reduced to DNS + observability — so no Worker or
proxy to maintain on a second vendor; (2) keep the three surfaces independent in
lifecycle and failure domain. Subdomains satisfy both: host-based DNS needs no
routing code, and it makes marketing→DO-CDN a natural host-based CNAME (no
double-CDN, no proxy hop). The seamless look is carried by the shared design layer
(D4-adjacent), not by a single origin; shared cookies use `.robotmoney.net`.

**Relationship.** Supersedes D11 for production (surfaces are now separate hosts on
DO; same-origin/no-CORS is preserved *within* a surface because the Bun `api`
co-serves its SPA assets at the subdomain root — and there is still no reverse
proxy). Refines D8's prod mode to a managed HA cluster. The single-box
`docker-compose` (D8/D11) remains the CI and smoke deployment.

**Alternatives rejected.**
- **Cloudflare Worker doing path-prefix routing** (single origin) — real software
  (wrangler, CI deploy, logic) on a *second* vendor; rejected to keep all software
  on DO.
- **A reverse proxy (Caddy/nginx) on a DO droplet** (single origin, all software on
  DO) — viable, but adds a component to run and a single ingress point; not worth it
  versus subdomains given the seamless look comes from the design layer.
- **All-Cloudflare compute** (Workers/Containers) — no always-on instance for the
  chain-synced `rmpc` daemon and no managed Postgres; scale-to-zero is wrong for it.
- **Cloudflare caching marketing** — would double-CDN in front of the DO Spaces CDN;
  marketing is reached DNS-only so DO owns its delivery.
- **Keeping the single box for prod** — no isolation between failure domains, no DB HA.

**Amendment (2026-11-13, issue 1625) — Caddy is the one web server.**

**Status:** proposed. Drafted by the agent with issue 1625 (pr 1637); the owner accepts it.

The web serving architecture
([web-serving-architecture.md §3.3](technical/web-serving-architecture.md#33-the-server))
puts one container role in front of the site: it serves the static files,
proxies `/api/`, `/health` and `/version` to the api, and holds the public
origin port (R6, R7). That role is the one routing component this decision
allows, and Caddy is its server. The "reverse proxy (Caddy/nginx)" alternative
rejected above is accepted for that one role, and only for it: there is still
no second proxy or web server, and Cloudflare's scope stays DNS, TLS and
observability. The evidence is the P2 spike: a digest-pinned Caddy image with
no Bun or Node runtime, a read-only root and a non-root user passes the route
and header table that today's nginx image passes, unchanged. nginx serves until
the swap lands (web serving P4).

---

## D14 — Preview mode (goldens-backed) over the baked "frozen" single file

**Decision.** For no-backend development of the marketing surface, serve the live
`frontend/public` SPA over HTTP and mock `/api/*` from a committed goldens file
(`goldens/api-goldens.json`), via `bun run preview`. Remove the deprecated
single-file `file://` "frozen" distribution (the `scripts/bake-frozen.ts` +
`scripts/lib/frozen-*` bake, `frozen-boot.js` fetch/history shim, the
self-contained guard, and the `frozen-publish` artifact workflow).

**Why.** A static page should not need to be pre-baked into a monolith with a
`fetch`/`history` monkeypatch — that machinery existed only to satisfy the
`file://` double-click case. The real audience is a **Claude-assisted contributor
with a git checkout**, who has the agent start a thin server, edit files, and open
a PR — so a hosted URL and a `file://` bundle are both unnecessary. Mocking `/api/*`
from one goldens file keeps the SPA byte-for-byte the source (no app changes) and
makes edits show on refresh.

**Correctness.** Goldens are **captured from a real running system** (a deployed
test cluster or `bun run smoke`), not hand-written and not derived from other
fixtures — so **field shapes** stay faithful; values are point-in-time. Keeping
them correct is the **change author's responsibility** (no nightly regeneration);
a CI drift gate blocks a PR whose goldens no longer match the code (wired per
D19 in `scripts/tests/unit/goldens-drift.test.ts`). The most
important check is that the **fields** are correct, not the numbers.

**Rejected.**
- **Baked single-file `file://` bundle** (the prior #14 implementation) — inlining
  + fetch/history shim to dodge `file://` restrictions; unnecessary once `file://`
  is dropped.
- **Static-dist bake + hosting** — per-endpoint JSON dist served by a static host;
  more machinery than the audience needs (no hosted URL required).
- **Nightly-regenerated goldens** — makes correctness a bot's job; we want the
  change author to own it, and a value-refresh cron conflicts with a strict drift
  gate.

**Fidelity caveat.** Preview is for layout/copy/components/navigation; for
realistic, evolving data run `bun run smoke` (see
[architecture.md § Smoke deployment](architecture/deployment.md#smoke-deployment)).
See [architecture.md § Preview mode](architecture/frontend.md#preview-mode-goldens-backed-no-backend)
for the full design (revised by D19: the replay engine is now the client-side
wrapper, not a server).

---

## D15 — Live vault-economics pipeline from Base RPC (supersedes D1's vault-dashboard exclusion)

**Decision.** Bring the `/allocation` page's **vault economics** slice (Total
Vault Assets, share price, total rmUSDC shares, per-adapter holdings, 7-day
APY, the Total AUM hero) into scope, backed by a real Base JSON-RPC pipeline
(issue #40) — superseding D1's "out of scope: allocation / vault / wallet
dashboards" for this slice only. The backend reads the vault via `eth_call`
(`totalAssets()`, `totalSupply()`), the vault's idle USDC balance
(`USDC.balanceOf(vault)`), and three configured adapters'
`totalAssets()`, computing TVL/share price/total shares/holdings on demand
behind a short-TTL server cache (`backend/src/chain/vault-economics.ts`). A
7-day APY is derived from share-price samples an hourly worker job persists
(`vault_share_price_history`, `backend/src/worker/handlers/vault.ts`), served
at `GET /api/dashboards/vault-economics`. `allocationView()` fetches and binds
this section; other `/allocation` sections (buyback, wallet balances) remain
the static port and stay out of scope *(as of this decision — wallet balances
were since brought into scope by D16 and buybacks by D17)*. The vault's adapter
set comes from
**config, not on-chain discovery** — the vault + USDC addresses are the ones
already documented publicly (`frontend/public/views/docs/skill/installation.html`,
`skills.html`); the three adapter contract addresses aren't published anywhere
yet, so their defaults are non-functional placeholders pending real values via
env.

**Why.** The prior static port (#39) baked every vault-economics figure from a
single 2026-06-26 snapshot, permanently diverging from both robotmoney-site and
actual Base chain state — the opposite of D1's "reproduce the look exactly"
goal once there is a real vault to reflect. Fetching at serve time (not a
committed snapshot) keeps this data seam consistent with the rest of the
pipeline (D9): Postgres-backed, worker-scheduled, cache-fronted — no bespoke
cron-commit machinery.

**Rejected.**
- **GitHub-Actions-cron snapshot-commit pipeline** (mirroring the old
  robotmoney-site model D1 explicitly moved away from) — reintroduces a
  committed-data seam this rebuild deliberately removed.
- **On-chain adapter discovery/registry reads** — more moving parts than a
  fixed 3-adapter vault needs; config with mainnet defaults is simpler and the
  adapter set changes rarely enough to be an explicit deploy-time value.
- **An external chain SDK (ethers/viem)** — the feature needs exactly three
  read-only selectors; hand-rolled selector encode/decode over plain `fetch`
  keeps the buildless-backend dependency footprint (D2, D12) unchanged.
- **Degrading with a 5xx or a fabricated number on RPC failure** — the contract
  is explicit `stale: true` + last-persisted-or-null values, never a made-up
  figure, so the UI can show a clearly-marked degraded state instead of silently
  wrong numbers.

---

## D16 — Live wallet-balances pipeline from Base RPC (supersedes D1's wallet-dashboard exclusion)

**Decision.** Bring the prop-wallet **valuation feed** into scope (issues
#84/#90) — the `/allocation` hero's total prop-wallet value and the
`/performance` page's wallet-performance history — superseding D1's "out of
scope: allocation / vault / wallet dashboards" for this slice only, the same
way D15 did for vault economics. The backend values each configured prop
wallet's tracked assets **on the worker schedule** (never on the request
path — hardened by #119): ERC-20/native balances and ERC-4626
strategy shares via Base `eth_call` (`backend/src/chain/base-rpc-client.ts`,
reused from D15, since batched through ≤2 Multicall3 calls per sample), priced
through the existing keyless `token-prices.ts` (pinned $1 for USDC,
GeckoTerminal/Yahoo otherwise), behind a short-TTL in-process cache on the
sampler (`backend/src/chain/wallet-balances.ts`). The per-minute
(cron `* * * * *`) `wallet.sample_balances` worker job persists one row per
`(sample_date, symbol)` into `wallet_balance_samples` (migration
`0014_wallet_balance_samples.sql`),
seeded once with a pre-launch history backfilled from the retired baked
constants (`chain/wallet-history-seed.ts`, marked `provenance: 'seed'`, never
`'live'`). Served at `GET /api/dashboards/wallet-balances`
(`ROUTES.dashboards.walletBalances`), which reads only the last persisted
per-symbol samples — zero chain reads at request time; `allocationView()` and the
`/performance` wallet chart (`frontend/public/assets/js/app/alpine/views.js`)
fetch and bind it, replacing the retired static `WALLET_SNAPSHOT_TOTAL_USD`
scalar and the baked 99-day `walletPerfView` series.

**Why.** Same motivation as D15: a baked snapshot permanently diverges from
real wallet state, defeating D1's "reproduce the look exactly" goal now that
there are real prop wallets to reflect. Per-holding (not whole-payload)
degrade keeps one bad chain/price read from blanking the whole feed — each
tracked asset values independently and falls back to its own last-persisted
sample. *(Since #119's Multicall3 batching, per-holding independence holds for
price legs and for per-sub-call reverts inside a successful batch; a
whole-batch RPC failure degrades all chain-read legs of that sample together —
the trade accepted to cut the 429-drawing RPC fan-out to ≤2 calls.)*

**Rejected.**
- **Whole-payload degrade on any single leg's failure** — would turn one
  flaky price feed (e.g. GeckoTerminal) into a blanked-out total; per-holding
  fallback isolates the failure to the affected asset (price legs and per-call
  reverts still degrade individually post-#119; see above for the batch-level
  exception).
- **An archive indexer to reconstruct gap-free pre-launch history** — explicitly
  out of scope for #84; the one-time seed from the ported baked constants
  (`provenance: 'seed'`) already carries that history forward honestly, and a
  full indexer is more machinery than the feature needs.
- **Fabricating or silently freezing a value on a failed live read** — same
  invariant as D15: a value is either a real read, a labelled stub, or the
  last-persisted sample marked `stale`/`seed` — never presented as live.

---

## D17 — Remove the last baked frontend data (live buybacks, token metrics, sleeves; supersedes D1's remaining exclusions)

**Decision.** Remove every remaining baked data literal from the frontend
(issue #111) — the `/allocation`/`/tokenomics` buyback table, ROBOTMONEY token
metrics, per-wallet sleeve breakdowns, and the strategy/bucket target weights
are all served from live API endpoints: `GET /api/dashboards/buybacks`
(ROBOTMONEY `Transfer`-log reads into the primary prop wallet + WETH/USD swap
legs, `backend/src/chain/buyback-logs.ts`, refreshed by the `buybacks.refresh`
job, cron `15 */6 * * *`, persisted via migration `0015_buyback_swaps.sql`),
`/token-metrics` (`chain/token-metrics.ts`), `/wallet-sleeves`
(`chain/wallet-sleeves.ts`), and the `allocation_framework` read
(`chain/allocation-framework.ts`) — ending D1's "buyback stays out of scope"
remnant: nothing of the original allocation/vault/wallet exclusion remains a
static port. Real adapter and token addresses ship as `config.ts` defaults
(retiring the perpetual "Not configured" placeholder adapters; a
placeholder-form env override still flips an adapter back to
`configured: false`), and `base-rpc-client.ts` becomes the **single RPC
transport** for every chain read. The shared endpoint contract the feeds were
built against (DTOs, provenance fields, degrade rules) is
[architecture.md § Live-data contract](architecture/dashboards-live-data.md#live-data-contract--4-new-dashboard-endpoints);
the frontend binds via
boot-registered factories in `alpine/views.js` (e.g. `buybackSummary`).

**Why.** Same motivation as D15/D16, applied to the leftovers: a baked literal
permanently diverges from chain state, and a mixed page — some cells live,
some frozen at the 2026-06-26 snapshot — is worse than either extreme. One
transport plus one written contract keeps the honesty rules (provenance
labels, never a fabricated value, placeholders never `eth_call`ed, resolvers
read per request) uniform across every dashboard feed instead of re-deriving
them per endpoint.

**Rejected.**
- **Keeping the buyback table static** (the last D1 remnant) — it drifts the
  moment the next buyback lands, and `Transfer` logs are cheaply readable with
  the transport the repo already has.
- **A per-feature RPC client** — N copies of encode/timeout/retry logic; a
  single `base-rpc-client.ts` transport concentrates the later 429/backoff and
  Multicall3 hardening (#119) in one place.
- **Shipping placeholder adapter/token addresses** — the real addresses are
  public chain facts, not secrets; placeholder defaults just rendered
  permanent "Not configured" cells on a stock deploy.

**Open follow-ups (#112).** Buyback USD valuation prices at spot-at-read
rather than the swap-leg execution price, and the log scan's reorg margin is a
fixed constant — both flagged in #112 for a later pass.

---

## D18 — Publish the MCP server as a fourth subdomain-routed surface (refines D13)

> **Superseded by D21** (retire the MCP server; REST API + a maintained skill
> only). The `mcp.` subdomain and port `8443` provisioning below no longer
> apply; decommissioning them is D21's follow-up implementation work.

**Decision.** Give the IC MCP server (`mcp/src/server.ts`) its own hostname
instead of leaving it undocumented (issue #189): `mcp.staging.robotmoney.net`
(staging) / `mcp.robotmoney.net` (production), Cloudflare-proxied like
`committee.`/`app.`
([architecture.md topology §3.1](architecture/network-topology.md#3-the-surfaces--subdomain-map)).
It is deployed to the **same DO
droplet** as `committee.` (it is this repo's surface, and the `/health`
contract already couples IC health to MCP reachability —
[architecture.md topology §9](architecture/network-topology.md#9-seamless-without-a-single-origin-and-observability)), but
runs as its **own container** (`mcp` service in `docker-compose.yml`) on its
**own port**, so it cannot share `committee.`'s proxied port `443`. It uses
Cloudflare's alternate proxied-HTTPS port **`8443`** (one of Cloudflare's
fixed supported-port list, forwarded on any plan with no Origin Rule and no
reverse proxy): `MCP_PORT=8443` in the droplet env is the only production
config this requires, since `mcp/src/server.ts` already reads `MCP_PORT`
straight into `Bun.serve({ port })`. Full endpoint:
`https://mcp.<staging.>robotmoney.net:8443/mcp`, replacing the "ask your
operator" placeholder previously in `participation.html`.

**Why.** D13 established subdomain-per-surface as the mechanism for adding a
new independently-addressed surface without a reverse proxy; MCP is exactly
that — a distinct container/port that must not become a path prefix under
`committee.` (which would require path-routing software D13 explicitly
rejects). Reusing a Cloudflare-supported alternate port keeps the "no
Worker, no reverse proxy, no new vendor permission" property intact instead
of reaching for Cloudflare Origin Rules or a second droplet.

**Relationship.** Refines D13 (architecture.md topology
[§3](architecture/network-topology.md#3-the-surfaces--subdomain-map)/[§3.1](architecture/network-topology.md#3-the-surfaces--subdomain-map)):
the surface table gains a
fourth row; the "no reverse proxy" and "no routing software" properties are
unchanged. No code change — `mcp/src/server.ts` and `docker-compose.yml`
were already correctly parameterized (`MCP_PORT`, own service block); this is
a docs-only, config-value decision.

**Alternatives rejected.**
- **Path-prefix under `committee.` (e.g. `committee.robotmoney.net/mcp`)** —
  requires a reverse proxy or path-routing software on the `committee.`
  droplet process; rejected by D13's "no routing software" rule the same way
  a Cloudflare Worker router was rejected there.
- **A second droplet just for MCP** — real infra/cost for a service that is
  already correctly isolated by container + port on the existing droplet;
  no isolation benefit big enough to justify it here.
- **Cloudflare Origin Rules to remap `mcp.` port 443 → origin `8788`** — works,
  but adds a Cloudflare permission/config surface (`Zone · Origin Rules ·
  Edit`) not otherwise needed anywhere in this repo's deployment; a
  Cloudflare-supported alternate port achieves the same "one droplet, two
  proxied listeners" outcome with zero new vendor surface.

---

## D19 — Hosted preview URLs on Cloudflare Pages (revises D14 and D13)

> Superseded by D20 before activation. No hosted preview deployment was
> established; the current preview is local-only under
> [architecture §4](./architecture/frontend.md#preview-mode-goldens-backed-no-backend).
> The mechanism below is retained as decision history, not operating guidance.

**Decision.** Ship a **hosted, per-branch preview URL** on Cloudflare Pages
(via `wrangler pages deploy --branch`) for every push to `preview/**` branches.
Retire the `scripts/serve-preview.ts` server and `docs/preview-server-spec.md`
specification. Replace server-side `/api` mocking with a **client-side iframe
wrapper** (`preview/preview.html`) that runs the production SPA inside an
iframe and intercepts `fetch` calls to serve goldens from a static JSON file
loaded in JS memory. The wrapper is pure static files; the mocking is entirely
client-side.

**Motivation.** D14 introduced goldens-backed preview with `bun run preview`,
a ~40-line Bun server that mocks `/api/*` responses. This works locally, but
has no hosted deployment path — marketing and external reviewers cannot access
a branch preview without cloning and running locally. A hosted, shareable URL
(e.g., `preview-foo.robotmoney.pages.dev`) requires either a persistent server
or static hosting. Static hosting + client-side mocking is simpler: it removes
the server entirely, eliminates a class of bugs (server crashes, mismatches
between local server and built artifact), and makes the preview experience
identical everywhere — local or hosted, same wrapper, same goldens.

**Relationship to D14.** D14 rejected baked frozen-single-file bundles and
server-side mocking in favor of live SPA + server replay. This decision
preserves that — the SPA is still live (zero preview-mode switches in
production code) — but shifts the server from `scripts/serve-preview.ts`
to the static wrapper. The goldens contract is unchanged; the wrapper is the
new replay engine. D14's language "a CI drift gate blocks a PR" is now
enforced in `scripts/tests/unit/goldens-drift.test.ts`. The spec at D14's
conclusion (preview-server-spec.md) is retired; preview mode is now described
in `docs/architecture.md` alongside D14's mechanism.

**Relationship to D13.** D13 established that production surfaces live on DO
with Cloudflare for DNS + observability only — no compute, no routing
software. D13 explicitly rejected Cloudflare Pages and Workers. This decision
uses Cloudflare **Pages only** (not Workers, not compute), purely as a **CDN
for static files** composed on each CI run (frontend/public + preview/ +
goldens). The Cloudflare scope **remains DNS + observability** for the
production surfaces; Pages hosts only ephemeral, branch-scoped preview URLs,
not any production surface. No Workers, no routing software, no new compute
platform. Preview is fundamentally outside the D13 topology (it is not a
production surface). The DNS record (`preview-*.robotmoney.pages.dev`) is
Cloudflare's, not ours; we own none of that subdomain. D13's properties
(all production compute on DO, no Cloudflare code) are intact.

**Changes made.**
- New `preview/` directory: `preview.html` (iframe wrapper), `_redirects`
  (`/ → /preview.html` rewrite), `_headers` (X-Robots-Tag: noindex),
  `404.html` (frame-escape handler).
- New `scripts/compose-preview-deploy.ts`: composes the deploy directory
  (frontend/public + preview/ + goldens/api-goldens.json); serves it locally
  with `--serve`.
- New `.github/workflows/preview-pages.yml`: smoke test job (hermetic
  Playwright test, no CF credentials) + Pages deploy job on `preview/**`
  push.
- Retired `scripts/serve-preview.ts` (superseded by static wrapper).
- Retired `docs/preview-server-spec.md` (preview contract folded into
  architecture.md).
- Updated `package.json` `preview` script: `bun scripts/compose-preview-deploy.ts --serve`.
- Updated `scripts/update-goldens.ts` header: names wrapper as consumer,
  references `docs/architecture.md` as contract home, names
  `scripts/tests/unit/goldens-drift.test.ts` as the wired gate.
- Updated `docs/architecture.md` preview section: describes wrapper, static
  hosting, client-side interception, hosted Cloudflare Pages story,
  repurposed `bun preview`.

**Alternatives rejected.**
- **Cloudflare Workers** — would require maintaining runtime code on a second
  vendor; rejected to keep all production compute on DO (D13). Branch previews
  have no such constraint; Pages is purely CDN.
- **Keep `scripts/serve-preview.ts` for local, deploy separately for hosted** —
  means maintaining two implementations and explaining when to use which;
  wrapper approach gives identical experience everywhere with one codebase.
- **Persistent DO droplet for preview** — adds cost/ops for an ephemeral
  feature; static hosting is cheaper and simpler.
- **Hand-rolled `/api` replay in the wrapper vs. client-side fetch intercept**
  — fetch intercept is the native browser pattern, requires zero server, and
  survives into the SPA's own fetch calls without needing the wrapper to
  understand the app's structure.

**Fidelity caveat.** Unchanged from D14: preview is for layout/copy/components
/navigation; values are mock/point-in-time. Run `bun run smoke` for realistic
data (see
[architecture.md § Smoke deployment](architecture/deployment.md#smoke-deployment)).

---

## D20 — No-bake preview hosting via Cloudflare Git integration (revises D19)

> **Never enabled, and its script is gone (2026-08-22).** Issue #670 confirmed
> the Cloudflare Pages Git integration this decision assigns hosting to was
> never turned on — no dashboard project, no build command, no `.pages.dev`
> URL. `scripts/cloudflare-statics.sh` was deleted in #608 (`7acf6e7`, #720).
> The decision below is kept as the record of what was decided; read its
> mechanism as history, not as a pipeline you can run. `bun run preview`
> (`scripts/preview-server.ts`) is the surviving half and still works.

**Decision.** Remove the repo-side preview deploy machinery D19 introduced: the
TypeScript composer (`scripts/compose-preview-deploy.ts`), the
`preview-pages.yml` GitHub Actions workflow, and their tests. Hosting is owned
by **Cloudflare Pages Git integration**, configured in the Cloudflare dashboard
(no GitHub secrets, no wrangler, no deploy code in the repo): on push to
`preview/*` branches, Cloudflare checks out the branch and runs
`bash scripts/cloudflare-statics.sh` — a ~10-line transparent shell script that
assembles the deploy dir `_site` (frontend/public at the root, the wrapper at
`/preview/index.html`, goldens at `/goldens/api-goldens.json`, plus
`_redirects`/`_headers`/`404.html`). The wrapper moves from `preview/` to
`frontend/preview/` (a sibling of `frontend/public/`, so production never
serves it), renamed `preview.html` → `index.html`. Goldens stay pinned at
`goldens/api-goldens.json` — they are a shared test fixture
(`allocation-view.spec.ts`, `tokenomics-fees.spec.ts`, and the
`views/regime/indicators.html` provenance reference them there). Locally,
`bun run preview` is a minimal in-place `Bun.serve` static server
(`scripts/preview-server.ts`) exposing the same URL space with no copying —
edits show on refresh.

**Why.** D19's shape violated the project's no-bake / author-owned-correctness
principles (D14): a TS composer with byte-identity tests, a deploy workflow,
and a CI-composed artifact are exactly the kind of machinery D14 removed. The
SPA sits at the deploy root, so its absolute asset paths (`/assets/...`) work
natively — no wildcard rewrite rules; `_redirects` is one line
(`/ → /preview/index.html`). Keeping the preview current remains the **PR
author's responsibility**, enforced by the every-PR CI checks (the preview
smoke spec in the required e2e Playwright run and the goldens drift gate in the
required root `bun test`) — never by automation, mirroring D14's rejection of
nightly regeneration. A red check means: run `bun run goldens:update` in the
same PR.

**Rejected.**
- **Uploading the whole repo tree with root-level `_redirects` wildcards** —
  exposes the entire repo on the CDN and scatters Cloudflare-specific files at
  the repo root; the tiny assemble script keeps the deploy surface explicit.
- **Moving the wrapper into `frontend/public/`** — production would serve it.
- **Runtime fetch of files from raw.githubusercontent.com** — the repo is
  private; and it would reintroduce a runtime dependency on a second host.
- **Keeping the D19 composer + GH Actions deploy** — repo-side deploy
  automation, secrets, and byte-identity tests for what is a `cp -r`; the
  dashboard-configured Git integration does the same with zero repo machinery.

**Fidelity caveat.** Unchanged from D14/D19: preview is for
layout/copy/components/navigation; values are mock/point-in-time. Run
`bun run smoke` for realistic data (see
[architecture.md § Smoke deployment](architecture/deployment.md#smoke-deployment)).

---

## D21 — Retire the MCP server; REST API + a maintained skill only (supersedes D18)

**Decision.** Abandon the hosted MCP transport (`mcp/`) as a member-facing
surface. Committee members participate over **REST/JSON only**
(`ROUTES.committee`, already the "REST sibling" of every MCP tool — see
[architecture.md §9.5](architecture/investment-swarm.md#95-surfaces--one-core-one-transport)).
Everywhere the architecture previously described "MCP or REST" as parallel
transports, REST is now the only one. The new flow has three steps, each
already backed by something this project maintains or already ships:

1. The copy-paste prompt (R4) tells the owner's agent to install the
   **`committee-onboarding` skill** from `robotmoney-core`
   (robotmoney-core#1170/#1171) into its own harness. The skill — not a
   server-side tool call — is now the discovery mechanism: because it is
   maintained centrally and reinstalled/referenced fresh each time, its
   content can be updated without the static copy-paste prompt going stale,
   the same property the retired MCP `apply-how-to` tool provided. No new
   discovery endpoint is needed.
2. The skill instructs installing and configuring the **`rmpc` client**
   (keygen, canonical-payload signing) — unchanged from today.
3. The skill walks the agent through applying over the **existing REST API**
   (`ROUTES.committee.apply`, already implemented; `signingPayload` for the
   bytes to sign) using the `rmpc`-produced signature — no MCP `apply` tool,
   no new backend route.

This retires D18 (the `mcp.` subdomain, port `8443`, the fourth surface in
the topology's subdomain map) outright rather than refining it — there is no
narrower scope of D18 left standing once the surface it provisioned is gone.
The `mcp/` package, its Dockerfile/compose service, CI jobs
(`smoke-live-smoke-nightly.yml`, `committee-opencode-nightly.yml`,
`e2e.yml`'s MCP steps, `rmpc-release-e2e-nightly.yml`'s OAuth flow), and the
`mcp.<domain>` DNS/firewall provisioning are **not removed by this decision
alone** — this entry is the architecture/docs change; the code and
infrastructure retirement is follow-up implementation work, tracked as its
own issue so it gets its own review and CI verification rather than riding
along with a docs commit.

**Why.** MCP has no customer: no committee member has connected over it, and
the only consumers of the MCP surface in this repo are our own smoke/e2e
drivers exercising it end-to-end — the "member" was always our own harness.
Meanwhile the REST sibling has existed for every MCP tool since §9.5 was
written ("two transports" over one domain layer), so nothing about member
capability is lost — an agent that can make an HTTP call (every agent
framework can) can already do everything the MCP tools did. Maintaining a
second transport — its own OAuth 2.1 authorization-server implementation,
Streamable HTTP session handling, subdomain, port, and CI matrix — has been
pure carrying cost against a surface nobody outside this repo uses, and nothing
in the agent-tooling ecosystem this project tracks suggests that changes: the
"agents need a bespoke protocol to call an API" premise MCP was built on
hasn't materialized as the differentiator it was expected to be, and an API
service plus a maintained skill (already how this project ships the
`rmpc`/keygen procedure) covers the same ground with far less to run and
secure.

**Relationship.**
- **Supersedes D18** in full: the `mcp.` subdomain row leaves the surface map
  ([architecture.md §3](architecture/network-topology.md#3-the-surfaces--subdomain-map)); §3.1
  is retired.
- **Revises architecture.md §9** (IC feature architecture): §9.1 drops the
  `mcp/` layer row and repo-layout entry; §9.2's actor identity mechanism is
  access-key hash only (the "OAuth 2.1 (MCP surface)" branch is gone); §9.3's
  transport/identity check is access-key hash only; §9.4's submission channel
  is the REST `submit` endpoint only; §9.5/§9.5.1 collapse from "one core, two
  transports" to one core, one transport, with the member-side signing
  property preserved (`rmpc` signs locally; the server only verifies —
  unchanged).
- **Revises architecture.md §11** (member onboarding, normative spec): R4/R5's
  discovery step becomes "install the `committee-onboarding` skill" instead
  of "call the MCP `apply-how-to` tool" — the skill itself, not a live server
  call, is now the up-to-date-by-construction source of the procedure; R6's
  "submission over MCP additionally proves reachability" clause is dropped
  (REST submission already proves API reachability, which is all that's
  needed); R8's eval still onboards a vanilla agent with real inference, now
  proving the skill + `rmpc` + REST path instead of the skill + MCP path. The
  onboarding *sequence* (connect → discover → toolchain+keygen → apply
  (signed) → review/approve → claim+participate) is unchanged in shape — only
  "connect"/"discover" collapse into a single "install the skill" step and
  every remaining step rides on REST instead of MCP.
- **Revises architecture.md §5** (Authentication & authorization): "two
  identity mechanisms by surface" (OAuth 2.1 for MCP, access-key hash for
  REST) collapses to the single access-key-hash mechanism; the "OAuth
  `client_credentials`" credential-exchange line is corrected to the actual
  mechanism members already use — the signed key-proof challenge
  (`token-claim/challenge` → `token-claim`, issue #205) — which this decision
  makes the *only* credential-exchange path rather than a REST alternative to
  an OAuth one.
- **`robotmoney-core#1170/#1171`** (the `committee-onboarding` skill): scope
  changes from "teach MCP setup, signed apply, and the skill" to "teach the
  REST-only flow" — a same-size authoring change (a transport swap in the
  skill's instructions), not new scope.

**Alternatives rejected.**
- **Keep MCP as an optional/secondary transport, REST primary.** Rejected:
  running two transports for one consumer set with zero MCP-only capability
  is carrying cost for no capability delta — every reason to keep it (dual
  auth server, dual CI matrix, dual smoke path) is a cost, not a benefit, once
  nothing requires it.
- **Wait and see — leave MCP deployed but stop building on it.** Rejected: an
  undeprecated surface with a live subdomain, port, and OAuth server invites
  new work to target it by default (as the former onboarding plan proposed in
  Phase 3) and keeps paying the CI/ops cost with no offsetting
  signal that waiting produces a different answer.
- **Retire the code in the same change as this decision.** Rejected for scope
  control: this entry and the architecture.md/spec edits are reviewable as a
  docs-only change; deleting `mcp/`, its Dockerfile/compose service, and four
  CI workflows is real code surface that deserves its own PR, its own CI run,
  and independent review rather than being bundled sight-unseen into a
  documentation commit.

---

## D22 — Evals run a registry-selected OpenCode model; the onboarding eval is layered and shares the smoke's stack

> The eval's reuse of local test-stack code is eval architecture only. D47
> retires the smoke-host onboarding/session driver as a production mechanism;
> nothing in this decision defines deployment participants or their lifecycle.

**Local suite refinement (2026-07-29).** Development evals are registered as
native Bun tests under `evals/` and run through the separate `bun run eval`
entrypoint. Definitions own stable metadata, sample count, timeout/budget and
run/score semantics; the integrated admission definition reuses the existing
stack and member-agent observer. Suite manifest/summary files correlate the
existing redacted per-sample artifacts. Local eval execution now requires
`OPENCODE_API_KEY` and a funded registry selection before Docker: it does not
probe or fall back to the unreliable no-credential tier. The model registry
remains the only source of model ids and `AGENT_MODEL` remains the only
selector.

> **Rule 1 amended 2026-07-28.** This decision originally mandated a *vanilla
> keyless* install. Evals now run a funded, registry-selected model
> (`AGENT_MODEL` → `scripts/lib/model-registry.ts`), with `AGENT_MODEL=free`
> still available as a keyless path. Rules 2-4 are unchanged and still
> binding. Read the amendment at the end of this decision before relying on
> any statement below it.

**Decision.** Four rules, binding on every eval in this repo.

1. ~~**Keyless, always.**~~ **AMENDED 2026-07-28 — see "Amendment: rule 1" at
   the end of this decision.** The original text read: "Every eval runs on a
   **vanilla, keyless OpenCode installation**, pinned to the free OpenCode Zen
   tier (`opencode/big-pickle`). No API key, no provider secret, no paid model,
   and **no 'paid opt-in' override** — not as a default, not as an operator
   escape hatch, not as a nightly-only widening. The model is an **in-code
   constant**, never an environment variable, so there is no configuration
   surface through which a keyed model could be selected."
2. **No inference-off mode on an eval path.** An eval always makes a real model
   call. Inference-off *rails* checks are legitimate and valuable (they prove the
   machinery an eval rides on), but they are not evals, must not be named as
   such, and must never stand in for one. Concretely: no mock/injection seam on
   the eval's own path, no scripted fallback that performs the agent's steps for
   it, no conditional skip — a missing Docker daemon or missing network egress
   **fails loudly** rather than passing by absence.
3. **Layered, not monolithic.** The onboarding eval is a graded sequence, not one
   pass/fail run, and it never boots the full smoke cluster — only a `core` stack,
   and only for the final layer.
4. **Scored by sampling, not by a single run.** An eval measures a stochastic
   system, so it takes K samples, classifies every outcome, and reports the rate.
   A single sample is a coin flip reported as a verdict.

Rules 3 and 4 are specified normatively in
[architecture.md §11.3](architecture/member-onboarding.md#113-onboarding-eval-normative) (E3, E4) —
the layer table, the observation mechanism, the outcome classes, and the CI
placement live there, not here.

The eval shares the smoke's components rather than paralleling them: one stack
module with a `core`/`full` profile, one member-agent container primitive, one
outcome classifier. The onboarding eval **is** the smoke's onboarding path with
the rest of the cluster not booted.

**Why.**

*Keyless.* An eval exists to measure whether a **vanilla** agent can navigate
this product unaided. A keyed or paid model changes the subject under test — it
measures a better model's tolerance for our instructions, not our instructions.
It also makes the result unreproducible by anyone without the secret, and an eval
that only CI can run is not a gate, it is a rumour. Keyless means any contributor
runs the complete eval locally with zero setup. The free tier is genuinely real
inference against a real provider, which is exactly why it is the right and only
default (see `scripts/lib/onboarding-eval.ts`'s own rationale).

*No inference-off mode.* The failure this eval exists to catch is invisible to
every rails check. On 2026-07-25 a smoke run recorded zero admissions because the
member agent **refused** the canonical prompt as a suspicious request; the
container exited cleanly in 15 seconds with all seven steps pending. Every
inference-off rail — image builds, container reaches the api, `rmpc` signs a
canonical payload that the server accepts — was green throughout, because the
rails were all fine. Nobody rode them.

*Layered.* The observe-only harness can only watch server-side state, so
connect/discover/toolchain collapse into one unit and a failure yields no
diagnostic beyond "it didn't apply". Layers localise: a green layer 3 with a red
layer 4 says the toolchain and signature are correct and the problem is the
prompt or the sequencing. Layer 3 in particular verifies the signature offline
against `canonicalizeApplication`, catching canonicalization drift (key order,
whitespace, `lens` omission) that would otherwise surface as an unexplained
`400`.

*Sampled.* The refusal measured on 2026-07-25 occurred in roughly 1 of 5 samples
of the identical prompt. Gating on one sample would be red about that often and
would read as flake, which is how a real signal gets ignored. Reporting the rate
turns the refusal into the metric it should always have been: a rising refusal
rate is a regression in prompt quality, and this is the only instrument that
would show it.

*Shared components.* The duplication is structural, not incidental.
`scripts/lib/smoke-main.ts` performs its setup at **module scope** — port
allocation, admin-token generation (including a `process.env` write), compose-env
construction, log-file opening — so importing anything from it boots a smoke.
`scripts/tests/integration/onboarding-eval-infra.test.ts` therefore had no choice but to fork
its own mini-stack (`bringUpInfra()`). Extracting a side-effect-free stack module
removes that fork rather than adding a second one, and continues the split
already begun by `smoke-env.ts` and `smoke-newcomers.ts`, both of which exist for
exactly this reason.

**Relationship.**
- **Revises architecture.md §11 R8** (onboarding is an eval): R8's "vanilla
  OpenCode agent container doing real inference" is unchanged in intent, and no
  inference-off substitute exists. ~~The install is **keyless** and no API key
  may appear on an eval path.~~ **Superseded by the rule-1 amendment below** —
  the eval runs a funded, registry-selected model and `OPENCODE_API_KEY` is
  expected on the eval path; §11.3 E1 carries the amended normative text. The
  layered structure, scoring, and shared components are specified in **§11.3**.
- **Retires the paid-model opt-ins.** `resolveModelConfig`'s non-default branch
  (`OPENCODE_MODEL` + `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`), `e2e.yml`'s
  `ONBOARDING_EVAL_MODEL` + `ANTHROPIC_API_KEY` trusted-context gate, and
  `committee-opencode-nightly.yml`'s `ONBOARDING_SWEEP_MODELS` sweep over
  `anthropic/claude-haiku-4-5` and `anthropic/claude-sonnet-5` all contradict
  rule 1 and are removed, not preserved. The trusted-context gating in `e2e.yml`
  disappears with them: with no secret to withhold, a fork PR and a same-repo PR
  run the identical eval.
- **Moves the sweep out of the smoke.** `smoke-main.ts`'s env-gated
  `ONBOARDING_REAL_EVAL` block moves to the eval, where sampling belongs. The
  smoke goes back to being a smoke; it keeps admitting members through the same
  shared harness.
- **Adds no workflow.** `committee-opencode-nightly.yml` is repointed at the eval
  on a `core` stack. It gets smaller: no Chromium install, no backend deps for
  the EDGAR seed bootstrap, no smoke-volume reclaim, and no `env:` block. It stays
  `CI_CLASS: heavy` (sweep-only — no `pull_request` trigger). ~~On
  `ubuntu-latest`, because the self-hosted runner shares its IP with the standing
  `rm_smoke_*` stack and has a documented history of 429 flake on live-call
  gates.~~ **Superseded by the rule-1 amendment (2026-07-28):** that IP-flake
  rationale was a property of the FREE tier, which rate-limits per source IP.
  Funded models bill the workspace, not an IP quota — verified from the
  self-hosted host itself, where `big-pickle` returns 429 while
  `deepseek-v4-flash` and `kimi-k2.7-code` return 200 at the same instant. Every
  workflow now runs on `[self-hosted, robotmoney-self-hosted]`, which is this
  repo's spec; `ubuntu-latest` was the exception that rationale bought, and it
  is retired with it.
- **Does not revise D21.** The REST-only onboarding flow is unchanged; this
  decision is about how that flow is evaluated.
- **Implementation is follow-up work**, tracked as its own issue so the code
  change gets its own review and CI run rather than riding along with a docs
  commit — the same scope discipline D21 applied.

**Alternatives rejected.**
- **Keep a paid-model opt-in for the nightly's cross-model signal.** Rejected:
  it reintroduces exactly the property rule 1 exists to prevent. The cross-model
  question ("does a stronger model refuse less often?") is real but is a research
  question about models, not a gate on our instructions — and answering it inside
  the gate makes the gate's subject ambiguous. The keyless rate is the number
  that means something about this product.
- **One integrated run instead of layers, to keep it simple.** Rejected: it is
  what exists today, and the 2026-07-25 investigation showed the cost — a red
  result with no indication of whether the prompt, the skill, the toolchain, or
  the canonicalization was at fault, recoverable only by reading a 500 KB
  container transcript by hand.
- **Gate the eval on every PR.** Rejected: ~8 minutes per layer-4 sample times K
  samples, with hard Docker and network dependencies, against a stochastic
  metric. Sweep-only (`heavy`) is the honest class. The per-PR signal remains the
  inference-off rails plus the single real-inference admission the `e2e` job
  already performs.
- **A new dedicated eval workflow.** Rejected: `committee-opencode-nightly.yml`
  already exists to run the real-inference onboarding sweep. A second workflow
  would duplicate its schedule, class annotation, and rmpc cache to run a
  strictly simpler job.

### Amendment: rule 1 (2026-07-28) — evals run a funded model, selected from a versioned registry

**What changed.** Rule 1's keyless mandate is replaced by:

> Every eval runs a model resolved from the **versioned registry** in
> `scripts/lib/model-registry.ts`, selected by the single `AGENT_MODEL` signal
> and billed to the environment's own `OPENCODE_API_KEY`. The repo default is
> `opencode/deepseek-v4.1-flash`. A keyless run remains **available and
> supported** — `AGENT_MODEL=free` selects Zen's no-credential tier — but it is
> no longer mandatory.
>
> *Note, 2026-10-05 (provider rename):* OpenCode Zen renamed the default
> member from `deepseek-v4-flash` to `deepseek-v4.1-flash`; the old id now
> answers `Not Found`. The selector (`AGENT_MODEL=deepseek`) is unchanged and
> the registry maps it to the new id. `deepseek-v4-pro` was not verified as
> renamed and is left as it was.

Rules 2, 3, and 4 are **unchanged and still binding**: no inference-off mode on
an eval path, layered not monolithic, scored by sampling.

**Why.** The keyless mandate did not survive contact with the free tier.

*The pinned model stopped existing in practice.* `opencode/big-pickle` returns
`FreeUsageLimitError` on every probe from CI's host — 429 on 5/5 and then 3/3
consecutive attempts, measured 2026-07-28 — while sibling free models answered
`200` from the same IP, with the same key, at the same instant. The throttle is
model-specific saturation upstream, not our network. And there is no funded tier
to escape to: `big-pickle` is priced at zero across `input`, `output`,
`cache_read`, and `cache_write`, and Zen's catalogue contains no paid sibling. A
keyless default that always 429s is not a keyless default; it is an outage
carrying a rationale. Issue #289 had already removed the per-PR eval for exactly
this reason — the rule was costing us the measurement it was meant to protect.

*The reproducibility argument was weaker than it looked.* Rule 1's case was that
a keyed eval is unreproducible by a contributor without the secret. But
`AGENT_MODEL=free` keeps a genuinely keyless path one env var away, so a
contributor can still run the complete eval unfunded. What they cannot do is
reproduce the *funded* run's model — which is the same, ordinary situation as
any other CI secret in this repo, and is why rule 4's sampling exists.

*The "changes the subject under test" argument is now handled better by naming
the model than by banning keys.* The concern was that a stronger model measures
its own tolerance for our instructions rather than the instructions. That is
real, and measurement showed it cuts both ways: Zen's Claude family carries an
OpenCode coding-assistant framing that **refuses** persona-shaped prompts
outright (`claude/haiku-4-5` declined a committee take as outside its scope;
`claude/sonnet-5` went off-format), which would have measured the refusal, not
our onboarding. The registry addresses this directly — each family carries a
note on what it is and is not suitable for, the nightly sweeps deepseek + kimi
deliberately, and every eval result records the model it ran. A named model in
versioned source is more honest than an unnamed one that happens to be free.

**What keeps rule 1's original intent.** The specific failure rule 1 guarded
against was *ambient, unreviewable* model selection. That guard is preserved,
and arguably strengthened: model **ids** live in versioned source, and the
environment carries only a **selector**. `AGENT_MODEL=deepseek` says which
family; which deepseek it is remains a code review away. An unknown family or
model **fails loudly** rather than falling back, so a run can never quietly use
a model other than the one it was asked for — the property rule 1's "in-code
constant" was actually protecting.

**Consequences.**
- `.github/workflows/e2e.yml` supplies `OPENCODE_API_KEY`; the retired
  `ANTHROPIC_API_KEY` + `ONBOARDING_EVAL_MODEL` opt-in is removed rather than
  preserved. (`committee-opencode-nightly.yml` did too, until D26 retired it.)
- ~~The nightly sweeps `deepseek:kimi` (families, not raw ids).~~ **Superseded
  by D26:** the multi-model sweep retired with that workflow; the nightly is
  now one admission on the registry default.
- Fork PRs cannot reach the secret. The eval fails loudly there rather than
  silently degrading; `AGENT_MODEL=free` is the documented fork-safe path.
- Re-enabling the per-PR eval that #289 removed is now affordable, but is
  **deliberately not part of this change** — it is a gating decision that
  deserves its own review.
- The surviving property is **enforced, not merely documented**:
  `scripts/checks/check-model-selection.sh` fails CI if a raw model-id literal
  appears outside `scripts/lib/model-registry.ts`, if a retired knob
  (`OPENCODE_MODEL`, `ONBOARDING_EVAL_MODEL`, a provider `*_API_KEY`) reappears,
  or if the contribution-advisory reviewer stops resolving through
  `keylessModel()`. It runs in the required per-PR `backend-integration` job,
  and `scripts/tests/unit/model-selection-guard.test.ts` executes it against
  planted fixtures so a green can never come from a scan that matched nothing.
  Rules 2-4's `evals/` properties (no conditional skip, no mock or injection
  seam) are enforced by the same script once that tree exists (#278); until then
  it prints exactly what it did not scan rather than passing silently.
- **Retired 2026-11-27 (lucky, issue #1773):** the contribution-advisory
  reviewer is deleted, along with `keylessModel()` and the guard's fifth
  property. OpenCode Zen dropped the free models it was pinned to, so every run
  with an eligible PR failed, and it had posted no comment since 2026-10-22.
  `check-model-selection.sh` now enforces the raw-id, retired-knob and `evals/`
  properties only. The `free` family and `AGENT_MODEL=free` are unchanged.
- **Retired 2026-11-28 (lucky, issue #1776):** the registry's keyless `free`
  family and `AGENT_MODEL=free` are removed. Zen dropped all three `-free` ids
  it listed (a keyless probe with the pinned OpenCode CLI failed on the
  default), `big-pickle` is saturated with no paid tier, and nothing ran the
  option any more. `AGENT_MODEL=free` and `free/<model>` now fail as an unknown
  family. `isKeylessModel()` and the judge policy's `isKeylessJudgeModel()` are
  a name check (any `-free` id, or `big-pickle`), so a keyless id reached
  through the raw `opencode/<id>` escape hatch is refused on every path,
  development included. The statements above that call the keyless path
  available, supported or fork-safe are historical. Every paid family, the
  default `opencode/deepseek-v4.1-flash` and the pinned judge model are
  unchanged.

### Amendment: E6 (2026-07-28) — the per-PR eval is opt-in, not unreachable

**What changed.** `.github/workflows/e2e.yml` gains a per-PR opt-in for the §11
R8 real-inference onboarding eval. `ONBOARDING_REAL_EVAL` now resolves to `"1"`
on three routes instead of one:

1. ~~a push to `main` (unchanged)~~ **Removed by the D26 amendment (issue
   #803):** a plain push to `main` no longer spends the eval;
2. a `pull_request` whose PR carries the label **`real-eval`**;
3. a `workflow_dispatch` started with the `real_eval` input set true.

Everything else is unchanged: an ordinary PR run still spends **zero** model
tokens, the nightly owns the trend sweep, and the inference-off rails check
still runs on every PR. ~~That nightly is
`committee-opencode-nightly.yml`.~~ **Superseded by D26 (issue #373):** that
workflow is retired and the scheduled home of the measurement is `e2e.yml`'s own
nightly `schedule` mirror of its push-to-`main` run, which adds a fourth route
(`github.event_name == 'schedule'`) to the three listed above.

**Why.** #289's arrangement made the eval reachable only *after* merge. A PR
that changes the eval — its model selection, its prompt, its stack — therefore
merges green and then breaks `main`, because the gate it changed could not be
exercised on the branch. That is exactly what happened to PR #292 (`main` red on
this gate for 5 of the 6 runs that followed). The missing capability was never
"run it on every PR"; it was "run it on the one PR that needs it".

**Why not on by default.** Cost is no longer an exhaustible free quota (rule 1's
amendment above), but this repo has one self-hosted runner, and an eval per PR
is minutes of exclusive runner time per PR against a stochastic metric. Off by
default, opt-in per PR, nightly for the trend.

**Mechanics and their costs.**
- `pull_request.types` gains `labeled` so applying the label re-triggers the
  workflow at once — no push, no manual re-run. The `workflow_dispatch` input is
  the secondary route only, because Actions reads dispatch input definitions
  from the **default branch's** copy of a workflow, so a dispatch input is
  unusable on the very PR that introduces it.
- The job-level `if:` ignores a `labeled` event whose label is not `real-eval`,
  so tagging a PR with anything else does not boot the live stack. Accepted
  cost: a job skipped by `if:` reports as *passing* to branch protection, so an
  unrelated label added on top of a red `e2e` would supersede it with a green
  skip. No automation in this repo labels PRs, the same property already holds
  for the pre-existing draft guard, and the alternative — running the full
  ~40-minute gate on every label event — is worse on one runner.
- A labelled **fork** PR still resolves no `OPENCODE_API_KEY`; the job summary
  reports `CANNOT RUN` rather than degrading silently.
- `scripts/tests/unit/e2e-onboarding-eval-pr-cost.test.ts` no longer greps the
  workflow — it **evaluates** e2e.yml's real Actions expressions against
  synthetic event payloads and asserts the resolved values, with red controls
  (including an expression that mentions `pull_request` yet still pays on every
  PR) proving the guard is not a tautology.

---

## D23 — Organize by CI cost class and domain; no big-bang reorg

**Decision.** Two organizing rules, plus a deliberately narrow migration.

1. **A directory is a selectable unit of CI cost.** CI selects by path, so any
   subset CI needs to run without the rest gets its own directory: `tests/unit/`
   (pure), `tests/integration/` (Docker or a local stack), `tests/live/` (real
   external network), `evals/` (real inference — D22). A test's cost class is
   legible from its path before anything is run.
2. **Shared code is named for its domain, never for its consumer.** Code shared
   between smoke runtime and test/eval time lives in `stack/`, `agent/`,
   `toolchain/` — not in a bucket named `lib/`. Harness code separates by role
   (`bin/`, `smoke/`, `checks/`, `ops/`) rather than by medium.

Dependency direction is fixed and enforced: tests and evals may import runtime
and shared code; **runtime must never import test or eval code**. The full target
layout is [architecture.md §3](architecture/repository-layout.md#test-eval-and-tooling-layout).

**Migration is incremental and bounded to three moves:** create `evals/`; land
D22's extractions directly in `stack/` and `agent/` rather than as more flat
files under `scripts/lib/`; split `scripts/tests/` by cost class. Nothing else
moves.

**Why.** The organizing failure is concrete and measurable: `scripts/tests/`
holds **32 test files**, of which 4 require a Docker daemon
(`smoke-compose-config`, `smoke-live-research`, `smoke-volume-lifecycle`,
`onboarding-eval-infra`) and 2 require network egress to GitHub Releases
(`onboarding-eval-infra`, `rmpc-canonical-apply`) — and all 32 run on every PR
under one `bun test scripts/tests` command, because there is no path by which CI
could select a cheaper subset. That single bucket is why the onboarding eval
(D22) had nowhere to live: any home inside `scripts/tests/` would have put an
8-minute, Docker-plus-real-inference run into the per-PR path.

`scripts/lib/` has the mirrored problem on the other axis: it holds smoke
*runtime* (`smoke-main.ts`, `tui.ts`, `smoke-schedule.ts`, `committee/`) beside
shared harness code (`onboarding-eval.ts`, `rmpc-fetch.ts`, `smoke-volumes.ts`)
with nothing marking or enforcing the difference, so nothing stops a test-only
helper being imported into runtime.

Enforcement is by grep check, not convention — the repo already proves the
pattern works: `scripts/checks/check-model-selection.sh` and
`check-no-test-imports-in-runtime.sh` are ~18-line examples and run in
milliseconds. An invariant that lives only in prose is an invariant that
rots.

(D8's own vendor-avoidance rationale stands; its prior grep enforcement,
`backend/scripts/check-no-supabase.sh`, was removed as an overzealous,
single-vendor-named guard — narrower review of new `backend/src` deps
covers the same ground without hardcoding one competitor's name into CI.
Issue #93's prior grep enforcement, `backend/scripts/check-no-ai-overview.sh`,
was removed as deprecated per owner decision; issue #93's underlying
admin-managed-overview-text intent is not otherwise affected by this PR.)

**Relationship.**
- **Serves D22**: `evals/` and the `stack/`/`agent/` extractions are where D22's
  implementation lands. The no-mock-under-`evals/` rule (D22 E2) becomes a grep
  check under rule 1's enforcement clause.
- **Adopts `backend/tests/` as the reference implementation.** It already does
  this — subdivided by surface, `preload.ts` provisioning that fails loudly
  instead of skipping, `support/` separate from `fixtures/`, cost tagged in
  filenames (`*-live.test.ts`). It needs no change; the other packages converge
  toward it as they are touched.

**Alternatives rejected.**
- **Rename `scripts/` → `harness/` for a clean tree.** Rejected: it touches every
  workflow, `package.json` target, and doc reference across the repo for a naming
  improvement with no behavioural benefit. The role-based tree is what a
  greenfield project of this kind should have; it is not worth a migration on a
  working repo. New subdirectories get the right names as they are created.
- **Keep one test bucket and select by filename convention alone
  (`*-live.test.ts`).** Rejected as insufficient on its own: naming makes cost
  *legible* but not *selectable* — `bun test <dir>` takes a path, not a glob over
  test names, so the per-PR run would still pay for every Docker-backed file.
  The naming convention is worth adopting as well, but underneath the split.
- **Unify fixtures and test conventions across all four packages now.**
  Rejected: `backend/tests/fixtures/`, `frontend/test/fixtures/`,
  `contract/src/__fixtures__/`, and `scripts/tests/fixtures/` are each coherent
  within their package, the cost of the divergence is a small lookup, and the
  migration is broad and touches every import path. Not worth it absent another
  reason to touch those files.

---

## D24 — Postgres as the indexer of record for vault-adapter and wallet-sleeve samples (refines D15/D17)

**Decision.** Finish the "worker schedule, never the request path" rule that
D16 already established for wallet-balances (§10.1) for the two remaining
request-time `eth_call` feeds: `/api/dashboards/vault-economics`'s per-adapter
balances and `/api/dashboards/wallet-sleeves`'s per-wallet holdings (issue
#294). Two new tables, migration `0021_chain_indexer_samples.sql`:
`wallet_sleeve_samples` (`UNIQUE (sample_date, wallet_address, symbol)`) and
`vault_adapter_samples` (`UNIQUE (vault_address, adapter_address, sample_hour)`),
upserted by two new worker handlers (`sampleWalletSleeves`,
`sampleVaultAdapters`, both boot-time one-shot enqueued mirroring
`wallet.sample_balances`'s cold start). `getWalletSleeves()` and
`fetchVaultEconomics()` are rewritten to read exclusively from Postgres —
**zero Base RPC and zero third-party price requests on either request path**.
`stale` is redefined per feed as `(now - observedAt) > freshness budget OR the
backing sample's own provenance is not 'live'`; both DTOs gain per-row
`observedAt`/`balanceObservedAt` fields so a consumer can see exactly how old a
served value is, never just a boolean. An executed guard
(`scripts/tests/unit/no-client-side-feeds.test.ts`) now fails CI if any file
under `frontend/public/` ever issues a chain-RPC or third-party-feed request,
with a planted-violation control proving the guard is not vacuous.

**Why.** The root-cause investigation
(`docs/archive/allocation-data-root-causes.md`) found `/allocation` intermittently
rendering `—` across the Vault TVL and Wallet Holdings (Sleeves) tables not
because of a frontend bug but because `vault-economics.ts` and
`wallet-sleeves.ts` still performed request-time Base RPC `eth_call`s and
degraded to nulls whenever the public node throttled — the same quota pressure
tracked by #285/#286/#287. Two dimensions had **no persisted home at all**:
per-wallet sleeve holdings (`wallet_balance_samples` has no wallet dimension)
and per-adapter vault balances (never persisted anywhere). D16 already proved
the fix for wallet-balances: move the chain read to a scheduled sampler and
serve the request path purely from the last-persisted row. This decision
applies that same shape to the two remaining feeds rather than inventing a
different one, so "the browser never calls a data feed" becomes an executed
guard instead of a documented intention that held for one feed out of three.

**Explicitly preserved boundary.** `valueLeg` (`chain/wallet-valuation.ts`)'s
default `priceReader` parameter stays `providerWalletPriceReader` — the
sampler that needs the persisted-fallback behavior
(`persistedFallbackWalletPriceReader`, used when a live price-provider read
fails) passes it **explicitly** at its own call site
(`sampleWalletSleeves`, `backend/src/worker/handlers/wallet.ts`), not via
`valueLeg`'s default. `wallet-balances.ts::valueAsset` (the out-of-scope
`/api/dashboards/wallet-balances` request path, fed by `sampleWalletBalances`)
calls `valueLeg` with no reader argument and must keep inheriting the
original ok:false-on-price-failure behavior unchanged.

**Rejected.**
- **A per-wallet/per-adapter degrade store instead of a full sampler.** The
  live-data contract (§ Live-data contract) already anticipated this shape for
  wallet-sleeves ("Postgres: none authoritative … optional per-wallet degrade
  store is out of scope") when the feed was still request-time RPC; once a
  scheduled sampler exists anyway, a degrade-only store adds a second
  persistence path for no benefit over just making the sampler's table
  authoritative.
- **Backfilling historical per-wallet/per-adapter series before the first
  sampler run.** Out of scope — the indexer accumulates forward only, same as
  every other samples table in this repo (`wallet_balance_samples`,
  `vault_share_price_history`).
- **Weakening the cold-boot smoke-readiness gate to tolerate the new samplers'
  empty-table window.** Ratified at intake (2026-07-28): the gate is not
  weakened; both new samplers get the same boot-time one-shot enqueue the
  existing wallet-balances sampler already relies on, and `ALLOWED_STALE_LEGS`
  does not grow.

---

## D25 — External-actor rail for simulated independent entities

**Decision (required topology, not an implementation-status claim).** Every
process that the product, smoke, or an eval presents as an independent actor must
run on one shared **external-actor rail**: one disposable container per actor, a
private writable filesystem, no ambient environment inheritance, explicitly
injected scoped credentials only, self-held signing keys, and REST-only access
to Robot Money. This applies to an onboarding-eval candidate, every sitting
committee member in smoke/e2e, and the independent analytics/research producer
described in §9.6 of [architecture.md](./architecture.md). A long-lived actor
gets a private persistent home volume so its identity survives disposable
executions; actors must never share a home, state database, keystore, or bearer
credential.

**Rollout status (2026-07-30).** The onboarding candidate and sitting-member
paths use the shared member-agent launch primitive; the sitting-member migration
and its identity-continuity checks are the member-side implementation of this
decision. The analytics/research boundary is also implemented: a dedicated
`analytics-producer` service has no database or admin credential, owns its cron
cadence, computes outside the API process, and submits through authenticated
HTTP. Its bearer is mounted from a secret file only into that producer and the
API verifier; the smoke host, committee members, and shared workers do not receive
the value. Consumer-DB analytics schedules are forced disabled, queued legacy
jobs are dead-lettered, and admin retry/toggle/rerun/enqueue plus the retired
`research-eligibility` path cannot reactivate them.

Two compatibility artifacts remain explicit. The old worker handler/lane code
and disabled schedule rows remain readable for tests, migrations, and historical
queue visibility, but have neither a supported control-plane caller nor the
producer bearer. The smoke TUI still observes those retired queue rows rather
than producer-native run/cadence telemetry. These are cleanup and observability
gaps, not alternate production paths or exceptions to the trust boundary.

Agent actors share `scripts/agent/member-agent.ts`'s `runMemberAgent()` launch
primitive, backed by the generic `scripts/lib/member-agent/Dockerfile`. It passes
no host environment through to the container. Non-secret facts are enumerated
explicitly; secrets are supplied only through the redacted owner/model inputs.
At most one registry-selected model credential is injected when an actor
performs inference. The analytics producer is a dedicated service rather than a
member-agent invocation, but obeys the same isolation rule: no DB/admin access
and only its secret-file-mounted provider bearer plus enumerated producer
configuration. An owner-held keystore passphrase may unlock a member's persisted
key; it does not give the harness the key.

**The harness plays only the owner/operator.** It may launch and stop the actor,
provide connection coordinates and owner-held secrets, open/close a committee
session, register a fixed smoke member's *public* key once as the protocol
operator, and observe externally visible results. It must not fetch analytical
context for a member, author or repair a take, hold a member private key, sign,
post a memo, or submit on the member's behalf. Those actions execute inside the
member container in `scripts/agent/member-session-client.ts`. A real-onboarded
member is never re-keyed by the harness: the key created during admission and
stored in that member's home volume signs later recommendations. A missing key,
bad credential, malformed model response, timeout, or container failure is
reported loudly and leaves that member absent; there is no template, neutral
stance, privileged re-enrollment, or host-process fallback.

For the analytics/research producer, the boundary means more than putting a
bearer string on an internal trigger. The producer computes outside the
consumer/API trust domain and submits the resulting data through the analytics
REST boundary under its scoped credential. The API verifies and persists the
submission; it does not recompute the provider's result, and an admin credential
does not substitute for the provider role. Scheduling lives in the producer,
not `job_schedules`; seed-time research is a producer command after authenticated
seed ingestion, not a consumer queue enqueue.

**Relationship to earlier decisions.** D21 remains the transport rule: REST is
the only member/provider boundary. D22 remains the normative eval policy and
model-selection rule. D25 generalizes D22's container primitive and zero-ambient
trust boundary to every simulated independent actor, including required smoke
and test executions. Internal protocol-host components (API, session worker,
aggregation) are not external actors and remain on the stack rail.

**Why.** A host-run committee driver previously placed every member in one
process environment. The harness fetched context, held signing keys, authored
prompts, signed and submitted, while concurrent OpenCode children shared host
state and inherited privileged credentials. A cold-run SQLite migration race
made one member fail nondeterministically. A temporary per-call XDG workaround
isolated that CLI database collision, but it is now retired: every sitting
member runs with its own private persistent `HOME` inside its container, and its
model credential reaches that environment only through the rail's explicit,
zero-ambient injection. The more serious defect was that the smoke could claim
independent authorship without executing an independent trust boundary. One
rail makes the production claim executable: isolation, identity continuity,
credential scope, and owner/member separation are properties of the launch
shape rather than prompt discipline.

**Rejected.**
- **Host subprocesses with scrubbed environment variables or per-call XDG
  directories.** These were temporary hardening, not a private filesystem,
  actor-held identity, or production-like trust boundary. The XDG workaround is
  removed, not retained as a second isolation path alongside the container
  rail.
- **A separate purpose-built harness for each actor.** Parallel launch paths
  drift on cleanup, redaction, credential injection, and failure semantics; the
  onboarding eval, sitting members, and producer must share the primitive.
- **Privileged shortcuts in the surface under test.** Admin registration may
  seed the fixed smoke roster once, but cannot replace real admission for an
  onboarding candidate, rotate an admitted member's identity, synthesize a
  take, or impersonate the analytics role.
- **Mocks, templates, and inference-off substitutes in behavioral gates.** A
  missing external resource fails loudly, and the gate must prove that at least
  one real actor execution crossed the REST boundary.

## D26 — Nightly is a mirror of the merge-to-main set (issue #373; supersedes #280/PR #367)

> **Amended 2026-08-23 — the push set now includes `releases-*`.** Those ten
> workflows trigger on `push: branches: [main, "releases-*"]`, because a release
> branch is where release code lives during a rollout: cut from `main`, then
> accumulating rc commits `main` does not see until the backport. Every one of
> those commits used to reach a stage host unverified, which is how v0.3.0 came
> to run its suites by hand and find a broken release gate four rcs deep. The
> isomorphism D26 asserts is unaffected — it is over the SET OF WORKFLOWS, not
> the branch list, and `scripts/tests/unit/nightly-mirrors-merge-set.test.ts`
> keys on `branches` *including* `main` for exactly that reason. One deliberate
> asymmetry: `e2e.yml`'s paid real-inference eval stays scoped to
> `refs/heads/main` and the nightly, since an rc push happens several times an
> hour during a rollout and the eval's coverage argument is one admission per
> night.

**Decision.** Nightly CI is **isomorphic** to the merge-to-main set. Every
workflow that runs on `push: branches: [main]` also runs on a nightly
`schedule:`, and **nothing else runs on a nightly schedule**. The relationship is
enforced mechanically by `scripts/tests/unit/nightly-mirrors-merge-set.test.ts`
in the required `unit` job — the equality is asserted in both directions, any
workflow on one side only is named in the failure text, and a job or step gated
on `github.event_name == 'schedule'` is itself a failure, because nightly must
run the merge set's work rather than extra work.

**Why.** A nightly that runs a *different* set of tests from merge-to-main
requires required reading to interpret. When it goes red you must first work out
which suite it was, what its pass semantics are, and whether the failure is a
product regression or a provider outage — before you know whether release code
is broken. That interpretation cost is paid every time, by whoever is on call.

Before this decision the two sets were not merely different, they were **fully
disjoint**: ten workflows carried `push: branches: [main]`, zero of the six
nightlies did. Nightly was *defined* as everything merge does not run. With the
sets equal, a red nightly means exactly one thing: the code on `main` — release
code — is broken, by an input that changed while nobody was watching.

**Disposition of the six pre-existing scheduled workflows.** The rule applied
was: **retire iff the merge set already runs the same assertions; fold in
otherwise.** Cost is a consequence of that rule, never the criterion.

| Workflow | Disposition | Reason |
| --- | --- | --- |
| `committee-opencode-nightly.yml` | **Retired** | Its real-inference admission is the same measurement `e2e.yml` already spends on a push to `main`. `e2e.yml` now also carries the `37 4 * * *` slot it held. |
| `smoke-live-smoke-nightly.yml` | **Retired** | It booted the same LIVE stack and ran the same `scripts/smoke-live-smoke.ts` assertions as `e2e.yml`; its own header said its "only distinguishing input is the schedule". |
| `onboarding-evals-nightly.yml` | **Folded** (`push: branches: [main]` added) | The four isolated claims bisect the funnel `e2e.yml`'s single admission reports as one opaque red. Nothing in the merge set duplicates them. |
| `rmpc-release-e2e-nightly.yml` | **Folded** | Nothing else proves a *released* rmpc binary drives the documented flow. Its "not every PR" rationale is about release-CDN flake on a **required PR gate**; push-to-`main` is not one. |
| `nightly-fetchers.yml` | **Folded** | The per-PR suites for these surfaces are fully offline/mocked, so the live sweep is not duplicated. Same PR-only rationale as above. |
| `contribution-advisory-reviewer.yml` | **Folded** | Nothing else reviews contribution-governance judgment on open PRs, and a merge is exactly when every open PR's diff has changed underneath it. Its `reviewed-head` dedupe now keys on "not a manual dispatch" so a push run re-reviews only PRs whose head moved. **Note 2026-11-27 (lucky, issue #1773):** the workflow is deleted. Its only triggers were `schedule` and `workflow_dispatch`, so the "Folded" claim never held. Judgment review stays with the PR reviewer. |

`admission-eval-nightly.yml` (a seventh heavy schedule running a bespoke K=5
sampled sweep) was **never created**: this decision supersedes #280, and PR #367
is closed in its favour.

**The admission rate comes free.** `e2e.yml` already spent one real admission on
a push to `main` (`ONBOARDING_REAL_EVAL` resolves to `"1"` there). Its nightly
mirror spends one more per night, so thirty nights is thirty samples — a **larger
denominator than K=5**, at zero additional cost, read off run history rather than
a bespoke scorecard. Reporting is added to the test that already exists: the run
is classified with the existing `scripts/agent/classify-outcome.ts` and rendered
as a small structured record (outcome, resolved model id, duration, member id,
agent-liveness counts, denominator membership) into `$GITHUB_STEP_SUMMARY` and an
uploaded artifact, on green and red runs alike. A `harness-error` renders
distinctly from a `refused` and is excluded from the denominator — it measured
nothing about the product. **No new test suite, eval, scorecard module, or
sampling loop is created in order to produce a report.**

**The tradeoff, accepted deliberately.** Time-to-detection. One sample a night
surfaces a shift in the admission rate over about **a week**, not in one night.
That is the price of not standing up a second measurement stack, and it is
cheaper than the alternative: the four-samples-in-one-night sweep answered
faster but required its own workflow, its own scorecard, and its own pass
semantics — the very "required reading" this decision exists to remove.

**Not in scope.**
- **Making any real-inference measurement a required branch-protection check.**
  A stochastic measurement cannot gate a merge: at the observed refusal rate a
  single-sample gate blocks roughly one merge in five at random (D22 rule 4 — "a
  single sample is a coin flip reported as a verdict"). Nightly parity is about
  *signal isomorphism*, never about promoting these to gates.
- **A release/promotion gate distinct from merge.** A real gap, and a separate
  decision.

**Cross-repo consequence.** The CI taxonomy rubric lives in the agent-prompts
tooling repo and currently specifies that only `heavy`/`sanity-meta` carry
`schedule:`. This decision makes non-heavy classes carry it too, so the rubric
needs a matching change — filed there as an issue, never edited from this repo.

### Amendment (issue #803) — the real-inference eval no longer spends on a
plain push to `main`; nightly is now its only recurring route

**What changed.** The 2026-08-23 amendment above documented a "deliberate
asymmetry": the §11 R8 real-inference onboarding eval ran on both a push to
`main` and the nightly `schedule` mirror, while ordinary rc pushes to
`releases-*` did not carry it. That asymmetry is now **superseded**.
`ONBOARDING_REAL_EVAL` in `.github/workflows/e2e.yml` no longer resolves to
`"1"` on `github.event_name == 'push'` at all. It resolves to `"1"` on exactly
three routes: the nightly `schedule` mirror, a `pull_request` labelled
`real-eval`, and a `workflow_dispatch` with `real_eval=true`. E6's numbered
list above is corrected accordingly.

**Why.** #304 measured the admission at roughly 50/50 within
`runOnboardingEvalWithRetry`'s 30-minute-per-attempt, two-attempt bound. That
put a coin flip on every push to `main`: a `timed-out` outcome turned an
otherwise-green push red for a reason unrelated to the code that landed, on a
job summary nobody reads until the *next* push finds it (or doesn't — a PR's
own `e2e` run never spends this eval, so neither the author who caused a real
onboarding regression nor the author of the next, unrelated push sees the
failure before it lands on `main`'s history). #800/#803 trace multiple
apparent "CI is broken" investigations to exactly this signature. The nightly
`schedule` mirror already measures the identical surface once a night and is
read as a trend over run history (D26's "admission rate comes free"
paragraph above) rather than as a per-run verdict, so removing the push route
does not shrink the measurement — it only removes the false-positive-shaped
per-push report.

**Does this touch D26's isomorphism rule?** No new job or step is added to
`schedule` that `push` lacks; the reverse happens — a route present on both is
narrowed to `schedule` only. `scripts/tests/unit/nightly-mirrors-merge-set.test.ts`
enforces isomorphism at the workflow level (does every `push: branches:
[main]` workflow also carry a `schedule:` trigger, and vice versa), which this
change does not touch: `e2e.yml` keeps both triggers, it merely resolves one
internal step's env expression differently per event. The nightly's `37 4 * *
*` slot is now this measurement's **only** continuously-recurring source —
there is no push-triggered counterpart left to be asymmetric with.

**Does the real-inference eval gate merges to `main`?** No, and this
amendment does not change that: it was never a GitHub required
branch-protection check (D26's "Not in scope" bullet above already rules that
out — "a stochastic measurement cannot gate a merge"). What it *was* doing was
reporting on `main`'s post-merge commit history, which the Superfield auto
loop's sequential-merge bookkeeping can observe as a red run against `main`
even though no individual PR's own required checks ever depended on it. This
amendment removes that specific post-merge false-positive source; it does not
newly declare the eval a gate, and does not touch whether any *other* part of
`e2e.yml` (the browser-check suite) gates a PR — that was already, and remains,
governed by ordinary branch protection on the `pull_request` run.

### Amendment — the nightly set gains one named, non-gating auditor

**What changed.** "Nothing else runs on a nightly schedule" is now true over
the set of *product test suites*, and false over the set of workflow files.
`.github/workflows/production-drift-audit.yml` (`CI_CLASS: heavy`, `schedule:
11 2 * * *`, `permissions: contents: read`, no `push` and no `pull_request`) is
a scheduled workflow with no merge-to-`main` counterpart. It is registered on
`EXEMPT_FROM_MERGE_MIRROR` in `scripts/tests/unit/nightly-mirrors-merge-set.test.ts`
next to `contribution-advisory-reviewer.yml`, with the justification carried in
the entry. (Note 2026-11-27, lucky, issue #1773: the reviewer is deleted, so
this workflow is now the only exempt entry.) Its three checks are A (does the pinned `rmpc` release still publish
the checksums the skill carries?), B (does the endpoint still serve a real
procedure rather than a deprecation stub?) and C (does the served copy carry an
unverified `| tar` install form?). B and C are code that MOVED off the merge
gate; A is a newly-written observer check that answers nothing a merge gate
could. The test's own assertion is unchanged — it is the same exemption
mechanism the "PR-review bot" precedent already used, not a weakening of it —
and its "no new suite" half is untouched: this workflow declares no
`github.event_name == 'schedule'` gate, because it has no second trigger to be
asymmetric with.

**Correction — the auditor originally had FOUR checks, and the fourth was
deleted after this amendment was written.** It was "A" in the original
numbering: *do the bytes served at the skill URL match the repo-local
`frontend/public/skills/swarm-onboarding/SKILL.md`?* — the deploy-freshness
question, implemented by `describeSkillMismatch` in `contract/src/skill-parity.js`.
The repository owner removed that question from this repository's tooling
entirely, and `contract/src/skill-parity.js` is deleted with it. The remaining
three checks are renumbered A/B/C above, with no hole where the fourth was. The
consequence is stated in full in the next paragraph, because it changes what
this decision means in practice.

**Why.** The deleted live test file bundled
two unrelated questions in one required check. The first — *is the endpoint
serving a real, complete procedure?* — is merge-gated and stays merge-gated,
untouched; it is the check that caught robotmoney-core's 1,951-byte
deprecation stub passing every marker assertion. The second — *what is
production actually serving?* — is unanswerable from inside this repository.
There is no deploy workflow here, so merging to `main` does not republish
robotmoney.network, and a correct merge reds a required check for a reason no
amount of correct code can fix; its only exit is a human deploying the site.
Keeping that half on the gate is the exact shape of required reading D26 was
written to delete — and worse, it is required reading whose resolution is
outside the repository.

**This is a MOVE, not an addition, and the two things that moved were not
equivalent.** The unverified `curl … | tar xz` install floor (now check C) left
the gate and is still here, asserted over the served body **on its own**, with
its own status line, so it still reports DRIFT whatever else is true about the
document. That is the whole reason the floor existed: "even if `repoSkill`
itself somehow regressed, the served copy must never carry the unverified
pipe-into-tar form." A comparison that passes proves nothing about the install
form, so anything that made this check conditional on one would report nothing
at exactly the moment it was written for. **Its independence is deliberate and
load-bearing: do not fold check C into check B, and do not make it contingent on
anything else in the auditor.** The second thing that left the gate — the
deploy-freshness byte comparison — was subsequently deleted outright rather
than relocated, and nothing replaced it.

**What the deletion means, stated as a consequence rather than a caveat:
NOTHING IN CI REPORTS A STALE DEPLOY.** If `main` carries a correct skill and
production is still serving the previous one, no job in this repository — no
required check, not this auditor, not any unit test — will say so. Deploy
freshness is now the deploy pipeline's job. It is a fact about whether a publish
ran, and this repository has no deploy workflow, so the only place that fact can
be observed is the deploy tooling or a human watching it. Do not reinstate a
served-vs-repo byte comparison to close the gap, under this decision's name or
any other, and do not give the auditor a non-zero exit to compensate: the first
is the check the owner declined, and the second would re-create required reading
whose resolution is outside the repository — the exact shape of required reading
D26 was written to delete.

**The check that justifies a workflow of its own.** The auditor's
highest-value question is the one the merge set structurally cannot see. The
onboarding skill pins an `rmpc` release and carries that release's checksums
inside its own bytes (RM-148). If robotmoney-core yanks that release, replaces
an archive, or re-uploads it, every new member's install breaks at the verify
step — and the deleted served-vs-repo comparison was blind to it by
construction, because in that scenario the served copy and the repo copy keep
matching each other perfectly: neither of them moved. That is check A.

**How the "observer, not gate" shape is kept honest.** The auditor always exits
0; the deliverable is the report, not a verdict, and a non-zero exit would turn
a question about production into a merge verdict. Its findings live in
`$GITHUB_STEP_SUMMARY` and in an uploaded artifact, and the report states at the
top that **a green job means the audit ran, not that production is healthy**.
Loud-skip-never points inward here rather than outward: a check that could not
run — DNS failure, timeout, an HTTP 403 from a rate-limited api.github.com — is
rendered UNKNOWN with its reason, never omitted and never rendered as a pass. A
red report body on a green job is the intended outcome.

**What this does NOT do.** It does not relax the live test, and it does not
weaken any invariant test. The live test and its `test:live` script have been
DELETED, along with the `contract/tests/live/` directory. Every reachability
and procedure assertion that test held is now an observer check in the auditor
(`.github/workflows/production-drift-audit.yml`, checks B, C, D), and the one
hermetic assertion it also held (that the URL names a skill directory above
`SKILL.md`) remains merge-gated at
`contract/tests/unit/swarm-onboarding-skill-url.test.ts`. What left the gate
was a question about production's own state, and only that; the later deletion
of the deploy-freshness comparison removed a check, not an assertion — nothing
that was gated became ungated, and no gated assertion was weakened to make the
deletion clean.

---

## D27 — PR-body compliance rule relaxed to "starts with" a closing reference; scoped to open PRs (issue #343)

**Decision.** `audit-prs.sh`'s `body-must-be-single-closing-reference` check
now passes any open PR whose body **starts with** `Closes|Fixes|Resolves #N`
on its own line, rather than requiring the entire body to contain **only**
that line. The check (and the sibling `missing-linked-issue` check) is also
now scoped to `state == OPEN` PRs — merged and closed history is immutable
and was previously re-flagged forever, growing the violation count
monotonically regardless of how disciplined future PRs were.

**Where implemented.** `scripts/replan/audit-prs.sh` and
`scripts/replan/collect-open-prs.sh` do not live in this repo
(`robotmoney-frontend`) — they belong to the separate Superfield tooling
install (`SUPERFIELD_AGENTS`, checked out locally at
`/drive2/home/lucas/superfield/prompts`). The fix is commit `9305e43`
("patch pr scripts") on that repo's `main`, already pushed to
`origin/main` before this decision was recorded here:

```
--- a/scripts/replan/audit-prs.sh
-  if [[ ! "$body" =~ ^(Closes|Fixes|Resolves)\ #[0-9]+$ ]]; then
+  if [[ "$state" == "OPEN" ]]; then
+    if [[ ! "$body" =~ ^(Closes|Fixes|Resolves)\ #[0-9]+ ]]; then   # trailing $ dropped: prefix match
```

`scripts/replan/normalize-pr-body.sh` (the mechanical fix that rewrites a
whole PR body down to just `Closes #N`) is unchanged and remains
destructive if invoked — but it no longer needs to be invoked for a
compliant PR, since the audit itself now accepts a leading closing
reference followed by a substantive writeup. Option (b) from the issue
(move descriptions into a comment so the body can be rewritten losslessly)
was not needed once (a) was chosen.

**Why (a) over (b).** This repo's own convention — visible in
essentially every PR body, e.g. #374, #368, #406, #407, #408, #410 — is
already "`Closes #N` on line 1, then a full engineering writeup." Relaxing
the rule to match that existing convention required no PR authors to
change behavior; moving descriptions to a comment would have.

**Evidence the residue no longer reproduces.** The two PRs the blocker
named as live violators, #374 and #368, have since merged. Re-running
`audit-prs.sh` against this repo's current 6 open PRs (#404, #406, #407,
#408, #409, #410) after the tooling fix returns exactly one violation,
and it is not a residue of the old all-or-nothing rule — #409 is a
docs-only adhoc PR with no `Closes`/issue reference at all:

```json
{
  "ok": false,
  "violations": [
    {
      "number": 409,
      "title": "docs(release-cycle): production topology and release-cycle proposal",
      "url": "https://github.com/robotmoney/robotmoney-frontend/pull/409",
      "state": "OPEN",
      "reasons": ["body-must-be-single-closing-reference", "missing-linked-issue"]
    }
  ]
}
```

Every other open PR, including this decision's own #404, passes cleanly.

**Not in scope.** Fixing PR #409's missing issue link — that is a genuine,
unrelated violation the audit is correctly designed to catch, tracked on
its own PR, not a recurrence of the `replan-audit-residue` blocker.

## D28 — Committee → Swarm rename, pass 2: schema, routes, contract, and every frontend surface (issue #263, follow-up to #262/D-series pass 1)

**Decision.** Pass 1 (#262, PR #352) renamed backend-internal copy and
identifiers only, deliberately leaving the wire contract (routes), storage
(tables), and every user-facing surface untouched so it could ship without a
coordinated release. This pass finishes it: the `committee_*` Postgres
schema, `/api/committee/*` routes, the contract package's `Committee*`
types, the frontend SPA's `/committee/*` routes and every identifier/CSS
class/file name, the public onboarding skill file, smoke data fixtures,
tests, CI path filters, and user-facing copy ("Committee" → "Swarm" /
"Investment Swarm"). None of it was needed to ship the visible rebrand,
which pass 1 already delivered — this pass exists to finish it precisely
because it touches the wire contract and storage, which is why it was
deferred behind a coordinated release rather than bundled with the copy
pass.

**Migration approach.** `backend/migrations/0025_swarm_rename.sql` renames
every live `committee_*` table (and the one `committee_recommendation`
column) to its `swarm_*` equivalent, plus every explicit and
auto-generated constraint/index name for each table — Postgres does not
cascade a table rename to its own auto-named constraints/indexes, so each
is renamed explicitly. Forward-only, matching every other migration in
this repo: no automated rollback exists; the file's own header comment
documents the manual reverse-SQL order for recovery. Two tables from
`0001_backends.sql` (`committee_takes`, `committee_submissions`) were
already dropped as vestigial prototype remnants by
`0006_committee_reconcile.sql` and are correctly NOT touched by 0025 — they
don't exist. Historical migration files `0001`–`0024` are immutable and were
**not** renamed or edited, including their own `committee_*`-named DDL and
prose comments — matching this repo's existing "migration files are a
historical record of what actually ran" convention.

**Redirect strategy — three surfaces, same shape.** Every place an
already-integrated external party (a member agent, a bookmarked URL) could
have the OLD name memorized keeps resolving rather than hard-404ing:
- **API routes** (`backend/src/api/index.ts`): any `/api/committee/*`
  request gets a 308 (method/body-preserving, since several are POSTs) to
  the same path under `/api/swarm/*`.
- **Frontend SPA routes** (`frontend/public/assets/js/app/routes.js`):
  `viewFor()` rewrites any `/committee/*`, `/admin/committee/*`, or
  `/docs/investment-committee/*` prefix to its `/swarm`/`/admin/swarm`/
  `/docs/investment-swarm` equivalent and re-resolves through the same
  logic, covering every param sub-route (`/committee/members/:id`, etc.)
  without duplicating each regex for the old prefix too — same pattern this
  repo already used for the one-off `/allocation2` legacy redirect.
- **Public onboarding skill** (`frontend/public/skills/`): the file moved to
  `swarm-onboarding/SKILL.md`; a stub `SKILL.md` was left at the OLD
  `committee-onboarding/` path (served as a plain static file, no dynamic
  router involved) pointing to the new one, rather than deleting the old
  path outright.

**Historical smoke data kept its old field name — reader carries the
fallback.** `frontend/public/data/swarm/{sessions,briefs}/*.json` (~50
files, `git mv`'d from `data/committee/` per an explicit decision below) is
frozen historical content and was deliberately NOT content-swept — it still
says `"committee_recommendation"` inside each session JSON. The frontend
archive loader (`static-views.js`'s session normalizer) reads
`raw.swarmRecommendation ?? raw.swarm_recommendation ?? raw.committee_recommendation`,
in that fallback order, so the pre-rename archive keeps rendering without
rewriting its content.

**Two explicit product-copy decisions, made by Lucas rather than assumed:**
- Demo data fixture path: renamed to `data/swarm/` (not left at the old path
  as a stable mount point).
- Product branding: "Committee" becomes "Swarm" / "Investment Swarm"
  everywhere, including marketing copy — not just internal identifiers.
  This in turn forced a copy fix in `docs/investment-swarm.html`: the
  original prose used "IC" as a proper-noun abbreviation for the exclusive
  active committee, and *separately* defined a capitalized "The Swarm" as
  the open population of agents that could apply to join the IC. Collapsing
  IC→Swarm made that circular ("The Swarm... can apply to join the
  Swarm"). Resolved by collapsing to one concept — "Swarm" names the whole
  thing, members and applicants alike — and rewriting the affected
  sentences rather than preserving two tiers under a different name.

**`rmpc`'s own CLI is NOT part of this rename — found and reverted.** A
repo-wide text sweep initially renamed `committee-identity` (the rmpc CLI
subcommand) and `RMPC_COMMITTEE_IDENTITY_PASSPHRASE` (the env var it reads)
to `swarm-identity`/`RMPC_SWARM_IDENTITY_PASSPHRASE` across
`scripts/agent/member-session-client.ts`, `scripts/lib/rmpc-fetch.ts`,
`scripts/rmpc-release-e2e.ts`, the onboarding skill file, and several
tests. This was wrong: `rmpc` is a separate binary owned by
`robotmoney/robotmoney-core`, pinned at v0.3.2 — `scripts/lib/rmpc-fetch.ts`'s
own header comment (predating this rename) documents that subcommand name
as verified directly against that binary's `--help` output. Renaming it here
does nothing to the real binary and would have broken every live
`rmpc committee-identity sign` call this repo's onboarding/signing code
makes. Caught via `git diff HEAD` against the pre-sweep original before
committing, and reverted everywhere (subcommand string, env var, and the
purely-local `missingCommitteeIdentitySubcommands`/
`verifyCommitteeIdentitySubcommand` helper names, for consistency with the
un-renamed contract they check). A guard comment was added at both
`scripts/lib/rmpc-fetch.ts`'s pin declaration and the skill file's first
mention of `committee-identity`, so this doesn't get re-broken by a future
sweep. Renaming `rmpc`'s own CLI surface, if ever wanted, is a
robotmoney-core change tracked there, not here.

**Not in scope.** `mcp/` (already empty per D21's retirement); `recyclebin/`;
this file's own D1–D26 body (historical record, annotated rather than
rewritten, matching the regime-fidelity correction precedent on issue
#400/#447); `docs/code-review/*` and `docs/reports/*`'s own historical
content, except where a report cited a since-renamed *live* file path
(`docs/reports/2026-07-29-local-onboarding-eval-assets.md`'s validation-log
citation of the pre-rename contract test file was updated to
`contract/tests/unit/swarm-application.test.ts`, annotated as a post-hoc path
correction, since `scripts/tests/unit/test-path-citations.test.ts` scans
`docs/reports/` for exactly this and does not exempt it the way it exempts
`docs/code-review/`).

---

## D29 — The api process (`STATIC_DIR`) is the cutover host for `robotmoney.net`, and its deploy path prerenders per-route HTML (issue #480)

*(Deployment authority: [smoke production spec](./technical/smoke-production-spec.md); network topology: [architecture §8](./architecture/deployment.md#8-deployment).)*

**Decision.** Two questions, answered together because the first determines the
second.

**1. Which host serves `robotmoney.net` after cutover? The `api` process,
serving an assembled `STATIC_DIR`.** It is what the cutover origin already
does — `robotmoney.network` is a `cloudflared` connector onto the single-box
stack (see [`cloudflared.config.example.yml`](../cloudflared.config.example.yml)), and `docker-compose.yml` sets
`STATIC_DIR: /srv/frontend` so the api co-serves the marketing SPA with no
reverse proxy (D11, D13). **Cloudflare Pages is not a candidate for
production**: D13 confines Cloudflare to DNS + observability with no software
to deploy, and D20's hosted-preview proposal was never activated. Pointing
production at Pages would reverse the vendor split to obtain a prerenderer
that can equally be run on the host we already have.

**2. The prerender runs in that host's deploy path.** `STATIC_DIR` is now an
**assembled** directory, not the raw source tree: `scripts/static-assembly.sh`
copies `frontend/public` into `_static/` and then runs `scripts/prerender.ts`
over it (`PRERENDER_DIR=_static`), writing a `<route>/index.html` for every
`<loc>` in `frontend/public/sitemap.xml`. `docker-compose.yml` bind-mounts
`./_static` at `/srv/frontend`, and `scripts/stack/stack.ts`'s `up()` runs the
assembly before `docker compose up`, so every stack this repo brings up — smoke,
evals, CI, single-box production — serves prerendered HTML. `serveStatic`
(`backend/src/api/static.ts`) answers an extensionless client route with that
route's prerendered file when one exists, and with the home-page shell when it
does not.

**Why.** `frontend/public` contains exactly one `index.html` — the home-page
shell — so mounting it made the api answer *every* route with the home page's
`<title>`, `og:title`, `og:description` and `og:url`. `assets/js/app/seo.js`
fixes that after hydration, which is enough for Googlebot and useless for link
unfurlers: Slack, X, LinkedIn, iMessage, WhatsApp, Telegram and Discord read the
raw response. Every shared Robot Money link therefore unfurled as the home page,
with `og:url` pointing at `https://robotmoney.net/` rather than the page — a
**regression against the site being replaced**, which server-renders per-page
titles today.

**One metadata table, one host.** `scripts/prerender.ts` is unchanged in
substance: it still derives every field from `seo.js`'s `metaFor` table, and it
takes the assembly directory from `PRERENDER_DIR` (default `_site`). It was
written to be shared by two assemblies — `scripts/cloudflare-statics.sh`
(preview) and `scripts/static-assembly.sh` (cutover host) — so that neither
could disagree with the JS path. **`cloudflare-statics.sh` was removed in #608**
(the Pages pipeline it served was never turned on — D20's note, issue #670), so
`static-assembly.sh` is now the only caller. The parameterisation stays: there is
still no second, hand-maintained metadata table, and the prerendered path still
cannot disagree with the JS path.

**Relationship.** Refines D13's static tier for the cutover: D13 assigns
marketing on the apex/`www` to a **DO Spaces CDN**, which remains the intended
end-state tier and is unimplemented in this repo (no upload path or workflow;
verify current host state at the release commit).
This decision does not foreclose it — `_static/` is a plain static assembly, so
the Spaces migration, when it happens, uploads exactly this directory and
inherits the prerender for free. Supersedes nothing. D20's proposed Pages Git
hosting was never activated; preview is local-only under
[architecture §4](./architecture/frontend.md#preview-mode-goldens-backed-no-backend).

**Alternatives rejected.**
- **Enable production deploys on Cloudflare Pages** — reverses D13
  (Cloudflare = DNS + observability), the unactivated D20 proposal, and the GitOps
  principle that no vendor watches the repo, and would still leave
  `robotmoney.network`'s api-served origin unfixed.
- **Prerender into `frontend/public/` in place** — build output in the source
  tree, and `/skills` is both a sitemap route and an existing asset directory
  (`frontend/public/skills/`), so the outputs would interleave with sources.
- **Serve the shell and rewrite metadata per request in `serveStatic`** — moves
  a build-time substitution into the request path and puts a second copy of the
  metadata logic in the backend, which is exactly the "one source of truth"
  property the issue asks for.
- **Leave `docker-compose.yml` mounting `frontend/public` and rely only on the
  handler change** — the handler can only serve a per-route file that exists;
  with the raw source tree mounted, none ever would.

**Amendment (2026-09-10, issue #892).** The `api` process no longer serves
`STATIC_DIR` at all — `serveStatic`/`routeShell`/`docsShell` and
`backend/src/api/static.ts` are deleted. A sibling `website-server` service
(plain `nginx:alpine`, `website-server/Dockerfile` +
`website-server/nginx.conf`) now owns the bind mount and replicates
`routeShell`'s fallback order (`<route>/index.html` → `_shell.html` →
`index.html`) as a `try_files` rule, proxying `/api/` and `/health` through to
`api` so a single-box deployment still presents as one origin. This decision's
core claim — one prerender, one metadata table, `STATIC_DIR` is an assembled
directory never the raw source tree — is unchanged; only WHICH process serves
it changed. `docsShell`'s docs-fragment inlining turned out to already be
redundant with the general per-route prerender loop (every docs route has
been in `sitemap.xml` since before this amendment), so no prerender behavior
changed either — deleting it removed dead request-time code, not a feature.
---

<a id="d30"></a>
## D30 — AgentMail for Swarm onboarding email, sent from an isolated subdomain via one-time cross-account NS delegation (issue #549)

> **Superseded by [D50](#d50) on 2026-09-23.** Swarm onboarding email is removed outright, vendor and all. Kept for the history of the DNS delegation this entry authorised.

**Decision.** Two questions, resolved together since the vendor choice drives
the DNS shape.

**1. Vendor: AgentMail**, not Google Workspace's Gmail API and not Cloudflare
Email Service. `deploymentSwarmEmailTransport`'s existing
`{from,to,subject,text}` + Bearer contract (`backend/src/swarm/notifications.ts`)
is unchanged; a new adapter translates it into AgentMail's real send API
(`https://www.agentmail.to/docs/messages`), mapping `from` to the correct
AgentMail `inbox_id`.

**2. DNS: a dedicated subdomain, isolated from `robotmoney.net`'s live root,
delegated to a separate, secondary Cloudflare account.** `robotmoney.net`'s
root DNS is live production and is not touched: MX `smtp.google.com`, SPF
`v=spf1 include:_spf.google.com ~all`, a live `google._domainkey.robotmoney.net`
DKIM selector, DMARC `p=none`, NS on Cloudflare
(`veda.ns.cloudflare.com` / `cash.ns.cloudflare.com`). AgentMail instead sends
from a dedicated subdomain (`notify.robotmoney.net`) mapping `SWARM_NOTIFICATION_EMAIL_FROM` to the AgentMail `inbox_id` `swarm@notify.robotmoney.net`, with its own MX/SPF/DKIM/
DMARC. That subdomain zone is handed off with a **single one-time NS
delegation record** in the primary Cloudflare account (the one holding
`robotmoney.net`'s zone) pointing at a **separate, secondary Cloudflare
account**'s nameservers. Every ongoing change — AgentMail's MX/SPF/DKIM/DMARC
records, and the adapter's own compute if it is deployed as a Cloudflare
Worker — happens only in that secondary account. The primary account is
touched exactly once, ever, for the delegation record; whoever operates the
adapter/compute gets no standing login or DNS-edit API token on the primary
account.

**Why AgentMail over the alternatives.** Both alternatives were seriously
evaluated and are **tabled for later reconsideration, not rejected on
technical grounds**:
- **Gmail API** is built for human-mailbox conversational use, not automated
  bulk/transactional sends to strangers; Google Workspace actively discourages
  that traffic pattern even under its ~2,000/day cap, and using it here would
  put swarm-applicant notification volume on the same reputation surface as
  staff mail.
- **Cloudflare Email Service** is a strong technical fit — nearly identical
  request shape to this repo's existing contract, and naturally
  subdomain-isolated — but it is a brand-new April-2026 public beta with no
  proven deliverability reputation yet, and adopting it would require
  explicitly reconciling with D13's scoping of the *primary* Cloudflare
  account to DNS+observability only. Worth revisiting once the beta matures.

**Why the delegation shape.** The repo owner set an explicit "maximal
paranoia" requirement: the Cloudflare account holding `robotmoney.net`'s live
zone must never carry standing access for whoever operates the mail adapter.
Cross-account subdomain NS delegation (confirmed supported via Cloudflare's
own docs and community) satisfies that with a single, auditable, one-time
record, rather than a shared login or a long-lived DNS-edit token scoped down
by convention only.

**Relationship.** Does **not** amend D13. D13 governs the *primary* Cloudflare
account holding `robotmoney.net`'s zone and confines it to DNS + observability,
no Worker, no software to deploy — that stays true unchanged; the one-time NS
delegation record is a DNS entry, not compute. This decision's compute, if any
lives on Cloudflare (the adapter as a Worker), lands only in the new
**secondary** Cloudflare account, which is a distinct account outside D13's
scope entirely. Consistent with D13, not a revision of it.

**Alternatives rejected.**
- **Google Workspace Gmail API** — tabled; wrong traffic shape for automated
  sends to strangers, risks staff-mail reputation and ToS exposure.
- **Cloudflare Email Service** — tabled; immature beta, and would need its own
  explicit D13 boundary reconciliation before adoption.
- **Sending AgentMail traffic from `robotmoney.net`'s apex/root** — rejected;
  would risk collision with the live Google Workspace MX/SPF/DKIM/DMARC
  records backing staff mail.
- **A standing DNS-edit API token or shared login on the primary Cloudflare
  account for the adapter operator** — rejected under the maximal-paranoia
  requirement; the one-time NS delegation confines all ongoing blast radius to
  the secondary account instead.

**Still open (tracked on issue #549, not resolved by this decision).** The
exact subdomain name, the AgentMail inbox_id mapping, and — separately — which
executed-in-CI test surface (recorded HTTP fixture vs. sandbox AgentMail
account) covers the adapter's real HTTP transport path, since that path has
never been exercised against any real or fixture-backed vendor endpoint in
this repo's test suite.

---

## D31 — One canonical member-avatar path, `/avatars/swarm/<id>.<ext>`; the v0 archive's pre-rename path is rewritten by the importer (issue #540)

**Decision.** The canonical public path for a swarm member's avatar is
`/avatars/swarm/<id>.<ext>`, carried in the jsonb `swarm_members.avatar`
column's `path` field. (There is no `avatar_url` column — the whole avatar
object, `{path, source_url, credit}`, is one jsonb value; see migration
`backend/migrations/0001_backends.sql`.)

That form wins because three of the four writers already agree on it: the
committed member manifests
(`frontend/public/data/swarm/manifests/members/*.json`, all three of them,
woon included), the schema those manifests are written against
(`.../members/_SCHEMA.md`, which specifies `/avatars/swarm/<id>.<ext>`
literally), and `backend/src/swarm/roster-seed.ts`'s `LIVE_ROSTER`. Only the
v0 archive disagrees: `backend/seed-data/v0-committee-archive.json.gz` stores
`/avatars/committee/<id>.jpg`, the path v0 published before the
committee → swarm rename (D28).

**The archive is not edited.** `seed-data/` is a checksummed verbatim copy of
what v0 published, regenerated by `backend/scripts/v0-seed-regenerate.ts` from
`robotmoney/v0-archive`; rewriting it would make the artifact stop being that.
The rename is applied by the importer instead —
`backend/scripts/v0-seed-bootstrap.ts`'s `canonicalizeAvatar()`, at the point
of insert — which is the rule that file already followed for the v0 fields v1
has no column for (`take.model`/`usage`, `snapshot.fetched_at`/`source_type`).

**Why this needed deciding at all.** Two pipelines write the same
`swarm_members` rows for the two house members. `runV0SeedBootstrap()` ports
v0's history; `seedLiveRoster()` (#529, gated on `SWARM_SEED_ROSTER`) states
who is seated now. The backfill never overwrites an existing row — it reports
the difference as drift, and `bun run prod-bootstrap` exits non-zero on any
drift. So on a deployment where both had run, a cosmetic path difference on
rows nobody had edited blocked the entire production bootstrap path. That is
also the ordering `prod-bootstrap` produces by itself: its migrations step runs
`migrate()`, which calls `seed()`, which seats the roster before the v0-seed
backfill step ever reads `swarm_members`. (Since #602 a read-only handle/id
namespace precheck runs ahead of both — it writes nothing and does not change
this ordering.)

**Second half of the same fix: an empty column is filled, not called drift.**
`seedLiveRoster()` owns only the profile columns the manifests carry, so the
rows it seats hold no `voice_md` and no `submit`. The backfill now fills a
column that is NULL on an existing member row rather than reporting it —
column-level "append-only: fills in what's missing", the rule that file
already applied to whole rows. Nothing non-NULL is ever touched, so the
never-overwrite contract is unchanged: a hand-edited tagline is still reported
and still survives. No credential column and neither `applied_at` nor
`activated_at` is read or written by the reconciliation.

**Consequences.**
- No image file is renamed or moved. This repo currently ships no `/avatars/`
  assets at all — `frontend/public/avatars/` does not exist, and the member UI
  falls back to a coloured-initials SVG when the file behind `path` is missing
  (`_SCHEMA.md`, "if absent, UI falls back to colored initials SVG"). The
  decision is about the URL the database stores; committing the images under
  `frontend/public/avatars/swarm/` remains the separate task `_SCHEMA.md`
  already describes.
- `woon` is included: its avatar is canonicalized to `/avatars/swarm/woon.jpg`
  even though it is off the live roster, because its committed manifest
  already says exactly that.
- The two orderings are pinned by tests in
  `backend/tests/v0-seed-bootstrap.test.ts` (both, in isolation) and
  `backend/tests/prod-bootstrap.test.ts` (the real orchestrator, with
  `SWARM_SEED_ROSTER=1`).

**Rejected alternatives.**
- **Regenerate the archive with `/avatars/swarm/` baked in.** It would make
  `seed-data/` stop being a verbatim copy of v0, and the next regeneration
  from `robotmoney/v0-archive` would silently undo it.
- **Change the manifests to `/avatars/committee/`.** It would reinstate the
  pre-rename name D28 removed, on the public surface, and contradict
  `_SCHEMA.md`.
- **Exempt `avatar` from the drift comparison.** It would stop reporting a
  real corruption of a real column in order to hide one known-benign
  difference.

---

## D32 — One-time claim makes the admin credential durable (issue #553)

> **Product/API behavior only.** The old per-boot token display, TUI, and
> smoke-driver details are implementation history superseded by D47 and the
> [smoke production spec](technical/smoke-production-spec.md). This entry does
> not define how a future deployment provisions an admin credential.

**Decision.** An admin credential can be claimed once through
`POST /api/admin/claim`. The API stores a SHA-256 hash in the one-row
`admin_credential` table (migration `0028_admin_credential.sql`); subsequent
privileged requests compare credentials against that durable hash. The credential
is never stored in plaintext in the database. Failure to read the credential
state fails closed.

The login credential is an application/admin concern, separate from PostgreSQL
roles and participant keys. The adopted smoke spec governs deployment credentials
and does not specify the admin credential's provisioning flow. Any future
provisioning mechanism must be documented in that design before production use.

**Scope.** This decision preserves the one-time durable claim and API
authorization behavior. It does not authorize a TUI, automatic token display,
a host-side session driver, or direct SQL as a recovery procedure.

<a id="d33"></a>
## D33 — A member may amend its take: append-only revisions, latest wins, capped per session (issue #573)

> **Superseded by [D49](#d49) on 2026-09-23, which [D51](#d51) superseded on 2026-09-24.** Amendments are allowed again: each is its own signed row and the newest is marked final. Kept for the history of the revision rows that exist.

**Decision.** A seated swarm member may amend and resubmit its take inside a
session. Amendment is **append-only**: each revision is its own immutable row in
`swarm_recommendations`, with its own `gen_random_uuid()` permalink, its own
`received_at`, its own nonce, and its own Ed25519 signature over its own
content. **An accepted take's content is never `UPDATE`d.** Every read that
means "the session's takes" resolves **latest-per-member**. The volume is
bounded by a **per-member-per-session count cap** (`SWARM_TAKE_REVISION_CAP`,
currently 5), enforced server-side and refused **before** the signature is
verified. Amendment is confined to the session's **open, pre-aggregation**
window.

Migration `0028_swarm_take_revisions.sql` adds `revision integer NOT NULL
DEFAULT 1`, drops `UNIQUE (session_id, member_id)`, and replaces it with
`UNIQUE (session_id, member_id, revision)`. `UNIQUE (member_id, nonce)` is
untouched.

**Why this supersedes an unwritten rule.** `docs/architecture.md` asserts the
immutability of this table in four places (§9.4's "append-only" table list,
§2's "Preserve accepted swarm recommendations as append-only signed records.
Admins cannot edit or delete them", §3's "one per `(session_id, member_id)`",
and US-A2's "No admin endpoint can update `swarm_recommendations`") and none of
them had an ADR behind it. Three of the four survive this change **intact and
strengthened** — nothing is edited, nothing is deleted, no admin endpoint
writes. Exactly one is now false: takes are no longer one per
`(session_id, member_id)`. That is the statement this decision replaces, and it
is replaced with a constraint of the same kind rather than with nothing.

**Why append-only revisions and not in-place `UPDATE` with an
`expectedVersion`.** In-place was the cheaper option: the `expectedVersion` /
409 `stale_version` idiom already exists and is tested on members, subjects and
sessions (`backend/src/swarm/admin.ts`), it keeps every read path correct with
zero changes, and it keeps the permalink stable. It was rejected because:

- **It makes the permalink non-referential.** `/swarm/takes/:id` is titled a
  *verification receipt*, and `runbook.html` instructs members to "share that
  permalink as proof of participation". Under in-place amendment that URL
  addresses "whatever this member last said": the prior signed artifact is gone
  and `Filed <time>` either lies or silently moves. A receipt that can change
  what it attests is not a receipt.
- **It is the defect this repo has already named as structural.**
  `docs/v0-v1-quant-platform-parity-report.md` calls out the platform's binding
  constraint as "Any raw-data revision silently rewrites published history with
  no version bump and no audit trail… v1 is not reproducible against itself."
  Reintroducing that shape on the one table whose entire purpose is
  attributable, verifiable history would be a deliberate repeat.
- **The codebase already does append-only four times over** — `audit_log`,
  `swarm_session_events`, `swarm_agent_health_events`, `agent_activity_log` —
  plus the frozen-snapshot idiom of `swarm_session_members` ("later member
  changes never rewrite history").
- **It is free cryptographically.** `canonicalizeSubmission`
  (`contract/src/signing.js`) already signs `nonce`, `UNIQUE (member_id, nonce)`
  is global and permanent, and the client already mints a fresh
  `crypto.randomUUID()` per submit. Every revision is therefore already a
  distinct signed artifact: **no protocol change, no new key material, no rmpc
  rebuild, no external-agent breakage.** The one existing member-authenticated
  mutation, `updateMemberProfile` (D-less, issue #325), is a last-write-wins
  partial patch — it is *not* precedent here, because a profile is a mutable
  description of a member and a take is a dated, signed claim.

**The cap is part of the decision, not an addendum.** Until now
`UNIQUE (session_id, member_id)` was the **only** server-side bound on a
member's write volume, and members are unattended LLM-driven agents shipped
with a `while :; do … sleep 5; done` poll loop. Relaxing that constraint without
a replacement would leave nothing between a looping agent and unbounded writes.

- **A count, not a rate.** `swarm_member_keys` has no `last_used_at` and no
  counter, so a time-based throttle needs new per-token state; a count is
  checkable in the same statement as the write and bounds total volume rather
  than merely sustained rate.
- **Refused before the Ed25519 verify.** This is a requirement, not an
  optimisation. Before this change the duplicate 409 fired *last* — after the
  token lookup, the session lookup, two roster queries, `publicKeyFor` and a
  full signature verification — so a looping agent burned the expensive path on
  every rejected call. The cost asymmetry matters: an external member pays for
  its own inference on its own key, so runaway *cost* lands on its operator,
  while *our* exposure is write volume, DB growth and CPU. The cheap refusal is
  what makes the removal of the constraint safe.
- **The refusals are distinguishable.** `amendment cap reached`,
  `nonce already used by this member (replay)`, `amendment window closed
  (session already aggregated)` and `submission window closed` are four
  different answers, and an agent must be able to tell "stop" from "retry" from
  "re-mint a nonce". The old single 409 —
  `already submitted (member/nonce or session/member)` — named two causes at
  once precisely because it could not.

**Amendment is confined to the open, pre-aggregation window.**
`aggregateSession` copies take prose **verbatim** into
`swarm_recommendation.disagreements[].positions[].view` and is never recomputed
(`publishSession` is an unconditional `UPDATE` that does not re-aggregate). An
amendment landing after aggregation would leave a published session quoting a
body the take no longer carries, next to a live take list showing the new text.
The alternative — making aggregation re-entrant — was rejected as a much larger
change to the one code path whose output is published. #570 made the window a
subject's full cadence interval, so the confinement is not restrictive in
practice. The gate is **amendment-only**: a *first* take is still governed
solely by the advertised `windowClosesAt`, which is #570's published contract
and stays exactly as it was.

The gate is expressed as an **allowlist** — `TAKES_AMENDABLE_STATES` in
`backend/src/swarm/domain.ts`, currently `{scheduled, collecting,
window_closed}` — not as a list of states to refuse. It was written the other
way round, and #752's new `judged` state (between `aggregated` and `published`)
silently fell outside the denylist and reopened the window on an
already-frozen take set. An allowlist makes a state added to
`swarm_sessions` frozen by default, so reopening the window for one is a
deliberate edit rather than an omission.

**Consequences.**

- Three read paths resolve latest-per-member via `DISTINCT ON`: `withTakes`,
  `aggregateSession`, `getMemberTakes` (`backend/src/swarm/domain.ts`).
- `aggregateSession` computes participation and quorum from **distinct
  members**, not `takes.length`. Left unfixed, revisions would have pushed
  published participation above 100%.
- `frontend/public/views/swarm/session.html` keys its two take loops on
  `memberId`, so a latest-per-member regression upstream surfaces as a loud
  Alpine duplicate-key error rather than two cards for one member.
- A superseded permalink keeps resolving, keeps verifying independently against
  the member's active key (`toVerifiedTake` re-verifies at read time, and every
  revision signs its own bytes), and renders a "superseded by →" pointer. It
  never 404s and never substitutes content.
- The public contract gains `SwarmTake.revision` and
  `SwarmTakeReceipt.supersededBy`. `contract/src/signing.js` is **unchanged**.
- `frontend/public/views/docs/investment-swarm/api-reference.html` and
  `frontend/public/skills/swarm-onboarding/SKILL.md` are updated in the same
  change: both promised external operators the exact guarantee this removes
  ("a second submit for the same session is rejected anyway"; "one take per
  session, duplicate-safe"; "re-running is always safe").

**Rejected alternatives.**

- **In-place `UPDATE` with `expectedVersion`** — see above.
- **Re-running aggregation on amendment** instead of confining the window. It
  makes the one published code path re-entrant, and it still leaves a
  window in which a reader saw a synthesis quoting prose that has since been
  withdrawn.
- **A per-IP request-rate limiter.** `handleSwarm(req, url)` is called without
  `clientIp` (`backend/src/api/index.ts`), so the swarm surface structurally
  cannot do IP limiting without a signature change; and the subject here is one
  authenticated member's write volume, which a per-IP window measures only by
  accident.
- **No cap at all, relying on the aggregation gate.** The window is a full
  cadence interval; unbounded writes inside it is the runaway case.

## D34 — The api's handle/id namespace boot gate is fail-closed, bounded, observable, and overridable (issue #602)

**Decision.** `backend/src/api/index.ts` refuses to bind a port when
`swarm_members` holds a handle/id namespace violation, and that refusal carries
three explicit properties, each of which is a choice rather than an omission:

- **Bounded.** The check may add at most a wall-clock budget
  (`PG_NAMESPACE_GUARD_TIMEOUT_MS`, milliseconds, default `8000`) to the boot,
  for any database state **and any value of that variable**. It runs on its own
  connection with server-side `statement_timeout`, `lock_timeout` and
  `connect_timeout` (the mechanism `src/db/worker-client.ts` already uses), and
  each retry races the time remaining. The budget is *validated*, not
  `Number()`-coerced: a non-finite, non-positive, or above-ceiling value is
  ignored with a loud `[api]` line and the default is used. `Number("8s")` is
  `NaN`, and a `NaN` budget makes every deadline comparison false — the retry
  loop would spin forever in front of `Bun.serve`, which is the same silent
  total outage the gate exists to prevent, reached through the gate's own knob.
  The ceiling is `2147483647`ms, the largest delay a timer can hold: above it
  the runtime clamps the delay to 1ms, so every attempt expires instantly and
  the loop spins the same way — a positive, finite, entirely plausible-looking
  value with the same effect as `NaN`. It is **rejected rather than clamped**,
  because clamping would remove the spin but keep a ~24.8-day boot during which
  no port is bound, and a ten-digit millisecond count is a unit error of the
  same class as `8s`, not a deliberate multi-week budget. A bad env var degrades
  to the default rather than throwing, because refusing the boot over an
  operator typo trades one outage for another.
- **Observable without changing the status code.** `/health` reports
  `handle_namespace: "clean" | "unchecked" | "overridden"` and keeps answering
  **200** in all three cases.
- **Overridable, loudly.** `RM_ALLOW_HANDLE_NAMESPACE_VIOLATION=1` downgrades
  the refusal to a warning, logged at boot and visible at `/health` for the
  life of the process. A boot that finds the variable set and **no** violation
  logs that the guard is DISARMED: `overridden` cannot carry that state (it
  means a violation *is* being served), so without a separate line an override
  left on after the repair is indistinguishable from a healthy boot — which is
  the guard's own harm, reached through its own escape hatch.
- **Both controls are enumerated in `docker-compose.yml`'s api
  `environment:`.** That block is an allowlist — no compose file here has an
  `env_file:` and `backend/Dockerfile` sets no `ENV` — so a control it does not
  name never reaches the container, and the failure is silent in both
  directions: the operator sets the variable, and the api's refusal log tells
  them to set the variable they just set. A documented emergency control that
  cannot be delivered is worse than none, so the delivery path is asserted
  against real `docker compose config` output over every composition the repo
  boots (`scripts/tests/integration/smoke-compose-config.test.ts`) — the
  spawn-based backend tests structurally cannot see it.

**Why bounded is not optional.** This is the only database round trip that has
ever stood between this process and its port, and the process also serves the
entire static frontend (D29). An `ACCESS EXCLUSIVE` lock on `swarm_members` — an
ordinary deploy-window event — blocks the detection SELECT while the guard's
readiness probe returns immediately, because catalog reads take no lock on the
table. A retry loop that consults its deadline only after a rejection bounds a
database that *rejects* and bounds nothing about one that *blocks*: the process
would hang with no port bound and not one log line written, and
`restart: unless-stopped` does not restart a process that hangs instead of
exiting. Asserted rather than measured by hand:
`backend/tests/api-boot-handle-namespace-guard.test.ts` boots the real
entrypoint against a `swarm_members` held under `ACCESS EXCLUSIVE` for the whole
boot, and asserts it serves `/health` inside the budget with the lock still
held — a test the pre-fix loop cannot pass, because it never reaches
`Bun.serve` at all.

**Why the status code does not move.** An "unchecked" boot is a real risk, but
making `/health` non-200 for it would fail the compose healthcheck (which keys
on `.ok`) whenever Postgres is slow to come up — trading a wrong-attribution
risk for a restart loop on the whole site. The field is the signal; the code
stays 200.

**Why an override exists at all.** The sibling fail-closed boot guard,
`assertNoVaultAddressCollision()`, fails on **configuration**, which an operator
fixes by editing `.env` and redeploying with the tooling they already have. This
one fails on **data**, and its repair needs an interactive SQL session against
production. A data gate with no way out is an operational hazard: if it ever
misfires, or if the repair itself needs the site up, the only remaining move is
to ship different code during an outage. The override is deliberately noisy
rather than quiet, because the failure mode of an escape hatch is that someone
leaves it on.

**Consequences.**

- [D34](#d34--the-apis-handleid-namespace-boot-gate-is-fail-closed-bounded-observable-and-overridable-issue-602)
  records this guard's behavior and controls; implementation is in
  `backend/src/db/handle-namespace.ts`. The adopted smoke specification owns
  future deployment preflight and recovery behavior.
- The guard is a **boot-time snapshot**. There is no periodic re-check, so a
  `pg_restore` into a live database is not re-validated until the api restarts;
  D34 and `src/db/handle-namespace.ts` record that limit.

**Rejected alternatives.**

- **Periodic or request-path re-checking.** It would close the restore-into-a-
  live-stack window, but it puts a database read on a hot path and needs its own
  failure semantics; the documented restart is the smaller correct answer for
  now.
- **Failing `/health` on an unchecked boot.** See above — a worse outage than
  the one being guarded.
- **No override ("fail-closed means fail-closed").** Defensible for a
  configuration gate; not for a data gate whose repair path runs through the
  database the operator may not be able to reach.

---

## D35 — `robotmoney.network` is the canonical origin; `robotmoney.net` is retained for mail and for the deploy subdomains (issues #592, #603, #628)

**Decision.** The canonical public origin is `https://robotmoney.network`.
`robotmoney.net` is **not** decommissioned. Three classes of reference, and the
split between them is deliberate rather than unfinished work:

- **Canonical web surface → `.network`.** `ORIGIN` in
  `frontend/public/assets/js/app/seo.js` and `scripts/prerender.ts`,
  `sitemap.xml`, `robots.txt`'s `Sitemap:`, `llms.txt`, `index.html`'s
  canonical/OpenGraph/JSON-LD, `SWARM_ONBOARDING_SKILL_URL` in
  `contract/src/swarm-application.js`, and the operator-facing docs. Before #603
  both apexes served `canonical → https://robotmoney.net/`: the new domain told
  every crawler that its canonical identity was the flagged old one, which is
  the opposite of the move's purpose.
- **Mail stays `.net`.** `robotmoney.network` publishes a **NULL MX** (`0 .`,
  RFC 7505) — a positive declaration that the domain accepts no mail.
  `robotmoney.net` has Google Workspace (`smtp.google.com`). So `hi@`, `swarm@`,
  `noreply@`, `research@`, `SWARM_NOTIFICATION_EMAIL_FROM`, and the AgentMail
  mapping `swarm@robotmoney.net → swarm@notify.robotmoney.net` all stay. A
  migrated address does not degrade, it hard-bounces, and the two that would
  break first are the member key-rotation escape hatch
  (`recoveryMailto()`, `static-views.js`) and the waitlist POST fallback
  (`apply-form.js`) — the paths that exist precisely for an operator who is
  already locked out or already hitting an API error.
- **Deploy and ingress subdomains stay `.net`.** `site.`, `swarm.`, `app.` and
  `staging.` are on the `.net` zone under D13's host-based routing, with D29's
  api process serving the cutover host. The tunnel hostname mappings remain in
  `cloudflared.config.example.yml`; changing the canonical web domain does not
  rename those ingress hosts.

**Why this needs writing down.** `robotmoney.net` is a strict substring of
`robotmoney.network`. Two consequences, both of which have already bitten:

- The half-match is not hypothetical and it is not only a replace-direction
  hazard: `scripts/prerender.ts` once spelled the host out next to `ORIGIN`, and
  when the site moved, `robotmoney.net` matched *inside* `robotmoney.network`,
  captured `work/…` as the route, and prerendered every page into an `ork/`
  directory. The fix there is the pattern to copy — **derive the host from
  `ORIGIN` rather than respelling it** — because a second literal is what rots.
  Where a literal is unavoidable, match `robotmoney\.net(?!work)`; a bare
  `s/robotmoney\.net/robotmoney.network/` yields `robotmoney.networkwork`.
- No repo-wide guard currently enforces that lookahead.
  `scripts/tests/unit/api-reference-no-dead-hosts.test.ts` asserts
  `/swarm\.(?:staging\.)?robotmoney\.net/i` without it, which is safe only
  because no `swarm.*.robotmoney.network` host exists — it would false-positive
  on the live host the day one does.
- More expensively: the substring makes a "finish the rename" pass look like
  tidy-up while it breaks mail delivery and tunnel ingress. The remaining `.net`
  strings are load-bearing, not residue, and nothing in the diff says so. A
  reader who greps for the old host and finds ~113 hits will otherwise conclude
  the migration stalled and complete it.

**Not done here.** The apex `robotmoney.net → robotmoney.network` 301 (RM-57) is
deliberately deferred behind RM-41. Unknown paths still answer **200** rather
than 404 (`backend/src/api/static.ts` — "so nothing 404s"), so redirecting the
apex now would funnel the old domain's inherited reputation flags onto ~100 dead
URLs and register them as soft 404s. `frontend/prod/_redirects` is **inert** —
Netlify/Pages syntax, and we serve from a Bun process behind cloudflared, so
nothing parses it; it is kept and marked rather than deleted because it
documents intended host policy. Real redirects belong in Cloudflare rules or the
app router.

**Rejected alternatives.**

- **Move mail to `.network` with the site.** Needs MX/SPF/DKIM provisioning and
  a Workspace domain move, and during the cutover every published support
  address bounces silently — for no user-visible gain, since the address is
  read from the page rather than typed from the domain.
- **Rename the deploy subdomains too, for consistency.** The zone, its token
  and D13's routing are all `.net`-scoped; consistency here buys nothing and
  costs a broken ingress plus a runbook that cannot be followed.
- **Delete `_redirects` outright.** It is the only written statement of intended
  host policy; deleting it loses that, whereas marking it inert prevents the
  actual failure (someone adding a rule that never fires).

---

## D36 — A block tag on the reads we already issue; not the archive indexer D16 rejected (issue #709, clarifies D16, reverses Open Question 9)

**Decision.** `backend/src/chain/base-rpc-client.ts`'s shared `RpcCallOptions`
carries an optional `blockTag`, applied at the only two sites in the backend that
hardcoded `"latest"` — `ethCall` and `ethGetBalance` — as `opts.blockTag ??
"latest"`. The backend may therefore read historical chain state at a pinned
block in order to **reconstruct chain-derived history it is missing**, and may
write the result into `wallet_balance_samples` / `wallet_sleeve_samples` tagged
`provenance='backfilled'`.

**Why this is not what D16 rejected.** D16 rejected *"an archive indexer to
reconstruct gap-free pre-launch history"* as out of scope for #84. An archive
*indexer* means ingesting and persisting chain history yourself: a new component,
a new store of chain events, its own reorg and consistency semantics. This is a
parameter on reads the app already makes, against the node it already reads.
`https://mainnet.base.org` — the default `BASE_RPC_URL` — answers archive state
queries, and returns a correct `"0x"` (not a `latest` fallback) for a
pre-deployment read, which is what makes the answers verifiable rather than
merely plausible. **D16's rejection of the component stands unaltered.** What is
corrected is an unstated premise inside it: that reconstructing the history
requires that component. It does not.

**The hole this exists to close.** The wallet/AUM series is `remediationClass:
"C"`, and before this the field had *zero behavioural consumers* —
`detectAllGaps` had exactly one caller, the read-only `GET /api/admin/gaps`. The
pipeline could see its own holes and had no way to close them. The gap's width is
`(DB bootstrap date) − 2026-06-26`, so it does not merely persist: it re-opens
wider on every database rebuild.

**Open Question 9 is reversed, explicitly.** `chain/token-prices.ts` stated that
historical valuation comes from the persisted series *"NOT from a re-fetched
OHLCV series"*, on the premise that GeckoTerminal OHLCV may not reach back far
enough for illiquid ROBOTMONEY/BNKR. It does; its daily candles are
UTC-midnight-aligned, matching the day key the sampler already writes. That
header is amended in the same change rather than left contradicting the code.
Same vendor, different endpoint — the `token-prices.ts` host constraint is
unchanged and still enforced by `tests/no-new-vendor.test.ts`.

**Scope fence.** Approval covers the block tag and a bounded, scheduled repair of
detected gaps, and nothing wider:

- **No archive indexer**, no persisted chain-event store, no new vendor, no new
  host.
- **No standing Class C reconciliation loop.** Repairing a known finite gap is a
  different cost problem from re-verifying every chain day forever. Class C gets
  an executor; it does not get a continuous verifier until there is a keyed
  provider.
- **No independent RPC limiter.** The provider meters **per-IP**, so in-process
  isolation cannot create budget: a second limiter beside the live sampler's sums
  to 2× against one bucket and 429s both, *causing* new gaps while repairing old
  ones. That is the 2026-08-10 storm in #651. One token bucket lives in the
  shared transport and every read draws from it — and note that
  `BASE_RPC_MAX_CONCURRENCY` is **not** that control: it bounds in-flight
  requests, and on a lane that claims one job at a time in-flight never exceeds
  1, so it paces nothing.
- **No live-path change.** `?? "latest"` is the default, and the silent-zero rule
  below is armed only for block-addressed reads.

**Honesty rules, carried by this decision rather than left to an implementer.**

- **`success: true` with `returnData: "0x"` is a hard failure for that day, never
  a zero.** It means there is no contract at that address at that block.
  `decodeUint256` maps it to `0n` by long-standing design and the live path
  depends on that; a backfill that inherits it does not read a balance of zero,
  it invents one — and inside a summed AUM total an invented zero is
  indistinguishable from a real drawdown once written.
- **A day is atomic.** Round 2 (`convertToAssets` NAV) depends on round 1's
  output, so a half-read day yields a total that is plausible and wrong. Nothing
  is written for a day that did not read completely.
- **A missing price fails the day** rather than valuing a real holding at zero.
- **Repair fills holes; it never restates history.** A day the sampler already
  wrote is never overwritten (§7.1's append-only reading).
- **An unrepaired day keeps looking unrepaired.** A day that cannot be read
  honestly stays in the gap report. A day that exhausts its retry ceiling stops
  costing RPC but remains a *disclosed* gap — never interpolated.
- **Backfilled rows stay distinguishable from `'live'`** for the life of the
  data. `'backfilled'` was already in the DTO union via #615, so no contract
  change was needed.

**PD6 is the gate, and it is also the opt-in.** The measured budget (~5-token
bucket refilling at ~0.55 calls/s, metered per-IP and per sub-call, structural
batch cap 10, Multicall3 giving 27:1 leverage) was taken from a developer IP. The
bucket's parameters are therefore **configuration, not constants**, and a live
backfill **refuses to run** until `BASE_RPC_MAX_CALLS_PER_SEC` is set. Unset
means no pacing (exactly the prior behaviour) *and* means the seeded
`ops.repair_gaps` schedule is a no-op — so a smoke or CI boot never sweeps months
of history, and a deployment opts into repair by measuring its own limit.

> **Superseded in part (2026-08-22): the opt-in is retired; the parameters stay
> configurable.** Making "unset" mean *unpaced and unhealing* meant the release
> that carries this feature shipped it inert, and the number it was waiting for
> does not exist to be looked up: Base publishes no rate limit for
> `https://mainnet.base.org`, only that its public endpoints are "rate-limited
> and not suitable for production traffic". So the transport now paces from a
> conservative constant — `DEFAULT_RATE_PER_SEC = 0.25` (half the measured
> refill, ~7.5× what the live samplers draw) with a burst of 5 (the measured
> bucket depth) — and `ops.repair_gaps` dispatches on an ordinary live
> deployment without configuration. Everything else above stands: it is still
> ONE bucket for the whole app, the value is still overridable with
> `BASE_RPC_MAX_CALLS_PER_SEC`, and `BASE_RPC_MAX_CALLS_PER_SEC=0` still means
> no limiter and no sweep — now an explicit opt-OUT rather than the default. A
> guess that is too low costs throughput; the 429/`-32016` feedback into the
> bucket corrects it downward. A droplet measurement still improves the number,
> and PD6's real question — a keyed provider on its own bucket — remains open.

**Self-healing means scheduled, not manual.** The repair is an ordinary producer
in the analytics lane — `ops.repair_gaps` (dispatch by `remediationClass`) and
`wallet.backfill_day` (one day per job) — and its work list is re-derived **from
the data** on every run, never from a cursor. Nothing about repair lives in a
migration or a one-shot script. Migration 0033 creates a permanent date→block
cache and a per-day checkpoint and inserts **no rows**.

**Rejected alternatives.**

- **Build first, record afterwards.** Three written statements (D16,
  `token-prices.ts`'s header, #294's out-of-scope list) contradicted the work, so
  it would have arrived at review with the record against it — the most expensive
  moment to unwind.
- **Abandon Class C repair and disclose the hole permanently.** Coherent and
  honest, but it makes the AUM gap permanent *and* growing, since its width
  re-opens on every rebuild.
- **Give the backfill its own rate limiter so it cannot starve the sampler.**
  Backwards: the limit is per-IP, so a second limiter doubles the offered rate
  against one bucket. Isolation here creates contention, not headroom.
- **A superseding ADR for D16 rather than this clarification (PD2).** D16's
  rejection names a component this does not build; superseding it would discard a
  judgement that remains correct.
- **Approximate SP500 in the backfill (PD7).** It is not a chain read at all, and
  #648 records that the column splices two different measurements. It is skipped,
  and a repaired day carries no SP500 row — honest sparseness, which
  `WalletHistoryPoint` already documents.

---

## D37 — Strategy-account positions are baked constants split by valuation standard; an idle-only NAV is disclosed, not refused (issue #642)

**Decision.** Four parts, all in `backend/src/config.ts` and
`backend/src/chain/wallet-valuation.ts`:

1. The strategy positions are **baked constants**. The five
   `STRATEGY_VAULT_*_ADDRESS` env reads and the `STRATEGY_VAULT_CANDIDATES` env
   indirection are removed, and nothing is added to `docker-compose.yml`,
   `x-worker-env`, or `.env.example`.
2. They are split by **valuation standard**, not lumped in one list.
   `STRATEGY_VAULTS` holds only verified ERC-4626 shares, read as
   `convertToAssets(balanceOf(account))`. `STRATEGY_UNDERLYING_POSITIONS` holds
   positions whose `balanceOf` is already denominated in the underlying and are
   summed directly, never converted.
3. `cUSDCv3` is **excluded from both lists**.
4. An idle-USDC-only NAV is **disclosed per leg** as
   `WalletHolding.strategyNavIdleOnly`, persisted by the sampler (migration
   0032) so the zero-RPC request path can serve it; an empty position list is a
   boot **warning**, never a refusal.

**Context — and a retraction.** The previous design (#120/#145) required an
owner-maintained vault list delivered through five env keys, justified by this
sentence, which reached `config.ts` as settled fact:

> the agent rotates vaults every 1-2 days per the #120 investigation

**That claim is withdrawn.** It originates as the auto-loop's own *default
rationale* in decision issue #145, whose checkboxes were never ticked by the
owner. It was auto-applied at the seven-day timeout and then written into a
source comment citing #120 — which established no such thing; #120's finding was
that both addresses revert on `balanceOf`, and its stated deliverable, owner
confirmation of the correct valuation, never arrived. Every later repetition,
including `docs/architecture.md` §12, traced back to that one
sentence. This is worth recording as a failure mode in its own right: an
auto-applied default acquired the authority of a verified finding purely by
being written down in code and then cited.

**Verified on-chain (Base mainnet, 2026-08-16)** — the facts that replace it:

| Account | State |
|---|---|
| ZYFAI-SS1 `0xC125…976D` | 0.000044 USDC, airdrop spam (`AGENT`, `SHOPEE`, `OCTA`), **no position at all** |
| GIZA-SS1 `0x8E5c…8795` | `gtUSDCp`, `steakUSDC`, `aBasUSDC`, `cUSDCv3` held **simultaneously**, all dust |

| Address | Standard | Evidence | Placement |
|---|---|---|---|
| `gtUSDCp` `0xee8f…4b61` | ERC-4626 | `decimals()` 18, `asset()` = USDC | vault list |
| `steakUSDC` `0xbeef…83b2` | ERC-4626 | `decimals()` 18, `asset()` = USDC | vault list |
| `aBasUSDC` `0x4e65…c0ab` | Aave aToken | `decimals()` 6, `asset()` **reverts** | underlying list |
| `cUSDCv3` `0xb125…eb2f` | Compound III Comet | `decimals()` 6, `asset()` **reverts** | excluded |

Holding four candidates at once is a portfolio, not a rotation. Present NAV
impact of the whole defect is **≈ $0** — this is a correctness fix, not a
recovery of misvalued capital.

**Why constants and not env keys.** The env mechanism could not work at all: no
compose `environment:` block named any of the five keys, and that block is the
only delivery path (no `env_file:`, no Dockerfile `ENV`), so the list was
unconditionally empty in every containerized deployment. Given the addresses are
stable, on-chain-verifiable facts rather than per-deployment configuration, the
owner ruled against adding keys to the allowlist — which is reserved for secrets
and operator escape hatches — and for the treatment `resolveRobotmoneyToken()`
and `resolveWeth()` already use: bake the real address, review a change to it.

**Why the split is the actual bug fix.** `convertToAssets` is an ERC-4626
method. Two of the five original candidates do not implement it, and on Base a
call to it reverts. A reverted sub-call fails its whole key, so the moment
anyone had populated the old uniform list with `aBasUSDC` or `cUSDCv3`, both
strategy legs would have degraded to `'stale'` — reproducing the exact #120
failure the vault list existed to fix. The undeliverable env keys were, in that
sense, the only thing preventing the design from failing. Guarded by
`backend/tests/api/wallet-balances.test.ts`, which asserts from decoded
Multicall3 sub-calls that `convertToAssets` reaches the ERC-4626 vault and
nothing else; it fails against a uniform implementation.

**Why `aBasUSDC` is valued inside the strategy leg rather than as its own
series.** An aToken rebases 1:1 with its underlying, which is the rule
`valuationKind: "aave"` / `resolveAaveATokens()` already applies to a
*prop-wallet* aToken leg; this applies that same rule to a position held by the
smart account. Routing it through `resolveAaveATokens()` literally would surface
it as a ninth top-level series, splitting one account's NAV across two chart
lines and breaking the eight-fixed-series shape asserted in the `WalletBalances`
DTO and `frontend/test/browser/performance-view.spec.ts`. GIZA-SS1's aToken
balance is part of GIZA-SS1's NAV, so it belongs inside that leg.

**Why `cUSDCv3` is excluded rather than given a Comet path.** It is not
ERC-4626, so it cannot join the vault list. A Comet path would require knowing
how Comet denominates `balanceOf`, and that was **not** verified on-chain — so
writing one would mean inventing a valuation rather than applying a checked one,
which is the same class of mistake as the rotation claim. The position is dust,
so exclusion costs ≈ $0 while a guess risks a wrong number in the fund's NAV.
Revisit if a Comet balance ever becomes material; the test asserts the address
is never touched until then.

**Why an idle-only NAV is disclosed, and why as a field.** ZYFAI-SS1 holds
nothing, so its NAV is idle dust — a real, non-reverting read that rendered
identically to a working strategy leg. `strategyNavIdleOnly` is derived from the
read (not from configuration, which is now a compile-time constant and would
disclose nothing) and is three-valued: `true` idle-only, `false` a position
contributed, **absent** for not-applicable or not-known — a degraded read, a
seeded row, a pre-0032 sample. It is not a new `WalletHoldingProvenance` value
because provenance answers *where the number came from* and that answer is
unchanged; folding composition into that enum would silently re-bucket the leg
for every consumer of `historyProvenance` and the non-live badge, and #145
recorded that the owner declined a distinct provenance for these legs.

**Why warn and not refuse.** The sibling guard
`assertNoVaultAddressCollision()` throws because a collision **double-counts**:
arithmetically wrong, unservable. An idle-only NAV is merely incomplete.
Refusing to boot would take down the `api` — which also serves the entire static
frontend (D29) — plus all three worker lanes and every unrelated pipeline they
run, for a condition the site has survived since launch. With the lists now
baked, the warning fires only if a code change empties them, which is precisely
when a silent regression would otherwise ship unnoticed.

**Consequences.**

- Migration 0032 adds `wallet_balance_samples.strategy_nav_idle_only`, nullable
  and three-valued. A `NOT NULL DEFAULT false` would have asserted "positions
  contributed" about thousands of historical rows nobody measured that way.
- The request path still makes zero RPC calls (issue #118); it echoes what the
  sampler recorded rather than recomputing.
- `docs/architecture.md` §12 (then `data-self-healing.md` §10.1) is corrected, with the original
  text retained so the correction is auditable.
- Both accounts being effectively empty is an **owner** question — wrong
  addresses, capital moved, or legs wound down — and is explicitly out of scope.

**Rejected alternatives.**

- **Making the five env keys deliverable** (the original plan for this issue,
  built and then reverted). It would have shipped a working delivery path for a
  list that should not be operator-configured, and left the non-ERC-4626 revert
  waiting for whoever populated it first.
- **On-chain discovery of the position set.** ZYFAI-SS1 holds airdrop spam
  (`AGENT`, `SHOPEE`, `OCTA`); a "value everything this account holds" scan would
  price airdropped tokens into the fund's NAV. The set stays an allowlist.
- **A new provenance value for idle-only legs.** See above.
- **Refusing the boot on an empty list.** See above.

---

## D38 — `seed-provenance-verify` runs as a `prod-bootstrap.ts` deploy step, not a worker cron (issue #638)

**Decision.** `backend/scripts/seed-provenance-verify.ts`'s core logic is
split out into an exported `runSeedProvenanceVerify(clean)`, and
`backend/scripts/prod-bootstrap.ts` calls it (`clean=true`) as a fourth,
final `seed-provenance:verify` step alongside `v0-seed:bootstrap` and
`edgar-seed:bootstrap`. It runs on every `bun run bootstrap` /
`prod-bootstrap.ts --already-migrated` invocation — the same real deploy path
`docker-compose`'s `Stack.up()` already drives for the `archive` scenario
(`scripts/lib/smoke-main.ts`) and the one `bun run bootstrap` (root
`package.json`) drives standalone. `main()` stays as a thin CLI wrapper around
the same core, for the manual/CI usage `backend/tests/seed-provenance-verify.test.ts`
already exercised.

**Why not the `ops.repair_gaps` worker cron (issue #638's suggested "natural
home").** `worker/handlers/repair.ts` was investigated first, and rejected on
two independent, structural grounds, not preference:

- **The database refuses the write.** Migration `0016_worker_role.sql`
  provisions the worker's restricted `rm_worker` role and explicitly
  `REVOKE`s `INSERT, UPDATE, DELETE ON raw_indicator_history` (and the other
  analytics tables) from it — by design, per issue #106: the worker keeps
  queue-scoped access only, and analytics-table writes are reserved for the
  API process's role. `verifySeedProvenance`'s `clean=true` path is a `DELETE
  FROM raw_indicator_history`. Run under `rm_worker` in a real deployment
  (one with `WORKER_DATABASE_URL` actually pointed at the restricted role,
  which is the point of #106), every cleanup attempt would fail with a
  permission error — the opposite of "a pre-#630 database actually gets
  repaired."
- **The source-level boundary refuses the import.** `tests/analytics-api-
  boundary.test.ts` scans `src/worker/**` and fails the suite on any import of
  an `analytics/store/**` writer (`IMPORT_STORE`), and separately asserts only
  `api/`, `analytics/store/`, `db/`, and `smoke/` may import one at all.
  `seed-provenance.ts` (the module `verifySeedProvenance` lives in) is exactly
  such a writer. Wiring it into `worker/handlers/repair.ts` — or any
  `worker/**` module — would have failed that guard outright, not passed it
  with a caveat.

Both facts hold specifically because `raw_indicator_history` is an
**analytics** table under the #106 persistence boundary — the same boundary
`ops.repair_gaps` itself respects by only ever enqueueing `wallet.backfill_day`
jobs, which write `wallet_balance_samples`/`wallet_sleeve_samples` (non-analytics,
`rm_worker`-writable tables), never `raw_indicator_history` directly. A cron
handler that needs to mutate an analytics table is not a variant of the #709
pattern; it is the thing #106 exists to keep out of the worker.

**Why `prod-bootstrap.ts` is the correct home instead.** It already imports
`db/client.ts` directly (the unrestricted owner pool) and already runs
direct-SQL, one-time production data-bootstrap pipelines in the same file —
`v0-seed:bootstrap` is the named precedent this step's Direct-SQL pattern
follows, per that step's own comment. `seed-provenance-verify.ts`'s own header
comment already called itself "the one-time PRODUCTION-side cleanup for a
database that was seeded BEFORE [the #616] regeneration landed" — the same
one-time-pipeline shape `prod-bootstrap.ts` was built to orchestrate — before
anything actually ran it there. Running it on every deploy rather than on a
separate cadence matches that one-time-cleanup shape exactly: idempotent,
converges in one pass (no reason to expect *new* calendar-invalid `source='seed'`
rows to appear later — `applyRawFloorSeed` gap-fills, it never re-seeds a row
that already exists — so a later cron tick would find nothing this step has
not already found), and covers every real boot instead of waiting on a
schedule.

**Consequences.**

- `docs/technical/regime-engine.md` §11's pattern-of-unwired-mechanisms
  passage is updated to reflect this one instance closed, while leaving
  `remediationClass` and `forward_fill_expired` — genuinely still unwired —
  as-is.
- `backend/tests/prod-bootstrap.test.ts` gained the new step to its fixed
  step-name assertions and a dedicated test inserting a calendar-invalid
  `source='seed'` row and asserting the deploy run cleans it.
- A future analytics-table repair mechanism should default to this same
  home (an idempotent `prod-bootstrap.ts` step) rather than the worker queue,
  unless it can operate entirely on `rm_worker`-writable tables the way
  `wallet.backfill_day` does.

**Rejected alternatives.**

- **`ops.repair_gaps` / `worker/handlers/repair.ts`.** See above — refused
  by both the DB role's `REVOKE` and the source-boundary test.
- **A new standalone cron process** (a sibling to `src/producer/index.ts`),
  scheduling `runSeedProvenanceVerify` on its own timer against `db/client.ts`
  directly. Workable, but a wholly new long-running process (with its own
  liveness/health surface) is a disproportionate answer to a cleanup that
  converges after its first successful run — the deploy-step shape already
  gives every real database a repair opportunity without adding a component.
- **A new authenticated `/api/analytics/*` route**, called by the existing
  producer or an operator script. Rejected for the same reason: this is a
  direct-SQL cleanup in the `v0-seed:bootstrap` shape, not an ingestion path
  that needs the analytics HTTP boundary's provider-credential semantics.

---

## D39 — The SP500 seed array's v0/v1 source seam is marked in place, not rewritten (issue #648, resolves PD7's seed-array half)

**Decision.** `AUM["SP500"]` in `backend/src/chain/wallet-history-seed.ts` is
**retained as-is** — all 99 entries, index 0 (`"Mar 18"`) through index 98
(`"Jun 26"`) — and now carries an inline comment at that exact array naming the
seam: every one of those 99 values is a v0-era Hyperliquid perp
`accountValue/|size|` reading (`scripts/lib/hyperliquid.js:148`,
`hourly-prices.js:155`), ported verbatim from the retired baked
`walletPerfView`. Index 98 is the **last** Hyperliquid-sourced value in the
SP500 column; the live daily sampler (`wallet.sample_balances`, running since
PR #90) prices every day after the seed from v1's Yahoo `^GSPC` quote instead
(`config.SP500_SIZE × fetchSp500PriceUsd(SP500_TICKER)`,
`chain/token-prices.ts:366`). #648 is the seam existing with **no marker and no
decision record**; this entry is that record, and the marker now lives beside
the data it describes.

**Why not rewrite the array to one source.** Recomputing `today's SP500_SIZE ×
historical Yahoo ^GSPC` for the pre-launch window would not recover history —
`SP500_SIZE` is a single present-tense constant with no position history (the
same fact PD7 already turned into "skip, don't approximate" for the forward
backfill, `docs/technical/regime-engine.md` §11.9 PD7). Applying that same logic
backwards into the seed would silently swap 99 genuine v0 readings for a
fabricated one, which is strictly worse than a splice that is at least now
labelled. **The seed's authority is that it is what v0 actually recorded**
(`docs/technical/markets-asset-pricing-ingest.md` §3.3's finding that the ~99 seeded
`'seed'`-labelled rows are real production output, not synthetic) — that
authority is destroyed by "fixing" it to a single retroactive source, not
restored.

**Why not extend `WalletHoldingProvenance`.** `WalletHistoryPoint.provenance`
(`contract/src/dashboards.d.ts`, populated by `dominantProvenance()` in
`wallet-balances.ts`, from PR #615/#397) is **day-level**: one value —
`live|backfilled|stale|seed|stub` — describing which pipeline stage produced a
whole day's row across every held asset. It has no within-day, per-asset axis,
and SP500's seam is a within-column instrument change on days that already
carry `provenance: 'seed'` for unrelated reasons (they are seed rows). Adding a
sixth provenance value, or a parallel field, to distinguish "seed row, SP500 leg,
Hyperliquid" from "seed row, SP500 leg, would-be-Yahoo" describes a distinction
that does not exist in this data (the seed's SP500 leg is uniformly
Hyperliquid) — there is nothing to encode. The seam is between the seed array
and the live series that follows it, not inside a single `WalletHistoryPoint`.

**Scope.** This closes only the seed-array half of #648/PD7 — the half that is
literal, static data with a knowable, fixed source. It does not decide PD7's
forward-looking half (SP500 in the backfill), which D36's rejected-alternatives
list already records as resolved (skip, don't approximate) and unaffected by
this entry.

**Rejected alternatives.**

- **Rewrite the array to a single retroactively-computed source** (see above) —
  fabricates 99 numbers to erase a splice that is otherwise just honestly
  labelled.
- **Delete the SP500 seed column entirely, starting SP500 history at the live
  launch date.** Throws away 99 real v0 observations to avoid documenting a
  source change; strictly less information for a cosmetic gain.
- **A file-level comment only** (no seam marker on the array itself). Considered
  and rejected per #648's own ask: a comment anywhere in the file is easy to
  read once and then drift from the data as the array is edited; a comment
  attached to the exact array carries forward with it.
- **Extend `WalletHoldingProvenance`** (see above) — no within-day distinction
  exists to encode; the seam is between two series, not within one point.

---

## D40 — Per-schedule catch-up policy; collapsed at the scheduler, not the handler (issue #651)

**Decision.** `job_schedules` gets a `catchup_policy` column (`'all'` default,
`'collapse-per-bucket'`) and `tickScheduler()`'s backlog loop reads it: under
`'collapse-per-bucket'`, a run of missed slots that fall in the same UTC-day
bucket collapses to just the LAST slot due that day — the intermediate slots
are never inserted as jobs at all. `'all'` keeps every existing schedule's
current behaviour (one job per missed slot) unchanged. Only
`wallet.sample_balances` and `wallet.sample_sleeves` are seeded with
`'collapse-per-bucket'` (migration 0034 applies it to existing rows too, not
just fresh seeds).

**Why this exists.** `worker/handlers/slot.ts` already classifies a same-day
replayed slot as `same-bucket-catchup` and lets it PROCEED — correctly, since a
live read taken today is exactly as honest for today's bucket as an on-time
sample would have been (see slot.ts's header). But "correct to run" is not
"cheap to run": the wallet samplers upsert a single `(sample_date, symbol)` row
per UTC day, via a fresh live Base RPC read, every time. A per-minute schedule
down for a few hours does dozens of live chain reads on restart to produce the
ONE row a single read would have produced — every read past the first is pure
RPC load for an already-decided outcome.

**Why at the scheduler, not the handler.** The handler-level fix would be
"only actually read the chain on the LAST same-bucket-catchup slot, decline the
rest" — but that still creates and dequeues every intermediate job first; the
waste moves from RPC calls to queue churn, and every Class-C handler would need
its own bookkeeping to know which same-day replay is "the last one" without
seeing the others. Collapsing in `tickScheduler()` instead means the redundant
jobs are never created — cheaper, and the collapsing logic lives in exactly one
place (the component that already owns "how many jobs does this backlog
become") rather than duplicated per handler.

**Why per-schedule, not global.** Most schedules are not this case. Buybacks
indexing (`buybacks.refresh`) and the projects pipelines each do distinct work
per occurrence — collapsing them would silently drop real catch-up work, not
just redundant reads. Only a schedule whose result is idempotent PER DAY
(same key, same day, regardless of which slot produced it) is safe to collapse,
and that is a property of the schedule/handler pair, not of the scheduler
loop — hence a column, defaulted to the safe no-op (`'all'`), rather than a
new global behaviour.

**Scope: per TICK-BATCH, not globally per day.** The collapse only merges
slots that are due within the SAME `tickScheduler()` call. A backlog wide
enough to overflow `MAX_SLOTS_PER_TICK` (issue #614) still finishes collapsing
across a couple of ticks — a later tick may enqueue one more job for a day
already partly flushed — rather than every schedule paying for a cross-tick
dedupe structure this issue's use case (hours, not weeks, of same-day backlog)
never needs. `slot.ts`'s existing same-bucket/past-bucket classification is
unchanged either way; it decides what the ONE enqueued job per bucket does, not
how many jobs get enqueued.

**Rejected alternatives.**

- **Decline every replayed slot past the first, at the handler.** Considered
  above — moves the waste from RPC calls to queue churn without removing it,
  and pushes bookkeeping into every Class-C handler individually.
- **A dedupe key on `(kind, day)` instead of `(kind, slot)` for these two
  schedules.** Collapses ALL same-day fires, not just backlog replay — an
  on-time steady-state tick would also be suppressed once one had already
  landed that day, breaking the near-real-time cadence issue #118 relies on.
  The column only changes CATCH-UP behaviour, leaving steady-state ticking
  exactly as it was.
- **Make it a global scheduler default instead of per-schedule.** Wrong for
  any schedule whose per-slot work is not day-idempotent (see "why per-schedule"
  above) — silently drops real catch-up work rather than redundant reads.

## D41 — The price series is separate from the holdings series (follows #742/#745; review tracked in #750)

**Decision.** Prices move out of `wallet_balance_samples` and
`wallet_sleeve_samples` into their own dense per-day table, `asset_prices`,
keyed `(price_date, symbol)`. A sample row keeps `amount` — per-day chain
state — and stops carrying the vendor's number for that day. For a **closed**
day, `value_usd` becomes a read-time join between the amount and that day's
price. **Today's live point is the one exception** and keeps its fused row,
because its amount and its spot price were genuinely read at the same instant.

The table is the shared quote record `markets-asset-pricing-ingest.md` §8.1
asks for, not a four-column minimum: asset identity, UTC day, currency, value,
provider, pool or ticker, response identity, and config identity. The three
`usdc`-priced assets are written as real rows with `source = 'pinned'` rather
than special-cased in the reader, so "no row" uniformly means "gap".

**Why this exists.** The two columns are different kinds of fact on different
clocks. `amount` is chain state at one block; `price_usd` is a sample of a
vendor time series that exists whether or not the fund held anything. Fusing
them into one row has three consequences, and #742 hit all three:

- **A missing price discards chain reads that succeeded.** The window executor
  refuses the whole day when any symbol is unpriced, so a vendor's bad minute
  throws away a correct, expensive, block-addressed multicall.
- **"Is this day complete" depends on what the fund held.** That is where the
  manifest and `expectedKeys` came from — a per-slot expected-key set, resolved
  from active configuration, with no point-in-time answer for historical days.
- **Prices cannot be reconciled.** A dense price series is re-derivable from the
  vendor and diffable against what is persisted. Welded to holdings it is not,
  which is why the "present and wrong" defect class
  (`regime-engine.md` §11.1) has no detector for the one series where a wrong
  value was actually served.

Gap detection for prices becomes expected days minus distinct persisted days,
per symbol — no manifest, no per-slot key sets. Repair becomes one OHLCV range
call per pool/token key, of which there are **three** (WETH and native ETH share
a pricing address; then ROBOTMONEY and BNKR), so a full year of prices costs
roughly ten requests.

**Why a read-time join does not float published history.** A join restates
every historical total whenever `asset_prices` changes, which is what repair
needs and exactly what the frozen-publication model forbids. Migration 0038
already separates these: the join is the **candidate**, and
`wallet_aum_snapshot_runs` is the **freeze point** — its header already hashes
price evidence alongside the constituent rows. So the split composes with 0038
rather than competing with it, and a published snapshot stays reproducible from
its own evidence even after the price series is repaired underneath it.

**Why "dense" needs a per-symbol floor.** ROBOTMONEY and BNKR have inception
dates and their pools carry no candles before them. If expected days were the
whole series range for every symbol, the split would manufacture permanent
unfillable gaps — reintroducing, on the price series, the noisy-report problem
`expectedKeys` created on the sleeve series. The floor is nearly free:
`fetchDailyCloses` already folds `oldestSec` and `floorProven` across pages, so
the first range call for a pool reports its first priceable day. Persist that
per symbol and expected-days is bounded by it.

**What this does not remove.** Amounts still need expected-key sets: a sample
missing a leg still understates a sum, and that is the substitution the
correctness contract forbids. `deployedAt` likewise stays — since #749 it is what
makes a per-slot expected-key set answerable at all, and it was always an
amounts concern, never a price one. And the shared-leg
attempt accounting (`deferDay`) survives on the amounts side, because block
resolution and the multicall pass are still shared across a window. What the
split buys is **one failure source per series**: a vendor problem can no longer
void a chain read, and a chain problem can no longer void a price.

**Cutover.** Five phases, none of which requires a flag day:

1. **Create and seed.** Add `asset_prices` (ordinal `0039`) and seed it from
   existing rows of `live` and `seed` provenance **only**. Quarantined rows are
   precisely the ones whose price describes a different asset (migration 0036),
   and re-admitting them through a backfill would restore the defect the
   quarantine exists to contain. Seeding must also decide a winner where two
   rows disagree for one `(date, symbol)` — `SELECT DISTINCT` yields both and
   the primary key then rejects the insert — so the seed carries an explicit
   conflict rule rather than discovering one at runtime.
2. **Dual-write and verify.** `repairResolvedDay`
   (`ops/wallet-backfill.ts`) writes both the sample row and the price row, and
   a check reports rows that disagree. The live sampler is **excluded** from
   this: see the trap below.
3. **Switch the read path.** Three sites read `price_usd` off a sample row —
   `chain/wallet-balances.ts`, `chain/wallet-sleeves.ts`, and
   `recentPersistedPrice` in `chain/wallet-valuation.ts` — plus `value_usd`
   consumers. API responses must be byte-identical across this step; that is the
   step's acceptance test, not a hope.
4. **Stop writing the old column**, leaving it in place and unread until a later
   migration drops it. Dropping it in the same change removes the ability to
   compare against it the moment a discrepancy shows up.
5. **Simplify the price-side driver only** — per-symbol day counting for gap
   detection, and no attempt accounting for price failures.

**Two traps this cutover must not walk into**, both of which look like natural
readings of the plan:

- **`source` is the provider, not the provenance.** `'geckoterminal'` and
  `'pinned'` are sources; `live` / `stale` / `seed` / `backfilled` are
  provenance, and they describe how a *holding* was read. `'stale'` in
  particular is meaningless in a settled daily-close series — staleness is a
  live-path concept about serving an old value now. Putting the provenance
  vocabulary in this column reintroduces the fusion in a second place.
- **The live sampler must not dual-write into this table.** It produces a spot
  price at a wall-clock instant; a date-keyed daily-close table would then hold
  a value that is not the close for that date, under that date's key. That is
  the substitution this whole decision exists to refuse. The live sampler is
  unchanged and keeps its fused row.

**Sequencing.** The natural instinct is to clear the outstanding AUM gap first
and refactor afterwards, on the general principle that one does not restructure
under operational pressure. That principle is sound and the conclusion is still
probably wrong here, because the coupling is *why* the gap clears slowly: the
planner takes the oldest days first, the oldest days are the least repairable,
and a shared price refusal defers a whole window without retiring anything. The
split removes one of the two failure sources from every day in that queue. The
honest framing is that this is a judgement call about risk appetite, not a
dependency — the refactor does not need the gap cleared, and clearing the gap
does not need the refactor. Whichever runs first should not be chosen by
assuming the other blocks it.

**Rejected alternatives.**

- **Keep the fusion; write the amount with a NULL price when the vendor
  refuses.** Leaves `value_usd` ambiguous and pushes the decision into every
  reader, which must still choose what a null leg does to a sum. Completeness
  still depends on holdings, so the manifest machinery stays. It moves the
  problem to the read path rather than removing it.
- **A separate repair pass that fills the price column in place.** Same table,
  so the same coupling: gap detection is still per-slot-and-per-key, and the
  pass still cannot run without knowing which symbols were expected that day.
- **Materialize `value_usd` from `asset_prices` at write time, with no join.**
  This is what the 0038 snapshot already does at freeze; making it the *only*
  mechanism re-welds the two series and loses the property that a repaired
  price improves the candidate for every day at once.
- **Keep prices per-holding but add a vendor-side cache.** Addresses request
  cost, which is not the problem — three range calls a year was never
  expensive. The problem is that one series' failure invalidates another's
  successful reads.
- **A minimal `(price_date, symbol, price_usd, source)` table.** Cheaper to
  write and wrong twice over: with no `time_basis` column the live/close
  distinction is structurally invisible, so the substitution above becomes a
  one-line mistake rather than an impossible one; and with no currency, pool,
  response identity or config identity it is not the quote record §8.1 asks
  for, so it needs re-migrating almost immediately. The columns are the cheap
  part of this change.

<a id="d42"></a>
## D42 — The consensus judge explains; `meanTakeWeights` decides. The judge authors no number (issue #752)

**Decision.** Project Fusion's consensus judge reads a session's frozen
latest-revision-per-member take set and its brief, and authors exactly three
things: the rationale, the disagreements, and a release-safety opinion. The
allocation vector stays on `meanTakeWeights()` in
`backend/src/swarm/domain.ts` — unchanged by whether the judge runs. A model
response carrying a weight-like key at ANY depth is rejected whole rather than
stripped or merged, and `swarm_session_judgements.opinion` carries a recursive
`jsonb_path_exists` CHECK constraint refusing one at the schema level, at any
depth, over the same key list the code scans. (The first draft used
`opinion ?| ARRAY[...]`, which is TOP-LEVEL ONLY — and `opinion` is always
`{rationale, disagreements, release_safety}`, so it could never have fired on a
real row. Corrected in review before the migration shipped.) The judge is switched by a database
row (`swarm_judge_config`, migration 0039) with three modes — `off` (shipped
default), `shadow`, `enforce` — not by an environment variable.

**Why this exists.** What `aggregateSession` called consensus had no model in it
anywhere: `meanTakeWeights` is an arithmetic mean, `buildConsensus` /
`buildRationale` / `buildSynthesis` are string templates, the disagreement
ladder is a stance-spread heuristic, and the `position_actions` branch emitted
two hardcoded USDC/rmUSDC entries derived from no member input at all (removed
by this issue). A real judge is worth having. A judge that authors numbers is
not: the strongest property available for an artifact governance signs and acts
on is that ANYONE HOLDING THE TAKE SET CAN RECOMPUTE THE VECTOR THEMSELVES, and
that property survives exactly as long as no model output feeds it.

**Why the switch is a row and not an env var.** The swarm is LIVE and producing
real takes on a cadence, so this is a change to running production behaviour,
not greenfield work. The repo's standing convention is env-var-plus-redeploy
(D-series precedent throughout `config.ts`), and it is the wrong instrument
here: an operator watching the judge misbehave on published sessions needs the
next session to be clean, not the next deploy. `off` reproduces pre-#752
behaviour to the byte, and `shadow` lets the judge run against real traffic —
computing and recording an opinion that reaches no session — for as long as it
takes to trust it.

**Why failure falls back rather than fails.** Every failure path — model
unavailable, timeout, prose instead of JSON, wrong shape, a disagreement
attributed to a member who did not submit, a weight-like field — resolves to the
SAME template producers the aggregator already uses, records the reason on the
judgement row, and lets the session proceed. Fail-closed here means "no
partially-trusted model content ever reaches a session", not "the session
stops": a lifecycle that can be halted by a third-party model outage is a worse
artifact than one whose prose is occasionally templated.

**What promoting the derivation uncovered, and what was NOT done about it.**
Two things, both reported rather than quietly repaired:

1. *The vector was fine.* The property test asserts the published weights sum to
   exactly 1 **as 8-decimal values**, summed as scaled integers — because
   `0.1 + 0.2 + 0.7` is `1.0000000000000002` in binary floating point however
   correct the aggregator is. Asserting a float sum would have been testing
   IEEE-754. No published vector is wrong, and none was recomputed.
2. *`majorityStance()` broke ties on key order.* It reduced over
   `Object.entries()`, so on a tie it named whichever stance arrived first —
   and postgres reorders `jsonb` keys, so re-deriving the prose from a stored
   `swarm_recommendation.stances` could name a different majority than the
   aggregation that wrote it. Ties now break on the canonical ascending
   `STANCES` ladder, the same order `stanceBreakdown()` already sorts on.
   This changes PROSE on tied sessions from here on; it touches no number, and
   already-published recommendations are left exactly as they were filed.
   Append-only history is not rewritten to make a later rule look retroactive.

   **THE REPORT IS `listRationaleLadderDrift()`** (`backend/src/swarm/judge-session.ts`),
   printed by `bun run --cwd backend swarm-judge:replay`. Until issue #766 the
   sentence above promised an identification with nothing shipped to produce
   it — the affected set was enumerable and never enumerated. That function is
   the promise's other half, by name: it scans every PUBLISHED session whose
   `stances` carries two or more keys tied at the maximum and whose stored
   rationale still bears `buildRationale()`'s sentence, and lists the ones
   naming a majority the fixed ladder would not elect — session id, date,
   subject, and BOTH rationale strings. It READS ONLY. Nothing in it writes a
   published row, and the remedy for a listed session is an operator reading
   the two strings, not a rewrite. It also does not affect the command's exit
   code: a run that went red on history it is not permitted to repair would be
   permanently red on any deployment carrying one, which is how a report stops
   being read. Model-authored rationales are OUT of scope — this defect lives
   in `buildRationale()` and the judge never calls `majorityStance()` at all.
   See `docs/architecture.md` §9.7 for the two weight-vector assertions the
   same command makes.

**The switch had nothing to switch until #767, and turning it on must not be
loud.** #752 shipped the handler, the per-session enqueue endpoint and the admin
button, but `swarm.judge` was never added to `createSessionAdmin`'s job set — so
a session was judged only when a human asked for one, and moving the config row
to `shadow` changed nothing about what the swarm did on its own. The "single
in-house background worker" the rollout describes did not exist. #767 puts
`swarm.judge` on the session cadence between `aggregate` and `publish`, which is
what makes the mode row operable at all.

That exposed a second decision that had to be made at the same time. With the
judge on every session, the SHIPPED DEFAULT (`off`) would have been the loudest
thing in the queue: `judgeSessionAdmin` answers `{ ok:false,
error:"judge_disabled" }`, which is exactly the shape `worker/loop.ts`'s
`isDegradedResult()` matches, so each tick would have written a `degraded`
job_run and retried with exponential backoff before settling. `off` is an
operator's answer, not a transient blip a retry can fix, and a queue of red for
a control working as designed buries the degraded rows that mean something. So
the CADENCE seam — `worker/handlers/swarm.ts`, where nobody asked and the
schedule simply fired — translates that one error into a truthy `{ skipped:
"judge_disabled" }` and records one clean `succeeded` run naming the reason. The
HTTP path keeps its 409: there a caller DID ask for a judging and must be told
it cannot have one rather than reading a 200 as "judged". Sessions scheduled
before #767 carry only the original four jobs; the remedy is the existing
idempotent one (re-create the still-`scheduled` session, which inserts the
missing job and no others), not a migration that rewrites queued work.

**A soak nobody can read is not a soak** (issue #767, folded from #768/#787).
`shadow` exists to accumulate opinions against live traffic until they can be
trusted, and until #767 there was nothing to accumulate them into that anyone
could read: `swarm_session_judgements` had no admin route, no UI, and
`latestJudgement()` had no production caller at all — inspecting a soak meant
`psql` against production. `GET /api/swarm/admin/sessions/:id/judgements` is
that read path, privileged like the rest of the admin surface because a shadow
opinion is model-authored prose about named members that the mode exists to keep
off the public session page.

Two facts the record was missing, both silences rather than errors:

- **Whether the opinion landed.** In `enforce`, `applyOpinion()` refuses to
  write onto a session that published while the model was thinking, so the
  judgement is written AFTER the apply attempt — same transaction, same advisory
  lock, so atomicity is unchanged — and the row records `applied`. Recording
  after, rather than an UPDATE-after-INSERT, is what keeps the table strictly
  append-only.

  **A CORRECTION OF RECORD (issue #806).** This entry used to read *"that
  refusal was reported on the HTTP response and then lost — so `mode='enforce'`
  was never evidence that the session carries the judge's prose"*. That sentence
  described a row that was never producible, and being wrong in a canonical
  document is worse than being silent in one: it gets quoted later as a settled
  finding. What actually happens on the production entry point is a ROLLBACK,
  not a row.

  `judgeSession()`'s only production caller is `judgeSessionAdmin`, which always
  supplies `beforeRecord = transitionWithin(…, "judged", …)`. That gate runs
  FIRST, inside the judge's transaction, under the judge's advisory lock, and it
  holds the session row `FOR UPDATE` from then until commit. Its admitted set is
  exactly `{aggregated, judged}` — a strict SUBSET of
  `OPINION_WRITABLE_STATES`. So a session that published while the model was
  thinking is refused by the GATE, and a refused gate throws `JudgeRollback`:
  the transition does not survive, no judgement row is inserted, and the soak
  records nothing at all. `applyOpinion()` cannot then return false for a
  state reason, because no state the gate admits is one it refuses.

  The correct account was already written down in the same PR, on
  `runJudgeStep`'s header in `scripts/lib/swarm/session.ts` — *"the transition is
  refused, the whole judging transaction rolls back, and the soak records
  NOTHING"*. Two documents in one change described the same race with opposite
  outcomes and the wrong one was the canonical doc. Migration 0041's header
  carries the same #767-era framing; it is applied history and is not rewritten,
  and this entry is the correction that governs.

  Left as it stood, `applied` would have been redundant with `mode` for every
  producible row — `applied ≡ mode === 'enforce'`, `applied_skipped_reason`
  never non-null, and the admin panel's `"recorded, NOT applied (…)"` branch
  unreachable. #806 makes the column load-bearing instead of documenting the
  redundancy; see **`applied` is read back, not counted** below.
- **Whether the response was trimmed.** #773's drop of a `positions[]` entry
  naming a member with no take body left no trace: `source='model'`,
  `fallback_reason` NULL. Counts (`dropped_positions`,
  `dropped_disagreements`), deliberately NOT a reason string — `fallback_reason`
  means the model's answer was not used at all, and a partial drop is not that.
  Rejected: reusing `fallback_reason`, which would have made `source='model'`
  stop meaning what it says.

**Why thin support is computed, not asked.** Whether a session has enough takes
behind it is arithmetic against a recorded threshold
(`swarm_judge_config.min_takes`), so `releaseSafety()` computes it and merges it
OVER whatever the model said. The model may add concerns; it may not talk a
two-take session into looking well supported.

**Amended by [D101](#d101) (issue 1771).** Above `min_takes` the published
advice is the model's own `safe` or `hold`. A concern the model lists is
published beside the advice and no longer turns its `safe` into `hold`. Thin
support still overrides the call.

**Rejected alternatives.**

- **Let the judge author or adjust weights.** Explicitly rejected. It is a v1+
  conversation and it needs a bounds check standing between the model and the
  signer before anything signs its output. Until then the vector is reproducible
  and that is worth more than the flexibility.
- **Sign the judge output separately.** Rejected. With the judge authoring no
  numbers there is little for such a signature to attest to; the prose rides
  inside the receipt like any other field.
- **An `SWARM_JUDGE_ENABLED` environment variable.** Rejected — see above. It
  ties the one control that must work immediately to a container restart.
- **A `SWARM_JUDGE_MODEL` environment variable.** Rejected, and the model is a
  column on the same config row instead. D22 rule 1 says `resolveAgentModel()`
  over `AGENT_MODEL` is the SINGLE model-selection signal, and a second
  MODEL-named env var read by a different process is precisely the ambient,
  unreviewable selection that rule exists to prevent
  (`scripts/tests/unit/model-selection-single-signal.test.ts` enforces it). An
  operator setting a column is audited, reversible, and takes effect on the next
  session. The credential and the endpoint stay in the environment — they name a
  vendor already in the repo, not a model.
- **Delete the template prose producers once the judge lands.** Rejected. They
  are the fallback, and "disabling the judge returns a session to exactly the
  prose it produces today" is only checkable because the judge calls the same
  functions the aggregator does.
- **Gate the hardcoded `position_actions` literals behind a flag instead of
  deleting them.** Rejected. They were derived from no member input; there is no
  configuration under which publishing them is correct.

### Amendment (issue #770) — legacy `actions` are labeled, not rendered as current output

#752 deleted the two hardcoded USDC/rmUSDC `position_actions` literals, so no
session aggregated from now on carries an `actions` array. Already-published
sessions still store that two-row array in
`swarm_recommendation.actions`; that history is append-only and is not
rewritten. The public session page
(`frontend/public/views/swarm/session.html` +
`frontend/public/assets/js/app/alpine/static-views.js:recommendationActions()`)
previously rendered a legacy `actions` array indistinguishably from
swarm-derived output, while this decision states "there is no configuration
under which publishing them is correct". The page now labels any present
`actions` array as **pre-#752 legacy output — not swarm-derived** (D42,
`docs/architecture.md` §9.7), so a reader is told what they are looking at.
The alternative — stop rendering the array — was also acceptable per #770;
labeling was chosen to keep append-only history visible while making its
provenance explicit. `contract/src/swarm.d.ts` marks `actions` as legacy in
both the prose and the declaration. See `docs/architecture.md` §9.7.

### Amendment (issue #806) — the soak must not report success it cannot verify

#767 made the shadow soak operable. Three independent gates on PR #797 then said
the same thing from different angles: its operator-facing surface reported
success it could not verify, and swallowed the failures that made it collect
nothing. None of it was reachable at the shipped `mode: off`, which is why it was
worth fixing before a soak rather than during one. Ten changes, one theme.

**`applied` is read back, not counted.** See the correction of record above for
why the row count could never fail on the production entry point. `applyOpinion()`
now SELECTs `swarm_recommendation->'judge'` straight back inside its own
transaction and compares `prompt_hash`/`inputs_digest` against the outcome it
just wrote. `applied = true` means "the session row carries THIS opinion" —
which is exactly what the admin panel renders it as. Rejected: documenting the
redundancy and keeping the column as forward-proofing. It is cheaper to make a
column true than to teach every future reader that it is not, and the same
comparison is what `inForce` needs anyway, so one definition
(`sessionJudgeFingerprint()`) now serves the writer and the read path.

> **Superseded by [D71](#d71) on 2026-10-20 for who gets `applied`.** `applied`
> still means the session carries the opinion, and the read-back still proves
> it. It is no longer written when a judgement is filed: the answer is filed
> `applied = false` with the reason `awaiting_draw`, and the draw after the
> judging deadline applies the winner. A reader treats a judgement as applied
> when `applied` is true or its id is the session's `judge.judgement_id`.

**`inForce` reconciles against the session.** The append-only record and
`swarm_sessions.swarm_recommendation` are two stores. Two legal admin actions —
`judged -> window_closed`, then `window_closed -> aggregated` — have
`domain.aggregateSession` replace the recommendation wholesale, so the judgement
row still says `applied = true` while the session carries nothing. The panel
rendered "In force — enforce · applied to the session" over prose that was gone.
The read path now returns the session's own fingerprint as `sessionJudge` and
stamps each row with `carriedBySession` and a `supersededReason`.

**The overwrite is guarded AND visible.** `domain.aggregateSession` keeps no
state opinion — it is the rollup — but its two unguarded callers (the
`swarm.aggregate` handler, the admin dispatcher's `aggregate` action) now go
through `aggregateSessionAdmin`, so `guardedTransition` refuses
`judged -> aggregated` and every terminal source state. A re-delivered job can no
longer rewrite a judged session from any state, outside the judge's advisory
lock. The DELIBERATE two-step re-aggregation still drops the judge's prose, by
design — the aggregator owns the recommendation — and that is the loss the read
path reports rather than prevents.

**Benign terminals are skips, on the same argument `judge_disabled` won — and
ONLY the terminal ones.** Measured against a real Postgres driving the real claim
loop, `terminal_state:cancelled` and `terminal_state:published` each wrote five
`degraded` runs before `max_attempts` settled the job; cancelling a session
during a soak needed no race to produce them. The test applied is **"can a retry
change the answer"**. Rejected: changing `isDegradedResult()`, which would have
made every lane's `{ok:false}` mean something new to fix one seam's problem.

**The first cut of that list failed its own test, and an independent review
caught it.** It also translated `illegal_transition:*->judged`. That wildcard is
wrong for `window_closed`, `collecting` and `scheduled` alike, and the sequence
it lost needs no race: `aggregate` is due one second before `judge`, fails once
(the rollup is ~6 statements), and backs off past the judge's instant; the judge
finds the session still `window_closed` and settles `succeeded` on attempt one
with zero degraded runs. The aggregate then retries and succeeds, the session
publishes, and there is no judgement row and nothing to re-enqueue —
`dedupe_key` is unique across all time and that job is terminal. Untranslated the
sequence self-heals and is visible while it does.

So the fix had reintroduced this issue's own headline — *swallowing the failure
that makes the soak collect nothing* — while closing nine other instances of it,
and it did so on the issue that gates flipping the mode off `off`. The clause is
dropped entirely; `terminal_state:*` already covers the two states where the
operator-noise argument bites. **Retrying a recoverable misordering is not queue
noise. It is the mechanism that makes the lifecycle self-heal, and translating it
away converts a loud, temporary failure into a silent, permanent one.**

The test that covered it asserted the defect, and could not have caught it: the
observable state is IDENTICAL to the bug's — `succeeded`, one attempt, zero
degraded rows — and only the cause differs, which the seam cannot see. A test
written from the same wrong premise as the code confirms the premise. The
replacement drives one claim, requires `pending` with a visible degraded run,
then commits the aggregate and requires the judging to land.

**A failed enqueue fails the run.** `admin()` returned the parsed body and never
the status, so a 403 after a token rotation printed
`enqueued undefined (job #undefined)` and returned normally; the driver then
waited 120s for a job that did not exist, took the expiry branch, and logged
"judge did not reach 'judged' in time … publishing anyway". The judge step is the
only lifecycle step whose wait failure is caught, so it was the only one where
this was survivable and therefore silent. `adminCall()` carries the status,
`enqueueLifecycleJob` throws when nothing was queued, and the expiry log now
names the job id and whether a judgement row exists instead of asserting the
judge was slow.

**Ordering is made explicit in three places.** The claim query gains its `, id`
tiebreak (`run_after` is a shared millisecond, and the judge measurably lost the
tie); session validation gains `MIN_SESSION_STEP_MS` so a one-millisecond window
is rejected rather than clamped into a collapse; and `docs/architecture.md` now
states **exactly one `swarm`-lane worker** as a requirement, because everything
`run_after` buys is a CLAIM-order property that `FOR UPDATE SKIP LOCKED` gives
away the moment a second worker exists.

**The manual re-judging lever is explicit rather than implicit — on the judge
alone.** `enqueue-job` INSERTed with no dedupe key, so two `judge` enqueues for
one session produced two judgement rows and, in `enforce`, two rewrites of the
recommendation — the advisory lock serializes, it does not deduplicate, and
`judged -> judged` is idempotent success. It now carries `swarm:<session-id>:judge`,
and re-judging is `force: true`, which enqueues with no key.

The first cut applied the key to all five lifecycle actions, which the same
review caught as a second defect of the same family. `jobs_dedupe_key_idx` is
unique across the whole table **including terminal rows**, so a key makes a job
that once died permanently un-re-enqueueable — the hazard
`worker/handlers/repair.ts` already documents and deliberately avoids. On
`close_window` it wedges the subject outright: the job dies, `openSession` keeps
returning the same still-`collecting` session, and every later enqueue is
suppressed. The judge is the one action that can carry a key safely, because it
is the one step whose absence the driver tolerates by design. The key stays
sticky across terminal states on purpose: treating a `succeeded` judge job as
re-enqueueable would hand a re-adopting driver a second judging of a session
already judged, which is the defect this closed.

**`SWARM_SCHEDULES_ENABLED` unset is now a failure.** The production assertion
skipped when the variable was absent, on the reading that "nobody exported one"
is safe. `docker-compose.yml` defaults it to `1`, so unset is the cron cadence —
five subject-blind schedules with no `swarm.judge` among them. A third cadence,
running sessions that can never be judged, past a check that reported nothing
wrong.

**The mode flip warns about what is still true, and nothing else.** The obvious
last step was an operator-facing warning at `POST /api/swarm/admin/judge`
listing what to watch for during a soak. Written before the fixes above it would
have had ten entries; written after them it has two, and both are design
trade-offs rather than defects: ordering assumes exactly one `swarm`-lane
worker, and an `enforce` opinion is not permanent because the sanctioned
re-aggregation discards it. The inversion is the point — the warning shrank
because the code got honest, and a warning that recites problems the code no
longer has is how operators learn to skip warnings. It is returned on the
response and written into the same audit row as the change, and a test pins that
it names none of the nine defects this issue closed, so re-adding one has to be
a deliberate act.

**One operator action this requires.** With the production assertion now strict,
a `--static-port` boot whose environment does not export
`SWARM_SCHEDULES_ENABLED` refuses to start, naming the fix — and the repo-root
`.env` to make it in — in its message. `.env.example` ships the value (`0`).

This strictness is not what stands between production and the third-cadence
hazard: `docker-compose.smoke.yml` pins the api container's own
`SWARM_SCHEDULES_ENABLED` to `"0"` unconditionally, and no shell export can
override it, so that hazard is already foreclosed before this check ever runs.
What the check actually buys is parity and overlay-independence — it keeps the
operator's own `.env` (the surface every runbook and credential check reads)
from silently disagreeing with what the container is really running, and it
keeps working as a safety net even if that overlay pin is ever refactored
away. The trade is a one-time, loud, self-describing boot failure in exchange
for an `.env` that is never quietly out of sync with reality.

### Amendment (issue #817) — the soak's one live surface reports the judging

#767 gave the soak a read path and #806 made it stop reporting success it could
not verify. Both are surfaces an operator goes and looks at. The PROGRESS STREAM
is the one they are already watching while a session runs, and it said nothing
about the judge at all: `runJudgeStep`'s return was discarded at runSession's
call site, so the stream went `aggregated -> published` whether the soak had
recorded a judgement or judged nothing. Three different sessions rendered
identically — the shipped `off`, a `shadow` judgement recorded and deliberately
withheld, and a judging that never landed — which is the same failure this
decision has now hit three times: a soak nobody can read.

`runSession` emits `judged` between `aggregated` and `published`.

**The mode rides on the payload, not in the state name.** `SessionEvent`'s
session variant carries an optional `judgeMode`, set only on this event.
`shadow` and `enforce` are different facts about the same session — recorded and
withheld versus applied — and that is exactly the distinction the soak exists to
observe. Rejected: encoding it into `state` (`"judged:shadow"`), which would
make the state string something no other consumer of the stream can match on.

**`off` emits nothing, on purpose.** Otherwise the stream still could not tell
"not judged" from "judged and not applied", which is the whole point of the
event.

**The event is keyed on the RECORD, not on the wait's opinion.** The obvious
condition is the wait's own success. It is wrong: with exactly one `swarm`-lane
worker (a requirement `docs/architecture.md` now states) `swarm.publish` is
enqueued only after this wait returns and cannot be claimed while the judge
holds the lane, so a judging that outruns the 120s ceiling still lands. Keying
the event on the wait would have reproduced ON THE STREAM the same wrong claim
#806 removed from the expiry LOG. `judgedProgress()` fires on
`judged || recorded > 0`, reusing the judgement count `runJudgeStep` already
reads on that path, and the expiry log stops asserting "the session did not
reach 'judged' in time" — a claim about the judge's speed it never checked — in
favour of what the driver observed: its own wait expired, and whether the record
shows a judging. The log and the stream now say the same thing.

**An unreadable record is not a judging.** `null` from `countJudgements()` means
"could not read", which is not `0` and is certainly not evidence. No event.

**Why the emitter became a named export.** `runSession` drives docker, the job
queue and live inference and cannot be executed in a unit test, so its inline
emitter closure moved to `sessionEmitter()` at module scope — behaviour
unchanged. The events are then graded by EXECUTING the real emitter, the real
`runJudgeStep` over injected effects and the real `judgedProgress`, with the
ORDER pinned separately by source-text graders over `runSession` itself, each
with a red control. The alternative — asserting that a judgement row exists —
would have proved nothing about what a viewer sees, which is the entire defect.

### Amendment (issue #812) — a judge is a graduated member, never a second identity

The consensus judge uses the existing `swarm_members` identity, Ed25519 key,
bearer token and rotation/revocation paths. An administrator may approve an
application directly as `judge` or change an active member between `member`
and `judge` through the existing admin-members surface; neither operation issues
or changes a credential. The change is versioned and audited.

Judges are separated from proposers as a standing duty, not per session: a
judge is excluded from new take rosters and `submitRecommendation()` refuses
its bearer token. A member who already has a take in a session is also refused
if it attempts to judge that session. This keeps the quorum denominator and
the author of the judge prose free of a market view. A role revocation is read
inside the judgement write transaction, so it takes effect without a redeploy
and cannot leave a newly written judgement after revocation.

Every `swarm_session_judgements` row records `judged_by`: either the immutable
member id or `robotmoney-in-house` for the built-in worker. The member id is
also foreign-keyed, so an attribution cannot name an identity that never
existed. The later third-party transport/rollout flag remains #796's concern;
this decision supplies only the identity and fail-closed authorization seam.

### Amendment (issue #796) — the third-party gate is global, and identity stays out of receipt schema 1.0

**Decision 1: the gate is one global boolean, not a per-party allow-list.**
`swarm_judge_config.third_party_enabled` (migration 0048) sits beside `mode`
on the same singleton row, defaulting `false`. It answers "is third-party
judging permitted at all", independent of #812's `mode`, which answers "does
the judge run and does its opinion reach a session". A `judgeMemberId`
judging is refused `third_party_judging_disabled` — a 403, distinct from
`mode=off`'s 409 `judge_disabled` — and writes nothing while the flag is
false; the built-in worker's judgements (no `judgeMemberId`) are unaffected
either way. Read fresh inside `judgeSession()`'s write transaction, same as
#812's role/status check, so an admin turning it off while a model call is in
flight is observed before any row can land.

**Why global.** The confirmed rollout plan (2026-08-30) is a single in-house
judge first, "with a feature flag, activated by an admin, before third-party
judges are allowed at all" — the plan's own words describe one class-wide
switch, not a roster of individually-toggled parties. A per-party table would
also be schema with no current referent: #812 gives exactly one identity
mechanism (a member graduated to the `judge` role), and nothing today calls
`judgeSession()` with a `judgeMemberId` over an authenticated transport — see
`docs/architecture.md` §9.7.2. Building per-party granularity now would be
designing for a second rollout stage that has not started, against a shape
that stage may not even want (it might be "which model", "which
organization", or something else entirely). Rejected until a second
third-party judge actually needs to be distinguished from a first one.

**Decision 2: judge identity does not enter consensus receipt schema 1.0.**
#796 named this "more urgent than the rest of this issue" and asked for it to
be decided inside PR #788's fix round, while schema 1.0 was still
unreleased and the marginal cost of adding a field was near zero. PR #788
merged (issue #754) without adding one — the `judge` block it shipped is
`{rationale, disagreements, release_safety, source, mode}`, naming no judging
party. `schema_version` is immutable within a version once published
(`docs/architecture.md` §9.7's schema/version policy), so this is not a
question this decision can still answer "yes, cheaply" to: the cheap window
named in #796's own text has closed. Recorded rather than left open: judge
identity in the receipt is deferred to a future schema 2.0, tracked
separately from this issue, and does not block turning
`third_party_enabled` on — a receipt from a third-party-judged session is
exactly as attributable (or not) as one from the in-house worker today, by
the append-only `swarm_session_judgements.judged_by` row rather than by the
receipt itself.

---

## D43 — CORS, not same-origin, for the eventual frontend/backend repo split (refines D10, D11, D13; issue #871)

**Decision.** `backend/` grows opt-in CORS support
(`backend/src/api/cors.ts`, `CORS_ALLOWED_ORIGINS`) rather than continuing to
require same-origin once `frontend/` splits into its own repo and deploy. The
split frontend will run as its **own container on the same DO infrastructure**
the api already runs on — not Cloudflare Pages or another managed host — on
its own port, with its own Cloudflare DNS record pointing at the same droplet
IP, the same pattern D18 used for the now-retired MCP subdomain. `contract/`
(route paths + DTO types) remains the only shared seam between the two repos,
published/versioned per D10's original plan.

**Why.** D10 designed the split to be mechanical (`git filter-repo`, no source
edits) but never addressed *deployment*: D29 bakes the frontend's prerendered
static assets into the same deploy artifact and same container the api ships,
so today a frontend change cannot ship without an api deploy — the opposite of
the goal (frontend ships many times a day, api ships slowly, each versioned
independently). Splitting the repo without also splitting the deploy pipeline
would just move the same coupling into two git histories.

CORS was chosen over reusing Cloudflare Pages (already half-built for preview,
D19/D20) because Lucas wants the split deploy to stay maximally flexible —
another container on infrastructure already owned and operated, not a new
managed-hosting dependency. CORS was chosen over relaxing D11/D13's "no
reverse proxy, no routing software" stance because splitting by hostname/port
on the existing droplet(s), with Cloudflare doing DNS only, preserves that
constraint; only the same-origin *consequence* of D11/D13 is given up, and only
for surfaces that opt in via `CORS_ALLOWED_ORIGINS`.

**Why this is safe with existing auth.** Auth is header-token based
(`Authorization`, `X-Admin-Token`, `X-Automation-Token` — grep confirms no
`Set-Cookie` anywhere in `backend/src`), so there is no SameSite-cookie
cross-site problem to solve. `frontend/public/assets/js/app/lib/api.js` already
issues every request with `credentials: "include"`, and
`backend/src/api/routes/admin-webauthn.ts` already reads
`WEBAUTHN_ORIGIN`/`WEBAUTHN_RP_ID` from the environment instead of hardcoding
same-origin (issue #617) — both were already prepared for a non-same-origin
caller before this decision.

**Mechanics.** `config.corsAllowedOrigins` (`CORS_ALLOWED_ORIGINS`, comma-
separated) defaults to empty, so the single-box same-origin deployment gets no
CORS headers at all for this half — the credentialed-origin branch of
`withCors()`/`corsPreflightResponse()` is a no-op until an origin is
explicitly allow-listed. `backend/src/api/index.ts`'s `fetch` handler answers
`OPTIONS` via `corsPreflightResponse()` and wraps every other response
(success, thrown-error 400/500) via `withCors()`, so the allow-list check
lives in exactly one place rather than being duplicated per route.

**Amendment (issue #867).** A second, independent policy is layered onto the
same two functions: any GET/HEAD to a route that answers identically for
every caller (public dashboards/swarm reads — see `isPublicRead()` in
`cors.ts` for the exact test) gets `Access-Control-Allow-Origin: *`, no
credentials flag, regardless of `CORS_ALLOWED_ORIGINS`. This is unrelated to
the frontend/backend split above: it lets a third-party browser context (a
Claude artifact, a dashboard someone else builds on this data) read the same
public JSON a `curl` already can, which same-origin-only CORS otherwise
blocks silently. The allow-listed credentialed origin is checked first and
wins when it matches; the wildcard is the fallback for everyone else.

**Not yet done (tracked in issue #871).** `WEBAUTHN_ORIGIN`/`WEBAUTHN_RP_ID`
still need to be pointed at the frontend's real deployed domain once it is no
longer same-origin; the frontend's sibling container, its DO placement, and its
DNS record are still design, not shipped; and the `git filter-repo` split
itself has not been executed.

**Amendment (issue #884).** `contract/` now has a real publish path, ahead of
and independent from the split itself. `contract/package.json` declares
`publishConfig.registry` (GitHub Packages, `npm.pkg.github.com`) and
`contract/.npmrc` carries the scope->registry mapping and `_authToken`
interpolation that `bun publish` (unlike npm, it does not read
`publishConfig.registry`) actually uses. `.github/workflows/contract.yml`
packages `contract/` (`bun pm pack`) on every run — a required check, not
schedule-only — and `contract-package.test.ts` installs the produced tarball
into a directory outside the monorepo and imports its main export, so a
monorepo-relative path or a missing `files`/`exports` entry fails loudly
before it could reach a real consumer. The actual publish step lives in the
separate `.github/workflows/contract-publish.yml`, triggered only by a
`contract-v*` tag push (its own namespace, independent of this repo's
whole-app `v*` release tags) — nothing publishes on a PR or a plain merge.
`backend/` and `frontend/` still import `contract/` via the in-repo `file:`
path (out of scope here, tracked with the rest of the split in issue #871);
this only makes the published artifact available, it does not yet have any
consumer.

---

## D44 — `digest_scheme`: a recorded marker, not a cutover date, discriminates which canonical form wrote an `inputs_digest` (issue #829, third instance of the shape #766 fixed)

**Followed by** [D86](#d86): `derivation-v2` digests the regime composite, and replay recomputes each row under its own stamped scheme.

**Decision.** `swarm_session_judgements` gains a `digest_scheme` column
(migration 0052), written on every insert with `judge.ts`'s new `DIGEST_SCHEME`
constant. `swarm-judge-replay` (`judge-replay.ts`) uses it, not a hardcoded
merge-commit timestamp, to decide whether a recomputed `inputs_digest` that
fails to match the stored value is a real finding or expected history: a row
stamped with the scheme this code implements right now is `mismatch` (fails
the run); a row stamped with anything else is `historical_divergence` (reports
and exits 0). A row with no judgement at all is `not_applicable`.

**Why a marker and not a cutover rule.** The issue text offered both as
acceptable. A `created_at`-before-a-fixed-instant rule would have worked for
*this* boundary — `#808` (`b8cd15a7`, 2026-08-31) is the only canonicalization
change so far, and `swarm_judge_config.mode` ships `off`, so #808's own gate
already established that no default deployment had ever written a row at all,
under either reading, before that commit. But a hardcoded instant answers
exactly one question: "is this row older than THIS ONE change". The next
change to `canonicalizeDigestInputs()`'s covered field set — and there will be
one; `#765` and `#808` are the second and third field-set changes this digest
has already had — would need a SECOND hardcoded instant, then a chain of
`if (before A) … else if (before B) …` that the audit has to keep in sync with
git history by hand. A column stamped by the writer answers the general
question once: "which scheme produced this row", by construction, forever,
for every future change to the digest's covered fields — the writer and the
constant it reads change together, in the same commit, and the audit's
comparison logic never has to change again.

**Why NOT NULL DEFAULT is safe on an ALTER against a live table.** As of this
migration, `digest_scheme` defaults to the CURRENT scheme name
(`derivation-v1`) rather than `NULL`. That is only safe because — per the
paragraph above — no row in this table, on any default deployment, predates
`#808`: `mode` has always shipped `off`, so every row that exists anywhere was
already written under the post-#808 formula before this migration ran. The
column exists for the NEXT change, not this one. A future canonicalization
change must bump `judge.ts`'s `DIGEST_SCHEME` to a new, still-unique string IN
THE SAME CHANGE that edits `canonicalizeDigestInputs()` — the two are
documented as one obligation at the constant's definition, not left to be
rediscovered.

**What this is not.** It does not attempt to make an old-scheme row's digest
verifiable again — an append-only row written under a scheme this code no
longer implements is, and stays, non-recomputable under today's formula; that
consequence was already accepted and recorded when `#808` merged. This
decision is only about NAMING that fact so an operator reading the replay's
output can tell it apart from a row that claims today's rule and genuinely no
longer reproduces — which prior to `#829` the tool could not do at all, because
it never compared the two values in the first place.

## D45 — The web client gets its own manifest, version, and merge gate — narrow and fast, separate from api/backend CI (Lucas, 2026-09-17)

**Decision.** `frontend/package.json` (`@robotmoney/web-client`) versions the
static web client — `frontend/public` (the SPA) and `frontend/preview` (the
fixture-mode wrapper) — independently of `backend/package.json` and
`contract/package.json`. `scripts/web-client/version.ts` reads it (plus the
current commit) and `scripts/static-assembly.sh` writes the result to
`/version.json` in every assembled site, so a deployed client can name its own
version apart from whatever api version it happens to be served alongside.

`.github/workflows/frontend.yml` is retired and replaced by
`.github/workflows/web-client.yml` (same taxonomy slot, same cron minute:
issue #275 addendum's "genuine, dedicated frontend domain" requirement,
renamed to track the client's own identity rather than the repo's directory
layout). Only four things block a client PR's merge:

1. the client's unit tests fail (`bun run --cwd frontend test` — the subset of
   `scripts/tests/unit/` listed in `frontend/test/unit.list`, itself kept
   honest by `scripts/tests/unit/web-client-unit-list.test.ts`);
2. the static assembly/prerender does not build (`bun run --cwd frontend
   assemble`);
3. the preview page cannot load at all; or
4. the Chrome console logs an error while Playwright loads it.

(3) and (4) are `frontend/test/browser/preview-routes.spec.ts`, which sweeps
every `sitemap.xml` route inside the FIXTURES-mode preview — goldens answer
`/api/*`, `scripts/preview-server.ts` serves the working tree, no Docker, no
network beyond localhost — alongside the pre-existing `preview-smoke.spec.ts`
and `api-unreachable.spec.ts`. `web-client.yml` is path-gated on
`frontend/**`, `goldens/**`, and `playwright.config.ts`; a client-only PR never
waits on `e2e.yml`'s live smoke boot.

The preview wrapper (`frontend/preview/index.html`) gains a `?api=` switch:
`fixtures` (default) answers `/api/*` from goldens as before; `prod`, `stage`,
or any `http(s)://` origin instead forwards **reads only** to that live api
(`credentials: "omit"`; every non-GET call still gets the existing
`{ok:true, mocked:true}` no-op, in every mode). This is primarily a developer
tool (`bun run --cwd frontend check:prod` / `check:stage`), but `web-client.yml`
runs the same sweep against production and stage on every PR too — **advisory
only** (`continue-on-error: true`, reported in the job summary).

**Why narrow and fast, not "robust like backend CI."** The client is meant to
ship often and quickly; a merge-blocking dependency on a live backend (prod,
stage, or the ~40-minute `e2e` smoke boot) would defeat that on every PR,
including ones that touch no api behavior at all. Backend/db/api changes
already get their own thorough coverage of the client surfaces in
`backend.yml`/`integration.yml`/`e2e.yml` — this workflow is deliberately the
narrow half of that asymmetry, not a second copy of it.

**Why advisory, never blocking, for prod/stage.** A live host being
unreachable, slow, or mid-deploy is a fact about that host, not about the
client code in the PR. Blocking the merge on it would fail PRs for reasons
their author cannot fix by editing anything in the diff — exactly the
loud-skip-vs-flaky-red distinction this repo's CI taxonomy already protects
elsewhere (contract's live `SWARM_ONBOARDING_SKILL_URL` check is the one
existing exception, and it stays required precisely because that URL has no
committed fallback to fall back to; the client's route sweep does, in
goldens).

**Why reads only, never writes, against a live api from a preview.** A
preview session — local or a CI run — has no user consent and no session of
its own attached to it; forwarding a write would let anyone who can open the
preview URL mutate production state through it. The wrapper's existing
mocked-write no-op (`{ok:true, mocked:true}`) already covered fixtures mode;
extending it to cover every non-GET call in live mode too, rather than only
intercepting GETs, keeps that guarantee absolute regardless of `?api=`.

**Alternatives rejected.**
- **One shared version for frontend + backend** (status quo before this
  decision, `package.json`'s `0.1.0` at the repo root) — ties a client-only
  change to the api's release cadence and vice versa, and gives a deployed
  static bundle no way to say which of its own revisions it is independently
  of the api it happens to be co-deployed with today (D13's eventual
  vendor-split tiered topology assumes exactly this independence).
- **Keep `frontend.yml`'s scope (two backend-free specs) and add the route
  sweep to `e2e.yml` instead** — re-couples the fast client signal to the live
  smoke boot's ~40-minute latency, which is the dependency this decision
  exists to remove.
- **Block the merge on the prod/stage sweep too** — rejected above; a live
  host's availability is not a property of the PR's diff.

**Amendment (2026-10-06): the gate now matches the decision.** Two jobs had
drifted past D45's "a client-only PR never waits on `e2e.yml`'s live smoke
boot". `e2e.yml` skipped only `**.md`/`**.txt`, so a view, data or image change
booted the full stack (~18 min), and `integration.yml` selected on all of
`scripts/**`, so a PR that touched only `scripts/tests/unit/**` ran its ~20 min
suite. The unit tier and `repo-guards` still run on every PR (they are cheap).

- **e2e is an allowlist of what may skip it, not a list of what runs it.**
  `e2e.yml`'s `changes` job uses `predicate-quantifier: every` over `**` minus
  the skip entries: Markdown and text, `docs/`, `brand-assets/`, `goldens/`,
  `frontend/test/`, the site's copy (`frontend/public/{views,data,skills,blog,
  avatars,assets/img}`), `scripts/tests/unit/`, and `scripts/web-client/`.
  Anything else, including a path nobody thought of, runs e2e. A push, the
  nightly and a dispatch are never filtered, so every suite still runs against
  `main` and every night (D26).
- **The view specs moved their PR coverage to web-client.** 41 of the 50
  browser specs stub `/api/**` themselves and need only a static page, so
  `bun run --cwd frontend check:static` runs them against the assembled site
  (`scripts/web-client/static-site-server.ts`, nginx's fallback rule, no api, no
  Docker). The five that need a real api are named, with a reason each, in
  `scripts/web-client/static-specs.ts` (`NOT_STATIC`) and run in e2e only. Every
  other spec joins the web-client gate by default.
- **Client CODE still selects e2e.** `frontend/public/assets/**` (js, css),
  `website-server/`, and everything under `backend/`, `contract/`, `packages/`,
  compose and the lockfiles run the live stack. The five api-backed specs have
  no other PR-time home, so a copy change skips them and a code change does not.
  Making them stub their calls, so they can join the web-client gate, is the
  follow-up that would let client code skip e2e too.
- **integration drops `scripts/tests/unit/**`.** Its filter lists the `scripts/`
  directories positively, because a `some` filter cannot subtract.
  `ci-gate-path-filters.test.ts` fails if a new `scripts/` or `scripts/tests/`
  directory is neither listed nor named as skipped, so a new directory cannot
  silently skip the job.
- `dorny/paths-filter` moves from v3.0.2 to v4.0.3 (every workflow, one pin):
  `predicate-quantifier` first ships after v3.0.2.

**Amended 2026-12-02 (docs/plans/ci-reduction-engineering.md, parts 5 and 8).**
A push, the nightly and a dispatch are never filtered. A push to `main`,
`releases-*` or `qa/**` may still pass a job by reuse: a job whose identical
git tree already passed in a green run of this repository ends green with a
link to that run (D65, its one exception). The nightly and every dispatch never
reuse, so every suite still runs in full every night (D26). The stack workflows
list `backend/` positively, every entry but `backend/tests/`, which no service
runs; a backend test change runs the `backend` job alone.

**Alternatives rejected.** A `skip-e2e` label (depends on memory, hides risk).
Running e2e only after merge (backend and money-path PRs would lose their
pre-merge bar). A single orchestrator workflow with one filter job (the
fan-in gate removed after the PR 316 incident, tracked in issue 348). Test
selection from the import graph (precise, but weeks of work for a gain the
allowlist already captures).

<a id="d46"></a>

## D46 — Prior smoke migration design (superseded by D47)

> **Historical decision, not current instruction.** D47 supersedes D46's
> deployment mechanism in full, including its `rm_migrator` credential,
> external-migration step, phase plan, and smoke environment model.

On 2026-09-21, D46 proposed separating application startup from production
migration and limiting each tool to one credentialed job. Those goals motivated
the subsequent design review. Its detailed mechanism and rationale are retained
in Git history; do not implement any part of D46 as an independent phase.

Recover the original entry with
`git show 74b22147ddd5cf1bad1db13ca80a8d45f2a53c3c:docs/decisions.md`.
D47 is the current decision record.


<a id="d47"></a>

## D47 — Smoke production spec is the sole adopted deployment design; supersedes D46's mechanism (Lucas, 2026-09-22)

**Status.** Adopted 2026-09-22; recorded 2026-09-23 during documentation
consolidation. Approved for implementation, not yet shipped. This records the
accepted design and does not authorize a production cutover.

**Decision.** [Smoke production spec](technical/smoke-production-spec.md) is the
single source of deployment-design requirements. It replaces D46's credential
model and tool mechanics, the former upgrade-deployment specification, and its
engineering plan in full as implementation authority. Their full bodies were
removed from the documentation tree on 2026-09-23; use Git history when their
historical rationale is needed. No residual phase remains an active
implementation instruction.

The adopted design uses `rm_owner LOGIN` for prompted migration access, never a
new `rm_migrator` role. Production migration and initialization are separate from
boot. Smoke reconciles a named instance, checks target enrollment and schema
compatibility, writes a journal and receipt, and exits after readiness. The
credential file defines standing HTTP participant containers; the host session
driver, inline judge and Docker-socket participant launcher are not the target.
The specification owns the exact interfaces, transition and W1/W2/W3 gates.

**Authority.** [Release-runbook policy](technical/release-runbooks.md) remains in
force for gates, phases, evidence and approval. Standing and per-release runbooks
retain dated operational evidence but must not override the adopted mechanism or
be reused as new-design templates. No historical per-release runbook remains in
the documentation tree; a future one is created only after a release is
scheduled and its tools exist at the target commit. D48 records the separate
accepted judge-mode decision and replay prerequisite.

**Not adopted.** The external `bozemanpass/stack` tool, Kubernetes staging plan,
and associated reconciliation/field guide were not adopted. Their proposal
bodies were removed from the documentation tree and can be recovered from Git.
They are distinct from this repo's `scripts/stack/` Compose library.

**Implementation boundary.** Existing code can still implement the old flags and
credential paths. Adoption does not mean the replacement has shipped. Any
operation on legacy code must be checked at the exact release SHA. Implementation
and production cutover must satisfy the adopted specification and standing
release gates; the deprecated engineering plan does not schedule that work.


<a id="d48"></a>

## D48 — Judge mode is `off | enforce`; `shadow` is not a go-forward mode (Lucas, 2026-09-22)

> **Implementation prerequisite waived by [D53](#d53) on 2026-09-24.** The replay makes no judge call, and under D52 the judge is a participant. `shadow` leaves the write path without the soak.

**Status.** Accepted 2026-09-22; not yet implemented. This records the target,
not a claim about the current API behavior.

**Decision.** The go-forward operator choices are only `off` or `enforce`. The
system must not create new `shadow` judgements. This product decision does not
change the deployment lifecycle or participant boundary owned by D47 and the
[smoke production spec](technical/smoke-production-spec.md).

**Historical data.** Existing judgement rows and signed receipts containing
`shadow` remain readable; history is not rewritten.

**Implementation prerequisite.** Before removing `shadow` from the write path,
verify that `swarm-judge-replay.ts` covers the real recorded inputs needed for
the observe-before-enforce soak. The decision remains unimplemented until that
prerequisite is met. The former long-form specification was removed from the
documentation tree; recover it from Git only for historical context.

<a id="d49"></a>
## D49 — One immutable take per member per epoch; supersedes D33's amendments (Lucas, 2026-09-23)

> **Superseded by [D51](#d51) on 2026-09-24.** The product rule (one take counts) was right; the storage rule (one row exists) was not. Amendments return, with an explicit final flag.

**Status.** Accepted 2026-09-23; not yet implemented. This records the target,
not a claim about the current API behavior.

**Decision.** A member submits exactly one take per session (epoch). Take
identity is `(session, member)`, unique server-side. A second submission on
that key returns the existing record and is treated by the participant as
success; it never creates a second row and never replaces the first. There is
no amendment, no revision, no cap, and no latest-per-member read. What a
member said in an epoch is what it said. This is the wording already adopted
in the [smoke production spec](technical/smoke-production-spec.md) §6.2 under
"Idempotent submission"; this entry makes it a product decision rather than a
side effect of that spec.

**Why.** Epochs are short and continuous (scheduler spec §2). A member that
changes its mind states the new view in the next epoch, on the record, with a
timestamp. Amendments inside a window bought little once windows became short
and gave up the simplest possible story for a signed track record: one
signature, one take, one epoch. The retry story the amendment machinery was
also serving (a crash after submit, an old/new container overlap) is fully
served by idempotent `(session, member)` submission.

**What this supersedes.** D33's append-only revisions, the
`SWARM_TAKE_REVISION_CAP`, and the `UNIQUE (session_id, member_id, revision)`
key from migration 0028. D33's other statements stand: an accepted take's
content is never `UPDATE`d, nothing is deleted, no admin endpoint writes
`swarm_recommendations`.

**Historical data.** Existing rows with `revision > 1` remain readable and
their permalinks stay valid; history is not rewritten. Reads of a legacy
session with several revisions for one member keep resolving latest-per-member
for that session only. New sessions never have more than one row per member.

**Implementation.** Restore server-side `(session_id, member_id)` uniqueness
for new sessions and make resubmission return the existing record; remove the
cap and the revision write path; retire `swarm-take-revisions.test.ts` in
favour of an idempotent-submission test. Tracked under the deployment refactor
issue (#1026), W3.

<a id="d50"></a>
## D50 — Swarm onboarding email is removed; reverses D30 (Lucas, 2026-09-23)

**Status.** Accepted 2026-09-23. Implemented in the same change as this entry
(issue #1026, W5).

**Decision.** The swarm sends no email, to anybody, ever. The whole feature is
deleted rather than disabled: the notification module, the AgentMail worker
adapter, the three `swarm.send_*_notification` job kinds, the triggers on apply,
on activation and on a seat opening, the `SWARM_NOTIFICATION_EMAIL_FROM` /
`_TRANSPORT_URL` / `_TRANSPORT_TOKEN` settings with their compose and stack
passthroughs, the outbox table and the waitlist's "notified" stamp. There is no
flag that turns it back on and no vendor left to bill. Migration
`0084_drop_swarm_notifications.sql` drops the schema.

**Why.** Three emails were ever sent — an application receipt, an approval
notice and a seat-open notice to the waitlist — and none of them was the only
way to learn what it said. The application receipt carried a member id the API
already returns in the `POST /api/swarm/apply` response body, which is where the
onboarding skill reads it from; the approval notice announced a `status` the
applicant's own status page shows; the seat-open notice went to a waitlist an
operator reads by hand anyway. Against that, the feature was carrying a
third-party mail vendor, an API token, a Cloudflare Worker deployed outside this
repository's build, a cross-account NS delegation for `notify.robotmoney.net`,
a durable outbox holding contact addresses, and three worker job kinds with
their own retry semantics. The cost was entirely in the parts nobody watches:
deployment surface, a live credential, and PII at rest. Removing it is the
larger simplification available to the onboarding path.

**What this reverses.** All of [D30](#d30): the AgentMail vendor selection, the
isolated-subdomain sending design, and the one-time cross-account NS
delegation's purpose. The delegation itself is a DNS fact this repository does
not control and this entry does not undo; D30 stays readable for that history.
D30's rejected alternatives are moot — there is no sender to choose.

**What stays.** `swarm_waitlist` keeps collecting addresses through
`POST /api/swarm/waitlist`; the table is not dropped, because an address given
on purpose is still worth having and an operator invites from it by hand.
`SWARM_PUBLIC_BASE_URL` and `resolveSwarmPublicBaseUrl()` stay: the applicant
status page is now the only channel an applicant has, and the origin its links
are built from matters more, not less.

**Enforcement.** `scripts/tests/unit/no-swarm-email.test.ts` fails if the
feature returns under any of its old names.

<a id="d51"></a>
## D51 — A member's newest take is the final one; submitting unsets the prior (Lucas, 2026-09-24)

**Status.** Accepted 2026-09-24; implemented 2026-09-25 under issue #1026
(see **Implemented** below). Supersedes [D49](#d49), which was wrong about the
storage rule. Restores the substance of [D33](#d33) with an explicit marker in
place of an implicit read, and retires D33's state-keyed amendment gate.

**Decision.** A member may submit more than once while its session's
submission window is open. Every submission is a new immutable row in
`swarm_recommendations` with its own content, nonce, signature and permalink.
Each take carries a **final** flag. Accepting a new take sets that take final
and unsets the member's previous one, so at every instant a member has exactly
one final take in a session. Every read that means "the session's takes"
selects the final ones. When the submission window closes, submissions are
refused by instant (`system-scheduler-spec.md` §4.2), so whatever was final at
the close stays final for aggregation, judging and the receipt.

**Why this shape.** The product rule is "one take counts", not "one row
exists". D49 mistook the second for the first and tried to enforce it with a
uniqueness constraint, which cannot be added to a table that already holds
several rows per member and cannot be scoped to new sessions, because a
partial index can only test the row in front of it. A flag on the take needs
no such distinction: legacy rows get their newest marked final and the rule
applies everywhere at once.

**What stays append-only.** A take's content, nonce and signature are never
`UPDATE`d, nothing is deleted, and no admin endpoint writes the table. The
final flag is metadata about which row counts, not a rewrite of what a member
said, and the table's guard triggers block only `DELETE` and `TRUNCATE`, so
setting it is permitted as written.

**Revisions and the cap.** The `revision` column stays. It is inside the
signed consensus receipt and hashed into `inputs_digest`, and the published
contract requires the field, so removing it would be a receipt format change
for no gain. `SWARM_TAKE_REVISION_CAP` stays at 5 and continues to bound how
many rows one member can add to one session.

**A live bug this exposes.** Two paths already default `revision` differently,
`?? 0` in `judge-session.ts` and `?? 1` in `projections.ts` and
`consensus-receipt.ts`. The same take set can therefore produce two different
digests. Fix that to a single default as part of this work; it is independent
of the decision.

**What D49 got right and this keeps.** Idempotent submission: a retry of the
same submission returns the existing record rather than creating a second row,
so a crash after submit or an old and new container overlapping during a
roster change produces at most a redundant request. That is retry
deduplication, and it is a different thing from an intentional amendment.

**Implementation.** Add the final flag with a migration that backfills each
legacy session's newest revision per member as final; set and unset it inside
the accepting transaction; resolve reads and `loadFrozenTakeSet` from the flag
instead of `ORDER BY revision DESC`; keep `swarm-take-revisions.test.ts` and
extend it for the flag. Tracked under the deployment refactor issue (#1026),
W3.

**Implemented.** Migration 0092 added the flag, the backfill, the partial
unique index `(session_id, member_id) WHERE final`, the `UPDATE (final)`-only
grant to `rm_app`, and the `BEFORE INSERT` trigger that marks the newest
revision final and unsets the member's prior one. That trigger is the one
implementation of the acceptance rule: `submitRecommendation`
(`backend/src/swarm/domain.ts`) inserts inside a transaction that holds the
session row `FOR SHARE` and a per-(session, member) advisory lock, so racing
amendments from overlapping containers are accepted in order and the later one
is final. Every read that means "the session's takes" selects `WHERE final`:
`loadFrozenTakeSet`, the session read, the member's record page, the session
list's take count and the permalink's forward pointer. A resubmitted nonce with
the same signed bytes returns the existing record with HTTP 200 and
`alreadySubmitted: true` (smoke spec §6.2); the same nonce under other bytes is
refused as a replay. One rule freezes every take, first or amendment: the
session is `collecting` and the database clock is before `window_closes_at`
(scheduler spec §4.2); D33's `TAKES_AMENDABLE_STATES` allowlist is removed. The
single `revision` default is `TAKE_REVISION_DEFAULT = 1`, read through
`takeRevision()` by the judge input, the projection and the receipt. Proved by
`backend/tests/swarm-take-idempotent.test.ts`, `swarm-take-revisions.test.ts`
and `consensus-receipt-judge-roundtrip.test.ts`.

<a id="d52"></a>

## D52 — File credentials are final, the smoke spec governs the whole stack, and epochs close on a grid (Lucas, 2026-09-24)

**Status.** Accepted 2026-09-24; not yet implemented. Recorded from a three-question
decision session on issue #1026. The specifications carry the detail:
[`smoke-production-spec.md`](technical/smoke-production-spec.md) §12 and
[`system-scheduler-spec.md`](technical/system-scheduler-spec.md) §13.

**Decision 1: D47's file credentials are the lasting design.** Secrets live in
files outside every checkout: runtime role passwords in the deploying user's
`~/.env`, each participant's signing key, bearer token and model key in its
`credential.json` entry, and the three service tokens (scheduler, analytics
producer, operator admin) as per-instance files whose hashes and rights sit in
the API's token store. The `ADMIN_TOKEN` environment variable and the shared
analytics secret are retired into that one model. No secret or env file lives
in repository source. This retires the 2026-09-18 in-memory lease direction.

**Decision 2: the smoke spec governs every service in the stack.** That brings
`analytics-producer` and the pipeline worker into its credentials, bootstrap
data and readiness. The ban on schedule rows covers sessions only: bootstrap
data seeds the pipeline worker's `job_schedules` rows. The pipeline worker keeps
`rm_worker` and runs preflight checks 1-3; the research lane, which serves only
retired rows, is removed.

> **Superseded in part by [D75](#d75) on 2026-10-22.** Decision 2's `rm_worker`
> carve-out no longer holds. The pipeline worker holds no database credential:
> it reaches the database only through the api's `/api/pipeline/**` routes with
> its pipeline-worker token, its startup check is HTTP, and `rm_worker` holds no
> privilege (migration 0127).

**Decision 3: sessions close on a fixed wall-clock grid.** A subject's windows
close at `epoch_anchor + k × epoch_duration`. A late turnover never shifts later
windows, downtime skips to the next future grid instant, and a duration change
re-anchors the grid at the current window's close. The judging duration becomes
a subject column captured at turnover.

**Defaults taken with these decisions.** Event sequence numbers come from one
counter row, gapless and in commit order; job
pushes are cut; every instant comparison uses the database clock; a judge whose
member operator is `robotmoney` passes the third-party gate; production key
rotation uses the existing `rotate-key` admin route; a roster role that
disagrees with the database refuses the boot; the target lock uses one constant
key over a direct connection.

**Refined the same day, after review.** Five points were tightened before any of
this was built:

- **The judge of record, not a race.** A session has one judge of record and its
  judgement is the session's consensus. Today one judge is seated, so it is that
  judge. With several seated, the judge of record is chosen by member id, never
  by which judgement arrived first, so nothing wins by being fastest. Other
  judgements are recorded and change no outcome. Agreement among several judges
  remains a later amendment.

  > **Superseded by [D71](#d71) on 2026-10-20.** The judge of record is no
  > longer the lowest member id. Every eligible judge judges every session, and
  > the judge of record is the judge whose on-time answer is drawn at random
  > after the judging deadline.
- **A first epoch's window has a floor** of half an `epoch_duration`. Without
  one, a subject activated moments before a grid instant opened a window nobody
  could submit into, then published a session recording every seated member
  absent — a permanent record of an artefact of activation timing.
- **The clock rule is narrowed.** A comparison of the present reads
  `clock_timestamp()` at the comparison; a derived instant such as the next grid
  close is read once per transaction and reused, so one transaction never acts
  on two different presents.
- **A transition transaction never spans a network or model call.** The event
  counter therefore serializes only database work. Without this, the counter's
  row lock and the isolation gate contradicted each other outright.
- **The event log is retained past the oldest cursor the API may still be asked
  to serve**, rather than never pruned. Pruning above that point is permitted;
  below it is forbidden. "Never" foreclosed a retention policy that will be
  needed.

> **Superseded by [D55](#d55) (12) on 2026-09-25.** The retention bullet above
> no longer holds. Pruning is a manual, receipted `rm_owner` command with a
> retention window of at least 7 days. It keeps no cursor bookkeeping, and a
> cursor below the retained floor gets resync-and-close (`log_truncated`).


<a id="d53"></a>

## D53 — Seven owner calls that unblock the deployment refactor (Lucas, 2026-09-24)

**Status.** Accepted 2026-09-24; not yet implemented. Recorded from the
verified audit of issue #1026, where each point was a place the criteria, the
specifications and the earlier decisions disagreed. Each call below names the
rule that wins, so the implementation waves do not have to guess.

**Decision 1: D48's replay prerequisite is waived.** [D48](#d48) said `shadow`
could leave the write path only after the judge replay covered the real
recorded inputs of an observe-before-enforce soak. That coverage does not
exist: `backend/src/swarm/judge-replay.ts` makes no judge call, so it cannot
prove anything about a judge. The prerequisite is waived rather than built.
`shadow` is removed from every write path and the judge-mode `CHECK` tightens
to `off | enforce`. Existing rows and signed receipts that say `shadow` stay
readable, as D48 already promised.
*Why.* Under [D52](#d52) the judge is a participant, not a backend function,
and `currentJudgeMode` already turns `shadow` into `off` for every new session.
A soak against the retired backend judge would measure code that no longer
decides anything.

**Decision 2: D52's retention rule beats migration 0089's triggers.** A forward
migration drops the `DELETE` and `TRUNCATE` guard triggers on
`swarm_stream_events`. `DELETE` and `TRUNCATE` stay revoked from `rm_app` and
`rm_worker`, so only `rm_owner` can prune, and only rows older than the oldest
cursor the API may still be asked to serve. The table leaves
`APPEND_ONLY_TABLES`. The criterion that asked for the triggers now reads
"protected by grant, prunable only by `rm_owner`".
*Why.* D52 refined "never pruned" into "retained past the oldest servable
cursor", because a log that can never shrink forecloses a retention policy the
system will need. A trigger that refuses every `DELETE` makes that policy
impossible. The grant keeps the part that matters: no runtime role can open a
gap.

> **Bound superseded by [D55](#d55) (12) on 2026-09-25.** The triggers stay
> dropped and the grant stays. The bound "only rows older than the oldest
> cursor the API may still be asked to serve" no longer holds. Only a manual,
> receipted `rm_owner` command prunes, and it removes only rows older than a
> retention window of at least 7 days.

**Decision 3: compat headers start after a baseline of 0081.** The migration
runner refuses a pending migration with no `-- compat: additive` or
`-- compat: breaking` header, except one numbered at or below the baseline
constant `0081`, which it accepts as pre-compat. A test proves every migration
above `0081` carries a header. Files `0001` to `0081` are not backfilled.
*Why.* Production still runs a release whose pending set includes header-less
files, so a strict rule would refuse `bun run migrate` and a `--local` dump of
production outright. Backfilling 63 headers by hand would write compatibility
claims nobody verified, and a header is a claim the rollout trusts.

**Decision 4: the judge-path criterion moves to the participant.** The Phase 0
criterion about the judge's direct transport now names the participant path:
the participant judge-client classifies failures with the D-A7 refusal
taxonomy on the direct transport, and the salvaged runner works with no
container or network. The dead backend `judge()`, `judgeSession` and
`templateOpinion` are deleted with their tests. Coverage from `swarm-judge` and
`consensus-receipt-judge-roundtrip` that still matters moves into
`participant-judge-runner` and `no-inline-judge`.
*Why.* Nothing calls the backend judge any more, and the scheduler spec puts
judging in a participant. Keeping tests green on a path that never runs proves
nothing about the path that does. Deleting `templateOpinion` also removes the
last templated-consensus code, which the no-fake-judge rule forbids anyway.

**Decision 5: `bun smoke:capture` loses `--allow-primary`.** Capture always
refuses a primary node or a credential that is not `rm_readonly`. There is no
override.
*Why.* A dump taken from a primary breaks the read-only rule the capture exists
to keep, and a replica is always available to capture from. An override that
is "recorded in the manifest" still takes the dump.

**Decision 6: immutable analytics ledgers count as append-only for preflight.**
Preflight check 2's rule against `DELETE` and `TRUNCATE` covers the tables in
`LEDGER_IMMUTABLE_FAMILIES` as well as those in `APPEND_ONLY_TABLES`.
*Why.* Losing a ledger row is the same harm as losing a history row, and the
preflight module's own documentation already claimed they counted. This makes
the check do what its comment says.

**Decision 7: subject columns keep the `_seconds` suffix.**
`epoch_duration_seconds` already exists and stays. The new columns are
`epoch_anchor` and `judging_duration_seconds`.
[`system-scheduler-spec.md`](technical/system-scheduler-spec.md) §2.2 notes
that duration columns carry the unit suffix.
*Why.* The spec's bare names were shorthand. Renaming a shipped column would
break the wire contract for no gain, and a unit in the name stops a reader
guessing seconds from milliseconds.

**What stays.** D48's decision itself (`off | enforce`, history readable),
D51's amendments with the `revision` column, and D52's no-fallback judge are
unchanged. None of these calls adds a judge fallback, a templated consensus or
a Docker socket.


<a id="d54"></a>

## D54 — The static website is its own release unit (Lucas, 2026-09-24)

**Status.** Accepted 2026-09-24; the version contract, the checks and the
deploy tooling (`bun smoke:web`, the compatibility refusal in `bun smoke`) are
built. [D81](#d81) gives the site its own release line around `bun smoke:web`. The owner approved workstream W7 on issue
#1026. [`smoke-production-spec.md`](technical/smoke-production-spec.md) §13
carries the rules below as deployment behavior.

**Decision.** The website ships on its own schedule, separately from the API
and the workers. Each side names its version, and deploying either side checks
the other.

- **The site declares the API versions it accepts.** `frontend/package.json`
  carries an `apiRange`, a semver range such as `^0.2.0`. The site's
  `/version.json` carries the same range. A manifest with no range publishes
  `apiRange: null`.
- **The API reports its version.** The API version is `contract/package.json`'s
  version. `GET /api/version` answers `{api, commit}`: that version and the
  image's build commit, or `null` for an image built without one. It needs no
  credential and touches no database. `website-server` proxies it with the rest
  of `/api/`. The older `/version` route keeps reporting build identity
  unchanged.
- **A route change needs a version bump.** A change to
  `contract/src/routes.js` needs a greater `contract/package.json` version than
  the merge base has. `contract.yml` runs
  `scripts/check-contract-version-bump.ts` to enforce this. `web-client.yml`
  fails when `apiRange` excludes the contract version built from the same
  commit, and a contract bump re-runs it.
- **`bun smoke:web` deploys the site alone.** It builds the site into a
  versioned directory under the instance state directory. It refuses when the
  running API's version is outside the new site's range. It switches
  `website-server` to the new directory atomically with an nginx reload, and it
  restarts no `api` or worker container. It writes its own journal and receipt
  under the instance's `web/` directory. `bun smoke:web --rollback` returns to
  the previous directory.
- **`bun smoke` checks the live site.** It refuses to start an API whose
  version is outside the live site's range, unless the same plan deploys a site
  whose range includes that version. A live site with no declared range counts
  as outside every range.
- **The page checks at load.** Before its first API call the page reads its own
  range from `/version.json` and the API's version from `/api/version`. When the
  API is outside the range, the page shows a reload notice and makes no other
  `/api/*` call. When the check cannot be answered, the page loads as it did
  before this check existed. An API outage stays the job of the existing
  unreachable-API handling.

**Amends D45.** The web client's merge gate gains one blocking check,
that `apiRange` admits the contract version. The four D45 checks are unchanged.

**Open question, not decided here (T26).** The API still reads the assembled
site directory (`_static`) to report the served site's identity at `/version`
and `/health` (`static`, `matches_image`). Once the site switches on its own,
that report describes whichever directory the API can see, which may not be
the one `website-server` serves. Whether the API keeps that report, drops it,
or reads it from `website-server` is tracked on issue #1026. Until it is
decided, the report stays as it is.

> **Decided by [D55](#d55) on 2026-09-25.** The API retires the `_static` mount
> and the `static` identity field. The site reports itself through
> `/version.json`, the API through `/api/version`. The work lands in wave 6.

**Why.** A site deploy that restarts the API turns every copy fix into an API
outage. An API deploy that ignores the site can leave readers on a page that
misreads the new API's data. A version on each side, and a check on each
deploy, lets either side ship alone without that risk. The contract package is
the right source of the number because it is what the site depends on: the
route table and the response shapes.

**Alternatives rejected.**
- **Deploy the site and the API together** (the status quo). This couples
  every site change to an API restart, which is the cost this decision exists
  to remove.
- **Use `backend/package.json`'s version.** It moves for changes the site cannot
  see and stays still for contract changes it can see.
- **Check only in the browser.** A notice after a bad deploy is damage control.
  The deploy tools refuse the mismatch before any reader sees it.

**Amendment (2026-11-13, issue 1631) — the site ships as a signed bundle.**

**Status:** proposed. Drafted by the agent with issue 1631 (pr 1643); the owner accepts it.

The bullet "`bun smoke:web` deploys the site alone" now reads: `bun smoke:web --host`
deploys one signed bundle as an immutable `website-server` image, built on the host
FROM the platform's Caddy server image, and swaps it onto the public port by the
checked swap in [web-serving-architecture.md](technical/web-serving-architecture.md) §4.
The bundle is the assembled site as `robotmoney-web-<version>-<commit>.tar.gz` with its
`.sha256` digest and `.sha256.sig` signature.
It refuses a bundle whose `apiRange` excludes the running API, as before, and restarts
no `api` or worker container. Its receipt and journal live on the control machine under
`web-image/<instance>/`. `--rollback` returns to the one previous image. The directory
mode, which built the site into the instance's `web/` directory and reloaded nginx, is
retired: a run without `--host` refuses. nginx and the `web/` mount stay as the
bootstrap server for a host before its first swap and for every CI stack, and as the
first-rollout rollback target (§4), until every standing host has done one swap from a
site image to a site image. The version contract, the range checks and `bun smoke`'s
live-site refusal are unchanged.


<a id="d55"></a>

## D55 — Thirteen owner calls: version reports, forged operators, judge levers, who drives epochs, the first production migrate, who may delete, 0089's label, the supported baseline, the identity-first pass, the stream transport, the stream prune and object-less statements (Lucas, 2026-09-25)

**Status.** Accepted 2026-09-25; not yet implemented. Recorded from issue
#1026, where each point was a question the earlier decisions left open or a
place the specifications allowed something the owner does not want. Each call
names the wave or package that implements it, so no wave has to guess.
Amended the same day: decision 4 was corrected, because its first text listed
deactivation among the scheduler's transitions, and decisions 5 to 8 were
added. Amended again the same day: decision 8 was corrected to name
production's observed 73-name ledger rather than v0.5.0 alone, and decisions 9
to 13 were added. Amended on 2026-09-28: decision 10 records the owner's call
that no tool turns a pre-0081 production dump into a remote twin (below).
Amended on 2026-10-03: decision 8's baseline is production's 76-name ledger,
read on 2026-10-01 (issue 1097, below).

**Corrected on 2026-09-25, after a review of the recorded answers.** A review
checked every call above against the owner's own words and the code. The owner
then answered four follow-up questions. The text below carries the result, and
it wins over any earlier wording of this decision, commit 88a1ced5 included.
- Decision 4: a deactivation no longer closes the open epoch. The window runs
  to its close (the owner's answer).
- Decision 8: the 73-name baseline is the owner's confirmed call. A pure
  v0.5.0 ledger is refused. Replaced on 2026-10-03 by the 76-name ledger.
- Decision 12: pruning is a manual, receipted `rm_owner` command with a 7-day
  minimum window (the owner's answer). It supersedes [D52](#d52)'s retention
  bullet and [D53](#d53) (2)'s cursor bound.
- Decision 10: its remote twin clause was replaced on 2026-09-28 by the
  owner's call recorded in decision 10.
- Decisions 5, 9 and 10: the passes that may apply 0081 first are named, each
  with its own guard, and all share one transaction rule.
- Decision 2 is narrowed to `robotmoney`. Decisions 3, 6 and 11 gained
  implementation constraints. Decision 11's reason is recorded as a transport
  preference.

**Decision 1: the API stops reporting the site's identity (T26).** The API
retires its `_static` mount and the `static` identity field it reports at
`/version` and `/health`, with `matches_image`. The site reports itself through
its own `/version.json`. The API reports itself through `/api/version`.
Implementation lands in wave 6.
*Why.* Under [D54](#d54) the site switches on its own, so the directory the API
can see is not the one `website-server` serves. A report about a directory
nobody serves is worse than no report, because an operator would trust it.
D54 already gave each side its own version endpoint, so nothing is lost.

**Decision 2: a forward migration clears forged `robotmoney` operator values.**
The owner approved clearing one forged value: a self-written `operator` of
`robotmoney`. The migration clears `operator` on a member row only when all of
these hold:
- `lower(trim(operator)) = 'robotmoney'`;
- a member self-write, through the path issue #925 closed, could have set it;
- no later admin write named the operator;
- the member is not an in-house seat. `athena`, `noop-analyst`, `robot-money`
  and `themis` keep their operator. `noop-analyst` is seated on production
  without being seeded from the roster, and its `robotmoney` is genuine
  (issue 1120).

It applies once per database, as every migration does. It changes nothing on a
database with no such row. Migration 0101 as built clears every self-written
value, which is wider than the owner approved. If no shared database, stage-2
included, has recorded 0101, 0101 is corrected in place. If one has, a forward
migration carries the correction. Criterion 166 is reworded to match.
Implementation lands in wave 3.
*Why.* The judge's third-party gate passes a member whose operator is
`robotmoney` ([D52](#d52)). A member that wrote that value for itself holds a
standing forgery. Any other self-written value passes no gate, and the owner
did not approve clearing it. Closing the hole stopped new forgeries and left
the old ones in place. A migration fixes every database the release reaches,
where a hand edit would fix only the one it was run on.

**Decision 3: the judge fault-injection lever goes, and judge spend is wired.**
The test-only judge fault-injection switch (R13) is retired with its route, its
table, its env flags and its compose lines. A forward migration drops the
`swarm_judge_fault_injection` table. The `audit_log` rows the lever wrote stay
readable, and so do the judgements it affected. Criterion 167 names the drop.
Judge spend (R19) is filled from the usage the participant judge reports with
its judgement. A later package on issue #1026 implements both.
*Why.* The lever faulted the backend `judge()`, which [D53](#d53) deleted.
Nothing in the API forms an opinion any more, so the switch has nothing to
break and only adds a way to arm a test path in production. The spend fields
were filled by the deleted model transport. The participant now makes the model
call, so it is the only process that knows what the call cost. The audit rows
and the judgements stay because they are history.

**Decision 4: the scheduler drives epochs; only an admin deactivates a
subject.** The system scheduler is the only caller of the epoch lifecycle
transitions: open, turnover and settlement (aggregate, request judging,
finalize). It never deactivates a subject. The `epochs/*` lifecycle routes stay
scheduler-only. No operator or admin early turnover exists, and no admin or
operator early close exists either. The operator admin token holds only the
`admin` right, and every epoch lifecycle route refuses it.

A subject's status is an admin subject edit under the `admin` right, and the
scheduler's token cannot make it. Only an admin deactivates a subject. The
owner's call is that the window runs to its close:
- A deactivation only sets the subject inactive and publishes
  `subject.changed`. It does not close the open epoch.
- The open window stays open until its grid boundary. Takes are accepted until
  then.
- At that boundary the scheduler turns the epoch over as usual. It closes and
  settles the epoch. The turnover opens no successor, because the subject is
  inactive.
- A reactivation while that window is still open opens nothing, because the
  subject already has a collecting session.

Activation is also an admin subject edit. It opens no session. When an active
subject has no collecting session, the scheduler opens its first epoch from the
`subject.changed` event. The first text said the deactivation closed the open
epoch in its own transaction. That clause is removed from this decision, from
the scheduler spec §4.5, and from the code and the tests.

[`system-scheduler-spec.md`](technical/system-scheduler-spec.md) §13 records
the edits to the spec. Today the epoch routes still admit the privileged admin
credential. The refusal lands with the operator admin token's move into the
token store.
*Why.* One clock is simpler to prove than a clock plus a manual override. An
early turnover gave the operator a way to shorten a window members were
promised, and it made the scheduler's timer depend on an event it did not
cause. The guarantees that path was tested for still matter for a turnover
this scheduler did not make, such as one a second scheduler made or one whose
response was lost. The spec's gates now test those cases instead. Stopping a
subject is the opposite case. It is an owner's choice, not a clock event, so it
belongs to the admin. A deactivation that closed the window would be an early
close. Deactivating and then reactivating would be the banned early turnover in
two calls. Letting the window run to its close keeps the scheduler the only
thing that moves the state machine. A scheduler that could deactivate would let
a clock fault silence a subject, and it would give the one credential that
drives the clock a right it never needs.

**Decision 5: the first production migrate may run once with no
`deployment_identity` row.** Production runs v0.5.0, which predates the
`deployment_identity` table (0081) and the schema manifest (0082). Every
`bun run migrate` refuses a database with no identity row, and nothing else may
run a migration. So production cannot reach the release that creates the row.
One guarded production exception closes the gap. `bun run migrate` accepts a
database with no `deployment_identity` row, or no table, only when every one of
these holds:
- a remote connection;
- `RM_ENV=prod`;
- the ledger's filename list is exactly equal to the filename list of one
  `SUPPORTED_RELEASES` entry (decision 8);
- the operator types the `rm_owner` password;
- the operator answers an explicit `y`.

Amended on 2026-10-12 ([D67](#d67)): the exact match against
`SUPPORTED_RELEASES` is this pass's guard alone. Every other `bun run migrate`
and the release preflight reconcile the ledger with the migration files and
the release tag's bytes, and name no per-release constant.

Its receipt records the pre-identity state: that no identity row existed, the
release the ledger matched, and that ledger's filename list. The pass writes
`production` with 0081 (decision 9,
[`smoke-production-spec.md`](technical/smoke-production-spec.md) §9.1). Every
later run requires the row. Decision 9 names the one rehearsal pass that
shares this pass's identity-first shape. Decision 10 names the one-off
operator intervention that takes the same shape for a remote twin. A wave
package implements the exception.
*Why.* Without it, the first production upgrade has no legal path: the tool
that creates the table refuses because the table is missing. A hand-run
migration would skip the fence, the ledger and the receipt the migrate run
provides (smoke spec §8.3). An exception keyed on the exact ledger of a known
release cannot be reached from a partly migrated or hand-edited database. It
requires a remote connection, `RM_ENV=prod`, a typed owner password and a `y`,
so no stage tool can take it. The ledger alone cannot tell production from a
dump of it. So the rehearsal pass of decision 9 is its own exception: it is
tied to the local container its own run restored, it refuses `RM_ENV=prod`,
and it writes `rehearsal`, never `production`.

**Decision 6: only `rm_owner` may `DELETE` or `TRUNCATE`.** No runtime role
(`rm_app`, `rm_worker`, `rm_readonly`) holds `DELETE` or `TRUNCATE` on any
table, append-only or not. Runtime code that deletes today is redesigned into
one of three shapes:
- a tombstone column that every read filters on;
- a read that filters out expired rows, with pruning left to an `rm_owner` run;
- an upsert that replaces the row in place.

Security revocations stay immediately effective. A revoked key, token or
membership is refused on the next request, because the revoking transaction
writes the tombstone. A later prune never carries the revocation. Preflight's
denylist widens from append-only tables to every table. A wave package
implements the redesign and the grant change, under two constraints:
- **A table that unauthenticated requests write stays bounded with no
  `rm_owner` run.** WebAuthn challenges use a fixed set of 32 slots. A new
  challenge overwrites the oldest slot under `CHALLENGE_ISSUE_LOCK`, and a
  single-use conditional `UPDATE` consumes it. Gate: more than 32
  unauthenticated option requests leave the row count at 32.
- **No release ships a tombstone ahead of the revoke.** No release may ship
  code that writes a revocation or consumption tombstone unless the same
  release carries the `compat: breaking` migration that revokes runtime
  `DELETE`. Gate: code built before that migration refuses to boot after it.

*Why.* A runtime credential that can delete can erase history, and a list of
protected tables is a list that can miss one. One rule with no list needs no
upkeep. The three shapes keep every current delete's effect while leaving the
row for audit. A table an unauthenticated caller fills would grow without bound
if only a manual owner prune removed its rows, so its size is fixed by shape.
Code built before the tombstone does not read it, so a rollback to that code
would serve a revoked key again. The breaking label closes that rollback.

**Decision 7: migration 0089 is `compat: breaking`.** 0089's header said
`additive`. The migration deletes the `swarm.*` `job_schedules` rows and the
pending `swarm.*` jobs that code built at 0088 seeded and read. The smoke spec
§8.4 says additive means no bootstrap row old code relies on is removed, so the
label was wrong. The file's header now says `breaking`. A ledger that already
recorded 0089 keeps `additive`, because the runner writes a ledger row once, at
apply, and never rewrites it. On such a database the stale label changes no
boot decision once 0096 is applied, because 0096, 0097 and 0098 are
`breaking` and close rollback past 0089 by themselves. Production runs
v0.5.0, which predates 0081, so it has not applied 0089 and will record the
corrected label.
*Why.* The label is a promise to older code. A wrong promise lets code at 0088
boot and then schedule nothing, with no refusal to explain why.

**Decision 8: production's observed ledger is the only supported upgrade
source.** Lucas confirmed the first baseline on 2026-09-25 and replaced it on
2026-10-03 (issue 1097). `SUPPORTED_RELEASES` holds one baseline: the 76
filenames production's `schema_migrations` recorded when it was read on
2026-10-01. They are the 72 files of v0.5.0 plus four:
- `0062_rm_readonly_sequence_select.sql`, which production applied out of band
  on 2026-09-22 with the SQL of commit c3a68812 (tag
  `archive/releases-0.5.x-2026-09-24`);
- `0061_rm_worker_wallet_backfill_grant.sql` and
  `0063_swarm_judge_model_default.sql`, shipped by v0.5.1 and applied on
  2026-09-25;
- `0080_analytics_ledger_compaction.sql`, shipped by v0.5.2 and applied on
  2026-09-29.

Production has run v0.5.3 and v0.5.4 since, with no new migration. Upgrade
tests replay the bytes production ran. An upgrade from any other ledger is
refused: a pure v0.5.0 ledger, the 73-name ledger of 2026-09-25, a ledger with
one file more or less. Decision 5's ledger match reads this list, so the
first-migrate exception accepts only the 76-name ledger. Adding a baseline to
the list takes a new decision. `backend/src/db/supported-releases.ts` holds the
list, and `backend/tests/fixtures/releases/production-2026-10-01/` pins it.

<a id="d55-8-amendment-1272"></a>
**Amendment to decision 8 (issue 1272, 2026-10-12).** The release runner no longer
reads `SUPPORTED_RELEASES`. Steps R1.2 (`scripts/release/precondition.ts`) and R2.3
(`scripts/release/baseline.ts`) judge the ledger by filename set against
`backend/migrations` (`scripts/release/ledger.ts`): every recorded name must be a
repository file and no repository file below the newest recorded one may be
missing; a count is never judged, and the pending set is the repository minus the
ledger. Production's 116-row ledger after v0.6.0 passes the same check the 76-row
ledger passed before it, and the ledger after the next patch will pass it too, with
no new constant. The list in `backend/src/db/supported-releases.ts` stays what it
is for the backend's own importers (the migrate's first-migrate exception, the
upgrade tests, `smoke-prepare`); retiring it there is a later decision. Why: the
runner was written for one upgrade and refused the system it had to upgrade
(the v0.6.1 preflight, 2026-10-10: production holds 116 rows, the constant holds
76). The owner wants the fact removed, not retyped each release (the closed simplify
attempt pr (1271)). See [D61's amendment](#d61-amendment-1272) for the rest of the
removal.

Amended again on 2026-10-13 ([D67](#d67)), superseding the gap rule of the 1272 amendment above: this list is the pre-identity baseline
of decision 5 only, the state a pre-0081 dump restored for a rehearsal pass
holds. It is not the release preflight's guard and is not extended for later
releases: production enrolled on 2026-10-08, and from v0.6.0 on the preflight
and the normal migrate path reconcile the ledger with the files and the
release tag's bytes, and `scripts/release/ledger.ts`'s "no repository file below the newest recorded one may be missing" rule goes with it, because the checks read no number order. The v0.6.0 entry added on 2026-10-09 is removed.

Production records `0080_analytics_ledger_compaction`, so a pending file
numbered 0063 to 0079 sorts below the last recorded row and the gap rule
refuses it as out of band. The owner kept the rule strict and renumbered the
never-shipped migrations instead. `0063_deployment_identity` to
`0092_drop_swarm_judge_fault_injection` became 0081 to 0110, in their old
order, one number each (the identity migration is
`0081_deployment_identity`). Only five pending files sort below it, the ones
decision 9 names. A looser rule would also wave through a hand-edited ledger.
*Why.* Every supported baseline is a fixture, an upgrade test and a ledger the
first-migrate exception must accept. No database will take a path from an
older release, so each extra entry would be cost with no user. The first text
named v0.5.0 alone. No database holds that ledger: production and every dump
taken from it carry the 0062 row, so a v0.5.0 list would refuse the one
database the exception exists for. This is the owner's call. It replaces the
earlier wording that credited the ruling to the owner before he had made it.

**Decision 9: two named passes apply 0081 first and write the identity row
with it.** Only two tool passes may run against a database with no
`deployment_identity` row. Each applies `0081_deployment_identity` before any
other pending migration, out of filename order:
- **The production first pass** (decision 5), `bun run migrate`. It needs a
  remote connection, `RM_ENV=prod`, a typed `rm_owner` password and an
  explicit `y`. It writes `production`.
- **The `--local dump` preparation** (decision 10), inside `bun smoke`. It runs
  only on the Postgres container the same run created and restored. `RM_ENV`
  must not be `prod`, and it uses the owner password smoke generated. It
  writes `rehearsal`. It checks for itself that its connection is that local
  container. It refuses any remote connection, whatever `RM_ENV`, password or
  acknowledgement says.

Both share three rules:
- 0081's DDL, its `schema_migrations` row and the identity row commit in one
  fenced transaction (smoke spec §2).
- Before the pass, the ledger must equal the 76-name baseline of decision 8.
- No tool applies 0081 out of order outside these two passes.

No tool pass exists for a remote twin. Decision 10's one-off operator
intervention is a hand step outside every tool, and it keeps the first two
rules.

The rest of the pending migrations then take the normal path, and the normal
path accepts the state a pass leaves. It may apply a pending file that sorts
below a recorded 0081 only when the identity row exists and the rest of the
ledger equals the baseline plus 0081, plus any files applied after it. Every
other out-of-order state refuses. Production lacks five files below 0081:
`0056_swarm_judge_requires_model`, `0057_swarm_judge_policy_stamp`,
`0058_swarm_judge_fault_injection`, `0059_swarm_judgement_completion_usage` and
`0062_rm_worker_analytics_ledger_read_grant` (the first text counted six,
before production's ledger was read to record `0061`). The normal path applies
them after 0081.

So an interruption after 0081 commits leaves the row in place. A rerun takes
the normal path and resumes from the first unapplied migration (smoke spec
§8.3). An interruption before 0081 commits leaves the ledger on the baseline,
and a rerun takes the same pass again. This replaces decision 5's first order,
in which production initialization wrote the row after the whole migrate run.

Criterion 18 gains a process test that kills a migrate between two commits and
proves the rerun resumes. Each of the two passes gains two kill-and-rerun
tests. Kill it before 0081 commits: the rerun takes the pass again. Kill it after 0081: the
rerun resumes through the normal path and applies the five lower files.
Criterion 170 says the identity row commits in the same transaction as 0081. A
wave package implements this. It also hardens `transactionIdentityStore` so
the store carries the connection's remote flag, and the rehearsal guard
applies on the fenced path too.
*Why.* Under decision 5's first order, a pass interrupted after its first
commit left a ledger that matched no supported baseline and no identity row.
Both the exception and the normal path refused it, so that database had no
legal way forward. The first text of this decision said the runner already
resumed the state a pass leaves after 0081. It did not: the normal path
refused the lower files as a gap. With the row written first, and the
normal path accepting exactly the state a pass leaves, every interruption
after 0081 is an ordinary partial migrate. Naming each pass with its own guard
keeps the exception from spreading. The ledger cannot tell production from a
dump of it, so the rehearsal pass proves instead that its own run restored
the local container.

**Decision 10: a production dump from before 0081 becomes a twin through `bun
smoke --local dump`; a remote twin of it needs a one-off operator
intervention.** A dump of production restored for rehearsal has no
`deployment_identity` table, because production has none yet.
- **A `--local dump`.** When its restored ledger equals the production
  baseline (decision 8), smoke's preparation takes decision 9's local pass: it
  applies 0081 first and writes `rehearsal` in the same transaction, before any
  other pending migration. It needs no `RM_ENV=prod`, typed password or `y`,
  because smoke owns the container and generated its owner password (smoke
  spec §5).
- **A remote twin.** Lucas's call on 2026-09-28: a production dump from before
  0081 cannot become a remote twin through any tool.
  - The twin tooling and every stage tool refuse a remote target with no
    `deployment_identity` table. The refusal changes nothing, and its message
    names the one-off operator intervention.
  - That intervention is a receipted `rm_owner` step, run by hand.
    [`docs/runbooks/pre-identity-remote-twin.md`](runbooks/pre-identity-remote-twin.md)
    documents it. In one transaction, fenced on the target-lock key (smoke
    spec §2), it applies 0081, records 0081's ledger row and writes
    `rehearsal`. The ledger must equal the 76-name baseline before it starts.
    The operator types the `rm_owner` password, and the receipt is the psql
    session log.
  - After it, the database is in the state decision 9's normal path accepts.
    A stage `bun run migrate` or `--migrate` then applies the five files below
    0081 and the rest.
  - Otherwise a twin of such a dump uses `bun smoke --local dump`.

A dump with any other pre-identity ledger refuses. A wave package implements
the local pass and the remote refusal, and each has its own issue criterion.
*Why.* The spec already required every restore of a production dump to write
`rehearsal`, but a production dump has no table to write it to. Taking the
order production takes makes the local twin a rehearsal of the first
production upgrade, not of a different path. The text of 2026-09-25 said the
twin tooling's `--migrate` would carry a remote twin in a changed sequence.
That was wrong: `bun run smoke:twin` and `bun run smoke:twin:once` both run
`bun smoke --local dump --migrate` (`scripts/smoke-twin.ts`,
`scripts/lib/smoke-twin-rehearsal.ts`). They restore into a local container
and never reach a remote database. So a remote pass would be a new tool that
writes `rehearsal` onto a remote database full of production data. A remote
database cannot prove who restored it, and the operator who ran the restore
can. The owner chose a one-off hand step over that tool. The need ends when
production applies 0081, because every later dump carries the table.

**Decision 11: the scheduler event stream moves from SSE to WebSocket.** The
subscription that serves the §6.3 event stream of
[`system-scheduler-spec.md`](technical/system-scheduler-spec.md) is a
WebSocket, not a `text/event-stream` response. The API sees the socket's
buffered amount. When a subscriber stops reading, the API sends one `resync`
frame and closes the socket. It never drops an event to make room. Cursors,
gapless sequence numbers, keepalives carrying the head, and resync-and-close
keep their meaning. The implementation keeps four constraints:
- The socket re-authorizes the scheduler's token against the token store at
  every keepalive. It closes when the token is revoked or rotated.
- The token rides only in the upgrade request's `Authorization` header, never
  in the URL.
- The scope is the scheduler stream only. Moving the judge subscription needs
  its own decision.
- The `routes.js` change bumps `contract/package.json` ([D54](#d54)). The
  `routes.js` comments and `docs/architecture/network-topology.md` change with
  it. An nginx upgrade block is added only if the scheduler connects through
  `website-server`.

A later package on issue #1026 implements the move, and it has its own issue
criterion.
*Why.* This is a transport preference. The SSE path lost no data: a subscriber
that fell behind already got `resync` and did a full read. A WebSocket gives a
two-way keepalive and an explicit close code, so a silent failure and the
reason for a close are both visible in the protocol. It also reports its
outbound backlog, so the API can bound a slow subscriber's cost directly. A
token in a URL lands in access logs, and a header does not.

**Decision 12: pruning is a manual, receipted `rm_owner` command with a 7-day
minimum window.** Pruning is an operator command: a planned root `prune`
script, run through `bun run`. It takes a typed `rm_owner` password, runs
fenced under the target lock (smoke spec §2), and writes a receipt. It runs at each upgrade or on a runbook
cadence. Nothing schedules it. Its retention window is a minimum of 7 days,
which the owner confirmed. The window is a floor, not a schedule: the command
never removes a row younger than it. The command lists exactly the tables it
may prune:
- `swarm_stream_events` rows older than the window;
- expired or consumed rows that carry no audit value.

It never prunes a security tombstone or audit history. It keeps no
per-subscriber cursor bookkeeping. A scheduler whose cursor is below the
retained floor gets resync-and-close (`log_truncated`), then a full read and a
rebuild. This supersedes [D52](#d52)'s retention bullet and [D53](#d53) (2)'s
bound of "only rows older than the oldest cursor the API may still be asked to
serve". Criteria 93 and 104 are reworded to this rule: time-window retention,
pruned only by the manual `rm_owner` command, with resync-and-close below the
floor. A later migration corrects the table comment 0097 wrote, which still
names the cursor bound. A later package on issue #1026 implements the command,
and it has its own issue criterion.
*Why.* The oldest cursor the API may still be asked to serve is not knowable:
a scheduler that is down holds its cursor in memory, and the API cannot see it.
A rule keyed on it either never prunes or guesses. A time window is a rule
anyone can check. Resync-and-close already makes a truncated log safe, because
a subscriber that missed events rebuilds rather than skipping them. A manual
command keeps the owner password typed at the terminal, as [D47](#d47)
requires, where a scheduled prune would need it stored. A missed or late
prune loses nothing, because the window is only a floor.

**Decision 13: the query registry gains an object-less statement kind, and dead
registered functions are deleted.** Some statements name no table, such as a
connection check or an advisory lock. The registry (smoke spec §7.1) gets an
explicit kind for them. Its allowed statements are a closed list of shapes, and
a statement matches only when it equals one listed shape exactly. A statement
that names a relation can never take this kind. Every registered function that
has no production caller is deleted, with the tests that were its only callers.
A later package on issue #1026 implements both, and it has its own issue
criterion.
*Why.* An object-less statement today either sits on the raw-SQL allowlist or
declares a table it does not touch, and both weaken the registry. A closed list
pinned by equality keeps the kind from growing into a bypass. A registered
function with no production caller still widens check 2's privilege set and
the execution test's load, and it pins privileges nothing uses.

**What stays.** D54's version contract, D52's third-party gate, D53's deleted
backend judge, D47's rule that `rm_owner` is typed at the terminal and never
stored, and the state guard on every transition are unchanged.

## D56 — The analytics ledger records information, not fetches: a per-source tolerance, no row for a re-observation, run-encoded vintage membership, and no raw response bodies (issue #1035)

**Decision.** A re-acquired point adds a `source_value_versions` row only when it
is new information. `saveSourceAcquisition` compares each point with the ledger
head for its coordinate:

- no head → `initial`;
- a value outside the source's tolerance → `revision`;
- a value within tolerance → **no row at all**, whatever its provenance label
  (amended 2026-09-29, below: a label change alone is not a change).

`saveRawIndicatorHistory` applies the same rule to `raw_indicator_history`: a
point within tolerance is not rewritten, whatever its label (so migration
0056's trigger writes no overwrite event). Both writers call one function,
`withinTolerance()` in `backend/src/analytics/source-tolerance.ts`, so the
compatibility table and the ledger cannot drift apart by the noise the rule
absorbs. The rule is `|next − prior| ≤ relative × max(|next|, |prior|)`; a
relative of 0 is exact equality.

A frozen vintage's membership is stored as runs of consecutive
`source_value_versions` ids under one source_key
(`analytics_vintage_members.last_source_value_version_id`), not one row per
member. A run only ever joins strictly consecutive integers, so it resolves to
the identical id set, and every manifest digest replays unchanged. (0080's
#1050 repair re-points the vintages that existed before it and recomputes their
digests; see the amendment below.)

Migration `0080_analytics_ledger_compaction.sql` adds the run column and drops
`source_payloads` (see below). Removing what the old writers wrote is a
one-time repair script, `backend/scripts/upgrades/0.5.1-to-0.5.2/ledger-repair.ts`
(amendment of 2026-09-29, below). It keeps only what the fixed writers would
have written, re-points every vintage and recomputes its digest, re-links every
coordinate in its own time order, and re-arms every guard it disarms before its
one transaction ends. It verifies that every vintage keeps its member count and
every coordinate keeps exactly one chain, and raises (rolling back, guards never
observed off) if either would change.

The repair's rule for `raw_indicator_history` overwrite events is cumulative
(issue 1049, folded into issue 1182). Each rewrite is judged against the value
the fixed writer last kept, not against the event's own previous row. A
staircase of steps that are each inside the tolerance is kept at the step
where its sum leaves the tolerance, so the row never drifts further than the
tolerance unrecorded (`backend/tests/analytics-ledger-repair.test.ts`, "issue
1049"). A post-migration reclaim (`VACUUM FULL`, `RECLAIM_AFTER_MIGRATION` in
`backend/src/db/migrate.ts`) that fails does not fail `migrate()`: it logs the
exact command that finishes it by hand, and the boot's seed step still runs
(`backend/tests/migrate-reclaim.test.ts`).

**Per-source tolerances.** Every source_key the extractors write:

| source_key | provider | tolerance |
|---|---|---|
| `raw_indicator_history:T10Y2Y` | fred | exact |
| `raw_indicator_history:DFII10` | fred | exact |
| `raw_indicator_history:T5YIE` | fred | exact |
| `raw_indicator_history:HY_OAS` | fred | exact |
| `raw_indicator_history:DXY` | fred | exact |
| `raw_indicator_history:ICSA` | fred | exact |
| `raw_indicator_history:VIX` | yahoo | relative 1e-6 |
| `raw_indicator_history:COPPER_GOLD` | yahoo ratio | relative 5e-6 |
| `raw_indicator_history:SPX_TREND` | yahoo | relative 1e-6 |
| `raw_indicator_history:IWM_SPY` | yahoo ratio | relative 5e-6 |
| `raw_indicator_history:DEFI_TVL` | defillama_tvl | exact |
| `raw_indicator_history:STABLES` | defillama_stables | exact |
| `raw_indicator_history:BTC_ACTIVE` | blockchain_com | exact |
| `raw_indicator_history:ETH_ACTIVE` | coinmetrics | exact |
| `raw_indicator_history:BTC_MVRV` | coinmetrics | exact |
| `raw_indicator_history:BTC_ETH` | yahoo ratio | relative 5e-6 |
| `raw_indicator_history:ETH_TREND` | yahoo | relative 1e-6 |
| `raw_indicator_history:NEW_TOKENS` | geckoterminal_newpools | exact |
| `raw_indicator_history:DEFI_GROWTH` | defillama_tvl | exact |
| `raw_indicator_history:STABLES_GROWTH` | defillama_stables | exact |
| `raw_indicator_history:SPHB_SPLV` | yahoo ratio | relative 5e-6 |
| `raw_indicator_history:MTUM_SPY` | yahoo ratio | relative 5e-6 |
| `raw_indicator_history:IWF_IWD` | yahoo ratio | relative 5e-6 |
| `raw_indicator_history:XLU_SPY` | yahoo ratio | relative 5e-6 |
| `raw_indicator_history:XLP_XLY` | yahoo ratio | relative 5e-6 |
| `raw_indicator_history:SHILLER_CAPE` | shiller_cape / multpl | exact |
| `raw_indicator_history:BAA10Y` | fred (collected series, issue 1653) | exact |
| `raw_indicator_history:FED_SURPLUS_MONTHLY` | fred (collected series, issue 1753; proposed with D96) | exact |
| `raw_indicator_history:US_GDP` | fred (collected series, issue 1753; proposed with D96) | exact |
| `raw_indicator_history:CBOE_VIX3M` | yahoo (collected series, issue 1753; proposed with D96) | relative 1e-6 |
| `raw_indicator_history:CBOE_SKEW` | yahoo (collected series, issue 1753; proposed with D96) | relative 1e-6 |
| `raw_indicator_history:SPX_VOLUME` | yahoo volume (collected series, issue 1753; proposed with D96) | exact |
| `raw_indicator_history:MNA` | edgar | exact |
| `research:BTC-USD` | yahoo | relative 1e-6 |
| `research:QQQ` | yahoo | relative 1e-6 |
| `research:SPY` | yahoo | relative 1e-6 |
| `research:RSP` | yahoo | relative 1e-6 |
| `research:NVDA` | yahoo | relative 1e-6 |
| `research:MSFT` | yahoo | relative 1e-6 |
| `research:AAPL` | yahoo | relative 1e-6 |
| `research:GOOGL` | yahoo | relative 1e-6 |
| `research:AMZN` | yahoo | relative 1e-6 |
| `research:META` | yahoo | relative 1e-6 |
| `research:AVGO` | yahoo | relative 1e-6 |
| `research:MARGIN` | fred | exact |
| `research:CONF` | fred | exact |
| `backtest:^GSPC` | yahoo | relative 1e-6 |
| `backtest:ETH-USD` | yahoo | relative 1e-6 |
| `backtest:DTB3` | fred | exact |
| `yahoo:GLD` | yahoo | relative 1e-6 |
| `defillama-yields:7e0661bf-8cf3-45e6-9424-31916d4c7b84` | defillama-yields | exact |
| `defillama-yields:aa70268e-4b52-42bf-a116-608b370f9501` | defillama-yields | exact |
| `yahoo:USDC-USD` | yahoo | relative 1e-6 |
| `defillama-yields:d8c4eff5-c8a9-46fc-a888-057c4c668e72` | defillama-yields | exact |
| `defillama-yields:a5fab52f-73fa-4f44-9c09-9af1eb20996c` | defillama-yields | exact |
| `defillama-yields:e0672197-9f3e-4414-bca5-e6b4c90aa469` | defillama-yields | exact |
| `defillama-yields:ba68527f-8ec2-4c55-827a-8f4673ae047c` | defillama-yields | exact |
| `defillama-yields:0c8567f8-ba5b-41ad-80de-00a71895eb19` | defillama-yields | exact |

`backend/tests/analytics-source-tolerance.test.ts` reads the keys out of every
capture call site under `src/analytics/extract` and `src/analytics/access`, and
fails if one has no entry here or in `SOURCE_TOLERANCES`. The last nine rows
are the model portfolio inputs recorded under their own source id (issue 1398),
including the Base universe assets; the test reads them from
`packages/analyst-sdk/inventory/model-portfolio.json`.

**Why 1e-6 for Yahoo, and exact for everything else.** The only measured noise
is Yahoo's. Its chart API serves float32-derived numbers
(`18.719999313354492`), and the production ledger on 2026-09-24 showed the
resulting `revision` rows a relative 1e-9 to 1e-6 off their prior. 1e-6 is the
top of that measured band, and still well below a real Yahoo change: a one-cent
correction on a $500 close is 2e-5, and a dividend or split re-adjustment is
1e-4 and up. For every other provider there is no evidence of jitter — FRED,
EDGAR and the Shiller file publish decimal text, and the on-chain and DeFi
sources had no measured noise — so they stay exact. That is the conservative
choice: an exact source still records every change it makes, exactly as before
this decision, and at worst leaves some unmeasured noise in the ledger. A
wider tolerance on no evidence could silently swallow a real revision, which
the ledger exists to keep. A tolerance is widened only on measured evidence,
recorded as an amendment here. An unlisted key is compared exactly for the
same reason.

**Why the value of record does not move within tolerance.** When a label
changes on a value within tolerance, both writers keep the stored value and
move only the label. If one writer stored the freshly fetched value and the
other kept the old one, the two would differ by the noise itself, and
`cutover/parity.ts` (which rounds at an absolute 1e-9) would record a
permanent `matched:false`. The fetch itself stays on the record: every
acquisition keeps its request, response status and the SHA-256 of the response
body in `source_fetches`.

**The ledger keeps no raw response bodies (owner decision, 2026-09-25).** "We
should not duplicate any data. Our goal is to catch and tag revised source
data, not store all payloads." Every fetch returns a series' whole history. So
each new day, and each jittered point, stored that full history again as a new
content-addressed blob in `source_payloads`. That was about 200 MB a day, never
deleted, and no code read it back. What the ledger exists to keep is already in
`source_value_versions`: each normalized value, and each revision of it, with
its knowledge time. So:

- `saveSourceAcquisition` writes no body anywhere, and the acquisition write
  request carries no body. A `payloadBase64` field from an older producer is
  ignored.
- `source_fetches.response_checksum` stays, as a plain fingerprint of what each
  response contained. Its foreign key into `source_payloads` is dropped.
- Migration 0080 drops `source_payloads` outright rather than emptying it. An
  empty append-only table would keep a write path, a grant set and two guard
  triggers alive for data the ledger has decided not to hold. Dropping it
  removes all of them. The table also leaves both guard inventories
  (`src/db/analytics-ledger-guard.ts`, `src/db/append-only-guard.ts`), which
  still report armed.

The cost is that a response can no longer be re-parsed from the ledger alone. A
parser fix is replayed by fetching the source again. The checksum still shows
whether the provider returned the same bytes as before.

**Why runs, not a delta against the previous vintage.** Before this decision
every fetch re-versioned every point, so two consecutive vintages share almost
no version ids. A delta between them would be about twice a full copy. Runs of
consecutive ids compress both the old vintages and the new ones, because one
acquisition writes a series in one statement.

**The upgrade returns the disk space.** A DELETE frees nothing on disk. The
space is only reused by later inserts, so 0080 alone would leave the database
as large as before. VACUUM FULL cannot run inside a transaction, and every
migration is one. So the migration runner (`reclaimAfterMigrations` in
`backend/src/db/migrate.ts`) runs `VACUUM (FULL, ANALYZE)` on
`source_value_versions`, `analytics_vintage_members` and
`analytics_overwrite_events` right after 0080 commits. It runs once, only in
the run that applied 0080, never on an ordinary boot. It runs on the migration
connection as `rm_owner`, because only a table's owner may VACUUM FULL it. No
grant changes. Each table is under ACCESS EXCLUSIVE while its own rewrite
runs, and the rewrite cost follows its live rows. If that run is interrupted
after 0080 commits, the dead space stays until the owner runs the same VACUUM
FULL. The data is correct either way.

**Point-in-time reads after compaction.** Every vintage, old or new, resolves
to the versions the fixed writer would have written (amendment for #1050
below). A vintage frozen later with a knowledge-time cutoff from before the
migration selects the same kept versions an old vintage was re-pointed to.

**Known limit (as merged in #1035; lifted by #1050).** The compaction as first
merged kept every version a vintage referenced, because each vintage's digest
hashed its members' ids. Production froze a vintage after almost every
acquisition, so most duplicate rows would have stayed. The #1050 amendment
removes them too. From this release on, growth tracks real changes rather than
fetch frequency.

**Alternatives rejected.**
- **A single global tolerance** — it would either miss Yahoo's noise or blur a
  real revision on an exact source.
- **Selecting a vintage's membership again by its cutoffs instead of storing
  it** — the knowledge-time cutoff comes from the producer's clock, and an
  insert still in flight at freeze time can commit later with an earlier
  `knowledge_time`. Re-running the selection is not guaranteed to return the
  frozen set.
- **Deleting vintage-referenced versions and storing an alias** — this breaks
  the foreign key into the frozen set. It also moves the rows rather than
  removing them, for a new table and a new guard family.

### Amendment (issue #1050) — repaired vintages get recomputed digests, and no trace of the old ones is kept

**Decision.** Migration 0080 is extended so the database ends exactly as the
fixed writers would have left it, including every vintage frozen before it.
Each existing vintage is re-pointed to the versions the fixed writer would have
written. Its manifest, series fingerprints, `member_count` and
`manifest_digest` are then recomputed from those members and overwritten. The
old digests are not kept anywhere: no old-digest column, no mapping table from
old to new version ids, no audit row of the repair.

**The owner's reason (2026-09-25).** "The database must end in the state it
would have been in if the bug had never been introduced. No mapping table, no
old-digest column, and no other trace of the repair stays behind." The bug
recorded re-observations and float noise as if they were information. Keeping
vintages pinned to those rows, as 0080 first did, kept most of that
duplication on disk, and kept the ledger saying something the source never
said. A digest is a fingerprint of the members, not an independent fact: once
the members are what the fixed writer would have frozen, the digest is what
`freezeVintage` would have stored for them, and nothing else.

**What the repair does, in the migration's one transaction.**

- **Versions.** Each (source_key, market coordinate) is replayed oldest first
  under D56's rule, holding the head the fixed writer would have had. A version
  within tolerance of that head under the same label is deleted, even when a
  vintage referenced it or it was the old head. Every kept version keeps its
  id, acquisition, knowledge_time and provenance. It is re-linked by
  `prior_version_id` to the previous kept version, and gets the
  `revision_kind` the fixed writer would have assigned. A relabel within
  tolerance also gets the head's value, as `saveSourceAcquisition` writes it.
- **Vintage members.** Each member is mapped to the last kept version at or
  before it in its coordinate's (knowledge_time, id) order: the fixed writer's
  head at the moment that member was the head. This keeps one member per
  coordinate, so every vintage keeps its member count. It deliberately does not
  re-run a cutoff selection, which this decision already rejects: an insert in
  flight at freeze time can commit later with an earlier knowledge_time. The
  mapped ids are stored as runs, exactly as a new freeze stores them.
- **Digests.** The recompute is TypeScript, not SQL. A canonical-JSON SHA-256
  in plpgsql would have to reproduce JavaScript's number formatting byte for
  byte. The migration runner runs `rebuildVintageManifests`
  (in `src/db/migrate.ts`, which reads members through the store's registered
  `resolveVintageMembers`) inside the same transaction, straight after
  0080's SQL (`IN_TRANSACTION_AFTER_MIGRATION` in `src/db/migrate.ts`). It uses
  the same `buildVintageManifest` every freeze and every replay uses. It runs
  once, only in the run that applies 0080, with no manual step. A failure rolls
  the whole migration back.
- **raw_indicator_history and its overwrite evidence.** Each row's recorded
  rewrites are replayed under `saveRawIndicatorHistory`'s rule. Evidence of a
  rewrite the fixed writer would not have made is deleted. Each kept event
  records the rewrite the fixed writer made, from the state it held. Each row
  ends with the value and label the fixed writer would have left, so ledger
  parity stays matched.
- **Scratch state** lives in `TEMP ... ON COMMIT DROP` tables. They exist for
  the migration's transaction only and leave nothing in the schema.

**Left exactly as they are:** coordinates whose stored chain does not follow
its own (knowledge_time, id) order. No writer order can be recovered for them,
so no replay of them is safe. The fixed writer takes an advisory lock per
source key, so it does not produce them. This is the option closest to "as if
the bug never happened" that still never guesses.

**Not recomputed (out of scope):** analysis outputs, reports and
recommendations past runs derived from their vintages. A past run computed
from members that are now replaced by versions within tolerance of them, or by
the same value under an earlier knowledge_time.

**Extended in place, not a new migration.** When #1050 extended 0080, no
persistent database had recorded it. Production's `schema_migrations` ended at
0062 (read from the read-only replica on 2026-09-25). The stage hosts ran
branches without 0080, and only ephemeral test databases had applied it.
Extending it keeps one migration, and production does the compaction once
rather than twice.

**Evidence.** `backend/tests/analytics-ledger-vintage-repair.test.ts` builds
one acquisition sequence twice: once with the fixed writers, and once with the
pre-#1035 writers followed by 0080. It asserts the two ledgers, vintages,
raw-history rows and overwrite evidence are equal row for row, that every
repaired digest replays, and that the schema matches the fixed writers'
database.

### Amendment (2026-09-29) — a label change alone is not a change; irregular chains are re-linked; the repair is a one-time script

**What the stage-2 rehearsal found.** On the full v0.5.1 dump (2026-09-28),
0080's repair ran as one statement past the api's 5-minute
`statement_timeout` and was cancelled. The loop was not the slow part: a
set-based rewrite of it took longer (5 min 17 s against 4 min 27 s). The
volume was. And the repair would still have left about 4.5M of the 19.4M
versions, far more than the ~172k points the ledger describes:

- **~1.39M were relabels.** The live fetch stamps `live` and the producer's gap
  catch-up (`CATCH_UP_PROVENANCE`) stamps `seed` on the SAME points. Each turn
  was recorded as an `unchanged` version, about 13 per point, with the value
  never moving (`SPX_TREND`: 185,936 label flips, 20 value changes).
- **~3.1M sat in 25,295 "irregular" coordinates** whose stored links did not
  follow their own (knowledge_time, id) order, which the repair left exactly
  as they were.

**Decisions (owner, 2026-09-29).**

- **Labels are ignored.** A value within tolerance writes nothing, in
  `saveSourceAcquisition` and in `saveRawIndicatorHistory`, whatever its label.
  A version keeps the label it was written with; a row's `source` is the label
  of the write that last changed its value. Both writers still move together,
  so raw-history parity still matches.
- **Irregular coordinates are re-linked** in (knowledge_time, id) order, the
  order the writer's own head lookup uses, and replayed like every other
  coordinate. The ledger is append-only, so nothing else would ever repair
  them. This supersedes "Left exactly as they are" above.
- **The repair is a one-time script, not a migration.** Only production and
  twins restored from it hold the old writers' rows. As a script it runs once,
  on purpose, with the writers stopped (runbook `v0-5-2-rollout.md` R4.3h and
  R6.4c), one series per statement with its progress printed, and leaves a
  receipt. 0080 keeps only the schema changes. It rebuilds its three tables by
  `TRUNCATE` and re-insert of the kept rows with their original ids, so the
  space returns at commit and no `VACUUM FULL` is needed.

- **Ratio series get a tolerance of 5e-6.** A ratio of two Yahoo series
  carries both series' jitter. On the repaired twin, 102,721 of the ratio
  series' ~121k kept "revisions" were a relative 1e-6 to 2e-6 off their prior,
  and only 184 fell between 2e-6 and 1e-5. 5e-6 is above the measured noise and
  four times below the smallest real revision (2e-5).
- **Raw-history parity compares values within tolerance and does not compare
  `source`.** The compatibility table and the ledger are fed at different
  moments and each holds its value until a change exceeds tolerance, so they
  can settle on two values the writers call the same observation. The parity
  check calls the same `withinTolerance()`. `source` was compared since issue
  #979 AC3; with a label change no longer recorded, the two tables can hold
  different labels for one value, and no writer would ever reconcile them.

**Evidence.** The same two tests, now running 0080 and then the script:
`backend/tests/analytics-ledger-vintage-repair.test.ts` (row-for-row equal to
the fixed writers, relabels included) and
`backend/tests/analytics-ledger-repair.test.ts` (an irregular coordinate
becomes one chain; guards armed; tables smaller on disk).

### Amendment (issue 1375, 2026-10-15) — the parity check runs in Postgres, once a day, one domain per request

**Status:** proposed

**Why.** The parity sweep loaded both sides of all four domains into the api.
Stage QA on 2026-10-15, with that day's production dump, saw one sweep take
the api from 71 MiB to 5.9 GiB in 30 s on a 7.75 GiB host and hold 2.5 GiB
after; an in-flight sweep killed the stage api at 20:27:06Z. Production failed
17 sweeps from 2026-10-09 with "socket connection closed unexpectedly". The
owner set three requirements: smarter set-based queries with supporting
indexes; no parity computation in the api process, which only runs SQL and
relays small results; and once a day, never overlapping data acquisition.

**What changes.** The comparison rules above, and the observation table, do
not.

- Each domain is one set-based statement (`analytics/cutover/parity.ts`). It
  returns both row counts, a sha256 over each side's ordered canonical rows,
  the mismatch count and at most 20 mismatching keys. Raw history still
  matches within `withinTolerance()`'s per-source tolerance, written in SQL
  `double precision`, else after rounding at 1e-9.
- What the comparison needs from an immutable payload is stored when the row
  is written (migration 0123): `analytics_output_snapshots.natural_keys` (a
  regime element's date; a research element's date, key and payload hash) and
  `swarm_brief_revisions.body_hash`, with a GIN index and a covering index. A
  research payload or brief body matches when the two `jsonb_hash_extended`
  values match. A 64-bit collision is the one way a real difference could read
  as a match.
- `POST /api/analytics/parity-sweep` takes `{ "domain": ... }` and keeps the
  api's 10 s limit; the 240 s exemption is gone. The worker posts the four
  domains in turn and logs one line per domain.
- The sweep runs at 04:47 UTC daily. The gate's default staleness budget is
  26 h, so a daily sweep keeps it fresh; the 12-observation minimum now takes
  12 days.

**Evidence.** On the 2026-10-15 production dump, restored into a throwaway
local Postgres 18: raw history 0.32 s, regime 0.06 s, research 0.19 s, briefs
0.22 s, all matched, with the old in-process comparison reaching the same
verdicts and counts (its regime check alone grew the process by 2.1 GiB).
`backend/tests/analytics-parity-sql-equivalence.test.ts` holds the SQL to that
comparison on every planted mismatch kind;
`backend/tests/analytics-parity-sweep-memory.test.ts` bounds time and memory
on a production-sized fixture;
`scripts/tests/unit/parity-sweep-schedule.test.ts` proves the schedule clears
every producer run, projects job and buyback refresh by 15 minutes.

### Amendment (issue 1514, 2026-10-29) — the research series and the 2016 collection floor

**Status:** proposed

**What changes.** The inventory step now also collects
`packages/analyst-sdk/inventory/research-series.json`, the series the analyst
SDK's clients read. Thirteen keys are new. Each is one Yahoo symbol, so each
gets Yahoo's float32 tolerance, like every other single-symbol Yahoo key:

| source_key | provider | tolerance |
|---|---|---|
| `yahoo:GC=F` | yahoo | relative 1e-6 |
| `yahoo:CL=F` | yahoo | relative 1e-6 |
| `yahoo:HG=F` | yahoo | relative 1e-6 |
| `yahoo:SI=F` | yahoo | relative 1e-6 |
| `yahoo:TLT` | yahoo | relative 1e-6 |
| `yahoo:VNQ` | yahoo | relative 1e-6 |
| `yahoo:DBC` | yahoo | relative 1e-6 |
| `yahoo:MSTR` | yahoo | relative 1e-6 |
| `yahoo:SOL-USD` | yahoo | relative 1e-6 |
| `yahoo:BNB-USD` | yahoo | relative 1e-6 |
| `yahoo:AAVE-USD` | yahoo | relative 1e-6 |
| `yahoo:HYPE32196-USD` | yahoo | relative 1e-6 |
| `yahoo:VIRTUAL-USD` | yahoo | relative 1e-6 |

The research inventory also lists BTC-USD, QQQ and GLD under the keys they are
already recorded in (`research:BTC-USD`, `research:QQQ`, `yahoo:GLD`). The step
fetches each storage key once per run, so GLD is not fetched twice.

Every background source fetch now starts at 2016-01-01 (`COLLECTION_START`,
analytics requirements section 4) unless it already started earlier. The
existing keys keep their tolerance. A longer fetch adds versions only for the
new early dates: an existing date within tolerance writes no row.

**Why.** The SDK's research clients read these closes. Without them they were
fetched by hand and committed as frozen files, with no acquisition evidence, no
revision history and no backup.

### Amendment (issue 1514, 2026-10-29) — the Yahoo ratio legs are recorded

**Status:** proposed

**What changes.** Each run records both legs of every Yahoo ratio as source
data, from the fetch the stored ratio is calculated from (analytics
requirements 4.3, D74 point 3). A leg another collector already records keeps
that key: `yahoo:SPY` is `research:SPY`, `yahoo:BTC-USD` is `research:BTC-USD`,
`yahoo:ETH-USD` is `backtest:ETH-USD`, and `yahoo:HG=F` and `yahoo:GC=F` are
the research-series keys above. The nine others are new keys under their own
source id, each a single Yahoo symbol:

| source_key | provider | tolerance |
|---|---|---|
| `yahoo:IWM` | yahoo | relative 1e-6 |
| `yahoo:SPHB` | yahoo | relative 1e-6 |
| `yahoo:SPLV` | yahoo | relative 1e-6 |
| `yahoo:MTUM` | yahoo | relative 1e-6 |
| `yahoo:IWF` | yahoo | relative 1e-6 |
| `yahoo:IWD` | yahoo | relative 1e-6 |
| `yahoo:XLU` | yahoo | relative 1e-6 |
| `yahoo:XLP` | yahoo | relative 1e-6 |
| `yahoo:XLY` | yahoo | relative 1e-6 |

Production still reads the stored ratio, so no published output changes.

### Amendment (issue 1644, 2026-11-19) — both closes of every ratio symbol are legs

**Status:** proposed

**What changes.** The registry fetch records both Yahoo closes of every ratio
symbol as source data, each under its own key, a single Yahoo symbol:

| source_key | provider | tolerance |
|---|---|---|
| `yahoo:HG=F.close` | yahoo | relative 1e-6 |
| `yahoo:HG=F.adjclose` | yahoo | relative 1e-6 |
| `yahoo:GC=F.close` | yahoo | relative 1e-6 |
| `yahoo:GC=F.adjclose` | yahoo | relative 1e-6 |
| `yahoo:IWM.close` | yahoo | relative 1e-6 |
| `yahoo:IWM.adjclose` | yahoo | relative 1e-6 |
| `yahoo:SPY.close` | yahoo | relative 1e-6 |
| `yahoo:SPY.adjclose` | yahoo | relative 1e-6 |
| `yahoo:BTC-USD.close` | yahoo | relative 1e-6 |
| `yahoo:BTC-USD.adjclose` | yahoo | relative 1e-6 |
| `yahoo:ETH-USD.close` | yahoo | relative 1e-6 |
| `yahoo:ETH-USD.adjclose` | yahoo | relative 1e-6 |
| `yahoo:SPHB.close` | yahoo | relative 1e-6 |
| `yahoo:SPHB.adjclose` | yahoo | relative 1e-6 |
| `yahoo:SPLV.close` | yahoo | relative 1e-6 |
| `yahoo:SPLV.adjclose` | yahoo | relative 1e-6 |
| `yahoo:MTUM.close` | yahoo | relative 1e-6 |
| `yahoo:MTUM.adjclose` | yahoo | relative 1e-6 |
| `yahoo:IWF.close` | yahoo | relative 1e-6 |
| `yahoo:IWF.adjclose` | yahoo | relative 1e-6 |
| `yahoo:IWD.close` | yahoo | relative 1e-6 |
| `yahoo:IWD.adjclose` | yahoo | relative 1e-6 |
| `yahoo:XLU.close` | yahoo | relative 1e-6 |
| `yahoo:XLU.adjclose` | yahoo | relative 1e-6 |
| `yahoo:XLP.close` | yahoo | relative 1e-6 |
| `yahoo:XLP.adjclose` | yahoo | relative 1e-6 |
| `yahoo:XLY.close` | yahoo | relative 1e-6 |
| `yahoo:XLY.adjclose` | yahoo | relative 1e-6 |

The ratio fetch stops writing the nine issue 1514 keys `yahoo:IWM` ..
`yahoo:XLY`. They keep their entries (`STORED_ONLY_KEYS`), because their stored
rows are still compared. The eight `raw_indicator_history:<RATIO>` keys keep
their `yahoo-ratio` tolerance: every ratio is declared `ratioInput: "stored"`,
so ingestion keeps writing them.

### Amendment (issue 1514, 2026-10-29) — DefiLlama restatements stay exact

**Status:** proposed

**Why it was measured.** Backup `2026-10-28T180400Z` of csv-backups holds
81,650 `revision` rows for `raw_indicator_history:DEFI_TVL`, with a median
relative change of about 2.5e-6, and 3,987 for `raw_indicator_history:STABLES`.
Both keys are exact. The question was whether DefiLlama's restatements are a
noise band that a tolerance should absorb, as Yahoo's float32 jitter is.

**The rule (pinned in issue 1514, the one used for the Yahoo ratios).** Each
revision's change is `|next − prior| / max(|next|, |prior|)` against the
version before it for the same `(source_key, market_date)`. The changes go in
half-decade log bins from 1e-9 to 1e-1. The noise band is the run of bins
starting at the lowest bin. The tolerance is the upper edge of the first bin
above the band that is empty or holds under 0.1 percent of that key's
revisions, rounded down to one significant digit. The two keys share the
larger value. The value must be at most 1e-4, else the rule fails.

**The counts.** `backend/scripts/analytics/measure-tolerance.ts` read the
`source_value_versions` data files of that backup and of every backup before
it (the backups are incremental), streamed over SSH from stage-2. Only the
counts are committed, in `backend/tests/fixtures/defillama-revision-distribution.json`.

| relative change | DEFI_TVL | STABLES |
|---|---|---|
| under 3.16e-9 | 7,273 | 29 |
| 3.16e-9 to 1e-8 | 531 | 27 |
| 1e-8 to 3.16e-8 | 1,253 | 45 |
| 3.16e-8 to 1e-7 | 2,313 | 14 |
| 1e-7 to 3.16e-7 | 12,151 | 27 |
| 3.16e-7 to 1e-6 | 10,648 | 42 |
| 1e-6 to 3.16e-6 | 10,227 | 395 |
| 3.16e-6 to 1e-5 | 10,129 | 577 |
| 1e-5 to 3.16e-5 | 4,444 | 196 |
| 3.16e-5 to 1e-4 | 4,751 | 406 |
| 1e-4 to 3.16e-4 | 10,533 | 241 |
| 3.16e-4 to 1e-3 | 5,486 | 237 |
| 1e-3 to 3.16e-3 | 1,510 | 940 |
| 3.16e-3 to 1e-2 | 181 | 715 |
| 1e-2 to 3.16e-2 | 220 | 96 |
| 3.16e-2 to 1e-1 | 0 | 0 |
| 1e-1 and up | 0 | 0 |

**Outcome.** There is no noise band below 1e-4. Every bin from under 1e-9 to
3.16e-2 holds more than 0.1 percent of each key's revisions, so the first gap's
edge is 1e-1 and the rule fails. Most revisions touch dates more than 30 days
old, and those spread just as widely, with a second peak near 1e-4 for
DEFI_TVL. These are DefiLlama's restatements of history at every size, not a
thin float layer. So both keys stay exact under this decision's rule that a
tolerance is widened only on measured evidence. The owner may pick another
rule later. `backend/tests/analytics-source-tolerance.test.ts` runs the rule on
the committed counts and holds `SOURCE_TOLERANCES` to what it allows.

---

## D57 — `packages/analyst-sdk` is a second shared seam beside `contract/` (refines D10, D23, D43; issue #1095)

**Decision.** The pure regime compute moves out of `backend/src/analytics/` into
`packages/analyst-sdk/`, and the backend imports it from there. The package
holds `analyze/{backtest,compute,correlations,indicators,regime-eq-comparison,
regime-versions,research,research-signals,weighting-comparison,tool}.ts`,
`transform/*`, `types.ts` and `access/provider.ts`, plus a loader for a
raw-indicator-history CSV (`date,indicator,value,source`) or the equivalent
JSON, and a `bun run regime` entry. `contract/` stays the shared seam for route
paths and DTO types. `packages/analyst-sdk` is the second, and it is a different
kind of seam: shared **compute**, not shared types.

- **One source of truth, shims at the old paths.** Each moved file is replaced
  in `backend/src/analytics/` by a one-line `export * from` into the package.
  Every existing importer, and the three fidelity tests, keep their import
  lines. `backend/src/api` imports nothing from `packages/` directly, only
  through those analytics shims.
- **The package is pure and installs alone.** No `node:fs`, `postgres`,
  `bun:sqlite`, no `/db/`, `/chain/`, `/store/` or `/cutover/` path, no
  `process.env`, no import from `backend/`, and no `file:` dependency. Reading a
  file is the entry script's job (`bin/regime.ts`), outside `src/`. Its tests run
  with `globalThis.fetch` replaced by a thrower. Enforced by
  `scripts/tests/unit/analyst-sdk-purity.test.ts`, which also runs the scanner
  against planted violations.
- **`analyze/regime.ts` stays in the backend.** Its own header calls it dead in
  production, and the claim holds: the only references under `backend/src` are
  comments, and its importers are the tests `analytics.test.ts`, `store.test.ts`,
  `report.test.ts` and `regime-thresholds.test.ts`. It imports
  `@robotmoney/contract` through a `file:` dependency, which would break a
  standalone checkout. Moving it would also put a second, different classifier in
  the package an analyst reads to audit the real one (`compute.ts`'s `bucketFn`).
- **The image copies the package.** `backend/Dockerfile` copies
  `packages/analyst-sdk` to `/packages/analyst-sdk`, where the shims'
  `../../../../packages/...` path resolves, the same way `contract/` sits at
  `/contract`.
- **CI follows the code.** `backend.yml`'s path filter adds `packages/**`, so a
  change that touches only the package still runs the backend job. The new
  `analyst-sdk.yml` runs the package's own tests and a standalone-install check.

**Why.** An analyst or agent auditing the regime calculation had to check out and
install the whole backend, whose CI filters, Dockerfile and tsconfig all assume
the compute lives inside it. A package that installs alone and reads a CSV makes
the calculation auditable without a database or any credential, and the shims keep
the backend from growing a second copy that could drift.

**Rejected.** Bun workspaces: nothing here uses them, and the root `postinstall`
installs `backend/` on its own. Publishing the package to npm: out of scope,
analysts clone it (shallow, see its README). Copying the files instead of moving
them: two copies of the classifier is the drift D56's fidelity tests exist to
prevent.

**Amendment note ([D78](#d78), 2026-10-28).** The shared compute still has
one source of truth, so backend and SDK give byte-identical payloads. D78 changed
its arithmetic: a payload published before D78 replays up to rounding, not byte for
byte. The fidelity and parity tests against reports from before D78 compare value by
value (`packages/analyst-sdk/tests/support/numeric-diff.ts`), with every label, null,
integer and field still exact.

---

## D58 — Raw analytics data is readable without a token, under `/api/public/analytics/` (refines D52; issue #1095)

> **Superseded in part by [D73](#d73) on 2026-10-21.** The bullets "Bounded reads", "Rate limit", "Client ip" and "Regime outputs are not duplicated" no longer hold. The API now serves the record as it was, under the D73 load limits. The rest of this decision stands.

**Decision.** Four read-only routes serve the raw analytics inputs to anyone, with
no credential: `raw-history` (`raw_indicator_history`), `asset-prices`
(`asset_prices`; the `prices` table from migration 0002 is dead and is not served),
`vintages` (`analytics_data_vintages` joined to `analytics_ledger_runs` and
`analytics_ledger_methodology_versions`, with `analytics_vintage_members` id ranges
expanded) and `overwrite-events` (`analytics_overwrite_events`). Until now these
were readable only with a store token carrying `analytics_ingestion` (the
analytics-provider role, D52), or by an admin. That stays true of `/api/analytics/`
and `/api/admin/`. This decision adds a second, public read path beside them and
changes nothing about who may write.

- **Its own prefix.** `/api/public/analytics/`, not under `/api/analytics/`: the
  auth gate for that one is a `startsWith` match in `api/index.ts`, and its CORS
  prefix in `api/cors.ts` is credentialed. A public route under it would inherit
  both. GET only; every other method is `405`. A bearer token, if sent, is ignored:
  the body is the same with or without it. No write route will ever exist under this
  prefix.
- **A contract of its own.** `ROUTES.publicAnalytics` in `contract/`, and one JSON
  schema per route in `contract/src/schemas/`, each requiring `schemaVersion` (1).
  A breaking change to a body bumps it.
- **Bounded reads.** Every list route takes `limit` (default 100, cap 1000, a larger
  value clamped) and an opaque keyset `cursor`. Responses carry
  `Cache-Control: public, max-age=300` and a weak `ETag` (a matching `If-None-Match`
  is `304`), and a body over 256 KB is gzip-encoded for a client that accepts it.
  `overwrite-events` rows carry whole stored rows, so that page is also bounded in SQL
  by the stored size of the rows it returns (about 1 MiB, at least one row), with a
  `nextCursor` when it stops short.
  Vintage members are served one vintage at a time (`include=members` with `run_key`
  and `tool_id`), because a production vintage has ~170k member ids.
- **Rate limit.** One sliding window per client ip, shared by the four routes: 100
  requests a minute, then `429` with `Retry-After`. It lives in the api process's
  memory, so it is **per process**. One api replica runs today. A second replica
  would double every client's allowance, and the limiter would move behind a shared
  store before that happens. Its key map holds at most 10,000 client keys and evicts the
  oldest-seen first, so a flood of distinct ips cannot grow it without bound.
- **Client ip.** `resolveClientIp` reads `CF-Connecting-IP` when `TRUST_PROXY=1`
  and honors `X-Forwarded-For` (last hop) only from a loopback peer. Before this,
  any peer's `X-Forwarded-For` was trusted whenever `TRUST_PROXY=1`, so a sender
  that reached the api could pick the identity the limiter saw. Cloudflare (D13)
  sets `CF-Connecting-IP` on every proxied request and nginx passes it through.
  A stack with no Cloudflare in front now resolves every client to its proxy's
  address, so on such a stack (a local smoke) the limiter and the comments and
  submissions `ip_hash` see one client. That is the safe direction to be wrong in
  for the no-Cloudflare case only. The api port is unreachable except through the
  Cloudflare to nginx path, so `CF-Connecting-IP` is always the value Cloudflare
  wrote and a client cannot choose its own rate-limit bucket or `ip_hash`.
- **Regime outputs are not duplicated.** They and the correlations stay on
  `GET /api/dashboards/regime-snapshots?include=backtest`. That response now states
  `source`, `regime_snapshots` or `ledger`, which says which read path
  (`report/projections.ts`, `fetchRegimeSnapshots`) produced it.
- **One grant.** `analytics_overwrite_events` was readable only by `rm_readonly`:
  migration 0056 revoked ALL from `rm_app`, which took the read with the write.
  Migration 0112 grants `rm_app` SELECT on it and nothing else, and
  `schema/grants.sql` re-asserts it on every migrate run. No runtime role gains any
  write, and `rm_worker` still has no access. The EXPLAIN check
  (`backend/tests/analytics-public-explain.test.ts`) found every query served by an
  existing index, so no index migration is needed.

**Yahoo-sourced data is served.** The repo operator, Lucas Geiger, signed off on
serving Yahoo-sourced data publicly (decision by the repo operator Lucas Geiger,
2026-10-02). Yahoo-sourced rows are served from `raw-history`, `asset-prices`, the
vintage members and `overwrite-events` like every other row. No filter, switch or
denylist withholds any provider.

**Provider terms.** The implementer did not review any provider's terms of use for
redistribution. The operator accepts responsibility for serving this data.

**Why.** An analyst or agent auditing the regime calculation needs the raw inputs,
the prices, the frozen vintage a run used and every revision of a stored row, and
had to be handed a credential meant for the producer to read them. Reading is
public information about a public product. Writing is not, and stays gated.

**Rejected.** Opening `/api/analytics/` reads to anonymous callers: that prefix
mixes reads and writes behind one gate, and its CORS is credentialed. Duplicating regime outputs under the public prefix: two copies of
the classifier's output can disagree, and the dashboards endpoint already serves
them. A shared rate-limit store now: one replica runs, and a store is a new moving
part with its own failure mode.

**Enforced by** `backend/tests/api/public-analytics.test.ts` (every route 200
without a token and valid against its schema, 405 for each non-GET, `limit=1001`
clamped with a cursor that yields the seeded set once, the
overwrite event produced by the 0056 trigger, vintage fields and expanded members,
gzip and `304`, the 101st request a `429`, `*` CORS, and the same over a real api
process), `backend/tests/api/client-ip.test.ts`,
`backend/tests/analytics-public-explain.test.ts`, and
`scripts/tests/unit/analyst-sdk-readme-links.test.ts` (every route the SDK README
lists exists in `contract/`, and every contract route is listed).

---

<a id="d59"></a>
## D59 — One orchestration seam: `prepareRegimeInputs` is the only place the axis, alignment, transforms and forward-fill ages are built (refines D57; issue #1095)

**Decision.** `packages/analyst-sdk/src/prepare.ts` exports `prepareRegimeInputs`.
It is the only place the date axis (start..as-of), per-indicator alignment,
transforms and forward-fill ages are built. `backend/src/analytics/index.ts`
(production) and `runRegime` in the SDK both call it, so the two cannot drift.
The backend reaches it through the shim `backend/src/analytics/prepare.ts`.

**Why.** The audit of run 390 found the shipped `runRegime` (a7dbae26) ended its axis
at the newest input date instead of the as-of day and passed no forward-fill ages,
each a second copy of logic production owned. Only the axis end changed current
figures (through the `MNA` row dated 2026-10-31, which moves the forced weight
refresh); the missing ages had no effect on current data. The research comparisons
(`regime-eq-comparison`, `weighting-comparison`) and the goldens regenerator now go
through the seam too.

**Rejected.** Keeping a second copy of the axis and alignment in `runRegime`
behind a parity test: the audit found that copy had already drifted (axis end,
missing ages) while the parity tests it had were green. A seam the backend only
calls through its shim, with the SDK's copy deleted: that is what was done.

**Enforced by** `backend/tests/regime-sdk-equivalence.test.ts`, which runs both
paths on one input and compares every day exactly, including a stale series,
indicator rows dated after the as-of day and extras rows dated after it. The seam
covers axis, alignment, transforms and ages; backtest extras are cut at the as-of day
by `cutAtAsof` from the same module in both callers (issue #1162 Part 0, landed in
PR #1109). `scripts/tests/unit/regime-seam-guard.test.ts` fails on any other call to
the axis or alignment primitives for regime inputs. Seam internals are pinned by
`packages/analyst-sdk/tests/prepare.test.ts`. The run semantics are in
[`docs/technical/regime-engine.md` §8.1](technical/regime-engine.md#81-run-semantics-as-of-forward-fill-replay).

**Amended by [D83](#d83) (issue 1182).** The seam decides what one run computes, and a run computes the whole history from 2018. That recomputation is not what readers are served for a past day: each day shows the figure published that day, frozen once the day is over.

<a id="d60"></a>

## D60 — The live-stack e2e gate is one workflow per domain, `e2e-*.yml`, sharing setup through composite actions (refines D26, D45)

> Earlier decisions and the code review notes name `e2e.yml`. That is the
> workflow this decision replaces, so read those as the four workflows below.

**Decision.** There is no `e2e.yml`. Three workflows replace it, and each is its own
check with its own live stack:

| Workflow | Domain | What it runs (`scripts/smoke-ci-checks.ts --check …`) |
|---|---|---|
| `e2e-swarm.yml` | the swarm publishes | `swarm-session`, `starter-agent`, `live-smoke`, `verify-live` |
| `e2e-web.yml` | the web client on a live api | `frontend` (core surfaces), `browser` (the Playwright specs that need a live api) |
| `e2e-onboarding.yml` | admission by a live model | `onboarding` (the §11 R8 real-inference sweep), opt-in |

**Amended 2026-12-02 (docs/plans/ci-reduction-engineering.md, parts 2 and 3).** A
fourth domain, `e2e-lifecycle.yml`, ran `scripts/smoke-e2e.ts --attached --keep`
(the scheduler, the participants, one turnover). It is removed:
`scripts/tests/integration/smoke-e2e.test.ts` runs the same script on its own boot
and checks that each named check was reached, and every path the lifecycle filter
listed selects `integration`. `e2e-web`'s `browser` check runs only the specs that
need a live api (`liveSpecs()` in `scripts/web-client/static-specs.ts`); every other
spec runs only in `web-client.yml`. `P.ci` still finds an `e2e-*` run (`e2e-swarm`,
`e2e-web`).

The setup and the teardown are shared, not copied: `.github/actions/e2e-setup`
(toolchain, host deps, the unattended `bun smoke --local blank --migrate --seed`
boot, and the resolved project name as an output) and `.github/actions/e2e-teardown`
(`smoke:down`, the billing diagnostic, the scoped `compose down` plus `smoke-clean`,
the CI reaper), always called under `if: always()`. Each domain runs one check per
step, so the red step names the failing check.

**Why.** One job booted one stack and ran every check in one step, 15 of its 17
minutes. A red `e2e` said nothing about which domain broke, and a reader had to open
the log and find a `[ci-checks]` line. The boot is about a minute, so a stack per
domain is cheap: the domains run in parallel and the wall time falls from the sum of
the domains to the longest one (the Playwright specs, about 10 minutes, against 5 for
the swarm session driver and 1 for the lifecycle).

**What stays the same.** Every trigger: push to `main`, `releases-*` and `fusion/**`,
the nightly mirror (D26, one staggered cron each, `e2e-onboarding.yml` keeping the
`37 4 * * *` slot of the real-inference measurement), and draft deferral. The
onboarding eval keeps its opt-in (the `real-eval` label, a dispatch, the nightly), its
`ONBOARDING_REAL_EVAL` expression and its job-summary notice. That job still runs on
an ordinary PR and push so the notice is written ("DELIBERATELY NOT RUN"), and it
boots a stack only when the eval was requested. No test was dropped: the checks moved
between files and each runs exactly once.

**Constraints the split forced.**
- A composite action cannot read `secrets`, so each workflow passes
  `OPENCODE_API_KEY` in as an input. It cannot set a step `timeout-minutes`, so each
  job carries its own ceiling, and the CI reap threshold (6 hours) stays longer than
  every one (`scripts/tests/unit/smoke-reap.test.ts`). Its `failure()` sees only its
  own steps, so the billing diagnostic runs under `always()` and writes nothing unless
  the typed marker is there.
- Each workflow is its own `GITHUB_WORKFLOW`, so `scripts/stack/naming.ts` derives a
  different project name for each domain and two domains on one host cannot collide.
- `live-smoke` and `verify-live` assert what the session driver publishes, so they run
  in `e2e-swarm.yml` after it. The Playwright specs stay in `e2e-web.yml` whole.

**Rejected.**
- Keep one job and split only the steps: the check name is still `e2e`, and the
  domains still run in series.
- One reusable workflow called by four thin files: the checks then read
  `e2e-swarm / run`, and the step list lives in a place the domain's own file does not
  show.
- Share one booted stack across jobs: a Docker stack does not survive a job boundary.

**Enforced by** `scripts/tests/unit/e2e-split-structure.test.ts` (no `e2e.yml`; the
four domains; name, job id and file agree; shared setup and teardown; no copy of the
boot), `scripts/tests/unit/smoke-ci-check-select.test.ts` (each `--check` is run by
exactly one workflow, so a check cannot run twice or never), and the retargeted
`nightly-mirrors-merge-set`, `stack-naming`, `smoke-reap`, `admission-record`,
`evals-guard` and `e2e-onboarding-eval-pr-cost` tests.

---

<a id="d61"></a>
## D61 — Release runbooks are executed end to end by an agent from the control machine; the privileged credentials live in the host's `~/.env` (supersedes parts of D47 §3, D55 (5) and policy §4.7; owner, 2026-10-08)

**Status.** Accepted 2026-10-08. Implementation tracked on the v0.6.0 QA branch.

**Decision.** Four rules bind every release runbook, from v0.6.0 on:

1. **No human in the loop.** Every step of a runbook is executed by an agent. The
   operator's authority is one recorded go for the release, given before the run,
   never a keystroke during it.
2. **The production runbook is rehearsed unmodified on stage.** Stage runs the same
   script, at the same commit, with the same steps. Only the target file differs
   (host, checkout, instance, `RM_ENV`, home directory). A stage leg that takes a
   different code path from production is not a rehearsal of production.
3. **Every database operation is scripted.** No step runs a hand-written `psql`
   line. A query a runbook needs is a committed script with a receipt.
4. **Everything runs from the control machine over SSH.** The control machine (the
   developer machine with SSH access to the hosts) runs `bun run release:run`.
   No step requires a person to log in to a host and type at a terminal.

**The credentials.** The `rm_owner` password and the `doadmin` password are lines in
the host's `~/.env`, beside the runtime role passwords. Every command that prompted
for them reads them from there. They stay out of everything else:

- `bun smoke` forwards only `rm_app`, `rm_worker` and `rm_readonly` to containers.
  No container, compose file, image or log receives `rm_owner` or `doadmin`.
- They never appear in a receipt, a journal, a process argument or command output.
- `doadmin` is used by one command only, `prod-init enable-owner-login`.

**The confirmation.** The literal `y` becomes `--confirm-target <host:port/database>`.
A command that writes refuses unless the flag names exactly the target it resolved
from `~/.env`. The protection the `y` gave (a person reads the target before a write)
is kept as a check the agent must satisfy, not removed.

**What this supersedes.** Spec §3's "typed at the terminal for the one run that needs
it and never stored", the `~/.env` rule that it must not contain `rm_owner` or
`doadmin`, and preflight check 4's refusal of those two keys. D55 (5)'s "typed
`rm_owner` and `y`" for the first production migrate becomes "`rm_owner` from
`~/.env` and `--confirm-target`". Policy §4.7's paragraph on entering the privileged
credential, and standing check SC.2's operator authorization one step at a time.

**What stays.** The target lock, the gates, the journals, the receipts, the
supported-baseline match, `RM_ENV` and the identity matrix, and the refusal of a
transaction-mode pooler. A runtime role still holds no DDL. Recovery after the
migrate is still the operator's recorded decision (policy §4.8).

**The trade-off, stated once.** A host that stores the owner password can rewrite the
schema without a person present. The owner accepted that on 2026-10-08 in exchange
for a cutover that is rehearsed exactly and run without hand steps. The mitigations are
the confirm-target check, the target lock and the rule that no container receives the
credential.

**Why.** The v0.6.0 runbook mixed agent steps with operator keystrokes on the
production host. Its stage leg (a `--local dump` twin) took a different path from the
production leg, so the production steps were never actually rehearsed. On 2026-10-07
the cutover could not proceed without a person logging in to type two passwords.

**Amendment (owner, 2026-10-08).** The release runbooks use `rm_owner` only. No
release step reads, requires or uses `doadmin`.

- `doadmin` is stored in no file. The admin types it into one tool, the idempotent
  password script `bun run role-passwords --target <stage|prod>` on the control
  machine. It asks at a hidden prompt and sends the password over ssh stdin to
  `bun scripts/prod-init.ts role-passwords --doadmin-stdin` on the host. It lives
  only in that process's memory. That is the one human input of the release
  process. It belongs to provisioning, run before a release, not to the runbook.
- The script sets the four role passwords as `doadmin` and makes `rm_owner` `LOGIN`.
  A working `~/.env` line is kept. An absent one is generated on the host, sent to
  the server only as its SCRAM-SHA-256 verifier, and written to `~/.env`. A line
  that fails refuses unless `--rotate` names it. A second run changes nothing.
- Release step R1.2 requires a non-empty `rm_owner` line and proves an `rm_owner`
  login with `SELECT 1`, read-only, before R6.1 stops the legacy stack. A failure
  refuses with "rm_owner cannot log in", naming the `role-passwords` script for
  that target. Step R6.2b (`prod-init enable-owner-login`) leaves the runbook.
- `doadmin` leaves the `~/.env` allowlist. Preflight check 4 refuses a `doadmin`
  line on prod again, naming it as the provisioning credential. R6.2 moves a stray
  `doadmin` line to `~/.env.retired-<run-ts>`.

This replaces "`doadmin` is used by one command only, `prod-init
enable-owner-login`" above, and the `doadmin` half of "the `rm_owner` password and
the `doadmin` password are lines in the host's `~/.env`".

**Why the amendment.** Production's `/root/.env` had neither privileged line. A run
that checked them only at R6.2 would have stopped the live site at R6.1 and then
refused. Keeping `doadmin` out of every file removes the strongest credential from
the host. Proving `rm_owner` at R1.2 means every precondition holds before the first
irreversible step.

---

<a id="d61-amendment-1272"></a>
**Amendment (issue 1272, 2026-10-12): the runner holds no past-upgrade fact.** The
text above names the legacy tmux stack, R6.2a, the supported-baseline match and
"before R6.1 stops the legacy stack". Those were facts of the v0.5.4 to v0.6.0
upgrade, typed into the tool. They are gone:

- The target files (`scripts/release/targets/{prod,stage}.json`) carry no `legacy`
  block: no previous checkout, commit, tmux session, compose project or driver log.
  A `legacy`, `commit`, `tag` or `tmuxSession` key refuses by name. A target names
  where it lives and nothing of what runs there.
- R6.1 stops whatever stack the host's smoke state names for the instance, with
  `bun run smoke:down --instance <instance>` (never `-v`), and refuses with a
  non-zero exit when the state names no stack. No release step drives or kills a
  tmux session. S8.1 (the legacy checkout rename) and R7.7's retired-checkout scan
  left with it: a checkout booted by `bun smoke` holds no credential (`~/.env`
  does), so there is nothing to retire.
- R6.2a, R6.7c and R6.7d, the one-time v0.6.0 cutover actions, left the generic
  list. A release that needs a one-time action declares a delta step
  (`RELEASE_DELTAS`, `stepsFor` in `scripts/release/steps.ts`) in its own delta
  runbook, gated on a precondition receipt that proves it has not run.
- R2.5 runs from the release checkout, like every other target step, and grades the
  running stack the instance's smoke state names.
- R1.2 and R2.3 judge the ledger against `backend/migrations` by filename set
  ([D55 decision 8's amendment](#d55-8-amendment-1272)). R1.2 requires the
  `RM_CREDENTIALS` line before the first irreversible step, since no step writes it.
- `stage-target up --dump <dir>` builds the target from the dump's own ledger and
  the tag and commit production's `/api/version` reports, replaying exactly that
  ledger; `STAGE_TARGET` holds no previous commit, fixed ledger or driver script.
- The step-list hash changed once, deliberately; `docs/runbooks/release-run.md`
  records it, `steps-table.ts --write` keeps it, and a unit test holds the record
  equal to the computed one. Every earlier stage journal is refused by SP.8.

Rules 1 to 4 stand. The trade-off and the 2026-10-08 amendment stand. Why: the
same list must run any patch from the version production actually runs, with no
per-release code edit (owner, 2026-10-09, during the v0.6.1 QA session).

## D62 — A release branch takes changes only from `main`, or from a QA branch when the change is incompatible with `main` or fixes a regression on `main` (refines policy §2 and §4.6; owner, 2026-10-09)

**Status.** Accepted 2026-10-09. Amended 2026-10-14 by [D70](#d70).

**Decision.**

1. **Default route.** A fix lands on `main` by PR. It reaches `releases-A.B.x` by
   cherry-pick or merge from `main`.
2. **Exception.** A PR from the `qa/A.B.x-<YYYY-MM-DD>` branch directly onto
   `releases-A.B.x` is allowed only when the change is incompatible with `main`
   or fixes a regression that exists on `main`. The PR body names which of the
   two conditions applies.
3. **QA sessions are unchanged.** Patches still land on the QA branch first. The
   release branch and `main` stay clean during a session. Only how a QA commit
   reaches the release branch afterwards changes.
4. **Force-push.** A release branch is force-pushed only on an explicit owner
   instruction, after the archive tag `archive/releases-A.B.x-<YYYY-MM-DD>` is
   pushed first. Precedent: `releases-0.6.x` was realigned to the production
   commit `e96d4598` on 2026-10-09 (tag `v0.6.0` is its tip), and
   `releases-0.5.x` on 2026-09-24.

**Why.** A release line stays reviewable and main-first. Every change on it is
either already on `main` or has a named reason it cannot be.

## D63 — A release that reached production gets its version tag unless it was rolled back; failed checks are ticketed against the next patch version (refines policy §3; owner, 2026-10-10)

**Status.** Accepted 2026-10-10. Amended 2026-10-14 by [D70](#d70).

**Decision.**

1. A commit deployed to production gets the final tag `vA.B.C`, unless the
   release was rolled back. A failed postflight or watch does not withhold it.
2. Every failed check becomes an issue against the next patch version
   `vA.B.(C+1)`. Its fixes start at `vA.B.(C+1)-rc.0`.
3. A rollback withholds the tag. The next attempt is `vA.B.C-rc.(N+1)`.
4. When the runner stops at a failed step after R6.1, the operator tags the
   running commit with `bun scripts/release/tag.ts final`.

**Why.** Production must never run a commit that no version names. The owner
applied this rule to v0.5.1 (2026-09-28) and v0.6.0 (2026-10-09). Policy §3 still
said the opposite, that a failed postflight consumes another rc of the same
version. On 2026-10-10 the v0.6.1 production run failed R7.3a on one boot-race
log line (issue 1280). Production was healthy on `v0.6.1-rc.0`, and the runner
could not reach W3.

## D64 — Stage runs a release-branch commit; once it passes, the rc tag is cut there, and production runs only by that rc tag (refines policy §3 and D61; owner, 2026-10-10)

**Status.** Accepted 2026-10-10. Amended 2026-10-14 by [D70](#d70).

**Decision.**

1. Stage runs a commit on `releases-A.B.x`. Never a PR head, a QA branch commit
   or any commit the release branch does not contain.
2. When the stage run passes, `vA.B.C-rc.N` is cut at that exact commit and
   pushed.
3. The production go names that rc tag. Production never runs from a branch name
   or a bare commit.
4. A production run refuses a tag that does not point at the stage-passed commit
   or is not reachable from `releases-A.B.x`.

**Why.** On 2026-10-10 the v0.6.1 runs used the head of PR 1274 (`bca5186e`).
Its squash merges gave `main` and `releases-0.6.x` the same tree under other
hashes. `/health` on production then reported a commit that neither branch
contained, and both v0.6.1 tags pointed outside the release branch. An
empty-diff merge (`83985379`) repaired the branch. Cutting the rc on the release
branch after stage, and deploying only that tag, makes the deployed commit, the
tags and the branch agree by construction.


## D65 — CI caches nothing, and a test that needs a build runs in one job per push (owner, 2026-09-24)

**Status.** Accepted 2026-09-24. Recorded with issue 1040.

**Decision.**

1. No workflow caches anything. No step uses `actions/cache`, no step sets
   buildx `cache-from` or `cache-to`, and no job pulls a pre-built project
   image.
2. Every `oven-sh/setup-bun` step sets `no-cache: true`. Every
   `docker/setup-buildx-action` step sets `cache-binary: false`. No
   `actions/setup-node` step sets a `cache` input.
3. A test that builds an image runs in exactly one push-triggered job. The
   inference-off rails test, `onboarding-eval-infra.test.ts`, runs in
   `integration.yml` only.
4. A failed compose step reports the tail of its own output, and the downloads
   in the member-agent image retry. A network blip is retried in the build. It
   is not hidden by a cache.

**Why.** A cache hit hides a change in the dependency universe, and CI exists to
catch that change. On 2026-09-24 main went red twice with a bare
`compose build member-agent failed (exit 1)`. The image downloads without
retries, the stack module never read the child's output, and the same test ran
twice per push. The fix makes the failure visible and repeatable instead of
caching around it.

**Enforcement.** `scripts/tests/unit/ci-no-cache.test.ts`,
`scripts/tests/unit/e2e-onboarding-eval-pr-cost.test.ts` and
`scripts/tests/unit/member-agent-dockerfile-retries.test.ts`.

**Amended 2026-12-02 (owner rule; docs/plans/ci-reduction-engineering.md,
part 8): one exception, a green result for the identical tree.** A job whose
git tree (`git rev-parse HEAD^{tree}`) already passed may end green with a link
to that run instead of running again. The proof is an artifact the job uploads
last, only on success, named for the workflow, the job and the tree. It counts
only when its run concluded success and that run's head repository is this
repository; a sharded job needs every proof in its workflow. Nothing is reused
by a path subset or an input hash: any changed file, docs and CI files
included, is a new tree and a full run. The nightly, every dispatch,
`contract`, `docs-lint` and the other fresh-only workflows never reuse. A reused
job concludes success, never skipped. A shard timings file
(`.timings.json`) is committed input, not a cache. Enforcement:
`.github/actions/tree-proof`, `scripts/ci/tree-proof.ts`,
`scripts/tests/unit/tree-proof.test.ts`,
`scripts/tests/unit/ci-tree-proof-wiring.test.ts` and
`scripts/tests/unit/ci-no-cache.test.ts`.

---

<a id="d66"></a>
## D66 — Production data changes only through a migration (owner, 2026-10-09)

**Status.** Accepted 2026-10-09 as decision 2 of the
[v0.6.0 upgrade post-mortem](./post-mortems/2026-10-09T1704Z-0.6.0-upgrade.md#owner-decisions-record-2026-10-09).
Carried into the release standing runbook as rule 7 by the v0.6.1 runbook pr
(1324). Recorded here with issue 1312.

**Decision.**

1. Every change to production data ships as a file under `backend/migrations`
   and is applied by the release's migrate step (R6.3). No admin-route write, no
   SQL by hand, no one-off script.
2. This covers operator state as much as schema: a subject's scheduling columns
   (`epoch_duration`, `epoch_anchor`, `judging_duration`), fixture purges and
   value retypes. Migration 0117 (daily epochs), 0118 (fixture purge) and 0121
   (closes six hours apart) are the first three.
3. The migration ledger (`schema_migrations`) is the record of every production
   data change. A release runbook lists its migrations and nothing else as its
   data delta.
4. The admin API remains the way an **ephemeral** stack (a smoke run, a CI
   stack, a rehearsal copy of production) changes a subject's scheduling
   columns. That write is `backend/src/swarm/admin.ts`, reached through
   `backend/src/api/routes/swarm-admin.ts`; it has no deployment guard. The
   rule, not the code, keeps it off production and stage.
5. **One exception (issue 1961):** `prod-init rebind-members` is credential
   setup, not a production data change, because a migration cannot carry a
   host's key. It calls the admin `rotate-key` route and covers only a member's
   public key and token hash, for a member already seated. The command's
   receipt is the record. Every other admin-route write stays
   forbidden.

   **Status:** accepted by the owner on 2026-12-22 for the twelve new house
   seats: "login keys: yes". The mechanism is drafted by the agent, proposed:
   the release sets those keys through the admin API, in the step
   `C09a-house-seats-rebind` on production.

   **The four older seats.** The step rebinds every entry of
   `credential.json`. So it also sets the login keys of athena, noop-analyst,
   robot-money and Themis again and gives each a new token. Accepted by the
   owner on 2026-12-23: "older seats keys can be replaced".

**Why.** On 2026-10-09 an operator set the 24 h epoch duration on production by
hand through the admin route at 16:55 UTC. The change was correct and still left
no record a later release could read, replay on stage or roll back. The
post-mortem's third decision kept that edit live only until migration 0117
replaced it with the same values. The fixture purge of issue 1208 had ruled a
migration out of scope the day before; this rule overrides that.

**Rejected.** An admin-route write with an audit row: the row records the
change but a release cannot replay it on stage before production. A one-off
script under `scripts/`: it runs outside the ledger and leaves no proof of
whether it ran.

**Enforcement.** `scripts/lint-docs.sh` check 7 and
`scripts/tests/unit/docs-migration-rule-decision.test.ts` require this entry
and refuse any current doc that still names the admin API as the sole way a
subject's scheduling columns change.

---

<a id="d67"></a>
## D67 — The ledger is reconciled with the migration files and the release tag's bytes, never matched against a per-release constant; new migration prefixes are unique and strictly increasing (owner, 2026-10-09)

**Status.** Accepted 2026-10-09. Recorded with issue 1273, after the v0.6.1 QA
session. Amends [D55](#d55) (5) and (8).

**Decision.**

1. One deterministic read-only check, `backend/src/db/ledger-reconcile.ts`,
   compares the ledger with the files. Check 1: every name in
   `schema_migrations` exists in `backend/migrations/` (else
   `ledger-not-subset`). Check 2: pending is exactly the repository minus the
   ledger, by filename; a caller that names the list it intends to apply gets
   `unexpected-pending` on any difference. Check 3: for each applied name the
   sha256 of the checked-out file equals the sha256 of the same path at the
   pin ref (`bytes-differ` with both hashes; `unpinned` when the ref lacks
   it). No check reads a 4-digit prefix or the `applied_at` order.
2. The pin ref is the caller's. The database records no release tag, so the
   runner takes `--pin-ref <tag|commit>`, the version production reports,
   resolves it with `git rev-parse --verify` in the checkout, and refuses with
   `pin-ref-unresolved` when it is absent. It never falls back to `HEAD` or to
   the checkout.
3. The release preflight's R1.2 and R2.3 and `bun run migrate`'s normal path
   call this runner and refuse on any verdict but `ok`. `bun run migrate` runs
   checks 1 and 2 before applying anything and check 3 under `--pin-ref`.
   `bun run --cwd backend reconcile --pin-ref <ref> --json` prints the
   receipt and exits 0 only on `ok`.
4. `SUPPORTED_RELEASES` shrinks to the pre-identity baseline of D55 (5) and
   (8), the one state the identity-first pass starts from. It is not retyped
   per release. The supported-releases bump pr (1271) and its issue (1270),
   which would have made it the 116-name v0.6.1 ledger, were closed unmerged.
5. A new migration file takes the 4-digit prefix one above the highest prefix
   present. The fourteen prefixes already carrying more than one file and the
   `0064` to `0079` gap are grandfathered by the explicit allowlist in
   `backend/tests/migration-numbering.test.ts`. No existing file is renamed.

**Why.** `backend/migrations` holds 122 files; fourteen prefixes are used more
than once and sixteen are skipped, so a number is neither a key nor a
sequence. Production's ledger applied seven files out of number order and the
ledger keys on the full filename, which is the only reason the duplicates do
no harm. The preflight's exact match against a hard-coded list of the
previous release's filenames refused a healthy production database after
every release until someone edited the constant, and never checked the SQL
bytes that ran, so an edited applied file passed unnoticed. Migrations are the
one path production data may change by, so the check must be sound and must
need no upkeep: the repository is the only file list, and the tag production
reports is the only source of the bytes. The single-file migration strategy
(issue 1173, folded into 1220) is a separate, later direction.

**Enforcement.** `backend/tests/migration-numbering.test.ts`,
`backend/tests/ledger-reconcile.test.ts`,
`backend/tests/ledger-reconcile-runner.test.ts`, the reconcile cases of
`backend/tests/migrate-run.test.ts`, and the R1.2 and R2.3 cases of
`scripts/tests/unit/release-run.test.ts`.

---

<a id="d68"></a>
## D68 — A take that names its session is filed against that session or refused; it is never routed into the next session (issue 1249, 2026-10-14)

**Status.** Proposed 2026-10-14. Amends the issue 570 routing rule recorded in
`submitRecommendation` (`backend/src/swarm/domain.ts`): "a take arriving after
session N closed lands on N+1".

**Decision.**

1. `POST /api/swarm/submit` and `POST /api/swarm/signing-payload` accept an
   optional `sessionId` (a session uuid). It is outside the signed bytes:
   `canonicalizeSubmission` never reads it, so the canonical string is
   identical with and without it.
2. When a take names a session, submit looks up that session by id. The take
   is stored on it while it is `collecting` and its `window_closes_at` has not
   passed. Otherwise submit answers `409 submission window closed (session
   <id>)` and stores nothing. The INSERT predicate re-checks the same session
   id, its subject, its state and its close instant.
3. A named session of another subject answers 409, not 404, and stores
   nothing. An unknown session id answers 404.
4. A take that names no session keeps the issue 570 behaviour: it is filed on
   the subject's newest session.
5. The bundled member client (`scripts/agent/member-session-client.ts`) sends
   `RM_SESSION_ID`. The onboarding skill tells external members to send the
   open session's id.

**Why.** On 2026-10-08 the inference provider slowed and members filed takes
after their session's window closed. Under the epoch model turnover opens N+1
`collecting` in the transaction that closes N, so a late take written against
N's brief passed every check and was stored on N+1. It counted toward a
consensus whose brief its author never read. It was refused only when N+1's
brief bound a different report snapshot. A take authored from one brief must
not count toward another session's consensus.

**Not decided here.** Making `sessionId` required or signed, rmpc changes, and
removing the session-less fallback.

**Enforcement.** `backend/tests/swarm-submission-window.test.ts` (late,
on-time and wrong-subject named takes, and the unchanged issue 570 cases),
`backend/tests/validation.test.ts`, `backend/tests/signing.test.ts`, and
`scripts/tests/unit/member-session-client-http.test.ts`.

---

## D69 — The runtime has no environment class: `RM_ENV` is no runtime class, the insecure flag is retired, and the test harness opens test-only paths through one in-process seam (refines D52 (1) and policy §4.4; agent, 2026-10-13)

**Status:** proposed. Drafted by the agent with issue 973 (pr 1325); the owner
accepted the issue's three-slice split on 2026-10-14.

**Decision.**

1. `RM_ENV` is not a runtime class. `backend/src/config.ts` has no `env`
   field. The api's and the workers' startup preflight takes no policy value.
   The health payload and the boot log lines report no environment. No
   container reads `RM_ENV`: the last reader, the stack's declared acceptance
   path, retired with the acceptance-path issue (1326) under part 6.
2. `RM_ALLOW_INSECURE`, `config.allowInsecure` and `bun smoke --allow-insecure`
   are retired. No compose file, launcher or stack configuration defines or
   forwards the variable, and a stack configuration that is handed it refuses.
   Every privileged route requires its configured credential on every stack
   (D52 (1)), with no opt-out of any kind.
3. The test-only paths that `RM_ENV=ephemeral` used to open — re-pointing the
   db pools, serving the fixture projects source, writing synthetic regime rows
   — are opened by `backend/src/test-seam.ts`, armed by
   `backend/tests/preload.ts` in the `bun test` process and by nothing else. A
   process that is not the armed harness refuses each of them whatever its
   environment says. The fixture projects source is injected by the harness;
   a deployed process selects the live source with `PROJECTS_SOURCE=live` or
   refuses. There is no environment override of the roster seed path.
4. One `RM_ENV` reader remains after this decision and part 6. The
   operator tools (`bun run migrate`, `prod-init`, `bun smoke`'s boot gates,
   D61) read it as their §4.1 policy input. The owner decided on 2026-10-14
   that they take an explicit flag instead, with the policy-input issue (1327).
   This decision retires the runtime class and the insecure flag only.
5. A repository guard (`scripts/tests/unit/retired-env-guard.test.ts`) fails
   on a new read of `RM_ENV` in `backend/src` outside `deploy-policy.ts`, on
   any mention of the retired names in a process, compose file or workflow, on
   an `RM_ENV` key in a compose file, stack composefile or workflow, and on a
   second caller of the seam.
6. No environment value declares the acceptance path (issue 1326; agent,
   2026-10-14, proposed: the issue asked for an owner call between the
   standing-stack flag and a pin applied everywhere, and this takes both).
   `backend/src/acceptance-path.ts` reads no environment. A caller states the
   path: the armed test harness states `development` through the seam,
   `bun smoke` states the kind of boot (`standingStack`: a `--static-port` or
   `prod`-policy boot is the acceptance path, an operator's own stage boot is
   development), and the local throwaway onboarding eval states
   `development`. A caller that states nothing is the acceptance path. So the
   api and the participant judge apply the AC-MODEL-01 judge pin on every
   deployed stack, a stub judge model is reachable only through the armed
   seam, and the standalone session driver refuses a keyless model on every
   host. `StackConfig.rmEnv`, the participant env's `RM_ENV`, the plan
   configuration's `RM_ENV` key, `docker-compose.yml`'s and the stack
   composefiles' `RM_ENV` and the e2e workflow steps' `RM_ENV` are gone;
   `buildComposeEnv()` refuses an `RM_ENV` handed through its extras. The e2e
   setup action keeps `RM_ENV=stage` as `bun smoke`'s policy input (part 4).

**Why.** A deployment's identity used to alter runtime authority and
data-safety behaviour: `smoke`, `stage` and `ephemeral` each relaxed something,
and an environment variable reaches a deployed process through a compose
default, a shell export or a profile line. Production v0.5.4 ran as `smoke` and
persisted fixture projects (issue 1208). Tests take their isolation from an
ephemeral Postgres and injected credentials; they do not need the server to
fail open, and a seam armed in one process is a claim the process can verify.

---

<a id="d70"></a>
## D70 — Stage runs a QA branch; the stage-passed QA branch is squash-merged onto the release branch and the rc is cut there; production runs only by rc tags; the version tag is cut as soon as the cutover starts (supersedes D62 (1)–(2), D63 (3)–(4) and D64 (1)–(2) and (4); owner, 2026-10-14)

**Status.** Accepted 2026-10-14. Implemented by the release runbook overhaul: stage
takes a QA commit, SP.8 and `tag.ts rc` compare trees, and step C1 tags at the cutover's
start. The same change made the cutover rolling, the soak 30 minutes, the go only the
ref, operator and date, and the recovery decision part of the release YAML.

**Decision.**

1. **Stage runs on a QA branch.** Each stage session cuts
   `qa/A.B.x-<YYYY-MM-DD>` from the `releases-A.B.x` tip. Stage runs a clean,
   pushed commit of that branch, never a PR head or a fix branch. A pushed QA
   branch is never rewritten; a new base means a new QA branch.
2. **Squash after stage passes.** Only after the runbook passes on stage is the
   QA branch squash-merged onto `releases-A.B.x`. The release branch must not
   have moved since the QA branch was cut. The squash commit's tree must equal
   the stage-passed tree.
3. **The rc is cut at the squash commit.** `vA.B.C-rc.N` names a commit whose
   tree passed stage. SP.8 and `tag.ts rc` compare tree hashes, not commit
   hashes.
4. **Production runs only by rc tags.** The production go names the rc tag.
5. **A production failure belongs before the cutover.** An rc that fails in
   production before R6.1 never reaches production. Its fix goes to a new QA
   branch, stage runs again, and the next rc is `vA.B.C-rc.(N+1)`.
6. **The cutover makes the version.** As soon as R6.1 starts on production, the
   rc's commit gets `vA.B.C`. A later failed check, a known defect or a
   rollback does not withhold or move it. Every defect found after the cutover
   is an issue against `vA.B.(C+1)`.
7. **Scope still comes from `main`.** Before a QA session, the release's scope
   reaches `releases-A.B.x` from `main` by merge or cherry-pick. QA fixes reach
   `main` afterwards by a separate PR from the QA branch.

**Why.** QA commits are noisy, so the release branch takes one squash per
stage-passed session. A squash re-hashes the commit, so identity is the tree.
D64's failure (v0.6.1, 2026-10-10) came from fixes reaching `main` and the
release branch by different squashes; comparing trees removes that failure
without forbidding the squash. Tagging at the cutover keeps production from
ever running a commit no version names, and makes every pre-cutover check the
place a release can still stop.

**Owner clarification (2026-10-26).** The owner said: "releases 0.7.x is branched from main, NOT
0.6.x". A new release branch `releases-A.B.x` is branched from main, not from the previous release
line, and its scope reaches it from `main` by route (a).

---

<a id="d71"></a>
## D71 — Every judge judges; the winner is drawn at random after the judging deadline (owner, 2026-10-20)

**Status.** Accepted 2026-10-20. Implemented by issue 1336. It supersedes by name the
[D52](#d52) bullet "The judge of record, not a race" and the D42 applied paragraph
("`applied` is read back, not counted", issue 806). It extends D69 (3) with the draw seam.

**Decision.**

1. **Every eligible judge judges every session.** An answer records evidence
   only. It publishes nothing, writes no event and does not stop the other
   judges from being asked. A judge stays asked until it has answered.
2. **The two deadlines are separate.** Members file takes until the take window
   closes. Judging starts after the takes are aggregated. The judging deadline is
   the moment judging is requested plus the judging duration captured at turnover.
   Judges have only the judging deadline.
3. **An answer is marked on time or late when it arrives.** The answer's accepted
   time is one reading of the database clock, saved with the row. An answer
   accepted at or before the judging deadline is on time (the row says
   `awaiting_draw`). A later one is `after_deadline`, and one after publication
   is `late_evidence`. Finalize time never decides it. Saved answers are never
   changed.
4. **Finalize before the judging deadline is refused**, whatever answers exist
   (`judging_deadline_not_reached`).
5. **The draw.** At or after the judging deadline, finalize lists the on-time
   answers, keeps the first one per judge in ascending id order, drops judges
   that were removed, switched off or gated out since they answered, and draws
   one at random. The random source is the operating system's secure source. The
   rule is `rejection-u32-v1`: draw a 32-bit value v, reject v >= floor(2^32 / n)
   * n, then the position is v mod n. The draw runs in one transaction with the
   write of the winner's opinion onto the session, the audit row and the
   publication. Two finalizes at the same moment give one draw, because the
   session row lock serialises them and a published session returns its stored
   outcome.
6. **The record.** The session's judge block gains `judgement_id` and `draw` (the
   candidate ids and member ids, `drawn_index`, `random_value`, `draw_rule` and
   `drawn_at`). The audit log gets one `judge_draw` row with the same facts.
   Anyone can recompute `drawn_index` from the list and the number. The random
   value itself is trusted: commit-reveal is out of scope.
7. **The judge of record is redefined** as the judge whose answer was drawn. The
   session's consensus time is the winning answer's accepted time, so it is at or
   before the judging deadline.
8. **Outcomes.** One or more candidates give `judged`. None gives `no_consensus`
   and nothing is made up. Judging `off` gives `not_judged`. A new session goes
   judging to published. The judged state stays for sessions an older version
   left there.
9. **Readers.** A judgement is applied when `applied` is true or its id is the
   session's `judge.judgement_id`. The public pages, the admin read path, the
   receipt, the release gates and the replay check all use that one predicate. The
   public judgements page and a judge's own page show only the drawn answer. The
   receipt bytes are unchanged.
10. **The draw seam is a test-only path.** It extends D69 (3): the test harness
    may fix the random value, and a process that is not the armed harness refuses.

**Accepted costs.**

- Answers filed during the cutover: a session in judging when the api is
  replaced has answers the old api tagged `not_judge_of_record`. They are not
  candidates, so that session may publish `no_consensus`. Start the upgrade with
  no session in judging where possible.
- Rollback: old code reads only `applied`, so drawn sessions look unjudged in the
  gates and on the public page until the roll forward. No data is lost.
- Mixed versions: an old scheduler waits for an event that never comes, and an old
  scheduler already arms the deadline timer. Both mixes finalize at the judging
  deadline.

**Why.** Production had no judged session since 17 October. Three judges were
seated, the code always picked the lowest id, that judge had never answered, and
the other judges' answers were ignored. Every session ended with no consensus.
Drawing one on-time answer gives each judge an equal chance, takes no vote and
merges nothing.

Out of scope: skipping a judge's own operator's portfolio and the in-house
exemption (issue 1335), judges voting or merging answers, verifiable randomness,
turning outside judging on in production (issue 1396) and filling in draw records
for sessions published earlier.

---

<a id="d72"></a>
## D72 — Archive format 1 is the one archive format for analytics data (owner, 2026-10-21)

**Status.** Accepted 2026-10-21. Specified in `docs/technical/analytics-requirements.md` section 4.5.

**Decision.**

1. **One format.** Format 1 is the layout csvb writes: one directory per backup, named by its backup id, holding `backup.json` and gzipped COPY CSV archives. _Amended by [D80](#d80) (2026-10-29): csvb lives in `packages/csvb`, and a backup id is a UTC day boundary or one of the legacy snapshot times; the text named the robotmoney/csv-backups repo and the snapshot time._ The analytics module, the public API and every fill use it. No second format exists.
2. **Write-once.** An archive never changes after it is written. Its identity is the SHA-256 of its uncompressed canonical bytes (`sha256_raw` in `backup.json`), and that hash names it. Gzip is only a transport encoding: any runtime may produce any valid gzip of those bytes, so no gzip encoder, Bun version or container image is part of an archive's identity, the ETag and the manifest hash are the content hash, and a client decompresses before it verifies. A backup only adds archives.
3. **Two kinds.** Data archives only gain rows. They hold every collected version of source data, the run ledger, the vintages and the published reports. Revision archives hold the rows new or changed since the last backup, with `_backup` and `_op` columns.
4. **Same content.** The API and the database replica write archives with byte-identical uncompressed content for the same state. Their gzip bytes may differ.

**Why.** An analyst, the backup job and the API must agree on one record. One write-once format lets a repo clone and an API download produce the same local copy.

---

<a id="d73"></a>
## D73 — The public analytics API serves the record as it was, under fixed load limits (supersedes the D58 bullets "Bounded reads", "Rate limit", "Client ip" and "Regime outputs are not duplicated"; owner, 2026-10-21)

**Status.** Accepted 2026-10-21. Specified in `docs/technical/analytics-requirements.md` sections 4.4, 4.6 and 4.8. The rest of D58 stands: the public prefix, GET only, the contract, the grant and the data terms.

**Decision.**

1. **The record as it was.** The API serves source data as the external party published it when we collected it, with every later revision as a new version. It serves each run's published report byte for byte, with its vintage. A later run adds a report and never edits an earlier one.
2. **No recomputation.** The API never computes a calculated indicator. Calculated indicators reach it only inside a published report.
3. **Archives.** The API serves archives in format 1 (D72), grouped by backup, with watermarks.
4. **Load limits.** At most 2 public queries at once, a 5 second statement timeout, a cost-weighted limit of 100 tokens a minute per client, a byte budget of 50 MB a minute per client, gzip off the event loop, immutable caching keyed on checksums and a bounded edge cache. A query that is gated or times out answers 503 with `Retry-After`.
5. **Client identity.** The rate limit keys on `X-Client-IP`, which the web server sets and the caller cannot. Only the web server reaches the api port. No CDN rule is involved.

**Why.** An analyst can check a published regime only against the data and the report as they were at the time. The current tables change after publication. Public traffic must never starve the site, and the D58 limits counted requests, not cost.

---

<a id="d74"></a>
## D74 — Every source series has one id, `<provider>:<symbol>` (owner, 2026-10-21)

**Status.** Accepted 2026-10-21. Specified in `docs/technical/analytics-requirements.md` section 4.1 and `docs/definitions.md`.

**Decision.**

1. **One id.** A source series is named `<provider>:<symbol>`, for example `yahoo:^GSPC`, `fred:DTB3` or `yahoo:HG=F`. Computation, SDK input files and new public API contracts use that id. Existing database and historical archive keys may remain behind one shared storage-boundary mapping. Immutable archives and vintage references are preserved.
2. **One mapping.** No canonical id names the code that reads it. Computation uses canonical ids rather than `backtest:`, `SPX`, `ETH` or `TBILL3M` aliases. Existing storage keys are translated through one shared mapping, including the reverse mapping for existing writes. The mapping preserves values, dates, ordering and vintage membership and rejects ambiguity; a database rename is not required.
3. **Ratio legs.** Each leg of a ratio is a source series with its own id. A ratio is a calculated indicator and is never stored as source data.

**Why.** The same series carried three names: the provider symbol, the ledger key and the SDK input id. A table existed only to translate them, and the ledger key named its consumer. One canonical identity removes competing names from computation. One shared storage mapping preserves the historical record without requiring a database migration.

### Analytics report compatibility (owner clarification, 2026-10-22)

The analytics and analyst SDK refactor uses one shared calculation. Identical effective input observations, dates, schedules and report options produce byte-identical report payloads through backend and SDK before and after the refactor. This includes values, labels, nulls, field order and number formatting. There is no alternative methodology selector or backend-only engine for old results. Changes to numerical methodology are outside this refactor.

A run records methodology and code revision as provenance. Public simulation and statistics APIs expose and generalize the established rules, including target-weight returns, missing-label behavior, baseline start dates, pre-cost Sharpe and split-date conventions. They do not introduce holding drift, risk-free subtraction or revised edge-case defaults. Original reports and historical ratio inputs remain immutable.

Acceptance comparisons cover complete serialized reports, daily portfolio values, statistics and input mapping across representative pinned runs. Any report difference blocks cutover. Source-update jitter filtering belongs to ingestion (D56); after committing, extract supplies the exact stored values and versions to both backend and SDK, without a downstream tolerance. Extraction, mapping and preparation preserve the observations each calculation receives. New provenance and simulation evidence accompany reports separately from their original payloads. All stages after extract run without HTTP.

**Amendment note ([D78](#d78), 2026-10-28).** D78 is a change of numerical methodology, made deliberately and separately from this refactor. It keeps one shared calculation and changes no label, null, field or displayed value on any fixture. A payload published before D78 replays up to rounding, not byte for byte. Acceptance comparisons against those reports are value by value, and any structural or discrete difference still blocks cutover. Stored reports keep their bytes.

### No retroactive change (owner clarification, 2026-10-22)

No change is retroactive. Stored rows, published reports, vintages and existing archives keep their bytes and meaning. Nothing is renamed, rewritten, re-chunked or backfilled to fit a new contract.

**Backfill rule (issue 1644, 2026-11-19).** A backfill is allowed only as new versions stamped with the backfill's own `knowledge_time`: the database clock at write time (the `source_value_versions.knowledge_time` default), never a supplied earlier time, so no earlier run or vintage can appear to have read a backfilled row. A backfill writes a version only for a (key, date) that has none, with provenance `backfill`. A FRED backfill takes the ALFRED first-release value where ALFRED has a vintage for the date. A Yahoo backfill stores each close under its own leg key.

_Removed 2026-10-25: the rule that the analytics and analyst SDK work adds no database migration was not an owner decision. Migrations follow the normal rules (D66, `docs/technical/smoke-production-spec.md` section 8)._

This settles three points.

1. **The storage mapping is per consumer.** The D74 mapping translates a storage key to a canonical source id in code. Each consumer keeps reading the storage keys it reads today, so its observations do not change. Two storage keys may hold different streams for one source id, as `raw_indicator_history:SPX_TREND` and `backtest:^GSPC` do for `yahoo:^GSPC`. They stay separate rows and are never merged. A mapping is ambiguous, and rejected, only when one consumer would read two storage keys for one source id. Where two streams share a source id, the storage key travels with the observation as provenance.
2. **Model portfolio inputs are source data.** Asset prices, lending yields and the T-bill rate follow the source data rules of analytics requirements sections 4.1 and 4.2. Their versions are recorded in the existing `source_value_versions` table under their source ids. Where the existing grants do not allow that write, a grant migration under the normal migration rules enables it.
3. **Existing archives are served as written.** An archive is never re-chunked to fit the byte budget. An archive request is admitted when the client has any byte budget left. The full archive is charged, and the budget may go negative. Later requests answer 429 with `Retry-After` until the budget recovers.

### Amendment (issue 1514, owner 2026-10-28) — one key per DefiLlama source

**Status:** proposed

The owner amended point 1 of the 2026-10-22 clarification for two consumers.
`indicator:DEFI_GROWTH` reads `raw_indicator_history:DEFI_TVL`, and
`indicator:STABLES_GROWTH` reads `raw_indicator_history:STABLES`. Every other
consumer keeps the key it reads.

- **Why.** Both growth indicators store the raw DefiLlama level and apply
  their change90 transform downstream, exactly as DEFI_TVL and STABLES store
  it. Backup `2026-10-28T180400Z` holds equal values under both keys on every
  date (3,319 dates for DEFI_TVL, 3,256 for STABLES). Two keys for one series
  doubled the writes and the revisions.
- **What changes.** No new row is written under `raw_indicator_history:DEFI_GROWTH`
  or `raw_indicator_history:STABLES_GROWTH`, in `source_value_versions` or in
  `raw_indicator_history`. The run reads both growth series from the DEFI_TVL
  and STABLES stored series. An SDK input that carries DEFI_TVL or STABLES
  and not the growth id feeds the growth indicator from it.
- **What stays.** The stored history under the two old keys is kept as it is.
  No consumer reads it. A vintage that holds it replays to its published
  report byte for byte, because the values were equal. The archive's run input
  keeps those rows under their storage key, an unread series.

### Amendment (issue 1644, 2026-11-19) — ratio legs and the two per-ratio parameters

**Status:** proposed

- **Legs.** Point 3 is recorded as data: every symbol of the eight Yahoo ratios
  is stored as two source series, one per Yahoo close, in the
  `<provider>:<symbol>.<field>` form `coinmetrics:btc.CapMVRVCur` uses:
  `yahoo:<SYMBOL>.close` (the raw close, `indicators.quote[0].close`) and
  `yahoo:<SYMBOL>.adjclose` (the adjusted close `fetchYahoo` returns). The 28
  leg ids cover HG=F, GC=F, IWM, SPY, BTC-USD, ETH-USD, SPHB, SPLV, MTUM, IWF,
  IWD, XLU, XLP and XLY. Each storage key equals its source id, and no leg
  shares a key with another stream.
- **Two declared parameters per ratio** (`analyze/indicators.ts`, refused at
  load when malformed: `InvalidRatioCloseError`). `ratioInput: "stored"` reads
  the stored ratio when the input carries one, else computes it from the legs;
  `"legs"` always computes it and ignores a stored ratio. `ratioClose:
  "adjusted"` reads the `.adjclose` legs, `"raw"` the `.close` legs. All eight
  ratios declare `"stored"` and `"adjusted"`, which reproduce every figure the
  run computed before. Ingestion stores the ratio while it is declared
  `"stored"`. The choices are research issue 1673.
- **Older names.** An input may still carry an adjusted leg as before:
  `yahoo:<SYMBOL>`, or the held-elsewhere keys `research:SPY`,
  `research:BTC-USD` and `backtest:ETH-USD`. An input that carries the
  `.adjclose` key reads that instead.

### Amendment (issue 1653) — a backfill is new versions, learned now

A backfill adds history a store never held. It is allowed only as new
versions stamped with the backfill's own `knowledge_time`, never a past time.
So no earlier run or vintage can appear to have used a backfilled value, and
no stored row changes.

- **How it enters.** Through the floor-seed ingestion, which only fills gaps.
  Its acquisition is a `seed` acquisition (provider `seed`, parser
  `floor-seed:1`) and each version's provenance is `seed`: the backfill mark.
  The `knowledge_time` is the ingestion's insert time.
- **FRED values.** A FRED backfill stores the ALFRED first-release value for
  each date where ALFRED holds a vintage of the series. A date ALFRED does not
  cover stores FRED's current value, under the same backfill stamp.
- **Yahoo values.** A Yahoo backfill stores each close under its own leg key
  (amendment of issue 1644).
- **First use.** BAA10Y from 1986-01-02 (issue 1653), a collected series that
  nothing scores. `backend/scripts/floor-seed-regenerate.ts --fred-backfill`
  adds it to the committed floor seed with every other row byte-identical.

---

<a id="d75"></a>
## D75 — Only the api holds a database credential; the pipeline worker writes through /api/pipeline/** (supersedes D52 decision 2's rm_worker carve-out; owner, 2026-10-22)

**Status.** Accepted 2026-10-22. Implemented by issue 1034. It supersedes in part
[D52](#d52): decision 2's sentence "The pipeline worker keeps `rm_worker` and runs
preflight checks 1-3". It amends smoke-production-spec.md §3 and §7.2.

**Decision.**

1. **No service other than `api` holds a database credential.** No composition
   hands any other service `DATABASE_URL`, `WORKER_DATABASE_URL`, a `PG*`
   connection key, a `postgres://` value or a pool setting.
   `scripts/tests/integration/no-db-credential-outside-api-compose-config.test.ts`
   renders every composition and asserts it, with a planted red control.
2. **The pipeline worker reaches the database only through `/api/pipeline/**`.**
   It claims, renews and settles jobs, ticks the schedules, reaps expired leases
   and enqueues follow-up jobs through the queue routes, reads the state its
   handlers need through the read routes, and writes their rows through the
   ingestion routes. Its import graph reaches no database module. It refuses to
   start with a database key in its environment, and its startup check is HTTP:
   the api answers and accepts its token with both rights (`pipeline_startup:
   passed`).
3. **It holds one credential, the `pipeline-worker` service token.** The token
   lives in the api's automation-token store like the other holders (smoke spec
   §3), with two rights: `pipeline_queue` and `pipeline_ingest`. It is refused on
   every route outside `/api/pipeline/**`, and every other token is refused inside
   it.
4. **Every pipeline write is bounded, idempotent and fenced.** A request carries
   at most 1,000 rows and 1 MiB (413 otherwise). It carries an `Idempotency-Key`:
   a replay with the same body returns the recorded response and writes nothing,
   and the same key with another body answers 409. It carries its lease
   `(jobId, workerId, attempt)`: the api locks the job row and writes only while
   the lease holds, so a reaped lease or a stale attempt answers 409 `lease_lost`
   and writes nothing.
5. **Pipeline work runs on the api's batch pool, capped per token.** A token
   holds `PIPELINE_TOKEN_CONCURRENCY` requests at once (default 2). One more waits
   `PG_ADMISSION_WAIT_MS` and answers 503 `db_saturated` with `Retry-After`, which
   the worker honours. Public and member routes keep their own request pool.
6. **`rm_worker` holds no privilege.** Migration 0127 revokes every table,
   sequence and schema privilege and rm_owner's default grants to it, and
   `backend/schema/grants.sql` re-asserts that on every migrate run. Its
   password leaves the `~/.env` allowlist (preflight check 4).

**Accepted costs.**

- Migration 0127 is `compat: breaking`: a worker built before this release
  needs `rm_worker`'s grants, and an api built before it refuses to boot beside
  it (spec §8.4). A release that carries 0127 follows spec §8.5's breaking
  order. To keep the rolling upgrade, 0127 can ship one release after 0126 and
  the new worker: by then nothing connects as `rm_worker`.
- Each existing `~/.env` holds an `rm_worker` line that is now off the
  allowlist. Check 4 warns on stage and refuses on prod until the line goes.
  The release runner's env rewrite moves it out.
- `projects.discover` writes its roster in requests of at most 1,000 rows, each
  its own transaction, instead of one transaction. Every write is an idempotent
  upsert, and deactivation runs only after every request landed, so a run that
  stops between requests leaves rows the next run rewrites.
- The retired `regime.classify` and `research.refresh` kinds still have
  handlers that present the analytics token. The worker no longer holds that
  token, so a job of either kind enqueued by hand fails. No schedule enqueues
  them (D25).

**Why.** Production answered nginx 502s while the api logged its 10 s request
timeout at about 1% CPU. Every worker lane opened its own pools, so no one place
bounded concurrency, timeouts or query budgets. With the api as the only client,
the connection budget is one sum the api checks at boot, and bulk pipeline
work can exhaust only the batch pool.

Out of scope: dropping the `rm_worker` role or setting it `NOLOGIN` (it needs
`CREATEROLE`, which `rm_owner` does not hold; a later receipted operator step),
pruning ingestion receipts (an `rm_owner` step, D55 (12)), and an external
connection pooler.

### Amendment (issue 1514, 2026-10-29) — the batch pool holds every cap that draws on it

**Status:** proposed

**Why.** From the v0.7.0 cutover on, production's batch pool ran out at every
3-hourly analytics run. Queue claims answered 503 `db_saturated`, and
source-acquisitions and vintages requests took up to 9.5 s. The batch share was
3, or a quarter of the free connections on a small server. Two callers draw on
it: the analytics routes, capped at `ANALYTICS_CONCURRENCY` (2), and the pipeline
routes, capped at `PIPELINE_TOKEN_CONCURRENCY` (2). Their caps add up to 4.

**What changes.**

1. The batch share is `ANALYTICS_CONCURRENCY + PIPELINE_TOKEN_CONCURRENCY + 1`,
   so 5 by default, on every server. The extra connection is for statements no
   cap bounds: the pipeline route's token lookup, which runs before the token's
   gate, and the analytics readiness probe, which the analytics limiter exempts.
2. A small server gives up request connections, never batch ones. The request
   share is at most 10 and takes what the batch share leaves.
3. The api refuses to boot when the batch share is below that sum, derived or
   set by `PG_BATCH_POOL_MAX`. The refusal names the batch share and each cap.
4. Decision 5's admission rule is unchanged: a request over the token's cap
   still waits `PG_ADMISSION_WAIT_MS` and answers 503 `db_saturated`.
5. The analytics producer's api client keeps at most `ANALYTICS_CONCURRENCY`
   requests in flight, so its bursts wait in the producer, not on the api's
   request path.
6. The slow-request line splits a request's time into `limiter_wait_ms`,
   `pool_wait_ms` and `handler_ms`. A `db_saturated` error log names the gate
   that refused.
7. The stage target's Postgres carries production's connection limits, so the
   stage api derives production's shares.

**Cost.** A server with fewer than 15 free connections gives the request pool
fewer than 10. A server too small for the batch share and one request
connection refuses the boot instead of starting with a pool that saturates.

---

<a id="d76"></a>
## D76 — Referral attribution: the accepted specification governs; codes and admin corrections are reviewed config, not tables (implementation owner, 2026-10-22)

**Status.** Accepted 2026-10-22 as the implementation-owner decision the
[referral specification](technical/referrals-spec.md) §8 and §11 left open
("Correction storage: implementation owner decides"). Implemented by issue 1371.
The specification itself was accepted by the owner on 2026-10-19 (PR 1390).

**Decision.**

1. **Policy authority.** `docs/technical/referrals-spec.md` governs referral
   attribution in this repository. Attribution only: no payment, fee or reward
   logic lives here. A policy change returns to owner review first.
2. **Codes are reviewed configuration.** The registry
   (`backend/src/referrals/config/registry.json`: codes, lifecycle times, the one
   launch block) changes only by a reviewed change shipped in a release. No
   environment variable grants attribution.
3. **Admin corrections are an append-only reviewed config log**
   (`backend/src/referrals/config/corrections.json`), not a new table and not an
   admin-route write. D66 makes every production data change a migration and
   rejects an admin-route write with an audit row; a table with an insert-only
   grant would need its own owner sign-off. Review supplies the "who"; each entry
   records `recordedBy`, `recordedAt`, `reason` and its evidence, and a revocation
   is a later entry. The admin panel verifies and shows the log read-only.
4. **The previous accepted revision is committed data.** `accepted-revisions.json`
   holds the registry, correction log and manifest as they stood at each
   production version tag (D64, D70), with the tag time as that revision's
   deployment time. A revision is validated against its predecessor at its own tag
   time: no deleted history, no reassignment, no retroactive edit, and no newly
   introduced effective time earlier than the deployment. CI validates the working
   files against the last accepted revision with "now" as the earliest deployment,
   because its checkout has no git history.
5. **The carrier is robotmoney-core's.** The report decodes core's event (payer,
   receiver, amount, code, owner choice 2026-10-19) in one adapter,
   `backend/src/referrals/carrier.ts`. Until core publishes the event's ABI the
   adapter decodes a clearly marked placeholder; conformance is checked at
   launch (spec §10), never as a merge gate, and needs no contract change here.

**Accepted costs.** A code or correction shipped by a release always takes effect
no earlier than that release's tag; an urgent correction waits for a release. A
scheduled activation that misses its release fails CI until it is rescheduled.

---

<a id="d77"></a>
## D77 — The analyst SDK ships on its own release line: `analyst-sdk/releases-A.B.x` and `analyst-sdk-vA.B.C` tags (owner, 2026-10-25)

**Status:** Accepted 2026-10-25. Items 3, 4 and 7 amended by the owner 2026-10-28. Specified in `docs/technical/release-runbooks.md` section 11. Built by issue 1449: the tag guard (`.github/workflows/analyst-sdk-tag-guard.yml`, logic in `scripts/check-analyst-sdk-tag.ts`) and the workflow triggers.

**Decision.**

1. **Branch.** The SDK (`packages/analyst-sdk/`) ships from `analyst-sdk/releases-A.B.x`, where A.B comes from the SDK's own semver. The branch must not match `releases-*`: platform CI triggers on that glob, and `scripts/release/tag.ts` and `scripts/release/preflight.ts` treat `releases-A.B.x` as a platform release line. Changes reach it from `main` only, by merge or cherry-pick, like D70 route (a). Feature PRs never target it. There is no QA branch, no stage run and no rc tag: the SDK runs on an analyst's machine and nothing deploys.
2. **Tag.** A release is the tag `analyst-sdk-vA.B.C`, only on a commit of `analyst-sdk/releases-A.B.x`, never on `main`. Its version equals `version` in `packages/analyst-sdk/package.json`. This follows the `contract-v*` precedent: `contract/` has its own version and tag namespace, independent of the platform's `v*` tags (`.github/workflows/contract-publish.yml`).
3. **Release notes.** Each tag gets a GitHub release. Its notes name the archive format it reads (format 1, D72), state that it replays report payloads computed with its own arithmetic byte for byte and that payloads published before [D78](#d78) replay up to rounding, and name the platform tag whose analytics code it matches when one exists. The SDK and the backend share code (D57). _Amended by D78 (2026-10-28): the release note said every published payload replays byte for byte. Amended by the owner (2026-10-28): the note always named a matching platform tag._
4. **Gate.** Before tagging, the `analyst-sdk` workflow and the backend analyst SDK parity tests in `.github/workflows/backend.yml` are green at the commit. `.github/workflows/analyst-sdk-tag-guard.yml` refuses a tag whose version differs from `package.json` or whose commit is not on an `analyst-sdk/releases-*` branch. Both workflows have `analyst-sdk/releases-*` in their push branches. _Amended by the owner (2026-10-28): the gate also required the matching platform version tag `vA.B.C` to exist._
5. **First tag.** The first tag is `analyst-sdk-v0.2.0`. Every untagged build so far reported `0.1.0` in its `User-Agent`, so a fresh number separates tagged releases from them.
6. **Install by tag.** An analyst gets a released version by a sparse clone of the tag.
7. **Cadence.** The SDK releases at any cadence, independent of the platform. An SDK tag needs no matching platform release. _Amended by the owner (2026-10-28): this item said the platform release is cut first, then the SDK tag. That order was a one-off instruction for v0.7.0 and applied to that release only._

**Why.** An analyst needs a fixed, named version to cite and rerun. The platform's release line rehearses on stage and cuts over production. None of that applies to a package that runs on an analyst's machine. A separate branch and tag namespace keeps platform tooling from treating an SDK release as a platform release.

---

<a id="d78"></a>
## D78 — The analytics reductions are computed in error-free arithmetic and rounded once; earlier published payloads replay up to rounding, not byte for byte (owner, 2026-10-28)

**Status:** Proposed 2026-10-27. Accepted by the owner 2026-10-28. Built by issue 1498 in `packages/analyst-sdk/src/transform/exact.ts` and its callers. It amends D57's byte-identical replay promise, the "Analytics report compatibility" clarification under D74 ("Changes to numerical methodology are outside this refactor"; this is such a change, made deliberately and separately) and D77 (3)'s release-note sentence.

**Decision.**

1. **Compensated reductions.** Every sum, mean, variance, standard deviation, dot product, correlation and compounding product in the compute core that feeds a published number is computed with error-free transformations (TwoSum, Dekker TwoProd, Sum2 and Dot2 of Ogita, Rump and Oishi) and finished in double-double, so it is rounded once. That covers `math.ts` (`mean`, `std`, `stddev`, `pearson`, `rollingBeta`, `sma`, `rollingSum`, the inverse-correlation weight sums and `capWeights`), `compute.ts` (panel weighted mean, composite mean, fast-track sigma), `correlations.ts` (`pearson` behind the Spearman ranks), `backtest.ts`, `research-signals.ts` (`rollingBetaSeries`, the equal-weight index, the channel composite) and the backtests in `weighting-comparison.ts` and `regime-eq-comparison.ts`.
2. **Backtests.** Equity compounds as an unrounded double-double: each factor `1 + r` is formed exactly (`twoSum(1, r)`), a cost factor `1 - turnover x cost` keeps its product exact, and each published daily value is the correctly rounded current level. A day's portfolio return and the turnover are compensated sums. The daily cash rate is `expm1(log1p(rate / 100) / 365)` and CAGR is `expm1(log(ratio) / years)`, instead of the `pow(...) - 1` forms, which lose the leading digits of a small result to the final subtraction.
3. **Scale.** `pearson`, `std` and `stddev` rescale each series by a power of two before the products (exact, so the value does not change), and the correlation's denominator is `sqrt(vx) x sqrt(vy)` in double-double. Self-correlation of `[1,2,3,4] x 1e150` is 1, not 0 (`dx * dy` overflowed), and of `x 1e-150` is 1, not Infinity.
4. **Contracts unchanged.** Empty input, `n < 2`, non-finite handling, pairwise dropping of non-finite points and the zero-variance results (0 in `math.ts`, NaN in `correlations.ts`, Sharpe 0) are as before. There is no variance epsilon: a variance is 0 exactly when the exact variance of the doubles is 0.
5. **The test oracle is exact arithmetic.** `packages/analyst-sdk/tests/exact-numerics.test.ts` checks the results against BigInt rational arithmetic over the same doubles (`tests/support/exact-reference.ts`), on the committed SPX and ETH closes and indicator levels, and checks that the plain loops miss on the same data.

**Defect fixed.** Constant returns gave a nonzero Sharpe. A real `simulatePortfolio` run with 30% cash at a 5% yield and 70% in a flat asset produces 3,000 bit-identical daily returns. The plain mean was not exactly that return, so the centered differences were not zero: `periodStats` reported sample variance 3.68e-36 and Sharpe 3.99e14. The exact variance is 0, so the Sharpe is now 0 under the existing zero-volatility rule. The test above runs this case through the real simulator.

**Measured magnitudes.** Against exact rationals, before this change: on 2,250 common-date Yahoo returns (the rosemarys-baby numerics review, 2026-10-27) the relative errors were 1.8e-15 (mean), 1.5e-15 (population std), 1.6e-15 (sample std) and 4.3e-15 (Pearson); a 200-day BTC rolling sum was off by up to 1.1e-15; SPY buy-and-hold final equity was 2.9686250659744187 against the exact 2.968625065974424. After it, every one of these equals the correctly rounded exact value on the SDK's own fixtures. Old code against new on the committed fixtures:

| output | numbers | changed | max abs change | max rel change |
| --- | ---: | ---: | ---: | ---: |
| `tests/golden/regime-report.json` | 1,615 | 1,407 | 6.3e-12 | 9.1e-12 |
| daily regime result, production fixture (labels, percentiles, ranks, weights, indices) | 97,033 | 5,315 | 7.2e-16 | 6.9e-15 |
| daily regime result, 8-year fixture | 184,199 | 10,296 | 5.6e-16 | 4.0e-15 |
| daily portfolio values, production fixture | 38,308 | 37,129 | 1.9e-14 | 1.2e-14 |
| weighting comparison | 1,623 | 1,506 | 1.6e-14 | 7.2e-13 |
| regime-eq comparison | 1,445 | 1,253 | 3.9e-14 | 1.2e-12 |
| v0.7.0 release check golden (`scripts/release/version-checks/v0.7.0/reference/backtest.golden.json`, regenerated) | 15 | 9 | 8.6e-13 | 3.8e-13 |

The largest absolute change is the stables-only Sharpe (56.3437433689583 to 56.3437433689646): its returns are the nearly constant cash rate, which the `expm1(log1p)` form now gets right to the last digits, and a near-constant series amplifies that in the ratio. The largest relative change is a CAGR near zero (-8.04e-5), where `pow(...) - 1` cancelled.

**Discrete outputs.** None changed. Across the three original-report variants (production, missing-label, zero-volatility; default and `--full --factor` envelopes, the shared analysis artifact and the daily portfolio values), the production and 8-year fixtures with and without the factor panel, and both research generators, every regime label, percentile rank, sign, integer, null and key is identical, and no number moved by more than 1e-9 of its size. No value rounded for display (`toFixed`) changed.

**Replay consequence.** A payload published before this change does not replay byte for byte: re-running its inputs gives numbers that differ in the last one to four significant bits (up to 9e-12 relative where a result is near zero or a ratio is ill-conditioned), with the same structure, labels and nulls. Stored rows, published reports and archives keep their bytes (the "No retroactive change" clarification under D74). The parity tests against the frozen originals (`tests/fixtures/originals/`, never regenerated) now compare value by value (`tests/support/numeric-diff.ts`): any structural or discrete difference still fails them. On the committed sample of published production runs (`backend/tests/fixtures/published-replay/`), run `c65a5db6` (as of 2026-10-19) replayed byte for byte before; it now keeps its label and differs in `composite`, `macroIndex`, `onchainIndex` and `factorIndex` by rounding only (composite 0.47705666099868727 published, 0.4770566609986872 replayed). The two pre-1421 runs keep exactly their recorded beyond-rounding differences; their recorded replay hashes pinned the old arithmetic and are no longer asserted (a sample re-recorded by `backend/scripts/published-replay-sample.ts` would pin the new ones). New runs replay byte for byte against reports produced by this code. The published blog data `frontend/public/data/weighting-comparison.json` and `regime-eq-comparison.json` are not regenerated; regenerating them would move numbers by up to 1.2e-12 relative with no discrete change. The SDK release notes (D77 (3)) say which methodology a tag computes, and a tag with this change states that earlier payloads replay up to rounding.

**Why.** The published numbers should be the exact result of the published inputs, not of a particular summation order. The plain loops were accurate to a few ulps on these data, so no report moved materially, but they made a zero variance nonzero, which turned a constant return into a Sharpe of 4e14, and they made the backtest depend on the order of additions. Error-free arithmetic fixes both without a tolerance, at no runtime cost on the regime pipeline (a full run takes about 0.65 s, against 1.1 s before, because the fused correlation pass replaced per-pair array building).

**Left alone.** `rollingPercentileRank` and `percentileInWindow` only compare and count. `pctChange`, `pctChangeLag`, `ratio` and the ratio transforms are one rounded operation each. The 1e-9 weight-sum checks in `backtest.ts` and `allocate/` validate input and publish nothing. The allocation engine (`allocate/engine.ts`, `allocate/signals.ts`) sums a handful of percent weights and percentiles; it is outside the compute core and keeps plain sums. Max drawdown is one division per day. A label change can still come from a genuine tie at a bucket edge on other data; none occurs on the fixtures.

**Amendment note (issue 1513, 2026-10-29).** The portfolio optimizers that moved into the SDK follow this arithmetic and fail closed. `src/transform/linalg.ts` (`covarianceMatrix`, `correlationMatrix`, `solveRefined`), `src/allocate/covariance.ts` (`annualCov`, `shrinkToDiagonal`, `shrunkCov`), `src/allocate/optimize.ts` (budgeted ERC, minimum variance, mean-variance, maximum Sharpe and their residuals) and `src/allocate/markowitz.ts` form every sum, dot product and quadratic form compensated and rounded once (`sum2`, `dot2`, `residual2`). Each covariance entry is the correctly rounded exact sample covariance of the doubles. The LU factor of the refined solve is only a preconditioner: each residual is formed on the original system in compensated arithmetic, and the solution is refined to below half an ulp. Every solver returns a certified optimum or throws `UnsupportedError`: a singular matrix, a balanced condition number at or beyond 1/eps, a refinement that stalls above one rounding, a nonpositive risk budget and an ERC budget violation above `ERC_TOL` (4e-15) are refused, never approximated. `tests/linalg.test.ts` and `tests/optimizers.test.ts` check them against exact rationals and grid searches.

---

<a id="d79"></a>
## D79 — The analyst SDK separates supported series from supplementary series, each in its own directory (owner, 2026-10-28)

**Status:** Accepted (owner, 2026-10-28). Items 1 to 3 are the owner's direction. The format and command details in items 4 and 5 are accepted as written, with their implementation in `packages/analyst-sdk/src/input/supplementary.ts`, `src/extract/supplementary.ts`, `bin/supplementary-dir.ts` and `bin/fetch.ts`; the pure reader `openSupplementary(files)` takes an injected `SupplementaryFiles`, and the node:fs side stays in `bin/supplementary-dir.ts`. Specified in `docs/technical/analyst-sdk-requirements.md` sections 1, 2 and 4 and `docs/definitions.md`.

**Decision.**

1. **Supported series are turnkey.** The platform's public API and the csv-backups repo serve many source series cleaned, versioned and formatted for immediate use. They reach the analyst through the local copy (section 3 of the analyst SDK requirements).
2. **Supplementary series fill the gaps.** The platform cannot cover the full history of every asset an analyst may want. The SDK therefore (a) defines a format in which an analyst stores series they fetch elsewhere, so those series work with the SDK's calculations, and (b) ships fetchers for common providers (Yahoo and FRED), so an analyst does not have to write their own.
3. **Two directories.** Supplementary series live in a supplementary directory. It is separate from the directory that holds supported series (the local copy, whether filled from the csv-backups repo or from the API). Neither is inside the other. The SDK refuses a supplementary directory that is, contains or lies inside a local copy. No code merges the two: reading code names the directory for each series.
4. **Format.** One series per file, `<dir>/<provider>/<percent-encoded symbol>.csv`, in the source input contract (`date,series,value`, one source id, dates strictly ascending), with a `<symbol>.manifest.json` sidecar: source id, field, row count, first and last date, SHA-256 of the file, `fetched_at` and `fetched_by`. A reader checks the file against its manifest.
5. **Fetch command.** `bun run fetch --into <dir> [--start] [--end] [--replace] <source id>...` fetches Yahoo and FRED series through `src/extract/http.ts`. `--start` defaults to 2016-01-01, the collection floor proposed for the platform in frontend issue 1514. An existing series is kept unless `--replace` is given.

**Why.** An analyst should get the platform's data with no work, and should not have to write a Yahoo client to study an asset the platform does not carry. Keeping the two kinds of data in separate directories keeps the record clean: a supported series is exactly what csvb wrote, with its vintages, and a supplementary series carries only its own manifest. Mixing them would let a hand-fetched value pass as platform data. The research repo `rosemarys-baby` kept hand-fetched Yahoo closes next to its resolved platform tables; this decision is the general form of separating them.

**Left alone.** The local copy, the fills, csvb and the input file contract are unchanged. The source clients' existing callers keep their behaviour: `fetchFred` gains an optional start, defaulting to the 2010-01-01 it used before.

---

<a id="d80"></a>
## D80 — csvb lives in robotmoney-frontend, and format 1 has one writer and one cut rule (owner direction, 2026-10-26)

**Status:** proposed. Items 1 and 2 are the owner's direction (2026-10-26). The cut rule in item 3 is a default the agent took with issue 1477, and the owner may override it. Built by issue 1477 in `packages/csvb`, `packages/analyst-sdk/src/archive/format1.ts`, `packages/analyst-sdk/src/archive/format1-legacy.ts` and `backend/src/analytics/store/public-archive-store.ts`. Specified in `docs/technical/analytics-requirements.md` sections 4.5 and 4.7, `docs/technical/analyst-sdk-requirements.md` sections 2, 3 and 8, and `docs/definitions.md`.

**Decision.**

1. **Data only in the data repo.** robotmoney/csv-backups holds backups and nothing else. All tooling lives in robotmoney-frontend. csvb is `packages/csvb`, with every command it had. It works on a data checkout named with `--repo`. It refuses to write backups inside a robotmoney-frontend checkout.
2. **One writer and one reader.** One module, `packages/analyst-sdk/src/archive/format1.ts`, defines format 1: the `backup.json` record, file naming, COPY CSV text, part splitting, the table catalog and the backup cut rule. csvb, the public archive routes and the SDK's reader all use it. The SDK never imports csvb; csvb imports the SDK. `scripts/tests/unit/archive-identity-guard.test.ts` fails on a second definition in `backend/src` or `packages/csvb/src`.
3. **One cut rule (default taken).** Both writers cut a backup at each UTC day boundary once it is one settle hour in the past, named `YYYY-MM-DDT000000Z`. Per table, the watermark is the largest id below the first row stamped at or after the boundary. Vintage members are cut by their vintage. A csvb run that finds several sealed boundaries writes one backup per boundary from one snapshot. A revised table's state goes in the newest of those backups.
4. **The legacy junction.** Snapshot-time backups already written stay valid history, byte for byte. Their ids are a closed list in `format1-legacy.ts`. The newest, `2026-10-28T180400Z`, is the junction: one extra cut point with its own id and baked per-table watermarks. It is not a chain restart. The API keeps serving every earlier day-cut backup unchanged. Once its chain reaches past the junction, it also serves the junction backup, which continues from the preceding day cut and ends at the baked watermarks. Both writers then cut the next day from the junction. A repo clone and an API increment therefore join at the junction id. A database whose ids all lie below the junction watermarks is cut by day alone.
5. **Same bytes.** For the same committed state and backup id, csvb and the API write byte-identical uncompressed data archives (D72 (4)). `backend/tests/csvb-api-archive-parity.test.ts` checks this.

**Why.** Before this, format 1 had two independent writers. csvb named a backup by its replica snapshot time. The archive store re-implemented csvb's encoding and naming and cut one backup per UTC day. The two chains never met, so the default fill (clone the repo, then fetch the increment from the API) could not join. One module, one cut rule and one junction make the two fills produce the same local copy.

**Left alone.** No archive in robotmoney/csv-backups is rewritten, renamed or re-cut. Deleting the old tool source from that repo is a data-repo change made after this ships. The API still serves no revision archives (analytics requirements section 4.6), no run events and no parity observations. `csvb backup --source api` and `csvb inputs` stay a follow-up (issue 1436).

---

<a id="d81"></a>
## D81 — A content-only web change ships on its own release line: `web/releases-A.B.x`, `web-vA.B.C` tags and `bun run release:web` (refines D54 and D70; owner, 2026-11-04)

**Status:** Accepted 2026-11-04. Specified in `docs/technical/release-runbooks.md` section 12. Built by issue 1561: `scripts/release/runbooks/web-content.yaml`, `scripts/release/web-release.ts` and `web-release-lib.ts`, the tag guard (`.github/workflows/web-tag-guard.yml`, logic in `scripts/check-web-tag.ts`) and the `web/releases-*` push trigger in `web-client.yml`.

**Decision.**

1. **Eligibility.** A release is content-only when its tree differs from the commit production's API runs only inside `WEB_CONTENT_PATHS` (`scripts/lib/website-release.ts`): `frontend/` and the site build scripts with every relative import they reach. The site build scripts count as content. Any other path makes it a platform release, shipped by `bun run release:run`.
2. **No stage pass.** A web content release needs no stage rehearsal, no QA branch and no rc tag. The platform tag production runs does not advance.
3. **Branch.** It ships from `web/releases-A.B.x`, A.B from `frontend/package.json`. The runner cherry-picks the main commits the operator names (`--commit`, repeatable, in order) onto it and pushes it as a fast-forward with no pull request. A missing branch is created at the platform tag production runs, or at the last web tag on top of it.
4. **Tag.** A release is the annotated tag `web-vA.B.C`, cut before the deploy. Its version equals `frontend/package.json`'s and is above every other web tag. It is never moved or deleted, even when the deploy rolls back: the fix ships as `web-vA.B.(C+1)`.
5. **Deploy.** The runner deploys from its own host checkout (`{home}/rm-web`) with `bun smoke:web`. It writes no database row, runs no migration and restarts no `api` or worker container. A live check of `/version.json`, every sitemap route, the container ids and `/api/version` follows; a failure runs `bun smoke:web --rollback`.
6. **Version.** `/version.json` keeps reporting the web client's version and commit.

**Why.** A copy, image or style edit shipped only through the full platform runbook: QA branch, lockfile refresh, stage dump and rehearsal, rc tag, preflight, backup, migrate, rolling boot and soak. None of that guards a change that touches no backend path. D54 already made the site its own release unit and built `bun smoke:web`; this gives it a release line with a deterministic eligibility check, its own tag namespace and a short runner.

**Amendment (issue 1603, 2026-11-10).** (3) The runner cherry-picks the `WEB_CONTENT_PATHS` part of each named main commit and its test paths under `scripts/tests/`. Tests ride along because they deploy nothing and the web client's gate runs them (`frontend/test/unit.list` names files under `scripts/tests/unit`). Other test directories count as runtime (`backend/tests/fixtures/regime/*` is seed data the backend image reads). It leaves out a path only when the content cannot depend on it: a doc, or a comment-only edit of a JS/TS file (identical transpiled output, macros disabled). Any other path outside `WEB_CONTENT_PATHS` refuses the release, and every carried or left-out path is listed in the run log and the release notes. (1) now reads: the tree differs from production's API commit only inside `WEB_CONTENT_PATHS` and `scripts/tests/`, so production's backend source is byte-identical to what it runs. A missing branch starts at the eligibility base (the commit production's API runs, or the last web tag on it), not at a platform tag. W03 also requires an `e2e-web.yml` run at the release commit, the one run that checks the content against production's backend. The release tree carries production's workflow files, whose `e2e-web.yml` has no `web/releases-*` push trigger, so the runner dispatches it (`workflow_dispatch`), and W01 refuses when the tree's workflows cannot run W03 or W05. Section 12 holds the full rule.

**Amendment (live check, 2026-11-11).** (5) The live check proves each change is served, not only that the site answers. W11 also compares the sha256 of every changed file the site serves, fetched from the public origin past any cache, with the copy in the host's `web/current` (the assembled site, not git: assembly stamps and prerenders); a file the release removes must be absent. Changed paths the site does not serve are skipped and listed. A mismatch fails the check and rolls the site back. W01 refuses when the host's `web/current` is absent, since after the switch production would have no rollback target. Section 12 holds the full rule.

**Amendment (stage QA, owner, 2026-11-11).** This reverses (2) "no stage pass". The owner: "You already have the stage machine for doing QA as we do in the kitchen sink. Why would you use a different method when a good one exists?" A web content release now runs on the kitchen-sink stage target before any production step writes. W04-stage-up brings the stage target up at production's running commit from a fresh production dump (`stage-target.ts dump` and `up --dump newest --replace`, the kitchen sink's Q02 and Q03). W05-stage-deploy deploys the release commit there with the same `bun run smoke:web` W10 runs on production. W06-stage-check runs W11's live check (version.json, the served bytes, the sitemap, an unchanged api) against the stage origin, records the pass for the release commit and tears the stage target down. No step from W07-tag on writes without that record for the same commit. The runbook now has twelve steps (the earlier W04 to W09 are W07 to W12). Nothing in it needs a root step. Section 12 holds the full rule.

**Amendment (2026-11-13, issue 1631) — the release is a signed bundle.**

**Status:** proposed. Drafted by the agent with issue 1631 (pr 1643); the owner accepts it.

(5) now reads: the runner builds, signs and publishes one bundle for the tag
(`robotmoney-web-<version>-<commit>.tar.gz` with its `.sha256` digest and `.sha256.sig`
signature, on the tag's GitHub release), and deploys it from the control machine with
`bun smoke:web --host <host> --bundle <it> --server-image robotmoney-website-server:<instance>`,
the immutable image swap of [web-serving-architecture.md](technical/web-serving-architecture.md)
§4 and §5. It no longer deploys from a host checkout into `web/current`. Production
refuses a bundle whose digest is not the one the stage run passed. The live check reads
the served bytes against the bundle's manifest, not against `web/current`. A failure runs
`bun smoke:web --rollback`, which starts the one previous image, or on a host's first
rollout the stopped nginx container the first swap kept. The rest of the decision and
its amendments stand.

---

<a id="d82"></a>

**Amendment (version on the release branch, owner, 2026-11-20).** (3) and (4): a new web version is
set on `web/releases-A.B.x` itself, never by a `main` PR first. The owner: "this should not require a
PR, you should have made this change on the QA branch and only later backported the version number
onto main." `bun run release:web --version A.B.C` adds one commit on the release branch that sets
`frontend/package.json`'s version. The version reaches `main` by a backport PR after the release
(release-runbooks.md §12).

**Amendment (a web version inside a kitchen-sink release, owner, 2026-11-30, issue 1783).** One release must be
able to carry the platform and new web content together: a page that reads a new backend route cannot ship
through `bun run release:web`, whose eligibility rule refuses any backend path. v0.11.0's cutover showed the gap:
its scope mapped site PRs to Q24-site, C12-site kept the serving `web-v0.3.0`, and C14-verify-version failed on a
`/version.json` that named the web commit. A platform release runbook now declares `web: release | serving`
(absent: `serving`), beside `breaking:`, and both values keep the same step list and hash. Under `web: release`
the kitchen-sink template's `webRelease` steps run and Q24-site and C12-site are skipped: Q13a/P08a-site-bundle
builds and signs the bundle at the QA commit (production builds nothing and takes only the stage-passed digest),
C06a-web-tag creates `web/releases-A.B.x` and pushes `web-vA.B.C` at the rc commit at the cutover's start,
Q24b/C12b-site-bundle-deploy swaps the bundle in with `bun smoke:web`, Q24c/C12c-site-check runs the live check's
checks 1 to 5 and rolls back on a failure, and C12d-web-release publishes the GitHub release, never latest. The web
version is `frontend/package.json`'s at the QA commit, set by one commit on the QA branch, above every `web-v*` tag,
on a new web line. It reaches `main` with the QA branch's backport after the cutover; there is no W13. Under
`web: serving` Q26/C14-verify-version accepts the commit of the tag `web-v<served version>`. `bun run release:web`
is unchanged; its base rule picks the new tag, which sits on the commit production's API runs, so the next
content-only release is `web-vA.B.(C+1)` on that line (release-runbooks.md §5 and §12,
web-serving-architecture.md §5.1 and §5.3).

## D82 — One named exception to D75: the csvb-backup container reads the read replica as rm_readonly through a file (amends D75; cites D72, D80, D47; owner, 2026-11-11)

**Status:** Accepted 2026-11-11 (owner). Built by issue 1608: `packages/csvb/src/serve.ts`, `packages/csvb/Dockerfile`, the `csvb-backup` service in `docker-compose.yml`. Specified in `docs/technical/smoke-production-spec.md` section 3.

**Decision.**

1. **One exemption.** [D75](#d75) says no service other than `api` holds a database credential. It keeps saying so, with one named exception: `csvb-backup`, the container that takes the archive backups on a schedule. The exception is limited to an `rm_readonly` password read from a file on the read replica. It is not a database URL, a `DATABASE_URL` or `PG*` key, a pool setting or another role's password. The environment of the container holds none of those. The guard test `scripts/tests/integration/no-db-credential-outside-api-compose-config.test.ts` lists `csvb-backup` in `EXEMPT` with this reason, and a second service with a database key is still a finding.
2. **Why the exception, and not the API.** A backup reads every row of the append-only tables once a day. The public archive API is a different source and stays issue 1436. [D72](#d72) makes the archive the public audit trail, and a stale archive is a silent loss of it. A human running `csvb backup` by hand on stage-2 stopped being enough: on 2026-11-11 the repo was 14 day cuts behind.
3. **File credentials ([D47](#d47)).** The container has one read-only mount, its own directory in the instance's state directory, holding `replica.env` (the connection tokens and the `rm_readonly` line only) and `push-key` (a GitHub deploy key with write access to robotmoney/csv-backups only). csvb refuses a `replica.env` that holds an `rm_owner`, `rm_app` or `doadmin` line. Production's `~/.env` names the primary in `host`, and csvb refuses a primary, so `~/.env` gains the key `replica_host` and preflight check 4 allows it. The boot writes `replica.env` with that host. No Docker socket, no API token, no model key, no signing key.
4. **Data only in the data repo ([D80](#d80) item 1).** The image copies only `packages/csvb` and `packages/analyst-sdk`. The container never runs anything from the csv-backups clone. It stages and commits only `csv/**` there and pushes as a fast-forward, never with force.
5. **Optional and non-gating (owner, 2026-11-11).** `csvb-backup` is not in the stack's service lists (`FULL_SERVICES`, `ROLLING_ORDER`), so no `up --wait`, rolling replace, readiness check, preflight or release boot waits on it, and no service lists it in `depends_on`. It lists no dependency either: it starts and idles without the api. `up()` starts it best-effort after the stack is up, and a failed start is a log line. Its health, failure or absence never fails `bun smoke`, a release boot or a rollout. A missing `replica.env` or `push-key` is an idle, healthy state. A failed backup, verify or push is caught inside the loop, leaves the clone clean and is retried at the next wake after a bounded, doubling wait (never under 60 seconds), so the container never exits non-zero for a backup failure and never loops tightly. Wakes never overlap (a lock file). It cannot overload the database: replica only, one connection, a statement timeout, a 250 ms pause between pages and a time budget per wake, and it shares no pool or connection with the api, swarm agents or the pipeline worker. Its limits are `mem_limit: 4g` and `cpus: 1`.
6. **Defaults the owner may veto.** Wake hourly. Stale after 3 days. `--max-rss-mb 3000` with `mem_limit: 4g`. The stale alarm is the container's health state and a line in `bun smoke:status`, not an admin-overview alert, because the container holds no API token.

**Left alone.** Every other service keeps D75 unchanged. `csvb backup --source api` and `csvb inputs` stay issue 1436. No existing archive is rewritten.

---

<a id="d83"></a>
## D83 — Every published report is frozen: a day shows the figure published that day, never a later recomputation, selected at read time from the frozen ledger (applies D73's rule to `GET /api/dashboards/regime-snapshots`; records PD10's intent; owner, 2026-10-20 and 2026-11-14)

**Status:** Accepted 2026-10-20 (owner, comment on issue 1182). Built by issue 1182 on the read path only (owner, 2026-11-14: no migration). `backend/src/analytics/cutover/ledger-current.ts` (the selection), `backend/src/analytics/report/projections.ts` (the endpoints), `backend/src/api/routes/swarm.ts` (the provider door). Run semantics in [`docs/technical/regime-engine.md` §8.1](technical/regime-engine.md#81-run-semantics-as-of-forward-fill-replay).

**Decision.**

1. **The rule.** Every report we publish, regime included, is published and frozen. A published figure is never revised because data changed. This is the intent of PD10 (`regime-engine.md` §11.8), which until now had no entry here.
2. **No migration.** The frozen ledger (`analytics_output_snapshots`, append-only since #987) already holds every run's output. The published figure is selected from it when a reader asks. Nothing is rewritten, no table or trigger is added, and no production data is repaired. `regime_snapshots` and `research_signals` keep their writers (the newest run's rows win there) and are no longer what readers are served for a past day. A first build that repaired the table and added guard triggers in a migration (PR 1417) was rejected by the owner and reverted (PR 1645).
3. **A day's published figure (choice 1a).** The published figure of day D is the D row of the last artifact written during D (UTC, by `analytics_output_snapshots.created_at`) that carries it. While D is the current day it updates with each run. Once D is over it never changes. A day nothing published during the day is published by the first artifact written after it that carries it (a late run, such as the first run after the 2026-09-28 outage, or a replay of issue 1162), and frozen from then on. The run's `source_label` plays no part, so a replay publishes a day exactly when no live run did, and nothing later replaces it.
4. **The published line only (choice 2a).** `GET /api/dashboards/regime-snapshots` serves the published figure of every day, in both read modes. A run still computes the whole history, and that recomputation stays in its frozen artifact. If it is ever shown, it is a separate, labelled view, never the main line. `regime_snapshots` is read only on a database where no run has published anything.
5. **Days before the ledger start (choice 3).** For regime, the ledger starts on the as-of day of the first regime artifact that carries rows (2026-09-21 on production). From then on only a run's own as-of row publishes a day. The days before it have no frozen record of their original publication. They are served from that first artifact, as they were served when the ledger began. That is a reconstruction, not the original publications, and it never changes afterwards.
6. **A day with no publication (choice 4a).** A day from the ledger start that no run with that as-of day published is a gap (2026-09-29 on production). Another run's recomputation never fills it.
7. **Corrections (choice 5).** A correction of a published figure, such as for the 2026-09-26/27 database incident, is never automatic. If one is wanted it is an explicit, recorded act (PD10's publish workflow, not built), and the chart says the figure was corrected.
8. **Research signals.** The same rule holds for research signals: `GET /api/dashboards/research-signals/:key` serves the latest day's published payload, in both read modes.
9. **Cost.** The selection reads artifact metadata only (run, as-of day, the day written, the checksum, and migration 0123's `natural_keys`). A payload is parsed only for a row the process has not cached. Cached facts are about immutable artifacts, keyed by checksum, so the cache never serves a stale selection. When `natural_keys` is NULL (a payload Postgres could not index), the payload itself decides what the artifact carries; it is never taken as publishing nothing.
10. **The provider door.** `POST /api/swarm/regime` refuses with 409, and writes nothing, any day the selection publishes (folded-in issue 999).
11. **Parity.** The parity sweep still compares the compatibility tables with their own semantics (the newest artifact wins), now on every regime column (folded-in issue 995), with a settle window for raw history (folded-in issue 1004). It checks the dual write, not what readers are served.

**Why.** Readers of the regime page, the site's SEO data and the public API saw past figures move with every run: on the production replica every day from 2026-09-21 to 2026-10-04 served the newest run's recomputation, 2026-09-26 and 2026-09-27 were published `risk_on` (0.6174, 0.5777) and later served `neutral`, and `regime_snapshots` was rewritten 318,392 times in two weeks. An analyst can check a published regime only against the figure as it was published ([D73](#d73)).

**Rejected.** Showing a later run's recomputation of a day with no run (choice 4b): it is a later recomputation and breaks the rule. Making each day's first run its publication (choice 1b): it is often computed before that day's data arrived. Repairing `regime_snapshots` and guarding it with triggers in a migration (PR 1417): fixing how past runs are displayed must not need a migration, and the ledger already holds what is needed.

**Left alone.** The regime methodology. The run artifacts and reports, which were already frozen (#986, #987). The compatibility tables and their writers. History readers already saw is not rewritten: the format 1 backups keep it as it was.

**Amended by [D84](#d84) (issue 1652).** The served regime history is one methodology end to end: only artifacts of the newest artifact's methodology version publish, so a methodology change restates the served history once, from that version's first run.

<a id="d84"></a>

## D84 — Regime methodology `v4`: the label is cut on the composite, not on a second ranking of it (amends D83; issue 1652 decisions, 2026-11-17; tag amended by D88)

**Status:** Accepted 2026-11-17 (the Decisions of issue 1652, from the 17 Nov sync). Built by issue 1652. `packages/analyst-sdk/src/analyze/compute.ts` (`computeRegime`, `regimeLabels`), `packages/analyst-sdk/src/analyze/regime-versions.ts`, `packages/analyst-sdk/src/run.ts` (`runRegime`'s `version`), `packages/analyst-sdk/src/allocate/signals.ts`, `backend/src/analytics/index.ts` (`runAnalytics`'s `regimeVersion`), `backend/src/analytics/cutover/ledger-current.ts` (one method served). Methodology in [`docs/technical/regime-engine.md` §5](technical/regime-engine.md#5-panel--composite--bucketing--smoothing).

**Decision.**

1. **The cut.** The regime label is `bucketFn` applied to the composite itself (0.33 / 0.67). Each panel label (macro, on-chain, factor) is cut on its own panel index. The composite and the panel indices are not ranked a second time before the cut.
2. **Smoothing.** The 5-day confirmation and the 2σ fast switch of `smoothRegimes` act on the series the label is cut on: the composite for the regime label, the panel index for a panel label.
3. **Readers of the label.** The backtest strategies read that label. The model portfolio's `composite` signal reads the composite and a panel signal its panel index. `compositePercentile` and the panel percentiles stay in the SDK output and the dashboards DTO as information only.
4. **The version tag.** The change is methodology `v4` (`CURRENT_REGIME_VERSION`). It was tagged `v5` until [D88](#d88), which renamed it so tags stay consecutive. The frozen, versioned publication model (`regime-engine.md` §11.8.3, PD10) takes the next unused tag when it is built.
5. **Replay.** `runRegime` (`version`) and `runAnalytics` (`regimeVersion`) compute a given version. A run stamped `v3` takes the rank-then-cut path and replays exactly as it published.
6. **One method served.** Every row of the served regime history carries one methodology version (D83 amended above). The first `v4` run restates the history once.
7. **Cut-offs.** 0.33 / 0.67 stay. A retune is a separate change.
8. **The lookback (issue 1659).** It stamps the same `v4` tag, so history restates once. No release tag is cut with one of the two merged and the other not.

**Why.** The composite is already a normalized number, a mean of weighted means of percentile ranks. Ranking it again against its own trailing three years stretched a mild reading into an extreme one in a flat period: on 17 Nov the composite was 0.37, its rank the 3rd percentile, and the label risk-off. On 1,624 of 3,108 served days the composite sat between the cut-offs while the label was not neutral. The second ranking was in the original engine's first commit and the vendored reference; the port was faithful, the method changes.

**Rejected.** Keeping the second ranking with a shorter lookback: it still re-normalizes a normalized number. Tagging the change `v5` to keep `v4` reserved for the publication model: chosen at first, then reversed by D88.

**Left alone.** The cut-off values. The indicator ranks, weights, panel indices and composite. The vendored reference and the originals, which stay `v3` and are compared under `v3`.

---

<a id="d85"></a>
## D85 — Fill policy, day rule and per-source day close are declared parameters whose shipped values reproduce today (SDK tooling; issue 1655)

**Decision.**

1. **Fill policy.** Each registry indicator carries a required `fill` (`none`, `forward` with `maxAgeDays`, or `zero`) and a `fillReason`, replacing `align`. The SDK has no default: a missing or malformed policy is a definition error naming the indicator. `prepareRegimeInputs` applies it to the transformed series with the mask `computeRegime` applies with the global cap; `computeRegime` keeps its `ages` and `maxForwardFillDays` arguments. Declared: `forward` with `MAX_FORWARD_FILL_DAYS` (120) for every indicator.
2. **Day rule.** A day is complete when every started indicator has a real observation or a value its policy allows. `DAY_RULE` is `score-newest` (score the day given, or the newest row, as before) or `require-complete` (score the latest complete day; an explicit incomplete day is a typed `IncompleteDay` in the SDK and fails the whole worker run, persisting nothing). Declared: `score-newest`. `runRegime` takes `dayRule` to try the other.
3. **Day close per source.** `SOURCE_DAY_CLOSE` is `accept-partial` (keep the partial row for the run's UTC date) or `drop-unclosed` (drop rows dated on or after it), the latter supported for DefiLlama and Coin Metrics only, checked at module load. Declared: `accept-partial` for every source.

This is SDK tooling, not a methodology change: with every parameter at its declared value, every report, the golden and every published-run replay are byte-identical. Each other value (which series are `none` or `forward` and for how long, `require-complete`, `drop-unclosed`) is the quant analyst's choice, recorded in the research issue on v5 methodology parameter choices (1673) and landed in its own diff, which owns its methodology version and golden regeneration.

**Why.** A day's figure moved with the time of the run because three behaviours were fixed in code with nobody deciding them per series or per source: the global forward-fill, scoring a day whose inputs had not all arrived, and accepting a source's partial current day. Declaring each one makes the choice a one-line, reviewed edit.

**Rejected.** Shipping the analyst's values with the tooling: that would change published figures in a tooling change. Supporting `drop-unclosed` for every source: GeckoTerminal stamps `NEW_TOKENS` with the poll day, so it would discard every new row.

**Enforced by** `packages/analyst-sdk/tests/fill-policy.test.ts`, `packages/analyst-sdk/tests/complete-day.test.ts`, `backend/tests/analytics-incomplete-day.test.ts`, `backend/tests/forward-fill-cap.test.ts`, `packages/analyst-sdk/tests/report-parity.test.ts`, `backend/tests/regime-replay-published.test.ts` and `scripts/tests/unit/regime-indicator-glossary-links.test.ts`. Run semantics in [`docs/technical/regime-engine.md` §8.1](technical/regime-engine.md#81-run-semantics-as-of-forward-fill-replay).

---

<a id="d86"></a>
## D86 — Digest scheme `derivation-v2`: the judge digest reads the regime composite, not its percentile (follows D44 and D84; issue 1660)

**Status:** proposed. Drafted by the agent with issue 1660 (pr 1685); the owner accepts it.

**Decision.**

1. **What members and judges are served.** A session aggregated from now on stores `regime_summary.composite_percentile` as `null`, on the latest reading and on every `history` point. `composite`, `regime`, the panel labels and the panel percentiles are unchanged. A session stored earlier keeps its summary byte for byte, and the contract keeps the field as `number | null`.
2. **The text.** The consensus line, the rationale and the disagreement's `what_settles` read the composite ("Regime composite 0.38 (risk_off)."). The text is a function of the stored summary: one stored with a percentile re-derives its old sentence, so the rationale ladder check still reproduces old sessions.
3. **The digest.** `DIGEST_SCHEME` is `derivation-v2`. Under it `regimeComposite` is `regimeSummary.composite`, or `null`. Under `derivation-v1` it stays `regimeSummary.composite_percentile`. `canonicalizeDigestInputs(input, scheme)` takes the scheme and throws on one it does not know.
4. **Who uses which scheme.** `submitJudgement` checks a claimed digest under `derivation-v2` only and stamps it on the row; a judge still on the v1 recipe gets `409 inputs_digest_mismatch` and writes nothing. `judge-replay.ts` and the consensus receipt recompute a stored row under the scheme stamped on that row, so a `derivation-v1` row still reproduces. A row that fails under its own scheme is a `mismatch`.
5. **The recipe.** The judge recipe in `frontend/public/skills/swarm-onboarding/SKILL.md` and `frontend/public/views/docs/investment-swarm/participation.html` digests `regimeSummary.composite`.

**Why.** D84 cut the regime label on the composite and left the composite's rank in its trailing three years as information only. The swarm was still told that rank. On 16 Nov the treasury session's consensus read "Regime composite at the 3rd percentile (risk_off)." while the composite was 0.38. With the percentile null on new sessions, a v1 digest would cover a constant, so the digested field moves to the number the swarm reads. D44 already made a scheme bump a recorded marker; this is its first use.

**Rejected.** Keeping `derivation-v1` and digesting a null: the digest would stop covering the regime reading the members were given. Rewriting stored sessions, judgements, receipts or disagreements: the record is append-only.

**Enforced by** `backend/tests/swarm-judge.test.ts`, `backend/tests/swarm-regime-composite.test.ts`, `backend/tests/regime-summary-history.test.ts` and `scripts/tests/unit/swarm-judge-recipe.test.ts`.

---

<a id="d87"></a>
## D87 — The stage target's analytics producer runs hourly from a boot-anchored minute; production is unchanged (issue 1684; owner, 2026-11-18 and 2026-11-19)

**Status:** proposed. Drafted by the agent with issue 1684 (pr 1688); the owner accepts it.

**Decision.** A realistic `bun smoke` boot under `RM_ENV=stage` sets the analytics producer's schedule from the boot's own time: research at minute `m` of every hour, `m` being the boot's minute plus `STAGE_FIRST_TICK_MINUTES` (15) mod 60, and regime 30 minutes after research (`stageProducerCrons` in `scripts/lib/smoke-cadence.ts`, applied by `resolveSmokeEnv`). The first research tick lands about 15 minutes after the boot, so after READY, and a stage resume hours later waits at most an hour. The boot sets a schedule and starts no run: nothing triggers an analytics run by hand, stage included. Production (`RM_ENV=prod`) keeps `0 */3 * * *` and `30 */3 * * *`, and the committed `docker-compose.yml` defaults and the fast smoke cadence are unchanged.

The stage load check (`Q34a-analytics-load`, `scripts/release/analytics-load-check.ts`) reads both crons from the analytics-producer container and waits for the next research slot they name. Its window caps at the earlier of 120 minutes and the next research slot, and the step allows 190 minutes. `regimeCronProblems` in `scripts/release/schedule-parity.ts` accepts production's pair and the stage pair, and nothing else.

**Why.** The owner rule (2026-10-01) is that analytics runs only on its schedule. On production's 3-hourly grid the v0.9.1 stage run sat idle for hours waiting for a tick, and the step allowed 320 minutes. The owner's direction (2026-11-19) is that idle time of that size is unacceptable for a stage check. A schedule anchored to the boot keeps the rule (a scheduled run, never a manual one) and removes the wait.

**Rejected.** A plain hourly cron (`0 * * * *`): the first tick could still land up to an hour after READY. Triggering a run after READY: it breaks the owner rule. Changing production's cadence: out of scope, and production's load is what the check models.

**Enforced by** `scripts/tests/unit/smoke-env.test.ts`, `scripts/tests/unit/analytics-load-check.test.ts`, `scripts/tests/unit/schedule-parity.test.ts` and `scripts/tests/unit/release-runbook.test.ts`. Policy in [`docs/technical/release-runbooks.md` §4.4](technical/release-runbooks.md#44-stage-qa).

---

<a id="d88"></a>
## D88 — The label-cut methodology is `v4`; methodology tags stay consecutive (amends D84; owner, 2026-11-20)

**Status:** Accepted 2026-11-20 (owner). `packages/analyst-sdk/src/analyze/regime-versions.ts` (`REGIME_VERSIONS`, `CURRENT_REGIME_VERSION`), `packages/analyst-sdk/tests/regime-versions.test.ts`. Methodology in [`docs/technical/regime-engine.md` §11.8.3](technical/regime-engine.md).

**Decision.**

1. **The rename.** The methodology of D84 (the label cut on the composite, issue 1652) is `v4`. It was tagged `v5` in code before this decision.
2. **Consecutive tags.** Methodology tags in the database increase by one with no gaps: `v3`, then `v4`. `REGIME_VERSIONS` lists them in order and `CURRENT_REGIME_VERSION` is its last entry.
3. **No reservation.** The frozen, versioned publication model (`regime-engine.md` §11.8.3, PD10) no longer holds `v4`. It takes the next unused tag when it is built.
4. **No migration.** Production has only ever stored `v3`, so no stored row carries `v5` and none is rewritten.

**Why.** A gap in the stored tags reads as a lost methodology. A tag reserved for unbuilt work forced that gap.

**Rejected.** Keeping `v5` and leaving `v4` reserved: the database would hold `v3` then `v5`.

## D89 — The regime composite is the 1/n mean of every included panel; factor is included (issue 1708; owner, 2026-11-20)

**Status:** Accepted 2026-11-20 (owner). `packages/analyst-sdk/src/analyze/indicators.ts` (`PANEL_MEMBERSHIP`, `PANELS`, `ALL_PANELS`), `packages/analyst-sdk/src/run.ts`, `backend/src/analytics/index.ts`. Methodology in [`docs/technical/regime-engine.md` §2](technical/regime-engine.md).

**Decision.**

1. **Membership registry.** `PANEL_MEMBERSHIP` marks each panel `included` or `excluded`. `PANELS` is the included set. `ALL_PANELS` is every panel. No runtime analytics code lists panels literally (the published `regime-eq-comparison.ts` keeps its explicit lists).
2. **Composite.** The composite is the naive 1/n mean of the included panel indices finite that day. Nothing assumes two or three panels.
3. **Factor included.** Macro, onchain and factor are all included, one third each.
4. **Excluded panels.** An excluded panel is still computed and shown, for display only.
5. **Tag and data.** The methodology tag stays `v4` (D88): `v4` was never released, so no stored `v4` row exists. No migration, and no stored row is rewritten.
6. **Originals.** The frozen originals are never regenerated. Tests replay them with the two-panel set passed explicitly (`panels` option, CLI `--panels`).

**Why.** On 2026-11-20 the two-panel composite fell below 0.33 (risk-off) while the three-panel composite stayed neutral at 0.39. Factor was fetched, stored and shown, yet had no say in the label.

**Rejected.** Per-panel weights other than 1/n. A new methodology tag.

## D90 — Forward statistics are display only, and no model acts before its training cutoff (issue 1742; code review lucky-weight-invariant R1, R2, R4, R5)

**Status:** Accepted for implementation 2026-11-24. `packages/analyst-sdk/src/analyze/correlations.ts`, `scripts/tests/unit/analyst-sdk-purity.test.ts`, `backend/src/swarm/model-cutoff.ts`, `backend/src/swarm/judge-model-policy.ts`.

**Decision.**

1. **Forward statistics are display only.** Every forward correlation cell carries `n_eff = floor(n / horizon days)` beside `n`, because the forward windows overlap. No module under `packages/analyst-sdk/src/allocate` or `backend/src/swarm` imports `analyze/correlations.ts` or its backend shim. A unit test enforces it.
2. **No model acts before its cutoff.** Opening a session or publishing a brief whose date is before the configured judge model's training cutoff fails with `SessionBeforeModelCutoffError`. A model with no declared cutoff is refused for any date before today. A session dated today passes.
3. **Cutoff values.** Where a provider's cutoff is not recorded, the value is the date the registry first verified the model (2026-07-28), a safe upper bound.
4. **Findings.** The brief and judge input fields are listed in `docs/technical/regime-engine.md` section 12. The fields not cut at the session date are findings, each fixed by its own issue.

**Why.** A model asked to act as of a date before its cutoff already knows what happened next. Overlapping windows overstate the independent sample.

**Rejected.** A historical committee replay. An as-of parameter on the session entry points. Backfilling `n_eff` into stored rows.

**Amendment (one cutoff date per model family, 2026-12-22, issue 1974).** **Status:** proposed. Drafted by the agent, not decided by the owner. It changes item 3, whose accepted text above stays as the record. Where a provider's cutoff is not recorded, the value is the date the registry first verified the newest member of the model's family, a safe upper bound for every member. For the claude family that date is 2026-12-22, when `claude-sonnet-5-6` was verified. So a session dated before 2026-12-22 is refused for every claude model in the table, the older ones included. For every other family the date is 2026-07-28. The deepseek family is a known exception to this rule: `deepseek-v4.1-flash` entered the registry on 2026-10-05, in place of `deepseek-v4-flash`, and the family's date stays 2026-07-28. So a session dated from 2026-07-28 to 2026-10-04 is not refused for that model. The dates are `MODEL_CUTOFF_DATES` in `backend/src/swarm/judge-model-policy.ts`, equal to each family's `cutoff` in `scripts/lib/model-registry.ts`.


## D91 — Panel weights follow a fixed refresh calendar, never the run's last day (issue 1739; owner, 2026-11-23)

Panel weights refit every 21 days on a fixed calendar anchored at 2018-01-01. A day's weights are the fit from the latest refresh date on or before it. No step of the pipeline may depend on the run's end date: any run containing day t produces the same row t. Methodology v4 is changed in place (`refitOnLastDay: false`, `REGIME_WEIGHT_REFRESH`); v3 keeps its last-day refit and replays byte for byte. The latest snapshot row carries `weightFitDate`. The 21-day interval and the fit itself are unchanged.

**Why.** The last-day refit gave a day different weights depending on whether it was the newest day of the run, so full-run series were hybrids no single day produced. Design: `docs/code-review/20261123T195613Z-lucky-weight-invariant/` (branch `docs/lucky-weight-invariant`).

**Rejected.** A new methodology tag. A daily refit (a separate method change).

## D92 — Every source value is read by knowledge time: from the day it was published, at the version known then (issue 1733)

**Status:** Accepted for implementation 2026-11-24. `packages/analyst-sdk/src/transform/knowledge-time.ts`, `packages/analyst-sdk/src/analyze/indicators.ts` (`publication`), `packages/analyst-sdk/src/analyze/research-signals.ts`, `packages/analyst-sdk/src/prepare.ts`, `backend/src/analytics/store/run-ledger-store.ts` (`loadCommittedInputs`). Methodology in [`docs/technical/regime-engine.md` §8.1.2](technical/regime-engine.md).

**Decision.**

1. **Publication rule required.** Every registry indicator and research input declares when its source publishes a period's value. The loader throws `PublicationRuleError` naming a series without one. Stored rows keep their period dates; the rule re-dates them at read time.
2. **Versions.** A computation for day t reads, per series, the newest period known by t at its newest version known by t. A revision of an older period never reaches back. A value fetched before its UTC day ends is provisional; the full-day value is a revision known the next day.
3. **Ledger read.** A run for an as-of day before its own UTC date reads the ledger version known by the end of that day, else the first-known version. A run for its own date reads the heads, unchanged.
4. **Raw closes.** The six equity ratios read raw-close legs. Ingestion still stores all eight ratios, which `v3` reads.
5. **Tag.** `v4` is corrected in place (`REGIME_KNOWLEDGE_TIME`): it was never released (D88, D91). `v3` keeps period dates and adjusted stored ratios and replays byte for byte. No migration, no stored row rewritten, no frozen report or past label restated.

**Why.** An audit found slow-release series stamped with the period they describe, then forward-filled, so history showed them up to five months before release; later revisions and dividend back-adjustment reached past days. Every replay, trailing window, backtest and as-of label was biased.

**Rejected.** Re-stamping stored rows at extraction (a migration of the stored floor). A new methodology tag.

## D93 — Windows count observation days, and a missing panel makes a missing composite (issue 1741; amends D89 item 2; code review lucky-weight-invariant P2, T1, A2, A7)

**Status:** Accepted for implementation 2026-11-24. `packages/analyst-sdk/src/prepare.ts`, `packages/analyst-sdk/src/analyze/compute.ts`, `packages/analyst-sdk/src/analyze/indicators.ts` (`calendar`), `packages/analyst-sdk/src/analyze/regime-versions.ts` (`REGIME_OBSERVATION_WINDOWS`, `REGIME_MISSING_PANEL`), `packages/analyst-sdk/src/transform/math.ts`. Methodology in [`docs/technical/regime-engine.md` §3 to §6](technical/regime-engine.md).

**Decision.**

1. **Calendar required.** Every registry indicator declares `calendar`: `daily` (24/7), `exchange` (business or trading days) or `periodic` (weekly or monthly release). The loader throws `CalendarError` naming a row without a valid value. `prepareRegimeInputs` returns `carried`, true where the fill age is above 0.
2. **Observation days.** An `exchange` series is transformed, ranked and correlated over its own real observations, each counted once. The result is placed on the calendar axis: a closed day takes the transform and the rank of the last real observation, within the fill policy. Window lengths stay in calendar days. The 30 and 60 observation floors count real observations.
3. **Unchanged.** `daily` and `periodic` series, and every `v3` run. A `periodic` series keeps counting its carried rows: a weekly or monthly release is repeated an equal number of times, so it has no Friday-style tilt, and skipping carried rows would zero `SHILLER_CAPE` and isolate `ICSA`. Another cadence rule for periodic series is a method choice for issue 1673.
4. **Missing panel (amends D89 item 2).** The composite is NaN, and its label null, on a day any included panel has no index. It no longer re-bases onto the panels that are finite. `v3` keeps the re-based mean.
5. **Tag.** `v4` is corrected in place (`REGIME_OBSERVATION_WINDOWS`, `REGIME_MISSING_PANEL`): it was never released (D88, D91, D92). No migration, no stored row rewritten, no frozen report or past label restated. The diff of the SDK fixture history is `packages/analyst-sdk/tests/golden/regime-diff-1741.json`.

**Why.** `prepareRegimeInputs` forward-filled each series, then transformed it: `SPX_TREND` covered about 36 and 143 trading days and counted each Friday close three times. Ranks and correlations leaned toward Friday values and pulled equity-versus-crypto correlations toward zero. A missing panel re-based the composite with no market cause.

**Rejected.** One cadence rule for periodic series (issue 1673). A new methodology tag.

## D94 — A backtest result is one a real strategy could have achieved (issue 1734)

**Status:** Accepted for implementation 2026-11-24. `packages/analyst-sdk/src/analyze/backtest.ts`, `packages/analyst-sdk/src/analyze/regime-versions.ts` (`REGIME_ADOPTION_DATE`), `packages/analyst-sdk/src/analyze/weighting-comparison.ts`, `packages/analyst-sdk/src/analyze/regime-eq-comparison.ts`, `docs/technical/analytics-requirements.md` section 5.

**Decision.**

1. **Execution lag.** A target set at a day's close trades at the close of the next session at the earliest (`lagSessions`, default 1). The allocation path already lagged its as-of day, so `markowitzBacktest` simulates its schedules with `lagSessions` 0.
2. **Market calendars.** A trade that changes an asset's weight waits for that asset's next open day (`calendars`; default `observed`: the dates its own series has a value). A mixed book waits for every leg it changes. The reference backtest declares ETH `continuous` and the S&P 500 `observed`.
3. **Adoption date.** Every methodology version declares the day it was adopted (`REGIME_ADOPTION_DATE`: v3 2026-07-01, v4 2026-11-17). The loader (`adoptionDate`) throws `AdoptionDateError` for a version without one. `BACKTEST_IN_SAMPLE_END` is the current version's adoption date, no longer a fixed 2024-01-31.
4. **Labelled samples.** Every backtest line and every line of both research comparisons reports an `in_sample` block (up to and including the adoption date) and an `out_of_sample` block (after it).
5. **Sharpe.** Daily post-cost returns minus that day's cash return. An all-cash portfolio scores 0. The research comparisons use the same rule over their constant cash rate.
6. **Cash basis.** DTB3 is a discount quote. Both simulators convert it to a bond-equivalent yield, 365 d / (360 - 91 d), before compounding (finding B5).
7. **Cost per asset.** `costBps` accepts a map of asset id to basis points. A number keeps its meaning and 10 bps stays the default (finding B6).
8. **Daily values.** `periodStats` refuses a value series whose median gap is more than one day (`SparseSeriesError`). Drawdown is measured on daily values (finding B7).
9. **Tag.** `v4` is corrected in place and `v3` is unchanged: this is a reporting rule, so no methodology tag, no migration and no stored row changes. No frozen published report is restated. The research comparisons lag the label by one day but do not model closed markets: they remain research generators.

**Why.** The audit found the backtest traded day i's label at day i's close and earned day i+1's return, traded the S&P 500 at Friday's close on a weekend change, mixed in-sample and out-of-sample years without saying so, and scored Sharpe on pre-cost returns with no risk-free subtraction.

**Rejected.** A legacy switch that keeps same-close execution: the original numbers stay in the frozen reference code only. Restating published reports.

**Amendment (2026-11-30, issue 1791) — the served line's reference backtest follows its version's rules.**

**Status:** Accepted 2026-12-02 (owner, in the v0.12.0 release session, issue 1785). Drafted by the agent with issue 1791 (pr 1792) from the owner's decision of 2026-11-30.

The served line's reference backtest (the backtest on the served as-of row, shown on `/regime`) follows the backtest rules of the served version, `REGIME_BACKTEST_RULES[CURRENT_REGIME_VERSION]`. Since methodology `v5` is served (D96, amended), that is `REGIME_BACKTEST_RULES.v5`, unchanged: a label trades at the close of its own day, every market trades on every axis day, cash earns the T-bill quote read as a yearly yield, the Sharpe ratio is taken on pre-cost daily returns, and the in-sample period ends on 2024-01-31. The `/regime` backtest panel labels it hypothetical, as `/optimizers` labels its curves (D99 item 7). Items 1 to 9 keep applying to `v3` and `v4`, whose rows declare them, and to every backtest that is not a version's reference backtest. Item 3's `BACKTEST_IN_SAMPLE_END` is pinned to the `v4` adoption date, 2026-11-17, so no `v3` or `v4` figure, golden or archive fixture moves.

## D95 — A downstream regime model states each engine rule as an option; every default is the 0.8.0 behaviour (issue 1751)

**Status:** Accepted 2026-12-02 (owner, in the v0.12.0 release session, issue 1785). Drafted by the agent with issue 1751 (pr 1752). `packages/analyst-sdk/src/analyze/backtest.ts`, `packages/analyst-sdk/src/analyze/regime-versions.ts` (`RegimeRules`, `REGIME_RULES`), `packages/analyst-sdk/src/analyze/compute.ts`, `packages/analyst-sdk/src/prepare.ts`, `packages/analyst-sdk/src/run.ts`, `packages/analyst-sdk/src/transform/derived.ts`, `packages/analyst-sdk/src/report/`, `docs/technical/analyst-sdk-requirements.md` section 8.

**Decision.**

1. **Defaults.** Every option below defaults to what analyst-sdk 0.8.0 does. No published figure moves, no golden is regenerated, no methodology tag, migration or stored row changes.
2. **Cash basis (D94 item 6 unchanged).** `simulatePortfolio`, `simulateDrift` and the reference backtest accept `cashBasis`. `discount` (default) converts the quote with `discountToYield`. `yield` compounds the quote as a yearly yield.
3. **Sharpe basis (D94 item 5 unchanged).** `periodStats` and the reference backtest accept `sharpeBasis`. `excess` (default) reads the post-cost returns minus cash. `returns` reads the simulation's pre-cost daily returns with no cash subtraction, which is the SDK 0.7.0 rule. The basis applies to the whole window and to both sample blocks. No series is added to `SimulationResult`.
4. **Reference backtest options.** `computeBacktest` passes `lagSessions`, `calendars`, `cashBasis` and `sharpeBasis` to every line of its grid.
5. **Engine rules.** `RegimeRules` states the dating rule, window counting, weight refit calendar, missing-panel rule, label cut, lookback and adoption date. `REGIME_RULES.v3` and `REGIME_RULES.v4` are built from the per-version tables. The preparation and compute functions accept `rules`, and without it read the preset of `version`. An indicator's `calendar` and `publication` are checked only when the rules in force read them.
6. **In-sample end (D94 item 3 unchanged).** `runRegime` accepts `inSampleEnd`. `current-version` (default) is the current version's adoption date. `computed-version` is the adoption date of the version computed.
7. **One-day fit.** `fitPanelWeights` and `weightedMeanOnDay` are exported, and `computeRegime` calls them.
8. **Report functions (D83 unchanged).** The publication rule, the regime-snapshots shaping, the stored row shape with canonical JSON and the per-indicator rows are pure SDK functions under `src/report/`. The backend imports them and keeps the database reads. The SDK declares the response shapes itself, and a backend test holds them assignable to the contract's in both directions.
9. **Derived series.** `PublicationRule` gains `calendar-days`. `deriveSeries` computes a declared series from supplementary series (a level, a ratio, a rolling sum over the latest public level, an up-volume share), with plain in-order summation available. No derived series joins the shipped registry.
10. **Fetcher field.** `fetchSupplementary` and `bun run fetch` accept `field` (`adjclose`, `close`, `volume`) for Yahoo. Each field is its own series.
11. **Vintage member read.** `collectRunInputs` reads the `analytics_vintage_members` files one at a time and keeps the rows of the run's vintage.
12. **Stored-only ratio.** A ratio declared `ratioInput: "legs"` whose input carries only the stored ratio is still dropped with weight 0, and `runRegime` now lists it in `droppedRatios`. `storedOnlyRatio: "error"` throws `StoredRatioOnlyError`.

**Why.** A downstream model that moved from 0.7.0 to 0.8.0 reproduced its frozen figures only by copying SDK logic for these ten things. The SDK requirements promise that constants are options with defaults and that building blocks are exported.

**Rejected.** Changing any default: an error by default for a stored-only ratio would break v4 replays of archive runs before 2026-11-17, and an in-sample end that follows the computed version by default would move published backtest blocks. Adding `cashBasis` or `sharpeBasis` to `markowitzBacktest` and the research comparisons. A release tag or version bump in the same change.

## D96 — Regime methodology `v5` is computed and published beside the main line; its figures are fixed by its frozen golden (issue 1753; amends D88 item 2; amends D94 for `v5` only)

**Status:** Accepted 2026-12-02 (owner, in the v0.12.0 release session, issue 1785). Drafted by the agent with issue 1753 (pr 1755). `packages/analyst-sdk/src/analyze/regime-versions.ts` (`REGIME_VERSIONS`, `REGIME_LINE`, `REGIME_RULES.v5`, `REGIME_REGISTRY`), `packages/analyst-sdk/src/analyze/indicators.ts` (`V5_INDICATORS`), `packages/analyst-sdk/src/transform/derived.ts` (`V5_DERIVED_SERIES`), `packages/analyst-sdk/src/analyze/kept-regime.ts`, `packages/analyst-sdk/src/analyze/backtest.ts` (`REGIME_BACKTEST_RULES`), `packages/analyst-sdk/src/extract/collected-series.ts`, `backend/src/analytics/index.ts`, `backend/src/analytics/cutover/ledger-current.ts`, `backend/src/analytics/store/output-snapshot-store.ts`, `backend/migrations/0136_regime_beside_snapshots.sql`, `packages/analyst-sdk/tests/regime-v5-golden.test.ts`. Methodology in [`docs/technical/regime-engine.md` §13](technical/regime-engine.md#13-methodology-v5-the-served-line-issues-1753-and-1791-d96).

**Decision.**

1. **The tag.** The regime model the downstream repository calls `experiment-lex-equity` is methodology `v5` on the platform. Tags increase by one with no gaps and nothing is reserved (D88), and `v3` and `v4` are taken.
2. **Beside the main line.** `v5` does not replace the served methodology. `CURRENT_REGIME_VERSION` stays `v4`. `REGIME_LINE` declares each version `main` (`v3`, `v4`) or `beside` (`v5`). A beside version is a separate, labelled line (D83 item 4): no reader of the main line sees it, and no served figure is restated (D84).
3. **D88 item 2, amended.** `REGIME_VERSIONS` still lists the tags in order. `CURRENT_REGIME_VERSION` is the last version declared `main`, no longer the last entry: a version computed beside the served one is listed after it. D88 items 1, 3 and 4 are unchanged.
4. **The rules.** `REGIME_RULES.v5` states every rule of the model, and every per-version table has a `v5` row. The registry's own series are read by period date. Windows are calendar days and count carried days. Ratios are read as stored, from adjusted closes. Panel weights are refit every day. The composite mean is the equal-weight mean of the panels present. The composite is the mid-rank of that mean within every kept mean to date. Each label is cut on the composite or on its panel index. Two fields join `RegimeRules`, each absent on `v3` and `v4`, where they mean what those versions already do: `compositeNormalisation` and `keptHistory`.
5. **The registry.** `INDICATORS` is not edited. `REGIME_REGISTRY` maps each version to its indicator list. `v5` reads `INDICATORS` with VIX scored in the factor panel, plus four derived indicators: `FISCAL`, `VIX_TERM`, `SKEW` and `UPVOL_SHARE`. Each is a `DerivedSeries` declaration computed from raw inputs as known on the day. The publication lags (43, 120 and 1 calendar days) are stated once, on the declarations.
6. **The kept record.** Each day is computed on the day and kept (D83). The first `v5` run finds no kept day and computes every day from 2018-01-01 one by one from its own vintage. Every later run reads the kept days, computes only its own day and publishes that one row. A kept day never changes, and a day published late does not change a row already published.
7. **Storage.** A `v5` run is a normal ledger run stamped `v5`. Its rows are frozen under the artifact kind `regime_beside_snapshots` (migration 0136). The API picks the kind from the run's methodology label, never the client. The run's `regime_snapshots` artifact is the empty list, and no `v5` row is written to the `regime_snapshots` table. The publication rule of D83 is applied to the `v5` line unchanged.
8. **Collection.** Five raw series are collected by every regime run as collected series (issue 1653): FRED `MTSDS133FMS` and `GDP`, Yahoo `^VIX3M`, `^SKEW` and the `^GSPC` volume. Nothing on the main line scores or reads them. Each has a D56 tolerance row. The platform stores one `yahoo:^VIX` stream (D74): the VIX indicator and the `VIX_TERM` denominator both read it.
9. **The producer.** Each regime tick begins the main-line run and one run for each beside version. It extracts the source data once and reads the committed inputs once, at one cutoff, for every version (amended by issue 1765; [`regime-engine.md` §8.0](technical/regime-engine.md)). A failed `v5` run never fails or changes the main-line run.
10. **Serving.** `GET /api/dashboards/regime-snapshots` takes `methodology`. Without it the response is the main line, byte for byte as before. With `v5` it is the `v5` line in the same shape, and the response names the line in `methodology`. An unknown value is a 400. The regime page shows the tag when its URL names a methodology.
11. **D94, amended for `v5` only.** `REGIME_BACKTEST_RULES` declares the options the reference backtest of each version runs with. `v3` and `v4` declare D94's rules, so their backtests do not change. `v5` declares the rule set its golden was published with: a label trades at the close of its own day, every market trades on every axis day, cash earns the T-bill quote read as a yearly yield, the Sharpe ratio is taken on pre-cost daily returns with no cash subtraction, and the in-sample period ends on 2024-01-31. D94's rejection of same-close execution, its market calendars, its cash basis, its Sharpe rule and its adoption-date split keep applying to the main line unchanged. The `v5` results are labelled hypothetical: no real strategy could have traded at the close that set the label. `REGIME_ADOPTION_DATE.v5` is 2026-11-23, the day the model was chosen. It is not the `v5` split date.
12. **The acceptance.** The platform implementation reproduces the downstream golden (`outputs.json`, SHA-256 `03b9633d2127b0eb1daad39d8d33a850a8c9f4b32ae10b6a4fbdb0faa2a25fae`, 3,124 days from 2018-04-28 to 2026-11-16) byte for byte from a committed fixture, in the required analyst-sdk job. Where the downstream specification and the golden differ, the port follows the golden.

**Why.** The model existed only in the downstream repository. The platform now computes, stores and serves it, so that copy is no longer the only implementation. D84 says a version change restates the served history once, and the request forbids any restatement of the deployed figures, so `v5` cannot be the served line. Its published figures are fixed by a frozen golden, so its backtest keeps the rules those figures were published with.

**Rejected.** Making `v5` the served line: that restates the served history (D84) and is a later, explicit decision. A second backtest constant used only by the golden check: the published `v5` backtest and the golden's backtest block are one computation. Replaying the 57 archived production runs under `v5` in production: the platform's `v5` history starts at its first `v5` run (D83 item 5), and the golden is reproduced in CI. Editing `INDICATORS`, or any change to a `v3` or `v4` figure, default, golden, stored row or frozen report.

**Amendment (2026-11-30, issue 1791) — `v5` is the served line.**

**Status:** Accepted 2026-12-02 (owner, in the v0.12.0 release session, issue 1785). Drafted by the agent with issue 1791 (pr 1792) from the owner's decision of 2026-11-30 ("0.12.0 must use the v5 for everything"). `packages/analyst-sdk/src/model/presets.ts` (`CURRENT_REGIME_VERSION`), `packages/analyst-sdk/src/analyze/regime-versions.ts` (`BESIDE_REGIME_VERSIONS`), `backend/src/analytics/cutover/ledger-current.ts` (`SERVED_REGIME_LINE`), `backend/src/analytics/report/projections.ts`, `backend/src/producer/index.ts` (`TICK_REGIME_VERSIONS`). Methodology in [`docs/technical/regime-engine.md` §13](technical/regime-engine.md#13-methodology-v5-the-served-line-issues-1753-and-1791-d96).

This amendment replaces items 2, 3, 9 and 10, and the first rejection, for the platform from the release that ships it (v0.12.0). Items 1 and 4 to 8, 11 and 12 are unchanged.

1. **The served version.** `CURRENT_REGIME_VERSION` is `v5`. Every reader's default answer is the `v5` line: `GET /api/dashboards/regime-snapshots` and its summary view, the swarm brief's regime field, the session regime summary, the admin overview's regime staleness, the provider door's refusal, the home page dial, the `/regime` page and its prerender, `/optimizers` and the agent descriptions. A default answer names `methodology: "v5"`.
2. **Where rows are frozen is not what is served.** `REGIME_LINE` stays `{ v3: main, v4: main, v5: beside }`. It names the artifact kind a version's rows are frozen under, never which version is served. Every `v5` artifact already frozen is a `regime_beside_snapshots` artifact, and the replay check, the SDK replay, csvb's audit and the kept-day read find a run's rows by that kind, so moving `v5` to the main kind would fail every past `v5` run's replay. The served line is the line of `CURRENT_REGIME_VERSION`, read wherever it is frozen.
3. **The restatement (D84).** No run recomputes anything and nothing is migrated, backfilled or rewritten. The served history is the `v5` line as production already published it, selected at read time under D83: the days before the first `v5` artifact's as-of day are that artifact's walk-forward rows (item 6), and each later day is the row its own `v5` run published; a day no `v5` run published is a gap. Only rows with a label are served. No served series mixes `v4` and `v5` rows. Frozen `v4` artifacts, `v4` reports and stored session briefs are not touched. On a database where the `v5` line has published nothing, the compatibility read of the `regime_snapshots` table serves only rows stamped `v5`.
4. **D88 item 2, restated.** `REGIME_VERSIONS` lists the tags in order. `CURRENT_REGIME_VERSION` is declared directly and is the served version; it is neither the last entry nor the last version declared `main`. `BESIDE_REGIME_VERSIONS` is the versions frozen beside the main kind other than the served one: today none.
5. **The tick.** Each producer regime tick runs the served version, then `BESIDE_REGIME_VERSIONS`: today `v5` alone. `v4` no longer runs on the schedule. It stays computable (`runAnalytics` with `regimeVersion` `v4`, `runRegime` and `runModel` with `version` `v4`, the replay CLI) and readable by `?methodology=v4`, as `v3` is. The served run logs `[analytics] regime asof D`, the line the standing soak check and the analytics load check read; any other run names its version in that line.
6. **Pinned to `v4`.** `BACKTEST_IN_SAMPLE_END`, the version a run with no methodology label replays under (`UNLABELLED_REPLAY_VERSION`) and the point-in-time labels of `allocate/labels.ts` stay `v4`, so no `v3` or `v4` figure, golden or archive fixture moves.
7. **The backtest.** The served `/regime` backtest keeps `v5`'s own rules (item 11, unchanged) and is labelled hypothetical. D94 is amended to say a served line's reference backtest follows its version's `REGIME_BACKTEST_RULES`.

**Why.** The owner decided on 2026-11-30 that v0.12.0 uses `v5` for everything. Before this, `/regime` served `v4` while `/optimizers` showed `v5`, so the two pages could show different labels on the same day.

**Rejected.** Moving `v5` to the main artifact kind: every past `v5` run would fail its replay and its kept-day read, and the main kind's first `v5` artifact would carry one row, not the walk-forward history. Recomputing or backfilling the served history in production, or an admin route or hand SQL that does it: the `v5` line production already published is the restated history. Serving `v4` rows before the first `v5` day: a served series would mix two methods (D84).

## D97 — The deposit page's wallet layer reads and sends on chain from the browser, through Reown under a narrow CSP (issue 1615; narrows D24's client-side feed guard)

**Status:** accepted by the owner (lucky, 2026-11-26). Drafted by the agent with issue 1615 (pr 1656). `frontend/public/assets/js/app/lib/deposit/wallet.js`, `frontend/public/assets/js/vendor/rm-appkit-1.8.24.min.js`, `scripts/vendor/rebuild-appkit.ts`, `scripts/vendor/appkit/`, `scripts/lib/website-image.ts` (`WEBSITE_CSP`), `website-server/Caddyfile`, `website-server/nginx.conf`, `scripts/tests/unit/website-csp.test.ts`, `scripts/tests/unit/no-client-side-feeds.test.ts`, `frontend/test/browser/deposit-wallet.spec.ts`, `frontend/test/deposit-fork/deposit-fork.spec.ts` (issue 1778: a test wallet connects through the modal and requests a deposit on an anvil fork of Base, under the same policy).

**Decision.**

1. **The wallet kit.** The deposit page connects wallets with Reown AppKit and its wagmi adapter, vendored as one file. Reown is what carries WalletConnect, which mobile wallets and Safe need. Browser extension wallets, Coinbase Smart Wallet and Base Account connect through the same kit.
2. **The guard's scope.** D24's guard (`no-client-side-feeds.test.ts`) keeps every dashboard served from Postgres. It does not cover the wallet layer: the vendored kit and the files directly under `assets/js/app/lib/deposit/`. A holder's wallet session reads their own balance and position and signs their own transactions, which no server can do for them. Every other file under `frontend/public/` stays held to the guard.
3. **The CSP.** The site's policy adds exactly what the kit needs: Reown's RPC and project config (`rpc.walletconnect.*`, `api.web3modal.*`), the WalletConnect relay (`wss://relay.walletconnect.*`), the Verify frame, `fonts.reown.com`, and `blob:` images. `mainnet.base.org` is approved as the kit's own fallback when Reown's RPC refuses a read. Email and social login are off, so `secure.walletconnect.org` is not approved. The three copies of the policy are held equal and per directive by `website-csp.test.ts`.
4. **No inline scripts.** The Coinbase and Base Account SDKs inject an inline telemetry script by default. Both are configured with telemetry off, so the policy keeps refusing inline scripts.
5. **The bundle.** `scripts/vendor/appkit/` pins the kit's inputs: exact versions, a lockfile and the entry. `bun run vendor:appkit` rebuilds the bundle with the pinned Bun, and `bun run check:appkit` fails web-client CI on any byte or banner difference.

**Why.** The deployed CSP refused the kit's services, so wallets could not connect after a deploy while local preview, which sends no CSP, worked. The guard from D24 failed on the deposit page because it treats any chain read in the browser as a dashboard feed. Signing cannot move to the server, so the rule is narrowed to the files that sign, not relaxed for the site.

**Rejected.** Dropping Reown for plain wagmi connectors: mobile wallets and Safe would lose WalletConnect, and issue 1615 keeps the wallet providers. Moving the page's position reads to the backend now: the wallet session reads the connected holder's own state, and a backend copy would be a second reader of the same chain state. Adding `'unsafe-inline'` to `script-src` for the SDKs' telemetry. Exempting all of `frontend/public/assets/js/vendor/` or all of `lib/`.

## D98 — Per-asset trading is an option of the drifting simulator, and one preset holds the optimizers page's values (issue 1766; D94 item 2 stays the default)

**Status:** Accepted 2026-12-02 (owner, in the v0.12.0 release session, issue 1785). Drafted by the agent with issue 1766 (pr 1780). `packages/analyst-sdk/src/analyze/backtest.ts`, `packages/analyst-sdk/src/analyze/equity-curves.ts`, `packages/analyst-sdk/src/analyze/curve-checks.ts`, `packages/analyst-sdk/src/allocate/weighting-rules.ts` (`OPTIMIZERS_PRESET`), `packages/analyst-sdk/src/archive/reader.ts` (`latestStoredSeries`), `docs/technical/analytics-requirements.md` sections 5.3, 5.4 and 5.7.

**Decision.**

1. **Defaults.** Every new option on an existing function defaults to what analyst-sdk 0.9.0 does. No published figure, golden, methodology or stored row moves.
2. **Per-asset trading is an option (D94 item 2 unchanged).** `simulateDrift` accepts `execution` (`whole-book` default, `per-asset`), `lagCount` (`axis-days` default, `asset-sessions`), `calendarDay` (`axis-day` default, `asset-session`) and `missingTarget` (`skip` default, `hold`). The whole-book rule of D94 item 2 stays the default. Under `per-asset` each asset trades on its own open days; sales fill first, purchases share the cash on hand, and a purchase cut short stays open until a sale funds it. There is no borrowing.
3. **One preset.** `OPTIMIZERS_PRESET` holds every value the optimizers page computes with: one trading-rule set for every curve (per-asset execution at a lag of one session of each asset, a monthly rebalance on each asset's own first open day, a day with no target held, 10 basis points), its cash basis `discount`, the six rules' parameters, the asset classes, the risk-on shares, the weekday sampling and the evaluation windows. The backend and the workbench read it and keep no copy.
4. **Building blocks.** The cash rate, the newest stored version of any storage key, the equity-curve sampling and windows, the six weighting rules and the output checks are SDK functions, so the backend holds no portfolio math (D57).

**Why.** The workbench's experiment-lex-equity-lucky-rev (research-workbench pull request 46) ran every curve after the label on local copies of SDK logic. The backend that serves those figures may hold none (D57).

**Rejected.** A `targetChange` option: trading only the assets whose own weight changed gave byte-identical outputs on the workbench golden. Changing any default. A plain floating-point mode (D78). Per-asset options on `simulatePortfolio`, `computeBacktest`, `markowitzBacktest` and the research comparisons.

## D99 — The v5 run of each regime tick computes, freezes and serves every portfolio backtest of the /optimizers page (issue 1767; an exception to D94 items 3 and 4 for these curves only)

**Status:** Accepted 2026-11-30 (owner, with issue 1791), its stored `regime_model` field confirmed (item 10). Drafted by the agent with issue 1767 (pr 1782). `packages/analyst-sdk/src/analyze/regime-versions.ts` (`REGIME_PORTFOLIO_BACKTESTS`), `packages/analyst-sdk/src/series-ids.ts` (the `portfolio` consumer), `packages/analyst-sdk/src/report/optimizers.ts` (`portfolioBacktestsArtifact`, `shapeOptimizers`), `backend/src/analytics/portfolio-backtests.ts`, `backend/src/analytics/compute.ts`, `backend/src/analytics/store/output-snapshot-store.ts`, `backend/src/analytics/report/projections.ts`, `backend/src/api/routes/dashboards.ts`, `backend/migrations/0137_portfolio_backtests_artifact.sql`, `contract/src/dashboards.d.ts` (`OptimizersResponse`). Methodology in [`docs/technical/regime-engine.md` §13.8](technical/regime-engine.md#138-the-portfolio-backtests-issue-1767-d99).

**Decision.**

1. **Where it runs.** `REGIME_PORTFOLIO_BACKTESTS` holds one row per methodology version: null for `v3` and `v4`, and for `v5` the preset `OPTIMIZERS_PRESET` (D98), whose one trading-rule set holds the cash basis. A regime run whose version has a row computes the portfolio backtests inside that run, after its kept record, its reference backtest and its rows are built. Today that is the `v5` run of every producer regime tick, on the tick's own schedule. No timer, worker lane or `job_schedules` row is added, and no backend file compares a version tag.
2. **No portfolio math in the backend (D57).** The stage calls only SDK functions: `labelStrategyCurves`, `computePortfolioWeighting`, the three output checks and `portfolioBacktestsArtifact`. Any check sentence fails the stage.
3. **The inputs.** The run's own kept record (axis, composite and panel labels) and the five prices of its committed read: `research:BTC-USD`, `backtest:ETH-USD`, `backtest:^GSPC`, `yahoo:GLD` and `backtest:DTB3`. The `v5` series mapping reads `research:BTC-USD` and `yahoo:GLD` under a `portfolio` consumer, so the run's vintage pins all five as read members. A run whose version has a row acquires `research:BTC-USD` in its extract, through the tick's shared memo, requested by its own run id. The main-line keys and acquisitions do not change.
4. **Storage.** The result is frozen as the artifact kind `portfolio_backtests` (migration 0137): an array of one element, in canonical JSON. The API adds the kind from the run's methodology label; a package that carries it for a run whose version has no row is a 400 and writes nothing. Its `natural_keys` is NULL, and no publication selection reads it. The run's report records the stage's outcome and the artifact checksum.
5. **Failure isolation.** A stage that throws, a price key with no rows, an invalid price or a check sentence is a warn stage whose message starts `portfolio backtests failed`. The run keeps its rows and its reference backtest, succeeds, and freezes no `portfolio_backtests` artifact. No `v3`, `v4` or `v5` regime figure moves either way.
6. **Serving.** `GET /api/dashboards/optimizers` serves the newest `portfolio_backtests` artifact, shaped by `shapeOptimizers`: a separate, labelled view of the newest run's whole-history recomputation (D83 item 4), never a dated published line. A found answer is cacheable for 300 seconds with a weak ETag of the checksum and the query; the API process caches the parsed payload by checksum (D83 item 9).
7. **Trading rules.** Every curve, Lex's weighting rules among them, trades under D94's execution, calendar and cash rules (next session on each asset's own calendar, the discount quote's bond-equivalent yield), through `OPTIMIZERS_PRESET.trading`. The results are labelled hypothetical.
8. **D94 items 3 and 4, an exception for these curves only.** Every curve reports a since-inception window and trailing 12-, 36- and 60-month windows, with no adoption-date split. `REGIME_BACKTEST_RULES.v5` and D96 are unchanged.
9. **The optimizers non-goal.** The analytics module still chooses no weights of its own. The backend computes the weighting rules only through SDK functions, under the preset.
10. **The `regime_model` field.** The frozen element stores `regime_model`: the run's as-of day, and that day's label and composite from the run's own kept record (`portfolioBacktestsArtifact`). The route adds the methodology as `name` and the ledger run as `source` (`shapeOptimizers`). The `/optimizers` page shows it as today's regime when the default regime answer does not name `v5`, so the page's label always comes from the model its curves were computed with.

**Why.** The /optimizers page was a committed file that nothing regenerated. Its figures are a function of the `v5` labels and five stored prices, so the `v5` run that already holds both computes them, and its vintage makes them reproducible. A model published beside the main line keeps the rules its figures were published with (D96), so these curves keep the preset's windows and are labelled hypothetical.

**Rejected.** Storing the result on the `v5` as-of row's backtest or an extras field: the `v5` reference backtest must not change, and rich detail moves out of rows (issue 1765). Writing it to the `regime_snapshots` table, which a `v5` run never writes (D96 item 7). A dated published line selected per day under D83: the route serves the newest run's result, and past results stay in the frozen artifacts and the archives. A new timer, env key, compose change or cron change.


## D100 — The `v5` composite is the 1/n panel mean, and its since-inception rank is a separate field, `compositeRank` (issue 1798; amends D96 item 4)

**Status:** proposed. Drafted by the agent with issue 1798 (pr 1799) from the owner's finding of 2026-11-30 ("we have confused rank for composite"); the owner accepts it. `packages/analyst-sdk/src/engine/combine.ts` (`Combined`, `labelSeries`), `packages/analyst-sdk/src/engine/history.ts` (`KeptRecord`, `RegimeComputeResult`), `packages/analyst-sdk/src/report/regime-snapshots.ts` (`servedComposite`, `servedSnapshot`), `packages/analyst-sdk/src/report/optimizers.ts` (`shapeOptimizers`), `backend/src/swarm/domain.ts`, `backend/src/api/routes/dashboards.ts`, `contract/src/dashboards.d.ts`, `contract/src/swarm.d.ts`. Methodology in [`docs/technical/regime-engine.md` §13.3 and §13.5](technical/regime-engine.md#13-methodology-v5-the-served-line-issues-1753-and-1791-d96).

**Decision.**

1. **D96 item 4, amended.** The composite is the equal-weight mean of the included panels present that day, under every version, as D84 and D89 define it. Under `v5` the mid-rank of that mean within every kept mean to date is a second figure, `compositeRank`. The composite label is cut on `compositeRank` at 0.33 and 0.67, with the 5-day confirmation and the 2-sigma fast track. No label, backtest, correlation, portfolio backtest or `/optimizers` figure moves.
2. **Storage is unchanged.** A `v5` row's stored `composite` cell keeps holding the rank, for frozen rows and for every new run. No artifact byte, checksum or golden changes, and no migration runs.
3. **One read-time mapping.** `servedComposite` maps a stored row of a version whose rules rank the composite (`compositeNormalisation` `"percentile"`): `compositeRank` is the stored cell, and `composite` is `panelMean` of the row's panel indices over the panels its published runs averaged, in order. It is bit-identical to the kept record's composite. Every reader of stored rows applies it: the regime-snapshots answer (full and summary), the swarm brief (`composite_rank`), the session regime summary (`composite_rank`), the `/optimizers` answer (`regime_model.compositeRank`) and the pre-rendered regime page.
4. **`v3` and `v4`.** Their stored `composite` is already the mean and is served as is, with `compositeRank` null. `compositePercentile` is not reused: its window is trailing three years, not since inception.
5. **The contract.** `compositeRank` is additive. The contract moves from 0.5.14 to 0.5.15, inside the served site's `apiRange` `^0.5.0`. The site uses `composite` for both figures when an older API sends no `compositeRank`.
6. **Open owner decision.** Whether the label should be cut on the composite rather than on `compositeRank` is open. Nothing here moves the cut.

**Why.** Under `v5` the field named `composite` held a rank. The home dial printed 0.02 as the composite on a day whose panel mean was 0.32, and the copy said the composite averages the three panels. The audit found no calculation bug: the mix-up was naming.

**Rejected.** A new stored column or a backfill: every frozen artifact would change, or two copies of one figure would drift. Reusing `compositePercentile` for the rank: a different window under `v3` and `v4`. Moving the label cut in the same change: an owner decision (item 6).

<a id="d101"></a>
## D101 — The judge's published advice is its own call; only thin support overrides it (issue 1771; amends D42's release rule)

**Status:** proposed. Drafted by the agent with issue 1771 (pr 1840) from Linear RM-222. The owner's open question (should any concern kind override the call?) takes the default: none does. `backend/src/swarm/judge.ts` (`releaseSafety()`, `parseJudgeResponse()`), `backend/tests/swarm-judge.test.ts`, `backend/tests/swarm-judgement-records.test.ts`, [`docs/technical/committee-to-chain.md`](technical/committee-to-chain.md).

**Decision.**

1. **The advice is the model's call.** At or above `min_takes`, `release_safety.release` is the `safe` or `hold` the model answered.
2. **Concerns ride beside the advice.** Every concern the model lists is stored and served, whatever the advice. A concern does not turn `safe` into `hold`.
3. **A bare hold is still explained.** A model `hold` with no concern carries "Judge withheld release without naming a specific concern."
4. **Thin support still overrides.** Below `min_takes` the advice is `hold`, `thinly_supported` is true, and the thin-support concern comes first, as D42 says.
5. **Stored judgements are not rewritten.** A row keeps the `release_safety` it was stored with. Reads serve the stored object and never re-parse it.
6. **The judge prompt is unchanged.** `JUDGE_PROMPT_TEMPLATE` and so `JUDGE_PROMPT_HASH` stay as they are.

**Why.** D42's rule set `hold` whenever any concern was listed. The model's own `release` was validated and then dropped. Readers saw a rationale that recommends release under "Advice: Hold": from 13 to 25 Nov 2026 the judge advised Hold on 10 of 13 model portfolio sessions.

**Rejected.** Letting some concern kinds override the call: no kind is defined, and the owner has not named one. Changing the prompt to say concerns may accompany `safe`: it moves the prompt hash every judgement row records, for no change in what is parsed.

## D102 — Each judge concern names the views it is about; the signed receipt keeps concern text only (issue 1803)

**Status:** proposed. Drafted by the agent with issue 1803 (pr 1847) from Linear RM-225. The request left the shape and the receipt to the backend; both take the smaller default. `backend/src/swarm/judge.ts` (`JudgeConcern`, `concernText()`, `parseConcern()`, `releaseSafety()`, `JUDGE_PROMPT_TEMPLATE`), `backend/src/swarm/consensus-receipt.ts` (`assembleConsensusReceipt`), `contract/src/swarm.d.ts` (`SwarmJudgeConcern`), `frontend/public/assets/js/app/lib/judgements.js` (`concernText`).

**Decision.**

1. **A concern is `{ text, about }`.** `about` is `"session"`, or a non-empty list of member ids, one per view the concern is about. `text` is the judge's words, trimmed, as a string concern always was.
2. **A named member filed a final take in the session.** A concern naming any other id refuses the judgement as `unknown_concern_member:<id>`, as a disagreement position outside the take set is refused. A repeated id is kept once. A concern with no text, or an `about` that is neither `"session"` nor a non-empty list of ids, refuses as `malformed_concern` or `malformed_concern_about`.
3. **A plain string is still a concern.** It is the legacy shape. Rows stored before this change keep it, and an outside judge (Bouncer, AllScale) that still sends strings is accepted. It names no member. Reads serve every row as stored and never rewrite it.
4. **The generated concerns are about the session.** The thin-support concern from `releaseSafety()` and the bare-hold sentence are `about: "session"`.
5. **The judge prompt asks for the attributed shape.** `JUDGE_PROMPT_TEMPLATE` changes, so `JUDGE_PROMPT_HASH` moves to `34f570e0…` on every judgement written afterwards.
6. **The signed receipt keeps schema 1.0.** `assembleConsensusReceipt` writes each concern's text, in order, into `judge.release_safety.concerns`. A judgement written before attribution and the same judgement written after it sign the same bytes. No receipt schema bump is needed.

**Why.** Pages need to tie a Hold to the views it rests on (RM-225). The member's name inside the prose cannot do that. Reusing the disagreement rule for member ids keeps one rule for "who did the judge talk about".

**Rejected.** Putting `about` into the signed receipt: it needs a receipt minor bump and a new fixture set, for a field no verifier asks for yet. A parallel `concern_about` array beside `concerns`: two lists that must stay in step. Rewriting legacy string rows on read: a stored judgement is append-only history.

**Release order.** A site older than this change prints an attributed concern as `[object Object]`. Ship the web release that carries `concernText` with or before the API release that writes attributed concerns.

<a id="d103"></a>
## D103 — In-house swarm seats: one identity per seat, one shared model key, constructors run by the participant (issue 1912; item 2 amended by the owner, 2026-12-22)

**Status:** proposed. Drafted by the agent from the v0.14 release spec, issue 1912, whose open questions the owner settled on 2026-12-17. The owner decided on 2026-12-22 that the house roster uses one key, the one in the `.env` file. The rules and trade-offs of that amendment are drafted by the agent, proposed. Not yet shipped. **Superseded in part by [D104](#d104)** (owner, 2026-12-17): items 3 (non-Claude only), 7 (the participant runs the constructor in process), 8 ("the API contract is unchanged in this release"), 12 (honesty scores and reputation not ported) and the rejected item "porting the workbench's honesty scores and reputation weighting". Item 5's cap is sized from a measured run (D104 item 8). The mix of families in items 3 and 4 gives way to one model for the house roster ([D104](#d104), amendment of 2026-12-22, which says what the owner decided and what is proposed). The rest stands. The prescriptive design is [`docs/technical/house-swarm-seats-spec.md`](technical/house-swarm-seats-spec.md). `scripts/lib/swarm/credential-file.ts`, `scripts/lib/participant-compose.ts`, `scripts/lib/model-registry.ts`, `scripts/agent/participant/take-runner.ts`, `scripts/agent/participant/take-prompt.ts`, `scripts/agent/participant/judge-client.ts`, `backend/src/swarm/domain.ts` (`IN_HOUSE_SEAT_HANDLES`, `VIEW_FIELDS_REQUIRED`), `backend/src/swarm/judge.ts` (`JUDGE_PROMPT_TEMPLATE`), `contract/src/swarm.js` (`takeViewRefusal`, `takeViewOf`), `packages/analyst-sdk/src/allocate/weighting-rules.ts`.

**Decision.**

1. **The roster.** Ten analyst seats and two persona judge seats join the swarm as in-house members (`operator: "robotmoney"`), added by migration (D66). Each analyst runs one analyst SDK weighting rule, or an investor character that picks one of the six.
2. **One identity per seat, one model key for all.** Each seat has its own `credential.json` entry with its own Ed25519 identity and its own bearer token. The entry's `modelKey` holds the one OpenCode Zen key that the house roster shares (owner, 2026-12-22; see the amendment below). The four older seats run on it too. There is no Anthropic connection. Rotating one seat's identity and bearer touches no other. Rotating the model key covers every entry.
3. **Non-Claude families.** Each entry names its Zen model from the model registry. Zen's Claude family is excluded because it fights persona prompts (`scripts/lib/model-registry.ts:75`). Seats use a mix of families. The model is config, so it changes without a release.
4. **Judges on different families.** The two persona judges run on different model families. A persona judge's entry model replaces the shared `swarm_judge_config.model` for that judge.
5. **A spend cap per seat.** Each seat has a daily token cap in config, set low at first and tuned from stage usage. A seat at its cap is absent for the rest of the UTC day.
6. **Existing seats stay.** athena, noop-analyst, robot-money and Themis keep their seats. Themis is a third in-house judge in the D71 draw. Retiring any of them is a later migration.
7. **The participant runs the constructor.** The runner calls SDK functions in process on REST inputs, under a per-seat allowlist of rules and parameter bounds. D57's pure-function boundary is unchanged.
8. **The optimizer check is runner-local.** The runner checks the declared mix, the limit and the citations before it submits. The limit check uses the site's measure from `takeViewOf`: `gapPp = 100 × Σ|w − mix|` must be at most `limitPp`. The API contract is unchanged in this release. `takeViewRefusal` keeps its current rules.
9. **A fixed limit per persona.** Each persona carries one rule-following limit, chosen to suit its character.
10. **D101 and D102 are not prerequisites.** A judge's persona block sits on top of whichever judge prompt is current. Each judge submits the hash of the prompt it used.
11. **Original names.** No seat's public name, text or image refers to a real firm, fund, index provider or person, or is a near-spelling of one.
12. **Honesty scores and reputation are not ported.** A judge explains and never decides (D42), and the published weights stay the mean of final takes.
13. **Refuse rather than fake.** A seat whose model call fails files nothing and is absent (D53). The one-shot take process no longer receives the signing key.

**Why.** A model portfolio take will have to state how it was built, once the owner turns that rule on ([D105](#d105)). Today's house analysts share one prompt on one model and name an optimizer without running one. Separate seats with separate identities, models and methods give the swarm real diversity. A shared model key takes none of that away, and the operator funds one balance.

**Rejected.** A separate model key for each seat: the operator would fund and rotate twelve more keys. Zen's Claude models: they refuse or go off-format under persona prompts. Moving the optimizer check into the API in this release: it changes the contract for every member, where the house seats need it only for themselves. Porting the workbench's honesty scores and reputation weighting: they make the judge decide, against D42. Running the workbench at run time: it is an exploratory sketch with no keys, API or database.

**Amendment (one shared model key, owner, 2026-12-22, issue 1974).** The owner decided exactly two things: "You need to refactor the code so that the house roster uses the same key" and "In that case let's use the key that's in the /.env file". The first reverses item 2's key rule of 2026-12-17. The rest of this amendment is drafted by the agent, proposed.

Rules (drafted by the agent, proposed):

- **An existing `credential.json`.** A new house seat takes the key its existing entries carry. An `OPENCODE_API_KEY` in `~/.env` or the process environment is ignored. This meets the owner's second decision: the credential step seeded the existing entries from the `~/.env` key, and the release's env rewrite later removes that line from `~/.env`.
- **No such file, on a new non-production host.** The key is the `OPENCODE_API_KEY` line of `~/.env`.
- **A twin.** The key is the `OPENCODE_API_KEY` of the process environment.
- **Entries that disagree.** When a seat must be added and the existing entries carry more than one key, the step refuses and writes nothing.
- **The seat file holds no key.**

Trade-offs (drafted by the agent, proposed):

- **Leak.** A leaked key affects every in-house seat, so the rotation covers all of them. The egress proxy holds the key for the house seats and adds it to their model calls, so no house seat's container holds it. The four older seats hold it in their own containers.
- **Balance and rate limit.** One provider balance and one rate limit cover all seats. An exhausted balance or a revoked key silences the whole in-house roster.
- **Bill.** The provider's bill does not split by seat. Spend per seat stays visible: the cap counts tokens locally per member (`scripts/agent/participant/spend-cap.ts`), and each take and persona judgement carries a usage record.

<a id="d104"></a>
## D104 — House seats are tool-calling agents with skills; judges score honesty and the result is reputation-weighted for the whole swarm (issue 1912; amends D42, D71, D101 and D103)

**Status:** proposed. Owner decisions of 2026-12-17, drafted by the agent. Amended on 2026-12-22 and 2026-12-23 (issue 1974), each amendment below: the shared model key (decided by the owner, its rules drafted by the agent, proposed), one model for the house roster (DeepSeek decided by the owner; the exact production model, Themis's inclusion and the mechanism drafted by the agent, proposed), the harness slots and memory limit (drafted by the agent, proposed), no regime recheck by house analysts (decided by the owner, its details drafted by the agent, proposed), a take's text written in sections (decided by the owner, its budgets and rules drafted by the agent, proposed), and no required accelerated sessions (decided by the owner, its details drafted by the agent, proposed). Not yet shipped. Supersedes the conflicting items of [D103](#d103) (listed in its status line). The prescriptive design is [`docs/technical/house-swarm-seats-spec.md`](technical/house-swarm-seats-spec.md). It ports the research workbench's swarm coordination design: the work and the rules, not its code or data. `scripts/agent/participant/take-runner.ts`, `scripts/agent/opencode-run.ts`, `scripts/lib/participant-compose.ts`, `scripts/lib/model-registry.ts`, `backend/src/swarm/domain.ts` (`meanTakeWeights`, `getMemberTakes`), `backend/src/swarm/judge.ts`, `backend/src/swarm/judge-model-policy.ts`, `backend/src/swarm/epoch.ts` (`finalizeEpoch`), `backend/src/swarm/model-portfolio-targets.ts`, `contract/src/consensus-receipt.js`, `contract/src/swarm.js`.

**Decision.**

1. **A house seat is an agent.** Each house analyst and persona judge is a tool-calling model in an agent harness, run in the per-take one-shot seam (`RM_TAKE_COMMAND`). The agent itself reads the API and the public archive, rechecks the regime, runs and backtests the optimizers with the analyst SDK, chooses one and files its take. The runner computes nothing for it. It checks the draft, then the long-running participant signs.
2. **Skills.** Each seat has read-only skills that teach the SDK and the API: an analyst-SDK skill, a regime-recheck skill, a house-analyst session skill and a house-judge scoring skill, beside the existing swarm-onboarding and regime-read skills.
3. **Regime recheck.** Each analyst replays the served regime run with the SDK and reports agreement, the discrepancy, or why it could not recheck, as a finding. It still files on the served regime. *(The recheck is retired by the owner, 2026-12-23: amendment below.)*
4. **No open web.** A seat's egress is the API (GET, allowlisted routes), the inference provider and the SDK's own source hosts. Every citation must be a URL the run fetched from those. The agent holds no signing key and no bearer.
5. **Judges score honesty.** Every eligible judge, house or outside, scores every final take 0 to 1, with signals, evidence and a deduction split. Soundness costs at most 0.3 and must quote a platform-supplied figure. A judge authors no weight: the weight-like key ban of D42 stays. This **amends D42's "the judge authors no number"**.
6. **Reputation-weighted result, whole swarm.** Reputation per judge and analyst starts at 1, falls 50% of the way to a lower score and rises 10% of the way to a higher one. Weight = min(score, (score + reputation) / 2). Each judge's portfolio is Σ weight × take weights / Σ weight. The result is the mean of the judges' portfolios, rule `reputation-weighted-v1`, computed at finalize from every on-time candidate. This **replaces the plain mean** (`meanTakeWeights`) as the published result for every subject. The plain mean is kept beside it for readers, and is the result only under judging `off` or when no candidate scored (`plain-mean-v1`).
7. **How it fits D71, D101, thin support and the receipt.** The D71 draw is unchanged. The drawn answer still supplies the rationale, disagreements and release advice. D101 stands, with one more program override: `hold` when no judge has a portfolio. `min_takes` still counts final takes. The consensus receipt moves to schema 1.1, carrying the rule, each candidate's scores, reputations before, weights and portfolio, so a stranger can recompute the result. An applied Update moves the targets to the weighted result.
8. **Models and spend.** Any registry model verified for tool calling in the harness, that passes three consecutive stage sessions, is eligible. No family is excluded by name. J1, J2 and Themis run on three different families, unless the roster is the single-model one (amendment below). The AC-MODEL-01 judge pin becomes a per-seat allowlist. One daily token cap per seat, sized from a measured stage run. All in-house seats run on one shared model key ([D103](#d103) item 2; owner, 2026-12-22).
9. **The take contract.** v0.14 keeps the five view fields. The workbench fields with no home (risk budget, rule following, class multipliers, settings changes, recheck result) go in the body. Take schema 2.2 with an optional signed `profile` block is the default to make them checkable.
10. **Unchanged.** Per-seat identity and bearer; original names; athena, noop-analyst, robot-money and Themis stay; seats added by migration (D66); refuse rather than fake (D53).

**Why.** The owner's intent was agents that do the work the workbench design describes, and judges whose scores decide how much each analyst's view counts. D103 recorded a runner that computes and a model that writes, and a judge that only explains. A plain mean gives an analyst that games the average the same say as an honest one.

**Rejected.** A judge that sets weights directly: a model talked into a number is a model talked into the wrong number, and D42's ban stays. Counting only the drawn judge's scores: one judge's blind spot would decide the result. Open web research: a citation the platform cannot reach cannot be checked. Keeping the plain mean for outside members while house seats are weighted: two rules for one result.

**Amendment (one shared model key, owner, 2026-12-22, issue 1974).** The owner decided exactly two things: "You need to refactor the code so that the house roster uses the same key" and "In that case let's use the key that's in the /.env file". So items 8 and 10 no longer give each seat a model key. The rules for the key's source and the trade-offs are in [D103](#d103), drafted by the agent, proposed.

**Amendment (one model for the house roster, owner, 2026-12-22, issue 1974).** The owner said exactly three things: "the stage rehearsal cannot cost more than $5", "for stage you can use the cheapest deepseek model for all roster members" and "production models: deepseek". So the owner chose DeepSeek for production. The rest of this amendment is drafted by the agent, proposed: the exact production model `deepseek/v4-flash`, Themis's inclusion, and the mechanism below.

- **The rule.** A roster whose every house seat, Themis included, runs exactly `deepseek/v4-flash` is allowed on every host. Any other roster keeps the family limits of item 8. One seat on any other model, another deepseek member included, brings them back (`scripts/lib/family-rules.ts`).
- **Who counts.** The ten analysts, J1, J2 and Themis. athena, noop-analyst and robot-money are not house seats.
- **Where it holds.** The credential step, the boot and the house-seats check ask the same question. The receipts of the step and the check record `familyRules: single-model-roster` when it held.
- **Sizing.** Caps and timeouts measured on `deepseek/v4-flash` size production too. A seat on another model needs its own measured run.
- **The trade-off.** Ten analysts and three judges on one model share its blind spots. An error the model tends to make can appear in the takes and pass the judges, and agreement between them is weaker evidence than agreement across families.

**Amendment (harness slots and memory limit, 2026-12-22, issue 1974).** **Status:** proposed. Drafted by the agent, not decided by the owner. One harness run was measured at about 470 MB, one full take on `deepseek/v4-flash` peaked at 669 MB, and ten analysts start together when a session opens.

- **Four slots.** At most four harness runs are open at once on one stack (`HARNESS_SLOTS`, `scripts/agent/participant/harness-slot.ts`). The stack's egress proxy hands them out. Two are reserved for the two persona judges, one each, so at most two analysts run at once and no judge waits for an analyst's run.
- **Memory.** Each house seat container is limited to 1.5 GB, with no extra swap (`HOUSE_SEAT_MEM_LIMIT`, `1536m`, `scripts/lib/participant-compose.ts`).
- **Production's epoch.** Ten analysts on two slots run in five waves. A take may run twice (one gate retry). At a 900 s take timeout that is 5 × 2 × 900 = 9000 s, or 2.5 h of a 24 h epoch. If every seat uses all five of its attempts at that worst case, it is 12.5 h (`TAKE_MAX_ATTEMPTS`, `scripts/agent/participant/main.ts`).
- **The twin's epoch.** `scripts/twin-accelerate.ts` adds a 120 s margin. The same roster and timeout need an epoch of at least 5 × 2 × 900 + 120 = 9120 s. The two judges run in one wave, so the judging time is at least 900 + 120 = 1020 s.
- **What this does not guarantee.** Four runaway seats can reach 4 × 1.5 = 6 GB, plus the idle containers. The slot limit is per stack: two stacks on one host have four slots each.

**Amendment (no regime recheck by house analysts, owner, 2026-12-23, issue 1974).** **Status:** decided by the owner, who said: "we don't need analysts to recheck." This retires the regime recheck of item 3, and with it the recheck in items 1 and 2. Their text above stays as the record. The last sentence of item 3 stands: an analyst files on the served regime. The details below are drafted by the agent, proposed.

- **Why the code tries none.** The run a session serves is created minutes before the session opens. The published archive holds only days that have ended, so it does not hold that run while the session is open. A replay over a full copy also needs far more memory than the 1.5 GB a seat has.
- **What a seat does.** It keeps no archive copy and tries no recheck. The runner records `not_rechecked` with the reason "The served run is not in the published archive yet.", in the signed `profile` and in the usage record. No draft can record `agree` or `differ`.
- **What the release check does.** The house-seats check reports the count of each result and the reasons in its receipt. `not_rechecked` fails nothing. A take with no recheck record still fails.
- **What stays.** The SDK's replay command and the `regime-recheck` skill, for anyone who has a copy of the archive. The recheck field of the `profile` block stays too.

**Amendment (a take's text is written in sections, owner, 2026-12-23, issue 1974).** The API stored a take text over 10,000 characters as no text at all, and most measured house takes were longer. The owner decided how to fix it: "I think the problem shouldn't be solved by increasing the limit, but by chunking the inference requests". So the limit stays at 10,000 characters. The rest of this amendment is drafted by the agent, proposed: the ten budgets, their sum of 9,650 characters, the rewrite rule, and the time and slot rules.

- **Sections.** The agent writes its draft, then the ten sections of its text, one file and one write call at a time. The budgets come from the longest section of each kind in four real takes (`TAKE_SECTIONS`, `scripts/agent/participant/take-sections.ts`).
- **What is not enforced.** The agent is asked for one write call per response. OpenCode's own instructions recommend parallel calls, so a model may write several sections in one request. The budgets hold either way.
- **The rewrite.** Sections that are missing, malformed or over budget are written again once, by one more request in the same session. The other sections and the draft do not change. A section still wrong ends the take, and the seat is absent for that session. A final gate refusal after its one retry does the same. Nothing cuts a text.
- **The bound.** A take is two full runs and one rewrite at most, inside one deadline of twice the take timeout, on one harness slot. So the epoch arithmetic of the harness slots amendment stands.
- **Outside members.** The API refuses an over-long text or memo link with a 400 that names the field, its length and the limit. It dropped the field before.

**Amendment (the accelerated sessions are optional, owner, 2026-12-23, issue 1974).** **Status:** decided by the owner, who said: "you don't need the 6.6 hour test, that's confabulated". This retires two rules of item 8: that a model passes three consecutive stage sessions first, and that a cap is sized from a measured stage run. It also retires the last sentence of "Sizing" in the one-model amendment. Their text above stays as the record. The details below are drafted by the agent, proposed.

- **What no longer waits.** Neither the stage run nor production waits for the three sessions on an accelerated twin, for the house-seats check on them, or for its receipt. A model verified for tool calling in the harness is eligible.
- **What stays.** `twin:accelerate` and the house-seats check, as an optional tool ([house-seats runbook, section 3](runbooks/house-seats.md)). Every other model rule stays.
- **Caps and timeouts.** They are chosen values in the seat file, not measured ones. The runbook's section 1 gives the values and the reasons. An optional run can replace them.
- **What is not proven before stage.** That a real model writes a take in sections, and that a real judge model reads its take files: the tests of both use a stub model. That each real seat's take passes the final gate. That a session the house seats judged has a receipt that recomputes.

**Judge sandbox (owner, 2026-12-21, issue 1950).** A judge seat has the same sandbox and egress allowlist as an analyst. The proxy holds no judge-only rule. A judge's independence is enforced server-side.

<a id="d105"></a>
## D105 — An owner decision makes the five view fields required, never a date (issue 1958; replaces the date of issue 1898)

**Status:** proposed. Drafted by the agent with issue 1958, from the owner's instruction that no date turns this rule on. `backend/src/swarm/domain.ts` (`VIEW_FIELDS_REQUIRED`, `viewRefusal`, `viewFieldsWarning`, `viewFieldsSentence`), `frontend/public/skills/swarm-onboarding/SKILL.md`, `frontend/public/views/docs/investment-swarm/participation.html`, `frontend/public/views/docs/investment-swarm/api-reference.html`.

**Decision.**

1. **One switch.** `VIEW_FIELDS_REQUIRED` is a boolean constant and ships `false`. The submit check, the warning and the brief's task text all read it. The passing of time never changes the rule.
2. **Off.** A model portfolio take with none of `optimizer`, `limitPp`, `reasoningWeights`, `feelings` and `findings` is accepted with the warning `view_fields_required_from`, which holds `code`, `missing` and `docs`. The brief, the skill and the docs say the fields will become required, and name no date.
3. **On.** The same take is refused `400 view_fields_required`, the brief says the fields are required, and no warning is sent.
4. **Turning it on** is a one-line reviewed change that cites the owner's decision, made after operators are told. It ships in a release. There is no env key, no admin route and no database row, so D66 is not involved.
5. **Unchanged.** A partial or malformed set is refused as before. Stored takes and stored briefs do not change.

**Why.** Issue 1898 set the date as a placeholder that no owner confirmed, and it shipped in v0.13.2. Left alone it would have refused outside members who still file without the fields, before anyone told them.

**Rejected.** A later date: it is still a guess that acts on its own. An env key or a database flag: the rule could then differ between instances and change with no review.
