// Issue 1917: the twelve house seats' public identity (house swarm seats spec §3).
//
// Each seat ships an original display name, handle, tagline, mandate and avatar.
// None refers to a real firm, fund, index provider or person, and none is a
// near-spelling of one. The guard normalizes every public string of the twelve
// seats (lower case, letters only) and fails on a denylist token as a substring
// or within the token's edit distance of a whole word. The denylist is a fixture
// under scripts/tests/fixtures/, never under frontend/public.
//
// Also here: the avatar files exist and no two share bytes, and the onboarding
// skill's seat count and the judge's position bound follow SWARM_ROSTER_CAP.
//
// Cost class `unit`: reads committed files only.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SWARM_ROSTER_CAP } from "@robotmoney/contract";

const ROOT = join(import.meta.dir, "..", "..", "..");
const PUBLIC = join(ROOT, "frontend", "public");
const MANIFESTS = join(PUBLIC, "data", "swarm", "manifests", "members");
const DENYLIST_PATH = join(import.meta.dir, "..", "fixtures", "house-seats", "name-denylist.json");

/** The twelve seats' handles: every `*.json` manifest listed in _index.json after the four seats that predate issue 1917. */
const PRE_EXISTING = ["athena", "noop-analyst", "robotmoney", "themis", "woon"];
const index = JSON.parse(readFileSync(join(MANIFESTS, "_index.json"), "utf8")) as { members: string[] };
const HANDLES = index.members.filter((h) => !PRE_EXISTING.includes(h));
const manifestOf = (handle: string) => JSON.parse(readFileSync(join(MANIFESTS, `${handle}.json`), "utf8")) as Record<string, any>;

const denylist = JSON.parse(readFileSync(DENYLIST_PATH, "utf8")) as { workbenchLabels: string[]; realNames: string[] };
const TOKENS = [...denylist.workbenchLabels, ...denylist.realNames];

const letters = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z]/g, "");

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length]!;
}

/** The edit distance a whole word may sit from a token: 2 from 7 letters, 1 at 6, none at 5 or fewer. */
const allowedDistance = (token: string) => (token.length >= 7 ? 2 : token.length === 6 ? 1 : 0);

/** The denylist tokens a public string trips, by substring of its letters or by a near whole word. */
export function denylistHits(text: string, tokens: readonly string[] = TOKENS): string[] {
  const squashed = letters(text);
  const words = text.toLowerCase().normalize("NFKD").split(/[^a-z]+/).filter(Boolean);
  return tokens.filter((t) => squashed.includes(t) || words.some((w) => distance(w, t) <= allowedDistance(t)));
}

/** Every public string of one seat: its manifest fields, voice samples and the text nodes of its avatar. */
function publicStrings(handle: string): string[] {
  const m = manifestOf(handle);
  const svg = readFileSync(join(PUBLIC, m.avatar.path.replace(/^\//, "")), "utf8");
  const svgText = [...svg.matchAll(/<(?:text|title|desc)\b[^>]*>([^<]*)</g)].map((x) => x[1]!);
  return [m.id, m.name, m.tagline, m.lens, m.mandate, ...m.biases, ...m.voice_samples, m.self_advocacy_prompt, m.avatar.credit, m.avatar.path, ...svgText];
}

describe("the twelve house seats' public identity", () => {
  test("there are twelve seats, ten analysts and two judges, none of them a working label", () => {
    expect(HANDLES).toHaveLength(12);
    expect(new Set(HANDLES).size).toBe(12);
    for (const h of HANDLES) expect(h).not.toMatch(/^(a|j)\d+$/);
  });

  test("the denylist lives under scripts/tests and nowhere under frontend/public", () => {
    expect(DENYLIST_PATH.startsWith(join(ROOT, "scripts", "tests"))).toBe(true);
    expect(TOKENS.length).toBeGreaterThan(20);
    const leaked: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/^name-denylist/.test(entry.name)) leaked.push(full);
      }
    };
    walk(PUBLIC);
    expect(leaked).toEqual([]);
  });

  test("no display name, handle, tagline, mandate, voice sample or avatar text holds a denylist token or a near-spelling", () => {
    for (const handle of HANDLES) {
      for (const text of publicStrings(handle)) expect({ handle, text: text.slice(0, 60), hits: denylistHits(text) }).toEqual({ handle, text: text.slice(0, 60), hits: [] });
    }
  });

  test("the persona files and the migration, which are not public pages, hold no denylist token either", () => {
    for (const handle of HANDLES) {
      // The optimizer keys are the SDK's own names (WEIGHTING_RULE_KEYS), not seat text.
      const { optimizers: _o, params: _p, machineRules: _m, ...prose } = JSON.parse(readFileSync(join(ROOT, "scripts", "agent", "personas", `${handle}.json`), "utf8")) as Record<string, unknown>;
      const words = JSON.stringify(prose).toLowerCase().split(/[^a-z]+/).filter(Boolean);
      const hits = TOKENS.filter((t) => words.some((w) => w === t || (allowedDistance(t) > 0 && distance(w, t) <= allowedDistance(t))));
      expect({ handle, hits }).toEqual({ handle, hits: [] });
    }
    const migration = readFileSync(join(ROOT, "backend", "migrations", "0151_house_analysts_and_persona_judges.sql"), "utf8");
    expect(denylistHits(migration.replace(/[^a-zA-Z\s]/g, " ").split(/\s+/).filter((w) => w.length >= 5).join(" "))).toEqual([]);
  });

  test("red control: a planted near-spelling of a denylist token goes red", () => {
    const planted = ["Greyrokk Capital", "Envezko", "Buffenn", "Brydgewaffer", "Satoshi", "Wealfrunts"];
    for (const text of planted) expect(denylistHits(text), text).not.toEqual([]);
    expect(denylistHits("A Steadyhand mark for the quiet middle of the room")).toEqual([]);
  });

  test("the guard's own distance is exact on known pairs", () => {
    expect(distance("kitten", "sitting")).toBe(3);
    expect(distance("greyrock", "grayrock")).toBe(1);
    expect(distance("same", "same")).toBe(0);
  });
});

describe("the twelve avatars", () => {
  test("each seat has an avatar file at its manifest's path, and no two files share bytes", () => {
    const seen = new Map<string, string>();
    for (const handle of HANDLES) {
      const m = manifestOf(handle);
      expect(m.avatar.path).toBe(`/avatars/swarm/${handle}.svg`);
      const file = join(PUBLIC, m.avatar.path.replace(/^\//, ""));
      expect(existsSync(file), file).toBe(true);
      const bytes = readFileSync(file, "utf8");
      expect(bytes.startsWith("<svg")).toBe(true);
      expect(seen.get(bytes), `${handle} repeats ${seen.get(bytes)}`).toBeUndefined();
      seen.set(bytes, handle);
    }
    expect(seen.size).toBe(12);
  });

  test("no avatar carries lettering, a logo, a link or an embedded image", () => {
    for (const handle of HANDLES) {
      const svg = readFileSync(join(PUBLIC, "avatars", "swarm", `${handle}.svg`), "utf8");
      expect(svg, handle).not.toMatch(/<(text|tspan|image|a|script|style|foreignObject|use)\b/i);
      expect(svg, handle).not.toMatch(/(href|xlink|data:|url\()/i);
    }
  });
});

describe("the cap follows one constant", () => {
  test("the cap is 32", () => {
    expect(SWARM_ROSTER_CAP).toBe(32);
  });

  test("the onboarding skill's seat count equals SWARM_ROSTER_CAP, in both sentences", () => {
    const skill = readFileSync(join(PUBLIC, "skills", "swarm-onboarding", "SKILL.md"), "utf8");
    expect(Number(/The swarm has (\d+) seats\./.exec(skill)?.[1])).toBe(SWARM_ROSTER_CAP);
    expect(Number(/nobody is seated past\s+(\d+):/.exec(skill)?.[1])).toBe(SWARM_ROSTER_CAP);
  });

  test("the judge's position bound is the constant, not a literal", () => {
    const judge = readFileSync(join(ROOT, "backend", "src", "swarm", "judge.ts"), "utf8");
    expect(judge).toContain('import { SWARM_ROSTER_CAP } from "@robotmoney/contract";');
    expect(judge).toMatch(/^const MAX_POSITIONS = SWARM_ROSTER_CAP;$/m);
  });
});
