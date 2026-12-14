// Issue 1398: the model portfolio inputs. The inventory, the extract clients
// for the new series run against REAL recorded responses, and the SDK input
// carrying them under their source ids. globalThis.fetch is the preload
// thrower, so every request below goes through configureHttp({fetch}).
//
// Recorded responses (tests/fixtures/extract/model-portfolio/), captured once
// on 2026-10-22 from the live endpoints, bodies unedited (gzipped):
//   yahoo-<SYMBOL>.json.gz                v8 chart for GLD and USDC-USD, period1=2018-01-01 (the
//                                         start requested before issue 1514 moved it to 2016-01-01)
//   defillama-yields-<pool>.json.gz       yields.llama.fi/chart/<pool> for every pool the
//                                         inventory collects (Aave v3 USDC on Base and
//                                         Ethereum, and the Base universe pools; USDC-USD
//                                         and the universe pools were captured 2026-10-23)
//   defillama-yields-unknown-pool.json    the answer for a pool that does not exist
//   yahoo-BTC-USD-2010-01.json            Yahoo's HTTP 400 body for a window before BTC-USD's inception
// expected-points.json.gz is what the clients must return for them, computed
// independently of the parsers (a python script over the raw bodies: Yahoo
// adjclose else close, finite only, UTC day; DefiLlama apyBase, finite only,
// UTC day of the timestamp, last row per day).
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { configureHttp } from "../src/extract/http.ts";
import { loadInventory, loadResearchSeriesInventory, inventoryCollection, COLLECTION_START, requireCoverage, collectedByInventory, InventoryError, InventoryCoverageError, INVENTORY_FIELDS } from "../src/inventory.ts";
import { extractInventorySeries, describeCoverage, NoObservationsError, SeriesExtractError } from "../src/extract/model-portfolio.ts";
import { parseLlamaYieldChart } from "../src/extract/defillama-yields.ts";
import { LEDGER_EXTRA_KEYS } from "../src/extras.ts";
import { loadUniverse } from "../src/allocate/universe.ts";
import { resolveInputHistory } from "../src/series-ids.ts";
import { buildReport, runRegime as runRegimeOutcome, requireComplete, parseRawHistory, toHistory, type RawRow } from "../src/index.ts";
// Each run here scores a complete day (issue 1655): an IncompleteDay fails the test.
const runRegime = (...a: Parameters<typeof runRegimeOutcome>) => requireComplete(runRegimeOutcome(...a));
import shippedJson from "../inventory/model-portfolio.json";
import researchJson from "../inventory/research-series.json";
import { TRACK_RECORD_COST_BPS, TRACK_RECORD_REBALANCE_FREQUENCY, TRACK_RECORD_START, monthsBefore, sleeveHoldings, targetsInForceSeries, trackRecordBenchmarks, trackRecordSeries, windowReturns } from "../src/analyze/track-record.ts";
import { dateAxis } from "../src/analyze/backtest-portfolio.ts";
import { dailyCashRate, discountToYield } from "../src/analyze/backtest.ts";
import { periodicRate } from "../src/transform/exact.ts";

afterEach(() => { configureHttp({}); });

const FIX = join(import.meta.dir, "fixtures/extract/model-portfolio");
const gz = async (name: string) => new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await Bun.file(join(FIX, name)).arrayBuffer())));
const inventory = loadInventory();
const byId = new Map(inventory.series.map((s) => [s.id, s]));
const NEW_IDS = inventory.series.filter(collectedByInventory).map((s) => s.id);
// One recorded body per collected series; a missing file fails the file loudly.
const recorded: Record<string, string> = {};
for (const id of NEW_IDS) recorded[id] = await gz(`${id.replace(":", "-")}.json.gz`);
/** The URL fragment that identifies a series' request. */
const fragment = (id: string) => {
  const s = byId.get(id)!;
  return s.provider === "yahoo" ? `/chart/${encodeURIComponent(s.symbol)}?` : `/chart/${s.symbol}`;
};
const expected = JSON.parse(await gz("expected-points.json.gz")) as Record<string, { date: string; value: number }[]>;
const unknownPool = await Bun.file(join(FIX, "defillama-yields-unknown-pool.json")).text();
const yahooPreInception = await Bun.file(join(FIX, "yahoo-BTC-USD-2010-01.json")).text();
const fredMaintenance = await Bun.file(join(import.meta.dir, "fixtures/extract/fred-maintenance.html")).text();

/** A fake fetch serving one recorded body per URL fragment; it fails on any other URL. */
function serve(routes: [fragment: string, body: string, status?: number][]): string[] {
  const urls: string[] = [];
  configureHttp({
    fetch: (async (input: string) => {
      const url = String(input);
      urls.push(url);
      const hit = routes.find(([f]) => url.includes(f));
      if (!hit) throw new Error(`unrecorded URL ${url}`);
      return new Response(hit[1], { status: hit[2] ?? 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch,
  });
  return urls;
}

describe("the model portfolio inventory", () => {
  test("lists every version one series with every field, and fails on a missing one", () => {
    expect(inventory.workflow).toBe("model-portfolio");
    expect(inventory.series.map((s) => s.id).sort()).toEqual([
      "defillama-yields:0c8567f8-ba5b-41ad-80de-00a71895eb19",
      "defillama-yields:7e0661bf-8cf3-45e6-9424-31916d4c7b84",
      "defillama-yields:a5fab52f-73fa-4f44-9c09-9af1eb20996c",
      "defillama-yields:aa70268e-4b52-42bf-a116-608b370f9501",
      "defillama-yields:ba68527f-8ec2-4c55-827a-8f4673ae047c",
      "defillama-yields:d8c4eff5-c8a9-46fc-a888-057c4c668e72",
      "defillama-yields:e0672197-9f3e-4414-bca5-e6b4c90aa469",
      "fred:DTB3",
      "yahoo:BTC-USD",
      "yahoo:ETH-USD",
      "yahoo:GLD",
      "yahoo:USDC-USD",
      "yahoo:^GSPC",
    ]);
    const raw = (shippedJson as { series: Record<string, unknown>[] }).series;
    for (const entry of raw) {
      expect(Object.keys(entry)).toEqual([...INVENTORY_FIELDS]);
      for (const field of INVENTORY_FIELDS) {
        const broken = structuredClone(shippedJson) as { series: Record<string, unknown>[] };
        delete broken.series[raw.indexOf(entry)]![field];
        expect(() => loadInventory(broken)).toThrow(new InventoryError(`inventory series ${raw.indexOf(entry) + 1}${field === "id" ? "" : ` (${entry.id})`}: missing field ${field}`));
      }
    }
    for (const s of inventory.series) {
      expect(s.requestedStart).toBe(COLLECTION_START);
      expect(s.id).toBe(`${s.provider}:${s.symbol}`);
      // A late inception is explained, never silent.
      if (s.inception > s.requestedStart) expect(s.limitation ?? s.proxy).not.toBeNull();
    }
  });

  test("asset prices, the lending yields with their proxy provenance, and the T-bill rate are all listed", () => {
    const kinds = (k: string) => inventory.series.filter((s) => s.kind === k).map((s) => s.symbol).sort();
    expect(kinds("price")).toEqual(["BTC-USD", "ETH-USD", "GLD", "USDC-USD", "^GSPC"]);
    expect(kinds("rate")).toEqual(["DTB3"]);
    const base = byId.get("defillama-yields:7e0661bf-8cf3-45e6-9424-31916d4c7b84")!;
    expect(base.kind).toBe("lending_yield");
    expect(base.proxy).toMatchObject({ id: "defillama-yields:aa70268e-4b52-42bf-a116-608b370f9501", from: "2023-02-06", to: "2024-03-09" });
    expect(base.proxy!.provenance).toContain("PR 1397");
  });

  test("every Base universe asset with a series is in the inventory; an asset without one names why in its unavailable marker", () => {
    const universe = loadUniverse();
    expect(universe.assets.length).toBeGreaterThan(0);
    for (const a of universe.assets) {
      // An asset the model portfolio inputs do not read names no series: its unavailable marker says why.
      if (a.series === null) {
        expect(a.unavailable?.series, `${a.id}: null series without a reason`).toMatch(/\S/);
        continue;
      }
      expect(byId.has(a.series), `${a.id}: ${a.series} missing from the inventory`).toBe(true);
    }
  });

  test("series another collector already holds keep its storage key; the rest are recorded under their own id", () => {
    expect(byId.get("yahoo:^GSPC")!.storageKey).toBe(LEDGER_EXTRA_KEYS.spx.ledgerKey);
    expect(byId.get("yahoo:ETH-USD")!.storageKey).toBe(LEDGER_EXTRA_KEYS.eth.ledgerKey);
    expect(byId.get("fred:DTB3")!.storageKey).toBe(LEDGER_EXTRA_KEYS.tbill3m.ledgerKey);
    expect(byId.get("yahoo:BTC-USD")!.storageKey).toBe("research:BTC-USD");
    expect([...NEW_IDS].sort()).toEqual(Object.keys(recorded).sort());
  });

  test("a bad entry is refused by name: wrong id, duplicate, dangling proxy, unexplained late inception", () => {
    const base = () => structuredClone(shippedJson) as { series: Record<string, unknown>[] };
    let d = base(); d.series[0]!.id = "yahoo:WRONG";
    expect(() => loadInventory(d)).toThrow(/id must be <provider>:<symbol>/);
    d = base(); d.series.push(structuredClone(d.series[0]!));
    expect(() => loadInventory(d)).toThrow(/yahoo:BTC-USD is listed twice/);
    d = base(); (d.series[4]!.proxy as Record<string, unknown>).id = "yahoo:NOPE";
    expect(() => loadInventory(d)).toThrow(/proxy yahoo:NOPE is not in the inventory/);
    d = base(); d.series[5]!.limitation = null;
    expect(() => loadInventory(d)).toThrow(/inception 2023-02-06 is after requestedStart 2016-01-01; record the limitation or a proxy/);
  });
});

// Issue 1514: the 2016 collection floor and the research-series inventory.
// Recorded responses (tests/fixtures/extract/research-series/), captured once
// on 2026-10-29 from the live Yahoo v8 chart endpoint with period1=2016-01-01
// and period2=2026-10-28, bodies unedited (gzipped): yahoo-<SYMBOL>.json.gz
// for each of the thirteen new series. expected-points.json.gz is computed
// independently of the parser (a python script over the raw bodies: adjclose
// else close, finite only, UTC day).
describe("the collection floor and the research-series inventory", () => {
  const research = loadResearchSeriesInventory();
  const RS_FIX = join(import.meta.dir, "fixtures/extract/research-series");
  const rsGz = async (name: string) => new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await Bun.file(join(RS_FIX, name)).arrayBuffer())));
  const NEW = [
    "yahoo:GC=F", "yahoo:CL=F", "yahoo:HG=F", "yahoo:SI=F", "yahoo:TLT", "yahoo:VNQ", "yahoo:DBC",
    "yahoo:MSTR", "yahoo:SOL-USD", "yahoo:BNB-USD", "yahoo:AAVE-USD", "yahoo:HYPE32196-USD", "yahoo:VIRTUAL-USD",
  ];

  test("COLLECTION_START is 2016-01-01, and every entry of both shipped inventories requests from it", () => {
    expect(COLLECTION_START).toBe("2016-01-01");
    expect(research.workflow).toBe("research-series");
    for (const inv of [inventory, research]) {
      for (const s of inv.series) expect({ id: s.id, start: s.requestedStart }).toEqual({ id: s.id, start: COLLECTION_START });
    }
  });

  test("an entry whose requestedStart is not COLLECTION_START is refused by name, in either inventory", () => {
    for (const json of [shippedJson, researchJson]) {
      const d = structuredClone(json) as { series: Record<string, unknown>[] };
      d.series[1]!.requestedStart = "2018-01-01";
      expect(() => loadInventory(d)).toThrow(new InventoryError(`inventory series 2 (${d.series[1]!.id}): requestedStart must be COLLECTION_START (2016-01-01), not 2018-01-01`));
    }
  });

  test("an entry whose inception is after COLLECTION_START carries a limitation or a proxy, in both inventories", () => {
    const late = [...inventory.series, ...research.series].filter((s) => s.inception > COLLECTION_START);
    expect(late.map((s) => s.id)).toContain("yahoo:ETH-USD");
    expect(late.map((s) => s.id)).toContain("yahoo:SOL-USD");
    for (const s of late) expect({ id: s.id, explained: s.limitation !== null || s.proxy !== null }).toEqual({ id: s.id, explained: true });
  });

  test("the research inventory lists the thirteen new series under their own id, and BTC-USD, QQQ and GLD under their existing keys", () => {
    const byKey = new Map(research.series.map((s) => [s.id, s.storageKey]));
    expect(research.series.filter(collectedByInventory).map((s) => s.id).filter((id) => id !== "yahoo:GLD").sort()).toEqual([...NEW].sort());
    expect(byKey.get("yahoo:BTC-USD")).toBe("research:BTC-USD");
    expect(byKey.get("yahoo:QQQ")).toBe("research:QQQ");
    expect(byKey.get("yahoo:GLD")).toBe("yahoo:GLD");
    for (const s of research.series) {
      const crypto = s.symbol.endsWith("-USD"), futures = s.symbol.endsWith("=F");
      expect({ id: s.id, units: s.units.includes(crypto || futures ? "daily close" : "daily adjusted close") }).toEqual({ id: s.id, units: true });
    }
  });

  test("the collection is one entry per storage key: GLD, listed in both inventories, is collected once", () => {
    const keys = inventoryCollection().map((s) => s.storageKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((k) => k === "yahoo:GLD")).toHaveLength(1);
    expect(keys).not.toContain("research:BTC-USD");
    expect(keys).not.toContain("research:QQQ");
    for (const id of NEW) expect(keys).toContain(id);
  });

  test("each new series extracts from its recorded response to the independently computed points, requested from 2016-01-01", async () => {
    const expectedRs = JSON.parse(await rsGz("expected-points.json.gz")) as Record<string, { date: string; value: number }[]>;
    const byIdRs = new Map(research.series.map((s) => [s.id, s]));
    const routes: [string, string][] = [];
    for (const id of NEW) routes.push([`/chart/${encodeURIComponent(byIdRs.get(id)!.symbol)}?`, await rsGz(`${id.replace(":", "-")}.json.gz`)]);
    const urls = serve(routes);
    for (const id of NEW) {
      const out = await extractInventorySeries(byIdRs.get(id)!);
      expect(out.points).toEqual(expectedRs[id]!);
    }
    expect(urls).toHaveLength(NEW.length);
    for (const u of urls) expect(u).toContain(`period1=${Date.parse("2016-01-01T00:00:00Z") / 1000}&`);
  });
});

describe("recorded-response extract for each new series", () => {
  test("valid responses give the independently computed points, through the injected fetch", async () => {
    const urls = serve(NEW_IDS.map((id) => [fragment(id), recorded[id]!]));
    for (const id of NEW_IDS) {
      const out = await extractInventorySeries(byId.get(id)!);
      expect(out.points).toEqual(expected[id]!);
      expect(out.points.length).toBeGreaterThan(300);
      expect(out.coverage.rows).toBe(out.points.length);
    }
    expect(urls).toHaveLength(NEW_IDS.length);
    const gld = urls.find((u) => u.includes("/chart/GLD?"))!;
    expect(gld).toBe(`https://query2.finance.yahoo.com/v8/finance/chart/GLD?period1=${Date.parse("2016-01-01T00:00:00Z") / 1000}&period2=${gld.match(/period2=(\d+)/)![1]}&interval=1d&events=history`);
    expect(urls).toContain("https://yields.llama.fi/chart/7e0661bf-8cf3-45e6-9424-31916d4c7b84");
  });

  test("a late inception is reported as a coverage limitation, with the recorded reason, and no row before it", async () => {
    serve([["/chart/7e0661bf", recorded["defillama-yields:7e0661bf-8cf3-45e6-9424-31916d4c7b84"]!]]);
    const s = byId.get("defillama-yields:7e0661bf-8cf3-45e6-9424-31916d4c7b84")!;
    const out = await extractInventorySeries(s);
    expect(out.coverage.firstDate).toBe("2024-03-10");
    expect(out.coverage.limitations).toEqual([`${s.id} starts 2024-03-10, after the requested start 2016-01-01 (recorded: ${s.limitation})`]);
    expect(out.points.every((p) => p.date >= s.inception)).toBe(true);
    // A response that covers its requested start has no limitation: GLD's
    // body was recorded from 2018-01-01, the start it was requested with then.
    serve([["/chart/GLD?", recorded["yahoo:GLD"]!]]);
    expect((await extractInventorySeries({ ...byId.get("yahoo:GLD")!, requestedStart: "2018-01-01" })).coverage.limitations).toEqual([]);
  });

  test("the DefiLlama value is apyBase, never apy: a row without apyBase is dropped, not filled with rewards", () => {
    const pts = parseLlamaYieldChart({ status: "success", data: [
      { timestamp: "2024-01-01T23:01:00.000Z", apy: 5, apyBase: 4 },
      { timestamp: "2024-01-02T23:01:00.000Z", apy: 6, apyBase: null },
      { timestamp: "2024-01-03T23:01:00.000Z", apy: 7, apyBase: 3 },
    ] }, "p");
    expect(pts).toEqual([{ date: "2024-01-01", value: 4 }, { date: "2024-01-03", value: 3 }]);
    // The recorded Base pool carries rewards today, so apy and apyBase differ there.
    const last = JSON.parse(recorded["defillama-yields:7e0661bf-8cf3-45e6-9424-31916d4c7b84"]!).data.at(-1);
    expect(last.apy).not.toBe(last.apyBase);
    expect(expected["defillama-yields:7e0661bf-8cf3-45e6-9424-31916d4c7b84"]!.at(-1)!.value).toBe(last.apyBase);
  });

  test("an empty response (a pool with no data) is NoObservationsError, with no rows", async () => {
    serve([["yields.llama.fi", unknownPool]]);
    const s = byId.get("defillama-yields:aa70268e-4b52-42bf-a116-608b370f9501")!;
    const err = await extractInventorySeries(s).catch((e) => e);
    expect(err).toBeInstanceOf(NoObservationsError);
    expect(err.message).toBe(`${s.id}: the provider returned no observations from 2016-01-01`);
  });

  test("a malformed response is SeriesExtractError naming the series", async () => {
    serve([["yields.llama.fi", fredMaintenance]]);
    const err = await extractInventorySeries(byId.get("defillama-yields:aa70268e-4b52-42bf-a116-608b370f9501")!).catch((e) => e);
    expect(err).toBeInstanceOf(SeriesExtractError);
    expect(err.message).toStartWith("defillama-yields:aa70268e-4b52-42bf-a116-608b370f9501: extract failed:");
    serve([["yields.llama.fi", JSON.stringify({ status: "success", data: [{ timestamp: "yesterday", apyBase: 1 }] })]]);
    await expect(extractInventorySeries(byId.get("defillama-yields:aa70268e-4b52-42bf-a116-608b370f9501")!)).rejects.toThrow(/row timestamp "yesterday" is not an ISO instant/);
  });

  test("a pre-inception Yahoo window (HTTP 400) is SeriesExtractError naming the series, with no rows", async () => {
    serve([["finance.yahoo.com", yahooPreInception, 400]]);
    const err = await extractInventorySeries({ ...byId.get("yahoo:BTC-USD")!, requestedStart: "2010-01-01" }).catch((e) => e);
    expect(err).toBeInstanceOf(SeriesExtractError);
    expect(err.message).toMatch(/^yahoo:BTC-USD: extract failed: 400 /);
  });
});

describe("coverage is checked, never repaired", () => {
  test("requireCoverage names each missing series and its date range", () => {
    const series = inventory.series.filter((s) => s.id === "yahoo:GLD" || s.id === "defillama-yields:aa70268e-4b52-42bf-a116-608b370f9501");
    const history = { "yahoo:GLD": expected["yahoo:GLD"]!.filter((p) => p.date >= "2020-01-01") };
    let err: unknown;
    try { requireCoverage(series, history, { from: "2018-01-01", to: "2026-10-21" }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(InventoryCoverageError);
    expect((err as InventoryCoverageError).gaps).toEqual([
      { id: "yahoo:GLD", from: "2018-01-01", to: "2020-01-01" },
      { id: "defillama-yields:aa70268e-4b52-42bf-a116-608b370f9501", from: "2023-02-06", to: "2026-10-21" },
    ]);
    // From the series' inception, with its weekend calendar, the recorded data covers it.
    requireCoverage(series, { ...expected }, { from: "2018-01-01", to: "2026-10-21" });
  });

  test("describeCoverage on no points is the defined error", () => {
    expect(() => describeCoverage(byId.get("yahoo:GLD")!, [])).toThrow(NoObservationsError);
  });
});

describe("the SDK input carries the series under their source ids", () => {
  const golden = Bun.file(join(import.meta.dir, "golden/regime-report.json")).text();
  const fixture = Bun.file(join(import.meta.dir, "fixtures/raw-indicator-history.csv")).text();

  test("every recorded series loads under its source id, and the regime report stays byte-identical to the golden", async () => {
    const extra: RawRow[] = [];
    for (const id of NEW_IDS) for (const p of expected[id]!) extra.push({ date: p.date, indicator: id, value: p.value, source: "fixture" });
    const csv = (await fixture).trimEnd() + "\n" + extra.map((r) => `${r.date},${r.indicator},${r.value},${r.source}`).join("\n") + "\n";
    const history = toHistory(parseRawHistory(csv));
    for (const id of NEW_IDS) expect(history[id]).toEqual(expected[id]!);
    // The new series run past the fixture's last date (2026-08-15); they are
    // not read by the regime, so they move neither the date axis nor a number.
    expect(expected["yahoo:GLD"]!.at(-1)!.date > "2026-08-15").toBe(true);
    expect(JSON.stringify(buildReport(runRegime(history, { version: "v4" })), null, 2) + "\n").toBe(await golden);
  }, 120_000);
});

describe("the SDK input file in the source-data form (date,series,value)", () => {
  // tests/fixtures/model-portfolio-inputs.csv: March 2026 of every inventory
  // series under its source id. The values are the expected points above for
  // the collected series, the backend regime extras fixture
  // (backend/tests/fixtures/regime/regime-extras.json.gz) for ^GSPC, ETH-USD
  // and DTB3, and a Yahoo v8 BTC-USD response for 2026-03 (captured 2026-10-23).
  const text = Bun.file(join(import.meta.dir, "fixtures/model-portfolio-inputs.csv")).text();

  test("prices, lending yields and the T-bill rate load with every inventory series under its source id", async () => {
    const t = await text;
    expect(t.split("\n")[0]).toBe("date,series,value");
    const history = toHistory(parseRawHistory(t));
    expect(Object.keys(history).sort()).toEqual(inventory.series.map((s) => s.id).sort());
    for (const s of inventory.series) expect(history[s.id]!.length).toBeGreaterThan(20);
    for (const id of NEW_IDS) expect(history[id]).toEqual(expected[id]!.filter((p) => p.date >= "2026-03-01" && p.date <= "2026-03-31"));
    for (const k of ["price", "lending_yield", "rate"]) expect(inventory.series.some((s) => s.kind === k && history[s.id])).toBe(true);
    // The source ids the backtest reads resolve to the ids it reads (D74 mapping).
    const resolved = resolveInputHistory(history);
    expect(resolved.SPX).toBe(history["yahoo:^GSPC"]!);
    expect(resolved.ETH).toBe(history["yahoo:ETH-USD"]!);
    expect(resolved.TBILL3M).toBe(history["fred:DTB3"]!);
    expect(resolved["yahoo:GLD"]).toBe(history["yahoo:GLD"]!);
  });

  test("the JSON form gives the same rows", async () => {
    const rows = parseRawHistory(await text);
    const json = JSON.stringify(rows.map((r) => ({ date: r.date, series: r.indicator, value: r.value })));
    expect(parseRawHistory(json)).toEqual(rows);
  });

  test("the source-data form refuses a bad date, a non-decimal value, a non source id and a wrong field count", () => {
    const h = "date,series,value\n";
    expect(() => parseRawHistory(h + "2026-02-30,yahoo:GLD,1\n")).toThrow(/row 2: date must be a real YYYY-MM-DD date/);
    expect(() => parseRawHistory(h + "2026-03-02,yahoo:GLD,0x10\n")).toThrow(/value must be a plain decimal number/);
    expect(() => parseRawHistory(h + "2026-03-02,yahoo:GLD, 1\n")).toThrow(/value must be a plain decimal number/);
    expect(() => parseRawHistory(h + "2026-03-02,yahoo:GLD,Infinity\n")).toThrow(/value must be a plain decimal number/);
    expect(() => parseRawHistory(h + "2026-03-02,GLD,1\n")).toThrow(/series must be a source id/);
    expect(() => parseRawHistory(h + "2026-03-02,yahoo:GLD,1,x\n")).toThrow(/expected 3 fields, got 4/);
    expect(parseRawHistory(h + "2026-03-02,yahoo:GLD,-1.5e2\n")).toEqual([{ date: "2026-03-02", indicator: "yahoo:GLD", value: -150, source: "" }]);
  });
});

// Issue 1772 (analytics requirements section 5.8): the schedule-to-series
// function of the paper track record, on a fixed fixture with known figures.
describe("trackRecordSeries: a dated list of sleeve weights to a daily series from 100", () => {
  const days = (from: string, to: string) => dateAxis(from, to);
  const flat = (from: string, to: string, v: number) => days(from, to).map((date) => ({ date, value: v }));
  const window = { start: TRACK_RECORD_START, asof: "2026-11-08" };
  // The S&P 500 is flat to 6 Nov, then 90 on 7 Nov and 99 on 8 Nov.
  const sp500 = [...flat("2026-10-01", "2026-11-06", 100), { date: "2026-11-07", value: 90 }, { date: "2026-11-08", value: 99 }];
  const prices = (cash: number) => ({ btc: flat("2026-10-01", "2026-11-08", 50_000), eth: flat("2026-10-01", "2026-11-08", 3_000), sp500, gld: flat("2026-10-01", "2026-11-08", 200), cash: flat("2026-10-01", "2026-11-08", cash) });

  test("a move from cash to the S&P 500 gives the known return, drawdown and turnover, and pays 10 bps of one-sided turnover", () => {
    const r = trackRecordSeries({ conservative_defi_yield: 1 }, [{ date: "2026-11-05", weights: { real_world_assets: 1 } }], prices(0), window);
    // Known on 5 Nov, traded at 6 Nov's close: 100 x (1 - 0.001), then -10%, then +10%.
    const expected = [100, 100, 99.9, 89.91, 98.901];
    expect(r.values.map((p) => p.date)).toEqual(days("2026-11-04", "2026-11-08"));
    r.values.forEach((p, i) => expect(p.value).toBeCloseTo(expected[i]!, 9));
    expect(TRACK_RECORD_COST_BPS).toBe(10);
    expect(r.cumulativeReturn).toBeCloseTo(98.901 / 100 - 1, 12);
    expect(r.maxDrawdown).toBeCloseTo(89.91 / 100 - 1, 12);
    expect(r.turnover).toBeCloseTo(1, 12);
    expect(r.rebalances).toBe(1);
    expect(r.annualisedVolatility).toBeGreaterThan(0);
    expect(r.sharpe).not.toBeNull();
  });

  test("Conservative DeFi Yield earns the fred:DTB3 cash rate on the discount basis", () => {
    const r = trackRecordSeries({ conservative_defi_yield: 1 }, [], prices(3.65), window);
    const daily = dailyCashRate(3.65, "discount");
    expect(daily).toBeCloseTo(periodicRate(discountToYield(3.65) / 100, 365), 15);
    r.values.forEach((p, i) => expect(p.value).toBeCloseTo(100 * (1 + daily) ** i, 9));
    expect(r.rebalances).toBe(0);
    expect(r.turnover).toBe(0);
  });

  test("a change dated before the start or after the as-of day changes no figure, and an unpriced sleeve is refused", () => {
    const base = trackRecordSeries({ conservative_defi_yield: 1 }, [], prices(0), window);
    const pre = trackRecordSeries({ conservative_defi_yield: 1 }, [{ date: "2026-11-03", weights: { protocol_tokens: 1 } }, { date: "2026-11-09", weights: { hard_assets: 1 } }], prices(0), window);
    expect(JSON.stringify(pre)).toBe(JSON.stringify(base));
    expect(sleeveHoldings({ protocol_tokens: 0.5, small_cap_tokens: 0.5 })).toBeNull();
    expect(sleeveHoldings({ protocol_tokens: 0.5, real_world_assets: 0.5 })).toEqual({ cash: 0, btc: 0.25, eth: 0.25, sp500: 0.5, gld: 0 });
    expect(() => trackRecordSeries({ small_cap_tokens: 1 }, [], prices(0), window)).toThrow(/no proxy/);
  });
});

describe("the targets in force and their benchmarks (issue 1812)", () => {
  const days = (from: string, to: string) => dateAxis(from, to);
  const flat = (from: string, to: string, v: number) => days(from, to).map((date) => ({ date, value: v }));
  // 4 Nov 2026 to 10 Feb 2027: 99 daily returns after the start. The S&P 500
  // is 6000 to the start, then rises 10 a day; the cash rate is 3.65 (DTB3).
  const START = TRACK_RECORD_START;
  const ASOF = "2027-02-10";
  const axis = days(START, ASOF);
  const idx = (d: string) => axis.indexOf(d);
  const spx = (d: string) => (d <= START ? 6000 : 6000 + 10 * idx(d));
  const long = {
    btc: flat("2026-10-01", ASOF, 50_000),
    eth: flat("2026-10-01", ASOF, 3_000),
    sp500: days("2026-10-01", ASOF).map((date) => ({ date, value: spx(date) })),
    gld: flat("2026-10-01", ASOF, 200),
    cash: flat("2026-10-01", ASOF, 3.65),
  };
  const r = dailyCashRate(3.65, "discount");

  test("the series is one value per day from the start at 100, rebalanced daily at 10 bps a trade", () => {
    const tif = targetsInForceSeries({ real_world_assets: 0.5, conservative_defi_yield: 0.5 }, [], long, { start: START, asof: ASOF });
    expect(tif.values.map((p) => p.date)).toEqual(axis);
    expect(tif.values[0]).toEqual({ date: START, value: 100 });
    expect(TRACK_RECORD_REBALANCE_FREQUENCY).toBe("daily");
    expect(TRACK_RECORD_COST_BPS).toBe(10);
  });

  test("a target change values on the new targets from the day it takes effect and on the old targets before it", () => {
    const window = { start: START, asof: "2026-11-20" };
    const OLD = { real_world_assets: 0.5, conservative_defi_yield: 0.5 };
    const NEW = { real_world_assets: 1 };
    const E = "2026-11-10";
    const changed = targetsInForceSeries(OLD, [{ date: E, weights: NEW }], long, window).values;
    const old = targetsInForceSeries(OLD, [], long, window).values;
    const held = targetsInForceSeries(NEW, [], long, window).values;
    const ret = (v: typeof old, d: string) => { const i = v.findIndex((p) => p.date === d); return v[i]!.value / v[i - 1]!.value; };
    // Every value before the effective day is the old targets' value.
    expect(changed.filter((p) => p.date < E)).toEqual(old.filter((p) => p.date < E));
    // The effective day earns the old targets' return, less the 10 bps on the 0.5 of the book traded at its close.
    expect(ret(changed, E)).toBeCloseTo(ret(old, E) * (1 - 0.001 * 0.5), 12);
    // From the next day on, each day's return is the new targets' return.
    for (const d of days("2026-11-11", "2026-11-20")) expect(ret(changed, d)).toBeCloseTo(ret(held, d), 12);
    expect(ret(changed, "2026-11-11")).not.toBeCloseTo(ret(old, "2026-11-11"), 6);
    // A change effective on the start or after the as-of day is left out.
    expect(targetsInForceSeries(OLD, [{ date: START, weights: NEW }, { date: "2026-11-21", weights: NEW }], long, window)).toEqual(targetsInForceSeries(OLD, [], long, window));
  });

  test("the S&P 500 held and 3-month T-bills cover the same days as the targets in force, each from 100", () => {
    const window = { start: START, asof: ASOF };
    const tif = targetsInForceSeries({ protocol_tokens: 0.3, real_world_assets: 0.7 }, [{ date: "2026-12-01", weights: { hard_assets: 1 } }], long, window);
    const { sp500, tbills } = trackRecordBenchmarks(long, window);
    for (const b of [sp500, tbills]) {
      expect(b.values.map((p) => p.date)).toEqual(tif.values.map((p) => p.date));
      expect(b.values[0]!.value).toBe(100);
    }
    sp500.values.forEach((p) => expect(p.value).toBeCloseTo((100 * spx(p.date)) / 6000, 9));
    tbills.values.forEach((p, i) => expect(p.value).toBeCloseTo(100 * (1 + r) ** i, 9));
  });

  test("each series' 1-month, 3-month and since-start returns match the hand-computed values", () => {
    const window = { start: START, asof: ASOF };
    // 1 month before 10 Feb is 10 Jan (index 67), 3 months is 10 Nov (index 6), and 10 Feb is index 98.
    expect([monthsBefore(ASOF, 1), monthsBefore(ASOF, 3), idx("2027-01-10"), idx("2026-11-10"), idx(ASOF)]).toEqual(["2027-01-10", "2026-11-10", 67, 6, 98]);
    expect(monthsBefore("2027-03-31", 1)).toBe("2027-02-28");
    const { sp500, tbills } = trackRecordBenchmarks(long, window);
    expect(sp500.returns.oneMonth).toBeCloseTo(6980 / 6670 - 1, 12);
    expect(sp500.returns.threeMonths).toBeCloseTo(6980 / 6060 - 1, 12);
    expect(sp500.returns.sinceStart).toBeCloseTo(6980 / 6000 - 1, 12);
    expect(tbills.returns.oneMonth).toBeCloseTo((1 + r) ** 31 - 1, 12);
    expect(tbills.returns.threeMonths).toBeCloseTo((1 + r) ** 92 - 1, 12);
    expect(tbills.returns.sinceStart).toBeCloseTo((1 + r) ** 98 - 1, 12);
    // Half the S&P 500 and half cash, rebalanced daily: each day earns half of each return.
    const tif = targetsInForceSeries({ real_world_assets: 0.5, conservative_defi_yield: 0.5 }, [], long, window);
    const grow = (from: number, to: number) => {
      let v = 1;
      for (let i = from + 1; i <= to; i++) v *= 1 + 0.5 * (spx(axis[i]!) / spx(axis[i - 1]!) - 1) + 0.5 * r;
      return v - 1;
    };
    expect(tif.returns.oneMonth).toBeCloseTo(grow(67, 98), 12);
    expect(tif.returns.threeMonths).toBeCloseTo(grow(6, 98), 12);
    expect(tif.returns.sinceStart).toBeCloseTo(grow(0, 98), 12);
    expect(tif.returns.sinceStart).toBeCloseTo(tif.cumulativeReturn!, 12);
    // A window that opens before the start is null; a short series still has its since-start return.
    const short = trackRecordBenchmarks(long, { start: START, asof: "2026-12-14" }).sp500.returns;
    expect(short.threeMonths).toBeNull();
    expect(short.oneMonth).toBeCloseTo(spx("2026-12-14") / spx("2026-11-14") - 1, 12);
    expect(windowReturns([])).toEqual({ oneMonth: null, threeMonths: null, sinceStart: null });
  });

  test("annualised volatility, maximum drawdown and Sharpe against 3-month T-bills match the hand-computed values", () => {
    // The S&P 500 held: 100, 110, 99, 108.9, 108.9 from 4 to 8 Nov; the cash rate is 3.65.
    const sp = [...flat("2026-10-01", "2026-11-04", 100), { date: "2026-11-05", value: 110 }, { date: "2026-11-06", value: 99 }, { date: "2026-11-07", value: 108.9 }, { date: "2026-11-08", value: 108.9 }];
    const prices = { ...long, sp500: sp };
    const tif = targetsInForceSeries({ real_world_assets: 1 }, [], prices, { start: START, asof: "2026-11-08" });
    expect(tif.values.map((p) => p.value)).toEqual([100, 110, 99, 108.9, 108.9].map((v) => expect.closeTo(v, 9)) as unknown as number[]);
    const rets = [0.1, -0.1, 0.1, 0];
    const mean = 0.025;
    const sd = Math.sqrt(rets.reduce((s, x) => s + (x - mean) ** 2, 0) / 3);
    expect(sd).toBeCloseTo(Math.sqrt(0.0275 / 3), 15);
    expect(tif.annualisedVolatility).toBeCloseTo(sd * Math.sqrt(365), 9);
    expect(tif.maxDrawdown).toBeCloseTo(99 / 110 - 1, 12);
    // Excess over the day's T-bill return: the same spread, the mean less r.
    expect(tif.sharpe).toBeCloseTo(((mean - r) / sd) * Math.sqrt(365), 9);
  });

  test("a price dated after a day leaves that day's value unchanged, and two reads give identical figures", () => {
    const window = { start: START, asof: "2026-11-30" };
    const later = { ...long, sp500: long.sp500.map((p) => (p.date > "2026-11-30" ? { ...p, value: p.value * 3 } : p)), btc: [...long.btc, { date: "2027-03-01", value: 1 }] };
    const OLD = { real_world_assets: 0.5, protocol_tokens: 0.5 };
    const changes = [{ date: "2026-11-15", weights: { hard_assets: 1 } }];
    const a = targetsInForceSeries(OLD, changes, long, window);
    const b = targetsInForceSeries(OLD, changes, later, window);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(JSON.stringify(trackRecordBenchmarks(later, window))).toBe(JSON.stringify(trackRecordBenchmarks(long, window)));
    // Extending the as-of day leaves every earlier value as it was.
    const ext = targetsInForceSeries(OLD, changes, later, { start: START, asof: "2026-12-05" });
    expect(ext.values.slice(0, a.values.length)).toEqual(a.values);
    expect(JSON.stringify(targetsInForceSeries(OLD, changes, long, window))).toBe(JSON.stringify(a));
  });
});
