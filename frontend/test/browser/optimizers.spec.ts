// /optimizers (issue 1738): the regime's risk-on share, six optimizers with
// today's mix, and each one's backtest.
//
// Runs against the assembled static site with every /api/** call answered 404,
// so the page reads its figures from the committed /data/optimizers.json (the
// route GET /api/dashboards/optimizers has no v5 snapshot to give). Which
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

test.describe("/optimizers on a phone", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("at 375px nothing scrolls sideways", async ({ page }) => {
    await open(page);
    const { scroll, client } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
    expect(scroll).toBeLessThanOrEqual(client);
  });
});
