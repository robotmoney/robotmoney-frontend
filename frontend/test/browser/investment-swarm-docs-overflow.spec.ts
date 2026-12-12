// Issue 1837: the four investment-swarm docs pages that carry the "do the
// analysis" guidance must not scroll sideways, on a desktop or a phone. Any
// /api call the page shell makes is answered empty, so the spec needs no api.
import { expect, test } from "@playwright/test";

const PAGES = ["how-it-works", "api-reference", "runbook", "participation"];
const WIDTHS = [1440, 390];

for (const width of WIDTHS) {
  for (const slug of PAGES) {
    test(`/docs/investment-swarm/${slug} has no horizontal overflow at ${width}px`, async ({ page }) => {
      await page.route("**/api/**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/docs/investment-swarm/${slug}`);
      await expect(page.locator("main h1, main h2").first()).toBeVisible();
      const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    });
  }
}
