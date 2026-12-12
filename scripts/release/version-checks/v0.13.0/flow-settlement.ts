// flow-settlement (issue 1825): the flow health route reports keeper liveness. GET /api/public/flow/health carries a
// `settlement` block computed from the canonical index, so a keeper that stops settling the hourly rmFUND batches shows
// up on this repository's own API. Read-only: one GET through the public origin. The step that runs it belongs to the
// next backend release's runbook, on stage, where the FLOW_* keys are set.
//
// WHAT IT REQUIRES:
//   - GET /api/public/flow/health answers 200 or 503 with a JSON body (a configured index; an idle, unconfigured
//     index has no settlement block, so it cannot prove this change);
//   - the body carries `settlement` with `status` ok, late or unknown, `lastSettledAt` and `oldestOpenRequestAt` each an
//     ISO time or null, and `graceSeconds` a positive integer. `late` passes: it is the keeper's state, not this
//     release's defect.
import type { VersionCheck } from "../../version-check.ts";

export const STATUSES = ["ok", "late", "unknown"] as const;

const isTimeOrNull = (v: unknown) => v === null || (typeof v === "string" && !Number.isNaN(Date.parse(v)));

/** PURE. Why the flow health answer carries no well-formed settlement block; empty when it does. */
export function settlementProblems(res: { status: number; text: string }): string[] {
  if (res.status !== 200 && res.status !== 503) return [`flow health answered ${res.status}, not 200 or 503`];
  let body: { status?: unknown; settlement?: Record<string, unknown> | null };
  try {
    body = JSON.parse(res.text) as typeof body;
  } catch {
    return ["flow health is not JSON"];
  }
  if (body.status === "idle") return ["flow health answered idle: the flow index is not configured on this target, so no settlement block can be read"];
  const s = body.settlement;
  if (!s || typeof s !== "object") return [`flow health (${JSON.stringify(body.status ?? null)}) carries no settlement block`];
  const out: string[] = [];
  if (!(STATUSES as readonly unknown[]).includes(s.status)) out.push(`settlement.status is ${JSON.stringify(s.status ?? null)}, not ok, late or unknown`);
  if (!isTimeOrNull(s.lastSettledAt)) out.push(`settlement.lastSettledAt is ${JSON.stringify(s.lastSettledAt ?? "(absent)")}, not an ISO time or null`);
  if (!isTimeOrNull(s.oldestOpenRequestAt)) out.push(`settlement.oldestOpenRequestAt is ${JSON.stringify(s.oldestOpenRequestAt ?? "(absent)")}, not an ISO time or null`);
  if (typeof s.graceSeconds !== "number" || !Number.isSafeInteger(s.graceSeconds) || s.graceSeconds <= 0) out.push(`settlement.graceSeconds is ${JSON.stringify(s.graceSeconds ?? null)}, not a positive integer`);
  return out;
}

export default (async (ctx) => {
  const res = await ctx.http(`/api/public/flow/health?rm-flow-settlement=${Date.now()}`);
  let settlement: unknown = null;
  try {
    settlement = (JSON.parse(res.text) as { settlement?: unknown }).settlement ?? null;
  } catch {
    settlement = null;
  }
  return { found: { healthStatus: res.status, settlement }, problems: settlementProblems(res) };
}) satisfies VersionCheck;
