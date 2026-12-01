// The composite chart's dots (issue 1785, owner 2026-12-01): on home and /regime the latest-value dot and the
// hover tip's mark take the regime colour of the band the composite sits in, neutral grey between the cuts. The
// line and its fill still split at the median, COMPOSITE_AREA.base (0.50). Before this a composite of 0.37, inside
// the neutral band, drew a risk-off beacon dot because the dot read the 0.50 split.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMPOSITE_AREA, compositeDotColor } from "../../../frontend/public/assets/js/app/alpine/views/shared.js";
import { REGIME } from "../../../frontend/public/assets/js/app/lib/chart-theme.js";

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
