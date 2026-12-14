// Issue 1772 (analytics requirements section 5.8): GET
// /api/swarm/subjects/:id/track-record serves the model portfolio's two paper
// portfolios, recomputed at read time from published sessions, their drawn
// judgements, the record of applied target changes and the price archive.
//
// The fixture: daily prices for the five series from 20 Oct to 12 Nov 2026,
// the targets in force applied on 1 Nov, and three published sessions of
// robotmoney-allocation: S1 published 5 Nov judged `safe`, S2 published 7 Nov
// judged `hold`, and a pre-start session dated 2 Nov.
import { expect, test } from "bun:test";
import { ROUTES, type SwarmTrackRecordResponse } from "@robotmoney/contract";
import { sql } from "../../src/db/client.ts";
import { handleSwarm } from "../../src/api/routes/swarm.ts";
import { ensureSubject } from "../../src/swarm/domain.ts";
import { PORTFOLIO_PRICE_KEYS } from "../../src/analytics/portfolio-backtests.ts";
import { TRACK_RECORD_METHOD_VERSION } from "../../src/analytics/report/track-record.ts";
import { useCleanDatabasePerTest } from "../support/clean-db.ts";

useCleanDatabasePerTest(import.meta.file);

const SUBJECT = "robotmoney-allocation";
const IN_FORCE = { conservative_defi_yield: 0.5, protocol_tokens: 0.1, real_world_assets: 0.3, hard_assets: 0.1 };
const S1_WEIGHTS = { conservative_defi_yield: 0.2, protocol_tokens: 0.2, real_world_assets: 0.4, hard_assets: 0.2 };
const S2_WEIGHTS = { conservative_defi_yield: 0.6, real_world_assets: 0.4 };

const days = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
};

async function price(key: string, date: string, value: number) {
  await sql`INSERT INTO source_value_versions (source_key, market_date, value, revision_kind) VALUES (${key}, ${date}::date, ${value}, 'legacy_baseline')`;
}

async function session(o: { convened: string; published: string; weights?: Record<string, number>; release?: "safe" | "hold"; brief?: Record<string, number> }) {
  const rec: Record<string, unknown> = { type: "bucket_weights" };
  if (o.weights) rec.weights = Object.entries(o.weights).map(([bucket, weight]) => ({ bucket, weight }));
  if (o.release) rec.release_safety = { release: o.release, thinly_supported: false, take_count: 3, min_takes: 3, concerns: [] };
  const [s] = await sql`
    INSERT INTO swarm_sessions (subject_id, subject_name, state, swarm_recommendation, convened_at, generated_at, published_at)
    VALUES (${SUBJECT}, 'Robot Money Allocation', 'published', ${sql.json(rec as any)}, ${o.convened}::timestamptz, ${o.convened}::timestamptz, ${o.published}::timestamptz)
    RETURNING id::text AS id, date`;
  if (o.brief) {
    const allocation = { asof: "2026-11-01", buckets: Object.entries(o.brief).map(([id, target_weight]) => ({ id, target_weight })) };
    await sql`INSERT INTO swarm_briefs (session_id, date, subject_id, body, allocation) VALUES (${s.id}::uuid, ${s.date}, ${SUBJECT}, ${sql.json({ allocation } as any)}, ${sql.json(allocation as any)})`;
  }
  return String(s.id);
}

async function seed() {
  await ensureSubject(SUBJECT, "Robot Money Allocation");
  // The targets in force, applied on 1 Nov: the trigger records the change.
  await sql.begin(async (tx) => {
    await tx`SELECT set_config('rm.target_change_signer', 'test', true)`;
    const buckets = Object.entries(IN_FORCE).map(([id, target_weight]) => ({ id, name: id, target_weight }));
    await tx`INSERT INTO allocation_framework (id, asof, vault_contract, buckets) VALUES (1, '2026-11-01', '0x0', ${tx.json(buckets as any)})
             ON CONFLICT (id) DO UPDATE SET asof = EXCLUDED.asof, buckets = EXCLUDED.buckets`;
  });
  const k = PORTFOLIO_PRICE_KEYS;
  for (const [i, d] of days("2026-10-20", "2026-11-12").entries()) {
    await price(k.btc.storageKey, d, 50_000 * (1 + 0.01 * Math.sin(i)));
    await price(k.eth.storageKey, d, 3_000 * (1 + 0.02 * Math.cos(i)));
    await price(k.sp500.storageKey, d, 6_000 + 10 * i);
    await price(k.gld.storageKey, d, 200 - 0.5 * i);
    await price(k.cash.storageKey, d, 3.9);
  }
  const s1 = await session({ convened: "2026-11-05T00:30:00Z", published: "2026-11-05T12:00:00Z", weights: S1_WEIGHTS, release: "safe", brief: { conservative_defi_yield: 0.9, protocol_tokens: 0.1 } });
  const s2 = await session({ convened: "2026-11-07T00:30:00Z", published: "2026-11-07T12:00:00Z", weights: S2_WEIGHTS, release: "hold" });
  const pre = await session({ convened: "2026-11-02T00:30:00Z", published: "2026-11-02T12:00:00Z", weights: { real_world_assets: 1 }, release: "safe" });
  return { s1, s2, pre };
}

async function get(subject = SUBJECT): Promise<{ status: number; body: any; text: string }> {
  const url = `http://localhost${ROUTES.swarm.subjectTrackRecord.replace(":id", encodeURIComponent(subject))}`;
  const r = (await handleSwarm(new Request(url), new URL(url))) as { status: number; body: unknown };
  return { status: r.status, body: r.body, text: JSON.stringify(r.body) };
}

const byId = (body: SwarmTrackRecordResponse, id: string) => body.portfolios.find((p) => p.id === id)!;

test("the route serves exactly the two series for robotmoney-allocation, each from 100 on 4 Nov 2026, and 404 for any other subject", async () => {
  await seed();
  const { status, body } = await get();
  expect(status).toBe(200);
  expect(body.portfolios.map((p: any) => p.id)).toEqual(["swarm-average", "swarm-average-on-update"]);
  for (const p of body.portfolios) {
    expect(p.values[0]).toEqual({ date: "2026-11-04", value: 100 });
    expect(p.values.map((v: any) => v.date)).toEqual(days("2026-11-04", "2026-11-12"));
  }
  expect((await get("rm-protocol-labs-treasury")).status).toBe(404);
  expect((await get("anything-else")).status).toBe(404);
});

test("each series carries its return, volatility, drawdown, Sharpe ratio, turnover, rebalance count, as-of date and method version", async () => {
  await seed();
  const body = (await get()).body as SwarmTrackRecordResponse;
  expect(body.asof).toBe("2026-11-12");
  expect(body.methodVersion).toBe(TRACK_RECORD_METHOD_VERSION);
  expect(body.costBps).toBe(10);
  for (const p of body.portfolios) {
    for (const k of ["cumulativeReturn", "annualisedVolatility", "maxDrawdown", "sharpe", "turnover"] as const) {
      expect(typeof p[k]).toBe("number");
      expect(Number.isFinite(p[k] as number)).toBe(true);
    }
    expect(p.cumulativeReturn).toBeCloseTo(p.values[p.values.length - 1]!.value / 100 - 1, 12);
    expect(p.maxDrawdown!).toBeLessThanOrEqual(0);
    expect(p.annualisedVolatility!).toBeGreaterThan(0);
    expect(p.turnover).toBeGreaterThan(0);
    expect(Number.isInteger(p.rebalances)).toBe(true);
    expect(p.asof).toBe("2026-11-12");
    expect(p.methodVersion).toBe("track-record-v1");
  }
});

test("swarm-average-on-update rebalances only on sessions judged safe and starts on the targets in force on 4 Nov", async () => {
  const { s1, s2 } = await seed();
  const body = (await get()).body as SwarmTrackRecordResponse;
  const avg = byId(body, "swarm-average");
  const upd = byId(body, "swarm-average-on-update");
  expect(upd.targets).toEqual([
    { date: "2026-11-04", sessionId: null, weights: IN_FORCE },
    { date: "2026-11-05", sessionId: s1, weights: S1_WEIGHTS },
  ]);
  expect(upd.rebalances).toBe(1);
  expect(avg.targets.map((t) => t.sessionId)).toEqual([null, s1, s2]);
  expect(avg.targets[0]!.weights).toEqual(IN_FORCE);
  expect(avg.rebalances).toBe(2);
  // They part on 8 Nov, the close the held session's average traded at.
  const at = (p: typeof avg, d: string) => p.values.find((v) => v.date === d)!.value;
  expect(at(avg, "2026-11-07")).toBe(at(upd, "2026-11-07"));
  expect(at(avg, "2026-11-08")).not.toBe(at(upd, "2026-11-08"));
});

test("a session dated before 4 Nov 2026 changes no figure, even when published after it", async () => {
  await seed();
  const before = (await get()).text;
  await session({ convened: "2026-11-01T00:30:00Z", published: "2026-11-06T12:00:00Z", weights: { hard_assets: 1 }, release: "safe" });
  await session({ convened: "2026-10-28T00:30:00Z", published: "2026-10-28T12:00:00Z", weights: { protocol_tokens: 1 }, release: "safe" });
  expect((await get()).text).toBe(before);
});

test("a planted future price and a future session change no value on an earlier date", async () => {
  await seed();
  const before = (await get()).body as SwarmTrackRecordResponse;
  // A price for the day after the as-of day, and a session published on the as-of day (it trades at the next close at the earliest).
  await price(PORTFOLIO_PRICE_KEYS.btc.storageKey, "2026-11-13", 80_000);
  await price(PORTFOLIO_PRICE_KEYS.sp500.storageKey, "2026-11-13", 5_000);
  await session({ convened: "2026-11-12T00:30:00Z", published: "2026-11-12T12:00:00Z", weights: { protocol_tokens: 1 }, release: "safe" });
  const after = (await get()).body as SwarmTrackRecordResponse;
  expect(after.asof).toBe("2026-11-13");
  for (const id of ["swarm-average", "swarm-average-on-update"]) {
    const a = byId(after, id).values;
    expect(a.slice(0, -1)).toEqual(byId(before, id).values);
    expect(a[a.length - 1]!.date).toBe("2026-11-13");
  }
});

test("two calls over the same fixture return byte-identical JSON", async () => {
  await seed();
  const a = (await get()).text;
  const b = (await get()).text;
  expect(b).toBe(a);
});

// Issue 1812: the targets in force themselves, with the S&P 500 and 3-month
// T-bill benchmarks over the same days.

/** Apply a new set of targets in force, effective on `asof`: the trigger records the change. */
async function applyTargets(asof: string, weights: Record<string, number>) {
  await sql.begin(async (tx) => {
    await tx`SELECT set_config('rm.target_change_signer', 'test', true)`;
    const buckets = Object.entries(weights).map(([id, target_weight]) => ({ id, name: id, target_weight }));
    await tx`UPDATE allocation_framework SET asof = ${asof}::date, buckets = ${tx.json(buckets as any)} WHERE id = 1`;
  });
}

test("issue 1812: the targets in force serve one value per day from 2026-11-04 to the as-of day, the first being 100, and the benchmarks cover the same days", async () => {
  await seed();
  const body = (await get()).body as SwarmTrackRecordResponse;
  const tif = body.targetsInForce;
  expect(tif.values[0]).toEqual({ date: "2026-11-04", value: 100 });
  expect(tif.values.map((v) => v.date)).toEqual(days("2026-11-04", body.asof));
  expect(tif.targets).toEqual([{ date: "2026-11-04", weights: IN_FORCE }]);
  expect(tif.rebalances).toBe(0);
  for (const b of [body.benchmarks.sp500, body.benchmarks.tbills]) {
    expect(b.values.map((v) => v.date)).toEqual(tif.values.map((v) => v.date));
    expect(b.values[0]!.value).toBe(100);
  }
  // S&P 500 is 6000 + 10 a day from 20 Oct: 6150 on 4 Nov, 6230 on 12 Nov.
  expect(body.benchmarks.sp500.values.at(-1)!.value).toBeCloseTo((100 * 6230) / 6150, 9);
  for (const k of ["cumulativeReturn", "annualisedVolatility", "maxDrawdown", "sharpe"] as const) expect(Number.isFinite(tif[k] as number)).toBe(true);
  // Nine days of history: no one-month or three-month window yet, only since the start.
  for (const r of [tif.returns, body.benchmarks.sp500.returns, body.benchmarks.tbills.returns]) {
    expect(r.oneMonth).toBeNull();
    expect(r.threeMonths).toBeNull();
    expect(typeof r.sinceStart).toBe("number");
  }
  expect(tif.returns.sinceStart).toBeCloseTo(tif.cumulativeReturn!, 12);
});

test("issue 1812: a target change applied on 8 Nov values on the new targets from 8 Nov's close and on the old targets before it", async () => {
  await seed();
  const before = (await get()).body as SwarmTrackRecordResponse;
  const NEW = { real_world_assets: 1 };
  await applyTargets("2026-11-08", NEW);
  const after = (await get()).body as SwarmTrackRecordResponse;
  const tif = after.targetsInForce;
  expect(tif.targets).toEqual([{ date: "2026-11-04", weights: IN_FORCE }, { date: "2026-11-08", weights: NEW }]);
  expect(tif.rebalances).toBe(1);
  // Every value before the effective day is the old targets' value.
  expect(tif.values.filter((v) => v.date < "2026-11-08")).toEqual(before.targetsInForce.values.filter((v) => v.date < "2026-11-08"));
  expect(tif.values.find((v) => v.date === "2026-11-08")!.value).not.toBe(before.targetsInForce.values.find((v) => v.date === "2026-11-08")!.value);
  // From 9 Nov each day earns the S&P 500's return alone (6000 + 10 a day from 20 Oct).
  const at = (d: string) => tif.values.find((v) => v.date === d)!.value;
  for (const [d, prev, i] of [["2026-11-09", "2026-11-08", 20], ["2026-11-12", "2026-11-11", 23]] as const) {
    expect(at(d) / at(prev)).toBeCloseTo((6000 + 10 * i) / (6000 + 10 * (i - 1)), 12);
  }
  // The swarm-average portfolios and the benchmarks do not move.
  expect(after.portfolios).toEqual(before.portfolios);
  expect(after.benchmarks).toEqual(before.benchmarks);
});

test("issue 1812: the answer states its as-of date, daily rebalancing and 10 bps per trade", async () => {
  await seed();
  const body = (await get()).body as SwarmTrackRecordResponse;
  expect(body.asof).toBe("2026-11-12");
  expect(body.targetsInForce.asof).toBe("2026-11-12");
  expect(body.targetsInForce.methodVersion).toBe(TRACK_RECORD_METHOD_VERSION);
  expect(body.rebalanceFrequency).toBe("daily");
  expect(body.costBps).toBe(10);
});

test("issue 1812: the read answers 200 with no credentials", async () => {
  await seed();
  const url = `http://localhost${ROUTES.swarm.subjectTrackRecord.replace(":id", SUBJECT)}`;
  const req = new Request(url);
  expect(req.headers.get("authorization")).toBeNull();
  expect(req.headers.get("cookie")).toBeNull();
  const r = (await handleSwarm(req, new URL(url))) as { status: number; body: SwarmTrackRecordResponse };
  expect(r.status).toBe(200);
  expect(r.body.targetsInForce.values.length).toBeGreaterThan(0);
});
