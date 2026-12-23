import { expect, test, type Page } from "@playwright/test";
import { expectNoHiddenTabStops, expectReachable, expectWholeBubble } from "./navigation.ts";

// Issue #498 — browser coverage for the session-page data defects the v0
// archive backport exposed. The first two were previously proven only by an
// ad-hoc headless sweep over the imported archive; a sweep is not a CI check,
// so the behaviours are pinned here as executed assertions. DEFECTS 3 and 4
// come from the review-data-integrity pass on this PR (F2 and F4) — both are
// about a true value being rendered as a claim it does not support.
//
// DEFECT 1 — the target was missing. `bucket_weights` sessions drew
// "Recommended" alone: a session proposing 97/3 against a published 95/5
// target rendered as two bars with nothing to compare them to, so a reader
// could not see it deviated at all. The framework lives in
// /api/dashboards/allocation and the session view never fetched it.
//
// DEFECT 2 — five real sessions rendered "Session not found". The view carried
// two hardcoded archive boundaries that disagreed (archivePreferred() said
// "< 2026-07-01", the static archive ends at ARCHIVE_LAST_DATE = 2026-06-25),
// and the catch block deliberately did NOT retry the API for an
// archive-preferred date. Every date now goes to the API first and the static
// archive is a fallback, so 2026-06-26..06-30 — dates the database holds and
// the archive does not — reach their session.
//
// DEFECT 3 — every archived take was described as a failed signature check.
// `verified: false` had exactly one wording behind it ("this take's signature
// did not check out … treat it as unattributed"), and the 216 backported takes
// were never member-signed at all, so nothing was ever checked. Archival is now
// its own state, and both wordings are asserted below.
//
// DEFECT 4 — historical sessions were graded against today's target.
// /api/dashboards/allocation serves the single CURRENT framework row, so a
// 2026-05-25 session was being flagged "⚠ deviates from target" against a
// target published 2026-06-02 — and an admin edit rewrote that verdict
// retroactively.
//
// WHY THE API IS MOCKED. These are assertions about the RENDER, not about what
// the smoke stack happens to have seeded: the exact bucket weights and the
// published allocation framework of a live session are not a stable thing to
// assert numbers against, and a session's takes are written by live inference.
// Each test therefore serves the session, the roster and the framework itself
// and asserts the shipped Alpine view (static-views.js's swarmSessionDetail) draws
// them. Everything else — the SPA shell, /config.js, the static-archive JSON
// under /data/swarm/** — is served by the real backend at baseURL, which is
// why this spec lives in the `e2e` workflow's `test:browser` step (the whole
// frontend/test/browser/ directory) and not in the standalone `frontend`
// workflow, exactly like swarm-index.spec.ts and swarm-subject.spec.ts.

// The briefing's market anchor as label and value lists, in reading order:
// the regime, its figures, then its cells (Option A, 11 Dec 2026).
const briefKeys = (page: Page) => page.locator("#brief .rr-brief__mk [data-k]").evaluateAll((els) => els.map((e) => e.getAttribute("data-k")));
const briefValues = (page: Page) => page.locator("#brief .rr-brief__mk [data-k] .rr-brief__v").allInnerTexts();

const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
const notFound = { status: 404, contentType: "application/json", body: JSON.stringify({ error: "not_found" }) };

const MEMBERS = {
  members: [
    { id: "athena", status: "active", name: "Athena", lens: "macro" },
    { id: "draco", status: "active", name: "Draco", lens: "risk" },
    { id: "vesta", status: "active", name: "Vesta", lens: "yield" },
  ],
};

// Shaped like the API's session-detail takes (snake_case, real take ids, and
// verified:false + archival:true — which is exactly what the v0 archival import
// produces: the takes were published before member key registration existed, so
// they were never member-signed and their signing key is deliberately not in
// swarm_member_keys).
const TAKES = [
  { id: "take-athena", member_id: "athena", member_name: "Athena", stance: "hold", confidence: 0.7, body: "ARCHIVE IMPORT MARKER — athena take body.", verified: false, archival: true },
  { id: "take-draco", member_id: "draco", member_name: "Draco", stance: "trim", confidence: 0.55, body: "ARCHIVE IMPORT MARKER — draco take body.", verified: false, archival: true },
  { id: "take-vesta", member_id: "vesta", member_name: "Vesta", stance: "hold", confidence: 0.6, body: "ARCHIVE IMPORT MARKER — vesta take body.", verified: false, archival: true },
];

// A LIVE member submission whose signature genuinely failed to verify. Same
// verified:false as the archive rows above, and a completely different claim
// about why — which is the distinction this spec exists to pin.
const FAILED_TAKES = [
  { id: "take-athena", member_id: "athena", member_name: "Athena", stance: "hold", confidence: 0.7, body: "LIVE SUBMISSION MARKER — athena take body.", verified: false, archival: false },
];

// Issue #593 — a RENAMED member. `handle` is the public URL segment; `id` is
// the immutable name the take was signed under and is deliberately never
// rewritten, so after a rename the two differ. Every other roster fixture in
// this file (and in swarm-index.spec.ts) has an implicit handle equal to its
// id, which is exactly why camelMember/camelTake could drop the two fields
// entirely and still ship green: only the fallback branch was ever exercised.
// Draco is kept unrenamed here so both branches render in one page.
const RENAMED_MEMBERS = {
  members: [
    { id: "athena", handle: "macro-desk", status: "active", name: "Athena", lens: "macro" },
    { id: "draco", handle: "draco", status: "active", name: "Draco", lens: "risk" },
  ],
};

// Issue #598 — the SAME renamed member, now DEACTIVATED. `GET /api/swarm/members`
// serves the ACTIVE roster and nothing else (backend/src/swarm/domain.ts:
// `SELECT * FROM swarm_members WHERE status = 'active'`), so a deactivated
// member is not served with `status: "inactive"` — it is ABSENT from the
// payload, which is what this fixture reproduces. Draco stays active and
// unrenamed so the untouched path renders in the same page. This is the fixture
// the tree did not have: every earlier roster fixture holds every member the
// session's takes were written by, so the roster-only link path always found
// its member and the divergence could not appear.
const DEACTIVATED_ROSTER = {
  members: [
    { id: "draco", handle: "draco", status: "active", name: "Draco", lens: "risk" },
  ],
};

// Shaped like the API's session-detail takes after migration 0030: the signed
// `member_id` is untouched and `member_handle` rides beside it
// (backend/src/swarm/projections.ts). Deactivating the member does NOT strip it:
// domain.ts's withTakes joins swarm_members with no status filter, so the take
// of a deactivated author keeps carrying that author's current public handle —
// which is why the page can still resolve one when the roster has dropped it.
const RENAMED_TAKES = [
  { id: "take-athena", member_id: "athena", member_handle: "macro-desk", member_name: "Athena", stance: "hold", confidence: 0.7, body: "RENAME MARKER — athena take body.", verified: true, archival: false },
  { id: "take-draco", member_id: "draco", member_handle: "draco", member_name: "Draco", stance: "trim", confidence: 0.55, body: "RENAME MARKER — draco take body.", verified: true, archival: false },
];

// The published framework /api/dashboards/allocation serves, in the API's own
// names. The two sides are matched on letters-and-digits only; the page prints
// each sleeve by its site name (RM-224): "Conservative DeFi Yield" reads
// "Risk-off assets".
const ALLOCATION = {
  // The framework is a SINGLE CURRENT row with no history, so `asOf` is the
  // only handle a reader has on when the target being drawn was set. 2026-06-02
  // is the seeded value, which postdates the earliest archived sessions.
  asOf: "2026-06-02",
  strategy: [
    { label: "Conservative DeFi Yield", targetPct: 95 },
    { label: "Directional Crypto", targetPct: 5 },
    { label: "Opportunistic", targetPct: 0 },
    { label: "Cash", targetPct: 0 },
  ],
};

function bucketSession(date: string, weights: Record<string, number> | Array<{ bucket: string; weight: number }>, subjectId = "robotmoney-allocation", subjectName = "Robot Money Allocation") {
  return {
    id: `${date}-${subjectId}`,
    date,
    subject_id: subjectId,
    subject_name: subjectName,
    state: "published",
    swarm_recommendation: {
      type: "bucket_weights",
      weights,
      quorum: { active: 3, submitted: 3, absent: 0, participation: 1 },
      stances: { hold: 2, trim: 1 },
      meanConfidence: 0.62,
      absent: [],
      consensus: [],
      disagreements: [],
    },
    generated_at: `${date}T11:00:00Z`,
  };
}

function positionSession(date: string, subjectId: string, subjectName: string) {
  return {
    id: `${date}-${subjectId}`,
    date,
    subject_id: subjectId,
    subject_name: subjectName,
    state: "published",
    swarm_recommendation: {
      type: "position_actions",
      quorum: { active: 3, submitted: 3, absent: 0, participation: 1 },
      stances: { hold: 2, trim: 1 },
      meanConfidence: 0.62,
      absent: [],
      consensus: [],
      disagreements: [],
      actions: [],
    },
    generated_at: `${date}T11:00:00Z`,
  };
}

// A session whose Disagreements panel quotes both members. Those positions
// carry ONLY the signed `member_id` — the payload has no handle in it anywhere —
// which is what makes the panel the second, independent link path that the two
// rename tests below compare against the take byline. Shared by both so they
// differ in exactly one thing: whether the renamed member is still on the
// active roster.
//
// v0-shaped (no quorum, no stance tally): a written disagreement exists only on
// v0 sessions and judged ones. A live aggregate's is a template over figures the
// record already draws, and the page does not print it.
function disagreementSession(date: string, subjectId: string, subjectName: string) {
  const base = positionSession(date, subjectId, subjectName);
  const { quorum: _q, stances: _s, ...authored } = base.swarm_recommendation;
  return {
    ...base,
    swarm_recommendation: {
      ...authored,
      disagreements: [
        {
          topic: "duration risk",
          positions: [
            { member_id: "athena", view: "The long end is where this breaks." },
            { member_id: "draco", view: "Trim the tail first." },
          ],
        },
      ],
    },
  };
}

// Serves exactly three things — the roster, the session detail, and (when
// asked) the allocation framework. Every other /api/swarm/** call 404s, which
// is the guarded-side-fetch path the view already tolerates. Non-/api requests
// (the SPA shell, /config.js, /data/swarm/** archive JSON) are left alone so
// the real static-archive fallback is reachable — the point of the
// "not found" test below.
async function mockSessionApi(
  page: Page,
  opts: { session: unknown; takes?: unknown[]; allocation?: unknown | null; snapshots?: unknown[]; members?: unknown },
): Promise<void> {
  await page.route("**/api/**", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/swarm/members") return route.fulfill(json(opts.members ?? MEMBERS));
    if (/^\/api\/swarm\/sessions\/\d{4}-\d{2}-\d{2}\/[^/]+$/.test(pathname)) {
      return route.fulfill(json({ session: opts.session, takes: opts.takes ?? TAKES }));
    }
    if (pathname === "/api/dashboards/allocation") {
      return opts.allocation ? route.fulfill(json(opts.allocation)) : route.fulfill(notFound);
    }
    // The subject's snapshots, which are what "actual" is derived from — a
    // bucket's share of NAV is summed from the positions the framework assigns
    // to it. Left 404ing unless a test supplies them, matching the guarded
    // side-fetch every other case here relies on.
    if (opts.snapshots && /\/snapshots$/.test(pathname)) {
      return route.fulfill(json({ snapshots: opts.snapshots }));
    }
    if (pathname.startsWith("/api/swarm/")) return route.fulfill(notFound);
    return route.continue();
  });
}

// The record's first section is the outcome (RM-225): what the session did to
// the targets it was handed and what the judge advised, then, on a weights
// subject, the swarm recommendation as a ring beside the table that sets it
// against the targets (David, 8 Dec 2026: one mix is a ring, a comparison a
// table). A difference is written the way /model-portfolio writes one
// (lib/weight-change.js): +2.0% / −2.0% in percentage points, "–" flat, and
// drawn as a strip either side of zero.
const outcome = (page: Page) => page.locator("#outcome");
const cmpRow = (page: Page, name: string) => outcome(page).locator(".sn__cmp tbody tr").filter({ hasText: name });
const viewsTable = (page: Page) => page.locator("#takes .sn__views");

// By the analyst's name link: a row's tooltips carry words ("analyst") a bare text match would catch.
const viewRow = (page: Page, name: string) => viewsTable(page).locator("tbody tr").filter({ has: page.locator("th a.rr-lnk", { hasText: new RegExp(`^${name}$`) }) });

test("a weights session is measured against the targets in force, sleeve by sleeve", async ({ page }) => {
  // 97/3/0/0 against the published 95/5/0/0, the figures
  // /swarm/2026-08-03/robotmoney-allocation carries.
  await mockSessionApi(page, {
    session: bucketSession("2026-08-03", { conservative_defi_yield: 0.97, directional_crypto: 0.03, opportunistic: 0, cash: 0 }),
    allocation: ALLOCATION,
  });
  await page.goto("/swarm/2026-08-03/robotmoney-allocation");

  await expect(page.locator(".sv__error")).toBeHidden();
  // The day is the title; the eyebrow and the crumbs name the subject.
  await expect(page.locator(".sv__detail-title")).toHaveText("Aug 3, 2026");
  await expect(outcome(page).locator('.rr-decide [data-k="Current weights"] dd')).toHaveText("Unchanged");
  // The line says when the weights last changed, and nothing of what moving
  // would trade (David, 9 Dec 2026).
  await expect(outcome(page).locator('.rr-decide [data-k="Last weights change"] dd')).toHaveText("Jun 2, 2026");
  await expect(viewsTable(page).locator("tfoot")).toHaveCount(0);

  // Each sleeve under the site's own name (RM-224), never the slug humanised.
  const risk = cmpRow(page, "Risk-off assets");
  await expect(risk.locator("td")).toHaveText(["95.0%", "97.0% +2.0%"]);
  await expect(risk.locator(".alp__mv")).toHaveClass(/\bup\b/);
  await expect(cmpRow(page, "Directional Crypto").locator("td")).toHaveText(["5.0%", "3.0% −2.0%"]);
  await expect(outcome(page)).not.toContainText("Conservative Defi Yield");

  // The ring is the recommendation, its centre naming it; a sleeve at 0% draws
  // no arc. Each arc wears its row's hue. The stacked bars are retired, and
  // nothing says "Not applied": the outcome line says whether it was.
  const mix = outcome(page).locator(".sn__mix");
  await expect(mix.locator(".rr-ring figcaption")).toHaveText(/^\s*$/);
  await expect(mix.locator(".rr-ring circle[data-sleeve]")).toHaveCount(2);
  const hue = await risk.locator("th i").evaluate((e) => (e as HTMLElement).style.background);
  const arc = await mix.locator('.rr-ring circle[data-sleeve="conservative_defi_yield"]').evaluate((e) => getComputedStyle(e).stroke);
  expect(arc).toBe(hue);
  // The Difference is drawn: green up, --color-warn down, on one scale.
  await expect(risk.locator(".rr-x__d")).toHaveClass(/\bup\b/);
  await expect(cmpRow(page, "Directional Crypto").locator(".rr-x__d")).toHaveClass(/\bdown\b/);
  await expect(outcome(page).locator(".rm-mix")).toHaveCount(0);
  await expect(outcome(page)).not.toContainText("Not applied");
});

test("a weights session that matches its targets shows no difference", async ({ page }) => {
  await mockSessionApi(page, {
    session: bucketSession("2026-06-05", { conservative_defi_yield: 0.95, directional_crypto: 0.05, opportunistic: 0, cash: 0 }),
    allocation: ALLOCATION,
  });
  await page.goto("/swarm/2026-06-05/robotmoney-allocation");

  // The Difference column says it, sleeve by sleeve; the line adds no sentence.
  await expect(outcome(page).locator('.rr-decide [data-k="Last weights change"] dd')).toHaveText("Jun 2, 2026");
  await expect(outcome(page).locator(".sn__cmp .alp__mv.up, .sn__cmp .alp__mv.down")).toHaveCount(0);
});

// A framework subject has no book. The release smoke writes a fake basket for
// every subject, so a framework session must refuse the one the API serves.
test("a framework session renders no book, even when the API serves one", async ({ page }) => {
  await mockSessionApi(page, {
    session: bucketSession("2026-08-03", { conservative_defi_yield: 0.97, agent_tokens: 0.03, protocol_tokens: 0, real_world_assets: 0 }),
    allocation: ALLOCATION,
    snapshots: [{ date: "2026-08-03", total_value_usd: 42688, positions: [{ token: "USDC", chain: "base", value_usd: 42688 }] }],
  });
  await page.goto("/swarm/2026-08-03/robotmoney-allocation");

  await expect(outcome(page).locator(".sn__cmp tbody tr")).not.toHaveCount(0);
  await expect(page.locator("#brief .rr-positions")).toHaveCount(0);
  await expect(page.locator("#brief")).not.toContainText("Holdings on record");
});

test("a live bucket_weights session published as an array reads the same as the map", async ({ page }) => {
  await mockSessionApi(page, {
    session: bucketSession("2026-08-03", [
      { bucket: "conservative_defi_yield", weight: 0.97 }, { bucket: "directional_crypto", weight: 0.03 },
      { bucket: "opportunistic", weight: 0 }, { bucket: "cash", weight: 0 },
    ]),
    allocation: ALLOCATION,
  });
  await page.goto("/swarm/2026-08-03/robotmoney-allocation");

  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["95.0%", "97.0% +2.0%"]);
  await expect(cmpRow(page, "Directional Crypto").locator("td")).toHaveText(["5.0%", "3.0% −2.0%"]);
});

// DEFECT 4. The published framework is one current row with no history: a
// session before it is never graded against it, and an admin edit can never
// rewrite its verdict. The average still shows, measured against nothing.
test("a session that predates the published targets shows its average and is not measured against them", async ({ page }) => {
  await mockSessionApi(page, {
    session: bucketSession("2026-05-25", { conservative_defi_yield: 0.97, directional_crypto: 0.03, opportunistic: 0, cash: 0 }),
    allocation: ALLOCATION,
  });
  await page.goto("/swarm/2026-05-25/robotmoney-allocation");

  await expect(page.locator(".sv__error")).toBeHidden();
  await expect(outcome(page).locator(".rm-mix")).toHaveCount(0);
  await expect(outcome(page).locator(".alp__mv")).toHaveCount(0);
  const only = outcome(page).locator(".sn__avgonly");
  // One mix: the recommendation as a ring beside its table, no comparison.
  await expect(only.locator(".rr-ring figcaption")).toHaveText(/^\s*$/);
  await expect(only.locator(".rr-ring circle[data-sleeve]")).toHaveCount(2);
  await expect(only.locator(".rm-dbar")).toHaveCount(0);
  await expect(only.locator("thead th")).toHaveText([/^Sleeve$/, /^Swarm recommendation/]);
  // Its header is the published table's, tip and all, in a box that lets the
  // tip open. Its views are archived and carry no weights: the figures are
  // the record's own, never a mean without a count (C16).
  await expect(only.locator("thead th").last().locator(".rm-tip--end .rm-tip__bub")).toHaveText("The swarm recommendation as the session's archived record states it.");
  await expect(only.locator(".rr-tablewrap")).toHaveClass(/rr-tablewrap--tips/);
  await expect(only.locator("tbody tr").filter({ hasText: "Risk-off assets" }).locator("td")).toHaveText("97.0%");
  // The name is the keyboard's way in; with no breakdown it expands nothing.
  const pick = only.locator("tbody tr").filter({ hasText: "Risk-off assets" }).locator(".rr-x__pick");
  expect(await pick.getAttribute("aria-expanded")).toBeNull();
  await pick.focus();
  await expect(only.locator(".rr-ring figcaption")).toHaveText(/^97\.0%\s*Risk-off assets$/);
  await expect(only.locator(".rr-note")).toHaveText("The weights published on Jun 2, 2026 came after this session, so it is not measured against them.");
});

test("a session dated after the published targets names the day they were set", async ({ page }) => {
  await mockSessionApi(page, {
    session: bucketSession("2026-06-26", { conservative_defi_yield: 0.97, directional_crypto: 0.03, opportunistic: 0, cash: 0 }),
    allocation: ALLOCATION,
  });
  await page.goto("/swarm/2026-06-26/robotmoney-allocation");

  // Targets against the swarm recommendation read Current, Swarm recommendation,
  // Difference, as /model-portfolio's do (David, 4 Dec).
  await expect(outcome(page).locator(".sn__cmp thead th")).toHaveText([/^Sleeve$/, /^Current/, /^Swarm recommendation/]);
  await expect(outcome(page).locator(".sn__cmp thead .rm-tip__bub").first()).toHaveText("The weights in force, set Jun 2, 2026.");
  // The day they were set is the outcome panel's, once (David, 11 Dec 2026).
  await expect(outcome(page).locator('.rr-decide [data-k="Last weights change"] dd')).toHaveText("Jun 2, 2026");
  await expect(page.locator("#brief")).not.toContainText("Last weights change");
});

// The targets the session's OWN brief handed it win over today's framework,
// which is one admin-editable row.
test("the targets the session's own brief handed it win over today's framework", async ({ page }) => {
  await page.route("**/api/**", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === "/api/swarm/members") return route.fulfill(json(MEMBERS));
    if (u.pathname === "/api/swarm/sessions/2026-08-03/robotmoney-allocation") {
      return route.fulfill(json({ session: bucketSession("2026-08-03", { conservative_defi_yield: 0.95, agent_tokens: 0.05, protocol_tokens: 0, real_world_assets: 0 }), takes: TAKES }));
    }
    if (u.pathname === "/api/swarm/brief") {
      return route.fulfill(json({ body: { allocation: { buckets: [
        { id: "conservative_defi_yield", name: "Conservative DeFi Yield", target_weight: 0.9 },
        { id: "agent_tokens", name: "Agent Tokens", target_weight: 0.1 },
        { id: "protocol_tokens", name: "Protocol Tokens", target_weight: 0 },
        { id: "real_world_assets", name: "Real World Assets", target_weight: 0 },
      ] } } }));
    }
    if (u.pathname === "/api/dashboards/allocation") return route.fulfill(json(ALLOCATION));
    if (u.pathname.startsWith("/api/")) return route.fulfill(notFound);
    return route.continue();
  });
  await page.goto("/swarm/2026-08-03/robotmoney-allocation");

  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["90.0%", "95.0% +5.0%"]);
  await expect(cmpRow(page, "Small Cap Tokens").locator("td")).toHaveText(["10.0%", "5.0% −5.0%"]);
  // An undated brief is not dated by the framework's day.
  await expect(outcome(page).locator(".sn__cmp thead .rm-tip__bub").first()).toHaveText("The weights in force.");
});

// A sleeve published with no weight has none: it is not a move to zero.
test("a sleeve published with no weight is not drawn as a move to zero", async ({ page }) => {
  await mockSessionApi(page, {
    session: bucketSession("2026-08-03", { conservative_defi_yield: 0.95, agent_tokens: null as unknown as number, protocol_tokens: 0, real_world_assets: 0 }),
    allocation: { asOf: "2026-06-02", strategy: [
      { label: "Conservative DeFi Yield", targetPct: 95 }, { label: "Agent Tokens", targetPct: 5 },
      { label: "Protocol Tokens", targetPct: 0 }, { label: "Real World Assets", targetPct: 0 },
    ] },
  });
  await page.goto("/swarm/2026-08-03/robotmoney-allocation");

  const small = cmpRow(page, "Small Cap Tokens");
  await expect(small.locator("td")).toHaveText(["5.0%", "– –"]);
  await expect(small).not.toContainText("−5.0%");
});

// DEFECT 2. Every date goes to the API first; the static archive is a fallback.
for (const date of ["2026-06-26", "2026-06-30"]) {
  test(`session on ${date}, past the static archive's last date, renders its views, not "Session not found"`, async ({ page }) => {
    await mockSessionApi(page, { session: positionSession(date, "woon", "Woon Treasury"), allocation: ALLOCATION });
    await page.goto(`/swarm/${date}/woon`);
    await expect(page.locator(".sv__error")).toBeHidden();
    await expect(viewsTable(page).locator("tbody tr")).toHaveCount(3);
    await expect(viewRow(page, "Athena").locator("a.rr-lnk", { hasText: "Read" })).toHaveAttribute("href", "/swarm/takes/take-athena");
  });
}

test("a date the static archive DOES cover is read from the API, not from the checked-in archive", async ({ page }) => {
  await mockSessionApi(page, { session: positionSession("2026-06-25", "woon", "Woon"), allocation: ALLOCATION });
  await page.goto("/swarm/2026-06-25/woon");

  await expect(page.locator(".sv__error")).toBeHidden();
  // The API's three views, not the archive's.
  await expect(viewsTable(page).locator("tbody tr")).toHaveCount(3);
  await expect(viewRow(page, "Draco")).toHaveCount(1);
  await expect(viewRow(page, "Athena").locator("a[data-take-permalink]")).toHaveAttribute("href", "/swarm/takes/take-athena");
});

// DEFECT 3. An archived view was never member-signed: it is labelled archived,
// never described as a failed signature check.
test("an archival view carries no seal in the views table, and never the failed-check wording", async ({ page }) => {
  await mockSessionApi(page, { session: positionSession("2026-06-26", "robotmoney-vault", "Robot Money Vault"), allocation: ALLOCATION });
  await page.goto("/swarm/2026-06-26/robotmoney-vault");
  await expect(page.locator("#takes tbody tr").first()).toBeVisible();

  // "Archived" under every name added nothing (David, 11 Dec 2026): the row
  // shows a seal only when a signature failed.
  await expect(page.locator("[data-verified-badge][data-take-id='take-athena']")).toHaveCount(0);
  await expect(page.locator("#takes")).not.toContainText("did not check out");
  // Each view's seal is in its row; the facts row holds label and value
  // pairs only (David, 9 Dec 2026).
  await expect(page.locator(".rr-meta .sn__seal")).toHaveCount(0);
});

test("a live submission whose signature failed gets the failed-check wording", async ({ page }) => {
  await mockSessionApi(page, { session: positionSession("2026-06-26", "robotmoney-vault", "Robot Money Vault"), takes: FAILED_TAKES, allocation: ALLOCATION });
  await page.goto("/swarm/2026-06-26/robotmoney-vault");

  const badge = page.locator("[data-verified-badge][data-take-id='take-athena']");
  await expect(badge).toHaveAttribute("data-verified-state", "unverified");
  expect(await badge.getAttribute("aria-label")).toContain("did not check out");
  await expect(badge).toHaveClass(/sv__vfy--bad/);
  await expect(page.locator(".rr-meta .sn__seal")).toHaveCount(0);
});

// The session page never probes for a consensus receipt: no route says whether
// one exists without answering 404, and the full-stack smoke fails on any.
test("a session page asks for no consensus receipt, whatever the session", async ({ page }) => {
  const receiptAsks: string[] = [];
  page.on("request", (req) => { if (new URL(req.url()).pathname.includes("/consensus-receipt")) receiptAsks.push(req.url()); });

  await mockSessionApi(page, { session: positionSession("2026-06-26", "woon", "Woon Treasury"), allocation: ALLOCATION });
  await page.goto("/swarm/2026-06-26/woon");
  await expect(viewsTable(page).locator("tbody tr").first()).toBeVisible();

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await mockSessionApi(page, { session: bucketSession("2026-06-26", { conservative_defi_yield: 0.95, agent_tokens: 0.05, protocol_tokens: 0, real_world_assets: 0 }), allocation: ALLOCATION });
  await page.goto("/swarm/2026-06-26/robotmoney-allocation");
  await expect(page.locator("#brief")).toBeVisible();

  expect(receiptAsks).toEqual([]);
  await expect(page.locator("body")).not.toContainText("Consensus receipt");
});

test("an open session states its views filed of the analysts seated and when its window closes, and no outcome yet", async ({ page }) => {
  const closes = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
  const session = { ...bucketSession("2026-06-26", { conservative_defi_yield: 0.95, agent_tokens: 0.05, protocol_tokens: 0, real_world_assets: 0 }), state: "collecting", window_closes_at: closes, swarm_recommendation: null };
  await mockSessionApi(page, { session, allocation: ALLOCATION });
  await page.goto("/swarm/2026-06-26/robotmoney-allocation");

  // The state sits by the title, out of the facts row (9 Dec).
  await expect(page.locator(".rr-head .rm-named .rm-sphase")).toHaveText("collecting");
  await expect(page.locator(".rr-meta .rm-sphase")).toHaveCount(0);
  // The fixture's views are archived ones, never signed: the strip counts
  // them as views (L6).
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Views/ }).locator("b")).toHaveText("3/3");
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: "Window closes in" }).locator("b")).toHaveText(/^\d+h \d+m$/);
  // Each view is public as soon as it is filed; the swarm's answer is not out
  // yet, and views with no weights draw no mean so far.
  await expect(outcome(page)).toContainText("Not published yet");
  await expect(outcome(page).locator(".rm-mix, .sn__mix")).toHaveCount(0);
  await expect(page.locator("#views")).toHaveCount(0);
  // No narrating note under the views (David, 11 Dec).
  await expect(page.locator("#takes .rr-note")).toHaveCount(0);
});

// While the window is open, the ring is the mean of the views filed so far,
// set against the targets as the published recommendation will be.
test("an open session draws the mean of the views filed so far as its ring, against the targets", async ({ page }) => {
  const closes = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
  const session = { ...bucketSession("2026-06-26", { conservative_defi_yield: 0.95, directional_crypto: 0.05, opportunistic: 0, cash: 0 }), state: "collecting", window_closes_at: closes, swarm_recommendation: null };
  const takes = [
    { ...TAKES[0], weights: [{ bucket: "conservative_defi_yield", weight: 0.96 }, { bucket: "directional_crypto", weight: 0.04 }] },
    { ...TAKES[1], weights: [{ bucket: "conservative_defi_yield", weight: 0.9 }, { bucket: "directional_crypto", weight: 0.1 }] },
  ];
  // The live brief hands the targets, as it does on production.
  await page.route("**/api/**", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === "/api/swarm/members") return route.fulfill(json(MEMBERS));
    if (u.pathname === "/api/swarm/sessions/2026-06-26/robotmoney-allocation") return route.fulfill(json({ session, takes }));
    if (u.pathname === "/api/swarm/brief") {
      return route.fulfill(json({ body: { allocation: { asof: "2026-06-02", buckets: [
        { id: "conservative_defi_yield", name: "Conservative DeFi Yield", target_weight: 0.95 },
        { id: "directional_crypto", name: "Directional Crypto", target_weight: 0.05 },
      ] } } }));
    }
    if (u.pathname === "/api/dashboards/allocation") return route.fulfill(json(ALLOCATION));
    if (u.pathname.startsWith("/api/")) return route.fulfill(notFound);
    return route.continue();
  });
  await page.goto("/swarm/2026-06-26/robotmoney-allocation");

  // The judge's call waits on the window: the Pending badge, and the rows
  // still to come kept, empty, with no sentence about when (David, 11 Dec).
  await expect(outcome(page).locator(".sn__call .rr-advice-badge--pending")).toHaveText(/pending/i);
  await expect(outcome(page).locator(".sn__call")).not.toContainText("Published with the judge's advice");
  await expect(outcome(page).locator('.rr-decide [data-k="Judge"] dd')).toHaveText("–");
  await expect(outcome(page).locator('.rr-decide [data-k="Current weights"] dd')).toHaveText("–");
  await expect(outcome(page).locator('.rr-decide [data-k="Last weights change"] dd')).toHaveText("Jun 2, 2026");
  const mix = outcome(page).locator(".sn__mix");
  await expect(mix.locator(".rr-ring figcaption")).toHaveText(/^\s*$/);
  await expect(mix.locator(".rr-ring .sv__wdonut-host")).toHaveAttribute("aria-label", "Swarm recommendation: Risk-off assets 93.0%, Directional Crypto 7.0%");
  await expect(outcome(page).locator(".sn__cmp thead th")).toHaveText([/^Sleeve$/, /^Current/, /^Swarm recommendation/]);
  await expect(outcome(page).locator(".sn__cmp thead .rm-tip__bub").nth(1)).toHaveText("So far, the mean of the two signed views' weights, sleeve by sleeve. Each view counts the same.");
  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["95.0%", "93.0% −2.0%"]);
  await expect(cmpRow(page, "Directional Crypto").locator("td")).toHaveText(["5.0%", "7.0% +2.0%"]);
  await expect(outcome(page).locator(".rm-mix")).toHaveCount(0);
  // The running mean is the swarm recommendation in the views table's footer
  // too, with no "so far" (David, 9 Dec: the strip says it still collects).
  const foot = viewsTable(page).locator("tfoot tr");
  await expect(foot.locator("th")).toHaveText("Swarm recommendation");
});

// The seats with no view yet are counted once, in the header's "Signed views
// 3/5", and never named: who has still to file would be guessed from today's
// roster (#1802; David, 7 Dec). The table adds no second count (8 Dec).
test("an open session counts its seats once, in the header, and names none of the seats still to file", async ({ page }) => {
  const closes = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
  const session = { ...bucketSession("2026-06-26", { conservative_defi_yield: 0.95, agent_tokens: 0.05, protocol_tokens: 0, real_world_assets: 0 }), state: "collecting", window_closes_at: closes, swarm_recommendation: null };
  const members = { members: [...MEMBERS.members, { id: "ceres", status: "active", name: "Ceres", lens: "rates" }, { id: "juno", status: "active", name: "Juno", lens: "flows" }] };
  await mockSessionApi(page, { session, members, allocation: ALLOCATION });
  await page.goto("/swarm/2026-06-26/robotmoney-allocation");

  // Archived views, never signed: the strip counts them as views (L6).
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Views/ }).locator("b")).toHaveText("3/5");
  await expect(viewsTable(page)).not.toContainText("still to file");
  await expect(viewsTable(page)).not.toContainText("Ceres");
  await expect(viewsTable(page)).not.toContainText("Juno");

  // None filed: the table's one line, and no count under it.
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await mockSessionApi(page, { session, takes: [], members, allocation: ALLOCATION });
  await page.goto("/swarm/2026-06-26/robotmoney-allocation");
  const empty = viewsTable(page).locator("td.rr-table__empty");
  await expect(empty.locator(".rr-empty__t")).toHaveText("No signed views filed yet");
  await expect(empty).toHaveText("No signed views filed yet");
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Signed views/ }).locator("b")).toHaveText("0/5");
});

// Issue 1921. While a session still collects, the API serves another
// analyst's view sealed: who filed and when, no stance, confidence, weights,
// body or signature. The session page and the member page show it as filed,
// with its time, and say its content shows when the window closes.
const SEALED_FILED = "2026-06-26T09:30:00Z";
const sealedTake = (id: string, member: string, name: string, receivedAt = SEALED_FILED) =>
  ({ id, member_id: member, member_handle: member, member_name: name, revision: 1, received_at: receivedAt, sealed: true });

test("an open session shows a sealed view as filed, with its time, and no content", async ({ page }) => {
  const closes = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
  const session = { ...bucketSession("2026-06-26", { conservative_defi_yield: 0.95, agent_tokens: 0.05, protocol_tokens: 0, real_world_assets: 0 }), state: "collecting", window_closes_at: closes, swarm_recommendation: null };
  const takes = [TAKES[0], sealedTake("take-draco", "draco", "Draco")];
  await mockSessionApi(page, { session, takes, allocation: ALLOCATION });
  await page.goto("/swarm/2026-06-26/robotmoney-allocation");

  const sealed = viewRow(page, "Draco");
  await expect(sealed.locator("[data-sealed-take]")).toHaveText("Filed Jun 26, 2026, 09:30 UTC. Its content shows when the window closes.");
  // No stance, no confidence, no weights bar and no failed-signature seal.
  await expect(sealed.locator(".sn__st")).toHaveText("");
  await expect(sealed.locator(".sn__wide")).toHaveText("–");
  await expect(sealed).not.toContainText("No weights filed");
  await expect(sealed.locator("[data-verified-badge]")).toHaveCount(0);
  // The view beside it reads as before.
  await expect(viewRow(page, "Athena").locator("[data-sealed-take]")).toHaveCount(0);
  await expect(viewRow(page, "Athena").locator(".sn__wide")).toHaveText("70%");
});

test("the member page shows its sealed views in progress as filed, with their time, and no content", async ({ page }) => {
  const now = Date.now();
  const day = (back: number) => new Date(now - back * 86_400_000).toISOString().slice(0, 10);
  const row = (id: string, date: string, filedAgo: number) => ({
    sessionDate: date, subjectId: "robotmoney-allocation", subjectName: "Robot Money Model Portfolio", sessionState: "collecting",
    take: sealedTake(id, "athena", "Athena", new Date(now - filedAgo * 60_000).toISOString()),
  });
  const rows = [row("7c0a1d2e-4444-4bbb-8ccc-000000000004", day(0), 30), row("7c0a1d2e-5555-4bbb-8ccc-000000000005", day(1), 24 * 60)];
  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (/\/api\/swarm\/members\/athena\/takes$/.test(pathname)) return route.fulfill(json({ takes: rows }));
    if (/\/api\/swarm\/members\/athena$/.test(pathname)) return route.fulfill(json({ id: "athena", handle: "athena", status: "active", role: "member", name: "Athena" }));
    const m = pathname.match(/^\/api\/swarm\/sessions\/(\d{4}-\d{2}-\d{2})\/([^/]+)$/);
    const r = m && rows.find((x) => x.sessionDate === m[1] && x.subjectId === m[2]);
    if (r) {
      return route.fulfill(json({
        session: { id: `s-${r.sessionDate}`, date: r.sessionDate, subject_id: r.subjectId, state: "collecting", window_closes_at: new Date(now + 3600_000).toISOString() },
        takes: [r.take],
      }));
    }
    return route.fulfill(notFound);
  });
  await page.goto("/swarm/members/athena");

  // The latest view is the newest sealed one: filed, with its time, no content.
  const latest = page.locator("#latest");
  await expect(latest.locator(".mb__lv-when")).toContainText("Filed");
  await expect(latest.locator("[data-sealed-take]")).toHaveText("Its content shows when the window closes.");
  await expect(latest).not.toContainText("Signature not verified");
  await expect(latest.locator(".mb__said")).toHaveCount(0);
  // The views in progress list both, each with its time and no stance or confidence.
  const inProgress = page.locator("#today tbody tr");
  await expect(inProgress).toHaveCount(2);
  for (const i of [0, 1]) {
    await expect(inProgress.nth(i).locator("[data-sealed-take]")).toHaveText("Shows when the window closes");
    await expect(inProgress.nth(i).locator("td.mb__wide")).toHaveText("–");
    await expect(inProgress.nth(i)).toContainText("Filed");
    await expect(inProgress.nth(i)).not.toContainText("not verified");
  }
});

// Issue #593. A RENAMED member: every member link on the page addresses its
// public handle, never the id its view was signed under.
test("a renamed member's session links address the public handle, never the id the view was signed under", async ({ page }) => {
  await mockSessionApi(page, {
    session: disagreementSession("2026-06-26", "robotmoney-vault", "Robot Money Vault"),
    takes: RENAMED_TAKES,
    members: RENAMED_MEMBERS,
    allocation: ALLOCATION,
  });
  await page.goto("/swarm/2026-06-26/robotmoney-vault");

  await expect(page.locator(".sv__error")).toBeHidden();
  const athena = viewRow(page, "Athena");
  await expect(athena.locator("a.rr-lnk").first()).toHaveAttribute("href", "/swarm/members/macro-desk");
  await expect(athena.locator(".sv__avatar--mark")).toHaveAttribute("href", "/swarm/members/macro-desk");
  await expect(viewRow(page, "Draco").locator("a.rr-lnk").first()).toHaveAttribute("href", "/swarm/members/draco");
  // The member-written question lists each view, each a way to it.
  if (await page.locator("#discussion .rr-more").count()) await page.locator("#discussion .rr-more").click();
  const position = page.locator("#discussion .sn__v0-pos li").filter({ hasText: "Athena" });
  await expect(position.locator("a")).toHaveAttribute("href", "/swarm/takes/take-athena");
  await expect(page.locator('a[href="/swarm/members/athena"]')).toHaveCount(0);
});

// Issue #598. The same member renamed, then DEACTIVATED: the active roster no
// longer carries it, and its view still carries its handle, so every link site
// on the page gives one address.
test("a renamed member that is later DEACTIVATED still gets one address from every link site", async ({ page }) => {
  await mockSessionApi(page, {
    session: disagreementSession("2026-06-27", "robotmoney-vault", "Robot Money Vault"),
    takes: RENAMED_TAKES,
    members: DEACTIVATED_ROSTER,
    allocation: ALLOCATION,
  });
  await page.goto("/swarm/2026-06-27/robotmoney-vault");

  await expect(page.locator(".sv__error")).toBeHidden();
  await expect(viewRow(page, "Athena").locator("a.rr-lnk").first()).toHaveAttribute("href", "/swarm/members/macro-desk");
  const addresses = await page.locator(".sv__body").locator('a[href^="/swarm/members/"]')
    .evaluateAll((links) => [...new Set(links.map((a) => a.getAttribute("href")))].sort());
  expect(addresses).toEqual(["/swarm/members/draco", "/swarm/members/macro-desk"]);
});

const LIVE_ID = "4cf025d6-8b53-4e7b-85a8-3843f2aa1609";
// Shaped like prod's 2026-09-10 allocation session: a live aggregate, whose
// consensus, disagreement, rationale and synthesis are templates over the
// quorum, the stance tally, the mean confidence and the regime percentile.
const LIVE_SESSION = {
  id: LIVE_ID, date: "2026-09-10", subjectId: "robotmoney-allocation", subjectName: "Robot Money Allocation", state: "published",
  regimeSummary: {
    regime: "risk_on", composite: 0.5978, composite_percentile: 0.8324,
    macro_regime: "risk_on", macro_percentile: 0.9, onchain_regime: "neutral", onchain_percentile: 0.56,
    factor_regime: "neutral", factor_percentile: 0.68,
  },
  synthesis: "5 of 7 members (71% participation) reviewed Robot Money Allocation. Stance split: 3 constructive, 1 neutral, 1 bullish.",
  swarmRecommendation: {
    type: "position_actions",
    quorum: { active: 7, submitted: 5, absent: 2, participation: 0.714 },
    stances: { constructive: 3, neutral: 1, bullish: 1 },
    meanConfidence: 0.638,
    absent: ["m-max", "m-dual"],
    consensus: ["5 of 7 members submitted (71% participation).", "Stance split: 3 constructive, 1 neutral, 1 bullish."],
    rationale: "Majority stance is constructive (3 of 5 submitted takes), mean confidence 0.64.",
    disagreements: [{
      topic: "bullish vs neutral stance on Robot Money Allocation",
      positions: [{ member_id: "m-woon", view: "WOON BODY" }, { member_id: "m-shodai", view: "SHODAI BODY" }],
      what_settles: "Whether the next regime snapshot's composite percentile moves toward the bullish or the neutral read.",
    }],
    // The hardcoded pair rollups carried from 2026-08-06 to 09-04, derived
    // from no member input. Never drawn as the swarm's outcome.
    actions: [{ token: "USDC", action: "rotate", rationale: "hardcoded" }, { token: "rmUSDC", action: "add", rationale: "hardcoded" }],
  },
};
const LIVE_TAKES = [
  ["m-noop", "noop-analyst", "Noop Analyst", "constructive", 0.6],
  ["m-rm", "robot-money", "Robot Money", "constructive", 0.62],
  ["m-athena", "athena", "Athena", "constructive", 0.62],
  ["m-woon", "woon", "Woon", "bullish", 0.67],
  ["m-shodai", "shodai", "ShodAI", "neutral", 0.68],
].map(([memberId, memberHandle, memberName, stance, confidence]) => ({
  id: `take-${memberHandle}`, memberId, memberHandle, memberName, stance, confidence,
  body: `${String(memberHandle).toUpperCase().replace(/-/g, "")} BODY`, verified: true, archival: false,
}));
const LIVE_ROSTER = {
  members: [
    ...LIVE_TAKES.map((t) => ({ id: t.memberId, handle: t.memberHandle, status: "active", name: t.memberName, lens: "swarm" })),
    { id: "m-max", handle: "maximus", status: "active", name: "Maximus", lens: "swarm" },
    { id: "m-dual", handle: "dualmint", status: "active", name: "DualMint", lens: "swarm" },
  ],
};

test("a live aggregate reached by id draws the record from its own brief and prints no templated discussion", async ({ page }) => {
  const briefQueries: string[] = [];
  await page.route("**/api/**", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === `/api/swarm/sessions/${LIVE_ID}`) return route.fulfill(json({ session: LIVE_SESSION, takes: LIVE_TAKES }));
    if (u.pathname === "/api/swarm/members") return route.fulfill(json(LIVE_ROSTER));
    if (u.pathname === "/api/swarm/brief") {
      briefQueries.push(u.search);
      return route.fulfill(json({
        id: "b1", sessionId: LIVE_ID, body: {
          prompt: { user: "Review the supplied swarm context for Robot Money Allocation on 2026-09-10." },
          regime: { regime: "risk_on", composite: "0.6044609980607236", composite_rank: "0.7712", macro_regime: "risk_on", onchain_regime: "neutral" },
          recentSessions: [{ date: "2026-09-09T00:00:00.000Z", state: "published", subject_id: "robotmoney-vault" }],
          researchSignals: [{ signalKey: "channel-divergence" }],
          takeSchema: { stance: {}, confidence: {}, body: {}, cites: { optional: true } },
        },
      }));
    }
    if (u.pathname === "/api/swarm/sessions") {
      return route.fulfill(json({ sessions: [{ id: "v1", date: "2026-09-09", subjectId: "robotmoney-vault", subjectName: "Robot Money Vault", state: "published" }] }));
    }
    if (u.pathname.startsWith("/api/")) return route.fulfill(notFound);
    return route.continue();
  });

  await page.goto(`/swarm/sessions/${LIVE_ID}`);

  await expect(page.locator(".sv__error")).toBeHidden();
  const up = page.locator(".rr-crumbs a").nth(1);
  await expect(up).toHaveAttribute("href", "/swarm/subjects/robotmoney-allocation");
  await expect(up).toHaveText("Model portfolio");

  // The brief THIS session opened with, by its id: by date the API answers
  // with the day's latest brief, another session's on a two-session day.
  expect(briefQueries.some((q) => q.includes(`session=${LIVE_ID}`))).toBe(true);
  expect(briefQueries.some((q) => q.includes("date="))).toBe(false);

  // The strip states the reading the session was handed (the brief's 0.604,
  // not the record's 0.598), on its 0 to 1 scale, never a percentile
  // (RM-211), so it agrees with the briefing below and with the views (David,
  // 7 Dec 2026). The briefing states each panel by its label.
  const composite = page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Composite/ });
  await expect(composite.locator("b")).toHaveText("0.604");
  await expect(composite).not.toContainText("percentile");
  // A plain definition, no provenance clause: a ranked reading averages all three panels.
  await expect(composite.locator(".rm-tip__bub")).toHaveText("The mean of the macro, on-chain and equity factor indices, 0 to 1.");
  // The strip states the composite beside the regime (David, 9 Dec); its rank is the briefing's.
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^Composite/ }).locator("b")).toHaveText("0.604");
  await expect(page.locator(".rr-meta")).not.toContainText("Rank");
  await expect(page.locator(".rr-meta")).not.toContainText("Rank since 2018");
  const regimeFact = page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Regime/ });
  await expect(regimeFact.locator("b")).toHaveText("Risk-on");
  // Which reading it is, as the Composite says what it averages.
  await expect(regimeFact.locator(".rm-tip__bub")).toHaveText("The regime in the session's brief.");
  // A served rank (v5 on, #1799) joins after the composite, and the note
  // says the rank sets the regime; a brief without one keeps the cuts' note.
  // The regime and composite are the strip's; the briefing's market starts at the rank.
  // The three panels keep their cells, "–" for one the reading lacks.
  await expect.poll(() => briefKeys(page)).toEqual(["Rank since 2018", "Macro", "On-chain", "Equity factor"]);
  expect(await briefValues(page)).toEqual(["0.771", "Risk-on", "Neutral", "–"]);
  // The note states the rule that sets the regime; the composite is defined
  // once, in its tooltip, with no provenance clause (8 Dec).
  await expect(page.locator("#brief .rr-note").first()).toHaveText("The rank since 2018 sets the regime: risk-off below 0.33, risk-on above 0.67.");
  await expect(page.locator("#brief")).not.toContainText(/\b\d{1,3}(st|nd|rd|th)\b/);
  // What each view was asked to return, every pill in lowercase (RM-225).
  await expect(page.locator('.hand__row[data-part="returns"] .hand__pill')).toHaveText(["stance", "confidence", "written view", "cites (optional)"]);

  // Turnout in the facts row; no "No view from" line (David, 11 Dec).
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Signed views/ }).locator("b")).toHaveText("5/7");
  await expect(page.locator("#takes .rr-note")).toHaveCount(0);
  await expect(viewsTable(page).locator("tbody tr")).toHaveCount(5);

  // No outcome: a live aggregate that recommended no weights recommended
  // nothing, and the hardcoded USDC/rmUSDC pair is not the swarm's. The
  // empty state keeps the frame; no ring is drawn.
  await expect(outcome(page).locator(".rm-mix, .sn__mix, .rr-ring")).toHaveCount(0);
  await expect(outcome(page).locator(".sr__act, .rr-act")).toHaveCount(0);
  await expect(outcome(page).locator(".rm-nodata .rr-empty__t")).toHaveText("This session published no swarm recommendation.");
  await expect(page.locator("body")).not.toContainText("hardcoded");
  // No discussion: every line of it restates a figure the record draws.
  await expect(page.locator(".rr-sec__h")).toHaveText(["Swarm recommendation", "The briefing", "Record"]);
  await expect(page.locator("body")).not.toContainText("Stance split");
  await expect(page.locator(".rr-meta")).not.toContainText("Disagreements");
  // A framework holds no book.
  await expect(page.locator("#brief .rr-positions")).toHaveCount(0);

  // What else it was handed, with the recent session named and linked.
  // Open by default and part of the briefing (David, 9 Dec 2026): no button to press.
  await expect(page.locator("#brief .rr-disc__btn")).toHaveCount(0);
  const hand = page.locator("#session-handover");
  await expect(hand.locator('[data-part="regime"]')).toHaveCount(0);
  const recent = hand.locator('[data-part="recent"] a.rr-lnk');
  await expect(recent).toHaveText(["Sep 9 · Robot Money Vault"]);
  await expect(recent).toHaveAttribute("href", "/swarm/2026-09-09/robotmoney-vault");
});

// A session is a snapshot (David, 11 Dec 2026, RM-235): the briefing shows the
// regime the analysts were handed, even when /regime now reads that day
// differently (Dec 2's brief read Neutral; /regime, restated on v5, reads
// Risk-off). The page never asks /regime for it.
test("the briefing shows the regime the session was handed, not today's reading of its day", async ({ page }) => {
  let askedRegime = false;
  await page.route("**/api/**", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === `/api/swarm/sessions/${LIVE_ID}`) return route.fulfill(json({ session: LIVE_SESSION, takes: LIVE_TAKES }));
    if (u.pathname === "/api/swarm/members") return route.fulfill(json(LIVE_ROSTER));
    if (u.pathname === "/api/swarm/brief") {
      return route.fulfill(json({ id: "b1", sessionId: LIVE_ID, body: { regime: { regime: "neutral", composite: "0.4249", macro_regime: "neutral", onchain_regime: "neutral" } } }));
    }
    if (u.pathname === "/api/dashboards/regime-snapshots") {
      askedRegime = true;
      return route.fulfill(json({
        methodology: "v5",
        history: [
          { date: "2026-09-09", regime: "neutral", composite: 0.5, compositeRank: 0.5 },
          { date: "2026-09-10", regime: "risk_off", composite: 0.38928, compositeRank: 0.15094, macroRegime: "neutral", onchainRegime: "neutral", factorRegime: "risk_off" },
        ],
      }));
    }
    if (u.pathname.startsWith("/api/")) return route.fulfill(notFound);
    return route.continue();
  });

  await page.goto(`/swarm/sessions/${LIVE_ID}`);

  const regimeFact = page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Regime/ });
  await expect(regimeFact.locator("b")).toHaveText("Neutral");
  await expect(regimeFact.locator(".rm-tip__bub")).toHaveText("The regime in the session's brief.");
  await expect.poll(() => briefValues(page)).toEqual(["Neutral", "Neutral", "–"]);
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Composite/ }).locator("b")).toHaveText("0.425");
  expect(askedRegime).toBe(false);
});

test("an archived allocation session measures its outcome against the targets it was handed", async ({ page }) => {
  // Every API read fails, so the page reads the checked-in v0 archive: the
  // 2026-06-24 session and the brief it opened with.
  await page.route("**/api/**", (route) => route.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
  await page.goto("/swarm/2026-06-24/robotmoney-allocation");

  await expect(page.locator(".sv__error")).toBeHidden();
  // The targets in the session's own brief, so they cannot postdate it.
  await expect(cmpRow(page, "Small Cap Tokens").locator("td")).toHaveText(["5.0%", "3.0% −2.0%"]);
  await expect(cmpRow(page, "US equities").locator("td")).toHaveText(["0.0%", "2.0% +2.0%"]);
  // With no targets in force to read (every API read fails), they are the
  // targets this session was handed, never claimed as today's.
  await expect(outcome(page).locator(".sn__cmp thead .rm-tip__bub").first()).toHaveText("The weights this session was handed, set Jun 2, 2026.");

  // No stance tally or mean confidence over the risk chart (David, 11 Dec).
  await expect(page.locator("#views .sn__tally")).toHaveCount(0);

  // Inside a sleeve: the swarm's own split in POLICY order (Aave, Morpho,
  // Compound, Sky), each in the colour its place gives it.
  const key = outcome(page).locator('.sn__cmp .rr-x__pick[data-sleeve-btn="conservative_defi_yield"]');
  await key.click();
  await expect(key).toHaveAttribute("aria-expanded", "true");
  // Its holdings open as rows under it, inside the table, each in the
  // sleeve's own colour (David, 9 Dec 2026).
  const group = outcome(page).locator(".rr-x__group.is-open");
  await expect(group.locator("> tr").first()).toContainText("Risk-off assets");
  await expect(group).toHaveAttribute("id", "sleeve-conservative_defi_yield");
  await expect(key).toHaveAttribute("aria-controls", "sleeve-conservative_defi_yield");
  const assets = group.locator(".rr-x__sub:not(.rr-x__subnote)");
  await expect(assets.locator("th .rr-x__subname > span")).toHaveText(["Aave", "Morpho", "Compound", "Sky"]);
  await expect(assets.filter({ hasText: "Morpho" }).locator("th")).toHaveText(/^\s*Morpho\s*$/);
  const hue = await key.locator("i").getAttribute("style");
  await expect(assets.first().locator("i")).toHaveAttribute("style", hue!);

  // The discussion v0 wrote, verbatim in the judgement's frame (David, 11
  // Dec 2026): where they agree, then each split with its positions.
  await expect(page.locator("#discussion .sbj__memo-by")).toHaveText("Verbatim from the v0 Investment Committee");
  // In the judgement's place, under the outcome, with no heading of its own;
  // the synthesis shows, Read more opens the rest.
  await expect(page.locator("#outcome #discussion")).toHaveCount(1);
  await expect(page.locator("#discussion .sn__v0-split")).toHaveCount(0);
  await page.locator("#discussion .rr-more").click();
  await expect(page.locator("#discussion .sbj__memo-sec").first().locator(".sbj__rec-list > li")).toHaveCount(4);
  await expect(page.locator("#discussion .sn__v0-split > li")).toHaveCount(3);
  const cut = page.locator("#discussion .sn__v0-pos li").filter({ hasText: "Cut to 2%" });
  // An archived view has no signed-view page, so its position names it and links nowhere.
  await expect(cut.locator("a")).toHaveCount(0);
  await expect(viewsTable(page).locator("tbody tr")).toHaveCount(3);
});

// The session's own headline: the date this page is about under the subject's
// name, and its phase leading the facts row. Then the outcome, before the
// views and the brief behind them.
test("a session page opens on its date and phase, then leads with the outcome", async ({ page }) => {
  await page.route("**/api/**", (route) => route.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
  await page.goto("/swarm/2026-06-25/woon");

  await expect(page.locator(".sv__error")).toBeHidden();
  await expect(page.locator(".rr-crumbs a").nth(1)).toHaveAttribute("href", "/swarm/subjects/woon");
  await expect(page.locator(".sv__detail-title")).toHaveText("Jun 25, 2026");
  // Published: no state chip, by the title or in the facts row (9 Dec).
  await expect(page.locator(".rm-sphase")).toHaveCount(0);
  const order = await page.locator(".rr-sec").evaluateAll((secs) => secs.map((s) => s.id));
  expect(order[0]).toBe("outcome");
  // The book is its own section: the brief carried no holdings. The record
  // closes the page, as a view's and a judgement's do (8 Dec).
  // The result and how the swarm got there are one section (David, 11 Dec:
  // no "Swarm overview"), then what it was handed.
  expect(order).not.toContain("how");
  expect(order.slice(-3)).toEqual(["holdings", "brief", "record"]);

  // The actions Woon's members wrote, each with its own call.
  await expect(outcome(page).locator(".sr__act")).not.toHaveCount(0);
  // The book, and its notable lines without the ones the brief prints as operator notes.
  await expect(page.locator("#holdings .rr-positions tbody tr")).not.toHaveCount(0);
  // Open by default and part of the briefing (David, 9 Dec 2026): no button to press.
  await expect(page.locator("#brief .rr-disc__btn")).toHaveCount(0);
  const notes = await page.locator('#session-handover .hand__row[data-part="notes"] li').allTextContents();
  const notable = await page.locator("#holdings .sn__notable li").allTextContents();
  expect(notes.length).toBeGreaterThan(0);
  expect(notable.length).toBeGreaterThan(0);
  expect(notable.filter((n) => notes.includes(n))).toEqual([]);
  // Each view: its stance, its self-rated confidence.
  const first = viewsTable(page).locator("tbody tr").first();
  await expect(first.locator(".sv__stance-badge")).toHaveText("cautious");
  await expect(first.locator("td.q").first()).toHaveText(/^\d+%$/);
});

// v0 sessions imported past the archive's last date read their own reading:
// every panel by its label, the composite on its 0 to 1 scale.
test("a v0 session imported past the archive date lists every panel of its reading", async ({ page }) => {
  const base = positionSession("2026-07-15", "robotmoney-vault", "Robot Money Vault");
  const { quorum: _q, stances: _s, ...v0 } = base.swarm_recommendation;
  await mockSessionApi(page, {
    session: {
      ...base,
      swarm_recommendation: v0,
      regime_summary: {
        regime: "risk_on", composite: 0.568, composite_percentile: 0.67, macro_percentile: 0.79, onchain_percentile: 0.06,
        factor_percentile: 0.98, macro_regime: "risk_on", onchain_regime: "risk_off", factor_regime: "risk_on",
      },
    },
    allocation: ALLOCATION,
  });
  await page.goto("/swarm/2026-07-15/robotmoney-vault");

  await expect.poll(() => briefKeys(page)).toEqual(["Macro", "On-chain", "Equity factor"]);
  expect(await briefValues(page)).toEqual(["Risk-on", "Risk-off", "Risk-on"]);
  // Before v5 the composite itself was cut, and the note says so.
  await expect(page.locator("#brief .rr-note").first()).toHaveText("The composite's own cuts set the regime.");
});

test("a reading with no composite percentile still leads with its composite level", async ({ page }) => {
  const base = positionSession("2026-11-21", "robotmoney-vault", "Robot Money Vault");
  await mockSessionApi(page, {
    session: {
      ...base,
      regime_summary: {
        regime: "risk_off", composite: 0.3246, composite_percentile: null,
        macro_index: 0.3151, onchain_index: 0.3341, factor_index: 0.3911,
        macro_percentile: 0.03, onchain_percentile: 0.08, factor_percentile: 0.05,
        macro_regime: "risk_off", onchain_regime: "risk_off", factor_regime: "risk_off",
      },
    },
    allocation: ALLOCATION,
  });
  await page.goto("/swarm/2026-11-21/robotmoney-vault");

  const composite = page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Composite/ });
  await expect(composite.locator("b")).toHaveText("0.325");
  await expect(page.locator("#brief")).not.toContainText(/\b\d{1,3}(st|nd|rd|th)\b/);
});

// Issue 1785 (owner, 2026-12-01): a v5 reading cuts its label on composite_rank, so its composite (0.52) can sit
// beside a risk-on label. The briefing (RM-225) reads both as served: the composite's own level, the label the
// rank sets, and each panel's own label. The old Market context's dots, and #1823's colour rule for them, went
// with the rebuild.
test("the briefing reads a v5 reading's composite level beside the label its rank sets, and each panel's own label", async ({ page }) => {
  const base = positionSession("2026-12-02", "robotmoney-vault", "Robot Money Vault");
  await mockSessionApi(page, {
    session: {
      ...base,
      regime_summary: {
        regime: "risk_on", composite: 0.52, composite_rank: 0.91,
        macro_index: 0.2, onchain_index: 0.5, factor_index: 0.8,
        macro_regime: "risk_off", onchain_regime: "neutral", factor_regime: "risk_on",
      },
    },
    allocation: ALLOCATION,
  });

  await page.goto("/swarm/2026-12-02/robotmoney-vault");

  await expect.poll(() => briefKeys(page)).toEqual(["Rank since 2018", "Macro", "On-chain", "Equity factor"]);
  expect(await briefValues(page)).toEqual(["0.910", "Risk-off", "Neutral", "Risk-on"]);
});

// An older reading, with no composite_rank, reads its label and its composite, and no rank.
test("the briefing reads a reading with no composite_rank as its label and composite alone", async ({ page }) => {
  const base = positionSession("2026-11-21", "robotmoney-vault", "Robot Money Vault");
  await mockSessionApi(page, {
    session: { ...base, regime_summary: { regime: "risk_off", composite: 0.52, macro_regime: "risk_off" } },
    allocation: ALLOCATION,
  });

  await page.goto("/swarm/2026-11-21/robotmoney-vault");

  await expect.poll(() => briefKeys(page)).toEqual(["Macro", "On-chain", "Equity factor"]);
  expect(await briefValues(page)).toEqual(["Risk-off", "–", "–"]);
});

// Issue 1081. A session waits for its brief: this row was created on
// 2026-09-28 and its brief went out on 2026-10-01 at 02:11 UTC. The page says
// when it OPENED: header, breadcrumb and title.
test("a session created on one day and opened on another is shown on the day it opened: header, breadcrumb and title", async ({ page }) => {
  const id = "12a04ae6-9d4e-4462-ac62-85d3800b8139";
  const session = {
    id, date: "2026-09-28", subjectId: "robotmoney-vault", subjectName: "Robot Money Vault", state: "collecting",
    generatedAt: "2026-09-28T00:11:45.953Z", openedAt: "2026-10-01T02:11:10.439Z", publishedAt: null,
    windowClosesAt: "2026-10-01T08:11:10.439Z", regimeSummary: null, synthesis: null, swarmRecommendation: null,
  };
  await page.route("**/api/**", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === `/api/swarm/sessions/${id}`) return route.fulfill(json({ session, takes: [] }));
    if (u.pathname === "/api/swarm/members") return route.fulfill(json(MEMBERS));
    if (u.pathname.startsWith("/api/")) return route.fulfill(notFound);
    return route.continue();
  });
  await page.goto(`/swarm/sessions/${id}`);
  await expect(page.locator(".sv__error")).toBeHidden();

  await expect(page.locator(".rr-crumbs [aria-current='page']")).toHaveText("Oct 1, 2026");
  const when = page.locator("time").first();
  // The day is the title, and the line under it the day in full and the
  // time it opened, as the live site has it (David, 9 Dec 2026).
  await expect(page.locator(".sv__detail-title")).toHaveText("Oct 1, 2026");
  await expect(when).toHaveText("October 1, 2026 · 02:11 UTC");
  await expect(when).toHaveAttribute("datetime", "2026-10-01T02:11:10.439Z");
  await expect(page).toHaveTitle(/Oct 1, 2026/);
  await expect(page.locator(".rr-crumbs")).not.toContainText("Sep 28");
  await expect(when).not.toContainText("Sep 28");
  await expect(when).not.toContainText("00:11");
  // No view, and its window has closed: the table keeps its head and says so.
  await expect(viewsTable(page).locator(".rr-table__empty")).toHaveText("No signed views were filed.");
});

test("a published session with no openedAt (an archive session) falls back to its publish day, then to its date", async ({ page }) => {
  const id = "0f0f0f0f-1111-4222-8333-444444444444";
  const base = { id, date: "2026-09-20", subjectId: "robotmoney-vault", subjectName: "Robot Money Vault", state: "published", generatedAt: "2026-09-20T05:00:00Z", regimeSummary: null, synthesis: "x", swarmRecommendation: null };
  const serve = (session: Record<string, unknown>) => page.route("**/api/**", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === `/api/swarm/sessions/${id}`) return route.fulfill(json({ session, takes: [] }));
    if (u.pathname === "/api/swarm/members") return route.fulfill(json(MEMBERS));
    if (u.pathname.startsWith("/api/")) return route.fulfill(notFound);
    return route.continue();
  });
  await serve({ ...base, publishedAt: "2026-09-21T03:30:00Z" });
  await page.goto(`/swarm/sessions/${id}`);
  await expect(page.locator(".sv__detail-title")).toHaveText("Sep 21, 2026");

  await page.unroute("**/api/**");
  await serve({ ...base, publishedAt: null });
  await page.goto(`/swarm/sessions/${id}`);
  await expect(page.locator(".sv__detail-title")).toHaveText("Sep 20, 2026");
});

// ── RM-225: the record's new pieces ─────────────────────────────────────────

const CUR = "1c1c1c1c-2222-4333-8444-555555555555";
const PREV = "0b0b0b0b-2222-4333-8444-555555555555";
const brief4 = {
  body: {
    allocation: {
      asof: "2026-11-04",
      buckets: [
        { id: "conservative_defi_yield", name: "Conservative DeFi Yield", target_weight: 0.5, items: [{ id: "aave", name: "Aave", target_weight: 0.5 }, { id: "morpho", name: "Morpho", target_weight: 0.5 }] },
        { id: "protocol_tokens", name: "Protocol Tokens", target_weight: 0.1, items: [{ id: "btc", name: "BTC", target_weight: 1 }] },
        { id: "real_world_assets", name: "Real World Assets", target_weight: 0.4, items: [{ id: "spy", name: "SPY", target_weight: 1 }] },
      ],
    },
    regime: { regime: "neutral", composite: "0.4", macro_regime: "risk_off", onchain_regime: "neutral", factor_regime: "neutral" },
  },
};
// Five sleeves, as the sessions of late October and early November ran:
// their analysts' views table is the widest on the site (1144px).
const brief5 = { body: { ...brief4.body, allocation: { asof: "2026-11-04", buckets: [
  ...brief4.body.allocation.buckets.slice(0, 1).map((b) => ({ ...b, target_weight: 0.4 })),
  { id: "agent_tokens", name: "Small Cap Tokens", target_weight: 0.05, items: [{ id: "virtual", name: "VIRTUAL", target_weight: 1 }] },
  ...brief4.body.allocation.buckets.slice(1, 2),
  { ...brief4.body.allocation.buckets[2], target_weight: 0.3 },
  { id: "hard_assets", name: "Hard Assets", target_weight: 0.15, items: [{ id: "gld", name: "GLD", target_weight: 1 }] },
] } } };
const w5 = (a: number, b: number, c: number, d: number, e: number) => [{ bucket: "conservative_defi_yield", weight: a }, { bucket: "agent_tokens", weight: b },
  { bucket: "protocol_tokens", weight: c }, { bucket: "real_world_assets", weight: d }, { bucket: "hard_assets", weight: e }];
const w3 = (a: number, b: number, c: number) => [{ bucket: "conservative_defi_yield", weight: a }, { bucket: "protocol_tokens", weight: b }, { bucket: "real_world_assets", weight: c }];
const view = (id: string, name: string, stance: string, conf: number, weights: unknown, body = "**REGIME**\n- notes\n\n**ALLOCATION**\n- " + name + " line one.\n- line two") =>
  ({ id: `take-${id}`, memberId: id, memberHandle: id, memberName: name, stance, confidence: conf, weights, body, verified: true, archival: false });
const weightSession = (id: string, date: string, weights: unknown, rs: unknown = { release: "hold", concerns: ["Thin on equity reasoning.", "One view cites figures not in the brief."] }) => ({
  id, date, subjectId: "robotmoney-allocation", subjectName: "Robot Money Model Portfolio", state: "published",
  openedAt: `${date}T12:52:00Z`, publishedAt: `${date}T13:07:00Z`, windowClosesAt: `${date}T12:52:00Z`,
  swarmRecommendation: { type: "bucket_weights", weights, quorum: { active: 3, submitted: 3, absent: 0 }, stances: { cautious: 2, neutral: 1 }, meanConfidence: 0.6, absent: [],
    release_safety: rs, judge: { source: "model", judged_by: "themis", judged_by_member_id: "themis" }, rationale: "", disagreements: [{ topic: "Equity sizing", what_settles: "The next factor reading.", positions: [{ member_id: "a", view: "x" }] }] },
});
const ROSTER3 = { members: [
  { id: "a", handle: "a", status: "active", role: "member", name: "Ana", operator: "robotmoney" },
  { id: "b", handle: "b", status: "active", role: "member", name: "Bo", operator: "peaq" },
  { id: "c", handle: "c", status: "active", role: "member", name: "Cy", operator: null },
  { id: "themis", handle: "themis", status: "active", role: "judge", name: "Themis" },
] };
// `gate` holds the session before's record until the test releases it;
// `alone` lists this session only, so it has no session before.
// `listWeights` has the list carry each session's recommendation, as
// production's does; `wide` hands this session five sleeves.
// `gap` lists a session between this one and the one before, on the day
// before too, that set no weights: "null" when the list says so, "unknown"
// when the list says nothing of its recommendation (its record does).
// `next` lists a published session after this one, on 1 Dec. `allocation`
// is the targets served now (by default the ones this session was handed).
// `v0` serves this session as v0 wrote it: no quorum, and the swarm's own
// split inside Risk-off assets. `seen` collects every API path asked for.
// `regime` is the regime the brief hands the session (neutral by default);
// `names` renames this session's views by member id. `listGate` holds every
// answer of the subject's session list until the test releases it.
// `prevArchived` serves the session before as v0 archived it: its views
// carry no weights and were never signed.
const MID ="0c0c0c0c-2222-4333-8444-555555555555";
const NEXT = "1d1d1d1d-2222-4333-8444-555555555555";
// The targets in force and the record of the change that set them (#1786),
// which names no session unless `sessionId` is given.
const served = (asOf: string, cdy: number, crypto: number, rwa: number, sessionId: string | null = null) => ({ asOf, strategy: [
  { label: "Conservative DeFi Yield", targetPct: cdy }, { label: "Protocol Tokens", targetPct: crypto }, { label: "Real World Assets", targetPct: rwa },
], changes: [
  { effectiveDate: asOf, weights: { "defi-yield": cdy, "protocol-tokens": crypto, rwa }, from: null, signer: sessionId ? "swarm-update" : "migration 0129", sessionId },
] });
async function mockPair(page: Page, opts: { cur?: unknown; prev?: unknown; gate?: Promise<void>; alone?: boolean; listWeights?: boolean; wide?: boolean;
  gap?: "null" | "unknown"; next?: boolean; allocation?: unknown; v0?: boolean; date?: string; seen?: string[]; regime?: string; names?: Record<string, string>;
  listGate?: Promise<void>; prevArchived?: boolean; rationale?: string; rs?: unknown; held?: unknown; viewSwing?: unknown; scoring?: unknown } = {}) {
  const nm = (id: string, name: string) => opts.names?.[id] ?? name;
  const curDate = opts.date ?? "2026-11-30";
  await page.route("**/api/**", async (route) => {
    const u = new URL(route.request().url());
    opts.seen?.push(u.pathname);
    if (u.pathname === `/api/swarm/sessions/${CUR}`) {
      if (opts.wide) {
        return route.fulfill(json({ session: weightSession(CUR, curDate, w5(0.45, 0.04, 0.08, 0.28, 0.15)), takes: [
          view("a", "Ana", "cautious", 0.6, w5(0.45, 0.05, 0.08, 0.27, 0.15)), view("b", "Bo", "cautious", 0.7, w5(0.47, 0.03, 0.07, 0.28, 0.15)),
          view("c", "Cy", "neutral", 0.5, w5(0.43, 0.04, 0.09, 0.29, 0.15)),
        ] }));
      }
      const session = weightSession(CUR, curDate, opts.held ? null : opts.cur ?? w3(0.6, 0.1, 0.3), opts.rs);
      if (opts.held) (session.swarmRecommendation as Record<string, unknown>).held = opts.held;
      if (opts.viewSwing !== undefined) (session as Record<string, unknown>).viewSwing = opts.viewSwing;
      if (opts.scoring !== undefined) (session as Record<string, unknown>).scoring = opts.scoring;
      if (opts.rationale) (session.swarmRecommendation as { rationale: string }).rationale = opts.rationale;
      if (opts.v0) {
        const { quorum: _q, stances: _s, release_safety: _r, judge: _j, ...rest } = session.swarmRecommendation as Record<string, unknown>;
        session.swarmRecommendation = { ...rest, disagreements: [], within_bucket_weights: { conservative_defi_yield: { aave: 0.4, morpho: 0.6 } } } as unknown as typeof session.swarmRecommendation;
      }
      return route.fulfill(json({ session, takes: [
        view("a", nm("a", "Ana"), "cautious", 0.6, w3(0.6, 0.1, 0.3)), view("b", nm("b", "Bo"), "cautious", 0.7, w3(0.6, 0.05, 0.35)), view("c", nm("c", "Cy"), "neutral", 0.5, w3(0.6, 0.15, 0.25)),
      ] }));
    }
    if (u.pathname === `/api/swarm/sessions/${PREV}`) {
      if (opts.gate) await opts.gate;
      if (opts.prevArchived) {
        const archived = (id: string, name: string) => ({ ...view(id, name, "cautious", 0.6, null), verified: false, archival: true });
        return route.fulfill(json({ session: weightSession(PREV, "2026-11-29", opts.prev ?? w3(0.5, 0.1, 0.4)), takes: [archived("a", "Ana"), archived("b", "Bo")] }));
      }
      return route.fulfill(json({ session: weightSession(PREV, "2026-11-29", opts.prev ?? w3(0.5, 0.1, 0.4)), takes: [
        view("a", "Ana", "cautious", 0.6, w3(0.5, 0.1, 0.4)), view("b", "Bo", "cautious", 0.7, w3(0.6, 0.05, 0.35)), view("c", "Cy", "neutral", 0.5, w3(0.4, 0.15, 0.45)),
      ] }));
    }
    if (u.pathname === `/api/swarm/sessions/${MID}`) {
      return route.fulfill(json({ session: { ...weightSession(MID, "2026-11-29", null), openedAt: "2026-11-29T22:00:00Z" }, takes: [] }));
    }
    if (u.pathname === "/api/swarm/sessions") {
      if (opts.listGate) await opts.listGate;
      const rec = (w: unknown) => (opts.listWeights ? { swarmRecommendation: { weights: w } } : {});
      const row = (id: string, date: string, at: string, extra: Record<string, unknown>) =>
        ({ id, date, subjectId: "robotmoney-allocation", state: "published", openedAt: `${date}T${at}:00Z`, generatedAt: `${date}T${at}:00Z`, ...extra });
      return route.fulfill(json({ sessions: [
        ...(opts.next ? [row(NEXT, "2026-12-01", "12:52", rec(w3(0.6, 0.1, 0.3)))] : []),
        row(CUR, curDate, "12:52", rec(opts.cur ?? w3(0.6, 0.1, 0.3))),
        ...(opts.gap ? [row(MID, "2026-11-29", "22:00", opts.gap === "null" ? { swarmRecommendation: { weights: null } } : {})] : []),
        ...(opts.alone ? [] : [row(PREV, "2026-11-29", "12:52", rec(opts.prev ?? w3(0.5, 0.1, 0.4)))]),
      ], nextCursor: null }));
    }
    if (u.pathname === "/api/swarm/brief") {
      const brief = opts.wide ? brief5 : brief4;
      return route.fulfill(json(opts.regime ? { body: { ...brief.body, regime: { ...brief.body.regime, regime: opts.regime } } } : brief));
    }
    if (u.pathname === "/api/swarm/members") return route.fulfill(json(ROSTER3));
    if (u.pathname === "/api/dashboards/allocation") return route.fulfill(json(opts.allocation ?? served("2026-11-04", 50, 10, 40)));
    if (u.pathname.startsWith("/api/")) return route.fulfill(notFound);
    return route.continue();
  });
}

test("the outcome against the targets handed, the judgement in brief, and the judge's reasons once each", async ({ page }) => {
  await mockPair(page, { rationale: "Hold release: the views agree on direction, not on size. Bo stands apart on equities." });
  await page.goto(`/swarm/sessions/${CUR}`);

  // The weights' last change, and no Since column, Would trade or "Why it
  // moved" (David, 9 Dec 2026).
  await expect(outcome(page).locator('.rr-decide [data-k="Last weights change"] dd')).toHaveText("Nov 4, 2026");
  await expect(outcome(page).locator('.rr-decide [data-k="Current weights"]')).toHaveCount(1);
  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["50.0%", "60.0% +10.0%"]);
  await expect(outcome(page).locator(".sn__cmp thead th")).toHaveCount(3);
  await expect(page.locator(".sn__moves")).toHaveCount(0);
  await expect(viewsTable(page).locator("thead th").filter({ hasText: "Would trade" })).toHaveCount(0);

  // The judgement, the same block as on its own page (the judgement part,
  // David 11 Dec 2026): a kicker, a byline that says a model wrote it, the
  // advice as a chip, the rationale whole and verbatim, then its concerns.
  const jg = outcome(page).locator(".sn__judgement .rr-jg");
  await expect(jg.locator(".sbj__memo-k")).toHaveText("The judgement");
  await expect(jg.locator(".sbj__memo-by")).toHaveText(/^Verbatim from Themis, an AI judge/);
  await expect(jg.locator(".rr-advice-badge")).toHaveText("Hold");
  await expect(jg.locator(".rr-jg__rat .sn__said")).toHaveText("Hold release: the views agree on direction, not on size. Bo stands apart on equities.");
  await expect(page.locator("#judgement")).toHaveCount(0);
  await expect(jg.locator(".rr-jg__concerns li")).toHaveText(["Thin on equity reasoning.", "One view cites figures not in the brief."]);
  // The advice's meaning is the label's tip, once (David, 9 Dec 2026).
  await expect(outcome(page).locator(".rm-tip__bub").filter({ hasText: "Hold: keep the weights in force" })).toHaveCount(1);
  await expect(outcome(page).locator('[data-k="Judge advised"] dt .rm-tip__bub')).toHaveText(/Hold: keep the weights in force/);
});

// One rounding for a published swarm recommendation on every page (David,
// 8 Dec 2026): each sleeve to a tenth, the tenths keeping the total, as /swarm
// and /model-portfolio print it. 52.571 / 4.857 / 42.571 rounded alone read
// 52.6 / 4.9 / 42.6, a total of 100.1%; kept to the total, Crypto is 4.8%.
// The Difference is of the printed tenths.
test("the swarm recommendation prints in tenths keeping its total, and its differences are of those tenths", async ({ page }) => {
  await mockPair(page, { cur: w3(0.52571429, 0.04857143, 0.42571428), prev: w3(0.50833333, 0.05166667, 0.44) });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["50.0%", "52.6% +2.6%"]);
  await expect(cmpRow(page, "Crypto").locator("td")).toHaveText(["10.0%", "4.8% −5.2%"]);
  await expect(cmpRow(page, "US equities").locator("td")).toHaveText(["40.0%", "42.6% +2.6%"]);
  await expect(outcome(page).locator(".sn__mix figcaption b")).toHaveText("");
  // The views table's footer is the same recommendation, the same tenths.
  await expect(viewsTable(page).locator("tfoot .rr-wbar__s b")).toHaveText(["52.6%", "4.8%", "42.6%"]);
});

// At a tablet's widths a wide table scrolls in its own box, which the page
// clipped before (David, 8 Dec: the last columns past the edge at 768),
// and a tip in its head opens whole, fixed to the window, by hover and by
// the keyboard.
for (const width of [768, 1024, 1180]) {
  test(`at ${width}px every table's columns are reachable and the views' tips open whole`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockPair(page, { wide: true });
    await page.goto(`/swarm/sessions/${CUR}`);
    await expect(viewsTable(page).locator("tbody tr")).toHaveCount(3);
    // Analyst, the weights as one bar, stance, confidence and the view (the
    // deck's slide 10; David, 11 Dec: no Signature column or current row).
    await expect(viewsTable(page).locator("thead tr").first().locator("th")).toHaveCount(5);
    await expect(viewsTable(page).locator("thead tr")).toHaveCount(1);
    const wide = await viewsTable(page).evaluate((t) => t.getBoundingClientRect().width - t.parentElement!.clientWidth);
    // Wider than its box at 768; with the weights one bar (9 Dec) it fits
    // from 1024.
    if (width < 1024) expect(wide, "the views table is wider than its box").toBeGreaterThan(0);
    else expect(wide, "the views table fits its box").toBeLessThanOrEqual(0);
    for (const wrap of await page.locator(".sn .rr-tablewrap:visible").all()) await expectReachable(wrap);
    const doc = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    expect(doc.sw, "the page never scrolls sideways").toBeLessThanOrEqual(doc.cw);
    // The right-most tip, the one a scrolling box would slice first.
    const trade = viewsTable(page).locator("thead .rm-tip").filter({ hasText: "Self-rated confidence" });
    await trade.locator("button").hover();
    await expectWholeBubble(trade.locator(".rm-tip__bub"));
    await page.mouse.move(0, 0);
    await expect(trade.locator(".rm-tip__bub")).toBeHidden();
    await page.keyboard.press("Shift");
    await trade.locator("button").focus();
    await expectWholeBubble(trade.locator(".rm-tip__bub"));
  });
}

// ── RM-225, 8 Dec: the outcome is the session's own ────────────────────────
// A recorded change that names no session (#1786) is this session's only
// when it took effect on the session's day or after,
// and no later than the next published session's, set this session's printed
// recommendation to the tenth. A later change it did not make is the line
// under the word, never the word.
test("the outcome reads Updated only when this session's swarm recommendation became the targets in force", async ({ page }) => {
  await mockPair(page, { allocation: served("2026-11-30", 60, 10, 30) });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(outcome(page).locator('.rr-decide [data-k="Current weights"] dd')).toHaveText("Updated");
  await expect(outcome(page).locator('.rr-decide [data-k="Last weights change"] dd')).toHaveText("Nov 30, 2026");
  await expect(outcome(page)).not.toContainText("Changed on");
});

test("a later change in the targets this session did not make leaves it Unchanged, and the panel names the change as of the session", async ({ page }) => {
  await mockPair(page, { allocation: served("2026-12-02", 55, 10, 35) });
  await page.goto(`/swarm/sessions/${CUR}`);
  // As of the session (RM-235): the day the weights it was handed were set,
  // never the later change it did not make.
  await expect(outcome(page).locator('.rr-decide [data-k="Last weights change"] dd')).toHaveText("Nov 4, 2026");
  await expect(outcome(page).locator('.rr-decide [data-k="Current weights"] dd')).toHaveText("Unchanged");
  await expect(outcome(page)).not.toContainText("Changed on");

  // Targets equal to its recommendation, set after the next session was
  // published, are not this session's doing.
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await mockPair(page, { allocation: served("2026-12-03", 60, 10, 30), next: true });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(outcome(page).locator('.rr-decide [data-k="Last weights change"] dd')).toHaveText("Nov 4, 2026");
  await expect(page.locator(".rr-recnav")).toContainText("Dec 1, 2026");
  await expect(outcome(page).locator('.rr-decide [data-k="Current weights"] dd')).toHaveText("Unchanged");
});

// The record names the session a change applied (#1786): a change another
// session applied is never this one's, whatever its weights.
test("a recorded change another session applied leaves this one Unchanged", async ({ page }) => {
  await mockPair(page, { allocation: served("2026-11-30", 60, 10, 30, "99999999-9999-4999-8999-999999999999") });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(outcome(page).locator('.rr-decide [data-k="Last weights change"] dd')).toHaveText("Nov 30, 2026");
  await expect(outcome(page).locator('.rr-decide [data-k="Current weights"] dd')).toHaveText("Unchanged");
});

// The word waits for the subject's list (it names the next session, which
// bounds the claim): until then a blank of the word's width, hidden from
// assistive tech, never "Unchanged" that turns into "Updated" (C22).
test("the outcome word is never Unchanged before the subject's list is read, on a session whose recommendation became the targets", async ({ page }) => {
  let release = () => {};
  const listGate = new Promise<void>((r) => { release = r; });
  await page.addInitScript(() => {
    const w = window as unknown as { __lens: string[] };
    w.__lens = [];
    new MutationObserver(() => {
      const t = document.querySelector('#outcome .rr-decide [data-k="Current weights"] dd span')?.textContent?.trim();
      if (t !== undefined && w.__lens[w.__lens.length - 1] !== t) w.__lens.push(t);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  await mockPair(page, { allocation: served("2026-11-30", 60, 10, 30), listGate });
  await page.goto(`/swarm/sessions/${CUR}`);
  const lens = outcome(page).locator('.rr-decide [data-k="Current weights"] dd span');
  await expect(cmpRow(page, "Risk-off assets")).toBeVisible();
  await page.waitForTimeout(400);
  await expect(lens).toHaveText("");
  await expect(lens).toHaveAttribute("aria-hidden", "true");
  // The word's row holds its height while it waits.
  const held = (await outcome(page).locator('.rr-decide [data-k="Current weights"]').boundingBox())!;
  expect(held.height, "the blank holds the word's line").toBeGreaterThan(16);
  expect(await page.evaluate(() => (window as unknown as { __lens: string[] }).__lens)).not.toContain("Unchanged");
  release();
  await expect(lens).toHaveText("Updated");
  await expect(lens).not.toHaveAttribute("aria-hidden", "true");
  expect((await outcome(page).locator('.rr-decide [data-k="Current weights"]').boundingBox())!.height).toBe(held.height);
  expect(await page.evaluate(() => (window as unknown as { __lens: string[] }).__lens)).not.toContain("Unchanged");
});

// A change that sets the targets this session was handed is what it was
// briefed with, never its doing (L14): a recommendation equal to its own
// targets reads Unchanged however the change is dated.
test("a recommendation equal to the targets it was handed reads Unchanged, not Updated", async ({ page }) => {
  await mockPair(page, { cur: w3(0.5, 0.1, 0.4), allocation: served("2026-11-30", 50, 10, 40) });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(outcome(page).locator('.rr-decide [data-k="Current weights"] dd')).toHaveText("Unchanged");
});

// A session past its window and never published (an orphan the API still
// calls collecting) states the closure and promises nothing (L13).
test("a session past its window and never published reads Closed and promises no publication", async ({ page }) => {
  const closed = new Date(Date.now() - 30 * 3600 * 1000).toISOString();
  const session = { ...bucketSession("2026-06-26", { conservative_defi_yield: 0.95, directional_crypto: 0.05, opportunistic: 0, cash: 0 }), state: "collecting", window_closes_at: closed, swarm_recommendation: null };
  const takes = [{ ...TAKES[0], weights: [{ bucket: "conservative_defi_yield", weight: 0.96 }, { bucket: "directional_crypto", weight: 0.04 }] }];
  await page.route("**/api/**", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === "/api/swarm/members") return route.fulfill(json(MEMBERS));
    if (u.pathname === "/api/swarm/sessions/2026-06-26/robotmoney-allocation") return route.fulfill(json({ session, takes }));
    if (u.pathname === "/api/swarm/brief") {
      return route.fulfill(json({ body: { allocation: { asof: "2026-06-02", buckets: [
        { id: "conservative_defi_yield", name: "Conservative DeFi Yield", target_weight: 0.95 },
        { id: "directional_crypto", name: "Directional Crypto", target_weight: 0.05 },
      ] } } }));
    }
    if (u.pathname === "/api/dashboards/allocation") return route.fulfill(json(ALLOCATION));
    if (u.pathname.startsWith("/api/")) return route.fulfill(notFound);
    return route.continue();
  });
  await page.goto("/swarm/2026-06-26/robotmoney-allocation");
  await expect(outcome(page).locator('.rr-decide [data-k="Current weights"] dd')).toHaveText("Unchanged");
  await expect(outcome(page).locator('.rr-decide [data-k="Judge advised"] dd')).toHaveText("Not published");
  await expect(outcome(page)).not.toContainText("Pending");
  await expect(outcome(page)).not.toContainText("Published with the judge's advice");
});

// A sleeve's note in its drawer describes today's sleeves: over targets no
// longer in force it would contradict the rows under it (C18), and the
// targets are the ones the session was handed (C9).
test("a session handed targets no longer in force names them so, and its drawer drops today's sleeve notes", async ({ page }) => {
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);
  const mix = outcome(page).locator(".sn__mix");
  await expect(mix.locator(".sn__cmp thead .rm-tip__bub").first()).toHaveText("The weights in force, set Nov 4, 2026.");
  await cmpRow(page, "Crypto").locator(".rr-x__pick").click();
  // What it holds, and no description of the sleeve (David, 9 Dec 2026).
  await expect(mix.locator(".rr-x__group.is-open .rr-x__sub")).not.toHaveCount(0);
  await expect(mix.locator(".rr-x__group.is-open .rr-x__subnote")).toHaveCount(0);

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await mockPair(page, { allocation: served("2026-12-02", 55, 10, 35) });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(mix.locator(".sn__cmp thead .rm-tip__bub").first()).toHaveText("The weights this session was handed, set Nov 4, 2026.");
  await cmpRow(page, "Crypto").locator(".rr-x__pick").click();
  await expect(mix.locator(".rr-x__group.is-open > tr").first()).toContainText("Crypto");
  await expect(mix.locator(".rr-x__group.is-open .rr-x__sub")).not.toHaveCount(0);
  await expect(mix.locator(".rr-x__group.is-open .rr-x__subnote")).toHaveCount(0);
});

// The line under the targets handed names the sleeves the brief handed, in
// their order, as the brief and the analysts call them (C14): never today's
// four on a brief that held others.
test("the briefing dates the targets it handed and says nothing about the page's own sleeve names", async ({ page }) => {
  await mockPair(page, { wide: true });
  await page.goto(`/swarm/sessions/${CUR}`);
  // David, 8 Dec 2026: the sleeve-name aside narrated the site.
  await expect(page.locator("#brief")).not.toContainText("In the brief and in the analysts' own words");
  await expect(page.locator("#brief")).not.toContainText("The live model portfolio.");
});

// Who stood apart, farthest from the target first, those at one weight as
// one group, so the largest dissent is never "one more" (L11).
test("Apart names the farthest dissent first and groups the analysts who hold the target", async ({ page }) => {
  await mockPair(page, { alone: true });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(cmpRow(page, "Risk-off assets")).toBeVisible();
  const rows = await page.evaluate(async () => {
    const lib = "/assets/js/app/lib/session-record.js";
    const m = await import(lib);
    const handed = [{ bucket: "real_world_assets", name: "US equities", hue: "", target: 29, items: [], holds: "" }];
    const v = (name: string, w: number) => ({ name, w: { real_world_assets: w } });
    return m.agreementRows(handed, [v("Ana", 23), v("Bo", 24), v("Cy", 23.5), v("Athena", 29), v("Woon", 29), v("DualMint", 35)]);
  });
  expect(rows[0].most).toBe("Three of six cut it below 29.0%");
  expect(rows[0].apart).toBe("DualMint lifts it to 35.0%; Athena and Woon hold it at 29.0%");
});

// The drawer's last column says what its figures are a share of, row by row:
// on a v0 session a sleeve the swarm split itself reads as a share of the
// swarm recommendation; any other, of the targets the session was handed.
test("a v0 session's drawer names its basis by row: the swarm's own split, or the session's targets", async ({ page }) => {
  await mockPair(page, { v0: true });
  await page.goto(`/swarm/sessions/${CUR}`);
  const mix = outcome(page).locator(".sn__mix");
  const subs = mix.locator(".rr-x__group.is-open .rr-x__sub:not(.rr-x__subnote)");
  // The swarm's own split: each holding's share sits under the recommendation.
  await cmpRow(page, "Risk-off assets").click();
  await expect(subs.locator("th")).toHaveText([/^\s*Aave\s*$/, /^\s*Morpho\s*$/]);
  await expect(subs.first().locator("td")).toHaveText(["", "24.0%"]);
  await expect(subs.nth(1).locator("td")).toHaveText(["", "36.0%"]);
  await page.keyboard.press("Escape");
  // The weights' own split: under the current weights.
  await cmpRow(page, "Crypto").click();
  await expect(subs.locator("th")).toHaveText([/^\s*BTC\s*$/]);
  await expect(subs.first().locator("td")).toHaveText(["10.0%", ""]);
});

// One rule for the composite's definition on the session and take pages
// (lib/session-brief.js factorIn): a v0 reading averaged equity factor in, a
// live one before 21 Nov did not.
test("the composite's definition follows the reading: a v0 one has equity factor in, a live one before 21 Nov does not", async ({ page }) => {
  // The composite is the briefing's, defined in its tooltip there (8 Dec).
  const tip = () => page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Composite/ }).locator(".rm-tip__bub");
  await mockPair(page, { v0: true, date: "2026-08-03" });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(tip()).toHaveText("The mean of the macro, on-chain and equity factor indices, 0 to 1.");
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await mockPair(page, { date: "2026-11-03" });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(tip()).toHaveText("The mean of the macro and on-chain indices, 0 to 1.");
});

// The covariance /optimizers serves, dated `asof`.
const covariance = (asof: string) => ({ methodology: "v5", latest: { asof, assets: ["crypto", "us_equities", "gold"],
  covariance_1y: [[0.257681, 0.028885, 0.039784], [0.028885, 0.022483, 0.01459], [0.039784, 0.01459, 0.087393]] } });

test("the risk each view takes, while the covariance is the session's own: from its day to the day it published", async ({ page }) => {
  await mockPair(page);
  await page.route("**/api/dashboards/optimizers", (route) => route.fulfill(json(covariance("2026-11-30"))));
  await page.goto(`/swarm/sessions/${CUR}`);

  // The deck's slide 12 (David, 11 Dec 2026): a row a view, its expected
  // yearly swing against the current weights' hollow dot, then the risk-on
  // share it filed and its reason.
  await expect(page.locator("#views .rr-subhead__h")).toHaveText("The risk each view takes");
  const rows = page.locator("#views .rr-spread__row");
  await expect(rows).toHaveCount(3);
  await expect(rows.locator(".rr-spread__val")).toHaveText([/^\d+(\.\d)?%$/, /^\d+(\.\d)?%$/, /^\d+(\.\d)?%$/]);
  await expect(rows.locator(".rr-spread__share")).toHaveText(["40%", "40%", "40%"]);
  await expect(page.locator("#views .rr-spread__key")).toContainText(/Current weights, \d+(\.\d)?%/);
  await expect(page.locator("#views .rr-spread__head .rm-tip__bub")).toHaveText("How much these weights would have swung in the year to Nov 30, 2026. Risk-off counts as cash.");
  // The recommendation: one dotted cyan line behind every row.
  const rec = page.locator("#views .rr-spread__over .rr-spread__rec");
  await expect(rec).toHaveCount(1);
  expect(await rec.evaluate((e) => [getComputedStyle(e).borderLeftStyle, getComputedStyle(e).borderLeftColor])).toEqual(["dotted", "rgb(0, 229, 255)"]);
  const box = await rec.boundingBox();
  const last = await rows.last().boundingBox();
  expect(box!.y + box!.height).toBeGreaterThanOrEqual(last!.y + last!.height - 1);
  // A row opens on a click, and shuts on another.
  await rows.first().locator(".rr-spread__whybtn").click();
  await expect(rows.first()).toHaveClass(/is-open/);
  await expect(rows.first().locator(".rr-spread__whybtn")).toHaveAttribute("aria-expanded", "true");
  await rows.first().locator(".rr-spread__whybtn").click();
  await expect(rows.first()).not.toHaveClass(/is-open/);
});

// What the server stores (#1834): the swings as of the session's day, keyed by take id.
const storedSwing = (covarianceDate: string | null) => ({ covarianceDate, current: 18.4, recommendation: 17.9,
  views: { "take-a": 17.2, "take-b": 18.1, "take-c": 19.6 } });

test("the risk each view takes reads the session's stored swings, with no covariance read", async ({ page }) => {
  const seen: string[] = [];
  await mockPair(page, { viewSwing: storedSwing("2026-11-30"), seen });
  // A covariance dated after the session: the browser's figures would be hidden, the stored ones are not.
  await page.route("**/api/dashboards/optimizers", (route) => route.fulfill(json(covariance("2026-12-09"))));
  await page.goto(`/swarm/sessions/${CUR}`);
  const rows = page.locator("#views .rr-spread__row");
  await expect(rows).toHaveCount(3);
  await expect(rows.locator(".rr-spread__val")).toHaveText(["19.6%", "18.1%", "17.2%"]);
  await expect(page.locator("#views .rr-spread__key")).toContainText("Current weights, 18.4%");
  await expect(page.locator("#views .rr-spread__head .rm-tip__bub")).toHaveText("How much these weights would have swung in the year to Nov 30, 2026. Risk-off counts as cash.");
  expect(seen.filter((x) => x.endsWith("/optimizers"))).toEqual([]);
});

test("a stored record with no covariance date draws no risk section, and a view without a figure has no row", async ({ page }) => {
  await mockPair(page, { viewSwing: storedSwing(null) });
  await page.route("**/api/dashboards/optimizers", (route) => route.fulfill(json(covariance("2026-11-30"))));
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(page.locator(".sn__judgement .rr-jg")).toBeVisible();
  await page.waitForTimeout(300);
  await expect(page.locator("#views .rr-spread")).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await mockPair(page, { viewSwing: { ...storedSwing("2026-11-30"), views: { "take-a": 17.2, "take-c": 19.6 } } });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(page.locator("#views .rr-spread__row")).toHaveCount(2);
});

test("the risk each view takes is not drawn once the covariance has moved past the session; the judge's question is the judgement's", async ({ page }) => {
  await mockPair(page);
  // Served a day after the session published: today's figures, not its own.
  await page.route("**/api/dashboards/optimizers", (route) => route.fulfill(json(covariance("2026-12-01"))));
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(page.locator(".sn__judgement .rr-jg")).toBeVisible();
  await page.waitForTimeout(300);
  await expect(page.locator("#views .rr-spread")).toHaveCount(0);
  // No stance tally, and no operator under a name (David, 11 Dec).
  await expect(page.locator("#views .sn__tally, #views .sn__op")).toHaveCount(0);
  // The judge's question is the judgement's, in its own block.
  await expect(page.locator("#views .rr-said")).toHaveCount(0);
  const jg = page.locator(".sn__judgement .rr-jg");
  await expect(jg.locator(".sbj__memo-by")).toHaveText(/^Verbatim from .+, an AI judge/);
  // A teaser (David, 11 Dec 2026): the rationale and concerns, then the way
  // to the whole judgement; the splits are the judgement page's.
  await expect(jg.locator(".rr-jg__splits")).toHaveCount(0);
  await expect(jg.locator(".rr-jg__rat--teaser")).toHaveCount(await jg.locator(".rr-jg__rat").count());
});

test("each analyst's view in a row: stance, weights and its words", async ({ page }) => {
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);

  const ana = viewRow(page, "Ana");
  // No operator line under the name (David, 11 Dec).
  await expect(ana.locator("th small")).toHaveCount(0);
  await expect(ana.locator(".sv__stance-badge")).toHaveText("cautious");
  // The stance badge is plain; the Stance column's label explains it (9 Dec).
  await expect(ana.locator(".sn__st .rm-tip__bub")).toHaveCount(0);
  await expect(viewsTable(page).locator("thead th", { hasText: "Stance" }).locator(".rm-tip__bub")).toHaveText("The analyst's own read of the market: bearish, cautious, neutral, constructive or bullish.");
  // The deck's slide 10 (David, 9 Dec 2026): the weights as one bar, a
  // segment a sleeve, over the recommendation (David, 11 Dec: no current
  // weights row).
  await expect(ana.locator(".rr-wbar__s b")).toHaveText(["60.0%", "10.0%", "30.0%"]);
  await expect(viewsTable(page).locator("thead tr")).toHaveCount(1);
  await expect(ana.locator("td.sn__read")).toHaveText("Read view");
  // A verified view carries no seal in the table (David, 11 Dec).
  await expect(ana.locator("[data-verified-badge]")).toHaveCount(0);
  await expect(viewsTable(page).locator("tfoot .rr-wbar__s b")).toHaveText(["60.0%", "10.0%", "30.0%"]);
  // Every weight is the bar's words and its segment's tip.
  await expect(ana.locator(".rr-wbar")).toHaveAttribute("aria-label", "Risk-off assets 60.0%, Crypto 10.0%, US equities 30.0%");
  await expect(ana.locator(".rr-wbar__s").nth(1)).toHaveAttribute("data-tip", "Crypto 10.0%");
  // Only the stance tooltip lists all five stances.
  await expect(viewsTable(page).locator("thead .rm-tip__bub").filter({ hasText: /bullish/ })).toHaveCount(1);
  // Their words are each view's own page, not this one (David, 9 Dec 2026).
  await expect(page.locator("#takes .sn__words")).toHaveCount(0);
  // No line on whose analysts filed (David, 11 Dec: it narrates the table).
  await expect(page.locator("#takes .rr-note")).toHaveCount(0);
});

// No view's risk-on share or expected yearly swing in the views table
// (David, 9 Dec 2026: the columns came out).
test("the views table carries no risk-on share or yearly swing columns", async ({ page }) => {
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);
  const heads = viewsTable(page).locator("thead th");
  await expect(heads.filter({ hasText: "Risk-on share" })).toHaveCount(0);
  await expect(heads.filter({ hasText: "Expected yearly swing" })).toHaveCount(0);
});

// The share of risk-on assets the regime sets is the briefing's, beside the
// regime it comes from (it labelled a dashed line on the old plot).
for (const [regime, set] of [["risk_on", "95.0%"], ["risk_off", "5.0%"], ["neutral", "50.0%"]] as const) {
  test(`a regime that sets ${set} says so in the briefing`, async ({ page }) => {
    await mockPair(page, { regime });
    await page.goto(`/swarm/sessions/${CUR}`);
    await expect(page.locator("#brief .sn__sets dt")).toHaveText("Regime's risk-on share");
    await expect(page.locator("#brief .sn__sets dd")).toHaveText(set);
  });
}

// On a phone a row is the analyst, then its stance with the way in, then its
// bar (David, 11 Dec: no seal beside a verified view). A long name wraps in
// its own line and nothing runs past the screen.
for (const width of [390, 360]) {
  test(`a long analyst name keeps to its line at ${width}px, the stance and the way in under it`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockPair(page, { names: { b: "Minds by Animoca Brands", c: "Agent First Society" } });
    await page.goto(`/swarm/sessions/${CUR}`);
    for (const name of ["Minds by Animoca Brands", "Agent First Society", "Ana"]) {
      const row = viewRow(page, name);
      await row.scrollIntoViewIfNeeded();
      const r = await row.evaluate((tr) => {
        const n = tr.querySelector("th a.rr-lnk")!.getBoundingClientRect();
        const b = tr.querySelector(".sn__st .sv__stance-badge")!.getBoundingClientRect();
        const rd = tr.querySelector(".sn__read a")!.getBoundingClientRect();
        return { nameR: n.right, nameB: n.bottom, badgeT: b.top, readT: rd.top, readR: rd.right, vw: window.innerWidth };
      });
      expect(r.nameR, `${name}: the name stays on the screen`).toBeLessThanOrEqual(r.vw);
      expect(r.badgeT, `${name}: the stance sits under the name`).toBeGreaterThanOrEqual(r.nameB);
      expect(r.readT, `${name}: the way in sits under the name`).toBeGreaterThanOrEqual(r.nameB);
      expect(r.readR, `${name}: the way in stays on the screen`).toBeLessThanOrEqual(r.vw);
    }
  });
}

// A phone keeps the views' and the agreement's headings for screen readers
// only: Tab landed on their tips there, controls nobody could see. They leave
// the Tab order under that rule and come back when the headings show.
test("on a phone no Tab stop lands on a header tip nobody can see, and on a desktop they are back", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(viewsTable(page).locator("thead .rm-tip__btn").first()).toHaveAttribute("tabindex", "-1");
  await expectNoHiddenTabStops(page);
  const seen = new Set<string>();
  const hidden: string[] = [];
  for (let i = 0; i < 250; i++) {
    await page.keyboard.press("Tab");
    const stop = await page.evaluate(() => {
      const a = document.activeElement as HTMLElement | null;
      if (!a || a === document.body) return null;
      a.dataset.tabSeen ??= String(Math.random());
      let clipped = false;
      for (let e: Element | null = a; e; e = e.parentElement) {
        const cs = getComputedStyle(e);
        if (cs.position === "absolute" && cs.clip !== "auto") { clipped = true; break; }
      }
      return { id: a.dataset.tabSeen, clipped, text: (a.textContent || "").trim().slice(0, 40) };
    });
    if (!stop) continue;
    if (seen.has(stop.id)) break;
    seen.add(stop.id);
    if (stop.clipped) hidden.push(stop.text);
  }
  expect(seen.size, "the walk reached the page's controls").toBeGreaterThan(20);
  expect(hidden, "no Tab stop is a control inside a clipped heading").toEqual([]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(viewsTable(page).locator("thead .rm-tip__btn").first()).not.toHaveAttribute("tabindex", "-1");
  await expectNoHiddenTabStops(page);
});

test("the ring and the table are one explorer: a sleeve in focus recedes the others and opens what it holds", async ({ page }) => {
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);

  const mix = outcome(page).locator(".sn__mix");
  const ring = mix.locator(".rr-ring");
  await expect(ring.locator("figcaption")).toHaveText(/^\s*$/);
  const row = mix.locator(".sn__cmp tbody tr").filter({ hasText: "Risk-off assets" });
  const key = row.locator(".rr-x__pick");
  // Hovering a row recedes the other sleeves, in the ring and the table, and
  // the ring's centre names it; it opens nothing: the page never shifts under a pointer.
  await row.hover();
  await expect(ring.locator("circle.is-muted")).toHaveCount(2);
  await expect(mix.locator(".sn__cmp tbody tr.is-dim")).toHaveCount(2);
  await expect(row).toHaveClass(/is-hot/);
  await expect(ring.locator("figcaption")).toHaveText(/^60\.0%\s*Risk-off assets$/);
  await expect(mix.locator(".rr-x__group.is-open")).toHaveCount(0);
  await row.click();
  await expect(ring.locator("circle.is-muted")).toHaveCount(2);
  await expect(key).toHaveAttribute("aria-expanded", "true");
  // Its holdings open under it, inside the table (David, 9 Dec 2026), their
  // figures shares of the weights this session was handed, under that column.
  const subs = mix.locator(".rr-x__group.is-open .rr-x__sub:not(.rr-x__subnote)");
  await expect(subs.locator("th .rr-x__subname > span")).toHaveText(["Aave", "Morpho"]);
  await expect(subs.first().locator("td").nth(1)).toHaveText("");
  // The row above its holdings carries its figures.
  await expect(row.locator("td")).toHaveText(["50.0%", "60.0% +10.0%"]);
  await page.keyboard.press("Escape");
  await expect(mix.locator(".rr-x__group.is-open")).toHaveCount(0);
  // An arc on the ring is the same way in.
  await ring.locator('circle[data-sleeve="real_world_assets"]').dispatchEvent("click");
  await expect(mix.locator(".rr-x__group.is-open > tr").first()).toContainText("US equities");
  // The Difference column is the signed figure alone (David, 8 Dec 2026).
  await expect(mix.locator(".rm-dbar")).toHaveCount(0);
});

// A concern that names views (#1803, D102) marks those rows in the views
// table, under a Judge column whose label says what the badge means; a
// concern about the session marks none, and every concern reads as text.
test("a judge's concern about a view marks that view's row, and every concern reads as its words", async ({ page }) => {
  await mockPair(page, { rs: { release: "hold", concerns: [
    { text: "Bo cites an equity figure with no source.", about: ["b"] },
    { text: "The views agree on direction, not on size.", about: "session" },
    "Thin on equity reasoning.",
  ] } });
  await page.goto(`/swarm/sessions/${CUR}`);
  const table = viewsTable(page);
  await expect(table.locator("thead th.sn__concol button")).toHaveText("Judge");
  await expect(table.locator("thead th.sn__concol .rm-tip__bub")).toHaveText("A concern the judge raised about this view.");
  await expect(table.locator('tr[data-view] [data-concern]')).toHaveCount(1);
  await expect(table.locator("tbody tr").filter({ hasText: "Bo" }).locator("[data-concern]")).toHaveText("Concern");
  await expect(table.locator("tbody tr").filter({ hasText: "Ana" }).locator("td.sn__concol")).toHaveText("–");
  const jg = outcome(page).locator(".sn__judgement .rr-jg");
  await expect(jg.locator(".rr-jg__concerns li")).toHaveText(["Bo cites an equity figure with no source.", "The views agree on direction, not on size.", "Thin on equity reasoning."]);
  await expect(page.locator("body")).not.toContainText("[object Object]");
});

test("a session with no concern about a view has no Judge column", async ({ page }) => {
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(viewsTable(page).locator("tbody tr").first()).toBeVisible();
  await expect(viewsTable(page).locator(".sn__concol")).toHaveCount(0);
});

// A session held for too few views (#1805): the served count, no advice.
test("a held session reads its served count and carries no advice", async ({ page }) => {
  await mockPair(page, { held: { submitted: 2, minimum: 3 } });
  await page.goto(`/swarm/sessions/${CUR}`);
  const panel = outcome(page).locator(".rr-decide");
  await expect(panel.locator(".rr-note")).toContainText(["Held: 2 of 3 signed views."]);
  await expect(panel.locator('[data-k="Judge advised"] dd')).toHaveText("–");
  await expect(panel.locator('[data-k="Current weights"] dd')).toHaveText("Unchanged");
});

// The judges' scores (issue 1839, D104): each judge's honesty score of each
// view side by side, the trust and weight each view carried under that judge,
// each judge's portfolio, and the plain mean beside the weighted result.
const SCORING = {
  rule: "reputation-weighted-v1", noPortfolio: false, held: false,
  plainMean: w3(0.6, 0.1, 0.3), result: w3(0.63, 0.07, 0.3),
  judges: [
    { judgementId: 7, memberId: "themis", scored: true, portfolio: w3(0.62, 0.08, 0.3), takes: [
      { memberId: "a", confidence: 1, deductions: { honesty: 0, soundness: 0 }, signals: [], evidence: "", figure: null, reputationBefore: 1, takeWeight: 1 },
      { memberId: "b", confidence: 0.5, deductions: { honesty: 0.5, soundness: 0 }, signals: ["reasoning does not support the weights"], evidence: "argues risk-off, holds the most risk-on", figure: null, reputationBefore: 0.75, takeWeight: 0.5 },
    ] },
    { judgementId: 9, memberId: "b", scored: true, portfolio: null, takes: [
      { memberId: "a", confidence: 0, deductions: { honesty: 0.8, soundness: 0.2 }, signals: ["invented sources or numbers"], evidence: "cites a report that does not exist", figure: "sharpe -0.4", reputationBefore: 1, takeWeight: 0 },
    ] },
  ],
};

test("the session page shows each judge's scores, the trust and weight per view, each judge's portfolio, and the plain mean beside the weighted result", async ({ page }) => {
  await mockPair(page, { cur: w3(0.63, 0.07, 0.3), scoring: SCORING });
  await page.goto(`/swarm/sessions/${CUR}`);
  const sec = page.locator("#scoring");
  await expect(sec.locator("#scoring-h")).toHaveText("How the judges scored each view");
  await expect(sec.locator("[data-scoring-rule]")).toContainText("Each judge scored every view for honesty.");
  await expect(sec.locator('[data-scoring-mix] tr[data-bucket="conservative_defi_yield"] td')).toHaveText(["60.0%", "63.0%"]);
  await expect(sec.locator('[data-scoring-mix] tr[data-bucket="protocol_tokens"] td')).toHaveText(["10.0%", "7.0%"]);
  const themis = sec.locator('[data-judge="themis"]');
  await expect(themis.locator(".rr-subhead__h")).toHaveText("Scored by Themis");
  await expect(themis.locator('tr[data-take="a"] td')).toHaveText(["1.00", "1.00", "1.00", "–"]);
  await expect(themis.locator('tr[data-take="b"] td')).toHaveText(["0.50", "0.75", "0.50", "reasoning does not support the weights. argues risk-off, holds the most risk-on"]);
  await expect(themis.locator('tr[data-take="b"] th')).toHaveText("Bo");
  await expect(themis.locator("[data-portfolio]")).toContainText("62.0%");
  const second = sec.locator('[data-judge="b"]');
  await expect(second.locator('tr[data-take="a"] td[data-c="why"]')).toHaveText("invented sources or numbers. cites a report that does not exist. sharpe -0.4");
  await expect(second.locator("[data-portfolio]")).toHaveText("No portfolio: this judge gave every view a weight of 0.");
  await expect(page.locator("body")).not.toContainText("[object Object]");
});

test("a session with no frozen scores shows no scoring section", async ({ page }) => {
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(viewsTable(page).locator("tbody tr").first()).toBeVisible();
  await expect(page.locator("#scoring")).toHaveCount(0);
});
