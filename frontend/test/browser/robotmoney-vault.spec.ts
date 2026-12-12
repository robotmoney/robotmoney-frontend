// /vault, the Robot Money Vault (RM-224): the one vault on Base, rmFUND.
// API-stubbed, entered through /index.html, so it runs on a plain static
// server over frontend/public as well as on a live stack.
//
// The fund is stubbed exactly as backend/src/chain/flow-vault.ts shapes GET
// /api/public/flow/vault; production answers 404 {"enabled":false} while the
// flow feature is off, and the page must keep every block's frame then.
// The pure readings are unit-tested in scripts/tests/unit/robotmoney-vault.test.ts.
import { expect, test, type Page, type Route } from "@playwright/test";
import { navigate } from "./navigation.ts";

const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
const ZERO = "0x0000000000000000000000000000000000000000";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const holding = (index: number, kind: string, adapter: string, token: string, targetBps: string, held = "0") =>
  ({ index, kind, active: true, capBps: "5000", adapter, token, pool: ZERO, held, targetBps });

function fund(over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    indexedThrough: { block: 23950123, hash: `0x${"ab".repeat(32)}`, time: "2026-11-26T10:00:00.000Z" },
    vault: {
      navUsdc: "2999344", navObservedAt: "1795686600", totalShares: "2999344000000000000000000",
      tvlCapUsdc: "1000000000", roomAtLastGoodNavUsdc: "997000656", perDepositCapUsdc: "100000000", exitFeeBps: "10",
      pricePerMillionSharesUsdc: "0", priceBinding: false, idleUsdc: "2999344",
      holdings: [
        holding(0, "0", "0x1ccaa5fd0cd17df9f1e4c278bf372476dd86be55", USDC, "2500"),
        holding(1, "0", "0x1420381b3bf85a669a9be73bc5ec14c76a73ca24", USDC, "2000"),
        holding(2, "0", "0x74d61d7417a47bd4f15ea7338383c86527bda065", USDC, "1500"),
        holding(3, "1", ZERO, "0x4200000000000000000000000000000000000006", "2000"),
        holding(4, "1", ZERO, "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", "2000"),
      ],
      keeperConfigured: true, queuePaused: false, queuePausedUntil: "0", depositsStopped: false, windDown: false,
      epoch: "412", settleableAt: "1795689000", cancelCutoff: "1795687380",
      ...over,
    },
  };
}
const ALLOCATION = { asOf: "2026-11-04", strategy: [
  { label: "Conservative DeFi Yield", targetPct: 50 }, { label: "Protocol Tokens", targetPct: 7 },
  { label: "Real World Assets", targetPct: 29 }, { label: "Hard Assets", targetPct: 14 },
], buckets: [] };
const SESSION = {
  id: "4ea2e17a-bcd5-40ac-be8c-ae27918826f7", date: "2026-11-29", subjectId: "robotmoney-vault", state: "published",
  swarmRecommendation: {
    type: "position_actions", stances: { neutral: 2, cautious: 5 }, meanConfidence: 0.62,
    quorum: { active: 9, submitted: 7, absent: 2 }, absent: [], release_safety: { release: "hold", concerns: [] },
  },
};

// `vault`: a fund payload; "dormant", the flow feature off (health says
// enabled:false, and the fund route answers 404 enabled:false); "down", a
// failed read (the fund route answers 503).
async function stub(page: Page, vault: unknown = fund(), health = "ok") {
  await page.route("**/api/**", (route: Route) => route.fulfill({ status: 503, body: "down" }));
  await page.route("**/api/public/flow/vault", (route) =>
    route.fulfill(vault === "dormant" ? json({ schemaVersion: 1, enabled: false, error: "flow feature is not enabled" }, 404)
      : vault === "down" ? json({ error: "flow vault unavailable" }, 503) : json(vault)));
  await page.route("**/api/public/flow/health", (route) =>
    route.fulfill(vault === "dormant"
      ? json({ schemaVersion: 1, status: "idle", enabled: false, reason: "flow index is not configured" })
      : json({ schemaVersion: 1, status: health, indexedThrough: { block: 1, hash: "0x1", time: "2026-11-26T10:00:00.000Z" }, ageSeconds: health === "stale" ? 900 : 60, maxAgeSeconds: 300 })));
  await page.route("**/api/dashboards/allocation", (route) => route.fulfill(json(ALLOCATION)));
  await page.route("**/api/swarm/sessions**", (route) => route.fulfill(json({ sessions: [SESSION], nextCursor: null })));
}

async function open(page: Page) {
  await page.goto("/index.html");
  await navigate(page, "/vault");
  await expect(page.locator("section.vlt h1")).toHaveText("Robot Money Vault");
}

function failOnErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    // The harness's first render of /index.html, and stubbed 404s and 503s.
    if (text.includes("views/index.html.html") || text.startsWith("Failed to load resource")) return;
    errors.push(text);
  });
  page.on("pageerror", (e) => errors.push(e.stack || e.message));
  return errors;
}

// Open every tooltip on the page and report any that is cut off by a
// clipping ancestor, runs off the window, or takes more than two lines.
async function badTips(page: Page) {
  const tips = page.locator("section.vlt .rm-tip");
  const bad: unknown[] = [];
  for (let i = 0; i < (await tips.count()); i++) {
    const t = tips.nth(i);
    if (!(await t.isVisible())) continue;
    await t.locator(".rm-tip__btn").hover();
    await page.waitForTimeout(200);
    const r = await t.evaluate((el) => {
      const b = el.querySelector(".rm-tip__bub") as HTMLElement;
      const rc = b.getBoundingClientRect();
      const cs = getComputedStyle(b);
      const lines = Math.round((b.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)) / parseFloat(cs.lineHeight));
      let cut = rc.left < 0 || rc.right > innerWidth;
      if (cs.position !== "fixed") for (let a = b.parentElement; a; a = a.parentElement) {
        if (getComputedStyle(a).overflowX === "visible") continue;
        const ar = a.getBoundingClientRect();
        if (rc.left < ar.left - 0.5 || rc.right > ar.right + 0.5) cut = true;
      }
      return { tip: (b.textContent || "").slice(0, 40), lines, cut };
    });
    if (r.cut || r.lines > 2) bad.push(r);
    await page.mouse.move(0, 0);
  }
  return bad;
}

const meta = (page: Page, label: string) => page.locator("[data-vault-meta] .rr-meta__i").filter({ hasText: label });
const TEAL = "rgb(95, 179, 161)"; // Risk-off assets
const LIME = "rgb(181, 224, 90)"; // Crypto (cyan until Dec 4)

test("/vault from the fund: its figures, holdings by sleeve in each sleeve's hue, the model beside the vault", async ({ page }) => {
  const errors = failOnErrors(page);
  await stub(page);
  await open(page);

  await expect(meta(page, "Status").locator("b")).toHaveText("Pilot");
  await expect(meta(page, "Share price").locator("b")).toHaveText("1.0000 USDC");
  await expect(meta(page, "Net assets").locator("b")).toHaveText("$3.00");
  await expect(page.locator(".vlt__updated").first()).toHaveText("Last updated Nov 26, 2026, 10:00 UTC");
  await expect(page.locator("[data-vault-dormant]")).toBeHidden();
  await expect(page.locator("[data-vault-pilot]")).toContainText("Deposits are capped at 100 USDC each and 1,000 USDC in all.");
  await expect(page.locator("[data-vault-stale]")).toHaveCount(0);

  // No share price history is served: the frame holds, with the one reading.
  await expect(page.locator('[data-vault-chart="performance"] .rm-nodata__h')).toHaveText("Not enough data yet");
  await expect(page.locator('[data-vault-chart="performance"] .rm-nodata__d')).toContainText("1.0000 USDC");

  // Nothing invested yet: all cash, and every weight known.
  await expect(page.locator("[data-vault-cash]")).toBeVisible();
  await expect(page.locator(".vlt__legend li").first()).toContainText("Cash (USDC)100.0%");
  // The sleeves first, each closed, naming what is inside; cash is one row
  // (David, 4 Dec). A sleeve opens to its holdings.
  const groups = page.locator(".vlt__hold .vlt__grp th");
  await expect(groups).toHaveText(["Risk-off assets", "Crypto", "Cash (USDC)"]);
  await expect(page.locator(".vlt__hold .vlt__grp .vlt__inside")).toHaveText(["Aave, Compound, Moonwell", "WETH, cbBTC"]);
  const rows = page.locator(".vlt__hold tr.vlt__sub th");
  await expect(rows.filter({ visible: true })).toHaveCount(0);
  for (const g of await page.locator(".vlt__hold .vlt__pick[aria-expanded]").all()) await g.click();
  await expect(page.locator('.vlt__hold .vlt__pick[aria-expanded="true"]')).toHaveCount(2);
  await expect(rows).toHaveText(["USDC lending", "USDC lending", "USDC lending", "WETH", "cbBTC"]);
  await expect(page.locator(".vlt__hold tr.vlt__sub td:nth-of-type(1)")).toHaveText(["Aave", "Compound", "Moonwell", "In the vault", "In the vault"]);
  // A holding wears its sleeve's hue, a declared series mark; cash is not a sleeve.
  const hues = await page.locator(".vlt__hold tbody tr th i").evaluateAll((els) => els.map((e) => [getComputedStyle(e).backgroundColor, e.getAttribute("data-mark"), e.getBoundingClientRect().width]));
  expect(hues.slice(0, 4).map((h) => h[0])).toEqual([TEAL, TEAL, TEAL, TEAL]);
  expect(hues.slice(4, 7).map((h) => h[0])).toEqual([LIME, LIME, LIME]);
  expect(hues.every((h) => (h[2] as number) > 0)).toBe(true);
  await expect(page.locator(".vlt__hold .vlt__tot td").first()).toHaveText("$3.00");

  // Against the model: the model's targets beside the vault's own and what it
  // holds; no rescaled column (David, 4 Dec).
  const model = page.locator(".vlt__model tbody tr");
  await expect(model.locator("th").first()).toHaveText("Risk-off assets");
  await expect(model.nth(0).locator("td")).toHaveText(["50.0%", "60.0%", "0.0%"]);
  await expect(model.nth(1).locator("td")).toHaveText(["7.0%", "40.0%", "0.0%"]);
  await expect(model.nth(2).locator("td")).toHaveText(["29.0%", "Not held", "Not held"]);
  await expect(page.locator(".vlt__lede")).toHaveText("The vault holds the model's two on-chain sleeves, risk-off assets and crypto, at its own 60 / 40 target.");

  // No rebalances yet: "No data yet", centred, and no line under it (David, 4 Dec).
  await expect(page.locator(".vlt__rb tbody td")).toHaveText("No data yet");
  await expect(page.locator(".vlt__rb tbody td")).toHaveCSS("text-align", "center");

  // The fact sheet reads the fund's caps and fee, and the manifest's addresses.
  await expect(page.locator("#facts dd").filter({ hasText: "0.1%" })).toHaveCount(1);
  await expect(page.locator('#contracts a[href^="https://basescan.org/address/0x"]')).toHaveCount(2);
  // rmUSDC is deprecated (30 Nov 2026): nothing on the page links it.
  await expect(page.locator('section.vlt a[href^="/vault/"]')).toHaveCount(0);
  await expect(page.locator("section.vlt")).not.toContainText("rmUSDC");
  expect(errors).toEqual([]);
});

// Issue 1790: the feed serves each holding's valueUsdc (USDC base units),
// priceUsdc (USDC per whole token) and apyBps (lending only); a null is a
// read that failed, and its cell shows a dash.
test("each holding's Price, Value and APY cells show the served figures, and a dash for null", async ({ page }) => {
  const errors = failOnErrors(page);
  const AT = "2026-11-26T10:00:00.000Z";
  const served = (h: ReturnType<typeof holding>, valueUsdc: string | null, priceUsdc: string | null, apyBps: number | null) =>
    ({ ...h, valueUsdc, priceUsdc, priceAt: AT, apyBps, apyAt: apyBps == null ? null : AT });
  const base = fund().vault.holdings;
  await stub(page, fund({
    navUsdc: "5000000000", idleUsdc: "1000000000", totalShares: "5000000000000000000000000000", navGapUsdc: "0",
    holdings: [
      served({ ...base[0]!, held: "2000000000" }, "2000000000", "1", 513), // Aave
      served({ ...base[1]!, held: "1" }, null, null, null), // Compound: every read failed
      served({ ...base[2]!, held: "1000000000" }, "1000000000", "1", 412), // Moonwell
      served({ ...base[3]!, held: "333333333333333333" }, "1000000000", "3000.061728", null), // WETH
      served(base[4]!, "0", null, null), // cbBTC, none held
    ],
  }));
  await open(page);
  for (const g of await page.locator(".vlt__hold .vlt__pick[aria-expanded]").all()) await g.click();
  const rows = page.locator(".vlt__hold tr.vlt__sub");
  await expect(rows.locator("th")).toHaveText(["USDC lending", "USDC lending", "USDC lending", "WETH", "cbBTC"]);
  const column = (n: number) => rows.locator(`td:nth-of-type(${n})`);
  await expect(column(2)).toHaveText(["5.1%", "–", "4.1%", "", ""]); // Lending APY: none for a token
  await expect(column(4)).toHaveText(["1.00", "–", "1.00", "$3,000.06", "–"]); // Price
  await expect(column(5)).toHaveText(["$2,000.00", "–", "$1,000.00", "$1,000.00", "$0.00"]); // Value (USD)
  // The risk-off sleeve's APY is weighted by value over the lending it can price.
  await expect(page.locator(".vlt__hold .vlt__grp").first().locator("td").nth(1)).toHaveText("4.8%");
  expect(errors).toEqual([]);
});

// The fact sheet, the risks and the legal lines are rows under one Details
// section (David, 4 Dec).
const SECTIONS = ["performance", "holdings", "history", "rebalances", "model-portfolio", "details"];

test("the flow feature off (production today): a calm empty page, every block framed, and the fund never asked for", async ({ page }) => {
  const errors = failOnErrors(page);
  await stub(page, "dormant");
  let fundReads = 0;
  page.on("request", (r) => { if (r.url().includes("/api/public/flow/vault")) fundReads++; });
  await open(page);

  await expect(page.locator("[data-vault-dormant]")).toContainText("No figures yet.");
  await expect(page.locator("[data-vault-dormant] a")).toHaveAttribute("href", /^https:\/\/basescan\.org\/address\/0x/);
  // Not an outage: no warning, no Try again.
  await expect(page.locator("[data-vault-stale]")).toHaveCount(0);
  await expect(page.locator("section.vlt").getByRole("button", { name: "Try again" })).toHaveCount(0);
  await expect(page.locator("section.vlt")).not.toContainText("could not be read");
  for (const label of ["Status", "Share price", "Net assets", "Remaining capacity"]) await expect(meta(page, label).locator("b")).toHaveText("–");
  await expect(page.locator('[data-vault-chart="performance"] .rm-nodata__h')).toHaveText("No data yet");
  await expect(page.locator('[data-vault-chart="performance"] .rm-nodata__d')).toHaveText("Shares are priced in USDC at each hourly batch.");
  await expect(page.locator('[data-vault-chart="history"] .rm-nodata__h')).toHaveText("No data yet");
  await expect(page.locator(".vlt__ring .rm-nodata__h")).toHaveText("No data yet");
  await expect(page.locator("[data-vault-holdings-line]")).toHaveText("Risk-off assets are lent on Aave, Compound and Moonwell; crypto is held as WETH and cbBTC.");
  await expect(page.locator(".vlt__rb tbody td .rm-nodata__h")).toHaveText("No data yet");
  // The model's own targets still read; nothing of the vault is invented.
  await expect(page.locator(".vlt__model tbody tr").nth(0).locator("td")).toHaveText(["50.0%", "–", "–"]);
  expect(await page.locator("section.vlt .rr-sec").evaluateAll((els) => els.map((e) => e.id))).toEqual(SECTIONS);
  expect(fundReads).toBe(0);
  expect(errors).toEqual([]);
});

test("a failed read says so once per block, and Try again reads the fund again", async ({ page }) => {
  const errors = failOnErrors(page);
  await stub(page, "down");
  let reads = 0;
  page.on("request", (r) => { if (r.url().includes("/api/public/flow/vault")) reads++; });
  await open(page);

  await expect(page.locator("[data-vault-stale]")).toContainText("Not current");
  await expect(page.locator("[data-vault-stale]")).toContainText("The vault's figures could not be read.");
  await expect(page.locator("[data-vault-dormant]")).toBeHidden();
  for (const label of ["Status", "Share price", "Net assets", "Remaining capacity"]) await expect(meta(page, label).locator("b")).toHaveText("–");
  await expect(page.locator('[data-vault-chart="performance"] .rm-nodata__h')).toHaveText("No data available");
  // Holdings states it once, beside the ring; the ring and table hold their frames.
  await expect(page.locator("#holdings")).toContainText("could not be read");
  expect((await page.locator("#holdings").innerText()).match(/could not be read/g)).toHaveLength(1);
  await expect(page.locator(".vlt__ring .rm-nodata__h")).toHaveText("No data available");
  await expect(page.locator(".vlt__hold tbody td.vlt__none")).toHaveText("–");
  expect(await page.locator("section.vlt .rr-sec").evaluateAll((els) => els.map((e) => e.id))).toEqual(SECTIONS);

  const before = reads;
  await page.locator("[data-vault-stale] .rr-btn").click();
  await expect.poll(() => reads).toBeGreaterThan(before);
  expect(errors).toEqual([]);
});

test("a fund payload the page cannot read is a failed read, not figures", async ({ page }) => {
  await stub(page, { schemaVersion: 1, indexedThrough: null, vault: { navUsdc: "n/a" } });
  await open(page);
  await expect(page.locator("[data-vault-stale]")).toContainText("could not be read");
  await expect(meta(page, "Net assets").locator("b")).toHaveText("–");
});

test("stops and staleness name themselves: deposits stopped, the vault full, an index gone stale", async ({ page }) => {
  await stub(page, fund({ depositsStopped: true }));
  await open(page);
  await expect(meta(page, "Status").locator(".rm-sphase")).toHaveText("Deposits stopped");
  await expect(page.locator("[data-vault-stop]")).toContainText("Redemptions still work.");
  await expect(page.locator("[data-vault-pilot]")).toHaveCount(0);

  await page.unrouteAll();
  await stub(page, fund({ roomAtLastGoodNavUsdc: "0" }), "stale");
  await open(page);
  await expect(meta(page, "Status").locator(".rm-sphase")).toHaveText("Vault full");
  await expect(page.locator("[data-vault-stop]")).toContainText("at its 1,000 USDC cap");
  await expect(page.locator("[data-vault-stale]")).toContainText("The figures are from Nov 26, 2026, 10:00 UTC.");
});

test("every tooltip opens whole, first column included, in two lines at most", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await stub(page);
  await open(page);
  expect(await badTips(page)).toEqual([]);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("nothing overflows the page; the wide tables scroll inside their box", async ({ page }) => {
    await stub(page);
    await open(page);
    await expect(page.locator(".vlt__hold tbody tr").first()).toBeVisible();
    const widths = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      wraps: [...document.querySelectorAll(".vlt .rr-tablewrap")].map((w) => ({ table: w.querySelector("table")!.className, scrolls: w.scrollWidth > w.clientWidth })),
    }));
    expect(widths.page).toBe(0);
    // The holdings and model tables scroll in their box; the empty rebalances
    // table fits, so its fact line reads whole, and so does the FAQ's table of
    // what protects the money.
    expect(widths.wraps.map((w) => [/vlt__(hold|model|rb|protect)/.exec(w.table)![1], w.scrolls])).toEqual([["hold", true], ["rb", false], ["model", true], ["protect", false]]);
    // No swarm block on the vault page (David, 4 Dec): its sessions are on the swarm's own page.
    await expect(page.locator("#swarm")).toHaveCount(0);
    // The lede ends above the hero art, which drops below the text.
    const [lede, art] = await Promise.all([page.locator(".vlt .a2-hero__lede").boundingBox(), page.locator(".vlt .a2-hero__viz").boundingBox()]);
    expect(art!.y).toBeGreaterThanOrEqual(lede!.y + lede!.height);
    expect(await badTips(page)).toEqual([]);
  });
});

// The history (#1788, PROVISIONAL shape, read only in lib/vault-history.js)
// and rebalances (#1789, as GET /api/public/flow/vault/rebalances serves
// them): the share price and return chart, the figures from it, holdings over
// time by sleeve under the regime, and each rebalance, newest first.
test("with a history and rebalances: the charts draw, the figures fill, and each rebalance is listed", async ({ page }) => {
  const errors = failOnErrors(page);
  await stub(page);
  const days = Array.from({ length: 60 }, (_, i) => {
    const date = new Date(Date.UTC(2026, 8, 1) + i * 86_400_000).toISOString().slice(0, 10);
    const crypto = i < 40 ? 0.4 : 0.12;
    return { date, price: 1 + i / 1000, nav: 1000, weights: { "0": Math.round((1 - crypto) * 4000), "1": Math.round((1 - crypto) * 3400), "2": Math.round((1 - crypto) * 2600), "3": Math.round(crypto * 5000), "4": Math.round(crypto * 5000) - 20, idle: 20 } };
  });
  await page.route("**/api/public/flow/vault/history", (route) => route.fulfill(json({ schemaVersion: 1, days })));
  await page.route("**/api/dashboards/regime-snapshots**", (route) => route.fulfill(json({ history: days.map((d, i) => ({ date: d.date, regime: i < 40 ? "neutral" : "risk_off" })) })));
  await page.route("**/api/public/flow/vault/rebalances", (route) => route.fulfill(json(REBALANCES)));
  await open(page);
  // Performance: a line, round axis values, the figures from the price.
  await expect(page.locator('[data-vault-chart="performance"] polyline')).not.toHaveCount(0);
  await expect(page.locator("#performance .rr-area__y span").first()).toHaveText(/^\d\.\d{2}$/);
  await expect(page.locator("#performance .vlt__nums dd").first()).toHaveText(/^\+\d+\.\d%$/);
  await page.locator("#performance .rm-chip", { hasText: "Return" }).click();
  await expect(page.locator('[data-vault-chart="performance"] .rr-k')).toHaveText("Return, net of fees");
  // Holdings over time: three sleeves stacked, and the regime lane over them.
  await expect(page.locator('[data-vault-chart="history"] polygon[data-mark="series"]')).toHaveCount(3);
  await expect(page.locator("#history .vlt__lane i")).toHaveCount(2);
  await expect(page.locator("#history .vlt__lgreg")).toHaveText(["Risk-off", "Neutral"]);
  // Rebalances, newest first.
  const rows = page.locator(".vlt__rb tbody tr");
  await expect(rows).toHaveCount(3);
  await expect(rows.first().locator(".vlt__rbst")).toHaveText("Open");
  await expect(rows.nth(1).locator("a.vlt__tx")).toHaveAttribute("href", `https://basescan.org/tx/0x${"a".repeat(64)}`);
  expect(errors).toEqual([]);
});

// Issue 1789: both routes as served. The vault feed's `state` says deposits
// are paused since a block time; the rebalances route lists two settled
// rebalances and an open one, newest first.
const TX = (c: string) => `0x${c.repeat(64)}`;
const REBALANCES = { schemaVersion: 1, indexedThrough: { block: 23950123, hash: TX("d"), time: "2026-11-26T10:00:00.000Z" }, rebalances: [
  { id: `${TX("c")}:0`, openedAt: "2026-10-30T09:00:00.000Z", closedAt: null, status: "open", totalMovedUsdc: null, tradesDone: 1, tradesTotal: 1,
    legs: [{ direction: "from", index: "0", adapter: "0x1ccaa5fd0cd17df9f1e4c278bf372476dd86be55", amountUsdc: "100", txHash: TX("c"), block: 23950100 }], txs: [TX("c")] },
  { id: `${TX("a")}:2`, openedAt: "2026-10-11T14:00:00.000Z", closedAt: "2026-10-11T14:00:00.000Z", status: "settled", totalMovedUsdc: "500", tradesDone: 2, tradesTotal: 2,
    legs: [
      { direction: "from", index: "0", adapter: "0x1ccaa5fd0cd17df9f1e4c278bf372476dd86be55", amountUsdc: "250", txHash: TX("a"), block: 23940000 },
      { direction: "to", index: "1", adapter: "0x1420381b3bf85a669a9be73bc5ec14c76a73ca24", amountUsdc: "250", txHash: TX("a"), block: 23940000 },
    ], txs: [TX("a")] },
  { id: `${TX("b")}:1`, openedAt: "2026-10-01T08:00:00.000Z", closedAt: "2026-10-01T08:00:00.000Z", status: "settled", totalMovedUsdc: "300", tradesDone: 1, tradesTotal: 1,
    legs: [{ direction: "to", index: "2", adapter: "0x74d61d7417a47bd4f15ea7338383c86527bda065", amountUsdc: "300", txHash: TX("b"), block: 23930000 }], txs: [TX("b")] },
] };
const PAUSED_STATE = {
  depositsPaused: true, depositsPausedUntil: "0", depositsPausedSince: "2026-11-25T08:30:00.000Z", depositsPausedSinceReason: null,
  rebalancePaused: null, rebalancePausedReason: "not exposed by the fund", driftBandBps: null, driftBandReason: "not exposed by the fund",
};
test("served rebalances list newest first with the open one marked, and paused deposits show their banner", async ({ page }) => {
  const errors = failOnErrors(page);
  await stub(page, { ...fund(), state: PAUSED_STATE });
  await page.route("**/api/public/flow/vault/rebalances", (route) => route.fulfill(json(REBALANCES)));
  await open(page);
  await expect(meta(page, "Status").locator(".rm-sphase")).toHaveText("Deposits paused");
  await expect(page.locator("[data-vault-stop]")).toContainText("Deposits are paused");
  await expect(page.locator("[data-vault-stop]")).toContainText("since Nov 25, 2026, 08:30 UTC");
  const rows = page.locator(".vlt__rb tbody tr");
  await expect(rows).toHaveCount(3);
  await expect(rows.locator(".vlt__rbid")).toHaveText(["#3", "#2", "#1"]);
  await expect(rows.locator(".vlt__rbst")).toHaveText(["Open", "Settled", "Settled"]);
  await expect(rows.first().locator("td.q")).toHaveText("1 of 1");
  await expect(rows.nth(1).locator("a.vlt__tx")).toHaveAttribute("href", `https://basescan.org/tx/${TX("a")}`);
  await expect(rows.nth(2).locator("a.vlt__tx")).toHaveAttribute("href", `https://basescan.org/tx/${TX("b")}`);
  expect(errors).toEqual([]);
});
