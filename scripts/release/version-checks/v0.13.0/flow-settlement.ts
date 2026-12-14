// flow-settlement (issue 1825): the flow health route reports keeper liveness. GET /api/public/flow/health carries a
// `settlement` block computed from the canonical index, so a keeper that stops settling the hourly rmFUND batches shows
// up on this repository's own API. Read-only: the api container's environment and one GET through the public origin.
//
// Production has no FLOW_* keys (owner, 2026-11-19, issue 1693; issue 1860 keeps it so), and stage is a copy of it, so
// the check follows v0.10.0's flow-index precedent and reads the api container's environment first (issue 1860).
//
// WHAT IT REQUIRES:
//   - the api container's environment can be read;
//   - with FLOW_QUEUE_ADDRESS or FLOW_FUND_ADDRESS unset (the idle lane): GET /api/public/flow/health answers exactly
//     200, status "idle", enabled false, reason "flow index is not configured", and no settlement block;
//   - with both set: it answers 200 or 503 with a JSON body that carries `settlement` with `status` ok, late or unknown,
//     `lastSettledAt` and `oldestOpenRequestAt` each an ISO time or null, and `graceSeconds` a positive integer. `late`
//     passes: it is the keeper's state, not this release's defect. An idle answer on a configured api is a problem.
import type { VersionCheck } from "../../version-check.ts";
import { apiFlowConfigured, IDLE_REASON } from "./_flow.ts";

export const STATUSES = ["ok", "late", "unknown"] as const;

const isTimeOrNull = (v: unknown) => v === null || (typeof v === "string" && !Number.isNaN(Date.parse(v)));

/** PURE. Why the flow health answer is not the idle answer of an api without the FLOW keys; empty when it is. */
export function idleProblems(res: { status: number; text: string }): string[] {
  const where = "flow health with the FLOW keys unset";
  if (res.status !== 200) return [`${where} answered ${res.status}, not 200 "idle"`];
  let body: { status?: unknown; enabled?: unknown; reason?: unknown; settlement?: unknown };
  try {
    body = JSON.parse(res.text) as typeof body;
  } catch {
    return [`${where} is not JSON`];
  }
  const out: string[] = [];
  if (body.status !== "idle" || body.enabled !== false || body.reason !== IDLE_REASON) out.push(`${where} answered ${JSON.stringify(body.status ?? null)} enabled ${JSON.stringify(body.enabled ?? null)} ${JSON.stringify(body.reason ?? null)}, not "idle" enabled false "${IDLE_REASON}"`);
  if (body.settlement !== undefined) out.push(`${where} carries a settlement block; the idle lane has none`);
  return out;
}

/** PURE. Why the flow health answer carries no well-formed settlement block; empty when it does. */
export function settlementProblems(res: { status: number; text: string }): string[] {
  if (res.status !== 200 && res.status !== 503) return [`flow health answered ${res.status}, not 200 or 503`];
  let body: { status?: unknown; settlement?: Record<string, unknown> | null };
  try {
    body = JSON.parse(res.text) as typeof body;
  } catch {
    return ["flow health is not JSON"];
  }
  if (body.status === "idle") return ["flow health answered idle on an api with both FLOW keys set: the configured index is not running"];
  const s = body.settlement;
  if (!s || typeof s !== "object") return [`flow health (${JSON.stringify(body.status ?? null)}) carries no settlement block`];
  const out: string[] = [];
  if (!(STATUSES as readonly unknown[]).includes(s.status)) out.push(`settlement.status is ${JSON.stringify(s.status ?? null)}, not ok, late or unknown`);
  if (!isTimeOrNull(s.lastSettledAt)) out.push(`settlement.lastSettledAt is ${JSON.stringify(s.lastSettledAt ?? "(absent)")}, not an ISO time or null`);
  if (!isTimeOrNull(s.oldestOpenRequestAt)) out.push(`settlement.oldestOpenRequestAt is ${JSON.stringify(s.oldestOpenRequestAt ?? "(absent)")}, not an ISO time or null`);
  if (typeof s.graceSeconds !== "number" || !Number.isSafeInteger(s.graceSeconds) || s.graceSeconds <= 0) out.push(`settlement.graceSeconds is ${JSON.stringify(s.graceSeconds ?? null)}, not a positive integer`);
  return out;
}

/** PURE. The check's decision: the idle answer without the FLOW keys, the settlement block with them. */
export function healthProblems(configured: boolean | null, res: { status: number; text: string }): string[] {
  if (configured === null) return ["the api container's environment could not be read, so whether the FLOW keys are set is unknown"];
  return configured ? settlementProblems(res) : idleProblems(res);
}

export default (async (ctx) => {
  const configured = apiFlowConfigured(ctx);
  const res = await ctx.http(`/api/public/flow/health?rm-flow-settlement=${Date.now()}`);
  let settlement: unknown = null;
  try {
    settlement = (JSON.parse(res.text) as { settlement?: unknown }).settlement ?? null;
  } catch {
    settlement = null;
  }
  return { found: { configured, healthStatus: res.status, settlement }, problems: healthProblems(configured, res) };
}) satisfies VersionCheck;
