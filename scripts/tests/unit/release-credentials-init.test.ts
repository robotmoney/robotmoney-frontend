// scripts/tests/unit/release-credentials-init.test.ts — release step R6.2a
// (scripts/release/credentials-init.ts): the in-house roster's credential.json,
// scripted (D61 rule 3). Red controls: a missing member, an inactive member, a
// wrong role, an existing file with a different roster, no model key, and a run
// whose output and receipt must never carry a key, a bearer or the model key.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  IN_HOUSE_ROSTER, argumentProblems, UNBOUND_BEARER_PREFIX, buildCredentialFile, defaultCredentialPath, fileFamilyRules, houseSeatRows, parseSeatFile, planInit, planTwin, productionRun, resolveRoster, rosterDifferences, seatFileProblems, type InitPlan, type MemberRow, type SeatFile,
} from "../../release/credentials-init.ts";
import { loadCredentialFile, parseCredentialFile, rosterEntries } from "../../lib/swarm/credential-file.ts";
import { RELEASE_STEPS, stepIds } from "../../release/steps.ts";

const ROWS: MemberRow[] = [
  { id: "m-athena", handle: "athena", role: "member", status: "active" },
  { id: "m-noop", handle: "noop-analyst", role: "member", status: "active" },
  { id: "m-rm", handle: "robot-money", role: "member", status: "active" },
  { id: "m-themis", handle: "themis", role: "judge", status: "active" },
];
const IDS = { athena: "m-athena", "noop-analyst": "m-noop", "robot-money": "m-rm", themis: "m-themis" };
const MODEL_KEY = "sk-model-SECRET-123";

const input = (patch: Partial<Parameters<typeof planInit>[0]> = {}) => ({
  home: "/home/x",
  homeEnv: { host: "h", database: "d", OPENCODE_API_KEY: MODEL_KEY } as Record<string, string>,
  rows: ROWS,
  load: loadCredentialFile,
  exists: () => false,
  ...patch,
});

describe("the roster from the database", () => {
  test("the four in-house handles resolve to their member ids", () => {
    expect(resolveRoster(ROWS)).toEqual({ ids: IDS });
  });
  test("red: a missing member, an inactive member, a wrong role each refuse", () => {
    expect(resolveRoster(ROWS.filter((r) => r.handle !== "themis"))).toEqual({ problems: ["no member has handle themis"] });
    expect(resolveRoster(ROWS.map((r) => (r.handle === "athena" ? { ...r, status: "inactive" } : r)))).toEqual({ problems: ["athena is inactive, not active"] });
    expect(resolveRoster(ROWS.map((r) => (r.handle === "themis" ? { ...r, role: "member" } : r)))).toEqual({ problems: ["themis has role member, not judge"] });
  });
});

describe("the file it writes", () => {
  test("a valid credential file: the roster, fresh distinct keys, the model key, placeholder bearers", () => {
    const file = buildCredentialFile(IDS, MODEL_KEY);
    const parsed = parseCredentialFile(JSON.stringify(file), "t");
    expect(Object.keys(parsed.agents).sort()).toEqual([...IN_HOUSE_ROSTER.agents].sort());
    expect(Object.keys(parsed.judges)).toEqual(["themis"]);
    const entries = rosterEntries(parsed);
    expect(entries.map((e) => e.credential.memberId).sort()).toEqual(Object.values(IDS).sort());
    expect(new Set(entries.map((e) => e.credential.publicKeyB64)).size).toBe(4);
    for (const e of entries) {
      expect(e.credential.modelKey).toBe(MODEL_KEY);
      expect(e.credential.bearer.startsWith(UNBOUND_BEARER_PREFIX)).toBe(true);
      expect(Buffer.from(e.credential.publicKeyB64, "base64").length).toBe(32);
      expect(e.credential.privateJwk.kty).toBe("OKP");
    }
  });

  test("plan: no file yet writes at ~/.config/robotmoney/credential.json and appends RM_CREDENTIALS", () => {
    const plan = planInit(input());
    expect(plan.action).toBe("write");
    expect(plan.path).toBe(defaultCredentialPath("/home/x"));
    expect(plan.action === "write" && plan.appendEnv).toBe(true);
  });

  test("red: no OPENCODE_API_KEY and no file refuses (R6.2a must run before C07-env-rewrite)", () => {
    const plan = planInit(input({ homeEnv: { host: "h", database: "d" } }));
    expect(plan.action).toBe("refuse");
  });

  test("idempotent: an existing file with the same roster is kept, without a model key", () => {
    const dir = mkdtempSync(join(tmpdir(), "creds-"));
    const path = join(dir, "credential.json");
    writeFileSync(path, JSON.stringify(buildCredentialFile(IDS, MODEL_KEY)), { mode: 0o600 });
    const plan = planInit(input({ homeEnv: { RM_CREDENTIALS: path }, exists: () => true }));
    expect(plan).toEqual({ action: "keep", path, appendEnv: false });
  });

  test("red: an existing file with a different roster or other member ids refuses", () => {
    const dir = mkdtempSync(join(tmpdir(), "creds-"));
    const path = join(dir, "credential.json");
    const other = buildCredentialFile(IDS, MODEL_KEY);
    delete (other.agents as Record<string, unknown>)["robot-money"];
    writeFileSync(path, JSON.stringify(other), { mode: 0o600 });
    const plan = planInit(input({ homeEnv: { RM_CREDENTIALS: path }, exists: () => true }));
    expect(plan.action).toBe("refuse");
    expect(plan.action === "refuse" && plan.problems.join()).toContain("agents are [athena, noop-analyst]");
    expect(rosterDifferences(buildCredentialFile(IDS, MODEL_KEY), { ...IDS, themis: "m-other" }).join()).toContain("judges.themis names another member (its memberId is not shown), the database has m-other");
  });

  test("red: an existing file that is not JSON refuses with its path and never its unquoted model key (issue 1974)", () => {
    // Assembled at run time, so no secret scanner reads it as a key.
    const fakeKey = ["fake", "Model", "Key", "1974"].join("");
    const path = join(mkdtempSync(join(tmpdir(), "creds-")), "credential.json");
    writeFileSync(path, JSON.stringify(buildCredentialFile(IDS, fakeKey)).replace(`"${fakeKey}"`, fakeKey), { mode: 0o600 });
    const plan = planInit(input({ homeEnv: { RM_CREDENTIALS: path }, exists: () => true }));
    expect(JSON.stringify(plan)).not.toContain(fakeKey);
    expect(plan).toEqual({ action: "refuse", path, problems: [`${path} exists and does not load: ${path} is not JSON`] });
  });

  test("red: a key pasted as a memberId or an entry name is in no refusal, so in no receipt (issue 1974)", () => {
    const fakeKey = ["sk", "fake", "pasted", "1974"].join("-");
    const base = buildCredentialFile(IDS, MODEL_KEY);
    const spare = buildCredentialFile(IDS, "fake-second-key").agents.athena!;
    // `problems` is what the command prints and what its receipt holds.
    for (const [file, why] of [
      [{ ...base, judges: { themis: { ...base.judges.themis!, memberId: fakeKey } } }, "judges.themis names another member (its memberId is not shown)"],
      // On its own model key too: an unknown name is refused before the entries are grouped by key.
      [{ ...base, agents: { ...base.agents, [fakeKey]: { ...spare, memberId: "m-x" } } }, "entry 4 (name not shown)"],
      [{ ...base, agents: { ...base.agents, [fakeKey]: { ...spare, memberId: "m-x", bearer: "" } } }, "agents entry 4 (name not shown) has no usable bearer"],
    ] as const) {
      const path = onDisk(file);
      const plan = planInit(seated({ homeEnv: { RM_CREDENTIALS: path }, exists: () => true }));
      expect(plan.action).toBe("refuse");
      expect(JSON.stringify(plan)).not.toContain(fakeKey);
      expect(problemsOf(plan)).toContain(why);
      expect(problemsOf(plan)).not.toContain("different model keys");
    }
    const path = onDisk({ ...base, agents: { ...base.agents, "house-a1": { ...spare, memberId: fakeKey } } });
    const house = planInit(seated({ homeEnv: { RM_CREDENTIALS: path }, exists: () => true }));
    expect(JSON.stringify(house)).not.toContain(fakeKey);
    expect(problemsOf(house)).toContain("agents.house-a1 names another member");
  });

  test("red: RM_CREDENTIALS naming a missing file refuses; it never creates a file at a path the operator named", () => {
    expect(planInit(input({ homeEnv: { RM_CREDENTIALS: "/nowhere/c.json", OPENCODE_API_KEY: MODEL_KEY } })).action).toBe("refuse");
  });
});

describe("the step", () => {

  test("a run never prints or receipts a key, a bearer or the model key", () => {
    // Drive the pure plan and the receipt shape the script writes: the receipt
    // is built from the plan's path, the roster and the rows, never from the file.
    const dir = mkdtempSync(join(tmpdir(), "creds-run-"));
    const home = join(dir, "home");
    mkdirSync(home);
    const plan = planInit(input({ home }));
    expect(plan.action).toBe("write");
    if (plan.action !== "write") return;
    mkdirSync(join(home, ".config", "robotmoney"), { recursive: true, mode: 0o700 });
    writeFileSync(plan.path, JSON.stringify(plan.file), { mode: 0o600 });
    expect(statSync(plan.path).mode & 0o777).toBe(0o600);
    const src = readFileSync(join(import.meta.dir, "..", "..", "release", "credentials-init.ts"), "utf8");
    const printed = [...src.matchAll(/console\.(log|error)\(([^;]*)\);/g)].map((m) => m[2]).join("\n");
    expect(printed).not.toMatch(/plan\.file|modelKey\b|\.bearer|privateJwk|publicKeyB64|OPENCODE_API_KEY\]/);
    const receiptBlock = src.slice(src.indexOf("const receipt = {"), src.indexOf("mkdirSync(receiptDir"));
    expect(receiptBlock).not.toMatch(/plan\.file|homeEnv\[/);
  });
});

// ── House seats (issue 1918): `--seat-file` ─────────────────────────────────────────────────────────────────────
// Constructed test data: handles, keys and models below are labels for the pure plan, not any seat's real settings.
const FOUR_ROWS: MemberRow[] = ROWS.map((r) => ({ ...r, inHouse: true }));
const ANALYSTS = Array.from({ length: 10 }, (_, i) => `house-a${i + 1}`);
const HOUSE_ROWS: MemberRow[] = [
  ...ANALYSTS.map((h) => ({ id: `m-${h}`, handle: h, role: "member", status: "active", inHouse: true })),
  { id: "m-j1", handle: "house-j1", role: "judge", status: "active", inHouse: true },
  { id: "m-j2", handle: "house-j2", role: "judge", status: "active", inHouse: true },
];
const SIXTEEN: MemberRow[] = [...FOUR_ROWS, ...HOUSE_ROWS];
// Registry models verified for tool calling: deepseek, kimi and claude. Four, four and two analysts; J1 on claude and J2 on kimi (Themis runs deepseek).
const MODELS = ["deepseek/v4-flash", "kimi/k3", "claude/sonnet-5-6"];
const seatOf = (handle: string, model: string) => ({ model, persona: handle, dailyTokenCap: 3_000_000, takeTimeoutMs: 900_000 });
const SEATS: SeatFile = Object.fromEntries([
  ...ANALYSTS.map((h, i) => [h, seatOf(h, MODELS[i < 4 ? 0 : i < 8 ? 1 : 2]!)]),
  ["house-j1", seatOf("house-j1", MODELS[2]!)],
  ["house-j2", seatOf("house-j2", MODELS[1]!)],
]);
const seated = (patch: Partial<Parameters<typeof planInit>[0]> = {}) => input({ rows: SIXTEEN, seats: SEATS, ...patch });
const problemsOf = (plan: InitPlan) => (plan.action === "refuse" ? plan.problems.join("\n") : "");
const fourOnlyFile = () => buildCredentialFile(IDS, MODEL_KEY);
const OTHER_KEY = "sk-other-SECRET-456";
/** Write a credential file and return its path. */
function onDisk(file: unknown): string {
  const path = join(mkdtempSync(join(tmpdir(), "creds-shared-")), "credential.json");
  writeFileSync(path, JSON.stringify(file), { mode: 0o600 });
  return path;
}
/** Every model key a write or an extension would add. */
const addedKeys = (plan: InitPlan) => (plan.action === "extend" ? [...Object.values(plan.additions.agents), ...Object.values(plan.additions.judges)] : plan.action === "write" ? rosterEntries(plan.file).map((e) => e.credential) : []).map((c) => c.modelKey);

describe("house seats from a seat file", () => {
  test("a four-entry file and sixteen in-house seats gain twelve entries, each its own; the four stay byte for byte", () => {
    const dir = mkdtempSync(join(tmpdir(), "creds-house-"));
    const path = join(dir, "credential.json");
    const before = fourOnlyFile();
    writeFileSync(path, `${JSON.stringify(before, null, 2)}\n`, { mode: 0o600 });
    const plan = planInit(seated({ homeEnv: { RM_CREDENTIALS: path }, exists: () => true }));
    expect(plan.action).toBe("extend");
    if (plan.action !== "extend") return;
    expect(plan.added.sort()).toEqual([...ANALYSTS, "house-j1", "house-j2"].sort());
    const merged = parseCredentialFile(JSON.stringify({ agents: { ...before.agents, ...plan.additions.agents }, judges: { ...before.judges, ...plan.additions.judges } }), "t");
    const entries = rosterEntries(merged);
    expect(entries).toHaveLength(16);
    expect(new Set(entries.map((e) => e.credential.publicKeyB64)).size).toBe(16);
    expect(new Set(entries.map((e) => e.credential.bearer)).size).toBe(16);
    for (const [ns, names] of [["agents", IN_HOUSE_ROSTER.agents], ["judges", IN_HOUSE_ROSTER.judges]] as const) {
      for (const h of names) expect(JSON.stringify(merged[ns][h])).toBe(JSON.stringify(before[ns][h]));
    }
    for (const h of [...ANALYSTS, "house-j1", "house-j2"]) {
      const e = (h.startsWith("house-j") ? merged.judges : merged.agents)[h]!;
      const s = SEATS[h]!;
      expect(e).toMatchObject({ memberId: HOUSE_ROWS.find((r) => r.handle === h)!.id, modelKey: MODEL_KEY, model: s.model, persona: s.persona, dailyTokenCap: s.dailyTokenCap, takeTimeoutMs: s.takeTimeoutMs });
      expect(e.bearer.startsWith(UNBOUND_BEARER_PREFIX)).toBe(true);
    }
  });

  test("no file yet: one write seats the four and the twelve", () => {
    const plan = planInit(seated());
    expect(plan.action).toBe("write");
    if (plan.action !== "write") return;
    expect(rosterEntries(plan.file)).toHaveLength(16);
    expect(plan.added).toHaveLength(12);
  });

  test("a second run with the same seat file changes nothing", () => {
    const first = planInit(seated());
    if (first.action !== "write") throw new Error("expected a write");
    const dir = mkdtempSync(join(tmpdir(), "creds-house-"));
    const path = join(dir, "credential.json");
    writeFileSync(path, JSON.stringify(first.file), { mode: 0o600 });
    expect(planInit(seated({ homeEnv: { RM_CREDENTIALS: path }, exists: () => true }))).toEqual({ action: "keep", path, appendEnv: false });
  });

  test("a run after one entry is deleted rewrites that one entry only", () => {
    const first = planInit(seated());
    if (first.action !== "write") throw new Error("expected a write");
    const dir = mkdtempSync(join(tmpdir(), "creds-house-"));
    const path = join(dir, "credential.json");
    const cut = JSON.parse(JSON.stringify(first.file));
    delete cut.agents["house-a3"];
    writeFileSync(path, JSON.stringify(cut), { mode: 0o600 });
    const plan = planInit(seated({ homeEnv: { RM_CREDENTIALS: path }, exists: () => true }));
    expect(plan.action).toBe("extend");
    if (plan.action !== "extend") return;
    expect(plan.added).toEqual(["house-a3"]);
    expect(Object.keys(plan.additions.agents)).toEqual(["house-a3"]);
    expect(plan.additions.agents["house-a3"]!.publicKeyB64).not.toBe(first.file.agents["house-a3"]!.publicKeyB64);
  });

  test("with no seat file the four-seat step is unchanged, and a file that already holds house seats is kept", () => {
    expect(planInit(input({ rows: SIXTEEN })).action).toBe("write");
    const first = planInit(seated());
    if (first.action !== "write") throw new Error("expected a write");
    const dir = mkdtempSync(join(tmpdir(), "creds-house-"));
    const path = join(dir, "credential.json");
    writeFileSync(path, JSON.stringify(first.file), { mode: 0o600 });
    expect(planInit(input({ rows: SIXTEEN, homeEnv: { RM_CREDENTIALS: path }, exists: () => true }))).toEqual({ action: "keep", path, appendEnv: false });
  });

  test("an entry for a seat the database does not hold as in-house refuses", () => {
    const first = planInit(seated());
    if (first.action !== "write") throw new Error("expected a write");
    const dir = mkdtempSync(join(tmpdir(), "creds-house-"));
    const path = join(dir, "credential.json");
    writeFileSync(path, JSON.stringify(first.file), { mode: 0o600 });
    const plan = planInit(input({ rows: FOUR_ROWS, homeEnv: { RM_CREDENTIALS: path }, exists: () => true }));
    expect(plan.action).toBe("refuse");
  });
});

describe("the shared model key (issue 1974)", () => {
  test("an existing file is its own source: a different OPENCODE_API_KEY in ~/.env changes nothing", () => {
    const path = onDisk(fourOnlyFile());
    for (const extra of [{}, { OPENCODE_API_KEY: OTHER_KEY }] as Record<string, string>[]) {
      const plan = planInit(seated({ homeEnv: { RM_CREDENTIALS: path, ...extra }, exists: () => true }));
      expect(plan.action).toBe("extend");
      expect(addedKeys(plan)).toEqual(Array(12).fill(MODEL_KEY));
    }
  });
  test("no file yet: all sixteen entries carry the ~/.env key; red: with no such line it refuses", () => {
    expect(addedKeys(planInit(seated()))).toEqual(Array(16).fill(MODEL_KEY));
    const plan = planInit(seated({ homeEnv: { host: "h", database: "d" } }));
    expect(problemsOf(plan)).toContain("~/.env has no OPENCODE_API_KEY line");
  });
  test("red: a seat to add and entries that disagree refuse, naming the handles of each group and no key", () => {
    const four = fourOnlyFile();
    four.judges.themis!.modelKey = OTHER_KEY;
    const text = problemsOf(planInit(seated({ homeEnv: { RM_CREDENTIALS: onDisk(four) }, exists: () => true })));
    expect(text).toContain("carry 2 different model keys");
    expect(text).toContain("[athena, noop-analyst, robot-money] [themis]");
    expect(text).not.toContain(MODEL_KEY);
    expect(text).not.toContain(OTHER_KEY);
  });
  test("red: a house seat's own entry counts too, and a run that adds nothing keeps entries that disagree", () => {
    const first = planInit(seated());
    if (first.action !== "write") throw new Error("expected a write");
    const file = JSON.parse(JSON.stringify(first.file));
    file.agents["house-a1"].modelKey = OTHER_KEY;
    const path = onDisk(file);
    expect(planInit(seated({ homeEnv: { RM_CREDENTIALS: path }, exists: () => true }))).toEqual({ action: "keep", path, appendEnv: false });
    delete file.agents["house-a3"];
    expect(problemsOf(planInit(seated({ homeEnv: { RM_CREDENTIALS: onDisk(file) }, exists: () => true })))).toContain("[house-a1]");
  });
});

describe("red: the seat file refuses, and nothing is written", () => {
  const refuse = (seats: SeatFile, rows: MemberRow[] = SIXTEEN) => planInit(seated({ seats, rows }));
  const withSeat = (handle: string, patch: Record<string, unknown>): SeatFile => ({ ...SEATS, [handle]: { ...SEATS[handle]!, ...patch } as never });

  test("a seat file that still has modelKey refuses by handle and field, and prints no value", () => {
    expect(parseSeatFile(JSON.stringify({ evenfold: { ...seatOf("evenfold", MODELS[0]!), modelKey: OTHER_KEY } }))).toEqual({ problems: ["evenfold: modelKey is not a seat field"] });
    // Control: the same seat without it parses.
    expect(parseSeatFile(JSON.stringify({ evenfold: seatOf("evenfold", MODELS[0]!) }))).toHaveProperty("seats");
  });
  test("red: a key pasted as a field name or as a handle is never printed, by the parser or the command (issue 1974)", () => {
    const fakeKey = ["sk", "fake", "pasted", "1974"].join("-");
    const good = seatOf("evenfold", MODELS[0]!);
    const home = mkdtempSync(join(tmpdir(), "creds-pasted-"));
    writeFileSync(join(home, ".env"), "host = h\n", { mode: 0o600 });
    for (const [file, why] of [
      [{ evenfold: { ...good, [fakeKey]: "" } }, "evenfold: an unknown field (name not shown)"],
      [{ evenfold: good, [fakeKey]: "" }, "seat 2 (handle not shown): the settings are not an object"],
      [{ evenfold: good, [fakeKey]: { ...good, model: "", persona: "A B", dailyTokenCap: 0 } }, "seat 2 (handle not shown): model is missing"],
    ] as const) {
      expect(JSON.stringify(parseSeatFile(JSON.stringify(file)))).not.toContain(fakeKey);
      const path = join(home, "seats.json");
      writeFileSync(path, JSON.stringify(file), { mode: 0o600 });
      const r = Bun.spawnSync(["bun", "--no-env-file", join(import.meta.dir, "..", "..", "release", "credentials-init.ts"), "--receipt-dir", join(home, "receipts"), "--seat-file", path], { env: { PATH: process.env.PATH ?? "", HOME: home }, stdout: "pipe", stderr: "pipe" });
      const screen = `${r.stdout}${r.stderr}`;
      expect(r.exitCode).toBe(1);
      expect(screen).toContain(why);
      expect(screen).not.toContain(fakeKey);
    }
    const unheld = problemsOf(refuse({ ...SEATS, [fakeKey]: seatOf("evenfold", MODELS[0]!) }));
    expect(unheld).not.toContain(fakeKey);
    expect(unheld).toContain("seat 13 (handle not shown)");
  });
  test("an unknown, a keyless and a not tool-calling-verified model", () => {
    for (const model of ["nosuchfamily", "opencode/big-pickle", "gpt/5.4"]) {
      const plan = refuse(withSeat("house-a1", { model }));
      expect(plan.action).toBe("refuse");
      expect(problemsOf(plan)).toContain("house-a1: model is not eligible");
      expect(problemsOf(plan)).not.toContain(model);
    }
  });
  test("a seat the database holds that the file omits, and a seat the database does not hold", () => {
    const { "house-a5": _omitted, ...fewer } = SEATS;
    expect(problemsOf(refuse(fewer))).toContain("house-a5: the seat file omits a seat the database holds");
    expect(problemsOf(refuse({ ...SEATS, stranger: seatOf("stranger", MODELS[0]!) }))).toContain("seat 13 (handle not shown): the seat file names a seat the database does not hold");
  });
  test("five analysts on one family", () => {
    const plan = refuse(withSeat("house-a5", { model: "deepseek/v4-flash" }));
    expect(plan.action).toBe("refuse");
    expect(problemsOf(plan)).toContain("5 analysts run on one family (deepseek)");
  });
  test("two of J1, J2 and Themis on one family", () => {
    expect(problemsOf(refuse(withSeat("house-j1", { model: "kimi/k3" })))).toContain("run on one family (kimi)");
    // Themis runs the registry default (deepseek): J2 on deepseek collides with it.
    expect(problemsOf(refuse(withSeat("house-j2", { model: "deepseek/v4-flash" })))).toContain("run on one family (deepseek)");
  });
  test("a roster whole on deepseek/v4-flash passes everywhere, and one seat on another model brings the rules back (issue 1974)", () => {
    const one: SeatFile = Object.fromEntries(Object.entries(SEATS).map(([h, s]) => [h, { ...s, model: "deepseek/v4-flash" }]));
    const saved = process.env.RM_ENV;
    try {
      for (const env of ["stage", "prod", undefined]) {
        if (env === undefined) delete process.env.RM_ENV;
        else process.env.RM_ENV = env;
        const plan = planInit(seated({ seats: one }));
        expect(plan.action, String(env)).toBe("write");
        if (plan.action === "write") expect(fileFamilyRules(plan.file, houseSeatRows(SIXTEEN))).toBe("single-model-roster");
      }
    } finally {
      if (saved === undefined) delete process.env.RM_ENV;
      else process.env.RM_ENV = saved;
    }
    const twin = planTwin(SIXTEEN, one, MODEL_KEY);
    expect("file" in twin && fileFamilyRules(twin.file, houseSeatRows(SIXTEEN))).toBe("single-model-roster");
    // One analyst, one judge, or Themis on another model.
    for (const h of ["house-a1", "house-j1"]) {
      const mixed = { ...one, [h]: { ...one[h]!, model: "kimi/k3" } };
      expect(problemsOf(planInit(seated({ seats: mixed }))), h).toContain("analysts run on one family (deepseek)");
      expect(planTwin(SIXTEEN, mixed, MODEL_KEY), h).toHaveProperty("problems");
    }
    expect(seatFileProblems(houseSeatRows(SIXTEEN), one, {}, "kimi/k3").join("\n")).toContain("10 analysts run on one family (deepseek)");
    // A kept entry's own model counts, not what the seat file says of it.
    expect(seatFileProblems(houseSeatRows(SIXTEEN), one, { "house-a1": { model: "kimi/k3" } }).join("\n")).toContain("9 analysts run on one family (deepseek)");
    // Every other seat rule stays.
    const bad = planInit(seated({ seats: { ...one, "house-a1": { ...one["house-a1"]!, model: "deepseek/v4-pro" } } }));
    expect(problemsOf(bad)).toContain("house-a1: model is not eligible");
  });
  test("a bad cap, timeout or persona, and a file that is not an object", () => {
    expect(parseSeatFile(JSON.stringify({ evenfold: { ...seatOf("evenfold", MODELS[0]!), dailyTokenCap: 0 } }))).toEqual({ problems: ["evenfold: dailyTokenCap is not a positive integer"] });
    expect(parseSeatFile("[]")).toEqual({ problems: ["the seat file is not an object of handle to settings"] });
    expect(parseSeatFile("not json")).toEqual({ problems: ["the seat file is not JSON"] });
  });
  test("a refusal prints handles and field names, never a key or a value", () => {
    const text = problemsOf(refuse(withSeat("house-a2", { model: "nosuchfamily" })));
    expect(text).toContain("house-a2: model is not eligible");
    expect(text).not.toContain(MODEL_KEY);
    expect(text).not.toContain("nosuchfamily");
  });
});

describe("argument refusals (issue 1954)", () => {
  const run = (...a: string[]) => argumentProblems(["bun", "credentials-init.ts", ...a]);
  test("red: --twin needs an instance and a seat file, and takes neither rm_prod nor --confirm-target (issue 1960)", () => {
    expect(run("--twin").join(" ")).toMatch(/--twin needs --instance.*--twin needs --seat-file/);
    expect(run("--twin", "--instance", "rm_prod", "--seat-file", "s").join(" ")).toContain("refuses the production instance rm_prod");
    expect(run("--twin", "--instance", "t", "--seat-file", "s", "--confirm-target", "h:1/d").join(" ")).toContain("takes no --confirm-target");
    expect(run("--twin", "--instance", "t", "--seat-file", "s")).toEqual([]);
  });
  test("red: a bare --seat-file or one followed by another flag refuses", () => {
    expect(run("--receipt-dir", "d", "--seat-file")[0]).toContain("--seat-file has no value");
    expect(run("--seat-file", "--receipt-dir", "d")[0]).toContain("--seat-file has no value");
  });
  test("green: rm_stage and a real seat file pass, and no flags at all pass as today", () => {
    expect(run("--receipt-dir", "d", "--seat-file", "/h/s.json", "--instance", "rm_stage")).toEqual([]);
    expect(run("--receipt-dir", "d")).toEqual([]);
  });
});

describe("a production run (issue 1960)", () => {
  test("any one signal makes it production, and a rehearsal or unenrolled database with none is not", () => {
    expect(productionRun({ rmEnv: ["prod", undefined], identity: "production", instance: "rm_prod" })).toEqual({ production: true });
    expect(productionRun({ rmEnv: [undefined, undefined], identity: "production" })).toEqual({ production: true });
    expect(productionRun({ rmEnv: ["stage", "stage"], identity: "rehearsal", instance: "stage_target" })).toEqual({ production: false });
    expect(productionRun({ rmEnv: [undefined], identity: "missing" })).toEqual({ production: false });
  });
  test("red: signals that disagree refuse, naming both sides", () => {
    for (const s of [
      { rmEnv: ["stage"], identity: "production" },
      { rmEnv: ["prod"], identity: "rehearsal" },
      { rmEnv: ["prod"], identity: "missing" },
      { rmEnv: ["stage", "prod"], identity: "production" },
      { rmEnv: [undefined], identity: "rehearsal", instance: "rm_prod" },
      { rmEnv: ["prod"], identity: "production", instance: "stage_target" },
    ]) {
      const r = productionRun(s);
      expect("problems" in r ? r.problems.join() : "accepted", JSON.stringify(s)).toContain("the production signals disagree");
    }
  });
  test("it only extends the file ~/.env names: no file, or no RM_CREDENTIALS line, refuses", () => {
    expect(problemsOf(planInit(seated({ production: true, homeEnv: { RM_CREDENTIALS: "/nowhere/c.json", OPENCODE_API_KEY: MODEL_KEY } })))).toContain("only adds entries to an existing credential file");
    expect(problemsOf(planInit(seated({ production: true })))).toContain("names no RM_CREDENTIALS");
    // Control: the same input on stage writes the file.
    expect(planInit(seated()).action).toBe("write");
    const path = join(mkdtempSync(join(tmpdir(), "creds-prod-")), "credential.json");
    writeFileSync(path, JSON.stringify(fourOnlyFile()), { mode: 0o600 });
    const plan = planInit(seated({ production: true, homeEnv: { RM_CREDENTIALS: path }, exists: () => true }));
    expect(plan.action === "extend" && plan.added).toHaveLength(12);
  });
});

describe("the rehearsal file of a twin (issue 1960)", () => {
  const OUTSIDE: MemberRow[] = [
    { id: "m-zyfai", handle: "zyfai", role: "member", status: "active", inHouse: false },
    { id: "m-gone", handle: "gone", role: "member", status: "inactive", inHouse: false },
  ];
  test("it seats every active member: house seats with the seat file's settings, every one on the shared key", () => {
    const plan = planTwin([...SIXTEEN, ...OUTSIDE], SEATS, MODEL_KEY);
    if ("problems" in plan) throw new Error(plan.problems.join());
    expect(rosterEntries(plan.file)).toHaveLength(17);
    expect(plan.file.agents["house-a1"]).toMatchObject(SEATS["house-a1"]!);
    expect(rosterEntries(plan.file).map((e) => e.credential.modelKey)).toEqual(Array(17).fill(MODEL_KEY));
    expect(plan.file.agents.zyfai).toMatchObject({ memberId: "m-zyfai", modelKey: MODEL_KEY });
    expect(plan.file.agents.zyfai).not.toHaveProperty("persona");
    expect(plan.file.agents).not.toHaveProperty("gone");
    expect(plan.file.judges.themis).toMatchObject({ memberId: "m-themis", modelKey: MODEL_KEY });
  });
  test("red: no house seat, no shared key, and the seat file's own refusals", () => {
    const why = (p: ReturnType<typeof planTwin>) => ("problems" in p ? p.problems.join("\n") : "accepted");
    expect(why(planTwin(FOUR_ROWS, {}, MODEL_KEY))).toContain("holds no house seat; boot it with --migrate");
    expect(why(planTwin(SIXTEEN, SEATS, ""))).toContain("has no OPENCODE_API_KEY");
    expect(why(planTwin(HOUSE_ROWS, SEATS, ""))).toContain("every member of the twin runs on");
    const { "house-a5": _omitted, ...fewer } = SEATS;
    expect(why(planTwin(SIXTEEN, fewer, MODEL_KEY))).toContain("seat file: house-a5: the seat file omits a seat");
  });
});
