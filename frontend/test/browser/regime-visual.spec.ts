// Visual-parity regression for the /regime dashboard. Renders the full page at
// the same 1440-wide viewport the original-site reference screenshots were
// captured at (frontend/test/fixtures/screenshots/original/regime.png), stubbing
// the API with the vendored eq-snapshot through the SAME pure mapper the live
// endpoint uses — so the render is deterministic and network-free.
//
// The gate is Playwright's own committed baseline (toHaveScreenshot), NOT a
// strict diff against the foreign Next.js screenshot: sub-pixel AA / font
// hinting differ across renderers, so original/regime.png is a design reference
// for human review, not a byte-exact target. The animated p5 hero is masked.
//
// Generate/refresh the baseline with:
//   bun run test:browser -- --update-snapshots regime-visual
import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { mapEqSnapshotToDto } from "../../../backend/src/analytics/report/regime-eq-map.ts";
import { V5_INDICATORS } from "../../../packages/analyst-sdk/src/analyze/indicators.ts";
import { navigate } from "./navigation.ts";

const vendorScripts = {
  "https://cdn.jsdelivr.net/npm/alpinejs@3.14.9/dist/cdn.min.js":
    "node_modules/alpinejs/dist/cdn.min.js",
  "https://cdn.jsdelivr.net/npm/chart.js@4.5.1/dist/chart.umd.min.js":
    "node_modules/chart.js/dist/chart.umd.min.js",
  "https://cdn.jsdelivr.net/npm/p5@1.11.2/lib/p5.min.js":
    "node_modules/p5/lib/p5.min.js",
};

function regimeDto() {
  const gz = join(process.cwd(), "backend/tests/fixtures/regime/regime-eq-snapshot.json.gz");
  return mapEqSnapshotToDto(JSON.parse(gunzipSync(readFileSync(gz)).toString("utf8")));
}

// Issue 1791: the served line is methodology v5. Its answer names `v5`, its
// rows have no trailing percentile (the composite's and every panel's are
// null) and its as-of row carries the 30 indicators of V5_INDICATORS, VIX in
// the equity factor panel and the four derived ones.
function v5Dto() {
  const dto = regimeDto() as any;
  const byId = new Map(dto.latest.indicators.map((i: any) => [i.id, i]));
  const template = dto.latest.indicators.find((i: any) => i.panel === "factor");
  const indicators = V5_INDICATORS.map((ind) => {
    const base = (byId.get(ind.id) ?? template) as Record<string, unknown>;
    return {
      ...base, id: ind.id, name: ind.name, panel: ind.panel, sign: ind.sign, unit: ind.unit,
      source_url: ind.source_url, description: ind.description, derivation: ind.derivation, interpretation: ind.interpretation,
    };
  });
  const nulls = { compositePercentile: null, macroPercentile: null, onchainPercentile: null, factorPercentile: null };
  return {
    ...dto,
    methodology: "v5",
    source: "ledger",
    latest: { ...dto.latest, ...nulls, version: "v5", indicators },
    history: dto.history.map((h: any) => ({ ...h, ...nulls, version: "v5" })),
  };
}

async function stub(page: Page) {
  for (const [url, file] of Object.entries(vendorScripts)) {
    await page.route(url, (route) => route.fulfill({ path: join(process.cwd(), file), contentType: "application/javascript" }));
  }
  await page.route("**/api/dashboards/regime-snapshots*", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(regimeDto()) }));
}

// Layout stability while the snapshot is still in flight. /regime used to
// announce loading with one line of text and then replace it with several
// screens of dashboard, so the methodology block, the disclaimer and the footer
// all dropped by a viewport the moment the fetch landed: measured CLS 0.2872,
// where 0.25 is already "poor". The .rv__skel skeleton holds that shape and
// height instead, measuring 0.0001.
//
// This is the guard the two earlier fixes of the same bug did NOT get. /swarm
// (0.4974) and /skills (0.53) both recorded their numbers in a source comment
// and nothing else, so nothing would go red if a skeleton were dropped, or if
// its height drifted away from the content it stands in for. A comment is not a
// test. The threshold is the "good" bound rather than the measured value, so
// ordinary sub-pixel noise cannot make this flaky while a regression to the
// one-line-of-text behaviour still fails it by 3x.
test("the loading skeleton holds the page still while the snapshot is in flight", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const [url, file] of Object.entries(vendorScripts)) {
    await page.route(url, (route) => route.fulfill({ path: join(process.cwd(), file), contentType: "application/javascript" }));
  }
  // Held back deliberately: with an instant stub the skeleton is never painted,
  // so the test would pass on a page that has no skeleton at all.
  await page.route("**/api/dashboards/regime-snapshots*", async (route) => {
    await new Promise((r) => setTimeout(r, 1200));
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(regimeDto()) });
  });

  await page.addInitScript(() => {
    (window as any).__cls = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as any[]) {
        if (!entry.hadRecentInput) (window as any).__cls += entry.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
  });

  await page.goto("/regime");
  await expect(page.locator(".rv__skel")).toBeVisible();
  await expect(page.locator(".rv__panel").first()).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(1500);

  const cls = await page.evaluate(() => (window as any).__cls as number);
  expect(cls, `cumulative layout shift on /regime was ${cls.toFixed(4)}`).toBeLessThan(0.1);
});

test("regime dashboard matches its visual baseline", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await stub(page);
  await page.goto("/");
  await navigate(page, "/regime");

  // Deterministic capture: wait for the enriched view, the backtests (they
  // land after the first paint) and both charts, and let fonts settle.
  await expect(page.locator(".rv__market")).toHaveCount(3);
  await expect(page.locator("#backtests-sec .rr-area__plot:visible")).toHaveCount(1);
  await expect(page.locator(".rv__spark-svg").first()).toBeVisible();
  await page.evaluate(() => (document as any).fonts?.ready);
  await page.waitForTimeout(500);

  await expect(page).toHaveScreenshot("regime-full.png", {
    fullPage: true,
    animations: "disabled",
    mask: [page.locator(".rv__hero-art")],
    maxDiffPixelRatio: 0.01,
  });
});

// A chart with nothing to draw says so (.rm-nodata) in its own place. The
// history line needs two readings: with one, a chart drew its axes around
// nothing. It is not drawn at all: no plot, no axes.
test("a history of one reading shows the empty chart, not axes around nothing", async ({ page }) => {
  await stub(page);
  const dto = regimeDto();
  await page.route("**/api/dashboards/regime-snapshots*", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...dto, history: dto.history.slice(-1) }) }));
  await page.goto("/");
  await navigate(page, "/regime");

  const empty = page.locator("#history-sec .rm-nodata");
  await expect(empty.locator(".rm-nodata__h")).toHaveText("Not enough data yet");
  await expect(empty.locator(".rm-nodata__d")).toHaveText("One reading so far");
  await expect(page.locator("#history-sec .rr-area")).toHaveCount(0);
});

// A failed read leaves no dashboard to render. Its place holds the empty
// chart, under the outage line (api-unreachable.spec.ts), instead of the
// methodology rising into a blank page.
test("a failed read holds the dashboard's place with the empty chart", async ({ page }) => {
  await stub(page);
  await page.route("**/api/dashboards/regime-snapshots*", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "database unavailable" }) }));
  await page.goto("/");
  await navigate(page, "/regime");

  await expect(page.locator(".rv__error")).toBeVisible();
  await expect(page.locator(".rv__body > .rm-nodata .rm-nodata__h")).toHaveText("No data available");
  await expect(page.locator(".rv__dash")).toHaveCount(0);
});

// The baseline above is captured at ONE width and cannot see this: a panel
// table wider than the card holding it. That had been true at every viewport
// under about 1250px — the grid went three-across from 768px and the card's
// `overflow: hidden` ate whatever did not fit, so the Weight column was simply
// absent, with nothing to show it was missing. The clip is gone now (the header
// tooltips have to be able to leave the card), so an overflow would spill
// past it rather than hide. So the fit is asserted rather than trusted.
//
// The panels sit one at a time behind tabs, so each is checked while its tab is
// open (a hidden card measures 0 and would pass without being looked at).
// Below 900 the table scrolls in its own box (.rr-tablewrap), as every table
// on the site does; 1440 is the width the visual baseline is captured at.
const FIT_WIDTHS = [1440, 1024, 900];

test("each panel table fits its card, at every width, with its tab open", async ({ page }) => {
  await stub(page);
  await page.setViewportSize({ width: FIT_WIDTHS[0], height: 900 });
  await page.goto("/");
  await navigate(page, "/regime");
  await expect(page.locator(".rv__spark-svg").first()).toBeVisible();
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(3);

  for (const width of FIT_WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => (document as any).fonts?.ready);
    await page.waitForTimeout(250);

    for (let t = 0; t < 3; t++) {
      await tabs.nth(t).click();
      const fit = await page.evaluate(() =>
        [...document.querySelectorAll(".rv__panel")].filter((c) => (c as HTMLElement).offsetParent).map((card) => {
          const table = card.querySelector("table") as HTMLElement;
          return {
            card: Math.round(card.getBoundingClientRect().width),
            table: Math.round(table.getBoundingClientRect().width),
          };
        }));
      expect(fit.length, `one panel shown at ${width}px, tab ${t}`).toBe(1);
      expect(fit[0]!.card, `panel ${t} has width at ${width}px`).toBeGreaterThan(0);
      expect(fit[0]!.table, `panel ${t} table vs card at ${width}px`).toBeLessThanOrEqual(fit[0]!.card);
    }

    // A tooltip bubble is `visibility: hidden` at rest, which still lays out and
    // still counts toward the document's scroll width — an unclamped one on the
    // rightmost column gave the whole page a horizontal scrollbar before anyone
    // hovered anything. Hence .rm-tip--end on both header tips.
    const doc = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(doc.scrollWidth, `no horizontal page overflow at ${width}px`).toBeLessThanOrEqual(doc.innerWidth);
  }
});

// Issue 1791: /regime renders the served v5 answer. Its null percentiles never
// reach the page as NaN or undefined, every one of its 30 indicators has a
// row, and the backtest panel says the figures are hypothetical (D94 as amended).
test("a stubbed v5 answer with null percentiles renders 30 indicator rows, no NaN or undefined, and a hypothetical backtest", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await stub(page);
  await page.route("**/api/dashboards/regime-snapshots*", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(v5Dto()) }));
  await page.goto("/");
  await navigate(page, "/regime");
  await expect(page.locator(".rv__spark-svg").first()).toBeVisible();
  await expect(page.locator(".rv__market")).toHaveCount(3);

  await expect(page.locator("a.rv__ind-name")).toHaveCount(30);
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(3);
  await expect(tabs.nth(2).locator(".rv__tab-n")).toHaveText("12");

  const note = page.locator('[data-testid="regime-backtest-hypothetical"]:visible');
  await expect(note).toHaveCount(1);
  await expect(note).toContainText("Hypothetical backtest");

  const text = await page.locator("#view").innerText();
  expect(text).not.toMatch(/\bNaN\b/);
  expect(text).not.toMatch(/\bundefined\b/);
  // No methodology tag without ?methodology= on the page's URL.
  await expect(page.locator('[data-testid="regime-methodology"]')).toHaveCount(0);
});

// Issue 1785 (owner, 2026-12-01): under v5 the label is cut on compositeRank, so the Market context's composite
// dot takes the band the composite's own level sits in: grey from 0.33 up to 0.67. Here the rank reads risk-on
// and the composite sits at 0.52, so the dot is neutral grey while the label stays risk-on. Panel dots keep
// their own label's colour. An answer with no compositeRank keeps the label's colour on the dot.
test("v5: the Market context's composite dot takes the band the composite sits in, not the rank's label", async ({ page }) => {
  await stub(page);
  const dto = v5Dto() as any;
  dto.latest = { ...dto.latest, composite: 0.52, compositeRank: 0.91, regime: "risk_on", macroRegime: "risk_off", bucketThresholds: null };
  await page.route("**/api/dashboards/regime-snapshots*", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(dto) }));
  await page.goto("/");
  await navigate(page, "/regime");
  const lead = page.locator("#composite .sig__row.is-lead .sig__dot");
  await expect(lead).toHaveCSS("background-color", "rgb(126, 136, 158)");
  await expect(page.locator("#index-macro .sig__dot")).toHaveCSS("background-color", "rgb(255, 122, 41)");
});

test("an answer with no compositeRank colours the Market context's composite dot by its label", async ({ page }) => {
  await stub(page);
  const dto = regimeDto() as any;
  dto.latest = { ...dto.latest, composite: 0.52, regime: "risk_off", bucketThresholds: null };
  delete dto.latest.compositeRank;
  await page.route("**/api/dashboards/regime-snapshots*", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(dto) }));
  await page.goto("/");
  await navigate(page, "/regime");
  await expect(page.locator("#composite .sig__row.is-lead .sig__dot")).toHaveCSS("background-color", "rgb(255, 122, 41)");
});
