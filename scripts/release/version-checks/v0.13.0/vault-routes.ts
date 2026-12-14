// Q45-vault-routes/C33-vault-routes (PRs 1842, 1845, 1852, 1854 and 1856, migrations 0138 and 0143; tracking issue
// 1860): the vault feed and the robotmoney-vault subject describe rmFUND, and rmFUND's price, holdings, rebalances,
// pause state and daily history are served.
//   - 0138 (PR 1842): robotmoney-vault's wallets and feed name rmFUND (fund 0xb2c17a38…, queue 0xbb414d15…), and the
//     flow.index schedule is enabled.
//   - PR 1845: GET /api/public/flow/vault prices one whole share (vault.sharePriceUsdc), names each holding (symbol,
//     decimals) and dates its inception (vault.inception, an object or null).
//   - PR 1852: GET /api/public/flow/vault/rebalances serves the fund's rebalances, and the vault feed carries `state`
//     (depositsPaused).
//   - 0143 (PR 1854): the append-only flow_vault_samples and the hourly flow.vault_sample schedule; GET
//     /api/public/flow/vault/history serves one reading per UTC day, oldest first.
//   - PR 1856: each holding carries valueUsdc, priceUsdc and apyBps (a string, number or null each).
// Read-only: the ledger, swarm_subjects, job_schedules and the catalog as rm_readonly, the api container's environment,
// and GETs through the public origin.
//
// Production has no FLOW_* keys (owner, 2026-11-19, issue 1693; issue 1860 keeps it so), and stage is a copy of it. As
// v0.10.0's flow-index check did, this check reads the api container's environment (issue 1860):
//   - always: the ledger records 0138 and 0143; robotmoney-vault (when it exists) names rmFUND and the flow vault
//     feed; flow_vault_samples' triggers are ENABLE ALWAYS; the flow.vault_sample schedule (0143 inserts it) exists
//     and is enabled.
//   - FLOW_QUEUE_ADDRESS or FLOW_FUND_ADDRESS unset (the idle lane): a flow.index schedule, where one exists, is
//     enabled. 0138 only enables an existing row (`UPDATE ... WHERE kind = 'flow.index' AND NOT enabled`); the row
//     comes from the seed (backend/src/db/seed.ts), which a production-shaped database never ran, so its absence passes.
//     The three data routes answer the dormant 404 {enabled: false, error: "flow feature is not enabled"}.
//   - both set: the flow.index schedule exists and is enabled, and the three routes serve the shapes below.
import type { VersionCheck } from "../../version-check.ts";
import { apiFlowConfigured, disabledRouteProblems } from "./_flow.ts";
import { alwaysTriggerProblems, type Db, isObject, ISO_DAY, jsonOf, ledgerProblems, readLedger, readTriggers } from "./_ledger.ts";

export const MIGRATIONS = ["0138_vault_subject_rmfund.sql", "0143_flow_vault_samples.sql"] as const;
export const FUND = "0xb2c17a384b6fc03d96d77f39e016ad7b9e34af2b";
export const QUEUE = "0xbb414d1536fef6c240e984a24f777ca0958e5439";
export const SAMPLES = "flow_vault_samples";
export const SAMPLE_TRIGGERS = ["flow_vault_samples_immutable", "flow_vault_samples_immutable_row"] as const;
export const SCHEDULES = ["flow.index", "flow.vault_sample"] as const;

export interface VaultDbRead {
  readonly ledger: readonly string[];
  /** robotmoney-vault's wallets and source; null when the subject does not exist. */
  readonly subject: { readonly wallets: unknown; readonly source: unknown } | null;
  /** Schedule kind to whether any of its rows is enabled, for the kinds that exist. */
  readonly schedules: Readonly<Record<string, boolean>>;
  readonly sampleTriggers: Readonly<Record<string, string>>;
}

type Answer = { status: number; text: string };

/** PURE. Why 0138 and 0143 are not in place; empty when they are. `configured`: the api has both FLOW keys. */
export function dbProblems(r: VaultDbRead, configured = true): string[] {
  const out = ledgerProblems(r.ledger, MIGRATIONS);
  if (r.subject !== null) {
    const wallets = Array.isArray(r.subject.wallets) ? (r.subject.wallets as unknown[]).filter(isObject) : [];
    if (!wallets.some((w) => String(w.address).toLowerCase() === FUND && w.vault === "rmfund")) out.push(`robotmoney-vault's wallets do not name the rmFUND fund ${FUND}`);
    if (!wallets.some((w) => String(w.address).toLowerCase() === QUEUE)) out.push(`robotmoney-vault's wallets do not name the rmFUND queue ${QUEUE}`);
    if (!isObject(r.subject.source) || r.subject.source.feed !== "/api/public/flow/vault") out.push(`robotmoney-vault's source is not the flow vault feed: ${JSON.stringify(r.subject.source)}`);
  }
  for (const k of SCHEDULES) {
    // Without the FLOW keys a production-shaped database holds no flow.index row: 0138 enables one only where it exists.
    if (r.schedules[k] === undefined && k === "flow.index" && !configured) continue;
    if (r.schedules[k] === undefined) out.push(`job_schedules holds no ${k} schedule`);
    else if (!r.schedules[k]) out.push(`the ${k} schedule is disabled`);
  }
  out.push(...alwaysTriggerProblems(r.sampleTriggers, SAMPLES, SAMPLE_TRIGGERS));
  return out;
}

const amount = (v: unknown) => v === null || typeof v === "number" || (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v));

/** PURE. Why the vault feed is not PRs 1845, 1852 and 1856's; empty when it is. */
export function vaultProblems(res: Answer): string[] {
  const where = "GET /api/public/flow/vault";
  if (res.status !== 200) return [`${where} answered ${res.status}, not 200${res.status === 404 ? " with both FLOW keys set (the dormant answer of an unconfigured api)" : ""}`];
  const body = jsonOf<{ vault?: unknown; state?: unknown }>(res.text);
  if (body === null || !isObject(body.vault)) return [`${where} is not JSON with a vault`];
  const v = body.vault;
  const out: string[] = [];
  if (!("sharePriceUsdc" in v) || !amount(v.sharePriceUsdc)) out.push(`${where}: vault.sharePriceUsdc (one whole share, PR 1845) is ${JSON.stringify(v.sharePriceUsdc)}`);
  if (!("inception" in v) || !(v.inception === null || isObject(v.inception))) out.push(`${where}: vault.inception (PR 1845) is absent or neither an object nor null`);
  if (!Array.isArray(v.holdings) || v.holdings.length === 0) out.push(`${where}: vault.holdings is not a non-empty list`);
  else (v.holdings as unknown[]).forEach((h, i) => {
    if (!isObject(h)) { out.push(`${where}: holding ${i} is not an object`); return; }
    for (const k of ["symbol", "decimals"]) if (!(k in h)) out.push(`${where}: holding ${i} carries no ${k} (PR 1845)`);
    for (const k of ["valueUsdc", "priceUsdc", "apyBps"]) if (!(k in h) || !amount(h[k])) out.push(`${where}: holding ${i}'s ${k} (PR 1856) is ${JSON.stringify(h[k])}`);
  });
  if (!isObject(body.state) || typeof body.state.depositsPaused !== "boolean") out.push(`${where}: state.depositsPaused (PR 1852) is not a boolean`);
  return out;
}

/** PURE. Why the rebalances route is not PR 1852's; empty when it is. */
export function rebalancesProblems(res: Answer): string[] {
  const where = "GET /api/public/flow/vault/rebalances";
  if (res.status !== 200) return [`${where} answered ${res.status}, not 200`];
  const body = jsonOf<{ rebalances?: unknown }>(res.text);
  if (body === null || !Array.isArray(body.rebalances)) return [`${where} is not JSON with a rebalances list`];
  const out: string[] = [];
  const list = body.rebalances as unknown[];
  list.forEach((r, i) => {
    const prev = list[i - 1];
    if (!isObject(r) || typeof r.id !== "string" || (r.status !== "settled" && r.status !== "open") || !Array.isArray(r.legs) || typeof r.openedAt !== "string") out.push(`${where}: rebalance ${i} is not {id, openedAt, status settled|open, legs}`);
    else if (i > 0 && isObject(prev) && String(prev.openedAt) < r.openedAt) out.push(`${where}: rebalance ${i} is newer than the one before it: rebalances are newest first`);
  });
  return out;
}

/** PURE. Why the history route is not PR 1854's; empty when it is. */
export function historyProblems(res: Answer): string[] {
  const where = "GET /api/public/flow/vault/history";
  if (res.status !== 200) return [`${where} answered ${res.status}, not 200`];
  const body = jsonOf<{ days?: unknown }>(res.text);
  if (body === null || !Array.isArray(body.days)) return [`${where} is not JSON with a days list`];
  const out: string[] = [];
  const days = body.days as unknown[];
  days.forEach((d, i) => {
    if (!isObject(d) || typeof d.date !== "string" || !ISO_DAY.test(d.date) || !(d.price === null || typeof d.price === "number") || typeof d.nav !== "number" || !isObject(d.weights)) {
      out.push(`${where}: day ${i} is not {date, price, nav, weights}`);
      return;
    }
    const prev = days[i - 1];
    if (i > 0 && isObject(prev) && String(prev.date) >= d.date) out.push(`${where}: day ${d.date} does not follow ${String(prev.date)}: one reading per day, oldest first`);
  });
  return out;
}

export const ROUTES = ["/api/public/flow/vault", "/api/public/flow/vault/rebalances", "/api/public/flow/vault/history"] as const;

/** PURE. The check's decision over the database read, the api's FLOW keys and the three route answers. */
export function routesProblems(read: VaultDbRead, configured: boolean | null, vault: Answer, rebalances: Answer, history: Answer): string[] {
  if (configured === null) return [...dbProblems(read), "the api container's environment could not be read, so whether the FLOW keys are set is unknown"];
  if (!configured) return [...dbProblems(read, false), ...[vault, rebalances, history].flatMap((res, i) => disabledRouteProblems(`GET ${ROUTES[i]!}`, res))];
  return [...dbProblems(read), ...vaultProblems(vault), ...rebalancesProblems(rebalances), ...historyProblems(history)];
}

export async function readVaultDb(db: Db): Promise<VaultDbRead> {
  const ledger = await readLedger(db);
  const [subject] = await db.query<{ wallets: unknown; source: unknown }>(`SELECT wallets, source FROM swarm_subjects WHERE id = 'robotmoney-vault'`);
  const schedules = await db.query<{ kind: string; enabled: boolean }>(`SELECT kind, bool_or(enabled) AS enabled FROM job_schedules WHERE kind IN ('flow.index', 'flow.vault_sample') GROUP BY kind`);
  const sampleTriggers = await readTriggers(db, SAMPLES);
  return { ledger, subject: subject ?? null, schedules: Object.fromEntries(schedules.map((s) => [s.kind, s.enabled === true])), sampleTriggers };
}

export default (async (ctx) => {
  const read = await readVaultDb(await ctx.db());
  const configured = apiFlowConfigured(ctx);
  const t = Date.now();
  const vault = await ctx.http(`/api/public/flow/vault?rm-v0130-vault=${t}`);
  const rebalances = await ctx.http(`/api/public/flow/vault/rebalances?rm-v0130-vault=${t}`);
  const history = await ctx.http(`/api/public/flow/vault/history?rm-v0130-vault=${t}`);
  const days = jsonOf<{ days?: unknown[] }>(history.text)?.days?.length ?? null;
  return {
    found: { configured, recorded: read.ledger.filter((m) => m.startsWith("0138") || m.startsWith("0143")), schedules: read.schedules, sampleTriggers: read.sampleTriggers, vaultStatus: vault.status, rebalancesStatus: rebalances.status, historyStatus: history.status, historyDays: days },
    problems: routesProblems(read, configured, vault, rebalances, history),
  };
}) satisfies VersionCheck;
