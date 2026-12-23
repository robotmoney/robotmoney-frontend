#!/usr/bin/env bun
// The STANDING PARTICIPANT container's entrypoint
// (smoke-production-spec.md §6.2, issue #1026 W3).
//
// ── WHAT THIS PROCESS IS ────────────────────────────────────────────────────
// One long-lived process, one per credential-file roster entry (§6.1), running
// under `restart: unless-stopped` in a container `bun smoke`'s `participants`
// phase started (scripts/lib/participant-compose.ts). It behaves exactly like a
// third party's deployment would, and what it runs depends on the entry's
// namespace, which arrives as `RM_PARTICIPANT_KIND`:
//
//   - AN AGENT POLLS (§6.2). This file's loop polls the API over HTTP for
//     `collecting` sessions this participant has not yet taken, runs each take
//     as a one-shot process in a fresh workspace (take-runner.ts), submits,
//     and sleeps.
//   - A JUDGE SUBSCRIBES (§6.2). After the same HTTP-only startup diagnostic,
//     this process hands over to judge-client.ts `runJudgeClient`: an
//     authenticated stream the API answers with every session in `judging`
//     this judge has not submitted for, a model call on the judge's OWN key,
//     and a judgement SIGNED with the judge's own key, POSTed through the
//     participant route. Nothing else judges: no API route, no worker and no
//     harness runs a model on a session (D53 (4)). A judge that cannot reach
//     its model submits nothing, and the session publishes `no_consensus`.
//
// Sessions have no schedule rows: `system-scheduler` opens, turns over and
// settles each subject's epochs over the API whether or not this host runs
// any participant (§6.3, scheduler spec). A participant only reacts to the
// state the API serves it.
//
// ── THIS PROCESS HOLDS NO DATABASE CREDENTIAL AND NO DOCKER SOCKET ──────────
// State that plainly, because both have been true of predecessors and both are
// now forbidden:
//
//   - NO DATABASE CREDENTIAL. Spec §7.2 splits preflight's callers in three:
//     smoke runs the full preflight; database-holding containers (`api` and
//     the pipeline `worker`) run checks 1–3 against their own credential;
//     participants hold no credential at all and their startup diagnostic is
//     HTTP — API reachable, token valid, identity matches the roster entry.
//     A participant is a client of the API in exactly the sense an outside
//     member is. If it held a database token, the "third parties may supply
//     every participant" property of §6.3 would be a fiction, because our own
//     participants would be running on a rail nobody else can run on.
//
//   - NO DOCKER SOCKET. Issue #1014 mounted `/var/run/docker.sock` into an
//     `agent-launcher` service so a judge could be started as a short-lived
//     container. The spec forbids the socket anywhere (§3) and the secret
//     management direction forbids it outright: the socket is root on the
//     host, and handing it to a process that runs model-authored code is
//     handing that code the host. The compose tests assert no service mounts
//     it; `assertNoDockerSocket` below is the runtime half, and refuses a
//     socket that reached this process by ANY route — an env var, a value
//     naming one, or a socket file on disk. A take is a PROCESS here, not a
//     container — see take-runner.ts — and so is a judgement's model call.
//
// ── WHAT BREAKS WITHOUT THIS ────────────────────────────────────────────────
// The in-process driver (scripts/lib/swarm/session.ts) orchestrated members
// from the smoke host: it knew the roster, launched each member, and waited
// for the session. That made the harness a participant in its own session,
// which is why `bun smoke` could not exit at readiness (spec §1) and why a
// session died with the invoking terminal (§10 W1: "Sessions and participants
// survive the invoking terminal's exit"). Standing containers cut that tie.
//
// ── GOVERNING SPEC SECTIONS ─────────────────────────────────────────────────
// §6.2 (standing containers, one take in flight, idempotent submission, the
// judge is a participant), §6.1 (the roster entry this container was started
// from), §6.3 (sessions are independent of participants), §7.2 (HTTP-only
// startup diagnostic), §1 (containers stay up under Docker; `smoke:down` is
// the only stop), §10 W3.
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ROUTES } from "@robotmoney/contract";
import {
  ARCHIVE_PATH_ENV,
  INFERENCE_KEY_ENV,
  INFERENCE_URL_ENV,
  INFERENCE_WIRE_ID_ENV,
  resendPendingSubmissions,
  runTake,
  SKILLS_PATH_ENV,
  TAKE_COMMAND_ENV,
  type TakeOutcome,
} from "./take-runner.ts";
import { HARNESS_COMMAND, HARNESS_SKILLS } from "./agent-harness.ts";
import { loadPersona, PersonaError, runsHarness, type HousePersona } from "./personas.ts";
import { seedSpendCapFromServer, SpendCap } from "./spend-cap.ts";
import { readRunAs, RUN_UID_ENV, type RunAs } from "./run-as.ts";
import { AGENT_MODEL_ENV, houseSeatModelProblem, resolveAgentModel, ZEN_PREFIX } from "../../lib/model-registry.ts";
import { EGRESS_HELD_KEY } from "./model-key.ts";
import { readJudgeClientConfig, runJudgeClient } from "./judge-client.ts";
import type { ParticipantKind, PersonaIdentity } from "../../lib/swarm/credential-file.ts";
import { isDbCredentialKey, looksLikeConnectionString } from "../../lib/db-credential-keys.ts";

/**
 * The work queue this participant polls (spec §6.2). Session coordinates only:
 * the participant fetches its own context over REST afterwards, exactly the way
 * an outside member's deployment does.
 *
 * IT IS THE CONTRACT'S PATH NOW, not a literal declared here — issue #1026 W4.
 * A client-side constant is never compared against the server's route table, so
 * a participant whose path did not exist polled a 404 for ever and read it as
 * "no work": silent, indefinite, and invisible to every test on either side.
 * `pollForWork` now treats a 404 as the defect it is. Re-exported under the old
 * name so importers keep working.
 *
 * The response shape this client accepts is `{ pending: PendingWork[] }` — a
 * list, empty when there is nothing to do. The server answers with that shape.
 */
export const PARTICIPANT_PENDING_PATH: string = ROUTES.swarm.participants.pending;

/**
 * Environment names the compose `participant` profile injects. RM_API_URL /
 * RM_MEMBER_ID / RM_MEMBER_TOKEN / RM_MEMBER_NAME / RM_MEMBER_IDENTITY are the
 * names the existing member rail already uses; the participant-only settings
 * extend the same prefix.
 */
const REQUIRED_ENV = [
  "RM_API_URL",
  "RM_MEMBER_NAME",
  "RM_MEMBER_ID",
  "RM_MEMBER_TOKEN",
  "RM_MEMBER_IDENTITY",
] as const;

/**
 * Key names a participant refuses beyond the shared credential list. The shared
 * list (db-credential-keys.ts) leaves out `POSTGRES_PASSWORD` because the
 * database server owns it; a participant owns nothing that names Postgres.
 */
const PARTICIPANT_DB_KEY_PATTERN = /DATABASE_URL|POSTGRES|PG_?(URL|CONN)/i;

/**
 * A participant holds NO database credential (spec §7.2). Finding one means
 * the compose profile leaked it, and that refuses rather than being ignored:
 * the leak is the defect, not the use.
 *
 * Every key AND every value is scanned. A key refuses when it is one of the
 * shared credential names (`PGPASSWORD`, `PGUSER`, `PGPASSFILE`, each
 * `RM_*_PASSWORD`, the `*DATABASE_URL`s) or names Postgres at all. A value
 * refuses when it is a connection string under any name — a `postgres://` URL
 * or a libpq keyword DSN. The refusal names the KEY, never the value.
 */
function assertNoDatabaseCredential(env: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (isDbCredentialKey(key) || PARTICIPANT_DB_KEY_PATTERN.test(key) || looksLikeConnectionString(value)) {
      throw new Error(
        `${key} is present in a participant container's environment; a participant holds no database credential (spec §7.2)`,
      );
    }
  }
}

/**
 * Where a container-daemon socket lives when one is mounted into a container:
 * Docker's two conventional system paths, Podman's and containerd's defaults,
 * the rootless daemons' paths under `XDG_RUNTIME_DIR` when that is set, and
 * EVERY mount point in the process's mount table. The last is what catches a
 * socket bind-mounted at a custom path that no environment variable names: a
 * bind-mounted socket is its own mount point, so `lstat().isSocket()` on each
 * mount point finds it wherever it was put. Probed by `assertNoDockerSocket`.
 *
 * `mountInfo` is the text of `/proc/self/mountinfo`; it is read from there by
 * default and is injectable so the gates can drive it. An unreadable mount
 * table (not Linux, or no /proc) adds no probes.
 */
export function defaultDockerSocketProbes(
  env: Record<string, string | undefined>,
  mountInfo: string = readMountInfo(),
): string[] {
  const probes: string[] = [];
  const runtimeDir = (env.XDG_RUNTIME_DIR ?? "").trim();
  if (runtimeDir !== "") {
    probes.push(join(runtimeDir, "docker.sock"), join(runtimeDir, "podman", "podman.sock"));
  }
  probes.push(
    "/var/run/docker.sock",
    "/run/docker.sock",
    "/run/podman/podman.sock",
    "/var/run/podman/podman.sock",
    "/run/containerd/containerd.sock",
    "/var/run/containerd/containerd.sock",
  );
  for (const mountPoint of mountPointsOf(mountInfo)) {
    if (!probes.includes(mountPoint)) probes.push(mountPoint);
  }
  return probes;
}

function readMountInfo(): string {
  try {
    return readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return "";
  }
}

/**
 * The mount points in a `/proc/self/mountinfo` text: the fifth field of each
 * line, with the kernel's octal escapes (`\040` for a space) decoded.
 */
export function mountPointsOf(mountInfo: string): string[] {
  const points: string[] = [];
  for (const line of mountInfo.split("\n")) {
    const fields = line.trim().split(" ");
    const raw = fields[4];
    if (raw === undefined || raw === "") continue;
    points.push(raw.replace(/\\([0-7]{3})/g, (_m, octal: string) => String.fromCharCode(Number.parseInt(octal, 8))));
  }
  return points;
}

/**
 * A container-daemon client setting that points at a daemon, or selects one:
 * `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG` (which can carry a current
 * context), any `DOCKER_*` socket or TLS setting, and Podman's `CONTAINER_HOST`.
 */
const DOCKER_KEY_PATTERN = /^(DOCKER_[A-Z0-9_]*(HOST|SOCK|CONTEXT|CONFIG|TLS|CERT)[A-Z0-9_]*|CONTAINER_HOST)$/i;

/** A value naming a daemon socket file, wherever it is. */
const SOCKET_VALUE_PATTERN = /(docker|podman|containerd)\.sock/i;

/**
 * A participant holds NO Docker socket (spec §6.2, §3). A socket is root on the
 * host, and this process runs model-authored code in its children.
 *
 * Refuses, naming what it found, when:
 *   - `DOCKER_HOST` (any scheme: `unix://`, `tcp://`, `ssh://`), `CONTAINER_HOST`,
 *     `DOCKER_CONFIG`, or any `DOCKER_*` host, socket, context or TLS setting
 *     is set;
 *   - any environment value names a `docker.sock` / `podman.sock` /
 *     `containerd.sock` path;
 *   - a probe path is a socket on disk — checked with `lstat().isSocket()`,
 *     and through a symlink with `stat()`, because a bind-mounted socket is
 *     the route that needs no environment at all. The default probes include
 *     every mount point, so a socket bind-mounted at a custom path is found.
 *
 * `probePaths` is injectable so the gate can be driven with a real socket in a
 * temp directory; the default is `defaultDockerSocketProbes(env)`. A probe
 * path that does not exist, or cannot be inspected, is not a finding.
 */
export function assertNoDockerSocket(
  env: Record<string, string | undefined>,
  probePaths: readonly string[] = defaultDockerSocketProbes(env),
): void {
  for (const [key, value] of Object.entries(env)) {
    const text = (value ?? "").trim();
    if (text === "") continue;
    if (DOCKER_KEY_PATTERN.test(key)) {
      throw new Error(
        `${key} is set in a participant container's environment; a participant holds no Docker socket (spec §6.2)`,
      );
    }
    if (SOCKET_VALUE_PATTERN.test(text)) {
      throw new Error(
        `${key} names a container daemon socket; a participant holds no Docker socket (spec §6.2)`,
      );
    }
  }
  for (const path of probePaths) {
    if (isSocketFile(path)) {
      throw new Error(
        `${path} is a socket inside this participant container; a participant holds no Docker socket (spec §6.2)`,
      );
    }
  }
}

function isSocketFile(path: string): boolean {
  try {
    const link = lstatSync(path);
    if (link.isSocket()) return true;
    return link.isSymbolicLink() && statSync(path).isSocket();
  } catch {
    // Absent or uninspectable: nothing is mounted there that this process can use.
    return false;
  }
}

/** A required value, refusing by NAME so the crash loop is readable. */
function required(env: Record<string, string | undefined>, key: string): string {
  const value = (env[key] ?? "").trim();
  if (value === "") throw new Error(`${key} was not injected into this participant container`);
  return value;
}

/**
 * The container's whole configuration, read once at startup from the
 * environment the compose `participant` profile injects. A container inherits
 * nothing: every value here is an explicit injection, and the only key present
 * is this participant's own (spec §6.1).
 */
export interface ParticipantConfig {
  /** Compose-internal API base, e.g. `http://website-server:8080`. */
  apiUrl: string;
  /** The roster name this container was started for (spec §6.1). */
  name: string;
  kind: ParticipantKind;
  /** Server-minted member id; the identity the diagnostic must confirm. */
  memberId: string;
  /** This participant's bearer. Never another participant's. */
  token: string;
  /** This participant's own key, from its credential-file entry. */
  identity: PersonaIdentity;
  /**
   * This participant's OWN model key (`RM_INFERENCE_KEY`), from the `modelKey`
   * field of its D52 credential-file entry. A seat behind the egress proxy holds
   * the placeholder of model-key.ts instead. Required for both kinds: the
   * one-shot that authors an agent's take receives it, and a judge's model
   * call is made on it (judge-client.ts reads the same name).
   */
  modelKey: string;
  /**
   * Where an agent's one-shot sends its model call, and the model id as that
   * endpoint spells it (`RM_INFERENCE_URL`, `RM_INFERENCE_WIRE_ID`). Required
   * for an agent; a judge reads its own pair (judge-client.ts).
   */
  inferenceUrl?: string;
  inferenceWireId?: string;
  /**
   * The argv of the one-shot that authors a take (`RM_TAKE_COMMAND`, a JSON
   * array or a whitespace-separated command). Required for an agent; empty for
   * a judge, whose model work is not a take.
   */
  takeCommand: string[];
  /** Poll cadence for the work loop. */
  pollIntervalMs: number;
  /** Wall-clock ceiling for one take's one-shot process. */
  takeTimeoutMs: number;
  /** Parent directory under which each take gets a FRESH workspace. */
  workspaceRoot: string;
  /** The spoof-keys generation this container holds, when any (spec §6.4). */
  generationId?: string;
  /** This seat's persona (`RM_PERSONA`), when its entry names one (issue 1913). */
  persona?: HousePersona;
  /** True when this seat runs the agent harness (personas.ts `runsHarness`). */
  harness?: boolean;
  /** This seat's own model as the endpoint spells it, when its entry names one (`AGENT_MODEL` in its env). */
  seatModel?: string;
  /** The most tokens this seat's runs may spend per UTC day (`RM_DAILY_TOKEN_CAP`). */
  dailyTokenCap?: number;
  /** Where the seat's read-only skill directories are mounted. */
  skillsPath?: string;
  /** The archive copy this participant refreshes before each take and a run reads. No rendered seat keeps one (issue 1974). */
  archivePath?: string;
  /** The csvb argv the refresh runs (`RM_CSVB_COMMAND`, a JSON array); default the image's own. */
  csvbCommand?: string[];
  /** The egress proxy this house seat reaches the network through, and its seat token. */
  egress?: { url: string; token: string };
  /** The uid and gid every run starts as (run-as.ts); required behind the egress proxy. */
  runAs?: RunAs;
}

/** Options for `readParticipantConfig`; the gates inject the socket probes. */
export interface ReadParticipantConfigOptions {
  /** Paths probed for a mounted daemon socket. Default: `defaultDockerSocketProbes`. */
  dockerSocketProbePaths?: readonly string[];
  /** Where persona files are read from. Default: the image's scripts/agent/personas. */
  personaDir?: string;
  /** This process's uid. Default: `process.getuid()`. A run user needs a participant started as root. */
  processUid?: number;
}

/**
 * Read and validate the configuration from the container environment.
 *
 * Input: the process environment. Output: a `ParticipantConfig`.
 *
 * Refusals: a missing or empty required value throws and the process exits
 * non-zero — under `restart: unless-stopped` that becomes a visible crash
 * loop, which is the correct outcome for a misconfigured participant and far
 * better than a container that starts, polls, and never takes. A database
 * credential anywhere in the environment is ALSO a refusal, and so is a Docker
 * socket reached by any route: this process must hold neither, and finding one
 * means the compose profile leaked it (spec §7.2, §6.2).
 *
 * Gate (spec §10 W3): "Judge runs as a participant" — a judge container is
 * configured through this same function with `kind: "judge"`.
 */
export function readParticipantConfig(
  env: Record<string, string | undefined>,
  options: ReadParticipantConfigOptions = {},
): ParticipantConfig {
  assertNoDatabaseCredential(env);
  assertNoDockerSocket(env, options.dockerSocketProbePaths ?? defaultDockerSocketProbes(env));
  for (const key of REQUIRED_ENV) required(env, key);

  const kindValue = (env.RM_PARTICIPANT_KIND ?? "agent").trim() || "agent";
  if (kindValue !== "agent" && kindValue !== "judge") {
    throw new Error(
      `RM_PARTICIPANT_KIND=${kindValue} is not a participant kind; there are exactly two namespaces, agent and judge`,
    );
  }

  const identityRaw = required(env, "RM_MEMBER_IDENTITY");
  let identityParsed: unknown;
  try {
    identityParsed = JSON.parse(identityRaw);
  } catch (err) {
    throw new Error(
      `RM_MEMBER_IDENTITY is not JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const identity = identityParsed as Partial<PersonaIdentity> | null;
  if (!identity || typeof identity !== "object" || typeof identity.publicKeyB64 !== "string" || identity.publicKeyB64 === "") {
    throw new Error("RM_MEMBER_IDENTITY carries no publicKeyB64");
  }
  if (!identity.privateJwk || typeof identity.privateJwk !== "object") {
    // A key it cannot sign with is not a key.
    throw new Error("RM_MEMBER_IDENTITY carries no privateJwk");
  }

  // Behind the egress proxy the proxy holds the key, and a seat that also holds one refuses (issue 1974).
  const behindProxy = (env.RM_EGRESS_URL ?? "").trim() !== "";
  const injectedKey = (env[INFERENCE_KEY_ENV] ?? "").trim();
  if (behindProxy && injectedKey !== "") throw new Error(`${INFERENCE_KEY_ENV} was injected into a ${kindValue} participant container behind the egress proxy, which holds the key`);
  const modelKey = behindProxy ? EGRESS_HELD_KEY : injectedKey;
  if (modelKey === "") {
    // A participant without its own model key can be offered work and never
    // do it: refusing at boot names the gap, failing every item hides it (D52).
    throw new Error(`${INFERENCE_KEY_ENV} was not injected into this ${kindValue} participant container`);
  }
  const inferenceUrl = (env[INFERENCE_URL_ENV] ?? "").trim();
  const inferenceWireId = (env[INFERENCE_WIRE_ID_ENV] ?? "").trim();
  if (kindValue === "agent" && (inferenceUrl === "" || inferenceWireId === "")) {
    // A key with no endpoint or model to spend it on authors nothing.
    throw new Error(
      `${inferenceUrl === "" ? INFERENCE_URL_ENV : INFERENCE_WIRE_ID_ENV} was not injected into this agent participant container`,
    );
  }

  const takeCommand = parseTakeCommand(env[TAKE_COMMAND_ENV]);
  if (kindValue === "agent" && takeCommand.length === 0) {
    // An agent without a take command polls, is offered work, and can never
    // author it. Refusing at boot names the gap; failing every take hides it.
    throw new Error(`${TAKE_COMMAND_ENV} was not injected into this agent participant container`);
  }

  const generationId = (env.RM_SPOOF_GENERATION_ID ?? "").trim();
  const seat = readSeatSettings(env, kindValue, options.personaDir, options.processUid);
  // An agent whose entry names its own model runs it instead of the shared default.
  const wireOverride = kindValue === "agent" ? seat.seatModel : undefined;
  return {
    apiUrl: required(env, "RM_API_URL").replace(/\/+$/, ""),
    name: required(env, "RM_MEMBER_NAME"),
    kind: kindValue,
    memberId: required(env, "RM_MEMBER_ID"),
    token: required(env, "RM_MEMBER_TOKEN"),
    identity: { publicKeyB64: identity.publicKeyB64, privateJwk: identity.privateJwk },
    modelKey,
    ...(inferenceUrl === "" ? {} : { inferenceUrl }),
    ...(inferenceWireId === "" ? {} : { inferenceWireId }),
    ...(wireOverride === undefined ? {} : { inferenceWireId: wireOverride }),
    // A harness analyst runs the agent harness as its one-shot (issue 1913).
    takeCommand: kindValue === "agent" && seat.harness ? [...HARNESS_COMMAND] : takeCommand,
    pollIntervalMs: positiveInt(env.RM_POLL_INTERVAL_MS, 5_000),
    // An entry's `takeTimeoutMs` arrives here; the default is today's 600 000 ms.
    takeTimeoutMs: positiveInt(env.RM_TAKE_TIMEOUT_MS, 600_000),
    workspaceRoot: (env.RM_WORKSPACE_ROOT ?? "").trim() || "/var/lib/rm/takes",
    ...(generationId === "" ? {} : { generationId }),
    ...seat,
  };
}

/** A seat setting this container cannot run under, naming the entry and the field (issue 1913). */
export class SeatConfigError extends Error {
  constructor(readonly entry: string, readonly field: string, detail: string) {
    super(`participant ${entry}: ${field} ${detail}`);
    this.name = "SeatConfigError";
  }
}

/**
 * The seat settings an entry may carry (issue 1913; house swarm seats spec
 * §§2, 12, 13): its persona, its own model, its daily token cap, its skills and
 * its egress proxy. An unknown, keyless or not-verified model, a missing
 * persona file, a missing model or cap on a harness seat or a missing skill directory
 * stops THIS container at boot, naming the entry and the field. Other seats run.
 */
export function readSeatSettings(
  env: Record<string, string | undefined>,
  kind: ParticipantKind,
  personaDir?: string,
  processUid: number | undefined = process.getuid?.(),
): Pick<ParticipantConfig, "persona" | "harness" | "seatModel" | "dailyTokenCap" | "skillsPath" | "archivePath" | "csvbCommand" | "egress" | "runAs"> {
  const entry = `${kind} "${(env.RM_MEMBER_NAME ?? "").trim() || "?"}"`;
  const out: ReturnType<typeof readSeatSettings> = {};
  const personaHandle = (env.RM_PERSONA ?? "").trim();
  if (personaHandle !== "") {
    try {
      out.persona = personaDir === undefined ? loadPersona(personaHandle) : loadPersona(personaHandle, personaDir);
    } catch (err) {
      if (err instanceof PersonaError) throw new SeatConfigError(entry, "persona", err.message);
      throw err;
    }
    const role = kind === "agent" ? "analyst" : "judge";
    if (out.persona.role !== role) throw new SeatConfigError(entry, "persona", `"${personaHandle}" is a ${out.persona.role} persona, not a ${role} one`);
    out.harness = runsHarness(out.persona);
  }
  const selector = (env[AGENT_MODEL_ENV] ?? "").trim();
  if (selector !== "") {
    // A house seat's model must be verified for tool calling, keyed and dated;
    // no family is refused by name (D104 item 8).
    const problem = out.persona !== undefined ? houseSeatModelProblem(selector) : null;
    if (problem !== null) throw new SeatConfigError(entry, "model", problem);
    let resolved: string;
    try {
      resolved = resolveAgentModel({ [AGENT_MODEL_ENV]: selector });
    } catch (err) {
      throw new SeatConfigError(entry, "model", err instanceof Error ? err.message : String(err));
    }
    out.seatModel = resolved.startsWith(ZEN_PREFIX) ? resolved.slice(ZEN_PREFIX.length) : resolved;
  } else if (out.harness) {
    // No fallback to the shared default or to `swarm_judge_config.model` (issue 1959).
    throw new SeatConfigError(entry, "model", "is missing; a harness seat must name its own model (spec §12)");
  }
  const capRaw = (env.RM_DAILY_TOKEN_CAP ?? "").trim();
  if (capRaw !== "") {
    const cap = Number(capRaw);
    if (!Number.isSafeInteger(cap) || cap <= 0) throw new SeatConfigError(entry, "dailyTokenCap", "is not a positive integer");
    out.dailyTokenCap = cap;
  } else if (out.harness) {
    throw new SeatConfigError(entry, "dailyTokenCap", "is missing; a harness seat must carry its own daily token cap (spec §14)");
  }
  const skillsPath = (env[SKILLS_PATH_ENV] ?? "").trim();
  if (out.harness) {
    if (skillsPath === "") throw new SeatConfigError(entry, "skills", `are not mounted (${SKILLS_PATH_ENV} is empty)`);
    for (const skill of HARNESS_SKILLS[out.persona!.role]) {
      if (!existsSync(join(skillsPath, skill, "SKILL.md"))) throw new SeatConfigError(entry, "skills", `"${skill}" is missing under ${skillsPath}`);
    }
  }
  if (skillsPath !== "") out.skillsPath = skillsPath;
  const archivePath = (env[ARCHIVE_PATH_ENV] ?? "").trim();
  if (archivePath !== "") out.archivePath = archivePath;
  const csvb = (env.RM_CSVB_COMMAND ?? "").trim();
  if (csvb !== "") out.csvbCommand = parseTakeCommand(csvb);
  const egressUrl = (env.RM_EGRESS_URL ?? "").trim();
  const egressToken = (env.RM_EGRESS_TOKEN ?? "").trim();
  if ((egressUrl === "") !== (egressToken === "")) throw new SeatConfigError(entry, "egress", "needs both RM_EGRESS_URL and RM_EGRESS_TOKEN");
  if (egressUrl !== "") out.egress = { url: egressUrl, token: egressToken };
  // THE RUN USER (run-as.ts). The participant holds the bearer, the signing key
  // and the seat token in its own env; a run as the same uid could read them
  // from /proc. A seat behind the egress proxy must start its runs as their own
  // uid, and only a participant started as root can do that.
  let runAs: RunAs | undefined;
  try {
    runAs = readRunAs(env);
  } catch (err) {
    throw new SeatConfigError(entry, "runUser", err instanceof Error ? err.message : String(err));
  }
  if (runAs === undefined && out.egress !== undefined) {
    throw new SeatConfigError(entry, "runUser", `is not set (${RUN_UID_ENV}); a seat behind the egress proxy runs every one-shot as its own uid`);
  }
  if (runAs !== undefined) {
    if (processUid !== 0) {
      throw new SeatConfigError(entry, "runUser", `${runAs.uid} cannot be reached: this participant runs as uid ${processUid ?? "?"}, not root`);
    }
    out.runAs = runAs;
  }
  return out;
}

/**
 * The injected one-shot argv: a JSON array of strings, or a plain command split
 * on whitespace. A value that starts as a JSON array and does not parse as one
 * REFUSES — guessing a command to run as the member is worse than not starting.
 */
function parseTakeCommand(raw: string | undefined): string[] {
  const text = (raw ?? "").trim();
  if (text === "") return [];
  if (!text.startsWith("[")) return text.split(/\s+/);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`${TAKE_COMMAND_ENV} is not a JSON array: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((v) => typeof v === "string" && v !== "")) {
    throw new Error(`${TAKE_COMMAND_ENV} must be a non-empty JSON array of non-empty strings`);
  }
  return parsed as string[];
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt((raw ?? "").trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * The HTTP-only startup diagnostic of spec §7.2. Three questions, no database:
 * is the API reachable, is this token valid, and does it authenticate as the
 * member id this container was started for.
 */
export interface StartupDiagnostic {
  /**
   * The API ANSWERED the token question: a 2xx whose JSON body names a
   * `memberId`, or an authentication refusal (401/403). A transport failure, a
   * 5xx, any other status, and a 2xx whose body is not JSON or names no member
   * (a proxy's error page, a wrong route) are `false` — a server that did not
   * answer has said nothing about the token.
   */
  apiReachable: boolean;
  /** The API accepted this bearer. Only meaningful when `apiReachable`. */
  tokenValid: boolean;
  /** The member id the SERVER says this token is, or `null` when invalid. */
  serverMemberId: string | null;
  /** `serverMemberId === config.memberId`. */
  identityMatchesRoster: boolean;
}

/**
 * Run the startup diagnostic before entering the poll loop.
 *
 * Input: the configuration. Output: the diagnostic result.
 *
 * It is HTTP only: no `psql`, no connection string, no schema question. A
 * participant is not entitled to know the database exists.
 *
 * Three facts, kept apart: an unreachable or failing API (`apiReachable:
 * false`) is not an invalid token, and only a 401/403 says the token is
 * invalid. Reporting a 5xx as an invalid token would send an operator to
 * rotate a credential that was fine while the API was the thing that broke.
 *
 * Refusals: the CALLER refuses on any false field. The identity mismatch in
 * particular must refuse rather than adopt the server's answer — a container
 * that discovers it is authenticating as somebody else has been handed the
 * wrong key, and continuing would submit one member's take under another's
 * name.
 *
 * Gate (spec §10 W3): "Judge runs as a participant; nothing judges inline."
 */
export async function runStartupDiagnostic(
  config: ParticipantConfig,
): Promise<StartupDiagnostic> {
  const unreachable: StartupDiagnostic = {
    apiReachable: false,
    tokenValid: false,
    serverMemberId: null,
    identityMatchesRoster: false,
  };
  let res: Response;
  try {
    res = await fetch(`${config.apiUrl}${ROUTES.swarm.verifyToken}`, {
      headers: { Authorization: `Bearer ${config.token}` },
    });
  } catch {
    // Unreachable is not the same fact as an invalid token.
    return unreachable;
  }
  // Only an authentication refusal says the token is invalid. A 5xx, a 404 or
  // anything else is the API failing to answer, not an answer.
  if (res.status === 401 || res.status === 403) return { ...unreachable, apiReachable: true };
  if (!res.ok) return unreachable;
  let body: { memberId?: unknown } | null = null;
  try {
    body = (await res.json()) as { memberId?: unknown };
  } catch {
    // A 2xx that is not JSON is a proxy page or a wrong route: not an answer
    // about the token, so it must not send an operator to rotate a good one.
    return unreachable;
  }
  const serverMemberId = typeof body?.memberId === "string" && body.memberId !== "" ? body.memberId : null;
  // A 2xx naming no member is likewise not a verdict on the token.
  if (serverMemberId === null) return unreachable;
  return {
    apiReachable: true,
    tokenValid: true,
    serverMemberId,
    // Reported, never adopted: a container authenticating as somebody else has
    // been handed the wrong key.
    identityMatchesRoster: serverMemberId === config.memberId,
  };
}

/**
 * One unit of work the API says this participant is wanted for. Session
 * coordinates only — the participant fetches its own context over REST, the
 * way the member session client already does, because the harness supplies no
 * context to a member.
 */
export interface PendingWork {
  sessionId: string;
  subjectId: string;
  date: string;
  /** When the session stops taking takes, as the API served it. A seat waits for a harness slot no longer than this. */
  windowClosesAt?: string;
}

/**
 * Poll the API for a session that needs THIS participant.
 *
 * Input: the configuration. Output: one `PendingWork`, or `null` when there is
 * nothing to do.
 *
 * The response shape is `{ pending: PendingWork[] }`: a list, empty when there
 * is nothing to do.
 *
 * One at a time, deliberately: spec §6.2 allows one take in flight per
 * participant, so this returns at most one item and the loop does not fetch
 * the next until the current take finished.
 *
 * Refusals, which are what keep a missing route from looking like an idle one:
 *   - a transport error or a 5xx is NOT a refusal — it returns `null`, and the
 *     loop sleeps and retries, because the API restarting during a deploy must
 *     not kill every participant;
 *   - a 401 IS terminal: the token was revoked or the key was rebound (spec
 *     §6.4 step 2), and the container should exit so the supervisor restarts
 *     it against its current configuration;
 *   - a 404 or any other 4xx THROWS: the route is missing or refuses this
 *     participant, and reading that as "no work" is how a participant polled a
 *     missing route for ever in silence;
 *   - a 2xx whose body is not `{ pending: [...] }` THROWS for the same reason:
 *     a contract this client cannot read is a defect, not an empty queue;
 *   - so does a first item that is not `{ sessionId, subjectId, date }`, each a
 *     non-empty string: a snake_case or partial item is not a take to author
 *     with empty coordinates.
 */
export async function pollForWork(config: ParticipantConfig): Promise<PendingWork | null> {
  const url = `${config.apiUrl}${PARTICIPANT_PENDING_PATH}?member=${encodeURIComponent(config.memberId)}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { Authorization: `Bearer ${config.token}` } });
  } catch {
    // The API restarting during a deploy must not kill every participant.
    return null;
  }
  if (res.status === 401) {
    // Terminal: the token was revoked or the key was rebound (spec §6.4 step 2).
    throw new Error(`participant poll refused with HTTP 401: this member token is no longer valid`);
  }
  if (res.status >= 500) return null;
  if (!res.ok) {
    // A missing route is a defect to surface, never an idle queue.
    throw new Error(
      `participant poll of ${PARTICIPANT_PENDING_PATH} answered HTTP ${res.status}; `
        + (res.status === 404
          ? "the pending-work route does not exist on this API, which is not the same as no work"
          : "the API refuses this participant's poll"),
    );
  }
  let body: { pending?: unknown } | null = null;
  try {
    body = (await res.json()) as { pending?: unknown };
  } catch {
    body = null;
  }
  if (!body || !Array.isArray(body.pending)) {
    throw new Error(
      `participant poll of ${PARTICIPANT_PENDING_PATH} returned a body that is not { pending: PendingWork[] }`,
    );
  }
  // AT MOST ONE: spec §6.2 allows one take in flight per participant.
  if (body.pending.length === 0) return null;
  const first = body.pending[0] as Record<string, unknown> | null | undefined;
  // An item this client cannot read is the same defect one level down: it is
  // neither "no work" nor a take to author with empty coordinates.
  for (const field of ["sessionId", "subjectId", "date"] as const) {
    const value = first && typeof first === "object" ? first[field] : undefined;
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(
        `participant poll of ${PARTICIPANT_PENDING_PATH} returned a pending item without a string ${field}; `
          + "each item must be { sessionId, subjectId, date }",
      );
    }
  }
  const item = first as { sessionId: string; subjectId: string; date: string; windowClosesAt?: unknown };
  return {
    sessionId: item.sessionId, subjectId: item.subjectId, date: item.date,
    ...(typeof item.windowClosesAt === "string" ? { windowClosesAt: item.windowClosesAt } : {}),
  };
}

/**
 * The loop: diagnose, then resend → poll → take → report → sleep, forever.
 *
 * Inputs: the configuration and an optional abort signal (SIGTERM from
 * `docker stop`). Output: never returns normally; it runs until aborted.
 *
 * On abort it stops accepting new work and lets the in-flight take finish or
 * time out, then exits zero. A hard kill mid-take is also safe (D52): a take is
 * written to its workspace, signed, BEFORE it is sent, so each iteration first
 * resends any signed submission the server has not confirmed — the same bytes
 * and the same nonce — and never authors it again.
 *
 * Refusals: a failed startup diagnostic exits non-zero before the first poll.
 *
 * Gates (spec §10 W3): "Participant crash after submit: one take"; "Roster
 * change with overlapping containers: one take"; (§10 W1) "Sessions and
 * participants survive the invoking terminal's exit."
 */
export async function runParticipantLoop(
  config: ParticipantConfig,
  signal?: AbortSignal,
  deps: ParticipantLoopDeps = {},
): Promise<void> {
  const diagnose = deps.diagnose ?? runStartupDiagnostic;
  const poll = deps.poll ?? pollForWork;
  const take = deps.runTake ?? runTake;
  const resend = deps.resend ?? resendPendingSubmissions;
  const wait = deps.sleep ?? sleep;
  const diagnostic = await diagnoseUntilAnswered(config, diagnose, signal);
  if (signal?.aborted && !diagnostic.apiReachable) return;
  if (!diagnostic.apiReachable || !diagnostic.tokenValid || !diagnostic.identityMatchesRoster) {
    throw new Error(
      `participant ${config.kind} ${config.name} refuses to poll: `
      + `apiReachable=${diagnostic.apiReachable} tokenValid=${diagnostic.tokenValid} `
      + `serverMemberId=${diagnostic.serverMemberId ?? "none"} expected=${config.memberId}`,
    );
  }
  // The seat's daily token cap (issue 1913): counted across restarts, seeded
  // from the seat's own recorded usage for the UTC day.
  const cap = deps.spendCap ?? (await spendCapFor(config, deps.now));
  const failures = new Map<string, number>();
  /** Sessions this seat gave up on: no further inference spend for them (TAKE_MAX_ATTEMPTS). */
  const abandoned = new Set<string>();
  while (!signal?.aborted) {
    // A signed submission the server never confirmed goes out again first, as
    // the same bytes: a crash-restart resends, it never re-authors.
    for (const outcome of await resend(config)) {
      console.log(`[${config.kind}:${config.name}] ${JSON.stringify(outcome)}`);
      if (config.harness && reportSnapshotRefused(outcome)) abandoned.add(outcome.sessionId);
    }
    // At the cap no run starts until the next UTC day, and nothing is filed:
    // the session records this seat absent (spec §12).
    if (cap?.reached()) {
      await wait(config.pollIntervalMs, signal);
      continue;
    }
    const polled = await poll(config);
    const work = polled && abandoned.has(polled.sessionId) ? null : polled;
    if (work) {
      // One take at a time: the next poll waits for this take to finish.
      const outcome = await take(config, work);
      cap?.add(outcome.usage?.totalTokens);
      console.log(`[${config.kind}:${config.name}] ${JSON.stringify(outcome)}`);
      // A take that did not submit is retried, but never on the very next
      // tick: the work is still pending, so a `continue` here re-ran the same
      // crashed one-shot back to back, and seven seats turned one model
      // hiccup into ~1,750 requests each per hour and a 429 for everyone on
      // the key (stage-2, 2026-10-05, 55967256). The delay grows per failure
      // of this session and is capped; a submission resets it.
      const prior = failures.get(work.sessionId) ?? 0;
      const next: TakeRetryDecision = outcome.final === true || (config.harness && reportSnapshotRefused(outcome)) ? { kind: "give-up" } : takeRetryPolicy(outcome, prior, config.pollIntervalMs);
      if (next.kind === "submitted") {
        failures.delete(work.sessionId);
        continue;
      }
      if (next.kind === "give-up") {
        // The owner's rule: at some point the seat FAILS instead of spending.
        // The session ends with this member absent (the scheduler records it);
        // nothing here is retried until a new session comes.
        abandoned.add(work.sessionId);
        failures.delete(work.sessionId);
        console.log(`[${config.kind}:${config.name}] gave up on ${work.sessionId} after ${prior + 1} failed attempt(s): no further inference spend for this session`);
        continue;
      }
      failures.set(work.sessionId, prior + 1);
      console.log(`[${config.kind}:${config.name}] take for ${work.sessionId} did not submit (attempt ${prior + 1} of ${TAKE_MAX_ATTEMPTS}); next attempt in ${next.delayMs} ms`);
      await wait(next.delayMs, signal);
      continue;
    }
    await wait(config.pollIntervalMs, signal);
  }
}

/** The loop's collaborators, injectable so the cap and the retry policy are testable without a network. */
export interface ParticipantLoopDeps {
  diagnose?: (config: ParticipantConfig) => Promise<StartupDiagnostic>;
  poll?: (config: ParticipantConfig) => Promise<PendingWork | null>;
  runTake?: (config: ParticipantConfig, work: PendingWork) => Promise<TakeOutcome>;
  resend?: (config: ParticipantConfig) => Promise<TakeOutcome[]>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  spendCap?: SpendCap | null;
  now?: () => number;
}

/**
 * The seat's spend cap, or null when its entry names none: kept in a file
 * beside the take workspaces and seeded from the server's record for today.
 */
export async function spendCapFor(config: ParticipantConfig, now?: () => number): Promise<SpendCap | null> {
  if (config.dailyTokenCap === undefined) return null;
  const cap = new SpendCap({
    cap: config.dailyTokenCap,
    file: join(config.workspaceRoot, `spend-${config.memberId}.json`),
    label: `${config.kind}:${config.name}`,
    ...(now === undefined ? {} : { now }),
  });
  await seedSpendCapFromServer(cap, config);
  return cap;
}

/** The longest a failed take waits before its next attempt. */
export const TAKE_RETRY_MAX_MS = 5 * 60_000;
/** Attempts a seat makes on one session before it gives up on it (owner, 2026-10-05: "at some point the agent needs to fail instead of consume inference costs"). */
export const TAKE_MAX_ATTEMPTS = 5;

/**
 * PURE. The API refused the take for its report id. The runner copies that id
 * from the session's brief, so a harness seat does not pay for another run.
 */
export function reportSnapshotRefused(outcome: { submission: string | null; reason?: string }): boolean {
  return outcome.submission === "refused" && (outcome.reason ?? "").includes("reportSnapshotId");
}

export type TakeRetryDecision = { kind: "submitted" } | { kind: "retry"; delayMs: number } | { kind: "give-up" };

/**
 * What the seat does after a take: nothing more when it submitted; otherwise
 * a retry that doubles from the poll interval per prior failure of the same
 * session — 5 s, 10 s, 20 s, 40 s — capped at TAKE_RETRY_MAX_MS; and once
 * TAKE_MAX_ATTEMPTS have failed, give up on that session for good. Five
 * attempts bound the spend at five model calls per seat per session, and the
 * session then records this member absent. A refusal of the runner's own final
 * gate (`outcome.final`) never comes here: it ends the session at once. Pure, so the policy is pinned by
 * test.
 */
export function takeRetryPolicy(outcome: { submission: string | null }, priorFailures: number, pollIntervalMs: number): TakeRetryDecision {
  if (outcome.submission === "submitted") return { kind: "submitted" };
  if (priorFailures + 1 >= TAKE_MAX_ATTEMPTS) return { kind: "give-up" };
  return { kind: "retry", delayMs: Math.min(TAKE_RETRY_MAX_MS, pollIntervalMs * 2 ** Math.min(priorFailures, 30)) };
}

/** The first wait after an unreachable api at startup; it doubles per attempt. */
export const STARTUP_RETRY_BASE_MS = 1_000;
/** The longest wait between two startup attempts. */
export const STARTUP_RETRY_MAX_MS = 30_000;

/**
 * Run the startup diagnostic until the api ANSWERS (issue 1378). An
 * unreachable api, a 5xx or a non-answer is the ordinary boot race with the
 * api, and a rolling boot restarts the api under running participants: exiting
 * on it turned that race into a crash loop. So it retries with a doubling,
 * capped backoff and returns the first answer: valid, or a 401/403, which the
 * caller still refuses on (exit 1). A stop (`signal`) ends the wait and returns
 * the last, unanswered result.
 */
export async function diagnoseUntilAnswered(
  config: ParticipantConfig,
  diagnose: (config: ParticipantConfig) => Promise<StartupDiagnostic>,
  signal?: AbortSignal,
  retry: { baseMs?: number; maxMs?: number; wait?: (ms: number, signal?: AbortSignal) => Promise<void> } = {},
): Promise<StartupDiagnostic> {
  const baseMs = retry.baseMs ?? STARTUP_RETRY_BASE_MS;
  const maxMs = retry.maxMs ?? STARTUP_RETRY_MAX_MS;
  const wait = retry.wait ?? sleep;
  for (let attempt = 0; ; attempt++) {
    const diagnostic = await diagnose(config);
    if (diagnostic.apiReachable || signal?.aborted) return diagnostic;
    const delayMs = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
    console.warn(`[${config.kind}:${config.name}] api ${config.apiUrl} did not answer the startup check; retrying in ${delayMs}ms`);
    await wait(delayMs, signal);
    if (signal?.aborted) return diagnostic;
  }
}

/** Sleep, but wake immediately when `docker stop` sends its SIGTERM. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The two standing loops, injectable so the dispatch is testable without a network. */
export interface ParticipantLoops {
  agent: (config: ParticipantConfig, signal?: AbortSignal) => Promise<void>;
  judge: (config: ReturnType<typeof readJudgeClientConfig>, signal?: AbortSignal) => Promise<void>;
  diagnose: (config: ParticipantConfig) => Promise<StartupDiagnostic>;
}

const DEFAULT_LOOPS: ParticipantLoops = {
  agent: runParticipantLoop,
  judge: (config, signal) => runJudgeClient(config, signal),
  diagnose: runStartupDiagnostic,
};

/**
 * The container's whole life, by namespace: an AGENT polls (the loop above),
 * a JUDGE subscribes (judge-client.ts). Both are configured from the same
 * environment and refused by the same checks first — no database credential,
 * no Docker socket, every required value present — and a judge proves its
 * token and identity over HTTP before it subscribes, exactly as an agent does
 * before it polls.
 *
 * Refusals: any configuration refusal; a failed startup diagnostic; a judge
 * configuration the judge client refuses (by its D-A7 name).
 */
export async function runParticipant(
  env: Record<string, string | undefined>,
  options: {
    signal?: AbortSignal;
    loops?: ParticipantLoops;
    read?: ReadParticipantConfigOptions;
    /** The startup retry's timing (diagnoseUntilAnswered); tests shorten it. */
    startupRetry?: { baseMs?: number; maxMs?: number };
    /** The judge's spend cap; tests inject one (or null) instead of reading the server. */
    spendCap?: SpendCap | null;
  } = {},
): Promise<ParticipantKind> {
  const { signal } = options;
  const loops = options.loops ?? DEFAULT_LOOPS;
  const config = readParticipantConfig(env, options.read);
  if (config.kind === "agent") {
    await loops.agent(config, signal);
    return "agent";
  }
  // Refused before the diagnostic: a judge with no usable model is a crash
  // loop an operator reads at once, not a subscription that refuses every item.
  const judgeConfig: ReturnType<typeof readJudgeClientConfig> = {
    ...readJudgeClientConfig(env),
    ...(config.seatModel === undefined ? {} : { seatModel: config.seatModel }),
    ...(config.persona === undefined ? {} : { persona: config.persona }),
    ...(config.skillsPath === undefined ? {} : { skillsPath: config.skillsPath }),
    ...(config.egress === undefined ? {} : { egress: config.egress }),
    ...(config.runAs === undefined ? {} : { runAs: config.runAs }),
  };
  const diagnostic = await diagnoseUntilAnswered(config, loops.diagnose, signal, options.startupRetry);
  if (signal?.aborted && !diagnostic.apiReachable) return "judge";
  if (!diagnostic.apiReachable || !diagnostic.tokenValid || !diagnostic.identityMatchesRoster) {
    throw new Error(
      `participant judge ${config.name} refuses to subscribe: `
      + `apiReachable=${diagnostic.apiReachable} tokenValid=${diagnostic.tokenValid} `
      + `serverMemberId=${diagnostic.serverMemberId ?? "none"} expected=${config.memberId}`,
    );
  }
  judgeConfig.spendCap = options.spendCap !== undefined ? options.spendCap : await spendCapFor(config);
  await loops.judge(judgeConfig, signal);
  return "judge";
}

if (import.meta.main) {
  const controller = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => controller.abort());
  }
  try {
    await runParticipant(process.env, { signal: controller.signal });
  } catch (err) {
    // A misconfigured participant crash-loops visibly under
    // `restart: unless-stopped`, which is the correct outcome.
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
