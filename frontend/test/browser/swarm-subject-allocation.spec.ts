import { expect, test, type Page, type Route } from "@playwright/test";
import { expectReachable, navigate } from "./navigation.ts";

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

async function stub(page: Page, list: { fail?: () => "503" | "empty" | ""; live?: boolean; rows?: Row[]; liveTakes?: unknown[] } = {}) {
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
    if (u.pathname === `/api/swarm/sessions/${LIVE_ID}`) return json({ session: LIVE, takes: list.liveTakes ?? LIVE_TAKES });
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

// David, 4 Dec: the page leads with the latest swarm recommendation, the judge's
// call and the signed views, in one section; no second "latest session".
test("the lead: the latest swarm recommendation, the judge's call and every signed view", async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, { live: false });

  const head = page.locator(".sma__facts");
  await expect(head.locator(".rr-meta__i", { hasText: "Regime" }).locator("b")).toHaveText("Neutral");
  await expect(head.locator(".rr-meta__i", { hasText: "Targets set" }).locator("a")).toHaveText("Nov 4, 2026");
  // Read off the second page of the list.
  await expect(head.locator(".rr-meta__i", { hasText: "First session" }).locator("b")).toHaveText("Oct 21, 2026");
  expect(FIRST).toBe("2026-10-21");
  await expect(page.locator(".sma__live")).toHaveCount(0);
  // The lede in the swarm's words, the targets' rule in its one sentence, and
  // the same link label as /swarm (RM-225, 8 Dec 2026).
  await expect(page.locator(".rr-head .rr-lede")).toHaveText("Every day, the swarm's analysts file signed views on the model portfolio and the judge advises Update or Hold. When an Update is applied, the swarm recommendation becomes the targets in force.");
  await expect(page.locator(".rr-head .sp-links a")).toHaveText("Targets and performance");

  const lead = page.locator("#latest");
  await expect(lead.locator("#latest-h")).toHaveText("Swarm recommendation");
  await expect(lead.locator(".rr-sec__aside")).toHaveText("Session of Nov 29, 2026");
  // One mix is a ring, a comparison a table (David, 8 Dec 2026): the ring is
  // the swarm recommendation, its centre its whole; the table sets it against
  // the targets in force, the difference drawn as a strip on one scale.
  const mix = lead.locator(".sma__mix");
  await expect(mix.locator(".rr-ring figcaption b")).toHaveText("100%");
  await expect(mix.locator(".rr-ring figcaption span")).toHaveText("Recommendation");
  await expect(mix.locator(".mpf__targets thead th")).toHaveText(["Sleeve", /^Current/, /^Swarm recommendation/, /^Difference/]);
  // Each column's definition is its header's tooltip.
  await expect(mix.locator(".mpf__targets thead .rm-tip__bub")).toHaveText([
    "The target weights in force, set Nov 4, 2026.",
    "The mean of the three signed views' weights, sleeve by sleeve. Each view counts the same.",
    "The swarm recommendation minus the current target, sleeve by sleeve.",
  ]);
  const leadRows = mix.locator(".mpf__targets tbody tr");
  await expect(leadRows.locator("th")).toHaveText(["Risk-off assets", "Crypto", "US equities", "Gold"]);
  await expect(leadRows.nth(0).locator("td")).toHaveText(["50.0%", "50.0%", "–"]);
  await expect(leadRows.nth(1).locator("td")).toHaveText(["7.0%", "5.0%", "−2.0%"]);
  await expect(leadRows.nth(2).locator("td")).toHaveText(["29.0%", "30.0%", "+1.0%"]);
  await expect(leadRows.nth(3).locator("td")).toHaveText(["14.0%", "15.0%", "+1.0%"]);
  await expect(leadRows.nth(0).locator(".rm-dbar")).toHaveClass(/flat/);
  await expect(leadRows.nth(1).locator(".rm-dbar")).toHaveClass(/down/);
  await expect(leadRows.nth(1).locator(".rm-dbar")).toHaveAttribute("style", "--dw:1.000");
  await expect(leadRows.nth(2).locator(".rm-dbar")).toHaveClass(/up/);
  await expect(leadRows.nth(2).locator(".rm-dbar")).toHaveAttribute("style", "--dw:0.500");
  // Each sleeve's swatch is its arc's hue, and the ring draws the four.
  const hues = await leadRows.locator("th i").evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor));
  const arcs = await mix.locator("circle[data-sleeve]").evaluateAll((els) => els.map((e) => getComputedStyle(e).stroke));
  expect(hues).toHaveLength(4);
  expect(arcs).toEqual(hues);
  // A sleeve under the pointer: the ring's centre names it, the rest recede.
  await leadRows.nth(1).hover();
  await expect(mix.locator(".rr-ring figcaption")).toHaveText(/^\s*5\.0%\s*Crypto\s*$/);
  await expect(mix.locator(".mpf__targets tbody tr.is-dim")).toHaveCount(3);
  await expect(mix.locator("circle.is-muted")).toHaveCount(3);
  await page.mouse.move(0, 0);
  // The keyboard reaches the same states: a sleeve's name takes focus and
  // previews it, Enter holds it, Escape lets go. No breakdown, nothing to expand.
  const pick = leadRows.nth(2).locator(".rr-x__pick");
  expect(await pick.getAttribute("aria-expanded")).toBeNull();
  await pick.focus();
  await expect(mix.locator(".rr-ring figcaption")).toHaveText(/^\s*30\.0%\s*US equities\s*$/);
  await page.keyboard.press("Enter");
  await expect(pick).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(pick).toHaveAttribute("aria-pressed", "false");
  await pick.blur();

  const call = lead.locator(".sma__call");
  await expect(call.locator(".rr-advice__k a")).toHaveText("Themis");
  await expect(call.locator(".rr-advice-badge")).toHaveText("Hold");
  // The first concern, verbatim.
  await expect(call.locator(".sma__quote")).toHaveText("Thinly supported: only three analysts filed.");
  await expect(call.locator(".sma__lean")).toHaveText(/3\/5 analysts filed$/);
  await expect(call.locator(".sma__judgement")).toHaveAttribute("href", "/swarm/judgements/300");

  const table = lead.locator(".sma__views table");
  await expect(lead.locator(".sma__views .rr-subhead__h")).toHaveText("Signed views");
  // Each view's risk-on share and yearly swing sit after its weights (RM-225, 2 Dec).
  // The session page's names and tips for the same columns (8 Dec).
  await expect(table.locator("thead th")).toHaveText(["Analyst", /^Stance/, /^Self-rated confidence/, "Risk-off assets", "Crypto", "US equities", "Gold", /^Risk-on share/, /^Expected yearly swing/, "View"]);
  await expect(table.locator("thead th").nth(1).locator(".rm-tip__bub")).toHaveText(/^The analyst's own read of the market: /);
  await expect(table.locator("thead th").nth(2).locator(".rm-tip__bub")).toHaveText("How sure the analyst says it is, 0 to 100%. Its own rating, not a probability we measure.");
  // The risk columns' one definition each, as the session and view pages word them (lib/column-tips.js).
  await expect(table.locator("thead th").nth(7).locator(".rm-tip__bub")).toHaveText("The weights outside the risk-off sleeve. The day's regime sets 5%, 50% or 95%.");
  await expect(table.locator("thead th").nth(8).locator(".rm-tip__bub")).toHaveText("The yearly swing these weights would have had over the past year. The risk-off sleeve counts as cash.");
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await expect(table.locator("tbody tr").first().locator("td.q")).toHaveText(["60%", "46.0%", "8.0%", "20.0%", "26.0%", "54.0%", /^\d+\.\d%$/, "Read full view"]);
  await expect(table.locator("tbody tr").first().locator("td.q a")).toHaveAttribute("aria-label", "Read Athena's signed view, session of Nov 29, 2026");
  // One footer row: the swarm recommendation (David, 4 Dec: no targets row).
  await expect(table.locator("tfoot tr")).toHaveCount(1);
  await expect(table.locator("tfoot tr th")).toHaveText("Swarm recommendation");
  // The swarm recommendation's own risk-on share and swing, after its weights.
  await expect(table.locator("tfoot tr td.q")).toHaveText([/^\d+\.\d%$/, /^\d+\.\d%$/, /^\d+\.\d%$/, /^\d+\.\d%$/, /^\d+\.\d%$/, /^\d+\.\d%$/]);
  await expect(lead.locator(".sma__views > .rr-note")).toHaveText("No view from Zyfai or ShodAI.");

  // The stance badge explains itself, as the session page's does.
  await expect(table.locator("tbody tr").first().locator(".rm-tip__bub")).toHaveText(/^The analyst's own read of the market: /);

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
  await expect(call.locator(".rm-tip__bub")).toHaveText("No judge filed a judgement for this session, so it carries no advice.");
  expect(errors).toEqual([]);
});

test("a session still collecting leads with the live strip and the mean so far against the targets", async ({ page }) => {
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
  // The heading says what the ring and the table under it are while it collects.
  await expect(lead.locator("#latest-h")).toHaveText("Swarm recommendation so far");

  // The ring is the mean of the views filed so far, and says so; the strip
  // above already counts the views, so the centre does not.
  const mix = lead.locator(".sma__mix");
  await expect(mix.locator(".rr-ring figcaption span")).toHaveText("So far");
  await expect(mix.locator(".rr-ring figcaption b")).toHaveText("100%");
  await expect(mix.locator(".mpf__targets thead th")).toHaveText(["Sleeve", /^Current/, /^So far/, /^Difference/]);
  await expect(mix.locator(".mpf__targets thead .rm-tip__bub").nth(1)).toHaveText("So far, the mean of the two signed views' weights, sleeve by sleeve. Each view counts the same.");
  const rows = mix.locator(".mpf__targets tbody tr");
  await expect(rows.nth(0).locator("th, td")).toHaveText(["Risk-off assets", "50.0%", "51.0%", "+1.0%"]);
  await expect(rows.nth(1).locator("th, td")).toHaveText(["Crypto", "7.0%", "6.5%", "−0.5%"]);
  await expect(rows.nth(2).locator("th, td")).toHaveText(["US equities", "29.0%", "28.5%", "−0.5%"]);
  await expect(rows.nth(3).locator("th, td")).toHaveText(["Gold", "14.0%", "14.0%", "–"]);
  // The judge's call waits for the window.
  await expect(lead.locator(".sma__call .rr-advice__l")).toHaveText(/^Judge\s*Pending$/);
  await expect(lead.locator(".sma__call .rr-advice-badge")).toHaveCount(0);
  // The strip's 2/5 says how many are still to file (David, 8 Dec): no second count here.
  await expect(lead.locator(".sma__call")).not.toContainText("still to file");

  await expect(lead.locator(".sma__views .rr-subhead__h")).toHaveText("Signed views so far");
  await expect(lead.locator(".sma__views tbody tr")).toHaveCount(2);
  await expect(lead.locator(".sma__views tfoot tr")).toHaveCount(1);
  // The running mean is "So far" everywhere while the session collects (8 Dec).
  await expect(lead.locator(".sma__views tfoot tr th")).toHaveText("So far");
  await expect(lead.locator(".sma__views tfoot tr td.q").first()).toHaveText("51.0%");
  expect(errors).toEqual([]);
});

// Open with no view with weights filed: nothing to average, so the targets
// keep the frame and one fact line stands for the So far column (8 Dec).
test("a session just opened keeps the targets and says no view with weights is filed yet", async ({ page }) => {
  const errors = collectErrors(page);
  await stub(page, { liveTakes: [] });
  await page.goto("/index.html");
  await navigate(page, PATH);
  const mix = page.locator("#latest .sma__mix");
  await expect(mix.locator(".mpf__targets thead th")).toHaveText(["Sleeve", /^Current/]);
  await expect(mix.locator(".mpf__targets tbody tr").first().locator("th, td")).toHaveText(["Risk-off assets", "50.0%"]);
  await expect(mix.locator(".rr-note")).toHaveText("No view with weights is filed yet.");
  await expect(mix).not.toContainText("the mean of the");
  await expect(page.locator("#latest .sma__views tfoot tr")).toBeHidden();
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

// On a phone a tip is pinned across the screen, as on every swarm page, so a
// column's definition reads in two lines, not three in a narrow box.
for (const width of [390, 360]) {
  test(`at ${width}px the lead's tips run the screen's width and its sleeves keep their swatches`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await open(page);
    const mix = page.locator("#latest .sma__mix");
    const tip = mix.locator(".mpf__targets thead .rm-tip").filter({ hasText: "Difference" });
    await tip.locator("button").click();
    const bub = (await tip.locator(".rm-tip__bub").boundingBox())!;
    expect(bub.width).toBeGreaterThan(width - 30);
    expect(bub.height, "two lines at most").toBeLessThan(64);
    // The name wraps beside its swatch, never under it.
    const th = mix.locator(".mpf__targets tbody th").first();
    const sw = (await th.locator("i").boundingBox())!;
    const name = (await th.locator(".rr-x__pick > span").boundingBox())!;
    expect(name.x).toBeGreaterThan(sw.x + sw.width);
    // The lead's table and every other on the page: each column reachable,
    // nothing past a table to swipe into.
    for (const wrap of await page.locator(".sma .rr-tablewrap:visible").all()) await expectReachable(wrap);
    const doc = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    expect(doc.sw, "the page never scrolls sideways").toBeLessThanOrEqual(doc.cw);
  });
}

test("every session pages twelve at a time, and a row opens its swarm recommendation against the session before", async ({ page }) => {
  await open(page);
  const all = page.locator(".sma__all");
  const rows = all.locator("tr.mpf__chgrow");
  await expect(rows).toHaveCount(12);
  await expect(all.locator(".rr-pager [role=status]")).toHaveText("1–12 of 40");
  await expect(rows.first().locator("th")).toHaveText("Nov 29, 2026");
  await expect(rows.first().locator(".rr-advice-badge")).toHaveText("Hold");
  // Signed views as a count of the seats and a share: dots stop scaling (David, 4 Dec).
  await expect(rows.first().locator("td.sma__part")).toHaveText(/^\s*3\/5\s*60%\s*$/);
  await expect(all.locator("thead th").filter({ hasText: /^Signed views/ }).locator(".rm-tip__bub")).toHaveText("Analysts who filed a signed view, of the seats active in the session, and that share.");
  // The regime on each session's day, where Largest change was (David, 4 Dec).
  // It reads the session record, so its tip never says "briefed with".
  await expect(all.locator("thead th")).toContainText([/^Regime/]);
  await expect(all.locator("thead th").filter({ hasText: /^Regime/ }).locator(".rm-tip__bub")).toHaveText("The market regime on the session's day.");
  await expect(all).toHaveAttribute("id", "sessions");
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
  // The session before and this one as a table of signed changes (David,
  // 8 Dec 2026): each sleeve's swarm recommendation before and after, and
  // the change drawn as a strip on the table's one scale.
  await expect(detail.locator(".rm-mix")).toHaveCount(0);
  await expect(detail.locator("thead th")).toHaveText(["Sleeve", "Before", "After", "Change"]);
  const chg = detail.locator("tbody tr");
  await expect(chg.nth(0).locator("th, td")).toHaveText(["Risk-off assets", "54.0%", "52.0%", "−2.0%"]);
  await expect(chg.nth(1).locator("th, td")).toHaveText(["Crypto", "5.0%", "5.0%", "–"]);
  await expect(chg.nth(2).locator("th, td")).toHaveText(["US equities", "26.0%", "28.0%", "+2.0%"]);
  await expect(chg.nth(3).locator("th, td")).toHaveText(["Gold", "15.0%", "15.0%", "–"]);
  await expect(chg.nth(0).locator(".rm-dbar")).toHaveClass(/down/);
  await expect(chg.nth(0).locator(".rm-dbar")).toHaveAttribute("style", "--dw:1.000");
  await expect(chg.nth(2).locator(".rm-dbar")).toHaveClass(/up/);
  await expect(chg.nth(1).locator(".rm-dbar")).toHaveClass(/flat/);
  // Each sleeve in its own hue, a declared series mark, in the published order.
  const swatches = await chg.locator("th i[data-mark='series']").evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor));
  const legend = await page.locator("#history .rr-area__legend:not(.mpf__advlegend) li").evaluateAll((els) => Object.fromEntries(els.map((e) => [e.textContent?.trim(), getComputedStyle(e.querySelector("i")!).backgroundColor])));
  expect(swatches).toEqual(["Risk-off assets", "Crypto", "US equities", "Gold"].map((n) => legend[n]));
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
  // The closed sleeve and the new one, each moved in full; the side that does
  // not carry the sleeve has no weight there ("–", as its row above prints it).
  await expect(all.locator(".sma__chg:not(.is-folding) tbody tr", { hasText: "Small Cap Tokens" }).locator("td")).toHaveText([/^\d+\.\d%$/, "–", /^−\d+\.\d%$/]);
  await expect(all.locator(".sma__chg:not(.is-folding) tbody tr", { hasText: "Gold" }).locator("td")).toHaveText(["–", "15.0%", "+15.0%"]);
  await expect(rows.filter({ hasText: "Nov 3, 2026" }).locator("td.q").filter({ hasText: /^–$/ })).not.toHaveCount(0);
  // The first session with weights has nothing before it: one mix, one column.
  await all.getByRole("button", { name: "Show earlier" }).click();
  await rows.filter({ hasText: "Oct 21, 2026" }).locator(".mpf__rowpick").click();
  const first = all.locator(".sma__chg:not(.is-folding)");
  await expect(first).toHaveAttribute("aria-label", "Session of Oct 21, 2026");
  await expect(first.locator("thead th")).toHaveText(["Sleeve", "Swarm recommendation"]);
  await expect(first.locator("tbody tr")).toHaveText([/Risk-off assets\s*89\.0%/, /Small Cap Tokens\s*6\.0%/, /Crypto\s*2\.0%/, /US equities\s*3\.0%/]);
  await expect(first.locator(".rm-dcell")).toHaveCount(0);
  await expect(first.locator(".sma__detailfoot a")).toHaveText("See full session");
  const csv = all.locator('a[download="model-portfolio-sessions.csv"]');
  const href = String(await csv.getAttribute("href"));
  expect(href.startsWith("data:text/csv;charset=utf-8,")).toBe(true);
  expect(decodeURIComponent(href.split(",").slice(1).join(",")).split("\n")).toHaveLength(41);
});

// The swarm recommendation in the one rounding every page prints it in
// (tenths keeping the total, David 8 Dec 2026), and an opened row's Change is
// After minus Before as printed, its strip drawn from the same figure. These
// are production's 5 and 6 Dec weights: rounded alone, 6 Dec read Crypto 4.9%
// and a total of 100.1%, and its Change was the unrounded move rounded, so
// 50.8% to 52.6% read +1.7% and 5.2% to 4.9% read -0.3%.
test("a row's figures keep their total, and an opened row's Change is After minus Before as printed", async ({ page }) => {
  const w = (cdy: number, crypto: number, rwa: number, gold: number) => [
    { bucket: "conservative_defi_yield", weight: cdy }, { bucket: "hard_assets", weight: gold },
    { bucket: "protocol_tokens", weight: crypto }, { bucket: "real_world_assets", weight: rwa },
  ];
  const withWeights = (r: Row, weights: unknown) => ({ ...r, swarmRecommendation: { ...(r.swarmRecommendation as Row), type: "bucket_weights", weights } });
  const rows = ROWS.slice();
  rows[1] = withWeights(ROWS[1], w(0.52571429, 0.04857143, 0.27285714, 0.15285714));
  rows[2] = withWeights(ROWS[2], w(0.50833333, 0.05166667, 0.27833333, 0.16166667));
  await stub(page, { live: false, rows });
  await page.goto("/index.html");
  await navigate(page, PATH);
  const all = page.locator(".sma__all");
  const row = all.locator("tr.mpf__chgrow").nth(1);
  await expect(row.locator("td.q")).toHaveText(["52.6%", "4.8%", "27.3%", "15.3%"]);
  await expect(all.locator("tr.mpf__chgrow").nth(2).locator("td.q")).toHaveText(["50.8%", "5.2%", "27.8%", "16.2%"]);
  await row.locator(".mpf__rowpick").click();
  const chg = all.locator(".sma__chg:not(.is-folding) tbody tr");
  await expect(chg.nth(0).locator("th, td")).toHaveText(["Risk-off assets", "50.8%", "52.6%", "+1.8%"]);
  await expect(chg.nth(1).locator("th, td")).toHaveText(["Crypto", "5.2%", "4.8%", "−0.4%"]);
  await expect(chg.nth(2).locator("th, td")).toHaveText(["US equities", "27.8%", "27.3%", "−0.5%"]);
  await expect(chg.nth(3).locator("th, td")).toHaveText(["Gold", "16.2%", "15.3%", "−0.9%"]);
  // The strip is the printed Change on the table's scale (the largest, 1.8, rounds up to 2).
  await expect(chg.nth(0).locator(".rm-dbar")).toHaveAttribute("style", "--dw:0.900");
  await expect(chg.nth(1).locator(".rm-dbar")).toHaveAttribute("style", "--dw:0.200");
  // The primary column is bold, as the targets table's.
  await expect(chg.nth(0).locator("td b")).toHaveCSS("font-weight", "700");
  // Every strip's zero tick on one line down the column.
  const centres = await chg.locator(".rm-dbar").evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return r.left + r.width / 2; }));
  expect(Math.max(...centres) - Math.min(...centres)).toBeLessThanOrEqual(0.5);
  // The download's largest change is the opened row's, from the same printed
  // tenths: +1.8, where the served weights' own move rounds to 1.7. Its
  // weight columns stay at served precision.
  const href = String(await all.locator('a[download="model-portfolio-sessions.csv"]').getAttribute("href"));
  const lines = decodeURIComponent(href.split(",").slice(1).join(",")).split("\n");
  // A quoted cell ("2 cautious, 1 constructive") holds its comma.
  const cells = (l: string) => {
    const out: string[] = [];
    let cur = "";
    let quoted = false;
    for (const ch of l) {
      if (ch === '"') quoted = !quoted;
      else if (ch === "," && !quoted) { out.push(cur); cur = ""; } else cur += ch;
    }
    return [...out, cur];
  };
  const head = cells(lines[0]);
  const line = cells(lines.find((l) => l.includes(String(ROWS[1].id)))!);
  expect(line[head.indexOf("Largest change")]).toBe("Risk-off assets");
  expect(line[head.indexOf("Largest change (percentage points)")]).toBe("1.8");
  expect(line[head.indexOf("Risk-off assets (%)")]).toBe("52.57");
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
  await expect(detail.locator("tbody tr")).toHaveCount(4);
  // The change table fits its card: no scrolling inside it either.
  const inner = await detail.locator(".rr-tablewrap").evaluate((e) => e.scrollWidth - e.clientWidth);
  expect(inner).toBeLessThanOrEqual(1);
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
