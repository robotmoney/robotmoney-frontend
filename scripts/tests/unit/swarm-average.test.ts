import { describe, expect, test } from "bun:test";
import {
  biggestMoves, bucketKeys, largestMove, sleeveMoves, turnover, weightMap, weightlessRuns, widestSpread,
} from "../../../frontend/public/assets/js/app/lib/swarm-average.js";

// The model portfolio's swarm page (RM-224) reads the swarm average session
// by session through these. Fixtures are real production figures.
describe("swarm average (RM-224)", () => {
  test("weights read from either shape, keyed by bucket id, in percent", () => {
    expect(weightMap([{ bucket: "conservative_defi_yield", weight: 0.5 }, { bucket: "hard_assets", weight: 0.14 }]))
      .toEqual({ conservative_defi_yield: 50, hard_assets: 14 });
    expect(weightMap({ "Conservative DeFi Yield": 0.95, agent_tokens: 0.05 }))
      .toEqual({ conservative_defi_yield: 95, agent_tokens: 5 });
    expect(weightMap([])).toBeNull();
    expect(weightMap(null)).toBeNull();
  });

  test("bucket keys come out in the published order", () => {
    expect(bucketKeys([{ hard_assets: 1 }, { conservative_defi_yield: 1, agent_tokens: 1 }]))
      .toEqual(["conservative_defi_yield", "agent_tokens", "hard_assets"]);
  });

  test("turnover is half the sum of the sleeve-by-sleeve differences", () => {
    // 23 Nov to 24 Nov 2026: 48.0/4.3/33.0/14.7 to 51.5/4.5/23.5/20.5.
    const a = { conservative_defi_yield: 48, protocol_tokens: 4.3, real_world_assets: 33, hard_assets: 14.7 };
    const b = { conservative_defi_yield: 51.5, protocol_tokens: 4.5, real_world_assets: 23.5, hard_assets: 20.5 };
    expect(turnover(a, b)).toBe(9.5);
    // A sleeve one side lacks counts as 0 there: a full swap trades all of it.
    expect(turnover({ agent_tokens: 5, conservative_defi_yield: 95 }, { hard_assets: 5, conservative_defi_yield: 95 })).toBe(5);
    expect(turnover(null, b)).toBeNull();
  });

  test("moves list rises first, cuts last, and the largest either way", () => {
    const a = { conservative_defi_yield: 48, protocol_tokens: 4.3, real_world_assets: 33, hard_assets: 14.7 };
    const b = { conservative_defi_yield: 51.5, protocol_tokens: 4.5, real_world_assets: 23.5, hard_assets: 20.5 };
    expect(sleeveMoves(a, b).map((m) => [m.key, m.d])).toEqual([
      ["hard_assets", 5.8], ["conservative_defi_yield", 3.5], ["protocol_tokens", 0.2], ["real_world_assets", -9.5],
    ]);
    expect(largestMove(a, b)).toMatchObject({ key: "real_world_assets", d: -9.5 });
    expect(largestMove(a, a)).toBeNull();
  });

  test("the biggest moves are picked largest first, kept apart, returned oldest first", () => {
    const pts = [
      { when: "2026-11-01", w: { a: 50, b: 50 } },
      { when: "2026-11-02", w: { a: 60, b: 40 } }, // 10
      { when: "2026-11-03", w: { a: 61, b: 39 } }, // 1
      { when: "2026-11-10", w: { a: 41, b: 59 } }, // 20
      { when: "2026-11-11", w: { a: 56, b: 44 } }, // 15, a day after the 20
      { when: "2026-11-20", w: { a: 56, b: 44 } }, // 0
    ];
    expect(biggestMoves(pts, 2)).toEqual([3, 4]);
    expect(biggestMoves(pts, 2, 0, 3)).toEqual([1, 3]);
    // A timeframe starting at index 4 still measures index 4 against index 3.
    expect(biggestMoves(pts, 6, 4)).toEqual([4]);
    expect(biggestMoves(pts, 6)).toEqual([1, 2, 3, 4]);
  });

  test("the widest spread across the views, read against the target", () => {
    const views = [
      { conservative_defi_yield: 56, real_world_assets: 24 },
      { conservative_defi_yield: 46, real_world_assets: 20 },
      { conservative_defi_yield: 58, real_world_assets: 24 },
    ];
    expect(widestSpread(views, { conservative_defi_yield: 50, real_world_assets: 29 }))
      .toEqual({ key: "conservative_defi_yield", min: 46, max: 58, n: 3, target: 50, side: "both" });
    expect(widestSpread(views, { conservative_defi_yield: 60 })?.side).toBe("below");
    expect(widestSpread(views, null)?.side).toBe("none");
    expect(widestSpread([views[0]], null)).toBeNull();
    expect(widestSpread([{ a: 10 }, { a: 10.5 }], null)).toBeNull();
  });

  test("runs of sessions with no weights, between two that set them", () => {
    const rows = [
      { date: "2026-08-03", w: { a: 1 } },
      { date: "2026-08-06", w: null },
      { date: "2026-08-07", w: null },
      { date: "2026-09-20", w: null },
      { date: "2026-09-21", w: { a: 1 } },
      { date: "2026-09-22", w: null },
      { date: "2026-09-23", w: { a: 1 } },
    ];
    const runs = weightlessRuns(rows, 3);
    expect(runs.map((r) => [r.held.date, r.first.date, r.last.date, r.next.date, r.n]))
      .toEqual([["2026-08-03", "2026-08-06", "2026-09-20", "2026-09-21", 3]]);
    expect(weightlessRuns(rows, 1)).toHaveLength(2);
  });
});
