// THE STANDING PARTICIPANT SERVICES — one compose service per credential-file
// roster entry (smoke-production-spec.md §6.1, §6.2, §3; issue #1026 W3).
//
// ── WHAT THIS MODULE IS ─────────────────────────────────────────────────────
// `bun smoke`'s `participants` phase makes the running participants equal the
// credential file (§6.1). credential-file.ts `planParticipants` decides WHAT
// to start, keep and stop; this module turns that decision into compose
// services and applies it to Docker:
//
//   renderParticipantServices  pure: roster entries → N+M service definitions
//                              and one env file per service;
//   listRunningParticipants    Docker read: the participant containers of this
//                              project, by label;
//   applyParticipantPlan       Docker write: stop what the plan stops, then
//                              bring the desired services up.
//
// ── EACH CONTAINER RECEIVES ONLY ITS OWN KEY (§3, §6.1) ─────────────────────
// A service's whole credential arrives through ONE env file, written 0600 in
// the instance's state directory, named per instance and per participant (§3:
// "a file the boot places in the instance's state directory, named per
// instance and per holder, never in `~/.env` and never in an image"). The
// compose model names that file under `env_file` and carries no secret of its
// own, so no service's definition, label or command line holds another
// participant's bearer, signing key or model key. A house seat's model key goes
// to the egress proxy's env file, not to the seat's (issue 1974). Nothing a participant is
// given names a database, a service token or a Docker socket: the renderer
// refuses an env key that looks like one, and the no-docker-socket,
// no-db-credential and no-model-key compose tests read the rendered services.
//
// ── restart: unless-stopped, AND NOTHING SPAWNS THEM AT RUNTIME (§1, §6.2) ──
// Every participant is a standing container Docker keeps up; `bun smoke`
// starts them from the host and exits, and `bun smoke:down` stops them with
// the rest of the project. No `depends_on`: a participant is a client of the
// API exactly like a third party's deployment, and it rides out an API restart
// by retrying (scripts/agent/participant/main.ts).
//
// ── NAMES ───────────────────────────────────────────────────────────────────
// A service is named from its kind and member (`participant-agent-athena`);
// compose prefixes the instance's project, so the container name carries the
// instance, the kind and the member. Labels carry the same three facts plus the
// spoof generation (§6.4), which is how `listRunningParticipants` finds them
// again without any file of its own.
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { ROUTES } from "@robotmoney/contract";
import type { ParticipantKind, ReconciliationPlan, RosterEntry, RunningParticipant } from "./swarm/credential-file.ts";
import { isDbCredentialKey, looksLikeConnectionString } from "./db-credential-keys.ts";
import { JUDGE_CLIENT_ENV } from "../agent/participant/judge-client.ts";
import { ARCHIVE_PATH_ENV, INFERENCE_KEY_ENV, INFERENCE_URL_ENV, INFERENCE_WIRE_ID_ENV, SKILLS_PATH_ENV, TAKE_COMMAND_ENV } from "../agent/participant/take-runner.ts";
import { HARNESS_SKILLS } from "../agent/participant/agent-harness.ts";
import { loadPersona, runsHarness, type HousePersona } from "../agent/participant/personas.ts";
import { EGRESS_HEALTH_PATH } from "../agent/participant/egress-proxy.ts";
import { HARNESS_SLOTS, judgeSlotsFor } from "../agent/participant/harness-slot.ts";
import { RUN_GID_ENV, RUN_UID_ENV, SEAT_RUN_GID, SEAT_RUN_UID } from "../agent/participant/run-as.ts";
import { AGENT_MODEL_ENV, familyOf, resolveAgentModel } from "./model-registry.ts";
import { familyWaiverLine } from "./family-rules.ts";
export { familyWaiver } from "./family-rules.ts";
import { PINNED_JUDGE_MODEL } from "../../backend/src/swarm/judge-model-policy.ts";

/** Label every participant container carries, so a boot can find them again. */
export const PARTICIPANT_LABEL = "robotmoney.participant";
export const PARTICIPANT_KIND_LABEL = "robotmoney.participant.kind";
export const PARTICIPANT_NAME_LABEL = "robotmoney.participant.name";
/** The spoof generation (§6.4) a container was started from; empty for the file's own key. */
export const PARTICIPANT_GENERATION_LABEL = "robotmoney.participant.generation";

/** The entrypoint every participant image runs (the backend image, which carries it). */
export const PARTICIPANT_COMMAND: readonly string[] = Object.freeze(["bun", "run", "scripts/agent/participant/main.ts"]);

/**
 * The one-shot an AGENT runs per take (take-runner.ts `RM_TAKE_COMMAND`): the
 * authoring program shipped in the same image. An agent refuses to boot
 * without one (main.ts), so every rendered agent carries it.
 */
export const PARTICIPANT_TAKE_COMMAND: readonly string[] = Object.freeze(["bun", "run", "scripts/agent/participant/author-take.ts"]);

/** Everything the renderer needs besides the roster. No secret travels here. */
export interface ParticipantRenderOptions {
  /** The deployment instance (§1.1), carried as a label. */
  readonly instance: string;
  /** Where each participant's env file is written: the instance's `participants/` directory. */
  readonly envDir: string;
  /** Compose-internal API base, e.g. `http://api:8787`. */
  readonly apiUrl: string;
  /**
   * The model participants call, as the vendor's REST endpoint spells it (no
   * `opencode/` prefix), and that endpoint. Resolved once by the boot from the
   * single selection signal (model-registry.ts `resolveAgentModel`).
   */
  readonly inference: { readonly wireId: string; readonly baseUrl: string };
  /**
   * The image every participant runs: the one the running `api` container
   * runs, by id (the backend image carries the participant entrypoint and the
   * take one-shot, backend/Dockerfile). Pinned by id rather than rebuilt,
   * because a rebuild mints a new image id every time and would recreate a
   * healthy participant on every boot; a new `api` image recreates them, which
   * is the deploy it should be.
   */
  readonly image: string;
  /**
   * Host directory holding one directory per skill (the checkout's
   * frontend/public/skills). A harness seat gets its skills bind-mounted
   * read-only from here (issue 1913). Omitted: no skill is mounted, and a
   * harness seat stops at boot naming its skills.
   */
  readonly skillsRoot?: string;
  /** Where persona files are read from. Default: scripts/agent/personas (personas.ts PERSONA_DIR). */
  readonly personaDir?: string;
  /** A waiver of the family rules (family-rules.ts): given, a broken rule is written here and refuses no entry. */
  readonly familyWaiver?: string[] | undefined;
}

/** The egress proxy service every house seat reaches the network through (house swarm seats spec §5.3). */
export const EGRESS_PROXY_SERVICE = "egress-proxy";
/** Its port on the internal network. */
export const EGRESS_PROXY_PORT = 3128;
/** The internal network house seats sit on: its only way out is the egress proxy. */
export const HOUSE_EGRESS_NETWORK = "house-egress";
/** Where a harness seat's skills are mounted inside its container. */
export const SKILLS_MOUNT = "/skills";
/**
 * Where a house analyst keeps its local copy of the public archive (issue 1914,
 * spec section 5.1): a named volume of its own, outside every take workspace.
 * The participant (root) refreshes it before each take; a run starts as the
 * image's unprivileged user, which can read the copy and not write it.
 */
export const ARCHIVE_MOUNT = "/var/lib/rm/archive";

/**
 * A house seat is an entry that names a persona (issue 1913). It sits on the
 * internal network behind the egress proxy; an entry with no persona (a smoke
 * fixture, an outside member on a test host) runs exactly as before.
 */
export function isHouseSeat(entry: RosterEntry): boolean {
  return entry.credential.persona !== undefined;
}

/**
 * The seat's egress token: derived from its own bearer, so the same entry
 * renders the same env file on every boot (a random token would recreate every
 * participant each time). The proxy holds the token, never the bearer.
 */
export function egressTokenFor(entry: RosterEntry): string {
  return createHash("sha256").update(`rm-egress:${entry.credential.bearer}`, "utf8").digest("hex").slice(0, 40);
}

/** The persona an entry names, or null when it names none or the file does not load (the container refuses at boot). */
function personaOf(entry: RosterEntry, personaDir?: string): HousePersona | null {
  if (entry.credential.persona === undefined) return null;
  try {
    return personaDir === undefined ? loadPersona(entry.credential.persona) : loadPersona(entry.credential.persona, personaDir);
  } catch {
    return null;
  }
}

/**
 * A house seat container's memory limit (issue 1974): one harness run measured about 470 MB, and a runaway seat must die
 * alone. `memswap_limit` is the same value: without it Docker lets a container use as much again in swap.
 */
export const HOUSE_SEAT_MEM_LIMIT = "1536m";
/** When the host itself runs out of memory, a house seat goes before the api, the database or the egress proxy (issue 1974). */
export const HOUSE_SEAT_OOM_SCORE_ADJ = 500;

/** One rendered compose service (the fields the overlay carries). */
export interface ParticipantService {
  image: string;
  command: string[];
  env_file: string[];
  labels: Record<string, string>;
  restart: "unless-stopped";
  logging: { driver: "json-file"; options: { "max-size": string; "max-file": string } };
  /** A house seat: the internal network only. The egress proxy: both. */
  networks?: string[];
  /** A house seat: HOUSE_SEAT_MEM_LIMIT, for memory and for memory plus swap. */
  mem_limit?: string;
  oom_score_adj?: number;
  memswap_limit?: string;
  /** A harness seat's skill directories, bind-mounted read-only. */
  volumes?: Array<{ type: "bind"; source: string; target: string; read_only: true } | { type: "volume"; source: string; target: string }>;
}

/** An entry the renderer did not render, and why (the family spread of D104 item 8). */
export interface RefusedParticipant {
  kind: ParticipantKind;
  name: string;
  reason: string;
}

/** The renderer's output: the compose overlay and the env file each service reads. */
export interface RenderedParticipants {
  /** `{ services: { <name>: … } }`, ready to be written as the participants overlay. */
  readonly compose: { services: Record<string, ParticipantService>; networks?: Record<string, { internal: true }>; volumes?: Record<string, Record<string, never>> };
  /** Entries that break a roster rule: not rendered, each named with its reason. */
  readonly refused: readonly RefusedParticipant[];
  /** The one line naming the family rules a stage or twin waived; null when none was. */
  readonly waived: string | null;
  /** Services that are not participants but must be up for them (the egress proxy). */
  readonly supportServices: readonly string[];
  /** Env-file path → its exact contents. Each holds ONE participant's secrets. */
  readonly envFiles: Readonly<Record<string, string>>;
  /** Service name → the roster entry it runs, in the roster's order. */
  readonly services: ReadonlyArray<{ service: string; name: string; kind: ParticipantKind; generation?: string }>;
}

/** A compose service name for one participant: kind, then the member's handle. */
export function participantServiceName(kind: ParticipantKind, name: string): string {
  const handle = name.trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[-_.]+|[-_.]+$/g, "");
  if (handle === "") throw new Error(`participant name "${name}" has no character a compose service name can carry`);
  return `participant-${kind}-${handle}`;
}

/**
 * The provider's endpoint as a house seat spells it: plain http on the TLS port, so the request reaches the egress proxy
 * whole. The proxy adds the key and originates TLS (egress-proxy.ts).
 */
export function viaProxyUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  if (u.protocol !== "https:" || (u.port !== "" && u.port !== "443")) throw new Error("the inference endpoint is not https on port 443");
  return `http://${u.hostname}:443${u.pathname.replace(/\/+$/, "")}`;
}

/**
 * The non-secret and secret settings ONE participant container receives, by
 * env name. Every name here is one scripts/agent/participant/main.ts (or the
 * judge client it dispatches to) reads; nothing else reaches the container.
 */
export function participantEnv(entry: RosterEntry, options: ParticipantRenderOptions): Record<string, string> {
  const identity = JSON.stringify({ publicKeyB64: entry.credential.publicKeyB64, privateJwk: entry.credential.privateJwk });
  const env: Record<string, string> = {
    RM_API_URL: options.apiUrl,
    RM_PARTICIPANT_KIND: entry.kind,
    RM_MEMBER_NAME: entry.name,
    RM_MEMBER_ID: entry.credential.memberId,
    RM_MEMBER_TOKEN: entry.credential.bearer,
    RM_MEMBER_IDENTITY: identity,
    // D52: this participant's OWN model key, from its own entry. A house seat gets none: the egress proxy holds it (issue 1974).
    ...(isHouseSeat(entry) ? {} : { [INFERENCE_KEY_ENV]: entry.credential.modelKey }),
  };
  const inferenceUrl = isHouseSeat(entry) ? viaProxyUrl(options.inference.baseUrl) : options.inference.baseUrl;
  if (entry.kind === "agent") {
    env[TAKE_COMMAND_ENV] = JSON.stringify(PARTICIPANT_TAKE_COMMAND);
    env[INFERENCE_URL_ENV] = inferenceUrl;
    env[INFERENCE_WIRE_ID_ENV] = options.inference.wireId;
  }
  // The seat settings of issue 1913. The entry's model is delivered under the
  // one selection signal's own name and resolved, and refused if it must be, by
  // the container at boot (main.ts readSeatSettings), so one bad entry stops
  // one container.
  const credential = entry.credential;
  if (credential.model !== undefined) env[AGENT_MODEL_ENV] = credential.model;
  if (credential.persona !== undefined) env.RM_PERSONA = credential.persona;
  if (credential.dailyTokenCap !== undefined) env.RM_DAILY_TOKEN_CAP = String(credential.dailyTokenCap);
  if (credential.takeTimeoutMs !== undefined) {
    env.RM_TAKE_TIMEOUT_MS = String(credential.takeTimeoutMs);
    if (entry.kind === "judge") env[JUDGE_CLIENT_ENV.timeoutMs] = String(credential.takeTimeoutMs);
  }
  if (runsHarness(personaOf(entry, options.personaDir))) env[SKILLS_PATH_ENV] = SKILLS_MOUNT;
  // Issue 1914: a house analyst keeps one local copy of the public archive.
  if (entry.kind === "agent" && runsHarness(personaOf(entry, options.personaDir))) env[ARCHIVE_PATH_ENV] = ARCHIVE_MOUNT;
  if (isHouseSeat(entry)) {
    // Every call this container makes goes through the egress proxy under its
    // own rule; its one-shots go through it under each run's id.
    const proxyBase = `http://${EGRESS_PROXY_SERVICE}:${EGRESS_PROXY_PORT}`;
    const token = egressTokenFor(entry);
    const proxy = `http://participant:${token}@${EGRESS_PROXY_SERVICE}:${EGRESS_PROXY_PORT}`;
    env.RM_EGRESS_URL = proxyBase;
    env.RM_EGRESS_TOKEN = token;
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
    env.NO_PROXY = EGRESS_PROXY_SERVICE;
    // Every run starts as the image's own unprivileged user, never as the
    // participant: a run as the same uid could read this env from /proc.
    env[RUN_UID_ENV] = String(SEAT_RUN_UID);
    env[RUN_GID_ENV] = String(SEAT_RUN_GID);
  }
  if (entry.kind === "judge") {
    // The judge client's own name, read from it rather than spelled twice. The
    // MODEL is not delivered here: the judge runs `swarm_judge_config.model`,
    // served with each judging request (issue 1118), unless its entry names
    // its own (`AGENT_MODEL` above, issue 1913).
    env[JUDGE_CLIENT_ENV.endpoint] = inferenceUrl;
  }
  if (entry.generation !== undefined) env.RM_SPOOF_GENERATION_ID = entry.generation;
  return env;
}

/**
 * A key a participant must never be handed. A participant holds no database
 * credential and no Docker socket (§3), and no service token: those belong to
 * `api`, the pipeline worker, `system-scheduler`, `analytics-producer` and the
 * operator.
 */
function forbiddenParticipantKey(key: string, value: string): string | null {
  if (isDbCredentialKey(key) || /DATABASE_URL|POSTGRES|^PG/i.test(key) || looksLikeConnectionString(value)) {
    return "a database credential";
  }
  if (/^(DOCKER_|CONTAINER_HOST$)/i.test(key) || /(docker|podman|containerd)\.sock/i.test(value)) return "a Docker socket";
  if (/_TOKEN_FILE$|^ANALYTICS_TOKEN|^SCHEDULER_TOKEN|^RM_OPERATOR_TOKEN/i.test(key)) return "a service token";
  return null;
}

/**
 * One env file's text. Every value is single-quoted, which compose reads
 * literally — no `$` interpolation and no `#` comment — so a key or a JSON JWK
 * reaches the container exactly as the credential file holds it. A value that
 * a single-quoted line cannot carry (a quote or a line break) refuses, naming
 * the key and never the value.
 */
export function envFileText(env: Readonly<Record<string, string>>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`participant env key ${key} is not a plain upper-case name`);
    if (/['\r\n]/.test(value)) {
      throw new Error(`participant env ${key} carries a quote or a line break, which an env file cannot hold literally`);
    }
    lines.push(`${key}='${value}'`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Render the participant services for a roster: exactly one service per
 * entry, N agents and M judges giving N+M services.
 *
 * Pure: it computes the overlay and the env files' text and writes nothing
 * (`writeParticipantFiles` writes them). The same roster renders the same
 * output, and an entry's service holds that entry's credential and no other.
 *
 * Refusals: two entries that would share a service name; an env key that would
 * hand a participant a database credential, a Docker socket or a service
 * token; a value an env file cannot carry literally.
 */
export function renderParticipantServices(
  entries: readonly RosterEntry[],
  options: ParticipantRenderOptions,
): RenderedParticipants {
  const services: Record<string, ParticipantService> = {};
  const envFiles: Record<string, string> = {};
  const index: Array<{ service: string; name: string; kind: ParticipantKind; generation?: string }> = [];
  const spread = familySpreadRefusals(entries, options);
  options.familyWaiver?.push(...new Set(spread.map((r) => r.reason)));
  const refused = options.familyWaiver === undefined ? spread : [];
  const refusedKeys = new Set(refused.map((r) => `${r.kind}:${r.name}`));
  const houseSeats: RosterEntry[] = [];
  const archiveVolumes: Record<string, Record<string, never>> = {};
  for (const entry of entries) {
    if (refusedKeys.has(`${entry.kind}:${entry.name}`)) continue;
    const service = participantServiceName(entry.kind, entry.name);
    if (services[service]) throw new Error(`two roster entries render the same participant service ${service}`);
    const env = participantEnv(entry, options);
    for (const [key, value] of Object.entries(env)) {
      const forbidden = forbiddenParticipantKey(key, value);
      if (forbidden) throw new Error(`participant ${service} would receive ${forbidden} (${key}); a participant holds none (spec §3)`);
    }
    const envFile = join(options.envDir, `${options.instance}.${service}.env`);
    envFiles[envFile] = envFileText(env);
    const persona = personaOf(entry, options.personaDir);
    const volumes: NonNullable<ParticipantService["volumes"]> = runsHarness(persona) && options.skillsRoot !== undefined
      ? HARNESS_SKILLS[persona!.role]
        .filter((skill) => existsSync(join(options.skillsRoot!, skill)))
        .map((skill) => ({ type: "bind" as const, source: join(options.skillsRoot!, skill), target: `${SKILLS_MOUNT}/${skill}`, read_only: true as const }))
      : [];
    if (entry.kind === "agent" && runsHarness(persona)) {
      const archiveVolume = `${options.instance}-archive-${service}`;
      volumes.push({ type: "volume", source: archiveVolume, target: ARCHIVE_MOUNT });
      archiveVolumes[archiveVolume] = {};
    }
    services[service] = {
      image: options.image,
      command: [...PARTICIPANT_COMMAND],
      env_file: [envFile],
      labels: {
        "robotmoney.instance": options.instance,
        [PARTICIPANT_LABEL]: "1",
        [PARTICIPANT_KIND_LABEL]: entry.kind,
        [PARTICIPANT_NAME_LABEL]: entry.name,
        [PARTICIPANT_GENERATION_LABEL]: entry.generation ?? "",
      },
      restart: "unless-stopped",
      logging: { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } },
      ...(isHouseSeat(entry) ? { networks: [HOUSE_EGRESS_NETWORK], mem_limit: HOUSE_SEAT_MEM_LIMIT, memswap_limit: HOUSE_SEAT_MEM_LIMIT, oom_score_adj: HOUSE_SEAT_OOM_SCORE_ADJ } : {}),
      ...(volumes.length > 0 ? { volumes } : {}),
    };
    if (isHouseSeat(entry)) houseSeats.push(entry);
    index.push({ service, name: entry.name, kind: entry.kind, ...(entry.generation === undefined ? {} : { generation: entry.generation }) });
  }
  const supportServices: string[] = [];
  let networks: Record<string, { internal: true }> | undefined;
  if (houseSeats.length > 0) {
    // The one way out for house seats (spec §5.3): a proxy on both networks.
    const seats: Record<string, { memberId: string; role: "analyst" | "judge"; modelKey: string }> = {};
    for (const e of houseSeats) seats[egressTokenFor(e)] = { memberId: e.credential.memberId, role: e.kind === "agent" ? "analyst" : "judge", modelKey: e.credential.modelKey };
    const envFile = join(options.envDir, `${options.instance}.${EGRESS_PROXY_SERVICE}.env`);
    envFiles[envFile] = envFileText({
      RM_EGRESS_PORT: String(EGRESS_PROXY_PORT),
      RM_EGRESS_API_ORIGIN: new URL(options.apiUrl).origin,
      RM_EGRESS_INFERENCE_HOSTS: new URL(options.inference.baseUrl).hostname,
      RM_EGRESS_INFERENCE_BASE_PATH: new URL(options.inference.baseUrl).pathname.replace(/\/+$/, "") || "/",
      // Each house seat's own model key is here and in no seat's container.
      RM_EGRESS_SEATS: JSON.stringify(seats),
      RM_EGRESS_HARNESS_SLOTS: String(HARNESS_SLOTS),
      RM_EGRESS_HARNESS_JUDGE_SLOTS: String(judgeSlotsFor(HARNESS_SLOTS, houseSeats.filter((e) => e.kind === "judge" && runsHarness(personaOf(e, options.personaDir))).length)),
    });
    services[EGRESS_PROXY_SERVICE] = {
      image: options.image,
      command: ["bun", "run", "scripts/agent/participant/egress-proxy.ts"],
      env_file: [envFile],
      labels: { "robotmoney.instance": options.instance, "robotmoney.egress-proxy": "1" },
      restart: "unless-stopped",
      logging: { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } },
      networks: ["default", HOUSE_EGRESS_NETWORK],
    };
    supportServices.push(EGRESS_PROXY_SERVICE);
    networks = { [HOUSE_EGRESS_NETWORK]: { internal: true } };
  }
  return { compose: { services, ...(networks === undefined ? {} : { networks }), ...(Object.keys(archiveVolumes).length === 0 ? {} : { volumes: archiveVolumes }) }, envFiles, services: index, refused, waived: familyWaiverLine(options.familyWaiver), supportServices };
}

/** The most house analysts that may run on one model family (D104 item 8). */
export const MAX_ANALYSTS_PER_FAMILY = 4;

/**
 * The family spread of D104 item 8, over house seats (entries with a persona):
 * at most four analysts on one family, and the house judges (J1, J2 and Themis)
 * on pairwise different families. Every entry in a family that breaks a rule
 * is refused, named with the reason; every other entry renders. An entry whose
 * model does not resolve, or a harness entry with no model, is left to its
 * container, which refuses at boot.
 * Families are the registry's; no family is refused by name.
 */
export function familySpreadRefusals(entries: readonly RosterEntry[], options: Pick<ParticipantRenderOptions, "inference" | "personaDir">): RefusedParticipant[] {
  const familyOfEntry = (entry: RosterEntry): string | null => {
    if (entry.credential.model !== undefined) {
      try {
        return familyOf(resolveAgentModel({ [AGENT_MODEL_ENV]: entry.credential.model }));
      } catch {
        return null;
      }
    }
    if (runsHarness(personaOf(entry, options.personaDir))) return null;
    // No entry model on a one-shot seat: an analyst runs the shared default, a judge the pinned judge model.
    return familyOf(entry.kind === "agent" ? options.inference.wireId : PINNED_JUDGE_MODEL);
  };
  const byFamily = (kind: ParticipantKind): Map<string, RosterEntry[]> => {
    const groups = new Map<string, RosterEntry[]>();
    for (const e of entries) {
      if (e.kind !== kind || !isHouseSeat(e)) continue;
      const family = familyOfEntry(e);
      if (family === null) continue;
      groups.set(family, [...(groups.get(family) ?? []), e]);
    }
    return groups;
  };
  const refused: RefusedParticipant[] = [];
  for (const [family, group] of byFamily("agent")) {
    if (group.length <= MAX_ANALYSTS_PER_FAMILY) continue;
    for (const e of group) {
      refused.push({ kind: e.kind, name: e.name, reason: `${group.length} house analysts run on the ${family} family; at most ${MAX_ANALYSTS_PER_FAMILY} may (D104 item 8)` });
    }
  }
  for (const [family, group] of byFamily("judge")) {
    if (group.length <= 1) continue;
    for (const e of group) {
      refused.push({ kind: e.kind, name: e.name, reason: `${group.length} house judges (${group.map((g) => g.name).join(", ")}) run on the ${family} family; each house judge runs on a different family (D104 item 8)` });
    }
  }
  return refused;
}

/** The refusal line a boot prints for entries the family spread did not render. */
export function refusedParticipantsMessage(refused: readonly RefusedParticipant[]): string {
  return `participants not rendered: ${refused.map((r) => `${r.kind} "${r.name}" (${r.reason})`).join("; ")}`;
}

/**
 * Take the entries the family spread refused out of a reconciliation plan:
 * none is started or kept, and a running container of one is stopped. Logs
 * the one refusal line naming each, and the one line naming the rules waived.
 */
export function dropRefusedParticipants(
  plan: ReconciliationPlan,
  running: readonly RunningParticipant[],
  refused: readonly RefusedParticipant[],
  log: (line: string) => void,
  waived: string | null = null,
): void {
  if (waived !== null) log(`participants: ${waived}`);
  if (refused.length === 0) return;
  log(`participants: ERROR ${refusedParticipantsMessage(refused)}`);
  const keys = new Set(refused.map((r) => `${r.kind}:${r.name}`));
  const isRefused = (e: { kind: ParticipantKind; name: string }) => keys.has(`${e.kind}:${e.name}`);
  plan.stop.push(...running.filter((r) => isRefused(r) && !plan.stop.some((p) => p.containerName === r.containerName)));
  plan.start = plan.start.filter((e) => !isRefused(e));
  plan.keep = plan.keep.filter((e) => !isRefused(e));
}

/** The egress proxy's health path, for a boot that waits on it. */
export const EGRESS_PROXY_HEALTH = EGRESS_HEALTH_PATH;

/**
 * Write the rendered env files (0600, in a 0700 directory, each staged and
 * renamed so a reader never sees half a file) and the overlay. The overlay is
 * JSON, which compose reads as YAML.
 */
export function writeParticipantFiles(rendered: RenderedParticipants, envDir: string, overlayPath: string): void {
  mkdirSync(envDir, { recursive: true, mode: 0o700 });
  chmodSync(envDir, 0o700);
  for (const [path, text] of Object.entries(rendered.envFiles)) {
    const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(temp, path);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  }
  writeFileSync(overlayPath, `${JSON.stringify(rendered.compose, null, 2)}\n`, { mode: 0o600 });
}

/** The timeouts a participant runs with when its entry names none (main.ts `takeTimeoutMs`, judge-client.ts `timeoutMs`). */
const DEFAULT_TAKE_TIMEOUT_MS = 600_000;
const DEFAULT_JUDGE_TIMEOUT_MS = 300_000;

/** The largest take timeout, in ms, over the house seats of each kind; null when the overlay seats none of that kind. */
export interface HouseSeatTimeouts {
  readonly analystMs: number | null;
  readonly judgeMs: number | null;
  /** How many seats of each kind there are: they share the harness slots. */
  readonly analysts: number;
  readonly judges: number;
}

/**
 * The house seats' take timeouts from an instance's rendered participants
 * overlay (`writeParticipantFiles`), for `twin:accelerate`. A house seat is a
 * participant on the house egress network. Only the `RM_TAKE_TIMEOUT_MS` line of
 * its env file is read out: the file also holds the seat's keys. A seat with no
 * such line runs its participant's default. No overlay means no house seat.
 */
export function houseSeatTimeouts(overlayPath: string): HouseSeatTimeouts {
  if (!existsSync(overlayPath)) return { analystMs: null, judgeMs: null, analysts: 0, judges: 0 };
  const { services } = JSON.parse(readFileSync(overlayPath, "utf8")) as RenderedParticipants["compose"];
  const out: { -readonly [K in keyof HouseSeatTimeouts]: HouseSeatTimeouts[K] } = { analystMs: null, judgeMs: null, analysts: 0, judges: 0 };
  for (const service of Object.values(services)) {
    if (service.labels[PARTICIPANT_LABEL] !== "1" || !service.networks?.includes(HOUSE_EGRESS_NETWORK)) continue;
    const judge = service.labels[PARTICIPANT_KIND_LABEL] === "judge";
    const line = service.env_file.map((f) => /^RM_TAKE_TIMEOUT_MS='(\d+)'$/m.exec(readFileSync(f, "utf8"))?.[1]).find((v) => v !== undefined);
    const ms = line !== undefined ? Number(line) : judge ? DEFAULT_JUDGE_TIMEOUT_MS : DEFAULT_TAKE_TIMEOUT_MS;
    out[judge ? "judges" : "analysts"] += 1;
    if (judge) out.judgeMs = Math.max(out.judgeMs ?? 0, ms);
    else out.analystMs = Math.max(out.analystMs ?? 0, ms);
  }
  return out;
}

/** How this module reaches Docker: an argv in, the exit code and output back. */
export type DockerRun = (args: string[]) => { exitCode: number; stdout: string; stderr: string };

/**
 * The participant containers of `project` that exist now — running, restarting
 * or stopped — read from Docker by label. A container Docker reports is a
 * participant this host started; one stopped by hand is still one, so it is
 * listed and reconciliation decides about it.
 *
 * Refusals: Docker cannot be asked. An unknown running set is not an empty one
 * (the same rule as the credential file: absence of an answer is never an
 * instruction), so this throws rather than returning `[]`.
 */
export function listRunningParticipants(project: string, run: DockerRun): RunningParticipant[] {
  const r = run([
    "ps", "-a",
    "--filter", `label=com.docker.compose.project=${project}`,
    "--filter", `label=${PARTICIPANT_LABEL}=1`,
    "--format", `{{.Names}}\t{{.Label "${PARTICIPANT_KIND_LABEL}"}}\t{{.Label "${PARTICIPANT_NAME_LABEL}"}}\t{{.Label "${PARTICIPANT_GENERATION_LABEL}"}}`,
  ]);
  if (r.exitCode !== 0) {
    throw new Error(`could not ask Docker which participants of ${project} are running: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
  }
  const out: RunningParticipant[] = [];
  for (const line of r.stdout.split("\n")) {
    if (line.trim() === "") continue;
    const [containerName = "", kind = "", name = "", generation = ""] = line.split("\t");
    if (kind !== "agent" && kind !== "judge") {
      throw new Error(`participant container ${containerName} carries no participant kind label; refusing to guess what it is`);
    }
    out.push({ name, kind, containerName, ...(generation === "" ? {} : { generation }) });
  }
  return out.sort((a, b) => `${a.kind}:${a.name}`.localeCompare(`${b.kind}:${b.name}`));
}

/**
 * Every participant container of `project`, by container name, mapped to its
 * Docker container id. Compared before and after `applyParticipantPlan`, it
 * tells a KEPT service compose left alone (same id) from one compose recreated
 * because its image or env file changed (new id), so the receipt never reports
 * a recreated participant as untouched.
 *
 * Refusals: Docker cannot be asked (the same rule as listRunningParticipants).
 */
export function participantContainerIds(project: string, run: DockerRun): Map<string, string> {
  const r = run([
    "ps", "-a",
    "--filter", `label=com.docker.compose.project=${project}`,
    "--filter", `label=${PARTICIPANT_LABEL}=1`,
    "--format", "{{.Names}}\t{{.ID}}",
  ]);
  if (r.exitCode !== 0) {
    throw new Error(`could not ask Docker for the participant container ids of ${project}: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
  }
  const ids = new Map<string, string>();
  for (const line of r.stdout.split("\n")) {
    const [name = "", id = ""] = line.trim().split("\t");
    if (name !== "" && id !== "") ids.set(name, id);
  }
  return ids;
}

/** How long `fetchMemberRoles` keeps retrying a transport failure before it refuses. */
export const MEMBER_ROLES_DEADLINE_MS = 60_000;

/**
 * The database's role for every member, as the running API reports it on the
 * admin members route (`swarm_members.role`), for credential-file.ts's role
 * check (spec §6.1, D52). Read with the operator's service token (§3), over
 * HTTP: this process holds no database credential of its own at this phase.
 *
 * THE API MAY NOT BE LISTENING YET. The participants phase follows the replace
 * phase by well under a second, and Docker publishes the api's host port the
 * moment the container starts: docker-proxy accepts the connection and closes
 * it when nothing inside listens. On stage-2 (2026-10-05, c74aa2a7) that read
 * went out 244 ms before the api logged `listening`, Bun reported "The socket
 * connection was closed unexpectedly", and the boot's failure path then
 * stopped the writers it had just started. A boot with no roster never made
 * this call, which is why the 2026-10-02 rehearsal did not see it. So a
 * TRANSPORT failure (the fetch throws: closed, refused, reset) is retried until
 * `deadlineMs`; an HTTP answer is never retried, because the api that answered
 * is the api, and its answer stands.
 *
 * Refusals: the route does not answer 200 with a `members` list, or no answer
 * arrives before the deadline (the last transport error is named). The roles
 * decide whether the boot may start anyone, so an unknown answer is never
 * read as "no members".
 */
export async function fetchMemberRoles(
  apiUrl: string,
  operatorToken: string,
  fetchImpl: typeof fetch = fetch,
  clock: { deadlineMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<ReadonlyMap<string, { role: string }>> {
  const deadlineMs = clock.deadlineMs ?? MEMBER_ROLES_DEADLINE_MS;
  const now = clock.now ?? (() => Date.now());
  const sleep = clock.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const url = `${apiUrl.replace(/\/+$/, "")}${ROUTES.swarm.admin.members}`;
  const started = now();
  let res: Response | undefined;
  let attempts = 0;
  while (res === undefined) {
    attempts += 1;
    try {
      res = await fetchImpl(url, { headers: { "X-Automation-Token": operatorToken } });
    } catch (err) {
      const elapsed = now() - started;
      if (elapsed >= deadlineMs) {
        throw new Error(
          `${ROUTES.swarm.admin.members} gave no answer in ${attempts} attempt(s) over ${elapsed} ms ` +
            `(last: ${err instanceof Error ? err.message : String(err)}); the roster's roles cannot be checked, so no participant is started`,
        );
      }
      await sleep(Math.min(500, deadlineMs - elapsed));
    }
  }
  if (!res.ok) throw new Error(`${ROUTES.swarm.admin.members} answered HTTP ${res.status}; the roster's roles cannot be checked, so no participant is started`);
  const body = (await res.json()) as { members?: { id?: unknown; role?: unknown }[] };
  if (!Array.isArray(body.members)) throw new Error(`${ROUTES.swarm.admin.members} answered without a members list`);
  const roles = new Map<string, { role: string }>();
  for (const m of body.members) {
    if (typeof m?.id === "string" && typeof m.role === "string") roles.set(m.id, { role: m.role });
  }
  return roles;
}

/**
 * The image the participants run. "Participants run the image `api` runs"
 * (spec §6.2): the running api container's image id, as long as Docker still
 * holds it. A rerun that resumes after replace (§1.4) rebuilds the images in
 * its prepare phase, moves `<project>-api:latest` to the new id and prunes the
 * old one, while the kept api container still reports the old id — on stage-2
 * (2026-10-05, 62ec5920) compose then tried to PULL that id and the resume
 * failed at participants (issue #1160). So an id Docker no longer has falls
 * back to the project's api tag, which is the same sources the resume just
 * built, and the caller logs and receipts the fallback.
 */
export function resolveParticipantImage(
  runningApiImage: string,
  projectApiTag: string,
  imagePresent: (ref: string) => boolean,
): { image: string; fallback: string | null } {
  if (runningApiImage !== "" && imagePresent(runningApiImage)) return { image: runningApiImage, fallback: null };
  if (!imagePresent(projectApiTag)) {
    throw new Error(
      `participants: neither the running api's image ${runningApiImage || "(none)"} nor ${projectApiTag} exists; ` +
        "there is no image to start them from",
    );
  }
  return {
    image: projectApiTag,
    fallback: `the running api's image ${runningApiImage || "(none)"} is no longer in Docker (a resume rebuilt it); participants start from ${projectApiTag}`,
  };
}

/**
 * The twin's seating invariant, as a value: active non-judge members of the
 * restored roster that this boot's agents roster does not name. A twin exists
 * to rehearse the swarm it restored; a seat count below the roster count is a
 * SILENT defect — a session with two of seven members looks, on the page, like
 * five members had nothing to say (issue #1152, the v0.5.x twin's 3-of-7).
 * Matched by handle, case-insensitively, the way the credential file names
 * members. A judge is never seated, so never unseated.
 */
export function unseatedTwinMembers(
  members: readonly { id: string; handle?: string | null; status: string; role?: string | null }[],
  desiredAgentNames: readonly string[],
): string[] {
  const desired = new Set(desiredAgentNames.map((n) => n.trim().toLowerCase()));
  const out: string[] = [];
  for (const m of members) {
    if (m.status !== "active" || m.role === "judge") continue;
    const handle = (m.handle ?? m.id).trim().toLowerCase();
    if (!desired.has(handle)) out.push(m.handle ?? m.id);
  }
  return out.sort();
}

/**
 * The twin's seating refusal: on an owned twin (smoke-mode.ts
 * resolveSeatAllRestored) an active non-judge member the agents roster does
 * not name refuses the boot, naming them — the silent 2-of-7 twin of issue
 * #1152 becomes a loud one. Read from the public members list, like the
 * verify leg that caught it.
 *
 * An explicit empty roster (no agent and no judge) is an instruction to run no
 * participant (§6.1), so it is accepted: the first boot of a house seat proof
 * applies the migrations before a credential file can exist (issue 1960).
 */
export async function assertTwinSeatsEveryActiveMember(
  apiUrl: string,
  desired: readonly { kind: ParticipantKind; name: string }[],
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (desired.length === 0) return;
  const res = await fetchImpl(`${apiUrl.replace(/\/+$/, "")}${ROUTES.swarm.members}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`participants: ${ROUTES.swarm.members} answered HTTP ${res.status}; the twin cannot prove it seats every active member`);
  const body = (await res.json()) as { members?: { id: string; handle?: string | null; status: string; role?: string | null }[] };
  const unseated = unseatedTwinMembers(body.members ?? [], desired.filter((d) => d.kind === "agent").map((d) => d.name));
  if (unseated.length > 0) {
    throw new Error(
      `participants: this twin leaves ${unseated.length} active member(s) unseated: ${unseated.join(", ")}. ` +
        "A twin seats every active restored member (spec §6.4 owned-twin exception): list them in the rehearsal credential file and boot with --spoof-keys.",
    );
  }
}

/** What `applyParticipantPlan` needs to run compose for the participants overlay. */
export interface ApplyParticipantsOptions {
  /** The instance's compose project. */
  readonly project: string;
  /** The stack's compose files, with the participants overlay LAST. */
  readonly composeFiles: readonly string[];
  readonly run: DockerRun;
}

/**
 * Apply a reconciliation plan: stop (and remove) every container the plan
 * stops, THEN bring the desired services up. Stop-then-start (§6.4): two
 * containers for one member, one on each key, would both poll for the same
 * session.
 *
 * `desired` is every service the roster renders — the plan's `start` and
 * `keep` — and `docker compose up -d --no-deps` over them starts the missing
 * ones and leaves an unchanged running one exactly as it is (same container,
 * same start time). `--no-deps` keeps the application services out of it.
 *
 * Refusals: any Docker failure throws, naming the step; what was stopped stays
 * stopped and the journal records the phase as failed, so a rerun reconciles
 * again from what is running.
 */
export function applyParticipantPlan(
  plan: { stop: readonly RunningParticipant[] },
  desired: readonly string[],
  options: ApplyParticipantsOptions,
): void {
  if (plan.stop.length > 0) {
    const names = plan.stop.map((p) => p.containerName);
    const stopped = options.run(["rm", "-f", ...names]);
    if (stopped.exitCode !== 0) throw new Error(`stopping participants ${names.join(", ")} failed: ${stopped.stderr.trim()}`);
  }
  if (desired.length === 0) return;
  // `--env-file /dev/null` as on every compose call: compose would otherwise
  // read the checkout's `.env` for interpolation (scripts/stack/config.ts).
  const up = options.run([
    "compose", "--env-file", "/dev/null", "-p", options.project, ...options.composeFiles.flatMap((f) => ["-f", f]),
    "up", "-d", "--no-deps", ...desired,
  ]);
  if (up.exitCode !== 0) throw new Error(`starting participants ${desired.join(", ")} failed: ${up.stderr.trim().slice(-2000)}`);
}

/** What the `participants` phase did, for the journal and the receipt (§1.3, §1.4). */
export interface ParticipantsReconciled {
  /** `kind:name` of every participant this run started, replacements included. */
  started: string[];
  /** `kind:name` of every participant this run removed and did not start again. */
  stopped: string[];
  /** `kind:name` of every KEPT participant compose recreated (a new container id). */
  recreated: string[];
  receipt: { kind: string; name: string; generation: string | null; action: "started" | "kept" | "recreated" }[];
}

/**
 * What an applied reconciliation plan did, from the plan, the participants
 * that ran before it and the container ids before and after `compose up`.
 * Pure: no Docker, no clock.
 *
 * - A kept participant whose container id changed was RECREATED by compose
 *   (its image or env file changed), and the receipt says so, never `kept`.
 * - A REPLACED participant (a spoof generation change) is in both the plan's
 *   `stop` and `start`; it runs afterwards, so it is started and NOT stopped:
 *   the resume projection adds the started and then deletes the stopped, and
 *   listing it in both would drop a running participant from the expected set.
 */
export function summarizeParticipantApply(
  planned: ReconciliationPlan,
  runningBefore: readonly RunningParticipant[],
  idsBefore: ReadonlyMap<string, string>,
  idsAfter: ReadonlyMap<string, string>,
): ParticipantsReconciled {
  const tag = (p: { kind: string; name: string }) => `${p.kind}:${p.name}`;
  const containerOf = new Map(runningBefore.map((p) => [tag(p), p.containerName]));
  const recreated = planned.keep.map(tag).filter((t) => {
    const name = containerOf.get(t);
    return name !== undefined && idsBefore.get(name) !== idsAfter.get(name);
  });
  const started = planned.start.map(tag);
  const receiptOf = (e: RosterEntry, action: "started" | "kept" | "recreated") => ({ kind: e.kind, name: e.name, generation: e.generation ?? null, action });
  return {
    started,
    stopped: planned.stop.map(tag).filter((t) => !started.includes(t)),
    recreated,
    receipt: [
      ...planned.start.map((e) => receiptOf(e, "started")),
      ...planned.keep.map((e) => receiptOf(e, recreated.includes(tag(e)) ? "recreated" : "kept")),
    ],
  };
}
