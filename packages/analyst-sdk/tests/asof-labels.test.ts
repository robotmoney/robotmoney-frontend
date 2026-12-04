// As-of regime labels (issue 1399): one regime run per decision date, cut at
// its as-of day; a repeat call with the same input and cache makes no run; every
// indicator percentile is a number or null, never NaN; and on the 8-year
// fixture (tests/fixtures/PROVENANCE.md) exactly 1 of 419 weekly as-of labels
// differed from one full-history run, as published with the prototype (PR 1397)
// under v3, and still 1 under v4 (issue 1652). The labels compute
// CURRENT_REGIME_VERSION, v5 (issue 1795): every day is kept as computed on its
// own day, so no as-of label differs from the full-history run. One v5 as-of
// run over the 8-year input takes several seconds, so the cases below sample
// fewer decisions than the 419 weekly ones.
import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as run from "../src/run.ts";
import { labelAt } from "../src/allocate/labels.ts";
import {
  asofLabels,
  decisionDates,
  hindsight,
  INDICATORS,
  labelCacheKey,
  parseRawHistory,
  CURRENT_REGIME_VERSION,
  REGIME_KNOWLEDGE_TIME,
  runRegime as runRegimeOutcome, requireComplete,
  toHistory,
  type AsofLabel,
  type RawIndicatorHistory,
} from "../src/index.ts";
// Each run here scores a complete day (issue 1655): an IncompleteDay fails the test.
const runRegime = (...a: Parameters<typeof runRegimeOutcome>) => requireComplete(runRegimeOutcome(...a));

const FIXTURE_8Y = join(import.meta.dir, "fixtures/allocate/raw-indicator-history-8y.csv");
const text8y = readFileSync(FIXTURE_8Y, "utf8");
const raw8y = toHistory(parseRawHistory(text8y));
const START = "2018-10-07";
const END = "2026-10-07";
// One v5 as-of run over the 8-year input takes several seconds.
setDefaultTimeout(300_000);
const finite = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? v : null);

/** A Map that counts its traffic. */
function countingCache() {
  const m = new Map<string, AsofLabel>();
  const n = { get: 0, hit: 0, set: 0 };
  return {
    n,
    get(k: string) {
      n.get++;
      const v = m.get(k);
      if (v) n.hit++;
      return v;
    },
    set(k: string, v: AsofLabel) {
      n.set++;
      m.set(k, v);
    },
  };
}

describe("decisionDates", () => {
  test("weekly: the start as-of the day before, then every Monday as-of the Friday before", () => {
    const d = decisionDates(START, END);
    expect(d.length).toBe(419);
    expect(d[0]).toEqual({ date: "2018-10-07", asof: "2018-10-06" });
    expect(d[1]).toEqual({ date: "2018-10-08", asof: "2018-10-05" });
    expect(d[d.length - 1]).toEqual({ date: "2026-10-05", asof: "2026-10-02" });
    for (const x of d.slice(1)) {
      expect(new Date(`${x.date}T00:00:00Z`).getUTCDay()).toBe(1);
      expect(new Date(`${x.asof}T00:00:00Z`).getUTCDay()).toBe(5);
    }
  });

  test("daily: every day, as-of the day before", () => {
    expect(decisionDates("2026-01-01", "2026-01-03", "daily")).toEqual([
      { date: "2026-01-01", asof: "2025-12-31" },
      { date: "2026-01-02", asof: "2026-01-01" },
      { date: "2026-01-03", asof: "2026-01-02" },
    ]);
  });

  test("a bad date, a reversed window or an unknown cadence throws", () => {
    expect(() => decisionDates("2026-02-30", END)).toThrow(RangeError);
    expect(() => decisionDates(END, START)).toThrow(RangeError);
    expect(() => decisionDates(START, END, "monthly" as never)).toThrow(RangeError);
  });
});

describe("asofLabels", () => {
  // Three weekly decisions in 2024, well inside the fixture.
  const ten = decisionDates("2024-03-04", "2024-05-13").slice(1, 4);

  test("3 weekly dates give the same labels as 3 separate runRegime(..., { asof }) calls, each a v5 run", () => {
    expect(ten.length).toBe(3);
    const labels = asofLabels(raw8y, { dates: ten });
    expect(labels.map((l) => l.date)).toEqual(ten.map((d) => d.date));
    for (const [i, d] of ten.entries()) {
      const r = runRegime(raw8y, { asof: d.asof });
      // Issue 1795: the as-of label's run is the served version's run.
      expect(r.version).toBe("v5");
      expect(r).toEqual(runRegime(raw8y, { asof: d.asof, version: CURRENT_REGIME_VERSION }));
      const last = r.dateAxis.length - 1;
      expect(r.dateAxis[last]).toBe(d.asof);
      expect(labels[i]!.asof).toBe(d.asof);
      expect(labels[i]!.label).toBe(r.result.regime[last] as never);
      expect(labels[i]!.composite).toBe(finite(r.result.composite[last]));
      // Issue 1798: the composite is the panel mean, and compositeRank the rank the label is cut on.
      expect(labels[i]!.compositeRank).toBe(finite(r.result.compositeRank![last]));
      expect(labels[i]!.compositeRank).not.toBe(labels[i]!.composite);
      expect(labels[i]!.compositePercentile).toBe(finite(r.result.compositePercentile[last]));
      for (const p of r.result.panels) {
        expect(labels[i]!.panels[p]!.label).toBe(r.result.panelRegimes[p]![last] as never);
        expect(labels[i]!.panels[p]!.percentile).toBe(finite(r.result.panelPercentiles[p]![last]));
      }
      for (const ind of INDICATORS) {
        const v = r.result.signed[ind.id]![last]!;
        expect(labels[i]!.indicators[ind.id]).toBe(Number.isFinite(v) ? v : null);
      }
    }
    // Not a constant: the labels are the regime's, which moves over the window.
    expect(labels.every((l) => l.label !== null)).toBe(true);
  });

  test("a second call with the same input and cache makes zero runRegime calls", () => {
    const cache = countingCache();
    const first = asofLabels(raw8y, { dates: ten, cache });
    expect(cache.n.set).toBe(3);
    const spy = spyOn(run, "runRegime");
    try {
      const second = asofLabels(raw8y, { dates: ten, cache });
      expect(spy).toHaveBeenCalledTimes(0);
      expect(cache.n.hit).toBe(3);
      expect(cache.n.set).toBe(3);
      expect(second).toEqual(first);
    } finally {
      spy.mockRestore();
    }
  });

  test("the spy sees runs: a cache miss calls runRegime once per date (control for the zero above)", () => {
    const spy = spyOn(run, "runRegime");
    try {
      asofLabels(raw8y, { dates: ten.slice(0, 2), cache: new Map() });
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  test("a changed input invalidates the cache", () => {
    const cache = countingCache();
    const two = ten.slice(0, 2);
    asofLabels(raw8y, { dates: two, cache });
    const changed: RawIndicatorHistory = { ...raw8y, VIX: raw8y.VIX!.map((p, i) => (i === 0 ? { ...p, value: p.value + 1 } : p)) };
    const spy = spyOn(run, "runRegime");
    try {
      asofLabels(changed, { dates: two, cache });
      expect(spy).toHaveBeenCalledTimes(2);
      expect(cache.n.hit).toBe(0);
      expect(cache.n.set).toBe(4);
    } finally {
      spy.mockRestore();
    }
  });

  test("the cache key names the version, the as-of day and the input hash", () => {
    const a = labelCacheKey("2024-03-01", "aa");
    // Issue 1795: the labels compute CURRENT_REGIME_VERSION, and the key names it.
    expect(a.startsWith("v5|")).toBe(true);
    expect(a.startsWith(`${CURRENT_REGIME_VERSION}|`)).toBe(true);
    expect(a).not.toBe(labelCacheKey("2024-03-08", "aa"));
    expect(a).not.toBe(labelCacheKey("2024-03-01", "bb"));
  });

  test("every indicator is present per date, a number or null, never NaN; a missing indicator is null", () => {
    const { VIX: _drop, ...noVix } = raw8y;
    const labels = asofLabels(noVix, { dates: ten.slice(0, 3) });
    for (const l of labels) {
      expect(Object.keys(l.indicators).sort()).toEqual(INDICATORS.map((i) => i.id).sort());
      for (const v of Object.values(l.indicators)) {
        if (v !== null) {
          expect(Number.isFinite(v)).toBe(true);
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(1);
        }
      }
      expect(l.indicators.VIX).toBeNull();
      expect(Object.values(l.indicators).filter((v) => v !== null).length).toBeGreaterThan(10);
      expect(JSON.stringify(l)).not.toContain("NaN");
    }
  });
});

describe("hindsight on the 8-year fixture", () => {
  test("the fixture is the file PROVENANCE.md records", () => {
    const prov = readFileSync(join(import.meta.dir, "fixtures/PROVENANCE.md"), "utf8");
    const sha = createHash("sha256").update(text8y).digest("hex");
    expect(prov).toContain(`\`allocate/raw-indicator-history-8y.csv\` sha256 \`${sha}\``);
  });

  test(
    // Issue 1652: under v4 (labels cut on the composite) one label still
    // differed, on 2021-07-19. Under v3, as published with the prototype, it
    // was 2018-10-22. Issue 1708 (factor joins the composite): none differed
    // under v4. Issue 1795: the labels compute v5, whose every day is kept as
    // computed on its own day; every 42nd of the 419 weekly decisions is
    // compared, since a v5 as-of run takes several seconds.
    "0 of 10 sampled weekly as-of labels differ from one full-history run (v5, three panels)",
    () => {
      const all = decisionDates(START, END);
      expect(all.length).toBe(419);
      const labels = asofLabels(raw8y, { dates: all.filter((_, i) => i % 42 === 0) });
      expect(labels.length).toBe(10);
      const h = hindsight(raw8y, labels, END);
      expect(h.compared).toBe(10);
      expect(h.differ).toBe(0);
      expect(h.dates).toEqual([]);
    },
    { timeout: 900_000 },
  );
});

// Issue 1733: a run under knowledge-time rules reads each value at the version
// known on its as-of day, so ICSA revisions known a week after each first
// release never change a v4 label. Issue 1795: the as-of labels compute v5,
// whose rules read the registry's series by period date (REGIME_KNOWLEDGE_TIME.v5
// is false, D96), so a revision dated on its period does reach a v5 label.
describe("revision-at-asof selection (issue 1733)", () => {
  const revise = (v: number, i: number) => v * (i % 2 ? 1.5 : 0.6);
  const icsaKnown = (date: string) => `${new Date(Date.parse(`${date}T00:00:00Z`) + 12 * 86_400_000).toISOString().slice(0, 10)}T13:30:00Z`;
  const revised: RawIndicatorHistory = {
    ...raw8y,
    ICSA: [...raw8y.ICSA!, ...raw8y.ICSA!.map((p, i) => ({ date: p.date, value: revise(p.value, i), known: icsaKnown(p.date) }))],
  };
  const leaked: RawIndicatorHistory = { ...raw8y, ICSA: raw8y.ICSA!.map((p, i) => ({ date: p.date, value: revise(p.value, i) })) };
  const dates = decisionDates("2024-03-04", "2024-03-25").slice(0, 2);

  test("given a revised fixture, a v4 label uses the value known at each as-of day; the v5 as-of labels read by period date", () => {
    // v4 (knowledge time): the revision known after the as-of day never changes the label.
    const v4Label = (h: RawIndicatorHistory, d: (typeof dates)[number]) => labelAt(runRegime(h, { asof: d.asof, version: "v4" }), d.date, d.asof);
    for (const d of dates) {
      expect(v4Label(revised, d)).toEqual(v4Label(raw8y, d));
      // Non-vacuity: the revisions read by period date change ICSA's figure.
      expect(v4Label(leaked, d).indicators.ICSA).not.toBe(v4Label(raw8y, d).indicators.ICSA);
    }
    // v5 (period date): the as-of labels read the revision.
    expect(REGIME_KNOWLEDGE_TIME[CURRENT_REGIME_VERSION]).toBe(false);
    const first = asofLabels(raw8y, { dates });
    expect(asofLabels(revised, { dates }).map((l) => l.indicators.ICSA)).not.toEqual(first.map((l) => l.indicators.ICSA));
  });
});
