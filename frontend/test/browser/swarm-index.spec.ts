import { expect, type Page, test } from "@playwright/test";
import { expectNoHiddenTabStops } from "./navigation.ts";

// /swarm, as a research record (RM-121, rebuilt for RM-225): a row of facts,
// analysts and judges, how to join, the model portfolio against the targets in
// force, the Portfolio reviews, the Recommendation history across every
// subject, and How a session runs (David, 9 Dec 2026). Each test seeds a deterministic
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
  // The composite is the briefing's, from the same summary: its level, as on
  // the regime page, and never its percentile (RM-211). The strip states the
  // regime alone (8 Dec).
  const composite = page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Composite/ });
  await expect(composite.locator("b")).toHaveText("0.420");
  await expect(composite).not.toContainText("percentile");
});

// A history row states the session's RESULT: the swarm stance, the judge's
// advice and how many analysts filed. Never the synthesis, which is reasoning.
test("a published session's history row states its swarm stance, the judge's advice and who took part", async ({ page }) => {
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
  // label. The Subject column stays with one subject listed (9 Dec).
  await expect(hist.locator("thead th:visible")).toHaveText([/^Session$/, /^Subject$/, /^Swarm stance/, /^Judge advised/]);
  await expect(page.locator("#hist-h")).toHaveText("Recommendation history");

  const alloc = rows.nth(0);
  await expect(alloc.locator(".rr-hist__subj")).toHaveText("Model portfolio");
  await expect(alloc.locator("th a")).toHaveText("Jul 15, 2026");
  // The time a row prints is when the session convened, not when it
  // published; the count is views filed of the analysts seated.
  await expect(alloc.locator("th small")).toHaveText("11:00 UTC · 4/5 signed views");
  await expect(alloc.locator(".sv__stance-badge").first()).toHaveText("cautious");
  // The judge's call, as the badge every swarm page draws: "safe" reads Update.
  await expect(alloc.locator(".rr-advice-badge")).toHaveText("Update");
  await expect(alloc.locator(".rr-advice-badge")).toHaveClass(/rr-advice-badge--update/);

  // A session its members wrote, with no judge and no count: dashes, never a
  // "0 views" that would claim nobody filed.
  const authored = rows.nth(1);
  await expect(authored.locator(".rr-advice-badge")).toHaveCount(0);
  // No judge filed: the cell says so in words, never a bare dash (David,
  // 4 Dec). The badge is plain: the column's label carries the tip (9 Dec).
  await expect(authored.locator("td").nth(2).locator(".sbj__chip-none")).toHaveText("No judgement");
  await expect(authored.locator("td").nth(2).locator(".rm-tip__bub")).toHaveCount(0);
  await expect(authored.locator("th small")).toHaveText("11:00 UTC");

  // The model portfolio's latest session, in the same words.
  const model = page.locator("#model");
  await expect(model.locator(".rr-advice-badge")).toHaveText("Update");
  await expect(model.locator(".rr-decide__dl > div", { hasText: /^\s*Signed views/ }).locator("dd")).toHaveText("4/5");
  // One definition of the column, as the subject page words it, on the label.
  await expect(model.locator(".rr-decide__dl > div", { hasText: /^\s*Signed views/ }).locator("dt .rm-tip__bub")).toHaveText("Analysts who filed a signed view, of the seats active in the session.");

  // Neither the synthesis nor a closed window is the result, and no row
  // prints either.
  await expect(hist).not.toContainText("concentration as the whole risk");
  await expect(hist).not.toContainText("window closed", { ignoreCase: true });

  // A phone keeps the history's headings for screen readers only: their tips
  // leave the Tab order there (the stacked rows carry the words), and are
  // back in it on a wider screen.
  await expectNoHiddenTabStops(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(hist.locator("thead .rm-tip__btn").first()).toHaveAttribute("tabindex", "-1");
  await expectNoHiddenTabStops(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(hist.locator("thead .rm-tip__btn").first()).not.toHaveAttribute("tabindex", "-1");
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
  // The badges are plain; the column's label explains them, in the one
  // sentence every subject uses (David, 9 Dec 2026).
  await expect(rows.nth(0).locator(".rm-tip__bub")).toHaveCount(0);
  await expect(page.locator(".rr-hist thead th").last().locator(".rm-tip__bub")).toHaveText("Update: adopt the swarm recommendation as the weights. Hold: keep the weights in force.");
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
  await expect(row.locator("th small")).toContainText("4/5 signed views");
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

  // No "No view from" line under the views (David, 11 Dec): the count
  // carries it.
  await expect(page.locator("#takes .rr-note")).toHaveCount(0);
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
  await expect(page.locator(".rr-hist .rr-hist__subj")).toHaveText("Model portfolio");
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
  const host = page.locator("#history thead th", { hasText: "Swarm stance" });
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
// still reads, and the Sessions table lists the listed subject's newest five.
test("the model portfolio and the history read from the archive when the API is down", async ({ page }) => {
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: "{}" }));

  await page.goto("/swarm");

  const model = page.locator("#model");
  // One heading: the latest session is the panel's first row (David, 9 Dec).
  await expect(model.locator('[data-k="Latest published session"] dd a')).toHaveText("Jun 24, 2026");
  // The swarm recommendation's ring beside the table that sets it against
  // the targets in force.
  await expect(model.locator(".mpf__ring")).toHaveCount(1);
  // The heading and the column name the mix: the ring's centre is blank at rest (11 Dec).
  await expect(model.locator(".mpf__ring figcaption span")).toHaveText("");
  expect(await model.locator(".mpf__targets tbody tr").count()).toBeGreaterThan(0);
  await expect(model.locator(".rr-cta, .sw__headline, p.rr-k.rr-sub")).toHaveCount(0);

  const history = page.locator("#history");
  await expect(history.locator(".rr-hist tbody tr th a")).toHaveText(["Jun 24, 2026", "Jun 21, 2026", "Jun 17, 2026", "Jun 13, 2026", "Jun 9, 2026"]);
  await expect(history.locator(".rr-pager")).toHaveCount(0);
  await expect(history.locator(".mpf__more a")).toHaveText("See all sessions");
});

// The model portfolio block (RM-225): its newest session, and the newest swarm
// recommendation as a ring beside a table that sets it against the targets in
// force. A newer session that published no weights is still the latest
// session; the recommendation drawn is the newest one there is, dated.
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

test("the model portfolio block: the targets in force against the newest swarm recommendation", async ({ page }) => {
  // The targets name what US equities holds, for the breakdown below.
  const dto = { ...TARGETS_DTO, buckets: TARGETS_DTO.strategy.map((b) => ({ label: b.label, items: b.label === "Real World Assets" ? [{ label: "SPY", targetPct: 100 }] : [] })) };
  await page.route("**/api/dashboards/allocation", (route) => route.fulfill(json(dto)));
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
  // The recommendation's session record: its count is of the views with
  // weights, never the quorum (RM-225 round 4), so one view without weights
  // leaves six of the seven counted.
  const views = [...Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, memberId: `m${i}`, memberName: `Analyst ${i}`, weights: [{ bucket: "conservative_defi_yield", weight: 0.5 }] })),
    { id: "t6", memberId: "m6", memberName: "Analyst 6", weights: null }];
  await page.route("**/api/swarm/sessions/sess-22", (route) => route.fulfill(json({ session: allocSession("sess-22", "2026-11-22", avgRec("safe", w)), takes: views })));

  await page.goto("/swarm");
  const model = page.locator("#model");
  // The decision part (David, 9 Dec 2026): the session it reads, labelled as
  // the latest published one, then the advice, the stance, the views, the
  // weights' outcome and their last change, linked to their history.
  const dec = model.locator(".rr-decide__dl > div");
  await expect(dec.locator("dt button")).toHaveText(["Latest published session", "Judge", "Judge advised", "Swarm stance", "Signed views", "Current weights", "Last weights change"]);
  await expect(dec.nth(0).locator("dd a")).toHaveText("Nov 29, 2026");
  await expect(dec.nth(6).locator("dd a")).toHaveText("Nov 4, 2026");
  await expect(dec.nth(6).locator("dd a")).toHaveAttribute("href", "/model-portfolio#history");
  await expect(dec.nth(5).locator("dd")).toHaveText("Unchanged");
  // No count of sessions since (David, 9 Dec 2026).
  await expect(model).not.toContainText("Unchanged for");
  await expect(model.locator(".rr-advice-badge")).toHaveText("Hold");

  // The session's most common stance, under its own name.
  await expect(dec.nth(3).locator(".sv__stance-badge")).toHaveText("cautious");

  // One mix is a ring, a comparison a table (David, 8 Dec 2026): the ring is
  // the newest swarm recommendation there is, the table sets it against the
  // targets in force, with the difference drawn as a strip either side of zero.
  const table = model.locator(".mpf__targets");
  await expect(table.locator("thead th")).toHaveText([/^Sleeve$/, /^Current/, /^Swarm recommendation/]);
  const rows = table.locator("tbody tr");
  await expect(rows.locator("th")).toHaveText(["Risk-off assets", "Crypto", "US equities", "Gold"]);
  await expect(rows.locator("td:nth-of-type(1)")).toHaveText(["50.0%", "7.0%", "29.0%", "14.0%"]);
  await expect(rows.locator("td:nth-of-type(2) b")).toHaveText(["54.3%", "5.0%", "23.0%", "17.7%"]);
  await expect(rows.locator("td:nth-of-type(2) .rr-x__d")).toHaveText(["+4.3%", "−2.0%", "−6.0%", "+3.7%"]);
  // Green up, warn down; one scale for the column (the largest move, 6.0,
  // rounds up to 10), so each strip reads at its true proportion.
  const strips = rows.locator(".rr-x__d");
  await expect(strips.nth(0)).toHaveClass(/\bup\b/);
  await expect(strips.nth(1)).toHaveClass(/\bdown\b/);
  await expect(strips.nth(2)).toHaveClass(/\bdown\b/);
  await expect(strips.nth(3)).toHaveClass(/\bup\b/);
  // Each sleeve keeps its one hue, on its swatch and on its arc, in the
  // published order; both are declared series marks.
  const hues = ["#5fb3a1", "#b5e05a", "#9b7bf0", "#f0dca0"];
  const swatches = rows.locator("th i");
  await expect(swatches.first()).toHaveAttribute("data-mark", "series");
  expect(await swatches.evaluateAll((els) => els.map((e) => e.getAttribute("style")))).toEqual(hues.map((h) => `background:${h}`));
  const arcs = model.locator(".mpf__ring circle[data-sleeve]");
  expect(await arcs.evaluateAll((els) => els.map((e) => e.getAttribute("stroke")))).toEqual(hues);
  expect(await arcs.evaluateAll((els) => els.map((e) => e.getAttribute("data-sleeve")))).toEqual(["conservative_defi_yield", "protocol_tokens", "real_world_assets", "hard_assets"]);
  await expect(arcs.first()).toHaveAttribute("data-mark", "series");
  await expect(model.locator(".mpf__ring .sv__wdonut-host")).toHaveAttribute("aria-label", "Swarm recommendation: Risk-off assets 54.3%, Crypto 5.0%, US equities 23.0%, Gold 17.7%");
  await expect(model.locator(".mpf__ring figcaption")).toHaveText(/^\s*$/);
  // Each column defines itself in its header's tooltip. A newer session that
  // published no weights is still the latest session; the recommendation drawn
  // is the newest one there is, and its column dates it.
  const tips = table.locator("thead .rm-tip__bub");
  await expect(tips).toHaveText([
    "The weights in force, set Nov 4, 2026.",
    "The mean of the six signed views' weights from the session of Nov 22, 2026, sleeve by sleeve. Each view counts the same.",
  ]);

  // The ring and the table, one explorer: a sleeve in focus recedes the
  // others on both and the ring's centre names it. Hover only recedes; the
  // breakdown waits for a click, so pointing at the table never shifts the page.
  await rows.nth(2).hover();
  await expect(table.locator("tbody tr.is-dim")).toHaveCount(3);
  await expect(model.locator(".mpf__ring circle.is-muted")).toHaveCount(3);
  await expect(model.locator(".mpf__ring figcaption")).toHaveText(/^\s*23\.0%\s*US equities\s*$/);
  await expect(model.locator(".rr-x__group.is-open")).toHaveCount(0);
  // A click keeps it and opens what it holds under its row; Escape lets it go.
  const pick = rows.nth(2).locator(".rr-x__pick");
  await pick.click();
  await expect(pick).toHaveAttribute("aria-expanded", "true");
  // Inside the table, under US equities, in its colour: its share of the
  // sleeve, and of the current weights in that column (David, 9 Dec 2026).
  const sub = model.locator(".rr-x__group.is-open .rr-x__sub:not(.rr-x__subnote)");
  await expect(sub).toHaveCount(1);
  await expect(sub.locator("th")).toHaveText(/^\s*SPY\s*$/);
  await expect(sub.locator("td").first()).toHaveText("29.0%");
  await expect(model.locator(".rr-x__group.is-open > tr").first()).toContainText("US equities");
  await expect(table.locator("tbody tr.is-dim")).toHaveCount(3);
  await page.keyboard.press("Escape");
  await expect(model.locator(".rr-x__group.is-open")).toHaveCount(0);

  // The way on is the latest session, which the link names.
  await expect(model.locator('[data-k="Latest published session"] dd a')).toHaveText("Nov 29, 2026");
  await expect(model.locator('[data-k="Latest published session"] dd a')).toHaveAttribute("href", "/swarm/sessions/sess-held");
  // One "See all sessions" on the page, under the history table (8 Dec).
  await expect(model.locator(".sw__asides a")).toHaveText(["See weights and performance"]);
  await expect(page.getByRole("link", { name: "See all sessions" })).toHaveCount(1);

  // The Sessions table holds the newest five, newest first, with no pager:
  // every session is the subject page's All sessions table, one link away
  // (David, 8 Dec 2026).
  const history = page.locator("#history");
  await expect(history.locator(".rr-hist tbody tr th a")).toHaveText(["Nov 29, 2026", "Nov 22, 2026", "Nov 21, 2026", "Nov 18, 2026", "Nov 10, 2026"]);
  await expect(history.locator(".rr-pager")).toHaveCount(0);
  await expect(history).not.toContainText("Show more");
  const every = history.locator(".mpf__more a");
  await expect(every).toHaveText("See all sessions");
  await expect(every).toHaveAttribute("href", "/swarm/subjects/robotmoney-allocation#sessions");
});

test("the model portfolio's session in progress holds the live strip; a retired subject's never does", async ({ page }) => {
  await page.route("**/api/dashboards/allocation", (route) => route.fulfill(json(TARGETS_DTO)));
  const analysts = Array.from({ length: 9 }, (_, i) => ({ id: `a${i}`, status: "active", name: `Analyst ${i}`, role: "member" }));
  await page.route("**/api/swarm/members*", (route) => route.fulfill(json({ members: [...analysts, { id: "j1", status: "active", name: "Themis", role: "judge" }] })));
  await page.route("**/api/swarm/subjects/robotmoney-allocation", (route) =>
    route.fulfill(json({ id: "robotmoney-allocation", name: "Robot Money Model Portfolio", operator: "Robot Money", source: { type: "framework" } })));
  const closes = new Date(Date.now() + 6 * 3600_000).toISOString();
  // The model portfolio's next session, as the route serves it for that
  // subject alone (#1831). Not the collecting row's close, so the strip is
  // seen to read the served value; the swarm-wide value is another subject's.
  const served = new Date(Date.now() + 7 * 3600_000).toISOString();
  await page.route(/\/api\/swarm\/sessions\?.*subject=robotmoney-allocation/, (route) =>
    route.fulfill(json({ sessions: [], nextCursor: null, nextSessionAt: closes, subjectNextSessionAt: served })));
  await page.route(/\/api\/swarm\/sessions\?(?!.*subject=)/, (route) =>
    route.fulfill(json({
      nextSessionAt: closes,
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

  // The session's own record: two views so far.
  const view = (id: string, stance: string, w: [number, number, number, number]) => ({ id, memberId: id, memberName: id, stance,
    weights: [{ bucket: "conservative_defi_yield", weight: w[0] }, { bucket: "protocol_tokens", weight: w[1] }, { bucket: "real_world_assets", weight: w[2] }, { bucket: "hard_assets", weight: w[3] }] });
  await page.route("**/api/swarm/sessions/sess-live", (route) => route.fulfill(json({
    // The seats it names (#1802): seven, two still to file.
    session: { ...allocSession("sess-live", "2026-11-30", null), state: "collecting", publishedAt: null, windowClosesAt: closes,
      seated: Array.from({ length: 7 }, (_, i) => ({ handle: `a${i}`, name: `Analyst ${i}` })),
      stillToFile: [{ handle: "a5", name: "Analyst 5" }, { handle: "a6", name: "Analyst 6" }] },
    takes: [view("v1", "cautious", [0.56, 0.06, 0.24, 0.14]), view("v2", "cautious", [0.54, 0.05, 0.25, 0.16])],
  })));

  await page.goto("/swarm");
  // While it collects, the section is about it (David, 9 Dec 2026), as the
  // subject page's lead is: the ring and table the mean of the views so
  // far, the panel the session in progress with the judge still to advise.
  const dec = page.locator("#model .rr-decide__dl > div");
  await expect(dec.locator("dt button")).toHaveText(["Session in progress", "Judge", "Judge advised", "Swarm stance", "Signed views", "Still to file", "Current weights", "Last weights change"]);
  await expect(dec.nth(0).locator("dd a")).toHaveAttribute("href", "/swarm/sessions/sess-live");
  // Of the seats the session names, and who is still to file (#1802).
  await expect(page.locator('#model [data-k="Signed views"] dd')).toHaveText("5/7");
  await expect(page.locator('#model [data-k="Still to file"] dd')).toHaveText("Analyst 5, Analyst 6");
  await expect(page.locator('#model [data-k="Still to file"] dd a').first()).toHaveAttribute("href", "/swarm/members/a5");
  await expect(dec.nth(1).locator("dd")).toHaveText("–");
  await expect(dec.nth(2).locator(".rr-advice-badge--pending")).toHaveText("Pending");
  await expect(dec.nth(3).locator(".sv__stance-badge")).toHaveText("cautious");
  await expect(page.locator("#model .mpf__targets tbody tr").first().locator("td").last()).toHaveText(/^55\.0%/);
  await expect(page.locator("#model .mpf__targets thead .rm-tip__bub").last()).toHaveText(/^So far/);
  await expect(page.locator("#model")).not.toContainText("Latest published session");
  // The live strip sits in the model portfolio's own section, as on its
  // subject page, with its count of the analysts seated: the judge files no
  // view and holds no seat a view could fill. One strip on the page.
  await expect(page.locator(".sv__live")).toHaveCount(1);
  // The count is the panel's "Signed views", never the strip's too (11 Dec).
  await expect(page.locator("#model .sv__live")).not.toContainText("signed views filed");
  await expect(page.locator("#model .sv__live a")).toHaveAttribute("href", "/swarm/sessions/sess-live");
  await expect(page.locator("section.sw")).not.toContainText("Woon Treasury");
  // The facts row counts analysts and judges apart.
  await expect(page.locator(".rr-meta__i", { hasText: /^Analysts/ })).toHaveText("Analysts 9");
  await expect(page.locator(".rr-meta__i", { hasText: /^Judges/ })).toHaveText("Judges 1");
  // And its two dates (9 Dec): the latest published session, and the model
  // portfolio's next, as the sessions route serves it for that subject
  // (#1831). Neither the swarm-wide value nor the retired subject's close.
  const latest = page.locator(".rr-meta__i", { hasText: /^Latest session/ });
  await expect(latest).toHaveText("Latest session Nov 29, 2026");
  await expect(latest.locator("a")).toHaveAttribute("href", "/swarm/sessions/sess-29");
  const at = new Date(served);
  const day = at.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  const hm = at.toISOString().slice(11, 16);
  await expect(page.locator(".rr-meta__i", { hasText: /^Next session/ })).toHaveText(`Next session ${day}, ${hm} UTC`);
  // The order David set on 9 Dec: who is in it and how to join, then the
  // model portfolio, its history, and how a session runs.
  const order = await page.locator("section.sw section.rr-sec").evaluateAll((els) => els.map((e) => e.id));
  expect(order).toEqual(["members", "join", "model", "history", "how"]);
});

async function mockAllocation(page: Page) {
  await page.route("**/api/dashboards/allocation", (route) => route.fulfill(json(TARGETS_DTO)));
  await page.route("**/api/swarm/members*", (route) => route.fulfill(json({ members: [{ id: "a0", status: "active", name: "Analyst 0", role: "member" }] })));
  await page.route("**/api/swarm/subjects/robotmoney-allocation", (route) =>
    route.fulfill(json({ id: "robotmoney-allocation", name: "Robot Money Model Portfolio", operator: "Robot Money", source: { type: "framework" } })));
}

// Views filed while the window is open are sealed: they carry no weights, so
// there is no mix to draw, and the section must not say none was filed.
for (const c of [
  { name: "sealed views", n: 6, text: "6 signed views filed. Their weights show when the window closes." },
  { name: "no view", n: 0, text: "No signed view filed yet in this session." },
]) {
  test(`a model portfolio session collecting with ${c.name} says what was filed`, async ({ page }) => {
    await mockAllocation(page);
    const closes = new Date(Date.now() + 6 * 3600_000).toISOString();
    const live = { ...allocSession("sess-live", "2026-11-30", null), state: "collecting", publishedAt: null, windowClosesAt: closes, takeCount: c.n };
    await page.route("**/api/swarm/sessions?*", (route) => route.fulfill(json({ sessions: [
      live,
      allocSession("sess-29", "2026-11-29", avgRec("hold", { conservative_defi_yield: 0.5, protocol_tokens: 0.07, real_world_assets: 0.29, hard_assets: 0.14 })),
    ], nextCursor: null })));
    await page.route("**/api/swarm/sessions/sess-live", (route) => route.fulfill(json({ session: live,
      takes: Array.from({ length: c.n }, (_, i) => ({ id: `t${i}`, member_id: `a${i}`, member_name: `Analyst ${i}`, revision: 1, received_at: "2026-11-30T09:00:00Z", sealed: true })) })));
    await page.goto("/swarm");
    await expect(page.locator("#model .rm-nodata .rr-empty__t")).toHaveText(c.text);
  });
}

// A session whose consensus rule weighted the views never says each counts
// the same; the plain mean above keeps its sentence.
test("a recommendation weighted by the judges' scores says so in its column", async ({ page }) => {
  await mockAllocation(page);
  const rec = { ...avgRec("hold", { conservative_defi_yield: 0.5, protocol_tokens: 0.07, real_world_assets: 0.29, hard_assets: 0.14 }), consensus_rule: "reputation-weighted-v1" };
  const s = allocSession("sess-29", "2026-11-29", rec);
  await page.route("**/api/swarm/sessions?*", (route) => route.fulfill(json({ sessions: [s], nextCursor: null })));
  await page.route("**/api/swarm/sessions/sess-29", (route) => route.fulfill(json({ session: s,
    takes: ["a", "b"].map((id) => ({ id, memberId: id, memberName: id, stance: "cautious", weights: [{ bucket: "conservative_defi_yield", weight: 1 }] })) })));
  await page.goto("/swarm");
  await expect(page.locator("#model .mpf__targets thead .rm-tip__bub").last()).toHaveText(
    "The two signed views' weights from the session of Nov 29, 2026, combined sleeve by sleeve. The judges' honesty scores set how much each view counts.");
});

test("with no model portfolio session collecting, the facts row shows no next session", async ({ page }) => {
  await page.route("**/api/dashboards/allocation", (route) => route.fulfill(json(TARGETS_DTO)));
  await page.route("**/api/swarm/members*", (route) => route.fulfill(json({ members: [{ id: "a1", status: "active", name: "Analyst 1", role: "member" }] })));
  await page.route("**/api/swarm/sessions*", (route) =>
    route.fulfill(json({
      sessions: [allocSession("sess-29", "2026-11-29", avgRec("hold", { conservative_defi_yield: 0.5, protocol_tokens: 0.07, real_world_assets: 0.29, hard_assets: 0.14 }))],
      // Served for whichever subject convenes next: never shown as the model portfolio's.
      nextSessionAt: new Date(Date.now() + 3600_000).toISOString(),
      // The model portfolio's own (#1831): none open.
      ...(new URL(route.request().url()).searchParams.get("subject") === "robotmoney-allocation" ? { subjectNextSessionAt: null } : {}),
      nextCursor: null,
    })));
  await page.goto("/swarm");
  await expect(page.locator(".rr-meta__i", { hasText: /^Latest session/ })).toHaveText("Latest session Nov 29, 2026");
  await expect(page.locator(".rr-meta__i", { hasText: /^Next session/ })).toHaveCount(0);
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
        // Filed after midnight for the 26th's session: the row dates the session.
        { sessionDate: "2026-11-26", subjectId: "robotmoney-allocation", subjectName: "Robot Money Model Portfolio", sessionState: "published", take: { stance: "cautious", receivedAt: "2026-11-27T03:49:00Z" } },
      ] }));
    }
    // A full page with none on the listed subject proves nothing older: a dash.
    if (pathname === "/api/swarm/members/kappa/takes") {
      return route.fulfill(json({ takes: Array.from({ length: 20 }, (_, i) => (
        { sessionDate: "2026-11-28", subjectId: "woon", subjectName: "Woon Treasury", sessionState: "published", take: { stance: "neutral", receivedAt: `2026-11-28T0${i % 10}:00:00Z` } })) }));
    }
    if (pathname === "/api/swarm/members/themis/judgements") {
      return route.fulfill(json({ judgements: [
        { id: "309", subjectId: "robotmoney-vault", sessionId: "s2", createdAt: "2026-11-27T06:53:09Z", releaseSafety: { release: "hold" } },
        // Written the day after the session it judged: the row dates the
        // session, as the judge's own page does.
        { id: "308", subjectId: "robotmoney-allocation", sessionId: "s1", sessionDate: "2026-11-25", createdAt: "2026-11-26T13:20:00Z", releaseSafety: { release: "safe" } },
      ] }));
    }
    if (/^\/api\/swarm\/members\/[^/]+\/(takes|judgements)$/.test(pathname)) return route.fulfill(json({ takes: [], judgements: [] }));
    if (pathname === "/api/swarm/sessions") return route.fulfill(json({ sessions: [], nextCursor: null }));
    return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
  });

  await page.goto("/swarm");
  const [analysts, judges] = [page.locator(".rr-members").nth(0), page.locator(".rr-members").nth(1)];
  // One subject listed: no Latest subject column repeating its name.
  // Both tables date a member's latest activity on one clock, the session's
  // day, under one header and one tip (David, 8 Dec 2026).
  // Every column explains itself (David, 9 Dec 2026).
  await expect(analysts.locator("thead th:visible button")).toHaveText(["Analyst", "Operator", "Lens", "Latest view", "Latest session"]);
  await expect(judges.locator("thead th:visible button")).toHaveText(["Judge", "Operator", "Lens", "Latest advice", "Latest session"]);
  await expect(analysts.locator("thead th:visible .rm-tip__bub")).toHaveCount(5);
  await expect(judges.locator("thead th:visible .rm-tip__bub")).toHaveCount(5);
  const dateTip = "The day of the latest session it filed in: a signed view for an analyst, a judgement for a judge.";
  await expect(analysts.locator("thead th").last().locator(".rm-tip__bub")).toHaveText(dateTip);
  await expect(judges.locator("thead th").last().locator(".rm-tip__bub")).toHaveText(dateTip);

  const athena = analysts.locator("tbody tr", { hasText: "Athena" });
  // Our operator under its one name, the lens with a capital, the latest
  // listed view's stance and its session's day (not when it was filed, and not
  // the roster's lastTakeAt, which a retired subject's view can hold). The stance badge carries its
  // tooltip, so its cell is matched by how it starts.
  await expect(athena.locator("td:visible")).toHaveText(["RM Protocol Labs", "Quant risk", /^\s*cautious/, "Nov 26"]);
  // The day links to that session.
  await expect(athena.locator("td").last().locator("a")).toHaveAttribute("href", "/swarm/2026-11-26/robotmoney-allocation");
  // An empty cell is a dash in every table (David, 9 Dec 2026).
  const dm = analysts.locator("tbody tr", { hasText: "DualMint" });
  await expect(dm.locator("td:visible")).toHaveText(["Not stated", "Not stated", "–", "–"]);
  const kappa = analysts.locator("tbody tr", { hasText: "Kappa" });
  await expect(kappa.locator("td:visible")).toHaveText(["Not stated", "Not stated", "–", "–"]);

  await expect(judges.locator("tbody tr")).toHaveCount(2);
  const themis = judges.locator("tbody tr", { hasText: "Themis" });
  await expect(themis.locator(".rr-advice-badge")).toHaveText("Update");
  await expect(themis.locator("td").nth(4)).toHaveText("Nov 25");
  await expect(themis.locator("td").nth(4).locator("a")).toHaveAttribute("href", "/swarm/2026-11-25/robotmoney-allocation");
  await expect(judges.locator("tbody tr", { hasText: "Bouncer" }).locator("td").nth(4)).toHaveText("–");
  await expect(page.locator(".rr-meta__i", { hasText: /^Analysts/ })).toHaveText("Analysts 3");
  await expect(page.locator(".rr-meta__i", { hasText: /^Judges/ })).toHaveText("Judges 2");
  await expect(page.locator("section.sw")).not.toContainText("Woon Treasury");
  // The outcome step names no advice word, and the footnote names the one
  // portfolio the swarm reviews (RM-225, 8 Dec).
  const outcomeStep = page.locator("#how .rr-steps > div").last();
  await expect(outcomeStep.locator(".rr-steps__t")).toHaveText("The weights update, or stay");
  await expect(outcomeStep.locator(".rr-steps__d")).toHaveText("When an Update is applied, the swarm recommendation becomes the weights in force. Otherwise they stay.");
  // No footnote: who does what reads on /disclaimer, the footer's link (David, 8 Dec 2026).
  await expect(page.locator(".rr-advice-foot")).toHaveCount(0);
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
