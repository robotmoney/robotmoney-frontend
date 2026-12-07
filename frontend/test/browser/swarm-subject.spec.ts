import { expect, test } from "@playwright/test";
import { navigate } from "./navigation.ts";

// RM-224 rebuilt the subject template (views/subject.js, subjectPage). Its
// specs are in swarm-subject-page.spec.ts, and robotmoney-allocation's own
// page is in swarm-subject-allocation.spec.ts. What stays here: two
// route-level behaviours every subject shares.

// The same late-write leak swarm-member-profile.spec.ts pins for the member
// page. The subject page's init() renames the tab after the subject once the fetch
// resolves, and that fetch is not cancelled when the router tears the view
// down — so before the route guard, a slow response stamped a subject's name
// onto whatever page the visitor had moved to.
test("a slow subject fetch does not stamp its name on the route the visitor moved to", async ({ page }) => {
  const FETCH_DELAY_MS = 2500;
  const SUBJECT_NAME = "Woon";

  await page.route("**/api/swarm/**", async (route) => {
    if (/\/api\/swarm\/subjects\/woon$/.test(new URL(route.request().url()).pathname)) {
      await new Promise((resolve) => setTimeout(resolve, FETCH_DELAY_MS));
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ id: "woon", name: SUBJECT_NAME, thesis_blurb: "" }),
      });
    }
    return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });

  // Leave before the subject resolves.
  await page.goto("/swarm/subjects/woon");
  await navigate(page, "/faq");

  const faqTitle = await page.title();
  expect(faqTitle).not.toContain(SUBJECT_NAME);

  // Outlast the fetch, then confirm nothing moved. Read after the delay rather
  // than polling for a negative, which would pass simply by being early.
  await page.waitForTimeout(FETCH_DELAY_MS + 1500);
  expect(await page.title()).toBe(faqTitle);
});

// The archive fallback was keyed on the REQUEST failing. This route answers
// 200 with a `null` body for an id it does not have, so the promise resolved,
// camelSubject(null) returned null, and the fallback never ran: the page read
// "Subject not found" for every subject absent from the database, with the
// checked-in manifest describing it one fetch away. That is the whole local
// demo stack, where /swarm/subjects/robotmoney-allocation was unreachable.
test("a subject the API answers 200 null for still renders from the archive", async ({ page }) => {
  await page.route("**/api/swarm/subjects/woon", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "null" }));
  // Everything else fails, so only the null-body path is under test here.
  await page.route(/\/api\/swarm\/(?!subjects\/woon$).*/, (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: "{}" }));

  await page.goto("/index.html");
  await navigate(page, "/swarm/subjects/woon");

  // The archive manifest's own name, which is how we know the render came
  // from it and not from the (null) API answer.
  await expect(page.locator(".sv__detail-title")).toHaveText("Woon Treasury");
  await expect(page.locator(".sv__error")).toHaveCount(0);
});
