import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
  await expect(outcome(page).locator(".rr-profile__lens").first()).toHaveText("Unchanged");
  // The line says when the targets were set. What moving would trade is the
  // views table's "Would trade" footer, said once (8 Dec); these views carry
  // no weights, so the table has no footer and the line keeps the figure.
  await expect(outcome(page).locator(".rr-prose").first()).toHaveText("Targets set Jun 2, 2026. Moving to the swarm recommendation would trade 2.0% of the portfolio.");
  await expect(viewsTable(page).locator("tfoot")).toHaveCount(0);

  // Each sleeve under the site's own name (RM-224), never the slug humanised.
  const risk = cmpRow(page, "Risk-off assets");
  await expect(risk.locator("td")).toHaveText(["95.0%", "97.0%", "+2.0%"]);
  await expect(risk.locator(".alp__mv")).toHaveClass(/\bup\b/);
  await expect(cmpRow(page, "Directional Crypto").locator("td")).toHaveText(["5.0%", "3.0%", "−2.0%"]);
  await expect(outcome(page)).not.toContainText("Conservative Defi Yield");

  // The ring is the recommendation, its centre naming it; a sleeve at 0% draws
  // no arc. Each arc wears its row's hue. The stacked bars are retired, and
  // nothing says "Not applied": the outcome line says whether it was.
  const mix = outcome(page).locator(".sn__mix");
  await expect(mix.locator(".rr-ring figcaption")).toHaveText(/^100%\s*Recommendation$/);
  await expect(mix.locator(".rr-ring circle[data-sleeve]")).toHaveCount(2);
  const hue = await risk.locator("th i").evaluate((e) => (e as HTMLElement).style.background);
  const arc = await mix.locator('.rr-ring circle[data-sleeve="conservative_defi_yield"]').evaluate((e) => getComputedStyle(e).stroke);
  expect(arc).toBe(hue);
  // The Difference is drawn: green up, --color-warn down, on one scale.
  await expect(risk.locator(".rm-dbar")).toHaveClass(/\bup\b/);
  await expect(cmpRow(page, "Directional Crypto").locator(".rm-dbar")).toHaveClass(/\bdown\b/);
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
  await expect(outcome(page).locator(".rr-prose").first()).toHaveText("Targets set Jun 2, 2026.");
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

  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["95.0%", "97.0%", "+2.0%"]);
  await expect(cmpRow(page, "Directional Crypto").locator("td")).toHaveText(["5.0%", "3.0%", "−2.0%"]);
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
  await expect(only.locator(".rr-ring figcaption")).toHaveText(/^100%\s*Recommendation$/);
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
  await expect(only.locator(".rr-note")).toHaveText("The targets published on Jun 2, 2026 came after this session, so it is not measured against them.");
});

test("a session dated after the published targets names the day they were set", async ({ page }) => {
  await mockSessionApi(page, {
    session: bucketSession("2026-06-26", { conservative_defi_yield: 0.97, directional_crypto: 0.03, opportunistic: 0, cash: 0 }),
    allocation: ALLOCATION,
  });
  await page.goto("/swarm/2026-06-26/robotmoney-allocation");

  // Targets against the swarm recommendation read Current, Swarm recommendation,
  // Difference, as /model-portfolio's do (David, 4 Dec).
  await expect(outcome(page).locator(".sn__cmp thead th")).toHaveText([/^Sleeve$/, /^Current/, /^Swarm recommendation/, /^Difference/]);
  await expect(outcome(page).locator(".sn__cmp thead .rm-tip__bub").first()).toHaveText("The target weights in force, set Jun 2, 2026.");
  await expect(page.locator("#brief .rr-note").last()).toContainText("Set Jun 2, 2026.");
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

  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["90.0%", "95.0%", "+5.0%"]);
  await expect(cmpRow(page, "Small Cap Tokens").locator("td")).toHaveText(["10.0%", "5.0%", "−5.0%"]);
  // An undated brief is not dated by the framework's day.
  await expect(outcome(page).locator(".sn__cmp thead .rm-tip__bub").first()).toHaveText("The target weights in force.");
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
  await expect(small.locator("td")).toHaveText(["5.0%", "–", "–"]);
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
  await expect(page.locator("[data-verified-badge][data-take-id='take-athena']")).toHaveAttribute("href", "/swarm/takes/take-athena");
});

// DEFECT 3. An archived view was never member-signed: it is labelled archived,
// never described as a failed signature check.
test("an archival view is labelled archived and never described as a failed signature check", async ({ page }) => {
  await mockSessionApi(page, { session: positionSession("2026-06-26", "robotmoney-vault", "Robot Money Vault"), allocation: ALLOCATION });
  await page.goto("/swarm/2026-06-26/robotmoney-vault");

  const badge = page.locator("[data-verified-badge][data-take-id='take-athena']");
  await expect(badge).toHaveAttribute("data-verified-state", "archived");
  const label = await badge.getAttribute("aria-label");
  expect(label).toContain("filed before members signed");
  expect(label).not.toContain("did not check out");
  await expect(badge).toHaveClass(/sv__vfy--arch/);
  await expect(badge).not.toHaveClass(/sv__vfy--bad/);
  // The views together: archived, in the facts row.
  const seal = page.locator(".rr-meta .sn__seal");
  await expect(seal).toHaveClass(/sv__vfy--arch/);
  await expect(seal.locator(".sv__vfy-label")).toHaveText("archived");
});

test("a live submission whose signature failed gets the failed-check wording", async ({ page }) => {
  await mockSessionApi(page, { session: positionSession("2026-06-26", "robotmoney-vault", "Robot Money Vault"), takes: FAILED_TAKES, allocation: ALLOCATION });
  await page.goto("/swarm/2026-06-26/robotmoney-vault");

  const badge = page.locator("[data-verified-badge][data-take-id='take-athena']");
  await expect(badge).toHaveAttribute("data-verified-state", "unverified");
  expect(await badge.getAttribute("aria-label")).toContain("did not check out");
  await expect(badge).toHaveClass(/sv__vfy--bad/);
  await expect(page.locator(".rr-meta .sn__seal .sv__vfy-label")).toHaveText("0 of 1 verified");
  await expect(page.locator(".rr-meta .sn__seal")).toHaveClass(/sv__vfy--bad/);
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

  await expect(page.locator(".rr-meta > .rm-sphase")).toHaveText("collecting");
  // The fixture's views are archived ones, never signed: the strip counts
  // them as views (L6).
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Views/ }).locator("b")).toHaveText("3/3");
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: "Window closes in" }).locator("b")).toHaveText(/^\d+h \d+m$/);
  // Each view is public as soon as it is filed; the swarm's answer is not out
  // yet, and views with no weights draw no mean so far.
  await expect(outcome(page)).toContainText("Not published yet");
  await expect(outcome(page).locator(".rm-mix, .sn__mix")).toHaveCount(0);
  await expect(page.locator("#views")).toHaveCount(0);
  await expect(page.locator("#takes .rr-note")).toContainText("Each view is public as soon as it is filed.");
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

  await expect(outcome(page)).toContainText("Not published yet");
  // The session's own outcome waits on it: Pending, beside when it lands.
  await expect(outcome(page).locator(".rr-profile__lens").first()).toHaveText("Pending");
  await expect(outcome(page).locator(".rr-prose").first()).toHaveText("Targets set Jun 2, 2026.");
  const mix = outcome(page).locator(".sn__mix");
  await expect(mix.locator(".rr-ring figcaption")).toHaveText(/^100%\s*So far$/);
  await expect(mix.locator(".rr-ring .sv__wdonut-host")).toHaveAttribute("aria-label", "Swarm recommendation so far: Risk-off assets 93.0%, Directional Crypto 7.0%");
  await expect(outcome(page).locator(".sn__cmp thead th")).toHaveText([/^Sleeve$/, /^Current/, /^So far/, /^Difference/]);
  await expect(outcome(page).locator(".sn__cmp thead .rm-tip__bub").nth(1)).toHaveText("So far, the mean of the two signed views' weights, sleeve by sleeve. Each view counts the same.");
  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["95.0%", "93.0%", "−2.0%"]);
  await expect(cmpRow(page, "Directional Crypto").locator("td")).toHaveText(["5.0%", "7.0%", "+2.0%"]);
  await expect(outcome(page).locator(".rm-mix")).toHaveCount(0);
  // The running mean is "So far" in the risk figure too, drawn as its line (8 Dec).
  const risk = page.locator(".sn__risk");
  await expect(risk.locator(":scope > .rr-k")).toHaveText("Risk against the recommendation so far");
  await expect(risk.locator(".sn__risk-key")).toContainText("So far");
  await expect(risk.locator(".sn__risk-key")).not.toContainText("Swarm recommendation");
  await expect(risk.locator(".sn__risk-read")).toHaveText(/^So far · 7\.0% risk-on/);
  await expect(risk.locator(".sn__risk-avg")).not.toHaveCount(0);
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
  const position = page.locator("#views .rr-views-t tbody tr").filter({ hasText: "Athena" });
  await expect(position.locator("a.rr-lnk")).toHaveAttribute("href", "/swarm/takes/take-athena");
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
  const composite = page.locator(".rr-meta > .rr-meta__i").filter({ hasText: /^\s*Composite/ });
  await expect(composite.locator("b")).toHaveText("0.604");
  await expect(composite).not.toContainText("percentile");
  // A plain definition, no provenance clause: a ranked reading averages all three panels.
  await expect(composite.locator(".rm-tip__bub")).toHaveText("The mean of the macro, on-chain and equity factor indices, 0 to 1.");
  await expect(page.locator(".rr-meta > .rr-meta__i").filter({ hasText: /^\s*Rank since 2018/ }).locator("b")).toHaveText("0.771");
  const regimeFact = page.locator(".rr-meta > .rr-meta__i").filter({ hasText: /^\s*Regime/ });
  await expect(regimeFact.locator("b")).toHaveText("Risk-on");
  // Which reading it is, as the Composite says what it averages.
  await expect(regimeFact.locator(".rm-tip__bub")).toHaveText("The regime in the session's brief.");
  const regime = page.locator("#brief .rr-dl").first();
  // A served rank (v5 on, #1799) joins after the composite, and the note
  // says the rank sets the regime; a brief without one keeps the cuts' note.
  await expect(regime.locator("dt")).toHaveText(["Regime", "Composite", "Rank since 2018", "Macro", "On-chain"]);
  await expect(regime.locator("dd")).toHaveText(["Risk-on", "0.604", "0.771", "Risk-on", "Neutral"]);
  // The note states the rule that sets the regime; the composite is defined
  // once, in its tooltip, with no provenance clause (8 Dec).
  await expect(page.locator("#brief .rr-note").first()).toHaveText("The composite's rank among every day since 2018 sets the regime: risk-off below 0.33, risk-on above 0.67.");
  await expect(page.locator("#brief")).not.toContainText(/\b\d{1,3}(st|nd|rd|th)\b/);
  // What each view was asked to return, every pill in lowercase (RM-225).
  await expect(page.locator('.hand__row[data-part="returns"] .hand__pill')).toHaveText(["stance", "confidence", "written view", "cites (optional)"]);

  // Turnout in the facts row, and who could have filed and did not, by name.
  await expect(page.locator(".rr-meta .rr-meta__i").filter({ hasText: /^\s*Signed views/ }).locator("b")).toHaveText("5/7");
  const absent = page.locator("#takes .rr-note a.rr-lnk");
  await expect(absent).toHaveText(["Maximus", "DualMint"]);
  await expect(absent.first()).toHaveAttribute("href", "/swarm/members/maximus");
  await expect(viewsTable(page).locator("tbody tr")).toHaveCount(5);

  // No outcome: a live aggregate that recommended no weights recommended
  // nothing, and the hardcoded USDC/rmUSDC pair is not the swarm's. The
  // empty state keeps the frame; no ring is drawn.
  await expect(outcome(page).locator(".rm-mix, .sn__mix, .rr-ring")).toHaveCount(0);
  await expect(outcome(page).locator(".sr__act, .rr-act")).toHaveCount(0);
  await expect(outcome(page).locator(".rm-nodata .rr-empty__t")).toHaveText("This session published no swarm recommendation.");
  await expect(page.locator("body")).not.toContainText("hardcoded");
  // No discussion: every line of it restates a figure the record draws.
  await expect(page.locator(".rr-sec__h")).toHaveText(["Outcome", "The analysts' views", "The briefing"]);
  await expect(page.locator("body")).not.toContainText("Stance split");
  await expect(page.locator(".rr-meta")).not.toContainText("Disagreements");
  // A framework holds no book.
  await expect(page.locator("#brief .rr-positions")).toHaveCount(0);

  // What else it was handed, with the recent session named and linked.
  await page.locator("#brief").getByRole("button", { name: /What else the analysts were handed/ }).click();
  const hand = page.locator("#session-handover");
  await expect(hand.locator('[data-part="regime"]')).toHaveCount(0);
  const recent = hand.locator('[data-part="recent"] a.rr-lnk');
  await expect(recent).toHaveText(["Sep 9 · Robot Money Vault"]);
  await expect(recent).toHaveAttribute("href", "/swarm/2026-09-09/robotmoney-vault");
});

// The day's regime as /regime serves it wins over the brief and the record
// (David, 8 Dec 2026): Dec 2's brief read Neutral on the old method, while
// its record and /regime read Risk-off on v5.
test("the briefing reads the session's day as the regime page serves it, over the brief", async ({ page }) => {
  await page.route("**/api/**", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === `/api/swarm/sessions/${LIVE_ID}`) return route.fulfill(json({ session: LIVE_SESSION, takes: LIVE_TAKES }));
    if (u.pathname === "/api/swarm/members") return route.fulfill(json(LIVE_ROSTER));
    if (u.pathname === "/api/swarm/brief") {
      return route.fulfill(json({ id: "b1", sessionId: LIVE_ID, body: { regime: { regime: "neutral", composite: "0.4249", macro_regime: "neutral", onchain_regime: "neutral" } } }));
    }
    if (u.pathname === "/api/dashboards/regime-snapshots") {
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

  const regimeFact = page.locator(".rr-meta > .rr-meta__i").filter({ hasText: /^\s*Regime/ });
  await expect(regimeFact.locator("b")).toHaveText("Risk-off");
  await expect(regimeFact.locator(".rm-tip__bub")).toHaveText("The regime for this day, as the regime page reads it.");
  const regime = page.locator("#brief .rr-dl").first();
  await expect(regime.locator("dt")).toHaveText(["Regime", "Composite", "Rank since 2018", "Macro", "On-chain", "Equity factor"]);
  await expect(regime.locator("dd")).toHaveText(["Risk-off", "0.389", "0.151", "Neutral", "Neutral", "Risk-off"]);
  await expect(page.locator("#brief .rr-note").first()).toHaveText("The composite's rank among every day since 2018 sets the regime: risk-off below 0.33, risk-on above 0.67.");
});

test("an archived allocation session measures its outcome against the targets it was handed", async ({ page }) => {
  // Every API read fails, so the page reads the checked-in v0 archive: the
  // 2026-06-24 session and the brief it opened with.
  await page.route("**/api/**", (route) => route.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
  await page.goto("/swarm/2026-06-24/robotmoney-allocation");

  await expect(page.locator(".sv__error")).toBeHidden();
  // The targets in the session's own brief, so they cannot postdate it.
  await expect(cmpRow(page, "Small Cap Tokens").locator("td")).toHaveText(["5.0%", "3.0%", "−2.0%"]);
  await expect(cmpRow(page, "US equities").locator("td")).toHaveText(["0.0%", "2.0%", "+2.0%"]);
  // With no targets in force to read (every API read fails), they are the
  // targets this session was handed, never claimed as today's.
  await expect(outcome(page).locator(".sn__cmp thead .rm-tip__bub").first()).toHaveText("The target weights this session was handed, set Jun 2, 2026.");

  // The tally and mean confidence, where the views are counted.
  const tally = page.locator("#views .sn__tally");
  await expect(tally).toContainText("cautious");
  await expect(tally.locator("em")).toHaveText("70% mean confidence");

  // Inside a sleeve: the swarm's own split in POLICY order (Aave, Morpho,
  // Compound, Sky), each in the colour its place gives it.
  const key = outcome(page).locator('.sn__cmp .rr-x__pick[data-sleeve-btn="conservative_defi_yield"]');
  await key.click();
  await expect(key).toHaveAttribute("aria-expanded", "true");
  const panel = outcome(page).locator(".rr-x__panel");
  await expect(panel).toHaveAttribute("id", "sleeve-conservative_defi_yield");
  await expect(panel.locator(".rr-x__head b").first()).toHaveText("Risk-off assets");
  const assets = panel.locator(".rr-x__assets tbody tr");
  await expect(assets.locator("th span")).toHaveText(["Aave", "Morpho", "Compound", "Sky"]);
  await expect(assets.filter({ hasText: "Morpho" }).locator("td").first()).toHaveText("35.0%");
  await expect(assets.first().locator("i")).toHaveAttribute("style", /background:\s*#10b981/i);

  // The discussion v0 wrote, each position a way to its view.
  await expect(page.locator("#views .sn__q li")).toHaveCount(4);
  await expect(page.locator("#views .rr-views-t")).toHaveCount(3);
  const cut = page.locator("#views .rr-views-t tbody tr").filter({ hasText: "Cut to 2%" });
  await expect(cut.locator(".sv__stance-badge")).toHaveCount(1);
  await expect(cut.locator("td.q").first()).toHaveText(/^\d+%$/);
  // An archived view has no signed-view page, so its row names it and links nowhere.
  await expect(cut.locator("a.rr-lnk")).toHaveCount(0);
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
  await expect(page.locator(".rr-meta > .rm-sphase:first-child")).toHaveText("published");
  const order = await page.locator(".rr-sec").evaluateAll((secs) => secs.map((s) => s.id));
  expect(order[0]).toBe("outcome");
  // The book is its own section: the brief carried no holdings.
  expect(order.slice(-3)).toEqual(["takes", "holdings", "brief"]);

  // The actions Woon's members wrote, each with its own call.
  await expect(outcome(page).locator(".sr__act")).not.toHaveCount(0);
  // The book, and its notable lines without the ones the brief prints as operator notes.
  await expect(page.locator("#holdings .rr-positions tbody tr")).not.toHaveCount(0);
  await page.locator("#brief").getByRole("button", { name: /What else the analysts were handed/ }).click();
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

  const regime = page.locator("#brief .rr-dl").first();
  await expect(regime.locator("dt")).toHaveText(["Regime", "Composite", "Macro", "On-chain", "Equity factor"]);
  await expect(regime.locator("dd")).toHaveText(["Risk-on", "0.568", "Risk-on", "Risk-off", "Risk-on"]);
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

  const composite = page.locator(".rr-meta > .rr-meta__i").filter({ hasText: /^\s*Composite/ });
  await expect(composite.locator("b")).toHaveText("0.325");
  await expect(page.locator("#brief")).not.toContainText(/\b\d{1,3}(st|nd|rd|th)\b/);
});

// #1823's two composite-dot tests read the old session page's Market context
// (#reasoning .rr-context), which the RM-225 rebuild replaced with the briefing.
// Held as fixme until David decides whether the briefing shows each panel's
// level again; then they move to the briefing or go.
// Issue 1785 (owner, 2026-12-01): a v5 reading cuts its label on composite_rank, so the composite's dot takes
// the band its own level sits in: 0.52 is neutral grey, though the rank labels it risk-on. The tip keeps the
// label. A panel's dot keeps its own label's colour.
test.fixme("a v5 reading colours the composite dot by the band the composite sits in", async ({ page }) => {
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

  const signal = page.locator("#reasoning .rr-context");
  const dots = signal.locator(".sig__row .sig__dot");
  await expect(dots).toHaveCount(4);
  await expect(dots.nth(0)).toHaveCSS("background-color", "rgb(126, 136, 158)");
  await expect(dots.nth(1)).toHaveCSS("background-color", "rgb(255, 122, 41)");
  await expect(dots.nth(3)).toHaveCSS("background-color", "rgb(16, 185, 129)");
  await expect(signal.locator(".sig__row.is-lead .sig__tip b")).toHaveText("Composite 0.520 · risk-on");
});

// An older reading, with no composite_rank, keeps the label's colour on the composite dot.
test.fixme("a reading with no composite_rank colours the composite dot by its label", async ({ page }) => {
  const base = positionSession("2026-11-21", "robotmoney-vault", "Robot Money Vault");
  await mockSessionApi(page, {
    session: { ...base, regime_summary: { regime: "risk_off", composite: 0.52, macro_regime: "risk_off" } },
    allocation: ALLOCATION,
  });

  await page.goto("/swarm/2026-11-21/robotmoney-vault");

  await expect(page.locator("#reasoning .rr-context .sig__row.is-lead .sig__dot")).toHaveCSS("background-color", "rgb(255, 122, 41)");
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
  // The day is the title, the time it opened the line under it; when the
  // window closed is the facts row's, said once.
  await expect(page.locator(".sv__detail-title")).toHaveText("Oct 1, 2026");
  await expect(when).toHaveText("Opened 02:11 UTC");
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
const served = (asOf: string, cdy: number, crypto: number, rwa: number) => ({ asOf, strategy: [
  { label: "Conservative DeFi Yield", targetPct: cdy }, { label: "Protocol Tokens", targetPct: crypto }, { label: "Real World Assets", targetPct: rwa },
] });
async function mockPair(page: Page, opts: { cur?: unknown; prev?: unknown; gate?: Promise<void>; alone?: boolean; listWeights?: boolean; wide?: boolean;
  gap?: "null" | "unknown"; next?: boolean; allocation?: unknown; v0?: boolean; date?: string; seen?: string[]; regime?: string; names?: Record<string, string>;
  listGate?: Promise<void>; prevArchived?: boolean } = {}) {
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
      const session = weightSession(CUR, curDate, opts.cur ?? w3(0.6, 0.1, 0.3));
      if (opts.v0) {
        const { quorum: _q, stances: _s, release_safety: _r, judge: _j, ...rest } = session.swarmRecommendation as Record<string, unknown>;
        session.swarmRecommendation = { ...rest, disagreements: [], within_bucket_weights: { conservative_defi_yield: { aave: 0.4, morpho: 0.6 } } } as typeof session.swarmRecommendation;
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

test("the outcome against the targets handed, what moved since the previous session, and the judge's reasons once each", async ({ page }) => {
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);

  await expect(outcome(page).locator(".rr-prose").first()).toHaveText("Targets set Nov 4, 2026.");
  await expect(viewsTable(page).locator("tfoot td.q.sn__wide")).toHaveText("10.0%");
  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["50.0%", "60.0%", "+10.0%", "+10.0%"]);
  await expect(outcome(page).locator(".sn__cmp thead th").last()).toContainText("Since Nov 29");

  // Why it moved: through the analysts who filed both times.
  const moves = outcome(page).locator(".sn__moves li");
  await expect(moves.first()).toHaveText("Risk-off assets +10.0%: Cy lifts it from 40.0% to 60.0% and Ana from 50.0% to 60.0%.");
  await expect(outcome(page).locator(".sn__moves ~ .rr-note")).toHaveText("Bo filed the same weights as on Nov 29. The same three analysts filed both times.");

  // The judge's call and its concerns, each once, as recorded.
  await expect(outcome(page).locator(".rr-advice-badge")).toHaveText("Hold");
  await expect(outcome(page).locator(".sn__lead")).toHaveText("Set by two concerns:");
  // Quoted, as the judgement page quotes them: the judge's words, not the site's.
  await expect(outcome(page).locator(".sn__concerns li")).toHaveText(["Thin on equity reasoning.", "One view cites figures not in the brief."]);
  await expect(outcome(page).locator(".rm-tip__bub").filter({ hasText: "Hold: keep the targets in force" })).toHaveCount(1);
});

// One rounding for a published swarm recommendation on every page (David,
// 8 Dec 2026): each sleeve to a tenth, the tenths keeping the total, as /swarm
// and /model-portfolio print it. 52.571 / 4.857 / 42.571 rounded alone read
// 52.6 / 4.9 / 42.6, a total of 100.1%; kept to the total, Crypto is 4.8%.
// The Difference and the Since column are of the printed tenths.
test("the swarm recommendation prints in tenths keeping its total, and its differences are of those tenths", async ({ page }) => {
  await mockPair(page, { cur: w3(0.52571429, 0.04857143, 0.42571428), prev: w3(0.50833333, 0.05166667, 0.44) });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(outcome(page).locator(".sn__cmp thead th").last()).toContainText("Since Nov 29");
  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["50.0%", "52.6%", "+2.6%", "+1.8%"]);
  await expect(cmpRow(page, "Crypto").locator("td")).toHaveText(["10.0%", "4.8%", "−5.2%", "−0.4%"]);
  await expect(cmpRow(page, "US equities").locator("td")).toHaveText(["40.0%", "42.6%", "+2.6%", "−1.4%"]);
  await expect(outcome(page).locator(".sn__mix figcaption b")).toHaveText("100%");
  // The views table's footer is the same recommendation, the same tenths.
  await expect(viewsTable(page).locator("tfoot tr td.sn__w")).toHaveText(["52.6%", "4.8%", "42.6%"]);
});

// The "Since" column is held open while the session before loads, its cells
// blank (never "–", which reads as no change), so the table never reflows
// when it lands (the CLS reservation pattern); it goes only once there is
// known to be no session before.
test("the Since column is reserved while the session before loads, and every column keeps its place when it lands", async ({ page }) => {
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  await mockPair(page, { gate });
  await page.goto(`/swarm/sessions/${CUR}`);
  const heads = outcome(page).locator(".sn__cmp thead th");
  await expect(heads).toHaveCount(5);
  await expect(heads.last().locator(".rm-tip__btn")).toHaveText(/^Since( Nov 29)?$/);
  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["50.0%", "60.0%", "+10.0%", /^(|\+10\.0%)$/]);
  expect(await outcome(page).locator(".sn__cmp tbody td.sn__since").allInnerTexts()).not.toContain("–");
  const lefts = () => heads.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().left));
  const before = await lefts();
  release();
  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["50.0%", "60.0%", "+10.0%", "+10.0%"]);
  await expect(heads.last()).toContainText("Since Nov 29");
  const after = await lefts();
  after.forEach((x, i) => expect(Math.abs(x - before[i])).toBeLessThanOrEqual(0.5));
});

// No column drops on a phone (David, 8 Dec): "Since" stays, the headings
// wrap, and a table that still does not fit scrolls inside its own box, never
// the page. The reserved column still holds every column in place.
for (const width of [390, 360]) {
  test(`the outcome keeps its Since column at ${width}px and scrolls in its own box`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    let release = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    await mockPair(page, { gate });
    await page.goto(`/swarm/sessions/${CUR}`);
    const heads = outcome(page).locator(".sn__cmp thead th");
    await expect(heads).toHaveCount(5);
    await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["50.0%", "60.0%", "+10.0%", ""]);
    await expectReachable(outcome(page).locator(".sn__cmp"));
    const lefts = () => heads.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().left));
    const before = await lefts();
    release();
    await expect(heads.last()).toContainText("Since Nov 29");
    await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["50.0%", "60.0%", "+10.0%", "+10.0%"]);
    const after = await lefts();
    after.forEach((x, i) => expect(Math.abs(x - before[i])).toBeLessThanOrEqual(0.5));
    await expectReachable(outcome(page).locator(".sn__cmp"));
    const doc = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    expect(doc.sw, "the page never scrolls sideways").toBeLessThanOrEqual(doc.cw);
  });
}

// At a tablet's widths a wide table scrolls in its own box, which the page
// clipped before (David, 8 Dec: Would trade and View past the edge at 768),
// and a tip in its head opens whole, fixed to the window, by hover and by
// the keyboard.
for (const width of [768, 1024, 1180]) {
  test(`at ${width}px every table's columns are reachable and the views' tips open whole`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockPair(page, { wide: true });
    await page.goto(`/swarm/sessions/${CUR}`);
    await expect(viewsTable(page).locator("tbody tr")).toHaveCount(3);
    await expect(viewsTable(page).locator("thead th")).toHaveCount(11);
    await expect(outcome(page).locator(".sn__cmp thead th").last()).toContainText("Since Nov 29");
    const wide = await viewsTable(page).evaluate((t) => t.getBoundingClientRect().width - t.parentElement!.clientWidth);
    expect(wide, "the views table is wider than its box").toBeGreaterThan(0);
    for (const wrap of await page.locator(".sn .rr-tablewrap:visible").all()) await expectReachable(wrap);
    const doc = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    expect(doc.sw, "the page never scrolls sideways").toBeLessThanOrEqual(doc.cw);
    // The right-most tip, the one a scrolling box would slice first.
    const trade = viewsTable(page).locator("thead .rm-tip").filter({ hasText: "Would trade" });
    await trade.locator("button").hover();
    await expectWholeBubble(trade.locator(".rm-tip__bub"));
    await page.mouse.move(0, 0);
    await expect(trade.locator(".rm-tip__bub")).toBeHidden();
    await page.keyboard.press("Shift");
    await trade.locator("button").focus();
    await expectWholeBubble(trade.locator(".rm-tip__bub"));
  });
}

// While the session before's record loads, the outcome table already has
// every row (a sleeve the previous recommendation held and this one closed
// is built from the list, which carries that recommendation), and "Why it
// moved" holds no frame: it mounts once, with its lines, when the record
// lands, and nothing above it moves (RM-225 round 4: the skeleton dropped
// 220px on Aug 3 and a late row pushed Nov 4's table down 51px).
const AGENT_PREV = [{ bucket: "conservative_defi_yield", weight: 0.45 }, { bucket: "agent_tokens", weight: 0.05 }, { bucket: "protocol_tokens", weight: 0.1 }, { bucket: "real_world_assets", weight: 0.4 }];
for (const [label, prev, rows, lines] of [["", undefined, 3, 2], [", with a sleeve it closed", AGENT_PREV, 4, 3]] as const) {
  test(`the outcome holds its frame while the session before loads${label}, and why it moved mounts once with its lines`, async ({ page }) => {
    let release = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    await page.addInitScript(() => {
      const w = window as unknown as { __moves: string[] };
      w.__moves = [];
      new MutationObserver(() => {
        const on = document.querySelector("#outcome .sn__gap") ? "on" : "off";
        if (w.__moves[w.__moves.length - 1] !== on) w.__moves.push(on);
      }).observe(document, { subtree: true, childList: true });
    });
    await mockPair(page, { gate, listWeights: true, prev });
    await page.goto(`/swarm/sessions/${CUR}`);
    const body = outcome(page).locator(".sn__cmp tbody tr");
    await expect(body).toHaveCount(rows);
    await expect(outcome(page).locator(".sn__cmp thead th").last()).toContainText("Since Nov 29");
    if (prev) await expect(cmpRow(page, "Small Cap Tokens").locator("td")).toHaveText(["–", "–", "–", "−5.0%"]);
    // Nothing stands in for the lines: no skeleton, no head.
    await expect(outcome(page).locator(".sn__gap")).toHaveCount(0);
    await expect(outcome(page).locator(".sn__moves-wait")).toHaveCount(0);
    const tops = () => body.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
    const before = await tops();
    release();
    await expect(outcome(page).locator(".sn__moves li")).toHaveCount(lines);
    await expect(outcome(page).locator(".sn__gap")).toHaveText("Why it moved since Nov 29");
    await expect(body).toHaveCount(rows);
    const after = await tops();
    after.forEach((y, i) => expect(Math.abs(y - before[i]), "no row moved").toBeLessThanOrEqual(0.5));
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => (window as unknown as { __moves: string[] }).__moves), "mounted once, never dropped").toEqual(["off", "on"]);
  });
}

test("a session with no session before drops the reserved Since column once that is known", async ({ page }) => {
  await mockPair(page, { alone: true });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["50.0%", "60.0%", "+10.0%"]);
  await expect(outcome(page).locator(".sn__cmp thead th")).toHaveCount(4);
  await expect(outcome(page).locator(".sn__cmp thead")).not.toContainText("Since");
});

// ── RM-225, 8 Dec: the outcome is the session's own ────────────────────────
// No served record names the session a target change came from (#1786), so
// the outcome reads Updated only when a change on the session's day or after,
// and no later than the next published session's, set this session's printed
// recommendation to the tenth. A later change it did not make is the line
// under the word, never the word.
test("the outcome reads Updated only when this session's swarm recommendation became the targets in force", async ({ page }) => {
  await mockPair(page, { allocation: served("2026-11-30", 60, 10, 30) });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(outcome(page).locator(".rr-profile__lens").first()).toHaveText("Updated");
  await expect(outcome(page).locator(".rr-prose").first()).toHaveText("This session was handed 50 / 10 / 40, set Nov 4, 2026. The targets in force changed on Nov 30, 2026.");
  await expect(outcome(page)).not.toContainText("Changed on");
});

test("a later change in the targets this session did not make leaves it Unchanged, said in the line under it", async ({ page }) => {
  await mockPair(page, { allocation: served("2026-12-02", 55, 10, 35) });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(outcome(page).locator(".rr-prose").first()).toHaveText("This session was handed 50 / 10 / 40, set Nov 4, 2026. The targets in force changed on Dec 2, 2026.");
  await expect(outcome(page).locator(".rr-profile__lens").first()).toHaveText("Unchanged");
  await expect(outcome(page)).not.toContainText("Changed on");

  // Targets equal to its recommendation, set after the next session was
  // published, are not this session's doing.
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await mockPair(page, { allocation: served("2026-12-03", 60, 10, 30), next: true });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(outcome(page).locator(".rr-prose").first()).toHaveText("This session was handed 50 / 10 / 40, set Nov 4, 2026. The targets in force changed on Dec 3, 2026.");
  await expect(page.locator(".rr-recnav")).toContainText("Dec 1, 2026");
  await expect(outcome(page).locator(".rr-profile__lens").first()).toHaveText("Unchanged");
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
      const t = document.querySelector("#outcome .rr-profile__lens")?.textContent?.trim();
      if (t !== undefined && w.__lens[w.__lens.length - 1] !== t) w.__lens.push(t);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  await mockPair(page, { allocation: served("2026-11-30", 60, 10, 30), listGate });
  await page.goto(`/swarm/sessions/${CUR}`);
  const lens = outcome(page).locator(".rr-profile__lens").first();
  await expect(cmpRow(page, "Risk-off assets")).toBeVisible();
  await page.waitForTimeout(400);
  await expect(lens).toHaveText("");
  await expect(lens.locator(".sn__lens")).toHaveAttribute("aria-hidden", "true");
  const held = (await lens.boundingBox())!;
  expect(held.height, "the blank holds the word's line").toBeGreaterThan(20);
  expect(await page.evaluate(() => (window as unknown as { __lens: string[] }).__lens)).not.toContain("Unchanged");
  release();
  await expect(lens).toHaveText("Updated");
  await expect(lens.locator(".sn__lens")).not.toHaveAttribute("aria-hidden", "true");
  expect((await lens.boundingBox())!.height).toBe(held.height);
  expect(await page.evaluate(() => (window as unknown as { __lens: string[] }).__lens)).not.toContain("Unchanged");
});

// A change that sets the targets this session was handed is what it was
// briefed with, never its doing (L14): a recommendation equal to its own
// targets reads Unchanged however the change is dated.
test("a recommendation equal to the targets it was handed reads Unchanged, not Updated", async ({ page }) => {
  await mockPair(page, { cur: w3(0.5, 0.1, 0.4), allocation: served("2026-11-30", 50, 10, 40) });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(outcome(page).locator(".rr-profile__lens").first()).toHaveText("Unchanged");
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
  await expect(outcome(page).locator(".rr-profile__lens").first()).toHaveText("Unchanged");
  await expect(outcome(page).locator(".rr-profile__lens.sn__muted")).toHaveText("Not published");
  await expect(outcome(page)).not.toContainText("Pending");
  await expect(outcome(page)).not.toContainText("Published with the judge's advice");
});

// When the session before published no view with weights (Aug 3, a v0
// archived record), nobody filed both times to say why a sleeve moved: each
// line is the sleeve and its move, and the note says why in one sentence.
test("a session before with no view with weights: each line is the move alone, and the note says why", async ({ page }) => {
  await mockPair(page, { prevArchived: true, listWeights: true });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(outcome(page).locator(".sn__moves li")).toHaveText(["Risk-off assets +10.0%", "US equities −10.0%"]);
  await expect(outcome(page).locator(".sn__moves ~ .rr-note")).toHaveText("No view on Nov 29 carries weights: its recommendation comes from the archived record. This one is the mean of three views' weights.");
  await expect(outcome(page)).not.toContainText("who filed did");
});

// A sleeve's note in its drawer describes today's sleeves: over targets no
// longer in force it would contradict the rows under it (C18), and the
// targets are the ones the session was handed (C9).
test("a session handed targets no longer in force names them so, and its drawer drops today's sleeve notes", async ({ page }) => {
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);
  const mix = outcome(page).locator(".sn__mix");
  await expect(mix.locator(".sn__cmp thead .rm-tip__bub").first()).toHaveText("The target weights in force, set Nov 4, 2026.");
  await cmpRow(page, "Crypto").locator(".rr-x__pick").click();
  await expect(mix.locator(".rr-x__head .rm-tip")).toHaveCount(1);
  await expect(mix.locator(".rr-x__assets thead th").last().locator(".rm-tip__bub")).toHaveText("Share of the targets in force.");

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await mockPair(page, { allocation: served("2026-12-02", 55, 10, 35) });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(mix.locator(".sn__cmp thead .rm-tip__bub").first()).toHaveText("The target weights this session was handed, set Nov 4, 2026.");
  await cmpRow(page, "Crypto").locator(".rr-x__pick").click();
  await expect(mix.locator(".rr-x__panel .rr-x__head b")).toHaveText("Crypto");
  await expect(mix.locator(".rr-x__head .rm-tip")).toHaveCount(0);
  await expect(mix.locator(".rr-x__assets thead th").last().locator(".rm-tip__bub")).toHaveText("Share of the targets this session was handed.");
});

// The line under the targets handed names the sleeves the brief handed, in
// their order, as the brief and the analysts call them (C14): never today's
// four on a brief that held others.
test("the briefing names the sleeves the brief handed, by the brief's own names", async ({ page }) => {
  await mockPair(page, { wide: true });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(page.locator("#brief .rr-note").filter({ hasText: "In the brief" })).toContainText(
    "In the brief and in the analysts' own words these sleeves are Conservative DeFi Yield, Agent Tokens, Protocol Tokens, Real World Assets and Hard Assets.");
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(page.locator("#brief .rr-note").filter({ hasText: "In the brief" })).toContainText(
    "these sleeves are Conservative DeFi Yield, Protocol Tokens and Real World Assets.");
});

// Who stood apart, farthest from the target first, those at one weight as
// one group, so the largest dissent is never "one more" (L11).
test("Apart names the farthest dissent first and groups the analysts who hold the target", async ({ page }) => {
  await mockPair(page, { alone: true });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(cmpRow(page, "Risk-off assets")).toBeVisible();
  const rows = await page.evaluate(async () => {
    const m = await import("/assets/js/app/lib/session-record.js");
    const handed = [{ bucket: "real_world_assets", name: "US equities", hue: "", target: 29, items: [], holds: "" }];
    const v = (name: string, w: number) => ({ name, w: { real_world_assets: w } });
    return m.agreementRows(handed, [v("Ana", 23), v("Bo", 24), v("Cy", 23.5), v("Athena", 29), v("Woon", 29), v("DualMint", 35)]);
  });
  expect(rows[0].most).toBe("Three of six cut it below 29.0%");
  expect(rows[0].apart).toBe("DualMint lifts it to 35.0%; Athena and Woon hold it at 29.0%");
});

// Would trade is the views table's: on a phone its cell is hidden, so the
// stacked line under each row says it, the swarm recommendation's included.
test("on a phone the swarm recommendation keeps what it would trade, in its stacked line", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);
  const foot = viewsTable(page).locator("tfoot tr");
  await expect(foot.locator("td.q.sn__wide")).toBeHidden();
  await expect(foot.locator("td.sn__sum")).toBeVisible();
  await expect(foot.locator("td.sn__sum")).toHaveText("Risk-off\u00a0assets\u00a060.0% · Crypto\u00a010.0% · US\u00a0equities\u00a030.0% · Would\u00a0trade\u00a010.0%");
  await expect(viewRow(page, "Bo").locator("td.sn__sum")).toBeVisible();
  await expect(viewRow(page, "Bo").locator("td.sn__sum")).toHaveText(/ · Would\u00a0trade\u00a010\.0%$/);
  // Said once: with the footer there, the outcome's line leaves it to the table.
  await expect(outcome(page).locator(".rr-prose").first()).toHaveText("Targets set Nov 4, 2026.");
});

// "Since" is measured from the nearest earlier published session that set
// weights, as the subject page's opened row walks back: a session between
// that published none is passed over, and the column the page reserved never
// drops. Two sessions on one day are told apart by the time it convened.
test("Since walks back to the nearest earlier session with weights, its time named when two share a day", async ({ page }) => {
  const seen: string[] = [];
  await mockPair(page, { gap: "null", listWeights: true, seen });
  await page.goto(`/swarm/sessions/${CUR}`);
  const heads = outcome(page).locator(".sn__cmp thead th");
  await expect(heads).toHaveCount(5);
  await expect(heads.last()).toContainText("Since Nov 29, 12:52 UTC");
  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["50.0%", "60.0%", "+10.0%", "+10.0%"]);
  await expect(outcome(page).locator(".sn__gap")).toHaveText("Why it moved since Nov 29, 12:52 UTC");
  await expect(outcome(page).locator(".sn__moves ~ .rr-note")).toHaveText("Bo filed the same weights as on Nov 29, 12:52 UTC. The same three analysts filed both times.");
  // The list says the session between set no weights: its record is never read.
  expect(seen).not.toContain(`/api/swarm/sessions/${MID}`);
});

test("a session between that the list says nothing of is read, passed over, and the Since column stays", async ({ page }) => {
  const seen: string[] = [];
  await mockPair(page, { gap: "unknown", seen });
  await page.goto(`/swarm/sessions/${CUR}`);
  const heads = outcome(page).locator(".sn__cmp thead th");
  await expect(heads.last()).toContainText("Since Nov 29, 12:52 UTC");
  await expect(heads).toHaveCount(5);
  await expect(cmpRow(page, "US equities").locator("td")).toHaveText(["40.0%", "30.0%", "−10.0%", "−10.0%"]);
  expect(seen).toContain(`/api/swarm/sessions/${MID}`);
});

// A sleeve the previous recommendation held and this one does not (Small Cap
// Tokens on 4 Nov) keeps a row, so the Since column nets to zero: "–" where
// it has no weight, and its move in full.
test("a sleeve the previous recommendation held and this one closed keeps a row, so Since nets to zero", async ({ page }) => {
  const prev = [{ bucket: "conservative_defi_yield", weight: 0.45 }, { bucket: "agent_tokens", weight: 0.05 }, { bucket: "protocol_tokens", weight: 0.1 }, { bucket: "real_world_assets", weight: 0.4 }];
  await mockPair(page, { prev });
  await page.goto(`/swarm/sessions/${CUR}`);
  const closed = cmpRow(page, "Small Cap Tokens");
  await expect(closed.locator("td")).toHaveText(["–", "–", "–", "−5.0%"]);
  await expect(closed.locator(".sn__since .alp__mv")).toHaveClass(/\bdown\b/);
  await expect(cmpRow(page, "Risk-off assets").locator("td")).toHaveText(["50.0%", "60.0%", "+10.0%", "+15.0%"]);
  const since = (await outcome(page).locator(".sn__cmp tbody td.sn__since").allInnerTexts()).map((t) => (t === "–" ? 0 : Number(t.replace("−", "-").replace("%", ""))));
  expect(Math.round(since.reduce((a, b) => a + b, 0) * 10) / 10, "the Since column nets to zero").toBe(0);
  // Nothing on the ring, nothing to break down.
  await expect(outcome(page).locator('.rr-ring circle[data-sleeve="agent_tokens"]')).toHaveCount(0);
  await closed.locator(".rr-x__pick").click();
  await expect(outcome(page).locator(".rr-x__panel .rr-note")).toHaveText("The targets name no holdings for this sleeve.");
  // Its move is said where the others are.
  await expect(outcome(page).locator(".sn__moves li").filter({ hasText: "Small Cap Tokens" })).toContainText("Small Cap Tokens −5.0%");
});

// The drawer's last column says what its figures are a share of, row by row:
// on a v0 session a sleeve the swarm split itself reads as a share of the
// swarm recommendation; any other, of the targets the session was handed.
test("a v0 session's drawer names its basis by row: the swarm's own split, or the session's targets", async ({ page }) => {
  await mockPair(page, { v0: true });
  await page.goto(`/swarm/sessions/${CUR}`);
  const mix = outcome(page).locator(".sn__mix");
  const head = mix.locator(".rr-x__assets thead th");
  await cmpRow(page, "Risk-off assets").click();
  await expect(head).toHaveText([/^Asset$/, /^% of sleeve$/, /^% of recommendation/]);
  await expect(head.last().locator(".rm-tip__bub")).toHaveText("Share of the swarm recommendation.");
  await expect(mix.locator(".rr-x__assets tbody tr")).toHaveText([/^\s*Aave\s*40\.0%\s*24\.0%\s*$/, /^\s*Morpho\s*60\.0%\s*36\.0%\s*$/]);
  await page.keyboard.press("Escape");
  await cmpRow(page, "Crypto").click();
  await expect(mix.locator(".rr-x__panel .rr-x__head b")).toHaveText("Crypto");
  await expect(head).toHaveText([/^Asset$/, /^% of sleeve$/, /^% of targets/]);
  await expect(head.last().locator(".rm-tip__bub")).toHaveText("Share of the targets in force.");
  await expect(mix.locator(".rr-x__assets tbody tr")).toHaveText([/^\s*BTC\s*100\.0%\s*10\.0%\s*$/]);
});

// One rule for the composite's definition on the session and take pages
// (lib/session-brief.js factorIn): a v0 reading averaged equity factor in, a
// live one before 21 Nov did not.
test("the composite's definition follows the reading: a v0 one has equity factor in, a live one before 21 Nov does not", async ({ page }) => {
  const tip = () => page.locator(".rr-meta > .rr-meta__i").filter({ hasText: /^\s*Composite/ }).locator(".rm-tip__bub");
  await mockPair(page, { v0: true, date: "2026-08-03" });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(tip()).toHaveText("The mean of the macro, on-chain and equity factor indices, 0 to 1.");
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await mockPair(page, { date: "2026-11-03" });
  await page.goto(`/swarm/sessions/${CUR}`);
  await expect(tip()).toHaveText("The mean of the macro and on-chain indices, 0 to 1.");
});

test("where the views agree: each sleeve's range, what most did, who stood apart, and the judge's question", async ({ page }) => {
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);

  const rows = page.locator("#views .sn__agree tbody tr");
  await expect(rows.filter({ hasText: "Risk-off assets" }).locator("td")).toHaveText(["50.0%", "60.0%", "All three lift it to 60.0%", "None"]);
  // No majority: each side, and a side of one by name.
  await expect(rows.filter({ hasText: "Crypto" }).locator("td")).toHaveText(["10.0%", "5.0% to 15.0%", "Ana holds it at 10.0%; Bo cuts it to 5.0%; Cy lifts it to 15.0%", "None"]);
  await expect(rows.filter({ hasText: "US equities" }).locator("td")).toHaveText(["40.0%", "25.0% to 35.0%", "All three cut it below 40.0%", "None"]);
  // In the judge's own frame, unquoted: the frame marks them as its words.
  await expect(page.locator("#views .sn__saidq .sbj__memo-by")).toHaveText(/^Verbatim from .+, an AI judge$/);
  await expect(page.locator("#views .sn__q .rr-prose").first()).toHaveText("Equity sizing");
  await expect(page.locator("#views .sn__q .rr-prose").nth(1)).toHaveText("The next factor reading.");
  // The views a question named, said as the judge's: the page has no "it".
  await expect(page.locator("#views .sn__q .rr-note").first()).toHaveText(/^\s*Named by the judge:\s*Ana\.\s*$/);
});

test("each analyst's view in a row: operator, stance, weights, what it would trade, its seal and its words", async ({ page }) => {
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);

  const ana = viewRow(page, "Ana");
  await expect(ana.locator("td").first()).toHaveText("RM Protocol Labs");
  await expect(ana.locator(".sv__stance-badge")).toHaveText("cautious");
  // An analyst's stance explains itself on hover.
  await expect(ana.locator(".sn__st .rm-tip__bub")).toHaveText("The analyst's own read of the market: bearish, cautious, neutral, constructive or bullish.");
  await expect(ana.locator("td.sn__w")).toHaveText(["60.0%", "10.0%", "30.0%"]);
  await expect(ana.locator("td.sn__wide").last()).toHaveText("10.0%");
  await expect(ana.locator("td.sn__read")).toHaveText("Read full view");
  await expect(ana.locator("[data-verified-badge]")).toHaveAttribute("data-verified-state", "verified");
  // A roster record that names no operator reads "Not stated", as /swarm and
  // the member page say it, dimmed (RM-225, 8 Dec).
  await expect(viewRow(page, "Cy").locator("td").first()).toHaveText("Not stated");
  await expect(viewRow(page, "Cy").locator("td").first()).toHaveClass(/rr-dim/);
  await expect(viewsTable(page).locator("tfoot td.q")).toHaveText(["60.0%", "10.0%", "30.0%", "10.0%"]);
  // On a phone the weights read as one line under the name.
  await expect(ana.locator("td.sn__sum")).toHaveText("Risk-off\u00a0assets\u00a060.0% · Crypto\u00a010.0% · US\u00a0equities\u00a030.0% · Would\u00a0trade\u00a010.0%");
  // Only the stance tooltip lists all five stances.
  await expect(viewsTable(page).locator("thead .rm-tip__bub").first()).toHaveText("The analyst's own read of the market: bearish, cautious, neutral, constructive or bullish.");
  await expect(page.locator("#takes .sn__wordlist li").first()).toContainText("Ana line one.");
  await expect(page.locator("#takes .rr-note")).toHaveText("One of three views came from RM Protocol Labs' own analysts: Ana.");
});

// Risk against the recommendation (RM-225, 2 Dec): each view's risk-on share
// and expected yearly swing, worked out from its weights and the covariance
// /optimizers publishes (the committed data file, while the route 404s).
test("each view's risk-on share and yearly swing, the swarm recommendation a line, a dot in focus named in both rows", async ({ page }) => {
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);

  const fig = page.locator("#takes .sn__risk");
  await expect(fig.locator(":scope > .rr-k")).toHaveText("Risk against the recommendation");
  await expect(fig.locator(".sn__risk-row")).toHaveCount(2);
  await expect(fig.locator(".sn__risk-row").first().locator(".sn__risk-dot")).toHaveCount(3);
  await expect(fig.locator(".sn__risk-avg")).toHaveCount(2);
  await expect(fig.locator(".sn__risk-read")).toHaveText(/^Swarm recommendation · \d+\.\d% risk-on · \d+\.\d% expected yearly swing$/);
  // Charts wear neither cyan nor grey (David, 4 Dec): each view is an emerald
  // series dot, the swarm recommendation a line in the text colour.
  const bg = (l: import("@playwright/test").Locator) => l.evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(await bg(fig.locator(".sn__risk-dot").first())).toBe("rgb(16, 185, 129)");
  await expect(fig.locator(".sn__risk-dot").first()).toHaveAttribute("data-mark", "series");
  for (const c of ["rgb(0, 229, 255)", "rgb(126, 136, 158)"]) expect(await bg(fig.locator(".sn__risk-avg").first())).not.toBe(c);

  // Ana files 60 / 10 / 30: 40% risk-on, and the swing of 10% crypto and 30%
  // US equities on the published covariance.
  const data = JSON.parse(readFileSync(join(__dirname, "..", "..", "public", "data", "optimizers.json"), "utf8"));
  const c = data.covariance_1y;
  const swing = Math.round(Math.sqrt(0.1 * 0.1 * c[0][0] + 0.3 * 0.3 * c[1][1] + 2 * 0.1 * 0.3 * c[0][1]) * 1000) / 10;
  const ana = fig.locator(".sn__risk-row").first().locator('.sn__risk-dot[aria-label^="Ana:"]');
  await ana.hover();
  await expect(fig.locator(".sn__risk-read")).toHaveText(`Ana · 40.0% risk-on · ${swing.toFixed(1)}% expected yearly swing`);
  // The same analyst holds in both rows; the others recede.
  await expect(fig.locator(".sn__risk-dot.is-active")).toHaveCount(2);
  await expect(fig.locator(".sn__risk-row").first().locator(".sn__risk-dot.is-muted")).toHaveCount(2);
  await page.mouse.move(5, 5);
  await expect(fig.locator(".sn__risk-read")).toHaveText(/^Swarm recommendation/);
});

// The regime's label on the risk-on track: past the middle it hangs left of
// its line, so a regime that sets 95% keeps its figure in the column (it ran
// 47 to 83px off it); on a phone it takes a line of its own under "Risk-on
// share", which it printed over.
for (const [regime, set] of [["risk_on", "95.0%"], ["risk_off", "5.0%"], ["neutral", "50.0%"]] as const) {
  for (const width of [1440, 768, 390, 360]) {
    test(`a regime that sets ${set} labels its line inside the track and clear of the row's name at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await mockPair(page, { regime });
      await page.goto(`/swarm/sessions/${CUR}`);
      const row = page.locator("#takes .sn__risk-row").first();
      await expect(row.locator(".sn__risk-ref > span")).toHaveText(`Regime sets ${set}`);
      const r = await row.evaluate((el) => {
        const box = (s: string) => el.querySelector(s)!.getBoundingClientRect();
        const lab = box(".sn__risk-ref > span"), name = box(".sn__risk-k .rm-tip__btn"), plot = box(".sn__risk-plot");
        return { lab: [lab.left, lab.right, lab.top, lab.bottom], name: [name.left, name.right, name.top, name.bottom], plot: [plot.left, plot.right] };
      });
      expect(r.lab[0], "the label starts inside the track").toBeGreaterThanOrEqual(r.plot[0] - 0.5);
      expect(r.lab[1], "the label ends inside the track").toBeLessThanOrEqual(r.plot[1] + 0.5);
      const touch = !(r.lab[1] <= r.name[0] || r.lab[0] >= r.name[1] || r.lab[3] <= r.name[2] || r.lab[2] >= r.name[3]);
      expect(touch, "the label never prints over the row's name").toBe(false);
    });
  }
}

// The swing's row holds its place while the covariance loads: its name and a
// flat track, no dots and no scale, so only the lanes its dots turn out to
// need can move what follows (it mounted late and pushed the page down).
test("the yearly swing's row holds its place while the covariance loads, then draws in it", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  await page.route("**/data/optimizers.json", async (route) => { await gate; await route.continue(); });
  await mockPair(page);
  await page.goto(`/swarm/sessions/${CUR}`);
  const fig = page.locator("#takes .sn__risk");
  const wait = fig.locator(".sn__risk-row--wait");
  await expect(wait).toBeVisible();
  await expect(wait.locator(".sn__risk-k")).toHaveText("Expected yearly swing");
  await expect(wait.locator(".sn__risk-dot, .sn__risk-avg")).toHaveCount(0);
  await expect(wait.locator(".sn__risk-axis")).not.toHaveText(/\d/);
  const before = await fig.evaluate((el) => el.getBoundingClientRect().height);
  release();
  await expect(wait).toHaveCount(0);
  const swing = fig.locator(".sn__risk-row").nth(1);
  await expect(swing.locator(".sn__risk-dot")).toHaveCount(3);
  const after = await fig.evaluate((el) => el.getBoundingClientRect().height);
  const lanes = await swing.locator(".sn__risk-track").evaluate((el) => el.getBoundingClientRect().height - 32);
  expect(Math.abs(after - before - lanes), "only the lanes the swing's dots need move what follows").toBeLessThanOrEqual(1);
});

// On a phone a long name wraps inside its cell with its seal after it: the
// seal sat on the stance badge and the badge's tap area took its pointer.
for (const width of [390, 360]) {
  test(`a long analyst name wraps beside its stance at ${width}px, its seal clear and reachable`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockPair(page, { names: { b: "Minds by Animoca Brands", c: "Agent First Society" } });
    await page.goto(`/swarm/sessions/${CUR}`);
    for (const name of ["Minds by Animoca Brands", "Agent First Society", "Ana"]) {
      const row = viewRow(page, name);
      const seal = row.locator(".sn__vfy");
      await seal.scrollIntoViewIfNeeded();
      const r = await row.evaluate((tr) => {
        const s = tr.querySelector(".sn__vfy")!.getBoundingClientRect();
        const n = tr.querySelector("th a.rr-lnk")!.getBoundingClientRect();
        const b = tr.querySelector(".sn__st .sv__stance-badge")!.getBoundingClientRect();
        const at = document.elementFromPoint(s.left + s.width / 2, s.top + s.height / 2);
        return { sealR: s.right, nameR: n.right, badgeL: b.left, onTop: !!at && tr.querySelector(".sn__vfy")!.contains(at) };
      });
      expect(r.nameR, `${name}: the name ends before its stance`).toBeLessThanOrEqual(r.badgeL);
      expect(r.sealR, `${name}: the seal ends before its stance`).toBeLessThanOrEqual(r.badgeL);
      expect(r.onTop, `${name}: the seal takes the pointer`).toBe(true);
      await seal.hover();
      await expectWholeBubble(seal.locator(".sv__vfy-tip"));
      await page.mouse.move(1, 1);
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
  await expect(ring.locator("figcaption")).toHaveText(/^100%\s*Recommendation$/);
  const row = mix.locator(".sn__cmp tbody tr").filter({ hasText: "Risk-off assets" });
  const key = row.locator(".rr-x__pick");
  // Hovering a row recedes the other sleeves, in the ring and the table, and
  // the ring's centre names it; it opens nothing: the page never shifts under a pointer.
  await row.hover();
  await expect(ring.locator("circle.is-muted")).toHaveCount(2);
  await expect(mix.locator(".sn__cmp tbody tr.is-dim")).toHaveCount(2);
  await expect(row).toHaveClass(/is-hot/);
  await expect(ring.locator("figcaption")).toHaveText(/^60\.0%\s*Risk-off assets$/);
  await expect(mix.locator(".rr-x__drawer")).not.toHaveClass(/is-open/);
  await row.click();
  await expect(ring.locator("circle.is-muted")).toHaveCount(2);
  await expect(key).toHaveAttribute("aria-expanded", "true");
  await expect(mix.locator(".rr-x__drawer")).toHaveClass(/is-open/);
  await expect(mix.locator(".rr-x__panel .rr-x__head b")).toHaveText("Risk-off assets");
  await expect(mix.locator(".rr-x__assets tbody th span")).toHaveText(["Aave", "Morpho"]);
  // Its figures are shares of the targets this session was handed, whatever the ring draws, and the header says so.
  await expect(mix.locator(".rr-x__assets thead th")).toHaveText([/^Asset$/, /^% of sleeve$/, /^% of targets/]);
  await expect(mix.locator(".rr-x__assets thead th").last().locator(".rm-tip__bub")).toHaveText("Share of the targets in force.");
  // The row above the breakdown carries its figures, so the breakdown does not repeat them.
  await expect(row.locator("td")).toHaveText(["50.0%", "60.0%", "+10.0%", "+10.0%"]);
  await expect(mix.locator(".rr-x__panel")).not.toContainText("60.0%");
  await page.keyboard.press("Escape");
  await expect(mix.locator(".rr-x__drawer")).not.toHaveClass(/is-open/);
  // An arc on the ring is the same way in.
  await ring.locator('circle[data-sleeve="real_world_assets"]').dispatchEvent("click");
  await expect(mix.locator(".rr-x__drawer")).toHaveClass(/is-open/);
  await expect(mix.locator(".rr-x__panel .rr-x__head b")).toHaveText("US equities");
  // Every strip shares one scale: the widest move fills its half.
  const widths = await mix.locator(".rm-dbar__f").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
  expect(Math.max(...widths)).toBe(32);
});
