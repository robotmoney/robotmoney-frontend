// Admin/swarm-managed allocation framework for GET /api/dashboards/allocation
// (live-data contract §4). This is NOT a chain read and carries NO AI enrichment
// (see the "projects overviews admin-managed" policy): it projects the single-row
// allocation_framework table (migration 0001), which db/seed.ts seeds once from
// robotmoney-site/data/swarm/allocation.json and an admin may later rewrite,
// and serves the record of every applied change to it (`changes`, from
// allocation_target_changes, migration 0140, issue 1786).
//
// Replaces the baked bucket percentages in the frontend allocation view (50%
// Conservative DeFi Yield / 7% Protocol / 29% RWA / 14% Hard Assets and the
// per-item legend weights). managed:true — the data is intentionally static
// until an admin rewrites the row; there is no chain 'stale' concept here.
import { resolveBaseRpcSource, type BaseRpcSource } from "../config.ts";
import { sql } from "../db/client.ts";
import { on, registerQuery } from "../db/registry.ts";
import { ttlCached } from "./ttl-cache.ts";

export interface AllocationStrategy {
  label: string;
  targetPct: number;
}
export interface AllocationItem {
  label: string;
  targetPct: number;
}
export interface AllocationBucket {
  key: string;
  label: string;
  items: AllocationItem[];
}
// One applied change to the targets in force, as allocation_target_changes
// records it (migration 0140, issue 1786). `weights` and `from` map each
// sleeve's key (the `key` of `buckets`) to its targetPct; `from` is the
// previous entry's weights, null on the first. `sessionId` is null when no
// session applied the change.
export interface AllocationTargetChange {
  effectiveDate: string;
  weights: Record<string, number>;
  from: Record<string, number> | null;
  signer: string;
  sessionId: string | null;
}
export interface AllocationFramework {
  strategy: AllocationStrategy[];
  buckets: AllocationBucket[];
  asOf: string;
  // Every applied change to the targets in force, oldest first.
  changes: AllocationTargetChange[];
  source: BaseRpcSource;
  managed: true;
}

// Raw bucket shape as stored in allocation_framework.buckets (faithful to the
// swarm source-of-truth allocation.json — weights are fractions in [0,1]).
interface RawItem {
  id: string;
  name: string;
  target_weight: number;
}
interface RawBucket {
  id: string;
  name: string;
  target_weight: number;
  items?: RawItem[];
}
interface FrameworkSeed {
  asof: string;
  vault_contract: string;
  buckets: RawBucket[];
}

// Seed copied verbatim from robotmoney-site/data/swarm/allocation.json
// (target_weight values only — the swarm's authoritative policy). Exported so
// db/seed.ts inserts it ON CONFLICT DO NOTHING (never clobbering an admin edit)
// and so getAllocationFramework can fall back to it if the row is somehow absent.
// Do NOT invent weights the swarm data does not carry.
export const ALLOCATION_FRAMEWORK_SEED: FrameworkSeed = {
  // The day the Hard Assets framework took effect (issue 1496). Sessions with an
  // asOf before it keep the old bucket list; production's row gets its own asOf
  // from migration 0129, which runs on the deploy day.
  asof: "2026-10-30",
  vault_contract: "0x4f835c9f54bcf17daf9040f60cb72951ccbb49dd",
  buckets: [
    {
      id: "conservative_defi_yield",
      name: "Conservative DeFi Yield",
      target_weight: 0.5,
      items: [
        { id: "aave", name: "Aave", target_weight: 0.25 },
        { id: "morpho", name: "Morpho", target_weight: 0.25 },
        { id: "compound", name: "Compound", target_weight: 0.25 },
        { id: "sky", name: "Sky", target_weight: 0.25 },
      ],
    },
    {
      id: "protocol_tokens",
      name: "Protocol Tokens",
      target_weight: 0.07,
      items: [
        { id: "btc", name: "BTC", target_weight: 0.5 },
        { id: "eth", name: "ETH", target_weight: 0.5 },
      ],
    },
    {
      id: "real_world_assets",
      name: "Real World Assets",
      target_weight: 0.29,
      items: [{ id: "spy", name: "SPY", target_weight: 1 }],
    },
    {
      id: "hard_assets",
      name: "Hard Assets",
      target_weight: 0.14,
      items: [{ id: "gold", name: "Gold", target_weight: 1 }],
    },
  ],
};

// Canonical short bucket keys the allocation view's 2x2 cards address (contract
// §4 golden). Unknown buckets fall back to a slug of the source id.
const BUCKET_KEYS: Record<string, string> = {
  conservative_defi_yield: "defi-yield",
  agent_tokens: "agent-tokens",
  hard_assets: "hard-assets",
  protocol_tokens: "protocol-tokens",
  real_world_assets: "rwa",
};

function keyFor(id: string): string {
  return BUCKET_KEYS[id] ?? id.replace(/_/g, "-");
}

// Fraction [0,1] → percentage with 2dp precision (0.95 → 95, 0.1429 → 14.29) so
// the swarm's exact item weights are preserved, not rounded to a losing int.
function pct(weight: number): number {
  return Math.round(weight * 10000) / 100;
}

function toIsoDay(d: Date | string | null | undefined): string {
  if (d == null) return new Date().toISOString().slice(0, 10);
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return String(d).slice(0, 10);
  return date.toISOString().slice(0, 10);
}

interface Row {
  asof: Date | string | null;
  buckets: RawBucket[];
}

const CACHE_TTL_MS = 30_000;

const readFramework = registerQuery({
  role: "rm_app",
  object: "allocation_framework",
  privileges: ["SELECT"],
  site: "src/chain/allocation-framework:computeAllocationFramework",
  purpose: "Read the single admin-managed allocation row for GET /api/dashboards/allocation.",
  callers: ["src/api/routes/dashboards"],
  probe: {
    statement: "SELECT asof, buckets FROM allocation_framework WHERE id = 1",
  },
});

const readChanges = registerQuery({
  role: "rm_app",
  object: "allocation_target_changes",
  privileges: ["SELECT"],
  site: "src/chain/allocation-framework:readTargetChanges",
  purpose: "Read the append-only record of applied target changes, oldest first, for GET /api/dashboards/allocation.",
  callers: ["src/api/routes/dashboards"],
  probe: {
    statement: "SELECT effective_date, buckets, signer, session_id FROM allocation_target_changes ORDER BY effective_date, id",
  },
});

interface ChangeRow {
  effective_date: Date | string;
  buckets: RawBucket[];
  signer: string;
  session_id: string | null;
}

/** Each sleeve's key to its targetPct, as the route's `strategy` rows print it. */
function weightsOf(rawBuckets: RawBucket[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const b of Array.isArray(rawBuckets) ? rawBuckets : []) out[keyFor(b.id)] = pct(b.target_weight);
  return out;
}

// The record, oldest first, each entry with the weights it replaced. A read
// that fails serves no record, never a partial one.
async function readTargetChanges(): Promise<AllocationTargetChange[]> {
  let rows: ChangeRow[];
  try {
    rows = await on(sql, readChanges)<ChangeRow>`SELECT effective_date, buckets, signer, session_id FROM allocation_target_changes ORDER BY effective_date, id`;
  } catch (err) {
    console.error("allocation-framework: target change record read failed, serving none:", err);
    return [];
  }
  const out: AllocationTargetChange[] = [];
  for (const r of rows) {
    const weights = weightsOf(r.buckets);
    out.push({
      effectiveDate: toIsoDay(r.effective_date),
      weights,
      from: out.length ? out[out.length - 1]!.weights : null,
      signer: r.signer,
      sessionId: r.session_id ?? null,
    });
  }
  return out;
}

async function computeAllocationFramework(): Promise<AllocationFramework> {
  const now = Date.now();

  const source = resolveBaseRpcSource();

  let asof: Date | string | null;
  let rawBuckets: RawBucket[];
  try {
    const rows = await on(sql, readFramework)<Row>`SELECT asof, buckets FROM allocation_framework WHERE id = 1`;
    const row = rows[0];
    if (row && Array.isArray(row.buckets) && row.buckets.length > 0) {
      asof = row.asof;
      rawBuckets = row.buckets;
    } else {
      // Row absent/empty: fall back to the swarm seed default (managed data
      // is intentionally static; this is not a degraded chain read).
      asof = ALLOCATION_FRAMEWORK_SEED.asof;
      rawBuckets = ALLOCATION_FRAMEWORK_SEED.buckets;
    }
  } catch (err) {
    console.error("allocation-framework: table read failed, serving swarm seed default:", err);
    asof = ALLOCATION_FRAMEWORK_SEED.asof;
    rawBuckets = ALLOCATION_FRAMEWORK_SEED.buckets;
  }

  const strategy: AllocationStrategy[] = rawBuckets.map((b) => ({ label: b.name, targetPct: pct(b.target_weight) }));
  const buckets: AllocationBucket[] = rawBuckets.map((b) => ({
    key: keyFor(b.id),
    label: b.name,
    items: (b.items ?? []).map((i) => ({ label: i.name, targetPct: pct(i.target_weight) })),
  }));

  const changes = await readTargetChanges();

  return { strategy, buckets, asOf: toIsoDay(asof), changes, source, managed: true };
}

export const getAllocationFramework = ttlCached(computeAllocationFramework, CACHE_TTL_MS);

export function _resetAllocationFrameworkCacheForTests(): void {
  getAllocationFramework._resetForTests();
}
