// ONE CARD PER MEMBER, not one per revision (issue #573, ADR D32).
//
// WHAT BROKE, AND WHY A TEST HAD TO GO HERE. Migration 0028 relaxed
// `UNIQUE (session_id, member_id)` on swarm_recommendations so a member can
// amend its take inside a session. Every revision is a distinct row with its
// own `gen_random_uuid()` primary key. frontend/public/views/swarm/session.html
// rendered its two take loops with `:key="t.id || t.memberId"` — the row id
// first — so the day a session carried two revisions from one member, that page
// would have drawn that member twice: two rows in the stance/confidence table
// and two take cards, with the superseded prose sitting next to the current
// prose under the same name.
//
// The server-side half of the guarantee (the session payload carries one take
// per member, resolved latest-per-member) is asserted against a real Postgres
// in backend/tests/swarm-take-revisions.test.ts. This is the OTHER half, and it
// is genuinely independent: a correct payload rendered through a row-id key is
// still correct today and still one regression away from being wrong, and the
// backend suite cannot see a template. Keying on the member also makes any
// future latest-per-member regression LOUD — Alpine raises a duplicate-key
// error rather than silently doubling a member.
//
// Runs in the required `unit.yml` job via `bun run test:unit` (issue #819
// removed that workflow's separate `bun run test` sweep, which used to
// recurse into the Docker-backed scripts/tests/integration/). No DB, no
// network.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SESSION_VIEW = join(root, "frontend/public/views/swarm/session.html");

/**
 * Every `x-for` over `takes` in the session view, with its `:key` expression.
 * Extracted from the real markup rather than hand-copied, so a THIRD take loop
 * added later is covered without anyone remembering to list it here.
 */
function takeLoopKeys(html: string): string[] {
  const keys: string[] = [];
  const re = /<template\s+x-for="([^"]*)"\s+:key="([^"]*)"/g;
  for (const m of html.matchAll(re)) {
    const [, iteration, key] = m;
    if (/\bin\s+takes\b/.test(iteration!)) keys.push(key!);
  }
  return keys;
}

// Since the shared parts (RM-225, 9 Dec 2026) the session page draws its
// views through the views part and their words through the said part
// (frontend/public/views/_parts.html). The loop then lives in the part and
// keys on each row's `key`, and the session's builders set that key from the
// member first (lib/session-record.js). The same guarantee, read where the
// code now is: a part that keyed on anything but `r.key`, or a builder that
// put the row id first, would draw one card per revision again.
const PARTS = join(root, "frontend/public/views/_parts.html");
const SESSION_RECORD = join(root, "frontend/public/assets/js/app/lib/session-record.js");

describe("session.html take loops key on the member, not the take row id", () => {
  const html = readFileSync(SESSION_VIEW, "utf8");
  const parts = readFileSync(PARTS, "utf8");
  const record = readFileSync(SESSION_RECORD, "utf8");
  const keys = takeLoopKeys(html);

  // Their words are each view's own page (David, 9 Dec 2026); the spread
  // quotes each view's reason beside its risk.
  test("the session draws its views and where they differ through the shared parts", () => {
    expect(html).toContain('x-part:views="viewsTable()"');
    expect(html).toContain('x-part:spread="spreadPart()"');
  });

  test("the parts key each row on the row's own key", () => {
    const views = parts.slice(parts.indexOf('data-part="views"'));
    expect(views).toMatch(/<template x-for="r in it\.rows" :key="r\.key">/);
    const said = parts.slice(parts.indexOf('data-part="said"'), parts.indexOf('data-part="decision"'));
    expect(said).toMatch(/<template x-for="r in it\.rows" :key="r\.key \|\| r\.label">/);
  });

  test("the session's builders key every view on the member FIRST", () => {
    // viewsTable() and spreadPart() take their key from viewRowOf(); the quotes from inTheirWords().
    expect(record).toMatch(/key: t\.memberId \|\| t\.id,/);
    expect(record).toContain("key: `w-${t.memberId || t.id}`");
    expect(record).not.toMatch(/key: t\.id \|\| t\.memberId/);
  });

  test("any take loop left in the page itself keys on memberId FIRST", () => {
    // `t.memberId || t.id` is the shipped form: the member id is what the
    // loop has exactly one of, and the row-id fallback covers the shipped
    // static archive payloads, whose takes carry no id at all.
    for (const key of keys) {
      expect(key).toMatch(/^t\.memberId\b/);
      expect(key).not.toMatch(/^t\.id\b/);
    }
  });

  // The red direction, asserted in CI rather than smokenstrated by hand once:
  // the extractor really does reject the pre-#573 markup.
  test("the pre-#573 key form would fail this test", () => {
    const regressed = takeLoopKeys(
      '<template x-for="t in takes" :key="t.id || t.memberId"><article></article></template>',
    );
    expect(regressed).toEqual(["t.id || t.memberId"]);
    expect(regressed[0]).not.toMatch(/^t\.memberId\b/);
    expect(regressed[0]).toMatch(/^t\.id\b/);
  });
});
