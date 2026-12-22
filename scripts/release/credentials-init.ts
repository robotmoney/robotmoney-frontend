#!/usr/bin/env bun
// scripts/release/credentials-init.ts — the one-time credential file write of the
// v0.6.0 cutover (its runbook step R6.2a), run ON A HOST. It is no step of the
// generic release list (issue 1272): the stage target builder runs it once when
// it builds the stage world (scripts/release/stage-target.ts up), and a release
// that needs it again declares a delta step gated on this file's absence.
// Originally
// before C07-env-rewrite moves OPENCODE_API_KEY out of ~/.env. D61 rule 3: the old runbook
// left "credential.json exists at RM_CREDENTIALS with the in-house roster" as an
// operator preparation; this is that preparation, scripted.
//
//   bun scripts/release/credentials-init.ts --receipt-dir <dir>
//
// THE FILE (scripts/lib/swarm/credential-file.ts, spec §6.1, D52). The 0.6 boot
// reads `RM_CREDENTIALS` from ~/.env and loads that file. It is the roster:
// `agents` and `judges`, each entry carrying memberId, publicKeyB64,
// privateJwk, bearer and modelKey, all five required and non-empty. The boot
// hands each participant container its own entry: RM_MEMBER_TOKEN is the
// bearer, the inference key is modelKey (scripts/lib/participant-compose.ts).
// The model key lives in the entry, never in ~/.env (spec §3, preflight check 4).
//
// WHAT IT WRITES. `<HOME>/.config/robotmoney/credential.json` (dir 0700, file
// 0600) with the in-house roster: agents athena, noop-analyst and robot-money,
// judge themis. Each member id is read through rm_readonly from ~/.env; a
// handle that is missing, not `active`, or of the wrong role refuses. Each
// entry gets a FRESH Ed25519 identity (the committed fixture keys are retired,
// spec §9.1 step 6) and the model key from ~/.env's OPENCODE_API_KEY line. The
// bearer is a placeholder (`unbound-<random>`): `prod-init rebind-members`
// (R6.7c) rotates each member onto its new public key and writes the bearer the
// API returns, through credential-file.ts writeCredentialBearer, the file's one
// bearer writer. Until then boot 1's participants answer 401, which R3.8
// observed and boot 2 (R6.7d) cures.
// Then it appends `RM_CREDENTIALS=<path>` to ~/.env when the line is absent.
//
// HOUSE SEATS (issue 1918, D104, docs/runbooks/house-seats.md). With `--seat-file <path>` it also seats the house
// seats the database's in-house source holds (`swarm_members.in_house`, minus the four above): one entry per seat that
// has none, each with a fresh identity, a placeholder bearer, the shared model key, and that seat's own model, persona,
// daily token cap and take timeout from the 0600 seat file `{ "<handle>": { model, persona, dailyTokenCap,
// takeTimeoutMs } }`. The script never copies the seat file. Existing entries stay as they are. It refuses a seat
// file that holds a key, names an unknown, keyless or not tool-calling-verified model, omits a seat the database
// holds, puts five analysts on one family, or puts two of J1, J2 and Themis on one family. The last two are waived on an
// explicit RM_ENV=stage and on a twin (scripts/lib/family-rules.ts), printed and recorded in the receipt.
//
// THE SHARED MODEL KEY (issue 1974, D103). Every in-house seat runs on one key. An existing file is its own source: a
// new entry takes the key the file's entries carry, and any OPENCODE_API_KEY in ~/.env or the process environment is
// ignored (the env rewrite moves that line out of ~/.env). When a seat must be added and the entries carry more than
// one key, it refuses and names the handles in each group. With no file yet, the key is ~/.env's OPENCODE_API_KEY line.
//
// PRODUCTION (issue 1960). A run is a production run when RM_ENV is `prod`, the database's deployment_identity is
// `production`, or the instance is `rm_prod`; signals that disagree refuse. It needs `--confirm-target
// <host:port/database>` equal to the target `~/.env` resolves to (scripts/lib/privileged-env.ts, D61). It only adds the
// house seat entries an existing file lacks: it never creates the file and never writes `~/.env`. A stage run needs no
// confirmation, and one that is given must match.
//
// A TWIN (issue 1960, spec §6.4). `--twin --instance <name> --seat-file <path>` reads the members from that instance's
// own smoke twin and writes `rehearsal-credential.json` (0600) in the instance's state directory. The file seats every
// active member on the OPENCODE_API_KEY of the process environment, the house seats with their settings from the seat
// file. `bun smoke --local dump --reuse --spoof-keys --credentials <file>` replaces its identities and bearers.
// It never writes `~/.env`, the file RM_CREDENTIALS names or the marker. A rerun writes the whole file again.
//
// IDEMPOTENT. An existing file (at RM_CREDENTIALS, or at the default path) with
// the same roster and the same member ids is verified and kept; nothing is
// rewritten, so a resume after C07-env-rewrite needs no model key. A different roster
// refuses. It prints key names and handles, never a value.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homeEnvFilePath, loadEnvFile } from "../lib/env-role.ts";
import { familyRulesOutcome, familyWaiver, familyWaiverLine } from "../lib/family-rules.ts";
import { DEFAULT_AGENT_MODEL, familyOf, houseSeatModelProblem, resolveAgentModel } from "../lib/model-registry.ts";
import { confirmTargetFlag, homeEnvTarget, requireConfirmTarget } from "../lib/privileged-env.ts";
import { PRODUCTION_INSTANCE, type InstancePaths } from "../lib/smoke-state.ts";
import { loadCredentialFile, parseCredentialFile, printableName, type CredentialEntry, type CredentialFile } from "../lib/swarm/credential-file.ts";
import { namedTwin, openReadOnly, openReadOnlyAt, type ReadOnlySession } from "./db-read.ts";

/** The in-house roster (runbook C07-env-rewrite, R6.7): who the credential file seats. */
export const IN_HOUSE_ROSTER = Object.freeze({
  agents: Object.freeze(["athena", "noop-analyst", "robot-money"]),
  judges: Object.freeze(["themis"]),
});

/**
 * The marker a seat-file run leaves beside credential.json once every house seat has an entry (handles only, no secret).
 * The release's credential step names it as its `gateAbsent`, so a rerun of the release skips the step. Delete it with an
 * entry to have the step write that entry again (docs/runbooks/house-seats.md, rotating one seat).
 */
export const HOUSE_SEATS_MARKER = "house-seats.seated";

/** The credential file a `--twin` run writes, in the instance's state directory. */
export const REHEARSAL_CREDENTIAL_FILE = "rehearsal-credential.json";

/** The model key's line in ~/.env before C07-env-rewrite moves it out. */
export const INFERENCE_KEY_LINE = "OPENCODE_API_KEY";

/** The prefix of a bearer rebind-members has not written yet. */
export const UNBOUND_BEARER_PREFIX = "unbound-";

export interface MemberRow {
  readonly id: string;
  readonly handle: string;
  readonly role: string;
  readonly status: string;
  /** `swarm_members.in_house` (migration 0150): the database's in-house source. Absent reads as false. */
  readonly inHouse?: boolean;
}

/** One house seat's settings in the seat file. It holds no key: every seat runs on the shared one. */
export interface SeatSettings {
  readonly model: string;
  readonly persona: string;
  readonly dailyTokenCap: number;
  readonly takeTimeoutMs: number;
}
export type SeatFile = Readonly<Record<string, SeatSettings>>;

/** The most analysts on one model family, and the number of judges that must differ (spec section 13). */
export const MAX_ANALYSTS_PER_FAMILY = 4;
const FOUR = new Set<string>([...IN_HOUSE_ROSTER.agents, ...IN_HOUSE_ROSTER.judges]);
const SEAT_FIELDS = ["model", "persona", "dailyTokenCap", "takeTimeoutMs"] as const;

/** PURE. The in-house seats the database holds beyond the four that predate the house roster, active only. */
export function houseSeatRows(rows: readonly MemberRow[]): MemberRow[] {
  return rows.filter((r) => r.inHouse === true && r.status === "active" && !FOUR.has(r.handle)).sort((a, b) => a.handle.localeCompare(b.handle));
}

/** A seat file's handle as a refusal names it: an unknown one can be a pasted key, so it is named by its position. */
const seatLabel = (handle: string, index: number): string => (printableName(handle) ? handle : `seat ${index + 1} (handle not shown)`);

/** A seat file's text as seats, or every reason it is not one. Names known fields and handles, never anything else it holds. */
export function parseSeatFile(text: string): { seats: SeatFile } | { problems: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { problems: ["the seat file is not JSON"] };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { problems: ["the seat file is not an object of handle to settings"] };
  const problems: string[] = [];
  const seats: Record<string, SeatSettings> = {};
  for (const [index, [handle, v]] of Object.entries(raw as Record<string, unknown>).entries()) {
    const label = seatLabel(handle, index);
    if (v === null || typeof v !== "object" || Array.isArray(v)) { problems.push(`${label}: the settings are not an object`); continue; }
    const e = v as Record<string, unknown>;
    for (const k of Object.keys(e)) if (!(SEAT_FIELDS as readonly string[]).includes(k)) problems.push(k === "modelKey" ? `${label}: modelKey is not a seat field` : `${label}: an unknown field (name not shown)`);
    for (const f of ["model", "persona"] as const) if (typeof e[f] !== "string" || (e[f] as string).trim() === "") problems.push(`${label}: ${f} is missing`);
    for (const f of ["dailyTokenCap", "takeTimeoutMs"] as const) if (typeof e[f] !== "number" || !Number.isSafeInteger(e[f]) || (e[f] as number) <= 0) problems.push(`${label}: ${f} is not a positive integer`);
    if (typeof e.persona === "string" && !/^[a-z0-9][a-z0-9_-]*$/.test(e.persona.trim())) problems.push(`${label}: persona is not a persona handle`);
    seats[handle] = e as unknown as SeatSettings;
  }
  return problems.length > 0 ? { problems } : { seats };
}

/** The model family a seat runs, or null when the selector does not resolve to a registry model. */
function seatFamily(selector: string): string | null {
  try {
    return familyOf(resolveAgentModel({ AGENT_MODEL: selector }));
  } catch {
    return null;
  }
}

/**
 * PURE. Every reason the seat file cannot seat the database's house seats, naming handles and fields and never a
 * value. `kept` holds the entries a file already carries for house seats (their models count for the family spread);
 * `themisModel` is the judge the four predecessors already run. With `waiver` (family-rules.ts) a broken family rule is
 * written there and is no problem.
 */
export function seatFileProblems(
  houseRows: readonly MemberRow[],
  seats: SeatFile,
  kept: Readonly<Record<string, Pick<CredentialEntry, "model">>> = {},
  themisModel: string = DEFAULT_AGENT_MODEL,
  waiver?: string[],
): string[] {
  const out: string[] = [];
  const familyBreaks = waiver ?? out;
  const held = new Map(houseRows.map((r) => [r.handle, r]));
  for (const [index, handle] of Object.keys(seats).entries()) if (!held.has(handle)) out.push(`${seatLabel(handle, index)}: the seat file names a seat the database does not hold as a house seat`);
  for (const handle of held.keys()) if (seats[handle] === undefined) out.push(`${handle}: the seat file omits a seat the database holds`);
  const family = new Map<string, string>();
  for (const [handle, s] of Object.entries(seats)) {
    if (!held.has(handle)) continue;
    const problem = houseSeatModelProblem(s.model);
    if (problem !== null) { out.push(`${handle}: model is not eligible (unknown, keyless or not tool-calling-verified)`); continue; }
    const f = seatFamily(s.model);
    if (f !== null) family.set(handle, f);
  }
  for (const [handle, e] of Object.entries(kept)) {
    if (e.model === undefined || family.has(handle)) continue;
    const f = seatFamily(e.model);
    if (f !== null) family.set(handle, f);
  }
  const perFamily = new Map<string, string[]>();
  for (const r of houseRows) {
    const f = family.get(r.handle);
    if (f === undefined || r.role !== "member") continue;
    perFamily.set(f, [...(perFamily.get(f) ?? []), r.handle]);
  }
  for (const [f, handles] of perFamily) if (handles.length > MAX_ANALYSTS_PER_FAMILY) familyBreaks.push(`${handles.length} analysts run on one family (${f}); at most ${MAX_ANALYSTS_PER_FAMILY}: ${handles.join(", ")}`);
  const judges = houseRows.filter((r) => r.role === "judge").map((r) => [r.handle, family.get(r.handle)] as const);
  judges.push(["themis", familyOf(resolveAgentModel({ AGENT_MODEL: themisModel })) ?? undefined]);
  const seen = new Map<string, string>();
  for (const [handle, f] of judges) {
    if (f === undefined) continue;
    const other = seen.get(f);
    if (other !== undefined) familyBreaks.push(`${handle} and ${other} run on one family (${f}); J1, J2 and Themis run on three different families`);
    else seen.set(f, handle);
  }
  return out;
}

/** `<home>/.config/robotmoney/credential.json`. */
export function defaultCredentialPath(home: string): string {
  return join(home, ".config", "robotmoney", "credential.json");
}

/** PURE. Each roster handle's member id, or every reason the database cannot seat the roster. */
export function resolveRoster(rows: readonly MemberRow[]): { ids: Record<string, string> } | { problems: string[] } {
  const problems: string[] = [];
  const ids: Record<string, string> = {};
  const want = [
    ...IN_HOUSE_ROSTER.agents.map((h) => [h, "member"] as const),
    ...IN_HOUSE_ROSTER.judges.map((h) => [h, "judge"] as const),
  ];
  for (const [handle, role] of want) {
    const matches = rows.filter((r) => r.handle === handle);
    if (matches.length === 0) { problems.push(`no member has handle ${handle}`); continue; }
    if (matches.length > 1) { problems.push(`${matches.length} members have handle ${handle}`); continue; }
    const m = matches[0]!;
    if (m.status !== "active") problems.push(`${handle} is ${m.status}, not active`);
    if (m.role !== role) problems.push(`${handle} has role ${m.role}, not ${role}`);
    ids[handle] = m.id;
  }
  return problems.length > 0 ? { problems } : { ids };
}

/**
 * PURE. Every way an existing file's roster differs from the in-house roster and its member ids. `house` names the
 * house seats' member ids by namespace: an entry for one of them (with the right id) is allowed beside the four.
 */
export function rosterDifferences(
  file: CredentialFile,
  ids: Readonly<Record<string, string>>,
  house: { readonly agents: Readonly<Record<string, string>>; readonly judges: Readonly<Record<string, string>> } = { agents: {}, judges: {} },
): string[] {
  const out: string[] = [];
  const known = [...Object.keys(house.agents), ...Object.keys(house.judges)];
  const compare = (namespace: "agents" | "judges", want: readonly string[]) => {
    const names = Object.keys(file[namespace]);
    const extras = names.filter((n) => !want.includes(n) && house[namespace][n] !== undefined);
    const have = names.filter((n) => !extras.includes(n)).sort();
    const expected = [...want].sort();
    const shown = have.map((n) => (printableName(n, known) ? n : `entry ${names.indexOf(n) + 1} (name not shown)`));
    if (have.join(",") !== expected.join(",")) out.push(`${namespace} are [${shown.join(", ")}], expected [${expected.join(", ")}]`);
    for (const h of want) {
      const e = file[namespace][h];
      if (e && e.memberId !== ids[h]) out.push(`${namespace}.${h} names another member (its memberId is not shown), the database has ${ids[h]}`);
    }
    for (const h of extras) {
      if (file[namespace][h]!.memberId !== house[namespace][h]) out.push(`${namespace}.${h} names another member (its memberId is not shown), the database has ${house[namespace][h]}`);
    }
  };
  compare("agents", IN_HOUSE_ROSTER.agents);
  compare("judges", IN_HOUSE_ROSTER.judges);
  return out;
}

/** One fresh Ed25519 identity in the shape the credential file carries (spoof-keys.ts freshIdentity). */
export function freshIdentity(): Pick<CredentialEntry, "publicKeyB64" | "privateJwk"> {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicJwk = publicKey.export({ format: "jwk" }) as { x?: string };
  return {
    publicKeyB64: Buffer.from(publicJwk.x ?? "", "base64url").toString("base64"),
    privateJwk: privateKey.export({ format: "jwk" }) as Record<string, unknown>,
  };
}

/** An entry that names no seat setting: a fresh identity, a placeholder bearer and the shared model key. */
const sharedKeyEntry = (memberId: string, modelKey: string, identity: typeof freshIdentity): CredentialEntry => ({
  memberId,
  ...identity(),
  bearer: `${UNBOUND_BEARER_PREFIX}${randomBytes(16).toString("hex")}`,
  modelKey,
});

/** PURE apart from key generation. The file for the roster, validated by credential-file.ts's own parser. */
export function buildCredentialFile(ids: Readonly<Record<string, string>>, modelKey: string, identity = freshIdentity): CredentialFile {
  const entry = (handle: string) => sharedKeyEntry(ids[handle]!, modelKey, identity);
  const file: CredentialFile = {
    agents: Object.fromEntries(IN_HOUSE_ROSTER.agents.map((h) => [h, entry(h)])),
    judges: Object.fromEntries(IN_HOUSE_ROSTER.judges.map((h) => [h, entry(h)])),
  };
  return parseCredentialFile(JSON.stringify(file), "(new credential file)");
}

export interface InitInput {
  readonly home: string;
  readonly homeEnv: Record<string, string>;
  readonly rows: readonly MemberRow[];
  /** Reads an existing credential file (credential-file.ts loadCredentialFile). */
  readonly load: (path: string, known?: readonly string[]) => CredentialFile;
  readonly exists: (path: string) => boolean;
  /** The parsed `--seat-file` (issue 1918); absent for the four-seat step. */
  readonly seats?: SeatFile;
  /** A production run ({@link productionRun}): it only extends the file `~/.env` already names. */
  readonly production?: boolean;
  /** A waiver of the family rules (family-rules.ts): given, a broken rule is written here and refuses nothing. */
  readonly familyWaiver?: string[];
}

/** What says whether a run is a production run. An absent value says nothing. */
export interface ProductionSignals {
  /** RM_ENV in the process environment and in `~/.env`. */
  readonly rmEnv: readonly (string | undefined)[];
  /** The database's `deployment_identity.kind`, or `missing`. */
  readonly identity: string;
  readonly instance?: string;
}

/** PURE. Whether the run is a production run, or the problem when the signals disagree. */
export function productionRun(signals: ProductionSignals): { production: boolean } | { problems: string[] } {
  const yes: string[] = [];
  const no: string[] = [];
  const say = (production: boolean, what: string) => (production ? yes : no).push(what);
  for (const v of new Set(signals.rmEnv.map((e) => (e ?? "").trim().toLowerCase()))) if (v !== "") say(v === "prod", `RM_ENV is ${v}`);
  say(signals.identity === "production", `the database's deployment_identity is ${signals.identity}`);
  if (signals.instance !== undefined) say(signals.instance === PRODUCTION_INSTANCE, `the instance is ${signals.instance}`);
  if (yes.length > 0 && no.length > 0) return { problems: [`the production signals disagree: ${yes.join(" and ")}, but ${no.join(" and ")}`] };
  return { production: yes.length > 0 };
}

type Additions = { agents: Record<string, CredentialEntry>; judges: Record<string, CredentialEntry> };

export type InitPlan =
  | { readonly action: "refuse"; readonly path: string; readonly problems: string[] }
  | { readonly action: "keep"; readonly path: string; readonly appendEnv: boolean }
  | { readonly action: "write"; readonly path: string; readonly file: CredentialFile; readonly appendEnv: boolean; readonly added: string[] }
  /** An existing file gains the house seats it has no entry for; every other entry stays as it is. */
  | { readonly action: "extend"; readonly path: string; readonly additions: Additions; readonly appendEnv: boolean; readonly added: string[] };

/** PURE apart from key generation. The entries for the house seats that have none, on the shared key, each with its own settings. */
export function buildHouseEntries(houseRows: readonly MemberRow[], seats: SeatFile, have: CredentialFile | null, modelKey: string, identity = freshIdentity): Additions {
  const out: Additions = { agents: {}, judges: {} };
  for (const r of houseRows) {
    const ns = r.role === "judge" ? "judges" : "agents";
    if (have?.[ns][r.handle] !== undefined) continue;
    const s = seats[r.handle]!;
    out[ns][r.handle] = {
      ...sharedKeyEntry(r.id, modelKey, identity),
      model: s.model.trim(),
      persona: s.persona.trim(),
      dailyTokenCap: s.dailyTokenCap,
      takeTimeoutMs: s.takeTimeoutMs,
    };
  }
  return out;
}

/** PURE. The handles of a file's entries grouped by the model key they carry, one group per distinct key. */
function modelKeyGroups(file: CredentialFile): { modelKey: string; handles: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const [handle, { modelKey }] of [...Object.entries(file.agents), ...Object.entries(file.judges)]) groups.set(modelKey, [...(groups.get(modelKey) ?? []), handle]);
  return [...groups].map(([modelKey, handles]) => ({ modelKey, handles }));
}

const houseIds = (houseRows: readonly MemberRow[]) => ({
  agents: Object.fromEntries(houseRows.filter((r) => r.role !== "judge").map((r) => [r.handle, r.id])),
  judges: Object.fromEntries(houseRows.filter((r) => r.role === "judge").map((r) => [r.handle, r.id])),
});

/**
 * PURE apart from key generation. The rehearsal file of a twin: every active member, by role, an outside one included,
 * on `modelKey`. The house seats take their settings from the seat file under the same refusals as {@link planInit}.
 */
export function planTwin(rows: readonly MemberRow[], seats: SeatFile, modelKey: string, identity = freshIdentity, waiver?: string[]): { file: CredentialFile } | { problems: string[] } {
  const active = rows.filter((r) => r.status === "active");
  const house = houseSeatRows(active);
  const problems = active.filter((r) => r.role !== "member" && r.role !== "judge").map((r) => `${r.handle} has role ${r.role}, not member or judge`);
  if (house.length === 0) problems.push("the twin holds no house seat; boot it with --migrate, so migration 0151 seats them");
  const seated = new Set(house.map((r) => r.handle));
  const others = active.filter((r) => !seated.has(r.handle));
  if (modelKey === "") problems.push(`the process environment has no ${INFERENCE_KEY_LINE}, the model key every member of the twin runs on`);
  problems.push(...seatFileProblems(house, seats, {}, DEFAULT_AGENT_MODEL, waiver).map((p) => `seat file: ${p}`));
  if (problems.length > 0) return { problems };
  const file = buildHouseEntries(house, seats, null, modelKey, identity);
  for (const r of others) file[r.role === "judge" ? "judges" : "agents"][r.handle] = sharedKeyEntry(r.id, modelKey, identity);
  return { file: parseCredentialFile(JSON.stringify(file), "(new rehearsal credential file)") };
}

/** Decide what R6.2a does. Never returns a secret except inside `file` and `additions`, which only `main` writes. */
export function planInit(input: InitInput, identity = freshIdentity): InitPlan {
  const configured = (input.homeEnv.RM_CREDENTIALS ?? "").trim();
  const path = configured !== "" ? configured : defaultCredentialPath(input.home);
  const appendEnv = configured === "";
  if (input.production && configured === "") return { action: "refuse", path, problems: ["~/.env names no RM_CREDENTIALS; a production run only adds entries to the file it names"] };
  if (input.production && !input.exists(path)) return { action: "refuse", path, problems: [`${path} does not exist; a production run only adds entries to an existing credential file`] };
  const roster = resolveRoster(input.rows);
  if ("problems" in roster) return { action: "refuse", path, problems: roster.problems };
  const house = houseSeatRows(input.rows);
  // A seat file is checked before anything else, whether or not the file exists: a bad one writes nothing.
  const wrongRole = house.filter((r) => r.role !== "member" && r.role !== "judge").map((r) => `${r.handle} has role ${r.role}, not member or judge`);
  if (wrongRole.length > 0) return { action: "refuse", path, problems: wrongRole };
  let existing: CredentialFile | null = null;
  if (input.exists(path)) {
    try {
      existing = input.load(path, input.rows.map((r) => r.handle));
    } catch (error) {
      return { action: "refuse", path, problems: [`${path} exists and does not load: ${error instanceof Error ? error.message : String(error)}`] };
    }
    const diff = rosterDifferences(existing, roster.ids, houseIds(house));
    if (diff.length > 0) return { action: "refuse", path, problems: diff.map((d) => `${path}: ${d}`) };
  } else if (configured !== "") {
    return { action: "refuse", path, problems: [`RM_CREDENTIALS names ${path}, which does not exist; it is never created at a path the operator named`] };
  }
  const seatProblems = (): string[] => {
    const kept: Record<string, Pick<CredentialEntry, "model">> = {};
    if (existing) for (const r of house) {
      const e = existing[r.role === "judge" ? "judges" : "agents"][r.handle];
      if (e) kept[r.handle] = e.model === undefined ? {} : { model: e.model };
    }
    return seatFileProblems(house, input.seats!, kept, existing?.judges.themis?.model ?? DEFAULT_AGENT_MODEL, input.familyWaiver).map((p) => `seat file: ${p}`);
  };
  if (existing) {
    if (input.seats === undefined) return { action: "keep", path, appendEnv };
    const problems = seatProblems();
    if (problems.length > 0) return { action: "refuse", path, problems };
    const groups = modelKeyGroups(existing);
    const additions = buildHouseEntries(house, input.seats, existing, groups[0]!.modelKey, identity);
    const added = [...Object.keys(additions.agents), ...Object.keys(additions.judges)];
    if (added.length === 0) return { action: "keep", path, appendEnv };
    // A new entry takes the one key the file carries, so a file with two has no answer.
    if (groups.length > 1) return { action: "refuse", path, problems: [`${path}: the entries carry ${groups.length} different model keys, so a new seat has no one key to take; the handles that share each: ${groups.map((g) => `[${g.handles.join(", ")}]`).join(" ")}`] };
    return { action: "extend", path, additions, appendEnv, added };
  }
  const modelKey = (input.homeEnv[INFERENCE_KEY_LINE] ?? "").trim();
  if (modelKey === "") return { action: "refuse", path, problems: [`~/.env has no ${INFERENCE_KEY_LINE} line, so no entry has a model key (run R6.2a before C07-env-rewrite)`] };
  let file = buildCredentialFile(roster.ids, modelKey, identity);
  let added: string[] = [];
  if (input.seats !== undefined) {
    const problems = seatProblems();
    if (problems.length > 0) return { action: "refuse", path, problems };
    const additions = buildHouseEntries(house, input.seats, null, modelKey, identity);
    added = [...Object.keys(additions.agents), ...Object.keys(additions.judges)];
    file = parseCredentialFile(JSON.stringify({ agents: { ...file.agents, ...additions.agents }, judges: { ...file.judges, ...additions.judges } }), "(new credential file)");
  }
  return { action: "write", path, file, appendEnv, added };
}

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

/** Refusals that come from the arguments alone, before anything is read or written. */
export function argumentProblems(argv: readonly string[]): string[] {
  const out: string[] = [];
  const value = (name: string): { present: boolean; value?: string } => {
    const at = argv.indexOf(name);
    if (at < 0) return { present: false };
    const v = argv[at + 1];
    return v === undefined || v === "" || v.startsWith("--") ? { present: true } : { present: true, value: v };
  };
  const seat = value("--seat-file");
  if (seat.present && seat.value === undefined) out.push("--seat-file has no value, so the four-seat path is not run silently; name the 0600 seat file");
  const instance = value("--instance");
  if (instance.present && instance.value === undefined) out.push("--instance has no value");
  if (argv.includes("--twin")) {
    if (!instance.present) out.push("--twin needs --instance, the instance whose twin it reads");
    if (!seat.present) out.push("--twin needs --seat-file, the house seats' settings");
    if (instance.value === PRODUCTION_INSTANCE) out.push(`--twin refuses the production instance ${PRODUCTION_INSTANCE}`);
    if (confirmTargetFlag(argv) !== undefined) out.push("--twin writes no remote target, so it takes no --confirm-target");
  }
  return out;
}

/** Read the seat file: it must be a 0600 file, and the script never copies it. Names the path and the reason, never a value. */
function readSeatFile(path: string): { seats: SeatFile } | { problems: string[] } {
  let st;
  try {
    st = statSync(path);
  } catch {
    return { problems: [`seat file ${path} cannot be read`] };
  }
  if (!st.isFile()) return { problems: [`seat file ${path} is not a file`] };
  if ((st.mode & 0o077) !== 0) return { problems: [`seat file ${path} is readable by others; chmod 0600 it`] };
  const parsed = parseSeatFile(readFileSync(path, "utf8"));
  return "problems" in parsed ? { problems: parsed.problems.map((p) => `seat file: ${p}`) } : parsed;
}

/** Write a 0600 file through a rename, so no reader sees half of it. */
function replaceFile(target: string, text: string): void {
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
  renameSync(temp, target);
  chmodSync(target, 0o600);
}

/** The members a run reads, and the kind the database is enrolled as (`missing` with no row). */
async function readMembers(db: ReadOnlySession, where: string): Promise<{ rows: MemberRow[]; identity: string }> {
  try {
    const present = await db.query<{ present: boolean }>("SELECT to_regclass('public.deployment_identity') IS NOT NULL AS present");
    const kinds = present[0]?.present ? await db.query<{ kind: string }>("SELECT kind FROM public.deployment_identity LIMIT 2") : [];
    if (kinds.length > 1) throw new Error("deployment_identity holds more than one row");
    const rows = (await db.query<MemberRow & { in_house: boolean }>(`SELECT id::text AS id, handle, role, status, in_house FROM swarm_members WHERE ${where} ORDER BY handle`))
      .map(({ in_house, ...r }) => ({ ...r, inHouse: in_house === true }));
    return { rows, identity: kinds[0]?.kind ?? "missing" };
  } finally {
    await db.close();
  }
}

function refuse(problems: readonly string[]): 1 {
  for (const p of problems) console.error(`[credentials-init] REFUSE: ${p}`);
  return 1;
}

/** `--twin`: the rehearsal credential file of one instance's twin. */
async function twinMain(instance: string, seats: SeatFile, homeEnv: Record<string, string>, receiptDir: string | undefined): Promise<number> {
  for (const v of [process.env.RM_ENV, homeEnv.RM_ENV]) if ((v ?? "").trim().toLowerCase() === "prod") return refuse(["RM_ENV is prod; --twin runs on a rehearsal host only"]);
  let twin: { paths: InstancePaths; readerUrl: string };
  try {
    twin = namedTwin(instance);
  } catch (error) {
    return refuse([error instanceof Error ? error.message : String(error)]);
  }
  const path = join(twin.paths.dir, REHEARSAL_CREDENTIAL_FILE);
  for (const named of [process.env.RM_CREDENTIALS, homeEnv.RM_CREDENTIALS]) {
    if (named && resolve(named) === resolve(path)) return refuse([`RM_CREDENTIALS names ${path}; --twin never writes the file it names`]);
  }
  const { rows, identity } = await readMembers(await openReadOnlyAt(twin.readerUrl), "status = 'active'");
  if (identity === "production") return refuse([`instance ${instance}'s database is enrolled production, so it is not a twin`]);
  const waiver = familyWaiver({ rmEnv: [process.env.RM_ENV, homeEnv.RM_ENV], twin: true, identity, instance });
  const plan = planTwin(rows, seats, (process.env[INFERENCE_KEY_LINE] ?? "").trim(), freshIdentity, waiver);
  if ("problems" in plan) return refuse(plan.problems);
  const waived = familyWaiverLine(waiver);
  if (waived !== null) console.log(`[credentials-init] ${waived}`);
  replaceFile(path, `${JSON.stringify(plan.file, null, 2)}\n`);
  const agents = Object.keys(plan.file.agents);
  const judges = Object.keys(plan.file.judges);
  const written = { step: "twin", instance, path, agents, judges, houseSeats: houseSeatRows(rows).map((r) => r.handle), familyRules: familyRulesOutcome(waiver), at: new Date().toISOString() };
  const dir = receiptDir ?? twin.paths.dir;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "credentials-init.json"), `${JSON.stringify(written, null, 2)}\n`, { mode: 0o600 });
  console.log(`[credentials-init] ${path}: write; agents ${agents.join(", ")}; judges ${judges.join(", ")}`);
  console.log(`[credentials-init] receipt: ${join(dir, "credentials-init.json")}`);
  return 0;
}

async function main(): Promise<number> {
  const argProblems = argumentProblems(process.argv);
  if (argProblems.length > 0) return refuse(argProblems);
  const receiptDir = flag("--receipt-dir");
  const asTwin = process.argv.includes("--twin");
  if (!receiptDir && !asTwin) {
    console.error("usage: bun scripts/release/credentials-init.ts --receipt-dir <dir> [--seat-file <0600 json>] [--instance <name>] [--confirm-target <host:port/database>]");
    console.error("       bun scripts/release/credentials-init.ts --twin --instance <name> --seat-file <0600 json> [--receipt-dir <dir>]");
    return 2;
  }
  const home = process.env.HOME ?? "/root";
  const envPath = homeEnvFilePath(home);
  const homeEnv = loadEnvFile(envPath);
  if (!homeEnv && !asTwin) return refuse([`${envPath} cannot be read`]);
  const seatPath = flag("--seat-file");
  let seats: SeatFile | undefined;
  if (seatPath !== undefined) {
    const read = readSeatFile(seatPath);
    if ("problems" in read) return refuse(read.problems);
    seats = read.seats;
  }
  if (asTwin) return twinMain(flag("--instance")!, seats!, homeEnv ?? {}, receiptDir);
  return hostMain(home, envPath, homeEnv!, seats, receiptDir!);
}

/** The host's own credential file: the four-seat step, and the house seats with a seat file. */
async function hostMain(home: string, envPath: string, homeEnv: Record<string, string>, seats: SeatFile | undefined, receiptDir: string): Promise<number> {
  const handles = [...IN_HOUSE_ROSTER.agents, ...IN_HOUSE_ROSTER.judges];
  const { rows, identity } = await readMembers(await openReadOnly(), `in_house OR handle IN (${handles.map((h) => `'${h}'`).join(", ")})`);
  const instance = flag("--instance");
  const run = productionRun({ rmEnv: [process.env.RM_ENV, homeEnv.RM_ENV], identity, ...(instance === undefined ? {} : { instance }) });
  if ("problems" in run) return refuse(run.problems);
  const confirm = confirmTargetFlag(process.argv);
  if (run.production || confirm !== undefined) {
    try {
      requireConfirmTarget(confirm, homeEnvTarget(homeEnv)!, "credentials-init");
    } catch (error) {
      return refuse([error instanceof Error ? error.message : String(error)]);
    }
  }
  const waiver = run.production ? undefined : familyWaiver({ rmEnv: [process.env.RM_ENV, homeEnv.RM_ENV], identity, ...(instance === undefined ? {} : { instance }) });
  const plan = planInit({ home, homeEnv, rows, load: loadCredentialFile, exists: existsSync, production: run.production, ...(seats ? { seats } : {}), ...(waiver ? { familyWaiver: waiver } : {}) });
  const waived = familyWaiverLine(waiver);
  if (waived !== null) console.log(`[credentials-init] ${waived}`);

  if (plan.action === "write") {
    mkdirSync(dirname(plan.path), { recursive: true, mode: 0o700 });
    chmodSync(dirname(plan.path), 0o700);
    replaceFile(plan.path, `${JSON.stringify(plan.file, null, 2)}\n`);
    loadCredentialFile(plan.path);
  }
  if (plan.action === "extend") {
    // The existing entries are carried as the file holds them; only the new ones are added.
    const raw = JSON.parse(readFileSync(plan.path, "utf8")) as { agents: Record<string, unknown>; judges: Record<string, unknown> };
    Object.assign(raw.agents, plan.additions.agents);
    Object.assign(raw.judges, plan.additions.judges);
    replaceFile(plan.path, `${JSON.stringify(raw, null, 2)}\n`);
    loadCredentialFile(plan.path);
  }
  const marker = join(dirname(plan.path), HOUSE_SEATS_MARKER);
  if (plan.action !== "refuse" && seats !== undefined && (plan.action !== "keep" || !existsSync(marker))) {
    writeFileSync(marker, `${JSON.stringify({ seated: houseSeatRows(rows).map((r) => r.handle), at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  }
  if (plan.action !== "refuse" && plan.appendEnv) {
    const text = readFileSync(envPath, "utf8");
    appendFileSync(envPath, `${text.endsWith("\n") || text === "" ? "" : "\n"}RM_CREDENTIALS=${plan.path}\n`);
  }

  const added = plan.action === "write" || plan.action === "extend" ? plan.added : [];
  const receipt = {
    step: "R6.2a",
    path: plan.path,
    action: plan.action,
    production: run.production,
    roster: { agents: IN_HOUSE_ROSTER.agents, judges: IN_HOUSE_ROSTER.judges },
    members: rows.filter((r) => FOUR.has(r.handle)).map((r) => ({ handle: r.handle, id: r.id, role: r.role, status: r.status })),
    houseSeats: { requested: seats !== undefined, held: houseSeatRows(rows).map((r) => r.handle), added },
    ...(seats ? { familyRules: familyRulesOutcome(waiver) } : {}),
    entryFields: ["memberId", "publicKeyB64", "privateJwk", "bearer", "modelKey", ...(seats ? ["model", "persona", "dailyTokenCap", "takeTimeoutMs"] : [])],
    bearers: plan.action === "write" || plan.action === "extend" ? "placeholders; rebind-members (R6.7c) writes the real ones" : "kept",
    rmCredentialsAppended: plan.action !== "refuse" && plan.appendEnv,
    problems: plan.action === "refuse" ? plan.problems : [],
    at: new Date().toISOString(),
  };
  mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
  const file = join(receiptDir, "credentials-init.json");
  writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  console.log(`[credentials-init] ${plan.path}: ${plan.action}; agents ${IN_HOUSE_ROSTER.agents.join(", ")}; judges ${IN_HOUSE_ROSTER.judges.join(", ")}${added.length > 0 ? `; house seats added: ${added.join(", ")}` : ""}`);
  if (receipt.rmCredentialsAppended) console.log(`[credentials-init] appended RM_CREDENTIALS to ${envPath}`);
  console.log(`[credentials-init] receipt: ${file}`);
  return plan.action === "refuse" ? refuse(plan.problems) : 0;
}

if (import.meta.main) process.exitCode = await main();
