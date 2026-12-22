// A saturated request pool answers at once (issue 1034). Before the admission
// gate, a request that found every connection busy queued inside postgres.js
// without limit until Bun's 10 s deadline killed it, and nginx answered 502.
// Now it gets `503 db_saturated` with Retry-After within the admission wait,
// while GET /health (its own probe connection) and routes that issue no query
// keep answering.
//
// The real api process, as a stack runs it, with a request pool of two. The
// fixture holds an ACCESS EXCLUSIVE lock on `comments` and `lobster_coins`, so
// a GET /api/comments and a GET /api/dashboards/coins each hold a request-pool
// connection, blocked on the lock, and the pool is full.
//
// The refused request's error line names those two routes (issue 1907): the
// refusals of 2026-12-15 named only their victims.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { dbFailureLogPrefix } from "../src/api/db-failure.ts";
import { createPoolGate } from "../src/db/pool-gate.ts";
import { withRequestWaits } from "../src/lib/request-waits.ts";
import { bootApi, type ApiProcess } from "./support/automation-auth.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";

useCleanDatabase(import.meta.file);

let api: ApiProcess;

beforeAll(async () => {
  api = await bootApi({
    env: {
      PG_REQUEST_POOL_MAX: "2",
      // Long enough that the two held requests stay held while the test probes.
      PG_REQUEST_LOCK_TIMEOUT_MS: "8000",
      PG_REQUEST_STATEMENT_TIMEOUT_MS: "9000",
    },
  });
}, 90_000);

afterAll(() => api?.stop());

async function timed(path: string): Promise<{ status: number; ms: number; body: string; retryAfter: string | null }> {
  const started = performance.now();
  const res = await fetch(`${api.base}${path}`, { signal: AbortSignal.timeout(15_000) });
  const body = await res.text();
  return { status: res.status, ms: performance.now() - started, body, retryAfter: res.headers.get("retry-after") };
}

async function requestPool(): Promise<{ max: number; in_use: number; refused_total: number }> {
  const health = JSON.parse((await timed("/health")).body) as { db_pool: { request: { max: number; in_use: number; refused_total: number } } };
  return health.db_pool.request;
}

test("health reports the request pool's size and counts", async () => {
  const pool = await requestPool();
  expect(pool.max).toBe(2);
  expect(pool.in_use).toBe(0);
  expect(pool.refused_total).toBe(0);
});

test("with every request-pool connection held, the next DB-backed request answers 503 db_saturated at once", async () => {
  let releaseLock!: () => void;
  const lockReleased = new Promise<void>((resolve) => (releaseLock = resolve));
  let lockHeld!: () => void;
  const lockTaken = new Promise<void>((resolve) => (lockHeld = resolve));
  const holder = fixtureDb.begin(async (tx) => {
    await tx`LOCK TABLE comments, lobster_coins IN ACCESS EXCLUSIVE MODE`;
    lockHeld();
    await lockReleased;
  });
  await lockTaken;

  const before = await requestPool();
  const held = [timed("/api/comments?page=held-a"), timed("/api/dashboards/coins")];
  try {
    // Both held requests are inside the database, waiting on the lock.
    const deadline = Date.now() + 5_000;
    for (;;) {
      const [{ n }] = await fixtureDb<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND (query ILIKE '%FROM comments%' OR query ILIKE '%FROM lobster_coins%')`;
      if (n === 2) break;
      if (Date.now() > deadline) throw new Error(`expected 2 requests blocked on the lock, saw ${n}`);
      await Bun.sleep(25);
    }

    const refused = await timed("/api/comments?page=refused");
    expect(refused.status).toBe(503);
    expect(JSON.parse(refused.body)).toEqual({ error: "db_saturated" });
    expect(refused.retryAfter).toBe("1");
    expect(refused.ms).toBeLessThan(1_500);

    // The error is written before the 503 is sent; its pipe may be read after.
    const refusal = () => api.stderr().split("\n").find((l) => l.startsWith("api error (503 /api/comments) db_saturated"));
    for (let i = 0; i < 100 && !refusal(); i++) await Bun.sleep(20);
    expect(refusal()).toMatch(/^api error \(503 \/api\/comments\) db_saturated gate=request: held by (\/api\/comments x1, \/api\/dashboards\/coins x1|\/api\/dashboards\/coins x1, \/api\/comments x1); /);

    const health = await timed("/health");
    expect(health.status).toBe(200);
    expect(health.ms).toBeLessThan(1_000);
    const body = JSON.parse(health.body) as { db: string; db_pool: { request: { in_use: number; refused_total: number } } };
    expect(body.db).toBe("up");
    expect(body.db_pool.request.in_use).toBe(2);
    expect(body.db_pool.request.refused_total).toBeGreaterThan(before.refused_total);

    const noQuery = await timed("/api/version");
    expect(noQuery.status).toBe(200);
    expect(noQuery.ms).toBeLessThan(1_000);
  } finally {
    releaseLock();
    await holder;
  }

  // Once the lock is gone the held requests complete normally.
  for (const response of await Promise.all(held)) expect(response.status).toBe(200);
  expect((await requestPool()).in_use).toBe(0);
}, 60_000);

test("a refusal names a holder by its route pattern, and only on the refusal's own line", async () => {
  let releaseLock!: () => void;
  const lockReleased = new Promise<void>((resolve) => (releaseLock = resolve));
  let lockHeld!: () => void;
  const lockTaken = new Promise<void>((resolve) => (lockHeld = resolve));
  const holder = fixtureDb.begin(async (tx) => {
    await tx`LOCK TABLE projects IN ACCESS EXCLUSIVE MODE`;
    lockHeld();
    await lockReleased;
  });
  await lockTaken;
  const seen = api.stderr().length;
  const slugs = ["held-slug;first", "held-slug%3Bsecond"];
  const held = slugs.map((slug) => timed(`/api/projects/${slug}`));
  try {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const [{ n }] = await fixtureDb<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%projects%'`;
      if (n === 2) break;
      if (Date.now() > deadline) throw new Error(`expected 2 requests blocked on the lock, saw ${n}`);
      await Bun.sleep(25);
    }
    expect((await timed("/api/dashboards/coins")).status).toBe(503);
    const line = () => api.stderr().slice(seen).split("\n").find((l) => l.startsWith("api error (503 /api/dashboards/coins) db_saturated"));
    for (let i = 0; i < 100 && !line(); i++) await Bun.sleep(20);
    expect(line()).toMatch(/^api error \(503 \/api\/dashboards\/coins\) db_saturated gate=request: held by \/api\/projects\/:slug x2; /);
    // Bun prints an error's own enumerable properties on lines of their own.
    for (let i = 0; i < 100 && !api.stderr().slice(seen).includes("waitMs:"); i++) await Bun.sleep(20);
    const printed = api.stderr().slice(seen);
    expect(printed).toContain("waitMs:");
    expect(printed).not.toContain("held-slug");
    expect(printed).not.toContain("heldBy");
  } finally {
    releaseLock();
    await holder;
  }
  for (const response of await Promise.all(held)) expect(response.status).toBe(404);
}, 60_000);

test("a refusal counts each route's permits, names work outside a request background, and forgets a released permit", async () => {
  const gate = createPoolGate("request", 4, 0);
  const inRequest = (route: string) => withRequestWaits({ route, limiterMs: 0, poolMs: 0 }, () => gate.acquire());
  const refusal = async () => dbFailureLogPrefix(503, "/api/swarm/brief", await gate.acquire().then(() => { throw new Error("expected a refusal"); }, (err: unknown) => err));
  const list = [await inRequest("/api/dashboards/list2"), await inRequest("/api/dashboards/list2")];
  const brief = await inRequest("/api/swarm/brief");
  const background = await gate.acquire();
  expect(await refusal()).toBe("api error (503 /api/swarm/brief) db_saturated gate=request: held by /api/dashboards/list2 x2, /api/swarm/brief x1, background x1;");
  list[0]!();
  brief();
  const waited = await Promise.all([inRequest("/api/projects"), inRequest("/api/projects")]);
  expect(await refusal()).toBe("api error (503 /api/swarm/brief) db_saturated gate=request: held by /api/dashboards/list2 x1, background x1, /api/projects x2;");
  for (const release of [list[1]!, background, ...waited]) release();
  expect(gate.stats().in_use).toBe(0);
});
