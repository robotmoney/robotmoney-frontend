// Docs anchor check (scripts/check-doc-anchors.ts, lint-docs.sh check 9).
// The slug rules follow GitHub's heading anchors. The red control plants a
// broken link in a throwaway tree and requires the CLI to name the file, the
// line, the link and the missing anchor, and to exit non-zero. A guard that
// has only ever run on a clean tree cannot be told apart from one that
// matches nothing.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFile, collectAnchors, extractLinks, slugify } from "../../check-doc-anchors";

const REPO = join(import.meta.dir, "..", "..", "..");
const CLI = join(REPO, "scripts", "check-doc-anchors.ts");

describe("slugify follows GitHub heading anchors", () => {
  test("lowercases and turns spaces into hyphens", () => {
    expect(slugify("Smoke deployment")).toBe("smoke-deployment");
  });
  test("drops punctuation but keeps hyphens and underscores", () => {
    expect(slugify("4.3. Backup, restore proof and dumps")).toBe("43-backup-restore-proof-and-dumps");
    expect(slugify("The rm_app role: what it can't do?")).toBe("the-rm_app-role-what-it-cant-do");
    expect(slugify("Pre-flight (step 2)")).toBe("pre-flight-step-2");
  });
  test("an em dash vanishes and leaves its two spaces as two hyphens", () => {
    expect(slugify("D51 — A member's newest take")).toBe("d51--a-members-newest-take");
  });
  test("code spans, links and HTML render as their text", () => {
    expect(slugify("The `meanTakeWeights` rule")).toBe("the-meantakeweights-rule");
    expect(slugify("See [the spec](x.md#y) now")).toBe("see-the-spec-now");
    expect(slugify("<a id=\"z\"></a>Tagged")).toBe("tagged");
  });
});

describe("collectAnchors", () => {
  test("duplicate headings get -1, -2 suffixes", () => {
    const a = collectAnchors("# Notes\n\n## Notes\n\n### Notes\n");
    expect([...a].sort()).toEqual(["notes", "notes-1", "notes-2"]);
  });
  test("explicit ids count; headings inside code fences do not", () => {
    const a = collectAnchors('<a id="d51"></a>\n## D51 — X\n\n```md\n## Fenced\n```\n<span id="Mixed"></span>\n');
    expect(a.has("d51")).toBe(true);
    expect(a.has("d51--x")).toBe(true);
    expect(a.has("fenced")).toBe(false);
    expect(a.has("mixed")).toBe(true);
  });
});

describe("extractLinks", () => {
  test("skips links in code spans and fences; reads reference definitions", () => {
    const links = extractLinks("[a](x.md#one) `[b](y.md#two)`\n```\n[c](z.md#three)\n```\n[ref]: w.md#four\n");
    expect(links).toEqual([
      { line: 1, target: "x.md#one" },
      { line: 5, target: "w.md#four" },
    ]);
  });
});

describe("a planted broken link fails", () => {
  const root = mkdtempSync(join(tmpdir(), "doc-anchors-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "docs", "sub"), { recursive: true });
  writeFileSync(join(root, "docs", "decisions.md"), '<a id="d42"></a>\n## D42 — Judge\n\n## Real heading\n');
  writeFileSync(
    join(root, "docs", "sub", "page.md"),
    [
      "# Page",
      "[ok](../decisions.md#d42) [ok2](../decisions.md#real-heading) [self](#page)",
      "[ext](https://example.com/x.md#nope) `[code](../decisions.md#nope)`",
      "[bad](../decisions.md#d51)",
      "[gone](../missing.md#x) [selfbad](#nowhere)",
      "",
    ].join("\n"),
  );

  test("checkFile reports exactly the broken anchors with file:line", () => {
    const broken = checkFile(root, "docs/sub/page.md");
    expect(broken).toEqual([
      { file: "docs/sub/page.md", line: 4, link: "../decisions.md#d51", problem: "missing anchor #d51" },
      { file: "docs/sub/page.md", line: 5, link: "../missing.md#x", problem: "target file docs/missing.md does not exist" },
      { file: "docs/sub/page.md", line: 5, link: "#nowhere", problem: "missing anchor #nowhere" },
    ]);
  });

  test("the CLI prints file:line, link and anchor, and exits non-zero", () => {
    const proc = Bun.spawnSync(["bun", CLI, join(root, "docs", "sub", "page.md")], { cwd: root });
    expect(proc.exitCode).toBe(1);
    expect(proc.stderr.toString()).toContain("../decisions.md#d51 -> missing anchor #d51");
  });

  test("the real docs tree has no broken anchors", () => {
    const proc = Bun.spawnSync(["bun", CLI], { cwd: REPO });
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
  });
});
