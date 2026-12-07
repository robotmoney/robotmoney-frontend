import { expect, test, type Page } from "@playwright/test";

// The consensus judge in public (lib/judgements.js). A judgement is its own
// record with its own page, as a take is; a session shows one judge for now
// (the one its recommendation carries; several judges wait on the backend);
// the release call is a Hold or Update badge where the recommendation moves
// the target, the data's "safe" never printed (on a money page it reads as a
// safety claim). A seated judge
// files no take, so it is neither absent from a session nor a seat in any
// "n of m".
//
// The API is stubbed per test; every route a test does not name answers 404.

const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
const notFound = { status: 404, contentType: "application/json", body: JSON.stringify({ error: "not_found" }) };

async function stub(page: Page, routes: Record<string, unknown>, seen: string[] = []): Promise<void> {
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    seen.push(pathname);
    if (!(pathname in routes)) return route.fulfill(notFound);
    const body = routes[pathname];
    return typeof body === "number" ? route.fulfill({ status: body, contentType: "application/json", body: "{}" }) : route.fulfill(json(body));
  });
}

const S1 = "5d0c6d9e-1111-4a4b-9c9c-000000000001";
const S2 = "5d0c6d9e-2222-4a4b-9c9c-000000000002";

const ROSTER = {
  members: [
    { id: "m-athena", handle: "athena", status: "active", role: "member", name: "Athena", lens: "macro" },
    { id: "m-woon", handle: "woon", status: "active", role: "member", name: "Woon", lens: "treasury" },
    { id: "m-shodai", handle: "shodai", status: "active", role: "member", name: "ShodAI", lens: "risk" },
    { id: "m-max", handle: "maximus", status: "active", role: "member", name: "Maximus", lens: "swarm" },
    { id: "m-dual", handle: "dualmint", status: "active", role: "member", name: "DualMint", lens: "swarm" },
    { id: "m-themis", handle: "themis", status: "active", role: "judge", name: "Themis", lens: "consensus arbitration" },
  ],
};

const TAKES = [
  ["m-athena", "athena", "Athena", "constructive", 0.62],
  ["m-woon", "woon", "Woon", "constructive", 0.58],
  ["m-shodai", "shodai", "ShodAI", "neutral", 0.6],
].map(([memberId, memberHandle, memberName, stance, confidence]) => ({
  id: `take-${memberHandle}`, memberId, memberHandle, memberName, stance, confidence,
  body: `${String(memberName).toUpperCase()} BODY`, verified: true, archival: false,
}));

const DISAGREEMENT = {
  topic: "Whether the agent-token sleeve earns its 5%",
  positions: [
    { member_id: "m-athena", view: "The sleeve is sized for optionality, and 5% is that." },
    { member_id: "m-shodai", view: "SHODAI BODY" },
  ],
  what_settles: "Whether agent-token volume holds above its 90-day median through the next session.",
};

const THIN_HOLD = {
  release: "hold", thinly_supported: true, take_count: 3, min_takes: 4,
  concerns: [
    "Thinly supported: 3 takes submitted, below the minimum of 4 for this session.",
    "The takes do not address the brief's liquidity question.",
  ],
};
const SAFE = { release: "safe", thinly_supported: false, take_count: 3, min_takes: 3, concerns: [] };

const THEMIS_PROSE = "Three takes read the regime as risk-on and keep the book in conservative yield; none argues for moving the target.";
const HOUSE_PROSE = "The takes agree on the target and differ only on how long the agent-token sleeve should stay small.";

// A published allocation session a seated judge worked on, as the aggregator
// writes it today: the judge is counted in quorum.active and listed absent.
function judgedSession(id: string, judge: Record<string, unknown> | null) {
  return {
    id, date: "2026-09-17", subjectId: "robotmoney-allocation", subjectName: "Robot Money Allocation", state: "published",
    generatedAt: "2026-09-17T09:00:00Z", windowClosesAt: "2026-09-17T09:40:00Z",
    regimeSummary: null,
    synthesis: "3 of 6 members (50% participation) reviewed Robot Money Allocation.",
    swarmRecommendation: {
      type: "bucket_weights",
      // Moves the target, so the judges' calls have something to act on.
      weights: { conservative_defi_yield: 0.9, agent_tokens: 0.1, protocol_tokens: 0, real_world_assets: 0 },
      quorum: { active: 6, submitted: 3, absent: 3, participation: 0.5 },
      stances: { constructive: 2, neutral: 1 },
      meanConfidence: 0.6,
      absent: ["m-themis", "m-max", "m-dual"],
      consensus: ["3 of 6 members submitted."],
      rationale: judge ? THEMIS_PROSE : "Majority stance is constructive (2 of 3 submitted takes), mean confidence 0.60.",
      disagreements: judge ? [DISAGREEMENT] : [],
      ...(judge ? { release_safety: THIN_HOLD, judge } : {}),
    },
  };
}

const THEMIS_BLOCK = {
  source: "model", model: "deepseek-v4-flash", prompt_hash: "a".repeat(64), inputs_digest: "b".repeat(64),
  judged_by: "m-themis", judged_by_member_id: "m-themis",
};

const judgement = (over: Record<string, unknown>) => ({
  id: "41", sessionId: S1, subjectId: "robotmoney-allocation", sessionDate: "2026-09-17",
  judgedBy: "m-themis", judgedByMemberId: "m-themis", source: "model", model: "deepseek-v4-flash",
  promptHash: "3f9a1c0e5b7d2a64c1e8f0b39d7a5c2e1f4b6a8d0c3e5f7a9b1d3c5e7f9a0b2c",
  inputsDigest: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d",
  rationale: THEMIS_PROSE, disagreements: [DISAGREEMENT], releaseSafety: THIN_HOLD, recommendsWeights: true, createdAt: "2026-09-17T10:00:00Z",
  ...over,
});
const THEMIS_J = judgement({});
const HOUSE_J = judgement({
  id: "42", judgedBy: "robotmoney-in-house", judgedByMemberId: null, rationale: HOUSE_PROSE,
  disagreements: [], releaseSafety: SAFE, createdAt: "2026-09-17T10:05:00Z",
});

const noSafe = async (page: Page) => {
  const text = await page.locator("body").innerText();
  expect(text, "the word 'safe' must never print").not.toMatch(/\bsafe\b/i);
};

// The judge on a session page (RM-225): the outcome's second column, with its
// call, its reasons as recorded and the way to its judgement.
const judgeCol = (page: Page) => page.locator("#outcome .rr-split").first().locator(":scope > div").last();

test("a session one judge worked on: its call, its reasons once each, its questions, named in the facts, and never absent", async ({ page }) => {
  await stub(page, {
    [`/api/swarm/sessions/${S1}`]: { session: judgedSession(S1, THEMIS_BLOCK), takes: TAKES },
    [`/api/swarm/sessions/${S1}/judgements`]: { judgements: [THEMIS_J] },
    "/api/swarm/members": ROSTER,
  });
  await page.goto(`/swarm/sessions/${S1}`);

  const col = judgeCol(page);
  await expect(col.locator(".rr-k").first()).toHaveText("Judge · Themis");
  // The call; the count when support was thin, in the page's words; the
  // backend's own sentence for it is not listed again, and the other concern is.
  await expect(col.locator(".rr-advice-badge--hold")).toHaveText("Hold");
  await expect(col.locator(".rr-prose").first()).toHaveText("3 signed views, below the minimum of 4.");
  await expect(col.locator(".sn__lead")).toHaveText("One more concern, as recorded:");
  await expect(col.locator(".sn__concerns li")).toHaveText(["“The takes do not address the brief's liquidity question.”"]);
  await expect(col.locator("a", { hasText: "Read the judgement" })).toHaveAttribute("href", "/swarm/judgements/41");
  // Its question and what would settle it, in its own words, where the views
  // are counted; the rationale is the judgement page's.
  await expect(page.locator("#views .sn__q .rr-prose").first()).toHaveText(`“${DISAGREEMENT.topic}”`);
  await expect(page.locator("body")).not.toContainText("none argues for moving the target");

  // The facts row names the judge, a way to its judgement.
  const judgedBy = page.locator(".rr-meta__i", { hasText: "Judged by" });
  await expect(judgedBy.locator("a")).toHaveText(["Themis"]);
  await expect(judgedBy.locator("a")).toHaveAttribute("href", "/swarm/judgements/41");

  // A judge is not absent, and not a seat: 3 of the 5 who file took part.
  await expect(page.locator("#takes .rr-note a.rr-lnk")).toHaveText(["Maximus", "DualMint"]);
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Signed views/ }).locator("b")).toHaveText("3/5");
  await noSafe(page);
});

test("several public judgements: the session shows the one its recommendation carries", async ({ page }) => {
  await stub(page, {
    [`/api/swarm/sessions/${S1}`]: { session: judgedSession(S1, THEMIS_BLOCK), takes: TAKES },
    // The house judge's is newer; the recommendation carries Themis's.
    [`/api/swarm/sessions/${S1}/judgements`]: { judgements: [HOUSE_J, THEMIS_J] },
    "/api/swarm/members": ROSTER,
  });
  await page.goto(`/swarm/sessions/${S1}`);
  await expect(judgeCol(page).locator(".rr-k").first()).toHaveText("Judge · Themis");
  await expect(page.locator("body")).not.toContainText(HOUSE_PROSE);
  await expect(page.locator(".rr-meta__i", { hasText: "Judged by" }).locator("a")).toHaveText(["Themis"]);
  await noSafe(page);
});

test("a recommendation that names no judge shows the newest judgement, and its call clears as Update", async ({ page }) => {
  await stub(page, {
    [`/api/swarm/sessions/${S1}`]: { session: judgedSession(S1, { ...THEMIS_BLOCK, judged_by: undefined, judged_by_member_id: undefined }), takes: TAKES },
    [`/api/swarm/sessions/${S1}/judgements`]: { judgements: [HOUSE_J, THEMIS_J] },
    "/api/swarm/members": ROSTER,
  });
  await page.goto(`/swarm/sessions/${S1}`);
  const col = judgeCol(page);
  await expect(col.locator(".rr-k").first()).toHaveText("Judge · RM Protocol Labs");
  // The newest judgement's own call, with no reason to give; the data's word
  // is not printed.
  await expect(col.locator(".rr-advice-badge--update")).toHaveText("Update");
  await expect(col.locator(".sn__concerns")).toHaveCount(0);
  await noSafe(page);
});

// The 30 Nov boards show the judge's call on every subject (RM-225), so a
// session that published no weights shows it too, beside the fact that it
// published no average. This reverses RM-97's "no call where nothing moves".
test("a session that published no weights shows the judge's call and reasons, and no average", async ({ page }) => {
  const session = judgedSession(S1, THEMIS_BLOCK);
  delete (session.swarmRecommendation as Record<string, unknown>).weights;
  await stub(page, {
    [`/api/swarm/sessions/${S1}`]: { session, takes: TAKES },
    [`/api/swarm/sessions/${S1}/judgements`]: { judgements: [THEMIS_J] },
    "/api/swarm/members": ROSTER,
  });
  await page.goto(`/swarm/sessions/${S1}`);
  const col = judgeCol(page);
  await expect(col.locator(".rr-advice-badge--hold")).toHaveText("Hold");
  await expect(col.locator(".rr-prose").first()).toHaveText("3 signed views, below the minimum of 4.");
  await expect(page.locator("#outcome .rm-nodata .rr-empty__t")).toHaveText("This session published no swarm average.");
  await noSafe(page);
});

test("the judgement routes answering 404: the judge the recommendation names stands in, with no page to link", async ({ page }) => {
  await stub(page, {
    [`/api/swarm/sessions/${S1}`]: { session: judgedSession(S1, THEMIS_BLOCK), takes: TAKES },
    "/api/swarm/members": ROSTER,
  });
  await page.goto(`/swarm/sessions/${S1}`);

  const col = judgeCol(page);
  await expect(col.locator(".rr-k").first()).toHaveText("Judge · Themis");
  await expect(col.locator(".rr-prose").first()).toHaveText("3 signed views, below the minimum of 4.");
  await expect(page.locator("#views .sn__q").first()).toBeVisible();
  await expect(col.locator("a", { hasText: "Read the judgement" })).toHaveCount(0);
  await expect(page.locator('a[href^="/swarm/judgements/"]')).toHaveCount(0);
  await noSafe(page);
});

test("a session no judge worked on asks for no judgements and reads as it does today", async ({ page }) => {
  const seen: string[] = [];
  await stub(page, {
    [`/api/swarm/sessions/${S2}`]: { session: judgedSession(S2, null), takes: TAKES },
    "/api/swarm/members": ROSTER,
  }, seen);
  await page.goto(`/swarm/sessions/${S2}`);

  await expect(page.locator("#takes .sn__views tbody tr")).toHaveCount(TAKES.length);
  // No judge: the column says so, names none, and gives no call.
  await expect(judgeCol(page).locator(".rr-k").first()).toHaveText("Judge");
  await expect(judgeCol(page).locator(".rr-advice-badge")).toHaveCount(0);
  await expect(judgeCol(page)).toContainText("No judge advised on this session.");
  await expect(page.locator(".rr-meta")).not.toContainText("Judged by");
  // The template rationale stays hidden.
  await expect(page.locator("body")).not.toContainText("Majority stance is constructive");
  expect(seen.filter((p) => p.includes("/judgements"))).toEqual([]);
});

// RM-225, the 30 Nov swarm handoff: the judgement says who advised what, why
// (its concerns word for word, and where the views differ), the judge's own
// words, the signed views it read, and what pins it, folded.
test("a judgement's own page: who advised what, why, in its own words, the views it read, and what pins it", async ({ page }) => {
  await stub(page, {
    "/api/swarm/judgements/41": THEMIS_J,
    [`/api/swarm/sessions/${S1}`]: { session: judgedSession(S1, THEMIS_BLOCK), takes: TAKES },
    [`/api/swarm/sessions/${S1}/judgements`]: { judgements: [THEMIS_J, HOUSE_J] },
    "/api/swarm/members": ROSTER,
  });
  await page.goto("/swarm/judgements/41");

  await expect(page.locator("h1")).toHaveText("Themis advised Hold");
  await expect(page).toHaveTitle("Judgement by Themis, Sep 17, 2026: Robot Money Investment Swarm");
  const crumbs = page.locator(".rr-crumbs");
  await expect(crumbs.locator("a")).toHaveText(["Swarm", "Robot Money Allocation", "Sep 17, 2026"]);
  await expect(crumbs.locator("[aria-current]")).toHaveText("Judgement");
  await expect(page.locator(".rr-head .sv__eyebrow")).toHaveText("Judgement · Robot Money Allocation");
  await expect(page.locator(".rr-when a")).toHaveText("Session of Sep 17, 2026");
  await expect(page.locator(".rr-when a")).toHaveAttribute("href", `/swarm/sessions/${S1}`);
  await expect(page.locator(".rr-when")).toContainText("Recorded Sep 17, 2026, 10:00 UTC");

  const fact = (k: string) => page.locator(".rr-meta .rr-meta__i", { hasText: k });
  await expect(fact("Judge").locator("a")).toHaveAttribute("href", "/swarm/members/themis");
  await expect(fact("Advice").locator(".rr-advice-badge--hold")).toHaveText("Hold");
  await expect(fact("Concerns").locator("b")).toHaveText("2");
  await expect(fact("Views read").locator("b")).toHaveText("3");
  // The badge explains itself, in the sentence every subject uses.
  await expect(fact("Advice").locator(".rm-tip__bub")).toHaveText("Hold keeps the targets; Update rebalances to the swarm’s weights.");

  // Why: every concern word for word, then where the views differ. What would
  // settle a question is not printed.
  const why = page.locator("#why");
  await expect(why.locator("h2")).toHaveText("Why Hold");
  await expect(why.locator(".rr-advice__k")).toHaveText("Two concerns, as recorded");
  await expect(why.locator(".jg__concerns li")).toHaveText([
    "“Thinly supported: 3 takes submitted, below the minimum of 4 for this session.”",
    "“The takes do not address the brief's liquidity question.”",
  ]);
  await expect(why.locator(".jg__topic")).toHaveText(["“Whether the agent-token sleeve earns its 5%”"]);
  await expect(why).not.toContainText("90-day median");
  // Each question names the analysts it set apart, each linked to its signed
  // view; their views are not quoted (David, 7 Dec 2026).
  await expect(why.locator(".jg__named")).toHaveText(["Views it named: Athena and ShodAI"]);
  await expect(why.locator(".jg__named a").nth(0)).toHaveAttribute("href", "/swarm/takes/take-athena");
  await expect(why.locator(".jg__named a").nth(1)).toHaveAttribute("href", "/swarm/takes/take-shodai");
  await expect(why).not.toContainText("sized for optionality");

  // A name that ends in s takes the apostrophe alone.
  await expect(page.locator("#rationale h2")).toHaveText("In Themis' words");
  await expect(page.locator("#rationale .rr-prose")).toContainText(THEMIS_PROSE);

  // The views it read: each analyst, its stance and confidence, and its view.
  const views = page.locator("#views tbody tr");
  await expect(views).toHaveCount(3);
  await expect(views.nth(0).locator("th a")).toHaveText("Athena");
  await expect(views.nth(0).locator(".sv__stance-badge")).toHaveText("constructive");
  await expect(views.nth(0).locator("td.q").first()).toHaveText("62%");
  await expect(views.nth(0).locator("td.q a")).toHaveAttribute("href", "/swarm/takes/take-athena");

  // What pins it, folded until asked for.
  const prov = page.locator(".jg__prov");
  await expect(prov).not.toHaveClass(/is-open/);
  await prov.locator(".rr-disc__btn").click();
  await expect(prov).toHaveClass(/is-open/);
  const row = (k: string) => page.locator("#provenance > div", { hasText: k }).locator("dd");
  // The judge of record, and every judgement it was drawn from, each named.
  await expect(row("Judge of record")).toHaveText("Themis, drawn from 2 judgements filed: Themis and RM Protocol Labs");
  await expect(row("Model")).toHaveText("deepseek-v4-flash");
  await expect(row("Prompt hash")).toHaveText("3f9a1c0e5b7d…7f9a0b2c");
  await expect(row("Prompt hash")).toHaveAttribute("title", THEMIS_J.promptHash);
  // One arrow: the new-tab style draws it, so the text carries none.
  await expect(row("Record").locator("a").first()).toHaveText("Judgement JSON");
  await expect(row("Record").locator("a").first()).toHaveAttribute("href", "/api/swarm/judgements/41");

  await expect(page.locator(".rr-recnav a")).toHaveText(["← The session", "Themis →"]);
  await noSafe(page);
  expect(await page.locator(".cv--detail article").innerText(), "no em dash in the record").not.toContain("—");
});

test("a judgement that does not exist says so; one that cannot be read says that", async ({ page }) => {
  await stub(page, { "/api/swarm/judgements/77": 500 });
  await page.goto("/swarm/judgements/99");
  // The page's own frame, not a bare error line: breadcrumb, title, one line,
  // and the ways on. Nothing in the warning colour.
  const missing = page.locator(".rr-missing");
  await expect(missing.locator(".rr-crumbs")).toHaveText(/Swarm\s*\/\s*Judgement/);
  await expect(missing.locator("h1")).toHaveText("Judgement not found");
  await expect(missing.locator(".sv__lede")).toHaveText("No judgement is recorded at this address.");
  await expect(missing.locator(".rr-missing__acts .rr-cta")).toHaveText([/The swarm/, /How the judge works/]);
  await expect(missing.locator(".rr-missing__acts a").first()).toHaveAttribute("href", "/swarm");
  await expect(page.locator(".sv__error")).toHaveCount(0);
  await expect(page).toHaveTitle("Judgement not found: Robot Money Investment Swarm");

  await page.goto("/swarm/judgements/77");
  await expect(missing.locator("h1")).toHaveText("Judgement unavailable");
  await expect(missing.locator(".sv__lede")).toHaveText("This judgement could not be loaded. Try again in a moment.");
  await expect(missing.locator(".rr-missing__acts .rr-cta")).toHaveText([/Try again/, /The swarm/, /How the judge works/]);
  await expect(page).toHaveTitle("Judgement unavailable: Robot Money Investment Swarm");
});

test("a judge's page: the role, the sessions it judged instead of takes, and its advice", async ({ page }) => {
  const seen: string[] = [];
  const S3 = "5d0c6d9e-3333-4a4b-9c9c-000000000003";
  await stub(page, {
    "/api/swarm/members/themis": ROSTER.members[5],
    "/api/swarm/members/themis/judgements": {
      judgements: [
        THEMIS_J,
        judgement({ id: "38", sessionId: S3, subjectId: "robotmoney-allocation", sessionDate: "2026-09-16", releaseSafety: SAFE, disagreements: [] }),
        // A recommendation that sets no weights: nothing to update, so no call.
        judgement({ id: "37", sessionId: S3, subjectId: "robotmoney-allocation", sessionDate: "2026-09-15", releaseSafety: SAFE, disagreements: [], recommendsWeights: false }),
        // A retired subject's (7 Dec): its page stands, but no list shows it.
        judgement({ id: "36", sessionId: S3, subjectId: "woon", sessionDate: "2026-09-14", releaseSafety: SAFE, disagreements: [] }),
      ],
    },
    "/api/swarm/subjects/robotmoney-allocation": { id: "robotmoney-allocation", name: "Robot Money Allocation", source: { type: "framework" } },
    "/api/swarm/subjects/woon": { id: "woon", name: "Woon Treasury", source: { type: "rpc" } },
  }, seen);
  await page.goto("/swarm/members/themis");

  // The role pill beside the name, as every member's page wears one.
  await expect(page.locator(".rr-profile .rm-named .rm-role")).toHaveText("Judge");
  const fact = (k: string) => page.locator(".rr-meta .rr-meta__i", { hasText: k }).locator("b");
  await expect(fact("Sessions judged")).toHaveText("3");
  // The call reads the same on every subject (RM-225), a portfolio review's too.
  await expect(page.locator(".rr-meta .rr-meta__i", { hasText: "Advised Update" })).toHaveText("Advised Update 2 of the last 3");
  await expect(page.locator(".rr-meta")).not.toContainText("Views filed");

  // Its judgements, one row each (RM-225): the session, the subject, the call,
  // how many concerns it recorded, how many views it read, and the judgement.
  const rows = page.locator("#record tbody tr");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0).locator("th")).toHaveText("Sep 17, 2026");
  await expect(rows.nth(0).locator("td").nth(0)).toHaveText("Robot Money Allocation");
  await expect(rows.nth(0).locator(".rr-advice-badge--hold")).toHaveText("Hold");
  // The count, and the unit it carries on a phone where the headings go.
  await expect(rows.nth(0).locator("td").nth(2).locator("span").first()).toHaveText("2");
  await expect(rows.nth(0).locator("td").nth(2).locator(".mb__unit")).toHaveText(" concerns");
  await expect(rows.nth(0).locator("td").nth(3).locator("span").first()).toHaveText("3");
  await expect(rows.nth(0).getByRole("link", { name: "Read the judgement" })).toHaveAttribute("href", "/swarm/judgements/41");
  // A call that clears, with nothing recorded against the views.
  await expect(rows.nth(1).locator("td").nth(0)).toHaveText("Robot Money Allocation");
  await expect(page.locator("#record")).not.toContainText("Woon Treasury");
  await expect(rows.nth(1).locator(".rr-advice-badge--update")).toHaveText("Update");
  await expect(rows.nth(1).locator("td").nth(2).locator("span").first()).toHaveText("0");
  await expect(rows.nth(2).locator(".rr-advice-badge--update")).toHaveText("Update");
  // Every badge explains itself, in the sentence every subject uses.
  await expect(rows.nth(0).locator(".rm-tip__bub")).toHaveText("Hold keeps the targets; Update rebalances to the swarm’s weights.");
  // How it judges: its lens, and what its advice means; no mandate, no "What it checks".
  await expect(page.locator("#judging dt")).toHaveText(["Lens", "Its advice", "How Hold is set"]);
  // A judge files no takes, so none are asked for.
  expect(seen.filter((p) => p.endsWith("/takes"))).toEqual([]);
  await noSafe(page);
});

test("a judge with nothing published keeps the record's frame", async ({ page }) => {
  await stub(page, {
    "/api/swarm/members/themis": ROSTER.members[5],
    "/api/swarm/members/themis/judgements": { judgements: [] },
  });
  await page.goto("/swarm/members/themis");
  await expect(page.locator("#record .rr-take")).toHaveCount(0);
  await expect(page.locator("#record .rr-empty__t")).toHaveText("No judgement published yet");
  await expect(page.locator(".rr-meta")).not.toContainText("Sessions judged");
});

// Judgements that could not be read are not "none yet": the judge's page
// leaves its record out rather than say nothing was published, and a judged
// session keeps the opinion its recommendation carries, with no way to a
// judgement page.
test("judgements that cannot be read: the judge's page leaves its record out", async ({ page }) => {
  await stub(page, { "/api/swarm/members/themis": ROSTER.members[5] });
  await page.goto("/swarm/members/themis");
  await expect(page.locator(".rr-profile .rm-named .rm-role")).toHaveText("Judge");
  await expect(page.locator("#record")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("No judgement published yet");
  await expect(page.locator(".rr-meta")).not.toContainText("Sessions judged");
});

test("judgements that cannot be read: a judged session keeps its opinion, with no way to a judgement page", async ({ page }) => {
  await stub(page, {
    [`/api/swarm/sessions/${S1}`]: { session: judgedSession(S1, THEMIS_BLOCK), takes: TAKES },
    "/api/swarm/members": ROSTER,
  });
  await page.goto(`/swarm/sessions/${S1}`);
  const col = judgeCol(page);
  await expect(col.locator(".rr-advice-badge--hold")).toHaveText("Hold");
  await expect(col.locator("a", { hasText: "Read the judgement" })).toHaveCount(0);
  await expect(page.locator('a[href^="/swarm/judgements/"]')).toHaveCount(0);
  await noSafe(page);
});

test("a member's page before the role existed reads as it always has", async ({ page }) => {
  const seen: string[] = [];
  await stub(page, {
    "/api/swarm/members/athena": { id: "m-athena", handle: "athena", status: "active", name: "Athena", lens: "macro" },
    "/api/swarm/members/athena/takes": { takes: [] },
  }, seen);
  await page.goto("/swarm/members/athena");
  await expect(page.locator("#record .rr-empty__t")).toHaveText("No signed views filed yet");
  await expect(page.locator(".rr-profile .rm-named .rm-role")).toHaveText("Analyst");
  expect(seen.filter((p) => p.includes("/judgements"))).toEqual([]);
});

// RM-225: a signed view names its session in its facts, and closes on where it
// sat against the swarm: the swarm's view, and the judge's advice on the
// session with the way to the judgement. The judge's questions stay on the
// judgement's page.
test("a signed view names its session, the swarm's view and the judge's advice, with the way to the judgement", async ({ page }) => {
  await stub(page, {
    "/api/swarm/takes/take-athena": {
      sessionId: S1,
      take: { id: "take-athena", member_id: "m-athena", member_handle: "athena", member_name: "Athena", stance: "constructive", confidence: 0.62, body: "ATHENA BODY", verified: true, archival: false, received_at: "2026-09-17T09:12:00Z" },
      memo: null,
      signer: { id: "m-athena", handle: "athena", name: "Athena", publicKeyFingerprint: "ab:cd" },
    },
    [`/api/swarm/sessions/${S1}`]: { session: judgedSession(S1, THEMIS_BLOCK), takes: TAKES },
    [`/api/swarm/sessions/${S1}/judgements`]: { judgements: [THEMIS_J, HOUSE_J] },
    "/api/swarm/members": ROSTER,
  });
  await page.goto("/swarm/takes/take-athena");

  await expect(page.locator(".rr-crumbs a")).toHaveText(["Swarm", "Robot Money Allocation", "Sep 17, 2026"]);
  await expect(page.locator(".rr-crumbs [aria-current]")).toHaveText("Athena");
  await expect(page.locator(".rr-head .sv__lede")).toHaveText("Signed view on the model portfolio · session of Sep 17, 2026 · filed 09:12 UTC");
  const session = page.locator(".rr-meta .rr-meta__i", { hasText: "Session" });
  await expect(session.locator("a")).toHaveAttribute("href", `/swarm/sessions/${S1}`);
  await expect(session.locator(".rm-sphase")).toHaveText("published");

  // A view that proposes no weights has no weights section; it sits against
  // the swarm by stance, beside the judge of record's advice.
  await expect(page.locator("#mix")).toHaveCount(0);
  const landed = page.locator("#landed");
  await expect(landed.locator("h2")).toHaveText("Against the swarm");
  await expect(landed.locator("dl > div", { hasText: "Swarm view" }).locator(".sv__stance-badge")).toHaveText("constructive");
  await expect(landed.locator("dl > div").filter({ has: page.locator("dt", { hasText: /^Signed views$/ }) }).locator("dd")).toHaveText("3/5");
  await expect(landed.locator(".rr-advice__k")).toHaveText("Judge · Themis");
  await expect(landed.locator(".rr-advice-badge--hold")).toHaveText("Hold");
  await expect(landed.locator("a", { hasText: "Read the judgement" })).toHaveAttribute("href", "/swarm/judgements/41");
  // The session page's views section is #takes.
  await expect(page.locator(".rr-recnav a", { hasText: "The other 2 views" })).toHaveAttribute("href", `/swarm/sessions/${S1}#takes`);
  // The name and the mark are the way to the analyst's page.
  await expect(page.locator("h1 a.tk__name")).toHaveAttribute("href", "/swarm/members/athena");
  await expect(page.locator("a.tk__mark")).toHaveAttribute("href", "/swarm/members/athena");
  // The judge's questions are the judgement's to show.
  await expect(page.locator("body")).not.toContainText("Whether the agent-token sleeve");
  await noSafe(page);
});

test("/swarm: a judge sits with the judges, members are counted by role, and its call on the model portfolio shows", async ({ page }) => {
  const row = { ...judgedSession(S1, THEMIS_BLOCK), publishedAt: "2026-09-17T10:10:00Z", takes: 3 };
  row.swarmRecommendation = { ...row.swarmRecommendation, quorum: { active: 6, submitted: 4, absent: 2, participation: 0.67 }, absent: ["m-themis", "m-max"], stances: { constructive: 3, neutral: 1 } };
  await stub(page, {
    "/api/swarm/members": ROSTER,
    "/api/swarm/sessions": { sessions: [row], nextCursor: null },
    "/api/swarm/subjects/robotmoney-allocation": { id: "robotmoney-allocation", name: "Robot Money Allocation", operator: "robotmoney", source: { type: "framework" } },
  });
  await page.goto("/swarm");

  const [analysts, judges] = [page.locator(".rr-members").nth(0), page.locator(".rr-members").nth(1)];
  await expect(judges.locator("tbody tr")).toHaveText([/Themis/]);
  await expect(analysts.locator("tbody tr", { hasText: "Themis" })).toHaveCount(0);
  await expect(analysts.locator("tbody tr", { hasText: "Athena" })).toHaveCount(1);
  const members = page.locator(".rr-meta .rr-meta__i", { hasText: "Members" });
  await expect(members.locator("b")).toHaveText("6");
  await expect(members.locator(".sw__sub")).toHaveText("5 analysts, 1 judge");

  // The judge's call on the latest session, and the views filed of the
  // analysts seated: the judge is not a seat a view could fill.
  const model = page.locator("#model");
  await expect(model.locator(".rr-advice-badge")).toHaveText("Hold");
  await expect(model.locator(".rr-meta__i", { hasText: "Signed views" }).locator("b")).toHaveText("4/5");
  await noSafe(page);
});

test("a judged session not yet published reads as aggregation under way, not as a closed orphan", async ({ page }) => {
  const session = { ...judgedSession(S2, null), state: "judged", swarmRecommendation: null };
  await stub(page, {
    [`/api/swarm/sessions/${S2}`]: { session, takes: TAKES },
    "/api/swarm/members": ROSTER,
  });
  await page.goto(`/swarm/sessions/${S2}`);
  await expect(page.locator(".rr-meta > .rm-sphase")).toHaveText("aggregating");
  await expect(page.locator(".rr-meta > .rm-sphase")).toHaveClass(/rm-sphase--aggregating/);
  // While the window is being worked on, the views count against the members
  // who file them: five, not the six seats on the roster.
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Signed views/ }).locator("b")).toHaveText("3/5");
});

// Issue 1084. The judged session was created on 2026-09-17 and its brief went out on 2026-09-19: the judgement's page says
// when the session OPENED (`sessionOpenedAt`), in the title, the crumb and the Session fact; an older record without the
// field (an archive row, or a backend before this field) falls back to `sessionDate`.
test("a judgement is dated by the day its session opened, and falls back to the session date when the field is absent", async ({ page }) => {
  const opened = judgement({ sessionOpenedAt: "2026-09-19T08:30:00Z", createdAt: "2026-09-19T09:00:00Z" }); // recorded after the session opened
  await stub(page, {
    "/api/swarm/judgements/41": opened,
    [`/api/swarm/sessions/${S1}`]: { session: judgedSession(S1, THEMIS_BLOCK), takes: TAKES },
    "/api/swarm/members": ROSTER,
  });
  await page.goto("/swarm/judgements/41");
  await expect(page.locator("h1")).toHaveText("Themis advised Hold");
  await expect(page).toHaveTitle("Judgement by Themis, Sep 19, 2026: Robot Money Investment Swarm");
  await expect(page.locator(".rr-crumbs a")).toHaveText(["Swarm", "Robot Money Allocation", "Sep 19, 2026"]);
  await expect(page.locator(".rr-when a")).toHaveText("Session of Sep 19, 2026");
  await expect(page.locator("body")).not.toContainText("Sep 17, 2026");

  await page.unroute("**/api/**");
  await stub(page, {
    "/api/swarm/judgements/41": judgement({ sessionOpenedAt: null }),
    [`/api/swarm/sessions/${S1}`]: { session: judgedSession(S1, THEMIS_BLOCK), takes: TAKES },
    "/api/swarm/members": ROSTER,
  });
  await page.goto("/swarm/judgements/41");
  await expect(page).toHaveTitle("Judgement by Themis, Sep 17, 2026: Robot Money Investment Swarm");
});

// ── The signed view and the judgement, RM-225 ───────────────────────────────
// A model-portfolio view: its weights against the targets its brief carried,
// as the same bar twice with the ring's explorer; its words split so every
// byte shows once (Regime and Lens under the brief, the rest as its
// reasoning); its weights against the swarm average; and its signature.
const TK = "7a1c0e5b-1111-4d6e-9b8a-000000000041";
const TK_PREV = "7a1c0e5b-1111-4d6e-9b8a-000000000040";
const BRIEF = {
  body: {
    regime: { regime: "neutral", composite: "0.3361346561063231", macro_regime: "risk_off", onchain_regime: "neutral", factor_regime: "neutral" },
    allocation: {
      asof: "2026-11-04",
      buckets: [
        { id: "conservative_defi_yield", name: "Conservative DeFi Yield", target_weight: 0.5, items: [{ id: "aave", name: "Aave", target_weight: 0.5 }, { id: "morpho", name: "Morpho", target_weight: 0.5 }] },
        { id: "protocol_tokens", name: "Protocol Tokens", target_weight: 0.07, items: [{ id: "btc", name: "BTC", target_weight: 0.5 }, { id: "eth", name: "ETH", target_weight: 0.5 }] },
        { id: "real_world_assets", name: "Real World Assets", target_weight: 0.29, items: [{ id: "spy", name: "SPY", target_weight: 1 }] },
        { id: "hard_assets", name: "Hard Assets", target_weight: 0.14, items: [{ id: "gold", name: "Gold", target_weight: 1 }] },
      ],
    },
  },
};
const VIEW_WEIGHTS = [
  { bucket: "conservative_defi_yield", weight: 0.54 }, { bucket: "protocol_tokens", weight: 0.06 },
  { bucket: "real_world_assets", weight: 0.2 }, { bucket: "hard_assets", weight: 0.2 },
];
const viewSession = () => {
  const s = judgedSession(S1, THEMIS_BLOCK);
  s.date = "2026-11-30";
  s.swarmRecommendation = {
    ...s.swarmRecommendation,
    weights: [
      { bucket: "conservative_defi_yield", weight: 0.552 }, { bucket: "protocol_tokens", weight: 0.052 },
      { bucket: "real_world_assets", weight: 0.224 }, { bucket: "hard_assets", weight: 0.172 },
    ],
    quorum: { active: 6, submitted: 5, absent: 1 },
    release_safety: SAFE,
  };
  return s;
};
const viewReceipt = (over: Record<string, unknown> = {}) => ({
  sessionId: S1,
  take: {
    id: TK, memberId: "m-athena", memberHandle: "athena", memberName: "Athena", stance: "cautious", confidence: 0.62,
    verified: true, archival: false, revision: 1, receivedAt: "2026-11-30T12:52:30Z", weights: VIEW_WEIGHTS,
    body: "**REGIME**\n- Macro at the 3rd percentile.\n\n**LENS**\n- Quant risk, first.\n\n**ALLOCATION**\n- Lift yield and gold; trim SPY.\n\n**SUBJECT**\n- Over-exposed to SPY at 29%.",
    ...over,
  },
  memo: null,
  signer: { id: "m-athena", handle: "athena", name: "Athena", publicKeyFingerprint: "sha256:519a16bb25edff2e28a026c099579fb25e852b54485e41a68d6a42d8cdc56631" },
});
const viewRoutes = (receipt = viewReceipt()) => ({
  [`/api/swarm/takes/${TK}`]: receipt,
  [`/api/swarm/sessions/${S1}`]: { session: viewSession(), takes: TAKES },
  [`/api/swarm/sessions/${S1}/judgements`]: { judgements: [judgement({ releaseSafety: SAFE })] },
  "/api/swarm/brief": BRIEF,
  "/api/swarm/members": { members: ROSTER.members.map((m) => (m.handle === "athena" ? { ...m, operator: "robotmoney" } : m)) },
  "/api/swarm/members/athena/takes": {
    takes: [
      { sessionDate: "2026-11-30", subjectId: "robotmoney-allocation", subjectName: "Robot Money Model Portfolio", take: { id: TK, stance: "cautious", confidence: 0.62, weights: VIEW_WEIGHTS } },
      { sessionDate: "2026-11-29", subjectId: "robotmoney-allocation", subjectName: "Robot Money Model Portfolio", take: { id: TK_PREV, stance: "cautious", confidence: 0.64, weights: VIEW_WEIGHTS } },
    ],
  },
});

test("a signed view on the model portfolio: its weights against the targets in force, its words, the swarm average and its signature", async ({ page }) => {
  await stub(page, viewRoutes());
  await page.goto(`/swarm/takes/${TK}`);

  const fact = (k: string) => page.locator(".rr-meta .rr-meta__i", { hasText: k });
  await expect(fact("Stance").locator(".sv__stance-badge")).toHaveText("cautious");
  await expect(fact("Stance").locator(".rm-tip__bub")).toHaveText("The analyst’s own read of the market: bearish, cautious, neutral, constructive or bullish.");
  await expect(fact("Self-rated confidence").locator("b")).toHaveText("62%");
  await expect(fact("Operator").locator("b")).toHaveText("RM Protocol Labs");

  // The same bar twice, the targets the brief carried and the view's weights.
  const mix = page.locator("#mix");
  await expect(mix.locator(".rm-mix__row")).toHaveCount(2);
  await expect(mix.locator(".rm-mix__row").nth(0).locator(".rm-mix__seg")).toHaveText(["50.0%", "7.0%", "29.0%", "14.0%"]);
  await expect(mix.locator(".rm-mix__row").nth(1).locator(".rm-mix__k")).toHaveText("Athena, Nov 30");
  await expect(mix.locator(".rm-mix__row").nth(1).locator(".rm-mix__seg")).toHaveText(["54.0%", "6.0%", "20.0%", "20.0%"]);
  await expect(mix.locator(".tk__weights tbody tr").nth(2).locator("td")).toHaveText(["29.0%", "20.0%", "−9.0%"]);
  await expect(mix.locator(".tk__since")).toHaveText(/Since its last view on Nov 29: same weights; self-rated confidence 64% then, 62% now\./);
  await expect(mix.locator(".tk__since a")).toHaveAttribute("href", `/swarm/takes/${TK_PREV}`);
  // The ring's explorer, on bars: a sleeve in focus recedes the others and
  // opens what it holds in the targets.
  // Hover recedes the rest and opens nothing; a pin opens the breakdown.
  await mix.locator(".rm-mix__key", { hasText: "Crypto" }).hover();
  await expect(mix.locator(".rm-mix__seg.is-muted")).toHaveCount(6);
  await expect(mix.locator(".rr-x__drawer")).not.toHaveClass(/is-open/);
  await mix.locator(".rm-mix__key", { hasText: "Gold" }).click();
  await expect(mix.locator(".rm-mix__seg.is-muted")).toHaveCount(6);
  await expect(mix.locator(".rr-x__drawer")).toHaveClass(/is-open/);
  await expect(mix.locator(".rr-x__assets tbody tr")).toHaveText([/The gold price \(GLD\)\s*100\.0%\s*14\.0%/]);
  await page.keyboard.press("Escape");
  await expect(mix.locator(".rr-x__drawer")).not.toHaveClass(/is-open/);

  // Every byte once: Allocation and Subject are its reasoning; Regime and Lens
  // are its notes on the brief, folded under it.
  const why = page.locator("#why");
  // The analyst report (RM-225, 2 Dec): part one is what it read and found;
  // its Allocation lines go with its weights in part three.
  await expect(why.locator(".rr-sec__h")).toHaveText("Reads and researches");
  await expect(why.locator(".tk__h")).toHaveText(["Subject"]);
  await expect(page.locator("#mix .rr-sec__h")).toHaveText("Files its weights");
  await expect(page.locator("#mix .tk__alloc .tk__h")).toHaveText("Allocation, as filed");
  await expect(page.locator("#mix .tk__alloc")).toContainText("Lift yield and gold; trim SPY.");
  await expect(why).not.toContainText("Lift yield and gold; trim SPY.");
  await expect(why).not.toContainText("Macro at the 3rd percentile.");
  const read = page.locator("#read");
  await expect(read.locator(".rr-dl").first().locator("dd")).toHaveText(["Neutral", "0.336", "Risk-off", "Neutral", "Neutral"]);
  await expect(read).toContainText("Set Nov 4, 2026. In the brief and in the analysts' own words these sleeves are Conservative DeFi Yield, Protocol Tokens, Real World Assets and Hard Assets.");
  await expect(read.locator(".rr-disc__btn")).toHaveText("Its notes on the brief · the Regime and Lens sections of its signed view, as filed");
  await read.locator(".rr-disc__btn").click();
  await expect(read.locator(".tk__notes")).toContainText("Macro at the 3rd percentile.");

  const landed = page.locator("#landed");
  await expect(landed.locator("h2")).toHaveText("Against the swarm average");
  await expect(landed.locator("tbody tr").nth(3).locator("td")).toHaveText(["20.0%", "17.2%", "+2.8%"]);
  await expect(landed.locator(".rr-note")).toHaveText("Swarm average: the mean of the 5 signed views' weights in this session, Athena's included.");
  await expect(landed.locator(".rr-advice-badge--update")).toHaveText("Update");

  const sig = page.locator("#signature");
  await expect(sig.locator(".tk__fp .rr-mono")).toHaveText("sha256:519a16bb…cdc56631");
  await expect(sig.locator(".rr-copy")).toHaveAttribute("data-copy", "sha256:519a16bb25edff2e28a026c099579fb25e852b54485e41a68d6a42d8cdc56631");
  await expect(sig.locator(".tk__rec a").first()).toHaveAttribute("href", `/api/swarm/takes/${TK}`);
  await expect(page.locator(".rr-recnav > a").first()).toHaveText("← Athena, Nov 29");
  // The pager's link is as wide as its words, not its grid track.
  expect((await page.locator(".tk__prev").boundingBox())!.width).toBeLessThan(260);
  // The tab names whose view, on what, and when.
  await expect(page).toHaveTitle("Signed view by Athena on Robot Money Allocation, Nov 30, 2026: Robot Money Investment Swarm");
  await noSafe(page);
  expect(await page.locator(".cv--detail article").innerText(), "no em dash in the record").not.toContain("—");
});

test("a signed view replaced by a later revision says so; a signature that does not check out says that", async ({ page }) => {
  await stub(page, viewRoutes({ ...viewReceipt({ verified: false }), supersededBy: { id: "later-one", revision: 2 } }));
  await page.goto(`/swarm/takes/${TK}`);
  await expect(page.locator(".tk__superseded")).toHaveText("A later revision replaced this view. Read the current one");
  await expect(page.locator(".tk__superseded a")).toHaveAttribute("href", "/swarm/takes/later-one");
  await expect(page.locator("#signature .tk__bad")).toHaveText("The signature does not match this member's key. The view stays on the record.");
  await expect(page.locator(".rr-meta .sv__vfy-label")).toHaveText("unverified");
});

test("a signed view that cannot be found keeps the page's frame and says so", async ({ page }) => {
  await stub(page, {});
  await page.goto(`/swarm/takes/${TK}`);
  await expect(page.locator(".rr-missing h1")).toHaveText("Signed view not found");
  await expect(page.locator(".rr-missing .sv__lede")).toHaveText("No signed view is recorded at this address.");
});

test("an Update the judge advised names no concern, and on the model portfolio says whether the targets moved", async ({ page }) => {
  await stub(page, {
    "/api/swarm/judgements/41": judgement({ releaseSafety: SAFE, disagreements: [] }),
    [`/api/swarm/sessions/${S1}`]: { session: judgedSession(S1, THEMIS_BLOCK), takes: TAKES },
    "/api/swarm/members": ROSTER,
    "/api/dashboards/allocation": { asOf: "2026-09-01", strategy: [], buckets: [] },
  });
  await page.goto("/swarm/judgements/41");
  await expect(page.locator("h1")).toHaveText("Themis advised Update");
  await expect(page.locator("#why h2")).toHaveText("Why Update");
  await expect(page.locator("#why .rr-advice__k")).toHaveText("No concern was recorded about any of the 3 views, so the advice is Update.");
  // Then the lead sentence of the judge's own words.
  await expect(page.locator("#why .jg__lead")).toHaveText(`“${THEMIS_PROSE}”`);
  await expect(page.locator("#why .jg__topic")).toHaveCount(0);
  await expect(page.locator(".rr-meta .rr-meta__i", { hasText: "Model portfolio" }).locator("b")).toHaveText("Unchanged");
  await noSafe(page);
});

// Some analysts head a section with a plain line ("SUBJECT"), not a bold one:
// the view splits the same way (lib/view-sections.js). A name that ends in s
// takes the apostrophe alone.
test("a signed view with plain section lines splits the same way, and its name ending in s reads right", async ({ page }) => {
  const routes = viewRoutes(viewReceipt({
    memberName: "Minds by Animoca Brands", memberHandle: "minds", memberId: "m-minds", weights: null,
    body: "REGIME\nRisk-off on macro.\n\nSUBJECT\nThe treasury is thin on stables.\n\nALLOCATION\nHold; add stables on dips.",
  }));
  routes[`/api/swarm/takes/${TK}`].signer = { id: "m-minds", handle: "minds", name: "Minds by Animoca Brands", publicKeyFingerprint: "ab:cd" };
  await stub(page, routes);
  await page.goto(`/swarm/takes/${TK}`);
  const why = page.locator("#why");
  await expect(why.locator(".rr-k.rr-sub")).toHaveText("In Minds by Animoca Brands' words, as filed");
  await expect(why.locator(".tk__h")).toHaveText(["Subject", "Allocation"]);
  await expect(why).toContainText("Hold; add stables on dips.");
  await expect(why).not.toContainText("Risk-off on macro.");
  await expect(page.locator("#landed dt", { hasText: "stance" })).toHaveText("Minds by Animoca Brands' stance");
  await expect(page.locator(".rr-recnav a", { hasText: "track record" })).toHaveText("Minds by Animoca Brands' track record");
  await expect(page.locator("body")).not.toContainText("Brands's");
});

// The session's record names the draw its judge of record came out of: every
// judge that filed, though the public list may hold only the one drawn (18 Nov
// 2026, Woon: Themis and AllScale filed, AllScale was drawn).
test("the judge of record names every judge it was drawn from", async ({ page }) => {
  const session = judgedSession(S1, {
    ...THEMIS_BLOCK, judged_by: "m-allscale", judged_by_member_id: "m-allscale",
    draw: { draw_rule: "rejection-u32-v1", candidate_member_ids: ["themis", "m-allscale"], candidate_judgement_ids: [40, 41] },
  });
  await stub(page, {
    "/api/swarm/judgements/41": judgement({ judgedBy: "m-allscale", judgedByMemberId: "m-allscale" }),
    [`/api/swarm/sessions/${S1}`]: { session, takes: TAKES },
    [`/api/swarm/sessions/${S1}/judgements`]: { judgements: [judgement({ judgedBy: "m-allscale", judgedByMemberId: "m-allscale" })] },
    "/api/swarm/members": { members: [...ROSTER.members, { id: "m-allscale", handle: "allscale", status: "active", role: "judge", name: "AllScale", lens: "evidence" }] },
  });
  await page.goto("/swarm/judgements/41");
  await page.locator(".jg__prov .rr-disc__btn").click();
  await expect(page.locator("#provenance > div", { hasText: "Judge of record" }).locator("dd"))
    .toHaveText("AllScale, drawn from 2 judgements filed: Themis and AllScale");
});
