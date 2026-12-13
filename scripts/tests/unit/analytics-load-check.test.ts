// scripts/tests/unit/analytics-load-check.test.ts — the stage load check of
// issue 1514 (scripts/release/analytics-load-check.ts): its log parser, its
// per-route table and its verdict, on fixture api logs.
import { describe, expect, test } from "bun:test";
import { NO_REGIME_ASOF, nextScheduledRun, parseApiLog, percentile, producerCrons, renderReport, summarize, windowCap, windowEnd, type DbPoolSnapshot } from "../../release/analytics-load-check.ts";

const T = (s: string) => `2026-10-28T06:${s}.000000000Z`;
const ua = "ua=Bun/1.3.14";

/** A window with traffic but nothing slow and no refusal: the api logs nothing for it. */
const CLEAN = [
  `${T("00:01")} [analytics-producer] research run started`,
  `${T("00:02")} db pools: connection budget 87 = max_connections 100 − superuser_reserved_connections 3 − reserved_connections 0 − headroom 10; shares: request 10 + batch 5 + guard 1 = 16`,
].join("\n");

/** The fix build's line: a request of exactly 5.0 s, with its split. */
const FIVE_SECONDS = `${T("31:10")} [api] slow request: POST /api/analytics/source-acquisitions took 5.0s status=200 limiter_wait_ms=0 pool_wait_ms=12 handler_ms=4988 ${ua}`;

/** Production's line before issue 1514: a 9.5 s vintages freeze, no split. */
const VINTAGES_OLD = `${T("33:40")} [api] slow request: POST /api/analytics/vintages took 9.5s status=200 ${ua}`;

/** Production's refusal before issue 1514: the gate is only in the error's message, below a code frame. */
const CLAIM_SATURATED_OLD = [
  `${T("32:00")} api error (503 /api/pipeline/queue/claim): 94 |           timer: setTimeout(() => {`,
  `${T("32:00")} 95 |             const at = queue.indexOf(entry);`,
  `${T("32:00")} 96 |             reject(new DbSaturatedError(name, waitMs));`,
  `${T("32:00")}                         ^`,
  `${T("32:00")} DbSaturatedError: database pool "batch" is saturated: no connection became free within 500ms`,
  `${T("32:00")}       at <anonymous> (/app/backend/src/db/pool-gate.ts:96:24)`,
].join("\n");

/** The fix build's refusal line names its gate. */
const CLAIM_SATURATED_NEW = `${T("32:05")} api error (503 /api/pipeline/queue/claim) db_saturated gate=pipeline:rm_prod/pipeline-worker: DbSaturatedError: database pool "pipeline:rm_prod/pipeline-worker" is saturated`;

/** A 503 that is not a saturation (a statement timeout) is not counted. */
const TIMEOUT_503 = [
  `${T("34:00")} api error (503 /api/analytics/raw-history): PostgresError: canceling statement due to statement timeout`,
  `${T("34:00")}  code: "57014"`,
].join("\n");

const pool = (refused: number): DbPoolSnapshot => ({
  request: { max: 10, admitted_total: 100, refused_total: 0, timeout_total: 0 },
  batch: { max: 3, admitted_total: 500, refused_total: refused, timeout_total: 0 },
});

describe("parseApiLog", () => {
  test("reads the fix build's slow line with its split, and the old line with none", () => {
    const parsed = parseApiLog([FIVE_SECONDS, VINTAGES_OLD].join("\n"));
    expect(parsed.requests).toEqual([
      { at: T("31:10"), method: "POST", path: "/api/analytics/source-acquisitions", ms: 5000, status: "200", limiterMs: 0, poolMs: 12, handlerMs: 4988, phases: {} },
      { at: T("33:40"), method: "POST", path: "/api/analytics/vintages", ms: 9500, status: "200", limiterMs: null, poolMs: null, handlerMs: null, phases: {} },
    ]);
  });

  test("reads the vintages freeze's phase split after handler_ms (issue 1690)", () => {
    const line = `${T("00:05")} [api] slow request: POST /api/analytics/vintages took 7.6s status=200 limiter_wait_ms=0 pool_wait_ms=3 handler_ms=7597 heads_ms=6100 manifest_ms=402 members_ms=1095 ${ua}`;
    const [r] = parseApiLog(line).requests;
    expect(r).toEqual({
      at: T("00:05"), method: "POST", path: "/api/analytics/vintages", ms: 7600, status: "200",
      limiterMs: 0, poolMs: 3, handlerMs: 7597, phases: { heads: 6100, manifest: 402, members: 1095 },
    });
  });

  test("reads the read_ms and encode_ms split of raw-history and committed-inputs (issue 1829)", () => {
    const lines = [
      `${T("00:09")} [api] slow request: GET /api/analytics/raw-history took 9.3s status=200 limiter_wait_ms=0 pool_wait_ms=1 handler_ms=9276 read_ms=8900 encode_ms=370 ${ua}`,
      `${T("01:03")} [api] request ran past the 10s limit, so the client was cut off: GET /api/analytics/committed-inputs took 11.8s status=200 limiter_wait_ms=536 pool_wait_ms=0 handler_ms=11310 read_ms=10400 encode_ms=900 ${ua}`,
    ];
    const [raw, committed] = parseApiLog(lines.join("\n")).requests;
    expect(raw).toEqual({
      at: T("00:09"), method: "GET", path: "/api/analytics/raw-history", ms: 9300, status: "200",
      limiterMs: 0, poolMs: 1, handlerMs: 9276, phases: { read: 8900, encode: 370 },
    });
    expect(committed!.path).toBe("/api/analytics/committed-inputs");
    expect(committed!.phases).toEqual({ read: 10400, encode: 900 });
  });

  test("reads a db_saturated refusal in both forms, with its gate, and ignores a 503 that is not one", () => {
    const parsed = parseApiLog([CLAIM_SATURATED_OLD, CLAIM_SATURATED_NEW, TIMEOUT_503].join("\n"));
    expect(parsed.saturated).toEqual([
      { at: T("32:00"), path: "/api/pipeline/queue/claim", gate: "batch" },
      { at: T("32:05"), path: "/api/pipeline/queue/claim", gate: "pipeline:rm_prod/pipeline-worker" },
    ]);
  });

  test("a request cut off at the limit is read as a slow request too", () => {
    const parsed = parseApiLog(`[api] request ran past the 10s limit, so the client was cut off: GET /api/x took 11.2s status=200 limiter_wait_ms=0 pool_wait_ms=0 handler_ms=11200 ${ua}`);
    expect(parsed.requests.map((r) => [r.path, r.ms, r.at])).toEqual([["/api/x", 11200, null]]);
  });
});

describe("the verdict", () => {
  test("a clean window passes", () => {
    const report = summarize(parseApiLog(CLEAN), { start: pool(0), end: pool(0) });
    expect(report.ok).toBe(true);
    expect(report.rows).toEqual([]);
    expect(renderReport(report, null)).toContain("PASS: no request of 5 s or more, no db_saturated answer");
  });

  test("a 5.0 s request fails, and its row carries the split", () => {
    const report = summarize(parseApiLog([CLEAN, FIVE_SECONDS].join("\n")));
    expect(report.ok).toBe(false);
    expect(report.rows).toEqual([{
      route: "/api/analytics/source-acquisitions", count: 1, p50Ms: 5000, p95Ms: 5000, maxMs: 5000,
      limiterMs: 0, poolMs: 12, handlerMs: 4988, unsplit: 0, saturated: 0, gates: [],
    }]);
    expect(report.dominant).toEqual({ part: "handler", share: 4988 / 5000 });
    expect(renderReport(report, null)).toContain("/api/analytics/source-acquisitions | 1 | 5.0s | 5.0s | 5.0s | 0.0s | 0.0s | 5.0s | 0");
  });

  test("a 9.5 s vintages request on the old line fails, its split shown as unknown", () => {
    const report = summarize(parseApiLog(VINTAGES_OLD));
    expect(report.ok).toBe(false);
    expect(report.problems.join()).toContain("took 5 s or more (max 9.5 s)");
    const text = renderReport(report, { since: "2026-10-28T06:00:00.000Z", until: "2026-10-28T08:00:00.000Z" });
    expect(text).toContain("/api/analytics/vintages | 1 | 9.5s | 9.5s | 9.5s | unknown | unknown | unknown | 0");
    expect(text).toContain("dominant wait over the slow requests: unknown");
  });

  test("one db_saturated claim fails, its row names the gate, and the pool's refusal shows in the telemetry", () => {
    const report = summarize(parseApiLog([CLEAN, CLAIM_SATURATED_OLD].join("\n")), { start: pool(4), end: pool(5) });
    expect(report.ok).toBe(false);
    expect(report.saturated).toBe(1);
    expect(report.rows).toEqual([{
      route: "/api/pipeline/queue/claim", count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0,
      limiterMs: null, poolMs: null, handlerMs: null, unsplit: 0, saturated: 1, gates: ["batch"],
    }]);
    expect(report.poolRefusals).toEqual({ request: 0, batch: 1 });
    expect(renderReport(report, null)).toContain("/api/pipeline/queue/claim | 0 | 0.0s | 0.0s | 0.0s | unknown | unknown | unknown | 1 (batch)");
  });

  test("a pool refusal the log missed still fails the window", () => {
    expect(summarize(parseApiLog(CLEAN), { start: pool(0), end: pool(2) }).ok).toBe(false);
  });
});

describe("the window", () => {
  // Issue 1684: the check reads the producer's own schedule; stage's is hourly from a boot-anchored minute (D87).
  const PROD = "0 */3 * * *";
  const at = (cron: string, iso: string) => nextScheduledRun(cron, new Date(iso))?.toISOString();

  test("production's next scheduled run is the next 3-hour boundary in UTC, or now when now is one", () => {
    expect(at(PROD, "2026-10-28T02:59:59Z")).toBe("2026-10-28T03:00:00.000Z");
    expect(at(PROD, "2026-10-28T03:00:00Z")).toBe("2026-10-28T03:00:00.000Z");
    expect(at(PROD, "2026-10-28T03:00:01Z")).toBe("2026-10-28T06:00:00.000Z");
    expect(at(PROD, "2026-10-28T22:10:00Z")).toBe("2026-10-29T00:00:00.000Z");
    expect(at(PROD, "2026-11-19T12:10:00Z")).toBe("2026-11-19T15:00:00.000Z");
  });

  test("stage's hourly research slot: 22 * * * * at 12:10Z is 12:22Z, and at 12:30Z the next hour's", () => {
    expect(at("22 * * * *", "2026-11-19T12:10:00Z")).toBe("2026-11-19T12:22:00.000Z");
    expect(at("22 * * * *", "2026-11-19T12:30:00Z")).toBe("2026-11-19T13:22:00.000Z");
    expect(at("22 * * * *", "2026-11-19T23:40:00Z")).toBe("2026-11-20T00:22:00.000Z");
    // A cron this check cannot expand (a weekday field) names no slot: the caller exits 2.
    expect(nextScheduledRun("0 1 * * 1", new Date("2026-11-19T12:10:00Z"))).toBeNull();
  });

  test("the window's cap is the earlier of 120 minutes and the next research slot, so a window never spans two ticks", () => {
    expect(windowCap("22 * * * *", new Date("2026-11-19T12:22:00Z")).toISOString()).toBe("2026-11-19T13:22:00.000Z");
    expect(windowCap(PROD, new Date("2026-11-19T15:00:00Z")).toISOString()).toBe("2026-11-19T17:00:00.000Z");
    // windowEnd honours that cap when the tick logs no regime line.
    expect(windowEnd(new Date("2026-11-19T12:22:00Z"), "", 120, windowCap("22 * * * *", new Date("2026-11-19T12:22:00Z"))).end.toISOString()).toBe("2026-11-19T13:22:00.000Z");
  });

  test("producerCrons reads both crons from the analytics-producer's docker inspect Env, and refuses an Env without them", () => {
    const env = JSON.stringify(["PATH=/usr/bin", "PRODUCER_RESEARCH_CRON=22 * * * *", "PRODUCER_REGIME_CRON=52 * * * *", "TZ=UTC"]);
    expect(producerCrons(env)).toEqual({ research: "22 * * * *", regime: "52 * * * *" });
    const none = producerCrons(JSON.stringify(["PATH=/usr/bin"]));
    expect(none).toHaveProperty("error");
    expect((none as { error: string }).error).toContain("PRODUCER_RESEARCH_CRON");
    expect(producerCrons(JSON.stringify(["PRODUCER_RESEARCH_CRON=22 * * * *"]))).toHaveProperty("error");
    expect(producerCrons("not json")).toHaveProperty("error");
    expect(producerCrons("{}")).toHaveProperty("error");
  });

  test("percentiles are nearest-rank", () => {
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([1, 2, 3, 4], 95)).toBe(4);
    expect(percentile([], 50)).toBe(0);
  });
});

describe("the window closes at the tick's regime asof line plus 5 minutes (issue 1567)", () => {
  const boundary = new Date("2026-11-03T18:00:00.000Z");
  /** The analytics-producer's log for the 18:00Z tick of run 20261103T161034Z, with `docker logs --timestamps`. */
  const PRODUCER = [
    "2026-11-03T17:30:30.100000000Z [analytics] regime asof 2026-11-03: composite=0.41 regime=neutral (812 rows)",
    "2026-11-03T18:00:00.200000000Z [analytics-producer] research run started",
    "2026-11-03T18:00:08.400000000Z [analytics-producer] research run finished",
    "2026-11-03T18:30:01.000000000Z [analytics-producer] regime run started",
    "2026-11-03T18:30:31.000000000Z [analytics] regime asof 2026-11-03: composite=0.42 regime=neutral (813 rows)",
  ].join("\n");

  test("windowEnd is the regime asof line at 18:30:31Z plus 5 minutes, ignoring the previous tick's line", () => {
    expect(windowEnd(boundary, PRODUCER)).toEqual({ end: new Date("2026-11-03T18:35:31.000Z"), regimeAt: "2026-11-03T18:30:31.000000000Z" });
  });

  test("windowEnd never runs past the cap", () => {
    const late = "2026-11-03T19:58:00.000000000Z [analytics] regime asof 2026-11-03: composite=0.42 regime=neutral (813 rows)";
    expect(windowEnd(boundary, late).end.toISOString()).toBe("2026-11-03T20:00:00.000Z");
  });

  test("with no regime asof line the window is the 120-minute cap, and the graded result fails naming the missing line", () => {
    const empty = PRODUCER.split("\n").slice(0, 4).join("\n");
    const w = windowEnd(boundary, empty);
    expect(w).toEqual({ end: new Date("2026-11-03T20:00:00.000Z"), regimeAt: null });
    const report = summarize(parseApiLog(CLEAN), { start: pool(0), end: pool(0) }, { regimeAt: w.regimeAt });
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([NO_REGIME_ASOF]);
    expect(renderReport(report, null)).toContain("FAIL: the tick logged no regime asof line");
  });

  test("a window closed early passes when clean, and still fails on one 5000 ms request and on one db_saturated answer", () => {
    const tick = { regimeAt: windowEnd(boundary, PRODUCER).regimeAt };
    expect(summarize(parseApiLog(CLEAN), { start: pool(0), end: pool(0) }, tick).ok).toBe(true);
    const slow = summarize(parseApiLog([CLEAN, FIVE_SECONDS].join("\n")), { start: pool(0), end: pool(0) }, tick);
    expect(slow.ok).toBe(false);
    expect(slow.slow).toBe(1);
    const saturated = summarize(parseApiLog([CLEAN, CLAIM_SATURATED_NEW].join("\n")), { start: pool(0), end: pool(0) }, tick);
    expect(saturated.ok).toBe(false);
    expect(saturated.saturated).toBe(1);
  });

  test("--since/--until and --log grade without a tick, so no regime asof line is required", () => {
    expect(summarize(parseApiLog(CLEAN)).ok).toBe(true);
    expect(summarize(parseApiLog(CLEAN), { start: pool(0), end: pool(0) }, null).problems).toEqual([]);
  });
});
