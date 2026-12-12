import { flowConfigured, flowDisabled } from "./flow-config.ts";
import { sql } from "../../db/client.ts";
import { flowCheckpoints, flowDeployment, flowInception, flowVaultHistory } from "../../pipeline/stores/flow-index.ts";
import { readFlowVault, readFundDepositPause, wholeSharePriceUsdc } from "../../chain/flow-vault.ts";
import { createRateLimiter } from "../rate-limit.ts";
import { flowDepositsPausedSince, flowVaultState } from "../../chain/flow-rebalances.ts";
import { readHoldingFigures, withHoldingFigures } from "../../chain/flow-venue-rates.ts";

const limiter = createRateLimiter({ max: 20, windowMs: 60_000 });
const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
export async function handleFlowVault(req: Request, ip: string): Promise<Response> {
  if (limiter.check(ip).limited) return reply(429, { error: "rate limit exceeded" });
  if (req.method !== "GET") return reply(405, { error: "method not allowed" });
  if (!flowConfigured()) return flowDisabled();
  const queue = process.env.FLOW_QUEUE_ADDRESS, fund = process.env.FLOW_FUND_ADDRESS;
  if (!queue || !fund) return reply(503, { error: "flow index unavailable" });
  try {
    const [bound, checkpoints, first] = await Promise.all([flowDeployment(sql, 8453), flowCheckpoints(sql, 8453), flowInception(sql, 8453, queue)]);
    if (bound?.queue_address !== queue.toLowerCase() || bound.fund_address !== fund.toLowerCase() || !checkpoints.length) return reply(503, { error: "flow index unavailable" });
    const checkpoint = checkpoints[0]!;
    const vault = await readFlowVault(queue, fund, checkpoint.number, checkpoint.hash);
    // Issue 1793: inception is the first settled deposit; null before any.
    const inception = first && first.block <= checkpoint.number ? { block: first.block, time: first.time, transactionHash: first.transactionHash, settlementId: first.settlementId, sharePrice: first.sharePrice.toString(), sharePriceUsdc: wholeSharePriceUsdc(first.sharePrice, vault.shareDecimals) } : null;
    // Issue 1789: the deposit pause, read at the same indexed block.
    const [pause, pausedSince] = await Promise.all([readFundDepositPause(fund, checkpoint.number, checkpoint.hash), flowDepositsPausedSince(sql, 8453, fund, checkpoint.number)]);
    const state = flowVaultState(pause, pausedSince);
    const time = new Date(checkpoint.timestamp * 1000).toISOString();
    // Issue 1790: each holding's value, price and yield at the same block; a failed read is null.
    const priced = withHoldingFigures(vault, await readHoldingFigures(fund, vault.holdings, checkpoint.number, checkpoint.hash), time);
    return reply(200, { schemaVersion: 1, indexedThrough: { block: checkpoint.number, hash: checkpoint.hash, time }, vault: { ...priced, inception }, state });
  } catch { return reply(503, { error: "flow vault unavailable" }); }
}

/** A base-unit amount as a JSON number of `places` decimals of 10^`scale`, rounded half up. */
function decimal(base: string, scale: number, places: number): number {
  const unit = 10n ** BigInt(scale - places);
  return Number((BigInt(base) * 2n + unit) / (2n * unit)) / 10 ** places;
}

/**
 * Issue 1788: GET /api/public/flow/vault/history. One reading per UTC day,
 * oldest first: the day's last hourly sample. A day with no sample is left out.
 * `price` is USDC per whole share (6 decimals), `nav` USDC (2 decimals) and
 * `weights` integer basis points keyed by holding index plus "idle".
 */
export async function handleFlowVaultHistory(req: Request, ip: string): Promise<Response> {
  if (limiter.check(ip).limited) return reply(429, { error: "rate limit exceeded" });
  if (req.method !== "GET") return reply(405, { error: "method not allowed" });
  if (!flowConfigured()) return flowDisabled();
  const fund = process.env.FLOW_FUND_ADDRESS!.trim();
  try {
    const rows = await flowVaultHistory(sql, fund);
    const days = rows.map((row) => {
      const weights: Record<string, number> = {};
      const keys = Object.keys(row.weights_bps).filter((k) => k !== "idle").sort((a, b) => Number(a) - Number(b));
      for (const k of [...keys, "idle"]) if (k in row.weights_bps) weights[k] = row.weights_bps[k]!;
      return { date: row.day, price: row.share_price_usdc === null ? null : decimal(row.share_price_usdc, 6, 6), nav: decimal(row.nav_usdc, 6, 2), weights };
    });
    return reply(200, { schemaVersion: 1, days });
  } catch { return reply(503, { error: "flow vault history unavailable" }); }
}
