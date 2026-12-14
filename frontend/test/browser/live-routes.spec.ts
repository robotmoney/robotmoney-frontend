// The live route sweep (docs/plans/ci-reduction-engineering.md, part 2). Every
// sitemap route, loaded through the real website-server nginx in front of a
// live api (e2e-web's BACKEND_URL), answers with the Content-Security-Policy
// nginx.conf declares, and the browser reports no CSP violation while the page
// renders with live data. e2e-web runs only the specs that need a live api;
// this is the one that holds the security headers the real server sends to a
// browser. The route and header table (scripts/tests/integration/
// website-server-routes.test.ts) holds the same header with no browser and no
// api.
//
// It needs the live stack: scripts/web-client/static-specs.ts names it in
// NOT_STATIC, so web-client's static step never runs it.
import { expect, test } from "./no-object-object.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = process.cwd();
const ORIGIN = "https://robotmoney.network";

function sitemapRoutes(): string[] {
  const xml = readFileSync(join(repoRoot, "frontend/public/sitemap.xml"), "utf8");
  const pattern = new RegExp(`<loc>${ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^<]*)</loc>`, "g");
  return Array.from(xml.matchAll(pattern), (m) => m[1] || "/");
}

const nginx = readFileSync(join(repoRoot, "website-server/nginx.conf"), "utf8");
const CSP = /add_header Content-Security-Policy "([^"]+)"/.exec(nginx)?.[1];

test.beforeAll(() => {
  // Loud, never a silent pass: without a live stack this sweep proves nothing.
  if (!process.env.BACKEND_URL) throw new Error("live-routes.spec.ts needs BACKEND_URL: the live website-server in front of a live api (e2e-web boots one)");
  if (!CSP) throw new Error("website-server/nginx.conf declares no Content-Security-Policy");
});

for (const route of sitemapRoutes()) {
  test(`${route} is served with the nginx CSP and loads with no CSP violation`, async ({ page }) => {
    const violations: string[] = [];
    page.on("console", (m) => {
      if (/Content Security Policy/i.test(m.text())) violations.push(`console: ${m.text()}`);
    });
    await page.addInitScript(() => {
      const w = window as unknown as { __cspViolations: string[] };
      w.__cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) => w.__cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
    const res = await page.goto(route, { waitUntil: "load" });
    expect(res, `${route} answered`).not.toBeNull();
    expect(res!.status(), `${route} status`).toBeLessThan(400);
    expect(res!.headers()["content-security-policy"], `${route} CSP header`).toBe(CSP!);
    // Let deferred scripts and the first live api calls run under the policy.
    await page.waitForTimeout(500);
    const seen = await page.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []);
    expect([...violations, ...seen], `${route} CSP violations`).toEqual([]);
  });
}
