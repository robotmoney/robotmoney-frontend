// Hourly sample of rmFUND (issue 1788): the share price, net assets and
// holding weights at the newest indexed checkpoint, one row per UTC hour of
// that block. The fund is read at the checkpoint's block number and its hash
// is checked (chain/flow-vault.ts), as the vault feed reads it. The row goes to
// the api (pipeline/stores/flow-index.ts): this worker holds no database
// credential. Seeded as `flow.vault_sample`, hourly (db/seed.ts).
import type { FlowHeader } from "../../chain/flow-indexer.ts";
import { readFlowVaultSample } from "../../chain/flow-vault.ts";
import type { FlowVaultSampleRow } from "../../pipeline/stores/flow-index.ts";
import { pipelineIngest, pipelineRead } from "../pipeline-client.ts";

const CHAIN_ID = 8453;
let idleLogged = false;

/** Test seam: forget that the idle line was logged. */
export function resetFlowVaultSampleIdleLog(): void { idleLogged = false; }

export async function sampleFlowVault(): Promise<unknown> {
  // Dormant (issue 1693): with either flow key empty the feature is off. No RPC, no write.
  const queue = process.env.FLOW_QUEUE_ADDRESS?.trim(), fund = process.env.FLOW_FUND_ADDRESS?.trim();
  if (!queue || !fund) {
    if (!idleLogged) { idleLogged = true; console.log("[flow.vault_sample] idle: FLOW_QUEUE_ADDRESS and FLOW_FUND_ADDRESS are not set"); }
    return { idle: true, reason: "flow index is not configured" };
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(fund)) throw new Error("FLOW_FUND_ADDRESS must name the deployed fund");
  const [checkpoint] = await pipelineRead<FlowHeader[]>("flow.checkpoints", CHAIN_ID, Number.MAX_SAFE_INTEGER);
  if (!checkpoint) return { skipped: true, reason: "no indexed checkpoint" };
  const sample = await readFlowVaultSample(fund, checkpoint.number, checkpoint.hash);
  const row: FlowVaultSampleRow = { fund, blockNumber: checkpoint.number, blockHash: checkpoint.hash, blockTime: checkpoint.timestamp, ...sample };
  const recorded = await pipelineIngest<boolean>("flow.vault_sample", CHAIN_ID, row);
  return { block: checkpoint.number, sampleHour: new Date(Math.floor(checkpoint.timestamp / 3600) * 3_600_000).toISOString(), recorded };
}
