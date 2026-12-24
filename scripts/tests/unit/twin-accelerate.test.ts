// `bun run twin:accelerate` (standing check SR.9): a stage twin's subjects on a short
// epoch grid through the admin API, the open windows pulled in, the scheduler rebuilt.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { houseSeatTimeouts, renderParticipantServices, writeParticipantFiles } from "../../lib/participant-compose.ts";
import type { RosterEntry } from "../../lib/swarm/credential-file.ts";
import { DEFAULT_EPOCH_SECONDS, judgingFor, MIN_EPOCH_SECONDS, minimumFor, parseArgs, planCloses, refusal, RETIME_SQL, retimeArgv } from "../../twin-accelerate.ts";

describe("arguments", () => {
  test("default epoch, explicit epoch and judging", () => {
    expect(parseArgs([])).toEqual({ epoch: DEFAULT_EPOCH_SECONDS, judging: null });
    expect(parseArgs(["--epoch", "600", "--judging", "300"])).toEqual({ epoch: 600, judging: 300 });
  });
  test("refuses a missing, fractional or too-short value", () => {
    expect(parseArgs(["--epoch"])).toHaveProperty("error");
    expect(parseArgs(["--epoch", "9.5"])).toHaveProperty("error");
    expect(parseArgs(["--epoch", String(MIN_EPOCH_SECONDS - 1)])).toHaveProperty("error");
    expect(parseArgs(["--judging", "30"])).toHaveProperty("error");
  });
});

// Issue 1960: the instance's own rendered seats set the shortest epoch and judging time.
describe("the minimum from the house seats' take timeouts", () => {
  const entry = (kind: "agent" | "judge", name: string, seat: { persona?: string; takeTimeoutMs?: number }): RosterEntry => ({
    kind, name,
    credential: { memberId: `m-${name}`, publicKeyB64: `pub-${name}`, privateJwk: { kty: "OKP", d: `private-${name}` }, bearer: `bearer-${name}`, modelKey: `zen-${name}`, ...seat },
  });
  /** The timeouts read back from a real render of `entries`, as the participants phase writes it. */
  const timeoutsOf = (entries: RosterEntry[]) => {
    const dir = mkdtempSync(join(tmpdir(), "twin-acc-"));
    try {
      const overlay = join(dir, "participants.json");
      const rendered = renderParticipantServices(entries, { instance: "t", envDir: join(dir, "participants"), apiUrl: "http://api:8787", inference: { wireId: "deepseek-v4.1-flash", baseUrl: "https://zen.example/v1" }, image: "img" });
      writeParticipantFiles(rendered, join(dir, "participants"), overlay);
      return houseSeatTimeouts(overlay);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const SEATED = [
    entry("agent", "athena", { takeTimeoutMs: 5_000_000 }),
    entry("agent", "evenfold", { persona: "evenfold", takeTimeoutMs: 600_000 }),
    entry("agent", "hardcap", { persona: "hardcap", takeTimeoutMs: 900_000 }),
    entry("judge", "ledgerlaw", { persona: "ledgerlaw", takeTimeoutMs: 900_000 }),
    entry("judge", "themis", {}),
  ];

  test("900000 ms timeouts: at least 1920 s of epoch and 1020 s of judging, with no flag", () => {
    // athena names no persona, so its timeout does not count.
    expect(timeoutsOf(SEATED)).toEqual({ analystMs: 900_000, judgeMs: 900_000, analysts: 2, judges: 1 });
    const minimum = minimumFor(timeoutsOf(SEATED));
    expect(minimum).toEqual({ epoch: 1920, judging: 1020 });
    const args = parseArgs([], minimum);
    if ("error" in args) throw new Error(args.error);
    expect(args).toEqual({ epoch: 1920, judging: null });
    expect(judgingFor(args, minimum, 900)).toBe(1020);
    expect(judgingFor(args, minimum, null)).toBe(1020);
    // The larger of today's value and the minimum.
    expect(judgingFor(args, minimum, 3600)).toBe(3600);
    expect(parseArgs([], { epoch: 420, judging: 180 })).toEqual({ epoch: DEFAULT_EPOCH_SECONDS, judging: null });
  });
  // Issue 1974: four slots, two of them the judges', so ten analysts run in five waves.
  test("the v0.14.0 roster of ten analysts and two judges: five analyst waves, one judge wave", () => {
    const seats = [...Array.from({ length: 10 }, (_, i) => entry("agent", `a${i}`, { persona: "evenfold", takeTimeoutMs: 900_000 })), entry("judge", "ledgerlaw", { persona: "ledgerlaw", takeTimeoutMs: 900_000 }), entry("judge", "touchstone", { persona: "touchstone", takeTimeoutMs: 900_000 })];
    expect(minimumFor(timeoutsOf(seats))).toEqual({ epoch: 5 * 2 * 900 + 120, judging: 900 + 120 });
  });
  test("red: a shorter --epoch or --judging refuses, naming the minimum; the minimum itself passes", () => {
    const minimum = { epoch: 1920, judging: 1020 };
    expect((parseArgs(["--epoch", "1919"], minimum) as { error: string }).error).toContain("under 1920 s");
    expect((parseArgs(["--judging", "1019"], minimum) as { error: string }).error).toContain("under 1020 s");
    expect(parseArgs(["--epoch", "1920", "--judging", "1020"], minimum)).toEqual({ epoch: 1920, judging: 1020 });
  });
  test("no house seat, or no participants overlay, behaves as today", () => {
    const none = timeoutsOf([SEATED[0]!, SEATED[4]!]);
    expect(none).toEqual({ analystMs: null, judgeMs: null, analysts: 0, judges: 0 });
    expect(houseSeatTimeouts("/nowhere/participants.json")).toEqual(none);
    const minimum = minimumFor(none);
    const args = parseArgs([], minimum);
    expect(args).toEqual({ epoch: DEFAULT_EPOCH_SECONDS, judging: null });
    expect(judgingFor(args as { epoch: number; judging: null }, minimum, 900)).toBeNull();
    expect(parseArgs(["--epoch", "300", "--judging", "60"], minimum)).toEqual({ epoch: 300, judging: 60 });
  });
  test("a seat with no timeout of its own runs its participant's default", () => {
    expect(timeoutsOf([entry("agent", "evenfold", { persona: "evenfold" }), entry("judge", "ledgerlaw", { persona: "ledgerlaw" })])).toEqual({ analystMs: 600_000, judgeMs: 780_000, analysts: 1, judges: 1 });
    const src = (f: string) => readFileSync(join(import.meta.dir, "..", "..", "agent", "participant", f), "utf8");
    expect(src("main.ts")).toContain("positiveInt(env.RM_TAKE_TIMEOUT_MS, 600_000)");
    expect(src("judge-client.ts")).toContain("timeout > 0 ? timeout : DEFAULT_JUDGE_TIMEOUT_MS");
  });
});

describe("the plan", () => {
  test("subjects spread across one epoch, the first after E/n", () => {
    const now = Date.parse("2026-10-07T00:00:00Z");
    const plan = planCloses(now, 900, ["a", "b", "c", "d"]);
    expect(plan.map((p) => (p.closeMs - now) / 1000)).toEqual([225, 450, 675, 900]);
    expect(plan.map((p) => p.subjectId)).toEqual(["a", "b", "c", "d"]);
  });
  test("with house seats the first window is a whole minimum epoch too", () => {
    const plan = planCloses(0, 1920, ["a", "b", "c", "d"], 1920);
    expect(plan.map((p) => p.closeMs / 1000)).toEqual([1920, 2400, 2880, 3360]);
  });
  test("the re-time only moves a collecting window of that subject EARLIER, with psql variables", () => {
    expect(RETIME_SQL).toContain("state = 'collecting'");
    expect(RETIME_SQL).toContain("subject_id = :'sid'");
    expect(RETIME_SQL).toContain("window_closes_at > :'close'::timestamptz");
  });
  test("the SQL reaches psql on stdin, where :'var' is substituted (never through -c)", () => {
    const argv = retimeArgv("twin", "2026-10-07T00:00:00.000Z", "vault");
    expect(argv).not.toContain("-c");
    expect(argv.slice(-2)).toEqual(["-f", "-"]);
    expect(argv.slice(0, 3)).toEqual(["docker", "exec", "-i"]);
    expect(argv).toContain("close=2026-10-07T00:00:00.000Z");
    expect(argv).toContain("sid=vault");
  });
});

describe("refusals", () => {
  test("production is refused", () => {
    expect(refusal({ RM_ENV: "prod" })).toMatch(/RM_ENV is prod/);
    expect(refusal({ RM_ENV: "stage" })).toBeNull();
  });
  test("the command refuses a stack that is not a twin, and RM_ENV=prod, before it touches anything", () => {
    const root = mkdtempSync(join(tmpdir(), "twin-acc-state-"));
    try {
      mkdirSync(join(root, "stage_target"));
      writeFileSync(join(root, "stage_target", "stack-state.json"), JSON.stringify({ project: "rm_none", composeFiles: "docker-compose.yml", db: "external" }));
      const run = (env: Record<string, string>) => {
        const r = Bun.spawnSync(["bun", "--no-env-file", join(import.meta.dir, "..", "..", "twin-accelerate.ts"), "--instance", "stage_target"], { env: { PATH: process.env.PATH ?? "", HOME: root, RM_SMOKE_STATE_ROOT: root, ...env }, stdout: "pipe", stderr: "pipe" });
        return { code: r.exitCode, err: r.stderr.toString() };
      };
      const external = run({ RM_ENV: "stage" });
      expect(external.code).toBe(2);
      expect(external.err).toContain("this instance's stack is db=external");
      const prod = run({ RM_ENV: "prod" });
      expect(prod.code).toBe(2);
      expect(prod.err).toContain("RM_ENV is prod");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
  test("only a smoke-twin stack is accepted, and the scheduler is restarted so its timers rebuild", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "twin-accelerate.ts"), "utf8");
    expect(src).toContain('resolveGateStack(argv, env, ["smoke-twin"])');
    expect(src).toContain('serviceContainer(stack.project, "system-scheduler")');
    expect(src).toContain('["docker", "restart", scheduler]');
  });
});
