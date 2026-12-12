// Whole-percent targets (issue 1813): an applied Update rounds the swarm
// average to whole percents that sum to 100, by largest remainder, with a
// remainder tie settled to the sleeve that comes first in the published order.
import { expect, test } from "bun:test";
import { wholePercentTargets } from "../src/swarm/model-portfolio-targets.ts";

// The published sleeve order (allocation_framework.buckets).
const ORDER = ["conservative_defi_yield", "protocol_tokens", "real_world_assets", "hard_assets"];
const vec = (o: Record<string, number>) => Object.entries(o).map(([bucket, weight]) => ({ bucket, weight }));
const sum = (r: { percent: number }[] | null) => r!.reduce((a, b) => a + b.percent, 0);

test("the rounding sums to 100, for averages whose floors fall short by every amount", () => {
  const cases = [
    { conservative_defi_yield: 0.5, protocol_tokens: 0.07, real_world_assets: 0.29, hard_assets: 0.14 },
    { conservative_defi_yield: 0.255, protocol_tokens: 0.255, real_world_assets: 0.255, hard_assets: 0.235 },
    { conservative_defi_yield: 1 / 3, protocol_tokens: 1 / 3, real_world_assets: 0.33333334, hard_assets: 0 },
    { conservative_defi_yield: 0.24999999, protocol_tokens: 0.24999999, real_world_assets: 0.24999999, hard_assets: 0.25000003 },
    { conservative_defi_yield: 1, protocol_tokens: 0, real_world_assets: 0, hard_assets: 0 },
  ];
  for (const c of cases) {
    const r = wholePercentTargets(vec(c), ORDER);
    expect(sum(r)).toBe(100);
    expect(r!.every((t) => Number.isInteger(t.percent) && t.percent >= 0)).toBe(true);
  }
  expect(wholePercentTargets(vec(cases[0]!), ORDER)).toEqual([
    { id: "conservative_defi_yield", percent: 50 },
    { id: "protocol_tokens", percent: 7 },
    { id: "real_world_assets", percent: 29 },
    { id: "hard_assets", percent: 14 },
  ]);
});

test("the same average gives the same targets in any key order, always in the published order", () => {
  const entries = vec({ conservative_defi_yield: 0.4512, hard_assets: 0.0731, protocol_tokens: 0.2757, real_world_assets: 0.2 });
  const first = wholePercentTargets(entries, ORDER);
  const permutations = [
    [0, 1, 2, 3], [3, 2, 1, 0], [1, 3, 0, 2], [2, 0, 3, 1],
  ];
  for (const p of permutations) {
    expect(wholePercentTargets(p.map((i) => entries[i]!), ORDER)).toEqual(first);
  }
  expect(first!.map((t) => t.id)).toEqual(ORDER);
  expect(first).toEqual([
    { id: "conservative_defi_yield", percent: 45 },
    { id: "protocol_tokens", percent: 28 },
    { id: "real_world_assets", percent: 20 },
    { id: "hard_assets", percent: 7 },
  ]);
});

test("a remainder tie settles to the earlier sleeve in the published order", () => {
  // 45 / 7.5 / 27.5 / 20: protocol and hard assets tie at .5, one spare point.
  const tie = vec({ hard_assets: 0.075, protocol_tokens: 0.275, conservative_defi_yield: 0.45, real_world_assets: 0.2 });
  expect(wholePercentTargets(tie, ORDER)).toEqual([
    { id: "conservative_defi_yield", percent: 45 },
    { id: "protocol_tokens", percent: 28 },
    { id: "real_world_assets", percent: 20 },
    { id: "hard_assets", percent: 7 },
  ]);
  // The same average under the reverse order gives the point to hard assets.
  const reversed = [...ORDER].reverse();
  expect(Object.fromEntries(wholePercentTargets(tie, reversed)!.map((t) => [t.id, t.percent]))).toEqual({
    hard_assets: 8, real_world_assets: 20, protocol_tokens: 27, conservative_defi_yield: 45,
  });
  // A four-way tie at .25 with one spare point gives it to the first sleeve.
  expect(wholePercentTargets(vec({ conservative_defi_yield: 0.2525, protocol_tokens: 0.2525, real_world_assets: 0.2525, hard_assets: 0.2425 }), ORDER)).toEqual([
    { id: "conservative_defi_yield", percent: 26 },
    { id: "protocol_tokens", percent: 25 },
    { id: "real_world_assets", percent: 25 },
    { id: "hard_assets", percent: 24 },
  ]);
});

test("an average that does not name exactly the published sleeves is not rounded", () => {
  expect(wholePercentTargets(vec({ conservative_defi_yield: 0.5, protocol_tokens: 0.5 }), ORDER)).toBeNull();
  expect(wholePercentTargets(vec({ agent_tokens: 0.1, protocol_tokens: 0.3, real_world_assets: 0.3, conservative_defi_yield: 0.3 }), ORDER)).toBeNull();
  expect(wholePercentTargets(vec({ conservative_defi_yield: 0, protocol_tokens: 0, real_world_assets: 0, hard_assets: 0 }), ORDER)).toBeNull();
  expect(wholePercentTargets([...vec({ conservative_defi_yield: 0.5, protocol_tokens: 0.5, real_world_assets: 0 }), { bucket: "protocol_tokens", weight: 0 }], ORDER)).toBeNull();
});
