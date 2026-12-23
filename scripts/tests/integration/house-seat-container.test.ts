// A HOUSE SEAT INSIDE A REAL CONTAINER (house swarm seats spec §§5.3, 5.4;
// issue 1913).
//
// house-seat-egress.test.ts drives the egress proxy in-process. This file runs
// the topology the compose render produces, on a Docker daemon:
//
//   - the networks of the render: `house-egress` created internal exactly when
//     the render marks it internal, and a plain network for `default`;
//   - a stub API on `default` only, under the alias the seats' RM_API_URL names;
//   - the real egress-proxy.ts on the networks the render gives it, with the
//     proxy's rendered env;
//   - one house seat on the networks the render gives it, with its rendered
//     env (bearer, signing key, seat token, run user), as root: the
//     participant image has no USER.
//
// The seat runs scripts/tests/support/house-seat-container-driver.ts, which
// proves from inside the container that:
//
//   - a direct connection around the proxy (to the API, to a public address)
//     fails, while the participant's GET through the proxy succeeds;
//   - the real runTake starts its one-shot as the run user, and that one-shot
//     cannot read the participant's bearer, signing key or seat token from any
//     /proc/<pid>/environ, still writes its own workspace, reaches the API on
//     its own run credential, and is refused (407) when it resends that
//     credential as `participant`;
//   - control: the same probe as the participant's own uid DOES read them, so
//     the probe can see a leak.
//
// The image is the participant image's own base (backend/Dockerfile FROM),
// with the repository mounted read-only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { egressTokenFor, EGRESS_PROXY_PORT, EGRESS_PROXY_SERVICE, HOUSE_EGRESS_NETWORK, participantEnv, renderParticipantServices } from "../../lib/participant-compose.ts";
import type { RosterEntry } from "../../lib/swarm/credential-file.ts";
import { SEAT_RUN_UID } from "../../agent/participant/run-as.ts";
import { dockerLabelFlags, OWNER_COMPOSE_VAR, resolveStackEnvironment, stackLabels, stackProjectName } from "../../stack/naming.ts";

const REPO = join(import.meta.dir, "..", "..", "..");
const IMAGE = /^FROM (\S+)/m.exec(readFileSync(join(REPO, "backend", "Dockerfile"), "utf8"))![1]!;
const environment = resolveStackEnvironment(process.env);
const project = `${stackProjectName("pgtest", environment)}_seatbox_${process.pid}`;
const labels = dockerLabelFlags(stackLabels(environment, project, process.env[OWNER_COMPOSE_VAR]));
const TIMEOUT_MS = 240_000;

function docker(args: string[], timeoutMs = 120_000): { code: number; out: string; err: string } {
  const r = Bun.spawnSync(["docker", ...args], { timeout: timeoutMs });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
}
function mustDocker(args: string[], timeoutMs?: number): string {
  const r = docker(args, timeoutMs);
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")} failed: ${r.err || r.out}`);
  return r.out.trim();
}

/** The rendered env-file text back to a record (KEY='value' lines). */
function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z][A-Z0-9_]*)='(.*)'$/.exec(line);
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}
const envFlags = (env: Record<string, string>): string[] => Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);

const MODEL_KEY = "seat-model-key-0123456789";
const BEARER = "seat-bearer-secret-0123456789abcdef";
let PRIVATE_D = "";
const containers: string[] = [];
const networks: string[] = [];
let result: any;
let seatEnv: Record<string, string> = {};
let rendered: ReturnType<typeof renderParticipantServices>;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as Record<string, unknown>;
  PRIVATE_D = String(jwk.d);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const entry: RosterEntry = {
    name: "athena",
    kind: "agent",
    credential: { memberId: "m-athena", publicKeyB64: Buffer.from(raw).toString("base64"), privateJwk: jwk, bearer: BEARER, modelKey: MODEL_KEY, persona: "athena" },
  };
  const options = {
    instance: project,
    envDir: mkdtempSync(join(tmpdir(), "rm-seatbox-env-")),
    apiUrl: "http://api:8787",
    inference: { wireId: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/v1" },
    image: IMAGE,
  };
  rendered = renderParticipantServices([entry], options);
  seatEnv = participantEnv(entry, options);
  const seatService = Object.keys(rendered.compose.services).find((s) => s !== EGRESS_PROXY_SERVICE)!;
  const proxyEnvFile = Object.keys(rendered.envFiles).find((p) => p.endsWith(`.${EGRESS_PROXY_SERVICE}.env`))!;
  const proxyEnv = parseEnvFile(rendered.envFiles[proxyEnvFile]!);

  // The render's networks: `default` is a plain network; every other network
  // is created exactly as the render declares it (internal or not).
  const netName = (n: string) => `${project}_${n}`;
  const declared = rendered.compose.networks ?? {};
  for (const n of ["default", ...Object.keys(declared)]) {
    const internal = n !== "default" && (declared as Record<string, { internal?: boolean }>)[n]?.internal === true;
    mustDocker(["network", "create", ...labels, ...(internal ? ["--internal"] : []), netName(n)]);
    networks.push(netName(n));
  }
  mustDocker(["pull", "-q", IMAGE], 300_000);

  // A container on its rendered networks, under its service name as alias.
  const run = (name: string, alias: string, nets: readonly string[], env: Record<string, string>, cmd: string[], detach = true): string => {
    const [first, ...rest] = nets;
    const id = mustDocker([
      "create", ...labels, "--name", `${project}_${name}`, "--network", netName(first!), "--network-alias", alias,
      "-v", `${REPO}:/repo:ro`, "-v", `${realpathSync(join(REPO, "node_modules"))}:/repo/node_modules:ro`, "-w", "/repo",
      ...envFlags(env), IMAGE, ...cmd,
    ]);
    containers.push(id);
    for (const n of rest) mustDocker(["network", "connect", "--alias", alias, netName(n), id]);
    if (detach) mustDocker(["start", id]);
    return id;
  };

  run("api", "api", ["default"], {}, ["bun", "-e", 'Bun.serve({ port: 8787, hostname: "0.0.0.0", fetch: (r) => Response.json({ stub: "api", path: new URL(r.url).pathname }) }); await new Promise(() => {});']);
  const proxyService = rendered.compose.services[EGRESS_PROXY_SERVICE]!;
  run("proxy", EGRESS_PROXY_SERVICE, proxyService.networks ?? [], proxyEnv, [...proxyService.command]);
  // Wait for the proxy to listen (its own health path, from the API's side).
  let up = false;
  for (let i = 0; i < 60 && !up; i += 1) {
    const probe = docker(["exec", `${project}_api`, "bun", "-e", `const r = await fetch("http://${EGRESS_PROXY_SERVICE}:${EGRESS_PROXY_PORT}/__egress/health"); process.exit(r.ok ? 0 : 1)`], 10_000);
    up = probe.code === 0;
    if (!up) await Bun.sleep(500);
  }
  if (!up) throw new Error(`the egress proxy never answered: ${docker(["logs", `${project}_proxy`]).err}`);

  const seatNets = rendered.compose.services[seatService]!.networks ?? [];
  const seat = run("seat", seatService, seatNets, seatEnv, ["bun", "run", "scripts/tests/support/house-seat-container-driver.ts"], false);
  const started = docker(["start", "-a", seat], TIMEOUT_MS - 60_000);
  const line = started.out.split("\n").find((l) => l.startsWith("RESULT "));
  if (!line) throw new Error(`the seat driver printed no result: ${started.out}\n${started.err}`);
  result = JSON.parse(line.slice("RESULT ".length));
}, TIMEOUT_MS);

afterAll(() => {
  for (const c of containers) docker(["rm", "-f", "-v", c]);
  for (const n of networks) docker(["network", "rm", n]);
});

describe("a house seat inside its container", () => {
  test("the render puts the seat on the internal network only, and the proxy on both", () => {
    expect(rendered.compose.networks).toEqual({ [HOUSE_EGRESS_NETWORK]: { internal: true } });
    const seat = Object.entries(rendered.compose.services).find(([s]) => s !== EGRESS_PROXY_SERVICE)![1];
    expect(seat.networks).toEqual([HOUSE_EGRESS_NETWORK]);
    expect(rendered.compose.services[EGRESS_PROXY_SERVICE]!.networks).toEqual(["default", HOUSE_EGRESS_NETWORK]);
  });

  test("a direct outbound call around the proxy fails; the participant's call through it succeeds", () => {
    expect(result.direct.api).not.toBe("connected");
    expect(result.direct.internet).not.toBe("connected");
    expect(result.proxied.status).toBe(200);
    expect(JSON.parse(result.proxied.body)).toEqual({ stub: "api", path: "/api/swarm/brief" });
  });

  test("the run starts as the run user, not as the participant", () => {
    expect(result.runAs).toEqual({ uid: SEAT_RUN_UID, gid: expect.any(Number) });
    expect(result.run.uid).toBe(String(SEAT_RUN_UID));
    expect(result.control.uid).toBe("0");
  });

  test("the run cannot read the participant's bearer, signing key or seat token from any /proc environ", () => {
    const seatToken = seatEnv.RM_EGRESS_TOKEN!;
    expect(seatToken).toBe(egressTokenFor({ name: "athena", kind: "agent", credential: { bearer: BEARER } } as RosterEntry));
    // It did read environs (its own processes'), so the probe ran.
    expect(result.run.env).toContain("RM_SESSION_ID=s-container");
    for (const secret of [BEARER, PRIVATE_D, seatToken, MODEL_KEY]) expect(result.run.env).not.toContain(secret);
  });

  test("no process in the seat's container holds the model key, the participant included", () => {
    expect(result.control.env).toContain(BEARER);
    expect(result.control.env).not.toContain(MODEL_KEY);
  });

  test("control: the same probe as the participant's uid reads them, so the probe sees a leak", () => {
    for (const secret of [BEARER, PRIVATE_D, seatEnv.RM_EGRESS_TOKEN!]) expect(result.control.env).toContain(secret);
  });

  test("the run still writes its own workspace and reaches the API on its own run credential", () => {
    expect(result.run.wrote).toBe("yes");
    expect(result.run.brief).toBe("200");
    expect(result.outcome.oneShot).toBe("ok");
  });

  test("the run's credential sent as `participant` is refused 407: it never gets the participant's rule", () => {
    expect(result.run.forged).toBe("407");
  });
});
