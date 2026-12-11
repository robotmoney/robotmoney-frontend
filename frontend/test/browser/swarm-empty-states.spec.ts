import { expect, test, type Page } from "@playwright/test";

// Every chart and table on the swarm pages keeps its frame when it has
// nothing to show, and states what is not there in one line (RM-121): a table
// keeps its head and gets one row, a ring is its bare track with the line in
// its centre, and a list of cards keeps a frame of its size. A chart keeps a
// frame of its size with the shared empty chart (.rm-nodata): its ghost, the
// state ("No data yet", "Not enough data yet"), then the fact.
//
// The API is stubbed so each page is reached with nothing in it. The subject,
// session and member used here are not in the shipped archive, which the
// archived four fall back to when the API has nothing for them.

const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
const notFound = { status: 404, contentType: "application/json", body: JSON.stringify({ error: "not_found" }) };

async function stub(page: Page, routes: Record<string, unknown>): Promise<void> {
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    return pathname in routes ? route.fulfill(json(routes[pathname])) : route.fulfill(notFound);
  });
}

const emptyRow = (page: Page, section: string) => page.locator(`${section} .rr-table__empty`);
const emptyRing = (page: Page, section: string) => page.locator(`${section} .rr-ring--empty figcaption`);

test("the swarm with no members and no session keeps every table and the model frame, each saying what is missing", async ({ page }) => {
  await stub(page, {
    "/api/swarm/members": { members: [], rosterCap: 10, seatsFilled: 0, seatsAvailable: 10 },
    "/api/swarm/sessions": { sessions: [], nextCursor: null, nextSessionAt: null },
  });
  await page.goto("/swarm");

  await expect(emptyRow(page, "#members")).toHaveText("No analysts yet");
  // The model portfolio keeps its frame and states the fact (.rm-nodata).
  await expect(page.locator("#model .rm-nodata__h")).toHaveText("No data yet");
  await expect(page.locator("#model .rr-empty__t")).toHaveText("The model portfolio has no published session yet.");
  await expect(emptyRow(page, "#history")).toHaveText("No session published yet");
  // The heads stay, so a reader sees what each table will hold.
  await expect(page.locator("#history thead th").first()).toHaveText("Session");
  // With nothing published there is no "Every session" to go to.
  await expect(page.locator("#history .mpf__more")).toHaveCount(0);
  // The books section is for portfolios besides the model one; with the
  // Model Portfolio the only subject listed (7 Dec) it stands down.
  await expect(page.locator("#portfolios")).toHaveCount(0);
});

test("a subject with no session and no book keeps its rings, its chart frame and its history, each saying what is missing", async ({ page }) => {
  await stub(page, {
    "/api/swarm/subjects/empty-co": {
      id: "empty-co", status: "active", name: "Empty Co Treasury", operator: "empty-co", source: { type: "rpc" },
      recommendationType: "position_actions", wallets: [{ chain: "base", label: "main", address: "0x1111111111111111111111111111111111111111" }],
    },
    "/api/swarm/sessions": { sessions: [], nextCursor: null, nextSessionAt: null },
    "/api/swarm/subjects/empty-co/snapshots": { snapshots: [] },
    "/api/swarm/members": { members: [] },
  });
  await page.goto("/swarm/subjects/empty-co");

  // A portfolio's recommendation is words (David, 4 Dec): its empty state is
  // the recommendation card saying there is none yet, not a ring.
  await expect(page.locator("#latest .sbj__wait-k")).toHaveText("No recommendation yet");
  await expect(emptyRing(page, "#holdings")).toHaveText("No data yet");
  await expect(page.locator("#holdings .rr-prose")).toHaveText("The wallets have not been read yet.");
  // The chart keeps its frame, once.
  await expect(page.locator("#holdings .rr-area .rm-nodata")).toHaveCount(1);
  await expect(page.locator("#history .rr-note")).toHaveText("No sessions yet.");
});

test("a book read once draws the chart's frame, saying a line needs another reading", async ({ page }) => {
  const today = new Date().toISOString().slice(0, 10);
  await stub(page, {
    "/api/swarm/subjects/empty-co": {
      id: "empty-co", status: "active", name: "Empty Co Treasury", operator: "empty-co", source: { type: "rpc" }, recommendationType: "position_actions",
    },
    "/api/swarm/sessions": { sessions: [], nextCursor: null, nextSessionAt: null },
    "/api/swarm/subjects/empty-co/snapshots": {
      snapshots: [{ id: "s1", subjectId: "empty-co", date: today, totalValueUsd: 1000, positions: [{ token: "USDC", chain: "base", balance: 1000, price_usd: 1, value_usd: 1000 }] }],
    },
    "/api/swarm/members": { members: [] },
  });
  await page.goto("/swarm/subjects/empty-co");

  await expect(page.locator("#holdings .sbj__hold tbody tr")).toHaveCount(1);
  await expect(page.locator("#holdings .rr-area .rm-nodata__h")).toHaveText("Not enough data yet");
  // The title alone: one reading needs no fact under it.
  await expect(page.locator("#holdings .rr-area .rr-empty__t")).toHaveCount(0);
  await expect(page.locator("#holdings .rr-area .rr-area__head")).toContainText("Over time");
});

test("a session whose window just opened keeps the outcome and the views table's frame", async ({ page }) => {
  const closes = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
  await stub(page, {
    "/api/swarm/sessions/2026-09-19/empty-co": {
      session: { id: "2026-09-19-empty-co", date: "2026-09-19", subject_id: "empty-co", subject_name: "Empty Co Treasury", state: "collecting", window_closes_at: closes, swarm_recommendation: null },
      takes: [],
    },
    "/api/swarm/members": { members: [{ id: "athena", status: "active", name: "Athena" }] },
  });
  await page.goto("/swarm/2026-09-19/empty-co");

  await expect(page.locator("#outcome .rr-profile__lens")).toHaveText("Not published yet");
  // The views table keeps its head and says what is missing; the header
  // counts the seats (never naming them: #1802).
  await expect(page.locator("#takes .sn__views thead th").first()).toHaveText("Analyst");
  await expect(page.locator("#takes .rr-table__empty .rr-empty__t")).toHaveText("No signed views filed yet");
  await expect(page.locator("#takes .rr-table__empty")).toHaveText("No signed views filed yet");
  await expect(page.locator(".rr-meta").first().locator(".rr-meta__i").filter({ hasText: /^\s*Signed views/ }).locator("b")).toHaveText("0/1");
});

test("a member with no take keeps the track record's frame", async ({ page }) => {
  await stub(page, {
    "/api/swarm/members/newbie": { id: "newbie", handle: "newbie", status: "active", name: "Newbie", lens: "yield" },
    "/api/swarm/members/newbie/takes": { takes: [] },
  });
  await page.goto("/swarm/members/newbie");

  await expect(page.locator("#record .rr-empty__t")).toHaveText("No views yet");
  // The latest view keeps its frame and says why it is empty (.rm-nodata).
  // One line, short (David, 8 Dec 2026).
  await expect(page.locator("#latest .rm-nodata__h")).toHaveText("No views yet");
  await expect(page.locator("#latest .rr-empty__t")).toHaveCount(0);
});
