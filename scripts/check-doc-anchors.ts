// Docs anchor check: every relative Markdown link `path.md#frag` and every
// same-file `#frag` link in docs/**/*.md must land on an anchor that exists.
// scripts/lint-docs.sh runs this as its check 9, so the docs-lint workflow
// (the one CI job a docs-only PR triggers) fails on a broken anchor.
//
// An anchor exists when the target file has either
//   - an explicit HTML id: `<a id="frag"></a>`, `<a name="frag">` or any
//     `id="frag"` attribute, or
//   - a heading whose GitHub-style slug is `frag`: lowercase, punctuation
//     dropped except hyphens, underscores and spaces, spaces turned into
//     hyphens, and the second, third... heading with the same slug getting
//     `-1`, `-2`... suffixes.
//
// External URLs (any `scheme:` link) are skipped. Fenced code blocks and
// inline code spans are skipped, both in the linking file and when collecting
// headings in the target. docs/archive/ and docs/code-review/ are history:
// they are not scanned as sources (they stay valid link targets).
//
// Usage: bun scripts/check-doc-anchors.ts [file.md ...]
// With no arguments it scans the tracked docs/**/*.md set. Prints
// `file:line: link -> missing anchor #frag` per broken link and exits 1 on any.
// scripts/tests/unit/check-doc-anchors.test.ts holds the slug rules and a
// planted broken link.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** Path prefixes (repo-relative) that are history and are not scanned. */
export const EXCLUDED_SOURCES = ["docs/archive/", "docs/code-review/"];

/** GitHub's heading slug for one heading's raw Markdown text. */
export function slugify(heading: string): string {
  const text = heading
    // images and links render as their text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    // HTML tags render as nothing
    .replace(/<[^>]+>/g, "")
    // code spans render as their content
    .replace(/`+/g, "")
    .trim();
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M} _-]/gu, "")
    .replace(/ /g, "-");
}

/** Lines of `src` with fenced code blocks blanked, so line numbers survive. */
export function blankCodeFences(src: string): string[] {
  const lines = src.split("\n");
  let fence: string | null = null;
  return lines.map((line) => {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence === null) {
      if (m) {
        fence = m[1];
        return "";
      }
      return line;
    }
    if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) fence = null;
    return "";
  });
}

/** Every anchor a Markdown document provides: explicit ids plus heading slugs. */
export function collectAnchors(src: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  for (const line of blankCodeFences(src)) {
    for (const m of line.replace(/`[^`]*`/g, "").matchAll(/\b(?:id|name)\s*=\s*["']([^"']+)["']/g)) {
      anchors.add(m[1].toLowerCase());
    }
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!h) continue;
    const base = slugify(h[1]);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  return anchors;
}

export type Link = { line: number; target: string };

/** Every inline or reference-definition link target in `src`, code excluded. */
export function extractLinks(src: string): Link[] {
  const links: Link[] = [];
  blankCodeFences(src).forEach((raw, i) => {
    const line = raw.replace(/`[^`]*`/g, "");
    for (const m of line.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g)) {
      links.push({ line: i + 1, target: m[1] });
    }
    const def = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/.exec(line);
    if (def) links.push({ line: i + 1, target: def[1] });
  });
  return links;
}

export type Broken = { file: string; line: number; link: string; problem: string };

/**
 * Broken anchors in one source file. `file` is resolved against `root`;
 * reported paths are root-relative. `cache` maps a target path to its anchors.
 */
export function checkFile(root: string, file: string, cache = new Map<string, Set<string> | null>()): Broken[] {
  const abs = resolve(root, file);
  const rel = relative(root, abs);
  const anchorsOf = (path: string): Set<string> | null => {
    if (!cache.has(path)) {
      cache.set(path, existsSync(path) && statSync(path).isFile() ? collectAnchors(readFileSync(path, "utf8")) : null);
    }
    return cache.get(path)!;
  };
  const out: Broken[] = [];
  for (const { line, target } of extractLinks(readFileSync(abs, "utf8"))) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // http:, mailto:, etc.
    const hash = target.indexOf("#");
    if (hash < 0) continue;
    const pathPart = target.slice(0, hash);
    let frag = target.slice(hash + 1);
    try {
      frag = decodeURIComponent(frag);
    } catch {
      /* keep raw */
    }
    if (frag === "" || /^L\d+(-L\d+)?$/.test(frag)) continue; // bare `#`, GitHub line refs
    let targetPath = abs;
    if (pathPart !== "") {
      const cleanPath = decodeURIComponent(pathPart.split("?")[0]);
      if (!/\.md$/i.test(cleanPath)) continue; // anchors only checked in Markdown targets
      targetPath = cleanPath.startsWith("/") ? join(root, cleanPath) : resolve(dirname(abs), cleanPath);
    }
    const anchors = anchorsOf(targetPath);
    if (anchors === null) {
      out.push({ file: rel, line, link: target, problem: `target file ${relative(root, targetPath)} does not exist` });
    } else if (!anchors.has(frag.toLowerCase())) {
      out.push({ file: rel, line, link: target, problem: `missing anchor #${frag}` });
    }
  }
  return out;
}

/** The tracked docs/**\/*.md source set, history excluded. */
export function defaultSources(root: string): string[] {
  const proc = Bun.spawnSync(["git", "ls-files", "--", "docs/*.md", "docs/**/*.md"], { cwd: root });
  return proc.stdout
    .toString()
    .split("\n")
    .filter((f) => f !== "" && !EXCLUDED_SOURCES.some((p) => f.startsWith(p)));
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const args = process.argv.slice(2);
  const files = args.length > 0 ? args : defaultSources(root);
  const cache = new Map<string, Set<string> | null>();
  const broken = files.flatMap((f) => checkFile(root, f, cache));
  for (const b of broken) console.error(`FAIL: ${b.file}:${b.line}: ${b.link} -> ${b.problem}`);
  if (broken.length > 0) {
    console.error(`${broken.length} broken doc link anchor(s)`);
    process.exit(1);
  }
  console.log(`doc anchors OK (${files.length} files)`);
}
