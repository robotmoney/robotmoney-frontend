import { config } from "../config.ts";
import { encodeDecimalsCall, encodeUint256Arg, rpcBatchRequest } from "./base-rpc-client.ts";

const SYMBOL_CALL = "0x95d89b41"; // symbol()
/** Settlement prices are USDC base units per share base unit, scaled by 10^36. */
export const PRICE_SCALE = 10n ** 36n;

/** An ERC-20 decimals() word, or null when unread or out of range. */
function decodeDecimals(raw: string | null): number | null {
  if (!raw || !/^0x[0-9a-fA-F]{64}$/.test(raw)) return null;
  const value = BigInt(raw);
  return value <= 255n ? Number(value) : null;
}
/** An ERC-20 symbol(): an ABI string, or a bytes32 on older tokens. Null when unreadable. */
function decodeSymbol(raw: string | null): string | null {
  if (!raw || !/^0x(?:[0-9a-fA-F]{64})+$/.test(raw)) return null;
  const hex = raw.slice(2);
  let bytes: string;
  if (hex.length === 64) bytes = hex.replace(/(?:00)+$/, "");
  else {
    if (BigInt(`0x${hex.slice(0, 64)}`) !== 32n) return null;
    const length = BigInt(`0x${hex.slice(64, 128)}`);
    if (length > 64n || hex.length < 128 + Number(length) * 2) return null;
    bytes = hex.slice(128, 128 + Number(length) * 2);
  }
  const text = Buffer.from(bytes, "hex").toString("utf8");
  return text.length > 0 && /^[\x20-\x7e]+$/.test(text) ? text : null;
}
/** USDC base units for one whole share, from a PRICE_SCALE price; null without share decimals. */
export function wholeSharePriceUsdc(sharePrice: bigint, shareDecimals: number | null): string | null {
  return shareDecimals === null ? null : (sharePrice * 10n ** BigInt(shareDecimals) / PRICE_SCALE).toString();
}

/** Read the deployed fund and queue at the same indexed block. */
export async function readFlowVault(queue: string, fund: string, block: number, expectedHash: string, batch = rpcBatchRequest<unknown>) {
  const blockTag = `0x${block.toString(16)}`;
  const read = async (calls: { to: string; data: string }[], optional: number[] = []) => {
    const results = await batch([...calls.map((call) => ({ method: "eth_call", params: [call, blockTag] })), { method: "eth_getBlockByNumber", params: [blockTag, false] }], { rpcUrl: config.baseRpcUrl });
    const header = results.pop();
    if (!header?.ok || typeof header.result !== "object" || header.result === null || !("hash" in header.result) || typeof header.result.hash !== "string" || header.result.hash.toLowerCase() !== expectedHash.toLowerCase()) throw new Error("indexed block changed");
    return results.map((result, i) => { if (!result.ok || typeof result.result !== "string") { if (optional.includes(i)) return null; throw new Error("fund read failed"); } return result.result; });
  };
  const selectors = ["0x2d39d674", "0x18160ddd", "0x79502c55", "0x6ad0690a", "0x76671808", "0x71d53fe4", "0x9f163905", "0x7d53d9c1", "0x2eee90e3"];
  const results = await read(selectors.map((data, i) => ({ to: [3, 4, 5].includes(i) ? queue : fund, data })));
  const words = (value: string | null | undefined): bigint[] => {
    if (!value || !/^0x(?:[0-9a-fA-F]{64})+$/.test(value)) throw new Error("invalid fund ABI result");
    return Array.from({ length: (value.length - 2) / 64 }, (_, i) => BigInt(`0x${value.slice(2 + 64 * i, 66 + 64 * i)}`));
  };
  const [nav, supply, fundConfig, live, epoch, params, targetsRaw, assetsRaw, heldRaw] = results.map(words);
  if (nav!.length !== 2 || supply!.length !== 1 || fundConfig!.length !== 4 || live!.length !== 7 || epoch!.length !== 1 || params!.length !== 21) throw new Error("invalid fund state");
  if ([live![0], live![1], live![3], live![4]].some((v) => v !== 0n && v !== 1n)) throw new Error("invalid liveness flag");
  if (targetsRaw![0] !== 32n || assetsRaw![0] !== 32n || heldRaw![1] !== 64n) throw new Error("invalid fund array offset");
  const count = Number(targetsRaw![1]);
  if (!Number.isSafeInteger(count) || count < 0 || count > 100 || targetsRaw!.length !== count + 2 || assetsRaw![1] !== BigInt(count) || assetsRaw!.length !== 2 + count * 11 || heldRaw![2] !== BigInt(count) || heldRaw!.length !== 3 + count) throw new Error("invalid fund array lengths");
  const address = (value: bigint) => { if (value >= (1n << 160n)) throw new Error("invalid fund address"); return `0x${value.toString(16).padStart(40, "0")}`; };
  const holdings = Array.from({ length: count }, (_, i) => {
    const a = assetsRaw!.slice(2 + i * 11, 2 + (i + 1) * 11);
    if (a[1] !== 0n && a[1] !== 1n) throw new Error("invalid asset active flag");
    return { index: i, kind: a[0]!.toString(), active: a[1] === 1n, capBps: a[2]!.toString(), adapter: address(a[3]!), token: address(a[4]!), pool: address(a[5]!), held: heldRaw![3 + i]!.toString(), targetBps: targetsRaw![2 + i]!.toString(), symbol: null as string | null, decimals: null as number | null };
  });
  // Issue 1793: the fund's own decimals() and each holding's symbol and
  // decimals are optional reads beside the epoch cutoff. A failed read serves
  // null, never a guessed scale or zero.
  const tokenCalls = holdings.flatMap((h) => [{ to: h.token, data: SYMBOL_CALL }, { to: h.token, data: encodeDecimalsCall() }]);
  const second = [{ to: queue, data: `0x648c691a${encodeUint256Arg(epoch![0]!)}` }, { to: fund, data: `0x07a2d13a${encodeUint256Arg(1_000_000n)}` }, { to: fund, data: encodeDecimalsCall() }, ...tokenCalls];
  const [settle, priceRaw, decimalsRaw, ...tokens] = await read(second, second.map((_, i) => i).slice(1));
  const fundDecimals = decodeDecimals(decimalsRaw ?? null);
  const shareDecimals = fundDecimals !== null && fundDecimals <= 77 ? fundDecimals : null;
  holdings.forEach((h, i) => { h.symbol = decodeSymbol(tokens[2 * i] ?? null); h.decimals = decodeDecimals(tokens[2 * i + 1] ?? null); });
  const single = (raw: string | null) => { if (raw === null || raw === "0x") return null; const value = words(raw); if (value.length !== 1) throw new Error("invalid price result"); return value[0]!; };
  const price = single(priceRaw ?? null);
  // One whole share is 10^decimals share base units, read at the same block.
  const wholeRaw = shareDecimals === null ? null : (await read([{ to: fund, data: `0x07a2d13a${encodeUint256Arg(10n ** BigInt(shareDecimals))}` }], [0]))[0] ?? null;
  const whole = wholeRaw && /^0x[0-9a-fA-F]{64}$/.test(wholeRaw) ? BigInt(wholeRaw) : null;
  const settleWords = words(settle);
  if (settleWords.length !== 1 || settleWords[0]! < params![1]! + params![18]!) throw new Error("invalid epoch cutoff");
  const navValue = nav![0]!, cap = fundConfig![0]!;
  return {
    navUsdc: navValue.toString(), navObservedAt: nav![1]!.toString(), totalShares: supply![0]!.toString(),
    tvlCapUsdc: cap.toString(), roomAtLastGoodNavUsdc: (cap > navValue ? cap - navValue : 0n).toString(), perDepositCapUsdc: fundConfig![1]!.toString(), exitFeeBps: fundConfig![2]!.toString(),
    shareDecimals, sharePriceUsdc: whole?.toString() ?? null, pricePerMillionSharesUsdc: price?.toString() ?? null, priceBinding: false, idleUsdc: heldRaw![0]!.toString(), holdings,
    keeperConfigured: live![0] === 1n, queuePaused: live![1] === 1n, queuePausedUntil: live![2]!.toString(), depositsStopped: live![3] === 1n, windDown: live![4] === 1n,
    epoch: epoch![0]!.toString(), settleableAt: settleWords[0]!.toString(), cancelCutoff: (settleWords[0]! - params![1]! - params![18]!).toString(),
  };
}

/**
 * Issue 1789: the fund's `depositsPaused()` and `depositsPausedUntil()` at the
 * indexed block, refused when that block is no longer the indexed one.
 */
export async function readFundDepositPause(fund: string, block: number, expectedHash: string, batch = rpcBatchRequest<unknown>): Promise<{ depositsPaused: boolean; depositsPausedUntil: string }> {
  const blockTag = `0x${block.toString(16)}`;
  const results = await batch([
    { method: "eth_call", params: [{ to: fund, data: "0x60da3e83" }, blockTag] }, // depositsPaused()
    { method: "eth_call", params: [{ to: fund, data: "0x55b39798" }, blockTag] }, // depositsPausedUntil()
    { method: "eth_getBlockByNumber", params: [blockTag, false] },
  ], { rpcUrl: config.baseRpcUrl });
  const header = results[2];
  if (!header?.ok || typeof header.result !== "object" || header.result === null || !("hash" in header.result) || typeof header.result.hash !== "string" || header.result.hash.toLowerCase() !== expectedHash.toLowerCase()) throw new Error("indexed block changed");
  const word = (result: (typeof results)[number] | undefined) => {
    if (!result?.ok || typeof result.result !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(result.result)) throw new Error("fund pause read failed");
    return BigInt(result.result);
  };
  const paused = word(results[0]), until = word(results[1]);
  if (paused !== 0n && paused !== 1n) throw new Error("invalid deposits paused flag");
  return { depositsPaused: paused === 1n, depositsPausedUntil: until.toString() };
}

/** One hourly sample of the fund, as `flow.vault_sample` records it (issue 1788). */
export interface FlowVaultSample {
  /** `lastGoodNav()`, USDC base units. */
  navUsdc: string;
  /** `totalSupply()`, share base units. */
  totalShares: string;
  /** The fund's `decimals()`, or null when unreadable. */
  shareDecimals: number | null;
  /** USDC base units for one whole share, rounded half up; null at zero supply or unknown decimals. */
  sharePriceUsdc: string | null;
  /** `currentWeightsBps()`: basis points of net assets by holding index, plus `idle`. */
  weights: Record<string, number>;
}

/** USDC base units per whole share from net assets and supply, rounded half up (issue 1788). */
export function flowSampleSharePrice(navUsdc: bigint, totalShares: bigint, shareDecimals: number | null): bigint | null {
  if (totalShares === 0n || shareDecimals === null) return null;
  return (2n * navUsdc * 10n ** BigInt(shareDecimals) + totalShares) / (2n * totalShares);
}

/**
 * Issue 1788: the fund's `lastGoodNav()`, `totalSupply()`, `decimals()` and
 * `currentWeightsBps()` in ONE batch at the indexed block, refused when that
 * block's hash is no longer the indexed one.
 */
export async function readFlowVaultSample(fund: string, block: number, expectedHash: string, batch = rpcBatchRequest<unknown>): Promise<FlowVaultSample> {
  const blockTag = `0x${block.toString(16)}`;
  const calls = ["0x2d39d674", "0x18160ddd", encodeDecimalsCall(), "0xfb5e5b17"]; // lastGoodNav(), totalSupply(), decimals(), currentWeightsBps()
  const results = await batch([...calls.map((data) => ({ method: "eth_call", params: [{ to: fund, data }, blockTag] })), { method: "eth_getBlockByNumber", params: [blockTag, false] }], { rpcUrl: config.baseRpcUrl });
  const header = results[calls.length];
  if (!header?.ok || typeof header.result !== "object" || header.result === null || !("hash" in header.result) || typeof header.result.hash !== "string" || header.result.hash.toLowerCase() !== expectedHash.toLowerCase()) throw new Error("indexed block changed");
  const words = (result: (typeof results)[number] | undefined): bigint[] => {
    if (!result?.ok || typeof result.result !== "string" || !/^0x(?:[0-9a-fA-F]{64})+$/.test(result.result)) throw new Error("fund sample read failed");
    const value = result.result;
    return Array.from({ length: (value.length - 2) / 64 }, (_, i) => BigInt(`0x${value.slice(2 + 64 * i, 66 + 64 * i)}`));
  };
  const nav = words(results[0]), supply = words(results[1]), weightsRaw = words(results[3]);
  const decimals = results[2]?.ok && typeof results[2].result === "string" ? decodeDecimals(results[2].result) : null;
  const shareDecimals = decimals !== null && decimals <= 77 ? decimals : null;
  if (nav.length !== 2 || supply.length !== 1) throw new Error("invalid fund state");
  // (uint256[] bps, uint256 idleBps): offset, idle, length, entries.
  const count = Number(weightsRaw[2] ?? -1n);
  if (weightsRaw[0] !== 64n || !Number.isSafeInteger(count) || count < 0 || count > 100 || weightsRaw.length !== 3 + count) throw new Error("invalid fund weights");
  const bps = (value: bigint) => { if (value > 10_000n) throw new Error("invalid fund weight"); return Number(value); };
  const weights: Record<string, number> = {};
  for (let i = 0; i < count; i++) weights[String(i)] = bps(weightsRaw[3 + i]!);
  weights.idle = bps(weightsRaw[1]!);
  const price = flowSampleSharePrice(nav[0]!, supply[0]!, shareDecimals);
  return { navUsdc: nav[0]!.toString(), totalShares: supply[0]!.toString(), shareDecimals, sharePriceUsdc: price?.toString() ?? null, weights };
}
