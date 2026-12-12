// Issue 1789: GET /api/public/flow/vault/rebalances, the bound fund's
// rebalances from the canonical flow index, newest first. Gated like the
// vault feed: 404 while the flow keys are empty, 503 while the index is bound
// to other contracts or has no checkpoint.
import { flowConfigured, flowDisabled } from "./flow-config.ts";
import { sql } from "../../db/client.ts";
import { flowCheckpoints, flowDeployment } from "../../pipeline/stores/flow-index.ts";
import { flowRebalances } from "../../chain/flow-rebalances.ts";
import { createRateLimiter } from "../rate-limit.ts";

const limiter = createRateLimiter({ max: 20, windowMs: 60_000 });
const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
export async function handleFlowVaultRebalances(req: Request, ip: string): Promise<Response> {
  if (limiter.check(ip).limited) return reply(429, { error: "rate limit exceeded" });
  if (req.method !== "GET") return reply(405, { error: "method not allowed" });
  if (!flowConfigured()) return flowDisabled();
  const queue = process.env.FLOW_QUEUE_ADDRESS!, fund = process.env.FLOW_FUND_ADDRESS!;
  try {
    const [bound, checkpoints] = await Promise.all([flowDeployment(sql, 8453), flowCheckpoints(sql, 8453)]);
    if (bound?.queue_address !== queue.toLowerCase() || bound.fund_address !== fund.toLowerCase() || !checkpoints.length) return reply(503, { error: "flow index unavailable" });
    const checkpoint = checkpoints[0]!;
    const rebalances = await flowRebalances(sql, 8453, queue, fund, checkpoint.number);
    return reply(200, { schemaVersion: 1, indexedThrough: { block: checkpoint.number, hash: checkpoint.hash, time: new Date(checkpoint.timestamp * 1000).toISOString() }, rebalances });
  } catch { return reply(503, { error: "flow index unavailable" }); }
}
