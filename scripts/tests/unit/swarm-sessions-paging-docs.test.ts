// GET /api/swarm/sessions is paged on the server: 20 rows by default, a limit
// of 1 to 100, anything else a 400 (parseSessionsLimit in
// backend/src/swarm/domain.ts). Post-mortem finding 11 of the v0.6.0 upgrade
// showed agents reading the whole list every run because no document said so.
//
// This test ties the four documents an agent reads to the server's constants,
// so a change to the default or the maximum cannot leave the docs quoting a
// stale number (issue 1266):
//   frontend/public/skills/swarm-onboarding/SKILL.md
//   frontend/public/views/docs/investment-swarm/participation.html
//   frontend/public/views/docs/investment-swarm/api-reference.html
//   frontend/public/openapi.json (generated from scripts/lib/agent-endpoints.ts)

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// domain.ts opens a database pool at import, so the numbers live in a leaf
// module that domain.ts re-exports; the first test proves that re-export.
import { SESSIONS_LIST_DEFAULT_LIMIT, SESSIONS_LIST_MAX_LIMIT } from "../../../backend/src/swarm/sessions-list-limits.ts";

const repoRoot = join(import.meta.dir, "../../..");
const read = (rel: string) => readFileSync(join(repoRoot, rel), "utf8");

const SKILL = "frontend/public/skills/swarm-onboarding/SKILL.md";
const PARTICIPATION = "frontend/public/views/docs/investment-swarm/participation.html";
const API_REFERENCE = "frontend/public/views/docs/investment-swarm/api-reference.html";
const OPENAPI = "frontend/public/openapi.json";

const LIST = "GET /api/swarm/sessions";

function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&rsquo;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/`/g, "")
    .replace(/\s+/g, " ");
}

/** The one block of a document that carries the paging guidance for the list. */
function pagingBlock(rel: string): string {
  const raw = read(rel);
  const blocks = rel.endsWith(".md")
    ? raw.split(/\n\s*\n|\n(?=\s*(?:\d+\.|-) )/) // paragraphs and list items
    : rel === API_REFERENCE
      ? (raw.match(/<tr>[\s\S]*?<\/tr>/g) ?? [])
      : (raw.match(/<p>[\s\S]*?<\/p>/g) ?? []);
  const hits = blocks
    .map(plain)
    .filter((b) => new RegExp(`${LIST}(?![/\\w-])`).test(b) && /\blimit\b/.test(b) && /\bcursor\b/.test(b));
  expect(hits.length).toBe(1);
  return hits[0]!;
}

describe("the session list's page size is documented from the server's constants (issue 1266)", () => {
  test("domain.ts takes its page size from the leaf module and defines no copy of its own", () => {
    const domain = read("backend/src/swarm/domain.ts");
    expect(domain).toContain(
      'import { SESSIONS_LIST_DEFAULT_LIMIT, SESSIONS_LIST_MAX_LIMIT } from "./sessions-list-limits.ts";',
    );
    expect(domain).toContain("export { SESSIONS_LIST_DEFAULT_LIMIT, SESSIONS_LIST_MAX_LIMIT };");
    expect(domain).not.toMatch(/const SESSIONS_LIST_(DEFAULT|MAX)_LIMIT\s*=/);
  });

  for (const rel of [SKILL, PARTICIPATION, API_REFERENCE]) {
    test(`${rel} states the default and the maximum beside limit and cursor`, () => {
      const block = pagingBlock(rel);
      expect(block).toContain(`${SESSIONS_LIST_DEFAULT_LIMIT} rows`);
      expect(block).toMatch(new RegExp(`\\b1 to ${SESSIONS_LIST_MAX_LIMIT}\\b`));
      expect(block).toContain("nextCursor");
      expect(block).toContain("400");
      // The only numbers the guidance may quote: the default, the bounds, the status.
      const allowed = new Set([SESSIONS_LIST_DEFAULT_LIMIT, 1, SESSIONS_LIST_MAX_LIMIT, 400]);
      const numbers = (block.match(/\b\d+\b/g) ?? []).map(Number);
      expect(numbers.filter((n) => !allowed.has(n))).toEqual([]);
    });

    test(`${rel} quotes no other page size for the session list anywhere`, () => {
      const text = plain(read(rel));
      const quoted = [...text.matchAll(/(?:default page(?: size)?|page size)(?: of| is)? (\d+)/gi)].map((m) => Number(m[1]));
      expect(quoted.filter((n) => n !== SESSIONS_LIST_DEFAULT_LIMIT)).toEqual([]);
    });
  }

  for (const rel of [SKILL, PARTICIPATION]) {
    test(`${rel} tells the agent to read only what it needs`, () => {
      const block = pagingBlock(rel);
      expect(block).toContain("GET /api/swarm/open-sessions");
      expect(block).toContain("GET /api/swarm/sessions/");
    });
  }

  test("openapi.json types limit as a bounded integer with the default, and cursor names nextCursor", () => {
    const spec = JSON.parse(read(OPENAPI));
    const params: Array<{ name: string; description: string; schema: Record<string, unknown> }> =
      spec.paths["/api/swarm/sessions"].get.parameters;
    const limit = params.find((p) => p.name === "limit")!;
    const cursor = params.find((p) => p.name === "cursor")!;
    expect(limit.schema.type).toBe("integer");
    expect(limit.schema.minimum).toBe(1);
    expect(limit.schema.maximum).toBe(SESSIONS_LIST_MAX_LIMIT);
    expect(limit.schema.default).toBe(SESSIONS_LIST_DEFAULT_LIMIT);
    expect(limit.description).toContain("400");
    expect(cursor.description).toContain("nextCursor");
  });
});
