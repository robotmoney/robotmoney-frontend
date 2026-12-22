// The `house-seats` version check (issues 1918 and 1960), with NO model service, in two halves.
//
// The second half runs on a Postgres container of its own: the check's session query over several sessions of one UTC
// day, and the real `version-check.ts --twin` command against a recorded twin instance, its api a stub container, while
// `~/.env` names another database on the same server.
//
// The first half is the check end to end through its own reads: the database queries, the credential
// file and the receipt route, all answered from CONSTRUCTED TEST DATA, with no container and no
// database. It proves the check turns what it reads into the right exit code: a full set of three consecutive
// published sessions exits 0, and a session with one analyst's container stopped (that seat filed no take) exits
// non-zero naming the seat. That real inference fills the usage records, and that three real daily sessions pass, is
// the release's stage run (issue 1912). The take payload is the labelled constructed draft
// (scripts/tests/fixtures/house-take/constructed-draft.json), the receipt the contract's own 1.1 fixture.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCredentialFile, buildHouseEntries, defaultCredentialPath, type MemberRow, type SeatFile } from "../../release/credentials-init.ts";
import { resolveAgentModel } from "../../lib/model-registry.ts";
import type { VersionCheckContext } from "../../release/version-check.ts";
import houseSeats, { readRun } from "../../release/version-checks/v0.14.0/house-seats.ts";
import { openReadOnlyAt } from "../../release/db-read.ts";
import { dockerLabelFlags, OWNER_COMPOSE_VAR, resolveStackEnvironment, stackLabels } from "../../stack/naming.ts";
import { onTeardown } from "../support/run-scope.ts";
import { recordStack, seatHouseMembers, startRemoteDb, type Operator, type RemoteDb } from "./remote-db-harness.ts";

const root = join(import.meta.dir, "..", "..", "..");
const read = (p: string) => JSON.parse(readFileSync(join(root, p), "utf8"));
const DRAFT = read("scripts/tests/fixtures/house-take/constructed-draft.json").draft;
const RECEIPT = read("contract/src/__fixtures__/consensus-receipt.valid-1.1.json");
const M = { d: resolveAgentModel({ AGENT_MODEL: "deepseek/v4-flash" }), k: resolveAgentModel({ AGENT_MODEL: "kimi/k3" }), c: resolveAgentModel({ AGENT_MODEL: "claude/sonnet-5-6" }) };
const ANALYSTS = Array.from({ length: 10 }, (_, i) => `house-a${i + 1}`);
const DATES = ["2026-12-20", "2026-12-21", "2026-12-22"];
const sid = (d: string) => `00000000-0000-4000-8000-${d.replaceAll("-", "").padStart(12, "0")}`;
const judgeModel: Record<string, string> = { "house-j1": M.c, "house-j2": M.k, themis: M.d };
const memberId = (h: string) => `m-${h}`;

/** A host home whose credential.json seats the four predecessors and the twelve house seats with a cap each. */
function homeWithCredentials(): string {
  const home = mkdtempSync(join(tmpdir(), "house-seats-int-"));
  const rows: MemberRow[] = [
    { id: "m-athena", handle: "athena", role: "member", status: "active", inHouse: true },
    { id: "m-noop-analyst", handle: "noop-analyst", role: "member", status: "active", inHouse: true },
    { id: "m-robot-money", handle: "robot-money", role: "member", status: "active", inHouse: true },
    { id: "m-themis", handle: "themis", role: "judge", status: "active", inHouse: true },
    ...ANALYSTS.map((h) => ({ id: memberId(h), handle: h, role: "member", status: "active", inHouse: true })),
    { id: memberId("house-j1"), handle: "house-j1", role: "judge", status: "active", inHouse: true },
    { id: memberId("house-j2"), handle: "house-j2", role: "judge", status: "active", inHouse: true },
  ];
  const seat = (h: string, model: string) => ({ model, persona: h, dailyTokenCap: 3_000_000, takeTimeoutMs: 900_000 });
  const seats: SeatFile = Object.fromEntries([...ANALYSTS.map((h, i) => [h, seat(h, i < 4 ? M.d : i < 8 ? M.k : M.c)]), ["house-j1", seat("house-j1", M.c)], ["house-j2", seat("house-j2", M.k)]]);
  const four = buildCredentialFile({ athena: "m-athena", "noop-analyst": "m-noop-analyst", "robot-money": "m-robot-money", themis: "m-themis" }, "zen-shared");
  const add = buildHouseEntries(rows.filter((r) => r.handle.startsWith("house-")), seats, null, "zen-shared");
  const file = { agents: { ...four.agents, ...add.agents }, judges: { ...four.judges, ...add.judges } };
  const path = defaultCredentialPath(home);
  mkdirSync(join(home, ".config", "robotmoney"), { recursive: true });
  writeFileSync(path, JSON.stringify(file), { mode: 0o600 });
  return home;
}

/** The check's reads, answered from constructed rows. `stopped` seats file no take in the named session. */
function ctxOf(stopped: { handle: string; date: string } | null, over: { oneFamily?: boolean; args?: string[]; identity?: string } = {}): VersionCheckContext {
  const sessions = DATES.map((d) => ({ id: sid(d), date: d, state: "published", convened: `${d}T00:00:00.000000Z`, successor: null as string | null })).reverse();
  sessions.forEach((s, i) => { s.successor = sessions[i - 1]?.id ?? null; });
  const answer = (text: string): unknown[] => {
    if (text.includes("to_regclass('public.deployment_identity')")) return [{ present: true }];
    if (text.includes("FROM public.deployment_identity")) return [{ kind: over.identity ?? "rehearsal" }];
    if (text.includes("FROM swarm_members WHERE in_house")) {
      return [
        ...["athena", "noop-analyst", "robot-money"].map((h) => ({ id: memberId(h), handle: h, role: "member" })),
        ...ANALYSTS.map((h) => ({ id: memberId(h), handle: h, role: "member" })),
        ...["house-j1", "house-j2", "themis"].map((h) => ({ id: memberId(h), handle: h, role: "judge" })),
      ];
    }
    if (text.includes("FILTER (WHERE")) return DATES.map((day) => ({ day, portfolio: "1", total: "4" }));
    if (text.includes("s.convened_at >")) return [];
    if (text.includes("FROM swarm_sessions s")) return sessions;
    const session = DATES.find((d) => text.includes(sid(d)));
    if (text.includes("GROUP BY")) {
      const col = text.includes("swarm_recommendations") ? 700_000 : 400_000;
      return [...ANALYSTS, "house-j1", "house-j2"].flatMap((handle) => DATES.map((day) => ({ handle, day, tokens: String(col) }))).filter((r) => (text.includes("swarm_recommendations") ? ANALYSTS.includes(r.handle) : !ANALYSTS.includes(r.handle)));
    }
    if (text.includes("DISTINCT ON (r.member_id)")) {
      return ANALYSTS.filter((h) => !(stopped && stopped.handle === h && stopped.date === session)).map((handle, i) => ({
        handle, payload: DRAFT,
        usage: {
          model: over.oneFamily || i < 4 ? M.d : i < 8 ? M.k : M.c, totalTokens: 700_000, wallMs: 240_000, toolCalls: 12, recheck: { result: "agree" }, gate: { result: "pass", retry: false },
          fetchLog: [`https://stage.example/api/swarm/brief?session=${sid(session!)}`, "https://stage.example/api/dashboards/optimizers"],
        },
      }));
    }
    if (text.includes("AND applied")) return [{ id: "1" }];
    if (text.includes("FROM swarm_session_weighted_consensus")) return [{ rule: "reputation-weighted-v1", candidates: ["10", "11", "12"] }];
    if (text.includes("FROM swarm_judgement_scores")) {
      return ["10", "11", "12"].flatMap((judgement_id) => ANALYSTS.filter((h) => !(stopped && stopped.handle === h && stopped.date === session)).map((handle) => ({ judgement_id, handle })));
    }
    if (text.includes("judged_by_member_id")) {
      return ["house-j1", "house-j2", "themis"].map((handle, k) => ({ id: String(10 + k), handle, model: over.oneFamily ? M.d : judgeModel[handle], tokens: 400_000, wall: 120_000, tools: 4 }));
    }
    if (text.includes("FROM allocation_framework")) return [{ asof: "2026-12-01" }];
    throw new Error(`unanswered query: ${text.slice(0, 120)}`);
  };
  return {
    release: "v0.14.0", instance: "stage_target", origin: "https://stage.example", runTs: "t", args: over.args ?? [],
    db: async () => ({ target: "fixture", close: async () => {}, query: async <T>(text: string) => answer(text) as T[] }),
    http: async (path: string) => {
      if (path.startsWith("/api/swarm/sessions/") && path.includes("/consensus-receipt")) return { status: 200, text: JSON.stringify({ receipt: RECEIPT, verified: true, schemaVersion: "1.1" }) };
      return { status: 404, text: "" };
    },
  } as unknown as VersionCheckContext;
}

async function run(ctx: VersionCheckContext, rmEnv?: string) {
  const saved = process.env.HOME;
  const savedEnv = process.env.RM_ENV;
  if (rmEnv === undefined) delete process.env.RM_ENV;
  else process.env.RM_ENV = rmEnv;
  process.env.HOME = homeWithCredentials();
  try {
    return await houseSeats(ctx);
  } finally {
    process.env.HOME = saved;
    if (savedEnv === undefined) delete process.env.RM_ENV;
    else process.env.RM_ENV = savedEnv;
  }
}

describe("house-seats against recorded-shape responses, with no model service", () => {
  test("three consecutive published sessions with all twelve seats filed: exit 0, and the receipt holds the measured run", async () => {
    const r = await run(ctxOf(null));
    expect(r.problems).toEqual([]);
    const found = r.found as { sessionsFound: number; perSeat: { handle: string; suggestedDailyTokenCap: number }[] };
    expect(found.sessionsFound).toBe(3);
    expect(found.perSeat).toHaveLength(12);
    expect(found.perSeat.find((s) => s.handle === "house-a1")!.suggestedDailyTokenCap).toBe(1_050_000);
    expect(JSON.stringify(r)).not.toMatch(/bearer|privateJwk|modelKey|unbound-|zen-/);
  });

  test("one analyst's container stopped before a session: it files no take, and the check exits non-zero naming that seat", async () => {
    const r = await run(ctxOf({ handle: "house-a7", date: "2026-12-21" }));
    expect(r.problems.length).toBeGreaterThan(0);
    expect(r.problems).toContain(`house-a7 ${sid("2026-12-21")} (2026-12-21): no accepted final take`);
  });
});

describe("a one-family roster (issue 1974)", () => {
  test("passes on a twin and on RM_ENV=stage, and the receipt records the waiver", async () => {
    for (const [args, rmEnv] of [[["--twin"], undefined], [[], "stage"]] as const) {
      const r = await run(ctxOf(null, { oneFamily: true, args: [...args] }), rmEnv);
      expect(r.problems).toEqual([]);
      expect(r.found.familyRules).toBe("waived-on-stage");
    }
  });
  test("red: refused on production, with RM_ENV unset, and on a production database whatever RM_ENV says; no waiver is claimed", async () => {
    for (const [args, rmEnv, identity] of [[[], "prod", "production"], [["--twin"], "prod", "rehearsal"], [[], undefined, "rehearsal"], [["--twin"], "stage", "production"]] as const) {
      const r = await run(ctxOf(null, { oneFamily: true, args: [...args], identity }), rmEnv);
      expect(r.problems.join("\n")).toContain("10 analysts ran on the deepseek family");
      expect(r.found.familyRules).toBe("applied");
    }
  });
});

describe("on a Postgres container", () => {
  const TWIN = "house_seats_twin";
  const PROJECT = `rm_it_seats_twin_${process.pid}`;
  const SUBJECT = "robotmoney-allocation";
  const DAY = "2026-12-20";
  const uuid = (c: string) => `00000000-0000-4000-8000-${c.repeat(12)}`;
  /** Seven sessions of one UTC day in convened order: a cancelled one, four published, two later ones still in progress. */
  const RUN = [["a", "published"], ["b", "cancelled"], ["c", "published"], ["d", "published"], ["e", "published"], ["f", "judging"], ["1", "collecting"]] as const;
  const id = (c: (typeof RUN)[number][0]) => uuid(c);
  const seedSessions = (rows: readonly (readonly [string, string])[], database: string) => {
    // Inserted out of order: the order of the run is convened_at, not the row order or the id.
    const values = rows.map(([c, state], i) => `('${uuid(c)}', '${SUBJECT}', '${state}', '${DAY}T0${i}:00:00Z')`).reverse();
    db.superuser(
      `INSERT INTO swarm_subjects (id, name) VALUES ('${SUBJECT}', 'Model portfolio'), ('other', 'Other') ON CONFLICT (id) DO NOTHING;
       INSERT INTO swarm_sessions (id, subject_id, state, convened_at) VALUES ${values.join(", ")}, ('${uuid("9")}', 'other', 'published', '${DAY}T04:30:00Z');
       ${rows.slice(1).map(([c], i) => `UPDATE swarm_sessions SET successor_session_id = '${uuid(c)}' WHERE id = '${uuid(rows[i]![0])}';`).join("\n")}`,
      database,
    );
  };
  let db: RemoteDb;
  let op: Operator;
  let credentials = "";

  beforeAll(async () => {
    db = await startRemoteDb("houseseats");
    seatHouseMembers(db, "outsider");
    db.setIdentity("rehearsal");
    db.superuser("CREATE DATABASE twin TEMPLATE robotmoney;", "postgres");
    seedSessions(RUN, "twin");
    // The database ~/.env names holds another run, so a fall back to it would show.
    seedSessions([["7", "published"]], "robotmoney");
    op = db.operator("houseseats");
    recordStack(db, op, TWIN, "smoke-twin", "twin", PROJECT);
    recordStack(db, op, "stage_target", "external", "robotmoney");
    // The seat settings to read: every house seat but touchstone. HOME holds no credential file at all.
    const handles = db.superuser("SELECT handle FROM swarm_members WHERE in_house ORDER BY handle", "twin").split("\n");
    const entry = (h: string) => ({ memberId: `x-${h}`, publicKeyB64: `pub-${h}`, privateJwk: { d: `private-${h}` }, bearer: `bearer-${h}`, modelKey: `zen-${h}`, dailyTokenCap: 1_000_000 });
    credentials = join(op.root, "rehearsal.json");
    writeFileSync(credentials, JSON.stringify({ agents: Object.fromEntries(handles.filter((h) => h !== "touchstone").map((h) => [h, entry(h)])), judges: {} }), { mode: 0o600 });
    // The twin's api: the compose labels the stack record leads to, answering the consensus receipt.
    const image = /^FROM (\S+)/m.exec(readFileSync(join(root, "backend", "Dockerfile"), "utf8"))![1]!;
    const labels = dockerLabelFlags(stackLabels(resolveStackEnvironment(process.env), PROJECT, process.env[OWNER_COMPOSE_VAR]));
    onTeardown(() => { Bun.spawnSync(["docker", "rm", "-f", "-v", `${PROJECT}-api-1`]); });
    const serve = `Bun.serve({ port: 8787, hostname: "0.0.0.0", fetch: () => Response.json({ receipt: { schema_version: "from-the-twin" }, verified: true }) }); await new Promise(() => {});`;
    const run = Bun.spawnSync(["docker", "run", "-d", ...labels, "--name", `${PROJECT}-api-1`, "--label", `com.docker.compose.project=${PROJECT}`, "--label", "com.docker.compose.service=api", "-p", "127.0.0.1::8787", image, "bun", "-e", serve]);
    if (run.exitCode !== 0) throw new Error(`the stub api did not start: ${run.stderr}`);
    const port = Bun.spawnSync(["docker", "port", `${PROJECT}-api-1`, "8787/tcp"]).stdout.toString().trim().split(":").at(-1);
    for (let i = 0; ; i += 1) {
      const up = await fetch(`http://127.0.0.1:${port}/`).then((x) => x.ok, () => false);
      if (up) break;
      if (i > 60) throw new Error("the stub api never answered");
      await Bun.sleep(500);
    }
  }, 300_000);

  afterAll(() => {
    Bun.spawnSync(["docker", "rm", "-f", "-v", `${PROJECT}-api-1`]);
    db?.close();
  });

  const check = async (...args: string[]) => {
    const receiptDir = mkdtempSync(join(op.root, "..", "receipts-"));
    const child = Bun.spawn(["bun", "--no-env-file", "scripts/release/version-check.ts", "--release", "v0.14.0", "--check", "house-seats", "--run", "t", "--receipt-dir", receiptDir, ...args], { cwd: root, env: op.env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const file = join(receiptDir, "version-check-house-seats.json");
    const receipt = existsSync(file) ? readFileSync(file, "utf8") : null;
    for (const secret of [...Object.values(db.passwords), "zen-", "bearer-", "private-"]) expect(`${out}${err}${receipt}`).not.toContain(secret);
    return { code, err, receipt: receipt === null ? null : (JSON.parse(receipt) as { found: any; problems: string[] }) };
  };

  test("the session query returns the last N sessions up to the newest published one, in convened order, and the newer ones apart", async () => {
    const reader = await openReadOnlyAt(`postgres://rm_readonly:${db.passwords.rm_readonly}@${db.host}:${db.port}/twin?sslmode=disable`);
    try {
      const { graded, newer } = await readRun(reader, 3);
      expect(graded.map((s) => [s.id, s.state, s.date])).toEqual([[id("c"), "published", DAY], [id("d"), "published", DAY], [id("e"), "published", DAY]]);
      expect(graded.map((s) => s.successorId)).toEqual([id("d"), id("e"), id("f")]);
      expect(graded[0]!.convenedAt).toBe(`${DAY}T02:00:00.000000Z`);
      expect(newer.map((s) => [s.id, s.state])).toEqual([[id("f"), "judging"], [id("1"), "collecting"]]);
      // A cancelled session inside the run is part of it, never stepped over.
      expect((await readRun(reader, 5)).graded.map((s) => s.state)).toEqual(["published", "cancelled", "published", "published", "published"]);
    } finally {
      await reader.close();
    }
  }, 60_000);

  test("--twin reads the named instance's twin and the --credentials file, while ~/.env names another database", async () => {
    const r = await check("--instance", TWIN, "--twin", "--credentials", credentials);
    expect(r.err).not.toContain("could not run");
    expect(r.receipt!.found.sessions.map((s: { id: string }) => s.id)).toEqual([id("c"), id("d"), id("e")]);
    expect(r.receipt!.found.newerNotGraded.map((s: { id: string }) => s.id)).toEqual([id("f"), id("1")]);
    expect(r.receipt!.found.sessionsByDay).toEqual([{ day: DAY, modelPortfolio: 7, allSubjects: 8 }]);
    // The database: 0151's seats, which filed nothing here. The file: only touchstone has no cap in it. The api: the stub's receipt.
    expect(r.code).toBe(1);
    expect(r.receipt!.problems).toContain(`evenfold ${id("d")} (${DAY}): no accepted final take`);
    expect(r.receipt!.problems.filter((p) => p.includes("dailyTokenCap"))).toEqual(["touchstone: credential.json holds no dailyTokenCap for the seat"]);
    expect(r.receipt!.problems).toContain(`session ${id("e")} (${DAY}): the receipt is schema "from-the-twin", not 1.1`);
  }, 120_000);

  test("red: an instance that is not a twin, an unknown one, and --twin with no --credentials each refuse and write no receipt", async () => {
    for (const [args, why] of [
      [["--instance", "stage_target", "--twin", "--credentials", credentials], "instance stage_target's stack is not a smoke twin"],
      [["--instance", "nowhere", "--twin", "--credentials", credentials], "`nowhere` has no state"],
      [["--instance", TWIN, "--twin"], "--twin needs it"],
    ] as const) {
      const r = await check(...args);
      expect(r.code, why).toBe(2);
      expect(r.err).toContain(why);
      expect(r.receipt).toBeNull();
    }
  }, 120_000);
});
