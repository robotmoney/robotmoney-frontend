// `credentials-init` on a twin and on production (issue 1960), as the operator runs it: the real command as a child
// process, against a Postgres container that holds migration 0151's seats. Every key here is fake, no model is called and
// no real host is read: HOME and the state root are temporary directories.
//
// One server holds two databases. `robotmoney` is enrolled `production` and is what `~/.env` names. `twin` is enrolled
// `rehearsal` and is what the recorded twin instance names. Each holds an outside member the other lacks, so a file built
// from the wrong one shows.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { INFERENCE_KEY_ENV } from "../../agent/participant/take-runner.ts";
import { renderParticipantServices } from "../../lib/participant-compose.ts";
import { loadCredentialFile, planParticipants, rosterEntries, type CredentialFile } from "../../lib/swarm/credential-file.ts";
import { writeSpoofGeneration } from "../../lib/swarm/spoof-keys.ts";
import { buildCredentialFile, HOUSE_SEATS_MARKER, REHEARSAL_CREDENTIAL_FILE, UNBOUND_BEARER_PREFIX, type SeatFile } from "../../release/credentials-init.ts";
import { recordStack, repoRoot, seatHouseMembers, startRemoteDb, type Operator, type RemoteDb } from "./remote-db-harness.ts";

const TWIN = "house_seats_twin";
/** The process environment's key: a twin runs on it, and a host with a credential file ignores it. */
const SHARED_KEY = "fake-shared-model-key";
/** The key the host's own file already carries. */
const HOST_KEY = "fake-host-model-key";
const OLD_SEAT_KEY = "fake-old-seat-file-key";
const ANALYSTS = ["evenfold", "steadyhand", "ballast", "emberline", "stillwater", "curvewright", "hardcap", "ironoak", "dripfeed", "blazewick"];
const HOUSE = [...ANALYSTS, "ledgerlaw", "touchstone"];
const MODELS = ["deepseek/v4-flash", "kimi/k3", "claude/sonnet-5-6"];
// Themis runs deepseek, so the persona judges run claude and kimi. Each seat's settings are its own.
const SEATS: SeatFile = Object.fromEntries(HOUSE.map((h, i) => [h, {
  model: MODELS[h === "ledgerlaw" ? 2 : h === "touchstone" ? 1 : i < 4 ? 0 : i < 8 ? 1 : 2]!, persona: h, dailyTokenCap: 12_000_000 + i, takeTimeoutMs: 900_000 + i,
}]));

let db: RemoteDb;
let op: Operator;
let twinDir = "";
let seatFile = "";
let credentialPath = "";
let fourText = "";
const homeEnvPath = () => join(op.home, ".env");
const markerPath = () => join(dirname(credentialPath), HOUSE_SEATS_MARKER);
const target = () => `${db.host}:${db.port}/${db.database}`;

beforeAll(async () => {
  db = await startRemoteDb("seatcreds");
  db.setIdentity("rehearsal");
  db.superuser("CREATE DATABASE twin TEMPLATE robotmoney;", "postgres");
  seatHouseMembers(db, "outside-prod");
  seatHouseMembers(db, "outside-twin", "twin");
  db.superuser("INSERT INTO swarm_members (id, handle, name, status, role) VALUES ('m-left', 'left', 'left', 'inactive', 'member')", "twin");
  db.setIdentity("production");
  op = db.operator("seatcreds");
  credentialPath = join(op.home, "robotmoney", "credential.json");
  writeFileSync(homeEnvPath(), `${readFileSync(homeEnvPath(), "utf8")}RM_CREDENTIALS=${credentialPath}\n`);
  twinDir = recordStack(db, op, TWIN, "smoke-twin", "twin");
  recordStack(db, op, "stage_target", "external", "robotmoney");
  seatFile = join(op.home, "house-seats.json");
  writeFileSync(seatFile, JSON.stringify(SEATS), { mode: 0o600 });
  // The file the host already holds: the four, each with a real-looking bearer.
  const four = buildCredentialFile({ athena: "m-athena", "noop-analyst": "m-noop-analyst", "robot-money": "m-robot-money", themis: "m-themis" }, HOST_KEY);
  for (const [h, e] of [...Object.entries(four.agents), ...Object.entries(four.judges)]) e.bearer = `fake-host-bearer-${h}`;
  fourText = JSON.stringify(four);
}, 300_000);
afterAll(() => db?.close());

beforeEach(() => {
  mkdirSync(dirname(credentialPath), { recursive: true });
  writeFileSync(credentialPath, fourText, { mode: 0o600 });
  rmSync(markerPath(), { force: true });
});

/** The host's own files: what a refusal, and every twin run, must leave as they are. */
const hostFiles = () => ({
  credential: existsSync(credentialPath) ? readFileSync(credentialPath, "utf8") : null,
  env: readFileSync(homeEnvPath(), "utf8"),
  marker: existsSync(markerPath()) ? readFileSync(markerPath(), "utf8") : null,
});

const secretsOf = (file: CredentialFile): string[] => rosterEntries(file).flatMap((e) => [e.credential.modelKey, e.credential.bearer, String(e.credential.privateJwk.d)]);

/** Run the command; hold its output and its receipt free of every secret this run could know. */
async function init(args: readonly string[], env: Record<string, string> = {}) {
  const receiptDir = mkdtempSync(join(op.home, "receipts-"));
  const child = Bun.spawn(["bun", "--no-env-file", "scripts/release/credentials-init.ts", "--receipt-dir", receiptDir, ...args], { cwd: repoRoot, env: { ...op.env, OPENCODE_API_KEY: SHARED_KEY, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const receipts = readdirSync(receiptDir).map((f) => readFileSync(join(receiptDir, f), "utf8")).join("\n");
  const files = [credentialPath, join(twinDir, REHEARSAL_CREDENTIAL_FILE)].filter((f) => existsSync(f)).flatMap((f) => secretsOf(loadCredentialFile(f)));
  const secrets = [...Object.values(db.passwords), SHARED_KEY, HOST_KEY, OLD_SEAT_KEY, ...files];
  for (const s of secrets) expect(`${out}${err}${receipts}`.includes(s), "a secret in the output or the receipt").toBe(false);
  return { code, screen: out + err, receipts };
}

describe("--twin", () => {
  const twinArgs = () => ["--twin", "--instance", TWIN, "--seat-file", seatFile];

  test("writes a 0600 file seating every active member of the twin, and leaves the host's own files as they were", async () => {
    const before = hostFiles();
    const r = await init(twinArgs());
    expect(r.code, r.screen).toBe(0);
    expect(hostFiles()).toEqual(before);
    const path = join(twinDir, REHEARSAL_CREDENTIAL_FILE);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const file = loadCredentialFile(path);
    const seated = rosterEntries(file).map((e) => `${e.credential.memberId} ${e.name} ${e.kind === "judge" ? "judge" : "member"}`).sort();
    expect(seated).toEqual(db.superuser("SELECT id || ' ' || handle || ' ' || role FROM swarm_members WHERE status = 'active'", "twin").split("\n").sort());
    expect(seated).toHaveLength(17);
    for (const h of HOUSE) expect((file.agents[h] ?? file.judges[h])!, h).toMatchObject({ ...SEATS[h]!, modelKey: SHARED_KEY });
    for (const h of ["athena", "noop-analyst", "robot-money", "outside-twin", "themis"]) {
      const e = (file.agents[h] ?? file.judges[h])!;
      expect(e.modelKey, h).toBe(SHARED_KEY);
      expect(e.bearer.startsWith(UNBOUND_BEARER_PREFIX), h).toBe(true);
      expect(e, h).not.toHaveProperty("persona");
    }
  }, 120_000);

  test("rendered with a spoof generation, each house seat keeps the shared model key and its own settings, and takes the spoofed identity and bearer", async () => {
    expect((await init(twinArgs())).code).toBe(0);
    const path = join(twinDir, REHEARSAL_CREDENTIAL_FILE);
    const file = loadCredentialFile(path);
    const generation = writeSpoofGeneration(rosterEntries(file).map((e) => ({ name: e.name, memberId: e.credential.memberId })), op.root, TWIN);
    const plan = planParticipants({ configured: true, path, origin: "flag" }, [], loadCredentialFile, { spoofState: { stateRoot: op.root, instance: TWIN } });
    const rendered = renderParticipantServices(plan.start, { instance: TWIN, envDir: join(twinDir, "participants"), apiUrl: "http://api:8787", inference: { wireId: "deepseek-v4.1-flash", baseUrl: "https://zen.invalid/v1" }, image: "img" });
    expect(rendered.refused).toEqual([]);
    expect(rendered.services).toHaveLength(17);
    const envOf = (h: string) => {
      const service = rendered.services.find((s) => s.name === h)!.service;
      const text = rendered.envFiles[rendered.compose.services[service]!.env_file[0]!]!;
      return Object.fromEntries([...text.matchAll(/^([A-Z0-9_]+)='(.*)'$/gm)].map((m) => [m[1]!, m[2]!]));
    };
    for (const h of HOUSE) {
      const env = envOf(h);
      const s = SEATS[h]!;
      expect(env, h).toMatchObject({ AGENT_MODEL: s.model, RM_PERSONA: s.persona, RM_DAILY_TOKEN_CAP: String(s.dailyTokenCap), RM_TAKE_TIMEOUT_MS: String(s.takeTimeoutMs) });
      // The egress proxy holds a house seat's key; its own container holds none (issue 1974).
      expect(INFERENCE_KEY_ENV in env, h).toBe(false);
      expect(JSON.stringify(env), h).not.toContain(SHARED_KEY);
      const spoofed = Object.values(generation.members).find((m) => m.name === h)!;
      expect(env.RM_MEMBER_TOKEN, h).toBe(spoofed.bearer);
      expect(JSON.parse(env.RM_MEMBER_IDENTITY!), h).toEqual(JSON.parse(JSON.stringify(spoofed.identity)));
      expect(spoofed.bearer, h).not.toBe((file.agents[h] ?? file.judges[h])!.bearer);
    }
  }, 120_000);

  test("red: RM_ENV=prod, a stack that is not a twin, a database enrolled production and a bad seat file each refuse and write nothing", async () => {
    const path = join(twinDir, REHEARSAL_CREDENTIAL_FILE);
    rmSync(path, { force: true });
    recordStack(db, op, "mislabelled_twin", "smoke-twin", "robotmoney");
    const { evenfold: _omitted, ...fewer } = SEATS;
    const bad = join(op.home, "bad-seats.json");
    writeFileSync(bad, JSON.stringify(fewer), { mode: 0o600 });
    const before = hostFiles();
    for (const [args, env, why] of [
      [twinArgs(), { RM_ENV: "prod" }, "RM_ENV is prod"],
      [["--twin", "--instance", "stage_target", "--seat-file", seatFile], {}, "stack is not a smoke twin"],
      [["--twin", "--instance", "mislabelled_twin", "--seat-file", seatFile], {}, "enrolled production"],
      [["--twin", "--instance", TWIN, "--seat-file", bad], {}, "evenfold: the seat file omits a seat"],
      [twinArgs(), { OPENCODE_API_KEY: "" }, "has no OPENCODE_API_KEY"],
      [twinArgs(), { RM_CREDENTIALS: path }, "never writes the file it names"],
    ] as const) {
      const r = await init(args, env);
      expect(r.code, why).toBe(1);
      expect(r.screen).toContain(why);
      expect(existsSync(path), why).toBe(false);
    }
    expect(hostFiles()).toEqual(before);
  }, 180_000);
});

describe("against a database enrolled production", () => {
  const run = (extra: readonly string[], env: Record<string, string> = {}) => init(["--seat-file", seatFile, ...extra], env);
  const PROD = { RM_ENV: "prod" };

  test("red: no --confirm-target or a wrong one refuses and changes nothing, with and without --instance", async () => {
    const before = hostFiles();
    for (const instance of [[], ["--instance", "rm_prod"]]) {
      for (const env of [{}, PROD]) {
        for (const [confirm, why] of [
          [[], "no --confirm-target was given"],
          [["--confirm-target", `${db.host}:${db.port}/other`], "does not name the target"],
          [["--confirm-target"], "does not name the target"],
        ] as const) {
          const r = await run([...instance, ...confirm], env);
          expect(r.code, r.screen).toBe(1);
          expect(r.screen).toContain(why);
          expect(hostFiles()).toEqual(before);
        }
      }
    }
  }, 240_000);

  test("the exact target adds the twelve house seats, keeps every existing entry's values, and a second run changes nothing", async () => {
    const env = hostFiles().env;
    const args = ["--instance", "rm_prod", "--confirm-target", target()];
    const r = await run(args, PROD);
    expect(r.code, r.screen).toBe(0);
    const after = loadCredentialFile(credentialPath);
    const before = JSON.parse(fourText) as CredentialFile;
    for (const ns of ["agents", "judges"] as const) for (const [h, e] of Object.entries(before[ns])) expect(after[ns][h], h).toEqual(e);
    expect(rosterEntries(after).map((e) => e.name).sort()).toEqual([...Object.keys(before.agents), "themis", ...HOUSE].sort());
    // Each new entry carries the file's own key, not the different one in the process environment.
    for (const h of HOUSE) expect((after.agents[h] ?? after.judges[h])!, h).toMatchObject({ ...SEATS[h]!, modelKey: HOST_KEY });
    const entries = rosterEntries(after).map((e) => e.credential);
    expect(entries.map((e) => e.modelKey)).toEqual(Array(16).fill(HOST_KEY));
    expect(new Set(entries.map((e) => e.publicKeyB64)).size).toBe(16);
    expect(new Set(entries.map((e) => e.bearer)).size).toBe(16);
    expect(statSync(credentialPath).mode & 0o777).toBe(0o600);
    const first = hostFiles();
    expect(first.env).toBe(env);
    expect(JSON.parse(first.marker!).seated.sort()).toEqual([...HOUSE].sort());
    const again = await run(args, PROD);
    expect(again.code, again.screen).toBe(0);
    expect(hostFiles()).toEqual(first);
  }, 120_000);

  test("a different OPENCODE_API_KEY line in ~/.env changes nothing: the file's own key still seats the twelve", async () => {
    const env = readFileSync(homeEnvPath(), "utf8");
    writeFileSync(homeEnvPath(), `${env}OPENCODE_API_KEY=${OLD_SEAT_KEY}\n`);
    try {
      const r = await run(["--instance", "rm_prod", "--confirm-target", target()], PROD);
      expect(r.code, r.screen).toBe(0);
      expect(rosterEntries(loadCredentialFile(credentialPath)).map((e) => e.credential.modelKey)).toEqual(Array(16).fill(HOST_KEY));
    } finally {
      writeFileSync(homeEnvPath(), env);
    }
  }, 120_000);

  test("red: entries that disagree on the model key, and an old seat file with modelKey, each refuse by name and leave the host files", async () => {
    const args = ["--instance", "rm_prod", "--confirm-target", target()];
    const split = JSON.parse(fourText) as CredentialFile;
    split.judges.themis!.modelKey = "fake-second-host-key";
    writeFileSync(credentialPath, JSON.stringify(split), { mode: 0o600 });
    const before = hostFiles();
    const r = await run(args, PROD);
    expect(r.code).toBe(1);
    expect(r.screen).toContain("[athena, noop-analyst, robot-money] [themis]");
    expect(hostFiles()).toEqual(before);

    writeFileSync(credentialPath, fourText, { mode: 0o600 });
    const whole = hostFiles();
    const old = join(op.home, "old-seats.json");
    writeFileSync(old, JSON.stringify({ ...SEATS, evenfold: { ...SEATS.evenfold!, modelKey: OLD_SEAT_KEY } }), { mode: 0o600 });
    const o = await init(["--seat-file", old, ...args], PROD);
    expect(o.code).toBe(1);
    expect(o.screen).toContain("evenfold: modelKey is not a seat field");
    expect(hostFiles()).toEqual(whole);
    // Control: the same file with one key, and the seat file without the field, seats the twelve.
    expect((await run(args, PROD)).code).toBe(0);
  }, 120_000);

  test("red: a key pasted as a memberId or an entry name is in neither the output nor the refusal's receipt (issue 1974)", async () => {
    const fakeKey = ["sk", "fake", "pasted", "1974"].join("-");
    const four = JSON.parse(fourText) as CredentialFile;
    const spare = loadCredentialFile(credentialPath).agents.athena!;
    for (const [file, why] of [
      [{ ...four, judges: { themis: { ...four.judges.themis!, memberId: fakeKey } } }, "judges.themis names another member"],
      [{ agents: { "robot-money": four.agents["robot-money"]!, "noop-analyst": four.agents["noop-analyst"]!, [fakeKey]: spare }, judges: four.judges }, "entry 3 (name not shown)"],
    ] as const) {
      writeFileSync(credentialPath, JSON.stringify(file), { mode: 0o600 });
      const r = await run(["--instance", "rm_prod", "--confirm-target", target()], PROD);
      expect(r.code).toBe(1);
      expect(r.screen).toContain(why);
      expect(r.receipts).toContain(why);
      expect((r.screen + r.receipts).includes(fakeKey), "the pasted key in the output or the receipt").toBe(false);
    }
  }, 120_000);

  test("red: no credential file, and production signals that disagree, refuse even with the exact target", async () => {
    const before = hostFiles();
    for (const [args, env] of [
      [["--instance", "rm_prod"], { RM_ENV: "stage" }],
      [["--instance", "stage_target"], PROD],
      [["--instance", "stage_target"], {}],
    ] as const) {
      const r = await run([...args, "--confirm-target", target()], env);
      expect(r.code).toBe(1);
      expect(r.screen).toContain("the production signals disagree");
      expect(hostFiles()).toEqual(before);
    }
    rmSync(credentialPath);
    const r = await run(["--instance", "rm_prod", "--confirm-target", target()], PROD);
    expect(r.code).toBe(1);
    expect(r.screen).toContain("only adds entries to an existing credential file");
    expect(hostFiles()).toEqual({ ...before, credential: null });
  }, 120_000);

  test("a seat file whole on deepseek/v4-flash is seated on production, on stage and with RM_ENV unset, the receipt names the rule, and one other model is refused", async () => {
    const all = Object.fromEntries(Object.entries(SEATS).map(([h, s]) => [h, { ...s, model: "deepseek/v4-flash" }]));
    const one = join(op.home, "one-model.json");
    const mixed = join(op.home, "one-model-but-one.json");
    writeFileSync(one, JSON.stringify(all), { mode: 0o600 });
    writeFileSync(mixed, JSON.stringify(Object.fromEntries(Object.entries(all).map(([h, s], i) => [h, i === 0 ? { ...s, model: "kimi/k3" } : s]))), { mode: 0o600 });
    const before = hostFiles();
    const prod = await init(["--seat-file", mixed, "--instance", "rm_prod", "--confirm-target", target()], PROD);
    expect(prod.code).toBe(1);
    expect(prod.screen).toContain("analysts run on one family");
    expect(JSON.parse(prod.receipts)).not.toHaveProperty("familyRules");
    expect(hostFiles()).toEqual(before);
    const seated = await init(["--seat-file", one, "--instance", "rm_prod", "--confirm-target", target()], PROD);
    expect(seated.code, seated.screen).toBe(0);
    expect(JSON.parse(seated.receipts).familyRules).toBe("single-model-roster");
    db.setIdentity("rehearsal");
    try {
      for (const env of [{}, { RM_ENV: "stage" }] as Record<string, string>[]) {
        const r = await init(["--seat-file", one, "--instance", "stage_target"], env);
        expect(r.code, r.screen).toBe(0);
        expect(JSON.parse(r.receipts).familyRules).toBe("single-model-roster");
      }
    } finally {
      db.setIdentity("production");
    }
  }, 120_000);

  test("a database enrolled rehearsal needs no confirmation, and one that is given must match", async () => {
    db.setIdentity("rehearsal");
    try {
      const wrong = await run(["--instance", "stage_target", "--confirm-target", "elsewhere:5432/other"], { RM_ENV: "stage" });
      expect(wrong.code).toBe(1);
      expect(hostFiles().marker).toBeNull();
      expect((await run(["--instance", "stage_target"], { RM_ENV: "stage" })).code).toBe(0);
      expect((await run(["--instance", "stage_target", "--confirm-target", target()], { RM_ENV: "stage" })).code).toBe(0);
      expect(rosterEntries(loadCredentialFile(credentialPath))).toHaveLength(16);
    } finally {
      db.setIdentity("production");
    }
  }, 120_000);
});
