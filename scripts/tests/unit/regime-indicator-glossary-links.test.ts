// Test: /regime's per-indicator glossary links land on a real anchor.
//
// The panel tables on /regime link each indicator name to
// `/regime/indicators#<id>`, built from the indicator's own id at render time.
// The glossary on the other end is hand-authored HTML — nothing generates it
// from INDICATORS — so the two sides agree only for as long as someone keeps
// them agreeing. They do agree today, all 30 to 30. The failure this guards is
// the quiet one: add a 31st indicator to the analytics universe, ship it to the
// dashboard, and its name is a link to a fragment that does not exist. The
// router's scrollForRoute() falls back to the top of the page, so there is no
// error anywhere — the reader just lands on a wall of 30 other indicators.
//
// Issue 1791: the dashboard renders the served methodology's registry,
// REGIME_REGISTRY[CURRENT_REGIME_VERSION] (v5: the 26 of INDICATORS with VIX in
// the equity factor panel, and four derived indicators), so the glossary
// holds exactly those 30, each in its v5 panel.
//
// It also pins the two fields the dashboard now reads off the snapshot payload
// (description, source_url). Both have been authored per-indicator all along;
// they only started being serialised when the row tooltip and the source label
// began rendering them, which means a new indicator missing either one now
// degrades visible UI rather than nothing at all.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CURRENT_REGIME_VERSION, REGIME_REGISTRY } from "../../../backend/src/analytics/analyze/regime-versions.ts";

const INDICATORS = REGIME_REGISTRY[CURRENT_REGIME_VERSION];

const repoRoot = join(import.meta.dir, "../../..");
const glossary = readFileSync(
  join(repoRoot, "frontend/public/views/regime/indicators.html"),
  "utf8",
);

// Anchors the dashboard can link INTO: one <section class="ri__ind" id="…">
// per indicator. Deliberately not "every id on the page" — the panel headings
// (#panel-macro et al) are navigation targets, not indicator entries.
const anchors = new Set(
  [...glossary.matchAll(/class="ri__ind"\s+id="([^"]+)"/g)].map((m) => m[1]),
);

describe("regime indicator glossary links", () => {
  test("the glossary holds 30 indicator anchors, the served registry's", () => {
    expect(CURRENT_REGIME_VERSION).toBe("v5");
    expect(INDICATORS.length).toBe(30);
    expect(anchors.size).toBe(30);
  });

  test("each panel section of the glossary holds exactly that panel's indicators", () => {
    for (const panel of ["macro", "onchain", "factor"] as const) {
      const start = glossary.indexOf(`id="panel-${panel}"`);
      const next = ["macro", "onchain", "factor"].map((p) => glossary.indexOf(`id="panel-${p}"`)).filter((i) => i > start);
      const end = next.length > 0 ? Math.min(...next) : glossary.indexOf('<aside class="ri__note">');
      const ids = [...glossary.slice(start, end).matchAll(/class="ri__ind"\s+id="([^"]+)"/g)].map((m) => m[1]).sort();
      expect({ panel, ids }).toEqual({ panel, ids: INDICATORS.filter((ind) => ind.panel === panel).map((ind) => ind.id).sort() });
    }
  });

  test("every indicator the dashboard renders has a glossary anchor to link to", () => {
    const missing = INDICATORS.filter((ind) => !anchors.has(ind.id)).map((ind) => ind.id);
    expect(missing).toEqual([]);
  });

  test("every glossary entry still describes a live indicator", () => {
    const ids = new Set(INDICATORS.map((ind) => ind.id));
    const orphans = [...anchors].filter((id) => !ids.has(id));
    expect(orphans).toEqual([]);
  });

  test("the glossary's own index links resolve on the page they sit on", () => {
    const indexed = [...glossary.matchAll(/class="ri__index-link"\s+href="#([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(indexed.length).toBe(INDICATORS.length);
    expect(indexed.filter((id) => !anchors.has(id))).toEqual([]);
  });

  test("every indicator carries the prose and the source link the panel table renders", () => {
    const noDescription = INDICATORS.filter((ind) => !ind.description).map((ind) => ind.id);
    const noSourceUrl = INDICATORS.filter((ind) => !ind.source_url).map((ind) => ind.id);
    expect(noDescription).toEqual([]);
    expect(noSourceUrl).toEqual([]);
  });

  // Issue 1655: each card shows the fill policy and its reason the registry
  // declares, in the spec block next to the source.
  test("every card shows exactly the fill policy and reason the registry declares", () => {
    const unescape = (t: string) => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    for (const ind of INDICATORS) {
      const start = glossary.indexOf(`<section class="ri__ind" id="${ind.id}">`);
      const end = glossary.indexOf("</section>", start);
      const card = glossary.slice(start, end);
      const rows = [...card.matchAll(/<div class="ri__meta-row" data-fill-kind="([a-z]+)"(?: data-fill-max-age="(\d+)")?><dt>Fill<\/dt><dd>[^<]*<span class="ri__fill-reason">([^<]*)<\/span><\/dd><\/div>/g)];
      expect(rows.length, ind.id).toBe(1);
      const [, kind, maxAge, reason] = rows[0]!;
      const shown = { kind, ...(maxAge ? { maxAgeDays: Number(maxAge) } : {}), fillReason: unescape(reason!) };
      expect(shown, ind.id).toEqual({ ...ind.fill, fillReason: ind.fillReason } as never);
      // Next to the source: the row right after the Source row.
      expect(card.indexOf("<dt>Fill</dt>") > card.indexOf("<dt>Source</dt>"), ind.id).toBe(true);
      expect(card.indexOf("<dt>Transform</dt>") > card.indexOf("<dt>Fill</dt>"), ind.id).toBe(true);
    }
  });
});
