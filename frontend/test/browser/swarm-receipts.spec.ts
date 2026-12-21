import { expect, test } from "./no-object-object.ts";
import { isListedSubject } from "../../public/assets/js/app/lib/allocation-subject.js";

// The badge (frontend/public/views/swarm/{session,member,take}.html) is a
// drawn mark, a one-word label, and an explanatory line shown on hover/focus.
// On the member view it sits in the shared take card (.rr-take), and on the
// session view beside the analyst's name in its row (.sn__views); either way
// the seal is itself the link to the take's rendered receipt, so the permalink
// assertions below target the seal's href.
//
// Its text is therefore NOT a safe discriminator, and the original hazard this
// file guards against got worse rather than better: the old pair was
// `✓ verified` / `✕ not verified`, and the current pair is `verified` /
// `unverified` — which still contains "verified" as a substring. So assert the
// machine-readable state instead, plus the negative class directly, and a take
// that rendered as NOT verified can never satisfy a "verified" assertion.
async function expectPositiveBadge(badge: ReturnType<import("@playwright/test").Page["locator"]>) {
  await expect(badge).toHaveAttribute("data-verified-state", "verified");
  await expect(badge).not.toHaveClass(/sv__vfy--bad/);
}

async function expectNegativeBadge(badge: ReturnType<import("@playwright/test").Page["locator"]>) {
  await expect(badge).toHaveAttribute("data-verified-state", "unverified");
  await expect(badge).toHaveClass(/sv__vfy--bad/);
}

test("public swarm take shows an exact verified badge on the session view, member view, and rendered receipt permalink", async ({
  page,
  request,
}) => {
  // ?state=published (issue #243): the default list response is now a light,
  // paginated (20-most-recent, ANY state) projection — on a long-running smoke
  // stack the newest 20 sessions across every state could easily contain fewer
  // than 2 published ones, even though plenty of published history exists.
  // Ask the server to filter to `published` directly instead of relying on
  // client-side filtering of an unfiltered top-20 page.
  const sessionsResponse = await request.get("/api/swarm/sessions?state=published&limit=50");
  expect(sessionsResponse.ok(), "swarm sessions API must be available").toBe(true);
  const sessions = (await sessionsResponse.json()).sessions ?? [];

  let selected: { session: any; take: any } | null = null;
  for (const session of sessions.filter(
    // Match the member-profile view's own eligibility filter (recentTakes() only
    // considers `state === "published"` sessions).
    // (state === "published" is now also enforced server-side above.)
    // A listed subject (the Model Portfolio) first, when there is one: member
    // pages show only those since 7 Dec (RM-225). The smoke stack seeds Woon.
    (candidate: any) => String(candidate.date) >= "2026-07-01" && candidate.state === "published",
  ).sort((a: any, b: any) => Number(isListedSubject(b.subjectId)) - Number(isListedSubject(a.subjectId)))) {
    // By the session's own id: the scheduler opens a subject's next epoch the
    // moment the last one settles, so `date/subject` resolves to that day's
    // LATEST session, which is the open epoch with no takes.
    const detailResponse = await request.get(`/api/swarm/sessions/${encodeURIComponent(session.id)}`);
    expect(detailResponse.ok(), `session read failed for ${session.id} (${session.date}/${session.subjectId})`).toBe(true);
    const detail = await detailResponse.json();
    const take = (detail.takes ?? []).find((candidate: any) => candidate.verified === true);
    if (take) {
      selected = { session, take };
      break;
    }
  }
  expect(selected, "live stack must expose at least one server-verified API take on a published session").not.toBeNull();

  const { session, take } = selected!;

  // 1. Public session view: a verified view carries no seal in its row (David,
  // 11 Dec 2026: only a signature that failed is marked), so it is never
  // rendered as unverified; its row reads it through Read view.
  await page.goto(`/swarm/sessions/${encodeURIComponent(session.id)}`);
  const viewLink = page.locator(`.sn__views a[data-take-permalink][href="/swarm/takes/${take.id}"]`);
  await expect(viewLink).toBeVisible();
  await expect(page.locator(`[data-verified-badge][data-take-id="${take.id}"]`)).toHaveCount(0);

  // 2. Public member view (RM-225): a Model Portfolio take is a row of the
  // analyst's record, linked to its receipt, and only an unverified one is
  // marked ("not verified"). Any other subject's take is not listed there.
  await page.goto(`/swarm/members/${encodeURIComponent(take.memberId)}`);
  await expect(page.locator("#record")).toBeVisible();
  const memberLink = page.locator(`#record a[href="/swarm/takes/${take.id}"]`);
  if (isListedSubject(session.subjectId)) {
    await expect(memberLink).toBeVisible();
    const memberRow = page.locator("#record tbody tr").filter({ has: memberLink });
    await expect(memberRow.locator(".mb__unv")).toHaveCount(0);
  } else {
    await expect(memberLink).toHaveCount(0);
  }

  // 3. Per-take permalink: the row's Read view (it opens a new tab) lands on a
  // real rendered page (not raw JSON), exact positive badge text in its
  // Signature section, no negative class.
  await page.goto(`/swarm/takes/${take.id}`);
  await expect(page.locator("[data-swarm-take-receipt]")).toBeVisible();
  const receiptBadge = page.locator("[data-swarm-take-receipt] [data-verified-badge]");
  await expectPositiveBadge(receiptBadge);
  await expect(page.locator("body")).not.toContainText('"take":');
});

test("public session view renders an unverified/tampered take as NOT verified", async ({ page }) => {
  // The Postgres read-time tamper case is covered by backend/tests/swarm.test.ts
  // (mutating a stored payload after insert and asserting verified===false on
  // read). This case exercises the OTHER half of the Behaviour contract: that the
  // public session view actually renders whatever verified value the API returns
  // as the negative state, rather than defaulting to "verified" or matching the
  // negative label via loose substring assertions.
  const date = "2026-07-22";
  const subjectId = "e2e-tampered-fixture";
  const tamperedTakeId = "e2e-tampered-take-fixture";

  await page.route(`**/api/swarm/sessions/${date}/${subjectId}`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        session: {
          date,
          subjectId,
          subjectName: "Tampered Fixture Subject",
          state: "published",
        },
        takes: [
          {
            id: tamperedTakeId,
            memberId: "athena",
            memberName: "Athena",
            stance: "neutral",
            confidence: 0.5,
            body: "This take's stored payload no longer matches its signature.",
            verified: false,
          },
        ],
      }),
    }),
  );

  await page.goto(`/swarm/${date}/${subjectId}`);
  const badge = page.locator(`[data-verified-badge][data-take-id="${tamperedTakeId}"]`);
  await expectNegativeBadge(badge);
});

// A signed view's proposed weights are drawn on its own page (David, 8 Dec
// 2026: one mix is a ring beside its table). With no brief to set them
// against, as here where no session could be read, the view's weights still
// show, alone: the ring, and the table with no Current or Difference column,
// each sleeve named with its weight.
test("a signed view with no brief to set its weights against draws them alone", async ({ page }) => {
  const takeId = "0d4f3a8e-5b8f-4c1e-9d1a-6f2b3c4d5e6f";
  const take = {
    id: takeId, memberId: "athena", memberName: "Athena", stance: "cautious", confidence: 0.74, verified: true, revision: 1,
    receivedAt: "2026-09-18T07:09:00Z",
    body: "**ALLOCATION**\n- Proposed: Conservative DeFi Yield 91%, Agent Tokens 2%, Protocol Tokens 2%, Real World Assets 5%.",
    weights: [
      { bucket: "conservative_defi_yield", weight: 0.91 }, { bucket: "agent_tokens", weight: 0.02 },
      { bucket: "protocol_tokens", weight: 0.02 }, { bucket: "real_world_assets", weight: 0.05 },
    ],
  };
  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === `/api/swarm/takes/${takeId}`) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ take, signer: { id: "athena", name: "Athena" }, memo: null }) });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });

  await page.goto(`/swarm/takes/${takeId}`);
  const section = page.locator("#mix");
  await expect(section.locator(".rr-ring circle[data-sleeve]")).toHaveCount(4);
  await expect(section.locator(".rr-ring figcaption")).toHaveText(/^100%\s*Athena$/);
  const weights = section.locator(".tk__weights");
  await expect(weights.locator("thead th")).toHaveText([/^Sleeve$/, /^Analyst recommendation/]);
  await expect(weights.locator("thead th").nth(1).locator(".rm-tip__bub")).toHaveText("The weights Athena filed in this signed view.");
  const rows = weights.locator("tbody tr");
  await expect(rows.locator("th")).toHaveText(["Risk-off assets", "Small Cap Tokens", "Crypto", "US equities"]);
  await expect(rows.locator("td.q")).toHaveText(["91.0%", "2.0%", "2.0%", "5.0%"]);
});

// A still-collecting session serves another analyst's final take sealed (issue
// 1921): who filed it and when, no signature and no content. Its receipt says
// it is sealed until the window closes, never that its signature failed, and
// draws none of the content it does not have (issue 1929).
test("a sealed take's receipt reads sealed until the window closes, never not verified", async ({ page }) => {
  const takeId = "6a1e2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b";
  const take = { id: takeId, memberId: "athena", memberName: "Athena", revision: 1, receivedAt: "2026-12-20T09:15:00Z", sealed: true };
  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === `/api/swarm/takes/${takeId}`) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ take, signer: { id: "athena", name: "Athena" }, memo: null, supersededBy: null }) });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });

  await page.goto(`/swarm/takes/${takeId}`);
  const receipt = page.locator("[data-swarm-take-receipt]");
  const badge = receipt.locator("[data-verified-badge]");
  await expect(badge).toHaveAttribute("data-verified-state", "sealed");
  await expect(badge).not.toHaveClass(/sv__vfy--bad/);
  await expect(receipt.locator("#signature")).toContainText("Sealed until the session's window closes");
  await expect(receipt).not.toContainText("The signature does not match");
  await expect(receipt.locator("#why, #landed, #reasons, #mix, #read")).toHaveCount(0);
});

// The regression guard beside it: a take that is not sealed and whose
// signature fails still reads unverified on its receipt, with the line.
test("an unsealed take whose signature fails reads not verified on its receipt", async ({ page }) => {
  const takeId = "7b2f3c4d-5e6f-4071-9b8c-0d1e2f3a4b5c";
  const take = {
    id: takeId, memberId: "athena", memberName: "Athena", stance: "neutral", confidence: 0.5, verified: false, revision: 1,
    receivedAt: "2026-12-20T09:15:00Z", body: "This take's stored payload no longer matches its signature.",
  };
  await page.route("**/api/swarm/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === `/api/swarm/takes/${takeId}`) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ take, signer: { id: "athena", name: "Athena" }, memo: null, supersededBy: null }) });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });

  await page.goto(`/swarm/takes/${takeId}`);
  const receipt = page.locator("[data-swarm-take-receipt]");
  await expectNegativeBadge(receipt.locator("[data-verified-badge]"));
  await expect(receipt.locator("#signature")).toContainText("The signature does not match this analyst's key.");
  await expect(receipt).not.toContainText("Sealed until the session's window closes");
});
