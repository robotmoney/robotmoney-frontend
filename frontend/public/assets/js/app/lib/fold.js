// A row's detail folds away instead of vanishing (David, 4 Dec 2026): the
// table rows that open in place on /model-portfolio and the model
// portfolio's swarm page. The detail grows open in CSS (.mpf__chg); this
// keeps the one just closed on screen for the length of its fold, as
// `folding`, so CSS can play .is-folding before Alpine removes it.
export const FOLD_MS = 240;

/**
 * Watch `key` on an Alpine component (it must declare `folding: null`):
 * when the open row changes, the row it leaves folds.
 * @param {any} cmp the component (`this` in init)
 * @param {string} key the property naming the open row
 */
export function watchFold(cmp, key) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let t;
  cmp.$watch(key, (/** @type {unknown} */ now, /** @type {unknown} */ was) => {
    if (now != null && now === cmp.folding) cmp.folding = null;
    if (was == null || was === now) return;
    // A component that keeps the clicked row in place shuts the old one at
    // once (`skipFold`, set for that one change), since a fold would move it.
    if (cmp.skipFold) { cmp.skipFold = false; return; }
    if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    clearTimeout(t);
    cmp.folding = was;
    t = setTimeout(() => { if (cmp.folding === was) cmp.folding = null; }, FOLD_MS);
  });
}
