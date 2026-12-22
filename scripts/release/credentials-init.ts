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
// has none, each with a fresh identity, a placeholder bearer and that seat's own Zen key, model, persona, daily token
// cap and take timeout from the 0600 seat file `{ "<handle>": { modelKey, model, persona, dailyTokenCap,
// takeTimeoutMs } }`. The script never copies the seat file. Existing entries stay as they are. It refuses a seat
// file that shares a key, names an unknown, keyless or not tool-calling-verified model, omits a seat the database
// holds, puts five analysts on one family, or puts two of J1, J2 and Themis on one family.
//
// IDEMPOTENT. An existing file (at RM_CREDENTIALS, or at the default path) with
// the same roster and the same member ids is verified and kept; nothing is
// rewritten, so a resume after C07-env-rewrite needs no model key. A different roster
// refuses. It prints key names and handles, never a value.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homeEnvFilePath, loadEnvFile } from "../lib/env-role.ts";
import { DEFAULT_AGENT_MODEL, familyOf, houseSeatModelProblem, resolveAgentModel } from "../lib/model-registry.ts";
import { loadCredentialFile, parseCredentialFile, type CredentialEntry, type CredentialFile } from "../lib/swarm/credential-file.ts";
import { openReadOnly } from "./db-read.ts";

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

/** One house seat's settings in the seat file. */
export interface SeatSettings {
  readonly modelKey: string;
  readonly model: string;
  readonly persona: string;
  readonly dailyTokenCap: number;
  readonly takeTimeoutMs: number;
}
export type SeatFile = Readonly<Record<string, SeatSettings>>;

/** The most analysts on one model family, and the number of judges that must differ (spec section 13). */
export const MAX_ANALYSTS_PER_FAMILY = 4;
const FOUR = new Set<string>([...IN_HOUSE_ROSTER.agents, ...IN_HOUSE_ROSTER.judges]);
const SEAT_FIELDS = ["modelKey", "model", "persona", "dailyTokenCap", "takeTimeoutMs"] as const;

/** PURE. The in-house seats the database holds beyond the four that predate the house roster, active only. */
export function houseSeatRows(rows: readonly MemberRow[]): MemberRow[] {
  return rows.filter((r) => r.inHouse === true && r.status === "active" && !FOUR.has(r.handle)).sort((a, b) => a.handle.localeCompare(b.handle));
}

/** PURE. A seat file's text as seats, or every reason it is not one. Names fields, never values. */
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
  for (const [handle, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === null || typeof v !== "object" || Array.isArray(v)) { problems.push(`${handle}: the settings are not an object`); continue; }
    const e = v as Record<string, unknown>;
    for (const k of Object.keys(e)) if (!(SEAT_FIELDS as readonly string[]).includes(k)) problems.push(`${handle}: ${k} is not a seat field`);
    for (const f of ["modelKey", "model", "persona"] as const) if (typeof e[f] !== "string" || (e[f] as string).trim() === "") problems.push(`${handle}: ${f} is missing`);
    for (const f of ["dailyTokenCap", "takeTimeoutMs"] as const) if (typeof e[f] !== "number" || !Number.isSafeInteger(e[f]) || (e[f] as number) <= 0) problems.push(`${handle}: ${f} is not a positive integer`);
    if (typeof e.persona === "string" && !/^[a-z0-9][a-z0-9_-]*$/.test(e.persona.trim())) problems.push(`${handle}: persona is not a persona handle`);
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
 * value. `kept` holds the entries a file already carries for house seats (their keys count for the distinct-key rule
 * and their models for the family spread); `themisModel` is the judge the four predecessors already run.
 */
export function seatFileProblems(
  houseRows: readonly MemberRow[],
  seats: SeatFile,
  kept: Readonly<Record<string, Pick<CredentialEntry, "modelKey" | "model">>> = {},
  themisModel: string = DEFAULT_AGENT_MODEL,
): string[] {
  const out: string[] = [];
  const held = new Map(houseRows.map((r) => [r.handle, r]));
  for (const handle of Object.keys(seats)) if (!held.has(handle)) out.push(`${handle}: the seat file names a seat the database does not hold as a house seat`);
  for (const handle of held.keys()) if (seats[handle] === undefined) out.push(`${handle}: the seat file omits a seat the database holds`);
  const keyOwner = new Map<string, string>();
  const claimKey = (handle: string, key: string) => {
    const other = keyOwner.get(key);
    if (other !== undefined && other !== handle) out.push(`${handle}: modelKey is the same as ${other}'s; each seat has its own key`);
    else keyOwner.set(key, handle);
  };
  for (const [handle, e] of Object.entries(kept)) claimKey(handle, e.modelKey);
  const family = new Map<string, string>();
  for (const [handle, s] of Object.entries(seats)) {
    if (!held.has(handle)) continue;
    claimKey(handle, s.modelKey);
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
  for (const [f, handles] of perFamily) if (handles.length > MAX_ANALYSTS_PER_FAMILY) out.push(`${handles.length} analysts run on one family (${f}); at most ${MAX_ANALYSTS_PER_FAMILY}: ${handles.join(", ")}`);
  const judges = houseRows.filter((r) => r.role === "judge").map((r) => [r.handle, family.get(r.handle)] as const);
  judges.push(["themis", familyOf(resolveAgentModel({ AGENT_MODEL: themisModel })) ?? undefined]);
  const seen = new Map<string, string>();
  for (const [handle, f] of judges) {
    if (f === undefined) continue;
    const other = seen.get(f);
    if (other !== undefined) out.push(`${handle} and ${other} run on one family (${f}); J1, J2 and Themis run on three different families`);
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
  const compare = (namespace: "agents" | "judges", want: readonly string[]) => {
    const names = Object.keys(file[namespace]);
    const extras = names.filter((n) => !want.includes(n) && house[namespace][n] !== undefined);
    const have = names.filter((n) => !extras.includes(n)).sort();
    const expected = [...want].sort();
    if (have.join(",") !== expected.join(",")) out.push(`${namespace} are [${have.join(", ")}], expected [${expected.join(", ")}]`);
    for (const h of want) {
      const e = file[namespace][h];
      if (e && e.memberId !== ids[h]) out.push(`${namespace}.${h} names member ${e.memberId}, the database has ${ids[h]}`);
    }
    for (const h of extras) {
      if (file[namespace][h]!.memberId !== house[namespace][h]) out.push(`${namespace}.${h} names member ${file[namespace][h]!.memberId}, the database has ${house[namespace][h]}`);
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

/** PURE apart from key generation. The file for the roster, validated by credential-file.ts's own parser. */
export function buildCredentialFile(ids: Readonly<Record<string, string>>, modelKey: string, identity = freshIdentity): CredentialFile {
  const entry = (handle: string): CredentialEntry => ({
    memberId: ids[handle]!,
    ...identity(),
    bearer: `${UNBOUND_BEARER_PREFIX}${randomBytes(16).toString("hex")}`,
    modelKey,
  });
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
  readonly load: (path: string) => CredentialFile;
  readonly exists: (path: string) => boolean;
  /** The parsed `--seat-file` (issue 1918); absent for the four-seat step. */
  readonly seats?: SeatFile;
}

type Additions = { agents: Record<string, CredentialEntry>; judges: Record<string, CredentialEntry> };

export type InitPlan =
  | { readonly action: "refuse"; readonly path: string; readonly problems: string[] }
  | { readonly action: "keep"; readonly path: string; readonly appendEnv: boolean }
  | { readonly action: "write"; readonly path: string; readonly file: CredentialFile; readonly appendEnv: boolean; readonly added: string[] }
  /** An existing file gains the house seats it has no entry for; every other entry stays as it is. */
  | { readonly action: "extend"; readonly path: string; readonly additions: Additions; readonly appendEnv: boolean; readonly added: string[] };

/** PURE apart from key generation. The entries for the house seats that have none, each with its own settings. */
export function buildHouseEntries(houseRows: readonly MemberRow[], seats: SeatFile, have: CredentialFile | null, identity = freshIdentity): Additions {
  const out: Additions = { agents: {}, judges: {} };
  for (const r of houseRows) {
    const ns = r.role === "judge" ? "judges" : "agents";
    if (have?.[ns][r.handle] !== undefined) continue;
    const s = seats[r.handle]!;
    out[ns][r.handle] = {
      memberId: r.id,
      ...identity(),
      bearer: `${UNBOUND_BEARER_PREFIX}${randomBytes(16).toString("hex")}`,
      modelKey: s.modelKey.trim(),
      model: s.model.trim(),
      persona: s.persona.trim(),
      dailyTokenCap: s.dailyTokenCap,
      takeTimeoutMs: s.takeTimeoutMs,
    };
  }
  return out;
}

const houseIds = (houseRows: readonly MemberRow[]) => ({
  agents: Object.fromEntries(houseRows.filter((r) => r.role !== "judge").map((r) => [r.handle, r.id])),
  judges: Object.fromEntries(houseRows.filter((r) => r.role === "judge").map((r) => [r.handle, r.id])),
});

/** Decide what R6.2a does. Never returns a secret except inside `file` and `additions`, which only `main` writes. */
export function planInit(input: InitInput, identity = freshIdentity): InitPlan {
  const configured = (input.homeEnv.RM_CREDENTIALS ?? "").trim();
  const path = configured !== "" ? configured : defaultCredentialPath(input.home);
  const appendEnv = configured === "";
  const roster = resolveRoster(input.rows);
  if ("problems" in roster) return { action: "refuse", path, problems: roster.problems };
  const house = houseSeatRows(input.rows);
  // A seat file is checked before anything else, whether or not the file exists: a bad one writes nothing.
  const wrongRole = house.filter((r) => r.role !== "member" && r.role !== "judge").map((r) => `${r.handle} has role ${r.role}, not member or judge`);
  if (wrongRole.length > 0) return { action: "refuse", path, problems: wrongRole };
  let existing: CredentialFile | null = null;
  if (input.exists(path)) {
    try {
      existing = input.load(path);
    } catch (error) {
      return { action: "refuse", path, problems: [`${path} exists and does not load: ${error instanceof Error ? error.message : String(error)}`] };
    }
    const diff = rosterDifferences(existing, roster.ids, houseIds(house));
    if (diff.length > 0) return { action: "refuse", path, problems: diff.map((d) => `${path}: ${d}`) };
  } else if (configured !== "") {
    return { action: "refuse", path, problems: [`RM_CREDENTIALS names ${path}, which does not exist; it is never created at a path the operator named`] };
  }
  const seatProblems = (): string[] => {
    const kept: Record<string, Pick<CredentialEntry, "modelKey" | "model">> = {};
    if (existing) for (const r of house) {
      const e = existing[r.role === "judge" ? "judges" : "agents"][r.handle];
      if (e) kept[r.handle] = { modelKey: e.modelKey, ...(e.model === undefined ? {} : { model: e.model }) };
    }
    return seatFileProblems(house, input.seats!, kept, existing?.judges.themis?.model ?? DEFAULT_AGENT_MODEL).map((p) => `seat file: ${p}`);
  };
  if (existing) {
    if (input.seats === undefined) return { action: "keep", path, appendEnv };
    const problems = seatProblems();
    if (problems.length > 0) return { action: "refuse", path, problems };
    const additions = buildHouseEntries(house, input.seats, existing, identity);
    const added = [...Object.keys(additions.agents), ...Object.keys(additions.judges)];
    return added.length === 0 ? { action: "keep", path, appendEnv } : { action: "extend", path, additions, appendEnv, added };
  }
  const modelKey = (input.homeEnv[INFERENCE_KEY_LINE] ?? "").trim();
  if (modelKey === "") return { action: "refuse", path, problems: [`~/.env has no ${INFERENCE_KEY_LINE} line, so no entry has a model key (run R6.2a before C07-env-rewrite)`] };
  let file = buildCredentialFile(roster.ids, modelKey, identity);
  let added: string[] = [];
  if (input.seats !== undefined) {
    const problems = seatProblems();
    if (problems.length > 0) return { action: "refuse", path, problems };
    const additions = buildHouseEntries(house, input.seats, null, identity);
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
  if (instance.value === "rm_prod") out.push("--instance rm_prod is the production instance; credentials-init runs on a stage target only and writes nothing");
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

async function main(): Promise<number> {
  const argProblems = argumentProblems(process.argv);
  if (argProblems.length > 0) {
    for (const p of argProblems) console.error(`[credentials-init] REFUSE: ${p}`);
    return 1;
  }
  const receiptDir = flag("--receipt-dir");
  if (!receiptDir) {
    console.error("usage: bun scripts/release/credentials-init.ts --receipt-dir <dir> [--seat-file <0600 json>] [--instance <name>]");
    return 2;
  }
  const home = process.env.HOME ?? "/root";
  const envPath = homeEnvFilePath(home);
  const homeEnv = loadEnvFile(envPath);
  if (!homeEnv) {
    console.error(`[credentials-init] REFUSE: ${envPath} cannot be read`);
    return 1;
  }
  const seatPath = flag("--seat-file");
  let seats: SeatFile | undefined;
  if (seatPath !== undefined) {
    const read = readSeatFile(seatPath);
    if ("problems" in read) {
      for (const p of read.problems) console.error(`[credentials-init] REFUSE: ${p}`);
      return 1;
    }
    seats = read.seats;
  }
  const handles = [...IN_HOUSE_ROSTER.agents, ...IN_HOUSE_ROSTER.judges];
  const db = await openReadOnly();
  let rows: MemberRow[];
  try {
    rows = (await db.query<MemberRow & { in_house: boolean }>(
      `SELECT id::text AS id, handle, role, status, in_house FROM swarm_members WHERE in_house OR handle IN (${handles.map((h) => `'${h}'`).join(", ")}) ORDER BY handle`,
    )).map(({ in_house, ...r }) => ({ ...r, inHouse: in_house === true }));
  } finally {
    await db.close();
  }
  const plan = planInit({ home, homeEnv, rows, load: loadCredentialFile, exists: existsSync, ...(seats ? { seats } : {}) });

  const replace = (target: string, text: string) => {
    const temp = `${target}.${process.pid}.tmp`;
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    renameSync(temp, target);
    chmodSync(target, 0o600);
  };
  if (plan.action === "write") {
    mkdirSync(dirname(plan.path), { recursive: true, mode: 0o700 });
    chmodSync(dirname(plan.path), 0o700);
    replace(plan.path, `${JSON.stringify(plan.file, null, 2)}\n`);
    loadCredentialFile(plan.path);
  }
  if (plan.action === "extend") {
    // The existing entries are carried as the file holds them; only the new ones are added.
    const raw = JSON.parse(readFileSync(plan.path, "utf8")) as { agents: Record<string, unknown>; judges: Record<string, unknown> };
    Object.assign(raw.agents, plan.additions.agents);
    Object.assign(raw.judges, plan.additions.judges);
    replace(plan.path, `${JSON.stringify(raw, null, 2)}\n`);
    loadCredentialFile(plan.path);
  }
  if (plan.action !== "refuse" && seats !== undefined) {
    writeFileSync(join(dirname(plan.path), HOUSE_SEATS_MARKER), `${JSON.stringify({ seated: houseSeatRows(rows).map((r) => r.handle), at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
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
    roster: { agents: IN_HOUSE_ROSTER.agents, judges: IN_HOUSE_ROSTER.judges },
    members: rows.filter((r) => FOUR.has(r.handle)).map((r) => ({ handle: r.handle, id: r.id, role: r.role, status: r.status })),
    houseSeats: { requested: seats !== undefined, held: houseSeatRows(rows).map((r) => r.handle), added },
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
  if (plan.action === "refuse") for (const p of plan.problems) console.error(`[credentials-init] REFUSE: ${p}`);
  return plan.action === "refuse" ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main();
