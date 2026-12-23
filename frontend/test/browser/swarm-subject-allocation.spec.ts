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

async function stub(page: Page, list: { fail?: () => "503" | "empty" | ""; live?: boolean; rows?: Row[]; liveTakes?: unknown[]; allocation?: unknown; liveSession?: unknown; track?: unknown } = {}) {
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
    if (u.pathname === `/api/swarm/sessions/${LIVE_ID}`) return json({ session: list.liveSession ?? LIVE, takes: list.liveTakes ?? LIVE_TAKES });
    if (u.pathname === `/api/swarm/subjects/${SUBJECT}/track-record` && list.track) return json(list.track);
    if (u.pathname === "/api/swarm/members") return json({ members: ROSTER });
    if (u.pathname === "/api/dashboards/allocation") return json(list.allocation ?? ALLOCATION);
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

async function open(page: Page, opts: { live?: boolean; allocation?: unknown; liveSession?: unknown; track?: unknown } = {}) {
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
  // "Last weights change", as every page names it (9 Dec), in the panel
  // beside the ring, linked to the weights' history; the strip does not
  // repeat it.
  await expect(page.locator('#latest .sma__call [data-k="Last weights change"] dd a')).toHaveText("Nov 4, 2026");
  await expect(page.locator('#latest .sma__call [data-k="Last weights change"] dd a')).toHaveAttribute("href", "/model-portfolio#history");
  await expect(head.locator(".rr-meta__i", { hasText: "Last weights change" })).toHaveCount(0);
  // Read off the second page of the list.
  await expect(head.locator(".rr-meta__i", { hasText: "First session" }).locator("b")).toHaveText("Oct 21, 2026");
  expect(FIRST).toBe("2026-10-21");
  await expect(page.locator(".sma__live")).toHaveCount(0);
  // The lede in the swarm's words and the targets' rule in its one sentence.
  await expect(page.locator(".rr-head .rr-lede")).toHaveText("Every day, the swarm's analysts file signed views on the model portfolio and the judge advises Update or Hold. When an Update is applied, the swarm recommendation becomes the weights in force.");

  const lead = page.locator("#latest");
  await expect(lead.locator("#latest-h")).toHaveText("Swarm recommendation");
  // The section's links, worded and styled as /swarm's model portfolio head (9 Dec).
  await expect(lead.locator(".rr-sec__aside.sw__asides a")).toHaveText(["See the session of Nov 29, 2026", "See weights and performance"]);
  await expect(lead.locator(".rr-sec__aside a").last()).toHaveAttribute("href", "/model-portfolio");
  // One mix is a ring, a comparison a table (David, 8 Dec 2026): the ring is
  // the swarm recommendation, its centre its whole; the table sets it against
  // the targets in force, the difference drawn as a strip on one scale.
  const mix = lead.locator(".sma__mix");
  // The heading and the column name the mix: the ring's centre is blank at rest (11 Dec).
  await expect(mix.locator(".rr-ring figcaption")).toHaveText(/^\s*$/);
  await expect(mix.locator(".mpf__targets thead th")).toHaveText(["Sleeve", /^Current/, /^Swarm recommendation/]);
  // Each column's definition is its header's tooltip.
  await expect(mix.locator(".mpf__targets thead .rm-tip__bub")).toHaveText([
    "The weights in force, set Nov 4, 2026.",
    "The mean of the three signed views' weights, sleeve by sleeve. Each view counts the same.",
  ]);
  const leadRows = mix.locator(".mpf__targets tbody tr");
  await expect(leadRows.locator("th")).toHaveText(["Risk-off assets", "Crypto", "US equities", "Gold"]);
  await expect(leadRows.nth(0).locator("td")).toHaveText(["50.0%", "50.0% –"]);
  await expect(leadRows.nth(1).locator("td")).toHaveText(["7.0%", "5.0% −2.0%"]);
  await expect(leadRows.nth(2).locator("td")).toHaveText(["29.0%", "30.0% +1.0%"]);
  await expect(leadRows.nth(3).locator("td")).toHaveText(["14.0%", "15.0% +1.0%"]);
  await expect(leadRows.nth(0).locator(".rr-x__d")).toHaveClass(/flat/);
  await expect(leadRows.nth(1).locator(".rr-x__d")).toHaveClass(/down/);
  await expect(leadRows.nth(2).locator(".rr-x__d")).toHaveClass(/up/);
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

  // The decision part, as /swarm and the session page draw it (David, 9 Dec
  // 2026): every label with its tip, the badges plain.
  const call = lead.locator(".sma__call");
  await expect(call.locator(".rr-decide__dl dt button")).toHaveText(["Latest published session", "Judge", "Judge advised", "Swarm stance", "Signed views", "Current weights", "Last weights change"]);
  await expect(call.locator('[data-k="Judge"] dd a')).toHaveText("Themis");
  await expect(call.locator(".rr-advice-badge")).toHaveText("Hold");
  await expect(call.locator("dd .rm-tip__bub")).toHaveCount(0);
  await expect(call.locator('[data-k="Signed views"] dd')).toHaveText("3/5");
  // The first concern, verbatim.
  await expect(call.locator(".sn__saidbox .sn__said")).toHaveText("Thinly supported: only three analysts filed.");
  await expect(call.locator(".rr-decide__more")).toHaveAttribute("href", "/swarm/judgements/300");
  await expect(call.locator(".rr-decide__more")).toHaveText("Read judgement");

  const table = lead.locator(".sma__views table");
  await expect(lead.locator(".sma__views .rr-subhead__h")).toHaveText("Analysts' signed views");
  // The session page's names and tips for the same columns (8 Dec). No
  // risk-on share or yearly swing columns (David, 9 Dec).
  // The deck's slide 10 (David, 9 Dec 2026): the weights one bar a view.
  const heads = table.locator("thead tr").first().locator("th");
  await expect(heads).toHaveText(["Analyst", /^Analyst recommendation/, /^Stance/, /^Self-rated confidence/, "View"]);
  await expect(heads.nth(2).locator(".rm-tip__bub")).toHaveText(/^The analyst's own read of the market: /);
  await expect(heads.nth(3).locator(".rm-tip__bub")).toHaveText("How sure the analyst says it is, 0 to 100%. Its own rating, not a probability we measure.");
  // Analysts only: no current-weights row (David, 11 Dec).
  await expect(table.locator("thead tr")).toHaveCount(1);
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await expect(table.locator("tbody tr").first().locator("td.q")).toHaveText(["60%", "Read view"]);
  await expect(table.locator("tbody tr").first().locator(".rr-wbar")).toHaveAttribute("aria-label", "Risk-off assets 46.0%, Crypto 8.0%, US equities 20.0%, Gold 26.0%");
  await expect(table.locator("tbody tr").first().locator("td.q a")).toHaveAttribute("aria-label", "Read view by Athena, session of Nov 29, 2026");
  // One footer row: the swarm recommendation (David, 4 Dec: no targets row).
  await expect(table.locator("tfoot tr")).toHaveCount(1);
  await expect(table.locator("tfoot tr th")).toHaveText("Swarm recommendation");
  await expect(table.locator("tfoot .rr-wbar__s b")).toHaveText([/^\d+\.\d%$/, /^\d+\.\d%$/, /^\d+\.\d%$/, /^\d+\.\d%$/]);
  // No "No view from" line (David, 11 Dec).
  await expect(lead.locator(".sma__views > .rr-note")).toHaveCount(0);

  // The stance badge is plain: its column's label explains it (9 Dec).
  await expect(table.locator("tbody tr").first().locator("td .sv__stance-badge").first()).toBeVisible();
  await expect(table.locator("tbody tr").first().locator("td").nth(0).locator(".rm-tip__bub")).toHaveCount(0);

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
  // The label explains it.
  await expect(call.locator('[data-k="Judge advised"] dt .rm-tip__bub')).toHaveText("No judge filed a judgement for this session, so it carries no advice.");
  expect(errors).toEqual([]);
});

test("a session still collecting leads with the live strip and the mean so far against the targets", async ({ page }) => {
  const errors = collectErrors(page);
  await open(page);
  const lead = page.locator("#latest");
  // /swarm's one-line live strip, not a banner.
  const strip = lead.locator(".sma__live");
  // The count is the panel's "Signed views", never the strip's too (11 Dec).
  await expect(strip).not.toContainText("signed views filed");
  await expect(strip).toContainText("Window closes in");
  await expect(strip.locator("a")).toHaveAttribute("href", `/swarm/sessions/${LIVE_ID}`);
  // The strip links the session; no date beside the heading to argue with it,
  // only the link to the model portfolio's page.
  await expect(lead.locator(".rr-sec__aside a")).toHaveText(["See weights and performance"]);
  // No "so far" (David, 9 Dec): the strip says the session still collects.
  await expect(lead.locator("#latest-h")).toHaveText("Swarm recommendation");

  // The ring is the mean of the views filed so far; the strip above already
  // counts the views, so the centre does not.
  const mix = lead.locator(".sma__mix");
  await expect(mix.locator(".rr-ring figcaption")).toHaveText(/^\s*$/);
  await expect(mix.locator(".mpf__targets thead th")).toHaveText(["Sleeve", /^Current/, /^Swarm recommendation/]);
  await expect(mix.locator(".mpf__targets thead .rm-tip__bub").nth(1)).toHaveText("So far, the mean of the two signed views' weights, sleeve by sleeve. Each view counts the same.");
  const rows = mix.locator(".mpf__targets tbody tr");
  await expect(rows.nth(0).locator("th, td")).toHaveText(["Risk-off assets", "50.0%", "51.0% +1.0%"]);
  await expect(rows.nth(1).locator("th, td")).toHaveText(["Crypto", "7.0%", "6.5% −0.5%"]);
  await expect(rows.nth(2).locator("th, td")).toHaveText(["US equities", "29.0%", "28.5% −0.5%"]);
  await expect(rows.nth(3).locator("th, td")).toHaveText(["Gold", "14.0%", "14.0% –"]);
  // The judge's call waits for the window: the session in progress, Pending,
  // the stance and views so far, the weights' last change.
  await expect(lead.locator(".sma__call .rr-decide__dl dt button")).toHaveText(["Session in progress", "Judge", "Judge advised", "Swarm stance", "Signed views", "Current weights", "Last weights change"]);
  // Pending is a badge, as Hold and Update are (David, 8 Dec 2026).
  await expect(lead.locator('.sma__call [data-k="Judge advised"] .rr-advice-badge--pending')).toHaveText("Pending");
  await expect(lead.locator('.sma__call [data-k="Signed views"] dd')).toHaveText("2/5");
  // The only advice badge while it collects is Pending: no Hold or Update yet.
  await expect(lead.locator(".sma__call .rr-advice-badge:not(.rr-advice-badge--pending)")).toHaveCount(0);
  // The strip's 2/5 says how many are still to file (David, 8 Dec): no second count here.
  await expect(lead.locator(".sma__call")).not.toContainText("still to file");

  await expect(lead.locator(".sma__views .rr-subhead__h")).toHaveText("Analysts' signed views");
  await expect(lead.locator(".sma__views tbody tr")).toHaveCount(2);
  await expect(lead.locator(".sma__views tfoot tr")).toHaveCount(1);
  // The running mean is the swarm recommendation, collecting or not (9 Dec).
  await expect(lead.locator(".sma__views tfoot tr th")).toHaveText("Swarm recommendation");
  await expect(lead.locator(".sma__views tfoot .rr-wbar__s b").first()).toHaveText("51.0%");
  expect(errors).toEqual([]);
});

// Views filed while the window is open are sealed, without weights: the note
// counts them, and never says none was filed.
test("a session whose views are all sealed says how many were filed", async ({ page }) => {
  const sealed = ["a", "b"].map((id) => ({ id: `t-${id}`, member_id: id, member_name: id, revision: 1, received_at: "2026-11-30T09:00:00Z", sealed: true }));
  await stub(page, { liveTakes: sealed });
  await page.goto("/index.html");
  await navigate(page, PATH);
  await expect(page.locator("#latest .sma__mix .rr-note")).toHaveText("2 signed views filed. Their weights show when the window closes.");
});

// Open with no view with weights filed: nothing to average, so the targets
// keep the frame and one fact line stands for the recommendation's column (8 Dec).
test("a session just opened keeps the targets and says no view with weights is filed yet", async ({ page }) => {
  const errors = collectErrors(page);
  await stub(page, { liveTakes: [] });
  await page.goto("/index.html");
  await navigate(page, PATH);
  const mix = page.locator("#latest .sma__mix");
  await expect(mix.locator(".mpf__targets thead th")).toHaveText(["Sleeve", /^Current/]);
  await expect(mix.locator(".mpf__targets tbody tr").first().locator("th, td")).toHaveText(["Risk-off assets", "50.0%"]);
  await expect(mix.locator(".rr-note")).toHaveText("No signed view filed yet in this session.");
  await expect(mix).not.toContainText("the mean of the");
  await expect(page.locator("#latest .sma__views tfoot tr")).toBeHidden();
  expect(errors).toEqual([]);
});

test("a held session shows the held count the backend serves", async ({ page }) => {
  const errors = collectErrors(page);
  const held = { ...ROWS[0], swarmRecommendation: { ...(ROWS[0].swarmRecommendation as Row), type: "position_actions", held: { submitted: 2, minimum: 3 } } } as Row;
  delete (held.swarmRecommendation as Row).weights;
  await stub(page, { live: false, rows: [held, ...ROWS.slice(1)] });
  await page.goto("/index.html");
  await navigate(page, PATH);
  await expect(page.locator("#latest .sma__call")).toContainText("Held: 2 of 3 signed views.");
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
    const tip = mix.locator(".mpf__targets thead .rm-tip").filter({ hasText: "Swarm recommendation" });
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

test("every session pages twelve at a time, each day the way to its session", async ({ page }) => {
  await open(page);
  const all = page.locator(".sma__all");
  const rows = all.locator("tr.mpf__chgrow");
  await expect(rows).toHaveCount(12);
  await expect(all.locator(".rr-pager [role=status]")).toHaveText("1–12 of 40");
  await expect(rows.first().locator("th")).toHaveText("Nov 29, 2026");
  await expect(rows.first().locator(".rr-advice-badge")).toHaveText("Hold");
  // Signed views as a count of the seats, no share beside it (David, 11 Dec).
  await expect(rows.first().locator("td.sma__part")).toHaveText(/^\s*3\/5\s*$/);
  await expect(all.locator("thead th").filter({ hasText: /^Signed views/ }).locator(".rm-tip__bub")).toHaveText("Analysts who filed a signed view, of the seats active in the session.");
  // The regime each session was handed, where Largest change was (David, 4
  // Dec): its brief's reading, as the session page states it (11 Dec).
  await expect(all.locator("thead th")).toContainText([/^Regime/]);
  await expect(all.locator("thead th").filter({ hasText: /^Regime/ }).locator(".rm-tip__bub")).toHaveText("The market regime in the brief each session was handed.");
  await expect(all).toHaveAttribute("id", "sessions");
  await expect(all.locator("thead")).not.toContainText("Largest change");
  await expect(rows.first().locator(".sma__regcell")).toHaveText(/^\s*(Risk-on|Neutral|Risk-off)\s*$/);

  // No row opens under itself (David, 9 Dec 2026): its day links to the
  // session, which shows it in full.
  await expect(page.locator(".sma__chg, .sma__card, .mpf__rowpick, .mpf__detailrow")).toHaveCount(0);
  await expect(rows.nth(1).locator("th a")).toHaveAttribute("href", `/swarm/sessions/${ROWS[1].id}`);
  await all.getByRole("button", { name: "Show earlier" }).click();
  await expect(rows).toHaveCount(24);
  await all.getByRole("button", { name: "Show earlier" }).click();
  // A sleeve a session does not carry has no weight there.
  await expect(rows.filter({ hasText: "Nov 3, 2026" }).locator("td.q").filter({ hasText: /^–$/ })).not.toHaveCount(0);
  await all.getByRole("button", { name: "Show earlier" }).click();
  const csv = all.locator('a[download="model-portfolio-sessions.csv"]');
  const href = String(await csv.getAttribute("href"));
  expect(href.startsWith("data:text/csv;charset=utf-8,")).toBe(true);
  expect(decodeURIComponent(href.split(",").slice(1).join(",")).split("\n")).toHaveLength(41);
  // A quiet link that starts with a verb, and a click saves the file (David, 9 Dec).
  await expect(csv).toHaveText(/^Download CSV$/i);
  const [file] = await Promise.all([page.waitForEvent("download"), csv.click()]);
  expect(file.suggestedFilename()).toBe("model-portfolio-sessions.csv");
});

// The swarm recommendation in the one rounding every page prints it in
// (tenths keeping the total, David 8 Dec 2026), and an opened row's Change is
// After minus Before as printed, its strip drawn from the same figure. These
// are production's 5 and 6 Dec weights: rounded alone, 6 Dec read Crypto 4.9%
// and a total of 100.1%, and its Change was the unrounded move rounded, so
// 50.8% to 52.6% read +1.7% and 5.2% to 4.9% read -0.3%.
test("a row's figures keep their total, and the download's largest change is the printed one", async ({ page }) => {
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
  // The download's largest change is from the printed tenths: +1.8, where
  // the served weights' own move rounds to 1.7. Its weight columns stay at
  // served precision.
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

test("a chart mark marks its session in the table, by click and by arrow key", async ({ page }) => {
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
  // A mark marks its session's row in the table (no row opens, 9 Dec 2026).
  const on = page.locator(".sma__all tr.mpf__chgrow.is-on");
  const day = async (m: import("@playwright/test").Locator) => String(await m.getAttribute("aria-label")).replace(/^Session of /, "");

  // Arrow keys on the plot step through the marks, newest first.
  await history.locator(".rr-area__plot").focus();
  await page.keyboard.press("ArrowLeft");
  await expect(marks.last()).toHaveAttribute("aria-pressed", "true");
  await expect(on.locator("th")).toContainText(await day(marks.last()));
  await page.keyboard.press("ArrowLeft");
  await expect(marks.nth(n - 2)).toHaveAttribute("aria-pressed", "true");
  await expect(on.locator("th")).toContainText(await day(marks.nth(n - 2)));
  await page.keyboard.press("Escape");
  await expect(on).toHaveCount(0);

  // The same mark opens and closes it; the table pages on to an old session.
  await marks.first().click();
  await expect(on.locator("th")).toContainText(await day(marks.first()));
  await expect(on).toBeInViewport();
  await marks.first().click();
  await expect(on).toHaveCount(0);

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

test("on a phone each session is a link, and nothing scrolls sideways", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await open(page);
  await page.locator("#history .rm-chip", { hasText: "Since inception" }).click();
  // As /model-portfolio: the narrow chart keeps only the open row's tab.
  await expect(page.locator(".mpf__mark:visible")).toHaveCount(0);
  // Each day is the way to its session; no row opens (9 Dec 2026).
  const row = page.locator(".sma__all tr.mpf__chgrow").first();
  await expect(row.locator("th a")).toHaveText("Nov 29, 2026");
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

// The record of applied target changes the allocation route serves (#1786):
// each change is a rule through the session history's bands and a line in the
// lane under it, naming the day and who signed it.
test("the session history marks each applied target change from the served record, with its signer", async ({ page }) => {
  const sessionId = ROWS[9].id as string;
  const allocation = {
    ...ALLOCATION,
    asOf: "2026-11-20",
    changes: [
      { effectiveDate: "2026-11-04", weights: { "defi-yield": 50, "protocol-tokens": 7, rwa: 29, "hard-assets": 14 }, from: null, signer: "migration 0129", sessionId: null },
      {
        effectiveDate: "2026-11-20",
        weights: { "defi-yield": 52, "protocol-tokens": 5, rwa: 28, "hard-assets": 15 },
        from: { "defi-yield": 50, "protocol-tokens": 7, rwa: 29, "hard-assets": 14 },
        signer: "swarm-update",
        sessionId,
      },
    ],
  };
  await open(page, { live: false, allocation });
  const history = page.locator("#history");
  await history.locator(".rm-chip", { hasText: "Since inception" }).click();
  const rules = history.locator(".mpf__rule[data-target-change]");
  await expect(rules).toHaveCount(2);
  await expect(rules.nth(0)).toHaveAttribute("title", "Targets set Nov 4, 2026, signed by Migration 0129");
  await expect(rules.nth(1)).toHaveAttribute("title", "Targets changed Nov 20, 2026, signed by Swarm Update");
  const lane = history.locator("[data-target-change-mark]");
  await expect(lane).toHaveText(["Targets Nov 4, Migration 0129", "Targets Nov 20, Swarm Update"]);
  // In date order, left to right.
  const [a, b] = await Promise.all([0, 1].map((i) => rules.nth(i).evaluate((e) => e.getBoundingClientRect().left)));
  expect(a).toBeLessThan(b);
});

// While it collects, the panel counts the views against the seats the session
// itself names, and names who is still to file (#1802).
test("a collecting session counts its own seats and names the analysts still to file", async ({ page }) => {
  const seated = ROSTER.filter((m) => m.role !== "judge").slice(0, 3).map((m) => ({ handle: m.handle, name: m.name }));
  await open(page, { liveSession: { ...LIVE, seated, stillToFile: [seated[1]] } });
  const call = page.locator("#latest .sma__call");
  await expect(call.locator('[data-k="Signed views"] dd')).toHaveText("2/3");
  await expect(call.locator('[data-k="Still to file"] dd a')).toHaveText([seated[1].name]);
  await expect(call.locator('[data-k="Still to file"] dd a')).toHaveAttribute("href", `/swarm/members/${seated[1].handle}`);
  await expect(call.locator('[data-k="Still to file"] .rm-tip__bub')).toHaveText("Analysts seated on this session who have not filed a signed view yet.");
});

// The paper track record (#1772): growth of $100 for each portfolio, and
// their figures under it; the frame and dashes until it is served.
test("the track record draws both portfolios from $100 with their figures, and keeps its frame unserved", async ({ page }) => {
  const series = (end: number) => Array.from({ length: 30 }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 4 + i)).toISOString().slice(0, 10), value: +(100 + (end - 100) * (i / 29)).toFixed(2) }));
  const fig = { asof: "2026-12-03", methodVersion: "track-record-v1", turnover: 0.4 };
  const track = { subjectId: SUBJECT, start: "2026-11-04", asof: "2026-12-03", methodVersion: "track-record-v1", costBps: 10, base: 100, targetsInForce: { values: series(102.5), returns: {} }, benchmarks: { sp500: { values: series(101), returns: {} }, tbills: { values: series(100.3), returns: {} } }, portfolios: [
    { id: "swarm-average", ...fig, values: series(103.4), cumulativeReturn: 0.034, annualisedVolatility: 0.121, maxDrawdown: -0.018, sharpe: 1.42, rebalances: 21, targets: [] },
    { id: "swarm-average-on-update", ...fig, values: series(101.2), cumulativeReturn: 0.012, annualisedVolatility: 0.098, maxDrawdown: -0.011, sharpe: null, rebalances: 2, targets: [] },
  ] };
  const errors = collectErrors(page);
  await open(page, { live: false, track });
  const sec = page.locator("#track-record");
  await expect(sec.locator("#track-h")).toHaveText("Track record");
  await expect(sec.locator(".sma__trackspan")).toHaveText("Nov 4, 2026 to Dec 3, 2026, net of 0.1% a trade");
  await expect(sec.locator(".rr-area__svg polyline")).toHaveCount(2);
  await expect(sec.locator(".sma__trackends li")).toHaveText([/Swarm recommendation\s*\$103\.40/, /Swarm recommendation, on Update\s*\$101\.20/]);
  // Every figure's label carries its tip.
  await expect(sec.locator("thead th button")).toHaveText(["Return", "Volatility", "Max drawdown", "Sharpe ratio", "Rebalances"]);
  await expect(sec.locator("thead th .rm-tip__bub")).toHaveCount(5);
  await expect(sec.locator('tr[data-track="swarm-average"] td')).toHaveText(["+3.4%", "12.1%", "−1.8%", "1.42", "21"]);
  await expect(sec.locator('tr[data-track="swarm-average-on-update"] td')).toHaveText(["+1.2%", "9.8%", "−1.1%", "–", "2"]);
  expect(errors).toEqual([]);
});

test("an unserved track record keeps its frame, one fact line and a dash in every figure", async ({ page }) => {
  await open(page, { live: false });
  const sec = page.locator("#track-record");
  await expect(sec.locator(".rm-nodata .rm-nodata__h")).toHaveText("No data yet");
  await expect(sec.locator(".rm-nodata .rr-empty__t")).toHaveText("The track record could not be read just now.");
  await expect(sec.locator("tbody th")).toHaveText(["Swarm recommendation", "Swarm recommendation, on Update"]);
  await expect(sec.locator("tbody td")).toHaveText(Array(10).fill("–"));
});
