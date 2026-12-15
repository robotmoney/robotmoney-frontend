// Shared read of the v0.13.0 flow checks (flow-settlement, vault-routes; issue 1860): whether the api container
// carries both FLOW_* keys. Production has none (owner, 2026-11-19, issue 1693; issue 1860 keeps it so), and an api
// without them answers the idle lane: flow health 200 "idle", every flow data route 404. The precedent is v0.10.0's
// flow-index check. Not a check: version-check.ts runs only the files the runbook's steps name.
import type { VersionCheckContext } from "../../version-check.ts";

/** The idle flow health answer's reason (backend/src/api/routes/flow-health.ts). */
export const IDLE_REASON = "flow index is not configured";
/** A dormant flow data route's 404 body error (backend/src/api/routes/flow-config.ts flowDisabled). */
export const DISABLED_ERROR = "flow feature is not enabled";

/** PURE. The `KEY=value` lines of `docker inspect` Config.Env as a map. */
export function envMap(lines: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of lines) {
    const i = l.indexOf("=");
    if (i > 0) out.set(l.slice(0, i), l.slice(i + 1));
  }
  return out;
}

/** PURE. Whether both FLOW_QUEUE_ADDRESS and FLOW_FUND_ADDRESS are set, as the api's flowConfigured() reads them. */
export function flowKeysSet(env: ReadonlyMap<string, string>): boolean {
  return Boolean(env.get("FLOW_QUEUE_ADDRESS")?.trim()) && Boolean(env.get("FLOW_FUND_ADDRESS")?.trim());
}

/** Whether the running api container has both FLOW_* keys; null when there is not exactly one api container or it cannot be read. */
export function apiFlowConfigured(ctx: Pick<VersionCheckContext, "docker" | "project">): boolean | null {
  const ids = ctx.docker(["ps", "--no-trunc", "--filter", `label=com.docker.compose.project=${ctx.project()}`, "--filter", "label=com.docker.compose.service=api", "--format", "{{.ID}}"]).stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  if (ids.length !== 1) return null;
  const r = ctx.docker(["inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", ids[0]!]);
  return r.code === 0 ? flowKeysSet(envMap(r.stdout.split("\n"))) : null;
}

/** PURE. Why a flow data route's answer is not the dormant 404 of an unconfigured api; empty when it is. */
export function disabledRouteProblems(where: string, res: { status: number; text: string }): string[] {
  if (res.status !== 404) return [`${where} answered ${res.status} with the FLOW keys unset, not the dormant 404`];
  let body: { enabled?: unknown; error?: unknown } | null;
  try {
    body = JSON.parse(res.text) as { enabled?: unknown; error?: unknown } | null;
  } catch {
    body = null;
  }
  if (body === null || typeof body !== "object" || body.enabled !== false || body.error !== DISABLED_ERROR) return [`${where} answered 404 but not the dormant body {enabled: false, error: "${DISABLED_ERROR}"}: ${res.text.slice(0, 120)}`];
  return [];
}
