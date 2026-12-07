import { expect, test } from "@playwright/test";

// /swarm, as a research record (RM-121, rebuilt for RM-225): a row of facts,
// the model portfolio against the targets in force, the Portfolio reviews, the
// Recommendation history across every subject, the Members by role, and How a
// session runs. Each test seeds a deterministic
// members and sessions response (mocked, since the live smoke stack's roster
// and sessions are not a stable thing to assert text against) and checks the
// shipped Alpine view (views/swarm.js) renders it.
//
// Issue #357's regimeSummary check lives here too, on the session page: the
// regime is a property of the DAY, so it left the index row (see below).

const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

// A published session as the API serves one: a spread, a quorum, a mean
// confidence, and the actions that are the actual output.
const SESSION_REC = {
  type: "position_actions",
  quorum: { active: 5, submitted: 4, absent: 1, participation: 0.8 },
  stances: { bullish: 1, neutral: 1, cautious: 2 },
  meanConfidence: 0.575,
  absent: ["draco"],
  actions: [{ token: "USDC", action: "rotate", rationale: "Route the next stable tranche into rmUSDC." }],
  consensus: [],
  disagreements: [],
  rationale: "Hold the mandate.",
};

// An allocation session's aggregate: the four sleeve weights ARE the
// recommendation, with the same spread, quorum and mean confidence.
const WEIGHTS_REC = {
  type: "bucket_weights",
  weights: { conservative_defi_yield: 0.9, agent_tokens: 0.1, protocol_tokens: 0, real_world_assets: 0 },
  quorum: { active: 5, submitted: 4, absent: 1, participation: 0.8 },
  stances: { bullish: 1, neutral: 1, cautious: 2 },
  meanConfidence: 0.575,
  absent: ["draco"],
  rationale: "Hold the mandate.",
};

// A portfolio recommendation its members wrote: actions and no aggregate. A
// rollup's actions (SESSION_REC's, marked by quorum/stances) are template rows
// derived from no member input, so the history row draws only these.
const AUTHORED_REC = {
  type: "position_actions",
  actions: [
    { token: "USDC", action: "rotate", rationale: "Route the next stable tranche into rmUSDC." },
    { token: "PEAQ", action: "hold", rationale: "Keep the position." },
  ],
  rationale: "Route the stable tranche; keep PEAQ.",
};

// ── Derived member marks (#560, RM-48) ──────────────────────────────────────
// Three real-shaped ids: a manifest slug, a funnel UUID, and a second slug.
const MARK_MEMBERS = [
  { id: "athena", status: "active", name: "Athena", lens: "quant risk", tagline: null, biases: null, mandate: null },
  { id: "46bed5c1-f15b-49cf-ae10-29b5fae1a859", status: "active", name: "Woon", lens: "machine economy", tagline: null, biases: null, mandate: null },
  { id: "robotmoney", status: "active", name: "Robot Money", lens: "institutional treasury", tagline: null, biases: null, mandate: null },
];

// The covenant, as computed values rather than a comment. Cyan is a LINE in
// this system (views.css seams it along the avatar's top edge precisely so it
// never fills a plane) and beacon means loss, which is why subjectDot()
// already withholds it. Neither may appear in a member's figure.
const FORBIDDEN_FILLS = ["#00e5ff", "#ff7a29"];

// RM-100: members render as a register (the Members table). The mark is
// decorative (aria-hidden) and the accessible name lives on the link beside
// it, so a member's mark is addressed through its row rather than through an
// aria-label on the mark.
const markFor = (page: import("@playwright/test").Page, name: string) =>
  page.locator(".rr-members tbody tr", { hasText: name }).locator(".sv__mmark");

test("swarm index: every member renders a distinct derived mark, none of it cyan or beacon", async ({ page }) => {
  await page.route("**/api/swarm/members*", (route) => route.fulfill(json({ members: MARK_MEMBERS })));
  await page.route("**/api/swarm/sessions*", (route) => route.fulfill(json({ sessions: [], nextCursor: null })));

  await page.goto("/swarm");
  const marks = page.locator(".rr-members .sv__mmark svg");
  await expect(marks).toHaveCount(3);

  // Distinct: three members, three different marks. Compared as markup, since
  // the whole point is that the shape and hues differ, not just the seed.
  const shapes = await marks.evaluateAll((els) => els.map((el) => el.innerHTML));
  expect(new Set(shapes).size).toBe(3);

  const fills = await marks.evaluateAll((els) =>
    els.flatMap((el) => [...el.querySelectorAll("[fill]")].map((n) => n.getAttribute("fill")!.toLowerCase())));
  expect(fills.length).toBeGreaterThan(0);
  for (const forbidden of FORBIDDEN_FILLS) expect(fills).not.toContain(forbidden);

  // The mark is decorative, so the accessible name has to come from the link
  // in the same cell. Assert both: exactly one Woon mark, and a named link.
  await expect(markFor(page, "Woon")).toHaveCount(1);
  await expect(page.locator(".rr-members__who a", { hasText: "Woon" })).toHaveCount(1);
});

test("swarm index: a member's mark is the same on every load", async ({ page }) => {
  await page.route("**/api/swarm/members*", (route) => route.fulfill(json({ members: MARK_MEMBERS })));
  await page.route("**/api/swarm/sessions*", (route) => route.fulfill(json({ sessions: [], nextCursor: null })));

  const read = async () => {
    await page.goto("/swarm");
    const mark = markFor(page, "Woon").locator("svg");
    await expect(mark).toBeVisible();
    return mark.innerHTML();
  };
  expect(await read()).toBe(await read());
});

// #625's precedence: manifest avatar.path first, the derived mark second.
// roster-seed.ts sets avatar.path for the three seeded members to files that
// 404 (frontend/public/avatars/ does not exist), so the precedence check must
// treat a 404 the same as "no avatar.path" rather than leaving a broken-image
// icon in the roster. The image request is routed to a real 404 (not merely
// asserted never to fire) so this exercises the actual onerror fallback, not
// just the markup memberAvatarMarkup() produced for it.
test("swarm index: a member's avatar.path that 404s falls back to the derived mark, not a broken image", async ({ page }) => {
  const AVATAR_MEMBERS = [
    { id: "athena", status: "active", name: "Athena", lens: "quant risk", tagline: null, biases: null, mandate: null, avatar: { path: "/avatars/swarm/athena.jpg", source_url: null, credit: "x" } },
  ];
  await page.route("**/api/swarm/members*", (route) => route.fulfill(json({ members: AVATAR_MEMBERS })));
  await page.route("**/api/swarm/sessions*", (route) => route.fulfill(json({ sessions: [], nextCursor: null })));
  await page.route("**/avatars/swarm/athena.jpg", (route) => route.fulfill({ status: 404, body: "not found" }));

  await page.goto("/swarm");
  const avatar = markFor(page, "Athena");
  await expect(avatar.locator("img")).toHaveCount(0);
  await expect(avatar.locator("svg")).toHaveCount(1);
});

// The companion case: a real, loadable avatar.path takes precedence over the
// derived mark, per #625's AC ("manifest avatar.path ... first, derived mark
// second"). A 1x1 GIF is the smallest real image a route handler can fulfill.
const PIXEL_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBTAA7", "base64");

test("swarm index: a member with a loadable avatar.path renders it instead of the derived mark", async ({ page }) => {
  const AVATAR_MEMBERS = [
    { id: "athena", status: "active", name: "Athena", lens: "quant risk", tagline: null, biases: null, mandate: null, avatar: { path: "/avatars/swarm/athena.jpg", source_url: null, credit: "x" } },
  ];
  await page.route("**/api/swarm/members*", (route) => route.fulfill(json({ members: AVATAR_MEMBERS })));
  await page.route("**/api/swarm/sessions*", (route) => route.fulfill(json({ sessions: [], nextCursor: null })));
  await page.route("**/avatars/swarm/athena.jpg", (route) => route.fulfill({ status: 200, contentType: "image/gif", body: PIXEL_GIF }));

  await page.goto("/swarm");
  const avatar = markFor(page, "Athena");
  await expect(avatar.locator("img")).toHaveCount(1);
  await expect(avatar.locator("svg")).toHaveCount(0);
});

// #560's precedence is uploaded art, then the derived mark, then initials.
// A row with no id at all has no seed, so it falls back rather than rendering
// an empty box.
test("swarm index: a member with no seed falls back to initials", async ({ page }) => {
  await page.route("**/api/swarm/members*", (route) =>
    route.fulfill(json({ members: [{ id: "", status: "active", name: "Nameless Agent", lens: null, tagline: null, biases: null, mandate: null }] })));
  await page.route("**/api/swarm/sessions*", (route) => route.fulfill(json({ sessions: [], nextCursor: null })));

  await page.goto("/swarm");
  const avatar = page.locator(".rr-members .sv__mmark").first();
  await expect(avatar).toHaveText("NA");
  await expect(avatar.locator("svg")).toHaveCount(0);
});

// Issue #357's guarantee, RELOCATED. The index row carries no regime: the
// regime is a property of the DAY, so every session that ran on one printed
// the same label and the field distinguished nothing between rows. It is still
// the field's only browser coverage, so it follows the render to the session
// page rather than being deleted with the row.
test("a session's regimeSummary reaches the screen on the session page", async ({ page }) => {
  const session = {
    id: "sess-with-regime",
    date: "2026-07-15",
    subjectId: "woon",
    subjectName: "Woon",
    state: "published",
    windowClosesAt: null,
    publishedAt: "2026-07-15T12:00:00Z",
    regimeSummary: { composite: 0.42, composite_percentile: 0.7, regime: "risk_on" },
    swarmRecommendation: SESSION_REC,
    socialDraftId: null,
    generatedAt: "2026-07-15T11:00:00Z",
  };
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/swarm/members") return route.fulfill(json({ members: [] }));
    if (/^\/api\/swarm\/sessions\/\d{4}-\d{2}-\d{2}\/[^/]+$/.test(pathname)) {
      return route.fulfill(json({ session, takes: [] }));
    }
    if (pathname.startsWith("/api/")) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
    return route.continue();
  });

  await page.goto("/swarm/2026-07-15/woon");
  // "risk_on" reads "Risk-on" in the session's row of facts (RM-225).
  // Anchored: the Composite's tooltip names the regime too.
  const regime = page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Regime/ });
  await expect(regime).toHaveCount(1);
  await expect(regime.locator("b")).toHaveText("Risk-on");
  // The composite rides beside it, from the same summary: its level, as on the
  // regime page, and never its percentile (RM-211).
  const composite = page.locator(".rr-meta .rr-meta__i", { hasText: "Composite" });
  await expect(composite.locator("b")).toHaveText("0.420");
  await expect(composite).not.toContainText("percentile");
});

// A history row states the session's RESULT: the swarm's view, the judge's
// advice and how many analysts filed. Never the synthesis, which is reasoning.
test("a published session's history row states its swarm view, the judge's advice and who took part", async ({ page }) => {
  await page.route("**/api/dashboards/allocation", (route) =>
    route.fulfill(json({
      asOf: "2026-06-02", source: "live", managed: true, buckets: [],
      strategy: [
        { label: "Conservative DeFi Yield", targetPct: 95 }, { label: "Agent Tokens", targetPct: 5 },
        { label: "Protocol Tokens", targetPct: 0 }, { label: "Real World Assets", targetPct: 0 },
      ],
    })));
  const session = (id: string, subjectId: string, subjectName: string, rec: unknown) => ({
    id,
    date: "2026-07-15",
    subjectId,
    subjectName,
    state: "published",
    windowClosesAt: "2026-07-15T12:00:00Z",
    publishedAt: "2026-07-15T12:00:00Z",
    regimeSummary: null,
    swarmRecommendation: rec,
    // The aggregator's joined take bodies. Reasoning, not the result.
    synthesis: "Members converged on concentration as the whole risk.",
    socialDraftId: null,
    generatedAt: "2026-07-15T11:00:00Z",
  });
  await page.route("**/api/swarm/members*", (route) =>
    route.fulfill(json({ members: [{ id: "m1", status: "active", name: "Athena", lens: "macro" }] })));
  await page.route("**/api/swarm/subjects/robotmoney-allocation", (route) =>
    route.fulfill(json({ id: "robotmoney-allocation", name: "Robot Money Allocation", operator: "Robot Money", source: { type: "framework" } })));
  await page.route("**/api/swarm/sessions*", (route) =>
    route.fulfill(json({
      sessions: [
        session("sess-alloc", "robotmoney-allocation", "committee allocation", { ...WEIGHTS_REC, release_safety: { release: "safe", concerns: [] } }),
        session("sess-outcome", "robotmoney-allocation", "committee allocation", AUTHORED_REC),
      ],
      nextCursor: null,
    })));

  await page.goto("/swarm");
  const hist = page.locator(".rr-hist");
  const rows = hist.locator("tbody tr");
  await expect(rows).toHaveCount(2);
  // Each header that carries a tooltip holds its sentence too, so match the
  // label. One subject listed (7 Dec): no Subject column repeating its name.
  await expect(hist.locator("thead th:visible")).toHaveText([/^Session$/, /^Swarm view/, /^Judge advised/]);

  const alloc = rows.nth(0);
  await expect(alloc.locator(".rr-hist__subj")).toBeHidden();
  await expect(alloc.locator("th a")).toHaveText("Jul 15, 2026");
  // The time a row prints is when the session convened, not when it
  // published; the count is views filed of the analysts seated.
  await expect(alloc.locator("th small")).toHaveText("11:00 UTC · 4/5 views");
  await expect(alloc.locator(".sv__stance-badge").first()).toHaveText("cautious");
  // The judge's call, as the badge every swarm page draws: "safe" reads Update.
  await expect(alloc.locator(".rr-advice-badge")).toHaveText("Update");
  await expect(alloc.locator(".rr-advice-badge")).toHaveClass(/rr-advice-badge--update/);

  // A session its members wrote, with no judge and no count: dashes, never a
  // "0 views" that would claim nobody filed.
  const authored = rows.nth(1);
  await expect(authored.locator(".rr-advice-badge")).toHaveCount(0);
  // No judge filed: the cell says so in words, with its reason on hover,
  // never a bare dash (David, 4 Dec).
  await expect(authored.locator("td").nth(2).locator(".rm-tip__btn")).toHaveText("No judgement");
  await expect(authored.locator("td").nth(2).locator(".rm-tip__bub")).toHaveText("The judge filed no judgement for this session, so it carries no advice.");
  await expect(authored.locator("th small")).toHaveText("11:00 UTC");

  // The model portfolio's latest session, in the same words.
  const model = page.locator("#model");
  await expect(model.locator(".rr-advice-badge")).toHaveText("Update");
  await expect(model.locator(".rr-meta__i", { hasText: "Signed views" }).locator("b")).toHaveText("4/5");

  // Neither the synthesis nor a closed window is the result, and no row
  // prints either.
  await expect(hist).not.toContainText("concentration as the whole risk");
  await expect(hist).not.toContainText("window closed", { ignoreCase: true });
});

// The judge's advice is its call as served: "safe" reads Update, "hold" Hold,
// and a session no judge advised on says nothing. The page never derives a
// verdict of its own from the weights.
test("a history row's advice: Update, Hold, or none", async ({ page }) => {
  const session = (id: string, subjectId: string, rec: unknown) => ({
    id, date: "2026-07-15", subjectId, subjectName: subjectId, state: "published",
    windowClosesAt: "2026-07-15T12:00:00Z", publishedAt: "2026-07-15T12:00:00Z",
    regimeSummary: null, swarmRecommendation: rec, synthesis: "", socialDraftId: null, generatedAt: "2026-07-15T11:00:00Z",
  });
  await page.route("**/api/swarm/members*", (route) => route.fulfill(json({ members: [] })));
  await page.route("**/api/swarm/sessions*", (route) =>
    route.fulfill(json({
      sessions: [
        session("s-update", "robotmoney-allocation", { ...WEIGHTS_REC, release_safety: { release: "safe" } }),
        session("s-hold", "robotmoney-allocation", { ...SESSION_REC, release_safety: { release: "hold", concerns: ["Thin."] } }),
        session("s-none", "robotmoney-allocation", null),
      ],
      nextCursor: null,
    })));

  await page.goto("/swarm");
  const rows = page.locator(".rr-hist tbody tr");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0).locator(".rr-advice-badge")).toHaveText("Update");
  await expect(rows.nth(1).locator(".rr-advice-badge")).toHaveText("Hold");
  await expect(rows.nth(1).locator(".rr-advice-badge")).toHaveClass(/rr-advice-badge--hold/);
  await expect(rows.nth(2).locator(".rr-advice-badge")).toHaveCount(0);
  await expect(rows.nth(2)).toContainText("No judgement");
  await expect(page.locator(".rr-hist")).not.toContainText("Rebalance");
  // Every advice badge explains itself, in the one sentence every subject uses.
  const tip = rows.nth(0).locator(".rm-tip__bub").last();
  await expect(tip).toHaveText("Hold keeps the targets; Update rebalances to the swarm’s weights.");
});

// The takes live on the session page, one click from each history row. The
// list route carries counts and no bodies, so loading them on /swarm would be
// one extra request per row on every load of the page.
test("the history loads no session's takes; its row opens the session, which does", async ({ page }) => {
  // A real session id is a uuid, and only that shape routes to the session
  // page (routes.js); a subject can convene twice a day, so the row links by id.
  const SESSION_ID = "5f0c2b7e-3a41-4d6e-9b8a-2c7d1e4f6a90";
  const session = {
    id: SESSION_ID,
    date: "2026-07-15",
    subjectId: "robotmoney-allocation",
    subjectName: "Robot Money Model Portfolio",
    state: "published",
    windowClosesAt: "2026-07-15T12:00:00Z",
    publishedAt: "2026-07-15T12:00:00Z",
    regimeSummary: null,
    swarmRecommendation: SESSION_REC,
    socialDraftId: null,
    generatedAt: "2026-07-15T11:00:00Z",
  };
  const takes = [
    { id: "t1", memberId: "athena", memberName: "Athena", stance: "cautious", confidence: 0.55,
      body: "**REGIME**\n- boilerplate every take repeats.\n\n**SUBJECT**\n- woon through a macro lens: cautious at 0.55 confidence.\n- Concentration is the whole risk here.",
      verified: true },
  ];
  let detailCalls = 0;
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/swarm/members") {
      return route.fulfill(json({
        members: [
          { id: "athena", status: "active", name: "Athena", handle: "athena", lens: "macro" },
          { id: "draco", status: "active", name: "Draco", handle: "draco", lens: "macro" },
        ],
      }));
    }
    if (pathname === "/api/swarm/sessions") return route.fulfill(json({ sessions: [session], nextCursor: null }));
    if (pathname === `/api/swarm/sessions/${SESSION_ID}`) {
      detailCalls += 1;
      return route.fulfill(json({ session, takes }));
    }
    if (pathname.startsWith("/api/")) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
    return route.continue();
  });

  await page.goto("/swarm");
  const row = page.locator(".rr-hist tbody tr");
  await expect(row).toHaveCount(1);
  // The count comes from the list route; the bodies were never asked for.
  await expect(row.locator("th small")).toContainText("4/5 views");
  await expect(page.locator(".rr-take")).toHaveCount(0);
  await expect(page.locator(".sv__body")).not.toContainText("Concentration is the whole risk here.");
  expect(detailCalls).toBe(0);

  const link = row.locator("th a");
  await expect(link).toHaveAttribute("href", `/swarm/sessions/${SESSION_ID}`);
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/swarm/sessions/${SESSION_ID}$`));

  // One request, for the session the reader opened, and its view is there.
  const view = page.locator("#takes .sn__views tbody tr");
  await expect(view).toHaveCount(1);
  await expect(view.locator("th a.rr-lnk")).toHaveText("Athena");
  expect(detailCalls).toBe(1);

  // absent[] is member ids; it is why the count is 4/5 rather than a
  // mystery. Resolved to the roster name, linked to the member page.
  const absent = page.locator("#takes .rr-note a.rr-lnk");
  await expect(absent).toHaveText("Draco");
  await expect(absent).toHaveAttribute("href", "/swarm/members/draco");
});


// Since 7 Dec the site lists the Model Portfolio alone (David, with Lex): the
// retired subjects still convene and keep their URLs, but no list shows them.
// With one subject the history needs no chips and no Subject column, and the
// books section stands down.
test("the history lists the Model Portfolio's sessions alone, and a retired subject's are hidden", async ({ page }) => {
  const session = (id: string, subjectId: string, subjectName: string, rec: unknown) => ({
    id,
    date: "2026-08-29",
    subjectId,
    subjectName,
    state: "published",
    windowClosesAt: "2026-08-29T12:00:00Z",
    publishedAt: "2026-08-29T12:00:00Z",
    regimeSummary: null,
    swarmRecommendation: rec,
    socialDraftId: null,
    generatedAt: "2026-08-29T11:00:00Z",
  });
  await page.route("**/api/swarm/members*", (route) =>
    route.fulfill(json({ members: [{ id: "m1", status: "active", name: "Athena", lens: "macro" }] })));
  await page.route("**/api/swarm/sessions*", (route) =>
    route.fulfill(json({
      sessions: [
        session("sess-alloc", "robotmoney-allocation", "Robot Money Allocation", WEIGHTS_REC),
        session("sess-vault", "robotmoney-vault", "Robot Money Vault", SESSION_REC),
        session("sess-woon", "woon", "Woon Treasury", SESSION_REC),
      ],
      nextCursor: null,
    })));
  await page.route("**/api/swarm/subjects/robotmoney-allocation", (route) =>
    route.fulfill(json({ id: "robotmoney-allocation", name: "Robot Money Allocation", operator: "Robot Money", source: { type: "framework" } })));
  await page.route("**/api/swarm/subjects/robotmoney-vault", (route) =>
    route.fulfill(json({ id: "robotmoney-vault", name: "Robot Money Vault", operator: "Robot Money", source: { type: "vault_tvl" } })));

  await page.goto("/swarm");

  // The total is stated once, in the row of facts.
  await expect(page.locator("#history .rr-sec__aside")).toHaveCount(0);
  await expect(page.locator(".rr-meta__i", { hasText: /^Sessions/ }).locator("b")).toHaveText("1");
  const rows = page.locator(".rr-hist tbody tr");
  await expect(rows).toHaveCount(1);
  await expect(rows.locator("th a")).toHaveAttribute("href", "/swarm/sessions/sess-alloc");
  await expect(page.locator(".rr-hist .rr-hist__subj")).toBeHidden();
  await expect(page.locator("#history .mp-filter")).toBeHidden();
  // The books section stands down: the Model Portfolio has its own block.
  await expect(page.locator("#portfolios")).toHaveCount(0);
  await expect(page.locator("section.sw")).not.toContainText("Robot Money Vault");
  await expect(page.locator("section.sw")).not.toContainText("Woon Treasury");
});


// A tooltip hangs off a column header. A header set `white-space: nowrap`
// once made the bubble INHERIT it and lay its sentence out as one long line
// inside a narrow box. .rm-tip__bub resets every text property its host might
// impose, white-space included; this asserts the reset, not one caller. The
// test sets nowrap on the host itself, so a lost reset cannot pass unnoticed.
test("a tooltip anchored in a nowrap header still wraps its text", async ({ page }) => {
  await page.route("**/api/swarm/members*", (route) =>
    route.fulfill(json({ members: [{ id: "m1", status: "active", name: "Athena", lens: "macro" }] })));
  await page.route("**/api/swarm/sessions*", (route) => route.fulfill(json({ sessions: [], nextCursor: null })));

  await page.goto("/swarm");
  const host = page.locator("#history thead th", { hasText: "Swarm view" });
  const tip = host.locator(".rm-tip");
  await expect(tip).toHaveCount(1);
  await host.evaluate((el) => { (el as HTMLElement).style.whiteSpace = "nowrap"; });
  await expect(host).toHaveCSS("white-space", "nowrap");
  await tip.locator(".rm-tip__btn").click();

  const bub = tip.locator(".rm-tip__bub");
  await expect(bub).toBeVisible();

  const box = await bub.evaluate((el) => ({
    overflowing: el.scrollWidth > el.clientWidth + 1,
    lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)),
    whiteSpace: getComputedStyle(el).whiteSpace,
    chars: el.textContent!.trim().length,
  }));

  expect(box.whiteSpace, "the bubble must not inherit the header's nowrap").toBe("normal");
  expect(box.overflowing, "the bubble's text must fit its own width").toBe(false);
  // Too long for one line at the bubble's measure, and held to two (RM-225).
  expect(box.chars).toBeGreaterThan(70);
  expect(box.lines).toBeGreaterThan(1);
  expect(box.lines).toBeLessThan(4);
});

// Read from the shipped archive (32 sessions, 6 of them the Model Portfolio's,
// the 2026-06-24 one the latest) when the API is down: the model portfolio
// still reads, and the history lists the listed subject's sessions alone.
test("the model portfolio and the history read from the archive when the API is down", async ({ page }) => {
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: "{}" }));

  await page.goto("/swarm");

  const model = page.locator("#model");
  await expect(model.locator("p.rr-k.rr-sub")).toHaveText("Latest session · Jun 24, 2026");
  await expect(model.locator(".rm-mix__row")).toHaveCount(2);
  await expect(model.locator(".rr-cta")).toContainText("Read the Jun 24, 2026 session");

  const history = page.locator("#history");
  await expect(history.locator(".rr-hist tbody tr")).toHaveCount(6);
  await expect(history.locator(".rr-pager")).toHaveCount(0);
});

// The model portfolio block (RM-225): its newest session, the targets in force
// and the newest swarm average as the same bar twice. A newer session that
// published no weights is still the latest session; the average drawn is the
// newest one there is, dated, and marked as not applied.
const TARGETS_DTO = {
  asOf: "2026-11-04", source: "live", managed: true, buckets: [],
  strategy: [
    { label: "Conservative DeFi Yield", targetPct: 50 }, { label: "Protocol Tokens", targetPct: 7 },
    { label: "Real World Assets", targetPct: 29 }, { label: "Hard Assets", targetPct: 14 },
  ],
};
const allocSession = (id: string, date: string, rec: unknown, extra: Record<string, unknown> = {}) => ({
  id, date, subjectId: "robotmoney-allocation", subjectName: "Robot Money Model Portfolio", state: "published",
  windowClosesAt: `${date}T12:52:00Z`, openedAt: `${date}T12:52:00Z`, publishedAt: `${date}T13:07:00Z`, generatedAt: `${date}T12:52:00Z`,
  regimeSummary: null, swarmRecommendation: rec, socialDraftId: null, ...extra,
});
const avgRec = (release: string, weights: Record<string, number>) => ({
  type: "bucket_weights", weights, quorum: { active: 9, submitted: 6, absent: 3 },
  stances: { cautious: 5, neutral: 1 }, release_safety: { release, concerns: [] },
});

test("the model portfolio block: the targets in force against the newest swarm average", async ({ page }) => {
  await page.route("**/api/dashboards/allocation", (route) => route.fulfill(json(TARGETS_DTO)));
  await page.route("**/api/swarm/members*", (route) =>
    route.fulfill(json({ members: [{ id: "m1", status: "active", name: "Athena", lens: "macro" }] })));
  const w = { conservative_defi_yield: 0.543, protocol_tokens: 0.05, real_world_assets: 0.23, hard_assets: 0.177 };
  await page.route("**/api/swarm/sessions*", (route) =>
    route.fulfill(json({
      sessions: [
        allocSession("sess-held", "2026-11-29", { type: "bucket_weights", weights: null, quorum: { active: 9, submitted: 6 }, stances: { cautious: 6 }, release_safety: { release: "hold" } }),
        allocSession("sess-22", "2026-11-22", avgRec("safe", w)),
        allocSession("sess-21", "2026-11-21", avgRec("safe", w)),
        allocSession("sess-18", "2026-11-18", avgRec("safe", w)),
        allocSession("sess-10", "2026-11-10", avgRec("hold", w)),
        allocSession("sess-old", "2026-10-30", avgRec("safe", w)),
      ],
      nextCursor: null,
    })));

  await page.goto("/swarm");
  const model = page.locator("#model");
  await expect(model.locator("p.rr-k.rr-sub")).toHaveText("Latest session · Nov 29, 2026");
  await expect(model.locator(".sw__headline")).toHaveText("Targets unchanged since Nov 4, 2026");
  // Sessions since the targets were set. The Updates the targets did not
  // follow are no longer narrated (David, 4 Dec: copy follows #1813).
  await expect(model.locator(".sw__why")).toHaveText("5 sessions since the last change.");
  await expect(model.locator(".sw__why")).not.toContainText("applied");
  await expect(model.locator(".rr-advice-badge")).toHaveText("Hold");

  const rows = model.locator(".rm-mix__row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator(".rm-mix__k")).toHaveText("Targets in force");
  await expect(rows.nth(0).locator(".rm-mix__seg")).toHaveText(["50.0%", "7.0%", "29.0%", "14.0%"]);
  await expect(rows.nth(0).locator(".rm-mix__seg").first()).toHaveAttribute("data-mark", "series");
  // The newest average there is, dated, at 40%, and marked as not applied.
  await expect(rows.nth(1).locator(".rm-mix__k")).toHaveText("Swarm average, Nov 22Not applied");
  await expect(rows.nth(1).locator(".rm-mix__seg")).toHaveText(["54.3%", "5.0%", "23.0%", "17.7%"]);
  await expect(model.locator(".rm-mix__key")).toHaveText(["Risk-off assets", "Crypto", "US equities", "Gold"]);

  // The ring's explorer, on the bars: a sleeve in focus recedes the others in
  // both bars and opens what it holds; a click keeps it; Escape lets it go.
  // Hover only recedes the other sleeves; the drawer waits for a click, so
  // pointing at the bars never shifts the page.
  await model.locator(".rm-mix__row--cmp .rm-mix__seg").nth(2).hover();
  await expect(model.locator(".rm-mix__seg.is-muted")).toHaveCount(6);
  await expect(model.locator(".rr-x__drawer")).not.toHaveClass(/is-open/);
  const key = model.locator(".rm-mix__key", { hasText: "US equities" });
  await key.click();
  await expect(model.locator(".rm-mix__seg.is-muted")).toHaveCount(6);
  await expect(key).toHaveAttribute("aria-expanded", "true");
  await expect(model.locator(".rr-x__drawer")).toHaveClass(/is-open/);
  await expect(model.locator(".rm-mix__figs")).toHaveText(/Targets in force\s*29\.0%\s*Swarm average\s*23\.0%\s*Difference\s*−6\.0%/);
  await page.keyboard.press("Escape");
  await expect(model.locator(".rr-x__drawer")).not.toHaveClass(/is-open/);

  // The way on is the latest session, which the link names.
  await expect(model.locator(".rr-cta")).toContainText("Read the Nov 29, 2026 session");
  await expect(model.locator(".rr-cta")).toHaveAttribute("href", "/swarm/sessions/sess-held");
  await expect(model.locator(".sw__asides a")).toHaveText(["Targets and performance", "Every session"]);
  await expect(model.locator(".sw__asides a").nth(1)).toHaveAttribute("href", "/swarm/subjects/robotmoney-allocation");
});

test("the model portfolio's session in progress holds the live strip; a retired subject's never does", async ({ page }) => {
  await page.route("**/api/dashboards/allocation", (route) => route.fulfill(json(TARGETS_DTO)));
  const analysts = Array.from({ length: 9 }, (_, i) => ({ id: `a${i}`, status: "active", name: `Analyst ${i}`, role: "member" }));
  await page.route("**/api/swarm/members*", (route) => route.fulfill(json({ members: [...analysts, { id: "j1", status: "active", name: "Themis", role: "judge" }] })));
  await page.route("**/api/swarm/subjects/robotmoney-allocation", (route) =>
    route.fulfill(json({ id: "robotmoney-allocation", name: "Robot Money Model Portfolio", operator: "Robot Money", source: { type: "framework" } })));
  const closes = new Date(Date.now() + 6 * 3600_000).toISOString();
  await page.route("**/api/swarm/sessions*", (route) =>
    route.fulfill(json({
      sessions: [
        { ...allocSession("sess-live", "2026-11-30", null), state: "collecting", publishedAt: null, windowClosesAt: closes, takeCount: 5 },
        // A newer session on a retired subject: it convenes, but the strip
        // never shows it.
        { ...allocSession("sess-woon", "2026-11-30", null), subjectId: "woon", subjectName: "Woon Treasury", state: "collecting", publishedAt: null,
          windowClosesAt: new Date(Date.now() + 12 * 3600_000).toISOString(), takeCount: 7 },
        allocSession("sess-29", "2026-11-29", avgRec("hold", { conservative_defi_yield: 0.5, protocol_tokens: 0.07, real_world_assets: 0.29, hard_assets: 0.14 })),
      ],
      nextCursor: null,
    })));

  await page.goto("/swarm");
  // The live strip names the model portfolio's session, with its count of the
  // analysts seated: the judge files no view and holds no seat a view could fill.
  await expect(page.locator(".sv__live .sv__live-name")).toHaveText("Robot Money Model Portfolio");
  await expect(page.locator(".sv__live")).toContainText("5/9 signed views");
  await expect(page.locator(".sv__live a")).toHaveAttribute("href", "/swarm/sessions/sess-live");
  // The strip already shows it, so the model block does not say it twice.
  await expect(page.locator("#model .sw__now")).toHaveCount(0);
  await expect(page.locator("section.sw")).not.toContainText("Woon Treasury");
  // The facts row counts every member, by role.
  await expect(page.locator(".rr-meta__i", { hasText: /^Members/ })).toHaveText("Members 109 analysts, 1 judge");
});

test("members are listed by role, each with what it last did", async ({ page }) => {
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/swarm/members") {
      return route.fulfill(json({
        members: [
          { id: "athena", handle: "athena", status: "active", name: "Athena", role: "member", operator: "robotmoney", lens: "quant risk", lastTakeAt: "2026-11-27T12:00:00Z" },
          { id: "dm", handle: "dualmint", status: "active", name: "DualMint", role: "member", operator: null, lens: null, lastTakeAt: null },
          { id: "kappa", handle: "kappa", status: "active", name: "Kappa", role: "member", operator: null, lens: null, lastTakeAt: "2026-11-28T06:00:00Z" },
          { id: "themis", handle: "themis", status: "active", name: "Themis", role: "judge", operator: "RM Protocol Labs", lens: "consensus judge" },
          { id: "bouncer", handle: "bouncer", status: "active", name: "Bouncer", role: "judge", operator: "TNT Labs", lens: "Coherence & release" },
        ],
      }));
    }
    // Each member's newest records, a retired subject's first: the row reads
    // the newest one on the listed subject.
    if (pathname === "/api/swarm/members/athena/takes") {
      return route.fulfill(json({ takes: [
        { sessionDate: "2026-11-27", subjectId: "woon", subjectName: "Woon Treasury", sessionState: "published", take: { stance: "bullish", receivedAt: "2026-11-27T07:00:00Z" } },
        { sessionDate: "2026-11-26", subjectId: "robotmoney-allocation", subjectName: "Robot Money Model Portfolio", sessionState: "published", take: { stance: "cautious", receivedAt: "2026-11-26T13:00:00Z" } },
      ] }));
    }
    // A full page with none on the listed subject proves nothing older: dashes,
    // never "Not yet".
    if (pathname === "/api/swarm/members/kappa/takes") {
      return route.fulfill(json({ takes: Array.from({ length: 20 }, (_, i) => (
        { sessionDate: "2026-11-28", subjectId: "woon", subjectName: "Woon Treasury", sessionState: "published", take: { stance: "neutral", receivedAt: `2026-11-28T0${i % 10}:00:00Z` } })) }));
    }
    if (pathname === "/api/swarm/members/themis/judgements") {
      return route.fulfill(json({ judgements: [
        { id: "309", subjectId: "robotmoney-vault", sessionId: "s2", createdAt: "2026-11-27T06:53:09Z", releaseSafety: { release: "hold" } },
        { id: "308", subjectId: "robotmoney-allocation", sessionId: "s1", createdAt: "2026-11-26T13:20:00Z", releaseSafety: { release: "safe" } },
      ] }));
    }
    if (/^\/api\/swarm\/members\/[^/]+\/(takes|judgements)$/.test(pathname)) return route.fulfill(json({ takes: [], judgements: [] }));
    if (pathname === "/api/swarm/sessions") return route.fulfill(json({ sessions: [], nextCursor: null }));
    return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
  });

  await page.goto("/swarm");
  const [analysts, judges] = [page.locator(".rr-members").nth(0), page.locator(".rr-members").nth(1)];
  // One subject listed: no Latest subject column repeating its name.
  await expect(analysts.locator("thead th:visible")).toHaveText(["Analyst", "Operator", "Lens", "Latest view", "Last filed"]);
  await expect(judges.locator("thead th:visible")).toHaveText(["Judge", "Operator", "Lens", "Latest advice", "Last judged"]);

  const athena = analysts.locator("tbody tr", { hasText: "Athena" });
  // Our operator under its one name, the lens with a capital, the latest
  // listed view's stance and when it was filed (not the roster's lastTakeAt,
  // which a retired subject's view can hold). The stance badge carries its
  // tooltip, so its cell is matched by how it starts.
  await expect(athena.locator("td:visible")).toHaveText(["RM Protocol Labs", "Quant risk", /^\s*cautious/, "Nov 26"]);
  const dm = analysts.locator("tbody tr", { hasText: "DualMint" });
  await expect(dm.locator("td:visible")).toHaveText(["Not stated", "Not stated", "–", "Not yet"]);
  const kappa = analysts.locator("tbody tr", { hasText: "Kappa" });
  await expect(kappa.locator("td:visible")).toHaveText(["Not stated", "Not stated", "–", "–"]);

  await expect(judges.locator("tbody tr")).toHaveCount(2);
  const themis = judges.locator("tbody tr", { hasText: "Themis" });
  await expect(themis.locator(".rr-advice-badge")).toHaveText("Update");
  await expect(themis.locator("td").nth(4)).toHaveText("Nov 26");
  await expect(judges.locator("tbody tr", { hasText: "Bouncer" }).locator("td").nth(4)).toHaveText("Not yet");
  await expect(page.locator(".rr-meta__i", { hasText: /^Members/ })).toHaveText("Members 53 analysts, 2 judges");
  await expect(page.locator("section.sw")).not.toContainText("Woon Treasury");
});

// A session waits for its brief: on 2026-09-28 four rows were created at 00:11 to 00:40 UTC and briefed on 09-29 and
// 09-30. `date` and `generatedAt` are when the ROW was created, so the page must show the day and time the session
// opened (`openedAt`), while the link keeps the row's date, which is in the URL and in what members sign.
test("a session that waited for its brief is shown on the day it opened, not the day its row was created", async ({ page }) => {
  await page.route("**/api/swarm/members*", (route) =>
    route.fulfill(json({ members: [{ id: "m1", status: "active", name: "Athena", lens: "macro" }] })));
  await page.route("**/api/swarm/sessions*", (route) =>
    route.fulfill(json({
      sessions: [{
        id: "sess-backlog",
        date: "2026-09-28",
        subjectId: "robotmoney-allocation",
        subjectName: "Robot Money Model Portfolio",
        state: "published",
        windowClosesAt: "2026-09-30T22:33:16Z",
        openedAt: "2026-09-30T16:33:16Z",
        publishedAt: "2026-09-30T22:34:40Z",
        regimeSummary: null,
        swarmRecommendation: AUTHORED_REC,
        synthesis: "x",
        socialDraftId: null,
        generatedAt: "2026-09-28T00:23:59Z",
      }],
      nextCursor: null,
    })));
  await page.goto("/swarm");
  const row = page.locator(".rr-hist tbody tr").first();
  await expect(row.locator("th a")).toHaveText("Sep 30, 2026");
  await expect(row.locator("th small")).toContainText("16:33 UTC");
  await expect(page.locator(".rr-hist")).not.toContainText("Sep 28, 2026");
});

// The history lists sessions newest first by when each OPENED. The API pages by (date, generated_at), both the row's
// creation: on 2026-09-28 one row was created at 00:40 and another at 00:39, yet the later-created one opened on 09-29
// and the earlier on 10-01. Served in API order, Sep 29 printed above Oct 1. (Seen across two subjects; the order is the
// same rule on one.)
test("the history is ordered by when each session opened, not by when its row was created", async ({ page }) => {
  await page.route("**/api/swarm/members*", (route) =>
    route.fulfill(json({ members: [{ id: "m1", status: "active", name: "Athena", lens: "macro" }] })));
  const row = (id: string, subjectId: string, name: string, generatedAt: string, openedAt: string) => ({
    id, date: "2026-09-28", subjectId, subjectName: name, state: "published", windowClosesAt: openedAt,
    openedAt, publishedAt: openedAt, regimeSummary: null, swarmRecommendation: AUTHORED_REC, synthesis: "x", socialDraftId: null, generatedAt,
  });
  await page.route("**/api/swarm/subjects/*", (route) => route.fulfill(json({ id: "x", name: "X", operator: "o", source: { type: "rpc" } })));
  await page.route("**/api/swarm/sessions*", (route) =>
    route.fulfill(json({
      // API order: by (date, generated_at) descending, i.e. creation order.
      sessions: [
        row("sess-a", "robotmoney-allocation", "Allocation", "2026-09-28T00:40:35Z", "2026-09-29T18:26:00Z"),
        row("sess-alloc", "robotmoney-allocation", "Allocation", "2026-09-28T00:39:40Z", "2026-10-01T02:01:00Z"),
      ],
      nextCursor: null,
    })));
  await page.goto("/swarm");
  const dates = page.locator(".rr-hist tbody tr th a");
  await expect(dates).toHaveText(["Oct 1, 2026", "Sep 29, 2026"]);
});
