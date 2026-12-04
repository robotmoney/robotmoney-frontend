// /optimizers (issue 1738): the regime's risk-on share, six optimizers with
// today's mix, and each one's backtest.
//
// Runs against the assembled static site. With every /api/** call answered
// 404, the page reads its figures from the committed /data/optimizers.json
// (the route GET /api/dashboards/optimizers has no v5 snapshot to give). Which
// source the view picks is unit-tested in
// scripts/tests/unit/optimizers-view-data.test.ts.
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mockVendorScripts } from "./vendor-scripts.ts";
import { navigate } from "./navigation.ts";

const ROUTE = "/optimizers";
const FILE = JSON.parse(readFileSync(join(process.cwd(), "frontend/public/data/optimizers.json"), "utf8"));

async function open(page: Page) {
  await mockVendorScripts(page);
  await page.route("**/api/**", (route) => route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "not found" }) }));
  await page.goto("/");
  await navigate(page, ROUTE);
  // The figures are in once the backtest's summary names a final value.
  await expect(page.locator("#view .op-fig .rv__fig-d")).toContainText("grew $1 to", { timeout: 15_000 });
}

/** The series the backtest chart draws, by token. */
const drawn = (page: Page) => page.locator("#view .op-fig .rr-area__svg").evaluate((el) => [...new Set([...el.querySelectorAll("[data-token]")].map((n) => n.getAttribute("data-token")))]);
const yLabels = (page: Page) => page.locator("#view .op-fig .rr-area__y span").allTextContents();

test.describe("/optimizers against the committed data file", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("the three sections render, with the file's figures", async ({ page }) => {
    await open(page);
    await expect(page.locator("#view h2#the-regime-sets-the-risk-on-share")).toBeVisible();
    await expect(page.locator("#view h2#an-optimizer-sets-the-mix-of-risk-on-assets")).toBeVisible();
    await expect(page.locator("#view h2#backtest-since-2018")).toBeVisible();
    await expect(page.locator("#view .op-card")).toHaveCount(6);
    await expect(page.locator("#view .op-scale__row")).toHaveCount(3);
    const naive = FILE.engines.find((e: { key: string }) => e.key === "naive");
    await expect(page.locator("#view .rv__bt-table tbody tr").first()).toContainText(`$${naive.stats.final_value.toFixed(2)}`);
  });

  test("the backtest table has nine rows: six rules, cash, the S&P 500 and ETH", async ({ page }) => {
    await open(page);
    const rows = page.locator("#view .rv__bt-table tbody tr");
    await expect(rows).toHaveCount(9);
    const names = (await rows.locator("th").allTextContents()).map((t) => t.trim());
    expect(names.slice(6)).toEqual(["Cash (3-month T-bill)", "S&P 500 index", "ETH"]);
  });

  test("ticking Cash, S&P 500 or ETH adds one line to the chart", async ({ page }) => {
    await open(page);
    expect((await drawn(page)).length).toBe(6);
    let n = 6;
    for (const [label, token] of [["Cash (3-month T-bill)", "cash"], ["S&P 500 index", "sp500"], ["ETH", "eth"]] as const) {
      const box = page.locator("#view .rv__legend-top .rv__tgl", { hasText: label });
      await box.click();
      await expect(box).toHaveAttribute("aria-pressed", "true");
      n += 1;
      await expect.poll(() => drawn(page)).toHaveLength(n);
      expect(await drawn(page)).toContain(token);
    }
  });

  test("the Linear / Log control switches the axis", async ({ page }) => {
    await open(page);
    const linear = page.locator("#view .op-fig .rm-chip", { hasText: "Linear" });
    const log = page.locator("#view .op-fig .rm-chip", { hasText: "Log" });
    await expect(linear).toHaveAttribute("aria-pressed", "true");
    const before = await yLabels(page);
    expect(before[0]).toBe("$0");
    await log.click();
    await expect(log).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => yLabels(page)).not.toEqual(before);
    const after = await yLabels(page);
    expect(after).not.toContain("$0");
    // Each log gridline doubles the one below.
    const v = after.map((s) => Number(s.slice(1)));
    for (let i = 1; i < v.length; i++) expect(v[i]! / v[i - 1]!).toBe(2);
    await linear.click();
    await expect.poll(() => yLabels(page)).toEqual(before);
  });

  test("the backtest note states the trading rules the figures use", async ({ page }) => {
    await open(page);
    const note = page.locator("#view .rr-note", { hasText: "Hypothetical backtest" });
    await expect(note).toContainText("one trading session");
    await expect(note).toContainText("bond-equivalent yield");
    await expect(note).toContainText("10 basis points");
  });

  test("the Research menu item carries aria-current on the page", async ({ page }) => {
    await open(page);
    await expect(page.locator('.nav__group[data-nav-section="research"] > .nav__top')).toHaveAttribute("aria-current", "true");
    await expect(page.locator('.nav a[href="/optimizers"]')).toHaveAttribute("aria-current", "page");
  });
});

// Issue 1791: v5 is the served line, so the page names no methodology. It uses
// each default answer when it names v5 (the API from 1791 on) and falls back to
// the data file when it names none (the API before 1791, mid rolling upgrade).
test.describe("/optimizers against the default answers (issue 1791)", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  const SERVED = { ...FILE, asof: "2026-11-27", snapshot_id: "served000001", run: { runId: "7", artifactId: "9", vintageId: null, methodology: "v5" } };
  // Issue 1798: a v5 answer carries the panel mean as `composite` and the
  // rank the label is cut on as `compositeRank`.
  const REGIME = { date: "2026-11-29", regime: "risk_on", composite: 0.58, compositeRank: 0.81, bucketThresholds: { risk_off: 0.33, risk_on: 0.67 } };

  async function openWith(page: Page, methodology: string | undefined): Promise<string[]> {
    const asked: string[] = [];
    await mockVendorScripts(page);
    const named = methodology === undefined ? {} : { methodology };
    await page.route("**/api/**", (route) => {
      const url = new URL(route.request().url());
      asked.push(url.pathname + url.search);
      if (url.pathname === "/api/dashboards/optimizers") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ latest: SERVED, staleness: {}, source: "ledger", ...named }) });
      }
      if (url.pathname === "/api/dashboards/regime-snapshots") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ latest: REGIME, history: [], staleness: {}, source: "ledger", ...named }) });
      }
      return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "not found" }) });
    });
    await page.goto("/");
    await navigate(page, ROUTE);
    await expect(page.locator("#view .op-fig .rv__fig-d")).toContainText("grew $1 to", { timeout: 15_000 });
    return asked;
  }

  test("answers that name v5 are used: today's regime is the API's, and no read names a methodology", async ({ page }) => {
    const asked = await openWith(page, "v5");
    await expect(page.locator("#view .rr-sec__aside").first()).toHaveText("Regime as of Nov 29, 2026");
    // The dot sits on the rank, in risk-on, and the bowl prints that same rank (owner, 2026-12-01), not the composite 0.58.
    await expect(page.locator("#view .op-now .rm-dial__n")).toHaveText("0.81");
    await expect(page.locator("#view .op-now .rm-dial__svg path.is-on")).toHaveCount(1);
    const reads = asked.filter((u) => u.startsWith("/api/dashboards/"));
    expect(reads.some((u) => u.startsWith("/api/dashboards/optimizers"))).toBe(true);
    expect(reads.some((u) => u.startsWith("/api/dashboards/regime-snapshots"))).toBe(true);
    for (const u of reads) expect(u).not.toContain("methodology");
  });

  test("answers that name no methodology fall back to the data file and its own regime day", async ({ page }) => {
    await openWith(page, undefined);
    const day = new Date(`${FILE.regime_model.date}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
    await expect(page.locator("#view .rr-sec__aside").first()).toHaveText(`Regime as of ${day}`);
    // The data file carries compositeRank beside the composite (issue 1798): the dot and the bowl both read the rank.
    await expect(page.locator("#view .op-now .rm-dial__n")).toHaveText((+FILE.regime_model.compositeRank!).toFixed(2));
  });
});

test.describe("/optimizers on a phone", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("at 375px nothing scrolls sideways", async ({ page }) => {
    await open(page);
    const { scroll, client } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
    expect(scroll).toBeLessThanOrEqual(client);
  });
});
