// RM-119. The changelog dropped the roadmap and became a Linear-style log:
// dated entries, an in-progress callout, a tag filter, permalinks. This spec
// boots `bun run preview` itself (same pattern as preview-smoke.spec.ts) so it
// can run locally without a live stack, and still runs in the e2e suite.
//
// Assertions are on the RENDERED page, including computed styles: a source
// grep would still pass if the old two-column roadmap CSS won, or if a capture
// loaded at 0x0.

import { test, expect, type Page, type FrameLocator } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { mockVendorScripts } from "./vendor-scripts.ts";

const repoRoot = process.cwd();

let server: ChildProcess;
let baseUrl: string;

test.beforeAll(async () => {
  server = spawn("bun", ["scripts/preview-server.ts"], {
    cwd: repoRoot,
    env: { ...process.env, PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("preview server did not print its URL within 15s")), 15_000);
    let out = "";
    server.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${m[1]}`);
      }
    });
    server.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`preview server exited early (code ${code})`));
    });
  });
});

test.afterAll(() => {
  server?.kill();
});

test.beforeEach(async ({ page }) => {
  await mockVendorScripts(page);
});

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
  expect(errors).toEqual([]);
}

async function openChangelog(page: Page): Promise<FrameLocator> {
  await page.goto(`${baseUrl}/`);
  const frame = page.frameLocator("#frame");
  await expect(frame.locator(".nav__cta")).toBeAttached({ timeout: 15_000 });
  // Drive the router inside the iframe. The nav is a closed sheet at phone
  // widths, and the preview wrapper's hash replay replaceStates
  // without a popstate, so neither click nor `#/changelog` is reliable here.
  await page.evaluate(() => {
    const win = (document.querySelector("#frame") as HTMLIFrameElement).contentWindow!;
    win.history.pushState({}, "", "/changelog");
    win.dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(frame.locator("h1.cl__h1")).toHaveText("Changelog", { timeout: 15_000 });
  return frame;
}

test("/changelog is a shipped-work log, not a roadmap", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  const frame = await openChangelog(page);

  await expect(frame.locator("h1.cl__h1")).toHaveText("Changelog");
  await expect(frame.getByRole("heading", { name: /roadmap/i })).toHaveCount(0);
  await expect(frame.locator(".cl__entry")).toHaveCount(52);
  // What is coming is the Next release block, not a callout of its own.
  await expect(frame.locator(".cl__now")).toHaveCount(0);
  // The changelog is under Docs; the nav's button is Deposit (David, 4 Dec, RM-224).
  await expect(frame.locator('.nav__panel a[href="/changelog"]')).toHaveText("Changelog");
  await expect(frame.locator(".nav__cta")).toHaveText("Deposit");

  const title = await page.evaluate(() => {
    const iframe = document.querySelector("#frame") as HTMLIFrameElement;
    return iframe.contentDocument?.title ?? "";
  });
  expect(title).toBe("Changelog | Robot Money");

  // The filter factory is `changelogPage()`, not an inline object: arrow
  // functions in an attribute contain `>`, which a naive HTML-to-text strip
  // treats as a tag closer and leaks Alpine source into the extracted prose.
  await expect(frame.locator("section.cl")).toHaveAttribute("x-data", "changelogPage()");

  await expectNoBrowserErrors(errors);
});

// The Next release heading carries the swarm's pulsing In progress chip, and
// only while something is pending: the stamp drops it with the heading.
test("the in-progress chip sits on the Next release heading, its only colour", async ({ page }) => {
  const frame = await openChangelog(page);

  const heading = frame.locator('.cl__month-h[data-release="pending"]');
  if ((await heading.count()) === 0) {
    await expect(frame.locator(".cl__next-chip")).toHaveCount(0);
    return;
  }
  await expect(frame.locator(".cl__next-chip")).toHaveCount(1);
  await expect(heading.locator(".cl__next-chip.rm-sphase--open")).toHaveText("In progress");

  const styles = await page.evaluate(() => {
    const iframe = document.querySelector("#frame") as HTMLIFrameElement;
    const win = iframe.contentWindow!;
    const doc = iframe.contentDocument!;
    const cs = (el: Element) => win.getComputedStyle(el as HTMLElement);
    const probe = doc.createElement("span");
    probe.style.color = "var(--color-text-soft)";
    doc.body.appendChild(probe);
    const soft = cs(probe).color;
    probe.remove();
    const head = doc.querySelector('.cl__month-h[data-release="pending"]');
    const chip = head?.querySelector(".cl__next-chip");
    const entry = doc.querySelector(".cl__entry");
    const frameEl = doc.querySelector(".cl__frame");
    if (!head || !chip || !entry || !frameEl) throw new Error("changelog heading chip or entry missing");
    const before = win.getComputedStyle(chip, "::before");
    const hb = head.getBoundingClientRect();
    const cb = chip.getBoundingClientRect();
    return {
      soft,
      chipColor: cs(chip).color,
      headColor: cs(head).color,
      beforeW: parseFloat(before.width),
      beforeH: parseFloat(before.height),
      // The chip sits inside the heading's box, not under it on a desktop.
      inside: cb.top >= hb.top - 1 && cb.bottom <= hb.bottom + 1,
      boxShadow: [cs(head).boxShadow, cs(entry).boxShadow, cs(frameEl).boxShadow],
    };
  });

  // The in-progress mark every session in progress wears (David, 9 Dec
  // 2026, option B): three 4px squares lighting in turn, in the chip's soft
  // tone, no hue.
  expect(styles.chipColor).toBe(styles.soft);
  expect(styles.beforeW).toBe(18);
  expect(styles.beforeH).toBe(4);
  expect(styles.inside).toBe(true);
  for (const shadow of styles.boxShadow) {
    expect(shadow === "none" || shadow === "").toBe(true);
  }
});

test("the tag filter hides entries that do not carry the tag", async ({ page }) => {
  const frame = await openChangelog(page);

  // In the page, not the nav: the nav has a Swarm button of its own (RM-124).
  const swarm = frame.locator("#view").getByRole("button", { name: "Swarm", exact: true });
  await expect(frame.locator(".cl__count")).toHaveText("52 releases");
  await swarm.click();
  await expect(swarm).toHaveAttribute("aria-pressed", "true");
  await expect(frame.locator(".cl__count")).toHaveText(/\d+ releases in Swarm/);

  const visible = await page.evaluate(() => {
    const iframe = document.querySelector("#frame") as HTMLIFrameElement;
    const win = iframe.contentWindow!;
    return [...iframe.contentDocument!.querySelectorAll(".cl__entry")].filter((el) => {
      return win.getComputedStyle(el as HTMLElement).display !== "none";
    }).length;
  });
  expect(visible).toBeGreaterThan(0);
  expect(visible).toBeLessThan(29);

  await swarm.click();
  await expect(swarm).toHaveAttribute("aria-pressed", "false");
  await expect(frame.locator(".cl__count")).toHaveText("52 releases");
});

// Merged work that is not in production yet sits in one block on top of the
// log and reads "Next release" where the date goes, until
// scripts/changelog-stamp.ts dates it. Whatever the block holds, the label has
// to read as a date does (same face, size, case, tracking and colour), or
// stamping it would visibly move the meta.
test("pending entries read Next release, styled as a date", async ({ page }) => {
  const errors = failOnBrowserErrors(page);
  const frame = await openChangelog(page);

  const pending = frame.locator('.cl__entry[data-release="pending"]');
  const n = await pending.count();
  // Once the release is stamped there is nothing pending: then nothing on the
  // page may still carry the mark or the label. The heading says whether a
  // block is open, since a block can hold Also lines and no entry.
  if ((await frame.locator('.cl__month-h[data-release="pending"]').count()) === 0) {
    await expect(frame.locator('[data-release="pending"], .cl__pending')).toHaveCount(0);
    await expectNoBrowserErrors(errors);
    return;
  }
  // The heading and the Also block are marked too, and the heading comes first.
  // A release can ship with no smaller changes, so the Also block is optional,
  // and with only smaller changes the entries are.
  await expect(frame.locator('.cl__month-h[data-release="pending"]')).toHaveText(/^Next release\s*In progress$/);
  await expect(frame.locator(".cl__month-h").first()).toHaveAttribute("data-release", "pending");
  const also = frame.locator('.cl__also[data-release="pending"]');
  if (await also.count()) await expect(also.locator(".cl__also-h")).toHaveText("Also in the next release");
  // The hero carries no "Updated" line: the top entry's date already says it.
  await expect(frame.locator(".cl__updated")).toHaveCount(0);
  if (n === 0) {
    // An open block with no entry holds Also lines, and no date label is left.
    await expect(also).toHaveCount(1);
    await expect(frame.locator(".cl__pending")).toHaveCount(0);
    await expectNoBrowserErrors(errors);
    return;
  }

  const read = await page.evaluate(() => {
    const iframe = document.querySelector("#frame") as HTMLIFrameElement;
    const win = iframe.contentWindow!;
    const doc = iframe.contentDocument!;
    const pick = (el: Element) => {
      const cs = win.getComputedStyle(el);
      return {
        fontFamily: cs.fontFamily,
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
        color: cs.color,
        textTransform: cs.textTransform,
        letterSpacing: cs.letterSpacing,
      };
    };
    const dated = doc.querySelector(".cl__entry:not([data-release]) .cl__meta time");
    if (!dated) throw new Error("no dated entry to compare with");
    const entries = [...doc.querySelectorAll('.cl__entry[data-release="pending"]')];
    // Pending entries lead the log: none of them comes after a dated one.
    const all = [...doc.querySelectorAll(".cl__entry")];
    const lastPending = Math.max(...entries.map((e) => all.indexOf(e)));
    const firstDated = all.findIndex((e) => !e.hasAttribute("data-release"));
    return {
      date: pick(dated),
      labels: entries.map((e) => {
        const label = e.querySelector(".cl__meta > :first-child");
        return {
          id: e.id,
          href: e.querySelector(".cl__title a")?.getAttribute("href") ?? "",
          tag: label?.tagName ?? "",
          text: label?.textContent ?? "",
          marked: label?.getAttribute("data-release") ?? "",
          hasTime: !!e.querySelector("time"),
          style: label ? pick(label) : null,
        };
      }),
      leads: lastPending < firstDated,
    };
  });

  expect(read.leads).toBe(true);
  expect(read.labels).toHaveLength(n);
  for (const l of read.labels) {
    expect(l.id).toMatch(/^next-[a-z0-9-]+$/);
    expect(l.href).toBe(`#${l.id}`);
    expect(l.tag).toBe("SPAN");
    expect(l.text).toBe("Next release");
    expect(l.marked).toBe("pending");
    expect(l.hasTime).toBe(false);
    expect(l.style).toEqual(read.date);
  }

  await expectNoBrowserErrors(errors);
});

test("the tag filter counts pending entries with the rest", async ({ page }) => {
  const frame = await openChangelog(page);

  for (const name of ["Allocation", "Swarm"]) {
    const button = frame.locator("#view").getByRole("button", { name, exact: true });
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    const tag = name.toLowerCase();
    const seen = await page.evaluate((t) => {
      const iframe = document.querySelector("#frame") as HTMLIFrameElement;
      const win = iframe.contentWindow!;
      const shown = (el: Element) => win.getComputedStyle(el as HTMLElement).display !== "none";
      const entries = [...iframe.contentDocument!.querySelectorAll(".cl__entry")];
      const tagged = entries.filter((e) => (e.getAttribute("data-tags") ?? "").split(" ").includes(t));
      const pendingTagged = tagged.filter((e) => e.getAttribute("data-release") === "pending");
      return {
        tagged: tagged.length,
        visible: entries.filter(shown).length,
        taggedVisible: tagged.every(shown),
        pendingTagged: pendingTagged.length,
        pendingVisible: pendingTagged.every(shown),
        headings: [...iframe.contentDocument!.querySelectorAll(".cl__month-h, .cl__also")].filter(shown).length,
      };
    }, tag);
    expect(seen.pendingVisible).toBe(true);
    expect(seen.taggedVisible).toBe(true);
    expect(seen.visible).toBe(seen.tagged);
    expect(seen.headings).toBe(0);
    await expect(frame.locator(".cl__count")).toHaveText(`${seen.tagged} releases in ${name}`);
    await button.click();
    await expect(frame.locator(".cl__count")).toHaveText("52 releases");
  }
});

// RM-132: one image width down the log. "Allocation against the target" is the
// reference; page captures and Mermaid diagrams take it too, rather than
// running to the full column.
test("every figure takes the log's one image width", async ({ page }) => {
  await openChangelog(page);
  const widths = await page.evaluate(() => {
    const doc = (document.querySelector("#frame") as HTMLIFrameElement).contentDocument!;
    const ref = doc.querySelector('[id$="allocation-against-the-target"] .cl__media') as HTMLElement;
    return {
      ref: Math.round(ref.getBoundingClientRect().width),
      all: [...doc.querySelectorAll(".cl__media")]
        .map((f) => Math.round((f as HTMLElement).getBoundingClientRect().width))
        .filter((w) => w > 0),
    };
  });
  expect(widths.ref).toBeGreaterThan(300);
  expect(widths.all.length).toBeGreaterThanOrEqual(10);
  for (const w of widths.all) expect(w).toBe(widths.ref);
});

test("captures load as real images, and permalinks are the titles", async ({ page }) => {
  const frame = await openChangelog(page);

  const imgs = frame.locator(".cl__win img");
  const n = await imgs.count();
  // 15 since the model portfolio entry (RM-224): the Gold entry's capture showed the old sleeve names.
  expect(n).toBe(15);
  for (let i = 0; i < n; i++) {
    await imgs.nth(i).scrollIntoViewIfNeeded();
    await expect.poll(async () =>
      page.evaluate((idx) => {
        const img = (document.querySelector("#frame") as HTMLIFrameElement)
          .contentDocument!.querySelectorAll(".cl__win img")[idx] as HTMLImageElement;
        return img.complete && img.naturalWidth > 100 && img.naturalHeight > 100
          ? img.getAttribute("src")
          : "";
      }, i),
    ).not.toBe("");
  }

  // The home hero is a muted loop: it plays, and it carries a poster for a
  // reader that runs no JavaScript or asks for reduced motion.
  const clip = frame.locator(".cl__win video");
  await expect(clip).toHaveCount(1);
  await expect(clip).toHaveAttribute("poster", /home-hero\.jpg$/);
  await expect.poll(() => clip.evaluate((v: HTMLVideoElement) => !v.paused && v.videoWidth > 100)).toBe(true);

  const permalink = frame.locator('[id="2026-09-21-a-new-allocation-page"] .cl__title a');
  await expect(permalink).toHaveAttribute("href", "#2026-09-21-a-new-allocation-page");
  await permalink.click();
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const iframe = document.querySelector("#frame") as HTMLIFrameElement;
        return iframe.contentWindow?.location.hash ?? "";
      }),
    )
    .toBe("#2026-09-21-a-new-allocation-page");
});

test("the home hero clip holds still for a reader who asks for reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const frame = await openChangelog(page);
  const clip = frame.locator(".cl__win video");
  await clip.scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  expect(await clip.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
});

test("the hero is full-bleed, and a phone swaps every diagram", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openChangelog(page);

  const desktop = await page.evaluate(() => {
    const iframe = document.querySelector("#frame") as HTMLIFrameElement;
    const win = iframe.contentWindow!;
    const doc = iframe.contentDocument!;
    const hero = doc.querySelector(".cl__hero") as HTMLElement;
    const shown = (sel: string) => [...doc.querySelectorAll(sel)].map((e) => win.getComputedStyle(e).display);
    const box = hero.getBoundingClientRect();
    return {
      heroW: box.width,
      heroX: box.x,
      clientW: doc.documentElement.clientWidth,
      wideDisplay: shown(".cl__dg--wide"),
      narrowDisplay: shown(".cl__dg--narrow"),
    };
  });
  expect(Math.abs(desktop.heroW - desktop.clientW)).toBeLessThanOrEqual(2);
  expect(desktop.heroX).toBeLessThanOrEqual(1);
  // Three diagrams: the receipt, the judge's role and where a deposit goes.
  expect(desktop.wideDisplay).toHaveLength(3);
  expect(desktop.wideDisplay.every((d) => d !== "none")).toBe(true);
  expect(desktop.narrowDisplay.every((d) => d === "none")).toBe(true);

  await page.setViewportSize({ width: 390, height: 844 });
  await openChangelog(page);

  const mobile = await page.evaluate(() => {
    const iframe = document.querySelector("#frame") as HTMLIFrameElement;
    const win = iframe.contentWindow!;
    const doc = iframe.contentDocument!;
    const shown = (sel: string) => [...doc.querySelectorAll(sel)].map((e) => win.getComputedStyle(e).display);
    const h1 = doc.querySelector("h1.cl__h1") as HTMLElement;
    // No entry runs past the screen: a capture's address bar is nowrap, and a
    // long one once widened its entry's grid track past a phone's width.
    const rights = [...doc.querySelectorAll(".cl__entry > *")].map((e) => e.getBoundingClientRect().right);
    return {
      wideDisplay: shown(".cl__dg--wide"),
      narrowDisplay: shown(".cl__dg--narrow"),
      h1Overflow: win.getComputedStyle(h1).overflow,
      h1Visible: h1.getBoundingClientRect().height > 0,
      clientW: doc.documentElement.clientWidth,
      scrollW: doc.documentElement.scrollWidth,
      widestEntryRight: Math.max(...rights),
    };
  });
  expect(mobile.wideDisplay.every((d) => d === "none")).toBe(true);
  expect(mobile.narrowDisplay).toHaveLength(3);
  expect(mobile.narrowDisplay.every((d) => d !== "none")).toBe(true);
  expect(mobile.h1Visible).toBe(true);
  expect(mobile.widestEntryRight).toBeLessThanOrEqual(mobile.clientW);
  expect(mobile.scrollW).toBeLessThanOrEqual(mobile.clientW);
});

test("the home CTA and the FAQ no longer advertise a roadmap", async ({ page }) => {
  await page.goto(`${baseUrl}/`);
  const home = page.frameLocator("#frame");
  await expect(home.locator(".hm-hero .hm-hero__cta .btn-primary")).toContainText("Deposit", { timeout: 15_000 });
  await expect(home.locator(".hm")).not.toContainText(/roadmap/i);

  await page.evaluate(() => {
    const win = (document.querySelector("#frame") as HTMLIFrameElement).contentWindow!;
    win.history.pushState({}, "", "/faq");
    win.dispatchEvent(new PopStateEvent("popstate"));
  });
  const faq = page.frameLocator("#frame");
  await expect(faq.getByRole("heading", { name: "What is the Robot Money roadmap?" })).toBeVisible();
  const answer = faq.locator(".faq__qa", {
    has: faq.getByRole("heading", { name: "What is the Robot Money roadmap?" }),
  });
  await expect(answer).toContainText("There's no public roadmap");
  await expect(answer).not.toContainText("Multi-Chain Expansion");
});

test("llms.txt is a file the router does not swallow", async ({ page }) => {
  const frame = await openChangelog(page);
  await frame.locator('a.cl__lnk[href="/llms.txt"]').first().click();
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const iframe = document.querySelector("#frame") as HTMLIFrameElement;
        return iframe.contentWindow?.location.pathname ?? "";
      }),
    )
    .toBe("/llms.txt");
  const body = await page.evaluate(() => {
    const iframe = document.querySelector("#frame") as HTMLIFrameElement;
    return iframe.contentDocument?.body?.innerText ?? "";
  });
  expect(body).toContain("everything Robot Money has shipped");
});
