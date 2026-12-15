// Render spec for /model-portfolio (RM-224): the page about the TARGETS.
//
// It reads the allocation DTO (the targets in force and their asOf) and the
// allocation subject's published sessions (the swarm recommendation, the judge's
// calls, the regime), and nothing else: the house book (wallet-balances /
// wallet-sleeves, RM-103) is asserted absent as a REQUEST, and the vaults
// moved to /vault. Every API read is stubbed here; the session archive index
// (Inception) is the shipped static file.
//
// Assertions are on the RENDERED page: text and computed styles.
import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { expectReachable, navigate } from "./navigation.ts";

// lib/chart-theme.js CATEGORICAL, as the browser reports it, written out so a
// silent palette edit shows up here as a failing render.
const CATEGORICAL_RGB = [
  "rgb(16, 185, 129)", "rgb(181, 224, 90)", "rgb(232, 166, 64)", "rgb(155, 123, 240)",
  "rgb(255, 122, 41)", "rgb(95, 179, 161)", "rgb(156, 255, 210)", "rgb(240, 220, 160)",
];
// Sleeve hues by sleeve (lib/session-summary.js BUCKET_HUES).
// Since 4 Dec: US equities violet (emerald sat too close to Risk-off's teal),
// Crypto lime (cyan is the brand's, not a chart's).
const SLEEVE_RGB = ["rgb(95, 179, 161)", "rgb(181, 224, 90)", "rgb(155, 123, 240)", "rgb(240, 220, 160)"];

// The served regime by day (v5), as /api/dashboards/regime-snapshots answers.
const regimeDays = (history: { date: string; regime: string }[]) => ({
  methodology: "v5", latest: history[history.length - 1], history,
});

const vendorScripts = {
  "https://cdn.jsdelivr.net/npm/alpinejs@3.14.9/dist/cdn.min.js": "node_modules/alpinejs/dist/cdn.min.js",
  "https://cdn.jsdelivr.net/npm/chart.js@4.5.1/dist/chart.umd.min.js": "node_modules/chart.js/dist/chart.umd.min.js",
  "https://cdn.jsdelivr.net/npm/p5@1.11.2/lib/p5.min.js": "node_modules/p5/lib/p5.min.js",
};

// The allocation DTO as production serves it (30 Nov 2026).
const framework = () => ({
  strategy: [
    { label: "Conservative DeFi Yield", targetPct: 50 },
    { label: "Protocol Tokens", targetPct: 7 },
    { label: "Real World Assets", targetPct: 29 },
    { label: "Hard Assets", targetPct: 14 },
  ],
  buckets: [
    { key: "defi-yield", label: "Conservative DeFi Yield", items: [{ label: "Aave", targetPct: 25 }, { label: "Morpho", targetPct: 25 }, { label: "Compound", targetPct: 25 }, { label: "Sky", targetPct: 25 }] },
    { key: "protocol-tokens", label: "Protocol Tokens", items: [{ label: "BTC", targetPct: 50 }, { label: "ETH", targetPct: 50 }] },
    { key: "rwa", label: "Real World Assets", items: [{ label: "SPY", targetPct: 100 }] },
    { key: "hard-assets", label: "Hard Assets", items: [{ label: "Gold", targetPct: 100 }] },
  ],
  asOf: "2026-11-04",
  // The record of applied target changes (#1786), oldest first: 95/5/0/0
  // from 2 Jun, then 50/7/29/14 from 4 Nov, which no session applied.
  changes: [
    { effectiveDate: "2026-06-02", weights: { "defi-yield": 95, "agent-tokens": 5, "protocol-tokens": 0, rwa: 0 }, from: null, signer: "seed", sessionId: null },
    {
      effectiveDate: "2026-11-04",
      weights: { "defi-yield": 50, "protocol-tokens": 7, rwa: 29, "hard-assets": 14 },
      from: { "defi-yield": 95, "agent-tokens": 5, "protocol-tokens": 0, rwa: 0 },
      signer: "migration 0129",
      sessionId: null,
    },
  ] as unknown[],
  source: "live",
  managed: true,
});

// A published allocation session in the list's shape.
function session(date: string, release: "hold" | "safe" | null, regime = "neutral", extra: Record<string, unknown> = {}) {
  return {
    id: `8f0d6c21-4a5e-4a1c-9f2b-7c1de2a4${date.replace(/-/g, "").slice(4)}`,
    date,
    subjectId: "robotmoney-allocation",
    subjectName: "Robot Money Model Portfolio",
    state: "published",
    publishedAt: `${date}T13:07:20.000Z`,
    regimeSummary: { regime },
    swarmRecommendation: {
      type: "bucket_weights",
      quorum: { submitted: 6, active: 9, absent: 3 },
      weights: [
        { bucket: "conservative_defi_yield", weight: 0.54333333 },
        { bucket: "hard_assets", weight: 0.17666667 },
        { bucket: "protocol_tokens", weight: 0.05 },
        { bucket: "real_world_assets", weight: 0.23 },
      ],
      ...(release ? { release_safety: { release, concerns: [], min_takes: 3, take_count: 6 } } : {}),
    },
    referenceAllocation: { asof: "2026-11-04", buckets: [
      { id: "conservative_defi_yield", target_weight: 0.5 }, { id: "protocol_tokens", target_weight: 0.07 },
      { id: "real_world_assets", target_weight: 0.29 }, { id: "hard_assets", target_weight: 0.14 },
    ] },
    ...extra,
  };
}
// The brief before 4 Nov: 95/5/0/0 as of 2 Jun, Small Cap Tokens included.
const OLD_REF = { asof: "2026-06-02", buckets: [
  { id: "conservative_defi_yield", target_weight: 0.95 }, { id: "agent_tokens", target_weight: 0.05 },
  { id: "protocol_tokens", target_weight: 0 }, { id: "real_world_assets", target_weight: 0 },
] };
// Newest first: Hold on the latest, Update on 18, 21 and 22 Nov and on 30 Oct,
// none of them followed by a change; the old brief from 13 Jun to 31 Oct.
const sessions = () => [
  session("2026-11-29", "hold"),
  session("2026-11-22", "safe"),
  session("2026-11-21", "safe"),
  session("2026-11-20", "hold", "risk_off"),
  session("2026-11-18", "safe", "risk_off"),
  session("2026-11-07", null, "risk_off"),
  session("2026-10-31", "hold", "risk_off", { referenceAllocation: OLD_REF }),
  session("2026-10-30", "safe", "risk_off", { referenceAllocation: OLD_REF }),
  session("2026-06-13", "hold", "risk_off", { referenceAllocation: OLD_REF }),
];

// The fixtures run to 2 Dec 2026, and the page's ranges (1M, 3M) count back from today:
// the page reads them on a fixed day, so a test cannot change with the calendar.
export const TODAY = new Date("2026-12-03T12:00:00Z");

async function stub(page: Page, { dto, rows, track }: { dto?: unknown | null; rows?: unknown[] | null; track?: unknown } = {}) {
  await page.clock.setFixedTime(TODAY);
  for (const [url, file] of Object.entries(vendorScripts)) {
    await page.route(url, (route) => route.fulfill({ path: join(process.cwd(), file), contentType: "application/javascript" }));
  }
  const json = (payload: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });
  await page.route("**/api/dashboards/allocation", (route) =>
    (dto === null ? route.fulfill({ status: 503, body: "down" }) : route.fulfill(json(dto ?? framework()))));
  await page.route("**/api/swarm/sessions**", (route) => {
    if (rows === null) return route.fulfill({ status: 503, body: "down" });
    // A session's record, for the views its recommendation counts: six with
    // weights and one without, which the count leaves out (RM-225 round 4).
    const id = new URL(route.request().url()).pathname.split("/api/swarm/sessions/")[1];
    if (id) {
      const takes = [...Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, memberId: `m${i}`, memberName: `Analyst ${i}`, weights: [{ bucket: "conservative_defi_yield", weight: 0.5 }] })),
        { id: "t6", memberId: "m6", memberName: "Analyst 6", weights: null }];
      return route.fulfill(json({ session: (rows ?? sessions()).find((s) => (s as { id?: string }).id === id) ?? null, takes }));
    }
    return route.fulfill(json({ sessions: rows ?? sessions(), nextCursor: null }));
  });
  // The regime feed too, or the page reads the live stack's: an answer that
  // names no methodology is not used, so the latest session's regime stands.
  // A test that serves a v5 regime routes it after this, and its route wins.
  await page.route("**/api/dashboards/regime-snapshots**", (route) => route.fulfill(json({})));
  // The paper track record (#1812): served only when a test gives one.
  await page.route("**/api/swarm/subjects/*/track-record", (route) =>
    (track === undefined ? route.fulfill({ status: 404, body: "{}" }) : route.fulfill(json(track))));
}

function failOnBrowserErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    // The harness boots by file path; the router's first render 404s on it.
    if (text.includes("views/index.html.html")) return;
    if (text.startsWith("Failed to load resource")) return;
    errors.push(`console: ${text}`);
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.stack || e.message}`));
  return errors;
}

async function open(page: Page) {
  await page.goto("/index.html");
  await navigate(page, "/model-portfolio");
  await expect(page.locator(".mpf__targets tbody tr").first()).toBeVisible();
}

const fact =(page: Page, label: string) => page.locator(".mpf__meta .rr-meta__i").filter({ hasText: label });

test("the page reads the targets and the sessions, never the house book (RM-103)", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  const houseBook: string[] = [];
  await stub(page);
  await page.route("**/api/dashboards/wallet-*", (route) => {
    houseBook.push(route.request().url());
    return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
  await open(page);
  await page.waitForTimeout(300);
  expect(houseBook).toEqual([]);
  // The vaults are /vault's: no section here, one card that links there.
  await expect(page.locator("#vaults, #vault")).toHaveCount(0);
  const vault = page.locator(".mpf__way").filter({ has: page.locator('a[href="/vault"]') });
  await expect(vault).toContainText("Robot Money Vault");
  // Ways to use it are buttons: the vault's the primary, the API's the outlined one.
  await expect(vault.locator("a.btn-primary")).toHaveText("View the vault →");
  await expect(page.locator('#use a.mpf__cta--line[href="/docs/investment-swarm/api-reference"]')).toHaveText("Read the API docs →");
  await expect(page.locator("section.mpf")).not.toContainText("AUM");
  expect(errors).toEqual([]);
});

test("the targets table sets the swarm recommendation against the targets in force", async ({ page }) => {
  await stub(page);
  await open(page);
  const rows = page.locator(".mpf__targets tbody tr");
  await expect(rows.locator("th .rr-x__pick")).toHaveText(["Risk-off assets", "Crypto", "US equities", "Gold"]);
  // No Assets column: a sleeve's holdings open under its row (David, 11 Dec).
  await expect(rows.locator("td.mpf__holds")).toHaveCount(0);
  const col = (i: number) => rows.locator(`td:nth-of-type(${i})`);
  await expect(col(1)).toHaveText(["50.0%", "7.0%", "29.0%", "14.0%"]);
  // The recommendation's change against the current weights beside it (9 Dec).
  await expect(col(2)).toHaveText(["54.3% +4.3%", "5.0% −2.0%", "23.0% −6.0%", "17.7% +3.7%"]);
  // A sleeve's name holds one line.
  const heights = await rows.locator("th .rr-x__pick").evaluateAll((els) => els.map((e) => e.getClientRects().length));
  expect(heights).toEqual([1, 1, 1, 1]);
  await expect(page.locator(".mpf__targets tfoot")).toContainText("100.0%");
  await expect(page.locator(".mpf__targets thead th")).toHaveText(["Sleeve", /^Current/, /^Swarm recommendation/]);

  // Each sleeve wears its own hue, square: an identity, not a reading.
  const swatches = await rows.locator("th i").evaluateAll((els) => els.map((e) => {
    const cs = getComputedStyle(e);
    const r = e.getBoundingClientRect();
    return { bg: cs.backgroundColor, radius: cs.borderRadius, w: Math.round(r.width) };
  }));
  expect(swatches.map((s) => s.bg)).toEqual(SLEEVE_RGB);
  for (const s of swatches) { expect(s.w).toBeGreaterThan(5); expect(s.radius).toBe("0px"); }

  // The definitions are the header words' own tips, two lines at most.
  const tip = page.locator(".mpf__targets thead .rm-tip").filter({ hasText: "Current weights" });
  await tip.locator(".rm-tip__btn").hover();
  // One sentence per column, as every page words it (lib/column-tips.js).
  await expect(tip.locator(".rm-tip__bub")).toHaveText(/^The weights in force/);
  await expect(page.locator(".mpf__targets thead .rm-tip__bub").nth(1)).toHaveText(
    "The mean of the six signed views' weights from the session of Nov 29, 2026, sleeve by sleeve. Each view counts the same.");

  // Under the table only the way to every session: the facts strip and the
  // history already carry the advice, so no sentence narrates it (David, 2 Dec).
  // The ring moves as the home page's: its arcs draw in, and a sleeve in
  // focus in the table holds its colour while the rest recede, the ring's
  // centre naming it (David, 4 Dec).
  const ring = page.locator(".mpf__ring");
  await expect(ring.locator('circle[data-mark="series"]').first()).toHaveCSS("animation-name", "mpf-arc");
  await expect(ring.locator("figcaption")).toHaveText(/^\s*$/);
  await rows.nth(2).hover();
  await expect(ring).toHaveClass(/is-hot/);
  await expect(ring.locator("figcaption")).toHaveText(/29\.0%\s*US equities/);
  await expect(ring.locator("circle.is-muted")).toHaveCount(3);
  await expect(rows.nth(0)).toHaveClass(/is-dim/);
  await page.mouse.move(0, 0);
  await expect(ring.locator("figcaption")).toHaveText(/^\s*$/);
  await expect(ring.locator("circle.is-muted")).toHaveCount(0);

  await expect(page.locator("#targets .mpf__more a")).toHaveText("See all sessions");
  await expect(page.locator("#targets .mpf__more a")).toHaveAttribute("href", "/swarm/subjects/robotmoney-allocation");
  await expect(page.locator("#targets")).not.toContainText("none was applied");
});

test("the facts strip reads the latest session, its advice and its regime", async ({ page }) => {
  await stub(page);
  await open(page);
  await expect(fact(page, "Last weights change").locator("b")).toHaveText("Nov 4, 2026");
  // The strip carries the date; the section heads do not repeat it.
  await expect(page.locator("#targets .rr-sec__aside, #performance .rr-sec__aside")).toHaveCount(0);
  await expect(fact(page, "Latest session").locator("a")).toHaveText("Nov 29, 2026");
  const badge = fact(page, "Judge advised").locator(".rr-advice-badge");
  await expect(badge).toHaveText("Hold");
  await badge.hover();
  await expect(fact(page, "Judge advised").locator(".rm-tip__bub")).toHaveText("Update: adopt the swarm recommendation as the weights. Hold: keep the weights in force.");
  await expect(fact(page, "Regime").locator("a")).toHaveText("Neutral");
  // A reading is a round dot.
  const dot = await fact(page, "Regime").locator("i").evaluate((e) => [getComputedStyle(e).borderRadius, e.getBoundingClientRect().width]);
  expect(dot[0]).toBe("50%");
  expect(dot[1]).toBeGreaterThan(4);
  // The day the first targets on record took effect: where the history starts.
  await expect(fact(page, "Inception").locator("b")).toHaveText("Jun 2, 2026");
});

test("target history steps between the changes the served record holds, with the judge's advice over it", async ({ page }) => {
  await stub(page);
  await page.route("**/api/dashboards/regime-snapshots**", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify(regimeDays([
      { date: "2026-06-01", regime: "neutral" }, { date: "2026-11-03", regime: "risk_on" },
      { date: "2026-11-04", regime: "risk_off" }, { date: "2026-12-02", regime: "risk_off" },
    ])),
  }));
  await open(page);
  const hist = page.locator("#history");
  // It opens on the last month (David, 4 Dec); the walk-through below reads the whole record.
  await expect(hist.locator('.rm-chip[aria-pressed="true"]')).toHaveText("1M");
  await hist.locator(".rm-chip", { hasText: "Since inception" }).click();
  // The record starts 2 Jun, before the first session (5 Jun): the whole life.
  await expect(hist.locator(".rm-chip")).toHaveText(["1M", "3M", "Since inception"]);
  // One band per sleeve the record holds, Small Cap Tokens in its own hue.
  await expect(hist.locator('.rr-area__svg polygon[data-mark="series"]')).toHaveCount(5);
  // The sleeves are named under the chart; the judge's advice over it, with its lane.
  await expect(hist.locator(".rr-area__legend:not(.mpf__advlegend) li")).toHaveText([
    "Risk-off assets", "Small Cap Tokens", "Crypto", "US equities", "Gold",
  ]);
  // The advice by its own name, nothing more (David, 4 Dec).
  await expect(hist.locator(".mpf__advlegend li")).toHaveText(["Update", "Hold", "No judgement"]);
  const [legendTop, laneTop, plotTop] = await Promise.all([".mpf__advlegend", ".mpf__advlane", ".rr-area__plot"].map((sel) => hist.locator(sel).evaluate((e) => e.getBoundingClientRect().top)));
  expect(legendTop).toBeLessThan(laneTop);
  expect(laneTop).toBeLessThan(plotTop);
  // The judge's advice is a lane of round points over the chart, one a
  // session day: Update in Beacon, Hold in grey.
  await expect(hist.locator(".mpf__advlane .mpf__adv.is-update")).toHaveCount(4);
  await expect(hist.locator(".mpf__adv.is-applied")).toHaveCount(0);
  await expect(hist.locator(".mpf__advlane .mpf__adv.is-hold").first()).toBeAttached();
  const dot = await hist.locator(".mpf__advlane .mpf__adv.is-update").first().evaluate((e) => {
    const cs = getComputedStyle(e); const r = e.getBoundingClientRect();
    return { bg: cs.backgroundColor, w: r.width, radius: cs.borderRadius };
  });
  // Update's point is the advice chip's dot (C1, 9 Dec 2026): orange is loss.
  expect(dot.bg).toBe("rgb(0, 229, 255)");
  expect(dot.w).toBeLessThanOrEqual(12);
  expect(dot.radius).toBe("50%");
  await expect(hist.locator(".rr-area__legend .rm-tip")).toHaveCount(0);

  // Each change is a date tab with a rule through the bands. No change opens
  // under its row (David, 9 Dec 2026): a tab or a row marks the change, and
  // the row's day links to the session that applied it, when one did.
  const marks = hist.locator(".mpf__mark");
  await expect(marks).toHaveText(["Jun 2", "Nov 4"]);
  await expect(hist.locator('.mpf__mark[aria-pressed="true"]')).toHaveCount(0);
  await expect(page.locator(".mpf__chg, .mpf__detailrow, .mpf__rowpick")).toHaveCount(0);
  const nov4 = hist.locator(".mpf__changes tr.mpf__chgrow").filter({ hasText: "Nov 4, 2026" });
  await expect(nov4.locator("td.q")).toHaveText(["50.0%", "–", "7.0%", "29.0%", "14.0%"]);
  // Set by migration 0129, not by a session: nothing to link to.
  await expect(nov4.locator("th a")).toHaveCount(0);
  await nov4.locator("td").first().click();
  await expect(nov4).toHaveClass(/is-on/);
  await expect(marks.nth(1)).toHaveAttribute("aria-pressed", "true");
  await expect(hist.locator(".mpf__rule.is-on")).toHaveCount(1);
  // A second click lets it go.
  await nov4.locator("td").first().click();
  await expect(nov4).not.toHaveClass(/is-on/);

  // The readout under the pointer: the day, the targets in force, the advice.
  const plot = hist.locator(".rr-area__plot");
  const box = (await plot.boundingBox())!;
  await plot.hover({ position: { x: box.width * 0.02, y: box.height / 2 } });
  await expect(hist.locator(".mpf__tip")).toContainText("Risk-off assets");
  await expect(hist.locator(".mpf__tip li")).toHaveText([/Risk-off assets\s*95\.0%/, /Small Cap Tokens\s*5\.0%/]);
  await page.mouse.move(0, 0);
  await expect(hist.locator(".mpf__tip")).toHaveCount(0);

  // Arrow keys on the plot mark the latest change, then step: the row they
  // mark is the change's (none opens under it, David, 9 Dec 2026).
  const on = hist.locator(".mpf__changes tr.mpf__chgrow.is-on");
  await plot.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(on).toContainText("Nov 4, 2026");
  await page.keyboard.press("ArrowLeft");
  await expect(on).toContainText("Jun 2, 2026");
  await page.keyboard.press("ArrowRight");
  await expect(on).toContainText("Nov 4, 2026");
  // Escape lets it go.
  await page.keyboard.press("Escape");
  await expect(on).toHaveCount(0);
  // A date tab marks its change in the table.
  await marks.nth(0).click();
  await expect(on).toHaveCount(1);
  await expect(on).toContainText("Jun 2, 2026");
  await plot.focus();
  await page.keyboard.press("Escape");
  await expect(on).toHaveCount(0);

  // A range opens on the targets in force at its start.
  await hist.locator(".rm-chip", { hasText: "1M" }).click();
  await expect(marks).toHaveCount(1);
  await expect(hist.locator(".rr-area__x span").first()).not.toHaveText("Jun 2");

  // Target changes: newest first, real "from" weights, a closed sleeve in its
  // own column. Largest change and First session are gone (David, 4 Dec).
  // A change's regime is the one its session recorded, never /regime's
  // reading of the day today (RM-235): neither change here was made by a
  // session, so there is no Regime column.
  const rows = hist.locator(".mpf__changes tbody tr");
  await expect(hist.locator(".mpf__changes thead th")).toHaveText([
    "In force from", "Signed by", "Risk-off assets", "Small Cap Tokens", "Crypto", "US equities", "Gold",
  ]);
  await expect(rows).toHaveText([
    /Nov 4, 2026\s*Migration 0129\s*50\.0%\s*–\s*7\.0%\s*29\.0%\s*14\.0%\s*$/,
    /Jun 2, 2026\s*Seed\s*95\.0%\s*5\.0%\s*0\.0%\s*0\.0%\s*–\s*$/,
  ]);
});

test("a change a session made shows the regime that session recorded, whatever /regime reads for the day now", async ({ page }) => {
  const made = session("2026-11-03", "safe", "risk_off", { swarmRecommendation: {
    type: "bucket_weights",
    quorum: { submitted: 6, active: 9, absent: 3 },
    weights: [
      { bucket: "conservative_defi_yield", weight: 0.5 }, { bucket: "protocol_tokens", weight: 0.07 },
      { bucket: "real_world_assets", weight: 0.29 }, { bucket: "hard_assets", weight: 0.14 },
    ],
    release_safety: { release: "safe", concerns: [], min_takes: 3, take_count: 6 },
  } });
  const rows = [...sessions().filter((x) => x.date > "2026-11-03"), made, ...sessions().filter((x) => x.date < "2026-11-03")];
  // The record names the session that applied the 4 Nov change (#1786).
  const dto = framework();
  dto.changes = [dto.changes[0], { ...(dto.changes[1] as object), signer: "swarm-update", sessionId: made.id }];
  await stub(page, { dto, rows });
  // /regime now reads the day Neutral: the session's own Risk-off stands.
  await page.route("**/api/dashboards/regime-snapshots**", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify(regimeDays([{ date: "2026-06-01", regime: "neutral" }, { date: "2026-11-03", regime: "neutral" }])),
  }));
  await open(page);
  const hist = page.locator("#history");
  await expect(hist.locator(".mpf__changes thead th").last()).toHaveText(/^Regime/);
  const nov4 = hist.locator(".mpf__changes tr.mpf__chgrow").filter({ hasText: "Nov 4, 2026" });
  await expect(nov4.locator(".mpf__regcell")).toHaveText("Risk-off");
  // A change no session made has no regime to show.
  await expect(hist.locator(".mpf__changes tr.mpf__chgrow").filter({ hasText: "Jun 2, 2026" }).locator(".mpf__regcell")).toHaveText("–");
  // A regime is a reading: a round dot in its regime's hue.
  const regDot = await nov4.locator(".mpf__regcell i").evaluate((e) => [getComputedStyle(e).borderRadius, getComputedStyle(e).backgroundColor]);
  expect(regDot).toEqual(["50%", "rgb(255, 122, 41)"]);
});

test("performance keeps its frame with no series, and its line rules hold", async ({ page }) => {
  await stub(page);
  await open(page);
  const perf = page.locator("#performance");
  await expect(perf.locator(".rm-nodata .rm-nodata__h")).toHaveText("No data yet");
  await expect(perf.locator(".rm-nodata .rr-empty__t")).toHaveText("Weights in force since Nov 4, 2026");
  const frame = await perf.locator(".rm-nodata").boundingBox();
  expect(frame!.height).toBeGreaterThan(250);
  await expect(perf.locator("tbody td")).toHaveText(Array(12).fill("–"));
  await expect(perf.locator(".mpf__backtest a")).toHaveAttribute("href", "/optimizers");
  // One range only: no chip row.
  await expect(perf.locator(".rm-chips")).toBeHidden();

  // With no series the lines cannot be switched (the rules themselves are
  // unit-tested in model-portfolio.test.ts).
  const line = (k: string) => perf.locator(`.mpf__lgbtn[data-line="${k}"]`);
  for (const k of ["model", "sp500", "tbills"]) {
    await expect(line(k)).toHaveAttribute("aria-disabled", "true");
    await line(k).click({ force: true });
    await expect(line(k)).toHaveAttribute("aria-pressed", "true");
  }
  const label = await line("tbills").evaluate((b) => b.getBoundingClientRect().height);
  expect(label).toBeLessThan(50);
});

test("performance draws the targets in force against the two benchmarks, from what the track record serves", async ({ page }) => {
  const days = 40;
  const series = (end: number) => Array.from({ length: days }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 4 + i)).toISOString().slice(0, 10), value: +(100 + (end - 100) * (i / (days - 1))).toFixed(2) }));
  const track = {
    subjectId: "robotmoney-allocation", start: "2026-11-04", asof: "2026-12-13", methodVersion: "track-record-v1", costBps: 10, base: 100, rebalanceFrequency: "daily", portfolios: [],
    targetsInForce: { asof: "2026-12-13", methodVersion: "track-record-v1", values: series(104.2), cumulativeReturn: 0.042, annualisedVolatility: 0.113, maxDrawdown: -0.021, sharpe: 1.37, turnover: 0.2, rebalances: 3,
      returns: { oneMonth: 0.031, threeMonths: null, sinceStart: 0.042 }, targets: [] },
    benchmarks: {
      sp500: { values: series(102.5), returns: { oneMonth: 0.019, threeMonths: null, sinceStart: 0.025 } },
      tbills: { values: series(100.4), returns: { oneMonth: 0, threeMonths: null, sinceStart: 0.004 } },
    },
  };
  const errors = failOnBrowserErrors(page);
  await stub(page, { track });
  await open(page);
  const perf = page.locator("#performance");
  await expect(perf.locator(".rr-area__svg polyline")).toHaveCount(3);
  await expect(perf.locator(".rm-nodata")).toHaveCount(0);
  await expect(perf.locator("thead th.q")).toHaveText(["1 month", "3 months", "Since Nov 4"]);
  await expect(perf.locator('tr[data-perf="model"] td')).toHaveText(["+3.1%", "–", "+4.2%"]);
  await expect(perf.locator('tr[data-perf="sp500"] td')).toHaveText(["+1.9%", "–", "+2.5%"]);
  // A window that is exactly 0 is a figure, a null window is a dash.
  await expect(perf.locator('tr[data-perf="tbills"] td')).toHaveText(["0.0%", "–", "+0.4%"]);
  await expect(perf.locator("[data-risk] td")).toHaveText(["11.3%", "−2.1%", "1.37"]);
  // A line switched off leaves the chart; the model's stays.
  await perf.locator('.mpf__lgbtn[data-line="sp500"]').click();
  await expect(perf.locator(".rr-area__svg polyline")).toHaveCount(2);
  await perf.locator('.mpf__lgbtn[data-line="model"]').click({ force: true });
  await expect(perf.locator(".rr-area__svg polyline")).toHaveCount(2);
  expect(errors).toEqual([]);
});

test("with no v5 regime served, the latest session's regime is read; targets newer than the brief are stated", async ({ page }) => {
  const rows = sessions().map((s) => ({ ...s, regimeSummary: { regime: "risk_off" } }));
  rows[0] = session("2026-11-29", "hold", "risk_off", {
    referenceAllocation: { asof: "2026-06-02", buckets: [{ id: "conservative_defi_yield", target_weight: 0.95 }, { id: "agent_tokens", target_weight: 0.05 }] },
  });
  await stub(page, { rows });
  await open(page);
  await expect(page.locator(".mpf__changed .mpf__status")).toHaveText("The weights changed on Nov 4, 2026.");
  await expect(page.locator(".mpf__changed tbody tr").first()).toHaveText(/Risk-off assets\s*95\.0%\s*50\.0%\s*−45\.0%/);
  // The Change column draws the signed strip, as every comparison table does.
  await expect(page.locator(".mpf__changed thead th")).toHaveText(["Sleeve", "Before", "After", "Change"]);
  await expect(page.locator(".mpf__changed tbody tr").first().locator(".rm-dcell .alp__mv")).toHaveClass(/\bdown\b/);
  await expect(page.locator(".mpf__meta .rr-meta__i").filter({ hasText: "Regime" })).toContainText("Risk-off");
  // No sentence above the table restates the regime (David, 2 Dec).
  await expect(page.locator("#targets")).not.toContainText("sets 5% in risk-on assets");
});

test("today's regime comes from the regime API when it names v5, and sets the risk-on share", async ({ page }) => {
  await stub(page);
  await page.route("**/api/dashboards/regime-snapshots**", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ methodology: "v5", latest: { date: "2026-12-02", regime: "risk_on" } }),
  }));
  await open(page);
  await expect(page.locator(".mpf__meta .rr-meta__i").filter({ hasText: "Regime" })).toContainText("Risk-on");
  // The shares are one line of step 1; today's regime is the strip's (David, 4 Dec).
  await expect(page.locator("#how")).toContainText("Risk-off puts 5% in risk-on assets, Neutral 50%, Risk-on 95%.");
  await expect(page.locator("#how .mpf__ladder")).toHaveCount(0);
});

test("a regime answer that names no methodology (v4) is not used", async ({ page }) => {
  await stub(page);
  await page.route("**/api/dashboards/regime-snapshots**", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ latest: { date: "2026-12-02", regime: "risk_on" } }),
  }));
  await open(page);
  // The latest session's regime (the stub's: neutral) stands, not the v4 label.
  await expect(page.locator(".mpf__meta .rr-meta__i").filter({ hasText: "Regime" })).not.toContainText("Risk-on");
});

test("nothing ever loaded: the targets block says so, with Try again", async ({ page }) => {
  await stub(page, { dto: null, rows: null });
  await page.goto("/index.html");
  await page.evaluate(() => localStorage.removeItem("rm.model-portfolio.v1"));
  await navigate(page, "/model-portfolio");
  const empty = page.locator("#targets .rm-nodata");
  await expect(empty).toContainText("No data available");
  await expect(empty).toContainText("The model portfolio could not be loaded");
  await expect(empty.locator(".rr-btn")).toHaveText("Try again");
  // Every block keeps its frame.
  await expect(page.locator("#history .rm-nodata")).toBeVisible();
  await expect(page.locator("#performance .rm-nodata")).toBeVisible();
});

test("the latest data unavailable: the last good data stays, with Try again", async ({ page }) => {
  await stub(page);
  await open(page);
  await page.unrouteAll();
  await stub(page, { dto: null, rows: null });
  await navigate(page, "/");
  await navigate(page, "/model-portfolio");
  const note = page.locator(".mpf__status--row");
  await expect(note).toContainText("The latest data could not be loaded. Showing the update of Nov 29, 2026, 13:07 UTC.");
  await expect(page.locator(".mpf__targets tbody tr")).toHaveCount(4);
  await page.unrouteAll();
  await stub(page);
  await note.locator(".rr-btn").click();
  await expect(note).toHaveCount(0);
});

test("the sessions down: the history and the changes still read the served record (#1786)", async ({ page }) => {
  await stub(page, { rows: null });
  await page.goto("/index.html");
  await page.evaluate(() => localStorage.removeItem("rm.model-portfolio.v1"));
  await navigate(page, "/model-portfolio");
  await expect(page.locator(".mpf__targets tbody tr").first()).toBeVisible();
  await expect(page.locator(".mpf__status--row")).toContainText("The latest data could not be loaded.");
  const hist = page.locator("#history");
  await hist.locator(".rm-chip", { hasText: "Since inception" }).click();
  await expect(hist.locator(".mpf__mark")).toHaveText(["Jun 2", "Nov 4"]);
  await expect(hist.locator(".mpf__changes tbody tr")).toHaveCount(2);
  await expect(fact(page, "Inception").locator("b")).toHaveText("Jun 2, 2026");
});

test("no record served: history and changes say so, never a record derived from the briefs (#1786)", async ({ page }) => {
  await stub(page, { dto: { ...framework(), changes: [] } });
  await page.goto("/index.html");
  await page.evaluate(() => localStorage.removeItem("rm.model-portfolio.v1"));
  await navigate(page, "/model-portfolio");
  await expect(page.locator(".mpf__targets tbody tr").first()).toBeVisible();
  const hist = page.locator("#history");
  await expect(hist.locator(".rm-nodata")).toContainText("The target history could not be loaded");
  await expect(hist.locator(".rm-nodata .rr-btn")).toHaveText("Try again");
  await expect(hist.locator(".mpf__mark")).toHaveCount(0);
  await expect(hist.locator(".mpf__changes tbody tr")).toHaveText(["The changes could not be loaded"]);
  await expect(page.locator("section.mpf")).not.toContainText("First targets");
  await expect(fact(page, "Inception").locator("b")).toHaveText("–");
});

test("a two-entry record: the history, the change rows, the markers and the date in force show both, with their signers (#1786)", async ({ page }) => {
  const sessionId = "8f0d6c21-4a5e-4a1c-9f2b-7c1de2a41201";
  const dto = {
    ...framework(),
    asOf: "2026-12-01",
    strategy: [
      { label: "Conservative DeFi Yield", targetPct: 55 },
      { label: "Protocol Tokens", targetPct: 7 },
      { label: "Real World Assets", targetPct: 29 },
      { label: "Hard Assets", targetPct: 9 },
    ],
    changes: [
      { effectiveDate: "2026-11-04", weights: { "defi-yield": 50, "protocol-tokens": 7, rwa: 29, "hard-assets": 14 }, from: null, signer: "migration 0129", sessionId: null },
      {
        effectiveDate: "2026-12-01",
        weights: { "defi-yield": 55, "protocol-tokens": 7, rwa: 29, "hard-assets": 9 },
        from: { "defi-yield": 50, "protocol-tokens": 7, rwa: 29, "hard-assets": 14 },
        signer: "swarm-update",
        sessionId,
      },
    ],
  };
  await stub(page, { dto });
  await open(page);
  const hist = page.locator("#history");
  // Under a month long, the record shows whole: one range, already picked.
  await expect(hist.locator('.rm-chip[aria-pressed="true"]')).toHaveText("Since inception");
  // The target history: two steps, one band per sleeve held.
  await expect(hist.locator('.rr-area__svg polygon[data-mark="series"]')).toHaveCount(4);
  // The markers: one a change, each naming who signed it.
  const marks = hist.locator(".mpf__mark");
  await expect(marks).toHaveText(["Nov 4", "Dec 1"]);
  await expect(marks.nth(0)).toHaveAttribute("aria-label", "Targets set Nov 4, 2026, signed by Migration 0129");
  await expect(marks.nth(1)).toHaveAttribute("aria-label", "Targets changed Dec 1, 2026, signed by Swarm Update");
  // The change rows, newest first, each with its signer; the one a session
  // applied links to that session.
  const rows = hist.locator(".mpf__changes tbody tr.mpf__chgrow");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Dec 1, 2026");
  await expect(rows.nth(0).locator("td.mpf__signer")).toHaveText("Swarm Update");
  await expect(rows.nth(0).locator("th a")).toHaveAttribute("href", `/swarm/sessions/${sessionId}`);
  await expect(rows.nth(1)).toContainText("Nov 4, 2026");
  await expect(rows.nth(1).locator("td.mpf__signer")).toHaveText("Migration 0129");
  await expect(rows.nth(1).locator("th a")).toHaveCount(0);
  // The targets in force since the record's latest change.
  await expect(fact(page, "Last weights change").locator("b, a").first()).toHaveText("Dec 1, 2026");
  await expect(page.locator(".mpf__perfempty .rr-empty__t")).toHaveText("Weights in force since Dec 1, 2026");
  await expect(fact(page, "Inception").locator("b")).toHaveText("Nov 4, 2026");
});

test("arrow keys on a marker move the selection and the focus together", async ({ page }) => {
  await stub(page);
  await open(page);
  await page.locator("#history .rm-chip", { hasText: "Since inception" }).click();
  const marks = page.locator("#history .mpf__mark");
  // One tab stop for the group: the selected tab, else the latest.
  await expect(marks.nth(1)).toHaveAttribute("tabindex", "0");
  await expect(marks.nth(0)).toHaveAttribute("tabindex", "-1");
  await marks.nth(1).focus();
  await page.keyboard.press("ArrowLeft");
  await expect(marks.nth(0)).toBeFocused();
  await expect(marks.nth(0)).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".mpf__changes tr.mpf__chgrow.is-on")).toContainText("Jun 2, 2026");
  await page.keyboard.press("ArrowRight");
  await expect(marks.nth(1)).toBeFocused();
  await expect(page.locator(".mpf__changes tr.mpf__chgrow.is-on")).toContainText("Nov 4, 2026");
});

test("how the weights are set: the regime, an optimizer, then the swarm and the judge", async ({ page }) => {
  await stub(page);
  await open(page);
  const how = page.locator("#how");
  await expect(how.locator("h3")).toHaveText([
    "The regime sets the risk-on share", "An optimizer splits it", "The swarm recommends, the judge advises",
  ]);
  await expect(how).toContainText("first trading day of each month");
  await expect(how.locator('a[href="/regime"]')).toHaveText("See the regime");
  await expect(how.locator('a[href="/optimizers"]')).toHaveText("See the optimizers");
  await expect(page.locator(".a2-hero__lede")).toContainText("an optimizer splits it");
  // No step narrates a signer: the model portfolio's targets move on Update (#1813).
  await expect(how).not.toContainText("signers");
  // The optimizers are a step of the process, not a way to use the portfolio.
  await expect(page.locator('#use .mpf__way[href="/optimizers"]')).toHaveCount(0);
});

test("the rendered page keeps the Beam/Pool/Beacon covenant", async ({ page }) => {
  await stub(page);
  await open(page);
  const findings = await page.evaluate((CATEGORICAL: string[]) => {
    const CYAN = ["rgb(0, 229, 255)", "rgb(0, 184, 212)"];
    const BEACON = "rgb(255, 122, 41)";
    const out: string[] = [];
    const root = document.querySelector("section.mpf")!;
    for (const el of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
      const cs = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      const tag = `${el.tagName.toLowerCase()}.${String((el.className as any)?.baseVal ?? el.className).split(" ")[0]}`;
      // The empty chart's ghost is a CSS mask, not a picture.
      if (cs.backgroundImage !== "none" && !el.matches(".rm-nodata")) out.push(`background-image on ${tag}`);
      if (cs.boxShadow !== "none") out.push(`box-shadow on ${tag}`);
      const own = Array.from(el.childNodes).filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent || "").join("").trim();
      const letters = (own.match(/[A-Za-z]/g) || []).length;
      if (CYAN.includes(cs.color) && /[0-9]/.test(own) && letters <= 2) out.push(`cyan on a figure in ${tag}: "${own}"`);
      // Hold wears Beacon as type in its badge (flagged in the RM-224 handoff, not changed).
      if (cs.color === BEACON && own.length > 2 && !el.closest(".rr-advice-badge")) out.push(`beacon as type on ${tag}`);
      if (el.getAttribute("data-mark") === "series") {
        const fill = cs.backgroundColor !== "rgba(0, 0, 0, 0)" ? cs.backgroundColor : cs.fill && cs.fill !== "none" ? cs.fill : cs.stroke;
        if (!CATEGORICAL.includes(fill)) out.push(`series mark off-palette on ${tag}: ${fill}`);
        continue;
      }
      if (CYAN.includes(cs.backgroundColor) && box.width * box.height > 200) out.push(`cyan mass on ${tag}`);
      if (cs.backgroundColor === BEACON && (box.width > 12 || box.height > 12)) out.push(`beacon larger than a point on ${tag}`);
      if (cs.fill && (CYAN.includes(cs.fill) || cs.fill === BEACON) && box.width * box.height > 200) out.push(`cyan/beacon fill on ${tag}`);
    }
    // The hero: cyan is a line there, never an area.
    for (const el of Array.from(root.querySelectorAll<SVGElement>(".a2-hero__viz *"))) {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (CYAN.includes(cs.fill) && r.width * r.height > 200) out.push(`cyan area in the hero: ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    return out;
  }, CATEGORICAL_RGB);
  expect(findings).toEqual([]);
});

test("important information opens with room under its button, one point a row", async ({ page }) => {
  await stub(page);
  await open(page);
  const info = page.locator("#info");
  await info.locator(".rr-disc__btn").click();
  await expect(info.locator(".mpf__info-list dt")).toHaveText(["Information only", "Performance", "Backtests", "AI agents", "Risk of loss", "Third-party data"]);
  const gap = await info.evaluate((el) => {
    const btn = el.querySelector(".rr-disc__btn")!.getBoundingClientRect();
    const first = el.querySelector(".mpf__info-list dt")!.getBoundingClientRect();
    return first.top - btn.bottom;
  });
  expect(gap).toBeGreaterThanOrEqual(10);
});

test("the page carries no em dash in its own copy", async ({ page }) => {
  await stub(page);
  await open(page);
  // "—" alone is the site's null glyph in a cell; only runs of prose are checked.
  const offenders = await page.evaluate(() => {
    const bad: string[] = [];
    const walker = document.createTreeWalker(document.querySelector("section.mpf")!, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = (node.textContent || "").trim();
      if (text.length > 3 && text.includes("—")) bad.push(text.slice(0, 80));
    }
    return bad;
  });
  expect(offenders).toEqual([]);
});

test("on a phone a sleeve is its name alone, its holdings open under its row, and nothing scrolls sideways", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await stub(page);
  await open(page);
  // No holdings line under the name: they open under the row (David, 11 Dec).
  await expect(page.locator(".mpf__targets .mpf__holds, .mpf__targets .mpf__holds-sm")).toHaveCount(0);
  // No stepping buttons and no change opened under a row (David, 9 Dec
  // 2026): the table fits its column.
  await expect(page.locator(".mpf__step")).toHaveCount(0);
  await expect(page.locator("#history .mpf__changes thead th:visible")).toHaveText(["In force from", "Signed by"]);
  const tableOverflow = await page.locator("#history .mpf__block > .rr-tablewrap").evaluate((e) => e.scrollWidth - e.clientWidth);
  expect(tableOverflow).toBeLessThanOrEqual(1);
  for (const wrap of await page.locator(".mpf .rr-tablewrap:visible").all()) await expectReachable(wrap);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  expect(errors).toEqual([]);
});

// The swarm pages' phone rules, carried to the reference: at 360 its table
// fits the 312px column, where it ran 8px past it and cut "Difference" and
// the last column's "%".
test("at 360px the targets table fits its column, every heading and figure whole", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await stub(page);
  await open(page);
  const wrap = page.locator("#targets .rr-tablewrap");
  const fit = await wrap.evaluate((el) => ({ tw: el.querySelector("table")!.getBoundingClientRect().width, cw: el.clientWidth, sw: el.scrollWidth }));
  expect(fit.tw, "the table fits its box").toBeLessThanOrEqual(fit.cw + 0.5);
  expect(fit.sw, "nothing to scroll").toBeLessThanOrEqual(fit.cw);
  await expectReachable(wrap);
  await expect(page.locator(".mpf__targets thead th:visible")).toHaveText(["Sleeve", /^Current/, /^Swarm recommendation/]);
  // The last column's figures end inside the box, their "%" with them.
  const ends = await page.locator(".mpf__targets tbody td:last-child .alp__mv").evaluateAll((els, right) => els.map((e) => e.getBoundingClientRect().right <= (right as number) + 0.5),
    await wrap.evaluate((el) => el.getBoundingClientRect().right));
  expect(ends).toEqual([true, true, true, true]);
});

// The table is the keyboard's way into the ring, as on the member page: Tab
// visits each sleeve, focus names it in the ring's centre, Enter keeps it and
// Escape lets it go.
test("the keyboard reaches each sleeve: focus names it in the ring, Enter keeps it, Escape lets it go", async ({ page }) => {
  await stub(page);
  await open(page);
  const rows = page.locator(".mpf__targets tbody tr");
  const picks = rows.locator("th .rr-x__pick");
  await expect(picks).toHaveCount(4);
  await expect(picks.first()).toHaveAttribute("type", "button");
  const caption = page.locator(".mpf__ring figcaption");
  await page.locator(".mpf__targets thead .rm-tip__btn").last().focus();
  const named = [/50\.0%\s*Risk-off assets/, /7\.0%\s*Crypto/, /29\.0%\s*US equities/, /14\.0%\s*Gold/];
  for (const [i, name] of named.entries()) {
    await page.keyboard.press("Tab");
    await expect(picks.nth(i)).toBeFocused();
    await expect(caption).toHaveText(name);
    await expect(rows.nth(i)).toHaveClass(/is-hot/);
  }
  await page.keyboard.press("Shift+Tab");
  await expect(picks.nth(2)).toBeFocused();
  await expect(caption).toHaveText(named[2]);
  // Enter opens what the sleeve holds, under its row, in its colour (David,
  // 9 Dec 2026), as every explorer does; Escape closes it.
  await page.keyboard.press("Enter");
  await expect(picks.nth(2)).toHaveAttribute("aria-expanded", "true");
  await expect(picks.nth(0)).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".mpf__targets .rr-x__group.is-open .rr-x__sub")).toHaveText([/^\s*SPY\s*29\.0%/]);
  await expect(caption).toHaveText(named[2]);
  await page.keyboard.press("Escape");
  await expect(picks.nth(2)).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".mpf__targets .rr-x__group.is-open")).toHaveCount(0);
  await expect(caption).toHaveText(/^\s*$/);
});
