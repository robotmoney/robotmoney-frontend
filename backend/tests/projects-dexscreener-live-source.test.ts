// Issue 1810: the live source's batched DexScreener read, with fetch stubbed at
// the process boundary (no network). It asks /tokens/v1/<chain>/<addresses>,
// wraps the array answer as { pairs }, refuses more than 30 addresses before any
// request, throws 'dexscreener <status>' on a non-2xx answer, and starts
// consecutive requests at least 250 ms apart (240 a minute, under the
// documented 300).
import { test, expect, afterEach } from "bun:test";
import { liveProjectsDataSource } from "../src/projects/access/live-source.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";

interface Seen {
  url: string;
  at: number;
}

function stub(answer: () => Response): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    seen.push({ url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, at: Date.now() });
    return answer();
  }) as typeof fetch;
  return seen;
}

test("requests /tokens/v1/<chain>/<comma-separated addresses> and wraps the array answer as pairs", async () => {
  const arr = [
    { chainId: "base", baseToken: { address: A }, liquidity: { usd: 10 } },
    { chainId: "base", baseToken: { address: B }, liquidity: { usd: 20 } },
  ];
  const seen = stub(() => new Response(JSON.stringify(arr), { status: 200 }));
  const payload = await liveProjectsDataSource.dexScreenerTokens("base", [A, B]);
  expect(seen.map((s) => s.url)).toEqual([`https://api.dexscreener.com/tokens/v1/base/${A},${B}`]);
  expect(payload).toEqual({ pairs: arr });
});

test("rejects 31 addresses without sending a request", async () => {
  const seen = stub(() => new Response("[]", { status: 200 }));
  const addrs = Array.from({ length: 31 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`);
  await expect(liveProjectsDataSource.dexScreenerTokens("base", addrs)).rejects.toThrow(/30/);
  expect(seen.length).toBe(0);
});

test("throws 'dexscreener 429' on a 429 answer", async () => {
  stub(() => new Response("rate limited", { status: 429 }));
  await expect(liveProjectsDataSource.dexScreenerTokens("base", [A])).rejects.toThrow("dexscreener 429");
});

test("starts consecutive requests at least 250 ms apart", async () => {
  const seen = stub(() => new Response("[]", { status: 200 }));
  for (let i = 0; i < 4; i++) await liveProjectsDataSource.dexScreenerTokens("base", [i % 2 ? A : B]);
  expect(seen.length).toBe(4);
  for (let i = 1; i < seen.length; i++) expect(seen[i]!.at - seen[i - 1]!.at).toBeGreaterThanOrEqual(250);
});
