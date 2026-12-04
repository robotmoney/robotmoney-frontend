import { describe, expect, test } from "bun:test";
import { RANGES, inRange, periodReturn, rangeAdds, rangeStart, rebase } from "../../../frontend/public/assets/js/app/lib/timeframe.js";

describe("timeframe chips (RM-224)", () => {
  test("the four ranges, in order", () => {
    expect(RANGES.map((r) => r.label)).toEqual(["1M", "3M", "YTD", "Since inception"]);
  });

  test("a range ends on the last day and never starts before the record", () => {
    expect(rangeStart("1m", "2026-11-30", "2026-06-04")).toBe("2026-10-31");
    expect(rangeStart("ytd", "2026-11-30", "2026-06-04")).toBe("2026-06-04");
    expect(rangeStart("ytd", "2027-02-04", "2026-06-04")).toBe("2027-01-01");
    expect(rangeStart("3m", "2026-11-30", "2026-11-04")).toBe("2026-11-04");
    expect(rangeStart("all", "2026-11-30", "2026-11-04")).toBe("2026-11-04");
  });

  test("a chip as long as the record adds nothing", () => {
    expect(rangeAdds("3m", "2026-11-30", "2026-11-04")).toBe(false);
    expect(rangeAdds("1m", "2026-11-30", "2026-06-04")).toBe(true);
    expect(rangeAdds("all", "2026-11-30", "2026-11-30")).toBe(true);
  });

  test("inRange keeps the points on or after the range start", () => {
    const pts = ["2026-10-01", "2026-10-31", "2026-11-15", "2026-11-30"].map((date) => ({ date }));
    expect(inRange(pts, "1m").map((p) => p.date)).toEqual(["2026-10-31", "2026-11-15", "2026-11-30"]);
    expect(inRange([], "1m")).toEqual([]);
  });

  test("rebase starts every line at the base, so the end value reads as the return", () => {
    expect(rebase([null, 2, 3, null, 4], 100)).toEqual([null, 100, 150, null, 200]);
    expect(rebase([null, 0], 100)).toEqual([null, null]);
    expect(periodReturn([null, 2, 3])).toBe(0.5);
    expect(periodReturn([2])).toBeNull();
  });
});
