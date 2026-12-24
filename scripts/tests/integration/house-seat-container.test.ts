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
}, TIMEOUT_MS);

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

// ── ONE RUN LEAVES NOTHING FOR THE NEXT (issue 1971, spec section 5.4) ──────
// The shipped runTake, judgeOne and agent-harness.ts as root, with every run as
// the image's run user and a stub agent binary: house-seat-workspace-driver.ts.
describe("a run's workspace and leftovers, as root with the run user", () => {
  let r: any;
  // Another container with a process of the same numeric user, as another seat's run has.
  let neighbour: { before: string; after: string };
  const neighbourState = (id: string): string => mustDocker(["inspect", "-f", "{{.State.Running}} {{.State.Pid}} {{.State.StartedAt}} {{.RestartCount}}", id]);
  beforeAll(() => {
    mustDocker(["pull", "-q", IMAGE], 300_000);
    const other = mustDocker(["create", ...labels, "--name", `${project}_neighbour`, "--network", "none", "--init", "--user", `${SEAT_RUN_UID}:${SEAT_RUN_UID}`, IMAGE, "sleep", "3600"]);
    containers.push(other);
    mustDocker(["start", other]);
    const before = neighbourState(other);
    const id = mustDocker([
      "create", ...labels, "--name", `${project}_workspace`, "--network", "none",
      "-v", `${REPO}:/repo:ro`, "-v", `${realpathSync(join(REPO, "node_modules"))}:/repo/node_modules:ro`, "-w", "/repo",
      "-e", `RM_RUN_UID=${SEAT_RUN_UID}`, "-e", `RM_RUN_GID=${SEAT_RUN_UID}`, IMAGE, "bun", "run", "scripts/tests/support/house-seat-workspace-driver.ts",
    ]);
    containers.push(id);
    const started = docker(["start", "-a", id], TIMEOUT_MS - 60_000);
    const line = started.out.split("\n").find((l) => l.startsWith("RESULT "));
    if (!line) throw new Error(`the workspace driver printed no result: ${started.out}\n${started.err}`);
    r = JSON.parse(line.slice("RESULT ".length));
    neighbour = { before, after: neighbourState(other) };
  }, TIMEOUT_MS);

  test("every directory of the image that everyone can write is one the cleanup covers", () => {
    expect(r.openDirs.length).toBeGreaterThan(0);
    expect(r.openDirs.filter((d: string) => !r.covered.includes(d))).toEqual([]);
  });

  test("the kill ends the run user's processes in its own container only: the same user's process in another one lives on", () => {
    expect(neighbour.before).toStartWith("true ");
    expect(neighbour.after).toBe(neighbour.before);
    // No service of the render shares a process namespace, with the host or with another service.
    const services = Object.values(rendered.compose.services);
    expect(services.length).toBeGreaterThan(1);
    for (const s of services) for (const key of ["pid", "privileged"]) expect(s).not.toHaveProperty(key);
  });

  test("a run that keeps killing and stopping every process it can reach does not stop its own end", () => {
    expect(r.fight.reason).not.toContain("could not be ended");
    expect(r.fight.reason).not.toContain("outlived");
    expect(r.fight.processes).toEqual([]);
  });

  for (const how of ["normal", "timeout"]) {
    test(`after a take that ends by ${how}, no file or process of the run user is left, and other users' files stay`, () => {
      const t = r.takes[how];
      expect(t.oneShot).toBe(how === "normal" ? "ok" : "timeout");
      // It did leave files in every shared directory, so the cleanup had work.
      expect(t.wrote.length).toBe(r.covered.length);
      for (const late of ["late-by-run", "late-by-chain", "late-by-thread"]) expect(r.late.filter((l: string) => l === late)).toHaveLength(2);
      expect(t.left).toEqual([]);
      expect(t.processes).toEqual([]);
      expect(t.others).toEqual(r.others);
      expect(t.workspaces).toEqual(["take-waiting"]);
    });
  }

  test("what a dead participant's run left is gone before the next run starts, and a take that waits to be resent stays", () => {
    expect(r.deadSeen).toBe("");
    expect(r.waiting).toBe(true);
  });

  test("a take through the real harness: a refused first draft, then a second attempt in an empty workspace that files", () => {
    expect(r.harness.outcome).toMatchObject({ oneShot: "ok", submission: "submitted", usage: { gate: { result: "pass", retry: true } } });
    expect(r.harness.submits).toBe(1);
    expect(r.harness.runs).toHaveLength(2);
    for (const run of r.harness.runs) {
      expect(run).toMatchObject({ uid: String(SEAT_RUN_UID), sdk: true, found: [] });
      expect(run.cwd).toStartWith("/var/lib/rm/takes/take-");
      expect(run.skills).toEqual(["analyst-sdk", "house-analyst-session", "robotmoney-regime-read", "swarm-onboarding"]);
    }
    expect(r.harness.runs[1].files).toEqual(r.harness.runs[0].files);
    expect(r.harness.left).toEqual([]);
  });

  test("a judge's run through the real harness starts under the private root, finds no planted config, and submits", () => {
    expect(r.judge.outcome).toMatchObject({ kind: "submitted" });
    expect(r.judge.run).toMatchObject({ uid: String(SEAT_RUN_UID), found: [] });
    expect(r.judge.run.cwd).toStartWith("/var/lib/rm/takes/judge-");
    expect(r.judge.left).toEqual([]);
    expect(r.judge.workspaces).toEqual(["take-waiting"]);
  });

  test("control: the same search from the shared temp directory does find the planted config", () => {
    expect(r.control.found).toContain(r.planted);
  });

  test("a workspace root under the shared temp directory refuses a take and a judging, and starts no run", () => {
    expect(r.refused.take.reason).toContain("is writable by the run user (mode 1777)");
    expect(r.refused.judge).toMatchObject({ kind: "refused", reason: "runner" });
    expect(r.refused.judge.detail).toContain("is writable by the run user (mode 1777)");
    expect(r.refused.started).toBe(false);
  });
});

// ── A JUDGE'S CONTINUATION TRUSTS NOTHING THE STOPPED RUN LEFT (issue 1976) ──
// Root writes the config of the second run in the workspace the first one owned: house-seat-continue-driver.ts.
describe("a judge stopped at half its time and continued, as root with the run user", () => {
  for (const [how, what] of [
    ["symlink", "a link to root's file at the config path"],
    ["dangling", "a link to a file that does not exist at the config path"],
    ["fifo", "a pipe at the config path"],
    ["directory", "a directory with links and a pipe at the config path"],
    ["hardlink", "a hard link to root's file"],
    ["badname", "a name that is not text beside such a link"],
    ["deep", "a tree nested past the longest path beside such a link"],
  ] as const) {
    test(`${what} changes nothing outside, and the judge files`, () => {
      const id = mustDocker([
        "create", ...labels, "--name", `${project}_continue_${how}`, "--network", "none",
        "-v", `${REPO}:/repo:ro`, "-v", `${realpathSync(join(REPO, "node_modules"))}:/repo/node_modules:ro`, "-w", "/repo",
        "-e", `RM_RUN_UID=${SEAT_RUN_UID}`, "-e", `RM_RUN_GID=${SEAT_RUN_UID}`, IMAGE, "bun", "run", "scripts/tests/support/house-seat-continue-driver.ts", how,
      ]);
      containers.push(id);
      // A participant blocked on the pipe prints no result.
      const started = docker(["start", "-a", id], 60_000);
      const line = started.out.split("\n").find((l) => l.startsWith("RESULT "));
      if (!line) throw new Error(`the participant never came back: ${started.out}\n${started.err}`);
      const r = JSON.parse(line.slice("RESULT ".length));
      expect(r.left).toBe(true);
      expect(r.outside).toEqual({ file: "root's own", dir: "root's own", open: "root's own", created: false, uids: [0, 0, 0] });
      expect(r.runs).toEqual(["stopped", "ok"]);
      // The second run still has its instructions, inputs and skills.
      expect(r.kept).toBe(true);
      expect(r.workspaces).toEqual([]);
      // While the second run is at work, not only after it: the hand-over is what gives a linked file away.
      expect(r.ownerInSecondRun).toBe("0\n");
      expect(r.outcome).toMatchObject({ kind: "submitted" });
      expect(r.config).toStartWith(`regular file ${SEAT_RUN_UID} 600\n{`);
      expect(r.config).toContain("opencode/kimi-k3");
    }, 90_000);
  }
});
