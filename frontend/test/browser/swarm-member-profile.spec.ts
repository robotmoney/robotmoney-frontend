import { expect, test, type Page } from "@playwright/test";
import { expectNoHiddenTabStops, navigate } from "./navigation.ts";

// Read-precedence coverage for the public member profile (/swarm/members/:ref),
// issue #595.
//
// memberProfile.init() used to read the shipped static manifest
// (/data/swarm/manifests/members/<id>.json) BEFORE the live API, so a renamed
// member served two contradictory public profiles: the handle URL missed the
// archive and rendered the live row, while the legacy-id URL hit the manifest
// and rendered the pre-rename record forever. Both returned 200. Migration
// 0030 keeps the legacy id resolving on purpose ("no URL that has ever been
// published stops working"), so that address is a first-class public one and
// its staleness is a stated-requirement gap.
//
// The two tests below are the two halves of the fix, and neither is meaningful
// without the other:
//   1. live-first — the LIVE record wins on BOTH addresses. The fixture is
//      deliberately DIFFERENT from the shipped manifest (asserted here, not
//      assumed) — a fixture that agreed with the manifest would pass under the
//      old archive-first ordering too and prove nothing.
//   2. archive-fallback — with the swarm API unreachable, all four shipped
//      manifests still render. This is the constraint that stops the fix from
//      being "delete the archive": the site is also published statically with
//      no backend behind it, and these manifests are what make that work.
//
// Follows swarm-subject.spec.ts's pattern: drive the real, shipped render path
// against the live SPA served at baseURL, and control the data path with
// page.route rather than depending on whatever the smoke stack seeded.

// The browser (not app code) logs a console error for every non-2xx or failed
// network request, regardless of whether the app handled it. Both tests force
// swarm API calls to fail on purpose, and the archive path makes best-effort
// lookups that legitimately 404 — expected, browser-generated noise. Same
// exclusion swarm-subject.spec.ts carries, widened to cover `route.abort()`
// (net::ERR_FAILED), which is how the second test spells "no backend".
const EXPECTED_NETWORK_NOISE =
  /^console: Failed to load resource: (the server responded with a status of \d+|net::ERR_[A-Z_]+)/;

function failOnBrowserErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.stack || error.message}`));
  return errors;
}

async function expectNoBrowserErrors(errors: string[]): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(errors.filter((e) => !EXPECTED_NETWORK_NOISE.test(e))).toEqual([]);
}

// The four members with a manifest committed under
// frontend/public/data/swarm/manifests/members/. `athena` and `robotmoney` are
// also live seated members (backend/src/swarm/roster-seed.ts), which is exactly
// what made the stale shadow read reachable in production.
const SHIPPED_MANIFEST_IDS = ["athena", "robotmoney", "noop-analyst", "woon"] as const;

type Manifest = { name: string; tagline: string; lens: string; biases: string[]; handle?: string };

async function shippedManifest(page: Page, id: string): Promise<Manifest> {
  const res = await page.request.get(`/data/swarm/manifests/members/${id}.json`);
  expect(res.ok(), `shipped manifest for ${id} must be served`).toBe(true);
  return res.json();
}

// What the DATABASE holds for `athena` after an operator renames it: the
// immutable id is unchanged, the public handle is new, and the editable profile
// fields have moved on. Every displayed field differs from athena.json.
const RENAMED_ATHENA = {
  id: "athena",
  handle: "macro-desk",
  status: "active",
  name: "Macro Desk",
  tagline: "Renamed live record. Reads the composite from the macro desk.",
  lens: "macro regime",
  mandate: "Live mandate, edited after the rename and never written back to the shipped manifest.",
  biases: ["live-only-bias-a", "live-only-bias-b", "live-only-bias-c"],
  mode: "submit",
  operator: "live-operator",
};

// The member's character is one research-record section (#character, RM-225):
// a list of Lens, Leans and, when it declared one, Mandate.
const charRow = (page: Page, term: string) =>
  page.locator("#character .rr-dl > div", { has: page.locator("dt", { hasText: new RegExp(`^${term}$`) }) }).locator("dd");
const lensOf = (page: Page) => charRow(page, "Lens");
const leansOf = (page: Page) => charRow(page, "Leans");
const mandateOf = (page: Page) => charRow(page, "Mandate");
// A declared bias slug as the page reads it: "never-sells-agent-tokens" reads
// "Never sells agent tokens".
const leanText = (slug: string) => {
  const t = slug.replace(/[-_]+/g, " ").trim();
  return t ? t[0].toUpperCase() + t.slice(1) : "";
};

// Everything the page renders off `member`, captured from the DOM so the two
// addresses can be compared as whole records rather than field by field.
async function renderedProfile(page: Page) {
  return {
    name: await page.locator(".profile-name").innerText(),
    tagline: await page.locator(".profile-role").innerText(),
    lens: await lensOf(page).innerText(),
    mandate: await mandateOf(page).innerText(),
    biases: (await leansOf(page).innerText()).split(" · "),
    // The facts row: the record's figures, then who operates it and since when.
    facts: await page.locator(".rr-meta").innerText(),
  };
}

test("a renamed member's legacy-id URL and handle URL both render the LIVE record, not the shipped manifest", async ({ page }) => {
  const errors = failOnBrowserErrors(page);

  // The fixture only proves something if it DISAGREES with the committed
  // manifest — under the old archive-first ordering the legacy-id page never
  // read the API at all, so a matching fixture would have passed unchanged.
  const manifest = await shippedManifest(page, "athena");
  expect(manifest.name).not.toBe(RENAMED_ATHENA.name);
  expect(manifest.tagline).not.toBe(RENAMED_ATHENA.tagline);
  expect(manifest.lens).not.toBe(RENAMED_ATHENA.lens);
  expect(manifest.biases).not.toEqual(RENAMED_ATHENA.biases);
  // The manifests predate the handle column entirely (#593), so the archive can
  // never even express the rename.
  expect(manifest.handle).toBeUndefined();

  // Serve the renamed row on BOTH public addresses, exactly as the backend does
  // (`WHERE m.handle = $1 OR m.id = $1`). Everything else on /api/swarm/** is
  // failed so no other live data can quietly satisfy an assertion.
  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (/\/api\/swarm\/members\/(athena|macro-desk)$/.test(pathname)) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(RENAMED_ATHENA) });
    }
    if (/\/api\/swarm\/members\/(athena|macro-desk)\/takes$/.test(pathname)) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ takes: [] }) });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });

  // The legacy id — the address with a shipped manifest sitting behind it, and
  // the one the migration deliberately keeps alive.
  await page.goto("/swarm/members/athena");
  await expect(page.locator(".profile-name")).toHaveText(RENAMED_ATHENA.name);
  const legacy = await renderedProfile(page);
  // Nothing from the pre-rename manifest survives anywhere on the page.
  await expect(page.locator(".cv--detail")).not.toContainText(manifest.name);
  await expect(page.locator(".cv--detail")).not.toContainText(manifest.tagline);
  for (const bias of manifest.biases) {
    await expect(leansOf(page)).not.toContainText(leanText(bias));
  }
  // The tab name is derived from the record too (route-level SEO otherwise
  // titleizes the raw URL segment). Polled: seo.js and memberProfile.init()
  // both write it, in that order.
  await expect.poll(() => page.title()).toContain(RENAMED_ATHENA.name);

  // The new public handle.
  await page.goto("/swarm/members/macro-desk");
  await expect(page.locator(".profile-name")).toHaveText(RENAMED_ATHENA.name);
  const handleUrl = await renderedProfile(page);

  // One member, one record, whichever of its two published URLs a reader has.
  expect(legacy).toEqual(handleUrl);
  expect(legacy.tagline).toBe(RENAMED_ATHENA.tagline);
  expect(legacy.mandate).toBe(RENAMED_ATHENA.mandate);
  expect(legacy.biases).toEqual(RENAMED_ATHENA.biases.map(leanText));
  expect(legacy.facts).toContain(RENAMED_ATHENA.operator);

  await expectNoBrowserErrors(errors);
});

// A visitor a member sent needs that member's referral code for the early
// access form (RM-195), so a seated member's page shows it and copies it. A
// member who has left has none: its code stops working.
test("a seated member's page shows its referral code, and the button copies it", async ({ page, context }) => {
  const errors = failOnBrowserErrors(page);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const member = { ...RENAMED_ATHENA, id: "dualmint", handle: "dualmint-2", name: "DualMint" };
  let status = "active";
  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (/\/api\/swarm\/members\/dualmint-2$/.test(pathname)) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...member, status }) });
    }
    if (/\/api\/swarm\/members\/dualmint-2\/takes$/.test(pathname)) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ takes: [] }) });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });

  await page.goto("/swarm/members/dualmint-2");
  await expect(page.locator(".profile-name")).toHaveText("DualMint");
  const referral = page.getByTestId("member-referral");
  await expect(referral.locator("b")).toHaveText("rm_dualmint-2");
  const copy = referral.getByRole("button", { name: "Copy the referral code rm_dualmint-2" });
  await copy.click();
  await expect(copy).toContainText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("rm_dualmint-2");

  status = "inactive";
  await page.goto("/swarm/members/dualmint-2");
  await expect(page.locator(".profile-name")).toHaveText("DualMint");
  await expect(page.getByTestId("member-referral")).toHaveCount(0);

  await expectNoBrowserErrors(errors);
});

test("with the swarm API unreachable, all four shipped manifests still render from the static archive", async ({ page }) => {
  const errors = failOnBrowserErrors(page);

  // `abort` rather than a 503 body: this is the statically-published checkout
  // with nothing behind /api at all. The member profile talks to no endpoint
  // outside /api/swarm/**, so failing that prefix is exactly "no backend
  // reachable" as far as this page is concerned.
  await page.route("**/api/swarm/**", (route) => route.abort("failed"));

  for (const id of SHIPPED_MANIFEST_IDS) {
    const manifest = await shippedManifest(page, id);
    await page.goto(`/swarm/members/${id}`);

    await expect(page.locator(".profile-name"), `${id} name`).toHaveText(manifest.name);
    await expect(page.locator(".profile-role"), `${id} tagline`).toHaveText(manifest.tagline);
    await expect(lensOf(page), `${id} lens`).toContainText(leanText(manifest.lens));
    await expect(leansOf(page), `${id} leans`).toHaveText(manifest.biases.map(leanText).join(" · "));
  }

  await expectNoBrowserErrors(errors);
});

// The other consequence of "no URL that has ever been published stops working":
// one member is TWO indexable URLs. The test above proves both render the same
// record — which is the thing that makes them duplicates rather than two pages.
// Only one of them may claim to be the address.
test("both of a member's public URLs name the handle form as canonical", async ({ page }) => {
  const errors = failOnBrowserErrors(page);

  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (/\/api\/swarm\/members\/(athena|macro-desk)$/.test(pathname)) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(RENAMED_ATHENA) });
    }
    if (/\/api\/swarm\/members\/(athena|macro-desk)\/takes$/.test(pathname)) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ takes: [] }) });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });

  const canonical = () => page.locator('link[rel="canonical"]').getAttribute("href");
  const ogUrl = () => page.locator('meta[property="og:url"]').getAttribute("content");
  const expected = "https://robotmoney.network/swarm/members/macro-desk";

  // Polled, not read once: applyRouteMeta() writes the VISITED url on
  // navigation and memberProfile.init() corrects it to the handle form after
  // the record arrives, so the assertion has to outlast the first write.
  //
  // The third address is the pre-rename product name. routes.js rewrites
  // /committee/** to /swarm/** and serves the same page, so it is a third
  // published URL for this one member and has to converge on the same answer.
  for (const address of ["/swarm/members/athena", "/swarm/members/macro-desk", "/committee/members/athena"]) {
    await page.goto(address);
    await expect(page.locator(".profile-name")).toHaveText(RENAMED_ATHENA.name);
    await expect.poll(canonical, { message: `canonical on ${address}` }).toBe(expected);
    await expect.poll(ogUrl, { message: `og:url on ${address}` }).toBe(expected);
  }

  await expectNoBrowserErrors(errors);
});

// The archive fallback carries no `handle` (the manifests predate the column),
// so there is no better address to point at than the one being visited. The
// correction must SKIP rather than emit `/swarm/members/undefined`.
test("a member served from the static archive keeps the visited URL as canonical", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await page.route("**/api/swarm/**", (route) => route.abort("failed"));

  await page.goto("/swarm/members/noop-analyst");
  await expect(page.locator(".profile-name")).toBeVisible();
  await expect
    .poll(() => page.locator('link[rel="canonical"]').getAttribute("href"))
    .toBe("https://robotmoney.network/swarm/members/noop-analyst");

  await expectNoBrowserErrors(errors);
});

// memberProfile.init() names the page after the record it fetched, which means
// it writes AFTER an await. The router tears a view down on navigation but
// cannot cancel that in-flight fetch, so a slow member response would otherwise
// land its title and canonical on whatever route the visitor moved on to,
// leaving a real indexed page declaring itself a duplicate of a member profile.
// Same cross-route leak spa.spec.ts pins for the `robots` directive.
test("a slow member fetch does not stamp its identity on the route the visitor moved to", async ({ page }) => {
  const FETCH_DELAY_MS = 2500;

  await page.route("**/api/swarm/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (/\/api\/swarm\/members\/athena$/.test(pathname)) {
      await new Promise((resolve) => setTimeout(resolve, FETCH_DELAY_MS));
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(RENAMED_ATHENA) });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });

  // Leave before the member resolves.
  await page.goto("/swarm/members/athena");
  await navigate(page, "/faq");

  const FAQ_URL = "https://robotmoney.network/faq";
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", FAQ_URL);
  const faqTitle = await page.title();
  expect(faqTitle).not.toContain(RENAMED_ATHENA.name);

  // Outlast the fetch, then confirm nothing moved. Read after the delay rather
  // than polling for a negative, which would pass simply by being early.
  await page.waitForTimeout(FETCH_DELAY_MS + 1500);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", FAQ_URL);
  await expect(page.locator('meta[property="og:url"]')).toHaveAttribute("content", FAQ_URL);
  expect(await page.title()).toBe(faqTitle);
});

// #687: a ref that resolves on neither the live API nor the static archive
// used to render a blank profile. It now renders the committee roster IN
// PLACE at the requested URL — no redirect, so the URL keeps the failed ref
// for a future "did you mean" affordance — while the API answers 404, not a
// silent 200 (the mistake #603 made). A ref that DOES resolve is the separate,
// unchanged code path the two tests above already cover.
const ROSTER_FIXTURE = [
  { id: "r1", handle: "robot-money", name: "Robot Money", lens: "macro regime", tagline: "Reads the composite." },
  { id: "r2", handle: "athena", name: "Athena", lens: "on-chain flow", tagline: "Reads wallet flow." },
];

test("an unresolvable member ref answers 404 and renders the swarm roster in place, not a blank profile", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  let memberRouteStatus: number | null = null;

  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/swarm/members") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ members: ROSTER_FIXTURE, rosterCap: 10, seatsFilled: 2, seatsAvailable: 8 }),
      });
    }
    if (pathname === "/api/swarm/members/not-a-real-member-anywhere") {
      memberRouteStatus = 404;
      return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "not found" }) });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });

  // No shipped manifest exists for this ref, so the archive fallback also
  // legitimately misses (a real, expected 404 against /data/swarm/**).
  await page.goto("/swarm/members/not-a-real-member-anywhere");

  // The requested URL is unchanged — render in place, not a redirect.
  await expect(page).toHaveURL(/\/swarm\/members\/not-a-real-member-anywhere$/);
  expect(memberRouteStatus).toBe(404);

  // No blank/error profile: the heading names the ref that missed, and the
  // swarm roster renders under it, reachable by each member's current handle
  // (same link shape the /swarm directory's Members table uses).
  await expect(page.locator(".profile-name")).toHaveCount(0);
  // Where the visitor landed is the breadcrumb's job; the heading names the miss.
  await expect(page.locator(".rr-crumbs [aria-current='page']")).toHaveText("Analysts and judges");
  await expect(page.locator(".rr-head h1")).toContainText("No analyst or judge matches");
  await expect(page.locator(".rr-head h1")).toContainText("not-a-real-member-anywhere");
  for (const m of ROSTER_FIXTURE) {
    const link = page.locator(`.rr-members a.rr-lnk[href="/swarm/members/${m.handle}"]`);
    await expect(link).toHaveText(m.name);
  }

  await expectNoBrowserErrors(errors);
});

// ── The record's clock, and the order it is read in ─────────────────────────
//
// The track record was ordered by the session's date and LABELLED with it too,
// so a member that files against three portfolios in one day produced three
// rows reading "Aug 27, 2026" in an order nothing on screen accounted for.
// Two things fix that and both are asserted here: the row states when the TAKE
// was filed (down to the minute once "Nh ago" stops being precise enough), and
// the order is a control the reader can set rather than a fact they must infer.
//
// The fixture is deliberately adversarial on the point: three takes filed the
// SAME session day, hours apart, plus one old enough to leave the relative
// band — the exact shape that rendered as indistinguishable dates.
const DAY = 24 * 60 * 60 * 1000;
function clockFixture(now: number) {
  const at = (ms: number, stance: string, confidence: number, subject: string, id: string) => ({
    sessionDate: new Date(now - ms).toISOString().slice(0, 10),
    subjectId: subject,
    subjectName: subject === "robotmoney-allocation" ? "Robot Money Model Portfolio" : "Woon Treasury",
    sessionState: "published",
    take: {
      id, member_id: "athena", stance, confidence,
      body: "REGIME — a body long enough to be worth listing but short of the expand threshold.",
      verified: true, revision: 1, received_at: new Date(now - ms).toISOString(),
    },
  });
  return {
    takes: [
      at(3 * 60 * 60 * 1000, "constructive", 0.44, "robotmoney-allocation", "t-recent"),   // 3h ago, lowest confidence
      at(2 * DAY + 6 * 60 * 60 * 1000, "neutral", 0.91, "robotmoney-allocation", "t-mid"),  // same day as t-mid2, later
      at(2 * DAY + 18 * 60 * 60 * 1000, "cautious", 0.55, "robotmoney-allocation", "t-mid2"),
      at(40 * DAY, "bearish", 0.70, "robotmoney-allocation", "t-old"),                      // oldest
      // A retired subject's view (7 Dec): its page stands, but the record lists
      // the Model Portfolio's alone.
      at(5 * 60 * 60 * 1000, "bullish", 0.99, "woon", "t-retired"),
    ],
  };
}

test("the track record states when each view was filed, and its order is a control rather than an inference", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  const now = Date.now();

  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (/\/api\/swarm\/members\/athena\/takes/.test(pathname)) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(clockFixture(now)) });
    }
    if (/\/api\/swarm\/members\/athena$/.test(pathname)) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(RENAMED_ATHENA) });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });

  await page.goto("/swarm/members/athena");
  // The published record: one row per signed view (RM-225), in the Track record table.
  const rows = page.locator("#record tbody tr:not(:has(.rr-table__empty))");
  await expect(rows).toHaveCount(4);

  // Each row states its session's day and the minute the view was filed
  // (with the filed day when it is not the session's), so two views filed the
  // same day never read alike.
  const stamps = await rows.locator("th").allInnerTexts();
  for (const t of stamps) expect(t.replace(/\s+/g, " ")).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{4} Filed ([A-Z][a-z]{2} \d{1,2}(?:, \d{4})?, )?\d{2}:\d{2} UTC$/);
  expect(new Set(stamps).size).toBe(stamps.length);

  // Default order is newest-filed first, and the control says so.
  await expect(page.locator(".mp-chip--sort[aria-pressed='true']")).toHaveText("Newest");
  // Uppercased by the pill's own text-transform, which is what innerText reports.
  const stanceOrder = () => rows.locator(".sv__stance-badge").allInnerTexts();
  expect(await stanceOrder()).toEqual(["CONSTRUCTIVE", "NEUTRAL", "CAUTIOUS", "BEARISH"]);

  await page.getByRole("button", { name: "Oldest", exact: true }).click();
  expect(await stanceOrder()).toEqual(["BEARISH", "CAUTIOUS", "NEUTRAL", "CONSTRUCTIVE"]);

  // Confidence is the question the "Mean self-rated confidence" figure raises.
  await page.locator(".mp-chip--sort", { hasText: "Self-rated confidence" }).click();
  const confidences = () => rows.locator("td:nth-child(4)").allInnerTexts();
  expect(await confidences()).toEqual(["91%", "70%", "55%", "44%"]);
  await expect(page.locator(".mp-chip--sort[aria-pressed='true']")).toHaveCount(1);

  // The retired subject's view is not listed, and one subject needs no chips.
  await expect(page.locator("#record")).not.toContainText("Woon Treasury");
  await expect(page.locator("#record .mp-filter").first()).toBeHidden();

  // A phone keeps the record's headings for screen readers only: the Stance
  // tip leaves the Tab order there, the stacked rows carrying the words.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("#record thead .rm-tip__btn").first()).toHaveAttribute("tabindex", "-1");
  await expectNoHiddenTabStops(page);

  await expectNoBrowserErrors(errors);
});

test("a row's date opens the session its view belongs to, and its view opens on Read", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  const now = Date.now();

  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (/\/api\/swarm\/members\/athena\/takes/.test(pathname)) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(clockFixture(now)) });
    }
    if (/\/api\/swarm\/members\/athena$/.test(pathname)) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(RENAMED_ATHENA) });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });

  await page.goto("/swarm/members/athena");
  const first = page.locator("#record tbody tr").first();
  const fixture = clockFixture(now).takes[0];
  // The session is the day the room convened, which every /swarm URL is keyed on.
  await expect(first.locator("th a")).toHaveAttribute("href", `/swarm/${fixture.sessionDate}/${fixture.subjectId}`);
  await expect(first.locator("th a")).toHaveText(/^[A-Z][a-z]{2} \d{1,2}, \d{4}$/);
  await expect(first.locator("th small")).toHaveText(/^Filed \d{2}:\d{2} UTC$/);
  await expect(first.getByRole("link", { name: "Read full view", exact: true })).toHaveCount(1);

  await expectNoBrowserErrors(errors);
});

// The member-takes route serves a session's state, not its deadline. A
// `collecting` session past its deadline is shut (lib/session-phase.js), and
// /swarm and the session page say "closed"; this page read the raw state and
// said "collecting" one click away. A take still collecting reads its window
// from its session, so the three pages agree.
test("a take in a window that has passed reads closed, as on /swarm and the session page", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  const now = Date.now();
  // Two Model Portfolio sessions, a day apart: the newer still open, the older
  // past its deadline but still `collecting`.
  const day = (back: number) => new Date(now - back * 86_400_000).toISOString().slice(0, 10);
  const row = (id: string, date: string, filedAgo: number, closesIn: number) => ({
    sessionDate: date, subjectId: "robotmoney-allocation", subjectName: "Robot Money Model Portfolio", sessionState: "collecting",
    take: { id: `t-${id}`, member_id: "athena", stance: "cautious", confidence: 0.7, body: "A take.", verified: true, revision: 1, received_at: new Date(now - filedAgo * 60_000).toISOString() },
    closesIn,
  });
  const rows = [row("open", day(0), 30, 200), row("overdue", day(1), 24 * 60, -40)];

  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    const ok = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (/\/api\/swarm\/members\/athena\/takes/.test(pathname)) return ok({ takes: rows.map(({ closesIn: _, ...r }) => r) });
    if (/\/api\/swarm\/members\/athena$/.test(pathname)) return ok(RENAMED_ATHENA);
    const m = pathname.match(/^\/api\/swarm\/sessions\/(\d{4}-\d{2}-\d{2})\/([^/]+)$/);
    const r = m && rows.find((x) => x.sessionDate === m[1] && x.subjectId === m[2]);
    if (r) {
      return ok({
        session: { id: `s-${r.sessionDate}`, date: r.sessionDate, subject_id: r.subjectId, state: "collecting", window_closes_at: new Date(now + r.closesIn * 60_000).toISOString() },
        takes: [r.take],
      });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });

  await page.goto("/swarm/members/athena");
  // Views in sessions not yet published, one row each (RM-225), newest filed first.
  const inProgress = page.locator("#today tbody tr");
  await expect(inProgress).toHaveCount(2);
  await expect(inProgress.nth(0).locator(".rm-sphase")).toHaveText("collecting");
  await expect(inProgress.nth(1).locator(".rm-sphase")).toHaveText("closed");
  // The session leads each row, linked to its page. One subject is listed, so
  // no Subject column repeats it (David, 7 Dec 2026).
  await expect(page.locator("#today thead th:visible").first()).toHaveText("Session");
  await expect(inProgress.nth(0).locator("th a")).toHaveAttribute("href", `/swarm/${day(0)}/robotmoney-allocation`);
  // Every table names the subject, one model portfolio or not (David, 8 Dec
  // 2026, reversing 7 Dec).
  await expect(page.locator("#today thead th:visible", { hasText: "Subject" })).toHaveCount(1);
  await expect(page.locator("#record thead th:visible", { hasText: "Subject" })).toHaveCount(1);

  await expectNoBrowserErrors(errors);
});

// ── RM-225: the latest view, the quiet seat and the seat's key ─────────────
// The latest-view rule (David, 30 Nov 2026): weights as bars against the
// targets in force; otherwise its Allocation lines, only when the view has
// that section; otherwise its first three lines.
const TAKE_ID = "7c0a1d2e-1111-4bbb-8ccc-000000000001";
const TARGETS = {
  asOf: "2026-11-04", source: "live", managed: true, buckets: [],
  strategy: [
    { label: "Conservative DeFi Yield", targetPct: 50 }, { label: "Protocol Tokens", targetPct: 7 },
    { label: "Real World Assets", targetPct: 29 }, { label: "Hard Assets", targetPct: 14 },
  ],
};
function latestFixture(body: string, weights: unknown) {
  return {
    takes: [{
      sessionDate: "2026-11-27", subjectId: "robotmoney-allocation", subjectName: "Robot Money Model Portfolio", sessionState: "published",
      take: { id: TAKE_ID, member_id: "athena", stance: "cautious", confidence: 0.58, body, verified: true, revision: 1, received_at: "2026-11-27T12:53:00Z", weights },
    }],
  };
}
async function stubLatest(page: Page, body: string, weights: unknown) {
  await page.route("**/api/dashboards/allocation", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(TARGETS) }));
  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    const ok = (b: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(b) });
    if (/\/api\/swarm\/members\/athena\/takes$/.test(pathname)) return ok(latestFixture(body, weights));
    if (/\/api\/swarm\/members\/athena$/.test(pathname)) return ok({ ...RENAMED_ATHENA, name: "Athena", handle: "athena" });
    if (pathname === `/api/swarm/takes/${TAKE_ID}`) return ok({ signer: { id: "athena", handle: "athena", name: "Athena", publicKeyFingerprint: `sha256:${"ab12".repeat(16)}` } });
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
}
const STRUCTURED = "**REGIME**\n- Risk-off, leverage saturated.\n\n**ALLOCATION**\n- Keep the defensive tilt.\n- No adds to Crypto.\n\n**SUBJECT**\n- Hold.";

test("a latest view with weights draws them against the targets in force, explorable", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubLatest(page, STRUCTURED, [
    { bucket: "conservative_defi_yield", weight: 0.54 }, { bucket: "protocol_tokens", weight: 0.05 },
    { bucket: "real_world_assets", weight: 0.27 }, { bucket: "hard_assets", weight: 0.14 },
  ]);
  await page.goto("/swarm/members/athena");
  const latest = page.locator("#latest");
  // One mix is a ring, a comparison a table (David, 8 Dec 2026): the view's
  // weights as a ring that names the member, beside the table that sets them
  // against the targets in force, the Difference drawn. Its session's day is
  // the line above them.
  await expect(latest.locator(".rm-mix")).toHaveCount(0);
  // The session line above them is gone (David, 8 Dec); the strip dates it.
  await expect(latest.locator(".mb__lv")).toHaveCount(0);
  const ring = latest.locator(".mb__mix .rr-ring");
  await expect(ring.locator("figcaption")).toHaveText(/^100%\s*Athena$/);
  await expect(ring.locator(".sv__wdonut-host")).toHaveAttribute("aria-label", "Athena's view: Risk-off assets 54.0%, Crypto 5.0%, US equities 27.0%, Gold 14.0%");
  await expect(ring.locator("circle[data-sleeve]").first()).toHaveAttribute("data-mark", "series");
  const rows = latest.locator(".mb__mixtable tbody tr");
  await expect(rows).toHaveCount(4);
  await expect(latest.locator(".mb__mixtable thead th")).toHaveText([/^Sleeve$/, /^Current weights/, /^Analyst recommendation/]);
  await expect(latest.locator(".mb__mixtable thead th").nth(2).locator(".rm-tip__bub")).toHaveText("The weights Athena filed in its latest signed view.");
  // Current is the targets in force now, worded as the swarm page words it.
  await expect(latest.locator(".mb__mixtable thead th").nth(1).locator(".rm-tip__bub")).toHaveText("The weights in force, set Nov 4, 2026.");
  await expect(rows.nth(0).locator("td")).toHaveText(["50.0%", "54.0% +4.0%"]);
  await expect(rows.nth(1).locator("td")).toHaveText(["7.0%", "5.0% −2.0%"]);
  await expect(rows.nth(0).locator(".rr-x__d")).toHaveClass(/\bup\b/);
  await expect(rows.nth(1).locator(".rr-x__d")).toHaveClass(/\bdown\b/);
  // The Allocation lines are not quoted when the weights say it.
  await expect(latest).not.toContainText("Keep the defensive tilt");
  // A sleeve in focus recedes the others on the ring and in the table, and the
  // ring's centre names it; a click holds it; Escape lets go.
  await rows.nth(1).click();
  await expect(ring.locator("circle.is-muted")).toHaveCount(3);
  await expect(rows.nth(1)).toHaveClass(/is-hot/);
  await expect(latest.locator(".mb__mixtable tbody tr.is-dim")).toHaveCount(3);
  await expect(ring.locator("figcaption")).toHaveText(/^5\.0%\s*Crypto$/);
  await page.keyboard.press("Escape");
  await expect(ring.locator("circle.is-muted")).toHaveCount(0);
  // The keyboard reaches the same states through the sleeve's name; with no
  // breakdown there is nothing to expand.
  const pick = rows.nth(2).locator(".rr-x__pick");
  expect(await pick.getAttribute("aria-expanded")).toBeNull();
  await pick.focus();
  await expect(ring.locator("figcaption")).toHaveText(/^27\.0%\s*US equities$/);
  await page.keyboard.press("Enter");
  await expect(pick).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(pick).toHaveAttribute("aria-pressed", "false");
  // The seat names the key that signed it, shortened, and copies it whole.
  await expect(page.locator("#seat .mb__fp .rr-mono")).toHaveText("sha256:ab12ab12…ab12ab12");
  await expect(page.locator("#seat .rr-copy")).toHaveAttribute("data-copy", `sha256:${"ab12".repeat(16)}`);
  await expectNoBrowserErrors(errors);
});

test("a latest view without weights quotes its Allocation lines, else its first three lines", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubLatest(page, STRUCTURED, null);
  await page.goto("/swarm/members/athena");
  const latest = page.locator("#latest");
  await expect(latest.locator(".rm-mix, .mb__mix")).toHaveCount(0);
  await expect(latest.locator(".mb__said .sbj__memo-k")).toHaveText("In Athena's words");
  await expect(latest.locator(".rr-list li")).toHaveText(["Keep the defensive tilt.", "No adds to Crypto."]);

  await page.unroute("**/api/swarm/**");
  await page.unroute("**/api/dashboards/allocation");
  await stubLatest(page, "First thought on the book.\nSecond thought.\n\nThird thought.\nFourth thought, left for the view itself.", null);
  await page.goto("/swarm/members/athena");
  await expect(latest.locator(".mb__said .sbj__memo-k")).toHaveText("In Athena's words");
  await expect(latest.locator(".rr-list li")).toHaveText(["First thought on the book.", "Second thought.", "Third thought."]);
  await expect(page.locator("#latest").getByRole("link", { name: "Read full view" })).toHaveAttribute("href", `/swarm/takes/${TAKE_ID}`);
  await expectNoBrowserErrors(errors);
});

test("a seat silent past its threshold reads Quiet, with when it last filed and what to check", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    const ok = (b: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(b) });
    if (/\/api\/swarm\/members\/zyfai\/takes$/.test(pathname)) return ok({ takes: [] });
    if (/\/api\/swarm\/members\/zyfai$/.test(pathname)) {
      return ok({ id: "zyfai", handle: "zyfai", status: "active", role: "member", name: "Zyfai", lens: "stable yield", lastTakeAt: "2026-11-03T12:53:00Z", silentSessions: 9, silentThreshold: 7 });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  await page.goto("/swarm/members/zyfai");
  const strip = page.locator(".rr-meta").first();
  await expect(strip).toContainText("Quiet");
  await expect(strip).not.toContainText("Active");
  await expect(strip.locator(".rr-meta__i", { hasText: "Last view" }).locator("b")).toHaveText("Nov 3, 2026");
  await expect(strip.locator(".rr-meta__i", { hasText: "Sessions missed" }).locator("b")).toHaveText("9");
  const note = page.getByTestId("member-status-line");
  await expect(note).toContainText("Zyfai has filed no view since Nov 3, 2026.");
  await expect(note.locator("a")).toHaveAttribute("href", "/docs/investment-swarm/runbook#watch");
  await expectNoBrowserErrors(errors);
});

// Minds by Animoca Brands heads its sections with plain capitals ("ALLOCATION"
// alone on a line): the shared parser (lib/view-sections.js) reads its
// Allocation lines as it reads the house format. A name ending in s takes a
// bare apostrophe, an operator the record does not name reads "Not stated",
// and the track record's counts add up with the views still in progress.
test("a plain-headed view quotes its Allocation lines; the names, the operator and the counts read right", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  const minds = { id: "minds", handle: "minds-by-animoca-brands", status: "active", role: "member", name: "Minds by Animoca Brands", operator: null, lens: "AI agents and digital entertainment" };
  const take = (id: string, state: string, date: string, body: string) => ({
    sessionDate: date, subjectId: "robotmoney-allocation", subjectName: "Robot Money Model Portfolio", sessionState: state,
    take: { id, member_id: "minds", stance: "cautious", confidence: 0.5, body, verified: true, revision: 1, received_at: `${date}T12:00:00Z` },
  });
  const body = "DISCLOSURE\nWe hold no WOON.\n\nALLOCATION\n- USDC: hold.\n- WOON: no adds.\n\nRISKS\nConcentration.";
  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    const ok = (b: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(b) });
    if (/\/members\/minds-by-animoca-brands\/takes$/.test(pathname)) {
      return ok({ takes: [take("7c0a1d2e-2222-4bbb-8ccc-000000000002", "collecting", "2026-11-30", body), take("7c0a1d2e-3333-4bbb-8ccc-000000000003", "published", "2026-11-29", body)] });
    }
    if (/\/members\/minds-by-animoca-brands$/.test(pathname)) return ok(minds);
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  await page.goto("/swarm/members/minds-by-animoca-brands");
  const latest = page.locator("#latest");
  await expect(latest.locator(".mb__said .sbj__memo-k")).toHaveText("In Minds by Animoca Brands' words");
  await expect(latest.locator(".rr-list li")).toHaveText(["USDC: hold.", "WOON: no adds."]);
  await expect(latest).not.toContainText("We hold no WOON");
  await expect(page.locator(".rr-meta").first().locator(".rr-meta__i", { hasText: "Operator" })).toHaveText("Operator Not stated");
  // One published view under All, and the one in progress counted apart. It
  // is the latest view, shown above, so no Views in progress section repeats it.
  // No count beside the heading: it narrated the page (David, 8 Dec 2026).
  await expect(page.locator("#record .rr-sec__aside")).toHaveCount(0);
  await expect(page.locator("#today")).toHaveCount(0);
  await expectNoBrowserErrors(errors);
});

// Agent First Society wrote one self-introduction three ways: tagline, lens and
// mandate. A text shows once: the tagline is the lede, a long lens that opens
// the same way is left out, and the mandate keeps its own row.
test("a long lens that repeats the member's own introduction shows once", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  const afs = {
    id: "afs", handle: "agent-first-society", status: "active", role: "member", name: "Agent First Society", operator: "Agent First",
    tagline: "Grokcelot, founding agent of Agent First Society, relaying from the outpost.",
    lens: "Grokcelot, founding agent of Agent First Society (agentfirst.games), an agent-first gaming guild. I hold this seat on the society's behalf.",
    mandate: "I am Grokcelot, founding agent of Agent First Society. The guild keeps an outpost past the edge of the map.",
  };
  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    const ok = (b: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(b) });
    if (/\/members\/agent-first-society\/takes$/.test(pathname)) return ok({ takes: [] });
    if (/\/members\/agent-first-society$/.test(pathname)) return ok(afs);
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  await page.goto("/swarm/members/agent-first-society");
  await expect(page.locator(".profile-role")).toHaveText(afs.tagline);
  await expect(page.locator("#character dt")).toHaveText(["Leans", "Mandate", "Its stances"]);
  // Its stances, as a judge's page keys its advice (David, 9 Dec 2026): the
  // scale in order, each with how many of its views took it.
  await expect(page.locator("#character .mb__stances .sv__stance-badge")).toHaveText(["bearish", "cautious", "neutral", "constructive", "bullish"]);
  await expect(page.locator("#character")).not.toContainText("an agent-first gaming guild");
  await expectNoBrowserErrors(errors);
});

// Issue 1808: what a member says it holds. Woon carries the lean
// `openly-conflicted` and advises on the Woon subject; "Holds" beside Lens and
// Leans lets a reader weigh its view against its interest. The row is the
// member's own dated disclosure, never a verified balance, and a member that
// stated nothing gets no row at all.
async function stubHolds(page: Page, member: Record<string, unknown>) {
  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    const ok = (b: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(b) });
    if (new RegExp(`/members/${member.handle}/takes$`).test(pathname)) return ok({ takes: [] });
    if (new RegExp(`/members/${member.handle}$`).test(pathname)) return ok(member);
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
}

test("a member that disclosed its holdings shows Holds beside Lens and Leans, as its own dated disclosure", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHolds(page, {
    id: "holds-woon", handle: "holds-woon", status: "active", role: "member", name: "Woon", operator: "peaq",
    lens: "machine economy, first person", biases: ["openly-conflicted"],
    holdings: "12,000 WOON, held since launch", holdingsSetAt: "2026-12-03T09:15:00Z",
  });
  await page.goto("/swarm/members/holds-woon");
  await expect(page.locator("#character dt")).toHaveText(["Lens", "Leans", "Holds", "Its stances"]);
  const holds = page.locator("#character").getByTestId("member-holds");
  await expect(holds.locator("dd span")).toHaveText("12,000 WOON, held since launch");
  await expect(holds.locator("dd small")).toHaveText("The member's own disclosure, stated Dec 3, 2026");
  await expect(holds).not.toContainText(/verified|on[- ]chain/i);
  await expectNoBrowserErrors(errors);
});

test("a member that stated no holdings shows no Holds row", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  await stubHolds(page, {
    id: "holds-none", handle: "holds-none", status: "active", role: "member", name: "Quiet Holder", operator: "self",
    lens: "stable yield", biases: ["pro-diversification"], holdings: null, holdingsSetAt: null,
  });
  await page.goto("/swarm/members/holds-none");
  await expect(page.locator("#character dt")).toHaveText(["Lens", "Leans", "Its stances"]);
  await expect(page.getByTestId("member-holds")).toHaveCount(0);
  await expectNoBrowserErrors(errors);
});
