// As-of regime labels, the second half of asof-labels.test.ts (split so the two
// halves land in different CI shards, docs/plans/ci-reduction-engineering.md,
// part 9): hindsight on the 8-year fixture (tests/fixtures/PROVENANCE.md),
// where no v5 as-of label differs from the full-history run (issue 1795), and
// the revision-at-as-of selection (issue 1733).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { labelAt } from "../src/allocate/labels.ts";
import {
  asofLabels,
  decisionDates,
  hindsight,
  parseRawHistory,
  CURRENT_REGIME_VERSION,
  REGIME_KNOWLEDGE_TIME,
  runRegime as runRegimeOutcome, requireComplete,
  toHistory,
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
