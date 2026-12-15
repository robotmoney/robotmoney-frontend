import { expect, test, type Page } from "@playwright/test";
import { expectReachable, expectWholeBubble } from "./navigation.ts";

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
// The judge's call beside the swarm recommendation, as the model portfolio's
// page sets it (8 Dec); a portfolio review's runs the full width.
const judgeCol = (page: Page) => page.locator("#outcome .sn__judgecol").first();

test("a session one judge worked on: its call, its reasons once each, its questions, named once, and never absent", async ({ page }) => {
  await stub(page, {
    [`/api/swarm/sessions/${S1}`]: { session: judgedSession(S1, THEMIS_BLOCK), takes: TAKES },
    [`/api/swarm/sessions/${S1}/judgements`]: { judgements: [THEMIS_J] },
    "/api/swarm/members": ROSTER,
  });
  await page.goto(`/swarm/sessions/${S1}`);

  const col = judgeCol(page);
  await expect(col.locator('[data-k="Judge"] dd')).toHaveText("Themis");
  // The call; the count when support was thin, in the page's words; the
  // backend's own sentence for it is not listed again, and the other concern is.
  await expect(col.locator(".rr-advice-badge--hold")).toHaveText("Hold");
  await expect(col.locator(".sn__thin")).toHaveText("3 signed views, below the minimum of 4.");
  // Its concerns are its words, in the judgement's own frame: the whole
  // judgement opens from its brief (David, 9 Dec 2026).
  await expect(page.locator(".sn__judgement .rr-jg__concerns li")).toHaveText(["The takes do not address the brief's liquidity question."]);
  // The way to the whole judgement is the judgement block's, once (David, 11 Dec 2026).
  await expect(col.locator("a", { hasText: "Read judgement" })).toHaveCount(0);
  await expect(page.locator(".sn__judgement a", { hasText: "Read judgement" })).toHaveAttribute("href", "/swarm/judgements/41");
  // Its questions are the judgement page's; here, a teaser of its rationale
  // whatever it advised (David, 11 Dec 2026).
  await expect(page.locator(".sn__judgement .rr-jg__splits")).toHaveCount(0);
  await expect(page.locator("#outcome .sn__judgement .rr-jg__rat .sn__said")).toHaveText(THEMIS_PROSE);

  // The outcome names the judge, so the facts row does not say it again.
  await expect(page.locator(".rr-meta")).not.toContainText("Judged by");

  // A judge is not a seat: 3 of the 5 who file took part. No "No view
  // from" line names the rest (David, 11 Dec).
  await expect(page.locator("#takes .rr-note")).toHaveCount(0);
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
  await expect(judgeCol(page).locator('[data-k="Judge"] dd')).toHaveText("Themis");
  await expect(page.locator("body")).not.toContainText(HOUSE_PROSE);
  await expect(page.locator(".rr-meta")).not.toContainText("Judged by");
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
  await expect(col.locator('[data-k="Judge"] dd')).toHaveText("RM Protocol Labs");
  // The newest judgement's own call, with no reason to give; the data's word
  // is not printed.
  await expect(col.locator(".rr-advice-badge--update")).toHaveText("Update");
  await expect(page.locator(".sn__judgement .rr-jg__concerns li")).toHaveCount(0);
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
  await expect(col.locator(".sn__thin")).toHaveText("3 signed views, below the minimum of 4.");
  await expect(page.locator("#outcome .rm-nodata .rr-empty__t")).toHaveText("This session published no swarm recommendation.");
  await noSafe(page);
});

test("the judgement routes answering 404: the judge the recommendation names stands in, with no page to link", async ({ page }) => {
  await stub(page, {
    [`/api/swarm/sessions/${S1}`]: { session: judgedSession(S1, THEMIS_BLOCK), takes: TAKES },
    "/api/swarm/members": ROSTER,
  });
  await page.goto(`/swarm/sessions/${S1}`);

  const col = judgeCol(page);
  await expect(col.locator('[data-k="Judge"] dd')).toHaveText("Themis");
  await expect(col.locator(".sn__thin")).toHaveText("3 signed views, below the minimum of 4.");
  // A teaser on the session page: the splits are the judgement page's.
  await expect(page.locator(".sn__judgement .rr-jg__splits")).toHaveCount(0);
  await expect(col.locator("a", { hasText: "Read judgement" })).toHaveCount(0);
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
  // The row keeps its place, "–" with no judge (David, 11 Dec 2026).
  await expect(judgeCol(page).locator('[data-k="Judge"] dd')).toHaveText("–");
  await expect(judgeCol(page).locator(".rr-advice-badge")).toHaveCount(0);
  await expect(judgeCol(page)).toContainText("No judge filed a judgement for this session, so it carries no advice.");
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

  // The judge heads its judgement as an analyst heads its view; the advice is
  // never the headline (David, 8 Dec 2026).
  await expect(page.locator("h1")).toHaveText("Themis");
  await expect(page.locator(".rr-head .rm-role")).toHaveText("Judge");
  await expect(page.locator(".rr-head h1 a")).toHaveAttribute("href", "/swarm/members/themis");
  await expect(page).toHaveTitle("Judgement by Themis, Sep 17, 2026: Robot Money Investment Swarm");
  const crumbs = page.locator(".rr-crumbs");
  await expect(crumbs.locator("a")).toHaveText(["Swarm", "Model portfolio", "Sep 17, 2026"]);
  await expect(crumbs.locator("[aria-current]")).toHaveText("Judgement");
  // The day in full and the time, as the session's page heads itself (9 Dec).
  await expect(page.locator(".rr-head .rr-when")).toHaveText("September 17, 2026 · 10:00 UTC");

  const fact = (k: string) => page.locator(".rr-meta .rr-meta__i", { hasText: k });
  await expect(fact("Session").locator("a")).toHaveAttribute("href", `/swarm/sessions/${S1}`);
  // Of the analysts seated (David, 11 Dec 2026).
  await expect(fact("Views read").locator("b")).toHaveText("3/6");

  // The judgement part (David, 11 Dec 2026): the advice at its corner, a
  // byline that says a model wrote it, the rationale in the quiet voice, then
  // the splits and the concerns, counted.
  const memo = page.locator(".jg__memo .sbj__memo-main");
  await expect(memo.locator(".sbj__memo-k")).toHaveText("The judgement");
  await expect(memo.locator(".sbj__memo-by")).toHaveText("Verbatim from Themis, an AI judge running deepseek-v4-flash");
  await expect(memo.locator(".rr-advice-badge--hold")).toHaveText("Hold");
  // The badge explains its own value, not both (David, 9 Dec 2026).
  await expect(memo.locator(".sbj__memo-head .rm-tip__bub")).toHaveText("The judge advised keeping the weights in force.");
  await expect(memo.locator(".rr-jg__rat .sn__said")).toContainText(THEMIS_PROSE);
  await expect(memo.locator(".sbj__quote, .sbj__qmark")).toHaveCount(0);
  const split = memo.locator(".rr-jg__splits");
  await expect(split.locator(".sbj__memo-sh")).toHaveText("Where the analysts split");
  await expect(split.locator(".jg__splits li > span").first()).toHaveText("Whether the agent-token sleeve earns its 5%");
  // Each question names the analysts it set apart, each linked to its signed
  // view; their views are not quoted (David, 7 Dec 2026), and what would
  // settle it is the session page's.
  await expect(split.locator(".jg__named")).toHaveText(["Named: Athena and ShodAI."]);
  await expect(split.locator(".jg__named a").nth(0)).toHaveAttribute("href", "/swarm/takes/take-athena");
  await expect(split.locator(".jg__named a").nth(1)).toHaveAttribute("href", "/swarm/takes/take-shodai");
  await expect(memo).not.toContainText("90-day median");
  await expect(memo).not.toContainText("sized for optionality");
  const concerns = memo.locator(".rr-jg__concerns");
  await expect(concerns.locator(".sbj__memo-sh")).toHaveText("The judge's concerns");
  await expect(concerns.locator("li")).toHaveText([
    "Thinly supported: 3 takes submitted, below the minimum of 4 for this session.",
    "The takes do not address the brief's liquidity question.",
  ]);

  // The views it read, beside the memo: each analyst, its stance, its
  // self-rated confidence, and the way to its view.
  const rail = page.locator(".jg__memo .sbj__roster");
  // The count is the strip's "Views read", never the rail's too (11 Dec).
  await expect(rail.locator(".sbj__roster-n")).toHaveCount(0);
  const views = rail.locator(".sbj__seats-list li");
  await expect(views).toHaveCount(3);
  await expect(views.nth(0).locator(".sbj__seat-name")).toHaveText("Athena");
  await expect(views.nth(0).locator(".sbj__seat-meta")).toContainText("constructive");
  await expect(views.nth(0).locator(".sbj__seat-conf")).toHaveText("62%");
  await expect(views.nth(0).locator(".sbj__seat-read")).toHaveText("Read view");
  await expect(views.nth(0).locator(".sbj__seat-read")).toHaveAttribute("href", "/swarm/takes/take-athena");

  // What pins it.
  // Named as a signed view's page names it, and open (David, 8 Dec 2026).
  await expect(page.locator("#signature h2")).toHaveText("Signature");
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
  await expect(missing.locator(".rr-missing__acts .rr-cta")).toHaveText([/See the swarm/, /Read how the judge works/]);
  await expect(missing.locator(".rr-missing__acts a").first()).toHaveAttribute("href", "/swarm");
  await expect(page.locator(".sv__error")).toHaveCount(0);
  await expect(page).toHaveTitle("Judgement not found: Robot Money Investment Swarm");

  await page.goto("/swarm/judgements/77");
  await expect(missing.locator("h1")).toHaveText("Judgement unavailable");
  await expect(missing.locator(".sv__lede")).toHaveText("This judgement could not be loaded. Try again in a moment.");
  await expect(missing.locator(".rr-missing__acts .rr-cta")).toHaveText([/Try again/, /See the swarm/, /Read how the judge works/]);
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
  await expect(page.locator(".rr-meta .rr-meta__i", { hasText: "Advised Update" })).toHaveText("Advised Update 2");
  await expect(page.locator(".rr-meta")).not.toContainText("Views filed");

  // Its judgements, one row each (RM-225): the session, the subject, the call,
  // how many concerns it recorded, how many views it read, and the judgement.
  const rows = page.locator("#record tbody tr");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0).locator("th")).toHaveText("Sep 17, 2026");
  // The model portfolio under its site name (lib/allocation-subject.js), never the API's.
  await expect(rows.nth(0).locator("td").nth(0)).toHaveText("Model portfolio");
  await expect(rows.nth(0).locator(".rr-advice-badge--hold")).toHaveText("Hold");
  // The count, and the unit it carries on a phone where the headings go.
  await expect(rows.nth(0).locator("td").nth(2).locator("span").first()).toHaveText("2");
  await expect(rows.nth(0).locator("td").nth(2).locator(".mb__unit")).toHaveText(" concerns");
  await expect(rows.nth(0).locator("td").nth(3).locator("span").first()).toHaveText("3");
  await expect(rows.nth(0).getByRole("link", { name: "Read judgement" })).toHaveAttribute("href", "/swarm/judgements/41");
  // A call that clears, with nothing recorded against the views.
  await expect(rows.nth(1).locator("td").nth(0)).toHaveText("Model portfolio");
  await expect(rows.nth(1).getByRole("link", { name: /^Read judgement of .+ on the model portfolio$/ })).toHaveCount(1);
  await expect(page.locator("#record")).not.toContainText("Woon Treasury");
  await expect(rows.nth(1).locator(".rr-advice-badge--update")).toHaveText("Update");
  await expect(rows.nth(1).locator("td").nth(2).locator("span").first()).toHaveText("0");
  await expect(rows.nth(2).locator(".rr-advice-badge--update")).toHaveText("Update");
  // The badges are plain; the Advice column's label explains them (9 Dec).
  await expect(rows.nth(0).locator(".rm-tip__bub")).toHaveCount(0);
  await expect(page.locator("#record thead .rm-tip__bub", { hasText: "Update:" })).toHaveText("Update: adopt the swarm recommendation as the weights. Hold: keep the weights in force.");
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
  await expect(col.locator("a", { hasText: "Read judgement" })).toHaveCount(0);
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
  await expect(page.locator("#record .rr-empty__t")).toHaveText("No views yet");
  await expect(page.locator(".rr-profile .rm-named .rm-role")).toHaveText("Analyst");
  expect(seen.filter((p) => p.includes("/judgements"))).toEqual([]);
});

// A view archived from the pre-launch record (v0) was never signed: its lede
// and its count of the session's views say "View" and "Views" (L6). The page
// title and the meta description are David's call and are left as they are.
test("an archived view is a view, not a signed view, in its lede and its count", async ({ page }) => {
  await stub(page, {
    "/api/swarm/takes/take-athena": {
      sessionId: S1,
      take: { id: "take-athena", member_id: "m-athena", member_handle: "athena", member_name: "Athena", stance: "constructive", confidence: 0.62, body: "ATHENA BODY", verified: false, archival: true, received_at: "2026-09-17T09:12:00Z" },
      memo: null,
      signer: { id: "m-athena", handle: "athena", name: "Athena", publicKeyFingerprint: "ab:cd" },
    },
    [`/api/swarm/sessions/${S1}`]: { session: judgedSession(S1, THEMIS_BLOCK), takes: TAKES.map((t) => ({ ...t, verified: false, archival: true })) },
    [`/api/swarm/sessions/${S1}/judgements`]: { judgements: [THEMIS_J, HOUSE_J] },
    "/api/swarm/members": ROSTER,
  });
  await page.goto("/swarm/takes/take-athena");
  await expect(page.locator(".rr-head .rr-when")).toHaveText("September 17, 2026 · 09:12 UTC");
  await expect(page.locator("#landed dt button", { hasText: /^Views$/ })).toHaveCount(1);
  await expect(page.locator("#landed dt button", { hasText: /^Signed views$/ })).toHaveCount(0);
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

  await expect(page.locator(".rr-crumbs a")).toHaveText(["Swarm", "Model portfolio", "Sep 17, 2026"]);
  await expect(page.locator(".rr-crumbs [aria-current]")).toHaveText("Athena");
  // The session's day is the facts strip's, said once (RM-225, 8 Dec).
  await expect(page.locator(".rr-head .rr-when")).toHaveText("September 17, 2026 · 09:12 UTC");
  const session = page.locator(".rr-meta .rr-meta__i", { hasText: "Session" });
  await expect(session.locator("a")).toHaveText("Sep 17, 2026");
  await expect(session.locator("a")).toHaveAttribute("href", `/swarm/sessions/${S1}`);
  // No phase chip beside the session's day: the strip read crowded (David, 8 Dec).
  await expect(session.locator(".rm-sphase")).toHaveCount(0);

  // A view that proposes no weights has no weights section; it sits against
  // the swarm by stance, beside the judge of record's advice.
  await expect(page.locator("#mix")).toHaveCount(0);
  const landed = page.locator("#landed");
  await expect(landed.locator("h2")).toHaveText("Against the swarm");
  await expect(landed.locator("dl > div", { hasText: "Swarm stance" }).locator(".sv__stance-badge")).toHaveText("constructive");
  await expect(landed.locator("dl > div").filter({ has: page.locator("dt button", { hasText: /^Signed views$/ }) }).locator("dd")).toHaveText("3/5");
  await expect(landed.locator(".rr-advice__k")).toHaveText("Judge · Themis");
  await expect(landed.locator(".rr-advice-badge--hold")).toHaveText("Hold");
  await expect(landed.locator("a", { hasText: "Read judgement" })).toHaveAttribute("href", "/swarm/judgements/41");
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
  // Counted as what they are, analysts and judges (David, 8 Dec 2026).
  await expect(page.locator(".rr-meta .rr-meta__i", { hasText: "Analysts" }).locator("b")).toHaveText("5");
  await expect(page.locator(".rr-meta .rr-meta__i", { hasText: "Judges" }).locator("b")).toHaveText("1");

  // The judge's call on the latest session, and the views filed of the
  // analysts seated: the judge is not a seat a view could fill.
  const model = page.locator("#model");
  await expect(model.locator(".rr-advice-badge")).toHaveText("Hold");
  await expect(model.locator(".rr-decide__dl > div", { hasText: /^\s*Signed views/ }).locator("dd")).toHaveText("4/5");
  await noSafe(page);
});

test("a judged session not yet published reads as aggregation under way, not as a closed orphan", async ({ page }) => {
  const session = { ...judgedSession(S2, null), state: "judged", swarmRecommendation: null };
  await stub(page, {
    [`/api/swarm/sessions/${S2}`]: { session, takes: TAKES },
    "/api/swarm/members": ROSTER,
  });
  await page.goto(`/swarm/sessions/${S2}`);
  // The state sits by the title, out of the facts row (9 Dec).
  await expect(page.locator(".rr-head .rm-sphase")).toHaveText("aggregating");
  await expect(page.locator(".rr-head .rm-sphase")).toHaveClass(/rm-sphase--aggregating/);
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
  await expect(page.locator("h1")).toHaveText("Themis");
  await expect(page).toHaveTitle("Judgement by Themis, Sep 19, 2026: Robot Money Investment Swarm");
  await expect(page.locator(".rr-crumbs a")).toHaveText(["Swarm", "Model portfolio", "Sep 19, 2026"]);
  await expect(page.locator(".rr-meta .rr-meta__i", { hasText: "Session" }).locator("a")).toHaveText("Sep 19, 2026");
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
// reasoning); its weights against the swarm recommendation; and its signature.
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
  const s: any = judgedSession(S1, THEMIS_BLOCK);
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
  // Three of the session's views carry weights: the recommendation's tip
  // counts those, not the quorum's five (RM-225 round 4).
  [`/api/swarm/sessions/${S1}`]: { session: viewSession(), takes: TAKES.map((t) => ({ ...t, weights: VIEW_WEIGHTS })) },
  [`/api/swarm/sessions/${S1}/judgements`]: { judgements: [judgement({ releaseSafety: SAFE })] },
  "/api/swarm/brief": BRIEF,
  // The targets in force are the ones the brief handed: they are still live.
  "/api/dashboards/allocation": { asOf: "2026-11-04", strategy: [
    { label: "Conservative DeFi Yield", targetPct: 50 }, { label: "Protocol Tokens", targetPct: 7 },
    { label: "Real World Assets", targetPct: 29 }, { label: "Hard Assets", targetPct: 14 },
  ] },
  "/api/swarm/members": { members: ROSTER.members.map((m) => (m.handle === "athena" ? { ...m, operator: "robotmoney" } : m)) },
  "/api/swarm/members/athena/takes": {
    takes: [
      { sessionDate: "2026-11-30", subjectId: "robotmoney-allocation", subjectName: "Robot Money Model Portfolio", take: { id: TK, stance: "cautious", confidence: 0.62, weights: VIEW_WEIGHTS } },
      { sessionDate: "2026-11-29", subjectId: "robotmoney-allocation", subjectName: "Robot Money Model Portfolio", take: { id: TK_PREV, stance: "cautious", confidence: 0.64, weights: VIEW_WEIGHTS } },
    ],
  },
});

test("a signed view on the model portfolio: its weights against the targets in force, its words, the swarm recommendation and its signature", async ({ page }) => {
  await stub(page, viewRoutes());
  await page.goto(`/swarm/takes/${TK}`);

  const fact = (k: string) => page.locator(".rr-meta .rr-meta__i", { hasText: k });
  await expect(fact("Stance").locator(".sv__stance-badge")).toHaveText("cautious");
  await expect(fact("Stance").locator(".rm-tip__bub")).toHaveText("The analyst's own read of the market: bearish, cautious, neutral, constructive or bullish.");
  await expect(fact("Self-rated confidence").locator("b")).toHaveText("62%");
  await expect(fact("Operator").locator("b")).toHaveText("RM Protocol Labs");

  // ONE table for its weights (David, 8 Dec 2026): the target the brief
  // carried, the view's weight, the view minus the target, drawn, and the
  // swarm recommendation trailing as context; beside it the view's weights as
  // a ring that names it.
  const mix = page.locator("#mix");
  const ring = mix.locator(".rr-ring");
  await expect(mix.locator(".rm-mix")).toHaveCount(0);
  await expect(ring.locator("figcaption")).toHaveText(/^100%\s*Athena$/);
  await expect(ring.locator(".sv__wdonut-host")).toHaveAttribute("aria-label", "Athena, Nov 30: Risk-off assets 54.0%, Crypto 6.0%, US equities 20.0%, Gold 20.0%");
  await expect(ring.locator("circle[data-sleeve]")).toHaveCount(4);
  const weights = mix.locator(".tk__weights");
  // Difference sits beside the mix it is taken from; the last header's tip
  // opens leftward.
  await expect(weights.locator("thead th")).toHaveText([/^Sleeve$/, /^Current weights/, /^Analyst recommendation/, /^Swarm recommendation/]);
  await expect(weights.locator("thead .rm-tip--end")).toHaveCount(1);
  await expect(weights.locator("thead th").last().locator(".rm-tip")).toHaveClass(/rm-tip--end/);
  // What the column is lives in its header's tip, not in a note under the table.
  await expect(weights.locator("thead th").nth(3).locator(".rm-tip__bub")).toHaveText("The mean of the three signed views' weights, sleeve by sleeve. Each view counts the same.");
  await expect(weights.locator("thead th").nth(1).locator(".rm-tip__bub")).toHaveText(/^The weights in force(, set [A-Z][a-z]{2} \d{1,2}, \d{4})?\.$/);
  const rows = weights.locator("tbody tr");
  await expect(rows.locator("th")).toHaveText(["Risk-off assets", "Crypto", "US equities", "Gold"]);
  await expect(rows.nth(0).locator("td")).toHaveText(["50.0%", "54.0% +4.0%", "55.2% +5.2%"]);
  await expect(rows.nth(1).locator("td")).toHaveText(["7.0%", "6.0% −1.0%", "5.2% −1.8%"]);
  await expect(rows.nth(2).locator("td")).toHaveText(["29.0%", "20.0% −9.0%", "22.4% −6.6%"]);
  await expect(rows.nth(3).locator("td")).toHaveText(["14.0%", "20.0% +6.0%", "17.2% +3.2%"]);
  await expect(rows.nth(2).locator(".rr-x__d").first()).toHaveClass(/\bdown\b/);
  await expect(rows.nth(3).locator(".rr-x__d").first()).toHaveClass(/\bup\b/);
  // Each arc wears its row's hue.
  for (const [i, key] of ["conservative_defi_yield", "protocol_tokens", "real_world_assets", "hard_assets"].entries()) {
    const hue = await rows.nth(i).locator("th i").evaluate((e) => (e as HTMLElement).style.background);
    expect(await ring.locator(`circle[data-sleeve="${key}"]`).evaluate((e) => getComputedStyle(e).stroke)).toBe(hue);
  }
  // No "Since its last view" line under the table (taken out, 9 Dec 2026).
  await expect(mix.locator(".tk__since")).toHaveCount(0);
  // The ring and the table are one explorer: a sleeve in focus recedes the
  // others and the ring's centre names it; hover opens nothing, a pin opens
  // what the targets hold there.
  await rows.nth(1).hover();
  await expect(ring.locator("circle.is-muted")).toHaveCount(3);
  await expect(mix.locator(".tk__weights tbody tr.is-dim")).toHaveCount(3);
  await expect(ring.locator("figcaption")).toHaveText(/^6\.0%\s*Crypto$/);
  await expect(mix.locator(".rr-x__group.is-open")).toHaveCount(0);
  await rows.nth(3).click();
  await expect(ring.locator("circle.is-muted")).toHaveCount(3);
  await expect(rows.nth(3).locator(".rr-x__pick")).toHaveAttribute("aria-expanded", "true");
  // What the sleeve holds opens under its row, inside the table (David,
  // 9 Dec 2026), its share of the current weights under that column.
  await expect(mix.locator(".rr-x__group.is-open .rr-x__sub:not(.rr-x__subnote)")).toHaveText([/^\s*Gold\s*14\.0%\s*$/]);
  // The drawer names its basis, the targets in force, whatever mix the ring
  // draws, and the sleeve's note rides beside its name, as on /swarm: the
  // targets handed are still the live ones.
  // No description of the sleeve, only what it holds (David, 9 Dec 2026).
  await expect(mix.locator(".rr-x__group.is-open .rr-x__subnote")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(mix.locator(".rr-x__group.is-open")).toHaveCount(0);
  // The judge's advice on the session rides under the table, with the way to
  // the judgement; the separate table against the recommendation is gone.
  await expect(mix.locator(".tk__advice .rr-advice__k")).toHaveText("Judge · Themis");
  await expect(mix.locator(".tk__advice .rr-advice-badge--update")).toHaveText("Update");
  await expect(mix.locator(".tk__advice a", { hasText: "Read judgement" })).toHaveAttribute("href", /^\/swarm\/judgements\//);
  await expect(page.locator("#landed")).toHaveCount(0);

  // Every byte once, in one frame of its own words, in the order filed, its
  // Allocation lines headed Rationale; its weights follow (David, 8 Dec 2026).
  const why = page.locator("#why");
  await expect(why.locator(".rr-sec__h")).toHaveText("The view");
  await expect(why.locator(".rr-said")).toHaveCount(1);
  await expect(why.locator(".rr-said .sbj__memo-by")).toHaveText("Verbatim from Athena, an AI analyst, as signed");
  await expect(why.locator(".rr-said .tk__h")).toHaveText(["Regime", "Lens", "Rationale", "Subject"]);
  await expect(why).toContainText("Lift yield and gold; trim SPY.");
  await expect(why).toContainText("Macro at the 3rd percentile.");
  await expect(page.locator("#mix .rr-sec__h")).toHaveText("Recommended weights");
  await expect(page.locator("#mix .rr-said")).toHaveCount(0);
  expect(await page.locator("#why, #mix").evaluateAll((els) => els.map((e) => e.id))).toEqual(["why", "mix"]);
  const read = page.locator("#read");
  // The briefing's market is its cells; the regime and composite are the strip's.
  await expect(read.locator(".rr-brief__mk [data-k] .rr-brief__v")).toHaveText(["Risk-off", "Neutral", "Neutral", "50.0%"]);
  // The strip states the regime and composite it was handed, as every strip does.
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Regime/ }).locator("b")).toHaveText("Neutral");
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Composite/ }).locator("b")).toHaveText("0.336");
  // The day the weights were set, as the session page words it: the brief is
  // one part on both pages (David, 9 Dec 2026).
  await expect(read.locator(".rr-note").filter({ hasText: /^Last weights change/ })).toHaveText("Last weights change: Nov 4, 2026.");
  // No fold of its notes under the brief: they read with its view.
  await expect(read.locator(".tk__notes")).toHaveCount(0);
  await expect(read).not.toContainText("Macro at the 3rd percentile.");

  const sig = page.locator("#signature");
  await expect(sig.locator(".tk__fp .rr-mono")).toHaveText("sha256:519a16bb…cdc56631");
  await expect(sig.locator(".rr-copy")).toHaveAttribute("data-copy", "sha256:519a16bb25edff2e28a026c099579fb25e852b54485e41a68d6a42d8cdc56631");
  await expect(sig.locator(".tk__rec a").first()).toHaveAttribute("href", `/api/swarm/takes/${TK}`);
  await expect(page.locator(".rr-recnav > a").first()).toHaveText("← Athena, Nov 29");
  // The pager's link is as wide as its words, not its grid track.
  expect((await page.locator(".tk__prev").boundingBox())!.width).toBeLessThan(260);
  // The tab names whose view, on what, and when.
  await expect(page).toHaveTitle("Signed view by Athena on the model portfolio, Nov 30, 2026: Robot Money Investment Swarm");
  await noSafe(page);
  expect(await page.locator(".cv--detail article").innerText(), "no em dash in the record").not.toContain("—");
});

// Weights with no brief to set them against: one mix, the ring beside its
// table, with the swarm recommendation the session published and no Difference.
test("a signed view with weights and no brief shows them alone as a ring, beside the swarm recommendation", async ({ page }) => {
  const routes: Record<string, unknown> = viewRoutes();
  delete routes["/api/swarm/brief"];
  await stub(page, routes);
  await page.goto(`/swarm/takes/${TK}`);

  const mix = page.locator("#mix");
  await expect(mix.locator(".rr-ring figcaption")).toHaveText(/^100%\s*Athena$/);
  await expect(mix.locator(".tk__weights thead th")).toHaveText([/^Sleeve$/, /^Analyst recommendation/, /^Swarm recommendation/]);
  await expect(mix.locator(".tk__weights tbody tr").nth(3).locator("td")).toHaveText(["20.0%", "17.2%"]);
  await expect(mix.locator(".rm-dbar, .rr-x__drawer")).toHaveCount(0);
  // Each name is still the keyboard's way in; with no drawer it holds the
  // sleeve in focus and expands nothing.
  const pick = mix.locator(".tk__weights tbody tr").nth(3).locator(".rr-x__pick");
  expect(await pick.getAttribute("aria-expanded")).toBeNull();
  await pick.focus();
  await expect(mix.locator(".rr-ring figcaption")).toHaveText(/^20\.0%\s*Gold$/);
  await page.keyboard.press("Enter");
  await expect(pick).toHaveAttribute("aria-pressed", "true");
  await expect(mix.locator(".tk__advice .rr-advice-badge--update")).toHaveText("Update");
  await expect(page.locator("#landed")).toHaveCount(0);
});

// A session that published no recommendation: the table compares the view
// with the targets alone, and the view sits against the swarm by stance.
test("a signed view on a session with no swarm recommendation keeps its comparison and sits against the swarm by stance", async ({ page }) => {
  const routes: Record<string, unknown> = viewRoutes();
  const s = viewSession();
  s.swarmRecommendation = { ...s.swarmRecommendation, weights: null };
  routes[`/api/swarm/sessions/${S1}`] = { session: s, takes: TAKES };
  await stub(page, routes);
  await page.goto(`/swarm/takes/${TK}`);

  const mix = page.locator("#mix");
  await expect(mix.locator(".tk__weights thead th")).toHaveText([/^Sleeve$/, /^Current weights/, /^Analyst recommendation/]);
  await expect(mix.locator(".tk__weights thead th").last().locator(".rm-tip")).toHaveClass(/rm-tip--end/);
  await expect(mix.locator(".tk__weights tbody tr").nth(2).locator("td")).toHaveText(["29.0%", "20.0% −9.0%"]);
  await expect(mix.locator(".tk__advice")).toHaveCount(0);
  const landed = page.locator("#landed");
  await expect(landed.locator("h2")).toHaveText("Against the swarm");
  await expect(landed.locator("dt")).toContainText(["Athena's stance"]);
  await expect(landed.locator(".rr-advice-badge")).toHaveCount(1);
  await expect(landed.locator("a", { hasText: "Read judgement" })).toHaveCount(1);
});

// A sleeve only the swarm recommendation holds keeps its row, and the
// explorer reads the rows the table draws: pinning it opens its own
// breakdown, the empty line, never a drawer with nothing in it.
test("a sleeve only the swarm recommendation holds opens its own breakdown on a signed view", async ({ page }) => {
  const routes: Record<string, unknown> = viewRoutes();
  const s = viewSession();
  s.swarmRecommendation = {
    ...s.swarmRecommendation,
    weights: [
      { bucket: "conservative_defi_yield", weight: 0.532 }, { bucket: "agent_tokens", weight: 0.04 }, { bucket: "protocol_tokens", weight: 0.032 },
      { bucket: "real_world_assets", weight: 0.224 }, { bucket: "hard_assets", weight: 0.172 },
    ],
  };
  routes[`/api/swarm/sessions/${S1}`] = { session: s, takes: TAKES };
  await stub(page, routes);
  await page.goto(`/swarm/takes/${TK}`);

  const mix = page.locator("#mix");
  const rows = mix.locator(".tk__weights tbody tr");
  await expect(rows).toHaveCount(5);
  const only = rows.nth(1);
  // The targets do not hold it: no Current ("–"), and the view's 0 against
  // that missing side moves nothing.
  await expect(only.locator("td")).toHaveText(["–", "0.0%", "4.0%"]);
  await only.locator(".rr-x__pick").click();
  await expect(only.locator(".rr-x__pick")).toHaveAttribute("aria-expanded", "true");
  const group = mix.locator(".rr-x__group.is-open");
  await expect(group).toHaveCount(1);
  await expect(group).toHaveAttribute("id", "sleeve-agent_tokens");
  await expect(group.locator(".rr-x__subnote").last()).toHaveText("The weights name no holdings for this sleeve.");
});

// The composite's definition, by the session page's one rule
// (lib/session-brief.js factorIn): a v0 session's reading averaged equity
// factor in, a live reading before 21 Nov averaged macro and on-chain only.
test("a signed view defines the composite as its session page does: equity factor in on v0, out on a live session before 21 Nov", async ({ page }) => {
  const tip = page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Composite/ }).locator(".rm-tip__bub");
  const routes: Record<string, unknown> = viewRoutes();
  const v0 = viewSession();
  v0.date = "2026-08-03";
  const { quorum: _q, ...authored } = v0.swarmRecommendation as Record<string, unknown>;
  v0.swarmRecommendation = authored as typeof v0.swarmRecommendation;
  routes[`/api/swarm/sessions/${S1}`] = { session: v0, takes: TAKES };
  await stub(page, routes);
  await page.goto(`/swarm/takes/${TK}`);
  await expect(tip).toHaveText("The mean of the macro, on-chain and equity factor indices, 0 to 1.");

  await page.unrouteAll({ behavior: "ignoreErrors" });
  const live = viewSession();
  live.date = "2026-11-03";
  routes[`/api/swarm/sessions/${S1}`] = { session: live, takes: TAKES };
  await stub(page, routes);
  await page.goto(`/swarm/takes/${TK}`);
  await expect(tip).toHaveText("The mean of the macro and on-chain indices, 0 to 1.");
});

// No column drops on a phone: the headings wrap, and the table that still
// does not fit scrolls inside its own box, never the page.
for (const width of [390, 360]) {
  test(`a signed view keeps all five columns at ${width}px, scrolling in its own box`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await stub(page, viewRoutes());
    await page.goto(`/swarm/takes/${TK}`);
    const heads = page.locator("#mix .tk__weights thead th");
    await expect(heads).toHaveText([/^Sleeve$/, /^Current weights/, /^Analyst recommendation/, /^Swarm recommendation/]);
    await expectReachable(page.locator("#mix .rr-tablewrap").filter({ has: page.locator(".tk__weights") }));
    await expect(page.locator("#mix .tk__weights tbody tr").first().locator("td")).toHaveText(["50.0%", "54.0% +4.0%", "55.2% +5.2%"]);
    const page_ = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    expect(page_.sw, "the page never scrolls sideways").toBeLessThanOrEqual(page_.cw);
    // A sleeve's swatch keeps to its name's first line, the name wrapping beside it.
    const th = page.locator("#mix .tk__weights tbody th").first();
    const sw = (await th.locator("i").boundingBox())!;
    const name = (await th.locator(".rr-x__pick > span").boundingBox())!;
    expect(name.x, "the name starts right of its swatch").toBeGreaterThan(sw.x + sw.width);
    expect(sw.y, "the swatch sits on the name's first line").toBeLessThan(name.y + 20);
    // No risk-on share or yearly swing on a view (David, 9 Dec 2026).
    await expect(page.locator("#mix .tk__risk")).toHaveCount(0);
  });
}

// A seal's line opens whole wherever the seal sits: from the Signature row at
// every width (it opened 52 to 132px past the window's left edge), and from
// the facts strip pinned across a phone's screen. The page scrolls smoothly:
// Shift+Tab starts a scroll up to the control before the seal, and a Tab
// pressed while it runs lands on a seal still on screen, so nothing scrolls
// back and the seal rides out of the window under its open bubble. Each key
// waits for the page to come to rest.
const settled = (page: Page) => page.evaluate(() => new Promise<void>((done) => {
  let y = scrollY, still = 0;
  const tick = () => { if (scrollY === y) { if (++still > 4) return done(); } else { still = 0; y = scrollY; } requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}));
for (const width of [1440, 1024, 768, 390, 360]) {
  test(`a signed view's seals open their line whole at ${width}px, by keyboard and by hover`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await stub(page, viewRoutes());
    await page.goto(`/swarm/takes/${TK}`);
    // The seal is the Signature section's alone (David, 11 Dec 2026).
    await expect(page.locator(".rr-meta .sv__vfy")).toHaveCount(0);
    for (const seal of [page.locator("#signature .sv__vfy")]) {
      await seal.scrollIntoViewIfNeeded();
      await seal.focus();
      await page.keyboard.press("Shift+Tab");
      await settled(page);
      await page.keyboard.press("Tab");
      await settled(page);
      await expect(seal).toBeFocused();
      await expect(seal).toBeInViewport({ ratio: 1 });
      await expectWholeBubble(seal.locator(".sv__vfy-tip"));
      await seal.blur();
      await seal.hover();
      await expectWholeBubble(seal.locator(".sv__vfy-tip"));
      await page.mouse.move(1, 1);
    }
  });
}

test("a signed view replaced by a later revision says so; a signature that does not check out says that", async ({ page }) => {
  const superseded = { ...viewReceipt({ verified: false }), supersededBy: { id: "later-one", revision: 2 } };
  await stub(page, viewRoutes(superseded));
  await page.goto(`/swarm/takes/${TK}`);
  await expect(page.locator(".tk__superseded")).toHaveText("A later revision replaced this view. Read the current one");
  await expect(page.locator(".tk__superseded a")).toHaveAttribute("href", "/swarm/takes/later-one");
  await expect(page.locator("#signature .tk__bad")).toHaveText("The signature does not match this analyst's key. The view stays on the record.");
  await expect(page.locator("#signature .sv__vfy-label")).toHaveText("unverified");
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
  await expect(page.locator("h1")).toHaveText("Themis");
  const memo = page.locator(".jg__memo .sbj__memo-main");
  await expect(memo.locator(".rr-advice-badge--update")).toHaveText("Update");
  await expect(memo.locator(".rr-jg__rat .sn__said")).toContainText(THEMIS_PROSE);
  // An empty section is left out, not announced (David, 11 Dec).
  await expect(memo.locator(".rr-jg__splits, .rr-jg__concerns")).toHaveCount(0);
  await expect(memo).not.toContainText("No concern was recorded");
  await expect(page.locator(".rr-meta .rr-meta__i", { hasText: "Current weights" }).locator("b")).toHaveText("Unchanged");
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
  await expect(why.locator(".rr-said .sbj__memo-k")).toHaveText("In Minds by Animoca Brands' words");
  await expect(why.locator(".tk__h")).toHaveText(["Regime", "Subject", "Rationale"]);
  await expect(why).toContainText("Hold; add stables on dips.");
  await expect(why).toContainText("Risk-off on macro.");
  // The analyst's stance, not the swarm stance beside it.
  await expect(page.locator("#landed dt button", { hasText: "Minds by Animoca" })).toHaveText("Minds by Animoca Brands' stance");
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
  await expect(page.locator("#provenance > div", { hasText: "Judge of record" }).locator("dd"))
    .toHaveText("AllScale, drawn from 2 judgements filed: Themis and AllScale");
});

// A concern that names views (#1803, D102): the judgement page names them,
// each a way to its view; the signed view it names lists it; the judge's
// own page reads every concern as its words.
const ABOUT_HOLD = {
  release: "hold", thinly_supported: false, take_count: 3, min_takes: 3,
  concerns: [
    { text: "Athena's equity figure has no named source.", about: ["m-athena"] },
    { text: "The takes do not address the brief's liquidity question.", about: "session" },
  ],
};
const ABOUT_J = judgement({ releaseSafety: ABOUT_HOLD });

test("a concern that names a view: the judgement page names it, its view lists it, and no concern prints as an object", async ({ page }) => {
  const session = judgedSession(S1, THEMIS_BLOCK);
  (session.swarmRecommendation as Record<string, unknown>).release_safety = ABOUT_HOLD;
  await stub(page, {
    "/api/swarm/judgements/41": ABOUT_J,
    [`/api/swarm/sessions/${S1}`]: { session, takes: TAKES },
    [`/api/swarm/sessions/${S1}/judgements`]: { judgements: [ABOUT_J] },
    "/api/swarm/members": ROSTER,
    "/api/swarm/takes/take-athena": {
      sessionId: S1,
      take: { id: "take-athena", member_id: "m-athena", member_handle: "athena", member_name: "Athena", stance: "constructive", confidence: 0.62, body: "ATHENA BODY", verified: true, archival: false, received_at: "2026-09-17T09:12:00Z" },
      memo: null,
      signer: { id: "m-athena", handle: "athena", name: "Athena", publicKeyFingerprint: "ab:cd" },
    },
    "/api/swarm/members/themis": ROSTER.members[5],
    "/api/swarm/members/themis/judgements": { judgements: [ABOUT_J] },
    "/api/swarm/subjects/robotmoney-allocation": { id: "robotmoney-allocation", name: "Robot Money Allocation", source: { type: "framework" } },
  });

  await page.goto("/swarm/judgements/41");
  const items = page.locator(".rr-jg__concerns li");
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toHaveText("Athena's equity figure has no named source. About Athena");
  await expect(items.nth(0).locator("[data-concern-about] a")).toHaveText("Athena");
  await expect(items.nth(1).locator("[data-concern-about]")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("[object Object]");

  await page.goto("/swarm/takes/take-athena");
  await expect(page.locator("[data-view-concerns] li")).toHaveText(["Athena's equity figure has no named source."]);

  await page.goto("/swarm/members/themis");
  await expect(page.locator(".rr-jg__concerns li").first()).toBeVisible();
  await expect(page.locator(".rr-jg__concerns li")).toHaveText(["Athena's equity figure has no named source.", "The takes do not address the brief's liquidity question."]);
  await expect(page.locator("body")).not.toContainText("[object Object]");
});
