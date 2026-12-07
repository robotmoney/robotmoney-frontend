// @ts-check
// /faq: the navigator of every question (David, 4 Dec). It marks the
// question being read as the page scrolls, and folds away on a phone once a
// question is picked. The links are plain fragment links with ids written in
// views/faq.html, so the page works without this file.

/** @param {import("alpinejs").Alpine} Alpine */
export function registerFaqView(Alpine) {
  Alpine.data("faqIndex", () => {
    /** @type {IntersectionObserver | null} */ let seen = null;
    // A picked question holds the mark while the page scrolls to it.
    let holdUntil = 0;
    return {
      current: "",
      navOpen: false,
      init() {
        const heads = /** @type {HTMLElement[]} */ ([...this.$el.querySelectorAll(".faq__q[id]")]);
        if (!heads.length) return;
        this.current = (location.hash || "").slice(1) || heads[0].id;
        if (!("IntersectionObserver" in globalThis)) return;
        // A question counts as read while its heading is in the band from
        // 8% to 20% down the screen, where a picked question lands.
        seen = new IntersectionObserver((entries) => {
          if (Date.now() < holdUntil) return;
          for (const e of entries) if (e.isIntersecting) this.current = /** @type {HTMLElement} */ (e.target).id;
        }, { rootMargin: "-8% 0px -80% 0px" });
        for (const h of heads) seen.observe(h);
        // The menu follows the reader: the question being read is kept in
        // view inside the menu, which scrolls on its own and not the page.
        this.$watch("current", (id) => {
          const nav = /** @type {HTMLElement | null} */ (this.$el.querySelector(".faq__nav"));
          const link = /** @type {HTMLElement | null} */ (nav?.querySelector(`a[href="#${CSS.escape(id)}"]`) ?? null);
          if (!nav || !link || nav.scrollHeight <= nav.clientHeight) return;
          const top = link.getBoundingClientRect().top - nav.getBoundingClientRect().top + nav.scrollTop;
          const pad = nav.clientHeight * 0.25;
          if (top < nav.scrollTop + pad || top + link.offsetHeight > nav.scrollTop + nav.clientHeight - pad) {
            const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
            nav.scrollTo({ top: Math.max(0, top - nav.clientHeight / 2 + link.offsetHeight / 2), behavior: reduce ? "auto" : "smooth" });
          }
        });
      },
      destroy() { seen?.disconnect(); },
      /** @param {string} id */
      pick(id) { this.current = id; this.navOpen = false; holdUntil = Date.now() + 900; },
    };
  });
}
