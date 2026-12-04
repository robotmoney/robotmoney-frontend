// regime-served-v5 (issue 1791, D96 amended): methodology v5 is the served regime line. The producer's tick runs v5
// alone, and the default regime-snapshots answer is the v5 line, named methodology v5. Read-only: the ledger as
// rm_readonly and one GET through the public origin. The step that runs it belongs to the v0.12.0 runbook (issue 1785);
// it reads after a scheduled tick of the new release, never forcing one.
//
// WHAT IT REQUIRES:
//   - the newest succeeded regime run is stamped v5 (v4 no longer runs on the schedule);
//   - GET /api/dashboards/regime-snapshots without `methodology` answers 200 naming `methodology: "v5"`, its latest
//     snapshot is stamped v5 and has a label, and every history row is stamped v5 and has a label (no served series
//     mixes v4 and v5 rows, and the unlabelled walk-forward rows stay off it);
//   - every served row (latest and history) carries compositeRank, a number in [0, 1], the rank since inception the
//     label is cut on, and its composite is the 1/n mean of the panel indices it has, bit for bit as the SDK's
//     servedComposite computes it (issue 1798, PR 1799: the composite is the panel mean, never its rank).
import { servedComposite } from "../../../../packages/analyst-sdk/src/report/regime-snapshots.ts";
import type { VersionCheck } from "../../version-check.ts";

export const SERVED = "v5";

export interface ServedLedger {
  /** The newest succeeded regime run's methodology label, or null when there is none. */
  readonly newestLabel: string | null;
}

/** PURE. Why the ledger's newest regime run is not of the served version; empty when it is. */
export function servedLedgerProblems(l: ServedLedger): string[] {
  if (l.newestLabel === null) return ["the ledger holds no succeeded regime run"];
  return l.newestLabel === SERVED ? [] : [`the newest succeeded regime run is stamped ${l.newestLabel}, not ${SERVED}`];
}

interface ServedRow {
  date?: unknown;
  version?: unknown;
  regime?: unknown;
  composite?: unknown;
  compositeRank?: unknown;
  macroIndex?: unknown;
  onchainIndex?: unknown;
  factorIndex?: unknown;
}

export const PANEL_INDICES = ["macroIndex", "onchainIndex", "factorIndex"] as const;

const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

/**
 * PURE. Why one served v5 row's composite is not the 1/n mean of its panel indices, or why it has no compositeRank in
 * [0, 1] (issue 1798); empty when both hold. The mean is the api's own: servedComposite (the SDK's
 * report/regime-snapshots.ts, which every reader serves through) over the row's panel indices, with v5's published
 * panels and missing-panel rule ("rebase"). It is compensated (D78), so the composite must equal it bit for bit.
 */
export function servedCompositeProblems(row: ServedRow): string[] {
  const at = String(row.date);
  const out: string[] = [];
  const rank = row.compositeRank;
  if (typeof rank !== "number" || !Number.isFinite(rank) || rank < 0 || rank > 1) out.push(`${at}: compositeRank is ${JSON.stringify(rank ?? null)}, not a number in [0, 1]`);
  const { composite: mean } = servedComposite({ version: SERVED, composite: num(rank), macroIndex: num(row.macroIndex), onchainIndex: num(row.onchainIndex), factorIndex: num(row.factorIndex) });
  if (mean === null) return [...out, `${at}: no panel index to average`];
  if (typeof row.composite !== "number") return [...out, `${at}: no composite`];
  if (!Object.is(mean, row.composite)) out.push(`${at}: composite ${row.composite} is not the 1/n mean ${mean} of its panel indices`);
  return out;
}

/** PURE. Why the default regime-snapshots answer is not the v5 line; empty when it is. */
export function servedAnswerProblems(res: { status: number; text: string }): string[] {
  if (res.status !== 200) return [`regime-snapshots answered ${res.status}, not 200`];
  let b: { methodology?: unknown; latest?: ServedRow | null; history?: unknown };
  try {
    b = JSON.parse(res.text) as typeof b;
  } catch {
    return ["regime-snapshots is not JSON"];
  }
  const out: string[] = [];
  if (b.methodology !== SERVED) out.push(`the default answer names methodology ${JSON.stringify(b.methodology ?? null)}, not "${SERVED}"`);
  const latest = b.latest;
  if (!latest) out.push("the default answer serves no latest snapshot");
  else {
    if (latest.version !== SERVED) out.push(`the latest served snapshot (${String(latest.date)}) is stamped ${String(latest.version ?? "(none)")}, not ${SERVED}`);
    if (latest.regime == null) out.push(`the latest served snapshot (${String(latest.date)}) has no label`);
  }
  const history = Array.isArray(b.history) ? (b.history as ServedRow[]) : [];
  if (!Array.isArray(b.history)) out.push("the default answer has no history list");
  const other = history.filter((h) => h.version !== SERVED);
  if (other.length > 0) out.push(`${other.length} history row(s) are not stamped ${SERVED}, the first ${String(other[0]!.date)} (${String(other[0]!.version ?? "(none)")})`);
  const unlabelled = history.filter((h) => h.regime == null);
  if (unlabelled.length > 0) out.push(`${unlabelled.length} history row(s) have no label, the first ${String(unlabelled[0]!.date)}`);
  // Issue 1798: every served row is the panel mean with its rank beside it. At most three rows are named.
  const composite = [...(latest ? [latest] : []), ...history].flatMap(servedCompositeProblems);
  out.push(...composite.slice(0, 3));
  if (composite.length > 3) out.push(`${composite.length - 3} more composite problem(s)`);
  return out;
}

export async function readServedLedger(db: { query<T>(text: string): Promise<T[]> }): Promise<ServedLedger> {
  const [r] = await db.query<{ label: string }>(
    "SELECT m.version_label AS label FROM analytics_ledger_runs r JOIN analytics_ledger_methodology_versions m ON m.id = r.methodology_version_id WHERE r.tool_id = 'regime' AND EXISTS (SELECT 1 FROM analytics_ledger_run_events e WHERE e.run_id = r.id AND e.event_type = 'succeeded') ORDER BY r.id DESC LIMIT 1",
  );
  return { newestLabel: r?.label ?? null };
}

export default (async (ctx) => {
  const db = await ctx.db();
  const ledger = await readServedLedger(db);
  const res = await ctx.http(`/api/dashboards/regime-snapshots?range=30&rm-v0120-served=${Date.now()}`);
  const problems = [...servedLedgerProblems(ledger), ...servedAnswerProblems(res)];
  return { found: { ...ledger, status: res.status }, problems };
}) satisfies VersionCheck;
