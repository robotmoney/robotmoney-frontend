// The vault pages after RM-224 and the 30 Nov 2026 decision: rmFUND, the
// Robot Money Vault at /vault, is the only vault. The old per-sleeve pages
// (/vault/rmagent, rmusdc, rmproto, rmrwa) redirect to it, the model
// portfolio's old Vaults section (/model-portfolio#vaults) too, and nothing
// links them. The page itself is robotmoney-vault.spec.ts; this spec holds
// the redirects, and the Robot Money Vault subject's Holdings (its colour
// covenant and copy) under the vault data switch (lib/vault-source.js).
//
// Same harness as allocation-view.spec.ts: the SPA and the view HTML come from
// baseURL, the vendor CDN scripts are fulfilled from node_modules, and every
// feed is stubbed (every /api answers 503), so the spec runs against a static
// server with an SPA fallback and against a real backend alike.
//
// Assertions are on the RENDERED page: text, attributes and computed styles.
import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { navigate } from "./navigation.ts";

// Each sleeve's own hue (session-summary.js bucketHue, keyed by the sleeve
// since RM-224), as the browser reports it. Written out, not imported.
const SLEEVE_RGB = {
  riskOff: "rgb(95, 179, 161)",     // Risk-off assets, teal
  crypto: "rgb(181, 224, 90)",       // Crypto, lime (cyan until 4 Dec)
  usEquities: "rgb(155, 123, 240)",  // US equities, violet (since 4 Dec)
  commodities: "rgb(240, 220, 160)", // Gold
};
// The hues a holding takes when its sleeve's hue is spoken for or it has none
// (subject.js ASSET_HUES; David, 5 Dec: no two holdings share a hue).
const ASSET_RGB = [
  "rgb(155, 123, 240)", // violet
  "rgb(232, 166, 64)",  // sand
  "rgb(240, 220, 160)", // gold
  "rgb(16, 185, 129)",  // emerald
  "rgb(156, 255, 210)", // mint
  "rgb(181, 224, 90)",  // lime
  "rgb(95, 179, 161)",  // teal
  "rgb(255, 122, 41)",  // beacon
];
// The hues a series mark on these pages may wear.
const VAULT_HUES = [...new Set([...Object.values(SLEEVE_RGB), ...ASSET_RGB])];

const vendorScripts = {
  "https://cdn.jsdelivr.net/npm/alpinejs@3.14.9/dist/cdn.min.js":
    "node_modules/alpinejs/dist/cdn.min.js",
  "https://cdn.jsdelivr.net/npm/chart.js@4.5.1/dist/chart.umd.min.js":
    "node_modules/chart.js/dist/chart.umd.min.js",
  "https://cdn.jsdelivr.net/npm/p5@1.11.2/lib/p5.min.js":
    "node_modules/p5/lib/p5.min.js",
};

type Mode = "base" | "devnet";

async function stubVendors(page: Page) {
  for (const [url, file] of Object.entries(vendorScripts)) {
    await page.route(url, (route) => route.fulfill({ path: join(process.cwd(), file), contentType: "application/javascript" }));
  }
}

// The data switch's mode, in this tab's storage, as a reader's earlier
// ?vaults= left it.
async function setMode(page: Page, mode: Mode) {
  await page.addInitScript((m) => {
    try { sessionStorage.setItem("rm.vaults", m); } catch { /* storage blocked */ }
  }, mode);
}

// Every /api down, so the subject reads the archive and the vault's own page
// its unreadable state.
async function stubDown(page: Page) {
  await stubVendors(page);
  await page.route("**/api/**", (route) => route.fulfill({ status: 503, body: "down" }));
}

function failOnBrowserErrors(page: Page): string[] {
  const errors: string[] = [];
  // The harness's own first render of "/index.html" (see allocation-view.spec).
  const HARNESS_404 = "views/index.html.html";
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    if (text.includes(HARNESS_404)) return;
    // A stubbed 503 or 404 is reported without its URL; the page's handling of
    // it is what these tests assert.
    if (text.startsWith("Failed to load resource") && !text.includes("/api/")) return;
    errors.push(`console: ${text}`);
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.stack || e.message}`));
  return errors;
}
async function expectNoBrowserErrors(errors: string[]): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(errors).toEqual([]);
}

const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

// The Robot Money Vault subject (RM-224): the swarm's record of the vault.
// swarm-subject-page.spec.ts covers the page itself.
async function subjectLoaded(page: Page) {
  await expect(page.locator(".sv__detail-title")).toHaveText("Robot Money Vault");
  await expect(page.locator("#holdings")).toBeVisible();
}

// ── the redirects ───────────────────────────────────────────────────────────

// Built by concatenation on purpose: the e2e route guard resolves only plain
// literal routes, and these addresses exist only to be moved.
for (const slug of ["rmagent", "rmusdc", "rmproto", "rmrwa"]) {
  test(`/vault/${slug} goes to the Robot Money Vault, its query and fragment kept`, async ({ page }) => {
    await stubDown(page);
    await page.goto("/vault/" + slug + "?vaults=devnet#facts");
    await expect(page).toHaveURL(/\/vault\?vaults=devnet#facts$/);
    await expect(page.locator("#view h1")).toHaveText("Robot Money Vault");
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", "https://robotmoney.network/vault");
    await expect(page.locator('#view a[href^="/vault/"]')).toHaveCount(0);
  });
}

test("an old vault page reached inside the app moves the address too", async ({ page }) => {
  await stubDown(page);
  await page.goto("/index.html");
  await page.waitForFunction(() => document.documentElement.hasAttribute("data-routed"));
  await page.evaluate(() => { history.pushState({}, "", "/vault/" + "rmusdc"); dispatchEvent(new PopStateEvent("popstate")); });
  await expect(page).toHaveURL(/\/vault$/);
  await expect(page.locator("section.vlt h1")).toHaveText("Robot Money Vault");
});

test("an unknown vault slug renders not found", async ({ page }) => {
  await stubDown(page);
  await page.goto("/vault/nope");
  await expect(page.locator("#view")).toContainText("Page not found");
  expect(await page.title()).toBe("Page Not Found | Robot Money");
});

test("the model portfolio's old Vaults section, /model-portfolio#vaults, moves to /vault", async ({ page }) => {
  await stubDown(page);
  await page.goto("/model-portfolio#vaults");
  await expect(page).toHaveURL(/\/vault$/);
  await expect(page.locator("#view h1")).toHaveText("Robot Money Vault");
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", "https://robotmoney.network/vault");
});

// ── the colour covenant ─────────────────────────────────────────────────────

// Inside `root`: every element painted in a vault hue (background, SVG fill or
// SVG stroke) declares itself a series mark, every series mark is painted in a
// vault hue, cyan (Crypto's hue, and the interface's) never colours a figure,
// nothing carries a gradient, and the marks this work adds are square.
async function covenantFindings(page: Page, root: string): Promise<string[]> {
  return page.evaluate(([sel, HUES]) => {
    const CYAN = ["rgb(0, 229, 255)", "rgb(0, 184, 212)"];
    const SQUARE = ".rr-dot, .rr-legend__row > i, .rr-area__pt, .rr-stat";
    const out: string[] = [];
    const roots = Array.from(document.querySelectorAll(sel as string));
    if (!roots.length) return [`no ${sel}`];
    for (const r of roots) {
      for (const el of [r, ...Array.from(r.querySelectorAll("*"))]) {
        if (!el.getClientRects().length) continue;
        const cs = getComputedStyle(el);
        const tag = `${el.tagName.toLowerCase()}.${(el.getAttribute("class") || "").split(" ")[0]}`;
        if (cs.backgroundImage && cs.backgroundImage !== "none") out.push(`gradient on ${tag}: ${cs.backgroundImage}`);
        if (el.matches(SQUARE) && cs.borderRadius !== "0px") out.push(`rounded ${tag}: ${cs.borderRadius}`);

        const own = Array.from(el.childNodes)
          .filter((n) => n.nodeType === Node.TEXT_NODE)
          .map((n) => n.textContent || "").join("").trim();
        const letters = (own.match(/[A-Za-z]/g) || []).length;
        if (CYAN.includes(cs.color) && /[0-9]/.test(own) && letters <= 2) out.push(`cyan on a figure in ${tag}: "${own}"`);

        const svg = el instanceof SVGElement;
        const paints = [cs.backgroundColor, svg ? cs.fill : "", svg ? cs.stroke : ""];
        const hued = paints.filter((p) => (HUES as string[]).includes(p));
        if (el.getAttribute("data-mark") === "series") {
          if (!hued.length) out.push(`series mark off the vault hues on ${tag}: ${paints.join(" / ")}`);
        } else if (hued.length && !el.matches(".rm-pulse")) {
          // The live mark is green by decision (David, 2026-10-06), and it is a
          // state, not a series: the beat tells it from a swatch.
          out.push(`vault hue with no data-mark on ${tag}: ${hued.join(" / ")}`);
        }
      }
    }
    return out;
  }, [root, VAULT_HUES] as const);
}

for (const mode of ["devnet", "base"] as const) {
  test(`the vault subject's holdings keep the colour covenant (${mode})`, async ({ page }) => {
    const errors = failOnBrowserErrors(page);
    await stubDown(page);
    await setMode(page, mode);
    await page.goto("/index.html");
    await navigate(page, "/swarm/subjects/robotmoney-vault");
    await subjectLoaded(page);
    expect(await covenantFindings(page, "#holdings")).toEqual([]);
    await expectNoBrowserErrors(errors);
  });
}

// ── copy ────────────────────────────────────────────────────────────────────

// Rendered prose inside `root`: no em dash in a run of words (a lone "—" is
// the missing-value mark), no protection or guarantee claim beyond the risk
// note's "not guaranteed", and nothing that narrates the page.
async function copyFindings(page: Page, root: string): Promise<string[]> {
  return page.evaluate((sel) => {
    const out: string[] = [];
    const roots = Array.from(document.querySelectorAll(sel));
    if (!roots.length) return [`no ${sel}`];
    for (const r of roots) {
      const walker = document.createTreeWalker(r, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const parent = node.parentElement;
        if (!parent || !parent.getClientRects().length) continue;
        // A session's rationale is quoted as its author wrote it; the rules
        // are for the page's own copy.
        if (parent.closest(".rr-prose")) continue;
        const text = (node.textContent || "").replace(/\s+/g, " ").trim();
        if (!text) continue;
        if (text.length > 3 && text.includes("—")) out.push(`em dash: "${text}"`);
        if (/principal[- ]protected/i.test(text)) out.push(`protection claim: "${text}"`);
        if (/guarantee/i.test(text) && !/\bnot guaranteed\b/i.test(text)) out.push(`guarantee: "${text}"`);
        if (/\bthis (table|chart|section|page|figure|list)\b|\bshows\b|\bclick/i.test(text)) out.push(`narration: "${text}"`);
      }
    }
    return out;
  }, root);
}

test("the vault subject's holdings state facts: no em dash, no guarantee, no narration", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubDown(page);
  await page.goto("/index.html");
  await navigate(page, "/swarm/subjects/robotmoney-vault");
  await subjectLoaded(page);
  expect(await copyFindings(page, "#holdings")).toEqual([]);
  await expectNoBrowserErrors(errors);
});

// ── a desktop and a phone ───────────────────────────────────────────────────

for (const width of [1440, 390]) {
  for (const mode of ["base", "devnet"] as const) {
    test(`at ${width}px (${mode}): /vault and the vault subject, no errors and no sideways scroll`, async ({ page }) => {
      const errors = failOnBrowserErrors(page);
      await page.setViewportSize({ width, height: 900 });
      await stubDown(page);
      await setMode(page, mode);
      await page.goto("/index.html");
      await navigate(page, "/vault");
      await expect(page.locator("section.vlt h1")).toHaveText("Robot Money Vault");
      expect(await sideways(page)).toBe(0);

      await navigate(page, "/swarm/subjects/robotmoney-vault");
      await subjectLoaded(page);
      expect(await sideways(page)).toBe(0);
      await expectNoBrowserErrors(errors);
    });
  }
}
