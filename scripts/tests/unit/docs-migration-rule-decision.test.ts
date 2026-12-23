// The 2026-10-09 rule "production data changes only through a migration" is a
// recorded decision, and the scheduler docs agree with it — issue 1312, D66.
//
// Before this test the rule lived only in the v0.6.0 post-mortem (decision 2)
// while system-scheduler-spec.md §2.3 and investment-swarm.md still said a
// subject's scheduling columns change "only through the admin API". Migrations
// 0117 and 0121 changed those columns on production, so the text was wrong.
//
// Two assertions, each mirrored by scripts/lint-docs.sh check 7 (the docs-lint
// workflow is the only CI job a docs-only PR triggers):
//
//   - docs/decisions.md has the D66 heading, with its date.
//   - no current doc under docs/ says the columns change "only through the
//     admin API". docs/archive/ and docs/post-mortems/ are history.
//
// The red controls plant a missing entry and a stale sentence in a throwaway
// git repository and require BOTH this file's checks and lint-docs.sh to
// refuse them.
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const REPO = join(import.meta.dir, "..", "..", "..");
const DECISIONS = "docs/decisions.md";
const SCHEDULER_SPEC = "docs/technical/system-scheduler-spec.md";
const SWARM_DOC = "docs/architecture/investment-swarm.md";
const LINT_DOCS = "scripts/lint-docs.sh";

/** The heading check 7 of lint-docs.sh greps for, verbatim. */
const D66_HEADING = /^## D66 — Production data changes only through a migration \(owner, 2026-10-09\)$/m;

/** The stale phrasing, as check 7 greps for it, with whitespace (a line wrap included) folded. */
const STALE = /only (through|via|by) the\s+\*{0,2}admin\s+API/i;

function hasDecision(root: string): boolean {
  return D66_HEADING.test(readFileSync(join(root, DECISIONS), "utf8"));
}

/** D66 names exactly one exception, `prod-init rebind-members`, limited to a seated member's public key and token hash (issue 1961).
 *  That item carries its own status: the owner accepted it on 2026-12-22 (issue 1974). */
function hasOnlyRebindException(root: string): boolean {
  const text = readFileSync(join(root, DECISIONS), "utf8");
  const from = text.search(D66_HEADING);
  if (from < 0) return false;
  const end = text.indexOf("\n## ", from + 1);
  const entry = text.slice(from, end < 0 ? undefined : end).replace(/\s+/g, " ");
  return (entry.match(/exception/gi) ?? []).length === 1 &&
    /\*\*One exception \(issue 1961\):\*\* `prod-init rebind-members` is credential setup, not a production data change/.test(entry) &&
    entry.includes("covers only a member's public key and token hash, for a member already seated.") &&
    entry.includes("Every other admin-route write stays forbidden. **Status:** accepted by the owner on 2026-12-22 for the twelve new house seats: \"login keys: yes\". The mechanism is drafted by the agent, proposed:") &&
    // The approval does not reach the four older seats, which the same step rebinds.
    entry.includes("**Open question for the owner.** The step rebinds every entry of `credential.json`.") &&
    entry.includes("The approval above does not cover those four.");
}

/** Every current tracked doc whose text (line wraps folded) has the stale phrasing. */
function staleHits(root: string): string[] {
  const proc = Bun.spawnSync(
    ["git", "ls-files", "--", "docs/*.md", "docs/**/*.md", ":!docs/archive", ":!docs/post-mortems"],
    { cwd: root },
  );
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
  const files = proc.stdout.toString().trim().split("\n").filter((f) => f !== "");
  return files.filter((f) => STALE.test(readFileSync(join(root, f), "utf8")));
}

function lintDocs(root: string): { exitCode: number; stderr: string } {
  // A throwaway tree holds only a few docs, so their cross-doc links cannot
  // resolve there: the anchor check (lint-docs.sh check 9) runs only on the
  // real repository and has its own red control in check-doc-anchors.test.ts.
  const env = root === REPO ? process.env : { ...process.env, LINT_DOCS_SKIP_ANCHORS: "1" };
  const proc = Bun.spawnSync(["bash", join(root, LINT_DOCS)], { cwd: root, env });
  return { exitCode: proc.exitCode ?? -1, stderr: proc.stderr.toString() };
}

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** A throwaway git repository holding the real docs this rule reads and the real lint-docs.sh. */
function fixtureRepo(plant: (root: string) => void): string {
  const root = mkdtempSync(join(tmpdir(), "docs-migration-rule-"));
  scratch.push(root);
  for (const rel of [DECISIONS, SCHEDULER_SPEC, SWARM_DOC, "docs/technical/smoke-production-spec.md", LINT_DOCS]) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    copyFileSync(join(REPO, rel), join(root, rel));
  }
  plant(root);
  for (const argv of [["git", "init", "-q"], ["git", "add", "-A"]]) {
    const proc = Bun.spawnSync(argv, { cwd: root });
    expect(proc.exitCode, `${argv.join(" ")}: ${proc.stderr.toString()}`).toBe(0);
  }
  return root;
}

describe("D66 records the 2026-10-09 migration rule and the scheduler docs agree with it", () => {
  test("docs/decisions.md has the dated D66 entry with its anchor", () => {
    expect(hasDecision(REPO)).toBe(true);
    expect(readFileSync(join(REPO, DECISIONS), "utf8")).toContain('<a id="d66"></a>');
  });

  test("D66 names prod-init rebind-members as its only exception, and the two specs agree", () => {
    expect(hasOnlyRebindException(REPO)).toBe(true);
    const flat = (rel: string) => readFileSync(join(REPO, rel), "utf8").replace(/\s+/g, " ");
    expect(flat("docs/technical/smoke-production-spec.md")).toContain("It is credential setup, the one exception [D66](../decisions.md#d66) names");
    const seats = flat("docs/technical/house-swarm-seats-spec.md");
    expect(seats).toContain("The migration binds no key");
    expect(seats).not.toContain("its key in `swarm_member_keys`");
  });

  test("red control: a D66 without the exception, with a second one, or without the owner's acceptance and its quote is refused", () => {
    const edit = (from: RegExp, to: string) => fixtureRepo((r) => {
      const path = join(r, DECISIONS);
      const before = readFileSync(path, "utf8");
      const text = before.replace(from, to);
      expect(text).not.toBe(before);
      writeFileSync(path, text);
    });
    const without = edit(/^5\. \*\*One exception \(issue 1961\):\*\*[\s\S]*?(?=^\*\*Why\.\*\*)/m, "\n");
    expect(hasDecision(without)).toBe(true);
    expect(hasOnlyRebindException(without)).toBe(false);
    expect(hasOnlyRebindException(edit(/^(5\. \*\*One exception)/m, "6. Another exception: a subject's epoch.\n$1"))).toBe(false);
    // The item without its own status, back to proposed, or accepted with no quote is refused.
    expect(hasOnlyRebindException(edit(/^ {3}\*\*Status:\*\* accepted by the owner on 2026-12-22 for[\s\S]*?\n\n/m, ""))).toBe(false);
    expect(hasOnlyRebindException(edit(/^( {3}\*\*Status:\*\*) accepted by the owner on 2026-12-22/m, "$1 proposed"))).toBe(false);
    expect(hasOnlyRebindException(edit(/: "login keys: yes"\./, "."))).toBe(false);
    // So is one that drops the open question about the four older seats.
    expect(hasOnlyRebindException(edit(/^ {3}\*\*Open question for the owner\.\*\*[\s\S]*?\n\n/m, ""))).toBe(false);
  });

  test("no current doc says the scheduling columns change only through the admin API", () => {
    expect(staleHits(REPO)).toEqual([]);
  });

  test("the scheduler spec and the swarm doc say a deployed stack changes the columns by migration", () => {
    const spec = readFileSync(join(REPO, SCHEDULER_SPEC), "utf8");
    expect(spec).toMatch(/changed afterwards only by a \*\*migration\*\*/);
    expect(spec).toContain("[D66](../decisions.md#d66)");
    const swarm = readFileSync(join(REPO, SWARM_DOC), "utf8");
    expect(swarm).toMatch(/changed afterwards by migration on a deployed stack/);
    expect(swarm).toContain("[D66](../decisions.md#d66)");
  });

  test("scripts/lint-docs.sh exits 0 on the real repository", () => {
    const { exitCode, stderr } = lintDocs(REPO);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
  });

  test("anchor matching remains correct when heading output exceeds the pipe buffer", () => {
    const root = fixtureRepo((r) => {
      const path = join(r, DECISIONS);
      const text = readFileSync(path, "utf8");
      // grep -q exits at an early matching heading. A printf writer feeding
      // it can then receive SIGPIPE under pipefail; matching is still valid.
      writeFileSync(path, text + "\n" + ("## Heading inventory filler " + "x".repeat(100) + "\n").repeat(10000));
    });
    const { exitCode, stderr } = lintDocs(root);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
  });

  test("green control: an unplanted copy passes both checks", () => {
    const root = fixtureRepo(() => {});
    expect(hasDecision(root)).toBe(true);
    expect(staleHits(root)).toEqual([]);
    expect(lintDocs(root).exitCode).toBe(0);
  });

  test("red control: a decisions log without D66 is refused by both checks", () => {
    const root = fixtureRepo((r) => {
      const path = join(r, DECISIONS);
      const before = readFileSync(path, "utf8");
      const text = before.replace(D66_HEADING, "## D66 — Something else (owner, 2026-10-09)");
      expect(text).not.toBe(before);
      writeFileSync(path, text);
    });
    expect(hasDecision(root)).toBe(false);
    const { exitCode, stderr } = lintDocs(root);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("FAIL: docs/decisions.md lacks the D66 entry");
  });

  test("red control: a current doc with the stale sentence is refused by both checks", () => {
    const root = fixtureRepo((r) => {
      mkdirSync(join(r, "docs", "runbooks"), { recursive: true });
      writeFileSync(
        join(r, "docs", "runbooks", "planted.md"),
        "# Planted\n\nThe scheduling columns are changed only through the admin API.\n",
      );
    });
    expect(staleHits(root)).toEqual(["docs/runbooks/planted.md"]);
    const { exitCode, stderr } = lintDocs(root);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("FAIL: docs/runbooks/planted.md says scheduling columns change only through the admin API");
  });

  test("red control: the stale sentence wrapped across a line break is refused by both checks", () => {
    // data-model.md once carried exactly this wrap ("...the admin\n  API"), and a
    // single-line grep let it through.
    const root = fixtureRepo((r) => {
      mkdirSync(join(r, "docs", "architecture"), { recursive: true });
      writeFileSync(
        join(r, "docs", "architecture", "planted.md"),
        "# Planted\n\n  set by bootstrap data and changed only through the admin\n  API\n  (see the spec).\n",
      );
    });
    expect(staleHits(root)).toEqual(["docs/architecture/planted.md"]);
    const { exitCode, stderr } = lintDocs(root);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("FAIL: docs/architecture/planted.md says scheduling columns change only through the admin API");
  });

  test("a hit under docs/post-mortems or docs/archive is history and is not scanned", () => {
    const root = fixtureRepo((r) => {
      for (const dir of ["post-mortems", "archive"]) {
        mkdirSync(join(r, "docs", dir), { recursive: true });
        writeFileSync(join(r, "docs", dir, "old.md"), "# Old\n\nChanged only through the admin API.\n");
      }
    });
    expect(staleHits(root)).toEqual([]);
    expect(lintDocs(root).exitCode).toBe(0);
  });
});
