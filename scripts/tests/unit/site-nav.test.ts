// The site nav (RM-124): the served markup in index.html and the sections in
// lib/site-nav.js that router.js syncNav() lights. Two hand-kept lists that
// must agree, and one promise:
// every link in the nav reaches a page that exists.
//
// Behaviour in the browser (hover, keys, the phone sheet) is
// frontend/test/browser/site-nav.spec.ts.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NAV_SECTIONS, isCurrentLink, navSectionFor } from "../../../frontend/public/assets/js/app/lib/site-nav.js";
import { NOT_FOUND_VIEW, viewFor } from "../../../frontend/public/assets/js/app/routes.js";

const pub = join(import.meta.dir, "../../../frontend/public");
const html = readFileSync(join(pub, "index.html"), "utf8");
const nav = html.slice(html.indexOf('<nav class="nav'), html.indexOf("</nav>"));

// One entry per group, in bar order: its key and the links inside it.
const groups = nav
  .slice(0, nav.indexOf('<div class="nav__ctas">'))
  .split('<li class="nav__group')
  .slice(1)
  .map((chunk) => ({
    key: /data-nav-section="([a-z]+)"/.exec(chunk)?.[1] ?? "",
    hrefs: [...chunk.matchAll(/href="([^"]+)"/g)].map((m) => m[1]),
    chunk,
  }));

describe("navSectionFor", () => {
  test.each([
    ["/vault/rmagent", "vaults"],
    ["/vault", "vaults"],
    ["/model-portfolio", "vaults"],
    ["/allocation", "vaults"],
    ["/treasury", "company"],
    ["/performance", "company"],
    ["/swarm/subjects/robotmoney-vault", "vaults"],
    ["/swarm", "swarm"],
    ["/swarm/", "swarm"],
    ["/swarm/subjects/robotmoney-allocation", "swarm"],
    ["/swarm/subjects/robotmoney-treasury", "company"],
    ["/swarm/members/athena", "swarm"],
    ["/swarm/apply", "swarm"],
    ["/committee/members/athena", "swarm"],
    ["/regime", "research"],
    ["/regime/indicators", "research"],
    ["/regime-detection", "research"],
    ["/blog", "research"],
    ["/blog/ai-ate-the-bull-market", "research"],
    ["/news", "company"],
    ["/blog/peaq-partnership", "company"],
    ["/blog/announcement", "company"],
    ["/blog/swarm-announcement", "company"],
    ["/research/late-cycle-signals", "research"],
    ["/smart-contract-risks", "research"],
    ["/media/articles", "company"],
    ["/tokenomics", "company"],
    ["/skills", "docs"],
    ["/early-access", "vaults"],
    ["/deposit", "vaults"],
    ["/docs/investment-swarm/api-reference", "docs"],
    ["/changelog", "docs"],
  ])("%s is in %s", (path, key) => {
    expect(navSectionFor(path)).toBe(key);
  });

  test.each(["/", "/disclaimer", "/vaults", "/vaults/abc", "/regimes", "/docsx", "/admin/swarm"])(
    "%s is in no section",
    (path) => {
      expect(navSectionFor(path)).toBeNull();
    },
  );
});

describe("isCurrentLink", () => {
  test("a page address matches its own path, trailing slash or not", () => {
    expect(isCurrentLink("/swarm", "/swarm")).toBe(true);
    expect(isCurrentLink("/swarm", "/swarm/")).toBe(true);
    expect(isCurrentLink("/", "/")).toBe(true);
  });
  test("a link to a section of a page is never current", () => {
    expect(isCurrentLink("/swarm#members", "/swarm")).toBe(false);
  });
  test("a parent page is not current on its children", () => {
    expect(isCurrentLink("/regime", "/regime/indicators")).toBe(false);
  });
});

describe("the nav markup", () => {
  test("its groups are the sections, in the same order", () => {
    expect(groups.map((g) => g.key)).toEqual(NAV_SECTIONS.map((s) => s.key));
  });

  test("every group's links sit in that group's section", () => {
    for (const g of groups) {
      for (const href of g.hrefs) {
        const path = href.split("#")[0];
        if (!path.startsWith("/")) continue; // off the site (Telegram, X)
        if (href.includes("#") && navSectionFor(path) !== g.key) continue; // a section of another group's page (Contracts)
        if (/\.[a-z]+$/.test(path)) continue; // a file (llms.txt), not a page
        expect(`${href} -> ${navSectionFor(path)}`).toBe(`${href} -> ${g.key}`);
      }
    }
  });

  test("every link reaches a page or file that exists, and every anchor exists on it", () => {
    const hrefs = [...nav.matchAll(/href="(\/[^"]*)"/g)].map((m) => m[1]);
    expect(hrefs.length).toBeGreaterThanOrEqual(20);
    for (const href of hrefs) {
      const [path, hash] = href.split("#");
      if (/\.[a-z]+$/.test(path)) {
        expect(existsSync(join(pub, path)), href).toBe(true);
        continue;
      }
      const view = viewFor(path);
      expect(view, href).not.toBe(NOT_FOUND_VIEW);
      expect(existsSync(join(pub, view)), `${href} -> ${view}`).toBe(true);
      if (hash) expect(readFileSync(join(pub, view), "utf8"), href).toContain(`id="${hash}"`);
    }
  });

  // RM-224: rmFUND, the Robot Money Vault, is the one vault, and /vault is its
  // page. rmUSDC is deprecated (30 Nov 2026) and the site stops surfacing it.
  test("the Vaults card names one vault, the Robot Money Vault, with no figure and no sub-vaults", () => {
    const vaults = groups.find((g) => g.key === "vaults")!.chunk;
    expect(vaults).toContain('<a class="nav__item" href="/vault"><span class="nav__item-t">Robot Money Vault</span></a>');
    expect(vaults).not.toContain('href="/vault/');
    expect(vaults).not.toContain("x-text=");
    expect(html).not.toMatch(/href="\/vault\/[a-z]/);
    expect(html).not.toMatch(/rmUSDC|Robot Money USDC/);
  });

  test("the footer lists every page the nav reaches, and nothing that goes nowhere", () => {
    const footer = html.slice(html.indexOf('<footer class="footer">'), html.indexOf("</footer>"));
    const navHrefs = [...nav.matchAll(/href="(\/[^"]*)"/g)].map((m) => m[1]).filter((h) => h !== "/");
    for (const href of navHrefs) expect(footer, href).toContain(`href="${href}"`);
    expect(footer).not.toContain('href="#"');
    for (const href of [...footer.matchAll(/href="(\/[^"#]*)[^"]*"/g)].map((m) => m[1])) {
      if (/\.[a-z]+$/.test(href)) expect(existsSync(join(pub, href)), href).toBe(true);
      else expect(existsSync(join(pub, viewFor(href))), `${href} -> ${viewFor(href)}`).toBe(true);
    }
  });

  test("desktop and phone read one list: no second copy of the links", () => {
    const hrefs = [...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  // Deposit, across the board (David, 4 Dec): the deposit page asks for an
  // early access code, or takes a request for one.
  test("the primary action is Deposit, on the deposit page", () => {
    expect(nav).toMatch(/<a href="\/deposit" class="btn-primary[^"]*nav__cta">Deposit<\/a>/);
  });

  test("what is not built yet is named, marked, and not a link", () => {
    for (const where of [nav, html.slice(html.indexOf('<footer class="footer">'))]) {
      expect(where).not.toContain("/swarm/leaderboard");
      expect(where).toMatch(/<span class="[^"]*--soon" aria-disabled="true">(<span class="nav__item-t">)?Leaderboard(<\/span>)? <span class="rm-soon">Coming soon<\/span><\/span>/);
    }
  });

  test("llms.txt is for machines: in the footer, not in the menu", () => {
    expect(nav).not.toContain('href="/llms.txt"');
    expect(html.slice(html.indexOf('<footer class="footer">'))).toContain('href="/llms.txt"');
  });

  test("a link off the site opens in a new tab and says so", () => {
    for (const [, attrs] of nav.matchAll(/<a ([^>]*href="https?:[^"]+"[^>]*)>/g)) {
      expect(attrs).toContain('target="_blank"');
      expect(attrs).toContain('rel="noopener noreferrer"');
      expect(attrs).toContain("nav__item--out");
    }
  });
});

// RM-190: the deposit skill's docs are gone, their addresses move to
// /early-access, and /skills lists the swarm skill alone. RM-146 brought the
// deposit page back behind early access. Since 4 Dec 2026 (David, RM-224) the
// site's calls to action read Deposit and lead there: the deposit page asks for
// an early access code, or takes a request for one.
// RM-147: /skills lists the rmFUND deposit skill for early access members. Its
// card links its SKILL.md and /early-access, never the gated deposit page.
describe("deposits wait for the vaults", () => {
  const skills = readFileSync(join(pub, "views/skills.html"), "utf8");

  test("the old deposit skill's docs are gone, and the deposit page is back", () => {
    expect(existsSync(join(pub, "views/deposit.html"))).toBe(true);
    for (const v of ["docs/skill", "docs/skill/installation", "docs/skill/commands", "docs/skill/agent-basket"]) {
      expect(existsSync(join(pub, `views/${v}.html`)), v).toBe(false);
    }
  });

  test("/skills lists the swarm skill and the deposit skill, each with its way in", () => {
    expect(skills).not.toContain('id="deposit-skill"');
    expect(skills).toContain('id="swarm-onboarding"');
    expect(skills).toContain('href="/swarm/apply"');
    expect(existsSync(join(pub, "skills/swarm-onboarding/SKILL.md"))).toBe(true);
    expect(skills).toContain('id="robotmoney-deposit"');
    expect(skills).toContain('href="/skills/robotmoney-deposit/SKILL.md"');
    expect(existsSync(join(pub, "skills/robotmoney-deposit/SKILL.md"))).toBe(true);
    expect(skills).not.toContain('href="/deposit"');
  });

  test("the calls to action lead to the deposit page, and nothing links the deposit skill's docs", () => {
    const home = readFileSync(join(pub, "views/home.html"), "utf8");
    const vault = readFileSync(join(pub, "views/robotmoney-vault.html"), "utf8");
    for (const page of [html, home, vault]) expect(page).not.toMatch(/href="\/early-access"[^>]*class="[^"]*(btn-primary|nav__cta)|class="[^"]*(btn-primary|nav__cta)[^"]*"[^>]*href="\/early-access"/);
    expect(home.match(/class="btn-primary" href="\/deposit">Deposit/g)?.length).toBe(3);
    expect(vault).toContain('<a href="/deposit" class="btn-primary">Deposit</a>');
    const pages = [html, ...["home", "tokenomics", "vault", "skills", "faq", "docs"].map((v) => readFileSync(join(pub, `views/${v}.html`), "utf8"))];
    for (const page of pages) expect(page).not.toMatch(/href="\/docs\/skill\b|href="\/skills#/);
  });
});
