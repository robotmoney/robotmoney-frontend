// House seat personas (scripts/agent/participant/personas.ts; house swarm seats
// spec §4; issue 1913).
//
// A persona is the versioned character of a house seat, keyed by its handle.
// It replaced IN_HOUSE_PERSONAS, which ran every seat it did not name at bias 0
// without a word. The loader is strict, and every active in-house seat has a
// persona file: a seat that falls back to the default bias fails here.
//
// Cost class `unit`: files and a stubbed fetch, no Docker, no network.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { ROUTES } from "@robotmoney/contract";
import { loadPersona, parsePersona, PERSONA_DIR, PersonaError, runsHarness, type HousePersona } from "../../agent/participant/personas.ts";
import { readAuthorTakeEnv, readTakeContext, takePrompt } from "../../agent/participant/author-take.ts";
import * as takePromptModule from "../../agent/participant/take-prompt.ts";
import { inHouseSeedHandles } from "../../release/baseline.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..");

/** A complete analyst persona with an optimizer list, as the roster feature will write them. */
function analyst(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...JSON.parse(readFileSync(join(PERSONA_DIR, "athena.json"), "utf8")),
    handle: "a6",
    optimizers: ["markowitz", "min_variance"],
    params: { markowitz: { "expectedReturn.crypto": [0.05, 0.4], minObs: 252 } },
    ...over,
  };
}

function refusal(raw: unknown, handle = "a6"): PersonaError {
  try {
    parsePersona(raw, handle);
  } catch (err) {
    if (err instanceof PersonaError) return err;
    throw err;
  }
  throw new Error("expected a PersonaError");
}

describe("the persona loader takes the spec §4 fields and refuses everything else", () => {
  test("a full analyst persona with optimizers and bounded params loads", () => {
    const p = parsePersona(analyst(), "a6");
    expect(p.optimizers).toEqual(["markowitz", "min_variance"]);
    expect(p.params?.markowitz?.["expectedReturn.crypto"]).toEqual([0.05, 0.4]);
    expect(p.limitPp).toBe(50);
    expect(runsHarness(p)).toBe(true);
  });

  test("a missing field is refused, naming it", () => {
    for (const field of ["mandate", "beliefs", "base", "limitPp", "voice", "interests", "challengeJob"]) {
      const raw = analyst();
      delete raw[field];
      const err = refusal(raw);
      expect(err.field).toBe(field);
      expect(err.message).toContain("missing");
    }
    const raw = analyst();
    delete (raw.beliefs as Record<string, unknown>).gold;
    expect(refusal(raw).field).toBe("beliefs.gold");
  });

  test("an unknown field is refused, naming it", () => {
    expect(refusal(analyst({ lens: "macro" })).field).toBe("lens");
    expect(refusal(analyst({ base: { ...(analyst().base as object), mood: 1 } })).field).toBe("base.mood");
    // A judge field on an analyst, and an analyst field on a judge.
    expect(refusal(analyst({ judgeBlock: "x" })).field).toBe("judgeBlock");
    const themis = JSON.parse(readFileSync(join(PERSONA_DIR, "themis.json"), "utf8"));
    expect(refusal({ ...themis, limitPp: 50 }, "themis").field).toBe("limitPp");
  });

  test("a limitPp outside (0, 200] is refused", () => {
    for (const limitPp of [0, -10, 200.5, 400]) expect(refusal(analyst({ limitPp })).field).toBe("limitPp");
  });

  test("a limitPp that is not 200 × (1 − base rule following) is refused", () => {
    const err = refusal(analyst({ limitPp: 60 }));
    expect(err.field).toBe("limitPp");
    expect(err.message).toContain("200 × (1 − base.ruleFollowing) = 50");
  });

  test("a params entry for an optimizer the persona does not allow is refused", () => {
    expect(refusal(analyst({ params: { risk_budget: { crypto: 0.9 } } })).field).toBe("params.risk_budget");
  });

  test("a bound with min above max is refused", () => {
    const err = refusal(analyst({ params: { markowitz: { "expectedReturn.crypto": [0.4, 0.05] } } }));
    expect(err.field).toBe("params.markowitz.expectedReturn.crypto");
    expect(err.message).toContain("min 0.4 above max 0.05");
  });

  test("an optimizer outside the contract's six keys is refused", () => {
    expect(refusal(analyst({ optimizers: ["other"] })).field).toBe("optimizers");
  });

  test("a handle that differs from its file name is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "rm-personas-"));
    writeFileSync(join(dir, "a7.json"), JSON.stringify(analyst()));
    expect(() => loadPersona("a7", dir)).toThrow(/handle is "a6", not its file name "a7"/);
    expect(() => loadPersona("nobody", dir)).toThrow(/persona "nobody": persona has no file/);
  });
});

describe("the four existing seats keep today's numbers and today's one-shot", () => {
  const seats: Record<string, { role: "analyst" | "judge"; bias: number }> = {
    athena: { role: "analyst", bias: -0.1 },
    "noop-analyst": { role: "analyst", bias: 0 },
    "robot-money": { role: "analyst", bias: 0 },
    themis: { role: "judge", bias: 0 },
  };

  test("each has a persona file that loads, with today's bias, no optimizers and no judgeBlock", () => {
    for (const [handle, want] of Object.entries(seats)) {
      const p: HousePersona = loadPersona(handle);
      expect({ handle, role: p.role, bias: p.bias }).toEqual({ handle, ...want });
      expect(p.optimizers).toBeUndefined();
      expect(p.judgeBlock).toBeUndefined();
      expect(runsHarness(p)).toBe(false);
    }
  });

  test("every persona file in the directory loads", () => {
    for (const file of readdirSync(PERSONA_DIR).filter((f) => f.endsWith(".json"))) {
      expect(() => loadPersona(file.slice(0, -5))).not.toThrow();
    }
  });

  const fetchFor = (lens: string): typeof fetch =>
    (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === ROUTES.swarm.brief) return Response.json({ body: { subject: { recommendationType: "stance" }, regime: { composite: 0.4, regime: "neutral" } } });
      if (url.pathname.startsWith("/api/swarm/members/")) return Response.json({ lens });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

  for (const handle of ["athena", "noop-analyst", "robot-money", "themis"]) {
    test(`the take prompt for ${handle} carries its persona's bias`, async () => {
      const env = {
        RM_API_URL: "http://api.test", RM_MEMBER_ID: `m-${handle}`, RM_MEMBER_NAME: handle, RM_PERSONA: handle,
        RM_SESSION_ID: "s-1", RM_SUBJECT_ID: "woon", RM_SESSION_DATE: "2026-12-17",
        RM_INFERENCE_KEY: "k", RM_INFERENCE_URL: "http://model.test/v1", RM_INFERENCE_WIRE_ID: "w",
      };
      const cfg = readAuthorTakeEnv(env);
      const context = await readTakeContext(cfg, fetchFor("macro risk"));
      expect(context.persona.bias).toBe(seats[handle]!.bias);
      const prompt = takePrompt(cfg, context);
      if (handle === "athena") expect(prompt).toContain("leans cautious");
      else expect(prompt).not.toMatch(/leans (cautious|constructive)/);
    });
  }
});

describe("IN_HOUSE_PERSONAS is gone", () => {
  test("take-prompt.ts exports no IN_HOUSE_PERSONAS", () => {
    expect("IN_HOUSE_PERSONAS" in takePromptModule).toBe(false);
  });

  test("no runtime source under scripts/ or backend/src exports or reads it", () => {
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        if (entry === "node_modules" || entry === "tests") continue;
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|js)$/.test(entry)) {
          // Code, not commentary: a comment may name what was removed.
          const code = readFileSync(full, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
          if (code.some((l) => l.includes("IN_HOUSE_PERSONAS"))) hits.push(relative(repoRoot, full));
        }
      }
    };
    walk(join(repoRoot, "scripts"));
    walk(join(repoRoot, "backend", "src"));
    expect(hits).toEqual([]);
  });
});

// Every in-house seat the migration-maintained source names (swarm_members.in_house,
// seeded by handle in migration 0150) has a persona file that loads. A seat
// added to the source without its persona fails here, not at boot on a host.
describe("every active in-house seat has a persona file", () => {
  test("each handle the in-house migration seeds loads as a persona", () => {
    const handles = inHouseSeedHandles();
    expect(handles.length).toBeGreaterThan(0);
    for (const handle of handles) {
      expect(() => loadPersona(handle), handle).not.toThrow();
    }
  });

  test("red control: a seeded handle with no persona file fails", () => {
    const handles = inHouseSeedHandles(`UPDATE swarm_members SET in_house = true WHERE handle IN ('athena', 'no-such-seat');`);
    expect(() => handles.forEach((h) => loadPersona(h))).toThrow(/no-such-seat/);
  });
});

// Issue 1917: the sixteen in-house seats. The four of migration 0150 and the
// twelve migration 0151 inserts each have a persona, and none is prompted with
// the default bias a seat without a persona falls back to.
describe("every one of the sixteen in-house seats has a persona and none runs on the default bias", () => {
  const MIGRATION_0151 = readFileSync(join(repoRoot, "backend", "migrations", "0151_house_analysts_and_persona_judges.sql"), "utf8");
  const seats16 = (): string[] => [...inHouseSeedHandles(), ...[...MIGRATION_0151.matchAll(/"handle": "([a-z0-9-]+)"/g)].map((m) => m[1]!)];
  // The ten analysts whose spec bias is not the default 0.
  const NONZERO: Record<string, number> = { steadyhand: -0.1, emberline: 0.15, stillwater: -0.15, curvewright: 0.1, hardcap: 0.15, blazewick: 0.15 };

  test("the two migrations name sixteen distinct seats", () => {
    const handles = seats16();
    expect(handles).toHaveLength(16);
    expect(new Set(handles).size).toBe(16);
  });

  test("each loads as a persona and its take prompt carries the persona's own bias", async () => {
    for (const handle of seats16()) {
      const persona = loadPersona(handle);
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === ROUTES.swarm.brief) return Response.json({ body: { subject: { recommendationType: "stance" }, regime: { composite: 0.4, regime: "neutral" } } });
        if (url.pathname.startsWith("/api/swarm/members/")) return Response.json({ lens: "macro risk" });
        return new Response("not found", { status: 404 });
      }) as typeof fetch;
      const cfg = readAuthorTakeEnv({
        RM_API_URL: "http://api.test", RM_MEMBER_ID: `m-${handle}`, RM_MEMBER_NAME: handle, RM_PERSONA: handle,
        RM_SESSION_ID: "s-1", RM_SUBJECT_ID: "woon", RM_SESSION_DATE: "2026-12-17",
        RM_INFERENCE_KEY: "k", RM_INFERENCE_URL: "http://model.test/v1", RM_INFERENCE_WIRE_ID: "w",
      });
      const context = await readTakeContext(cfg, fetchImpl);
      expect({ handle, bias: context.persona.bias }).toEqual({ handle, bias: persona.bias });
      if (handle in NONZERO) expect({ handle, bias: context.persona.bias }).toEqual({ handle, bias: NONZERO[handle] });
    }
  });

  test("six of the ten new analysts hold a bias other than the default", () => {
    for (const [handle, bias] of Object.entries(NONZERO)) expect(loadPersona(handle).bias).toBe(bias);
  });
});
