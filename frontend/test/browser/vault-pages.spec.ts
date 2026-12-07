// Render spec for the vault work (docs/plans/vault-pages.md): each
// vault's page (/vault/:slug), the Vaults section of /allocation, the Robot
// Money Vault subject's Holdings grouped by vault, and the mock-data switch
// that drives all three.
//
// Same harness as allocation-view.spec.ts: the SPA and the view HTML come from
// baseURL, the vendor CDN scripts are fulfilled from node_modules, and every
// feed the page reads is stubbed, so the spec runs against the static preview
// and against a real backend alike.
//
// The data switch (lib/vault-source.js) is driven the way a reader drives it:
// the mode sits in this tab's sessionStorage ("rm.vaults"), set before the
// page loads, or arrives as ?vaults=<mode> on the first URL. Two base setups:
//   - "saved": every /api but the policy answers 503, so a local host shows
//     the saved Base snapshot (data/vaults/base/vault-economics.json), the
//     archive's 2026-06-24 recommendation and the archive's subject. The
//     policy is the framework #1496 publishes, at 100/0/0/0 so the three
//     vaults have a complete target;
//   - "live": the vaults route is absent (404), vault-economics answers with
//     the committed golden, the policy is the same framework,
//     and the allocation's sessions with one published bucket_weights
//     session.
// The archive's 2026-06-24 recommendation still gives Small Cap Tokens 3%, so
// over three vaults it is no Recommended layer: Recommended and Pending read
// "—" wherever it is the recommendation of record.
// Nothing on Base applies weights, so on Base the target is the published
// policy's; on the devnet it is the router's applied weights (RM-115).
// Devnet reads the shipped fixtures under data/vaults/devnet/. A production
// host never reads them; that gate is pure logic and is covered in
// scripts/tests/unit/vault-data.test.ts, since this preview only answers on a
// local host.
//
// Assertions are on the RENDERED page: text, attributes and computed styles.
import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { navigate } from "./navigation.ts";

// lib/chart-theme.js CATEGORICAL[0..3], as the browser reports them: the four
// sleeves' slots in the published order, which the vaults wear too. Slot 1 is
// Small Cap Tokens', closed with rmAGENT, so no live vault wears cyan. Written
// out, not imported.
const CATEGORICAL_RGB = [
  "rgb(95, 179, 161)",  // rmUSDC  · Conservative DeFi Yield
  "rgb(232, 166, 64)",   // rmAGENT · Agent Tokens (retired)
  "rgb(181, 224, 90)",  // rmPROTO · Protocol Tokens
  "rgb(155, 123, 240)", // rmRWA   · Real World Assets
];

const vendorScripts = {
  "https://cdn.jsdelivr.net/npm/alpinejs@3.14.9/dist/cdn.min.js":
    "node_modules/alpinejs/dist/cdn.min.js",
  "https://cdn.jsdelivr.net/npm/chart.js@4.5.1/dist/chart.umd.min.js":
    "node_modules/chart.js/dist/chart.umd.min.js",
  "https://cdn.jsdelivr.net/npm/p5@1.11.2/lib/p5.min.js":
    "node_modules/p5/lib/p5.min.js",
};

const publicDir = join(process.cwd(), "frontend/public");
const readJson = (rel: string): any => JSON.parse(readFileSync(join(publicDir, rel), "utf8"));
const DEVNET = readJson("data/vaults/devnet/overview.json");
const SAVED_BASE = readJson("data/vaults/base/vault-economics.json");

function loadGolden<T>(route: string): T {
  const goldens = JSON.parse(readFileSync(join(process.cwd(), "goldens/api-goldens.json"), "utf8")) as {
    routes: Record<string, unknown>;
  };
  const payload = goldens.routes[route];
  if (!payload) throw new Error(`no ${route} golden — run \`bun run goldens:update\``);
  return payload as T;
}
const goldenVault = () => loadGolden<any>("/api/dashboards/vault-economics");
// The framework #1496 publishes (RM-190): four sleeves, Hard Assets (gold) in
// Small Cap Tokens' place, here at 100/0/0/0: Hard Assets has no vault yet, so
// any weight on it would leave the vaults no target (allocation-view.spec.ts).
// The committed golden still carries Small Cap Tokens, so
// Conservative DeFi Yield's constituents come from it, and so does its date: a target
// is read only on readings on or after it, and the readings drawn here are
// from July and August.
function policy() {
  const golden = loadGolden<any>("/api/dashboards/allocation");
  return {
    ...golden,
    strategy: [
      { label: "Conservative DeFi Yield", targetPct: 100 },
      { label: "Protocol Tokens", targetPct: 0 },
      { label: "Real World Assets", targetPct: 0 },
      { label: "Hard Assets", targetPct: 0 },
    ],
    buckets: [
      golden.buckets.find((b: any) => b.key === "defi-yield"),
      { key: "protocol-tokens", label: "Protocol Tokens", items: [{ label: "BTC", targetPct: 50 }, { label: "ETH", targetPct: 50 }] },
      { key: "rwa", label: "Real World Assets", items: [{ label: "SPY", targetPct: 100 }] },
      { key: "hard-assets", label: "Hard Assets", items: [{ label: "Gold", targetPct: 100 }] },
    ],
  };
}


const SLEEVE_RGB = {
  riskOff: "rgb(95, 179, 161)",
  crypto: "rgb(181, 224, 90)",
  usEquities: "rgb(155, 123, 240)",
  commodities: "rgb(240, 220, 160)",
};
const VAULT_HUES = Object.values(SLEEVE_RGB);
async function stubDown(page: Page) {
  await stubVendors(page);
  await page.route("**/api/**", (route) => route.fulfill({ status: 503, body: "down" }));
}

type Mode = "base" | "devnet" | "devnet-unreadable" | "devnet-no-recommendation" | "devnet-stale" | "devnet-paused";

const SLUGS = [
  { slug: "rmusdc", symbol: "rmUSDC", name: "Conservative DeFi Yield", hue: CATEGORICAL_RGB[0] },
  { slug: "rmproto", symbol: "rmPROTO", name: "Protocol Tokens", hue: CATEGORICAL_RGB[2] },
  { slug: "rmrwa", symbol: "rmRWA", name: "Real World Assets", hue: CATEGORICAL_RGB[3] },
];
const SYMBOLS = SLUGS.map((v) => v.symbol);

// One published bucket_weights session on the allocation subject, with a
// real session id, so its date links to the session. Its take names all four
// buckets, Small Cap Tokens closed at 0 (#1496).
const LIVE_SESSION = {
  id: "8f0d6c21-4a5e-4a1c-9f2b-7c1de2a44b10",
  date: "2026-09-01",
  subjectId: "robotmoney-allocation",
  state: "published",
  publishedAt: "2026-09-01T23:20:00.000Z",
  swarmRecommendation: {
    type: "bucket_weights",
    weights: { conservative_defi_yield: 0.92, agent_tokens: 0, protocol_tokens: 0.06, real_world_assets: 0.02 },
  },
};

const json = (payload: unknown, status = 200) => ({
  status, contentType: "application/json", body: JSON.stringify(payload),
});

async function stubVendors(page: Page) {
  for (const [url, file] of Object.entries(vendorScripts)) {
    await page.route(url, (route) => route.fulfill({ path: join(process.cwd(), file), contentType: "application/javascript" }));
  }
}

// The mode as a reader's earlier ?vaults= left it: in this tab's storage.
// Re-applied on every full load, so a test that moves between modes by query
// does not use it.
async function setMode(page: Page, mode: Mode) {
  await page.addInitScript((m) => {
    try { sessionStorage.setItem("rm.vaults", m); } catch { /* storage blocked */ }
  }, mode);
}

// The mode as a reader switches it: on the first URL. Built by concatenation
// on purpose: the e2e route guard resolves only plain literal routes.
async function openWithQuery(page: Page, path: string, mode: Mode) {
  await page.goto(path + "?vaults=" + mode);
}

// Every /api down but the policy, the swarm's included, so the subject reads
// the archive. Registered first: later routes take precedence.
async function stubSaved(page: Page) {
  await stubVendors(page);
  await page.route("**/api/**", (route) => route.fulfill({ status: 503, body: "down" }));
  await page.route("**/api/dashboards/allocation", (route) => route.fulfill(json(policy())));
}

async function stubLive(page: Page, economics: unknown = goldenVault()) {
  await stubSaved(page);
  await page.route("**/api/dashboards/vault-economics", (route) => route.fulfill(json(economics)));
  await page.route("**/api/swarm/sessions**", (route) => route.fulfill(json({ sessions: [LIVE_SESSION], nextCursor: null })));
}

async function openVault(page: Page, slug: string) {
  await page.goto("/index.html");
  await navigate(page, `/vault/${slug}`);
  await expect(page.locator(".cv--detail h1")).toBeVisible();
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

const pct = (bps: number | null) => (bps == null ? "—" : `${Number((bps / 100).toFixed(1))}%`);
const dollars = (s: string) => Number(s.replace(/[$,]/g, ""));
const usd2 = (n: number) => "$" + n.toLocaleString("en-US", { maximumFractionDigits: 0 });
// A weight in whole dollars at a combined TVL, and a gap in dollars: the
// difference of the two rounded figures beside it, signed.
const usdAt = (pct: number, tvl: number) => Math.round((pct / 100) * tvl);
const signedUsd = (d: number) => (d === 0 ? "$0" : `${d > 0 ? "+" : "−"}${usd2(Math.abs(d))}`);
const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
// This vault's weight at one layer, as the Allocation ring's legend reads it:
// Actual is the focused row's figure, the basis (Target, or Recommended when
// no target can be read) its second column, and a layer the legend does not
// carry is a fact under the ring.
const thisVault = (page: Page) => page.locator("#allocation .rr-legend__row.is-active");
const layerRow = (page: Page, label: string) =>
  label === "Actual"
    ? thisVault(page).locator("> b")
    : page.locator("#allocation .rr-legend--cols").filter({ has: page.locator(".rr-legend__head", { hasText: label }) })
      .locator(".rr-legend__row.is-active .rr-legend__was > span:last-child")
      .or(page.locator("#allocation .rr-meta__i").filter({ hasText: label }).locator("b"));
const gapOf = (page: Page) => thisVault(page).locator(".rr-legend__d");
// The facts under the ring, once there is a target: Recommended and the
// governance gap.
const pipelineFact = (page: Page, label: string) => page.locator("#allocation .rr-meta .rr-meta__i").filter({ hasText: label });
const fact = (page: Page, label: string) => page.locator(".rr-head + .rr-meta .rr-meta__i").filter({ hasText: label });
const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

// /allocation's Vaults section. Its cells in order: Recommended, Target,
// Actual, Governance gap, Drift; with no target to read, Recommended,
// Actual, Gap. Each cell is its figure, then its whole dollars at the
// combined TVL under it (Actual's are the vault's own TVL).
const vaultRows = (page: Page) => page.locator("#vaults tbody tr");
const vaultCol = (page: Page, n: number) => page.locator(`#vaults tbody tr td:nth-of-type(${n}) > span:first-child`);
const vaultUsd = (page: Page, n: number) => page.locator(`#vaults tbody tr td:nth-of-type(${n}) > small`);
const vaultFact = (page: Page, label: string) => page.locator("#vaults .rr-meta .rr-meta__i").filter({ hasText: label });
const VAULT_HEADS = ["Sleeve", "Recommended", "Target", "Actual", "Pending", "Drift"];
// A heading's own label, whatever tip follows it: each gap column carries its
// definition in an (i) tip, whose text is part of the cell.
const heads = (labels: string[]) => labels.map((l) => new RegExp(`^\\s*${l}(\\s|$)`));

// The section paints its three rows from the first frame with "—"; the
// overview has answered once the Network fact has a value.
async function vaultsLoaded(page: Page) {
  await expect(vaultRows(page)).toHaveCount(3);
  await expect(vaultFact(page, "Network").locator("b")).not.toHaveText("—");
}
async function openAllocation(page: Page) {
  await page.goto("/index.html");
  await navigate(page, "/model-portfolio");
  await vaultsLoaded(page);
}

// The Robot Money Vault subject's Vaults legend. Each row: the vault's
// value, its share of the book (the row's bright figure), and the weight in
// force.
const byVault = (page: Page) => page.locator("#holdings .rr-legend__row");
const byVaultValue = (page: Page) => byVault(page).locator(".rr-legend__v");
const byVaultTarget = (page: Page) => byVault(page).locator(".rr-legend__t");

// The Robot Money Vault subject. Off the devnet switch its Holdings are the
// vault feed, one reading, and they and their target follow the page's first
// paint, once the vault overview answers.
async function subjectLoaded(page: Page) {
  await expect(page.locator(".sv__detail-title")).toHaveText("Robot Money Vault");
  await expect(page.locator("#holdings")).toBeVisible();
}

// ── the devnet stack ────────────────────────────────────────────────────────

for (const v of SLUGS) {
  test(`${v.slug} on the devnet: its hue, its three layers, labelled once as test data`, async ({ page }) => {
    const errors = failOnBrowserErrors(page);
    await stubSaved(page);
    await setMode(page, "devnet");
    await openVault(page, v.slug);
    const row = DEVNET.vaults.find((r: any) => r.slug === v.slug);
    const detail = readJson(`data/vaults/devnet/${v.slug}.json`);

    await expect(page.locator("h1")).toHaveText(v.symbol);
    await expect(page.locator(".rr-head .sv__eyebrow")).toContainText(v.name);
    // The eyebrow names the sleeve and carries no swatch.
    await expect(page.locator(".rr-head .rr-dot")).toHaveCount(0);
    expect(await page.locator('meta[name="robots"]').getAttribute("content")).toBe("noindex, follow");
    expect(await page.locator('link[rel="canonical"]').getAttribute("href")).toBe(`https://robotmoney.network/vault/${v.slug}`);

    await expect(fact(page, "Network")).toContainText("Staging devnet");
    await expect(fact(page, "Status")).toContainText("Live");

    await expect(layerRow(page, "Recommended")).toHaveText(pct(row.recommendedBps));
    // The devnet router reports its weights: they are the target.
    await expect(layerRow(page, "Target")).toHaveText(pct(row.appliedBps));
    await expect(layerRow(page, "Actual")).toHaveText(pct(row.actualBps));
    // Its arc and its swatch in the vault's hue, and its row in focus.
    expect(await page.locator(`#allocation circle[data-sleeve="${v.slug}"]`).evaluate((el) => getComputedStyle(el).stroke)).toBe(v.hue);
    expect(await thisVault(page).locator("> i").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(v.hue);

    // The holdings reconcile to the vault's TVL, in whole dollars as the
    // swarm pages state a book: each figure rounds by at most half a dollar.
    await expect(page.locator("#holdings .rr-stat__v")).toHaveText(`$${row.tvlUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })}`);
    const values = await page.locator(".rr-holdings tbody td:nth-child(5)").allTextContents();
    expect(values.length).toBeGreaterThan(0);
    expect(Math.abs(values.reduce((s, x) => s + dollars(x), 0) - row.tvlUsd)).toBeLessThanOrEqual(values.length * 0.5);

    // Fifteen daily readings draw one line, in the vault's hue.
    await expect(page.locator("#tvl polyline")).toHaveCount(1);
    await expect(page.locator("#tvl .rr-area__pt")).toHaveCount(0);
    expect(await page.locator("#tvl polyline").evaluate((el) => getComputedStyle(el).stroke)).toBe(v.hue);

    // More than ten events, ten to a page. No event has a transaction, so
    // there is no Transaction column.
    expect(detail.activity.length).toBeGreaterThan(10);
    await expect(page.locator("#activity tbody tr")).toHaveCount(10);
    await expect(page.locator("#activity thead th:visible")).toHaveText(["Date", "Event", "Account", "Shares", "Assets"]);
    // Who moved it (the account, short), what moved in the vault's own
    // token, and its value in dollars.
    await expect(page.locator("#activity tbody tr").first().locator("td").nth(1)).toContainText(/0x[0-9a-f]{4}…[0-9a-f]{4}/);
    await expect(page.locator("#activity tbody tr").first().locator("td").nth(2)).toContainText(detail.symbol);
    await expect(page.locator("#activity tbody tr").first().locator("td").nth(3)).toHaveText(/^\$[0-9,]+$/);

    // Each position's share of the vault over time, in tints of its hue.
    // A part of Positions, titled as one, and no count of readings anywhere.
    await expect(page.locator("#holdings .rr-area__head .rr-subhead__h--minor")).toHaveText("Over time");
    expect((await page.locator("#holdings .rr-area__head").allTextContents()).join(" ")).not.toContain("readings");
    // TVL, first in Holdings, with its change across the window.
    await expect(page.locator("#tvl .rr-subhead__h")).toHaveText("TVL");
    await expect(page.locator("#tvl .rr-sec__aside")).toHaveText(/^[+−]\$[0-9,]+ since /);
    await expect(page.locator("#holdings .rr-area__svg polygon[data-token]").first()).toBeAttached();
    await page.locator("#activity .rr-btn", { hasText: "Older" }).click();
    await expect(page.locator("#activity tbody tr")).toHaveCount(detail.activity.length - 10);

    // No router-weights list (the Target column is the router's weights), and
    // the one recommendation is the Recommendation row, so no list of them.
    await expect(page.locator(".rr-disc")).toHaveCount(0);

    // The label is one fact in the facts row.
    await expect(page.locator("[data-vault-label]")).toHaveCount(1);
    await expect(fact(page, "Devnet test data")).toHaveCount(1);

    // No deposit path on test data; the devnet router is live.
    await expect(page.locator("#deposit .rr-cta")).toHaveCount(0);
    await expect(page.locator("#deposit")).toHaveCount(0);
    await expect(page.locator("#mechanics .rr-dl")).toContainText("Routes new deposits by the applied weights.");
    await expectNoBrowserErrors(errors);
  });
}

test("rmUSDC's devnet gaps and recommendation read as the overview states them", async ({ page }) => {
  await stubSaved(page);
  await setMode(page, "devnet");
  await openVault(page, "rmusdc");
  // Drift is the ring's Drift column for this vault; the governance gap,
  // which the legend does not carry, a fact under it.
  const gaps = page.locator("#allocation .rr-meta");
  // Pending: recommended minus target, the governance gap's negation.
  await expect(gaps.locator(".rr-meta__i", { hasText: "Pending" })).toContainText("−5.0%");
  await expect(gapOf(page)).toHaveText("Drift −0.9%");
  await expect(page.locator("#allocation .rr-meta .alp__mv.down")).toHaveCount(1);
  await expect(page.locator("#allocation .rr-legend__row.is-active .alp__mv.down")).toHaveCount(1);
  // The latest allocation recommendation beside the ring, as /allocation
  // sets it, its session linked; the fixture's release on chain beside it.
  const rec = page.locator("#allocation .alp__rec");
  await expect(rec.locator(".rr-cta")).toHaveAttribute("href", /^\/swarm\//);
  await expect(rec).toContainText("Released on chain");
});

test("rmRWA's zero governance gap reads as a reading, not as missing", async ({ page }) => {
  await stubSaved(page);
  await setMode(page, "devnet");
  await openVault(page, "rmrwa");
  const gov = page.locator("#allocation .rr-meta .rr-meta__i", { hasText: "Pending" });
  await expect(gov).toContainText("0%");
  await expect(gov.locator(".alp__mv.flat")).toHaveCount(1);
});

// ── production-like: rmUSDC alone on Base ───────────────────────────────────

// rmUSDC on Base, from whichever Base feed answered: the adapters by name with
// their BaseScan links, the contract, the share price, the deposit skill, and
// no router (nothing on Base applies weights yet).
async function expectRmusdcOnBase(page: Page, economics: any) {
  await expect(page.locator("h1")).toHaveText("rmUSDC");
  await expect(fact(page, "Network")).toContainText("Base");
  await expect(fact(page, "Status")).toContainText("Live");
  await expect(fact(page, "Share price")).toContainText(`$${economics.sharePrice.toFixed(4)}`);
  await expect(fact(page, "Contract").locator("a")).toHaveAttribute("href", "https://basescan.org/address/0x4f835c9f54bcf17daf9040f60cb72951ccbb49dd");

  await expect(page.locator("#holdings .rr-stat__v")).toHaveText(usd2(economics.tvlUsd));
  const positions = page.locator(".rr-holdings tbody th");
  await expect(positions).toHaveCount(3);
  await expect(positions.nth(0)).toContainText("Gauntlet USDC Prime");
  await expect(positions.nth(1)).toContainText("Aave V3 USDC");
  await expect(positions.nth(2)).toContainText("Compound III USDC");
  for (const [n, a] of economics.adapters.entries()) {
    await expect(positions.nth(n).locator("a")).toHaveAttribute("href", `https://basescan.org/address/${a.address}`);
  }

  // No router on Base: the target is the published policy's, 100% for
  // rmUSDC, and the gap is actual against it, none. Recommended and the
  // governance gap, which the legend does not carry, are the facts under the
  // ring.
  await expect(page.locator("#allocation .rr-legend__head")).toHaveText("SleeveActualTargetDrift");
  await expect(layerRow(page, "Target")).toHaveText("100%");
  await expect(layerRow(page, "Actual")).toHaveText("100%");
  await expect(gapOf(page).locator(".alp__mv")).toHaveCount(0);
  await expect(page.locator("#allocation .rr-meta .rr-meta__i")).toHaveText([/^Recommended/, /^Pending/]);
  await expect(page.locator("#allocation")).not.toContainText("Applied");

  // The Base feed serves no history, activity or router weights. The TVL and
  // position charts and the Activity table keep their frames and say no data
  // is available; router weights, a disclosure rather than a frame, stay out.
  expect(await page.locator("section.rr-sec").evaluateAll((els) => els.map((e) => e.id))).toEqual(["holdings", "allocation", "activity", "mechanics", "deposit"]);
  await expect(page.locator("#holdings .rm-nodata__h")).toHaveText(["No data available", "No data available"]);
  await expect(page.locator("#activity .rr-empty__t")).toHaveText("No data available");
  await expect(page.locator(".rr-disc")).toHaveCount(0);

  const mech = page.locator("#mechanics .rr-dl");
  await expect(mech).toContainText("Exit fee");
  await expect(mech).toContainText("0.25%");
  await expect(mech).not.toContainText("Routes new deposits");
  await expect(mech).not.toContainText("Venues");

  const cta = page.locator("#deposit .rr-cta");
  await expect(cta).toHaveAttribute("href", "/early-access");
  await expect(cta).toHaveText(/^Request early access\s*→$/);

  await expect(page.locator("#view")).not.toContainText("Devnet test data");
  await expect(page.locator("#view")).not.toContainText("$72,000");
}

test("rmUSDC on Base from the saved snapshot: the adapters, the contract, the deposit skill", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubSaved(page);
  await setMode(page, "base");
  await page.goto("/index.html");
  await navigate(page, "/vault/rmusdc");

  await expectRmusdcOnBase(page, SAVED_BASE);
  await expect(page.locator("[data-vault-label]").first()).toHaveText("Saved Base snapshot");
  // The archive's 2026-06-24 recommendation, 95/3/0/2, still gives Small Cap
  // Tokens 3%: no layer over three vaults, so Recommended and Pending are
  // missing. It is still the recommendation of record, linked.
  await expect(layerRow(page, "Recommended")).toHaveText("—");
  await expect(pipelineFact(page, "Pending")).toContainText("—");
  await expect(page.locator("#allocation .alp__rec .rr-cta")).toHaveAttribute("href", "/swarm/2026-06-24/robotmoney-allocation");
  await expectNoBrowserErrors(errors);
});

test("rmUSDC on Base from the live feed: the same vault, and no data label", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  const golden = goldenVault();
  await stubLive(page, golden);
  await setMode(page, "base");
  await openVault(page, "rmusdc");
  await expectRmusdcOnBase(page, golden);
  await expect(page.locator("[data-vault-label]")).toHaveCount(0);
  // The stubbed session's weights, linked to the session itself: 92%
  // against the policy's 100%.
  await expect(layerRow(page, "Recommended")).toHaveText("92%");
  await expect(pipelineFact(page, "Pending")).toContainText("−8.0%");
  await expect(page.locator("#allocation .alp__rec .rr-cta")).toHaveAttribute("href", `/swarm/sessions/${LIVE_SESSION.id}`);
  await expect(page.locator("#allocation .alp__rec .rr-cta")).toContainText("Read the Sep 1, 2026 session");
  await expectNoBrowserErrors(errors);
});

test("a stub feed and a stale adapter read say so", async ({ page }) => {
  const golden = goldenVault();
  golden.source = "stub";
  golden.adapters[0].provenance = "stale";
  golden.adapters[0].balanceObservedAt = "2026-07-30T16:20:13.069Z";
  await stubLive(page, golden);
  await setMode(page, "base");
  await openVault(page, "rmusdc");
  await expect(page.locator("[data-vault-label]").first()).toHaveText("Stub data");
  await expect(page.locator(".rr-holdings tbody th").first().locator("small")).toHaveText("stale (Jul 30 16:20 UTC)");
  // Stub figures are test data: no deposit path.
  await expect(page.locator("#deposit")).toHaveCount(0);
});

// Moved from allocation-view.spec (issue #614 AC4): a scheduler catch-up is a
// live read that arrived late, distinct from stale and from stub.
test("a scheduler catch-up reads as caught up late, not as stale or stub", async ({ page }) => {
  const golden = goldenVault();
  golden.adapters[0].provenance = "backfilled";
  await stubLive(page, golden);
  await setMode(page, "base");
  await openVault(page, "rmusdc");
  const notes = page.locator(".rr-holdings tbody th small");
  await expect(notes).toHaveCount(1);
  await expect(notes).toHaveText("caught up late");
  await expect(page.locator("[data-vault-label]")).toHaveCount(0);
});

test("/vault/rmagent, closed with its sleeve, goes to the vaults on /model-portfolio", async ({ page }) => {
  await stubSaved(page);
  await setMode(page, "base");
  await page.goto("/vault/rmagent");
  await expect(page).toHaveURL(/\/model-portfolio#vaults$/);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", "https://robotmoney.network/model-portfolio");
  await expect(page.locator('#view a[href="/vault/rmagent"]')).toHaveCount(0);
});

test("rmPROTO on Base is not live: every frame drawn, each saying it holds nothing yet", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubSaved(page);
  await setMode(page, "base");
  await page.goto("/index.html");
  await navigate(page, "/vault/rmproto");
  // "Coming soon", in the pill, beside the Network fact that names Base.
  await expect(fact(page, "Status").locator(".rm-soon")).toHaveText("Coming soon");
  await expect(fact(page, "Network").locator("b")).toHaveText("Base");
  await expect(fact(page, "Share price")).toHaveCount(0);
  // Holdings and Activity keep their frames, as the vault subject's do: $0,
  // charts with no data yet, and one row each. Mechanics and risk too, with
  // the risk its one fact.
  expect(await page.locator("section.rr-sec").evaluateAll((els) => els.map((e) => e.id))).toEqual(["holdings", "allocation", "activity", "mechanics"]);
  await expect(page.locator("#holdings .rr-stat__v")).toHaveText("$0");
  await expect(page.locator("#holdings .rr-area__head .rr-subhead__h")).toHaveText(["TVL", "Over time"]);
  await expect(page.locator("#holdings .rm-nodata__h")).toHaveText(["No data yet", "No data yet"]);
  await expect(page.locator("#holdings .rr-holdings .rr-empty__t")).toHaveText("No positions");
  await expect(page.locator("#activity .rr-empty__t")).toHaveText("No activity yet");
  await expect(page.locator("#mechanics h2")).toHaveText("Mechanics and risk");
  await expect(page.locator("#mechanics .rr-dl > div")).toHaveCount(1);
  await expect(page.locator("#mechanics .rr-dl__risk dd")).toContainText("Capital and returns are not guaranteed.");
  // The archive's recommendation is no layer over three vaults; nothing held
  // against a 0% target is no drift.
  await expect(layerRow(page, "Recommended")).toHaveText("—");
  await expect(pipelineFact(page, "Pending")).toContainText("—");
  await expect(layerRow(page, "Target")).toHaveText("0%");
  await expect(layerRow(page, "Actual")).toHaveText("0%");
  await expect(gapOf(page).locator(".alp__mv")).toHaveCount(0);
  await expect(page.locator(".rr-disc")).toHaveCount(0);
  await expect(page.locator("#deposit .rr-cta")).toHaveCount(0);
  await expectNoBrowserErrors(errors);
});

// A production-like host reads nothing but the API; with it down, the page
// still names the vault from its slug and states the gap where the facts
// would be. Simulated here by the overview failing outright.
test("the vaults unreadable: the head from the slug, the error in place of the facts", async ({ page }) => {
  await stubSaved(page);
  await setMode(page, "base");
  await page.route("**/data/vaults/**", (route) => route.fulfill({ status: 404, body: "gone" }));
  await openVault(page, "rmproto");
  await expect(page.locator(".rr-crumbs a")).toHaveAttribute("href", "/model-portfolio#vaults");
  await expect(page.locator("h1")).toHaveText("rmPROTO");
  await expect(page.locator(".rr-head .sv__eyebrow")).toContainText("Protocol Tokens");
  await expect(page.locator(".sv__error")).toHaveText("Vault data unavailable");
  await expect(page.locator(".rr-meta")).toBeHidden();
  await expect(page.locator("section.rr-sec")).toHaveCount(0);
});

test("an unknown vault slug renders not found", async ({ page }) => {
  await stubSaved(page);
  await page.goto("/vault/nope");
  await expect(page.locator("#view")).toContainText("Page not found");
  expect(await page.title()).toBe("Page Not Found | Robot Money");
});

test("bare /vault moves to /model-portfolio#vaults, scrolled to it, canonical /model-portfolio", async ({ page }) => {
  await stubSaved(page);
  await page.goto("/vault");
  await expect(page).toHaveURL(/\/model-portfolio#vaults$/);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", "https://robotmoney.network/model-portfolio");
});

// ── /allocation: the Vaults section ─────────────────────────────────────────




// ── the switch ──────────────────────────────────────────────────────────────

test("?vaults=devnet persists for the tab: a later page with no query stays on the devnet", async ({ page }) => {
  await stubSaved(page);
  await openWithQuery(page, "/vault/rmusdc", "devnet");
  await expect(page.locator("#holdings .rr-stat__v")).toHaveText("$72,000");
  await page.locator(".rr-crumbs a").click();
  await expect(page).toHaveURL(/\/model-portfolio#vaults$/);
  await navigate(page, "/vault/rmproto");
  await expect(page.locator("#holdings .rr-stat__v")).toHaveText("$14,000");
  await expect(page.locator("[data-vault-label]").first()).toHaveText("Devnet test data");
});


test("a deep link to a section lands on it once the vault has loaded", async ({ page }) => {
  await stubSaved(page);
  await setMode(page, "devnet");
  await page.goto("/vault/rmusdc" + "#holdings");
  await expect(page.locator("#holdings")).toBeInViewport();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
});

// ── review states ───────────────────────────────────────────────────────────

test("devnet-unreadable: rmPROTO cannot be read, so no vault has an actual weight", async ({ page }) => {
  await stubSaved(page);
  await setMode(page, "devnet-unreadable");
  await openVault(page, "rmproto");
  await expect(fact(page, "Status")).toContainText("Data unavailable");
  // Its Holdings keep their frame and say so once: History and Activity come
  // from the same read, so they do not repeat it.
  expect(await page.locator("section.rr-sec").evaluateAll((els) => els.map((e) => e.id))).toEqual(["holdings", "allocation", "activity", "mechanics"]);
  await expect(page.locator("#holdings .rr-empty__t")).toHaveText("Holdings unavailable");
  await expect(page.locator("#holdings .rr-stat__v")).toHaveText("—");
  await expect(page.locator("#holdings .rm-nodata__h")).toHaveText(["No data available", "No data available"]);
  await expect(page.locator("#activity .rr-empty__t")).toHaveText("No data available");
  await expect(layerRow(page, "Actual")).toHaveText("—");
  await navigate(page, "/vault/rmusdc");
  await expect(layerRow(page, "Actual")).toHaveText("—");
  // No actual, no gap: the cell stays empty rather than inventing one.
  await expect(gapOf(page).locator(".alp__mv")).toHaveCount(0);
});


test("devnet-no-recommendation: Recommended and the governance gap are missing, not zero", async ({ page }) => {
  await stubSaved(page);
  await setMode(page, "devnet-no-recommendation");
  await openVault(page, "rmrwa");
  await expect(layerRow(page, "Recommended")).toHaveText("—");
  const gaps = page.locator("#allocation .rr-meta");
  await expect(gaps.locator(".rr-meta__i", { hasText: "Pending" })).toContainText("—");
  // The flow gap does not depend on the recommendation: actual against the
  // router's target still reads.
  await expect(thisVault(page).locator(".rr-legend__was")).toHaveText("Target 5%");
  await expect(layerRow(page, "Actual")).toHaveText("5.5%");
  await expect(gapOf(page)).toHaveText("Drift +0.5%");
});


test("devnet-stale and devnet-paused show in the facts", async ({ page }) => {
  await stubSaved(page);
  await setMode(page, "devnet-stale");
  await openVault(page, "rmusdc");
  // Stale or not, the time the feed was read and nothing beside it.
  await expect(fact(page, "As of").locator("b")).toHaveText(/UTC$/);
  await openWithQuery(page, "/vault/rmusdc", "devnet-paused");
  await expect(fact(page, "Status")).toContainText("Paused");
});


test("32 holdings show 8 until asked; 3 readings draw as square points", async ({ page }) => {
  await stubSaved(page);
  await setMode(page, "devnet");
  const detail = readJson("data/vaults/devnet/rmusdc.json");
  detail.holdings = Array.from({ length: 32 }, (_, n) => ({
    kind: "token", label: `TOK${n}`, symbol: `TOK${n}`, address: null, balance: null,
    valueUsd: 2250, weightBps: 312.5, targetBps: null, priceSource: null, note: null,
  }));
  detail.history.tvl = detail.history.tvl.slice(0, 3);
  await page.route("**/data/vaults/devnet/rmusdc.json", (route) => route.fulfill(json(detail)));
  await openVault(page, "rmusdc");
  await expect(page.locator(".rr-holdings tbody tr")).toHaveCount(8);
  await page.locator("#holdings .rr-more", { hasText: "Show all 32" }).click();
  await expect(page.locator(".rr-holdings tbody tr")).toHaveCount(32);
  await expect(page.locator("#tvl polyline")).toHaveCount(0);
  const points = page.locator("#tvl .rr-area__pt");
  await expect(points).toHaveCount(3);
  expect(await points.evaluateAll((els) => els.map((el) => [
    getComputedStyle(el).backgroundColor, getComputedStyle(el).borderRadius, el.getAttribute("data-mark"),
  ]))).toEqual(Array(3).fill([CATEGORICAL_RGB[0], "0px", "series"]));
});

test("the detail failing leaves the overview's figures and names the gap where the detail would be", async ({ page }) => {
  await stubSaved(page);
  await setMode(page, "devnet");
  await page.route("**/data/vaults/devnet/rmusdc.json", (route) => route.fulfill({ status: 503, body: "down" }));
  await openVault(page, "rmusdc");
  await expect(page.locator("#holdings .rr-stat__v")).toHaveText("$72,000");
  // Named once, in the Positions row; TVL and Activity keep their frames with
  // no data available. Positions over time are the subject's fixture, a
  // separate read, so they still draw.
  await expect(page.locator("#holdings .rr-empty__t")).toHaveText("Vault detail unavailable");
  await expect(page.locator("#holdings .rm-nodata__h")).toHaveText(["No data available"]);
  await expect(page.locator("#activity .rr-empty__t")).toHaveText("No data available");
  await expect(layerRow(page, "Actual")).toHaveText("79.1%");
});

// ── the Robot Money Vault subject: one book, grouped by vault ───────────────
// Every /api answers 503 (stubSaved), the swarm's included, so the subject
// and its sessions come from the shipped archive. Off the devnet switch its
// Holdings are the vault feed, here the saved Base snapshot: one reading, not
// the subject's archived book.



test("rmUSDC's page draws the feed's daily TVL once the feed serves it", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  const days = Array.from({ length: 10 }, (_, i) => ({ t: `2026-08-${String(6 + i).padStart(2, "0")}`, tvlUsd: 203.87 + i }));
  await stubLive(page, { ...goldenVault(), history: { tvl: days, sharePrice: [] } });
  await openVault(page, "rmusdc");
  await expect(page.locator("#tvl polyline")).toHaveCount(1);
  await expect(page.locator("#tvl .rm-nodata__h")).toHaveCount(0);
  await expectNoBrowserErrors(errors);
});


// ── the colour covenant ─────────────────────────────────────────────────────

// Inside `root`: every element painted in a vault hue (background, SVG fill or
// SVG stroke) declares itself a series mark, every series mark is painted in a
// vault hue, cyan (the retired rmAGENT's slot, and the interface's) never colours a figure,
// nothing carries a gradient, and the marks this work adds are square.

const paintOf = (page: Page, selector: string, prop: "backgroundColor" | "fill" | "stroke") =>
  page.locator(selector).evaluateAll((els, p) => els.map((el) => getComputedStyle(el)[p as "fill"]), prop);


// ── copy ────────────────────────────────────────────────────────────────────

// Rendered prose inside `root`: no em dash in a run of words (a lone "—" is
// the missing-value mark), no protection or guarantee claim beyond the risk
// note's "not guaranteed", and nothing that narrates the page.


// ── a desktop and a phone ───────────────────────────────────────────────────


// A link that opens a new tab says so with an arrow the stylesheet draws, not
// one typed into its text, and a link that is a button carries none.
test("a new-tab link carries the arrow after its text, and its text is only its words", async ({ page }) => {
  await stubLive(page);
  await openVault(page, "rmusdc");
  const contract = page.locator('.rr-meta__i a[target="_blank"]').first();
  await expect(contract).toBeVisible();
  expect(await contract.textContent()).not.toContain("↗");
  const after = await contract.evaluate((el) => getComputedStyle(el, "::after").content);
  expect(after).toContain("↗");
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

