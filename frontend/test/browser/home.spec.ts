// Render spec for the Monument home page (RM-175). The page is the model
// portfolio, the agents who make it, and how to hold it; the ring, legend and
// roster read the same sources as /allocation and /swarm.
//
// Drive the live SPA at baseURL, stub the three feeds the factory reads, and
// assert on the RENDERED page (text and computed styles), never the source.
import { expect, test, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { mockVendorScripts } from "./vendor-scripts.ts";

const repoRoot = process.cwd();
const siteRoot = join(repoRoot, "frontend/public");
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".jpg": "image/jpeg",
  ".xml": "application/xml", ".txt": "text/plain", ".woff2": "font/woff2",
};

let server: Server;
let origin: string;

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    let file = join(siteRoot, normalize(decodeURIComponent(url.pathname)));
    if (!file.startsWith(siteRoot)) { res.writeHead(403).end(); return; }
    if (!existsSync(file) || statSync(file).isDirectory()) {
      if (url.pathname.startsWith("/api/") || extname(url.pathname) !== "") {
        res.writeHead(404).end("not found");
        return;
      }
      file = join(siteRoot, "index.html");
    }
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const CATEGORICAL_RGB = [
  "rgb(16, 185, 129)",
  "rgb(181, 224, 90)",
  "rgb(232, 166, 64)",
  "rgb(155, 123, 240)",
  "rgb(255, 122, 41)",
  "rgb(95, 179, 161)",
  "rgb(156, 255, 210)",
  "rgb(240, 220, 160)",
];

const SESSION_ID = "8f0d6c21-4a5e-4a1c-9f2b-7c1de2a44b10";

// A year and a bit of the regime, on a slow wave that stays between the cuts,
// ending ten days below 0.33 with the composite at 0.31. The label is cut on
// the composite, as the API cuts it since methodology v4; the percentile rides
// along as information only, and here would call the wave risk-on and risk-off.
function regimeSnapshots(days = 400) {
  const end = Date.parse("2026-11-09T00:00:00Z");
  const history = Array.from({ length: days }, (_, i) => {
    const compositePercentile = i >= days - 10 ? 0.03 : 0.5 + 0.35 * Math.sin(i / 30);
    const composite = 0.3 + compositePercentile * 0.4;
    return {
      date: new Date(end - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10),
      composite,
      compositePercentile,
      regime: composite < 0.33 ? "risk_off" : composite > 0.67 ? "risk_on" : "neutral",
    };
  });
  return { latest: { ...history[days - 1], bucketThresholds: { risk_off: 0.33, risk_on: 0.67 } }, history };
}

// The same days as a v5 API serves them since issue 1798: `composite` is the
// 1/n panel mean (here a flat 0.32, the 2026-11-30 stage level) and the label
// is cut on `compositeRank`, the rank since inception (the wave above, ending
// at 0.31).
function regimeSnapshotsV5(days = 400) {
  const old = regimeSnapshots(days);
  const v5 = (r: { composite: number }) => ({ ...r, composite: 0.32029618941024945, compositeRank: r.composite, compositePercentile: null });
  return { latest: v5(old.latest), history: old.history.map(v5) };
}

interface AllocationFramework {
  strategy: { label: string; targetPct: number }[];
  buckets: { key: string; label: string; items: { label: string; targetPct: number }[] }[];
  asOf: string; source: string; managed: boolean;
  provenance?: { sessionId: string } | null;
}

// The targets in force as production serves them since RM-190: four sleeves
// in the published order, seeded (no session wrote them), the Real World
// Assets holding by its ticker.
const TARGETS: AllocationFramework = {
  strategy: [
    { label: "Conservative DeFi Yield", targetPct: 50 },
    { label: "Protocol Tokens", targetPct: 7 },
    { label: "Real World Assets", targetPct: 29 },
    { label: "Hard Assets", targetPct: 14 },
  ],
  buckets: [
    { key: "defi-yield", label: "Conservative DeFi Yield", items: [{ label: "Aave", targetPct: 50 }, { label: "Morpho", targetPct: 50 }] },
    { key: "protocol-tokens", label: "Protocol Tokens", items: [{ label: "BTC", targetPct: 50 }, { label: "ETH", targetPct: 50 }] },
    { key: "rwa", label: "Real World Assets", items: [{ label: "SPY", targetPct: 100 }] },
    { key: "hard-assets", label: "Hard Assets", items: [{ label: "Gold", targetPct: 100 }] },
  ],
  asOf: "2026-11-04", source: "seed", managed: true, provenance: null,
};
// A sleeve's hue is keyed by the sleeve (bucketHue, RM-224): Risk-off assets
// teal, Crypto cyan, US equities emerald, Gold pale gold.
const TARGET_RGB = ["rgb(95, 179, 161)", "rgb(181, 224, 90)", "rgb(155, 123, 240)", "rgb(240, 220, 160)"];

function loadGolden<T>(route: string): T {
  const goldens = JSON.parse(readFileSync(join(repoRoot, "goldens/api-goldens.json"), "utf8")) as {
    routes: Record<string, unknown>;
  };
  const payload = goldens.routes[route];
  if (!payload) throw new Error(`no ${route} golden — run \`bun run goldens:update\``);
  return payload as T;
}

function weightsSession() {
  return {
    id: SESSION_ID,
    date: "2026-09-01",
    subjectId: "robotmoney-allocation",
    subjectName: "Robot Money Allocation",
    state: "published",
    publishedAt: "2026-09-01T23:20:00.000Z",
    swarmRecommendation: {
      type: "bucket_weights",
      weights: { conservative_defi_yield: 0.9, agent_tokens: 0.05, protocol_tokens: 0.03, real_world_assets: 0.02 },
    },
  };
}

const ANALYSTS = [
  { id: "athena", handle: "athena", name: "Athena", status: "active", lens: "macro regime" },
  { id: "hermes", handle: "hermes", name: "Hermes", status: "active", lens: "on-chain flows" },
];
const JUDGE = { id: "themis", handle: "themis", name: "Themis", status: "active", role: "judge" };
const INACTIVE = { id: "retired", handle: "retired", name: "Retired", status: "inactive", lens: "gone" };

function roster(seatsAvailable = 3) {
  return { members: [...ANALYSTS, JUDGE, INACTIVE], rosterCap: 20, seatsFilled: 3, seatsAvailable };
}

// The optimizers API as production served it on 4 Dec 2026, less the curves:
// the six methods' splits of the risk-on share by money and by risk.
function optimizersPayload() {
  const e = (key: string, money: number[], risk: number[], cagr: number) => ({
    key,
    money: { crypto: money[0], us_equities: money[1], gold: money[2] },
    risk: { crypto: risk[0], us_equities: risk[1], gold: risk[2] },
    stats: { cagr, start_date: "2018-06-01", end_date: "2026-12-04" },
    curve: [],
  });
  return {
    latest: {
      asof: "2026-12-04", rebalance_date: "2026-12-01", cost_bps: 10,
      label_share: { risk_off: 0.05, neutral: 0.5, risk_on: 0.95 },
      assets: ["crypto", "us_equities", "gold"],
      regime_model: { name: "v5", state: "risk_off", date: "2026-12-04" },
      engines: [
        e("naive", [1 / 3, 1 / 3, 1 / 3], [0.611, 0.123, 0.266], 0.2166),
        e("inverse_vol", [0.164, 0.555, 0.281], [0.332, 0.345, 0.323], 0.1329),
        e("equal_risk", [0.165, 0.544, 0.29], [0.333, 0.333, 0.334], 0.1302),
        e("risk_budget", [0.62, 0.235, 0.145], [0.9, 0.05, 0.05], 0.2558),
        e("min_variance", [0, 0.902, 0.098], [0, 0.9, 0.1], 0.0841),
        e("markowitz", [0.326, 0.503, 0.171], [0.78, 0.2, 0.02], 0.1262),
      ],
      benchmarks: [],
    },
    methodology: "v5",
  };
}

async function stubHome(
  page: Page,
  {
    sessions,
    members,
    framework,
    regime,
    optimizers,
  }: {
    sessions?: unknown[] | null;
    members?: unknown | null;
    framework?: AllocationFramework | null;
    regime?: unknown | null;
    optimizers?: unknown | null;
  } = {},
) {
  await mockVendorScripts(page);
  const json = (payload: unknown) => ({
    status: 200, contentType: "application/json", body: JSON.stringify(payload),
  });
  // Catch-all first: later, more specific routes win (Playwright matches LIFO).
  await page.route("**/api/**", (route) => route.fulfill(json({})));
  await page.route("**/version.json", (route) => {
    if (new URL(route.request().url()).pathname !== "/version.json") return route.continue();
    return route.fulfill(json({ apiRange: "^0.5.0" }));
  });
  await page.route("**/api/version", (route) => route.fulfill(json({ api: "0.5.0", commit: null })));
  await page.route("**/api/status/maintenance", (route) =>
    route.fulfill(json({ state: "none", startsAt: null, expectedEnd: null, message: null })));
  await page.route("**/api/dashboards/allocation", (route) =>
    (framework === null
      ? route.fulfill({ status: 503, body: "down" })
      : route.fulfill(json(framework ?? loadGolden<AllocationFramework>("/api/dashboards/allocation")))));
  await page.route("**/api/dashboards/regime-snapshots*", (route) =>
    (regime === null
      ? route.fulfill({ status: 503, body: "down" })
      : route.fulfill(json(regime ?? regimeSnapshots()))));
  await page.route("**/api/dashboards/optimizers*", (route) =>
    (optimizers === null
      ? route.fulfill({ status: 503, body: "down" })
      : route.fulfill(json(optimizers ?? optimizersPayload()))));
  await page.route("**/api/swarm/sessions**", (route) => {
    if (sessions === null) return route.fulfill({ status: 503, body: "down" });
    const rows = sessions ?? [weightsSession()];
    const url = route.request().url();
    if (/\/api\/swarm\/sessions\/[^/?]+/.test(url) && !url.includes("?")) {
      return route.fulfill(json({ session: rows[0] ?? weightsSession(), takes: [] }));
    }
    return route.fulfill(json({ sessions: rows, nextCursor: null }));
  });
  await page.route("**/api/swarm/members**", (route) =>
    (members === null
      ? route.fulfill({ status: 503, body: "down" })
      : route.fulfill(json(members ?? roster()))));
}

const NETWORK_NOISE =
  /^console: Failed to load resource: (the server responded with a status of \d+|net::ERR_[A-Z_]+)/;

function failOnBrowserErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    errors.push(`console: ${m.text()}`);
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.stack || e.message}`));
  return errors;
}
async function expectNoBrowserErrors(errors: string[], { allowNetworkNoise = false } = {}) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  const seen = allowNetworkNoise ? errors.filter((e) => !NETWORK_NOISE.test(e)) : errors;
  expect(seen).toEqual([]);
}

async function openHome(page: Page) {
  await page.goto(`${origin}/`);
  await expect(page.locator(".hm-hero__h")).toBeVisible({ timeout: 15_000 });
}

test("copy, CTAs and routes: the approved page, no em dash, coming soon only on the ways not yet live", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHome(page);
  await openHome(page);

  const hero = page.locator(".hm-hero");
  await expect(hero.locator("h1")).toContainText("The model portfolio for AI-native firms, DAOs, wealth managers, robots and crypto funds.");
  await expect(hero.locator("h1")).toContainText("Made by a swarm of AI agents.");
  // The audience word turns in an aria-hidden copy drawn from data-ch, so the
  // sentence above stays whole while it moves.
  await expect(hero.locator(".hm-rot.is-live .hm-rot__vis")).toHaveAttribute("aria-hidden", "true");
  await expect.poll(() => hero.locator(".hm-rot__w:last-child .hm-rot__l").evaluateAll((ls) => ls.map((l) => (l as HTMLElement).dataset.ch).join("")), { timeout: 8_000 })
    .toBe("DAOs");
  await expect(hero.locator(".hm-hero__cta .btn-primary")).toHaveAttribute("href", "/deposit");
  await expect(hero.locator(".hm-hero__cta .btn-primary")).toContainText("Deposit");
  await expect(hero.locator(".hm-hero__cta .rr-btn")).toHaveAttribute("href", "/model-portfolio");

  // Fixed and clear over the monument: a WebGL canvas is not sampled by
  // backdrop-filter, so a frosted fill would read as a lid.
  const bar = page.locator("nav.nav");
  await expect(bar).toHaveCSS("position", "fixed");
  await expect(bar).toHaveClass(/nav--over-hero/);
  const atRest = await bar.evaluate((el) => {
    const cs = getComputedStyle(el);
    const m = cs.backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
    return {
      a: m ? (m[4] === undefined ? 1 : Number(m[4])) : 1,
      blur: cs.backdropFilter || cs.getPropertyValue("-webkit-backdrop-filter"),
    };
  });
  expect(atRest.a).toBeLessThan(0.1);
  expect(/^(none|blur\(0px\))?$/.test(atRest.blur)).toBe(true);

  // The veil follows the scroll (2026-10-16): partial on the way down, full by
  // the time the headline meets the bar, so the logo never sits over it.
  const veilAlpha = () => bar.evaluate((el) => {
    const m = getComputedStyle(el).backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
    return m ? (m[4] === undefined ? 1 : Number(m[4])) : 1;
  });
  await page.evaluate(() => window.scrollTo({ top: 40, behavior: "instant" }));
  await expect.poll(veilAlpha).toBeGreaterThan(0.01);
  expect(await veilAlpha()).toBeLessThan(0.8);
  await page.evaluate(() => {
    const h = document.querySelector(".hm-hero__h");
    if (h) window.scrollTo({ top: h.getBoundingClientRect().top + window.scrollY, behavior: "instant" });
  });
  await expect.poll(veilAlpha).toBeGreaterThanOrEqual(0.8);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await expect.poll(veilAlpha).toBeLessThan(0.1);

  await expect(page.locator("#model a").filter({ hasText: "See recommendation history" }))
    .toHaveAttribute("href", "/swarm/subjects/robotmoney-allocation");
  await expect(page.locator("#made a").filter({ hasText: "Check the math" }))
    .toHaveAttribute("href", `/swarm/sessions/${SESSION_ID}`);
  // The swarm's words (David, 8 Dec): signed views, never takes; their mean
  // is the swarm recommendation, never consensus.
  await expect(page.locator("#made .hm-strip dt")).toHaveText(["Signed views", "Swarm recommendation", "Judges", "Receipt"]);
  await expect(page.locator("#made .hm-strip dd")).toHaveText(["One per analyst, each session", "Counts each view by the judges' honesty scores", "Review every session and advise Update or Hold", "Published with every signed view"]);
  await expect(page.locator("main")).not.toContainText(/\btakes?\b|consensus/i);
  await expect(page.locator("#members a").filter({ hasText: "Meet the swarm" })).toHaveAttribute("href", "/swarm");
  await expect(page.locator("#members a").filter({ hasText: "Apply for a seat" })).toHaveAttribute("href", "/swarm/apply");
  await expect(page.locator("#members a").filter({ hasText: "regime" })).toHaveAttribute("href", "/regime");
  await expect(page.locator("#members a").filter({ hasText: "Read our research" })).toHaveAttribute("href", "/blog");
  await expect(page.locator("#hold .btn-primary")).toHaveAttribute("href", "/deposit");
  // Deposits wait for the vaults: no prompt sends an agent to the deposit skill.
  await expect(page.locator("#hold")).not.toContainText("skill.md");

  // The problem comes first, then the answer: the section sits between the
  // hero and the model portfolio, and hands over to it.
  const order = await page.evaluate(() => [...document.querySelectorAll(".hm > header, .hm > section")].map((el) => el.id || el.tagName.toLowerCase()));
  expect(order.slice(0, 3)).toEqual(["header", "problem", "model"]);
  const problem = page.locator("#problem");
  await expect(problem.locator("h2")).toHaveText(/Treasuries don't\s*manage themselves\./);
  await expect(problem.locator(".hm-figs dt")).toHaveText(["$304B", "3\u00d7", "3.6%"]);
  // Every figure is sourced to a page that shows it.
  const sources = problem.locator(".hm-sources a");
  await expect(sources).toHaveCount(5);
  for (const host of ["defillama.com/treasuries", "defillama.com/stablecoins", "rwa.xyz", "circle.com", "morningstar.com"]) {
    await expect(problem.locator(`.hm-sources a[href*="${host}"]`)).toHaveAttribute("target", "_blank");
  }
  await expect(problem.locator(".hm-answer__h")).toHaveText(/\$934B in the US follows a model portfolio\.\s*Crypto didn't have one\./);
  await expect(problem.locator(".hm-answer__p")).toContainText("The track record builds in public.");

  // "Coming soon" marks only the two ways to hold the model portfolio that are
  // not live yet (David, 2026-10-16), as the house's one chip, never in prose.
  const soon = page.locator("#hold .rm-soon");
  await expect(soon).toHaveCount(2);
  await expect(page.locator("#hold li").filter({ hasText: "Your own account" }).locator(".rm-soon")).toHaveText("Coming soon");
  await expect(page.locator("#hold li").filter({ hasText: "Partner platforms" }).locator(".rm-soon")).toHaveText("Coming soon");
  await expect(page.locator("#hold li").filter({ hasText: "Robot Money Vault" }).locator(".rm-soon")).toHaveCount(0);
  const prose = await page.locator(".hm").evaluate((el) => {
    const c = el.cloneNode(true) as HTMLElement;
    c.querySelectorAll(".rm-soon").forEach((n: Element) => n.remove());
    return c.innerText;
  });
  expect(prose).not.toMatch(/coming soon/i);
  const body = await page.locator(".hm").innerText();
  expect(body).not.toContain("\u2014");

  await expectNoBrowserErrors(errors);
});

test("the ring is the targets in force: four arcs in each sleeve's own hue, and the session that set them", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHome(page, { framework: { ...TARGETS, provenance: { sessionId: SESSION_ID } } });
  await openHome(page);

  await expect(page.locator(".hm-aside")).toContainText("In force since Nov 4, 2026");
  await expect(page.locator(".hm-aside a").first()).toHaveAttribute("href", `/swarm/sessions/${SESSION_ID}`);

  const arcs = page.locator('.hm-ring circle[data-mark="series"]');
  await expect(arcs).toHaveCount(4);
  const strokes = await arcs.evaluateAll((els) => els.map((el) => getComputedStyle(el).stroke));
  expect(strokes).toEqual(TARGET_RGB);

  await page.locator(".hm-model").scrollIntoViewIfNeeded();
  const keys = page.locator(".hm-keys li");
  await expect(keys).toHaveCount(4);
  await expect(keys.nth(0)).toContainText("Risk-off assets");
  await expect(keys.nth(0).locator(".hm-keys__pct")).toHaveText("50%", { timeout: 3_000 });
  await expect(keys.nth(1)).toContainText("Crypto");
  await expect(keys.nth(1)).toContainText("BTC, ETH");
  await expect(keys.nth(1).locator(".hm-keys__pct")).toHaveText("7%");
  await expect(keys.nth(2)).toContainText("US equities");
  // The holding as the allocation serves it (David, 11 Dec).
  await expect(keys.nth(2)).toContainText("SPY");
  await expect(keys.nth(2).locator(".hm-keys__pct")).toHaveText("29%");
  await expect(keys.nth(3)).toContainText("Gold");
  await expect(keys.nth(3)).toContainText("Gold");
  await expect(keys.nth(3).locator(".hm-keys__pct")).toHaveText("14%");

  const swatches = await keys.locator("i[data-mark=series]").evaluateAll((els) =>
    els.map((el) => getComputedStyle(el).backgroundColor));
  expect(swatches).toEqual(TARGET_RGB);

  await keys.locator(".hm-keys__row").first().hover();
  const tok = page.locator(".hm-ring__tok");
  await expect(tok).toHaveText("rmFUND");
  await expect(tok).toHaveAttribute("href", "/vault");
  await expect(page.locator(".hm-ring circle[data-sleeve].is-muted")).toHaveCount(3);

  // Once scrolled, the bar is a dark veil over a blur, dark enough that the
  // headline sliding under it never reads through the logo (2026-10-16).
  const bar = page.locator("nav.nav");
  await expect(bar).not.toHaveClass(/nav--over-hero/);
  const glass = await bar.evaluate((el) => {
    const cs = getComputedStyle(el);
    const m = cs.backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
    return {
      a: m ? (m[4] === undefined ? 1 : Number(m[4])) : 1,
      blur: cs.backdropFilter || cs.getPropertyValue("-webkit-backdrop-filter"),
    };
  });
  expect(glass.a).toBeGreaterThanOrEqual(0.8);
  expect(glass.a).toBeLessThan(1);
  expect(glass.blur).toMatch(/blur\(/);

  await expectNoBrowserErrors(errors);
});

test("seeded targets, as production has them: no receipt beside the date, the latest session linked, and Check the math opens it", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHome(page, { framework: TARGETS });
  await openHome(page);

  await expect(page.locator(".hm-aside")).toContainText("In force since Nov 4, 2026");
  await expect(page.locator(".hm-aside")).toContainText("Latest session");
  await expect(page.locator(".hm-aside a")).toHaveCount(1);
  await expect(page.locator(".hm-aside a")).toHaveAttribute("href", "/swarm/subjects/robotmoney-allocation");
  await expect(page.locator('.hm-ring circle[data-mark="series"]')).toHaveCount(4);
  await expect(page.locator("#made a").filter({ hasText: "Check the math" }))
    .toHaveAttribute("href", `/swarm/sessions/${SESSION_ID}`);

  await expectNoBrowserErrors(errors);
});

test("targets unreadable: a session's advice never stands in for the portfolio, so the ring stays empty", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHome(page, { framework: null });
  await openHome(page);

  await expect(page.locator(".hm-ring__empty")).toHaveText("No data yet");
  await expect(page.locator('.hm-ring circle[data-mark="series"]')).toHaveCount(0);
  await expect(page.locator(".hm-keys")).toBeHidden();

  await expectNoBrowserErrors(errors, { allowNetworkNoise: true });
});

test("neither targets nor a published recommendation: a bare ring and No data yet", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHome(page, { sessions: [], framework: null });
  await openHome(page);

  await expect(page.locator(".hm-ring__empty")).toHaveText("No data yet");
  await expect(page.locator('.hm-ring circle[data-mark="series"]')).toHaveCount(0);
  await expect(page.locator(".hm-keys")).toBeHidden();
  await expect(page.locator(".hm-ring .sv__wdonut circle")).toHaveCount(1);
  await expect(page.locator("#made a").filter({ hasText: "Check the math" }))
    .toHaveAttribute("href", "/swarm/subjects/robotmoney-allocation");

  await expectNoBrowserErrors(errors, { allowNetworkNoise: true });
});

test("members API down: Roster unavailable, and the copy still reads", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHome(page, { members: null });
  await openHome(page);

  await expect(page.locator(".hm-crew__empty")).toContainText("Roster unavailable");
  await expect(page.locator(".hm-crew li")).toHaveCount(0);
  await expect(page.locator(".hm-hero__h")).toContainText("The model portfolio for AI-native firms, DAOs, wealth managers, robots and crypto funds.");

  await expectNoBrowserErrors(errors, { allowNetworkNoise: true });
});

test("no free seats: All seats filled · Judges by invitation", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHome(page, { members: roster(0) });
  await openHome(page);

  await expect(page.locator(".hm-crew__act .hm-k")).toHaveText("All seats filled · Judges by invitation");
  await expectNoBrowserErrors(errors);
});

test("the roster lists the analysts, then the judges under their own label", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHome(page);
  await openHome(page);

  const analysts = page.locator(".hm-crew:not(.hm-crew--judges) li");
  await expect(analysts).toHaveCount(2);
  await expect(analysts.nth(0).locator(".hm-crew__name")).toHaveText("Athena");
  await expect(analysts.nth(0).locator("a")).toHaveAttribute("href", "/swarm/members/athena");
  await expect(analysts.nth(0).locator(".hm-crew__mark")).toBeVisible();
  await expect(analysts.nth(0).locator("small")).toHaveText("macro regime");
  await expect(analysts.nth(1).locator(".hm-crew__name")).toHaveText("Hermes");
  const judges = page.locator(".hm-judges");
  await expect(judges.locator(".hm-k")).toHaveText("Judges");
  await expect(judges.locator("li")).toHaveCount(1);
  await expect(judges.locator(".hm-crew__name")).toHaveText("Themis");
  await expect(page.locator(".hm-crew__mark")).toHaveCount(3);
  await expect(page.locator(".hm")).not.toContainText("Retired");
  await expect(page.locator(".hm-crew__act .hm-k")).toHaveText("3 seats open · Judges by invitation");

  await expectNoBrowserErrors(errors);
});

// The market regime under the portfolio: the dial with the regime beside it,
// and the last year on a chart with both axes labelled, on the composite's own
test("the optimizer reads under the regime: six splits of its share, by money or by risk", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHome(page);
  let reads = 0;
  page.on("request", (r) => { if (r.url().includes("/api/dashboards/optimizers")) reads += 1; });
  await openHome(page);
  // Read only as the section nears, as the regime is.
  expect(reads).toBe(0);
  const block = page.locator(".hm-opt");
  await block.scrollIntoViewIfNeeded();
  await expect(block.locator(".hm-opt__row:not(.is-skel)")).toHaveCount(6);
  expect(reads).toBe(1);
  await expect(block.locator(".hm-reg__now")).toHaveText("Six splits");
  await expect(block.locator(".hm-reg__since")).toHaveText(
    "The regime puts 5% in risk-on assets today. Each optimizer splits it across crypto, US equities and gold, reset on the first trading day of each month.");
  await expect(block.getByRole("link", { name: "See the optimizers" })).toHaveAttribute("href", "/optimizers");
  // /optimizers' own names, in its order, with each method's backtest return.
  await expect(block.locator(".hm-opt__name")).toHaveText([
    "Equal weight", "Inverse volatility", "Risk budget: parity", "Risk budget: crypto", "Minimum variance", "Markowitz",
  ]);
  await expect(block.locator(".hm-opt__row .hm-opt__ret")).toHaveText(["21.7%", "13.3%", "13.0%", "25.6%", "8.4%", "12.6%"]);
  // By money first; each asset in its sleeve's hue, a declared series mark.
  // No caption over the bars (David, 9 Dec 2026): the chips say which split.
  await expect(block.locator(".hm-opt__cap")).toHaveCount(0);
  await expect(block.locator('.rm-chip[aria-pressed="true"]')).toHaveText("By money");
  const bar = block.locator(".hm-opt__bar").first();
  await expect(bar).toHaveAttribute("aria-label", "Equal weight, money: Crypto 33.3%, US equities 33.3%, Gold 33.3%");
  const hues = await bar.locator(".hm-opt__seg").evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor));
  expect(hues).toEqual(["rgb(181, 224, 90)", "rgb(155, 123, 240)", "rgb(240, 220, 160)"]);
  // A method that holds none of an asset draws no segment for it.
  await expect(block.locator(".hm-opt__bar").nth(4).locator(".hm-opt__seg")).toHaveCount(2);
  // By risk: each asset's share of the split's volatility.
  await block.getByRole("button", { name: "By risk" }).click();
  await expect(block.locator('.rm-chip[aria-pressed="true"]')).toHaveText("By risk");
  await expect(bar).toHaveAttribute("aria-label", "Equal weight, risk: Crypto 61.1%, US equities 12.3%, Gold 26.6%");
  await expect(block.locator(".hm-opt__note")).toHaveText("Each asset's share of the split's volatility, over the last year.");
  // The return column says what it is on hover.
  await expect(block.locator(".hm-opt__head .rm-tip__btn")).toHaveText("12M backtest");
  await expect(block.locator(".hm-opt__row .hm-opt__ret").first()).toHaveAttribute("aria-label", "21.7%, 12-month backtest");
  await block.locator(".hm-opt__head .rm-tip__btn").hover();
  await expect(block.locator(".hm-opt__head .rm-tip__bub")).toHaveText(
    "Hypothetical: each method's rules on prices since Jun 2018, at 0.1% a trade. Past results do not predict future ones.");
  expect(errors.filter((e) => !NETWORK_NOISE.test(e))).toEqual([]);
});

test("the optimizer, unread, keeps its frame and says so, with Try again", async ({ page }) => {
  await stubHome(page, { optimizers: null });
  await openHome(page);
  const block = page.locator(".hm-opt");
  await block.scrollIntoViewIfNeeded();
  await expect(block.locator(".rm-nodata__h")).toHaveText("No data available");
  await expect(block.locator(".hm-reg__now")).toHaveText("Six splits");
  await page.unroute("**/api/dashboards/optimizers*");
  await page.route("**/api/dashboards/optimizers*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(optimizersPayload()) }));
  await block.getByRole("button", { name: "Try again" }).click();
  await expect(block.locator(".hm-opt__row:not(.is-skel)")).toHaveCount(6);
});

// 0 to 1 scale.
test("the market regime reads under the portfolio, and is fetched only as the section nears", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHome(page);
  let reads = 0;
  page.on("request", (r) => { if (r.url().includes("/api/dashboards/regime-snapshots")) reads += 1; });
  await openHome(page);
  expect(reads).toBe(0);

  const block = page.locator(".hm-reg");
  await block.scrollIntoViewIfNeeded();
  await expect(block.locator(".rm-dial__n")).toHaveText("0.31");
  expect(reads).toBe(1);
  await expect(block.locator(".rm-dial__name")).toHaveText("Composite");
  await expect(block.locator(".hm-reg__now")).toHaveText("Risk-off");
  // An older API (no compositeRank): the label is cut on the composite and
  // holds after five readings below 0.33.
  await expect(block.locator(".hm-reg__since")).toHaveText(
    /^Since [A-Z][a-z]{2} \d{1,2}, 2026\. The composite of the macro, on-chain and equity factor panels runs from 0 to 1\.$/);
  await expect(block.getByRole("link", { name: "See the regime" })).toHaveAttribute("href", "/regime");

  await expect(block.locator(".hm-reg__cap .hm-k")).toHaveText("Last 12M");
  await expect(block.locator(".rr-area__y span")).toHaveText(["1.00", "0.67", "0.50", "0.33", "0.00"]);
  await expect(block.locator(".rr-area__x span").first()).toHaveText(/^[A-Z][a-z]{2}( '\d\d)?$/);
  await expect(block.locator(".rv__bands i").first()).toBeAttached();
  await expect(block.locator(".hm-reg__last")).toBeVisible();

  const plot = block.locator(".rr-area__plot");
  const row = block.locator(".rr-area__tip li");
  await expect(async () => {
    await plot.scrollIntoViewIfNeeded();
    const at = (await plot.boundingBox())!;
    await page.mouse.move(at.x + at.width - 2, at.y + at.height / 2);
    await expect(row).toContainText("Composite", { timeout: 500 });
  }).toPass({ timeout: 5000 });
  await expect(row.locator("b")).toHaveText("0.31");
  await page.mouse.move(0, 0);
  await expect(block.locator(".rr-area__tip")).toHaveCount(0);

  // The chart answers the keyboard, and Escape lets go.
  await plot.focus();
  await page.keyboard.press("End");
  await expect(row.locator("b")).toHaveText("0.31");
  await page.keyboard.press("Escape");
  await expect(block.locator(".rr-area__tip")).toHaveCount(0);

  await expectNoBrowserErrors(errors);
});

// Issue 1798 (owner, 2026-12-01): against a v5 API the dial's dot, its cuts and
// the number in its bowl read the rank the label is cut on, named "Composite
// rank"; the rank is said in words, and the year chart draws the composite itself with
// the label as bands and no cut lines. The older stub above has no compositeRank
// and its composite is both, so its chart keeps the cuts.
test("a v5 answer with compositeRank: the dial and its number on the rank, the composite on the chart", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHome(page, { regime: regimeSnapshotsV5() });
  await openHome(page);
  const block = page.locator(".hm-reg");
  await block.scrollIntoViewIfNeeded();
  await expect(block.locator(".rm-dial__n")).toHaveText("0.31");
  await expect(block.locator(".rm-dial__name")).toHaveText("Composite rank");
  await expect(block.locator(".hm-reg__now")).toHaveText("Risk-off");
  await expect(block.locator(".hm-reg__since")).toHaveText(
    /^Since [A-Z][a-z]{2} \d{1,2}, 2026\. The composite of the macro, on-chain and equity factor panels is lower than 69% of days since 2018\.$/);
  await expect(block.locator(".hm-reg__cap .hm-k")).toHaveText("Last 12M");
  await expect(block.locator(".rr-area__y span")).toHaveText(["1.00", "0.50", "0.00"]);
  await expect(block.locator(".rv__bands i").first()).toBeAttached();
  // The chart's last dot sits on the composite (0.32 of the 0 to 1 axis), not on the rank (0.31).
  const last = await block.locator(".hm-reg__last").getAttribute("style");
  expect(last).toContain("67.97");
  const plot = block.locator(".rr-area__plot");
  await plot.focus();
  await page.keyboard.press("End");
  await expect(block.locator(".rr-area__tip li")).toContainText("Composite");
  await expect(block.locator(".rr-area__tip li b")).toHaveText("0.32");
  await expectNoBrowserErrors(errors);
});

test("the regime read fails: the chart says so, and the portfolio still reads", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHome(page, { regime: null });
  await openHome(page);
  await page.locator(".hm-reg").scrollIntoViewIfNeeded();
  await expect(page.locator(".hm-reg .rm-nodata__h")).toHaveText("No data available");
  await expect(page.locator(".hm-reg .rm-dial")).toHaveCount(0);
  await expect(page.locator(".hm-reg__key")).toBeHidden();
  await expect(page.locator(".hm-keys li").first()).toBeVisible();
  await expectNoBrowserErrors(errors, { allowNetworkNoise: true });
});

test("too little regime history: the dial still reads, and the chart says why it is empty", async ({ page }) => {
  await stubHome(page, { regime: regimeSnapshots(1) });
  await openHome(page);
  await page.locator(".hm-reg").scrollIntoViewIfNeeded();
  await expect(page.locator(".hm-reg .rm-nodata__h")).toHaveText("Not enough data yet");
  await expect(page.locator(".hm-reg .rm-dial__n")).toHaveText("0.31");
});

test("the rendered page keeps the Beam/Pool/Beacon covenant", async ({ page }) => {
  await stubHome(page, { framework: TARGETS });
  await openHome(page);
  await expect(page.locator(".hm-keys li").first()).toBeVisible();
  await page.locator(".hm-model").scrollIntoViewIfNeeded();
  await expect(page.locator(".hm-keys__pct").first()).toHaveText("50%");
  await page.locator(".hm-reg").scrollIntoViewIfNeeded();
  await expect(page.locator(".hm-reg .rr-area__plot")).toBeVisible();

  const findings = await page.evaluate((CATEGORICAL: string[]) => {
    const CYAN = ["rgb(0, 229, 255)", "rgb(0, 184, 212)"];
    const BEACON = "rgb(255, 122, 41)";
    const out: string[] = [];
    const root = document.querySelector(".hm");
    if (!root) return ["no .hm root"];
    const digits = /[0-9]/;

    for (const el of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
      if (el.tagName === "CANVAS" || el.tagName === "IMG") continue;
      const cs = getComputedStyle(el);
      const tag = `${el.tagName.toLowerCase()}.${(el.className || "").toString().split(" ")[0]}`;

      if (cs.backgroundImage && cs.backgroundImage !== "none") {
        out.push(`gradient/background-image on ${tag}: ${cs.backgroundImage}`);
      }
      if (cs.boxShadow && cs.boxShadow !== "none") out.push(`box-shadow on ${tag}: ${cs.boxShadow}`);
      if (cs.textShadow && cs.textShadow !== "none") out.push(`text-shadow on ${tag}: ${cs.textShadow}`);

      const own = Array.from(el.childNodes)
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent || "").join("").trim();
      const letters = (own.match(/[A-Za-z]/g) || []).length;
      if (CYAN.includes(cs.color) && digits.test(own) && letters <= 2) {
        out.push(`cyan on a figure in ${tag}: "${own.slice(0, 40)}"`);
      }
      if (cs.color === BEACON && own.length > 2) {
        out.push(`beacon as type on ${tag}: "${own.slice(0, 40)}"`);
      }
      if (el.getAttribute("data-mark") === "series") {
        const fill = cs.backgroundColor !== "rgba(0, 0, 0, 0)" ? cs.backgroundColor
          : cs.fill && cs.fill !== "none" ? cs.fill : cs.stroke;
        if (!CATEGORICAL.includes(fill)) {
          out.push(`series mark off-palette on ${tag}: ${fill}`);
        }
      }
    }
    return out;
  }, CATEGORICAL_RGB);

  expect(findings).toEqual([]);
});

test("reduced motion holds a still frame and does not hide copy", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await stubHome(page);
  await openHome(page);

  await expect(page.locator(".hm")).not.toHaveClass(/hm-anim/);
  await expect(page.locator(".hm-hero__still")).toBeVisible();
  const motion = await page.locator(".hm-hero__h").evaluate((el) => getComputedStyle(el).animationName);
  expect(motion === "none" || motion === "").toBe(true);
  await expect(page.locator(".hm-hero__h")).toContainText("The model portfolio for AI-native firms, DAOs, wealth managers, robots and crypto funds.");
  await expect(page.locator(".hm-hero__lede")).toBeVisible();
  await expect(page.locator(".hm-rot")).not.toHaveClass(/is-live/);
  await expect(page.locator(".hm-rot__static")).toHaveText("AI-native firms");

  await expectNoBrowserErrors(errors);
});

test("a 390-wide phone has no horizontal overflow", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await stubHome(page);
  await openHome(page);
  await expect(page.locator(".hm-crew li").first()).toBeVisible();
  await page.locator(".hm-reg").scrollIntoViewIfNeeded();
  await expect(page.locator(".hm-reg .rr-area__plot")).toBeVisible();

  const box = await page.evaluate(() => ({
    clientW: document.documentElement.clientWidth,
    scrollW: document.documentElement.scrollWidth,
  }));
  expect(box.scrollW).toBeLessThanOrEqual(box.clientW);

  await expectNoBrowserErrors(errors);
});
