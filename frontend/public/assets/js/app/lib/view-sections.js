// A signed view's body, in its sections (RM-225). Analysts head a section
// "**SUBJECT**" (the house skill's format) or "SUBJECT" alone on its line
// (Minds by Animoca Brands), and some write no sections at all (ShodAI,
// Zyfai). Every page that reads a section reads it here, so an analyst's
// format can never drop its view from one page and not another: a session
// page quoting only the house-format views quoted RM Protocol Labs' own
// analysts and none of the outside ones.
//
// A bold line in capitals is always a heading. A plain line in capitals is one
// only when it names a known section, so a token alone on a line ("USDC") is
// never read as a heading.
const KNOWN = new Set([
  "REGIME", "LENS", "ALLOCATION", "SUBJECT", "DISCLOSURE", "YOUR PORTFOLIO", "PORTFOLIO",
  "POSITIONS", "ACTIONS", "RISKS", "RISK", "THESIS", "SUMMARY", "SIGNALS", "CONFIDENCE",
]);
const BOLD = /^\s*\*\*\s*([A-Z][A-Z0-9 \-/&+]{1,40}?)\s*\*\*\s*:?\s*$/;
const PLAIN = /^\s*([A-Z][A-Z \-/&+]{1,40}?)\s*:?\s*$/;

/** The section a line opens, upper-cased, or null when it opens none. @param {unknown} line */
export function headOf(line) {
  const s = String(line ?? "");
  const b = s.match(BOLD);
  if (b) return b[1].trim().toUpperCase();
  const p = s.match(PLAIN);
  if (p && KNOWN.has(p[1].trim().toUpperCase())) return p[1].trim().toUpperCase();
  return null;
}

/**
 * The body as its sections, in the order written. Text before the first
 * heading (or a body with none) is one section with the key "".
 * @param {unknown} body
 * @returns {{ key: string, lines: string[] }[]}
 */
export function viewSections(body) {
  /** @type {{ key: string, lines: string[] }[]} */
  const out = [];
  let cur = { key: "", lines: /** @type {string[]} */ ([]) };
  for (const raw of String(body ?? "").split(/\r?\n/)) {
    const key = headOf(raw);
    if (key) {
      if (cur.key || cur.lines.length) out.push(cur);
      cur = { key, lines: [] };
      continue;
    }
    const line = raw.trim();
    if (line) cur.lines.push(line);
  }
  if (cur.key || cur.lines.length) out.push(cur);
  return out;
}

/** The non-empty lines of the first section named any of `keys`. @param {unknown} body @param {string | string[]} keys */
export function sectionLines(body, keys) {
  const want = (Array.isArray(keys) ? keys : [keys]).map((k) => k.toUpperCase());
  for (const k of want) {
    const s = viewSections(body).find((x) => x.key === k);
    if (s && s.lines.length) return s.lines;
  }
  return [];
}

/**
 * What to quote from a view, never nothing when it has text: the first of
 * `keys` it has, else its ALLOCATION lines, else its opening lines.
 * @param {unknown} body @param {string[]} keys @param {number} [max] lines of the opening at most
 * @returns {{ key: string, lines: string[] }}
 */
export function quoteOf(body, keys, max = 3) {
  for (const k of [...keys, "ALLOCATION"]) {
    const lines = readable(sectionLines(body, k));
    if (lines.length) return { key: k.toUpperCase(), lines };
  }
  const all = readable(viewSections(body).flatMap((s) => s.lines));
  return { key: "", lines: all.slice(0, max) };
}

// A line that only cites its source (a route, an ISO timestamp) is the
// analyst's working, not its words: a quote starts after it, and falls back to
// every line when the section is nothing but citations.
const CITATION = /\/api\/|\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
/** @param {string[]} lines */
function readable(lines) {
  const words = lines.filter((l) => !CITATION.test(l));
  return words.length ? words : lines;
}
