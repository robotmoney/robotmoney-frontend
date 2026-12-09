// Behaviour for .rm-tip (components.css). Bound ONCE, by delegation, because
// these views are Alpine templates: a tooltip inside an x-for is created and
// destroyed as data changes, so per-element listeners attached at load would
// cover the first render and nothing after it.
//
// :hover does the desktop path in CSS. This file exists for the parts CSS
// cannot do:
//
//   * touch — a phone has no hover at all, so the icon must answer a tap
//   * one at a time — a second open bubble over a first is unreadable
//   * Escape, and a tap anywhere else, to dismiss
//   * keeping the bubble inside the page, which is measured rather than
//     guessed from a breakpoint: what clips depends on where the icon landed
//     after wrapping, not on the viewport width
//
// The clamp measures against the element that actually CLIPS (the page
// container), not the viewport. Those differ by the page gutter, so a bubble
// can sit fully on screen and still be sliced.

const SEL = ".rm-tip";
const SEAL = ".sv__vfy";
const OPEN = "data-open";
let open = null;

function bubble(tip) { return tip.querySelector(".rm-tip__bub"); }
function trigger(tip) { return tip.querySelector(".rm-tip__btn"); }

function close() {
  if (!open) return;
  bubble(open)?.removeAttribute(OPEN);
  trigger(open)?.setAttribute("aria-expanded", "false");
  open = null;
}

// The bottom of the fixed site nav, or 0. A bubble above an icon that sits
// just under the nav would otherwise open behind it: the nav is above the
// bubble in the stacking order, so the room above an icon starts there, not
// at the top of the window.
function ceiling() {
  const nav = document.querySelector("nav.nav");
  if (!nav) return 0;
  const pos = getComputedStyle(nav).position;
  return pos === "fixed" || pos === "sticky" ? Math.max(0, nav.getBoundingClientRect().bottom) : 0;
}

const PHONE = "(max-width: 699px)";

// A closed bubble is `display: none` (components.css), so it has no box to
// read. It is shown for the reading, unpainted (it stays `visibility: hidden`
// until it opens), with transitions off, and the style is settled again
// before they come back: otherwise putting it back would run the discrete
// display transition and hold its box in the layout for the length of a fade.
/** @param {HTMLElement} bub */
function sizeOf(bub) {
  if (getComputedStyle(bub).display !== "none") return { w: bub.offsetWidth, h: bub.offsetHeight };
  bub.style.transition = "none";
  bub.style.display = "block";
  const size = { w: bub.offsetWidth, h: bub.offsetHeight };
  bub.style.display = "";
  void bub.offsetWidth;
  bub.style.transition = "";
  return size;
}

// The page box a bubble is kept inside. .rv__body is the regime dashboard's
// own 1280px gutter box, added when the panel tables grew header tips:
// without it the nearest match is <main>, and clamping to <main> lets a
// bubble on the rightmost panel card sit out in the 1.5rem gutter, the "on
// screen but still sliced" case above.
/** @param {Element} el */
function hostBox(el) {
  return (el.closest(".sv__body, .rv__body, .container, .cv, main, body") || document.body).getBoundingClientRect();
}

// True when the bubble sits in a table box that scrolls. A scrolling box clips
// whatever hangs from inside it, on both axes, so a bubble there cannot be
// anchored to its trigger: it is fixed to the window and placed beside it
// instead (placeFixed). Which boxes scroll is the stylesheet's call
// (.rr-tablewrap in views.css); this only reads it.
/** @param {Element} el */
function inScroller(el) {
  const wrap = el.closest(".rr-tablewrap");
  return !!wrap && getComputedStyle(wrap).overflowX !== "visible";
}

// A fixed bubble beside its trigger: above it, or below when there is no room
// above, and inside the page box and the window across.
/** @param {Element} anchor @param {HTMLElement} bub @param {"center" | "end" | "start"} align */
function placeFixed(anchor, bub, align) {
  bub.setAttribute("data-fixed", "");
  bub.removeAttribute("data-below");
  bub.style.setProperty("--rm-tip-nudge", "0px");
  const icon = anchor.getBoundingClientRect();
  const { w, h } = sizeOf(bub);
  const box = hostBox(anchor);
  const pad = 8;
  const min = Math.max(box.left, 0) + pad;
  const max = Math.min(box.right, document.documentElement.clientWidth) - pad - w;
  let left = align === "end" ? icon.right - w : align === "start" ? icon.left : icon.left + icon.width / 2 - w / 2;
  left = Math.max(min, Math.min(left, max));
  const above = icon.top - ceiling() >= h + 8;
  bub.style.left = `${Math.round(left)}px`;
  bub.style.top = `${Math.round(above ? icon.top - 8 - h : icon.bottom + 8)}px`;
}

/** Position the bubble so it stays inside the page box. */
export function placeTip(tip) {
  const bub = bubble(tip);
  if (!bub) return;
  const top = ceiling();
  const icon = tip.getBoundingClientRect();

  // Phones render the bubble as a pinned sheet, so only its vertical offset
  // needs setting, from the icon it belongs to: below it, or above it when
  // below would run off the bottom of the screen.
  if (matchMedia(PHONE).matches) {
    bub.removeAttribute("data-fixed");
    bub.style.left = "";
    const { h } = sizeOf(bub);
    bub.style.top = `${icon.bottom + 8}px`;
    if (icon.bottom + 8 + h > innerHeight - 8) {
      bub.style.top = `${Math.max(top + 8, icon.top - 8 - h)}px`;
    }
    return;
  }
  if (inScroller(tip)) {
    placeFixed(tip, bub, tip.classList.contains("rm-tip--end") ? "end" : "center");
    return;
  }
  bub.removeAttribute("data-fixed");
  bub.style.top = "";
  bub.style.left = "";
  const { w, h } = sizeOf(bub);

  // Above by default, below when there is no room above. A bubble's height is
  // its text's, and the role tip on the swarm roster is seven lines, enough
  // that scrolling its table header towards the top of the window would put
  // the bubble off it.
  if (icon.top - top < h + 8) {
    bub.setAttribute("data-below", "1");
  } else {
    bub.removeAttribute("data-below");
  }

  // Where the bubble rests before any nudge, worked out from the CSS anchoring
  // (centred on the tip, or right-aligned for .rm-tip--end) rather than read
  // from getBoundingClientRect: the bubble's transform carries the nudge, so a
  // reading taken just after resetting it still showed the LAST nudge, and
  // every second open applied no shift and ran off the edge.
  const box = hostBox(tip);
  const left = tip.classList.contains("rm-tip--end") ? icon.right - w : icon.left + icon.width / 2 - w / 2;
  const right = left + w;
  const pad = 8;
  let shift = 0;
  if (left < box.left + pad) shift = (box.left + pad) - left;
  else if (right > box.right - pad) shift = (box.right - pad) - right;
  bub.style.setProperty("--rm-tip-nudge", `${Math.round(shift)}px`);
}

// A signed view's seal (.sv__vfy) carries its line in .sv__vfy-tip, opened by
// CSS alone. In a table box that scrolls, on a tablet, it is fixed and placed
// as a tip's bubble is, opening from the seal's left edge as it does in the
// table (views.css, .sn__vfy). Where a phone pins it across the screen
// (.sn__vfy there), its height is set here, as a tip's sheet's is: left at
// `top: auto`, a fixed box sat at the seal's place in the document, not in
// the window, and opened thousands of pixels below the screen.
//
// Anywhere else the bubble hangs from the seal as the stylesheet anchors it
// (from the seal's right edge, or its left in a session's table), and a seal
// near the column's left edge opened it past the window's: a signed view's
// Signature row did by 52 to 132px at every width. It is read where it rests
// and slid back inside the page box and the window, as placeTip nudges a tip.
/** @param {Element} seal */
export function placeSeal(seal) {
  const bub = /** @type {HTMLElement | null} */ (seal.querySelector(".sv__vfy-tip"));
  if (!bub) return;
  const phone = matchMedia(PHONE).matches;
  if (!phone && inScroller(seal)) { placeFixed(seal, bub, "start"); return; }
  bub.removeAttribute("data-fixed");
  bub.style.left = "";
  bub.style.right = "";
  bub.style.top = "";
  if (phone && getComputedStyle(bub).position === "fixed") {
    const icon = seal.getBoundingClientRect();
    const h = bub.offsetHeight;
    const below = icon.bottom + 8 + h <= innerHeight - 8;
    bub.style.top = `${Math.round(below ? icon.bottom + 8 : Math.max(ceiling() + 8, icon.top - 8 - h))}px`;
    return;
  }
  const rest = bub.getBoundingClientRect();
  const box = hostBox(seal);
  const pad = 8;
  const min = Math.max(box.left, 0) + pad;
  const max = Math.min(box.right, document.documentElement.clientWidth) - pad;
  let shift = 0;
  if (rest.left < min) shift = min - rest.left;
  else if (rest.right > max) shift = Math.max(min - rest.left, max - rest.right);
  if (!shift) return;
  bub.style.left = `${Math.round(bub.offsetLeft + shift)}px`;
  bub.style.right = "auto";
}

// A table whose heading row a phone keeps for screen readers only (a 1px
// clipped thead or header row: the stacked rows of views.css) still holds its header tips,
// and Tab landed on each one: a control nobody could see, whose bubble the
// clip hid too. While its thead is clipped a tip's button leaves the Tab
// order; a screen reader still reads it as the column's name, and the
// stacked rows carry the same words. Read again after every render and
// resize, since which theads clip is the stylesheet's call at that width.
const UNTAB = "data-rm-untab";
function untabHiddenHeads() {
  /** @type {Map<Element, boolean>} */
  const clipped = new Map();
  /** @param {Element | null} el */
  const isClipped = (el) => { if (!el) return false; const cs = getComputedStyle(el); return cs.position === "absolute" && cs.clip !== "auto"; };
  document.querySelectorAll("thead .rm-tip__btn").forEach((btn) => {
    // The clip may be the head's or one row's: the views table keeps its
    // current weights row on a phone and clips only the column names.
    const head = /** @type {Element} */ (btn.closest("tr") || btn.closest("thead"));
    if (!clipped.has(head)) clipped.set(head, isClipped(head) || isClipped(head.closest("thead")));
    if (clipped.get(head)) {
      if (!btn.hasAttribute(UNTAB)) { btn.setAttribute(UNTAB, ""); btn.setAttribute("tabindex", "-1"); }
    } else if (btn.hasAttribute(UNTAB)) {
      btn.removeAttribute(UNTAB);
      btn.removeAttribute("tabindex");
    }
  });
}

export function initTooltips() {
  if (document.documentElement.dataset.rmTips === "1") return;
  document.documentElement.dataset.rmTips = "1";

  // Position on the way in, for hover and for keyboard focus alike.
  /** @param {Event} e */
  const enter = (e) => {
    const el = e.target instanceof Element ? e.target : null;
    const tip = el?.closest(SEL);
    if (tip) placeTip(tip);
    const seal = el?.closest(SEAL);
    if (seal) placeSeal(seal);
  };
  document.addEventListener("pointerover", enter, true);
  document.addEventListener("focusin", enter);

  document.addEventListener("click", (e) => {
    const btn = e.target instanceof Element ? e.target.closest(".rm-tip__btn") : null;
    if (!btn) { close(); return; }
    e.stopPropagation();
    // A mouse click never pins a bubble (David, 4 Dec): hover opens it and
    // leaving closes it, so a click that held it open read as frozen. The
    // focus goes too, or the focus ring stays on the header. A tap still
    // toggles, and the keyboard opens it on focus.
    const mouse = /** @type {PointerEvent} */ (e).pointerType === "mouse"
      || (!(/** @type {PointerEvent} */ (e).pointerType) && e.detail > 0 && matchMedia("(hover: hover) and (pointer: fine)").matches);
    if (mouse) {
      close();
      /** @type {HTMLElement} */ (btn).blur();
      return;
    }
    const tip = btn.closest(SEL);
    const wasOpen = bubble(tip)?.hasAttribute(OPEN);
    close();
    if (!wasOpen) {
      placeTip(tip);
      bubble(tip)?.setAttribute(OPEN, "1");
      btn.setAttribute("aria-expanded", "true");
      open = tip;
    }
  });

  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  // What is open under the pointer or the keyboard, placed again from where
  // its trigger now stands. A closed bubble is out of layout, so nothing else
  // needs placing until it next opens.
  const replace = () => {
    document.querySelectorAll(".rm-tip:hover, .rm-tip:focus-within").forEach(placeTip);
    document.querySelectorAll(`${SEAL}:hover, ${SEAL}:focus-visible`).forEach(placeSeal);
  };
  addEventListener("resize", () => { close(); replace(); });
  // The views are Alpine templates, so a table's header can arrive at any
  // render: one pass a frame at most, after whatever changed the page.
  let untab = 0;
  const syncHeads = () => { if (!untab) untab = requestAnimationFrame(() => { untab = 0; untabHiddenHeads(); }); };
  new MutationObserver(syncHeads).observe(document.documentElement, { childList: true, subtree: true });
  addEventListener("resize", syncHeads);
  syncHeads();
  // A tap-opened bubble is positioned once, from where its icon was standing
  // at the time. Scroll moves the icon out from under that measurement, far
  // enough and an upward bubble is off the top of the window, so it closes:
  // the reader has moved on, and the next hover or tap places it again. A
  // table that scrolls in its own box counts (the listener captures), since a
  // fixed bubble would stay where the column was. One open under the pointer
  // or the keyboard follows its trigger instead.
  document.addEventListener("scroll", () => { close(); replace(); }, { capture: true, passive: true });
}
