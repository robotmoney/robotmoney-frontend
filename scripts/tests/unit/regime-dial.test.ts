// The regime dial's drawing (lib/regime-dial.js): where its dot sits, and how a
// segment ends when the dot is near that end. The dot's dark halo cuts the arc,
// so a dot close to a segment's end used to strand a sliver of arc past it.
import { describe, expect, test } from "bun:test";
import { dialModelOf, dialReading, labelSeriesOf, ordinalPct, rankWords, regimeDialSvg, regimeDialTip, regimeDialValid } from "../../../frontend/public/assets/js/app/lib/regime-dial.js";

const CUTS = { riskOff: 0.33, riskOn: 0.67 };
const dial = (value: number, regime = "risk_off") => regimeDialSvg({ value, regime, ...CUTS });

function drawn(svg: string) {
  const segments = [...svg.matchAll(/d="M ([\d.]+) ([\d.]+) A [\d.]+ [\d.]+ 0 0 1 ([\d.]+) ([\d.]+)"/g)]
    .map((m) => ({ from: `${m[1]},${m[2]}`, to: `${m[3]},${m[4]}` }));
  const dot = svg.match(/cx="([\d.]+)" cy="([\d.]+)"/);
  return { segments, dot: dot ? `${dot[1]},${dot[2]}` : "" };
}

describe("regimeDialSvg", () => {
  test("a dot near a segment's end: the segment ends at the dot, so no sliver is left past it", () => {
    // 0.03: just inside risk-off's lower end.
    const low = drawn(dial(0.03));
    expect(low.segments[0]!.from).toBe(low.dot);
    // 0.97: just inside risk-on's upper end.
    const high = drawn(dial(0.97, "risk_on"));
    expect(high.segments[2]!.to).toBe(high.dot);
    // 0.31: just below risk-off's upper end, the cut.
    const cut = drawn(dial(0.31));
    expect(cut.segments[0]!.to).toBe(cut.dot);
  });

  test("a dot well inside a segment leaves every segment whole", () => {
    const whole = drawn(dial(0));
    const mid = drawn(dial(0.15));
    expect(mid.segments).toEqual(whole.segments);
    expect(mid.dot).not.toBe(mid.segments[0]!.from);
  });

  test("no reading, or cuts out of order, draws nothing", () => {
    expect(regimeDialSvg({ value: null, regime: "neutral", ...CUTS })).toBe("");
    expect(regimeDialValid({ value: 0.5, riskOff: 0.67, riskOn: 0.33 })).toBe(false);
  });
});

describe("regimeDialTip", () => {
  test("each state says where the composite has to sit; only today's says how the label moves", () => {
    const m = { value: 0.38, regime: "neutral", ...CUTS };
    expect(regimeDialTip(m, "risk_off").body).toContain("below 0.33");
    expect(regimeDialTip(m, "risk_off").now).toBeNull();
    expect(regimeDialTip(m, "neutral").body).toContain("between 0.33 and 0.67");
    expect(regimeDialTip(m, "neutral").now).toContain("Today, at 0.38");
    expect(regimeDialTip(m, "risk_on").body).toContain("above 0.67");
    // The composite is read on its own scale: no tip ranks it.
    expect(JSON.stringify(["risk_off", "neutral", "risk_on"].map((k) => regimeDialTip(m, k as "neutral")))).not.toContain("percentile");
  });

  test("ordinals read as ordinals", () => {
    expect([0.01, 0.02, 0.03, 0.11, 0.12, 0.13, 0.21, 0.33, 0.67].map(ordinalPct)).toEqual(["1st", "2nd", "3rd", "11th", "12th", "13th", "21st", "33rd", "67th"]);
  });
});

// Issue 1798: under v5 the composite is the 1/n panel mean and the label is cut
// on compositeRank; an older API sends no rank and its composite is both.
describe("the dial's value is the label series", () => {
  // The 2026-11-30 stage row.
  const v5 = { composite: 0.32029618941024945, compositeRank: 0.018465909090909092 };

  test("compositeRank when present, composite when absent", () => {
    expect(labelSeriesOf(v5)).toBe(0.018465909090909092);
    expect(labelSeriesOf({ composite: 0.41 })).toBe(0.41);
    expect(labelSeriesOf({ composite: 0.41, compositeRank: null })).toBe(0.41);
    expect(labelSeriesOf(null)).toBeNull();
  });

  // Owner (2026-12-01, stage review): the number in the bowl is the one the dot sits on.
  test("a v5 reading: the dot on the rank, the bowl prints that rank, the tip speaks of the rank", () => {
    const m = dialModelOf(v5, { ...CUTS, regime: "risk_off" });
    expect(m).toEqual({ value: 0.018465909090909092, ...CUTS, regime: "risk_off", ranked: true });
    expect(dialReading(m)).toBe("0.02");
    // The stage reading of 2026-12-01: composite 0.3718, rank 0.1065. The bowl prints 0.11, never 0.37.
    expect(dialReading(dialModelOf({ composite: 0.3718, compositeRank: 0.1065 }, { ...CUTS, regime: "risk_off" }))).toBe("0.11");
    expect(drawn(regimeDialSvg(m)).dot).toBe(drawn(dial(0.018465909090909092)).dot);
    expect(regimeDialTip(m, "risk_off").body).toContain("rank");
    expect(regimeDialTip(m, "risk_off").now).toContain("its rank is 0.02");
    expect(regimeDialTip(m, "risk_off").body).not.toMatch(/^The composite is/);
  });

  test("an older reading with no rank: the dot and the bowl are the composite, as before", () => {
    const m = dialModelOf({ composite: 0.41 }, { ...CUTS, regime: "neutral" });
    expect(m).toEqual({ value: 0.41, ...CUTS, regime: "neutral" });
    expect(dialReading(m)).toBe("0.41");
    expect(regimeDialTip(m, "neutral").body).toBe("The composite is between 0.33 and 0.67, on its scale of 0 to 1.");
  });

  test("the rank in words", () => {
    expect(rankWords(0.018465909090909092)).toBe("lower than 98% of days since 2018");
    expect(rankWords(0.9)).toBe("higher than 90% of days since 2018");
  });
});
