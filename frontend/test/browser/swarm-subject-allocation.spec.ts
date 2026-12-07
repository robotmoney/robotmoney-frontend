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

async function stub(page: Page, list: { fail?: () => "503" | "empty" | ""; live?: boolean; rows?: Row[] } = {}) {
  const rows = list.rows ?? ROWS;
  await page.route("**/api/**", (route: Route) => {
    const u = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (u.pathname === "/api/swarm/sessions") {
      const fail = list.fail?.() || "";
      if (fail === "503") return json({ error: "unavailable" }, 503);
      if (fail === "empty") return json({ sessions: [], nextCursor: null });
      // Two pages, so the first session's date is only known once the list is read to its end.
      if (u.searchParams.get("cursor") === "page-2") return json({ sessions: rows.slice(20), nextCursor: null });
      return json({ sessions: [...(list.live === false ? [] : [LIVE]), ...rows.slice(0, 20)], nextCursor: "page-2" });
    }
    if (u.pathname === `/api/swarm/sessions/${ROWS[0].id}`) return json({ session: rows[0], takes: LATEST_TAKES });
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

async function open(page: Page, opts: { live?: boolean } = {}) {
  await stub(page, opts);
  await page.goto("/index.html");
  await navigate(page, PATH);
  await expect(page.locator(".sma #history")).toBeVisible();
}

// David, 4 Dec: the page leads with the latest swarm average, the judge's
// call and the signed views, in one section; no second "latest session".
test("the lead: the latest swarm average, the judge's call and every signed view", async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, { live: false });

  const head = page.locator(".sma__facts");
  await expect(head.locator(".rr-meta__i", { hasText: "Regime" }).locator("b")).toHaveText("Neutral");
  await expect(head.locator(".rr-meta__i", { hasText: "Targets in force since" }).locator("a")).toHaveText("Nov 4, 2026");
  // Read off the second page of the list.
  await expect(head.locator(".rr-meta__i", { hasText: "First session" }).locator("b")).toHaveText("Oct 21, 2026");
  expect(FIRST).toBe("2026-10-21");
  await expect(page.locator(".sma__live")).toHaveCount(0);

  const lead = page.locator("#latest");
  await expect(lead.locator("#latest-h")).toHaveText("Swarm average");
  await expect(lead.locator(".rr-sec__aside")).toHaveText("Session of Nov 29, 2026");
  await expect(lead.locator(".sma__ring figcaption span")).toHaveText("Swarm average");
  await expect(lead.locator(".sma__ring")).not.toHaveClass(/is-partial/);
  await expect(lead.locator(".sma__legend li")).toHaveCount(4);

  const call = lead.locator(".sma__call");
  await expect(call.locator(".rr-advice__k a")).toHaveText("Themis");
  await expect(call.locator(".rr-advice-badge")).toHaveText("Hold");
  // The first concern, verbatim.
  await expect(call.locator(".sma__quote")).toHaveText("“Thinly supported: only three analysts filed.”");
  await expect(call.locator(".sma__lean")).toHaveText(/3\/5 analysts filed$/);
  await expect(call.locator(".sma__judgement")).toHaveAttribute("href", "/swarm/judgements/300");

  const table = lead.locator(".sma__views table");
  await expect(lead.locator(".sma__views .rr-subhead__h")).toHaveText("Signed views");
  // Each view's risk-on share and yearly swing sit after its weights (RM-225, 2 Dec).
  await expect(table.locator("thead th")).toHaveText(["Analyst", "Stance", /^Confidence/, "Risk-off assets", "Crypto", "US equities", "Gold", /^Risk-on/, /^Yearly swing/, "View"]);
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await expect(table.locator("tbody tr").first().locator("td.q")).toHaveText(["60%", "46.0%", "8.0%", "20.0%", "26.0%", "54.0%", /^\d+\.\d%$/, "View"]);
  await expect(table.locator("tbody tr").first().locator("td.q a")).toHaveAttribute("aria-label", "View Athena's signed view, session of Nov 29, 2026");
  // One footer row: the swarm average (David, 4 Dec: no targets row).
  await expect(table.locator("tfoot tr")).toHaveCount(1);
  await expect(table.locator("tfoot tr th")).toHaveText("Swarm average");
  // The swarm average's own risk-on share and swing, after its weights.
  await expect(table.locator("tfoot tr td.q")).toHaveText([/^\d+\.\d%$/, /^\d+\.\d%$/, /^\d+\.\d%$/, /^\d+\.\d%$/, /^\d+\.\d%$/, /^\d+\.\d%$/]);
  await expect(lead.locator(".sma__views > .rr-note")).toHaveText("No view from Zyfai or ShodAI.");

  // The stance badge explains itself.
  await expect(table.locator("tbody tr").first().locator(".rm-tip__bub")).toHaveText(/^Cautious: /);

  expect(errors).toEqual([]);
});

// A session the judge never ruled on wears the judges' chip, not plain text.
test("a session with no judgement shows the no-judgement chip, and it explains itself", async ({ page }) => {
  const errors = collectErrors(page);
  const bare = { ...ROWS[0], swarmRecommendation: { ...(ROWS[0].swarmRecommendation as Row), judge: null, release_safety: null } } as Row;
  await stub(page, { live: false, rows: [bare, ...ROWS.slice(1)] });
  await page.goto("/index.html");
  await navigate(page, PATH);
  const call = page.locator("#latest .sma__call");
  const chip = call.locator(".sv__stance-badge.sbj__chip-none");
  await expect(chip).toHaveText("No judgement");
  await expect(call.locator(".rr-advice-badge")).toHaveCount(0);
  await expect(call.locator(".rm-tip__bub")).toHaveText("The judge filed no judgement for this session, so it carries no advice.");
  expect(errors).toEqual([]);
});

test("a session still collecting leads with the live strip, the average so far, and who is still to file", async ({ page }) => {
  const errors = collectErrors(page);
  await open(page);
  const lead = page.locator("#latest");
  // /swarm's one-line live strip, not a banner.
  const strip = lead.locator(".sma__live");
  await expect(strip).toContainText("2/5 signed views filed");
  await expect(strip).toContainText("Window closes in");
  await expect(strip.locator("a")).toHaveAttribute("href", `/swarm/sessions/${LIVE_ID}`);
  // The strip links the session; no date beside the heading to argue with it.
  await expect(lead.locator(".rr-sec__aside")).toHaveCount(0);

  // The ring is the average of the views filed so far, drawn partial.
  await expect(lead.locator(".sma__ring")).toHaveClass(/is-partial/);
  await expect(lead.locator(".sma__ring figcaption span")).toHaveText("So far");
  // The judge's call waits for the window.
  await expect(lead.locator(".sma__call .rr-advice__l")).toHaveText(/^Judge\s*Pending$/);
  await expect(lead.locator(".sma__call .rr-advice-badge")).toHaveCount(0);
  // The seats with no view yet, counted, never named: names wait on #1802 (David, 7 Dec).
  await expect(lead.locator(".sma__still")).toHaveText("3 seats still to file");
  await expect(lead.locator(".sma__still a")).toHaveCount(0);

  await expect(lead.locator(".sma__views .rr-subhead__h")).toHaveText("Signed views so far");
  await expect(lead.locator(".sma__views tbody tr")).toHaveCount(2);
  await expect(lead.locator(".sma__views tfoot tr")).toHaveCount(1);
  await expect(lead.locator(".sma__views tfoot tr th")).toHaveText("Swarm average");
  await expect(lead.locator(".sma__views tfoot tr td.q").first()).toHaveText("51.0%");
  expect(errors).toEqual([]);
});

// David, 30 Nov: a session in progress shows in the first screen, without
// scrolling, on a desktop and on a phone.
for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`at ${width}x${height} the session in progress is in the first screen`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    const box = await page.locator(".sma__live").boundingBox();
    expect(box).not.toBeNull();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(height);
  });
}

test("every session pages twelve at a time, and a row opens its swarm average against the session before", async ({ page }) => {
  await open(page);
  const all = page.locator(".sma__all");
  const rows = all.locator("tr.mpf__chgrow");
  await expect(rows).toHaveCount(12);
  await expect(all.locator(".rr-pager [role=status]")).toHaveText("1–12 of 40");
  await expect(rows.first().locator("th")).toHaveText("Nov 29, 2026");
  await expect(rows.first().locator(".rr-advice-badge")).toHaveText("Hold");
  // Signed views as a count of the seats and a share: dots stop scaling (David, 4 Dec).
  await expect(rows.first().locator("td.sma__part")).toHaveText(/^\s*3\/5\s*60%\s*$/);
  // The regime each session was briefed with, where Largest change was (David, 4 Dec).
  await expect(all.locator("thead th")).toContainText([/^Regime/]);
  await expect(all.locator("thead")).not.toContainText("Largest change");
  await expect(rows.first().locator(".sma__regcell")).toHaveText(/^\s*(Risk-on|Neutral|Risk-off)\s*$/);

  // Nothing open until asked: no card under the chart.
  await expect(page.locator(".sma__chg, .sma__card")).toHaveCount(0);
  const pick = rows.nth(1).locator(".mpf__rowpick");
  await pick.click();
  await expect(pick).toHaveAttribute("aria-expanded", "true");
  const detail = all.locator(".sma__chg:not(.is-folding)");
  await expect(detail).toHaveCount(1);
  await expect(detail).toHaveAttribute("aria-label", "Session of Nov 28, 2026");
  // This session's average solid and first, the session before under it at
  // the comparison's 40%, as /model-portfolio's After and Before; then each
  // sleeve's weight before and after, and its change.
  await expect(detail.locator(".rm-mix__k")).toHaveText(["After", "Before"]);
  await expect(detail.locator(".rm-mix__row").nth(1)).toHaveClass(/rm-mix__row--cmp/);
  await expect(detail.locator(".mpf__chgfigs > span").first()).toHaveText(/^Risk-off assets\s*\d+\.\d% → \d+\.\d%\s*[+−–]/);
  // The session page carries the rest: one link, no regime or view lines.
  await expect(detail.locator(".rr-note")).toHaveCount(0);
  await expect(detail.locator(".sma__detailfoot a")).toHaveText("See full session");
  await expect(detail.locator(".sma__detailfoot a")).toHaveAttribute("href", `/swarm/sessions/${ROWS[1].id}`);
  // A click anywhere on the row closes it again.
  await rows.nth(1).locator("td").first().click();
  await expect(pick).toHaveAttribute("aria-expanded", "false");
  // It folds away, then is gone.
  await expect(all.locator(".sma__chg")).toHaveCount(0);

  await all.getByRole("button", { name: "Show earlier" }).click();
  await expect(rows).toHaveCount(24);
  // The one target change on record, under the row of the first session briefed with it.
  await all.getByRole("button", { name: "Show earlier" }).click();
  await rows.filter({ hasText: "Nov 4, 2026" }).locator(".mpf__rowpick").click();
  await expect(all.locator(".sma__chg:not(.is-folding) .mpf__chgnote")).toHaveText("Gold replaces Small Cap Tokens; targets 50 / 7 / 29 / 14 in force from Nov 4.");
  const csv = all.locator('a[download="model-portfolio-sessions.csv"]');
  const href = String(await csv.getAttribute("href"));
  expect(href.startsWith("data:text/csv;charset=utf-8,")).toBe(true);
  expect(decodeURIComponent(href.split(",").slice(1).join(",")).split("\n")).toHaveLength(41);
});

test("a chart mark opens its session in the table, by click and by arrow key", async ({ page }) => {
  await open(page);
  const history = page.locator("#history");
  await expect(history.locator(".rm-chip")).toHaveText(["1M", "Since inception"]);
  // It opens on the last month (David, 4 Dec).
  await expect(history.locator('.rm-chip[aria-pressed="true"]')).toHaveText("1M");
  await history.locator(".rm-chip", { hasText: "Since inception" }).click();
  const marks = history.locator(".mpf__mark");
  const n = await marks.count();
  expect(n).toBeGreaterThan(1);
  expect(n).toBeLessThanOrEqual(6);
  await expect(history.locator('.mpf__mark[aria-pressed="true"]')).toHaveCount(0);
  // A date tab over each of the biggest moves, as /model-portfolio's changes.
  await expect(marks.first()).toHaveText(/^[A-Z][a-z]{2} \d{1,2}$/);
  await expect(history.locator(".mpf__advlane .mpf__adv")).not.toHaveCount(0);
  const detail = page.locator(".sma__all .sma__chg:not(.is-folding)");

  // Arrow keys on the plot step through the marks, newest first.
  await history.locator(".rr-area__plot").focus();
  await page.keyboard.press("ArrowLeft");
  await expect(marks.last()).toHaveAttribute("aria-pressed", "true");
  await expect(detail).toHaveAttribute("aria-label", String(await marks.last().getAttribute("aria-label")));
  await page.keyboard.press("ArrowLeft");
  await expect(marks.nth(n - 2)).toHaveAttribute("aria-pressed", "true");
  await expect(detail).toHaveAttribute("aria-label", String(await marks.nth(n - 2).getAttribute("aria-label")));
  await page.keyboard.press("Escape");
  await expect(page.locator(".sma__all .sma__chg")).toHaveCount(0);

  // The same mark opens and closes it; the table pages on to an old session.
  await marks.first().click();
  await expect(detail).toHaveAttribute("aria-label", String(await marks.first().getAttribute("aria-label")));
  await expect(detail).toBeInViewport();
  await marks.first().click();
  await expect(page.locator(".sma__all .sma__chg")).toHaveCount(0);

  // The closed sleeve's band; the target change is said under its row, not
  // under the chart (David, 4 Dec).
  await expect(history.locator(".sma__flag")).toHaveCount(0);
  await expect(history.locator(".sma__bracket")).toHaveText("Oct 25 to Oct 27: no new weights, held at Oct 24");
  await expect(history.locator(".rr-area__legend:not(.mpf__advlegend) li")).toContainText(["Risk-off assets", "Small Cap Tokens", "Crypto", "US equities", "Gold"]);
  await expect(history.locator(".rr-area__legend:not(.mpf__advlegend)")).not.toContainText("until");
  await expect(history.locator('.rr-area__svg polygon[data-mark="series"]')).toHaveCount(5);

  // 1M drops the bracket, which falls before it.
  await history.locator(".rm-chip", { hasText: "1M" }).click();
  await expect(history.locator(".sma__bracket")).toHaveCount(0);
});

test("on a phone the table opens each session, and nothing scrolls sideways", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await open(page);
  await page.locator("#history .rm-chip", { hasText: "Since inception" }).click();
  // As /model-portfolio: the narrow chart keeps only the open row's tab.
  await expect(page.locator(".mpf__mark:visible")).toHaveCount(0);
  const row = page.locator(".sma__all tr.mpf__chgrow").first();
  await row.locator(".mpf__rowpick").click();
  const detail = page.locator(".sma__all .sma__chg:not(.is-folding)");
  await expect(detail).toHaveAttribute("aria-label", "Session of Nov 29, 2026");
  await expect(detail.locator(".rm-mix__row")).toHaveCount(2);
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
