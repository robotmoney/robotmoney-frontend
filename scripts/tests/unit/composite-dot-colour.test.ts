// The composite chart's dots (issue 1785, owner 2026-12-01): on home and /regime the latest-value dot and the
// hover tip's mark take the regime colour of the band the composite sits in, neutral grey between the cuts. The
// line and its fill still split at the median, COMPOSITE_AREA.base (0.50). Before this a composite of 0.37, inside
// the neutral band, drew a risk-off beacon dot because the dot read the 0.50 split.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMPOSITE_AREA, compositeDotColor } from "../../../frontend/public/assets/js/app/alpine/views/shared.js";
import { REGIME, compositeBand } from "../../../frontend/public/assets/js/app/lib/chart-theme.js";
import { sessionBrief } from "../../../frontend/public/assets/js/app/lib/session-brief.js";

const root = join(import.meta.dir, "../../..");

describe("compositeDotColor", () => {
  test("neutral grey from 0.33 up to 0.67, green at or above 0.67, beacon below 0.33", () => {
    expect(compositeDotColor(0.3718)).toBe(REGIME.neutral);
    expect(compositeDotColor(0.33)).toBe(REGIME.neutral);
    expect(compositeDotColor(0.5)).toBe(REGIME.neutral);
    expect(compositeDotColor(0.6699)).toBe(REGIME.neutral);
    expect(compositeDotColor(0.67)).toBe(REGIME.risk_on);
    expect(compositeDotColor(0.9)).toBe(REGIME.risk_on);
    expect(compositeDotColor(0.3299)).toBe(REGIME.risk_off);
    expect(compositeDotColor(null)).toBe(REGIME.neutral);
  });
  test("the snapshot's own cuts decide", () => {
    expect(compositeDotColor(0.35, 0.4, 0.6)).toBe(REGIME.risk_off);
    expect(compositeDotColor(0.61, 0.4, 0.6)).toBe(REGIME.risk_on);
  });
  test("red: the old rule (the 0.50 split) coloured a neutral 0.37 as risk-off, which the dot no longer does", () => {
    const old = (v: number) => (v >= COMPOSITE_AREA.base ? COMPOSITE_AREA.above.line : COMPOSITE_AREA.below.line);
    expect(old(0.3718)).toBe(REGIME.risk_off);
    expect(compositeDotColor(0.3718)).not.toBe(old(0.3718));
  });
  test("the line and the fill still split at 0.50, and the views colour the dots with compositeDotColor", () => {
    expect(COMPOSITE_AREA.base).toBe(0.5);
    expect(COMPOSITE_AREA.above.line).toBe(REGIME.risk_on);
    expect(COMPOSITE_AREA.below.line).toBe(REGIME.risk_off);
    const home = readFileSync(join(root, "frontend/public/assets/js/app/alpine/views/home-regime.js"), "utf8");
    const regime = readFileSync(join(root, "frontend/public/assets/js/app/alpine/views/regime.js"), "utf8");
    expect(home).toContain("area: COMPOSITE_AREA");
    expect(home.match(/compositeDotColor\(/g)?.length).toBe(2);
    expect(regime).toContain('area: l.token === "composite" ? COMPOSITE_AREA : null');
    expect(regime).toContain("compositeDotColor(v,");
    expect(readFileSync(join(root, "frontend/public/views/home.html"), "utf8")).toContain("background:${yearLast().color}");
  });
});

// The Market context dot (issue 1785): /regime and the swarm session page draw the composite as a dot on the
// 0 to 1 track from lib/session-brief.js. Under v5 its label is cut on compositeRank, so the dot takes the band
// the composite's own level sits in. An older reading, with no rank, keeps the label's colour.
describe("Market context: the composite row's dot", () => {
  const rows = (raw: Record<string, unknown>) => {
    const brief = sessionBrief();
    brief.setBackdrop(raw, { date: "2026-12-01" });
    return brief.signalRows() as Array<{ key: string; regime: string; dot: string }>;
  };
  test("compositeBand cuts at 0.33 and 0.67 and the shared dot colour reads it", () => {
    expect(compositeBand(0.3299)).toBe("risk_off");
    expect(compositeBand(0.33)).toBe("neutral");
    expect(compositeBand(0.6699)).toBe("neutral");
    expect(compositeBand(0.67)).toBe("risk_on");
    expect(compositeBand(null)).toBe("neutral");
    for (const v of [0.1, 0.4, 0.8]) expect(compositeDotColor(v)).toBe(REGIME[compositeBand(v)]);
  });
  test("v5: a neutral-band composite with a risk-on rank draws a neutral dot and keeps the risk-on label", () => {
    const [c] = rows({ regime: "risk_on", composite: 0.52, compositeRank: 0.91 });
    expect(c.key).toBe("composite");
    expect(c.regime).toBe("risk_on");
    expect(c.dot).toBe("neutral");
  });
  test("v5: below 0.33 the dot is risk-off, at 0.67 and above risk-on, whatever the label", () => {
    expect(rows({ regime: "neutral", composite: 0.31, composite_rank: 0.4 })[0].dot).toBe("risk_off");
    expect(rows({ regime: "neutral", composite: 0.7, compositeRank: 0.6 })[0].dot).toBe("risk_on");
  });
  test("an older reading with no compositeRank keeps the label's colour", () => {
    expect(rows({ regime: "risk_off", composite: 0.52 })[0].dot).toBe("risk_off");
  });
  test("panel rows keep their own label's colour", () => {
    const r = rows({ regime: "risk_on", composite: 0.52, compositeRank: 0.91, macroIndex: 0.5, macroRegime: "risk_off", onchainRegime: "risk_on" });
    expect(r.find((x) => x.key === "macro")?.dot).toBe("risk_off");
    expect(r.find((x) => x.key === "onchain")?.dot).toBe("risk_on");
  });
  // The session page lost its Market context panel to the briefing (RM-225),
  // which shows the regime as words with no dot, so the regime page's is the
  // one template left to hold to this.
  test("the Market context template colours the dot by r.dot", () => {
    for (const f of ["frontend/public/views/regime.html"]) {
      const html = readFileSync(join(root, f), "utf8");
      expect(html).toContain("regimeColor(r.dot)");
      expect(html).not.toContain("regimeColor(r.regime)");
    }
  });
  test("the session page's regime summary keeps the composite's rank, so a v5 session reads as v5", () => {
    const views = readFileSync(join(root, "frontend/public/assets/js/app/alpine/static-views.js"), "utf8");
    expect(views).toContain("compositeRank: rs.compositeRank ?? rs.composite_rank ?? null");
  });
});
