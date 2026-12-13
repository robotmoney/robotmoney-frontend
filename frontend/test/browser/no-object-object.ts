// The standing guard of the e2e-web suite: no page it visits ever shows `[object Object]` (owner rule 2026-12-13:
// `[object Object]` is always an error; tracking issue 1860, where web 0.5.1 would have printed it for every judge
// concern once the api served the object concerns of PR 1847).
//
// The live specs (scripts/web-client/static-specs.ts liveSpecs(), the specs e2e-web runs) import `test` and
// `expect` from here instead of @playwright/test. Its auto fixture:
//   - installs, before any page script runs, a MutationObserver that records every URL whose body text came to
//     contain `[object Object]` at any moment, so an in-app navigation (the router's history push) and a value
//     rendered after the page's api reads are both seen, not only the page a test ends on;
//   - checks the page after every page.goto, before the next one leaves it, and when the test ends.
// expectNoObjectObject() is the one check; a spec may also call it after an in-app navigation.
import { expect, test as base, type Page } from "@playwright/test";

export const OBJECT_OBJECT = "[object Object]";

declare global {
  interface Window { __rmObjectObject?: string[] }
}

/** Fails when the page's body holds `[object Object]` now, or held it at any moment since the guard was installed. */
export async function expectNoObjectObject(page: Page): Promise<void> {
  if (page.isClosed() || !/^https?:/.test(page.url())) return;
  const seen = await page
    .evaluate((needle) => {
      const now = document.body?.textContent ?? "";
      const at = now.indexOf(needle);
      const list = [...(window.__rmObjectObject ?? [])];
      if (at >= 0) list.push(`${location.pathname}: …${now.slice(Math.max(0, at - 80), at + 40).replace(/\s+/g, " ")}…`);
      return list;
    }, OBJECT_OBJECT)
    // A page torn down mid-read (a navigation in flight) has nothing to report yet; the next check reads it.
    .catch(() => [] as string[]);
  expect(seen, `a page rendered ${OBJECT_OBJECT}`).toEqual([]);
}

export const test = base.extend<{ noObjectObject: void }>({
  noObjectObject: [
    async ({ page }, use) => {
      await page.addInitScript((needle: string) => {
        const w = window as Window;
        w.__rmObjectObject = [];
        const seenAt = new Set<string>();
        let queued = false;
        const look = () => {
          queued = false;
          const text = document.body?.textContent ?? "";
          const at = text.indexOf(needle);
          if (at < 0 || seenAt.has(location.pathname)) return;
          seenAt.add(location.pathname);
          w.__rmObjectObject!.push(`${location.pathname}: …${text.slice(Math.max(0, at - 80), at + 40).replace(/\s+/g, " ")}…`);
        };
        const start = () => {
          new MutationObserver(() => {
            if (!queued) { queued = true; setTimeout(look, 100); }
          }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
          look();
        };
        if (document.documentElement) start();
        else document.addEventListener("DOMContentLoaded", start, { once: true });
      }, OBJECT_OBJECT);
      const goto = page.goto.bind(page);
      page.goto = (async (...args: Parameters<Page["goto"]>) => {
        await expectNoObjectObject(page);
        const res = await goto(...args);
        await expectNoObjectObject(page);
        return res;
      }) as Page["goto"];
      await use();
      await expectNoObjectObject(page);
    },
    { auto: true },
  ],
});

export { expect };
