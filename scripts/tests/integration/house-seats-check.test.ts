// The `house-seats` version check (issue 1918) end to end through its own reads: the database queries, the credential
// file and the receipt route, all answered from CONSTRUCTED TEST DATA, with NO model service, no container and no
// database. It proves the check turns what it reads into the right exit code: a full set of three consecutive
// published sessions exits 0, and a session with one analyst's container stopped (that seat filed no take) exits
// non-zero naming the seat. That real inference fills the usage records, and that three real daily sessions pass, is
// the release's stage run (issue 1912). The take payload is the labelled constructed draft
// (scripts/tests/fixtures/house-take/constructed-draft.json), the receipt the contract's own 1.1 fixture.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCredentialFile, buildHouseEntries, defaultCredentialPath, type MemberRow, type SeatFile } from "../../release/credentials-init.ts";
import { resolveAgentModel } from "../../lib/model-registry.ts";
import type { VersionCheckContext } from "../../release/version-check.ts";
import houseSeats from "../../release/version-checks/v0.14.0/house-seats.ts";

const root = join(import.meta.dir, "..", "..", "..");
const read = (p: string) => JSON.parse(readFileSync(join(root, p), "utf8"));
const DRAFT = read("scripts/tests/fixtures/house-take/constructed-draft.json").draft;
const RECEIPT = read("contract/src/__fixtures__/consensus-receipt.valid-1.1.json");
const M = { d: resolveAgentModel({ AGENT_MODEL: "deepseek/v4-flash" }), k: resolveAgentModel({ AGENT_MODEL: "kimi/k2.7-code" }), c: resolveAgentModel({ AGENT_MODEL: "claude/sonnet-5" }) };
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
  const seat = (h: string, model: string, i: number) => ({ modelKey: `zen-${i}`, model, persona: h, dailyTokenCap: 3_000_000, takeTimeoutMs: 900_000 });
  const seats: SeatFile = Object.fromEntries([...ANALYSTS.map((h, i) => [h, seat(h, i < 4 ? M.d : i < 8 ? M.k : M.c, i)]), ["house-j1", seat("house-j1", M.c, 20)], ["house-j2", seat("house-j2", M.k, 21)]]);
  const four = buildCredentialFile({ athena: "m-athena", "noop-analyst": "m-noop-analyst", "robot-money": "m-robot-money", themis: "m-themis" }, "zen-shared");
  const add = buildHouseEntries(rows.filter((r) => r.handle.startsWith("house-")), seats, null);
  const file = { agents: { ...four.agents, ...add.agents }, judges: { ...four.judges, ...add.judges } };
  const path = defaultCredentialPath(home);
  mkdirSync(join(home, ".config", "robotmoney"), { recursive: true });
  writeFileSync(path, JSON.stringify(file), { mode: 0o600 });
  return home;
}

/** The check's reads, answered from constructed rows. `stopped` seats file no take in the named session. */
function ctxOf(stopped: { handle: string; date: string } | null): VersionCheckContext {
  const sessions = DATES.map((d) => ({ id: sid(d), date: d, state: "published" })).reverse();
  const answer = (text: string): unknown[] => {
    if (text.includes("FROM swarm_members WHERE in_house")) {
      return [
        ...["athena", "noop-analyst", "robot-money"].map((h) => ({ id: memberId(h), handle: h, role: "member" })),
        ...ANALYSTS.map((h) => ({ id: memberId(h), handle: h, role: "member" })),
        ...["house-j1", "house-j2", "themis"].map((h) => ({ id: memberId(h), handle: h, role: "judge" })),
      ];
    }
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
          model: i < 4 ? M.d : i < 8 ? M.k : M.c, totalTokens: 700_000, wallMs: 240_000, toolCalls: 12, recheck: { result: "agree" }, gate: { result: "pass", retry: false },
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
      return ["house-j1", "house-j2", "themis"].map((handle, k) => ({ id: String(10 + k), handle, model: judgeModel[handle], tokens: 400_000, wall: 120_000, tools: 4 }));
    }
    if (text.includes("FROM allocation_framework")) return [{ asof: "2026-12-01" }];
    throw new Error(`unanswered query: ${text.slice(0, 120)}`);
  };
  return {
    release: "v0.14.0", instance: "stage_target", origin: "https://stage.example", runTs: "t", args: [],
    db: async () => ({ target: "fixture", close: async () => {}, query: async <T>(text: string) => answer(text) as T[] }),
    http: async (path: string) => {
      if (path.startsWith("/api/swarm/sessions/") && path.includes("/consensus-receipt")) return { status: 200, text: JSON.stringify({ receipt: RECEIPT, verified: true, schemaVersion: "1.1" }) };
      return { status: 404, text: "" };
    },
  } as unknown as VersionCheckContext;
}

async function run(ctx: VersionCheckContext) {
  const saved = process.env.HOME;
  process.env.HOME = homeWithCredentials();
  try {
    return await houseSeats(ctx);
  } finally {
    process.env.HOME = saved;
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
    expect(r.problems).toContain("house-a7 2026-12-21: no accepted final take");
  });
});
