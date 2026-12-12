import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { mockVendorScripts } from "./vendor-scripts.ts";

const ADMIN_PASSWORD = "smoke-password";
const WEBAUTHN_BROWSER_URL = "**/assets/js/vendor/simplewebauthn-browser-13.3.0.umd.min.js";

// These are deterministic unit-level UI tests. The required live suite uses a
// Chromium virtual authenticator against the un-intercepted pinned artifact.
async function mockWebAuthnBrowser(page: Page): Promise<void> {
  await page.route(WEBAUTHN_BROWSER_URL, (route) => route.fulfill({
    contentType: "application/javascript",
    body: `
      const calls = window.__rmWebAuthnCalls ||= [];
      window.SimpleWebAuthnBrowser = {
        async startRegistration({ optionsJSON }) {
          calls.push({ kind: "registration", options: optionsJSON });
          return {
            id: "browser-registration-credential",
            rawId: "browser-registration-credential",
            type: "public-key",
            response: { clientDataJSON: "registration-client-data", attestationObject: "browser-attestation" },
          };
        },
        async startAuthentication({ optionsJSON }) {
          calls.push({ kind: "authentication", options: optionsJSON });
          return {
            id: "browser-authentication-credential",
            rawId: "browser-authentication-credential",
            type: "public-key",
            response: {
              clientDataJSON: "authentication-client-data",
              authenticatorData: "browser-authenticator-data",
              signature: "browser-signature",
              userHandle: null,
            },
          };
        },
      };
    `,
  }));
}

// ── Fixture payloads for the mocked admin API (issue #157 / docs/plan-admin-
// surface.md §6.3). The real backend routes are delivered by issue #155; these
// browser tests exercise the frontend contract entirely against page.route
// mocks per the issue's own test-plan instruction, never a live backend. ──────

const OVERVIEW_FIXTURE = {
  queueCounts: { pending: 2, running: 1, succeeded: 40, failed: 1, dead: 1, cancelled: 0 },
  alerts: [
    { level: "dead", source: "queue", message: "1 job is dead and needs a manual retry." },
    { level: "stale", source: "research:late-cycle-signals", message: "late-cycle-signals is 3 days stale." },
  ],
  enabledAnalyticsSchedules: [
    { id: 1, kind: "regime.classify", cron: "30 22 * * *", nextRunAt: "2026-07-16T22:30:00.000Z" },
    { id: 2, kind: "research.refresh", cron: "0 23 * * *", nextRunAt: "2026-07-16T23:00:00.000Z" },
  ],
};

const EMPTY_OVERVIEW = { queueCounts: {}, alerts: [], enabledAnalyticsSchedules: [] };

// vendorScripts CDN interception is shared with admin-live.spec.ts (issue
// #185) via ./vendor-scripts.ts — mockAdminApi (issue #157) below re-lists
// the same URL→file pairs inline for its own single
// page.route("**/api/admin/**") catch-all matcher.
const vendorScripts = {
  "https://cdn.jsdelivr.net/npm/alpinejs@3.14.9/dist/cdn.min.js":
    "node_modules/alpinejs/dist/cdn.min.js",
  "https://cdn.jsdelivr.net/npm/chart.js@4.5.1/dist/chart.umd.min.js":
    "node_modules/chart.js/dist/chart.umd.min.js",
  "https://cdn.jsdelivr.net/npm/p5@1.11.2/lib/p5.min.js":
    "node_modules/p5/lib/p5.min.js",
};

// ── Queue dashboard fixtures (unchanged surface — /admin) ───────────────────

const JOBS_FIXTURE = {
  jobs: [
    { id: 42, kind: "research.refresh", status: "succeeded", priority: 0, attempts: 1, max_attempts: 5,
      run_after: "2026-07-13T20:00:00.000Z", locked_at: null, locked_by: null, last_error: null,
      created_at: "2026-07-13T19:59:00.000Z", updated_at: "2026-07-13T20:01:00.000Z" },
    { id: 41, kind: "regime.classify", status: "dead", priority: 0, attempts: 5, max_attempts: 5,
      run_after: "2026-07-13T19:50:00.000Z", locked_at: null, locked_by: null, last_error: "boom: upstream 500",
      created_at: "2026-07-13T19:40:00.000Z", updated_at: "2026-07-13T19:55:00.000Z" },
  ],
  schedules: [
    { id: 1, kind: "research.refresh", cron: "0 23 * * *", timezone: "UTC", enabled: true,
      last_enqueued_at: "2026-07-13T23:00:00.000Z", next_run_at: "2026-07-14T23:00:00.000Z" },
  ],
  summary: { byStatus: { succeeded: 1, dead: 1 }, byKind: { "research.refresh": 1, "regime.classify": 1 } },
};

const JOB_DETAIL_42 = {
  job: JOBS_FIXTURE.jobs[0],
  runs: [
    { id: 900, job_id: 42, kind: "research.refresh", started_at: "2026-07-13T20:00:00.000Z",
      finished_at: "2026-07-13T20:01:00.000Z", status: "succeeded", error: null,
      output: { ran: true, note: "analytics ok", signals: 7 } },
  ],
};

// A "dead" job — the only status the Retry control may act on. Its last_error
// text embeds markup that must never be interpreted as HTML by the view.
const JOB_DETAIL_41 = {
  job: JOBS_FIXTURE.jobs[1],
  runs: [
    { id: 899, job_id: 41, kind: "regime.classify", started_at: "2026-07-13T19:50:00.000Z",
      finished_at: "2026-07-13T19:52:00.000Z", status: "failed",
      error: "upstream 500: <img src=x onerror=alert(1)>", output: null },
  ],
};

const RUNS_FIXTURE = { runs: [...JOB_DETAIL_42.runs, ...JOB_DETAIL_41.runs] };

const RESEARCH_RUNS_FIXTURE = {
  items: [
    { id: "run-1", jobId: 42, jobKind: "research.refresh", attempt: 1, sourceMode: "live",
      asof: "2026-07-13", tools: ["channel-divergence", "late-cycle-signals"], currentStage: "report",
      status: "warning", warningCount: 1, startedAt: "2026-07-13T23:00:00.000Z", finishedAt: "2026-07-13T23:02:00.000Z" },
    { id: "run-2", jobId: 39, jobKind: "regime.classify", attempt: 1, sourceMode: "live",
      asof: "2026-07-13", tools: ["regime"], currentStage: "report",
      status: "succeeded", warningCount: 0, startedAt: "2026-07-13T22:30:00.000Z", finishedAt: "2026-07-13T22:31:00.000Z" },
  ],
  nextCursor: null,
};

const RESEARCH_RUN_DETAIL = {
  run: RESEARCH_RUNS_FIXTURE.items[1], // the regime run → publicReportHref = /regime
  stages: [
    { id: 1, toolId: "regime", stage: "access", sequence: 1, status: "succeeded",
      startedAt: "2026-07-13T22:30:00.000Z", summary: { sourceMode: "live", floorRows: 120 } },
    { id: 2, toolId: "regime", stage: "extract", sequence: 2, status: "succeeded",
      startedAt: "2026-07-13T22:30:05.000Z", summary: { fetched: 12, firstDate: "2020-01-01", lastDate: "2026-07-13" } },
    { id: 3, toolId: "regime", stage: "transform", sequence: 3, status: "warning",
      startedAt: "2026-07-13T22:30:10.000Z",
      // Embedded markup-shaped text — must render as inert text, never as a
      // real <script> element (issue #157 AC6).
      summary: { note: "<script>alert(1)</script> forward-filled 2 points" } },
    { id: 4, toolId: "regime", stage: "analyze", sequence: 4, status: "succeeded",
      startedAt: "2026-07-13T22:30:15.000Z", summary: { methodology: "v3", checksum: "abc123" } },
    { id: 5, toolId: "regime", stage: "store", sequence: 5, status: "succeeded",
      startedAt: "2026-07-13T22:30:20.000Z", summary: { table: "regime_snapshots", upserted: 1 } },
    { id: 6, toolId: "regime", stage: "report", sequence: 6, status: "failed",
      startedAt: "2026-07-13T22:30:25.000Z", error: "public route mismatch: checksum drift" },
  ],
  artifacts: [
    { id: 10, toolId: "regime", kind: "raw-series", artifactKey: "ism-pmi", checksum: "chk1",
      rowCount: 12, firstDate: "2026-06-01", lastDate: "2026-07-13", preview: [{ date: "2026-07-13", value: 48.7 }] },
  ],
};

function jsonReply(body: unknown, status = 200) {
  return { status, contentType: "application/json", body: JSON.stringify(body) };
}

/** Records every X-Admin-Token header seen and every request path hit, and
 * answers the mocked admin API from the fixtures above. A single catch-all
 * matcher (rather than several overlapping page.route patterns) avoids the
 * registration-order footgun the old single-table test had to work around. */
function mockAdminApi(page: Page, overrides: { overview?: unknown; jobRetryStatus?: number } = {}) {
  const seenTokens: string[] = [];
  const requestedPaths: string[] = [];

  for (const [url, file] of Object.entries(vendorScripts)) {
    page.route(url, (route) => route.fulfill({ path: join(process.cwd(), file), contentType: "application/javascript" }));
  }

  page.route("**/api/admin/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    const method = req.method();
    // The claim probe is unauthenticated; do not assert its X-Admin-Token presence.
    if (p !== "/api/admin/is-claimed") {
      seenTokens.push(req.headers()["x-admin-token"] ?? "");
    }
    requestedPaths.push(`${method} ${p}${url.search}`);

    if (method === "GET" && p === "/api/admin/is-claimed") return route.fulfill(jsonReply({ claimed: true }));
    if (method === "POST" && p === "/api/admin/auth") return route.fulfill(jsonReply({ ok: true }));
    if (method === "GET" && p === "/api/admin/overview") {
      return route.fulfill(jsonReply(overrides.overview ?? OVERVIEW_FIXTURE));
    }
    if (method === "GET" && p === "/api/admin/jobs") return route.fulfill(jsonReply(JOBS_FIXTURE));
    if (method === "POST" && /^\/api\/admin\/jobs\/\d+\/retry$/.test(p)) {
      return route.fulfill(jsonReply({ jobId: 777, auditRequestId: "aud-retry-1", existing: false }, overrides.jobRetryStatus ?? 202));
    }
    if (method === "GET" && /^\/api\/admin\/jobs\/\d+$/.test(p)) {
      const id = p.split("/").pop();
      return route.fulfill(jsonReply(id === "41" ? JOB_DETAIL_41 : JOB_DETAIL_42));
    }
    if (method === "GET" && p === "/api/admin/runs") return route.fulfill(jsonReply(RUNS_FIXTURE));
    if (method === "POST" && p === "/api/admin/research/rerun") {
      return route.fulfill(jsonReply({ jobId: 888, auditRequestId: "aud-rerun-1", existing: false }, 202));
    }
    if (method === "GET" && p === "/api/admin/research/runs") return route.fulfill(jsonReply(RESEARCH_RUNS_FIXTURE));
    if (method === "GET" && /^\/api\/admin\/research\/runs\/[^/]+$/.test(p)) {
      return route.fulfill(jsonReply(RESEARCH_RUN_DETAIL));
    }
    // Audit (issue #155) is exercised by admin-surface.spec.ts's dedicated
    // tests; mocked here too so a stray loadAudit() (e.g. via goSection)
    // never 403s and logs this suite's dashboard back out mid-test.
    if (method === "GET" && p === "/api/admin/audit") return route.fulfill(jsonReply({ items: [], nextCursor: null }));
    return route.fulfill(jsonReply({ error: `no mock for ${method} ${p}` }, 404));
  });

  return { seenTokens, requestedPaths };
}

async function login(page: Page): Promise<void> {
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page.locator("table.adm-table").first()).not.toBeVisible();

  // Submit a password → POST /api/admin/auth (mocked ok) → dashboard loads.
  // Target by accessible name, not the shared .adm-input class — issue #155
  // added several more .adm-input filter fields (queue/audit) to the dashboard.
  await page.getByLabel("Admin password").fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator(".adm-nav")).toBeVisible();
}

test("admin view: login persists rm_admin_token and sends X-Admin-Token on every request", async ({ page }) => {
  const { seenTokens } = mockAdminApi(page);
  await login(page);

  const stored = await page.evaluate(() => sessionStorage.getItem("rm_admin_token"));
  expect(stored).toBe(ADMIN_PASSWORD);
  expect(seenTokens.length).toBeGreaterThan(0);
  for (const token of seenTokens) expect(token).toBe(ADMIN_PASSWORD);

  // The literal password/token value never appears in rendered page content.
  const bodyText = await page.locator("body").innerText();
  expect(bodyText).not.toContain(ADMIN_PASSWORD);
});

test("admin view: Security registers a passkey through the browser WebAuthn adapter", async ({ page }) => {
  await mockWebAuthnBrowser(page);
  mockAdminApi(page);

  const registrationOptions = {
    challenge: "register-browser-challenge",
    rp: { id: "localhost", name: "Robot Money" },
    user: { id: "admin", name: "admin", displayName: "Admin" },
    pubKeyCredParams: [{ alg: -7, type: "public-key" }],
  };
  let optionRequest: { method: string; token?: string } | null = null;
  let verificationRequest: { token?: string; body: unknown } | null = null;

  await page.route("**/api/admin/webauthn/register/options", (route) => {
    optionRequest = { method: route.request().method(), token: route.request().headers()["x-admin-token"] };
    return route.fulfill(jsonReply(registrationOptions));
  });
  await page.route("**/api/admin/webauthn/register/verify", (route) => {
    verificationRequest = {
      token: route.request().headers()["x-admin-token"],
      body: route.request().postDataJSON(),
    };
    return route.fulfill(jsonReply({ verified: true }));
  });

  await login(page);
  await page.getByRole("button", { name: "Security", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Passkeys", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Register new Passkey", exact: true }).click();

  await expect(page.getByText("Passkey registered successfully.", { exact: true })).toBeVisible();
  expect(optionRequest).toEqual({ method: "GET", token: ADMIN_PASSWORD });
  expect(verificationRequest).toEqual({
    token: ADMIN_PASSWORD,
    body: {
      id: "browser-registration-credential",
      rawId: "browser-registration-credential",
      type: "public-key",
      response: { clientDataJSON: "registration-client-data", attestationObject: "browser-attestation" },
    },
  });
  await expect.poll(() => page.evaluate(() => (window as any).__rmWebAuthnCalls)).toEqual([
    { kind: "registration", options: registrationOptions },
  ]);
});

test("admin view: logged-out passkey sign-in stores its session and enters the protected surface", async ({ page }) => {
  await mockWebAuthnBrowser(page);
  const { seenTokens } = mockAdminApi(page);

  const authenticationOptions = {
    challenge: "authenticate-browser-challenge",
    rpId: "localhost",
    allowCredentials: [{ id: "browser-authentication-credential", type: "public-key" }],
  };
  let optionRequest: { method: string; token?: string } | null = null;
  let verificationRequest: { token?: string; body: unknown } | null = null;

  await page.route("**/api/admin/webauthn/auth/options", (route) => {
    optionRequest = { method: route.request().method(), token: route.request().headers()["x-admin-token"] };
    return route.fulfill(jsonReply(authenticationOptions));
  });
  await page.route("**/api/admin/webauthn/auth/verify", (route) => {
    verificationRequest = {
      token: route.request().headers()["x-admin-token"],
      body: route.request().postDataJSON(),
    };
    return route.fulfill(jsonReply({ verified: true, token: "passkey-session-token" }));
  });

  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Sign in with Passkey", exact: true }).click();

  await expect(page.locator(".adm-nav")).toBeVisible();
  await expect(page.getByRole("button", { name: "Security", exact: true })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("rm_admin_token"))).toBe("passkey-session-token");
  // Authentication options still exercise the admin GET helper's undefined
  // header value, while verification deliberately omits the optional header
  // until the ceremony has issued a verified session token.
  expect(optionRequest).toEqual({ method: "GET", token: "undefined" });
  expect(verificationRequest).toEqual({
    token: undefined,
    body: {
      id: "browser-authentication-credential",
      rawId: "browser-authentication-credential",
      type: "public-key",
      response: {
        clientDataJSON: "authentication-client-data",
        authenticatorData: "browser-authenticator-data",
        signature: "browser-signature",
        userHandle: null,
      },
    },
  });
  await expect.poll(() => page.evaluate(() => (window as any).__rmWebAuthnCalls)).toEqual([
    { kind: "authentication", options: authenticationOptions },
  ]);
  expect(seenTokens).toContain("passkey-session-token");
});

test("admin view: overview alerts, tiles, and next-schedule table render from mocked data", async ({ page }) => {
  mockAdminApi(page);
  await login(page);

  // Overview is the default landing section after login.
  await expect(page.locator(".adm-nav__link--active")).toHaveText("Overview");
  await expect(page.getByText("1 job is dead and needs a manual retry.")).toBeVisible();
  await expect(page.getByText("late-cycle-signals is 3 days stale.")).toBeVisible();
  await expect(page.getByRole("cell", { name: "regime.classify" }).first()).toBeVisible();

  const deadTile = page.locator(".adm-tile", { hasText: "dead" });
  await expect(deadTile.locator(".adm-tile__count")).toHaveText("1");

  // Nav reaches the swarm operations surface (issue #159); Audit is an
  // in-shell section here (issue #155), not a separate route — see
  // admin-surface.spec.ts for its dedicated coverage.
  await expect(page.locator(".adm-nav__link", { hasText: "Swarm" })).toHaveAttribute("href", "/admin/swarm");
  await expect(page.getByRole("button", { name: "Audit", exact: true })).toBeVisible();
});

test("admin view: overview empty state renders visible copy, no alerts", async ({ page }) => {
  mockAdminApi(page, { overview: EMPTY_OVERVIEW });
  await login(page);
  await expect(page.getByText("No active alerts — everything healthy.")).toBeVisible();
  await expect(page.getByText("No enabled schedules.")).toBeVisible();
});

test("admin view: queue filters, dead-job retry, and job detail render from mocked data", async ({ page }) => {
  const { requestedPaths } = mockAdminApi(page);
  await login(page);

  await page.getByRole("button", { name: "Queue", exact: true }).click();
  await expect(page.getByRole("cell", { name: "research.refresh" }).first()).toBeVisible();
  await expect(page.getByRole("cell", { name: "regime.classify" }).first()).toBeVisible();

  // Filters re-issue the jobs/runs request with query params.
  requestedPaths.length = 0;
  await page.locator(".adm-filters select").first().selectOption("dead");
  await page.getByRole("button", { name: "Apply", exact: true }).first().click();
  await expect.poll(() => requestedPaths.some((p) => p.includes("status=dead"))).toBe(true);

  // Open the succeeded job first — no Retry control (only dead jobs get one).
  await page.locator("table.adm-table tbody tr.adm-row").filter({ hasText: "research.refresh" }).first().click();
  await expect(page.locator(".adm-log").filter({ hasText: "analytics ok" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry as new job" })).toBeHidden();
  await page.getByRole("button", { name: "Close", exact: true }).click();

  // Open the dead job — its error text (with embedded markup) renders as inert
  // text, and Retry is available.
  await page.locator("table.adm-table tbody tr.adm-row").filter({ hasText: "regime.classify" }).first().click();
  await expect(page.getByRole("button", { name: "Retry as new job" })).toBeVisible();
  await expect(page.locator("img[onerror]")).toHaveCount(0);
  await expect(page.locator(".adm-log--err")).toContainText("<img src=x onerror=alert(1)>");

  page.once("dialog", (dialog) => dialog.accept("operator-confirmed manual retry after upstream fix"));
  await page.getByRole("button", { name: "Retry as new job" }).click();
  await expect(page.getByText("Retried as job")).toBeVisible();
  await expect(page.getByRole("link", { name: "777" })).toBeVisible();
});

test("admin view: research run list, stage timeline, artifact preview, and links render from mocked data", async ({ page }) => {
  mockAdminApi(page);
  await login(page);

  await page.locator("#view").getByRole("button", { name: "Research", exact: true }).click();
  await expect(page.getByRole("cell", { name: "regime.classify" }).first()).toBeVisible();

  await page.locator("table.adm-table tbody tr.adm-row").filter({ hasText: "regime.classify" }).first().click();
  await expect(page.getByText("Stages")).toBeVisible();

  // All six stages render with their distinct statuses.
  const stageNames = ["access", "extract", "transform", "analyze", "store", "report"];
  for (const name of stageNames) {
    await expect(page.locator(".adm-stage", { hasText: name })).toBeVisible();
  }
  await expect(page.locator(".adm-stage", { hasText: "report" })).toContainText("failed");
  await expect(page.locator(".adm-stage", { hasText: "transform" })).toContainText("warning");

  // Embedded <script>-shaped fixture text renders as text, never executes.
  await expect(page.locator("script", { hasText: "alert(1)" })).toHaveCount(0);
  await expect(page.locator(".adm-stage", { hasText: "transform" })).toContainText("<script>alert(1)</script>");

  // Bounded artifact preview + raw-series and public-report links.
  await expect(page.getByText("ism-pmi")).toBeVisible();
  const rawSeriesLink = page.getByRole("link", { name: "Raw series" });
  await expect(rawSeriesLink).toHaveAttribute("href", "/research/ism-pmi");
  await expect(rawSeriesLink).toHaveAttribute("target", "_blank");
  const reportLink = page.getByRole("link", { name: "Open public report" });
  await expect(reportLink).toHaveAttribute("href", "/regime");
  await expect(reportLink).toHaveAttribute("target", "_blank");
});

test("admin view: rerun requires kind/as-of/reason and links to the returned job", async ({ page }) => {
  mockAdminApi(page);
  await login(page);
  await page.locator("#view").getByRole("button", { name: "Research", exact: true }).click();

  const submit = page.getByRole("button", { name: "Request rerun", exact: true });
  await expect(submit).toBeDisabled(); // no as-of / reason yet

  await page.locator("#rerun-asof").fill("2026-07-15");
  await expect(submit).toBeDisabled(); // reason still missing

  await page.locator("#rerun-reason").fill("too short");
  await expect(submit).toBeDisabled(); // < 10 chars

  await page.locator("#rerun-reason").fill("Rerun after upstream data provider recovered from an outage.");
  await expect(submit).toBeEnabled();

  await submit.click();
  await expect(page.getByText("Queued as job")).toBeVisible();
  await expect(page.getByRole("link", { name: "888" })).toBeVisible();
});

test("admin view: polling can be paused and stops issuing refresh requests", async ({ page }) => {
  await page.clock.install();
  const { requestedPaths } = mockAdminApi(page);
  await login(page);

  requestedPaths.length = 0;
  await page.clock.runFor(5_000);
  await expect.poll(() => requestedPaths.length).toBeGreaterThan(0);

  await page.getByRole("button", { name: "Pause polling", exact: true }).click();
  await expect(page.getByRole("button", { name: "Resume polling", exact: true })).toBeVisible();
  requestedPaths.length = 0;
  await page.clock.runFor(20_000);
  expect(requestedPaths.length).toBe(0);
});

test("admin view: a mocked 403 clears the token, stops polling, and shows session-expired", async ({ page }) => {
  await page.clock.install();
  const { requestedPaths } = mockAdminApi(page);
  await login(page);

  // Reroute every subsequent admin call to 403 (token revoked server-side).
  await page.route("**/api/admin/**", (route) => route.fulfill(jsonReply({ error: "admin authorization required" }, 403)));

  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText("Session expired — sign in again.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();

  const stored = await page.evaluate(() => sessionStorage.getItem("rm_admin_token"));
  expect(stored).toBeNull();

  // Polling must be dead too — advancing the clock issues no further request.
  requestedPaths.length = 0;
  await page.clock.runFor(20_000);
  expect(requestedPaths.length).toBe(0);
});

// ── Swarm operations surface fixtures (issue #159) ──────────────────────
// Reconciled to the REAL backend (issue #152/PR #169) per PR #172 review:
// these mocks now serve the actual, already-shipped URL prefix
// (/api/swarm/admin/*, backend/src/api/routes/swarm-admin.ts) with
// its real verbs, action names, and response envelopes — not the invented
// /api/admin/swarm/* contract that no backend route ever implemented.

const TOPIC_FIXTURE = {
  id: "woon-vault", status: "active", name: "Woon Vault", operator: "Woon Labs",
  homepage: null, xHandle: null, thesisBlurb: "A vault strategy thesis.",
  wallets: [{ address: "0xabc0000000000000000000000000000000dead", chain: "base", label: "main" }],
  nftContracts: [], source: { type: "rpc" }, recommendationType: "position_actions",
  linkedMemberId: null, structuralNotes: [], lastReviewed: null,
  version: 3, createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-07-15T10:00:00.000Z",
};

// toMemberAdmin()'s exact shape — no applicationStatus/activeKeyId/participation
// (none of those exist on the real backend's member projection or any route).
const MEMBER_APPLIED = {
  id: "nova", status: "applied", version: 1, name: "Nova", tagline: null, lens: "risk",
  mandate: null, contactEmail: "nova@example.com",
  appliedAt: "2026-07-10T00:00:00.000Z", activatedAt: null, updatedAt: "2026-07-10T00:00:00.000Z",
};
// listApplicationsAdmin() row — raw snake_case, cross-referenced by member_id
// to derive "applied + reviewable" (there is no applicationStatus field on
// the member itself).
const NOVA_APPLICATION = { id: 1, member_id: "nova", status: "pending", created_at: "2026-07-10T00:00:00.000Z", reviewed_at: null };

// Carries the fields #567 added to toMemberAdmin (biases/voiceMd/mode/
// operator/avatar) plus #593's `handle` — the edit form cannot prefill what the
// projection omits. This is toMemberAdmin()'s shipped key set exactly: NO
// `slug`. swarm_members has no slug column, so the projection cannot return one
// and the admin patch validator answers `unknown field: slug`. Inventing one
// here would let the form's slug affordance test green against a backend that
// has neither the column nor the key. `handle` starts EQUAL to the id, which is
// what migration 0030 backfills for every existing member.
const MEMBER_ACTIVE = {
  id: "athena", handle: "athena", status: "active", version: 2, name: "Athena", tagline: "macro lens", lens: "macro",
  mandate: null, biases: ["pro-diversification", "anti-reflexivity"], voiceMd: null, mode: null,
  operator: null, avatar: null, contactEmail: "athena@example.com",
  appliedAt: "2026-06-01T00:00:00.000Z", activatedAt: "2026-06-02T00:00:00.000Z", updatedAt: "2026-06-02T00:00:00.000Z",
  // Stray field a buggy backend must never send — proves the client's own
  // defense-in-depth redaction (never trust the wire alone for secrets).
  token_hash: "should-never-render-raw",
};

// Third member state (inactive) — exercises the "Inactive" filter tab and the
// reactivate action, neither of which the applied/active fixtures above cover.
const MEMBER_INACTIVE = {
  id: "cleo", handle: "cleo", status: "inactive", version: 1, name: "Cleo", tagline: null, lens: "yield",
  mandate: null, contactEmail: "cleo@example.com",
  appliedAt: "2026-05-01T00:00:00.000Z", activatedAt: "2026-05-02T00:00:00.000Z", updatedAt: "2026-06-15T00:00:00.000Z",
};

// GET .../sessions/:id/roster rows — getSessionRoster()'s raw, unprojected
// (snake_case) shape. All three start `expected`; a 4th `excused` row is
// layered on top only by the roster test that needs it.
interface RosterRowFixture {
  member_id: string; member_name: string; member_lens: string | null; status: "expected" | "excused";
  included_at: string | null; excused_at: string | null; reason: string | null;
}

function baseRosterRows(): RosterRowFixture[] {
  return [
    { member_id: "athena", member_name: "Athena", member_lens: "macro", status: "expected",
      included_at: "2026-07-19T00:00:00.000Z", excused_at: null, reason: null },
    { member_id: "nova", member_name: "Nova", member_lens: "risk", status: "expected",
      included_at: "2026-07-19T00:00:00.000Z", excused_at: null, reason: null },
    { member_id: "robotmoney", member_name: "Robotmoney", member_lens: "protocol", status: "expected",
      included_at: "2026-07-19T00:00:00.000Z", excused_at: null, reason: null },
  ];
}

// Public per-member submission content (swarm/projections.ts toTake(), via
// GET /api/swarm/sessions/:date/:subject). Only Athena has submitted —
// Nova/Robotmoney stay "expected" (rendered as "absent" until they submit).
// No nonce/signature/canonicalPayload field exists on any read route.
function baseTakes() {
  return [
    { id: 1, memberId: "athena", memberName: "Athena", stance: "bullish", confidence: 0.8,
      body: "Rotate into WOON.", memoUrl: null, verified: true, receivedAt: "2026-07-20T15:00:00.000Z" },
  ];
}

// Public session summary (swarm/projections.ts toSession()) — the ONLY
// session read surface. No version/briefOpensAt/publishAt field exists here.
function sessionSummary(overrides: Record<string, unknown> = {}) {
  return {
    id: "sess-1", date: "2026-07-20", subjectId: "woon-vault", subjectName: "Woon Vault",
    state: "collecting", windowClosesAt: "2026-07-20T20:00:00.000Z", publishedAt: null,
    regimeSummary: null, subjectSnapshotTotalValueUsd: null, synthesis: null,
    swarmRecommendation: null, socialDraftId: null, generatedAt: "2026-07-19T00:00:00.000Z",
    ...overrides,
  };
}

// GET .../sessions/:id/judgements — getSessionJudgementsAdmin()'s projection
// (issue #767). Two rows on purpose: an `enforce` run whose opinion did NOT
// reach the session (it published while the model was thinking) over a `shadow`
// run that was partially trimmed. Both facts are invisible from `mode` alone,
// which is why the panel exists.
function baseJudgements() {
  const opinion = (rationale: string) => ({
    rationale,
    disagreements: [{ topic: "timing", positions: [{ member_id: "athena", view: "Rotate into WOON." }], what_settles: "Next week's composite." }],
    release_safety: { release: "hold", concerns: ["one dissent unresolved"], take_count: 3, min_takes: 3 },
  });
  return {
    // Issue #922: judgedByMemberId "athena" resolves through the mocked admin
    // members route (MEMBER_ACTIVE, below) to a display name — the NAMED-judge
    // case. judgedBy carries the same id judged_by_member_id does when a
    // judging is named (judge-session.ts's INSERT: `judged_by_member_id ??
    // null` is the id, `judged_by` is the same id or the anonymous default).
    inForce: {
      id: "2", mode: "enforce", source: "model", fallbackReason: null,
      applied: false, appliedSkippedReason: "session_no_longer_writable",
      // Reconciliation against the session as it stands now (issue #806): a
      // row that never applied is not "superseded" — there was nothing on the
      // session to lose — so the panel keeps saying NOT applied.
      carriedBySession: false, supersededReason: null,
      model: "test/judge", promptHash: "ph-2", inputsDigest: "id-2", takeCount: 3, minTakes: 3,
      dropped: { positions: 0, disagreements: 0 }, partiallyDegraded: false,
      opinion: opinion("The enforce opinion that missed its session."),
      createdAt: "2026-07-20T19:00:00.000Z",
      judgedBy: "athena", judgedByMemberId: "athena",
    },
    // The ANONYMOUS default (issue #922): judgedByMemberId null, judgedBy the
    // literal 'robotmoney-in-house' string every unnamed judging carries.
    older: {
      id: "1", mode: "shadow", source: "model", fallbackReason: null,
      applied: false, appliedSkippedReason: null,
      carriedBySession: false, supersededReason: null,
      model: "test/judge", promptHash: "ph-1", inputsDigest: "id-1", takeCount: 3, minTakes: 3,
      dropped: { positions: 2, disagreements: 1 }, partiallyDegraded: true,
      opinion: opinion("The shadow opinion whose response was trimmed."),
      createdAt: "2026-07-20T18:00:00.000Z",
      judgedBy: "robotmoney-in-house", judgedByMemberId: null,
    },
  };
}

/** Every retired session-verb POST the admin UI made on a page (see mockSwarmApi). */
const RETIRED_SESSION_CALLS = new WeakMap<Page, string[]>();
function retiredSessionCalls(page: Page): string[] {
  let calls = RETIRED_SESSION_CALLS.get(page);
  if (!calls) {
    calls = [];
    RETIRED_SESSION_CALLS.set(page, calls);
  }
  return calls;
}

async function mockSwarmApi(
  page: Page,
  opts: {
    session?: ReturnType<typeof sessionSummary>;
    rosterRows?: ReturnType<typeof baseRosterRows>;
    takes?: ReturnType<typeof baseTakes>;
    judgements?: ReturnType<typeof baseJudgements>;
  } = {},
): Promise<void> {
  await mockVendorScripts(page);
  await page.route("**/api/admin/auth", (route) => route.fulfill(jsonReply({ ok: true })));

  const session = opts.session || sessionSummary();
  const rosterRows = opts.rosterRows || baseRosterRows();
  const takes = opts.takes || baseTakes();
  const judgements = opts.judgements || baseJudgements();

  // ── Topics ──────────────────────────────────────────────────────────────
  await page.route(/\/api\/swarm\/admin\/subjects$/, (route) => {
    if (route.request().method() === "POST") {
      return route.fulfill(jsonReply({ ok: true, status: 201, subject: { ...TOPIC_FIXTURE, id: "new-topic" } }, 201));
    }
    return route.fulfill(jsonReply({ subjects: [TOPIC_FIXTURE] }));
  });
  await page.route(/\/api\/swarm\/admin\/subjects\/woon-vault\/update$/, (route) =>
    route.fulfill(jsonReply({ ok: true, status: 200, subject: { ...TOPIC_FIXTURE, version: 4 } })));
  await page.route(/\/api\/swarm\/admin\/subjects\/woon-vault\/deactivate$/, (route) =>
    route.fulfill(jsonReply({ ok: true, status: 200, subject: { ...TOPIC_FIXTURE, status: "inactive", version: 4 } })));

  // ── Members ─────────────────────────────────────────────────────────────
  await page.route(/\/api\/swarm\/admin\/members$/, (route) => {
    if (route.request().method() === "POST") {
      return route.fulfill(jsonReply({ ok: true, status: 201, member: { ...MEMBER_APPLIED, id: "new-member" }, token: "member-bearer-token-abc123" }, 201));
    }
    return route.fulfill(jsonReply({ members: [MEMBER_APPLIED, MEMBER_ACTIVE, MEMBER_INACTIVE] }));
  });
  await page.route(/\/api\/swarm\/admin\/applications(\?.*)?$/, (route) =>
    route.fulfill(jsonReply({ applications: [NOVA_APPLICATION] })));
  // activate/reject are the SAME endpoint (POST .../review, body {decision}).
  await page.route(/\/api\/swarm\/admin\/members\/nova\/review$/, (route) =>
    route.fulfill(jsonReply({ ok: true, status: 200, memberId: "nova", memberStatus: "active", token: "activated-bearer-token-xyz789" })));
  // reactivate mints a fresh credential WITHOUT taking a new public key.
  await page.route(/\/api\/swarm\/admin\/members\/cleo\/reactivate$/, (route) =>
    route.fulfill(jsonReply({ ok: true, status: 200, member: { ...MEMBER_INACTIVE, status: "active" }, token: "reactivated-bearer-token-def456" })));
  await page.route(/\/api\/swarm\/admin\/members\/athena\/rotate-key$/, (route) =>
    route.fulfill(jsonReply({ ok: true, status: 200, memberId: "athena", token: "rotated-bearer-token-ghi789" })));
  // Issue #794 — rotate-key is offered for an INACTIVE member too (it is the
  // remedy CARRIED_KEY_UNREGISTRABLE names, and the member it strands is
  // inactive by construction), so cleo needs the route as well as athena.
  await page.route(/\/api\/swarm\/admin\/members\/cleo\/rotate-key$/, (route) =>
    route.fulfill(jsonReply({ ok: true, status: 200, memberId: "cleo", token: "cleo-rotated-bearer-token-jkl012" })));
  // Approval saves the operator through the same versioned edit (RM-177).
  await page.route(/\/api\/swarm\/admin\/members\/nova\/update$/, (route) =>
    route.fulfill(jsonReply({ ok: true, status: 200, member: { ...MEMBER_APPLIED, version: 2 } })));
  // #567's versioned profile edit.
  await page.route(/\/api\/swarm\/admin\/members\/athena\/update$/, (route) =>
    route.fulfill(jsonReply({ ok: true, status: 200, member: { ...MEMBER_ACTIVE, version: 3 } })));

  // ── Sessions ────────────────────────────────────────────────────────────
  // THE RETIRED SESSION VERBS (issue #1026, D55 decision 4): the admin session
  // create and cancel/close/reopen/aggregate/judge/publish answer 410 on the
  // real API. The admin UI must never call one, so each is answered 410 here
  // AND recorded; tests assert the record stays empty.
  const retired = retiredSessionCalls(page);
  retired.length = 0;
  await page.route(/\/api\/swarm\/admin\/sessions(\/[^/]+\/(cancel|close|reopen|aggregate|judge|publish))?$/, (route) => {
    if (route.request().method() !== "POST") return route.fulfill(jsonReply({ error: "no admin session-list route exists" }, 404));
    retired.push(new URL(route.request().url()).pathname);
    return route.fulfill(jsonReply({ ok: false, status: 410, error: "retired" }, 410));
  });
  // No admin session-list route exists — the overview's Sessions tab and the
  // session detail page both read the PUBLIC list/detail routes instead.
  // (?.*)? tolerates the ?full=1 swarm-session.js now sends (issue #243).
  await page.route(/\/api\/swarm\/sessions(\?.*)?$/, (route) => route.fulfill(jsonReply({ sessions: [session] })));
  await page.route(/\/api\/swarm\/sessions\/2026-07-20\/woon-vault$/, (route) =>
    route.fulfill(jsonReply({ session, takes })));
  await page.route(/\/api\/swarm\/admin\/sessions\/sess-1\/roster$/, (route) => route.fulfill(jsonReply({ roster: rosterRows })));
  // The shadow soak's read path (issue #767).
  await page.route(/\/api\/swarm\/admin\/sessions\/sess-1\/judgements(\?.*)?$/, (route) =>
    route.fulfill(jsonReply({
      ok: true, status: 200, sessionId: "sess-1", state: session.state,
      inForce: judgements.inForce, judgements: [judgements.inForce, judgements.older],
    })));
  // Three separate roster-mutation endpoints, never a single PATCH.
  await page.route(/\/api\/swarm\/admin\/sessions\/sess-1\/roster\/(add|excuse|restore)$/, (route) => {
    const memberId = route.request().postDataJSON()?.memberId;
    return route.fulfill(jsonReply({ ok: true, status: 200, sessionId: "sess-1", memberId }));
  });
  await page.route(/\/api\/swarm\/admin\/subjects\/woon-vault\/activate$/, (route) =>
    route.fulfill(jsonReply({ ok: true, status: 200, subject: { ...TOPIC_FIXTURE, status: "active", version: 4 } })));
}

// Type the admin password and submit, without waiting for the outcome. Only
// the "a refused load logs you back out" test wants this: it is about a
// sign-in whose FOLLOW-UP load is refused, so the signed-in state signIn()
// waits for below is one that page passes through and then loses.
async function submitSignIn(page: Page, path: string): Promise<void> {
  await page.goto(path);
  // Scoped to the login card specifically — every admin page also carries
  // several (initially hidden) .adm-input form fields of its own, which would
  // otherwise make this a strict-mode-ambiguous locator.
  await page.locator(".adm-login .adm-input").fill("smoke-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function signIn(page: Page, path: string): Promise<void> {
  await submitSignIn(page, path);
  // The click only STARTS the login. loginAndLoad() (alpine/views/admin/
  // shared.js) dynamically imports lib/api.js, awaits POST /api/admin/auth, and
  // only THEN writes the token to sessionStorage and flips `authed`. Returning
  // on the click alone leaves a caller free to navigate before that write
  // lands, and the token lives in sessionStorage — so the next page boots with
  // no stored token, `bootWithStoredToken()` returns early, `member`/`session`
  // stays null, and the page renders the login gate instead of its content.
  //
  // Every other caller happened to assert something on the signed-in overview
  // first, which absorbed the race; the one caller that navigates immediately
  // (the #794 rotate-key remedy test) did not, and failed in CI while passing
  // locally — issue #800 Cluster B. Reproduced by delaying the auth response
  // 500ms: the failure is byte-identical to CI's, down to the assertion line.
  //
  // Waiting for the gate to close is the exact signal, not a sleep: Alpine only
  // hides .adm-login after `authed = true`, which is the statement immediately
  // after sessionStorage.setItem().
  await expect(page.locator(".adm-login")).toBeHidden();
}

// AC: route map + direct navigation + back/forward.
test("swarm admin: direct navigation and back/forward across nested routes", async ({ page }) => {
  await mockSwarmApi(page);

  await signIn(page, "/admin/swarm");
  await expect(page.getByRole("heading", { name: "Swarm Operations" })).toBeVisible();

  await page.getByRole("cell", { name: "Woon Vault" }).click();
  await expect(page).toHaveURL(/\/admin\/swarm\/subjects\/woon-vault$/);
  await expect(page.getByRole("heading", { name: /Topic woon-vault/ })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(/\/admin\/swarm$/);
  await expect(page.getByRole("heading", { name: "Swarm Operations" })).toBeVisible();

  await page.goForward();
  await expect(page).toHaveURL(/\/admin\/swarm\/subjects\/woon-vault$/);

  // Direct navigation (full document load) to a nested :id route also resolves,
  // using the token already persisted in this tab's sessionStorage.
  await page.goto("/admin/swarm/members/athena");
  await expect(page.getByRole("heading", { name: /Member athena/ })).toBeVisible();
});

// AC: 403 clears token, stops polling, clears sensitive state, session-expired message.
test("swarm admin: a mocked 403 logs out and shows session-expired", async ({ page }) => {
  await mockVendorScripts(page);
  await page.route("**/api/admin/auth", (route) => route.fulfill(jsonReply({ ok: true })));
  await page.route(/\/api\/swarm\/admin\/subjects$/, (route) => route.fulfill(jsonReply({ error: "forbidden" }, 403)));
  await page.route(/\/api\/swarm\/admin\/members$/, (route) => route.fulfill(jsonReply({ error: "forbidden" }, 403)));
  // (?.*)? tolerates the ?full=1 swarm-overview.js now sends (issue #243).
  await page.route(/\/api\/swarm\/sessions(\?.*)?$/, (route) => route.fulfill(jsonReply({ error: "forbidden" }, 403)));

  // submitSignIn, not signIn: the auth POST here SUCCEEDS and the gate does
  // close for an instant — then the first load 403s, _handle403() clears the
  // token and the gate comes back. Waiting for "signed in" would be waiting
  // for a state this page is designed to lose.
  await submitSignIn(page, "/admin/swarm");
  await expect(page.getByText("Session expired — sign in again.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();

  const token = await page.evaluate(() => sessionStorage.getItem("rm_admin_token"));
  expect(token).toBeNull();
});

// AC: topic form validation + successful create asserts endpoint/body.
test("swarm admin: topic form rejects invalid input and create posts the exact body", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm");

  await page.getByTestId("new-topic-toggle").click();
  await page.getByTestId("topic-submit").click();
  await expect(page.getByTestId("topic-form").getByText(/Topic id must match/)).toBeVisible();
  await expect(page.getByTestId("topic-form").getByText("Name is required.")).toBeVisible();

  // Invalid id (uppercase) is rejected client-side before any request fires.
  await page.getByTestId("topic-id").fill("Not_Valid_ID!");
  await page.getByTestId("topic-name").fill("New Topic");
  await page.getByTestId("topic-operator").fill("Op Co");
  await page.getByTestId("topic-thesis").fill("Thesis text.");
  await page.getByTestId("topic-reason").fill("Adding this topic for coverage.");
  await page.getByTestId("topic-submit").click();
  await expect(page.getByTestId("topic-form").getByText(/Topic id must match/)).toBeVisible();

  // rpc source requires at least one wallet.
  await page.getByTestId("topic-id").fill("new-topic");
  await page.getByTestId("topic-source-type").selectOption("rpc");
  await page.getByTestId("topic-submit").click();
  await expect(page.getByTestId("topic-form").getByText(/rpc topics require/)).toBeVisible();

  let captured: unknown = null;
  await page.route(/\/api\/swarm\/admin\/subjects$/, async (route) => {
    if (route.request().method() === "POST") {
      captured = route.request().postDataJSON();
      return route.fulfill(jsonReply({ ok: true, status: 201, subject: { ...TOPIC_FIXTURE, id: "new-topic" } }, 201));
    }
    return route.fulfill(jsonReply({ subjects: [TOPIC_FIXTURE] }));
  });
  await page.getByTestId("topic-add-wallet").click();
  await page.locator(".adm-wallet-row input").first().fill("0x00000000000000000000000000000000000001");
  await page.locator(".adm-wallet-row input").nth(1).fill("base");
  await page.getByTestId("topic-submit").click();

  await expect(page.getByTestId("topic-form")).not.toBeVisible();
  expect(captured).toMatchObject({
    id: "new-topic", name: "New Topic", operator: "Op Co", thesisBlurb: "Thesis text.",
    source: { type: "rpc" }, reason: "Adding this topic for coverage.",
  });
});

// AC: server-side rejection of an unrecognized field / stale version surfaces inline.
test("swarm admin: topic edit surfaces a 400 (unknown field) and a 409 (stale version)", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/subjects/woon-vault");
  await expect(page.getByRole("heading", { name: /Topic woon-vault/ })).toBeVisible();

  await page.route(/\/api\/swarm\/admin\/subjects\/woon-vault\/update$/, (route) =>
    route.fulfill(jsonReply({ error: "unknown field: bogus" }, 400)));
  await page.getByTestId("topic-edit-toggle").click();
  await page.getByTestId("edit-reason").fill("Editing for coverage purposes.");
  await page.getByTestId("edit-submit").click();
  await expect(page.getByText("unknown field: bogus")).toBeVisible();

  await page.route(/\/api\/swarm\/admin\/subjects\/woon-vault\/update$/, (route) =>
    route.fulfill(jsonReply({ ok: false, status: 409, error: "stale_version" }, 409)));
  await page.getByTestId("edit-submit").click();
  await expect(page.getByText(/stale version/)).toBeVisible();
});

// AC: a successful topic edit POSTs the dedicated `.../update` endpoint (not
// PATCH) and asserts the exact request body, keyed `expectedVersion` (not
// `version` — the field the real backend's parseExpectedVersion reads).
test("swarm admin: topic edit succeeds and posts the exact update body", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/subjects/woon-vault");
  await expect(page.getByRole("heading", { name: /Topic woon-vault/ })).toBeVisible();

  let captured: unknown = null;
  await page.route(/\/api\/swarm\/admin\/subjects\/woon-vault\/update$/, async (route) => {
    captured = route.request().postDataJSON();
    return route.fulfill(jsonReply({ ok: true, status: 200, subject: { ...TOPIC_FIXTURE, name: "Woon Vault Renamed", version: 4 } }));
  });

  await page.getByTestId("topic-edit-toggle").click();
  await page.getByTestId("edit-name").fill("Woon Vault Renamed");
  await page.getByTestId("edit-reason").fill("Renaming for accuracy and coverage.");
  await page.getByTestId("edit-submit").click();

  await expect(page.getByTestId("topic-edit-form")).not.toBeVisible();
  expect(captured).toMatchObject({
    expectedVersion: 3, name: "Woon Vault Renamed", operator: "Woon Labs",
    thesisBlurb: "A vault strategy thesis.", source: { type: "rpc" },
    reason: "Renaming for accuracy and coverage.",
  });
});

// AC (RM-47): the linked-member picker. `linkedMemberId` has always been in
// swarm-subject.js's update payload and accepted by the route; it had no input,
// so a topic could only ever be linked by a database write. The picker lists
// real members because a funnel member's id is a server-minted UUID.
test("swarm admin: topic edit links a member by picker and names it in the detail view", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/subjects/woon-vault");
  await expect(page.getByRole("heading", { name: /Topic woon-vault/ })).toBeVisible();
  await expect(page.getByTestId("topic-linked-member")).toHaveText("—");

  let captured: unknown = null;
  await page.route(/\/api\/swarm\/admin\/subjects\/woon-vault\/update$/, async (route) => {
    captured = route.request().postDataJSON();
    return route.fulfill(jsonReply({ ok: true, status: 200, subject: { ...TOPIC_FIXTURE, linkedMemberId: "athena", version: 4 } }));
  });
  await page.route(/\/api\/swarm\/admin\/subjects$/, (route) =>
    route.fulfill(jsonReply({ subjects: [{ ...TOPIC_FIXTURE, linkedMemberId: "athena", version: 4 }] })));

  await page.getByTestId("topic-edit-toggle").click();
  await page.getByTestId("edit-linked-member").selectOption("athena");
  await page.getByTestId("edit-reason").fill("Linking the topic to its own member.");
  await page.getByTestId("edit-submit").click();

  await expect(page.getByTestId("topic-edit-form")).not.toBeVisible();
  expect(captured).toMatchObject({ expectedVersion: 3, linkedMemberId: "athena" });
  // Reads as a name, not a UUID, and resolves through the member list.
  await expect(page.getByTestId("topic-linked-member")).toHaveText("Athena (athena)");
});

// AC (RM-47): clearing a link is refused client-side rather than reported as a
// success the database did not perform. updateSubjectAdmin merges with
// `patch.linkedMemberId ?? row.linked_member_id`, so a null reads as "absent"
// and the old value survives a 200. Delete this guard when that merge switches
// to `!== undefined`.
test("swarm admin: topic edit refuses to unlink a member and sends no request", async ({ page }) => {
  await mockSwarmApi(page);
  await page.route(/\/api\/swarm\/admin\/subjects$/, (route) =>
    route.fulfill(jsonReply({ subjects: [{ ...TOPIC_FIXTURE, linkedMemberId: "athena" }] })));
  await signIn(page, "/admin/swarm/subjects/woon-vault");
  await expect(page.getByTestId("topic-linked-member")).toHaveText("Athena (athena)");

  let posted = false;
  await page.route(/\/api\/swarm\/admin\/subjects\/woon-vault\/update$/, async (route) => {
    posted = true;
    return route.fulfill(jsonReply({ ok: true, status: 200, subject: TOPIC_FIXTURE }));
  });

  await page.getByTestId("topic-edit-toggle").click();
  await page.getByTestId("edit-linked-member").selectOption("");
  await page.getByTestId("edit-reason").fill("Trying to unlink for coverage.");
  await page.getByTestId("edit-submit").click();

  await expect(page.getByText(/Unlinking is not supported yet/)).toBeVisible();
  await expect(page.getByTestId("topic-edit-form")).toBeVisible();
  expect(posted).toBe(false);
});

// AC (RM-210): homepage and structural notes are editable. Both ride in every
// brief, and until this the form re-sent the stored notes untouched, so a
// stale note could only be fixed by a database write.
test("swarm admin: topic edit sets homepage and structural notes, a blank line between notes", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/subjects/woon-vault");
  await expect(page.getByTestId("topic-homepage")).toHaveText("—");
  await expect(page.getByTestId("topic-notes")).toHaveText("—");

  const saved = {
    ...TOPIC_FIXTURE, homepage: "https://example.com/woon",
    structuralNotes: ["First note.", "Second note."], version: 4,
  };
  let captured: Record<string, unknown> | null = null;
  await page.route(/\/api\/swarm\/admin\/subjects\/woon-vault\/update$/, async (route) => {
    captured = route.request().postDataJSON();
    return route.fulfill(jsonReply({ ok: true, status: 200, subject: saved }));
  });
  await page.route(/\/api\/swarm\/admin\/subjects$/, (route) =>
    route.fulfill(jsonReply({ subjects: [saved] })));

  await page.getByTestId("topic-edit-toggle").click();
  await page.getByTestId("edit-reason").fill("Correcting the topic's notes.");

  // Not https: refused inline, nothing sent.
  await page.getByTestId("edit-homepage").fill("http://example.com/woon");
  await page.getByTestId("edit-submit").click();
  await expect(page.getByText("Homepage must be an https:// URL.")).toBeVisible();
  expect(captured).toBeNull();

  await page.getByTestId("edit-homepage").fill("https://example.com/woon");
  // A blank line separates notes; a break inside a note folds to a space.
  await page.getByTestId("edit-notes").fill("  First note.\n\n\nSecond\nnote.  \n");
  await page.getByTestId("edit-submit").click();

  await expect(page.getByTestId("topic-edit-form")).not.toBeVisible();
  expect(captured).toMatchObject({
    expectedVersion: 3, homepage: "https://example.com/woon",
    structuralNotes: ["First note.", "Second note."],
  });
  await expect(page.getByTestId("topic-homepage")).toHaveText("https://example.com/woon");
  await expect(page.getByTestId("topic-notes").locator("li")).toHaveText(["First note.", "Second note."]);
});

// AC (RM-210): a blank homepage on a topic that never had one is left out of
// the body, so an unrelated edit does not write "" over a null.
test("swarm admin: topic edit leaves homepage out when it is blank and was unset", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/subjects/woon-vault");
  await expect(page.getByRole("heading", { name: /Topic woon-vault/ })).toBeVisible();

  let captured: Record<string, unknown> | null = null;
  await page.route(/\/api\/swarm\/admin\/subjects\/woon-vault\/update$/, async (route) => {
    captured = route.request().postDataJSON();
    return route.fulfill(jsonReply({ ok: true, status: 200, subject: { ...TOPIC_FIXTURE, version: 4 } }));
  });

  await page.getByTestId("topic-edit-toggle").click();
  await page.getByTestId("edit-reason").fill("Editing for coverage purposes.");
  await page.getByTestId("edit-submit").click();

  await expect(page.getByTestId("topic-edit-form")).not.toBeVisible();
  expect(captured).not.toHaveProperty("homepage");
  expect(captured).toMatchObject({ structuralNotes: [] });
});

// AC: the deactivate flow (toggle → reason → confirm) POSTs the dedicated
// deactivate endpoint and asserts expectedVersion/reason in the request body.
test("swarm admin: topic deactivate flow posts to the dedicated endpoint with expectedVersion and reason", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/subjects/woon-vault");
  await expect(page.getByRole("heading", { name: /Topic woon-vault/ })).toBeVisible();

  let captured: unknown = null;
  await page.route(/\/api\/swarm\/admin\/subjects\/woon-vault\/deactivate$/, async (route) => {
    captured = route.request().postDataJSON();
    return route.fulfill(jsonReply({ ok: true, status: 200, subject: { ...TOPIC_FIXTURE, status: "inactive", version: 4 } }));
  });

  await page.getByTestId("topic-deactivate-toggle").click();
  await expect(page.getByTestId("deactivate-confirm")).toBeVisible();
  await page.getByTestId("deactivate-reason").fill("Deactivating this topic for coverage.");
  await page.getByTestId("deactivate-confirm-submit").click();

  await expect(page.getByTestId("deactivate-confirm")).not.toBeVisible();
  expect(captured).toMatchObject({ expectedVersion: 3, reason: "Deactivating this topic for coverage." });
});

// AC (issue #1026, wave 3 open problem 5): an INACTIVE topic offers Activate —
// an admin subject edit (D55 decision 4) against its own endpoint, carrying
// the topic's expectedVersion — and an active one offers only Deactivate.
test("swarm admin: an inactive topic offers Activate, which posts expectedVersion and reason to the activate endpoint", async ({ page }) => {
  await mockSwarmApi(page);
  const inactive = { ...TOPIC_FIXTURE, status: "inactive", version: 5 };
  let listed = inactive;
  await page.route(/\/api\/swarm\/admin\/subjects$/, (route) => route.fulfill(jsonReply({ subjects: [listed] })));
  let captured: unknown = null;
  await page.route(/\/api\/swarm\/admin\/subjects\/woon-vault\/activate$/, async (route) => {
    captured = route.request().postDataJSON();
    listed = { ...TOPIC_FIXTURE, status: "active", version: 6 };
    return route.fulfill(jsonReply({ ok: true, status: 200, subject: listed }));
  });
  await signIn(page, "/admin/swarm/subjects/woon-vault");
  await expect(page.getByRole("heading", { name: /Topic woon-vault/ })).toBeVisible();

  await expect(page.getByTestId("topic-deactivate-toggle")).toBeHidden();
  await page.getByTestId("topic-activate-toggle").click();
  await expect(page.getByTestId("activate-confirm")).toBeVisible();
  // The reason is required, as for deactivation.
  await page.getByTestId("activate-confirm-submit").click();
  await expect(page.getByTestId("activate-error")).toContainText("Reason must be 10–500 characters.");
  expect(captured).toBeNull();

  await page.getByTestId("activate-reason").fill("Reactivating this topic for the next cycle.");
  await page.getByTestId("activate-confirm-submit").click();
  await expect(page.getByTestId("activate-confirm")).not.toBeVisible();
  expect(captured).toMatchObject({ expectedVersion: 5, reason: "Reactivating this topic for the next cycle." });

  // After the reload the topic is active: Deactivate is offered, Activate is not.
  await expect(page.getByTestId("topic-deactivate-toggle")).toBeVisible();
  await expect(page.getByTestId("topic-activate-toggle")).toBeHidden();
});

test("swarm admin: a stale activate (409) says to reload and changes nothing", async ({ page }) => {
  await mockSwarmApi(page);
  await page.route(/\/api\/swarm\/admin\/subjects$/, (route) =>
    route.fulfill(jsonReply({ subjects: [{ ...TOPIC_FIXTURE, status: "inactive", version: 5 }] })));
  await page.route(/\/api\/swarm\/admin\/subjects\/woon-vault\/activate$/, (route) =>
    route.fulfill(jsonReply({ ok: false, status: 409, error: "stale_version" }, 409)));
  await signIn(page, "/admin/swarm/subjects/woon-vault");
  await page.getByTestId("topic-activate-toggle").click();
  await page.getByTestId("activate-reason").fill("Reactivating this topic for the next cycle.");
  await page.getByTestId("activate-confirm-submit").click();
  await expect(page.getByTestId("activate-error")).toContainText("reload");
  await expect(page.getByTestId("activate-confirm")).toBeVisible();
});

// AC: applied/active/inactive filtering + one-time credential reveal + no
// token_hash/bearer token rendered in detail JSON.
// AC (#567, RM-47): a profile edit sends ONLY the fields that changed. Posting
// the whole row would re-send stale values for fields the operator never
// touched, which the version guard cannot catch because we would be the writer.
test("swarm admin: member profile edit posts only the changed fields, with the reason", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/members/athena");
  await expect(page.getByRole("heading", { name: /Member athena/ })).toBeVisible();
  await expect(page.getByTestId("member-biases")).toHaveText("pro-diversification, anti-reflexivity");

  let captured: unknown = null;
  await page.route(/\/api\/swarm\/admin\/members\/athena\/update$/, async (route) => {
    captured = route.request().postDataJSON();
    return route.fulfill(jsonReply({ ok: true, status: 200, member: { ...MEMBER_ACTIVE, version: 3 } }));
  });

  await page.getByTestId("member-edit-toggle").click();
  await page.getByTestId("edit-member-lens").fill("machine economy, first person");
  await page.getByTestId("edit-member-biases").fill("never-sells-agent-tokens\nopenly-conflicted");
  await page.getByTestId("edit-member-reason").fill("Operator correction requested by peaq.");
  await page.getByTestId("edit-member-submit").click();

  await expect(page.getByTestId("member-edit-form")).not.toBeVisible();
  expect(captured).toEqual({
    expectedVersion: 2,
    lens: "machine economy, first person",
    biases: ["never-sells-agent-tokens", "openly-conflicted"],
    reason: "Operator correction requested by peaq.",
  });
});

// Issue 1808: an admin sets the member's holdings disclosure on its behalf
// through the same versioned edit; the server stamps the date.
test("swarm admin: member profile edit sets the holdings disclosure", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/members/athena");
  await expect(page.getByRole("heading", { name: /Member athena/ })).toBeVisible();

  let captured: unknown = null;
  await page.route(/\/api\/swarm\/admin\/members\/athena\/update$/, async (route) => {
    captured = route.request().postDataJSON();
    return route.fulfill(jsonReply({ ok: true, status: 200, member: { ...MEMBER_ACTIVE, version: 3 } }));
  });

  await page.getByTestId("member-edit-toggle").click();
  await page.getByTestId("edit-member-holdings").fill("  500 PEAQ, held since launch  ");
  await page.getByTestId("edit-member-submit").click();
  await expect(page.getByTestId("member-edit-form")).not.toBeVisible();
  expect(captured).toEqual({ expectedVersion: 2, holdings: "500 PEAQ, held since launch" });
});

// AC (#567): an emptied field is a CLEAR, sent as an explicit null, and a form
// with no change at all never reaches the network.
test("swarm admin: member profile edit clears with null and refuses an empty save", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/members/athena");
  await expect(page.getByRole("heading", { name: /Member athena/ })).toBeVisible();

  let captured: unknown = null;
  let posts = 0;
  await page.route(/\/api\/swarm\/admin\/members\/athena\/update$/, async (route) => {
    posts += 1;
    captured = route.request().postDataJSON();
    return route.fulfill(jsonReply({ ok: true, status: 200, member: { ...MEMBER_ACTIVE, version: 3 } }));
  });

  await page.getByTestId("member-edit-toggle").click();
  await page.getByTestId("edit-member-submit").click();
  await expect(page.getByText("Nothing changed.")).toBeVisible();
  expect(posts).toBe(0);

  await page.getByTestId("edit-member-tagline").fill("");
  await page.getByTestId("edit-member-submit").click();
  await expect(page.getByTestId("member-edit-form")).not.toBeVisible();
  expect(captured).toEqual({ expectedVersion: 2, tagline: null });
  expect(posts).toBe(1);
});

// AC (#567): `stale_version` is the only 409 updateMemberAdmin() emits, and the
// only one whose fix is "reload and retry". Every other 409 is rendered
// verbatim — the client must not attach reload advice to a conflict a reload
// cannot clear. The second leg here exercises the client's own passthrough
// branch (and apiErrorText() unwrapping the envelope), NOT a backend error
// shape: the synthetic body stands in for any unrecognised 409.
test("swarm admin: member profile edit gives only stale_version the reload advice", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/members/athena");
  await expect(page.getByRole("heading", { name: /Member athena/ })).toBeVisible();

  await page.route(/\/api\/swarm\/admin\/members\/athena\/update$/, (route) =>
    route.fulfill(jsonReply({ ok: false, status: 409, error: "member is locked by another operation" }, 409)));
  await page.getByTestId("member-edit-toggle").click();
  await page.getByTestId("edit-member-name").fill("Athena Renamed");
  await page.getByTestId("edit-member-submit").click();
  await expect(page.getByText(/member is locked by another operation/)).toBeVisible();
  await expect(page.getByText(/reload and try again/)).not.toBeVisible();

  await page.route(/\/api\/swarm\/admin\/members\/athena\/update$/, (route) =>
    route.fulfill(jsonReply({ ok: false, status: 409, error: "stale_version" }, 409)));
  await page.getByTestId("edit-member-submit").click();
  await expect(page.getByText(/stale version.*reload and try again/)).toBeVisible();
});

// RM-184: the avatar picker posts the file's raw bytes, with its own type, to
// the #626 route, then reloads and shows the upload in the public pages' slot.
// The member id is UUID-shaped because the route refuses any other.
const MEMBER_UPLOADABLE = {
  ...MEMBER_ACTIVE, id: "26e56b8d-341b-4670-9f86-e27848dd0348", handle: "allscale", name: "AllScale", token_hash: undefined,
};
const UPLOADED_PATH = `/api/swarm/members/${MEMBER_UPLOADABLE.id}/avatar?v=abc12345`;
// A real 1x1 PNG: the avatar <img> swaps itself for the derived mark when its
// bytes fail to decode, so a magic number alone would fail the last assertion.
const PNG_BYTES = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");

test("swarm admin: avatar upload posts the raw image and shows the uploaded avatar", async ({ page }) => {
  await mockSwarmApi(page);
  let avatar: unknown = null;
  await page.route(/\/api\/swarm\/admin\/members$/, (route) =>
    route.fulfill(jsonReply({ members: [MEMBER_ACTIVE, { ...MEMBER_UPLOADABLE, avatar }] })));
  let captured: { type: string | null; token: string | null; bytes: number[] } | null = null;
  await page.route(/\/api\/swarm\/admin\/members\/[0-9a-f-]+\/avatar$/, (route) => {
    const req = route.request();
    captured = { type: req.headers()["content-type"] ?? null, token: req.headers()["x-admin-token"] ?? null, bytes: [...(req.postDataBuffer() ?? [])] };
    avatar = { path: UPLOADED_PATH, source_url: null, credit: "Uploaded by admin" };
    return route.fulfill(jsonReply({ ok: true, status: 200, memberId: MEMBER_UPLOADABLE.id, avatar }));
  });
  await page.route(/\/api\/swarm\/members\/[0-9a-f-]+\/avatar(\?.*)?$/, (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: PNG_BYTES }));

  await signIn(page, `/admin/swarm/members/${MEMBER_UPLOADABLE.id}`);
  await expect(page.getByTestId("member-avatar-source")).toHaveText(/Derived mark/);
  await expect(page.getByTestId("member-avatar-upload")).toBeDisabled();

  await page.getByTestId("member-avatar-input").setInputFiles({ name: "allscale.svg", mimeType: "image/svg+xml", buffer: Buffer.from("<svg/>") });
  await expect(page.getByTestId("member-avatar-error")).toHaveText(/SVG is not accepted/);
  await expect(page.getByTestId("member-avatar-upload")).toBeDisabled();

  await page.getByTestId("member-avatar-input").setInputFiles({ name: "allscale.png", mimeType: "image/png", buffer: PNG_BYTES });
  await expect(page.getByTestId("member-avatar-preview")).toHaveAttribute("src", /^data:image\/png;base64,/);
  await page.getByTestId("member-avatar-upload").click();

  await expect(page.getByTestId("member-avatar-source")).toHaveText(/Uploaded here/);
  await expect(page.locator('[data-testid="member-avatar-current"] img')).toHaveAttribute("src", UPLOADED_PATH);
  await expect(page.getByTestId("member-avatar-remove")).toBeVisible();
  expect(captured).toEqual({ type: "image/png", token: ADMIN_PASSWORD, bytes: [...PNG_BYTES] });
});

// RM-184's rung that matters: an upload outranks the curated logo map. Then
// "Stop showing upload" clears the pointer with the member's CURRENT version
// (the upload bumped it) and the curated logo comes back.
test("swarm admin: an upload replaces a curated logo, and stopping it brings the logo back", async ({ page }) => {
  await mockSwarmApi(page);
  const curated = { ...MEMBER_UPLOADABLE, id: "e5171190-73c2-4a33-b06e-9a170df207b5", handle: "dualmint-2", name: "DualMint" };
  const uploaded = `/api/swarm/members/${curated.id}/avatar?v=def67890`;
  let row: Record<string, unknown> = { ...curated, avatar: null, version: 2 };
  await page.route(/\/api\/swarm\/admin\/members$/, (route) => route.fulfill(jsonReply({ members: [MEMBER_ACTIVE, row] })));
  await page.route(/\/api\/swarm\/admin\/members\/[0-9a-f-]+\/avatar$/, (route) => {
    row = { ...row, avatar: { path: uploaded, source_url: null, credit: "Uploaded by admin" }, version: 3 };
    return route.fulfill(jsonReply({ ok: true, status: 200, memberId: curated.id, avatar: row.avatar }));
  });
  let cleared: unknown = null;
  await page.route(/\/api\/swarm\/admin\/members\/[0-9a-f-]+\/update$/, (route) => {
    cleared = route.request().postDataJSON();
    row = { ...row, avatar: null, version: 4 };
    return route.fulfill(jsonReply({ ok: true, status: 200, member: row }));
  });
  await page.route(/\/api\/swarm\/members\/[0-9a-f-]+\/avatar(\?.*)?$/, (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: PNG_BYTES }));

  const current = page.locator('[data-testid="member-avatar-current"] img');
  await signIn(page, `/admin/swarm/members/${curated.id}`);
  await expect(page.getByTestId("member-avatar-source")).toHaveText(/Curated logo/);
  await expect(current).toHaveAttribute("src", "/avatars/swarm/dualmint.png");

  await page.getByTestId("member-avatar-input").setInputFiles({ name: "dualmint.png", mimeType: "image/png", buffer: PNG_BYTES });
  await page.getByTestId("member-avatar-upload").click();
  await expect(page.getByTestId("member-avatar-source")).toHaveText(/Uploaded here/);
  await expect(current).toHaveAttribute("src", uploaded);

  await page.getByTestId("member-avatar-remove").click();
  await expect(page.getByTestId("member-avatar-source")).toHaveText(/Curated logo/);
  await expect(current).toHaveAttribute("src", "/avatars/swarm/dualmint.png");
  expect(cleared).toEqual({ expectedVersion: 3, avatar: null, reason: "Removed the uploaded avatar." });
});

test("swarm admin: a handle-shaped member id gets no avatar picker", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/members/athena");
  await expect(page.getByTestId("member-avatar-source")).toBeVisible();
  await expect(page.getByTestId("member-avatar-input")).toHaveCount(0);
  await expect(page.getByText(/predates uploads/)).toBeVisible();
});

// AC (#567): client-side validation mirrors the server's shapes so an operator
// is corrected before the round-trip, and a bad value never leaves the page.
// Both bounds are the backend's own: CONTACT_EMAIL_RE and optionalBiases()'s
// 200-char entry limit in api/validation.ts.
test("swarm admin: member profile edit rejects a malformed email and an oversized bias locally", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/members/athena");
  await expect(page.getByRole("heading", { name: /Member athena/ })).toBeVisible();

  let posts = 0;
  await page.route(/\/api\/swarm\/admin\/members\/athena\/update$/, async (route) => {
    posts += 1;
    return route.fulfill(jsonReply({ ok: true, status: 200, member: MEMBER_ACTIVE }));
  });

  await page.getByTestId("member-edit-toggle").click();
  await page.getByTestId("edit-member-contact").fill("not-an-email");
  await page.getByTestId("edit-member-biases").fill("x".repeat(201));
  await page.getByTestId("edit-member-submit").click();

  await expect(page.getByText(/Enter a valid email address/)).toBeVisible();
  await expect(page.getByText(/Each bias must be 200 characters or fewer/)).toBeVisible();
  expect(posts).toBe(0);
});

// swarm_members has no slug column: validateMemberAdminPatch()'s
// MEMBER_ADMIN_KEYS omits `slug` and the route answers `unknown field: slug`.
// The form must therefore offer no slug affordance at all — this is the guard
// that a later change cannot reintroduce one without the column.
test("swarm admin: member profile edit offers no slug field the backend would reject", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/members/athena");
  await expect(page.getByRole("heading", { name: /Member athena/ })).toBeVisible();

  await page.getByTestId("member-edit-toggle").click();
  await expect(page.getByTestId("member-edit-form")).toBeVisible();
  await expect(page.getByTestId("edit-member-slug")).toHaveCount(0);

  let captured: unknown = null;
  await page.route(/\/api\/swarm\/admin\/members\/athena\/update$/, async (route) => {
    captured = route.request().postDataJSON();
    return route.fulfill(jsonReply({ ok: true, status: 200, member: { ...MEMBER_ACTIVE, version: 3 } }));
  });
  await page.getByTestId("edit-member-name").fill("Athena Renamed");
  await page.getByTestId("edit-member-submit").click();
  await expect(page.getByTestId("member-edit-form")).not.toBeVisible();
  expect(captured).toEqual({ expectedVersion: 2, name: "Athena Renamed" });
});

// AC (#593): the handle is the one field on this form that moves a PUBLIC URL.
// It must be offered (an operator with no input cannot rename a persona at
// all), it must be validated locally against the server's own shape, and the
// immutable id must be shown beside it and never be editable.
test("swarm admin: member profile edit renames the public handle and never the immutable id", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/members/athena");
  await expect(page.getByRole("heading", { name: /Member athena/ })).toBeVisible();

  // Both names are readable before editing, so the operator can tell which is
  // which. The id is display-only — there is no input for it.
  await expect(page.getByTestId("member-id")).toHaveText("athena");
  await expect(page.getByTestId("member-handle")).toHaveText("athena");

  let posts = 0;
  let captured: unknown = null;
  await page.route(/\/api\/swarm\/admin\/members\/athena\/update$/, async (route) => {
    posts += 1;
    captured = route.request().postDataJSON();
    return route.fulfill(jsonReply({ ok: true, status: 200, member: { ...MEMBER_ACTIVE, handle: "noop-analyst", version: 3 } }));
  });

  await page.getByTestId("member-edit-toggle").click();
  await expect(page.getByTestId("edit-member-id")).toHaveCount(0);

  // A malformed handle is caught before the round-trip, exactly like the email.
  await page.getByTestId("edit-member-handle").fill("Noop Analyst");
  await page.getByTestId("edit-member-submit").click();
  await expect(page.getByText(/lowercase kebab-case/)).toBeVisible();
  expect(posts).toBe(0);

  await page.getByTestId("edit-member-handle").fill("noop-analyst");
  await page.getByTestId("edit-member-submit").click();
  await expect(page.getByTestId("member-edit-form")).not.toBeVisible();
  // ONLY the handle is sent — the id is not in the patch at any point.
  expect(captured).toEqual({ expectedVersion: 2, handle: "noop-analyst" });
  expect(posts).toBe(1);
});

test("swarm admin: member filters, one-time credential reveal, and redacted detail JSON", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm");
  await page.getByRole("button", { name: "Members" }).click();

  await page.getByTestId("member-filter-applied").click();
  await expect(page.getByRole("cell", { name: "Nova", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "Athena", exact: true })).toHaveCount(0);

  await page.getByTestId("member-filter-active").click();
  await expect(page.getByRole("cell", { name: "Athena", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "Nova", exact: true })).toHaveCount(0);

  await page.getByTestId("member-filter-applied").click();
  await page.getByRole("cell", { name: "Nova", exact: true }).click();
  await expect(page.getByRole("heading", { name: /Member nova/ })).toBeVisible();

  await page.getByTestId("member-activate").click();
  // Approve is the one action with NO reason field (RM-45): the backend never
  // persisted it, so requiring it on the common path was a mandatory field that
  // went nowhere. Asserted hidden rather than merely not filled, so re-adding it
  // silently fails here. `x-show` hides without unmounting, hence toBeHidden
  // rather than toHaveCount(0) — same pattern as the public-key field below.
  await expect(page.getByTestId("member-action-reason")).toBeHidden();
  await page.getByTestId("member-approve-operator").fill("Nova Labs");
  await page.getByTestId("member-action-submit").click();

  const tokenEl = page.getByTestId("credential-token");
  await expect(tokenEl).toBeVisible();
  await expect(tokenEl).toHaveText("activated-bearer-token-xyz789");
  await page.getByTestId("credential-dismiss").click();
  await expect(page.getByTestId("credential-modal")).not.toBeVisible();

  // Navigate to a member whose fixture carries a stray token_hash — the
  // rendered detail JSON must never show it raw.
  await page.goto("/admin/swarm/members/athena");
  const detailJson = page.getByTestId("member-json");
  await expect(detailJson).toBeVisible();
  await expect(detailJson).not.toContainText("should-never-render-raw");
  await expect(detailJson).toContainText("[redacted]");
});

// AC: the "Inactive" filter renders the inactive set; manual-add, reactivate,
// and rotate-key each mint and reveal their own one-time credential exactly once.
test("swarm admin: inactive filter, manual-add credential reveal, and reactivate/rotate-key credentials", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm");
  await page.getByRole("button", { name: "Members" }).click();

  await page.getByTestId("member-filter-inactive").click();
  await expect(page.getByRole("cell", { name: "Cleo", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "Athena", exact: true })).toHaveCount(0);
  await expect(page.getByRole("cell", { name: "Nova", exact: true })).toHaveCount(0);

  // Manual-add: drive the form to completion and assert the one-time reveal.
  // Issue #690 — there is NO member-id field any more: the backend mints the id
  // and 400s on a body that names one, so a form still collecting it would send
  // every operator a 400 they cannot act on.
  await page.getByTestId("new-member-toggle").click();
  await expect(page.getByTestId("member-id")).toHaveCount(0);
  await page.getByTestId("member-name").fill("New Member");
  await page.getByTestId("member-public-key").fill("pubkey-abc");
  await page.getByTestId("member-reason").fill("Manually adding this member for coverage.");
  const addPost = page.waitForRequest(
    (r) => r.method() === "POST" && new URL(r.url()).pathname === "/api/swarm/admin/members",
  );
  await page.getByTestId("member-submit").click();
  // The REQUEST is asserted, not just the rendered result: "the field is gone
  // from the DOM" would still pass if the submit handler kept sending one.
  expect(JSON.parse((await addPost).postData() ?? "{}")).not.toHaveProperty("memberId");

  const addToken = page.getByTestId("credential-token");
  await expect(addToken).toBeVisible();
  await expect(addToken).toHaveText("member-bearer-token-abc123");
  // The id in the reveal is the SERVER's (the mock returns `new-member`), which
  // is the only place the operator can learn what their member was seated as.
  await expect(page.getByTestId("credential-modal")).toContainText("new-member");
  await page.getByTestId("credential-dismiss").click();
  await expect(page.getByTestId("credential-modal")).not.toBeVisible();

  // Reactivate: Cleo is inactive, so `member-reactivate` is the offered
  // action. Unlike rotate-key, reactivate does NOT take a new public key (it
  // reuses the member's last on-file key) — the public-key field stays
  // hidden for this action.
  await page.getByTestId("member-filter-inactive").click();
  await page.getByRole("cell", { name: "Cleo", exact: true }).click();
  await expect(page.getByRole("heading", { name: /Member cleo/ })).toBeVisible();

  await page.getByTestId("member-reactivate").click();
  await expect(page.getByTestId("member-action-public-key")).toBeHidden();
  await page.getByTestId("member-action-reason").fill("Reactivating after cooldown period.");
  await page.getByTestId("member-action-submit").click();

  const reactivateToken = page.getByTestId("credential-token");
  await expect(reactivateToken).toBeVisible();
  await expect(reactivateToken).toHaveText("reactivated-bearer-token-def456");
  await page.getByTestId("credential-dismiss").click();
  await expect(page.getByTestId("credential-modal")).not.toBeVisible();

  // Rotate key: Athena is active, so `member-rotate-key` is offered; its
  // response mints a distinct fresh credential, shown exactly once.
  await page.goto("/admin/swarm/members/athena");
  await expect(page.getByRole("heading", { name: /Member athena/ })).toBeVisible();

  await page.getByTestId("member-rotate-key").click();
  await page.getByTestId("member-action-public-key").fill("new-pubkey-2");
  await page.getByTestId("member-action-reason").fill("Rotating key due to suspected exposure.");
  await page.getByTestId("member-action-submit").click();

  const rotateToken = page.getByTestId("credential-token");
  await expect(rotateToken).toBeVisible();
  await expect(rotateToken).toHaveText("rotated-bearer-token-ghi789");
  await expect(rotateToken).not.toHaveText("reactivated-bearer-token-def456");
});

// AC (issue #794): the remedy a refusal names has to be ON THE PAGE for the
// member the refusal strands.
//
// Since issue #789, reactivate answers 409 CARRIED_KEY_UNREGISTRABLE when the
// member's on-file public key is a low-order point registered before that gate
// shipped (what backend/scripts/scan-low-order-keys.ts looks for). The sentence
// names one way out — "use rotate-key with a freshly generated publicKey" — and
// the member reading it is INACTIVE by construction, because reactivate is the
// path that refused. `canRotateKey()` used to be active-only, so the button
// that sentence names was not rendered on the one page that showed the
// sentence: an operator dead-end with no in-product exit. This drives the whole
// loop — refusal, then remedy — on an inactive member.
test("swarm admin: an inactive member refused reactivation can take the rotate-key remedy the 409 names", async ({ page }) => {
  await mockSwarmApi(page);
  // Registered AFTER mockSwarmApi so it wins — Playwright matches routes
  // last-registered-first. Cleo stands in for the pre-gate member of #793.
  const carriedKeyRefusal =
    "member's on-file public key is not a valid Ed25519 public key (or is a low-order point) " +
    "and cannot be carried forward; use rotate-key with a freshly generated publicKey";
  await page.route(/\/api\/swarm\/admin\/members\/cleo\/reactivate$/, (route) =>
    route.fulfill(jsonReply({ ok: false, status: 409, error: carriedKeyRefusal }, 409)));

  await signIn(page, "/admin/swarm");
  await page.goto("/admin/swarm/members/cleo");
  await expect(page.getByRole("heading", { name: /Member cleo/ })).toBeVisible();

  // THE FIX. Rotate key renders for an inactive member, alongside Reactivate.
  // Asserted before the refusal is even provoked: the affordance must exist
  // whenever the member could need it, not only after an error puts it there.
  await expect(page.getByTestId("member-rotate-key")).toBeVisible();
  await expect(page.getByTestId("member-reactivate")).toBeVisible();

  // The refusal, rendered as the sentence the server sent.
  await page.getByTestId("member-reactivate").click();
  await page.getByTestId("member-action-reason").fill("Reactivating after the pre-gate key scan.");
  await page.getByTestId("member-action-submit").click();
  const confirmModal = page.getByTestId("member-action-confirm");
  await expect(confirmModal.getByText(carriedKeyRefusal)).toBeVisible();
  // NOT the stale-version advice (#567's rule): a reload cannot clear this 409,
  // so telling the operator to reload would be an endless loop past the one
  // sentence that names the way out.
  await expect(page.getByText(/stale version/)).toHaveCount(0);

  // And the way out is reachable from here, with no curl and no other page.
  await confirmModal.getByRole("button", { name: "Cancel" }).click();
  await page.getByTestId("member-rotate-key").click();
  await page.getByTestId("member-action-public-key").fill("freshly-generated-pubkey");
  await page.getByTestId("member-action-reason").fill("Rotating to a freshly generated key, per the refusal.");
  await page.getByTestId("member-action-submit").click();

  await expect(page.getByTestId("credential-token")).toHaveText("cleo-rotated-bearer-token-jkl012");
});

// AC: session scheduling reason/ISO-ordering validation + UTC/local rendering
// + roster snapshot + disabled illegal-transition controls. "Linked jobs" is
// gone (no session-scoped job read exists on the real backend — see
// mockSwarmApi's header comment), and legal actions are now the 5 real
// action names, computed client-side from the session's `state`.
// AC (issue #1026, D55 decision 4; admin-surface.md US-C4): sessions are
// OBSERVED. The overview offers no schedule form, the session page offers no
// lifecycle control, and nothing the pages do posts a retired session verb.
// The create form's own validation was retired with the create route.
test("swarm admin: sessions are observe-only — no schedule form, UTC/local timeline, roster, and no lifecycle control", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm");
  await page.getByRole("button", { name: "Sessions" }).click();
  await expect(page.getByTestId("sessions-observe-only")).toBeVisible();
  await expect(page.getByTestId("new-session-toggle")).toHaveCount(0);
  await expect(page.getByTestId("session-form")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Schedule/ })).toHaveCount(0);

  await page.goto("/admin/swarm/sessions/sess-1");
  // Timeline has only Window closes / Published (no version/briefOpensAt/
  // publishAt — no GET route exposes them).
  await expect(page.locator(".adm-meta-grid").getByText("2026-07-20 20:00:00 UTC")).toBeVisible();
  await expect(page.getByText(/local\)/)).toHaveCount(1);

  await expect(page.getByRole("cell", { name: "Athena", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "Nova", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "Robotmoney", exact: true })).toBeVisible();

  // No lifecycle control of any kind, in any state the fixture can hold.
  await expect(page.getByTestId("lifecycle-observe-only")).toBeVisible();
  for (const action of ["close", "reopen", "aggregate", "judge", "publish", "cancel"]) {
    await expect(page.getByTestId(`session-action-${action}`)).toHaveCount(0);
  }
  await expect(page.getByTestId("session-action-confirm")).toHaveCount(0);
  // A collecting epoch's roster is locked from its first instant, so no roster
  // edit is offered either.
  await expect(page.getByTestId("roster-add")).toBeHidden();
  await expect(page.getByTestId("roster-excuse-nova")).toBeHidden();
  expect(retiredSessionCalls(page)).toEqual([]);
});

// AC (issue #767): the shadow soak is READABLE from the admin session page.
// Before this panel, `swarm_session_judgements` had no route and no UI —
// grading a soak meant psql against production. The two facts asserted here are
// the two the table used to be silent about, and NEITHER is derivable from
// `mode`: an `enforce` opinion that did not reach its session, and a `model`
// answer that was partially trimmed.
test("swarm admin: the consensus-judge panel names what the judge said, whether it applied, and what was dropped", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/sessions/sess-1");

  // Rendered on a `collecting` session, not only a `judged` one: a shadow run
  // records an opinion and never moves the state, so gating on `judged` would
  // hide the whole soak.
  const inForce = page.getByTestId("judgement-in-force");
  await expect(inForce).toBeVisible();
  await expect(inForce).toContainText("enforce");
  await expect(inForce).toContainText("NOT applied");
  await expect(inForce).toContainText("session_no_longer_writable");
  // Issue #922: the in-force judgement's judgedByMemberId ("athena") resolves
  // through the mocked admin members route to a display name, not the raw id.
  await expect(page.getByTestId("judgement-in-force-judged-by")).toHaveText("Athena (athena)");

  const rows = page.getByTestId("judgements-table").locator("tbody tr");
  // 2 judgement rows + 2 (initially hidden) detail rows.
  await expect(rows).toHaveCount(4);
  await expect(page.getByTestId("judgements-empty")).toBeHidden();

  // The NAMED row (issue #922) — same resolution as the in-force summary above.
  await expect(page.getByTestId("judgement-judged-by-2")).toHaveText("Athena (athena)");
  // The ANONYMOUS row falls back to the raw judgedBy string: there is no
  // member id to resolve, and 'robotmoney-in-house' is not itself a member.
  await expect(page.getByTestId("judgement-judged-by-1")).toHaveText("robotmoney-in-house");

  // The trimmed shadow run reads as a MODEL answer that lost material — not as
  // a fallback, and not as a clean one.
  const trimmed = page.getByTestId("judgement-row-1");
  await expect(trimmed).toContainText("recorded only (shadow)");
  await expect(trimmed).toContainText("PARTIAL");
  await expect(trimmed).toContainText("2 position(s), 1 disagreement(s) dropped");

  await expect(page.getByTestId("judgement-detail-2")).toBeHidden();
  await page.getByTestId("judgement-toggle-2").click();
  const detail = page.getByTestId("judgement-detail-2");
  await expect(detail).toBeVisible();
  await expect(detail).toContainText("The enforce opinion that missed its session.");
  await expect(detail).toContainText("hold");
  await expect(detail).toContainText("one dissent unresolved");
});

// AC: roster/recommendation matrix — one row per roster snapshot, distinct
// derived states, read-only recommendation detail, collapsed disclosure.
// The disclosure no longer shows a signature/canonicalPayload/nonce — no
// route anywhere returns them; it shows verified/body/memoUrl instead (see
// swarm-session.js's header comment for the full route composition).
test("swarm admin: roster matrix states, filter, and collapsed recommendation disclosure", async ({ page }) => {
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/sessions/sess-1");

  const rows = page.getByTestId("roster-table").locator("tbody tr");
  // 3 roster rows + 3 (initially hidden) disclosure rows + 1 (hidden) empty-state row.
  await expect(rows).toHaveCount(7);

  await expect(page.getByTestId("disclosure-row-athena")).toBeHidden();
  await expect(page.getByTestId("disclosure-toggle-athena")).toBeVisible();
  await page.getByTestId("disclosure-toggle-athena").click();
  const disclosure = page.getByTestId("disclosure-row-athena");
  await expect(disclosure).toBeVisible();
  await expect(disclosure).toContainText("Verified: yes");
  await expect(disclosure).toContainText("Rotate into WOON.");

  await page.getByTestId("roster-filter").selectOption("submitted");
  await expect(page.getByRole("cell", { name: "Athena", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "Nova", exact: true })).toHaveCount(0);

  // Nova/Robotmoney are on the frozen `expected` roster but never submitted —
  // derived as "absent" (rowStatus()), since the backend roster row itself
  // only ever says expected/excused.
  await page.getByTestId("roster-filter").selectOption("absent");
  await expect(page.getByRole("cell", { name: "Robotmoney", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "Nova", exact: true })).toBeVisible();

  // No admin control can edit or delete the accepted recommendation itself —
  // the only per-row controls are the disclosure toggle and roster
  // add/excuse/restore, never an edit/delete on the recommendation.
  await expect(page.getByText("Edit recommendation")).toHaveCount(0);
  await expect(page.getByText("Delete recommendation")).toHaveCount(0);
});

// AC: an `excused` roster row renders distinctly, is isolated by the
// "excused" filter, and the excuse/restore controls each hit their OWN POST
// endpoint (never a single PATCH with an `operation` field), body `{memberId}`
// only — no `version` (roster rows aren't optimistic-locked on the real backend).
test("swarm admin: excused roster row renders distinctly and excuse/restore submit roster mutations", async ({ page }) => {
  const excusedRosterRows: RosterRowFixture[] = [
    ...baseRosterRows(),
    { member_id: "ren", member_name: "Ren", member_lens: "growth", status: "excused",
      included_at: "2026-07-19T00:00:00.000Z", excused_at: "2026-07-19T01:00:00.000Z",
      reason: "Conflict of interest disclosed." },
  ];
  // A LEGACY `scheduled` session: the only state whose roster still takes
  // edits. An epoch is born `collecting` with its roster locked (the
  // observe-only test above asserts no edit control is offered there).
  await mockSwarmApi(page, { rosterRows: excusedRosterRows, session: sessionSummary({ state: "scheduled" }) });
  await signIn(page, "/admin/swarm/sessions/sess-1");

  // The excused row renders distinctly (its own state cell) alongside the
  // submitted/expected/absent rows already covered by the matrix test above.
  const renRow = page.getByRole("row", { name: /Ren/ });
  await expect(renRow).toBeVisible();
  await expect(renRow).toContainText("excused");

  await page.getByTestId("roster-filter").selectOption("excused");
  await expect(page.getByRole("cell", { name: "Ren", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "Athena", exact: true })).toHaveCount(0);
  await page.getByTestId("roster-filter").selectOption("all");

  // Restore Ren (excused → expected) — its own endpoint, body {memberId, reason}.
  let capturedRestore: unknown = null;
  await page.route(/\/api\/swarm\/admin\/sessions\/sess-1\/roster\/restore$/, async (route) => {
    capturedRestore = route.request().postDataJSON();
    return route.fulfill(jsonReply({ ok: true, status: 200, sessionId: "sess-1", memberId: "ren" }));
  });
  await page.getByTestId("roster-restore-ren").click();
  await expect(page.getByTestId("roster-form")).toBeVisible();
  await page.getByTestId("roster-reason").fill("Restoring Ren to the roster ahead of window close.");
  await page.getByTestId("roster-submit").click();
  await expect(page.getByTestId("roster-form")).not.toBeVisible();
  expect(capturedRestore).toMatchObject({
    memberId: "ren", reason: "Restoring Ren to the roster ahead of window close.",
  });
  expect(capturedRestore).not.toHaveProperty("operation");
  expect(capturedRestore).not.toHaveProperty("version");

  // Excuse Nova (expected → excused) — its own endpoint, body {memberId}.
  let capturedExcuse: unknown = null;
  await page.route(/\/api\/swarm\/admin\/sessions\/sess-1\/roster\/excuse$/, async (route) => {
    capturedExcuse = route.request().postDataJSON();
    return route.fulfill(jsonReply({ ok: true, status: 200, sessionId: "sess-1", memberId: "nova" }));
  });
  await page.getByTestId("roster-excuse-nova").click();
  await expect(page.getByTestId("roster-form")).toBeVisible();
  await page.getByTestId("roster-reason").fill("Excusing Nova due to a scheduling conflict.");
  await page.getByTestId("roster-submit").click();
  await expect(page.getByTestId("roster-form")).not.toBeVisible();
  // The API answers 400 to a `reason` without `force`, so a plain excuse sends only the member.
  expect(capturedExcuse).toEqual({ memberId: "nova" });
});

// AC: aggregate fields render from a read-only aggregated session. Unlike the
// original invented AdminSessionAggregate DTO, this data is the REAL
// persisted shape (swarm/domain.ts aggregateSession() writes
// swarmRecommendation + synthesis onto the session row itself; toSession()
// reads them straight back — no sourceRecommendationIds field exists).
test("swarm admin: aggregate view renders quorum, stance counts, synthesis, and consensus", async ({ page }) => {
  await mockSwarmApi(page, {
    session: sessionSummary({
      state: "aggregated",
      synthesis: "The swarm reads a bullish tilt across the panel.",
      swarmRecommendation: {
        quorum: { active: 3, submitted: 1, absent: ["nova", "robotmoney"], participation: 0.33 },
        stances: { bullish: 1, neutral: 0 }, meanConfidence: 0.8,
        consensus: ["Rotate into WOON"], disagreements: [],
      },
    }),
  });
  await signIn(page, "/admin/swarm/sessions/sess-1");

  await expect(page.getByRole("heading", { name: "Aggregate" })).toBeVisible();
  await expect(page.getByText("bullish: 1")).toBeVisible();
  await expect(page.locator(".adm-bullet-list").getByText("Rotate into WOON", { exact: true })).toBeVisible();
  await expect(page.getByText("The swarm reads a bullish tilt across the panel.")).toBeVisible();
});

// AC (admin-surface.md US-C4: "I can see every lifecycle transition the
// scheduler made, and I cannot fire one myself"): the Lifecycle panel marks
// each epoch step done/current/pending, and marks judging/judged SKIPPED on a
// session published under judge mode `off` (no judgement on record) — the
// lifecycle actions that used to stand here were retired with their routes
// (D55 decision 4).
test("swarm admin: the lifecycle panel shows the steps the scheduler made, and fires none", async ({ page }) => {
  // Collecting: the first step is current, the rest pending.
  await mockSwarmApi(page);
  await signIn(page, "/admin/swarm/sessions/sess-1");
  const step = (state: string) => page.getByTestId(`lifecycle-step-${state}`);
  await expect(step("collecting")).toHaveAttribute("data-status", "current");
  for (const later of ["window_closed", "aggregated", "judging", "judged", "published"]) {
    await expect(step(later)).toHaveAttribute("data-status", "pending");
  }

  // Judged under enforce (the fixture carries judgements): every earlier step
  // done, judged current, published pending.
  await mockSwarmApi(page, { session: sessionSummary({ state: "judged" }) });
  await page.goto("/admin/swarm/sessions/sess-1");
  for (const done of ["collecting", "window_closed", "aggregated", "judging"]) {
    await expect(step(done)).toHaveAttribute("data-status", "done");
  }
  await expect(step("judged")).toHaveAttribute("data-status", "current");
  await expect(step("published")).toHaveAttribute("data-status", "pending");

  // Published under judge mode `off`: no judgement on record, so the judging
  // steps were skipped rather than passed.
  await mockSwarmApi(page, {
    session: sessionSummary({ state: "published", publishedAt: "2026-07-20T20:05:00.000Z" }),
  });
  // Registered after mockSwarmApi, so it answers first: no judgement on record.
  await page.route(/\/api\/swarm\/admin\/sessions\/sess-1\/judgements(\?.*)?$/, (route) =>
    route.fulfill(jsonReply({ ok: true, status: 200, sessionId: "sess-1", state: "published", inForce: null, judgements: [] })));
  await page.goto("/admin/swarm/sessions/sess-1");
  for (const done of ["collecting", "window_closed", "aggregated"]) {
    await expect(step(done)).toHaveAttribute("data-status", "done");
  }
  await expect(step("judging")).toHaveAttribute("data-status", "skipped");
  await expect(step("judged")).toHaveAttribute("data-status", "skipped");
  await expect(step("published")).toHaveAttribute("data-status", "current");

  // In every state: no control, and no retired verb was ever posted.
  await expect(page.getByRole("button", { name: /Close window|Reopen|Aggregate|Judge|Publish|Cancel session/ })).toHaveCount(0);
  expect(retiredSessionCalls(page)).toEqual([]);
});

// Audit filters/rendering/redaction coverage moved: issue #159 originally
// shipped its own standalone /admin/audit page + fictional camelCase
// AdminAuditEntry contract, but #155/PR #170's real, backend-backed audit
// feed (snake_case AdminAuditRow, GET /api/admin/audit) landed as an
// in-shell /admin section first — see admin-surface.spec.ts for its
// dedicated, real-shape coverage. The standalone page was a duplicate and
// was removed (PR #172).

// ── Approval decides the role, and records the operator (RM-177) ────────────
// The review route has always taken `role`; approval now always sends one, and
// saves the operator through the versioned edit FIRST, so a failed save never
// approves anyone.

async function openNovaApproval(page: Page): Promise<string[]> {
  const posts: string[] = [];
  page.on("request", (r) => {
    const p = new URL(r.url()).pathname;
    if (r.method() === "POST" && p.startsWith("/api/swarm/admin/members/")) posts.push(p);
  });
  await signIn(page, "/admin/swarm/members/nova");
  await expect(page.getByRole("heading", { name: /Member nova/ })).toBeVisible();
  await page.getByTestId("member-activate").click();
  return posts;
}

test("swarm admin: approving as a judge saves the operator, then reviews with the role", async ({ page }) => {
  await mockSwarmApi(page);
  const bodies: Record<string, unknown>[] = [];
  await page.route(/\/api\/swarm\/admin\/members\/nova\/(update|review)$/, (route) => {
    bodies.push(JSON.parse(route.request().postData() ?? "{}"));
    const isUpdate = route.request().url().endsWith("/update");
    return route.fulfill(jsonReply(isUpdate
      ? { ok: true, status: 200, member: { ...MEMBER_APPLIED, version: 2, operator: "Acme" } }
      : { ok: true, status: 200, memberId: "nova", memberStatus: "active", role: "judge", claimRequired: true }));
  });
  const posts = await openNovaApproval(page);

  // Member is the default; the button names the decision.
  await expect(page.getByTestId("member-approve-role")).toHaveValue("member");
  await expect(page.getByTestId("member-action-submit")).toHaveText("Approve as member");
  await page.getByTestId("member-approve-role").selectOption("judge");
  await expect(page.getByTestId("member-action-submit")).toHaveText("Approve as judge");

  await page.getByTestId("member-approve-operator").fill("  Acme  ");
  await page.getByTestId("member-action-submit").click();
  await expect(page.getByTestId("member-action-confirm")).toBeHidden();

  expect(posts).toEqual(["/api/swarm/admin/members/nova/update", "/api/swarm/admin/members/nova/review"]);
  expect(bodies).toEqual([
    { expectedVersion: 1, operator: "Acme" },
    { decision: "approve", role: "judge" },
  ]);
});

test("swarm admin: approval without an operator sends nothing", async ({ page }) => {
  await mockSwarmApi(page);
  const posts = await openNovaApproval(page);
  await page.getByTestId("member-action-submit").click();
  await expect(page.getByTestId("member-action-confirm")).toContainText("Operator is required.");
  expect(posts).toEqual([]);
});

test("swarm admin: an operator that already runs an active agent blocks approval", async ({ page }) => {
  await mockSwarmApi(page);
  await page.route(/\/api\/swarm\/admin\/members$/, (route) =>
    route.fulfill(jsonReply({ members: [MEMBER_APPLIED, { ...MEMBER_ACTIVE, operator: "Acme" }, MEMBER_INACTIVE] })));
  const posts = await openNovaApproval(page);

  await page.getByTestId("member-approve-operator").fill("acme");
  await expect(page.getByTestId("member-approve-conflict")).toHaveText("Athena already runs for Acme.");
  await page.getByTestId("member-action-submit").click();
  await expect(page.getByTestId("member-action-confirm")).toContainText("Each operator runs one agent.");
  expect(posts).toEqual([]);

});

// `robotmoney` makes an agent in-house, and an in-house judge skips the
// third-party gate and can become the judge whose verdict every session adopts.
// Approval never sets it, and never suggests it.
test("swarm admin: approval refuses the in-house operator and does not suggest it", async ({ page }) => {
  await mockSwarmApi(page);
  await page.route(/\/api\/swarm\/admin\/members$/, (route) =>
    route.fulfill(jsonReply({ members: [MEMBER_APPLIED, { ...MEMBER_ACTIVE, operator: "robotmoney" }, { ...MEMBER_INACTIVE, operator: "Acme" }] })));
  const posts = await openNovaApproval(page);
  await expect(page.locator("#member-operator-options option")).toHaveCount(1);
  await expect(page.locator("#member-operator-options option")).toHaveAttribute("value", "Acme");

  await page.getByTestId("member-approve-role").selectOption("judge");
  await page.getByTestId("member-approve-operator").fill("RobotMoney");
  await page.getByTestId("member-action-submit").click();
  await expect(page.getByTestId("member-action-confirm")).toContainText("reserved for in-house agents");
  expect(posts).toEqual([]);
});

test("swarm admin: a failed operator save never sends the review", async ({ page }) => {
  await mockSwarmApi(page);
  await page.route(/\/api\/swarm\/admin\/members\/nova\/update$/, (route) =>
    route.fulfill(jsonReply({ error: "stale_version" }, 409)));
  const posts = await openNovaApproval(page);
  await page.getByTestId("member-approve-operator").fill("Acme");
  await page.getByTestId("member-action-submit").click();
  await expect(page.getByTestId("member-action-confirm")).toContainText("stale version");
  expect(posts).toEqual(["/api/swarm/admin/members/nova/update"]);
});

test("swarm admin: a failed review after the operator saved says so and keeps the dialog", async ({ page }) => {
  await mockSwarmApi(page);
  await page.route(/\/api\/swarm\/admin\/members\/nova\/review$/, (route) =>
    route.fulfill(jsonReply({ error: "roster is full" }, 409)));
  await openNovaApproval(page);
  await page.getByTestId("member-approve-role").selectOption("judge");
  await page.getByTestId("member-approve-operator").fill("Acme");
  await page.getByTestId("member-action-submit").click();
  const dialog = page.getByTestId("member-action-confirm");
  await expect(dialog).toContainText("Operator saved, but approval failed: roster is full");
  // The decision survives the reload, so a retry is one click.
  await expect(page.getByTestId("member-approve-role")).toHaveValue("judge");
  await expect(page.getByTestId("member-action-submit")).toHaveText("Approve as judge");
});

// Issue 1371 (docs/technical/referrals-spec.md §4, §5, §6): the admin member page
// shows the member's referral code, state, terms and both times, read-only, and
// the swarm overview's Referral corrections tab shows the correction log
// read-only. Mocked API; synthetic codes.
test("swarm admin: the member page shows the referral code read-only, with its state and times", async ({ page }) => {
  await mockSwarmApi(page);
  const referral = { code: "rm_athena", state: "scheduled", enabled: false, termsVersion: "2026-10", enabledAt: "2027-01-01T00:00:00Z", disabledAt: null };
  await page.route(/\/api\/swarm\/admin\/members$/, (route) =>
    route.fulfill(jsonReply({ members: [MEMBER_APPLIED, { ...MEMBER_ACTIVE, referral }, MEMBER_INACTIVE] })));
  await signIn(page, "/admin/swarm/members/athena");
  await expect(page.getByTestId("member-referral-code")).toHaveText("rm_athena");
  await expect(page.getByTestId("member-referral-state")).toHaveText("Scheduled (not active yet)");
  await expect(page.getByTestId("member-referral-terms")).toHaveText("2026-10");
  await expect(page.getByTestId("member-referral-enabled-at")).toHaveText("2027-01-01 00:00:00 UTC");
  await expect(page.getByTestId("member-referral-disabled-at")).toHaveText("—");
  await expect(page.getByTestId("member-referral-readonly")).toContainText("Read-only");
  // Nothing on the section is a control.
  await expect(page.getByTestId("member-referral").locator("button, input, select, textarea")).toHaveCount(0);
});

test("swarm admin: a member with no referral code says so", async ({ page }) => {
  await mockSwarmApi(page);
  await page.route(/\/api\/swarm\/admin\/members$/, (route) =>
    route.fulfill(jsonReply({ members: [MEMBER_APPLIED, { ...MEMBER_ACTIVE, referral: null }, MEMBER_INACTIVE] })));
  await signIn(page, "/admin/swarm/members/athena");
  await expect(page.getByTestId("member-referral-none")).toBeVisible();
  await expect(page.getByTestId("member-referral-code")).toHaveCount(0);
});

test("swarm admin: the Referral corrections tab lists the log read-only with each entry's check", async ({ page }) => {
  await mockSwarmApi(page);
  const requests: string[] = [];
  await page.route("**/api/admin/referrals/corrections", (route) => {
    requests.push(route.request().method());
    return route.fulfill(jsonReply({
      logDigest: "a".repeat(64),
      corrections: [
        {
          id: "c-1", kind: "verified", chainId: 8453, wallet: "0x" + "11".repeat(20), code: "rm_athena",
          deposit: { transactionHash: "0x" + "ab".repeat(32), logIndex: 2 }, recordedAt: "2027-01-02T00:00:00Z", recordedBy: "ops", reason: "lookup timed out",
          signature: { scheme: "eip191", expiresAt: "2027-02-01T00:00:00Z", nonce: "n-1", message: "Robot Money referral correction", signature: "0x" + "22".repeat(65) },
          revocation: null, check: { status: "accepted", problems: [] },
        },
        {
          id: "o-1", kind: "override", chainId: 8453, wallet: "0x" + "33".repeat(20), code: "rm_site",
          deposit: { transactionHash: "0x" + "cd".repeat(32), logIndex: 4 }, recordedAt: "2027-01-03T00:00:00Z", recordedBy: "ops", reason: "confirmed in our 1:1 channel",
          signature: null, revocation: { id: "r-1", recordedAt: "2027-01-04T00:00:00Z", recordedBy: "ops", reason: "withdrawn" }, check: { status: "rejected", problems: ["code rm_site is not in the registry"] },
        },
      ],
    }));
  });
  await signIn(page, "/admin/swarm");
  await page.getByTestId("tab-referrals").click();
  await expect(page.getByTestId("referral-correction-row")).toHaveCount(2);
  await expect(page.getByTestId("referral-corrections")).toContainText("verified (eip191)");
  await expect(page.getByTestId("referral-corrections")).toContainText("not in the registry");
  await expect(page.getByTestId("referral-corrections")).toContainText("2027-01-04 00:00:00 UTC by ops: withdrawn");
  await expect(page.getByTestId("referral-corrections-readonly")).toContainText("nothing here writes");
  await expect(page.getByTestId("referral-corrections").locator("button, input, select, textarea")).toHaveCount(0);
  expect(requests).toEqual(["GET"]);
});
