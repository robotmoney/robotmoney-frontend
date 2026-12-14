// scripts/tests/unit/platform-bundle.test.ts — a kitchen-sink release that ships its own signed site bundle
// (`web: release`, issue 1783; web-serving-architecture.md §5.3). scripts/release/platform-bundle.ts runs
// against injected fake git, gh, ssh and fetch:
//   - build's web version rule refuses before any pack or sign command runs;
//   - tag pushes web/releases-A.B.x at the rc commit before the tag, never with --force;
//   - check runs the live check's checks 1 to 5 and rolls the site back once on any failure;
//   - publish creates the GitHub release with exactly the three bundle files, never marked latest, and only
//     for a bundle production serves;
//   - a web version the image journal shows rolled back is spent: check refuses it and rolls nothing back;
//   - check rolls back only a site whose fresh labels name this bundle's tag and sha256 (issue 1794), and
//     retries a thrown or 5xx read up to 3 times under a 60 s budget shared by the whole check;
//   - production refuses a bundle whose stage run did not record Q24c-site-check ok, or whose stage
//     instance's image journal shows the version rolled back;
//   - deploy (deploySite) refuses a spent version or changed bytes before smoke:web runs;
//   - --interim web/releases-A.B.x (issue 1860): the interim version rule, the build at the line's head in the
//     interim store, the stage deploy record there, and production's demand for the run's Qnn-interim-site-check ok.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUNDLE_MANIFEST_FORMAT, type BundleManifest } from "../../lib/web-bundle-manifest.ts";
import { WEBSITE_HTML_CACHE, WEBSITE_SECURITY_HEADERS } from "../../lib/website-image.ts";
import {
  buildOnStage, deploySite, deployArgv, interimStoreDir, interimVersionProblems, productionBundleProblems, publishWeb, renderPublishNotes, siteCheck, siteCheckProblems, spentProblem, stageCheckStepOf, tagWeb, webVersionProblems,
  type BuildDeps, type CheckBundle, type CheckDeps, type DeployDeps, type PublishInput, type StageDeploy, type StageRun,
} from "../../release/platform-bundle.ts";
import { rollbackArgv, type ExecResult, type HttpResult, type WebTarget } from "../../release/web-release-lib.ts";
import { IMAGE_JOURNAL_FILE } from "../../lib/website-release.ts";
import type { StepStatus } from "../../release/journal.ts";

/** The control machine's smoke state root the tests name, and its image journal for an instance (`bun smoke:web`'s). */
const STATE = "/state";
const journalPath = (instance: string) => `${STATE}/web-image/${instance}/${IMAGE_JOURNAL_FILE}`;
/** A journal in which web-v<version> was swapped on and then rolled back off (release:web's wasRolledBack reads it). */
const rolledBackJournal = (version: string) => [
  { action: "deploy", outcome: "swapped", release: { tag: `web-v${version}` }, oldContainer: { image: "site-prev" }, newContainer: { image: "site-new" } },
  { action: "rollback", outcome: "swapped", release: null, oldContainer: { image: "site-new" }, newContainer: { image: "site-prev" } },
].map((r) => JSON.stringify(r)).join("\n") + "\n";

const RC = "c".repeat(40);
const QA = "a".repeat(40);
const OTHER = "e".repeat(40);
const TREE = "1".repeat(40);
const OTHER_TREE = "2".repeat(40);
const ok = (stdout = ""): ExecResult => ({ status: 0, stdout, stderr: "" });
const no = (stderr = "failed"): ExecResult => ({ status: 1, stdout: "", stderr });

/** A fake origin repository: frontend/package.json's version at every commit, the web tags, the web branch heads and each commit's tree. */
interface Origin {
  version: string;
  tags: Map<string, string>;
  heads: Map<string, string>;
  trees: Map<string, string>;
}

function fakeGit(o: Origin): { git: (args: string[]) => ExecResult; calls: string[][] } {
  const calls: string[][] = [];
  const git = (args: string[]): ExecResult => {
    calls.push(args);
    const [cmd, a1, a2, a3] = args;
    if (cmd === "show" && a1!.endsWith(":frontend/package.json")) return ok(JSON.stringify({ name: "web", version: o.version }));
    if (cmd === "fetch") return ok();
    if (cmd === "rev-parse" && a1 === "--verify") return no();
    if (cmd === "rev-parse" && a1!.endsWith("^{tree}")) {
      const t = o.trees.get(a1!.slice(0, -"^{tree}".length));
      return t ? ok(`${t}\n`) : no();
    }
    if (cmd === "ls-remote" && a1 === "--tags") return ok([...o.tags].map(([n, sha]) => `${sha}\trefs/tags/${n}`).join("\n"));
    if (cmd === "ls-remote" && a1 === "--heads") {
      const name = a3!.slice("refs/heads/".length);
      const head = o.heads.get(name);
      return ok(head ? `${head}\trefs/heads/${name}\n` : "");
    }
    if (cmd === "branch" && a1 === "-r") {
      const commit = args.at(-1)!;
      return ok([...o.heads].filter(([, sha]) => sha === commit).map(([n]) => `origin/${n}`).join("\n"));
    }
    if (cmd === "tag" && a1 === "-a") return ok();
    if (cmd === "push" && a1 === "origin") {
      if (a2!.startsWith("refs/tags/")) o.tags.set(a2!.slice("refs/tags/".length), RC);
      else { const [sha, ref] = a2!.split(":"); o.heads.set(ref!.slice("refs/heads/".length), sha!); }
      return ok();
    }
    return no(`unexpected git ${args.join(" ")}`);
  };
  return { git, calls };
}

const origin = (version: string, over: Partial<Origin> = {}): Origin => ({
  version,
  tags: new Map([["web-v0.3.0", OTHER], ["web-v0.4.0", OTHER]]),
  heads: new Map(),
  trees: new Map([[RC, TREE], [QA, TREE], [OTHER, OTHER_TREE]]),
  ...over,
});

// ── build: the web version rule ──────────────────────────────────────────────

describe("build: the web version rule refuses before any pack or sign command runs", () => {
  function buildDeps(o: Origin) {
    const g = fakeGit(o);
    const exec: string[][] = [];
    const packed: string[] = [];
    const signed: string[] = [];
    const deps: BuildDeps = {
      git: g.git,
      exec: (argv) => { exec.push([...argv]); return 0; },
      pack: (site, dir) => { packed.push(site); return { path: join(dir, `robotmoney-web-${o.version}-${QA}.tar.gz`), sha256: "f".repeat(64), version: o.version, commit: QA }; },
      sign: (path) => { signed.push(path); },
      verify: () => ({ ok: true, sha256: "f".repeat(64), version: o.version, commit: QA, manifest: null }),
      hasKey: () => true,
      log: () => {},
    };
    return { deps, exec, packed, signed, calls: g.calls };
  }
  const withRoot = (fn: (root: string) => void) => {
    const root = mkdtempSync(join(tmpdir(), "rm-platform-bundle-test-"));
    try { fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
  };

  test("a version not above every web-v* tag refuses, with nothing packed, signed or run", () => {
    for (const version of ["0.3.9", "0.3.0", "0.2.7"]) {
      withRoot((root) => {
        const b = buildDeps(origin(version));
        expect(() => buildOnStage("v0.12.0", QA, b.deps, root)).toThrow(`not above web-v0.4.0`);
        expect(b.exec).toEqual([]);
        expect(b.packed).toEqual([]);
        expect(b.signed).toEqual([]);
      });
    }
  });

  test("origin's web/releases-A.B.x at another tree refuses; absent or at the same tree proceeds", () => {
    withRoot((root) => {
      const b = buildDeps(origin("0.5.0", { heads: new Map([["web/releases-0.5.x", OTHER]]) }));
      expect(() => buildOnStage("v0.12.0", QA, b.deps, root)).toThrow("origin has web/releases-0.5.x");
      expect(b.exec).toEqual([]);
      expect(b.packed).toEqual([]);
      expect(b.signed).toEqual([]);
    });
    expect(webVersionProblems(QA, { git: fakeGit(origin("0.5.0", { heads: new Map([["web/releases-0.5.x", RC]]) })).git })).toEqual([]);
  });

  test("a version above every tag on a new line proceeds: worktree, install, assembly, then pack and sign", () => {
    withRoot((root) => {
      const b = buildDeps(origin("0.5.0"));
      const built = buildOnStage("v0.12.0", QA, b.deps, root);
      expect(built).toMatchObject({ release: "v0.12.0", commit: QA, tree: TREE, version: "0.5.0" });
      expect(b.exec.map((a) => a.slice(0, 3).join(" "))).toEqual(["git worktree add", "bun install --frozen-lockfile", expect.stringMatching(/^bash .*static-assembly\.sh/), "git worktree remove"]);
      expect(b.packed).toHaveLength(1);
      expect(b.signed).toHaveLength(1);
      // The rule read the version, the tags and the branch, and wrote nothing to origin.
      expect(b.calls.some((c) => c[0] === "push")).toBe(false);
    });
  });

  test("a version that is no A.B.C, or one whose own tag sits at another tree, refuses", () => {
    expect(webVersionProblems(QA, { git: fakeGit(origin("0.5")).git }).join()).toContain("not an A.B.C web version");
    expect(webVersionProblems(QA, { git: fakeGit(origin("0.4.0")).git }).join()).toContain("web-v0.4.0 already exists");
    expect(webVersionProblems(RC, { git: fakeGit(origin("0.4.0", { tags: new Map([["web-v0.4.0", QA]]) })).git })).toEqual([]);
  });
});

// ── shared fakes for tag, check and publish ──────────────────────────────────

interface World {
  deps: CheckDeps;
  git: string[][];
  gh: string[][];
  exec: string[][];
  written: Map<string, string>;
  logs: string[];
  /** Every wait the check asked deps.sleep for, in ms. */
  sleeps: number[];
  /** Every URL read through http and httpBytes, in order. */
  reads: string[];
}

function world(opts: {
  git?: (args: string[]) => ExecResult;
  gh?: (args: string[]) => ExecResult;
  http?: (url: string) => HttpResult;
  ssh?: (host: string, remote: string) => ExecResult;
  bytes?: (url: string) => { status: number; bytes: Uint8Array };
  files?: Record<string, string>;
} = {}): World {
  const w: World = { git: [], gh: [], exec: [], written: new Map(), logs: [], sleeps: [], reads: [], deps: undefined as unknown as CheckDeps };
  let now = 0;
  w.deps = {
    git: (a) => { w.git.push(a); return opts.git ? opts.git(a) : no(); },
    gh: (a) => { w.gh.push(a); return opts.gh ? opts.gh(a) : no(); },
    exec: (argv) => { w.exec.push(argv); return ok(); },
    clock: () => now,
    sleep: async (ms) => { w.sleeps.push(ms); now += ms; },
    writeFile: (path, text) => { w.written.set(path, text); },
    log: (l) => { w.logs.push(l); },
    ssh: async (host, remote) => (opts.ssh ? opts.ssh(host, remote) : no()),
    http: async (url) => { w.reads.push(url); if (!opts.http) throw new Error("no http"); return opts.http(url); },
    httpBytes: async (url) => { w.reads.push(url); if (!opts.bytes) throw new Error("no bytes"); return opts.bytes(url); },
    readFile: (path) => opts.files?.[path],
    readBytes: () => undefined,
    hostOrigin: async (_host, port) => ({ origin: `http://upstream:${port}`, close() {} }),
  };
  return w;
}

const guardGreen = (args: string[]): ExecResult =>
  args[0] === "run" && args[1] === "list" ? ok(JSON.stringify([{ databaseId: 7, headSha: RC, status: "completed", conclusion: "success" }])) : no();

// ── tag ──────────────────────────────────────────────────────────────────────

describe("tag: web/releases-A.B.x at the rc commit, then web-vA.B.C, then its guard", () => {
  test("a new line: the branch is pushed before the tag, never with --force, then the guard passes", async () => {
    const o = origin("0.5.0");
    const g = fakeGit(o);
    const w = world({ git: g.git, gh: guardGreen });
    expect(await tagWeb(RC, w.deps)).toBe(0);
    const pushes = w.git.filter((a) => a[0] === "push");
    expect(pushes).toEqual([["push", "origin", `${RC}:refs/heads/web/releases-0.5.x`], ["push", "origin", "refs/tags/web-v0.5.0"]]);
    expect(w.git.some((a) => a.includes("tag") && a.includes("-a") && a.includes("web-v0.5.0") && a.includes(RC))).toBe(true);
    expect(w.git.flat().some((x) => /^(-f|--force|\+)/.test(x) && !x.startsWith("+refs/heads/web/"))).toBe(false);
    expect(w.gh.some((a) => a.includes("web-tag-guard.yml") && a.includes("web-v0.5.0"))).toBe(true);
  });

  test("the branch at another commit refuses with no write", async () => {
    const g = fakeGit(origin("0.5.0", { heads: new Map([["web/releases-0.5.x", OTHER]]) }));
    const w = world({ git: g.git, gh: guardGreen });
    expect(await tagWeb(RC, w.deps)).toBe(1);
    expect(w.git.some((a) => a[0] === "push" || a[0] === "tag")).toBe(false);
    expect(w.logs.join("\n")).toContain("origin has web/releases-0.5.x at");
  });

  test("checkWebTag's reasons refuse with no write (a version not above the last web tag)", async () => {
    const g = fakeGit(origin("0.3.5"));
    const w = world({ git: g.git, gh: guardGreen });
    expect(await tagWeb(RC, w.deps)).toBe(1);
    expect(w.git.some((a) => a[0] === "push" || a[0] === "tag")).toBe(false);
    expect(w.logs.join("\n")).toContain("checkWebTag refuses web-v0.3.5");
  });

  test("the tag at another commit refuses: a web tag is never moved", async () => {
    const g = fakeGit(origin("0.5.0", { tags: new Map([["web-v0.5.0", OTHER]]) }));
    const w = world({ git: g.git, gh: guardGreen });
    expect(await tagWeb(RC, w.deps)).toBe(1);
    expect(w.git.some((a) => a[0] === "push")).toBe(false);
  });

  test("branch and tag already at the rc commit: done with no write (fetch and reads only)", async () => {
    const g = fakeGit(origin("0.5.0", { heads: new Map([["web/releases-0.5.x", RC]]), tags: new Map([["web-v0.4.0", OTHER], ["web-v0.5.0", RC]]) }));
    const w = world({ git: g.git, gh: guardGreen });
    expect(await tagWeb(RC, w.deps)).toBe(0);
    expect(w.git.map((a) => a[0])).toEqual(["show", "fetch", "ls-remote", "ls-remote"]);
  });

  test("a red guard fails the step and the tag stays", async () => {
    const g = fakeGit(origin("0.5.0"));
    const red = (args: string[]) => (args[1] === "list" ? ok(JSON.stringify([{ databaseId: 8, headSha: RC, status: "completed", conclusion: "failure" }])) : no());
    const w = world({ git: g.git, gh: red });
    expect(await tagWeb(RC, w.deps)).toBe(1);
    expect(w.logs.join("\n")).toContain("web-v0.5.0 stays where it is");
  });
});

// ── check: the live check's checks 1 to 5 ────────────────────────────────────

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const FILES: Record<string, string> = { "index.html": "<html>home</html>", "about/index.html": "<html>about</html>", "app.js": "console.log(1)" };
const MANIFEST: BundleManifest = { format: BUNDLE_MANIFEST_FORMAT, files: Object.entries(FILES).map(([path, body]) => ({ path, sha256: sha(body), size: body.length })) };
const BUNDLE: CheckBundle = { file: "/store/robotmoney-web-0.5.0-aaaaaaaa.tar.gz", sha256: "d".repeat(64), version: "0.5.0", commit: "aaaaaaaa", manifest: MANIFEST };
const T: WebTarget = { name: "prod", rmEnv: "prod", host: "rm-prod", home: "/root", instance: "rm_prod", publicOrigin: "https://robotmoney.example", stateRoot: "/root/.local/state/robotmoney-smoke", serverImage: "robotmoney-website-server:rm_prod", env: {} };
const PAGE_HEADERS = { ...WEBSITE_SECURITY_HEADERS, "cache-control": WEBSITE_HTML_CACHE };

interface Site {
  versionJson: { version: string; commit: string };
  label: { tag: string; commit: string; digest: string };
  status: string;
  /** How `docker ps` answers once the check has failed (the guard's fresh read): labels, no container, or an ssh failure. */
  after?: { tag: string; commit: string; digest: string } | "none" | "ssh-fails";
  upstream: Record<string, string>;
  pages: Record<string, { status: number; headers: Record<string, string> }>;
}

const goodSite = (): Site => ({
  versionJson: { version: "0.5.0", commit: "aaaaaaaa" },
  label: { tag: "web-v0.5.0", commit: "aaaaaaaa", digest: "d".repeat(64) },
  status: "Up 2 minutes (healthy)",
  upstream: { ...FILES },
  pages: { "/": { status: 200, headers: PAGE_HEADERS }, "/about": { status: 200, headers: PAGE_HEADERS } },
});

function siteWorld(site: Site, files?: Record<string, string>, over: { http?: (url: string) => HttpResult; bytes?: (url: string) => { status: number; bytes: Uint8Array } } = {}): World {
  let ps = 0;
  const w = world({
    files,
    http: over.http ?? ((url) => {
      const path = url.slice(T.publicOrigin.length);
      if (path === "/version.json") return { status: 200, body: JSON.stringify(site.versionJson) };
      if (path === "/sitemap.xml") return { status: 200, body: `<urlset><url><loc>${T.publicOrigin}/</loc></url><url><loc>${T.publicOrigin}/about</loc></url></urlset>` };
      const page = site.pages[path];
      return page ? { status: page.status, body: "", headers: page.headers } : { status: 404, body: "" };
    }),
    ssh: (_host, remote) => {
      if (remote.includes("docker port")) return ok("127.0.0.1:49153\n");
      if (remote.includes("docker ps")) {
        // The first read is the check's own; the next is the rollback guard's, after the check failed.
        const label = ps++ === 0 || site.after === undefined ? site.label : site.after;
        if (label === "ssh-fails") return no("ssh: connect to host rm-prod port 22: Connection refused");
        if (label === "none") return ok("");
        return ok(`serving\tcid123\timg\t${label.tag}\t${label.commit}\t${label.digest}\t${site.status}\n`);
      }
      return no();
    },
    bytes: over.bytes ?? ((url) => {
      const u = new URL(url);
      expect(u.origin).toBe("http://upstream:49153");
      const path = decodeURIComponent(u.pathname);
      const file = path === "/" ? "index.html" : path === "/about" ? "about/index.html" : path.slice(1);
      const body = site.upstream[file];
      return body === undefined ? { status: 404, bytes: new Uint8Array() } : { status: 200, bytes: new TextEncoder().encode(body) };
    }),
  });
  return w;
}

/** The good site's answer to a URL through the origin (siteWorld's default http). */
const goodHttp = (url: string): HttpResult => {
  const path = url.slice(T.publicOrigin.length);
  if (path === "/version.json") return { status: 200, body: JSON.stringify(goodSite().versionJson) };
  if (path === "/sitemap.xml") return { status: 200, body: `<urlset><url><loc>${T.publicOrigin}/</loc></url><url><loc>${T.publicOrigin}/about</loc></url></urlset>` };
  const page = goodSite().pages[path];
  return page ? { status: page.status, body: "", headers: page.headers } : { status: 404, body: "" };
};

describe("check: the live check's checks 1 to 5, rolled back once on any failure", () => {
  test("every check passes on the fakes: exit 0, no rollback", async () => {
    const w = siteWorld(goodSite());
    expect(await siteCheck(T, BUNDLE, w.deps, STATE)).toBe(0);
    expect(w.exec).toEqual([]);
    expect(w.logs.join("\n")).toContain("3 file(s) served upstream of Cloudflare");
  });

  const failures: [string, (s: Site) => void, string][] = [
    ["a /version.json mismatch (check 1)", (s) => { s.versionJson.commit = "bbbbbbbb"; }, "/version.json reports 0.5.0-bbbbbbbb"],
    ["a manifest sha mismatch upstream of Cloudflare (check 3)", (s) => { s.upstream["app.js"] = "tampered"; }, "serves sha256"],
    ["a missing security header (check 4)", (s) => { const { "content-security-policy": _csp, ...rest } = PAGE_HEADERS as Record<string, string>; s.pages["/about"] = { status: 200, headers: rest }; }, "/about: header content-security-policy"],
    ["a sitemap route answering 404 (check 5)", (s) => { delete s.pages["/about"]; }, "GET /about answered 404"],
  ];
  for (const [name, breakIt, says] of failures) {
    test(`${name}: smoke:web's rollback argv runs exactly once and the step exits 1`, async () => {
      const site = goodSite();
      breakIt(site);
      const w = siteWorld(site);
      expect(await siteCheck(T, BUNDLE, w.deps, STATE)).toBe(1);
      expect(w.exec).toEqual([rollbackArgv(T)]);
      expect(w.exec[0]).toEqual(["bun", "run", "smoke:web", "--host", "rm-prod", "--instance", "rm_prod", "--rollback", "--origin", "https://robotmoney.example"]);
      expect(w.logs.join("\n")).toContain(says);
      expect(w.logs.join("\n")).toContain("now serves");
    });
  }

  test("a label digest mismatch (check 2): the running server is not this bundle, so the check refuses the rollback and exits 1", async () => {
    const site = goodSite();
    site.label.digest = "9".repeat(64);
    const w = siteWorld(site);
    expect(await siteCheck(T, BUNDLE, w.deps, STATE)).toBe(1);
    expect(w.exec).toEqual([]);
    const log = w.logs.join("\n");
    expect(log).toContain("robotmoney.web.bundle-sha256");
    expect(log).toContain("REFUSE: the running website-server is not web-v0.5.0");
    expect(log).toContain("9".repeat(64));
  });

  test("a failed check whose fresh labels name another tag or another sha256 runs no command, exits 1 and says what it found and what /version.json reports", async () => {
    const others = [
      { tag: "web-v0.4.0", commit: "aaaaaaaa", digest: "d".repeat(64) },
      { tag: "web-v0.5.0", commit: "aaaaaaaa", digest: "7".repeat(64) },
    ];
    for (const after of others) {
      const site = goodSite();
      site.versionJson.commit = "bbbbbbbb";
      site.after = after;
      const w = siteWorld(site);
      expect(await siteCheck(T, BUNDLE, w.deps, STATE)).toBe(1);
      expect(w.exec).toEqual([]);
      const refuse = w.logs.find((l) => l.includes("REFUSE:"))!;
      expect(refuse).toContain(after.tag);
      expect(refuse).toContain(after.digest);
      expect(w.logs.join("\n")).toContain("/version.json reports 0.5.0-bbbbbbbb");
    }
  });

  test("a failed check where no website-server runs, or the label read errors, runs no command and exits 1", async () => {
    for (const after of ["none", "ssh-fails"] as const) {
      const site = goodSite();
      site.versionJson.commit = "bbbbbbbb";
      site.after = after;
      const w = siteWorld(site);
      expect(await siteCheck(T, BUNDLE, w.deps, STATE)).toBe(1);
      expect(w.exec).toEqual([]);
      const refuse = w.logs.find((l) => l.includes("REFUSE:"))!;
      expect(refuse).toContain(after === "none" ? "no website-server runs" : "Connection refused");
    }
  });

  test("a version the image journal shows rolled back is spent: the rerun refuses with exit 1 and runs no rollback argv", async () => {
    const site = goodSite();
    site.versionJson.commit = "bbbbbbbb";
    const w = siteWorld(site, { [journalPath(T.instance)]: rolledBackJournal("0.5.0") });
    expect(await siteCheck(T, BUNDLE, w.deps, STATE)).toBe(1);
    expect(w.exec).toEqual([]);
    expect(w.logs.join("\n")).toContain("web-v0.5.0 was rolled back on rm-prod");
    expect(w.logs.join("\n")).toContain("ship the fix as a new web version");
    // red: another version's rollback does not spend this one.
    const other = siteWorld(goodSite(), { [journalPath(T.instance)]: rolledBackJournal("0.4.0") });
    expect(await siteCheck(T, BUNDLE, other.deps, STATE)).toBe(0);
  });

  test("an unhealthy container fails check 2", async () => {
    const site = goodSite();
    site.status = "Up 2 minutes (unhealthy)";
    const w = siteWorld(site);
    expect(await siteCheck(T, BUNDLE, w.deps, STATE)).toBe(1);
    expect(w.exec).toEqual([rollbackArgv(T)]);
  });
});

// ── check: bounded retries of a thrown or 5xx read ───────────────────────────

describe("check: a thrown or 5xx read is retried up to 3 times, 5 s apart, under a 60 s budget for the whole check", () => {
  test("http throws twice, then answers: exit 0, no rollback, two 5000 ms waits", async () => {
    let thrown = 0;
    const w = siteWorld(goodSite(), undefined, { http: (url) => { if (thrown < 2) { thrown++; throw new Error("fetch failed"); } return goodHttp(url); } });
    expect(await siteCheck(T, BUNDLE, w.deps, STATE)).toBe(0);
    expect(w.exec).toEqual([]);
    expect(w.sleeps).toEqual([5000, 5000]);
  });

  test("/version.json answering 503 every time is tried exactly 3 times before the check fails", async () => {
    const http = (url: string) => (url.endsWith("/version.json") ? { status: 503, body: "" } : goodHttp(url));
    const w = siteWorld(goodSite(), undefined, { http });
    const problems = await siteCheckProblems(T, BUNDLE, w.deps);
    expect(problems.join("\n")).toContain("/version.json answered 503");
    expect(w.reads.filter((u) => u.endsWith("/version.json"))).toHaveLength(3);
    expect(w.sleeps).toEqual([5000, 5000]);
    const c = siteWorld(goodSite(), undefined, { http });
    expect(await siteCheck(T, BUNDLE, c.deps, STATE)).toBe(1);
    expect(c.exec).toEqual([rollbackArgv(T)]);
  });

  test("a 404 page or a manifest sha mismatch is read exactly once, with no sleep", async () => {
    const page = goodSite();
    delete page.pages["/about"];
    const p = siteWorld(page);
    expect((await siteCheckProblems(T, BUNDLE, p.deps)).join("\n")).toContain("GET /about answered 404");
    expect(p.reads.filter((u) => u === `${T.publicOrigin}/about`)).toHaveLength(1);
    expect(p.sleeps).toEqual([]);
    const tampered = goodSite();
    tampered.upstream["app.js"] = "tampered";
    const m = siteWorld(tampered);
    expect((await siteCheckProblems(T, BUNDLE, m.deps)).join("\n")).toContain("serves sha256");
    expect(m.reads.filter((u) => u.includes("/app.js"))).toHaveLength(1);
    expect(m.sleeps).toEqual([]);
  });

  test("when every read fails, the check's total sleep never exceeds 60000 ms", async () => {
    // Twelve manifest files: unbounded, the retries alone would wait 15 reads x 10 s.
    const files = Array.from({ length: 12 }, (_, i) => ({ path: `f${i}.js`, sha256: sha(String(i)), size: 1 }));
    const big: CheckBundle = { ...BUNDLE, manifest: { format: BUNDLE_MANIFEST_FORMAT, files } };
    for (const fail of ["throw", "503"] as const) {
      const http = (): HttpResult => { if (fail === "throw") throw new Error("fetch failed"); return { status: 503, body: "" }; };
      const bytes = () => { if (fail === "throw") throw new Error("fetch failed"); return { status: 503, bytes: new Uint8Array() }; };
      const w = siteWorld(goodSite(), undefined, { http, bytes });
      expect(await siteCheck(T, big, w.deps, STATE)).toBe(1);
      const total = w.sleeps.reduce((a, b) => a + b, 0);
      expect(total).toBeLessThanOrEqual(60000);
      expect(total).toBeGreaterThan(0);
    }
  });
});

// ── production: the stage proof ──────────────────────────────────────────────

describe("production: the bundle passed its stage run, Q24c-site-check ok, and stage never rolled it back", () => {
  const DEPLOYED: StageDeploy = { release: "v0.12.0", runTs: "20261201T000000Z", commit: QA, sha256: "d".repeat(64), file: `/store/robotmoney-web-0.5.0-${QA}.tar.gz`, at: "2026-12-01T00:00:00Z" };
  const run = (q24c?: StepStatus): StageRun => ({
    status: "passed", tree: TREE, commit: QA, commits: [],
    steps: q24c === undefined ? {} : { "Q24c-site-check": { status: q24c } },
  });
  const STAGE = { host: "rm-frontend-stage-2", instance: "stage_target" };

  test("Q24c-site-check accepted, skipped or missing in a passed stage run is a problem; ok with every other input good is none", () => {
    for (const status of ["accepted", "skipped", undefined] as const) {
      const problems = productionBundleProblems(DEPLOYED, run(status), TREE, DEPLOYED.sha256, undefined);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("Q24c-site-check");
    }
    expect(productionBundleProblems(DEPLOYED, run("ok"), TREE, DEPLOYED.sha256, undefined)).toEqual([]);
  });

  test("the stage instance's image journal rolling web-v0.5.0 back is a problem; another version's rollback is none", () => {
    const spent = spentProblem(STAGE, "0.5.0", STATE, { readFile: (p) => (p === journalPath("stage_target") ? rolledBackJournal("0.5.0") : undefined) });
    expect(spent).toBeDefined();
    expect(productionBundleProblems(DEPLOYED, run("ok"), TREE, DEPLOYED.sha256, spent)).toEqual([spent!]);
    expect(spent).toContain(`${STATE}/web-image/stage_target`);
    const other = spentProblem(STAGE, "0.5.0", STATE, { readFile: (p) => (p === journalPath("stage_target") ? rolledBackJournal("0.4.0") : undefined) });
    expect(other).toBeUndefined();
    expect(productionBundleProblems(DEPLOYED, run("ok"), TREE, DEPLOYED.sha256, other)).toEqual([]);
  });
});

// ── deploy ───────────────────────────────────────────────────────────────────

describe("deploy: deploySite refuses a spent version or changed bytes before smoke:web runs", () => {
  const BYTES = new TextEncoder().encode("bundle bytes");
  const FILE = `/store/robotmoney-web-0.5.0-${QA}.tar.gz`;
  const deployWorld = (opts: { journal?: string; bytes?: Uint8Array; exit?: number } = {}) => {
    const exec: string[][] = [];
    const written = new Map<string, string>();
    const logs: string[] = [];
    const deps: DeployDeps = {
      exec: (argv) => { exec.push([...argv]); return opts.exit ?? 0; },
      readFile: (p) => (p === journalPath("rm_prod") && opts.journal !== undefined ? opts.journal : undefined),
      readBytes: (p) => (p === FILE ? opts.bytes ?? BYTES : undefined),
      writeFile: (p, text) => { written.set(p, text); },
      log: (l) => { logs.push(l); },
      error: (l) => { logs.push(l); },
    };
    return { deps, exec, written, logs };
  };
  const input = (stage: boolean) => ({ release: "v0.12.0", runTs: "20261201T000000Z", commit: QA, stage, host: "rm-prod", instance: "rm_prod", origin: "https://robotmoney.example", bundle: { file: FILE, sha256: sha("bundle bytes") } });

  test("a spent version refuses with exit 1 and no exec", () => {
    const w = deployWorld({ journal: rolledBackJournal("0.5.0") });
    expect(deploySite(input(false), STATE, w.deps, "/journal")).toBe(1);
    expect(w.exec).toEqual([]);
    expect(w.logs.join("\n")).toContain("REFUSE: web-v0.5.0 was rolled back");
  });

  test("bytes that no longer hash to the recorded sha256 refuse with exit 1 and no exec", () => {
    const w = deployWorld({ bytes: new TextEncoder().encode("other bytes") });
    expect(deploySite(input(false), STATE, w.deps, "/journal")).toBe(1);
    expect(w.exec).toEqual([]);
    expect(w.logs.join("\n")).toContain(`no longer hashes to ${sha("bundle bytes")}`);
  });

  test("stage records stage-deploy.json with the run, commit and sha256 after a 0 exit; production writes none", () => {
    const s = deployWorld();
    expect(deploySite(input(true), STATE, s.deps, "/journal")).toBe(0);
    expect(s.exec).toEqual([deployArgv("rm-prod", "rm_prod", FILE, "https://robotmoney.example")]);
    const record = JSON.parse(s.written.get("/journal/bundles/v0.12.0/stage-deploy.json")!) as StageDeploy;
    expect(record).toMatchObject({ release: "v0.12.0", runTs: "20261201T000000Z", commit: QA, sha256: sha("bundle bytes"), file: FILE });
    const p = deployWorld();
    expect(deploySite(input(false), STATE, p.deps, "/journal")).toBe(0);
    expect(p.exec).toHaveLength(1);
    expect(p.written.size).toBe(0);
    const failed = deployWorld({ exit: 4 });
    expect(deploySite(input(true), STATE, failed.deps, "/journal")).toBe(4);
    expect(failed.written.size).toBe(0);
  });
});

// ── publish ──────────────────────────────────────────────────────────────────

/** Production serving the stage-passed bundle (its version.json names the short QA commit). */
const serves = (version = "0.5.0", commit = QA.slice(0, 8)) => (url: string): HttpResult =>
  url === `${T.publicOrigin}/version.json` ? { status: 200, body: JSON.stringify({ version, commit }) } : { status: 404, body: "" };

const INPUT: PublishInput = { release: "v0.12.0", rcCommit: RC, tree: TREE, bundle: { file: `/store/robotmoney-web-0.5.0-${QA}.tar.gz`, sha256: "d".repeat(64), version: "0.5.0", commit: QA } };

describe("publish: the GitHub release for web-vA.B.C", () => {
  test("refuses with exit 1, and writes nothing, when production's /version.json names another version or commit", async () => {
    for (const http of [serves("0.4.0", OTHER.slice(0, 8)), serves("0.5.0", OTHER.slice(0, 8)), serves("0.4.0", QA.slice(0, 8))]) {
      const w = world({ gh: (a) => (a[1] === "view" ? no("release not found") : ok()), http });
      expect(await publishWeb(INPUT, "/store/notes.md", T, STATE, w.deps)).toBe(1);
      expect(w.gh).toEqual([]);
      expect(w.written.size).toBe(0);
      expect(w.logs.join("\n")).toContain("published only for a bundle production serves");
    }
  });

  test("refuses with exit 1 when the image journal shows the version rolled back", async () => {
    const w = world({ gh: (a) => (a[1] === "view" ? no("release not found") : ok()), http: serves(), files: { [journalPath(T.instance)]: rolledBackJournal("0.5.0") } });
    expect(await publishWeb(INPUT, "/store/notes.md", T, STATE, w.deps)).toBe(1);
    expect(w.gh).toEqual([]);
    expect(w.logs.join("\n")).toContain("web-v0.5.0 was rolled back");
  });

  test("creates it with exactly the bundle, its .sha256 and its .sha256.sig, --latest=false, and notes naming the sha256 and both commits", async () => {
    const w = world({ gh: (a) => (a[1] === "view" ? no("release not found") : ok()), http: serves() });
    expect(await publishWeb(INPUT, "/store/notes.md", T, STATE, w.deps)).toBe(0);
    const create = w.gh.find((a) => a[1] === "create")!;
    expect(create).toEqual([
      "release", "create", "web-v0.5.0", INPUT.bundle.file, `${INPUT.bundle.file}.sha256`, `${INPUT.bundle.file}.sha256.sig`,
      "--verify-tag", "--title", "web 0.5.0", "--notes-file", "/store/notes.md", "--latest=false",
    ]);
    const notes = w.written.get("/store/notes.md")!;
    expect(notes).toBe(renderPublishNotes(INPUT));
    for (const fact of ["d".repeat(64), RC, QA, TREE, "v0.12.0"]) expect(notes).toContain(fact);
  });

  test("done with no write when the release already carries the three files", async () => {
    const assets = [`robotmoney-web-0.5.0-${QA}.tar.gz`, `robotmoney-web-0.5.0-${QA}.tar.gz.sha256`, `robotmoney-web-0.5.0-${QA}.tar.gz.sha256.sig`].map((name) => ({ name }));
    const w = world({ gh: (a) => (a[1] === "view" ? ok(JSON.stringify({ tagName: "web-v0.5.0", assets })) : ok()), http: serves() });
    expect(await publishWeb(INPUT, "/store/notes.md", T, STATE, w.deps)).toBe(0);
    expect(w.gh.map((a) => a[1])).toEqual(["view"]);
    expect(w.written.size).toBe(0);
  });

  test("an existing release missing a file gets only that file", async () => {
    const assets = [`robotmoney-web-0.5.0-${QA}.tar.gz`].map((name) => ({ name }));
    const w = world({ gh: (a) => (a[1] === "view" ? ok(JSON.stringify({ assets })) : ok()), http: serves() });
    expect(await publishWeb(INPUT, "/store/notes.md", T, STATE, w.deps)).toBe(0);
    expect(w.gh[1]).toEqual(["release", "upload", "web-v0.5.0", `${INPUT.bundle.file}.sha256`, `${INPUT.bundle.file}.sha256.sig`]);
  });
});

// ── interim bundle (issue 1860) ──────────────────────────────────────────────

describe("--interim: a web version on an existing line, built at its head and deployed before the api boot (issue 1860)", () => {
  const LINE = "b".repeat(40);
  const LINE_TREE = "3".repeat(40);
  const interimOrigin = (version: string, over: Partial<Origin> = {}): Origin => ({
    version,
    tags: new Map([["web-v0.4.0", OTHER], ["web-v0.5.0", OTHER], ["web-v0.5.1", OTHER]]),
    heads: new Map([["web/releases-0.5.x", LINE]]),
    trees: new Map([[RC, TREE], [QA, TREE], [OTHER, OTHER_TREE], [LINE, LINE_TREE]]),
    ...over,
  });

  test("the interim rule passes web 0.5.2 at the head of web/releases-0.5.x, which the release's own rule refuses", () => {
    const o = interimOrigin("0.5.2");
    expect(interimVersionProblems("web/releases-0.5.x", { git: fakeGit(o).git })).toEqual({ commit: LINE, version: "0.5.2", problems: [] });
    // Built at a QA commit as the release's own bundle, 0.5.2 is refused: its line exists at another tree.
    expect(webVersionProblems(QA, { git: fakeGit(o).git }).join()).toContain("origin has web/releases-0.5.x");
  });

  test("the interim rule refuses a missing line, a version not above the line's tags, another line's version and a bad line name", () => {
    expect(interimVersionProblems("web/releases-0.5.x", { git: fakeGit(interimOrigin("0.5.2", { heads: new Map() })).git }).problems.join()).toContain("origin has no web/releases-0.5.x");
    expect(interimVersionProblems("web/releases-0.5.x", { git: fakeGit(interimOrigin("0.5.1")).git }).problems.join()).toContain("web-v0.5.1 already exists");
    expect(interimVersionProblems("web/releases-0.5.x", { git: fakeGit(interimOrigin("0.5.0", { tags: new Map([["web-v0.5.1", OTHER]]) })).git }).problems.join()).toContain("not above web-v0.5.1");
    expect(interimVersionProblems("web/releases-0.5.x", { git: fakeGit(interimOrigin("0.6.0")).git }).problems.join()).toContain("not a 0.5.x version");
    expect(interimVersionProblems("releases-0.5.x", { git: fakeGit(interimOrigin("0.5.2")).git }).problems.join()).toContain("is not a web line");
    // A later line's tag (web-v0.6.0) does not block a patch on 0.5.x.
    expect(interimVersionProblems("web/releases-0.5.x", { git: fakeGit(interimOrigin("0.5.2", { tags: new Map([["web-v0.5.1", OTHER], ["web-v0.6.0", OTHER]]) })).git }).problems).toEqual([]);
  });

  test("build --interim packs and signs the line's head in the interim store, never the release commit", () => {
    const root = mkdtempSync(join(tmpdir(), "rm-platform-bundle-interim-"));
    try {
      const o = interimOrigin("0.5.2");
      const exec: string[][] = [];
      const deps: BuildDeps = {
        git: fakeGit(o).git,
        exec: (argv) => { exec.push([...argv]); return 0; },
        pack: (_site, dir) => ({ path: join(dir, `robotmoney-web-0.5.2-${LINE}.tar.gz`), sha256: "f".repeat(64), version: "0.5.2", commit: LINE }),
        sign: () => {},
        verify: () => ({ ok: true, sha256: "f".repeat(64), version: "0.5.2", commit: LINE, manifest: null }),
        hasKey: () => true,
        log: () => {},
      };
      const built = buildOnStage("v0.13.0", QA, deps, root, "web/releases-0.5.x");
      expect(built).toMatchObject({ release: "v0.13.0", commit: LINE, tree: LINE_TREE, version: "0.5.2" });
      expect(built.file.startsWith(interimStoreDir("v0.13.0", "web/releases-0.5.x", root))).toBe(true);
      expect(interimStoreDir("v0.13.0", "web/releases-0.5.x", root)).toBe(join(root, "bundles", "v0.13.0", "interim-0.5.x"));
      expect(exec[0]!.slice(0, 3)).toEqual(["git", "worktree", "add"]);
      expect(exec[0]!.at(-1)).toBe(LINE);
      // A refused rule packs nothing.
      const refused: string[][] = [];
      expect(() => buildOnStage("v0.13.0", QA, { ...deps, git: fakeGit(interimOrigin("0.5.1")).git, exec: (a) => { refused.push([...a]); return 0; } }, root, "web/releases-0.5.x")).toThrow("REFUSE");
      expect(refused).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("production requires the stage run's Qnn-interim-site-check ok for the interim bundle; Q24c-site-check alone is not it", () => {
    const deployed: StageDeploy = { release: "v0.13.0", runTs: "20261214T000000Z", commit: QA, sha256: "d".repeat(64), file: `/store/robotmoney-web-0.5.2-${LINE}.tar.gz`, at: "2026-12-14T00:00:00Z" };
    const run = (steps: Record<string, StepStatus>): StageRun => ({ status: "passed", tree: TREE, commit: QA, commits: [], steps: Object.fromEntries(Object.entries(steps).map(([k, v]) => [k, { status: v }])) });
    const ok = run({ "Q21b-interim-site-check": "ok", "Q24c-site-check": "ok" });
    expect(stageCheckStepOf(ok, true)).toBe("Q21b-interim-site-check");
    expect(stageCheckStepOf(ok, false)).toBe("Q24c-site-check");
    expect(productionBundleProblems(deployed, ok, TREE, deployed.sha256, undefined, stageCheckStepOf(ok, true))).toEqual([]);
    const accepted = run({ "Q21b-interim-site-check": "accepted", "Q24c-site-check": "ok" });
    expect(productionBundleProblems(deployed, accepted, TREE, deployed.sha256, undefined, stageCheckStepOf(accepted, true)).join()).toContain("Q21b-interim-site-check as accepted");
    const none = run({ "Q24c-site-check": "ok" });
    expect(productionBundleProblems(deployed, none, TREE, deployed.sha256, undefined, stageCheckStepOf(none, true)).join()).toContain("Qnn-interim-site-check as (no record)");
  });

  test("stage records the interim deploy in the interim store", () => {
    const written = new Map<string, string>();
    const file = `/store/robotmoney-web-0.5.2-${LINE}.tar.gz`;
    const deps: DeployDeps = {
      exec: () => 0, readFile: () => undefined, readBytes: (p) => (p === file ? new TextEncoder().encode("interim") : undefined),
      writeFile: (p, t) => { written.set(p, t); }, log: () => {}, error: () => {},
    };
    const input = { release: "v0.13.0", runTs: "20261214T000000Z", commit: QA, stage: true, host: "stage", instance: "stage_target", origin: "https://stage.example", bundle: { file, sha256: sha("interim") }, interim: "web/releases-0.5.x" };
    expect(deploySite(input, STATE, deps, "/journal")).toBe(0);
    expect([...written.keys()]).toEqual(["/journal/bundles/v0.13.0/interim-0.5.x/stage-deploy.json"]);
  });
});
