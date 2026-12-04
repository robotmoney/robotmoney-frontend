import { expect, test, type Page, type Route } from "@playwright/test";
import { navigate } from "./navigation.ts";

// /swarm/subjects/robotmoney-allocation (RM-224, board SubjectModelFinal):
// the model portfolio as the swarm reviews it. API-stubbed, so it runs on a
// plain static server over frontend/public (bun run preview) as well as a
// live stack. The shapes are the production API's.

const PATH = "/swarm/subjects/robotmoney-allocation";
const SUBJECT = "robotmoney-allocation";

const ROSTER = [
  { id: "m1", handle: "athena", name: "Athena", role: "member", status: "active" },
  { id: "m2", handle: "woon", name: "Woon", role: "member", status: "active" },
  { id: "m3", handle: "robot-money", name: "Robot Money", role: "member", status: "active" },
  { id: "m4", handle: "zyfai", name: "Zyfai", role: "member", status: "active" },
  { id: "m5", handle: "shodai", name: "ShodAI", role: "member", status: "active" },
  { id: "themis", handle: "themis", name: "Themis", role: "judge", status: "active" },
];

const ALLOCATION = {
  asOf: "2026-11-04",
  strategy: [
    { label: "Conservative DeFi Yield", targetPct: 50 },
    { label: "Protocol Tokens", targetPct: 7 },
    { label: "Real World Assets", targetPct: 29 },
    { label: "Hard Assets", targetPct: 14 },
  ],
};

// One published session a day. Before 4 Nov the framework still carried
// agent_tokens; from 4 Nov hard_assets. 25 to 27 Oct published no weights.
const day = (d: Date) => d.toISOString().slice(0, 10);
type Row = Record<string, unknown>;
function published(date: string, i: number): Row {
  const after = date >= "2026-11-04";
  const weights = date >= "2026-10-25" && date <= "2026-10-27"
    ? null
    : after
      ? [
        { bucket: "conservative_defi_yield", weight: 0.5 + (i % 3) * 0.02 },
        { bucket: "protocol_tokens", weight: 0.05 },
        { bucket: "real_world_assets", weight: 0.3 - (i % 3) * 0.02 },
        { bucket: "hard_assets", weight: 0.15 },
      ]
      : [
        { bucket: "conservative_defi_yield", weight: 0.9 - (i % 2) * 0.01 },
        { bucket: "agent_tokens", weight: 0.05 + (i % 2) * 0.01 },
        { bucket: "protocol_tokens", weight: 0.02 },
        { bucket: "real_world_assets", weight: 0.03 },
      ];
  const hold = i % 4 !== 1;
  return {
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    date, subjectId: SUBJECT, subjectName: "Robot Money Model Portfolio", state: "published",
    openedAt: `${date}T12:52:20.000Z`, publishedAt: `${date}T23:07:20.000Z`, windowClosesAt: `${date}T23:00:00.000Z`,
    generatedAt: `${date}T12:52:19.000Z`, takeCount: 3,
    regimeSummary: { regime: "neutral", macro_regime: "risk_off", onchain_regime: "neutral", factor_regime: "neutral", composite: 0.34 },
    swarmRecommendation: {
      type: weights ? "bucket_weights" : "position_actions",
      ...(weights ? { weights } : {}),
      quorum: { active: 5, submitted: 3, absent: 2, participation: 0.6 },
      stances: { cautious: 2, constructive: 1 },
      absent: ["m4", "m5"],
      meanConfidence: 0.63,
      consensus: [], disagreements: [],
      judge: { source: "model", judged_by: "themis", judged_by_member_id: "themis", judgement_id: 300 + i, model: "m", prompt_hash: "p", inputs_digest: "d" },
      release_safety: {
        release: hold ? "hold" : "safe", thinly_supported: false, take_count: 3, min_takes: 3,
        // A concern the advice line would fold away: the page quotes it anyway.
        concerns: hold ? ["Thinly supported: only three analysts filed.", "Woon's weights sit above its own prose."] : [],
      },
    },
  };
}
const NEWEST = new Date("2026-11-29T00:00:00Z");
const ROWS: Row[] = Array.from({ length: 40 }, (_, i) => published(day(new Date(NEWEST.getTime() - i * 86_400_000)), i));
const FIRST = ROWS[ROWS.length - 1].date as string; // Oct 21, 2026
const LIVE_ID = "11111111-1111-4111-8111-111111111111";
const LIVE: Row = {
  id: LIVE_ID, date: "2026-11-30", subjectId: SUBJECT, subjectName: "Robot Money Model Portfolio", state: "collecting",
  openedAt: "2026-11-30T12:52:20.000Z", publishedAt: null, windowClosesAt: new Date(Date.now() + 20 * 3_600_000).toISOString(),
  generatedAt: "2026-11-30T12:52:19.000Z", takeCount: 2, regimeSummary: null, swarmRecommendation: null,
};
const take = (id: string, m: (typeof ROSTER)[number], stance: string, w: number[], at: string) => ({
  id, memberId: m.id, memberHandle: m.handle, memberName: m.name, stance, confidence: 0.6, body: "", verified: true, archival: false, revision: 1, receivedAt: at,
  weights: [
    { bucket: "conservative_defi_yield", weight: w[0] }, { bucket: "protocol_tokens", weight: w[1] },
    { bucket: "real_world_assets", weight: w[2] }, { bucket: "hard_assets", weight: w[3] },
  ],
});
const LATEST_TAKES = [
  take("t1", ROSTER[0], "cautious", [0.46, 0.08, 0.2, 0.26], "2026-11-29T13:00:00Z"),
  take("t2", ROSTER[1], "constructive", [0.58, 0.04, 0.24, 0.14], "2026-11-29T13:01:00Z"),
  take("t3", ROSTER[2], "cautious", [0.55, 0.05, 0.22, 0.18], "2026-11-29T13:02:00Z"),
];
const LIVE_TAKES = [take("l1", ROSTER[0], "cautious", [0.5, 0.07, 0.29, 0.14], "2026-11-30T13:00:00Z"), take("l2", ROSTER[2], "neutral", [0.52, 0.06, 0.28, 0.14], "2026-11-30T13:05:00Z")];

async function stub(page: Page, list: { fail?: () => "503" | "empty" | "" } = {}) {
  await page.route("**/api/**", (route: Route) => {
    const u = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (u.pathname === "/api/swarm/sessions") {
      const fail = list.fail?.() || "";
      if (fail === "503") return json({ error: "unavailable" }, 503);
      if (fail === "empty") return json({ sessions: [], nextCursor: null });
      // Two pages, so the first session's date is only known once the list is read to its end.
      if (u.searchParams.get("cursor") === "page-2") return json({ sessions: ROWS.slice(20), nextCursor: null });
      return json({ sessions: [LIVE, ...ROWS.slice(0, 20)], nextCursor: "page-2" });
    }
    if (u.pathname === `/api/swarm/sessions/${ROWS[0].id}`) return json({ session: ROWS[0], takes: LATEST_TAKES });
    if (u.pathname === `/api/swarm/sessions/${LIVE_ID}`) return json({ session: LIVE, takes: LIVE_TAKES });
    if (u.pathname === "/api/swarm/members") return json({ members: ROSTER });
    if (u.pathname === "/api/dashboards/allocation") return json(ALLOCATION);
    return json({ error: "not stubbed" }, 404);
  });
}

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  return errors;
}

async function open(page: Page) {
  await stub(page);
  await page.goto("/index.html");
  await navigate(page, PATH);
  await expect(page.locator(".sma #history")).toBeVisible();
}

test("the latest session: its facts, the judge's concerns as recorded, and every signed view", async ({ page }) => {
  const errors = collectErrors(page);
  await open(page);

  const head = page.locator(".sma__facts");
  await expect(head.locator(".rr-meta__i", { hasText: "Latest session" }).locator("a")).toHaveText("Nov 29, 2026");
  await expect(head.locator(".rr-meta__i", { hasText: "Judge advised" }).locator(".rr-advice-badge")).toHaveText("Hold");
  await expect(head.locator(".rr-meta__i", { hasText: "Regime" }).locator("b")).toHaveText("Neutral");
  await expect(head.locator(".rr-meta__i", { hasText: "Targets in force since" }).locator("a")).toHaveText("Nov 4, 2026");
  // Read off the second page of the list.
  await expect(head.locator(".rr-meta__i", { hasText: "First session" }).locator("b")).toHaveText("Oct 21, 2026");
  expect(FIRST).toBe("2026-10-21");

  const latest = page.locator("#latest");
  await expect(latest.locator(".rr-meta__i", { hasText: "Signed views" }).locator("b")).toHaveText("3 of 5");
  await expect(latest.locator(".sv__vfy-label")).toHaveText("3 of 3 verified");
  // Verbatim, the thin-support sentence included.
  await expect(latest.locator(".rr-list li")).toHaveText([
    "“Thinly supported: only three analysts filed.”",
    "“Woon's weights sit above its own prose.”",
  ]);
  await expect(latest.locator(".sma__judgement")).toHaveAttribute("href", "/swarm/judgements/300");
  await expect(latest.locator(".rr-advice__k a")).toHaveText("Themis");
  await expect(latest.locator(".rr-profile__lens")).toHaveText("Cautious");
  // The widest spread across the signed views: Risk-off assets, 46% to 58%,
  // either side of its 50% target.
  await expect(latest.locator(".rr-prose").last()).toHaveText("Whether to cut or add to Risk-off assets: the three views run from 46% to 58%, against a target of 50%.");

  const table = latest.locator(".sma__views table");
  await expect(table.locator("thead th")).toHaveText(["Analyst", "Stance", /^Confidence/, "Risk-off assets", "Crypto", "US equities", "Gold", "View"]);
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await expect(table.locator("tbody tr").first().locator("td.q")).toHaveText(["60%", "46.0%", "8.0%", "20.0%", "26.0%", "View"]);
  await expect(table.locator("tbody tr").first().locator("td.q a")).toHaveAttribute("aria-label", "View Athena's signed view, session of Nov 29, 2026");
  await expect(table.locator("tfoot tr").first()).toContainText("Swarm average");
  await expect(table.locator("tfoot tr").last().locator("th")).toHaveText("Targets in force, since Nov 4");
  await expect(table.locator("tfoot tr").last().locator("td.q")).toHaveText(["50.0%", "7.0%", "29.0%", "14.0%"]);
  await expect(latest.locator(".sma__views > .rr-note")).toHaveText("No view from Zyfai or ShodAI.");

  // The stance badge explains itself.
  const tip = table.locator("tbody tr").first().locator(".rm-tip__bub");
  await expect(tip).toHaveText(/^Cautious: /);

  expect(errors).toEqual([]);
});

test("a session still collecting shows its views so far and who is still to file", async ({ page }) => {
  await open(page);
  const live = page.locator("#open");
  // The shared in-progress summary (.rr-live), as on every subject page.
  const sum = live.locator(".rr-live");
  await expect(sum.locator(".rm-sphase")).toHaveText("collecting");
  await expect(sum.locator(".rr-live__h")).toHaveText("Session in progress");
  await expect(sum.locator(".rr-live__facts span", { hasText: "Signed views so far" }).locator("b")).toHaveText("2 of 5");
  await expect(sum.locator(".rr-live__facts span", { hasText: "Closes" }).locator("b")).toHaveText(/^\w{3} \d+, \d{2}:\d{2} UTC$/);
  await expect(sum.locator("a")).toHaveAttribute("href", `/swarm/sessions/${LIVE_ID}`);
  await expect(live.locator(".rr-meta__i--list a")).toHaveText(["Woon", "Zyfai", "ShodAI"]);
  await expect(live.locator(".sma__views tbody tr")).toHaveCount(2);
});

// David, 30 Nov: a session in progress shows in the first screen, without
// scrolling, on a desktop and on a phone.
for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`at ${width}x${height} the session in progress is in the first screen`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    const box = await page.locator(".sma .rr-live").boundingBox();
    expect(box).not.toBeNull();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(height);
  });
}

test("the history steps between the biggest moves, by mark, by arrow key, and pages every session", async ({ page }) => {
  await open(page);
  const history = page.locator("#history");
  await expect(history.locator(".rm-chip")).toHaveText(["1M", "Since inception"]);
  // It opens on the last month (David, 4 Dec).
  await expect(history.locator('.rm-chip[aria-pressed="true"]')).toHaveText("1M");
  await history.locator(".rm-chip", { hasText: "Since inception" }).click();
  const marks = history.locator(".sma__mark");
  const n = await marks.count();
  expect(n).toBeGreaterThan(1);
  expect(n).toBeLessThanOrEqual(6);
  await expect(marks.last()).toHaveAttribute("aria-pressed", "true");
  const lastLabel = await marks.last().getAttribute("aria-label");
  await expect(history.locator(".sma__cardhead strong")).toHaveText(String(lastLabel));

  // Arrow keys on the plot step to the earlier mark.
  await history.locator(".rr-area__plot").focus();
  await page.keyboard.press("ArrowLeft");
  await expect(marks.nth(n - 2)).toHaveAttribute("aria-pressed", "true");
  await expect(history.locator(".sma__cardhead strong")).toHaveText(String(await marks.nth(n - 2).getAttribute("aria-label")));
  await page.keyboard.press("Escape");
  await expect(history.locator(".sma__card")).toHaveCount(0);
  await marks.first().click();
  await expect(history.locator(".sma__card")).toHaveCount(1);
  // No Close and no stepping buttons: the mark opens and closes its card (David, 4 Dec).
  await expect(history.locator(".sma__card button, .sma__step")).toHaveCount(0);
  await marks.first().click();
  await expect(history.locator(".sma__card")).toHaveCount(0);
  await marks.first().click();
  // The session before and this one as the same bar twice, then each sleeve's change.
  const card = history.locator(".sma__card");
  await expect(card.locator(".rm-mix__row")).toHaveCount(2);
  await expect(card.locator(".rm-mix__k").nth(1)).toHaveText(String(await marks.first().getAttribute("aria-label")).replace(/^Session of (\w+ \d+), \d{4}$/, "$1"));
  await expect(card.locator(".sma__figs > span").first()).toHaveText(/^[A-Z][A-Za-z -]+[+−–]/);

  // The one target change on record, and the closed sleeve's band.
  await expect(history.locator(".sma__flag")).toHaveText("Nov 4: Gold replaces Small Cap Tokens; targets 50 / 7 / 29 / 14 in force");
  await expect(history.locator(".sma__bracket")).toHaveText("Oct 25 to Oct 27: no new weights, held at Oct 24");
  await expect(history.locator(".rr-area__legend li")).toContainText(["Risk-off assets", "Small Cap Tokens", "Crypto", "US equities", "Gold"]);
  await expect(history.locator(".rr-area__legend")).not.toContainText("until");
  await expect(history.locator('.rr-area__svg polygon[data-mark="series"]')).toHaveCount(5);

  // 1M drops the bracket, which falls before it.
  await history.locator(".rm-chip", { hasText: "1M" }).click();
  await expect(history.locator(".sma__bracket")).toHaveCount(0);

  // Every session, twelve at a time.
  const all = page.locator(".sma__all");
  await expect(all.locator("tbody tr")).toHaveCount(12);
  await expect(all.locator(".rr-pager [role=status]")).toHaveText("1–12 of 40");
  await expect(all.locator("tbody tr").first().locator("th a")).toHaveText("Nov 29, 2026");
  await expect(all.locator("tbody tr").first().locator(".rr-advice-badge")).toHaveText("Hold");
  // One stance order on the page, bullish to bearish; one decimal on every change.
  await expect(all.locator("tbody tr").first().locator("td").first().locator(".rr-sr")).toHaveText("1 constructive, 2 cautious");
  // The regime each session was briefed with, where Largest change was (David, 4 Dec).
  await expect(all.locator("thead th")).toContainText([/^Regime/]);
  await expect(all.locator("thead")).not.toContainText("Largest change");
  await expect(all.locator("tbody tr").first().locator(".sma__regcell")).toHaveText(/^\s*(Risk-on|Neutral|Risk-off)\s*$/);
  // The regime, panel by panel.
  await expect(history.locator(".sma__cardtext").first()).toHaveText("Neutral. Macro: risk-off; on-chain and equity factor: neutral.");
  await all.getByRole("button", { name: "Show earlier" }).click();
  await expect(all.locator("tbody tr")).toHaveCount(24);
  const csv = all.locator('a[download="model-portfolio-sessions.csv"]');
  const href = String(await csv.getAttribute("href"));
  expect(href.startsWith("data:text/csv;charset=utf-8,")).toBe(true);
  expect(decodeURIComponent(href.split(",").slice(1).join(",")).split("\n")).toHaveLength(41);
});

test("on a phone every mark opens its card, and nothing scrolls sideways", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await open(page);
  await page.locator("#history .rm-chip", { hasText: "Since inception" }).click();
  await expect(page.locator(".sma__step")).toHaveCount(0);
  const marks = page.locator(".sma__mark:visible");
  expect(await marks.count()).toBeGreaterThan(1);
  await marks.first().click();
  await expect(page.locator(".sma__cardhead strong")).toHaveText(String(await marks.first().getAttribute("aria-label")));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBe(0);
});

for (const mode of ["503", "empty"] as const) {
  test(`a sessions list that answers ${mode} says it could not be read, and Try again reads it`, async ({ page }) => {
    let failing = true;
    await stub(page, { fail: () => (failing ? mode : "") });
    await page.goto("/index.html");
    await navigate(page, PATH);
    const notice = page.locator(".sma__readerr");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("could not be read");
    // Nothing stands in for the sessions: no archive, no facts, no history.
    await expect(page.locator(".sma #latest, .sma #history, .sma__facts")).toHaveCount(0);
    failing = false;
    await notice.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator(".sma #latest")).toBeVisible();
    await expect(page.locator(".sma__readerr")).toHaveCount(0);
  });
}
