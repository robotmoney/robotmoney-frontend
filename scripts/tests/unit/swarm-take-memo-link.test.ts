// A take's memo link survives the shared take card, and only a web address is
// ever linked.
//
// The member-authored memo ("Read memo ↗") rendered on the session page before
// RM-121 moved every take into one shared card; the card dropped it, and no
// archived take carries a memo, so nothing on the static preview showed the
// loss. The URL is member supplied, so the card links it only when it is
// http(s): a javascript: or data: URL bound to href would run in our origin.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { memoHref } from "../../../frontend/public/assets/js/app/lib/take-card.js";

test("only an http(s) address is linked", () => {
  expect(memoHref("https://example.org/memo")).toBe("https://example.org/memo");
  expect(memoHref("  http://example.org/m  ")).toBe("http://example.org/m");
  for (const bad of ["javascript:alert(1)", "JAVASCRIPT:alert(1)", "data:text/html,x", "//example.org", "example.org", "https://ex ample.org", "", null, undefined, 42]) {
    expect(memoHref(bad)).toBe("");
  }
});

// Since RM-225 a member's memo shows on its signed view's own page: the
// session and member pages list each view in a row that links there, and
// render no view body or memo of their own.
test("the signed view renders the memo link through memoHref, and no page binds the raw field", () => {
  const root = new URL("../../../frontend/public/views/swarm/", import.meta.url);
  const read = (f: string) => readFileSync(new URL(f, root), "utf8");
  const take = read("take.html");
  expect(take).toContain(':href="memoHref(take.memoUrl)"');
  // Never the raw field straight into href, on any page that holds a view.
  for (const html of [take, read("session.html"), read("member.html")]) expect(html).not.toMatch(/:href="[^"]*\.memoUrl"/);
});
