// Issue 1790: each rmFUND holding's value, price and lending yield, read at
// the vault feed's indexed block and merged into GET /api/public/flow/vault.
//
// - valueUsdc: the fund's own assetValue(index), USDC base units.
// - priceUsdc: kind 0 (USDC lent through an adapter) is par, "1"; kind 1 (a
//   token held in the vault) is assetValue over `held` in whole tokens, so it
//   agrees with the fund's NAV. No spot price source is used.
// - apyBps: kind 0 only, from the venue's own rate at the asset's `pool`,
//   compounded per second over a 365-day year.
// A read that fails is served as null, never "0", and never fails the feed.
import { config } from "../config.ts";
import { encodeAddressArg, encodeUint256Arg, rpcBatchRequest } from "./base-rpc-client.ts";

/** The lending adapters by address, lowercase: the same map as VENUES in frontend/public/assets/js/app/lib/deposit/manifest.js. */
export const VENUES: Readonly<Record<string, "Aave" | "Moonwell" | "Compound">> = Object.freeze({
  "0x1ccaa5fd0cd17df9f1e4c278bf372476dd86be55": "Aave",
  "0x74d61d7417a47bd4f15ea7338383c86527bda065": "Moonwell",
  "0x1420381b3bf85a669a9be73bc5ec14c76a73ca24": "Compound",
});
export const SECONDS_PER_YEAR = 31_536_000;

const ASSET_VALUE = "0x57e937c5"; // assetValue(uint256)
const AAVE_RESERVE_DATA = "0x35ea6a75"; // getReserveData(address): currentLiquidityRate is word 2, ray
const COMPOUND_UTILIZATION = "0x7eb71131"; // getUtilization()
const COMPOUND_SUPPLY_RATE = "0xd955759d"; // getSupplyRate(uint256): per second, 1e18
const MOONWELL_SUPPLY_RATE = "0xd3bd2c72"; // supplyRatePerTimestamp(): per second, 1e18

/** A yearly yield in whole bps from a per-second rate, compounded each second over a year. */
export function apyBpsFromPerSecond(rate: number): number | null {
  if (!Number.isFinite(rate) || rate < 0) return null;
  return Math.round(Math.expm1(SECONDS_PER_YEAR * Math.log1p(rate)) * 10_000);
}

/** A venue's raw rate as whole-bps APY: Aave's yearly ray rate, or a per-second 1e18 rate. */
export function venueApyBps(venue: "Aave" | "Moonwell" | "Compound", raw: bigint): number | null {
  const perSecond = venue === "Aave" ? Number(raw) / 1e27 / SECONDS_PER_YEAR : Number(raw) / 1e18;
  return apyBpsFromPerSecond(perSecond);
}

/** USDC per one whole token, at most 6 decimal places (floored), from a USDC base-unit value. */
export function wholeTokenPriceUsdc(valueUsdc: bigint, held: bigint, decimals: number): string | null {
  if (held <= 0n || valueUsdc < 0n) return null;
  const micro = (valueUsdc * 10n ** BigInt(decimals)) / held;
  const whole = micro / 1_000_000n, frac = (micro % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

type Holding = { index: number; kind: string; adapter: string; pool: string; held: string; decimals: number | null };
export type HoldingFigures = { valueUsdc: string | null; priceUsdc: string | null; apyBps: number | null };

/** Each holding's value, price and APY at the indexed block. Any failed read is null. */
export async function readHoldingFigures(fund: string, holdings: readonly Holding[], block: number, expectedHash: string, batch = rpcBatchRequest<unknown>): Promise<HoldingFigures[]> {
  const blockTag = `0x${block.toString(16)}`;
  // One batch at the block, with the header last; a changed block serves every figure null.
  const read = async (calls: { to: string; data: string }[]): Promise<(bigint[] | null)[]> => {
    if (!calls.length) return [];
    try {
      const results = await batch([...calls.map((call) => ({ method: "eth_call", params: [call, blockTag] })), { method: "eth_getBlockByNumber", params: [blockTag, false] }], { rpcUrl: config.baseRpcUrl });
      const header = results.pop();
      if (!header?.ok || typeof header.result !== "object" || header.result === null || !("hash" in header.result) || typeof header.result.hash !== "string" || header.result.hash.toLowerCase() !== expectedHash.toLowerCase()) return calls.map(() => null);
      return calls.map((_, i) => {
        const r = results[i];
        if (!r?.ok || typeof r.result !== "string" || !/^0x(?:[0-9a-fA-F]{64})+$/.test(r.result)) return null;
        const hex = r.result.slice(2);
        return Array.from({ length: hex.length / 64 }, (_, w) => BigInt(`0x${hex.slice(64 * w, 64 * w + 64)}`));
      });
    } catch {
      return calls.map(() => null);
    }
  };
  const venueOf = (h: Holding) => (h.kind === "0" ? VENUES[h.adapter.toLowerCase()] ?? null : null);
  const rateCall = (h: Holding) => {
    const venue = venueOf(h);
    if (venue === "Aave") return { to: h.pool, data: `${AAVE_RESERVE_DATA}${encodeAddressArg(config.vault.usdc)}` };
    if (venue === "Compound") return { to: h.pool, data: COMPOUND_UTILIZATION };
    if (venue === "Moonwell") return { to: h.pool, data: MOONWELL_SUPPLY_RATE };
    return null;
  };
  const rated = holdings.filter((h) => rateCall(h) !== null);
  const first = await read([...holdings.map((h) => ({ to: fund, data: `${ASSET_VALUE}${encodeUint256Arg(BigInt(h.index))}` })), ...rated.map((h) => rateCall(h)!)]);
  const values = first.slice(0, holdings.length), rates = first.slice(holdings.length);
  // Compound's supply rate takes its utilization, read at the same block.
  const compound = rated.map((h, i) => ({ h, i })).filter(({ h, i }) => venueOf(h) === "Compound" && rates[i]?.length === 1);
  const supply = await read(compound.map(({ h, i }) => ({ to: h.pool, data: `${COMPOUND_SUPPLY_RATE}${encodeUint256Arg(rates[i]![0]!)}` })));
  compound.forEach(({ i }, j) => { rates[i] = supply[j] ?? null; });
  return holdings.map((h) => {
    const held = BigInt(h.held);
    const value = values[holdings.indexOf(h)];
    const valueUsdc = held === 0n ? 0n : value?.length === 1 ? value[0]! : null;
    const priceUsdc = held === 0n || valueUsdc === null ? null : h.kind === "0" ? "1" : h.kind === "1" && h.decimals !== null ? wholeTokenPriceUsdc(valueUsdc, held, h.decimals) : null;
    const venue = venueOf(h), r = venue ? rates[rated.indexOf(h)] : null;
    const raw = !venue || !r ? null : venue === "Aave" ? (r.length >= 3 ? r[2]! : null) : r.length === 1 ? r[0]! : null;
    return { valueUsdc: valueUsdc?.toString() ?? null, priceUsdc, apyBps: venue && raw !== null ? venueApyBps(venue, raw) : null };
  });
}

/** The vault with each holding's figures and their times, and the gap between NAV and what the holdings add up to. */
export function withHoldingFigures<V extends { navUsdc: string; idleUsdc: string; holdings: object[] }>(vault: V, figures: readonly HoldingFigures[], time: string) {
  const holdings = vault.holdings.map((h, i) => {
    const f = figures[i] ?? { valueUsdc: null, priceUsdc: null, apyBps: null };
    return { ...h, valueUsdc: f.valueUsdc, priceUsdc: f.priceUsdc, priceAt: time, apyBps: f.apyBps, apyAt: f.apyBps === null ? null : time };
  });
  const navGapUsdc = holdings.some((h) => h.valueUsdc === null) ? null : (BigInt(vault.navUsdc) - holdings.reduce((t, h) => t + BigInt(h.valueUsdc!), 0n) - BigInt(vault.idleUsdc)).toString();
  return { ...vault, holdings, navGapUsdc };
}
