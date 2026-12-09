// The ONE in-app navigation helper for browser specs.
//
// Six specs used to carry a byte-identical private copy of this function that
// pushed state, dispatched `popstate`, and returned immediately. The router's
// render() awaits a view fetch before it swaps the DOM and applies route meta
// (frontend/public/assets/js/app/router.js), so those copies returned while the
// navigation was still in flight. Assertions after them passed only when the
// next line happened to be a retrying locator matcher that waited the fetch
// out; a one-shot read (`expect(await locator.getAttribute(...))`) sampled the
// PREVIOUS route and went red as soon as CI moved to ephemeral runners with
// cold asset caches.
//
// This version resolves on the router's own `rm:view-changed` event, so
// `await navigate(...)` means the new view is in the DOM, the nav is synced,
// and the route's meta is applied. Callers no longer have to know that a
// retrying matcher is load-bearing.
//
// spa.spec.ts uses this for ordinary transitions, but keeps its deliberately
// interleaved navigation sequence inline: the first render in that sequence is
// superseded and never completes, so awaiting it would defeat the abort test.
//
// It also holds the layout assertions the swarm and allocation specs share
// (expectReachable, expectWholeBubble and expectNoHiddenTabStops, at the end),
// of which four specs each carried a private copy.
import { expect, type Locator, type Page } from "@playwright/test";

// Bounded so a navigation that never completes fails with a useful message
// here rather than as an opaque 30s Playwright test timeout further down.
const NAVIGATION_TIMEOUT_MS = 10_000;

export interface NavigateOptions {
  // Tests that deliberately suppress or delay completion can use a short
  // bound without weakening the production-like default used by callers.
  timeoutMs?: number;
}

export async function navigate(
  page: Page,
  path: string,
  { timeoutMs = NAVIGATION_TIMEOUT_MS }: NavigateOptions = {},
) {
  // The boot render can still be in flight when page.goto() resolves on load;
  // pushing a route over it destroyed the execution context on CI. Wait for
  // the router to mark its first render done (router.js, data-routed).
  await page.waitForFunction(() => document.documentElement.hasAttribute("data-routed"), null, { timeout: NAVIGATION_TIMEOUT_MS });
  await page.evaluate(
    ([p, timeoutMs]) =>
      new Promise<void>((resolve, reject) => {
        const expectedPathname = new URL(p as string, location.href).pathname;
        const done = (event: Event) => {
          if ((event as CustomEvent<{ pathname?: string }>).detail?.pathname !== expectedPathname) return;
          clearTimeout(timer);
          window.removeEventListener("rm:view-changed", done);
          resolve();
        };
        const timer = setTimeout(() => {
          window.removeEventListener("rm:view-changed", done);
          reject(new Error(`navigate(${p}): router never dispatched rm:view-changed within ${timeoutMs}ms`));
        }, timeoutMs as number);
        // Listener first: render() can resolve before this evaluate returns.
        window.addEventListener("rm:view-changed", done);
        history.pushState({}, "", p as string);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }),
    [path, timeoutMs] as const,
  );
}

// Every column of a table can be reached, which toBeVisible() does not prove:
// it passes for a heading scrolled or clipped out of its box. Scrolled to its
// end, the table's right-most cell ends inside its box and the page's; a box
// narrower than its table scrolls; and there is nothing past the table to
// swipe into (a tip's tap area once added 7 to 12px of blank).
export async function expectReachable(wrap: Locator) {
  const r = await wrap.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
    const box = el.getBoundingClientRect();
    const cells = [...el.querySelectorAll("th, td")].filter((c) => c.getBoundingClientRect().width > 0);
    const last = Math.max(...cells.map((c) => c.getBoundingClientRect().right));
    const out = { last, box: box.right, page: document.documentElement.clientWidth, sw: el.scrollWidth, cw: el.clientWidth,
      tw: el.querySelector("table")!.getBoundingClientRect().width, ox: getComputedStyle(el).overflowX };
    el.scrollLeft = 0;
    return out;
  });
  expect(r.last, "scrolled to its end, the last column ends inside its box").toBeLessThanOrEqual(r.box + 0.5);
  expect(r.box, "the box ends inside the page").toBeLessThanOrEqual(r.page + 0.5);
  if (r.sw > r.cw) expect(r.ox, "a table wider than its box scrolls in it").toBe("auto");
  expect(Math.abs(r.sw - Math.max(r.tw, r.cw)), "nothing past the table to swipe into").toBeLessThanOrEqual(1);
}

// An open bubble is whole: on screen, and on top at its corners and centre,
// so no box it hangs from slices it. Works for a tip's bubble and a seal's.
export async function expectWholeBubble(bub: Locator) {
  await expect(bub).toBeVisible();
  await expect(bub).toHaveCSS("opacity", "1");
  const hidden = await bub.evaluate((el) => {
    const rc = el.getBoundingClientRect();
    const pe = (el as HTMLElement).style.pointerEvents;
    (el as HTMLElement).style.pointerEvents = "auto";
    const pts = [[rc.left + 2, rc.top + 2], [rc.right - 2, rc.top + 2], [rc.left + 2, rc.bottom - 2], [rc.right - 2, rc.bottom - 2], [(rc.left + rc.right) / 2, (rc.top + rc.bottom) / 2]];
    const out = pts.filter(([x, y]) => {
      if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return true;
      const at = document.elementFromPoint(x, y);
      return !(at && (at === el || el.contains(at)));
    }).length;
    (el as HTMLElement).style.pointerEvents = pe;
    return out;
  });
  expect(hidden, "every corner of the bubble is on screen and on top").toBe(0);
}

// A header tip inside a table head a phone keeps for screen readers only (a
// 1px clipped thead or header row) is out of the Tab order, and one in a head on show is
// in it (lib/tooltip.js). Polled: the library syncs once a frame after a
// render or a resize.
export async function expectNoHiddenTabStops(page: Page) {
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll("thead .rm-tip__btn")].map((b) => {
    // The clip may be the head's or its row's (the views table keeps its
    // current weights row on a phone and clips only the column names).
    const isClipped = (el: Element | null) => { if (!el) return false; const cs = getComputedStyle(el); return cs.position === "absolute" && cs.clip !== "auto"; };
    const clipped = isClipped(b.closest("tr")) || isClipped(b.closest("thead"));
    return clipped === ((b as HTMLElement).tabIndex === -1) ? null : `${b.textContent!.trim()} (${clipped ? "hidden head, still a Tab stop" : "shown head, out of the Tab order"})`;
  }).filter(Boolean)), { message: "no header tip is a Tab stop in a head nobody can see" }).toEqual([]);
}
