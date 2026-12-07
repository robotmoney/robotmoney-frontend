// Issue 1738: where /optimizers reads its figures. optimizers.js's load asks
// GET /api/dashboards/optimizers and uses `latest` only when the answer names
// methodology v5 and `latest` is not null. On `latest` null, a 404 (an older
// API), a thrown request or another methodology, it reads the committed
// /data/optimizers.json instead.
//
// Issue 1791: v5 is the served line, so neither read names a methodology. The
// regime read is the default GET /api/dashboards/regime-snapshots answer,
// used only when it names v5; an API before 1791 answers v4 with no
// methodology field, and the page then shows the data file's own regime day.
//
// The view is a buildless Alpine factory: a stub Alpine captures it, and the
// test drives load() with a stubbed fetch that answers the api routes and the
// data file, recording every URL asked for. No DOM, no Alpine runtime.
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Loaded by a computed path, so the root typecheck does not pull the untyped
// view and its chart helpers into its program.
const VIEW = "../../../frontend/public/assets/js/app/alpine/views/optimizers.js";

const FILE = JSON.parse(readFileSync(join(import.meta.dir, "../../../frontend/public/data/optimizers.json"), "utf8"));
const LATEST = { ...FILE, asof: "2026-11-27", snapshot_id: "served000001", run: { runId: "7", artifactId: "9", vintageId: null, methodology: "v5" } };

type Answer = { status: number; body?: unknown } | "throw";

let factory: () => Record<string, any>;
const realFetch = globalThis.fetch;
const g = globalThis as any;

beforeAll(async () => {
  g.window = { RM_CONFIG: { API_BASE_URL: "" } };
  const { registerOptimizersView } = await import(VIEW);
  registerOptimizersView({ data: (name: string, f: () => Record<string, any>) => { if (name === "optimizersView") factory = f; } });
});
afterEach(() => { globalThis.fetch = realFetch; });

const REGIME_V5 = { latest: { date: "2026-11-29", regime: "risk_on", composite: 0.81, bucketThresholds: { risk_off: 0.33, risk_on: 0.67 } }, history: [], staleness: {}, source: "ledger", methodology: "v5" };

/** Run load() with the optimizers route answering `answer` and the regime route `regime`; the urls asked for and the view after. */
async function loadWith(answer: Answer, regime: unknown = { latest: null, methodology: "v5" }): Promise<{ urls: string[]; view: Record<string, any> }> {
  const urls: string[] = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.startsWith("/api/dashboards/optimizers")) {
      if (answer === "throw") throw new TypeError("network down");
      return json(answer.status, answer.body ?? { error: "not found" });
    }
    if (url.startsWith("/api/dashboards/regime-snapshots")) return json(200, regime);
    if (url === "/data/optimizers.json") return json(200, FILE);
    throw new Error(`unexpected request ${url}`);
  }) as typeof fetch;
  const view = factory();
  await view.load();
  return { urls, view };
}

describe("optimizers.js reads the route, with the committed file as its fallback (issue 1738)", () => {
  test("a v5 answer with a latest is the view's data, and the data file is not requested", async () => {
    const { urls, view } = await loadWith({ status: 200, body: { latest: LATEST, staleness: {}, source: "ledger", methodology: "v5" } });
    // Issue 1791: neither read names a methodology.
    expect(urls.some((u) => u.startsWith("/api/dashboards/optimizers"))).toBe(true);
    expect(urls.some((u) => u.startsWith("/api/dashboards/regime-snapshots"))).toBe(true);
    for (const u of urls.filter((x) => x.startsWith("/api/"))) expect({ u, methodology: new URL(u, "http://x").searchParams.get("methodology") }).toEqual({ u, methodology: null });
    expect(view.data).toEqual(LATEST);
    expect(urls).not.toContain("/data/optimizers.json");
    expect(view.error).toBeNull();
    expect(view.loading).toBe(false);
  });

  const fallbacks: [string, Answer][] = [
    ["latest null", { status: 200, body: { latest: null, staleness: {}, source: "ledger", methodology: "v5" } }],
    ["a 404", { status: 404 }],
    ["a thrown request", "throw"],
    ["another methodology", { status: 200, body: { latest: LATEST, staleness: {}, source: "ledger", methodology: "v4" } }],
    ["no methodology (an API without the parameter)", { status: 200, body: { latest: LATEST, staleness: {} } }],
  ];
  for (const [name, answer] of fallbacks) {
    test(`on ${name}, the view's data is the committed file`, async () => {
      const { urls, view } = await loadWith(answer);
      expect(urls).toContain("/data/optimizers.json");
      expect(view.data).toEqual(FILE);
      expect(view.error).toBeNull();
    });
  }
});

describe("optimizers.js reads today's regime from the default answer only when it names v5 (issue 1791)", () => {
  const served = { status: 200, body: { latest: LATEST, staleness: {}, source: "ledger", methodology: "v5" } } as const;

  test("optimizers.js builds no methodology query", () => {
    const text = readFileSync(join(import.meta.dir, VIEW), "utf8");
    expect(text).not.toMatch(/methodology\s*:/);
    expect(text).not.toContain("METHODOLOGY");
  });

  test("a default regime answer that names v5 is today's regime", async () => {
    const { view } = await loadWith(served, REGIME_V5);
    expect(view.regime).toEqual({ state: "risk_on", date: "2026-11-29", composite: 0.81, cuts: { risk_off: 0.33, risk_on: 0.67 } });
  });

  for (const [name, regime] of [
    ["names no methodology (an API before issue 1791)", { ...REGIME_V5, methodology: undefined }],
    ["names v4", { ...REGIME_V5, methodology: "v4" }],
  ] as const) {
    test(`a default regime answer that ${name} gives way to the figures' own regime day`, async () => {
      const { view } = await loadWith(served, regime);
      const rm = LATEST.regime_model;
      // The data file carries both figures (issue 1798): the dial's dot reads compositeRank, the bowl the composite.
      expect(view.regime).toEqual({ state: rm.state, date: rm.date, composite: rm.composite ?? null, compositeRank: rm.compositeRank, cuts: null });
      expect(rm.compositeRank).not.toBe(rm.composite);
    });
  }

  test("an optimizers answer that names no methodology falls back to the data file", async () => {
    const { urls, view } = await loadWith({ status: 200, body: { latest: LATEST, staleness: {}, source: "ledger" } }, REGIME_V5);
    expect(urls).toContain("/data/optimizers.json");
    expect(view.data).toEqual(FILE);
  });
});
