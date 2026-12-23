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
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildCredentialFile, parseSeatFile } from "../../release/credentials-init.ts";
import { HOUSE_SEATS } from "../../release/version-checks/v0.14.0/house-roster.ts";
import { readFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { HOUSE_SEATS_MARKER, REHEARSAL_CREDENTIAL_FILE } from "../../release/credentials-init.ts";
import { loadReleaseRunbook } from "../../release/runbook.ts";
import { MODEL_CUTOFF_DATES } from "../../../backend/src/swarm/judge-model-policy.ts";
import { HARNESS_SLOTS, judgeSlotsFor } from "../../agent/participant/harness-slot.ts";
import { TAKE_MAX_ATTEMPTS } from "../../agent/participant/main.ts";
import { HOUSE_SEAT_MEM_LIMIT } from "../../lib/participant-compose.ts";
import { MARGIN_SECONDS, minimumFor } from "../../twin-accelerate.ts";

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
    expect(f).toContain("## 3. Optional: check the seats and size the caps on a twin");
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
    expect(flat(twin)).toContain("This run is optional. Neither the stage run nor production waits for it.");
    expect(flat(doc)).not.toMatch(/precondition of the stage go|no measured run does not go to production|needs its own measured run/);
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
    expect(named.map((m) => m[1])).toEqual(["smoke", "smoke", "smoke", "twin:accelerate", "smoke:down"]);
    for (const [, script, args] of named) {
      expect(pkg, script).toHaveProperty([script!]);
      for (const flagName of args!.match(/--[a-z][a-z-]*/g) ?? []) expect(sources, `${script} ${flagName}`).toContain(`"${flagName}"`);
    }
    expect(readFileSync(join(root, "scripts", "prod-init.ts"), "utf8")).toContain("rebind-members");
    expect(existsSync(join(root, "scripts", "release", "version-checks", "v0.14.0", "house-seats.ts"))).toBe(true);
  });
});

describe("the house seats run on one shared model key (issue 1974)", () => {
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  const doc = read("docs/runbooks/house-seats.md");

  test("the seat file example passes parseSeatFile; red: with a modelKey it does not", () => {
    const example = /```json\n([\s\S]*?)```/.exec(doc)![1]!.replaceAll("<analyst handle>", "evenfold").replaceAll("<judge handle>", "ledgerlaw");
    const parsed = parseSeatFile(example);
    if (!("seats" in parsed)) throw new Error(parsed.problems.join("; "));
    expect(Object.keys(parsed.seats)).toEqual(["evenfold", "ledgerlaw"]);
    // A judge must fit the default judging time of 900 s with the 120 s margin (section 3).
    expect(parsed.seats.ledgerlaw!.takeTimeoutMs).toBeLessThanOrEqual(780_000);
    const old = example.replace('"model":', '"modelKey": "fake", "model":');
    expect(parseSeatFile(old)).toEqual({ problems: ["evenfold: modelKey is not a seat field"] });
  });

  /** The key count as the operator pastes it, with a temporary HOME. The shell's own RM_CREDENTIALS names no file. */
  const keyCount = (home: string) => {
    const command = /^bun -e .*No key was counted.*$/m.exec(section(doc, /^## 4\. Seat production/))![0];
    const r = Bun.spawnSync(["bash", "-c", command], { cwd: root, env: { ...process.env, HOME: home, RM_CREDENTIALS: join(home, "nowhere.json") }, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  /** A HOME whose credential file sits where ~/.env's RM_CREDENTIALS says, or at the default path with no such line. */
  const hosts = (): { home: string; path: string }[] => [true, false].map((named) => {
    const home = mkdtempSync(join(tmpdir(), "key-count-"));
    const path = named ? join(home, "elsewhere.json") : join(home, ".config", "robotmoney", "credential.json");
    mkdirSync(join(home, ".config", "robotmoney"), { recursive: true });
    writeFileSync(join(home, ".env"), `host = h\n${named ? `RM_CREDENTIALS = ${path}\n` : ""}`, { mode: 0o600 });
    return { home, path };
  });

  test("the pre-cutover key count reads the path ~/.env names, or the default one, and prints only the number of distinct keys", () => {
    for (const { home, path } of hosts()) {
      const file = buildCredentialFile({ athena: "a", "noop-analyst": "n", "robot-money": "r", themis: "t" }, "fake-key-one");
      for (const [key, want] of [["fake-key-one", "1\n"], ["fake-key-two", "2\n"]] as const) {
        file.judges.themis!.modelKey = key;
        const text = JSON.stringify(file);
        writeFileSync(path, text, { mode: 0o600 });
        expect(keyCount(home), path).toEqual({ code: 0, out: want, err: "" });
        expect(readFileSync(path, "utf8")).toBe(text);
      }
    }
  });

  test("red: the key count on a missing file or one that is not JSON prints a fixed message, never the unquoted key, and exits 1", () => {
    // Assembled at run time, so no secret scanner reads it as a key.
    const fakeKey = ["fake", "Model", "Key", "1974"].join("");
    const refused = { code: 1, out: "", err: "The credential file cannot be read as a roster. No key was counted.\n" };
    for (const { home, path } of hosts()) {
      expect(keyCount(home)).toEqual(refused);
      writeFileSync(path, `{"agents":{"athena":{"modelKey":${fakeKey}}},"judges":{}}`, { mode: 0o600 });
      const r = keyCount(home);
      expect(`${r.out}${r.err}`).not.toContain(fakeKey);
      expect(r).toEqual(refused);
    }
  });

  /** Another command of section 4, by a word in it, with `fetch` answered by a preloaded stub: no call leaves the test. */
  const pasted = (word: string, home: string, answer = "throw new Error(\"no network in tests\")") => {
    const command = [...section(doc, /^## 4\. Seat production/).matchAll(/^bun -e .*$/gm)].map((m) => m[0]).find((c) => c.includes(word))!;
    const stub = join(home, "stub.ts");
    writeFileSync(stub, `globalThis.fetch = (async (url: string, init: { headers: Record<string, string>; body: string }) => { require("fs").writeFileSync(${JSON.stringify(join(home, "asked.json"))}, JSON.stringify({ url, ...init })); ${answer}; }) as never;\n`);
    const r = Bun.spawnSync(["bash", "-c", command.replace("bun -e", `bun --preload ${stub} -e`)], { cwd: root, env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  test("the seat file check prints the number of seats, or each problem", () => {
    const home = mkdtempSync(join(tmpdir(), "seat-file-"));
    const path = join(home, ".config", "robotmoney", "house-seats.json");
    mkdirSync(join(home, ".config", "robotmoney"), { recursive: true });
    const seat = { model: "deepseek/v4-flash", persona: "evenfold", dailyTokenCap: 1, takeTimeoutMs: 1 };
    const good = Object.fromEntries(HOUSE_SEATS.map((s) => [s.handle, { ...seat, persona: s.handle }]));
    const check = (file: Record<string, unknown>) => {
      writeFileSync(path, JSON.stringify(file), { mode: 0o600 });
      return pasted("readSeatFile", home);
    };
    expect(check(good)).toEqual({ code: 0, out: "12 seats\n", err: "" });
    // Red: a model the registry no longer holds, a misspelled handle (never printed: it can be a pasted key), a missing seat.
    const retired = ["claude", "retired-model"].join("/");
    const bad = check({ ...good, evenfold: { ...seat, model: retired } });
    expect(bad).toMatchObject({ code: 1, err: "" });
    expect(bad.out).toStartWith("evenfold: model is not eligible (unknown, keyless or not tool-calling-verified)\n");
    expect(bad.out).not.toContain(retired);
    const { evenfold, ...others } = good;
    const misspelled = check({ ...others, evenfoldd: evenfold });
    expect(misspelled).toMatchObject({ code: 1, err: "" });
    expect(misspelled.out).toStartWith("seat 12 (handle not shown): the seat file names a seat the database does not hold as a house seat\nevenfold: the seat file omits a seat the database holds\n");
    expect(misspelled.out).not.toContain("evenfoldd");
    expect(check({})).toMatchObject({ code: 1, err: "" });
    writeFileSync(path, JSON.stringify({ evenfold: { ...seat, dailyTokenCap: 0 } }), { mode: 0o600 });
    expect(pasted("readSeatFile", home)).toEqual({ code: 1, out: "seat file: evenfold: dailyTokenCap is not a positive integer\n", err: "" });
  });

  test("the tool call check asks deepseek/v4-flash once with the file's key and prints only the status and yes or no", () => {
    const fakeKey = ["fake", "Model", "Key", "1974"].join("-");
    for (const { home, path } of hosts()) {
      writeFileSync(path, JSON.stringify(buildCredentialFile({ athena: "a", "noop-analyst": "n", "robot-money": "r", themis: "t" }, fakeKey)), { mode: 0o600 });
      const call = (message: string, status = 200) => pasted("tool_calls", home, `return new Response(JSON.stringify({ error: ${JSON.stringify(fakeKey)}, choices: [{ message: ${message} }] }), { status: ${status} })`);
      expect(call('{ tool_calls: [{ id: "1" }] }')).toEqual({ code: 0, out: "HTTP 200, tool call: yes\n", err: "" });
      const asked = JSON.parse(readFileSync(join(home, "asked.json"), "utf8")) as { url: string; headers: Record<string, string>; body: string };
      expect(asked.url).toBe("https://opencode.ai/zen/v1/chat/completions");
      expect(asked.headers.authorization).toBe(`Bearer ${fakeKey}`);
      expect(JSON.parse(asked.body).model).toBe("deepseek-v4.1-flash");
      expect(call('{ content: "pong" }')).toEqual({ code: 1, out: "HTTP 200, tool call: no\n", err: "" });
      expect(call("{}", 401)).toEqual({ code: 1, out: "HTTP 401, tool call: no\n", err: "" });
      expect(pasted("tool_calls", home)).toEqual({ code: 1, out: "", err: "The call did not complete. No key is shown.\n" });
    }
  });

  test("rotation edits every entry and boots again", () => {
    const f = flat(section(doc, /^### Rotate the shared model key/));
    expect(f).toContain("as `modelKey` in every entry of `credential.json`");
    expect(f).toContain("Boot the instance again");
    expect(f).toContain("bun run smoke --static-port --instance <name>");
    expect(f).toContain("A plain container restart does not read the new key");
    const one = flat(section(doc, /^## 2\. Rotate one seat/));
    expect(one).toContain("and the rebind (step 4), and boot the instance again");
    expect(one).not.toContain("its container is not restarted");
  });

  test("D103 and D104 carry the 2026-12-22 owner amendment under their anchors, and D103 states the trade-offs", () => {
    for (const n of ["103", "104"]) {
      expect(decisions, n).toContain(`<a id="d${n}"></a>\n## D${n} `);
      expect(flat(section(decisions, new RegExp(`^## D${n} `))), n).toContain("**Amendment (one shared model key, owner, 2026-12-22, issue 1974).**");
    }
    // The owner's two decisions, verbatim. Every other rule is the agent's, proposed.
    for (const n of ["103", "104"]) {
      const amended = flat(section(decisions, new RegExp(`^## D${n} `)));
      for (const said of ["You need to refactor the code so that the house roster uses the same key", "In that case let's use the key that's in the /.env file"]) expect(amended, n).toContain(`"${said}"`);
      expect(amended, n).toContain("drafted by the agent, proposed");
      expect(amended, n).toContain("**Status:** proposed");
    }
    const d103 = flat(section(decisions, /^## D103 /));
    for (const fact of ["so no house seat's container holds it", "One provider balance and one rate limit cover all seats", "bill does not split by seat"]) expect(d103).toContain(fact);
  });

  /** One amendment's paragraph and its list, up to the next bold paragraph or the next heading. */
  const amendment = (decision: string, title: string): string => {
    const s = section(decisions, new RegExp(`^## ${decision} `));
    const at = s.indexOf(`**Amendment (${title}`);
    expect(at, `${decision}: ${title}`).toBeGreaterThanOrEqual(0);
    const rest = s.slice(at);
    const end = rest.slice(2).search(/\n\n(?:\*\*|<a id)/);
    return flat(end < 0 ? rest : rest.slice(0, end + 2));
  };

  test("D90 item 3 keeps its accepted text, and the family cutoff rule is a proposed amendment with the policy's own dates", () => {
    const d90 = section(decisions, /^## D90 /);
    expect(d90).toContain("3. **Cutoff values.** Where a provider's cutoff is not recorded, the value is the date the registry first verified the model (2026-07-28), a safe upper bound.\n");
    const a = amendment("D90", "one cutoff date per model family, 2026-12-22, issue 1974");
    expect(a).toContain("**Status:** proposed. Drafted by the agent, not decided by the owner.");
    expect(a).toContain("the date the registry first verified the newest member of the model's family");
    const dates = (claude: boolean) => [...new Set(Object.entries(MODEL_CUTOFF_DATES).filter(([id]) => id.startsWith("claude-") === claude).map(([, d]) => d))];
    expect(dates(true)).toHaveLength(1);
    expect(dates(false)).toHaveLength(1);
    expect(a).toContain(`For the claude family that date is ${dates(true)[0]}`);
    expect(a).toContain(`For every other family the date is ${dates(false)[0]}`);
  });

  test("D104 records that the owner dropped the house analysts' recheck, and no doc promises one", () => {
    const status = section(decisions, /^## D104 /).split("\n").find((l) => l.startsWith("**Status:**"))!;
    expect(status).toContain("no regime recheck by house analysts (decided by the owner");
    const a = amendment("D104", "no regime recheck by house analysts, owner, 2026-12-23, issue 1974");
    expect(a).toContain('**Status:** decided by the owner, who said: "we don\'t need analysts to recheck."');
    expect(a).toContain("This retires the regime recheck of item 3");
    expect(a).toContain("The details below are drafted by the agent, proposed.");
    const promise = /working (?:regime )?recheck|once it has a copy|awaiting the owner|What closes it|replay a regime recheck yet/i;
    const spec = flat(read("docs/technical/house-swarm-seats-spec.md"));
    expect(spec).toContain("No house analyst rechecks the regime. The owner retired that step on 2026-12-23");
    for (const text of [a, spec, flat(doc), flat(read("frontend/public/skills/house-judge-scoring/SKILL.md"))]) expect(text).not.toMatch(promise);
    // Red control: the sentence the spec held before.
    expect("Which release ships a working recheck is in the recheck amendment").toMatch(promise);
  });

  test("D104's slots and memory amendment is proposed, holds the code's own numbers, and is in the status line and section 14", () => {
    const status = section(decisions, /^## D104 /).split("\n").find((l) => l.startsWith("**Status:**"))!;
    for (const named of ["the shared model key (decided by the owner", "the harness slots and memory limit (drafted by the agent, proposed)"]) expect(status).toContain(named);
    const a = amendment("D104", "harness slots and memory limit, 2026-12-22, issue 1974");
    expect(a).toContain("**Status:** proposed. Drafted by the agent, not decided by the owner.");
    const analysts = HARNESS_SLOTS - judgeSlotsFor(HARNESS_SLOTS, 2);
    expect([HARNESS_SLOTS, analysts, HOUSE_SEAT_MEM_LIMIT]).toEqual([4, 2, `${1.5 * 1024}m`]);
    const waves = Math.ceil(10 / analysts);
    const runs = waves * 2 * 900;
    const twin = minimumFor({ analystMs: 900_000, judgeMs: 900_000, analysts: 10, judges: 2 });
    for (const fact of [
      "At most four harness runs are open at once on one stack", "Two are reserved for the two persona judges", "at most two analysts run at once",
      "limited to 1.5 GB, with no extra swap", `\`${HOUSE_SEAT_MEM_LIMIT}\``,
      `${waves} × 2 × 900 = ${runs} s, or ${runs / 3600} h of a 24 h epoch`, `it is ${(TAKE_MAX_ATTEMPTS * runs) / 3600} h`,
      `${waves} × 2 × 900 + ${MARGIN_SECONDS} = ${twin.epoch} s`, `900 + ${MARGIN_SECONDS} = ${twin.judging} s`,
      `${HARNESS_SLOTS} × 1.5 = ${HARNESS_SLOTS * 1.5} GB, plus the idle containers`, "The slot limit is per stack",
      "scripts/agent/participant/harness-slot.ts", "scripts/lib/participant-compose.ts", "scripts/twin-accelerate.ts",
    ]) expect(a).toContain(fact);
    const s14 = flat(section(read("docs/technical/house-swarm-seats-spec.md"), /^## 14\. /));
    expect(s14).toContain('a proposal, not an owner decision: the amendment "harness slots and memory limit" of [D104](../decisions.md#d104)');
  });

  /** The phrases that give a seat a model key of its own. */
  const PER_SEAT_KEY = /Zen key per seat|one Zen key and one daily token cap per seat|one key per seat|own (?:OpenCode )?Zen keys?|own `?model ?key`?|seats' Zen keys|twelve Zen keys|identity, bearer(?: token)?,? (?:and|or) (?:OpenCode )?(?:Zen )?key|identity and (?:OpenCode )?Zen key|bearer token, OpenCode Zen key|leaks one (?:model )?key|placeholder bearer, Zen key/i;

  test("no touched doc states one key per seat; red: each old sentence is caught", () => {
    const docs: [string, string][] = [
      ["D103", section(decisions, /^## D103 /)],
      ["D104", section(decisions, /^## D104 /)],
      ...["docs/technical/house-swarm-seats-spec.md", "docs/technical/smoke-production-spec.md", "docs/architecture/investment-swarm.md", "docs/architecture/README.md", "docs/runbooks/house-seats.md", "docs/runbooks/credential-doctor.md"].map((p): [string, string] => [p, read(p)]),
    ];
    for (const [name, text] of docs) expect(PER_SEAT_KEY.exec(flat(text))?.[0], name).toBeUndefined();
    for (const old of [
      "its own bearer token and its own OpenCode Zen key (owner, 2026-12-17)",
      "One Zen key and one daily token cap per seat, sized from a measured stage run.",
      "One identity, bearer and OpenCode Zen key per seat.",
      "beside its own `modelKey`, which is that seat's own OpenCode Zen key",
      "its own identity and its own model key, under the",
      "Fund twelve Zen keys, one per seat.",
      "The twelve house seats' Zen keys, models and caps",
      "A leaked seat leaks one model key.",
    ]) expect(PER_SEAT_KEY.test(old), old).toBe(true);
  });
});
