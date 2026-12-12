// lib/vault-history.js: the Robot Money Vault's daily history (#1788), read
// for /vault's Performance chart and figures and Holdings over time.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { niceTicks, rangeOf, rangesFor, readHistory, returnsOf, signedPct } from "../../../frontend/public/assets/js/app/lib/vault-history.js";

const day = (date: string, price: number | null, weights: Record<string, number> | null = null) => ({ date, price, nav: 1000, weights });

describe("readHistory", () => {
  test("oldest first, one reading a calendar day, a missing day a reading of nulls", () => {
    const h = readHistory({ days: [day("2026-06-03", 1.02), day("2026-06-01", 1), day("bad", 2)] });
    expect(h.map((d) => d.date)).toEqual(["2026-06-01", "2026-06-02", "2026-06-03"]);
    expect(h[1]).toEqual({ date: "2026-06-02", price: null, nav: null, weights: null });
  });
  test("an unreadable answer is an empty history", () => {
    expect(readHistory(null)).toEqual([]);
    expect(readHistory({ days: "x" })).toEqual([]);
  });
  test("a zero or negative price is missing, not a reading", () => {
    expect(readHistory({ days: [day("2026-06-01", 0)] })[0].price).toBeNull();
  });
  // Issue 1788: the route's own answer, captured by backend/tests/flow-vault-history.test.ts
  // (which asserts the route serves exactly this text): 1 Dec, no sample on 2 Dec, 3 Dec.
  test("a response captured from GET /api/public/flow/vault/history reads as one reading a day, nulls on the left-out day", () => {
    const captured = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "flow-vault-history.json"), "utf8"));
    expect(readHistory(captured)).toEqual([
      { date: "2026-12-01", price: 1.000913, nav: 2999.34, weights: { "0": 2500, "1": 7470, idle: 30 } },
      { date: "2026-12-02", price: null, nav: null, weights: null },
      { date: "2026-12-03", price: 1.003335, nav: 3010, weights: { "0": 2600, "1": 7380, idle: 20 } },
    ]);
  });
});

describe("returnsOf", () => {
  const days = readHistory({ days: Array.from({ length: 120 }, (_, i) => day(new Date(Date.UTC(2026, 5, 1) + i * 86_400_000).toISOString().slice(0, 10), 1 + i / 1000)) });
  test("windows from the share price; one longer than the record says nothing", () => {
    const r = returnsOf(days);
    expect(r.si).toBeCloseTo(1.119 / 1 - 1, 6);
    expect(r.m1).toBeCloseTo(1.119 / 1.089 - 1, 6);
    expect(r.m3).toBeCloseTo(1.119 / 1.028 - 1, 6);
    expect(r.siAnnual).toBeNull();
    expect(r.apy7).toBeCloseTo((1.119 / 1.112 - 1) * (365 / 7), 6);
  });
  test("year to date runs from the first reading when the vault opened this year", () => {
    expect(returnsOf(days).ytd).toBeCloseTo(returnsOf(days).si as number, 9);
  });
  test("fewer than two prices: nothing", () => {
    expect(returnsOf(days.slice(0, 1)).si).toBeNull();
  });
});

describe("ranges", () => {
  const days = readHistory({ days: Array.from({ length: 50 }, (_, i) => day(new Date(Date.UTC(2026, 9, 1) + i * 86_400_000).toISOString().slice(0, 10), 1)) });
  test("1M is the last 30 days and its end", () => {
    const r = rangeOf(days, "1m");
    expect(r[r.length - 1].date).toBe(days[days.length - 1].date);
    expect(r.length).toBe(31);
  });
  test("a range longer than the record is not offered", () => {
    expect(rangesFor(days).map((r) => r.key)).toEqual(["1m", "ytd", "all"]);
  });
});

test("niceTicks: round steps inside the range", () => {
  expect(niceTicks(0.9388, 1.1091)).toEqual([0.95, 1, 1.05, 1.1]);
  expect(niceTicks(-0.052, 0.12)).toEqual([-0.05, 0, 0.05, 0.1]);
});

test("signedPct: the glyph first, a minus sign, zero unsigned", () => {
  expect(signedPct(0.0384)).toBe("+3.8%");
  expect(signedPct(-0.012)).toBe("−1.2%");
  expect(signedPct(0.0001)).toBe("0.0%");
  expect(signedPct(null)).toBe("–");
});
