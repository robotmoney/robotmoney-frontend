// scripts/tests/unit/release-runbooks-doc.test.ts — the release policy says
// what the runner does (issue 1684). It checks the load-bearing facts only, not
// prose, so a later rewording does not break it:
//   - §2 and §7: QA-branch fixes reach `main` after the production cutover;
//   - §3: an entry after the cutover entry names that backport to `main`;
//   - §4.2 or §9: a stage acceptance carries to production;
//   - §4.4: the runner tears stage down after a pass, and --keep-stage keeps it;
//   - §4.6: docs/** is check-only;
//   - §4.7: the deferred session grade's hand command passes --release;
//   - decisions.md: D87 records the boot-anchored hourly stage schedule;
//   - §5, §12, web-serving-architecture.md §5.3 and D81's 2026-11-30 amendment name `web: release` and
//     its steps (issue 1783);
//   - §4, §4.2 and §4.9: an agent records a stage acceptance and the baseline triage, each with an issue,
//     and the production go's operator line is the report's sign-off (issue 1860).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { HOUSE_SEATS_MARKER, REHEARSAL_CREDENTIAL_FILE } from "../../release/credentials-init.ts";
import { loadReleaseRunbook } from "../../release/runbook.ts";

const root = join(import.meta.dir, "..", "..", "..");
const policy = readFileSync(join(root, "docs", "technical", "release-runbooks.md"), "utf8");
const decisions = readFileSync(join(root, "docs", "decisions.md"), "utf8");
const serving = readFileSync(join(root, "docs", "technical", "web-serving-architecture.md"), "utf8");

/** The text of one heading's section, up to the next heading of the same or a higher level. */
function section(doc: string, heading: RegExp): string {
  const lines = doc.split("\n");
  const at = lines.findIndex((l) => heading.test(l));
  expect(at, String(heading)).toBeGreaterThanOrEqual(0);
  const level = /^#+/.exec(lines[at]!)![0].length;
  const end = lines.findIndex((l, i) => i > at && /^#+ /.test(l) && /^#+/.exec(l)![0].length <= level);
  return lines.slice(at, end < 0 ? undefined : end).join("\n");
}

/** Collapse line breaks, so a fact may wrap anywhere. */
const flat = (s: string) => s.replace(/\s+/g, " ");

describe("the release policy says what the runner does (issue 1684)", () => {
  test("§2 and §7: QA-branch fixes reach main after the production cutover", () => {
    expect(flat(section(policy, /^## 2\. Branches/))).toContain("after the production cutover");
    expect(flat(section(policy, /^## 7\. Backporting/))).toContain("after the production cutover");
  });

  test("§3: an entry after the cutover entry names the backport to main", () => {
    const s = section(policy, /^## 3\. Release candidates/);
    const entries = [...s.matchAll(/^(\d+)\. \*\*([^*]+)\*\*/gm)].map((m) => ({ n: Number(m[1]), title: m[2]!, at: m.index! }));
    const cutover = entries.find((e) => /cutover starts/i.test(e.title));
    expect(cutover).toBeDefined();
    const next = entries.find((e) => e.n === cutover!.n + 1);
    expect(next).toBeDefined();
    const body = flat(s.slice(next!.at, s.indexOf("\n\n", next!.at)));
    expect(body).toContain("`main`");
    expect(body).toMatch(/production cutover/);
  });

  test("§4.2 or §9: a stage acceptance carries to production", () => {
    const text = flat(`${section(policy, /^### 4\.2\. Preflight/)}\n${section(policy, /^## 9\. Standing check IDs/)}`);
    expect(text).toMatch(/accept\w* [^.|]*carr(y|ies) to production/i);
  });

  test("§4.4 names --keep-stage", () => {
    expect(section(policy, /^### 4\.4\. Stage QA/)).toContain("--keep-stage");
  });

  test("§4.6 names docs/** as check-only", () => {
    expect(section(policy, /^### 4\.6\. Fix loop/)).toContain("`docs/**`");
  });

  test("§4.7: the deferred session grade's hand command passes --release", () => {
    const cmds = [...section(policy, /^### 4\.7\. Production execution/).matchAll(/`(bun run prod:gate --mode post-release[^`]*)`/g)].map((m) => m[1]!);
    expect(cmds.length).toBeGreaterThan(0);
    for (const c of cmds) expect(c).toMatch(/--release v\S+/);
  });

  test("decisions.md: D87 records the boot-anchored hourly stage schedule", () => {
    const d86 = flat(section(decisions, /^## D87 /));
    expect(d86).toMatch(/hourly/);
    expect(d86).toMatch(/boot/);
    expect(d86).toMatch(/stage/i);
    expect(decisions).toContain('<a id="d86"></a>');
  });

  test("issue 1783: §5, §12, web-serving §5.3 and the D81 amendment name web: release, C12b-site-bundle-deploy, C12c-site-check and C06a-web-tag", () => {
    const d81 = section(decisions, /^## D81 /);
    const amendment = d81.slice(d81.indexOf("**Amendment (a web version inside a kitchen-sink release"));
    expect(amendment.length).toBeGreaterThan(100);
    const docs: [string, string][] = [
      ["release-runbooks.md §5", section(policy, /^## 5\. Runbooks are YAML/)],
      ["release-runbooks.md §12", section(policy, /^## 12\. Web content releases/)],
      ["web-serving-architecture.md §5.3", section(serving, /^### 5\.3 Platform releases/)],
      ["D81 amendment 2026-11-30", amendment],
    ];
    for (const [name, text] of docs) {
      for (const fact of ["`web: release`", "C12b-site-bundle-deploy", "C12c-site-check", "C06a-web-tag"]) expect(flat(text), `${name} names ${fact}`).toContain(fact);
    }
  });
});

describe("the owner's go is the only human step (issue 1860)", () => {
  test("§4: an agent records an acceptance of a failed reversible stage step with a reason and an issue; irreversible steps never; P.stage reports it in the go-ready comment", () => {
    const whole = section(policy, /^## 4\. The release workflow/);
    const intro = flat(whole.slice(0, whole.indexOf("### 4.1.")));
    expect(intro).toMatch(/an agent accepts a failed reversible stage step/);
    expect(intro).toMatch(/An agent records the acceptance \(`--accept[^)]*--reason[^)]*--issue[^)]*\)/);
    expect(intro).toContain("a reason and an issue number");
    expect(intro).toContain("Irreversible steps are never accepted");
    expect(intro).toMatch(/`P\.stage` reports each acceptance, and the go-ready comment/);
    expect(intro).not.toMatch(/the owner accepts/);
  });

  test("§4.2: an agent writes the triage file for Q13/P08-log-baseline, one issue per entry; a baseline finding is the running release's own defect", () => {
    const s = flat(section(policy, /^### 4\.2\. Preflight/));
    expect(s).toMatch(/An agent writes the triage file \(`--triage <file>`/);
    expect(s).toContain("Q13-log-baseline and P08-log-baseline, one issue per entry");
    expect(s).toContain("A baseline finding is the running release's own defect");
    expect(s).not.toMatch(/triaged by the owner/);
    expect(flat(section(policy, /^### 4\.4\. Stage QA/))).toContain("one issue per entry");
  });

  test("§4.9: the production go's operator line is the production report's sign-off", () => {
    expect(flat(section(policy, /^### 4\.9\. Production report/))).toContain("The production go's operator line is the production report's sign-off");
  });
});

describe("the house seats runbook (issue 1918)", () => {
  const doc = readFileSync(join(root, "docs", "runbooks", "house-seats.md"), "utf8");

  test("it holds no step entry and points at the v0.14.0 runbook file, which holds them (issue 1961)", () => {
    expect(doc).not.toMatch(/```yaml|^\s*- id:|parseStep/m);
    const link = /\]\((\S+\/v0\.14\.0\.yaml)\)/.exec(section(doc, /^## 5\. /));
    expect(link).not.toBeNull();
    expect(existsSync(join(root, "docs", "runbooks", link![1]!))).toBe(true);
    const names = loadReleaseRunbook("v0.14.0").steps.map((s) => s.id.replace(/^[A-Z]\d+[a-z]?-/, ""));
    for (const n of ["house-seat-file", "house-seats-credentials", "house-seats-rebind", "house-roster"]) expect(names, n).toContain(n);
    expect(HOUSE_SEATS_MARKER).toBe("house-seats.seated");
    expect(doc).not.toContain("byte for byte");
    expect(flat(doc)).toContain("values unchanged");
  });

  test("it documents provisioning twelve entries, single-seat rotation and setting caps from the receipt", () => {
    const f = flat(doc);
    expect(f).toContain("## 1. Provision the twelve entries");
    expect(f).toContain("## 2. Rotate one seat without touching another");
    expect(f).toContain("## 3. Prove the seats and size the caps on a twin");
    for (const fact of ["--seat-file", "version-check-house-seats.json", "suggested daily cap", "suggested take timeout", "rebind-members", "house-seats.seated"]) expect(f, fact).toContain(fact);
  });

  test("it gives the twin order and the production command (issue 1960)", () => {
    const twin = section(doc, /^## 3\. /);
    const order = ["bun smoke --local dump --migrate ", "credentials-init.ts --twin ", "bun smoke --local dump --reuse --spoof-keys ", "bun run twin:accelerate ", "--check house-seats --instance house_seats_twin --twin --credentials "];
    const at = order.map((c) => twin.indexOf(c));
    for (const [i, c] of order.entries()) expect(at[i], c).toBeGreaterThan(i === 0 ? -1 : at[i - 1]!);
    expect(twin).toContain('{ "agents": {}, "judges": {} }');
    // The check reads the twin's own credential file, and its caps go into the seat file before the stage run.
    expect(twin).toContain(`--twin --credentials ~/.local/state/robotmoney-smoke/house_seats_twin/${REHEARSAL_CREDENTIAL_FILE}`);
    expect(twin).toMatch(/Copy each seat's suggested cap into `dailyTokenCap` and its timeout into `takeTimeoutMs`/);
    expect(flat(twin)).toContain("It is a precondition of the stage go.");
    expect(flat(twin)).toContain("edit its entry in `credential.json` and boot the instance again");
    expect(section(doc, /^## 4\. Seat production/)).toMatch(/credentials-init\.ts --receipt-dir <dir> --seat-file \S+ --instance rm_prod --confirm-target <host:port\/database>/);
    // The first caps cover every session of a day: the example allows more than three runs of 3 million tokens.
    const cap = Number(/"dailyTokenCap": (\d+)/.exec(doc)![1]);
    expect(cap).toBeGreaterThan(3 * 3_000_000);
    expect(flat(twin)).toContain("The first caps cover the whole day");
  });

  test("it states the migration runs before seedLiveRoster", () => {
    expect(flat(doc)).toContain("Run the database migration (0151) before seedLiveRoster");
  });

  test("every command and flag it names exists in the script it cites", () => {
    const cmds = [...doc.matchAll(/^\s*bun (scripts\/[\w./-]+\.ts)([^\n]*)$/gm)].map((m) => ({ script: m[1]!, args: m[2]! }));
    expect(cmds.length).toBeGreaterThanOrEqual(3);
    for (const { script, args } of cmds) {
      expect(existsSync(join(root, script)), script).toBe(true);
      const src = readFileSync(join(root, script), "utf8");
      for (const flagName of args.match(/--[a-z][a-z-]*/g) ?? []) expect(src, `${script} ${flagName}`).toContain(flagName);
    }
    // The package scripts it names, with flags any file of the script's own tree parses.
    const pkg = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
    const sources = ["scripts/*.ts", "scripts/lib/*.ts"].flatMap((g) => [...new Bun.Glob(g).scanSync(root)]).map((f) => readFileSync(join(root, f), "utf8")).join("\n");
    const named = [...doc.matchAll(/^\s*bun (?:run )?(smoke(?::[a-z]+)?|twin:[a-z]+)([^\n]*)$/gm)];
    expect(named.map((m) => m[1])).toEqual(["smoke", "smoke", "twin:accelerate", "smoke:down"]);
    for (const [, script, args] of named) {
      expect(pkg, script).toHaveProperty([script!]);
      for (const flagName of args!.match(/--[a-z][a-z-]*/g) ?? []) expect(sources, `${script} ${flagName}`).toContain(`"${flagName}"`);
    }
    expect(readFileSync(join(root, "scripts", "prod-init.ts"), "utf8")).toContain("rebind-members");
    expect(existsSync(join(root, "scripts", "release", "version-checks", "v0.14.0", "house-seats.ts"))).toBe(true);
  });
});
