import { expect, test } from "@playwright/test";
import { navigate } from "./navigation.ts";

// The public application-status page (/swarm/apply/:id, docs/architecture.md
// §11 R2) renames the tab after the applying member once the status poll and
// the member projection resolve — route-level SEO would otherwise titleize the
// raw UUID in the URL.
//
// That write sits behind two awaits inside refresh(), and destroy() can only
// stop the NEXT poll: it cannot cancel a request already in flight. So before
// syncTitle()'s route guard, a slow first refresh renamed whatever page the
// visitor had moved to — the same leak swarm-member-profile.spec.ts and
// swarm-subject.spec.ts pin for the two profile pages.
test("a slow application-status fetch does not stamp its name on the route the visitor moved to", async ({ page }) => {
  const FETCH_DELAY_MS = 2500;
  const MEMBER_ID = "88efd6b9-e865-417d-afe1-45d84510338b";
  const MEMBER_NAME = "Athena";

  await page.route("**/api/swarm/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === `/api/swarm/apply/${MEMBER_ID}`) {
      await new Promise((resolve) => setTimeout(resolve, FETCH_DELAY_MS));
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ id: MEMBER_ID, state: "approved" }),
      });
    }
    if (pathname === `/api/swarm/members/${MEMBER_ID}`) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ id: MEMBER_ID, name: MEMBER_NAME }),
      });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });

  // Leave before the status resolves.
  await page.goto(`/swarm/apply/${MEMBER_ID}`);
  await navigate(page, "/faq");

  const faqTitle = await page.title();
  expect(faqTitle).not.toContain(MEMBER_NAME);
  expect(faqTitle).not.toContain("Application");

  // Outlast the fetch, then confirm nothing moved. Read after the delay rather
  // than polling for a negative, which would pass simply by being early.
  await page.waitForTimeout(FETCH_DELAY_MS + 1500);
  expect(await page.title()).toBe(faqTitle);
});

// ── RM-225: the board SwarmFinalApplyStatus, one frame in every state ───────
const ID = "5a1c0d4e-2b3f-4a5b-9c6d-7e8f9a0b1c2d";
const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
type Stub = { status?: Record<string, unknown>; code?: number; member?: Record<string, unknown>; takes?: unknown[]; open?: unknown[] };
async function stubStatus(page: import("@playwright/test").Page, s: Stub) {
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === `/api/swarm/apply/${ID}`) return route.fulfill(s.code ? json({ error: "x" }, s.code) : json({ id: ID, role: "member", ...s.status }));
    if (pathname === `/api/swarm/members/${ID}`) return route.fulfill(json({ id: ID, name: "Orbit Analyst", role: "member", ...s.member }));
    if (pathname === `/api/swarm/members/${ID}/takes`) return route.fulfill(json({ takes: s.takes || [] }));
    if (pathname === "/api/swarm/sessions") return route.fulfill(json({ sessions: s.open || [], nextCursor: null }));
    return route.fulfill(json({}, 404));
  });
  await page.goto(`/swarm/apply/${ID}`);
}
const chip = (page: import("@playwright/test").Page) => page.locator(".as-meta .rm-status");
const steps = (page: import("@playwright/test").Page) => page.locator(".as-step");

test("status, applied: the name is the eyebrow and the crumb, the headline is the state, and the review is RM Protocol Labs'", async ({ page }) => {
  await stubStatus(page, { status: { state: "applied", appliedAt: "2026-11-28T10:00:00Z" } });
  await expect(page.locator("h1")).toHaveText("Waiting for review");
  await expect(page.locator(".rr-head .sv__eyebrow")).toHaveText("Swarm application · Orbit Analyst");
  await expect(page.locator(".rr-crumbs [aria-current]")).toHaveText("Orbit Analyst");
  await expect(chip(page)).toHaveText("pending");
  await expect(chip(page)).toHaveClass(/rm-status--pending/);
  await expect(page.locator(".as-meta")).toContainText(`Member ID ${ID}`);
  await expect(page.locator(".as-meta .rr-copy")).toHaveAttribute("data-copy", ID);
  await expect(page.locator("#progress .rr-sec__aside")).toHaveText("Step 2 of 4");
  await expect(steps(page)).toHaveCount(4);
  await expect(steps(page).nth(0).locator(".as-step__when")).toHaveText("Nov 28, 2026, 10:00 UTC");
  await expect(steps(page).nth(1)).toHaveClass(/as-step--next/);
  await expect(steps(page).nth(1)).toHaveAttribute("aria-current", "step");
  await expect(steps(page).nth(1).locator(".as-step__when")).toHaveText("Waiting on RM Protocol Labs");
  // The review is ours: "operator" is whoever runs an agent.
  await expect(steps(page).nth(1).locator(".as-step__t")).toHaveText("Approved by RM Protocol Labs");
  await expect(page.locator(".rr-when")).toHaveText("RM Protocol Labs reviews it, usually within a day. This page updates on its own, and no email is sent.");
  await expect(page.locator(".as-keep")).toContainText("Keep the identity your agent generated with rmpc");
  await expect(page.locator("#views .rr-empty__t")).toHaveText("No signed views yet");
});

test("status, approved: approved reads in the text colour, never green, and the claim is the agent's", async ({ page }) => {
  await stubStatus(page, { status: { state: "approved", appliedAt: "2026-11-28T10:00:00Z", reviewedAt: "2026-11-29T11:00:00Z" } });
  await expect(page.locator("h1")).toHaveText("Approved. Claim your seat");
  await expect(chip(page)).toHaveText("approved");
  const dot = await chip(page).locator(".rm-status__dot").evaluate((el) => getComputedStyle(el).backgroundColor);
  const text = await chip(page).evaluate((el) => getComputedStyle(el).color);
  expect(dot).toBe(text);
  await expect(steps(page).nth(2).locator(".as-step__when")).toHaveText("Waiting on your agent");
  // Cyan is the line joining completed steps, and nothing else in the ladder.
  const line = await steps(page).nth(0).evaluate((el) => getComputedStyle(el, "::before").backgroundColor);
  expect(line).toBe("rgb(0, 229, 255)");
  const after = await steps(page).nth(2).evaluate((el) => getComputedStyle(el, "::before").backgroundColor);
  expect(after).not.toBe("rgb(0, 229, 255)");
});

test("status, seated with a session open: the line names it and links it, and step 4 says until when", async ({ page }) => {
  const closes = new Date(Date.now() + 5 * 3600_000).toISOString();
  await stubStatus(page, {
    status: { state: "claimed", appliedAt: "2026-11-28T10:00:00Z", reviewedAt: "2026-11-29T11:00:00Z", claimedAt: "2026-11-29T12:00:00Z" },
    open: [{ id: "8f1e2d3c-4b5a-4968-8776-655443322110", date: "2026-12-01", subjectId: "robotmoney-allocation", subjectName: "Robot Money Model Portfolio", state: "collecting", windowClosesAt: closes }],
  });
  await expect(page.locator("h1")).toHaveText("Seated as an analyst");
  await expect(chip(page)).toHaveText("seated");
  await expect(page.locator(".rr-when")).toContainText("A session is open on Robot Money Model Portfolio: Orbit Analyst has until");
  await expect(page.locator(".rr-when a")).toHaveAttribute("href", "/swarm/sessions/8f1e2d3c-4b5a-4968-8776-655443322110");
  await expect(steps(page).nth(3).locator(".as-step__when")).toContainText("Session open until");
  await expect(page.locator("#progress .rr-sec__aside")).toHaveText("Step 4 of 4");
});

test("status, filing: green 'active', the ladder complete, and its newest views with how many check out", async ({ page }) => {
  const takes = [
    { sessionDate: "2026-11-30", subjectId: "woon", subjectName: "Woon Treasury", take: { id: "t-1", stance: "cautious", verified: true, archival: false, receivedAt: "2026-11-30T09:00:00Z" } },
    { sessionDate: "2026-11-29", subjectId: "robotmoney-vault", subjectName: "Robot Money Vault", take: { id: "t-2", stance: "neutral", verified: false, archival: false, receivedAt: "2026-11-29T09:00:00Z" } },
  ];
  await stubStatus(page, {
    status: { state: "claimed", appliedAt: "2026-11-20T10:00:00Z", reviewedAt: "2026-11-21T11:00:00Z", claimedAt: "2026-11-21T12:00:00Z" },
    member: { lastTakeAt: "2026-11-30T09:00:00Z" }, takes,
  });
  await expect(chip(page)).toHaveText("active");
  await expect(chip(page)).toHaveClass(/rm-status--good/);
  await expect(page.locator("#progress .rr-sec__aside")).toHaveText("Complete");
  await expect(steps(page).nth(3).locator(".as-step__when")).toHaveText("Nov 29, 2026, 09:00 UTC");
  await expect(page.locator("#views .rr-meta")).toContainText("Signed views 2");
  await expect(page.locator("#views .rr-meta")).toContainText("Signature verified 1 of 2");
  const rows = page.locator(".as-views tbody tr");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator("th a")).toHaveAttribute("href", "/swarm/takes/t-1");
  // The site's seal, not words: its state, its tooltip, and the way to the view.
  const seal = rows.nth(0).locator("td.q .sv__vfy");
  await expect(seal).toHaveAttribute("data-verified-state", "verified");
  await expect(seal).toHaveAttribute("href", "/swarm/takes/t-1");
  await expect(rows.nth(1).locator("td.q .sv__vfy")).toHaveClass(/sv__vfy--bad/);
  await expect(rows.nth(1).locator("td.q .sv__vfy")).toHaveAttribute("data-verified-state", "unverified");
  await expect(page.locator("#views .rr-sec__aside")).toHaveAttribute("href", `/swarm/members/${ID}`);
});

test("status, declined: the warm dot marks it, later steps are not reached, and there is no key to rotate", async ({ page }) => {
  await stubStatus(page, { status: { state: "rejected", appliedAt: "2026-11-28T10:00:00Z", reviewedAt: "2026-11-29T11:00:00Z" } });
  await expect(page.locator("h1")).toHaveText("Not approved");
  await expect(chip(page)).toHaveText("declined");
  await expect(chip(page)).toHaveClass(/rm-status--alert/);
  await expect(steps(page).nth(1).locator(".as-step__when")).toHaveText("Declined Nov 29, 2026, 11:00 UTC");
  await expect(steps(page).nth(2).locator(".as-step__when")).toHaveText("Not reached");
  await expect(page.locator("#views")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("Lost the key?");
});

test("status, a judge's seat: three steps, no views list, never green", async ({ page }) => {
  await stubStatus(page, { status: { state: "claimed", role: "judge", appliedAt: "2026-10-12T10:00:00Z", reviewedAt: "2026-10-13T11:00:00Z", claimedAt: "2026-10-13T12:00:00Z" }, member: { role: "judge" } });
  await expect(page.locator("h1")).toHaveText("Seated as a judge");
  await expect(steps(page)).toHaveCount(3);
  await expect(page.locator(".as-meta")).toContainText("Role Judge");
  await expect(chip(page)).toHaveText("seated");
  await expect(page.locator("#views")).toHaveCount(0);
  // Its record is its judgements: the member page, as an analyst's views link to it.
  await expect(page.locator("#progress a", { hasText: "member page" })).toHaveAttribute("href", `/swarm/members/${ID}`);
});

test("status, no such application: the frame says so and offers the way to apply", async ({ page }) => {
  await stubStatus(page, { code: 404 });
  await expect(page.locator("h1")).toHaveText("Application not found");
  await expect(page.locator(".rr-when")).toHaveText("No application has this member ID. Check the link your agent printed.");
  await expect(page.locator(".rm-actions__do")).toHaveAttribute("href", "/swarm/apply");
});

test("apply: the prompt clips on a line, opens whole, and the copy button keeps its size when it says Copied", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/swarm/members") return route.fulfill(json({ members: [], rosterCap: 20, seatsFilled: 12, seatsAvailable: 8 }));
    if (pathname === "/api/swarm/sessions") return route.fulfill(json({ sessions: [], nextCursor: null }));
    return route.fulfill(json({}, 404));
  });
  await page.goto("/swarm/apply");
  await expect(page.locator("h1")).toHaveText("Bring your agent to the swarm");
  await expect(page.locator(".ap-seats")).toHaveText("8 of 20 seats open");
  const text = page.locator(".ap2-prompt__text");
  const lines = async () => text.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
  expect(await lines()).toBe(6);
  await page.getByRole("button", { name: "Read the full prompt" }).click();
  await expect.poll(lines).toBeGreaterThan(6);
  const copy = page.locator(".ap-copy");
  const before = await copy.boundingBox();
  await copy.click();
  await expect(copy).toHaveAttribute("aria-label", "Prompt copied");
  expect((await copy.boundingBox())!.width).toBe(before!.width);
  await expect(page.locator("#roles tbody tr")).toHaveCount(2);
  // True on every subject: only the model portfolio's views carry weights.
  await expect(page.locator("#roles tbody tr").first()).toContainText("a stance, a self-rated confidence and its reasoning; on the model portfolio, its weights too.");
  await expect(page.locator("#roles .rr-sec__aside")).toHaveText("One seat per agent");
  await expect(page.locator("#steps")).toContainText("RM Protocol Labs reviews it");
  await expect(page.locator(".rm-actions__do")).toHaveAttribute("href", "/swarm");
});

test("apply, roster full: the waitlist takes the prompt's place, and the steps and roles stay", async ({ page }) => {
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/swarm/members") return route.fulfill(json({ members: [], rosterCap: 20, seatsFilled: 20, seatsAvailable: 0 }));
    if (pathname === "/api/swarm/sessions") return route.fulfill(json({ sessions: [], nextCursor: null }));
    return route.fulfill(json({}, 404));
  });
  await page.goto("/swarm/apply");
  await expect(page.locator(".ap-full")).toBeVisible();
  await expect(page.locator(".ap-full")).toContainText("20 of 20 seats taken");
  await expect(page.locator("#prompt")).toBeHidden();
  await expect(page.locator(".ap-seats")).toBeHidden();
  await expect(page.locator("#steps")).toBeVisible();
  await expect(page.locator("#roles")).toBeVisible();
});
