// Compose-layer test for the smoke data path (issue #50; issue #147 removed
// DEMO_HERMETIC and the base-rpc-stub service entirely; issue #1026 wave 6 (P1)
// deleted the smoke overlay, so docker-compose.yml is the one base file). Shells
// `docker compose -f docker-compose.yml config`
// (offline — pure interpolation, no daemon-side state, no containers) and
// asserts the RESOLVED api/worker environment:
//
//   - by default (no knobs) every RPC/analytics knob resolves EMPTY, so
//     backend config.ts falls through to its live production defaults
//     (BASE_RPC_URL https://mainnet.base.org, analytics live);
//   - going through the scripts/lib/smoke-env.ts resolver (the path
//     `bun run smoke` actually takes) pins ANALYTICS_SOURCE=live,
//     BASE_RPC_SOURCE=live, ANALYTICS_FLOOR_SEED=1 explicitly;
//   - an explicit BASE_RPC_URL override beats both defaults.
//
// It also proves the resolver layer (scripts/lib/smoke-env.ts) and the compose
// interpolation layer agree when composed. Docker is a hard dependency of this
// repo's test harness (the backend suite boots ephemeral Postgres through it);
// a missing docker CLI fails this test loudly — never a silent skip
// (test-coverage policy).
import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSmokeEnv } from "../../smoke.ts";
import { COMMITTED_REGIME_CRON, COMMITTED_RESEARCH_CRON, resolveSmokeCadence } from "../../lib/smoke-cadence.ts";
import { scenarioPlan } from "../../lib/smoke-mode.ts";
import { instancePaths } from "../../lib/smoke-state.ts";
import { instanceComposeEnv, SERVICE_BUILD_CONTEXTS, WEBSITE_IMAGE_COMPOSE_FILE } from "../../stack/config.ts";
import { randomBytes } from "node:crypto";
import { planParticipants, type CredentialEntry, type CredentialFile } from "../../lib/swarm/credential-file.ts";
import {
  applyParticipantPlan,
  listRunningParticipants,
  PARTICIPANT_LABEL,
  refusedParticipantsMessage,
  renderParticipantServices,
  writeParticipantFiles,
  type DockerRun,
} from "../../lib/participant-compose.ts";
import { HARNESS_SKILLS } from "../../agent/participant/agent-harness.ts";
import { PERSONA_DIR } from "../../agent/participant/personas.ts";
import { readParticipantConfig, SeatConfigError } from "../../agent/participant/main.ts";
import { ZEN_API_BASE_URL } from "../../lib/opencode-key.ts";
import { homeEnvComposeEnv, smokePassthroughEnv } from "../../lib/smoke-compose-env.ts";
import { credentialEntry, credentialFile, entriesOf, secretsOf, writeParticipantOverlay, type WrittenOverlay } from "./participant-fixture.ts";

const repoRoot = join(import.meta.dir, "../../..");

// The instance a boot hands compose (smoke spec §1.1): a state directory under
// the state root, never the checkout. `config` mounts nothing, so it need not
// exist; it must be absolute, because the compose file has no fallback.
const STATE_ROOT = join(tmpdir(), "rm-compose-config-state");
const INSTANCE = "rm_local_composecfg";
const INSTANCE_DIR = instancePaths(STATE_ROOT, INSTANCE).dir;

interface ComposeConfig {
  services: Record<string, {
    build?: { context?: string; dockerfile?: string; args?: Record<string, string | null> };
    environment?: Record<string, string | null>;
    ports?: Array<{ target?: number; published?: string }>;
    secrets?: Array<{ source: string; target: string }>;
    volumes?: Array<{ source?: string; target?: string; read_only?: boolean }>;
    image?: string;
    pull_policy?: string;
    read_only?: boolean;
    user?: string;
    cap_drop?: string[];
    security_opt?: string[];
    tmpfs?: string[];
    logging?: { driver?: string; options?: Record<string, string> };
    healthcheck?: { test?: string[]; interval?: string; timeout?: string; retries?: number; start_period?: string; disable?: boolean };
    deploy?: { replicas?: number };
    scale?: number;
    restart?: string;
    profiles?: string[];
  }>;
  secrets?: Record<string, { file?: string }>;
  networks?: Record<string, { labels?: Record<string, string> }>;
}

// Base env for the compose call: inherit the caller's env (PATH/HOME/DOCKER_*)
// but STRIP every data-path knob so each case controls them exactly.
function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if ([
      "BASE_RPC_URL", "BASE_RPC_SOURCE", "ANALYTICS_SOURCE", "ANALYTICS_FLOOR_SEED",
      // The instance is set below for every render, never inherited.
      "RM_INSTANCE", "RM_INSTANCE_STATE_DIR", "RM_STATIC_WEB_PORT",
      "HTTP_FETCH_CACHE_TTL_MS", "TOKEN_PRICE_CACHE_TTL_MS",
      "ANALYTICS_TOKEN", "ANALYTICS_TOKEN_FILE_HOST", "COMPOSE_FILE", "COMPOSE_PROJECT_NAME",
      // Cadence knobs (issue #371): only resolveSmokeEnv's stage path may set
      // these, so an ambient value must never leak into a case's resolution.
      "PRODUCER_REGIME_CRON", "PRODUCER_RESEARCH_CRON",
      // Boot-guard operator controls (issue #602): the cases below assert both
      // the set and the unset resolution, so neither may be inherited.
      "RM_ALLOW_HANDLE_NAMESPACE_VIOLATION", "PG_NAMESPACE_GUARD_TIMEOUT_MS",
      // Retired (issue #973); asserted absent from every service below.
      "RM_ALLOW_INSECURE",
      // Build identity is asserted set and unset below; never inherit it.
      "AUM_PRODUCER_REVISION", "RM_BUILD_COMMIT", "RM_BUILD_TAG",
      // The paid CoinGecko key (issue #1047) is asserted set and unset below.
      "COINGECKO_API_KEY",
      // The checkout-.env settings delivered by shell export (issue #1113).
      "PROJECTS_SOURCE", "WEBAUTHN_ORIGIN", "WEBAUTHN_RP_ID", "BASE_RPC_MAX_CALLS_PER_SEC", "BASE_RPC_RATE_BURST",
      "WALLET_BACKFILL_MAX_DAYS_PER_RUN", "WALLET_BACKFILL_MAX_ATTEMPTS_PER_DAY", "GECKO_OHLCV_MIN_INTERVAL_MS",
      // The immutable website-server image (issue 1627), set per render below.
      "RM_WEBSITE_IMAGE",
    ].includes(k)) continue;
    env[k] = v;
  }
  env.SMOKE_PROJECT = "compose-config-test"; // used by labels; avoids interpolation warnings
  // The environment labels docker-compose.yml stamps on every service and
  // on the pgdata volume (scripts/stack/naming.ts). Same reason as above:
  // supplied so `config` resolves without interpolation warnings.
  env.RM_STACK_ENV_CLASS = "local";
  env.RM_STACK_ENV_HASH = "composecfg0";
  // REQUIRED inputs now, not defaults: docker-compose.yml's two port lines are
  // `${VAR:?…}` and `docker compose config` refuses to resolve without them.
  // Values are arbitrary — this test never publishes anything.
  env.WEB_PORT = "18787";
  env.POSTGRES_PORT = "15432";
  // REQUIRED as well, and with no default at all: the instance and its state
  // directory, which the scheduler's token mount and website-server's site
  // mount interpolate (criteria 40, 113).
  env.RM_INSTANCE = INSTANCE;
  env.RM_INSTANCE_STATE_DIR = INSTANCE_DIR;
  // Required by the stage overlay alone (issue 1969): the static web port the instance pins.
  env.RM_STATIC_WEB_PORT = "48787";
  return env;
}

const BASE_COMPOSE_FILES = ["docker-compose.yml"] as const;
// The smoke and the base are ONE composition since the overlay was deleted
// (issue #1026 wave 6, P1). The old name stays as an alias so every case that
// asked for "the smoke composition" asks for the base file.
const DEMO_COMPOSE_FILES = BASE_COMPOSE_FILES;
const STAGE_COMPOSE_FILES = [...DEMO_COMPOSE_FILES, "docker-compose.stage.yml"] as const;
// The immutable website-server overlay (issue 1627). No boot appends it yet
// (P5 does), so it is not one of the compositions iterated below.
const WEBSITE_IMAGE_COMPOSE_FILES = [...BASE_COMPOSE_FILES, WEBSITE_IMAGE_COMPOSE_FILE] as const;
const WEBSITE_IMAGE_KNOBS = { RM_WEBSITE_IMAGE: "rm-website-server:compose-config-test" };
// The three compositions this repo actually boots, in the order the describes
// below iterate them.
const ALL_COMPOSITIONS: ReadonlyArray<readonly string[]> = [
  BASE_COMPOSE_FILES,
  STAGE_COMPOSE_FILES,
];

// ---------------------------------------------------------------------------
// ONE `docker compose config` RUN PER DISTINCT ARGUMENT SET (issue #809).
//
// Every case below reads a RENDERED compose configuration, and rendering one
// shells out to the Docker CLI. On a cold GitHub-hosted `ubuntu-latest` runner
// that costs seconds, which is enough for the 5000 ms Bun gives a test that
// declares no timeout to expire on a diff that changed nothing here: PR #801's
// `unit` run 33355162238 died at 5187 ms with the same test green one commit
// earlier. At roughly one effective concurrency a spurious red costs a full
// re-queue behind the whole merge train, so the budget is not the thing to
// raise — the redundant work is the thing to remove.
//
// So `composeConfig` memoises on its FULL argument set (knobs + compose files +
// profiles), and `PREWARM` renders every distinct set once in a `beforeAll`
// with an explicit budget. Two cases asking for the same rendering then share
// one Docker run and NO test body ever waits on Docker.
//
// The memo key deliberately includes the overlay list and the profile list.
// Several cases here render genuinely DIFFERENT configurations — base vs smoke
// vs stage, the profile-gated member-agent resolution, the resolver's
// `--stage` cadence profile — and collapsing those into one shared render
// would make them pass while asserting against the wrong config, which is
// strictly worse than the flake this removes.
//
// The cache stores the raw JSON TEXT and re-parses per call, so every case gets
// its own object graph: a case that mutated its config could never leak that
// into a sibling.
const renderCache = new Map<string, string>();
let prewarmed = false;
// Settings production's containers got from the checkout `.env` (issue #1113).
const CHECKOUT_ENV_SETTINGS: Record<string, string> = {
  PROJECTS_SOURCE: "live",
  BASE_RPC_URL: "https://rpc.example.invalid",
  WEBAUTHN_ORIGIN: "https://admin.example.invalid",
  WEBAUTHN_RP_ID: "example.invalid",
  BASE_RPC_MAX_CALLS_PER_SEC: "7",
  BASE_RPC_RATE_BURST: "11",
  WALLET_BACKFILL_MAX_DAYS_PER_RUN: "3",
  WALLET_BACKFILL_MAX_ATTEMPTS_PER_DAY: "4",
  GECKO_OHLCV_MIN_INTERVAL_MS: "5000",
};

/** Renders that missed the prewarm — see the regression guard at end of file. */
const coldRendersAfterPrewarm: string[] = [];

function renderKey(
  knobs: Record<string, string>,
  composeFiles: readonly string[],
  profiles: readonly string[],
): string {
  return JSON.stringify({
    files: [...composeFiles],
    profiles: [...profiles],
    knobs: Object.entries(knobs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  });
}

function renderComposeConfig(
  knobs: Record<string, string>,
  composeFiles: readonly string[],
  profiles: readonly string[],
): string {
  const r = Bun.spawnSync(
    [
      // Same `--env-file /dev/null` the stack's own composeArgs() passes, so this
      // dump is the config a boot actually gets — not one coloured by whatever
      // `.env` the checkout this suite runs in happens to carry (a staging
      // checkout carries the deployment's).
      "docker", "compose", "--env-file", "/dev/null",
      ...profiles.flatMap((profile) => ["--profile", profile]),
      ...composeFiles.flatMap((file) => ["-f", file]),
      "config", "--format", "json",
    ],
    { cwd: repoRoot, env: { ...baseEnv(), ...knobs }, stdout: "pipe", stderr: "pipe" },
  );
  if (r.exitCode !== 0) {
    throw new Error(`docker compose config failed (exit ${r.exitCode}): ${new TextDecoder().decode(r.stderr)}`);
  }
  return new TextDecoder().decode(r.stdout);
}

function composeConfig(
  knobs: Record<string, string>,
  composeFiles: readonly string[] = DEMO_COMPOSE_FILES,
  profiles: readonly string[] = [],
): ComposeConfig {
  const key = renderKey(knobs, composeFiles, profiles);
  let json = renderCache.get(key);
  if (json === undefined) {
    if (prewarmed) coldRendersAfterPrewarm.push(key);
    json = renderComposeConfig(knobs, composeFiles, profiles);
    renderCache.set(key, json);
  }
  return JSON.parse(json) as ComposeConfig;
}

interface RenderArgs {
  knobs: Record<string, string>;
  files: readonly string[];
  profiles?: readonly string[];
}

// Every distinct rendering the cases below ask for. Adding a case that needs a
// new one without listing it here is caught mechanically by the regression
// guard at the end of this file, not left to be rediscovered as a flake.
//
// The INPUT knobs are duplicated here on purpose: the values a case asserts on
// stay written out in the case itself, so mutating an expected value still
// turns that case red.
/** The stage overlay as `--static-port --instance <name>` renders it: the values are the stack's own (instanceComposeEnv). */
const staticPortKnobs = (instance: string) => instanceComposeEnv({ name: instance, stateDir: INSTANCE_DIR });

const PREWARM: readonly RenderArgs[] = [
  // "--static-port publishes website-server on the instance's port only" (issue 1969).
  ...["stage_target", "rm_prod"].map((instance): RenderArgs => ({ knobs: staticPortKnobs(instance), files: STAGE_COMPOSE_FILES })),
  ...ALL_COMPOSITIONS.flatMap((files): RenderArgs[] => [
    // "AUM producer revision reaches every backend image build", explicit.
    { knobs: { AUM_PRODUCER_REVISION: "git-fixture-abc123" }, files },
    // The AC-ID-03 build-identity cases, explicit. (Their unset baseline is the
    // `{}` render below, shared with every other unset case.)
    { knobs: { RM_BUILD_COMMIT: "abc123def456", RM_BUILD_TAG: "v0.5.0-rc.2" }, files },
    // The unset baseline: the revision cases, the healthcheck sweep, and the
    // boot-guard "even when UNSET" cases all read it.
    { knobs: {}, files },
    // "boot-guard operator controls reach the api container", both set.
    {
      knobs: { RM_ALLOW_HANDLE_NAMESPACE_VIOLATION: "1", PG_NAMESPACE_GUARD_TIMEOUT_MS: "15000" },
      files,
    },
    // "TRUST_PROXY reaches the api container" — a host shell trying to
    // override the hardcoded literal back off.
    { knobs: { TRUST_PROXY: "0" }, files },
    // "the paid CoinGecko key reaches the worker lanes only" (issue #1047).
    { knobs: { COINGECKO_API_KEY: "cg-compose-test-key" }, files },
    // "settings production got from the checkout .env reach the containers" (issue #1113).
    { knobs: smokePassthroughEnv(CHECKOUT_ENV_SETTINGS), files },
  ]),
  // "production capability TTLs" — explicit TTLs, base composition only.
  {
    knobs: { HTTP_FETCH_CACHE_TTL_MS: "45000", TOKEN_PRICE_CACHE_TTL_MS: "90000" },
    files: BASE_COMPOSE_FILES,
  },
  // P1: the data-path passthroughs reach api and worker-analytics.
  { knobs: { BASE_RPC_URL: "http://127.0.0.1:9999", ANALYTICS_SOURCE: "live" }, files: DEMO_COMPOSE_FILES },
  // "explicit BASE_RPC_URL override is honored".
  { knobs: { BASE_RPC_URL: "http://127.0.0.1:9999" }, files: DEMO_COMPOSE_FILES },
  // "the rmFUND flow keys reach the api and the worker" (issue 1787).
  { knobs: {
    FLOW_QUEUE_ADDRESS: "0xbb414d1536fef6c240e984a24f777ca0958e5439",
    FLOW_FUND_ADDRESS: "0xb2c17a384b6fc03d96d77f39e016ad7b9e34af2b",
    FLOW_INDEX_DEPLOY_BLOCK: "123456",
    FLOW_EXPLORER_ADDRESSES: "0x1111111111111111111111111111111111111111",
    FLOW_RPC_URL: "https://flow-rpc.example.invalid",
  }, files: DEMO_COMPOSE_FILES },
  // The resolver-driven renders. The non-stage and stage cadence profiles are
  // DIFFERENT argument sets and keep their own renders; `resolveSmokeEnv({})`
  // and `resolveSmokeEnv({}, { stage: false })` resolve to the same composeEnv
  // and legitimately share one.
  { knobs: resolveSmokeEnv({}).composeEnv, files: DEMO_COMPOSE_FILES },
  { knobs: resolveSmokeEnv({}, { stage: false }).composeEnv, files: DEMO_COMPOSE_FILES },
  { knobs: resolveSmokeEnv({}, { stage: true }).composeEnv, files: DEMO_COMPOSE_FILES },
  // "member-agent compose template — zero ambient model configuration".
  {
    knobs: { OPENCODE_API_KEY: "planted-compose-secret", AGENT_MODEL: "opencode/planted-model" },
    files: DEMO_COMPOSE_FILES,
  },
  {
    knobs: { ANALYTICS_TOKEN_FILE_HOST: "/tmp/robotmoney-smoke-session-secrets/analytics-token" },
    files: DEMO_COMPOSE_FILES,
  },
  // "the retired per-property cache knobs are NOT compose passthroughs anymore".
  { knobs: { FETCH_CACHE_TTL_MS: "123", GECKO_PRICE_CACHE_TTL_MS: "456" }, files: DEMO_COMPOSE_FILES },
  // The profile-gated member-agent resolution.
  { knobs: {}, files: DEMO_COMPOSE_FILES, profiles: ["member-agent"] },
  // "the controls are scoped to the api".
  { knobs: { RM_ALLOW_HANDLE_NAMESPACE_VIOLATION: "1" }, files: DEMO_COMPOSE_FILES },
  // Issue #973: a shell that still exports the retired RM_ALLOW_INSECURE delivers it to no service.
  { knobs: { RM_ALLOW_INSECURE: "1" }, files: DEMO_COMPOSE_FILES },
  // Issue 1627: website-server from its immutable image.
  { knobs: WEBSITE_IMAGE_KNOBS, files: WEBSITE_IMAGE_COMPOSE_FILES },
];

// The whole file's Docker cost, paid once, outside any case's budget.
//
// SIZED AGAINST A DEGRADED SHARED RUNNER, NOT THIS WORKSTATION — and against a
// real measurement of one, not an extrapolation. The local loop takes ~3.5 s,
// but that is the wrong number to multiply.
//
// THE DATUM: the very run this issue is about. GitHub Actions run 33355162238
// attempt 1 (PR #801, `unit` job) is still retrievable —
//   gh api repos/robotmoney/robotmoney-frontend/actions/runs/33355162238/attempts/1/logs
// — and its group for this file spans 03:52:19.465 to 03:52:29.953, i.e. 10.49 s
// for what were then 43 renders. The shape is NOT "uniformly slow": the 5186.99 ms
// case was the FIRST in the file, and all 42 cases after it ran at a mean of
// 126 ms, none above 260 ms. So the degradation is ONE cold Docker CLI start-up
// of ~5.2 s plus ~0.13 s per render, which puts these 18 renders at about 7.4 s
// on that runner. 300 s is ~40x that.
//
// Say "extrapolated" if you ever have to extrapolate. An earlier revision of
// this comment inherited a bound of 44-92 s — 1.7-5.2 s per render, obtained by
// multiplying the single 5187 ms datapoint by 18 — and wrote it down as
// "measured". It was 6-12x too high, and the next reader who checks would have
// been right to stop trusting the rest of this comment.
//
// The bound must stay explicit and must stay generous. On bun 1.3.5
// a `beforeAll` with NO timeout argument expires at 5000.16 ms, so dropping
// this argument would silently put the prewarm back under the same default
// that reddened PR #801 and make the whole hoist a no-op on CI. A budget only a
// small multiple of the real cost would just move the flake into the hook, and
// 300 s costs nothing unless a render actually exceeds it — which the profile
// above says will not happen.
//
// It is still bounded, so a genuinely wedged Docker fails loudly in five
// minutes instead of running out the job. (The enclosing bound is GitHub's
// 6-hour default — neither unit.yml nor integration.yml sets `timeout-minutes`
// — so this is the only tight limit on a hung render.) A missing or broken
// docker CLI throws here and turns the whole file RED — never a silent skip
// (test-coverage policy).
const PREWARM_TIMEOUT_MS = 300_000;

beforeAll(() => {
  for (const { knobs, files, profiles } of PREWARM) composeConfig(knobs, files, profiles ?? []);
  prewarmed = true;
}, PREWARM_TIMEOUT_MS);

function serviceEnv(cfg: ComposeConfig, svc: string): Record<string, string | null> {
  const env = cfg.services?.[svc]?.environment;
  if (!env) throw new Error(`compose config has no environment for service "${svc}"`);
  return env;
}

// Every service whose process reads the Base RPC / analytics knobs: the api and
// both worker lanes (issue #107 topology — analytics/research). NOT
// `system-scheduler`: it reads no data-path knob and holds no provider
// credential (system-scheduler-spec.md §7).
const RPC_CONSUMERS = ["api", "worker-analytics"] as const;
const HTTP_CACHE_CONSUMERS = [...RPC_CONSUMERS, "analytics-producer"] as const;
// Every service built from backend/Dockerfile. `system-scheduler` is here and
// NOT in RPC_CONSUMERS above: it ships from the same image (so the identity
// build args must reach it) while reading none of that image's data-path
// configuration.
const BACKEND_IMAGE_BUILDS = [...RPC_CONSUMERS, "system-scheduler", "analytics-producer"] as const;

describe("--static-port publishes website-server on the instance's port only (issue 1969)", () => {
  for (const [instance, port] of [["stage_target", "28787"], ["rm_prod", "48787"]] as const) {
    test(`--instance ${instance}: one website-server mapping, on ${port}, and no other fixed port in the stack`, () => {
      const services = composeConfig(staticPortKnobs(instance), STAGE_COMPOSE_FILES).services ?? {};
      expect((services["website-server"]!.ports ?? []).map((p) => [p.target, p.published])).toEqual([[8080, port]]);
      const fixed = Object.entries(services).flatMap(([name, s]) => (s.ports ?? []).filter((p) => p.published).map(() => name));
      expect(fixed).toEqual(["website-server"]);
    });
  }
});

describe("AUM producer revision reaches every backend image build", () => {
  // The same three file lists PREWARM renders — shared so a case can never ask
  // for a composition the prewarm did not pay for.
  const COMPOSITIONS: Array<readonly [string, readonly string[]]> = [
    ["base", BASE_COMPOSE_FILES],
    ["stage", STAGE_COMPOSE_FILES],
  ];

  for (const [label, files] of COMPOSITIONS) {
    test(`${label} passes the exact explicit revision to every backend Docker build`, () => {
      const cfg = composeConfig({ AUM_PRODUCER_REVISION: "git-fixture-abc123" }, files);
      for (const service of BACKEND_IMAGE_BUILDS) {
        expect(`${service}:${cfg.services[service]?.build?.args?.AUM_PRODUCER_REVISION ?? "missing"}`)
          .toBe(`${service}:git-fixture-abc123`);
      }
    });

    test(`${label} preserves honest unavailable semantics when the revision is unset`, () => {
      const cfg = composeConfig({}, files);
      for (const service of BACKEND_IMAGE_BUILDS) {
        expect(`${service}:${cfg.services[service]?.build?.args?.AUM_PRODUCER_REVISION ?? ""}`)
          .toBe(`${service}:`);
      }
    });
  }

  test("the Dockerfile exposes only the explicit build argument, with no fallback", async () => {
    const dockerfile = await Bun.file(join(repoRoot, "backend/Dockerfile")).text();
    expect(dockerfile).toMatch(/^ARG AUM_PRODUCER_REVISION$/m);
    expect(dockerfile).toMatch(/^ENV AUM_PRODUCER_REVISION=\$AUM_PRODUCER_REVISION$/m);
    expect(dockerfile).not.toMatch(/AUM_PRODUCER_REVISION=.*(?:unknown|package|date|timestamp)/i);
  });

  // AC-ID-03. The image's OWN identity travels the same way and under the same
  // rule: an explicit build arg, baked as ENV, with no substitute when it is
  // absent. `/version` reports whatever this carries, so a fallback here would
  // become a confident wrong answer to "is staging running the pinned RC".
  for (const [label, files] of COMPOSITIONS) {
    test(`${label} passes the resolved build commit and tag to every backend Docker build`, () => {
      const cfg = composeConfig({ RM_BUILD_COMMIT: "abc123def456", RM_BUILD_TAG: "v0.5.0-rc.2" }, files);
      for (const service of BACKEND_IMAGE_BUILDS) {
        expect(`${service}:${cfg.services[service]?.build?.args?.RM_BUILD_COMMIT ?? "missing"}`)
          .toBe(`${service}:abc123def456`);
        expect(`${service}:${cfg.services[service]?.build?.args?.RM_BUILD_TAG ?? "missing"}`)
          .toBe(`${service}:v0.5.0-rc.2`);
      }
    });

    test(`${label} leaves the build identity blank when it is unset, never substituted`, () => {
      const cfg = composeConfig({}, files);
      for (const service of BACKEND_IMAGE_BUILDS) {
        expect(`${service}:${cfg.services[service]?.build?.args?.RM_BUILD_COMMIT ?? ""}`).toBe(`${service}:`);
        expect(`${service}:${cfg.services[service]?.build?.args?.RM_BUILD_TAG ?? ""}`).toBe(`${service}:`);
      }
    });

    test(`${label} never re-declares the baked identity as a runtime environment entry`, () => {
      // An `environment:` entry with a blank default would override the ENV the
      // Dockerfile baked and erase the identity — the one way this wiring can
      // fail silently rather than loudly.
      const cfg = composeConfig({}, files);
      for (const service of BACKEND_IMAGE_BUILDS) {
        const env = (cfg.services[service]?.environment ?? {}) as Record<string, unknown>;
        expect(`${service}:${Object.keys(env).filter((k) => k.startsWith("RM_BUILD_")).join(",")}`).toBe(`${service}:`);
      }
    });
  }

  test("the Dockerfile bakes the build identity with no fallback", async () => {
    const dockerfile = await Bun.file(join(repoRoot, "backend/Dockerfile")).text();
    for (const name of ["RM_BUILD_COMMIT", "RM_BUILD_TAG"]) {
      expect(dockerfile).toMatch(new RegExp(`^ARG ${name}$`, "m"));
      expect(dockerfile).toMatch(new RegExp(`^ENV ${name}=\\$${name}$`, "m"));
      expect(dockerfile).not.toMatch(new RegExp(`${name}=.*(?:unknown|package|date|timestamp)`, "i"));
    }
    // Nothing in the image may ask git at runtime — the container has no
    // repository, and on a staging host the nearest one is the unpinned
    // checkout AC-ID-03 exists to catch. Comments may DISCUSS git; no
    // instruction may invoke it.
    const instructions = dockerfile.split("\n").filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));
    expect(instructions.filter((l) => /\bgit\b/.test(l))).toEqual([]);
  });
});

describe("docker compose config — production capability TTLs", () => {
  test("base compose leaves optional TTLs blank so backend defaults remain authoritative", () => {
    const cfg = composeConfig({}, BASE_COMPOSE_FILES);
    for (const svc of HTTP_CACHE_CONSUMERS) {
      expect(serviceEnv(cfg, svc).HTTP_FETCH_CACHE_TTL_MS ?? "").toBe("");
    }
    for (const svc of RPC_CONSUMERS) {
      expect(serviceEnv(cfg, svc).TOKEN_PRICE_CACHE_TTL_MS ?? "").toBe("");
    }
    expect("TOKEN_PRICE_CACHE_TTL_MS" in serviceEnv(cfg, "analytics-producer")).toBe(false);
  });

  test("base compose honors explicit TTLs only on services that consume them", () => {
    const cfg = composeConfig(
      { HTTP_FETCH_CACHE_TTL_MS: "45000", TOKEN_PRICE_CACHE_TTL_MS: "90000" },
      BASE_COMPOSE_FILES,
    );
    for (const svc of HTTP_CACHE_CONSUMERS) {
      expect(serviceEnv(cfg, svc).HTTP_FETCH_CACHE_TTL_MS).toBe("45000");
    }
    for (const svc of RPC_CONSUMERS) {
      expect(serviceEnv(cfg, svc).TOKEN_PRICE_CACHE_TTL_MS).toBe("90000");
    }
    expect("TOKEN_PRICE_CACHE_TTL_MS" in serviceEnv(cfg, "analytics-producer")).toBe(false);
  });
});

describe("docker compose config — smoke data path resolution", () => {
  test("the default network is explicitly attributable when no containers survive", () => {
    const labels = composeConfig({}).networks?.default?.labels;
    expect(labels).toMatchObject({
      "robotmoney.smoke.network": "1",
      "robotmoney.smoke.project": "compose-config-test",
      "robotmoney.env": "local",
      "robotmoney.env.hash": "composecfg0",
    });
  });

  test("the complete compose model parses with no token of any kind in its environment (spec §3, D52)", () => {
    const cfg = composeConfig({});
    // No shared `analytics_token` secret any more: each holder mounts its own
    // token directory from the instance's state directory.
    expect(cfg.secrets ?? {}).toEqual({});
    expect(cfg.services["postgres"]).toBeDefined();
    expect(cfg.services["api"]).toBeDefined();
  });

  test("no base-rpc-stub service exists anymore", () => {
    const cfg = composeConfig({});
    expect(cfg.services?.["base-rpc-stub"]).toBeUndefined();
  });

  test("default (no knobs) resolves the LIVE path: RPC/analytics knobs empty → backend live defaults", () => {
    const cfg = composeConfig({});
    for (const svc of RPC_CONSUMERS) {
      const env = serviceEnv(cfg, svc);
      // Empty ⇒ backend config.ts falls through to https://mainnet.base.org and
      // resolveAnalyticsSource/resolveBaseRpcSource treat "" as live.
      expect(env.BASE_RPC_URL ?? "").toBe("");
      expect(env.ANALYTICS_SOURCE ?? "").toBe("");
      expect(env.BASE_RPC_SOURCE ?? "").toBe("");
      expect(env.ANALYTICS_FLOOR_SEED ?? "").toBe("");
    }
  });

  test("explicit BASE_RPC_URL override is honored", () => {
    const cfg = composeConfig({ BASE_RPC_URL: "http://127.0.0.1:9999" });
    for (const svc of RPC_CONSUMERS) {
      expect(serviceEnv(cfg, svc).BASE_RPC_URL).toBe("http://127.0.0.1:9999");
    }
  });

  test("compose layer agrees with the scripts/lib/smoke-env.ts resolver layer", () => {
    // The resolver (the path `bun run smoke` actually takes) sets
    // ANALYTICS_SOURCE=live + BASE_RPC_SOURCE=live + floor seed 1 and leaves
    // BASE_RPC_URL unset; compose must pass those through untouched.
    const live = composeConfig(resolveSmokeEnv({}).composeEnv);
    for (const svc of RPC_CONSUMERS) {
      const env = serviceEnv(live, svc);
      expect(env.BASE_RPC_URL ?? "").toBe(""); // unset → backend live default
      expect(env.ANALYTICS_SOURCE).toBe("live");
      expect(env.BASE_RPC_SOURCE).toBe("live");
      expect(env.ANALYTICS_FLOOR_SEED).toBe("1");
    }
  });

  test("no assignment in either compose layer can resolve BASE_RPC_URL to live mainnet", () => {
    // Even with every knob unset the resolved value must never BE mainnet —
    // the live default lives in backend config.ts, not in a compose literal.
    const cfg = composeConfig({});
    for (const svc of RPC_CONSUMERS) {
      expect(serviceEnv(cfg, svc).BASE_RPC_URL ?? "").not.toContain("mainnet.base.org");
    }
  });
});

// Issue #371: the smoke's cadence PROFILE reaches the analytics-producer through
// resolveSmokeEnv's composeEnv, so swarm cadence and research cadence are
// stated in one file (scripts/lib/smoke-cadence.ts). These cases run the real
// `docker compose config` interpolation, which is the only thing that proves the
// container would actually receive those cron strings.
describe("analytics-producer cron resolution — the smoke cadence profile (issue #371)", () => {
  test("the STAGE path resolves the realistic profile's 3-hourly research/regime timers", () => {
    const stage = resolveSmokeCadence({ stage: true });
    const resolution = resolveSmokeEnv({}, { stage: true });
    // The resolver emits them…
    expect(resolution.composeEnv.PRODUCER_RESEARCH_CRON).toBe(stage.researchCron);
    expect(resolution.composeEnv.PRODUCER_REGIME_CRON).toBe(stage.regimeCron);
    // …and compose resolves the producer service to exactly those values.
    const env = serviceEnv(composeConfig(resolution.composeEnv), "analytics-producer");
    expect(env.PRODUCER_RESEARCH_CRON).toBe("0 */3 * * *");
    expect(env.PRODUCER_REGIME_CRON).toBe("30 */3 * * *");
    expect(env.PRODUCER_RESEARCH_CRON).toBe(stage.researchCron);
    expect(env.PRODUCER_REGIME_CRON).toBe(stage.regimeCron);
  });

  test("the NON-STAGE path injects nothing and resolves the committed production defaults", () => {
    const resolution = resolveSmokeEnv({}, { stage: false });
    expect("PRODUCER_RESEARCH_CRON" in resolution.composeEnv).toBe(false);
    expect("PRODUCER_REGIME_CRON" in resolution.composeEnv).toBe(false);
    const env = serviceEnv(composeConfig(resolution.composeEnv), "analytics-producer");
    expect(env.PRODUCER_RESEARCH_CRON).toBe("0 23 * * *");
    expect(env.PRODUCER_REGIME_CRON).toBe("30 22 * * *");
    // Same strings the fast profile states, so the single-source claim holds.
    expect(env.PRODUCER_RESEARCH_CRON).toBe(COMMITTED_RESEARCH_CRON);
    expect(env.PRODUCER_REGIME_CRON).toBe(COMMITTED_REGIME_CRON);
  });

  test("omitting the option entirely is the non-stage path — CI can never opt in by accident", () => {
    const env = serviceEnv(composeConfig(resolveSmokeEnv({}).composeEnv), "analytics-producer");
    expect(env.PRODUCER_RESEARCH_CRON).toBe(COMMITTED_RESEARCH_CRON);
    expect(env.PRODUCER_REGIME_CRON).toBe(COMMITTED_REGIME_CRON);
  });

  test("the two paths really do resolve DIFFERENT producer schedules", () => {
    const stage = serviceEnv(composeConfig(resolveSmokeEnv({}, { stage: true }).composeEnv), "analytics-producer");
    const plain = serviceEnv(composeConfig(resolveSmokeEnv({}, { stage: false }).composeEnv), "analytics-producer");
    expect(stage.PRODUCER_RESEARCH_CRON).not.toBe(plain.PRODUCER_RESEARCH_CRON);
    expect(stage.PRODUCER_REGIME_CRON).not.toBe(plain.PRODUCER_REGIME_CRON);
  });
});

describe("member-agent compose template — zero ambient model configuration", () => {
  test("OPENCODE_API_KEY and AGENT_MODEL never propagate through service environment", () => {
    const cfg = composeConfig({
      OPENCODE_API_KEY: "planted-compose-secret",
      AGENT_MODEL: "opencode/planted-model",
    });
    const env = cfg.services?.["member-agent"]?.environment ?? {};
    expect("OPENCODE_API_KEY" in env).toBe(false);
    expect("AGENT_MODEL" in env).toBe(false);
  });

  test("the producer's own token directory is mounted into the producer only, never the worker, the member-agent or the api", () => {
    const cfg = composeConfig({});
    const holderDir = "tokens/analytics-producer";
    expect(cfg.services["analytics-producer"]?.environment?.ANALYTICS_TOKEN_FILE).toBe("/run/rm-token/token");
    const mounts = (svc: string) => JSON.stringify(cfg.services[svc]?.volumes ?? []);
    expect(mounts("analytics-producer")).toContain(holderDir);
    // The pipeline worker presents its own holder's token and nothing else
    // (issue 1034, D75).
    expect(mounts("worker-analytics")).toContain("tokens/pipeline-worker");
    for (const svc of ["worker-analytics", "member-agent", "api", "system-scheduler", "website-server"]) {
      expect({ svc, mounted: mounts(svc).includes(holderDir) }).toEqual({ svc, mounted: false });
    }
    // The scheduler mounts its own holder's directory and nothing else of the instance.
    expect(mounts("system-scheduler")).toContain("tokens/system-scheduler");
    for (const svc of Object.keys(cfg.services)) {
      expect({ svc, secrets: cfg.services[svc]?.secrets ?? [] }).toEqual({ svc, secrets: [] });
      expect({ svc, operator: mounts(svc).includes("tokens/operator") }).toEqual({ svc, operator: false });
    }
  });
});

describe("smoke-specific behavior is selected by explicit orchestration", () => {
  test("compose carries no generic smoke-mode environment marker", () => {
    const cfg = composeConfig({});
    for (const svc of RPC_CONSUMERS) {
      expect(Object.keys(serviceEnv(cfg, svc))).not.toContain(["DEMO", "MODE"].join("_"));
    }
  });

  test("smoke and smoke share one-hour capability TTLs; production keeps backend defaults", () => {
    const normal = composeConfig(resolveSmokeEnv({}).composeEnv);
    const smoke = composeConfig(resolveSmokeEnv({}).composeEnv);
    for (const svc of HTTP_CACHE_CONSUMERS) {
      expect(serviceEnv(normal, svc).HTTP_FETCH_CACHE_TTL_MS).toBe("3600000");
      expect(serviceEnv(smoke, svc).HTTP_FETCH_CACHE_TTL_MS).toBe("3600000");
    }
    for (const svc of RPC_CONSUMERS) {
      expect(serviceEnv(normal, svc).TOKEN_PRICE_CACHE_TTL_MS).toBe("3600000");
      expect(serviceEnv(smoke, svc).TOKEN_PRICE_CACHE_TTL_MS).toBe("3600000");
    }
  });

  test("the retired per-property cache knobs are NOT compose passthroughs anymore", () => {
    // Setting retired knobs in the caller env must not reach any container.
    const cfg = composeConfig({ FETCH_CACHE_TTL_MS: "123", GECKO_PRICE_CACHE_TTL_MS: "456" });
    for (const svc of RPC_CONSUMERS) {
      const env = serviceEnv(cfg, svc);
      expect("FETCH_CACHE_TTL_MS" in env).toBe(false);
      expect("GECKO_PRICE_CACHE_TTL_MS" in env).toBe(false);
    }
  });

  test("smoke and twin share one migrate path with scenario-specific initialization", async () => {
    const smoke = scenarioPlan(false);
    const twin = scenarioPlan(true);

    expect(smoke.migrateEnv).toEqual({ SMOKE_SEED_PROJECTS: "1" });
    expect(twin.migrateEnv).toEqual({});
    // `--seed-smoke-schedules` is gone: backend/src/db/migrate.ts has parsed no
    // such flag since 17e978bf, so every simulation boot passed an argument
    // that reached nothing (issue #1026). No scenario carries script args now.
    expect("migrateScriptArgs" in smoke).toBe(false);
    expect("migrateScriptArgs" in twin).toBe(false);

    const smokeMain = await Bun.file(join(repoRoot, "scripts/lib/smoke-main.ts")).text();
    expect(smokeMain.match(/await stack\.up\(/g) ?? []).toHaveLength(1);
    // The smoke no longer migrates in a container: its database half runs
    // first, on the host (`prepareDatabase`), and `--migrate` is the migrate
    // run as rm_owner under the target lock — so the stack's legacy
    // in-container migrate step is off and no migrate env reaches it.
    expect(smokeMain).toContain("    prepareDatabase,\n    migrate: false,");
    expect(smokeMain).not.toContain("migrateEnv: scenario.migrateEnv");
    expect(smokeMain).toContain('await prepare("migrate")');
    expect(smokeMain).not.toContain("migrateScriptArgs");
    expect(smokeMain).not.toContain("--seed-smoke-schedules");
    // No local mode implies --migrate or --seed (spec §4.3, §5): both are the
    // operator's explicit flags on every data path.
    expect(smokeMain).toContain("if (migrates && !committedSteps.has(\"prepare:migrate\"))");
    expect(smokeMain).toContain("if (seeds && !committedSteps.has(\"prepare:seed\"))");
    expect(smokeMain).toContain("const migrates = requestsMigrate(process.argv);");
    expect(smokeMain).toContain("const seeds = shouldSeed(process.argv);");
    // The producer's seed command runs on EVERY boot, not only under --seed:
    // readiness requires it complete (§6.3, D52), and it is idempotent.
    expect(smokeMain).toContain("initialize: producerSeed");
    // Retired: smoke no longer calls prod-bootstrap.ts's archive-adopt pipeline
    // for any boot, twin included — a twin is already fully populated by its
    // restore and has nothing for an initializer to create.
    expect(smokeMain).not.toContain("prod-bootstrap.ts");
    expect(smokeMain).not.toContain("--already-migrated");
    expect(smokeMain).toContain('"src/producer/index.ts", "seed"');
    expect(smokeMain).not.toContain("v0-seed-bootstrap");
    // `staticPortMode` still reaches the resolvers as the `stage` fact — but it
    // no longer travels alone: PR be6ac57c added `cadence` alongside it, so the
    // exact-literal `{ stage: staticPortMode }` this pinned stopped existing and
    // this assertion went red on the branch tip. Pin the PROPERTY, which is what
    // it was ever about, rather than the punctuation around it.
    expect(smokeMain).toMatch(/\bstage:\s*staticPortMode\b/);
    const stackSrc = await Bun.file(join(repoRoot, "scripts/stack/stack.ts")).text();
    expect(stackSrc).toContain("migrateScriptArgs");
    const stackConfigSrc = await Bun.file(join(repoRoot, "scripts/stack/config.ts")).text();
    expect(`${stackSrc}${stackConfigSrc}`).toMatch(/"-e"/);
    const seed = await Bun.file(join(repoRoot, "backend/src/db/seed.ts")).text();
    expect(seed).toContain("seedSmokeJobSchedules");
    for (const retired of ["DEMO_FAST_SCHEDULES", "DEMO_SLOW_SAMPLERS"]) {
      expect(smokeMain).not.toContain(retired);
      expect(seed).not.toContain(retired);
    }
  });
});

// Docker's json-file driver is UNBOUNDED by default, and a service that simply
// omits `logging:` silently gets that default back — which is why this asserts
// over EVERY resolved service rather than a named list. Container logs are the
// primary debugging surface for a crashing lane, so they must be retained and
// bounded, not merely one or the other.
describe("container logs are bounded on every service", () => {
  test("each resolved service pins a rotating json-file driver", () => {
    const cfg = composeConfig({});
    const services = Object.keys(cfg.services ?? {});
    expect(services.length).toBeGreaterThan(0);

    const unbounded = services.filter((name) => {
      const log = cfg.services[name]?.logging;
      return log?.driver !== "json-file" || !log?.options?.["max-size"] || !log?.options?.["max-file"];
    });

    expect(unbounded).toEqual([]);
  });

  test("retention is large enough to show a crash loop developing", () => {
    const cfg = composeConfig({});
    for (const [name, svc] of Object.entries(cfg.services ?? {})) {
      const files = Number(svc.logging?.options?.["max-file"]);
      expect(`${name}:${files}`).toBe(`${name}:${Math.max(files, 3)}`);
    }
  });
});

// Every standing service must be able to answer "am I still working?" — the
// worker lanes and the analytics producer shipped without one for a long time
// because no honest answer existed for them (a process-existence probe paints a
// WEDGED lane green, which is worse than no check at all). Now that they report
// a work-loop heartbeat (backend/src/ops/heartbeat.ts), the gap is closed, and
// these tests keep it closed.
//
// Iterated over the RESOLVED service set rather than a named list, for the same
// reason as the logging tests above: a service added later that omits a
// healthcheck inherits nothing and would otherwise ship silently unmonitored.
describe("every long-running service reports its own health", () => {
  // Checked against every composition the repo actually boots, not just the
  // smoke one: an overlay that replaces a service's block can drop the base
  // healthcheck, and the stage overlay is what runs the public smoke.
  // The same three file lists PREWARM renders — shared so a case can never ask
  // for a composition the prewarm did not pay for.
  const COMPOSITIONS: Array<readonly [string, readonly string[]]> = [
    ["base", BASE_COMPOSE_FILES],
    ["stage", STAGE_COMPOSE_FILES],
  ];

  for (const [label, files] of COMPOSITIONS) {
    test(`each service resolved by the ${label} composition declares a healthcheck`, () => {
      const cfg = composeConfig({}, files);
      const services = Object.keys(cfg.services ?? {});
      expect(services.length).toBeGreaterThan(0);

      const unmonitored = services.filter((name) => {
        const hc = cfg.services[name]?.healthcheck;
        // `disable: true` is compose's explicit opt-out and counts as no check.
        return hc?.disable === true || !(hc?.test?.length);
      });

      expect(`${label}:${unmonitored.join(",")}`).toBe(`${label}:`);
    });
  }

  test("a slow first boot is not counted as a failure — every app service sets a start_period", () => {
    const cfg = composeConfig({});
    // postgres is exempt by construction: its pg_isready check has no
    // start_period but retries 10x at 5s, which covers first boot the same way.
    const withoutGrace = Object.entries(cfg.services ?? {})
      .filter(([name]) => name !== "postgres")
      .filter(([, svc]) => !svc.healthcheck?.start_period)
      .map(([name]) => name);

    expect(withoutGrace).toEqual([]);
  });

  test("the producer's grace covers the readiness wait it blocks on before its first heartbeat", () => {
    const cfg = composeConfig({});
    // startProducerSchedules blocks in waitForApi for up to 120s before the
    // liveness loop writes anything; a shorter grace would report a healthy
    // producer as failed on every cold boot.
    const seconds = (v: string | undefined) => {
      const m = /^(?:(\d+)m)?(?:(\d+)s)?$/.exec(v ?? "");
      return m ? Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0) : 0;
    };

    expect(seconds(cfg.services["analytics-producer"]?.healthcheck?.start_period)).toBeGreaterThan(120);
  });

  test("the lanes and the producer all run the heartbeat check, not a process-existence probe", () => {
    const cfg = composeConfig({});
    for (const name of ["worker-analytics", "analytics-producer"]) {
      const test_ = cfg.services[name]?.healthcheck?.test ?? [];
      // Pinning the command is the point: `CMD true` / `pgrep bun` would satisfy
      // the "declares a healthcheck" test above while proving nothing.
      expect(`${name}:${test_.join(" ")}`).toBe(`${name}:CMD bun run src/ops/healthcheck.ts`);
    }
  });

  // Criterion 25 (the compose half): Docker, not `bun smoke`, keeps the stack
  // up (spec §1). Every standing service restarts itself after a crash or a
  // daemon restart; postgres was the one that did not, so a reboot brought the
  // services back against no database. Asserted over EVERY resolved service in
  // every composition the smoke renders, not a named list, so a new service
  // that omits the policy goes red on arrival.
  test("every standing service carries `restart: unless-stopped`, in every composition", () => {
    for (const files of ALL_COMPOSITIONS) {
      const cfg = composeConfig({}, files);
      const services = Object.entries(cfg.services);
      expect(services.length).toBeGreaterThan(3);
      for (const [name, svc] of services) {
        expect({ files: files.join("+"), name, restart: svc.restart }).toEqual({ files: files.join("+"), name, restart: "unless-stopped" });
      }
    }
  });

  test("postgres in particular restarts itself: the stack is not up if its database is not", () => {
    expect(composeConfig({}).services.postgres?.restart).toBe("unless-stopped");
  });

  test("the one-shot member-agent template is exempt BY PROFILE GATING, not by being forgotten", () => {
    // It is a `docker compose run` template, not a standing service, so a
    // standing healthcheck is the wrong mechanism for it. That exemption must
    // rest on something the sweep above can see — profile gating keeps it out of
    // the default resolution entirely.
    expect(Object.keys(composeConfig({}).services)).not.toContain("member-agent");

    const gated = composeConfig({}, DEMO_COMPOSE_FILES, ["member-agent"]);
    expect(Object.keys(gated.services)).toContain("member-agent");
    // And it is still a one-shot when it does appear: `restart: no`, so nothing
    // supervises it as a standing process.
    expect(gated.services["member-agent"]?.restart).toBe("no");
    expect(gated.services["member-agent"]?.profiles).toEqual(["member-agent"]);
  });
});

// Issue #1026 wave 6, P1 (compose cleanup). Each case renders the REAL compose
// configuration, so a service, mount or variable that comes back fails here and
// not in a review.
describe("compose cleanup (issue #1026 wave 6, P1)", () => {
  test("docker-compose.smoke.yml is deleted, and no committed compose file names it", async () => {
    expect(existsSync(join(repoRoot, "docker-compose.smoke.yml"))).toBe(false);
    for (const file of ["docker-compose.yml", "docker-compose.stage.yml"]) {
      expect(`${file}:${(await Bun.file(join(repoRoot, file)).text()).includes("docker-compose.smoke.yml")}`).toBe(`${file}:false`);
    }
  });

  test("there is no worker-research service, and no research lane, in any composition", () => {
    for (const files of ALL_COMPOSITIONS) {
      const names = Object.keys(composeConfig({}, files).services);
      expect(names).not.toContain("worker-research");
      expect(names.filter((n) => /research/.test(n))).toEqual([]);
      const lanes = Object.values(composeConfig({}, files).services)
        .map((svc) => svc.environment?.WORKER_LANE)
        .filter((lane): lane is string => typeof lane === "string");
      expect(lanes).toEqual(["analytics"]);
    }
  });

  test("the api mounts no `_static` directory and is handed no STATIC_DIR (D55 (1))", () => {
    for (const files of ALL_COMPOSITIONS) {
      const api = composeConfig({}, files).services.api!;
      expect(JSON.stringify(api.volumes ?? [])).not.toMatch(/_static|\/srv\/frontend/);
      expect("STATIC_DIR" in (api.environment ?? {})).toBe(false);
    }
  });

  test("the stamps the overlay carried now come from the base file: every standing service, the volume and the network", () => {
    const cfg = composeConfig({}) as ComposeConfig & { volumes?: Record<string, { labels?: Record<string, string> }> };
    const labelKeys = ["robotmoney.env", "robotmoney.env.hash", "robotmoney.smoke.project"];
    for (const name of ["postgres", "api", "website-server", "worker-analytics", "system-scheduler", "analytics-producer"]) {
      expect({ name, keys: labelKeys.filter((k) => k in ((cfg.services[name] as { labels?: Record<string, string> }).labels ?? {})) }).toEqual({ name, keys: labelKeys });
    }
    expect(cfg.volumes?.pgdata?.labels?.["robotmoney.smoke"]).toBe("1");
    expect(cfg.networks?.default?.labels?.["robotmoney.smoke.network"]).toBe("1");
  });

  test("the rmFUND flow keys reach the api and the worker from the host environment (issue 1787)", () => {
    const cfg = composeConfig({
      FLOW_QUEUE_ADDRESS: "0xbb414d1536fef6c240e984a24f777ca0958e5439",
      FLOW_FUND_ADDRESS: "0xb2c17a384b6fc03d96d77f39e016ad7b9e34af2b",
      FLOW_INDEX_DEPLOY_BLOCK: "123456",
      FLOW_EXPLORER_ADDRESSES: "0x1111111111111111111111111111111111111111",
      FLOW_RPC_URL: "https://flow-rpc.example.invalid",
    });
    const api = serviceEnv(cfg, "api");
    expect([api.FLOW_QUEUE_ADDRESS, api.FLOW_FUND_ADDRESS]).toEqual([
      "0xbb414d1536fef6c240e984a24f777ca0958e5439", "0xb2c17a384b6fc03d96d77f39e016ad7b9e34af2b",
    ]);
    const worker = serviceEnv(cfg, "worker-analytics");
    expect([worker.FLOW_QUEUE_ADDRESS, worker.FLOW_FUND_ADDRESS, worker.FLOW_INDEX_DEPLOY_BLOCK, worker.FLOW_EXPLORER_ADDRESSES, worker.FLOW_RPC_URL]).toEqual([
      "0xbb414d1536fef6c240e984a24f777ca0958e5439", "0xb2c17a384b6fc03d96d77f39e016ad7b9e34af2b", "123456",
      "0x1111111111111111111111111111111111111111", "https://flow-rpc.example.invalid",
    ]);
  });

  test("the data-path passthroughs the overlay carried still reach the api and the worker", () => {
    const cfg = composeConfig({ BASE_RPC_URL: "http://127.0.0.1:9999", ANALYTICS_SOURCE: "live" });
    for (const name of ["api", "worker-analytics"]) {
      const env = serviceEnv(cfg, name);
      expect({ name, url: env.BASE_RPC_URL, source: env.ANALYTICS_SOURCE }).toEqual({ name, url: "http://127.0.0.1:9999", source: "live" });
    }
  });
});

// Criterion 40 (D52): instance state lives under the state root, never in the
// checkout, and the compose file has no `./.agents/state` fallback. Criterion
// 113: the scheduler mounts its own token directory, nothing wider. Asserted
// over the RENDERED configuration of every composition, so a mount spelled any
// other way is caught.
describe("instance state is mounted from the state root, never the checkout (criteria 40, 113)", () => {
  /** Every bind mount source of every service in `cfg`, as `service: source -> target`. */
  const binds = (cfg: ComposeConfig) =>
    Object.entries(cfg.services).flatMap(([name, svc]) =>
      (svc.volumes ?? []).filter((v) => v.source?.startsWith("/")).map((v) => ({ name, source: v.source!, target: v.target, ro: v.read_only === true })));

  for (const files of [DEMO_COMPOSE_FILES, STAGE_COMPOSE_FILES]) {
    const label = files.join("+");

    test(`${label}: the scheduler mounts exactly tokens/system-scheduler, read-only, from the instance directory`, () => {
      const scheduler = binds(composeConfig({}, files)).filter((b) => b.name === "system-scheduler");
      expect(scheduler).toEqual([
        { name: "system-scheduler", source: join(INSTANCE_DIR, "tokens", "system-scheduler"), target: "/run/rm-token", ro: true },
      ]);
      expect(serviceEnv(composeConfig({}, files), "system-scheduler").SCHEDULER_TOKEN_FILE).toBe("/run/rm-token/token");
    });

    test(`${label}: website-server serves the instance's web directory, read-only`, () => {
      const web = binds(composeConfig({}, files)).filter((b) => b.name === "website-server");
      expect(web).toEqual([{ name: "website-server", source: join(INSTANCE_DIR, "web"), target: "/srv/web", ro: true }]);
    });

    test(`${label}: no service mounts anything under the checkout's .agents/`, () => {
      const offenders = binds(composeConfig({}, files)).filter((b) => b.source.startsWith(join(repoRoot, ".agents")));
      expect(offenders).toEqual([]);
    });
  }

  test("red control: without RM_INSTANCE_STATE_DIR the compose file refuses to render — it never falls back", () => {
    const env = baseEnv();
    delete env.RM_INSTANCE_STATE_DIR;
    const r = Bun.spawnSync(
      ["docker", "compose", "--env-file", "/dev/null", ...DEMO_COMPOSE_FILES.flatMap((f) => ["-f", f]), "config", "--format", "json"],
      { cwd: repoRoot, env, stdout: "pipe", stderr: "pipe" },
    );
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr.toString()).toContain("RM_INSTANCE_STATE_DIR");
  }, 30_000);
});

// The plan id's image input (D52) is SERVICE_BUILD_CONTEXTS: the Git tree of
// each service's build context. A literal map, so it must agree with the
// build contexts compose actually resolves, or the plan would hash the wrong
// tree for a service.
describe("SERVICE_BUILD_CONTEXTS is the compose files' own build contexts (criterion 38)", () => {
  test("every built service, member-agent included, resolves to the context the map names", () => {
    const cfg = composeConfig({}, DEMO_COMPOSE_FILES, ["member-agent"]);
    const rendered = Object.fromEntries(
      Object.entries(cfg.services)
        .filter(([, svc]) => svc.build?.context)
        .map(([name, svc]) => [name, svc.build!.context === repoRoot ? "." : svc.build!.context!.slice(repoRoot.length + 1)]),
    );
    expect(rendered).toEqual({ ...SERVICE_BUILD_CONTEXTS });
  });
});

// The handle/id namespace boot guard's two OPERATOR CONTROLS (issue #602): the
// emergency override RM_ALLOW_HANDLE_NAMESPACE_VIOLATION and the wall-clock
// budget PG_NAMESPACE_GUARD_TIMEOUT_MS.
//
// WHY THIS LIVES HERE AND NOT IN backend/tests. The backend suite spawns the
// entrypoint with `env: { ..., RM_ALLOW_HANDLE_NAMESPACE_VIOLATION: "1" }`,
// which proves the CODE honours the variable and can prove nothing about
// whether the variable ever ARRIVES: Bun.spawn bypasses compose entirely. The
// api service's `environment:` block is an ALLOWLIST — no compose file here has
// an `env_file:` and backend/Dockerfile sets no ENV — so a variable that block
// does not name is never delivered to the container, and the failure is
// perfectly silent: an override that was never delivered and one that was never
// set produce byte-identical output, while the then-current deployment runbook
// told a paged operator to set it and redeploy. That is the gap these cases
// close, and they close it the only way it can be closed — against the RENDERED
// compose configuration, over every composition the repo actually boots.
describe("boot-guard operator controls reach the api container (issue #602)", () => {
  // The same three file lists PREWARM renders — shared so a case can never ask
  // for a composition the prewarm did not pay for.
  const COMPOSITIONS: Array<readonly [string, readonly string[]]> = [
    ["base", BASE_COMPOSE_FILES],
    ["stage", STAGE_COMPOSE_FILES],
  ];
  const CONTROLS = ["RM_ALLOW_HANDLE_NAMESPACE_VIOLATION", "PG_NAMESPACE_GUARD_TIMEOUT_MS"] as const;

  for (const [label, files] of COMPOSITIONS) {
    test(`the ${label} composition DELIVERS both controls to the api when they are set`, () => {
      const env = serviceEnv(
        composeConfig(
          { RM_ALLOW_HANDLE_NAMESPACE_VIOLATION: "1", PG_NAMESPACE_GUARD_TIMEOUT_MS: "15000" },
          files,
        ),
        "api",
      );
      // The values, not merely the keys: a `${VAR}` that resolved to the wrong
      // thing would satisfy a presence check and still lose the override.
      expect(env.RM_ALLOW_HANDLE_NAMESPACE_VIOLATION).toBe("1");
      expect(env.PG_NAMESPACE_GUARD_TIMEOUT_MS).toBe("15000");
    });

    test(`the ${label} composition names both controls even when they are UNSET`, () => {
      // The allowlist entries must exist unconditionally. If they were only
      // present when the operator happened to have them exported, the rendered
      // config would look fine on the box that set them and lose them on the
      // one that did not.
      const env = serviceEnv(composeConfig({}, files), "api");
      for (const key of CONTROLS) {
        expect(`${label}:${key}:${key in env}`).toBe(`${label}:${key}:true`);
        // Blank, not a literal — backend/src/db/handle-namespace.ts treats an
        // empty string as "unset" (parseGuardBudgetMs returns the default
        // SILENTLY on "", and the override compares strictly against "1"), so a
        // blank passthrough must not arm anything or log an IGNORING line on
        // every production boot.
        expect(`${label}:${key}:${env[key] ?? ""}`).toBe(`${label}:${key}:`);
      }
    });
  }

  test("the controls are scoped to the api — the guard runs on no other service's boot", () => {
    // assertHandleNamespaceClean has three call sites and only one of them is a
    // compose service (the api entrypoint); prod-bootstrap and db-preflight are
    // host-side `bun run`s. Passing the override into a worker lane would widen
    // the blast radius of a forgotten variable for no benefit.
    const cfg = composeConfig({ RM_ALLOW_HANDLE_NAMESPACE_VIOLATION: "1" });
    for (const [name, svc] of Object.entries(cfg.services ?? {})) {
      if (name === "api") continue;
      for (const key of CONTROLS) {
        expect(`${name}:${key}:${key in (svc.environment ?? {})}`).toBe(`${name}:${key}:false`);
      }
    }
  });

  test("no compose file delivers container environment through an env_file, so the allowlist IS the delivery path", async () => {
    // The premise the cases above rest on, asserted rather than assumed: if a
    // future `env_file:` appeared, "not in the allowlist" would stop meaning
    // "not delivered" and these tests would be guarding the wrong thing.
    for (const file of ["docker-compose.yml", "docker-compose.stage.yml"]) {
      const text = await Bun.file(join(repoRoot, file)).text();
      expect(`${file}:${/^\s*env_file\s*:/m.test(text)}`).toBe(`${file}:false`);
    }
    const dockerfile = await Bun.file(join(repoRoot, "backend/Dockerfile")).text();
    for (const key of CONTROLS) {
      expect(`${key}:${new RegExp(`^\\s*ENV\\s+${key}(?:=|\\s)`, "m").test(dockerfile)}`)
        .toBe(`${key}:false`);
    }
  });
});

// Issue #1113: v0.5.x got these from the checkout `.env`; the boot now runs
// `--no-env-file`, so a shell export is the delivery path. The knobs go through
// smokePassthroughEnv, the exact filter smoke-main.ts applies, so a key missing
// from DEMO_COMPOSE_PASSTHROUGH never reaches the render.
describe("settings production got from the checkout .env reach the containers by shell export (issue #1113)", () => {
  for (const [label, files] of [["base", BASE_COMPOSE_FILES], ["stage", STAGE_COMPOSE_FILES]] as const) {
    test(`the ${label} composition delivers PROJECTS_SOURCE=live to the api and the worker lane`, () => {
      const cfg = composeConfig(smokePassthroughEnv(CHECKOUT_ENV_SETTINGS), files);
      for (const svc of ["api", "worker-analytics"]) {
        expect(`${label}:${svc}:${serviceEnv(cfg, svc).PROJECTS_SOURCE ?? "missing"}`).toBe(`${label}:${svc}:live`);
      }
    });

    test(`the ${label} composition delivers the RPC budget, backfill bounds and Gecko spacing to the worker lane`, () => {
      const env = serviceEnv(composeConfig(smokePassthroughEnv(CHECKOUT_ENV_SETTINGS), files), "worker-analytics");
      expect([
        env.BASE_RPC_URL, env.BASE_RPC_MAX_CALLS_PER_SEC, env.BASE_RPC_RATE_BURST,
        env.WALLET_BACKFILL_MAX_DAYS_PER_RUN, env.WALLET_BACKFILL_MAX_ATTEMPTS_PER_DAY, env.GECKO_OHLCV_MIN_INTERVAL_MS,
      ]).toEqual(["https://rpc.example.invalid", "7", "11", "3", "4", "5000"]);
    });

    test(`the ${label} composition delivers the passkey origin and RP id to the api`, () => {
      const env = serviceEnv(composeConfig(smokePassthroughEnv(CHECKOUT_ENV_SETTINGS), files), "api");
      expect([env.WEBAUTHN_ORIGIN, env.WEBAUTHN_RP_ID]).toEqual(["https://admin.example.invalid", "example.invalid"]);
    });
  }
});

// The paid CoinGecko key (issues #1047, #1062). projects.refresh_coins and the token-price lookups run in the worker
// lanes, and the GeckoTerminal new_pools sweep runs in the analytics-producer; all send the key to the Pro host. The api
// has no CoinGecko caller, so the key must never be delivered there, nor to any other service. Only a rendered config
// proves this, because each service's `environment:` block is an allowlist.
// The only worker lane is worker-analytics: the swarm lane and the research
// lane are retired (issue #1026), and there is no smoke overlay to render.
describe("the paid CoinGecko key reaches the worker lane and the analytics-producer only (issues #1047, #1062)", () => {
  const COMPOSITIONS: Array<readonly [string, readonly string[]]> = [
    ["base", BASE_COMPOSE_FILES],
    ["stage", STAGE_COMPOSE_FILES],
  ];
  // The worker lane, plus the producer that makes the new_pools calls (issue #1062).
  const WORKER_LANES = ["worker-analytics", "analytics-producer"] as const;

  for (const [label, files] of COMPOSITIONS) {
    test(`the ${label} composition puts an exported key on every worker lane and the producer, and on nothing else`, () => {
      const cfg = composeConfig({ COINGECKO_API_KEY: "cg-compose-test-key" }, files);
      for (const lane of WORKER_LANES) {
        expect(`${label}:${lane}:${serviceEnv(cfg, lane).COINGECKO_API_KEY ?? "missing"}`)
          .toBe(`${label}:${lane}:cg-compose-test-key`);
      }
      for (const [name, svc] of Object.entries(cfg.services ?? {})) {
        if ((WORKER_LANES as readonly string[]).includes(name)) continue;
        expect(`${label}:${name}:${"COINGECKO_API_KEY" in (svc.environment ?? {})}`)
          .toBe(`${label}:${name}:false`);
      }
      expect(`${label}:api:${"COINGECKO_API_KEY" in serviceEnv(cfg, "api")}`).toBe(`${label}:api:false`);
    });

    test(`the ${label} composition resolves the key EMPTY on every worker lane and the producer when unset`, () => {
      const cfg = composeConfig({}, files);
      for (const lane of WORKER_LANES) {
        const env = serviceEnv(cfg, lane);
        expect(`${label}:${lane}:${"COINGECKO_API_KEY" in env}`).toBe(`${label}:${lane}:true`);
        expect(`${label}:${lane}:${env.COINGECKO_API_KEY ?? ""}`).toBe(`${label}:${lane}:`);
      }
      expect(`${label}:api:${"COINGECKO_API_KEY" in serviceEnv(cfg, "api")}`).toBe(`${label}:api:false`);
    });
  }

  // Issue #1098: a key that lives ONLY in ~/.env (the shell has none) must
  // reach the lanes. This builds the compose env the way smoke-main.ts does
  // (home-env key first, shell passthrough on top) and renders the config.
  // The value reuses the prewarmed key so no cold render is needed.
  const composeEnvFor = (home: Record<string, string>, shell: Record<string, string>) => ({
    ...homeEnvComposeEnv(home),
    ...smokePassthroughEnv(shell),
  });
  const HOME_ENV_WITH_OTHER_KEYS = {
    COINGECKO_API_KEY: "cg-compose-test-key",
    rm_app: "pw-app",
    rm_worker: "pw-worker",
    RM_ENV: "prod",
  };

  for (const [label, files] of COMPOSITIONS) {
    test(`the ${label} composition delivers a key that is only in ~/.env to the lanes and the producer`, () => {
      const knobs = composeEnvFor(HOME_ENV_WITH_OTHER_KEYS, {});
      expect(Object.keys(knobs)).toEqual(["COINGECKO_API_KEY"]); // no other ~/.env value is forwarded
      const cfg = composeConfig(knobs, files);
      for (const lane of WORKER_LANES) {
        expect(`${label}:${lane}:${serviceEnv(cfg, lane).COINGECKO_API_KEY ?? "missing"}`)
          .toBe(`${label}:${lane}:cg-compose-test-key`);
      }
      expect(`${label}:api:${"COINGECKO_API_KEY" in serviceEnv(cfg, "api")}`).toBe(`${label}:api:false`);
    });

    // RED CONTROL: without the home-env forwarding (the pre-fix wiring: shell
    // only) the same ~/.env leaves the lanes keyless. This is the bug.
    test(`control: the ${label} composition is keyless when only the shell is forwarded`, () => {
      const cfg = composeConfig(smokePassthroughEnv({}), files);
      for (const lane of WORKER_LANES) {
        expect(`${label}:${lane}:${serviceEnv(cfg, lane).COINGECKO_API_KEY ?? ""}`).toBe(`${label}:${lane}:`);
      }
    });
  }

  test("an empty or absent ~/.env key forwards nothing, and a shell key wins over ~/.env", () => {
    expect(homeEnvComposeEnv({})).toEqual({});
    expect(homeEnvComposeEnv({ COINGECKO_API_KEY: "" })).toEqual({});
    expect(composeEnvFor({ COINGECKO_API_KEY: "from-home" }, { COINGECKO_API_KEY: "from-shell" }).COINGECKO_API_KEY)
      .toBe("from-shell");
  });
});

// TRUST_PROXY must reach the api container in every composition (issue #892
// follow-up: a PR #954 pre-merge review finding). website-server (nginx) sits
// in front of `api` for EVERY request in base, smoke AND stage — see this
// file's `docker-compose.yml` comment on the api service's TRUST_PROXY key —
// so backend/src/config.ts's `trustProxy` must resolve true in all three, or
// backend/src/api/index.ts silently falls back to the raw TCP peer (now
// website-server's own docker-network address for every request), collapsing
// per-IP rate limiting and the comments/submissions ip_hash audit field to one
// shared identity. Same rationale as the boot-guard operator controls above:
// only a rendered `docker compose config` proves the value is actually
// DELIVERED, since the api service's `environment:` block is an allowlist and
// a key missing from it is never sent to the container regardless of what the
// host shell exports.
describe("RM_ALLOW_INSECURE is retired: no service receives it, even from a shell that exports it (issue #973)", () => {
  test("an exported RM_ALLOW_INSECURE=1 reaches no service", () => {
    const rendered = composeConfig({ RM_ALLOW_INSECURE: "1" });
    for (const service of Object.keys(rendered.services ?? {})) {
      // A service with no environment block at all cannot receive it either.
      expect(rendered.services[service]?.environment?.RM_ALLOW_INSECURE).toBeUndefined();
    }
  });

  test("with nothing exported, no service carries the key at all", () => {
    expect("RM_ALLOW_INSECURE" in serviceEnv(composeConfig({}), "api")).toBe(false);
  });
});

describe("TRUST_PROXY reaches the api container in every composition (issue #892 finding)", () => {
  const COMPOSITIONS: Array<readonly [string, readonly string[]]> = [
    ["base", BASE_COMPOSE_FILES],
    ["stage", STAGE_COMPOSE_FILES],
  ];

  for (const [label, files] of COMPOSITIONS) {
    test(`the ${label} composition resolves TRUST_PROXY=1 on the api service`, () => {
      const env = serviceEnv(composeConfig({}, files), "api");
      expect(env.TRUST_PROXY).toBe("1");
    });

    test(`the ${label} composition still resolves TRUST_PROXY=1 even if the host shell tries to unset it`, () => {
      // A hardcoded literal in docker-compose.yml, not an interpolated
      // `${TRUST_PROXY:-1}` passthrough — an ambient TRUST_PROXY=0 in the
      // invoking shell must never be able to turn this back off, since
      // website-server fronting api is a property of the topology, not an
      // operator choice.
      const env = serviceEnv(composeConfig({ TRUST_PROXY: "0" }, files), "api");
      expect(env.TRUST_PROXY).toBe("1");
    });
  }
});

// NO COMPOSE FILE MAY MULTIPLY A SERVICE (issue #891, restated by #1026).
//
// The original rule was narrower and named one service: `FOR UPDATE SKIP
// LOCKED` handed the judge job to one swarm-lane worker and the publish job to
// another the instant both were due, and the judge held its worker for up to
// 60s on a model call, so a second container let the publish overtake the
// judging. That lane no longer exists, and the process that replaced it is
// explicitly NOT single-instance: system-scheduler-spec.md §1 — "Correctness
// does not depend on there being exactly one: two schedulers briefly
// overlapping during a deploy must produce the same results as one."
//
// So the check is not deleted with its old subject, it is GENERALISED. No
// service in any composition may carry `deploy.replicas` or `scale` above 1.
// That is strictly stronger than the rule it replaces: it covered one service
// and this covers every one, including any future lane whose handler turns out
// to be order-sensitive, and including `system-scheduler`, for which a
// deliberate multiplication would be a decision to make in the open rather
// than a number in a YAML file.
export function assertNoReplicaMultipliers(cfg: ComposeConfig, label = "config"): void {
  for (const [name, svc] of Object.entries(cfg.services ?? {})) {
    const replicas = svc?.deploy?.replicas;
    if (replicas !== undefined && replicas > 1) {
      throw new Error(
        `[${label}] ${name} has deploy.replicas=${replicas}; no compose file may multiply a service`,
      );
    }
    const scale = svc?.scale;
    if (scale !== undefined && scale > 1) {
      throw new Error(`[${label}] ${name} has scale=${scale}; no compose file may multiply a service`);
    }
  }
}

describe("no composition multiplies a service (issue #891, generalised by #1026)", () => {
  const COMPOSITIONS: Array<readonly [string, readonly string[]]> = [
    ["base", BASE_COMPOSE_FILES],
    ["stage", STAGE_COMPOSE_FILES],
  ];

  for (const [label, files] of COMPOSITIONS) {
    test(`the ${label} composition declares at most 1 replica/scale for every service`, () => {
      const cfg = composeConfig({}, files);
      // The sweep is only meaningful if it saw the real topology, so name the
      // services it must have found rather than trusting a possibly-empty map.
      for (const name of ["api", "worker-analytics", "system-scheduler"]) {
        expect({ label, name, present: cfg.services?.[name] !== undefined })
          .toEqual({ label, name, present: true });
      }
      for (const [name, svc] of Object.entries(cfg.services ?? {})) {
        const replicas = svc?.deploy?.replicas;
        if (replicas !== undefined) expect({ name, replicas }).toEqual({ name, replicas: Math.min(replicas, 1) });
        const scale = svc?.scale;
        if (scale !== undefined) expect({ name, scale }).toEqual({ name, scale: Math.min(scale, 1) });
      }
      expect(() => assertNoReplicaMultipliers(cfg, label)).not.toThrow();
    });
  }

  test("assertion helper rejects replicas > 1 and scale > 1, on ANY service", () => {
    expect(() =>
      assertNoReplicaMultipliers({ services: { "worker-analytics": { deploy: { replicas: 2 } } } }),
    ).toThrow(/worker-analytics has deploy\.replicas=2/);

    expect(() =>
      assertNoReplicaMultipliers({ services: { "system-scheduler": { scale: 3 } } }),
    ).toThrow(/system-scheduler has scale=3/);

    expect(() =>
      assertNoReplicaMultipliers({ services: { api: { deploy: { replicas: 1 }, scale: 1 } } }),
    ).not.toThrow();

    expect(() => assertNoReplicaMultipliers({ services: { api: {} } })).not.toThrow();
  });

  test("raw compose source files contain no scale or replica multipliers at all", async () => {
    for (const file of ["docker-compose.yml", "docker-compose.stage.yml"]) {
      const text = await Bun.file(join(repoRoot, file)).text();
      expect(`${file}:replicas:${/replicas\s*:\s*[2-9]/i.test(text)}`).toBe(`${file}:replicas:false`);
      expect(`${file}:scale:${/scale\s*:\s*[2-9]/i.test(text)}`).toBe(`${file}:scale:false`);
    }
  });
});


// Criterion 122, the compose half, proven against the real CLI: compose loads
// `<project dir>/.env` for interpolation by itself, whatever environment it is
// handed, and `--env-file /dev/null` is what stops it. A planted `.env` in a
// scratch project directory carries a value docker-compose.yml interpolates
// into `api`; the render WITH the flag must not see it, and the render without
// it (the red control) must — or the check proves nothing about the flag.
// These two renders are deliberately one-off (not in PREWARM): they use their
// own project directory, and carry an explicit budget.
describe("compose never reads the project directory's .env (criterion 122)", () => {
  const PLANTED = "planted-from-dotenv";
  function renderWithPlantedDotenv(withFlag: boolean): string {
    const dir = mkdtempSync(join(tmpdir(), "rm-compose-dotenv-"));
    // WEBAUTHN_RP_ID: a value docker-compose.yml interpolates into `api` (the
    // judge fault-injection lever this case used is retired, D55 (3)).
    writeFileSync(join(dir, ".env"), `WEBAUTHN_RP_ID=${PLANTED}\n`);
    const r = Bun.spawnSync(
      [
        "docker", "compose",
        ...(withFlag ? ["--env-file", "/dev/null"] : []),
        "--project-directory", dir,
        "-f", join(repoRoot, "docker-compose.yml"),
        "config", "--format", "json",
      ],
      { cwd: dir, env: baseEnv(), stdout: "pipe", stderr: "pipe" },
    );
    if (r.exitCode !== 0) throw new Error(`docker compose config failed: ${new TextDecoder().decode(r.stderr)}`);
    return JSON.stringify((JSON.parse(new TextDecoder().decode(r.stdout)) as ComposeConfig).services.api?.environment ?? {});
  }

  test("with --env-file /dev/null the planted value never reaches a container", () => {
    expect(renderWithPlantedDotenv(true)).not.toContain(PLANTED);
  }, 120_000);

  test("red control: without the flag, compose DOES read the planted .env", () => {
    expect(renderWithPlantedDotenv(false)).toContain(PLANTED);
  }, 120_000);
});


// ---------------------------------------------------------------------------
// THE PARTICIPANT SERVICES (smoke spec §6.1, §6.2, §3; criteria 140, 143).
//
// "For N agents and M judges the rendered compose carries exactly N+M
// participant services, each `restart: unless-stopped`, each with only its own
// key, and a changed file adds and removes to match." The overlay is rendered
// by the boot's own renderer (scripts/lib/participant-compose.ts) and resolved
// through `docker compose config` with the smoke composition, so each service
// is read with its env file merged in — what Docker would hand the container.
// The runtime half starts the services on the real daemon, reads a started
// container's environment back from Docker, then changes the roster and
// applies the reconciliation plan.
describe("participant services: N agents and M judges render exactly N+M, each holding only its own key", () => {
  const PARTICIPANT_RENDER_TIMEOUT_MS = 300_000;
  let threeOne: { file: CredentialFile; overlay: WrittenOverlay; cfg: ComposeConfig };
  let zeroTwo: { file: CredentialFile; overlay: WrittenOverlay; cfg: ComposeConfig };

  const render = (file: CredentialFile) => {
    const overlay = writeParticipantOverlay(entriesOf(file));
    return { file, overlay, cfg: JSON.parse(renderComposeConfig({}, [...DEMO_COMPOSE_FILES, overlay.overlay], [])) as ComposeConfig };
  };
  const participants = (cfg: ComposeConfig) =>
    Object.entries(cfg.services).filter(([name]) => name.startsWith("participant-")).map(([name, svc]) => ({ name, svc }));

  beforeAll(() => {
    threeOne = render(credentialFile(["athena", "noop-analyst", "robot-money"], ["themis"]));
    zeroTwo = render(credentialFile([], ["themis", "dike"]));
  }, PARTICIPANT_RENDER_TIMEOUT_MS);

  test("3 agents and 1 judge render exactly 4 participant services, named by kind and member", () => {
    expect(participants(threeOne.cfg).map((p) => p.name).sort()).toEqual([
      "participant-agent-athena",
      "participant-agent-noop-analyst",
      "participant-agent-robot-money",
      "participant-judge-themis",
    ]);
  });

  test("0 agents and 2 judges render exactly 2, both judges — zero agents with several judges is a valid roster", () => {
    expect(participants(zeroTwo.cfg).map((p) => p.name).sort()).toEqual(["participant-judge-dike", "participant-judge-themis"]);
    for (const { svc } of participants(zeroTwo.cfg)) {
      expect(svc.environment?.RM_PARTICIPANT_KIND).toBe("judge");
      expect(svc.environment?.RM_TAKE_COMMAND).toBeUndefined();
    }
  });

  test("every participant is `restart: unless-stopped`, mounts nothing, and has no Docker socket, database credential or service token", () => {
    for (const cfg of [threeOne.cfg, zeroTwo.cfg]) {
      for (const { name, svc } of participants(cfg)) {
        expect(`${name}:${svc.restart}`).toBe(`${name}:unless-stopped`);
        expect(`${name}:${(svc.volumes ?? []).length}`).toBe(`${name}:0`);
        const keys = Object.keys(svc.environment ?? {});
        const forbidden = keys.filter((k) => /DATABASE_URL|POSTGRES|^PG|DOCKER|_TOKEN_FILE$|OPENCODE_API_KEY/.test(k));
        expect({ name, forbidden }).toEqual({ name, forbidden: [] });
      }
    }
  });

  test("each service carries its OWN member id, bearer, signing key and model key — and no other participant's", () => {
    for (const { file, cfg } of [threeOne, zeroTwo]) {
      const entries = entriesOf(file);
      for (const entry of entries) {
        const svc = cfg.services[`participant-${entry.kind}-${entry.name}`]!;
        const env = svc.environment ?? {};
        expect(env.RM_MEMBER_ID).toBe(entry.credential.memberId);
        expect(env.RM_MEMBER_TOKEN).toBe(entry.credential.bearer);
        expect(env.RM_INFERENCE_KEY).toBe(entry.credential.modelKey);
        expect(JSON.parse(String(env.RM_MEMBER_IDENTITY))).toEqual({ publicKeyB64: entry.credential.publicKeyB64, privateJwk: entry.credential.privateJwk });
        const text = JSON.stringify(svc);
        for (const other of entries) {
          if (other === entry) continue;
          for (const secret of secretsOf(other.credential)) {
            expect({ service: entry.name, holdsSecretOf: other.name, found: text.includes(secret) }).toEqual({ service: entry.name, holdsSecretOf: other.name, found: false });
          }
        }
      }
    }
  });

  test("no application service carries any participant's secret", () => {
    const secrets = entriesOf(threeOne.file).flatMap((e) => secretsOf(e.credential));
    for (const [name, svc] of Object.entries(threeOne.cfg.services)) {
      if (name.startsWith("participant-")) continue;
      const text = JSON.stringify(svc);
      expect({ name, leaked: secrets.filter((s) => text.includes(s)).length }).toEqual({ name, leaked: 0 });
    }
  });

  test("an agent carries a real take command and its inference endpoint; a judge carries its model and endpoint", () => {
    const athena = threeOne.cfg.services["participant-agent-athena"]!.environment!;
    expect(JSON.parse(String(athena.RM_TAKE_COMMAND))).toEqual(["bun", "run", "scripts/agent/participant/author-take.ts"]);
    expect(athena.RM_INFERENCE_URL).toBe("https://opencode.ai/zen/v1");
    expect(athena.RM_INFERENCE_WIRE_ID).toBe("deepseek-v4.1-flash");
    const themis = threeOne.cfg.services["participant-judge-themis"]!.environment!;
    expect(themis.RM_JUDGE_BASE_URL).toBe("https://opencode.ai/zen/v1");
    expect(themis.RM_PARTICIPANT_KIND).toBe("judge");
    // The image is the one the boot hands it (the running api's), never a build of its own.
    expect((threeOne.cfg.services["participant-agent-athena"] as { image?: string }).image).toBe("rm-it-participant:render-only");
    expect(threeOne.cfg.services["participant-agent-athena"]!.build).toBeUndefined();
  });

  test("a changed file adds and removes to match: the rendered set and the reconciliation plan agree", () => {
    const before = credentialFile(["athena", "boreas", "cygnus"], ["themis"]);
    const after: CredentialFile = {
      agents: { boreas: before.agents.boreas!, cygnus: before.agents.cygnus!, draco: credentialEntry("draco") },
      judges: { themis: before.judges.themis! },
    };
    const names = (file: CredentialFile) => writeParticipantOverlay(entriesOf(file)).rendered.services.map((s) => s.service).sort();
    const added = names(after).filter((s) => !names(before).includes(s));
    const removed = names(before).filter((s) => !names(after).includes(s));
    expect({ added, removed }).toEqual({ added: ["participant-agent-draco"], removed: ["participant-agent-athena"] });
    const running = entriesOf(before).map((e) => ({ name: e.name, kind: e.kind, containerName: `p-${e.name}` }));
    const plan = planParticipants({ configured: true, path: "/etc/rm/credential.json", origin: "flag" }, running, () => after);
    expect(plan.start.map((e) => e.name)).toEqual(["draco"]);
    expect(plan.stop.map((p) => p.name)).toEqual(["athena"]);
    expect(plan.keep.map((e) => e.name).sort()).toEqual(["boreas", "cygnus", "themis"]);
  });

  // THE RUNTIME HALF. The services really start on the daemon, and what a
  // STARTED container holds is read back from Docker, not from the render.
  test("started on the real daemon: each container's environment holds only its own key, and a roster change adds and removes containers", async () => {
    const project = `rm_it_participants_${randomBytes(4).toString("hex")}`;
    const docker: DockerRun = (args) => {
      const r = Bun.spawnSync(["docker", ...args], { cwd: repoRoot, env: { ...baseEnv(), SMOKE_PROJECT: project }, stdout: "pipe", stderr: "pipe" });
      return { exitCode: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };
    const inspect = (container: string) => JSON.parse(docker(["inspect", container]).stdout)[0] as {
      Id: string;
      State: { StartedAt: string };
      Config: { Env: string[] };
      Mounts: unknown[];
      HostConfig: { RestartPolicy: { Name: string } };
    };
    const file = credentialFile(["athena", "boreas"], ["themis"]);
    try {
      // The image the boot hands participants is the running api's: build that
      // service's image for this project, as the stack's build step does.
      const built = docker(["compose", "--env-file", "/dev/null", "-p", project, ...DEMO_COMPOSE_FILES.flatMap((f) => ["-f", f]), "build", "api"]);
      if (built.exitCode !== 0) throw new Error(`building the api image failed: ${built.stderr}`);
      const image = docker(["images", "-q", "--no-trunc", `${project}-api`]).stdout.trim().split("\n")[0]!;
      expect(image).toMatch(/^sha256:/);
      // One instance directory for both boots, as a real instance has.
      const instanceDir = mkdtempSync(join(tmpdir(), "rm-it-participants-"));
      const first = writeParticipantOverlay(entriesOf(file), project, instanceDir, image);
      const plan1 = planParticipants({ configured: true, path: "/x", origin: "flag" }, listRunningParticipants(project, docker), () => file);
      applyParticipantPlan(plan1, first.rendered.services.map((s) => s.service), { project, composeFiles: [...DEMO_COMPOSE_FILES, first.overlay], run: docker });
      const running1 = listRunningParticipants(project, docker);
      expect(running1.map((p) => `${p.kind}:${p.name}`)).toEqual(["agent:athena", "agent:boreas", "judge:themis"]);
      for (const p of running1) {
        const entry = entriesOf(file).find((e) => e.name === p.name && e.kind === p.kind)!;
        const info = inspect(p.containerName);
        const env = info.Config.Env.join("\n");
        expect(env).toContain(`RM_MEMBER_TOKEN=${entry.credential.bearer}`);
        expect(env).toContain(`RM_INFERENCE_KEY=${entry.credential.modelKey}`);
        for (const other of entriesOf(file)) {
          if (other.name === entry.name && other.kind === entry.kind) continue;
          for (const secret of secretsOf(other.credential)) expect({ container: p.name, other: other.name, found: env.includes(secret) }).toEqual({ container: p.name, other: other.name, found: false });
        }
        // Nothing mounted, so no other participant's env file can be read from inside.
        expect(info.Mounts).toEqual([]);
        expect(info.HostConfig.RestartPolicy.Name).toBe("unless-stopped");
      }
      // The entrypoint really runs in the image, for BOTH kinds: with no API on
      // this project each one reaches its HTTP startup diagnostic and, finding
      // the api unreachable, retries it (issue 1378: an unreachable api is the
      // boot race, not a refusal) — never a missing module.
      for (const p of running1) {
        const expected = "did not answer the startup check; retrying";
        let logs = "";
        const deadline = Date.now() + 60_000;
        while (!logs.includes(expected) && Date.now() < deadline) {
          const r = docker(["logs", p.containerName]);
          logs = `${r.stdout}${r.stderr}`;
          if (!logs.includes(expected)) await Bun.sleep(500);
        }
        expect({ container: p.name, diagnostic: logs.includes(expected), missingModule: /Cannot find module/.test(logs) })
          .toEqual({ container: p.name, diagnostic: true, missingModule: false });
      }
      const boreasBefore = inspect(running1.find((p) => p.name === "boreas")!.containerName).Id;

      // The file changes: athena leaves, draco joins.
      const changed: CredentialFile = { agents: { boreas: file.agents.boreas!, draco: credentialEntry("draco") }, judges: file.judges };
      const second = writeParticipantOverlay(entriesOf(changed), project, instanceDir, image);
      const plan2 = planParticipants({ configured: true, path: "/x", origin: "flag" }, running1, () => changed);
      applyParticipantPlan(plan2, second.rendered.services.map((s) => s.service), { project, composeFiles: [...DEMO_COMPOSE_FILES, second.overlay], run: docker });
      const running2 = listRunningParticipants(project, docker);
      expect(running2.map((p) => `${p.kind}:${p.name}`)).toEqual(["agent:boreas", "agent:draco", "judge:themis"]);
      // A kept participant is the SAME container: never restarted for its own sake.
      expect(inspect(running2.find((p) => p.name === "boreas")!.containerName).Id).toBe(boreasBefore);
    } finally {
      const ids = docker(["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`]).stdout.split("\n").filter(Boolean);
      if (ids.length > 0) docker(["rm", "-f", "-v", ...ids]);
      docker(["network", "rm", `${project}_default`]);
      const images = docker(["images", "-q", "--filter", `reference=${project}-*`]).stdout.split("\n").filter(Boolean);
      if (images.length > 0) docker(["rmi", "-f", ...images]);
    }
  }, 900_000);
});

// Issue 1627 (docs/technical/web-serving-architecture.md §3.2): the REAL
// `docker compose config` of the base file plus the immutable-image overlay
// runs website-server read-only, non-root, with every capability dropped, no
// privilege escalation and no volume, from an image and never a build.
describe("website-server from its immutable image (issue 1627)", () => {
  test("docker compose config shows read_only, cap_drop ALL, no-new-privileges, a non-root user and no volume", () => {
    const svc = composeConfig(WEBSITE_IMAGE_KNOBS, WEBSITE_IMAGE_COMPOSE_FILES).services["website-server"]!;
    expect(svc.read_only).toBe(true);
    expect(svc.cap_drop).toEqual(["ALL"]);
    expect(svc.security_opt).toContain("no-new-privileges:true");
    expect(svc.user).toBe("65534:65534");
    expect(svc.volumes ?? []).toEqual([]);
    expect(svc.build).toBeUndefined();
    expect(svc.image).toBe(WEBSITE_IMAGE_KNOBS.RM_WEBSITE_IMAGE);
    // Built on the host from a signed bundle, never pulled (issue 1628).
    expect(svc.pull_policy).toBe("never");
    // The scratch paths are in memory and none is under the served root.
    expect(svc.tmpfs).toEqual(["/config:uid=65534,gid=65534", "/data:uid=65534,gid=65534", "/srv/maintenance:uid=65534,gid=65534"]);
  });

  test("without the overlay, website-server is still nginx with the web/ mount: nginx serves until the swap (P5)", () => {
    const svc = composeConfig({}, BASE_COMPOSE_FILES).services["website-server"]!;
    expect(svc.build?.dockerfile).toBe("Dockerfile");
    expect((svc.volumes ?? []).map((v) => v.target)).toEqual(["/srv/web"]);
    expect(svc.read_only).toBeUndefined();
  });
});

// Issue #809's regression guard. Every case above reads its compose
// configuration through `composeConfig`, which serves it from the prewarmed
// memo; a case that asks for a rendering `PREWARM` does not list falls back to
// shelling out to Docker inside its own 5000 ms budget, which is exactly the
// flake this file was changed to remove. Declared last so every case has run.
describe("compose renders stay hoisted out of the case bodies (issue #809)", () => {
  test("no case shelled out to Docker on its own — every rendering was prewarmed", () => {
    // A failure lists the argument sets that missed. The fix is to add each one
    // to PREWARM, not to give the case a bigger timeout.
    expect(coldRendersAfterPrewarm).toEqual([]);
  });
});

// ── HOUSE SEATS (issue 1913, house swarm seats spec §§2, 5.3, 12; D104 item 8) ──
// A house seat is an entry that names a persona. Its seat settings reach its
// container's env, it sits on an internal network whose one way out is the
// egress proxy, a harness seat's skills are mounted read-only, and the family
// spread drops (and names) the entries that break it while the rest render.
// A bad model is refused by the container at boot, naming the entry and field,
// so one bad entry stops one container.
describe("house seats: seat settings, the egress network, skills, family spread and per-entry boot refusal", () => {
  const HOUSE_TIMEOUT_MS = 300_000;
  const houseEntry = (name: string, over: Partial<CredentialEntry>): CredentialEntry => ({ ...credentialEntry(name), ...over });

  /** A persona dir with the shipped personas plus `h1`, a harness analyst (athena with optimizers). */
  function personaDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "rm-house-personas-"));
    for (const f of ["athena", "noop-analyst", "robot-money", "themis"]) {
      writeFileSync(join(dir, `${f}.json`), readFileSync(join(PERSONA_DIR, `${f}.json`), "utf8"));
    }
    const athena = JSON.parse(readFileSync(join(PERSONA_DIR, "athena.json"), "utf8"));
    writeFileSync(join(dir, "h1.json"), JSON.stringify({ ...athena, handle: "h1", optimizers: ["naive"] }));
    for (const j of ["j1", "j2", "j3"]) {
      const themis = JSON.parse(readFileSync(join(PERSONA_DIR, "themis.json"), "utf8"));
      writeFileSync(join(dir, `${j}.json`), JSON.stringify({ ...themis, handle: j }));
    }
    return dir;
  }
  function skillsRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "rm-house-skills-"));
    for (const skill of new Set([...HARNESS_SKILLS.analyst, ...HARNESS_SKILLS.judge])) {
      mkdirSync(join(dir, skill));
      writeFileSync(join(dir, skill, "SKILL.md"), "# skill\n");
    }
    return dir;
  }
  function renderHouse(file: CredentialFile, personas: string, skills: string) {
    const dir = mkdtempSync(join(tmpdir(), "rm-house-"));
    const envDir = join(dir, "participants");
    const overlay = join(dir, "participants.json");
    const rendered = renderParticipantServices(entriesOf(file), {
      instance: "rm_it_house",
      envDir,
      apiUrl: "http://api:8787",
      inference: { wireId: "deepseek-v4.1-flash", baseUrl: ZEN_API_BASE_URL },
      image: "rm-it-participant:render-only",
      skillsRoot: skills,
      personaDir: personas,
    });
    writeParticipantFiles(rendered, envDir, overlay);
    const cfg = JSON.parse(renderComposeConfig({}, [...DEMO_COMPOSE_FILES, overlay], [])) as ComposeConfig & {
      services: Record<string, { networks?: Record<string, unknown> | string[]; labels?: Record<string, string> }>;
      networks?: Record<string, { internal?: boolean }>;
    };
    return { rendered, cfg };
  }
  /** Boot a rendered participant's env the way its container does. */
  const boot = (env: Record<string, string | null> | undefined, personas: string) =>
    // processUid 0: the participant image runs as root, so it can start its runs as the run user.
    readParticipantConfig(Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [k, v ?? undefined])), { dockerSocketProbePaths: [], personaDir: personas, processUid: 0 });

  let personas: string;
  let skills: string;
  let mixed: ReturnType<typeof renderHouse>;
  let mixedFile: CredentialFile;
  beforeAll(() => {
    personas = personaDir();
    skills = skillsRoot();
    mixedFile = {
      agents: {
        h1: houseEntry("h1", { persona: "h1", model: "kimi/k3", dailyTokenCap: 2_000_000, takeTimeoutMs: 900_000 }),
        athena: houseEntry("athena", { persona: "athena" }),
        "bad-model": houseEntry("bad-model", { persona: "athena", model: "gpt/5.4" }),
        "keyless-model": houseEntry("keyless-model", { persona: "athena", model: "opencode/big-pickle" }),
        "no-cutoff": houseEntry("no-cutoff", { persona: "athena", model: "opencode/some-raw-id" }),
        "unknown-model": houseEntry("unknown-model", { persona: "athena", model: "nosuchfamily" }),
        plain: credentialEntry("plain"),
      },
      judges: { themis: houseEntry("themis", { persona: "themis", model: "claude/sonnet-5-6" }) },
    };
    mixed = renderHouse(mixedFile, personas, skills);
  }, HOUSE_TIMEOUT_MS);

  test("each house seat's settings reach its env under the selection signal's own name", () => {
    const env = mixed.cfg.services["participant-agent-h1"]?.environment ?? {};
    expect(env).toMatchObject({ AGENT_MODEL: "kimi/k3", RM_PERSONA: "h1", RM_DAILY_TOKEN_CAP: "2000000", RM_TAKE_TIMEOUT_MS: "900000", RM_SKILLS_PATH: "/skills" });
    expect(env.RM_EGRESS_URL).toBe("http://egress-proxy:3128");
    expect(env.HTTPS_PROXY).toMatch(/^http:\/\/participant:[0-9a-f]{40}@egress-proxy:3128$/);
    // Its runs start as the image's run user, never as the participant (run-as.ts).
    expect(env).toMatchObject({ RM_RUN_UID: "10001", RM_RUN_GID: "10001" });
    // An entry with no persona is not a house seat and is untouched.
    const plain = mixed.cfg.services["participant-agent-plain"]?.environment ?? {};
    for (const k of ["AGENT_MODEL", "RM_PERSONA", "HTTPS_PROXY", "RM_EGRESS_URL", "RM_RUN_UID"]) expect(plain[k]).toBeUndefined();
  });

  test("house seats sit on an internal network; the egress proxy is on it and on the default network, and is not a participant", () => {
    expect(mixed.cfg.networks?.["house-egress"]?.internal).toBe(true);
    const networksOf = (svc: string) => {
      const n = mixed.cfg.services[svc]?.networks;
      return Array.isArray(n) ? [...n].sort() : Object.keys(n ?? {}).sort();
    };
    expect(networksOf("participant-agent-h1")).toEqual(["house-egress"]);
    expect(networksOf("participant-judge-themis")).toEqual(["house-egress"]);
    expect(networksOf("egress-proxy")).toEqual(["default", "house-egress"]);
    expect(mixed.rendered.supportServices).toEqual(["egress-proxy"]);
    expect(mixed.cfg.services["egress-proxy"]?.labels?.[PARTICIPANT_LABEL]).toBeUndefined();
    const proxyEnv = mixed.cfg.services["egress-proxy"]?.environment ?? {};
    const seats = JSON.parse(String(proxyEnv.RM_EGRESS_SEATS));
    expect(Object.values(seats)).toContainEqual({ memberId: mixedFile.judges.themis!.memberId, role: "judge", modelKey: mixedFile.judges.themis!.modelKey, model: "claude-sonnet-5-6" });
    // The proxy holds each house seat's egress token and model key, never a bearer or a signing key.
    for (const entry of [...Object.values(mixedFile.agents), ...Object.values(mixedFile.judges)]) for (const secret of secretsOf(entry).filter((s) => s !== entry.modelKey)) expect(JSON.stringify(proxyEnv)).not.toContain(secret);
    expect(JSON.stringify(proxyEnv)).not.toContain(mixedFile.agents.plain!.modelKey);
    // No house seat's service holds a model key, its own included, and each spells the endpoint for the proxy.
    for (const [name, svc] of Object.entries(mixed.cfg.services)) {
      if (name === "egress-proxy" || name === "participant-agent-plain") continue;
      const text = JSON.stringify(svc);
      for (const entry of [...Object.values(mixedFile.agents), ...Object.values(mixedFile.judges)]) expect({ name, holds: text.includes(entry.modelKey) }).toEqual({ name, holds: false });
    }
    expect(mixed.cfg.services["participant-agent-h1"]?.environment?.RM_INFERENCE_URL).toBe("http://opencode.ai:443/zen/v1");
    expect(mixed.cfg.services["participant-judge-themis"]?.environment?.RM_JUDGE_BASE_URL).toBe("http://opencode.ai:443/zen/v1");
    // It boots only without a key of its own.
    expect(() => boot({ ...mixed.cfg.services["participant-agent-athena"]?.environment, RM_INFERENCE_KEY: "constructed-model-key" }, personas)).toThrow(/behind the egress proxy, which holds the key/);
  });

  test("a harness seat's skills are bind-mounted read-only; a one-shot seat mounts nothing", () => {
    const all = (mixed.cfg.services["participant-agent-h1"]?.volumes ?? []).map((v) => ({ source: v.source, target: v.target, read_only: v.read_only }));
    // The skills are all it mounts: a house analyst keeps no archive copy (issue 1974).
    const vols = all.filter((v) => (v.target ?? "").startsWith("/skills/"));
    expect(vols).toEqual(HARNESS_SKILLS.analyst.map((s) => ({ source: join(skills, s), target: `/skills/${s}`, read_only: true })));
    expect(all.filter((v) => !(v.target ?? "").startsWith("/skills/")).map((v) => v.target)).toEqual([]);
    expect(mixed.cfg.services["participant-agent-athena"]?.volumes ?? []).toEqual([]);
  });

  test("an unknown, keyless, unverified or no-cutoff model stops THAT container at boot naming the entry and field; the valid entries render and boot", () => {
    const refusals: Record<string, RegExp> = {
      "bad-model": /not marked verified for tool calling/,
      "keyless-model": /keyless/,
      "no-cutoff": /no cutoff/,
      "unknown-model": /unknown/,
    };
    for (const [name, why] of Object.entries(refusals)) {
      const env = mixed.cfg.services[`participant-agent-${name}`]?.environment;
      expect(env, `${name} renders; its container refuses`).toBeDefined();
      let err: unknown;
      try {
        boot(env, personas);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(SeatConfigError);
      expect((err as Error).message).toContain(`participant agent "${name}": model`);
      expect((err as Error).message).toMatch(why);
    }
    // Inside the container /skills is the read-only mount of the host skills
    // root; here the boot reads the same directory by its host path.
    expect(boot({ ...mixed.cfg.services["participant-agent-h1"]?.environment, RM_SKILLS_PATH: skills }, personas).harness).toBe(true);
    expect(boot(mixed.cfg.services["participant-agent-athena"]?.environment, personas).harness).toBe(false);
    expect(boot(mixed.cfg.services["participant-agent-plain"]?.environment, personas).persona).toBeUndefined();
    expect(mixed.rendered.refused).toEqual([]);
  });

  test("no family is refused by name: a house seat on each verified family renders and boots", () => {
    const file: CredentialFile = {
      agents: Object.fromEntries(["deepseek", "kimi/k3", "claude/sonnet-5-6"].map((model, i) => [`fam${i}`, houseEntry(`fam${i}`, { persona: "athena", model })])),
      judges: {},
    };
    const { rendered, cfg } = renderHouse(file, personas, skills);
    expect(rendered.refused).toEqual([]);
    for (const i of [0, 1, 2]) expect(() => boot(cfg.services[`participant-agent-fam${i}`]?.environment, personas)).not.toThrow();
  });

  test("five house analysts on one family are not rendered and are named; the other entries render", () => {
    const agents: Record<string, CredentialEntry> = {};
    for (let i = 1; i <= 5; i++) agents[`ds${i}`] = houseEntry(`ds${i}`, { persona: "athena", model: "deepseek" });
    agents.k1 = houseEntry("k1", { persona: "athena", model: "kimi/k3" });
    agents.plain = credentialEntry("plain");
    const { rendered, cfg } = renderHouse({ agents, judges: { themis: houseEntry("themis", { persona: "themis", model: "claude/sonnet-5-6" }) } }, personas, skills);
    expect(rendered.refused.map((r) => r.name).sort()).toEqual(["ds1", "ds2", "ds3", "ds4", "ds5"]);
    for (const r of rendered.refused) expect(r.reason).toMatch(/5 house analysts run on the deepseek family; at most 4/);
    expect(refusedParticipantsMessage(rendered.refused)).toContain('agent "ds1"');
    const names = Object.keys(cfg.services).filter((s) => s.startsWith("participant-")).sort();
    expect(names).toEqual(["participant-agent-k1", "participant-agent-plain", "participant-judge-themis"]);
  });

  test("four house analysts on one family is the limit and all render", () => {
    const agents: Record<string, CredentialEntry> = {};
    for (let i = 1; i <= 4; i++) agents[`ds${i}`] = houseEntry(`ds${i}`, { persona: "athena", model: "deepseek" });
    expect(renderHouse({ agents, judges: {} }, personas, skills).rendered.refused).toEqual([]);
  });

  test("a harness analyst with no model gets no valid analyst refused, and refuses at its own boot (issue 1959)", () => {
    const seat = { persona: "h1", dailyTokenCap: 2_000_000 };
    const agents: Record<string, CredentialEntry> = {};
    for (let i = 1; i <= 4; i++) agents[`ds${i}`] = houseEntry(`ds${i}`, { ...seat, model: "deepseek" });
    agents.nomodel = houseEntry("nomodel", seat);
    const { rendered, cfg } = renderHouse({ agents, judges: {} }, personas, skills);
    expect(rendered.refused).toEqual([]);
    const bootSeat = (name: string) => boot({ ...cfg.services[`participant-agent-${name}`]?.environment, RM_SKILLS_PATH: skills }, personas);
    for (let i = 1; i <= 4; i++) expect(bootSeat(`ds${i}`).harness).toBe(true);
    let err: unknown;
    try {
      bootSeat("nomodel");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SeatConfigError);
    expect([(err as SeatConfigError).entry, (err as SeatConfigError).field]).toEqual(['agent "nomodel"', "model"]);
  }, HOUSE_TIMEOUT_MS);

  test("two of the house judges on one family are not rendered and are named; the judge on another family renders", () => {
    const judges = {
      j1: houseEntry("j1", { persona: "j1", model: "kimi/k3" }),
      j2: houseEntry("j2", { persona: "j2", model: "kimi/k3" }),
      j3: houseEntry("j3", { persona: "j3", model: "claude/sonnet-5-6" }),
    };
    const { rendered, cfg } = renderHouse({ agents: {}, judges }, personas, skills);
    expect(rendered.refused.map((r) => `${r.kind}:${r.name}`).sort()).toEqual(["judge:j1", "judge:j2"]);
    expect(rendered.refused[0]!.reason).toMatch(/run on the kimi family; each house judge runs on a different family/);
    expect(Object.keys(cfg.services).filter((s) => s.startsWith("participant-"))).toEqual(["participant-judge-j3"]);
  });

  test("a house judge with no entry model counts as the pinned judge model's family", () => {
    const judges = {
      j1: houseEntry("j1", { persona: "j1" }),
      j2: houseEntry("j2", { persona: "j2", model: "deepseek" }),
    };
    // A seat on another model keeps the roster from being a single-model one, where no family rule applies (issue 1974).
    expect(renderHouse({ agents: { k1: houseEntry("k1", { persona: "athena", model: "kimi/k3" }) }, judges }, personas, skills).rendered.refused.map((r) => r.name).sort()).toEqual(["j1", "j2"]);
  });
});
