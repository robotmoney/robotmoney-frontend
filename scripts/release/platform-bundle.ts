#!/usr/bin/env bun
// scripts/release/platform-bundle.ts — a platform release that names a signed bundle to deploy
// (web-serving-architecture.md §5.3: "A platform release keeps the bundle the host serves, unless its
// runbook names a signed bundle to deploy. A bundle a platform release names passes that release's own
// stage run, by digest, before production gets it"). Runs on the CONTROL MACHINE, the one machine that
// holds the bundle key (§3.1, R2). v0.9.0's first rollout of the immutable container was its first user
// (owner decision 2026-11-15, tracking issue 1647). The kitchen-sink template runs it for a release whose
// runbook declares `web: release` (D81 amendment 2026-11-30): its `webRelease` steps.
//
//   bun scripts/release/platform-bundle.ts build   --release vA.B.C --target <stage|prod> --commit <sha> --run <run-ts>   (Q13a/P08a-site-bundle)
//   bun scripts/release/platform-bundle.ts deploy  ... --host <ssh-dest> --instance <name> --origin <url>                (Q24b/C12b-site-bundle-deploy)
//   bun scripts/release/platform-bundle.ts check   ... --host <ssh-dest> --instance <name> --origin <url>                (Q24c/C12c-site-check)
//   bun scripts/release/platform-bundle.ts tag     --release vA.B.C --target prod --commit <rc sha> --run <run-ts>        (C06a-web-tag)
//   bun scripts/release/platform-bundle.ts publish --release vA.B.C --target prod --commit <rc sha> --run <run-ts>        (C12d-web-release)
//
// The store is <journal root>/bundles/<release>/ on the control machine: the bundle, its .sha256 digest and
// its .sha256.sig signature, `bundle.json` (what was built, at which commit and tree) and `stage-deploy.json`
// (what stage deployed, in which stage run).
//
// build. STAGE: first the web version rule. The web version is frontend/package.json's `version` at the
//   commit (the operator sets it with one commit on the QA branch). It must be above every web-v* tag, and
//   origin must hold no web/releases-A.B.x at another tree: a kitchen-sink web release starts a new web line.
//   Then it packs and signs the bundle for the release commit exactly as a web release's W03 does
//   (web-release-lib.ts bundleCommands: a scratch worktree at the commit, a frozen install,
//   scripts/static-assembly.sh, scripts/lib/web-bundle.ts pack and sign with ~/.ssh/robotmoney-web-bundle),
//   verifies it against the commit's own website-server/allowed-signers and records its digest. A bundle
//   already built for the same commit that still verifies is kept (a rerun). PRODUCTION: builds nothing. It
//   refuses unless the store holds the bundle stage deployed, in a stage run that PASSED, whose tree equals
//   the production commit's tree, and whose bytes still hash to the recorded digest and verify. So production
//   deploys the stage-passed bytes or nothing (R13).
// deploy. Resolves the same bundle (re-reading its sha256 just before the send), then runs
//   `bun run smoke:web --host <h> --instance <i> --bundle <file> --server-image robotmoney-website-server:<i> --origin <o>`,
//   the command a web release's W05 and W10 run. On a host's first rollout smoke:web keeps the nginx
//   container, stopped, as `<name>-first-rollout`, the rollback target (§4). The same bundle already serving
//   on the same server image is `unchanged`. On stage a success records stage-deploy.json.
// A web version the control machine's image journal shows rolled back on the instance is spent: deploy, check
//   and publish refuse it, and check rolls nothing back (a second --rollback would bring the failed bundle back).
// check. The live check's checks 1 to 5 (§5.2, ./web-served.ts) against the deployed bundle: /version.json,
//   the container's labels and health, the served bytes upstream of Cloudflare, the header table and the
//   sitemap. Check 6 (unchanged api and workers) does not apply: a platform release restarts them on
//   purpose. On any failure it runs `bun run smoke:web --rollback`, reads /version.json again, prints what
//   now serves and exits 1.
// tag. PRODUCTION: creates web/releases-A.B.x at the rc commit (done when it already sits there, refused at
//   any other commit, never a force push), then runs checkWebTag, pushes the annotated tag web-vA.B.C at the
//   rc commit and waits for web-tag-guard.yml to pass for it. The tag is never moved or deleted.
// publish. PRODUCTION: the GitHub release for web-vA.B.C with the stage-passed bundle, its .sha256 and its
//   .sha256.sig, never marked latest (the platform release keeps latest). Done when it carries the three.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { compareSemver, SEMVER } from "../check-analyst-sdk-tag.ts";
import { checkWebTag, WEB_MANIFEST, WEB_TAG_PREFIX } from "../check-web-tag.ts";
import { packBundle, signBundle, verifyBundle } from "../lib/web-bundle.ts";
import { BUNDLE_MANIFEST_FILENAME, parseBundleFileName, parseBundleManifest, type BundleManifest } from "../lib/web-bundle-manifest.ts";
import { sshHost } from "../lib/website-host.ts";
import { journalRoot, type RunJournal } from "./journal.ts";
import { poll, type ExecResult } from "./sdk-release-lib.ts";
import { loadTarget } from "./target.ts";
import { WEB_SIGNING_KEY } from "./web-release.ts";
import { stateRoot } from "../lib/smoke-state.ts";
import {
  envCommand, imageJournal, imageReceiptDir, readHostWeb, readTagGuard, remoteWebTags, rollbackArgv, runTagStep, serverImageOf, wasRolledBack, webBranchOf, webTargetOf,
  type Deps, type WebTarget,
} from "./web-release-lib.ts";
import { healthProblems, labelProblems, loopbackPortOf, pageProblems, readServedVersion, servedBundleProblems, servedFiles, settledHostWeb } from "./web-served.ts";

/** What `build` recorded: the bundle a release built on stage. */
export interface BuiltBundle {
  readonly release: string;
  readonly commit: string;
  readonly tree: string;
  readonly file: string;
  readonly sha256: string;
  readonly version: string;
  readonly at: string;
}

/** What stage deployed: the bundle's digest and the stage run that deployed it. */
export interface StageDeploy {
  readonly release: string;
  readonly runTs: string;
  readonly commit: string;
  readonly sha256: string;
  readonly file: string;
  readonly at: string;
}

/** The store of one release's bundle on the control machine. */
export const storeDir = (release: string, root: string = journalRoot()): string => join(root, "bundles", release);

/**
 * PURE. Why production must not deploy the stage bundle; empty when it may. `run` is the stage run the
 * record names (undefined when its run.json could not be read); `prodTree` is the production commit's tree;
 * `actualSha` the bundle file's sha256 now (null when the file is missing).
 */
export function productionBundleProblems(deployed: StageDeploy | undefined, run: Pick<RunJournal, "status" | "tree" | "commit" | "commits"> | undefined, prodTree: string, actualSha: string | null): string[] {
  if (deployed === undefined) return ["no stage-deploy.json: stage has not deployed a bundle for this release, so production has nothing it may deploy"];
  const out: string[] = [];
  if (run === undefined) out.push(`the stage run ${deployed.runTs} that deployed the bundle has no readable run.json`);
  else {
    if (run.status !== "passed") out.push(`the stage run ${deployed.runTs} that deployed the bundle is ${run.status}, not passed`);
    if (run.tree !== prodTree) out.push(`the stage run ${deployed.runTs} passed tree ${run.tree ?? "(none)"}, not the production commit's tree ${prodTree}`);
    const commits = new Set([run.commit, ...(run.commits ?? []).map((c) => c.commit)]);
    if (!commits.has(deployed.commit)) out.push(`the bundle was built at ${deployed.commit}, a commit the stage run ${deployed.runTs} never ran at`);
  }
  if (actualSha === null) out.push(`the stage-deployed bundle ${deployed.file} is gone from the store`);
  else if (actualSha !== deployed.sha256) out.push(`the bundle's sha256 is ${actualSha}, not the stage-passed digest ${deployed.sha256}`);
  return out;
}

/** PURE. The smoke:web argv that deploys a bundle file (web-release-lib.ts deployArgv's command, by path). */
export function deployArgv(host: string, instance: string, bundle: string, origin: string): string[] {
  return ["bun", "run", "smoke:web", "--host", host, "--instance", instance, "--bundle", bundle, "--server-image", serverImageOf(instance), "--origin", origin];
}

const sha256Of = (path: string): string | null => (existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null);
const readJson = <T>(path: string): T | undefined => {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return undefined; }
};
const capture = (cmd: string, args: readonly string[], cwd?: string): ExecResult => {
  const r = spawnSync(cmd, [...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, cwd });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? String(r.error) : "") };
};
const git = (args: string[]): string => {
  const r = capture("git", args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
  return r.stdout.trim();
};
const errText = (r: ExecResult): string => r.stderr.trim() || r.stdout.trim() || `exit ${r.status}`;
const lines = (s: string): string[] => s.split("\n").map((l) => l.trim()).filter(Boolean);
const short = (sha: string): string => sha.slice(0, 12);

/** The commit's own website-server/allowed-signers, written to a scratch file; the caller removes `dir`. */
function signersAt(commit: string, dir: string): string {
  const path = join(dir, "allowed-signers");
  writeFileSync(path, git(["show", `${commit}:website-server/allowed-signers`]) + "\n");
  return path;
}

/** What a bundle verified as: its digest, its version.json identity and its manifest. */
export type Verified = { ok: true; sha256: string; version: string; commit: string; manifest: BundleManifest | null } | { ok: false; reason: string };

/** Verify a bundle file against the commit's allowed-signers; the reason when it fails. */
export function verifyAt(file: string, commit: string): Verified {
  const scratch = mkdtempSync(join(tmpdir(), "rm-platform-bundle-"));
  try {
    const v = verifyBundle(file, join(scratch, "out"), { allowedSigners: signersAt(commit, scratch) });
    if (!v.ok) return { ok: false, reason: v.reason };
    const manifestPath = join(scratch, "out", BUNDLE_MANIFEST_FILENAME);
    const manifest = existsSync(manifestPath) ? parseBundleManifest(readFileSync(manifestPath, "utf8")) : null;
    return { ok: true, sha256: v.sha256, version: v.version, commit: v.commit, manifest };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// ── The web version rule (build, on stage) ───────────────────────────────────

/** The web client version in frontend/package.json at a revision, or undefined. */
export function webVersionAt(deps: Pick<Deps, "git">, rev: string): string | undefined {
  const r = deps.git(["show", `${rev}:${WEB_MANIFEST}`]);
  if (r.status !== 0) return undefined;
  try {
    const v = (JSON.parse(r.stdout) as { version?: unknown }).version;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

const treeOf = (deps: Pick<Deps, "git">, rev: string): string | undefined => {
  const r = deps.git(["rev-parse", `${rev}^{tree}`]);
  return r.status === 0 ? r.stdout.trim() : undefined;
};

/** The commit origin's web/releases-A.B.x points at; undefined when origin has no such branch. Throws when origin cannot be read. */
function remoteWebBranch(deps: Pick<Deps, "git">, branch: string): string | undefined {
  const r = deps.git(["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
  if (r.status !== 0) throw new Error(`git ls-remote --heads origin ${branch} failed: ${errText(r)}`);
  return lines(r.stdout).map((l) => l.split(/\s+/)[0]!).find((sha) => /^[0-9a-f]{40}$/.test(sha));
}

/**
 * Why `commit` may not ship a new web version inside a kitchen-sink release; empty when it may. The version
 * is frontend/package.json's at the commit: A.B.C, above every web-v* tag (its own tag, when a rerun finds
 * it, only at the commit's tree), and origin's web/releases-A.B.x is absent or at the commit's tree. Read only.
 */
export function webVersionProblems(commit: string, deps: Pick<Deps, "git">): string[] {
  const version = webVersionAt(deps, commit);
  if (version === undefined) return [`${WEB_MANIFEST} at ${short(commit)} names no version`];
  if (!SEMVER.test(version)) return [`${WEB_MANIFEST} at ${short(commit)} names ${version}, not an A.B.C web version`];
  const f = deps.git(["fetch", "--quiet", "--tags", "origin", "+refs/heads/web/*:refs/remotes/origin/web/*"]);
  if (f.status !== 0) return [`git fetch origin failed: ${errText(f)}`];
  const tree = treeOf(deps, commit);
  if (tree === undefined) return [`the tree of ${short(commit)} cannot be read`];
  const own = `${WEB_TAG_PREFIX}${version}`;
  const out: string[] = [];
  let tags: Map<string, string>;
  let head: string | undefined;
  try {
    tags = remoteWebTags(deps);
    head = remoteWebBranch(deps, webBranchOf(version));
  } catch (e) {
    return [(e as Error).message];
  }
  for (const [name, at] of tags) {
    const v = name.slice(WEB_TAG_PREFIX.length);
    if (!SEMVER.test(v)) continue;
    if (name === own) {
      if (treeOf(deps, at) !== tree) out.push(`${own} already exists at ${short(at)}, another tree: set a new web version above it with one commit on the QA branch`);
    } else if (compareSemver(version, v) <= 0) {
      out.push(`${WEB_MANIFEST} names ${version}, not above ${name}: set a web version above every web-v* tag with one commit on the QA branch`);
    }
  }
  if (head !== undefined && treeOf(deps, head) !== tree) {
    out.push(`origin has ${webBranchOf(version)} at ${short(head)}, another tree: a kitchen-sink web release starts a new web line, so set a new A.B with one commit on the QA branch`);
  }
  return out;
}

// ── build (stage) ────────────────────────────────────────────────────────────

/** What `build` touches outside its store: git, the build commands, and the bundle library. The CLI binds the real ones; the tests bind fakes. */
export interface BuildDeps {
  git(args: string[]): ExecResult;
  /** One build command with inherited output; its exit status. */
  exec(argv: readonly string[], cwd?: string): number;
  pack(siteDir: string, outDir: string): { path: string; sha256: string; version: string; commit: string };
  sign(path: string): void;
  verify(file: string, commit: string): Verified;
  /** Whether the control machine holds the bundle key. */
  hasKey(): boolean;
  log(line: string): void;
}

/** STAGE: the version rule, then pack and sign the bundle for `commit` (W03's commands), or keep the one already built for it. Throws with every refusal. */
export function buildOnStage(release: string, commit: string, deps: BuildDeps, root: string = journalRoot()): BuiltBundle {
  // The version rule runs before anything is packed, signed or written.
  const refusals = webVersionProblems(commit, deps);
  if (refusals.length > 0) throw new Error(`REFUSE: ${refusals.join("; ")}`);
  const dir = storeDir(release, root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tree = treeOf(deps, commit);
  if (tree === undefined) throw new Error(`the tree of ${commit} cannot be read`);
  const recorded = readJson<BuiltBundle>(join(dir, "bundle.json"));
  if (recorded !== undefined && recorded.commit === commit && sha256Of(recorded.file) === recorded.sha256 && deps.verify(recorded.file, commit).ok) {
    deps.log(`[platform-bundle] kept ${recorded.file}, built for ${short(commit)} (sha256 ${recorded.sha256})`);
    return recorded;
  }
  if (!deps.hasKey()) throw new Error(`the control machine holds no bundle key at ${WEB_SIGNING_KEY}`);
  for (const f of readdirSync(dir)) if (f.startsWith("robotmoney-web-") || f === "bundle.json" || f === "stage-deploy.json") rmSync(join(dir, f), { force: true });
  const work = join(dir, "work");
  const treeDir = join(work, "tree");
  const site = join(work, "site");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const run = (argv: string[], cwd?: string) => {
    const status = deps.exec(argv, cwd);
    if (status !== 0) throw new Error(`${argv.join(" ")} exited ${status}`);
  };
  try {
    run(["git", "worktree", "add", "--force", "--detach", treeDir, commit]);
    run(["bun", "install", "--frozen-lockfile", "--cwd", treeDir]);
    run(["bash", join(treeDir, "scripts", "static-assembly.sh"), site], treeDir);
    const packed = deps.pack(site, dir);
    deps.sign(packed.path);
    const v = deps.verify(packed.path, commit);
    if (!v.ok) throw new Error(`the bundle just signed fails verification against ${short(commit)}'s allowed-signers: ${v.reason} (is ${WEB_SIGNING_KEY}.pub the key that file lists?)`);
    const built: BuiltBundle = { release, commit, tree, file: packed.path, sha256: packed.sha256, version: packed.version, at: new Date().toISOString() };
    writeFileSync(join(dir, "bundle.json"), `${JSON.stringify(built, null, 2)}\n`, { mode: 0o600 });
    deps.log(`[platform-bundle] built ${packed.path}: version ${packed.version}, commit ${packed.commit}, sha256 ${packed.sha256}`);
    return built;
  } finally {
    deps.exec(["git", "worktree", "remove", "--force", treeDir]);
    rmSync(work, { recursive: true, force: true });
  }
}

/** PRODUCTION: the stage-passed bundle, or every reason there is none. */
function stagePassed(release: string, commit: string): { file: string; sha256: string; commit: string } | { problems: string[] } {
  const dir = storeDir(release);
  const deployed = readJson<StageDeploy>(join(dir, "stage-deploy.json"));
  const journal = deployed ? readJson<RunJournal>(join(journalRoot(), "stage", deployed.runTs, "run.json")) : undefined;
  const prodTree = git(["rev-parse", `${commit}^{tree}`]);
  const problems = productionBundleProblems(deployed, journal, prodTree, deployed ? sha256Of(deployed.file) : null);
  if (problems.length > 0 || deployed === undefined) return { problems };
  const v = verifyAt(deployed.file, commit);
  if (!v.ok) return { problems: [`the stage-passed bundle fails verification against the production commit's allowed-signers: ${v.reason}`] };
  return { file: deployed.file, sha256: deployed.sha256, commit: deployed.commit };
}

/** STAGE: the bundle this stage run deployed (stage-deploy.json of the same run), or why there is none. */
function stageDeployed(release: string, runTs: string): { file: string; sha256: string; commit: string } | { problems: string[] } {
  const deployed = readJson<StageDeploy>(join(storeDir(release), "stage-deploy.json"));
  if (deployed === undefined) return { problems: ["no stage-deploy.json: this stage run has not deployed the release's bundle (site-bundle-deploy)"] };
  if (deployed.runTs !== runTs) return { problems: [`stage-deploy.json names stage run ${deployed.runTs}, not this run ${runTs}`] };
  if (sha256Of(deployed.file) !== deployed.sha256) return { problems: [`${deployed.file} no longer hashes to the deployed digest ${deployed.sha256}`] };
  return { file: deployed.file, sha256: deployed.sha256, commit: deployed.commit };
}

// ── A rolled-back web version is spent ───────────────────────────────────────

/**
 * Why a web version may not be deployed, checked or published again on a target: the control machine's image
 * journal for the instance (`bun smoke:web`'s, release:web's wasRolledBack) shows its deploy rolled back. A second
 * `--rollback` would swap the failed bundle back on (the replaced image becomes the previous one), so a rerun
 * refuses and rolls nothing back; the fix ships as a new web version. Undefined when the version is not spent.
 */
export function spentProblem(t: Pick<WebTarget, "host" | "instance">, version: string, controlStateRoot: string, deps: Pick<Deps, "readFile">): string | undefined {
  const tag = `${WEB_TAG_PREFIX}${version}`;
  if (!wasRolledBack(imageJournal({ controlStateRoot }, t, deps), tag)) return undefined;
  return `${tag} was rolled back on ${t.host} (${imageReceiptDir({ controlStateRoot }, t)}): that version is spent, and a rerun rolls nothing back; ship the fix as a new web version (one commit on the QA branch)`;
}

// ── check: the live check's checks 1 to 5 ────────────────────────────────────

/** The deployed bundle the live check compares the site with. */
export interface CheckBundle {
  readonly file: string;
  readonly sha256: string;
  /** The bundle's version.json identity: what /version.json and the labels must name. */
  readonly version: string;
  readonly commit: string;
  readonly manifest: BundleManifest;
}

/** The live check's world: the web content runner's Deps, plus a local origin that reaches a host's loopback port (an ssh forward). */
export interface CheckDeps extends Deps {
  hostOrigin(host: string, port: number): Promise<{ readonly origin: string; close(): void }>;
}

/** Live check 3: every manifest file, read on the website-server's own loopback port over ssh (upstream of Cloudflare), has its manifest sha256. */
async function upstreamProblems(t: WebTarget, container: string, b: CheckBundle, deps: CheckDeps): Promise<string[]> {
  const r = await deps.ssh(t.host, envCommand(t, ["docker", "port", container, "8080/tcp"]));
  const port = r.status === 0 ? loopbackPortOf(r.stdout) : null;
  if (port === null) return [`the website-server ${short(container)} publishes no loopback port for 8080 on ${t.host}${r.status === 0 ? "" : ` (${errText(r)})`}`];
  let forward: { readonly origin: string; close(): void };
  try {
    forward = await deps.hostOrigin(t.host, port);
  } catch (e) {
    return [`could not reach ${t.host}'s 127.0.0.1:${port} over ssh: ${(e as Error).message}`];
  }
  try {
    const served = await servedFiles(forward.origin, b.manifest, `rm-site-check=${b.commit.slice(0, 8)}-${deps.clock()}`, (url) => deps.httpBytes(url));
    return servedBundleProblems(b.manifest, served);
  } catch (e) {
    return [`reading the served files on ${t.host}'s 127.0.0.1:${port} failed: ${(e as Error).message}`];
  } finally {
    forward.close();
  }
}

/** Every way the site is not the deployed bundle (checks 1 to 5); empty when it is. */
export async function siteCheckProblems(t: WebTarget, b: CheckBundle, deps: CheckDeps): Promise<string[]> {
  const out: string[] = [];
  const tag = `${WEB_TAG_PREFIX}${b.version}`;
  // 1. /version.json through the origin.
  const live = await readServedVersion(t, deps);
  if ("error" in live) out.push(live.error);
  else if (live.version !== b.version || live.commit !== b.commit) out.push(`${t.publicOrigin}/version.json reports ${live.version}-${live.commit}, not the bundle's ${b.version}-${b.commit}`);
  // 2. The running website-server's labels and its inherited healthcheck.
  const web = await settledHostWeb(() => readHostWeb(t, deps), deps);
  if ("error" in web) out.push(web.error);
  else {
    out.push(...labelProblems(t, web.web, { tag, commit: b.commit }, b.sha256));
    if (web.web.container !== undefined) out.push(...healthProblems(web.web));
    // 3. The served bytes, upstream of Cloudflare.
    if (web.web.container !== undefined) out.push(...await upstreamProblems(t, web.web.container, b, deps));
  }
  // 4 and 5. The header table and the sitemap, through the origin.
  out.push(...await pageProblems(t, deps));
  return out;
}

/**
 * The check step: 0 when checks 1 to 5 pass; otherwise roll the site back once, report what serves and return 1.
 * A version the image journal shows rolled back refuses first and rolls nothing back (spentProblem).
 */
export async function siteCheck(t: WebTarget, b: CheckBundle, deps: CheckDeps, controlStateRoot: string): Promise<number> {
  const spent = spentProblem(t, b.version, controlStateRoot, deps);
  if (spent !== undefined) { deps.log(`[platform-bundle] REFUSE: ${spent}`); return 1; }
  const problems = await siteCheckProblems(t, b, deps);
  if (problems.length === 0) {
    deps.log(`[platform-bundle] ${t.publicOrigin} serves ${WEB_TAG_PREFIX}${b.version} (${b.commit}) from a healthy website-server labelled sha256 ${b.sha256}, ${b.manifest.files.length} file(s) served upstream of Cloudflare as the manifest lists, the header table holds on / and every sitemap route (each 200)`);
    return 0;
  }
  for (const p of problems) deps.log(`[platform-bundle] FAIL: ${p}`);
  const argv = rollbackArgv(t);
  deps.log(`[platform-bundle] the live check failed: rolling the site back: ${argv.join(" ")}`);
  const r = deps.exec(argv);
  const after = await readServedVersion(t, deps);
  const serves = "error" in after ? `${t.publicOrigin}/version.json could not be read after it (${after.error})` : `${t.publicOrigin} now serves ${after.version}-${after.commit}`;
  deps.log(r.status === 0
    ? `[platform-bundle] rolled back (bun smoke:web --rollback: the previous image, or the first-rollout nginx container); ${serves}`
    : `[platform-bundle] THE ROLLBACK FAILED (exit ${r.status}: ${errText(r)}); ${serves}: run ${argv.join(" ")} from the control machine by hand`);
  return 1;
}

// ── tag (production) ─────────────────────────────────────────────────────────

/** How long the tag step waits for web-tag-guard.yml. */
export const TAG_GUARD_MINUTES = 20;

/**
 * PRODUCTION: web/releases-A.B.x at the rc commit first (created when absent, never a force push), then
 * checkWebTag and the annotated tag web-vA.B.C at the rc commit (runTagStep, W07's write), then
 * web-tag-guard.yml for it. Done with no write when the branch and the tag already sit at the rc commit.
 */
export async function tagWeb(commit: string, deps: Deps, guardMinutes: number = TAG_GUARD_MINUTES): Promise<number> {
  const refuse = (why: string): number => { deps.log(`[platform-bundle] REFUSE: ${why}`); return 1; };
  const version = webVersionAt(deps, commit);
  if (version === undefined || !SEMVER.test(version)) return refuse(`${WEB_MANIFEST} at ${short(commit)} names no A.B.C web version (${version ?? "none"})`);
  const tag = `${WEB_TAG_PREFIX}${version}`;
  const branch = webBranchOf(version);
  const f = deps.git(["fetch", "--quiet", "--tags", "origin", "+refs/heads/web/*:refs/remotes/origin/web/*"]);
  if (f.status !== 0) return refuse(`git fetch origin failed: ${errText(f)}`);
  let head: string | undefined;
  let tags: Map<string, string>;
  try {
    head = remoteWebBranch(deps, branch);
    tags = remoteWebTags(deps);
  } catch (e) {
    return refuse((e as Error).message);
  }
  const at = tags.get(tag);
  if (head !== undefined && head !== commit) return refuse(`origin has ${branch} at ${head}, not the rc commit ${commit}; a web line is never moved or force-pushed`);
  if (at !== undefined && at !== commit) return refuse(`${tag} exists at ${at}, not the rc commit ${commit}; a web tag is never moved`);
  if (at === undefined) {
    // checkWebTag on the inputs the tag will have, before anything is written: the branch it will sit on included.
    const reasons = checkWebTag({ tag, packageVersion: version, webTags: [...tags.keys()], branchesContainingCommit: [`origin/${branch}`] });
    if (reasons.length > 0) return refuse(`checkWebTag refuses ${tag}: ${reasons.join("; ")}`);
  }
  if (head === undefined) {
    const p = deps.git(["push", "origin", `${commit}:refs/heads/${branch}`]);
    if (p.status !== 0) return refuse(`git push origin ${branch} failed: ${errText(p)}`);
    deps.log(`[platform-bundle] created ${branch} at ${commit}`);
  }
  const rel = { tag, commit, version };
  if (at === undefined) {
    const r = runTagStep(rel, deps);
    if (r.state !== "done") return refuse(r.detail);
    deps.log(`[platform-bundle] ${r.detail}`);
  } else if (head !== undefined) {
    deps.log(`[platform-bundle] ${branch} and ${tag} already sit at ${commit}; nothing written`);
  }
  const guard = await poll(() => readTagGuard(rel, deps), guardMinutes, deps, "web-tag", `bun scripts/release/platform-bundle.ts tag --commit ${commit} ...`);
  if (guard.state !== "done") return refuse(`web-tag-guard.yml for ${tag}: ${guard.detail}. ${tag} stays where it is`);
  deps.log(`[platform-bundle] ${guard.detail}`);
  return 0;
}

// ── publish (production) ─────────────────────────────────────────────────────

/** What the GitHub release names: the platform release, the rc commit, the stage-passed bundle and the tree they share. */
export interface PublishInput {
  readonly release: string;
  readonly rcCommit: string;
  readonly tree: string;
  /** The stage-passed bundle: its file, digest, version and the QA commit it was built at. */
  readonly bundle: { readonly file: string; readonly sha256: string; readonly version: string; readonly commit: string };
}

/** PURE. The release notes of a web version shipped inside a platform release. */
export function renderPublishNotes(input: PublishInput): string {
  const name = basename(input.bundle.file);
  return [
    `## Web release ${WEB_TAG_PREFIX}${input.bundle.version}, shipped with platform release ${input.release}`, "",
    `- **Bundle.** \`${name}\`, sha256 \`${input.bundle.sha256}\`, with its digest (\`${name}.sha256\`) and its signature (\`${name}.sha256.sig\`, namespace \`robotmoney-web-bundle@v1\`) attached. Stage and production served these bytes.`,
    `- **Platform release.** ${input.release}, cut over at the rc commit ${input.rcCommit}, which the tag names.`,
    `- **Bundle commit.** ${input.bundle.commit}, the QA commit the bundle was built at; /version.json names it.`,
    `- **Tree.** Both commits have tree ${input.tree}.`,
    "",
  ].join("\n");
}

/**
 * PRODUCTION: the GitHub release for web-vA.B.C with the bundle, its digest and its signature, never marked latest.
 * Done with no write when it carries the three. It refuses unless production's /version.json names the bundle's
 * version and commit, and the image journal shows no rollback of the version: a release is never published for a
 * bundle production does not serve (an accepted failed site check included).
 */
export async function publishWeb(input: PublishInput, notesPath: string, t: WebTarget, controlStateRoot: string, deps: Pick<Deps, "gh" | "writeFile" | "log" | "http" | "readFile">): Promise<number> {
  const tag = `${WEB_TAG_PREFIX}${input.bundle.version}`;
  const spent = spentProblem(t, input.bundle.version, controlStateRoot, deps);
  if (spent !== undefined) { deps.log(`[platform-bundle] REFUSE: ${spent}`); return 1; }
  const live = await readServedVersion(t, deps);
  if ("error" in live) { deps.log(`[platform-bundle] REFUSE: ${live.error}; ${tag} is published only for a bundle production serves`); return 1; }
  if (live.version !== input.bundle.version || !/^[0-9a-f]{7,40}$/.test(live.commit) || !input.bundle.commit.startsWith(live.commit)) {
    deps.log(`[platform-bundle] REFUSE: ${t.publicOrigin}/version.json reports ${live.version}-${live.commit}, not the bundle's ${input.bundle.version}-${input.bundle.commit}; ${tag} is published only for a bundle production serves`);
    return 1;
  }
  const assets = [input.bundle.file, `${input.bundle.file}.sha256`, `${input.bundle.file}.sha256.sig`];
  const v = deps.gh(["release", "view", tag, "--json", "tagName,assets"]);
  if (v.status === 0) {
    let names: string[];
    try {
      names = ((JSON.parse(v.stdout) as { assets?: { name?: unknown }[] }).assets ?? []).map((a) => String(a.name));
    } catch {
      deps.log(`[platform-bundle] FAIL: gh release view ${tag} gave no JSON`);
      return 1;
    }
    const missing = assets.filter((p) => !names.includes(basename(p)));
    if (missing.length === 0) {
      deps.log(`[platform-bundle] the GitHub release ${tag} carries the bundle, its digest and its signature; nothing written`);
      return 0;
    }
    const u = deps.gh(["release", "upload", tag, ...missing]);
    if (u.status !== 0) { deps.log(`[platform-bundle] FAIL: gh release upload ${tag} failed: ${errText(u)}`); return 1; }
    deps.log(`[platform-bundle] attached ${missing.map((p) => basename(p)).join(", ")} to the GitHub release ${tag}`);
    return 0;
  }
  if (!/not found/i.test(v.stderr + v.stdout)) { deps.log(`[platform-bundle] FAIL: gh release view ${tag} failed: ${errText(v)}`); return 1; }
  deps.writeFile(notesPath, renderPublishNotes(input));
  const c = deps.gh(["release", "create", tag, ...assets, "--verify-tag", "--title", `web ${input.bundle.version}`, "--notes-file", notesPath, "--latest=false"]);
  if (c.status !== 0) { deps.log(`[platform-bundle] FAIL: gh release create ${tag} failed: ${errText(c)}`); return 1; }
  deps.log(`[platform-bundle] created the GitHub release ${tag} with the bundle, its digest and its signature (not latest)`);
  return 0;
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** The real dependencies on the control machine. */
function realDeps(): CheckDeps {
  return {
    git: (a) => capture("git", a),
    gh: (a) => capture("gh", a),
    exec: ([cmd, ...a]) => {
      const r = capture(cmd!, a);
      if (r.stdout.trim() !== "") console.log(r.stdout.trimEnd());
      if (r.stderr.trim() !== "") console.error(r.stderr.trimEnd());
      return r;
    },
    async ssh(host, remote) {
      return capture("ssh", ["-T", "-o", "BatchMode=yes", host, remote]);
    },
    async http(url) {
      const r = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { "cache-control": "no-cache" } });
      return { status: r.status, body: await r.text(), headers: Object.fromEntries(r.headers.entries()) };
    },
    async httpBytes(url) {
      const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      return { status: r.status, bytes: new Uint8Array(await r.arrayBuffer()) };
    },
    readFile(path) {
      try { return readFileSync(path, "utf8"); } catch { return undefined; }
    },
    readBytes(path) {
      try { return new Uint8Array(readFileSync(path)); } catch { return undefined; }
    },
    clock: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    writeFile: (path, text) => writeFileSync(path, text),
    log: (line) => console.log(line),
    async hostOrigin(host, port) {
      const h = sshHost(host);
      try {
        const f = await h.openPort(port);
        return { origin: f.origin, close() { f.close(); h.close(); } };
      } catch (e) {
        h.close();
        throw e;
      }
    },
  };
}

const realBuildDeps = (deps: CheckDeps): BuildDeps => ({
  git: deps.git,
  exec: (argv, cwd) => spawnSync(argv[0]!, argv.slice(1), { stdio: "inherit", cwd }).status ?? 1,
  pack: (site, dir) => packBundle(site, dir),
  sign: (path) => { signBundle(path, WEB_SIGNING_KEY); },
  verify: verifyAt,
  hasKey: () => existsSync(WEB_SIGNING_KEY),
  log: deps.log,
});

const MODES = ["build", "deploy", "check", "tag", "publish"] as const;

async function main(): Promise<number> {
  const mode = process.argv[2] as (typeof MODES)[number];
  const release = flag("--release");
  const targetName = flag("--target");
  const commit = flag("--commit");
  const runTs = flag("--run");
  if (!MODES.includes(mode) || !release || !/^v\d+\.\d+\.\d+$/.test(release) || !targetName || !commit || !/^[0-9a-f]{40}$/.test(commit) || !runTs) {
    console.error("usage: bun scripts/release/platform-bundle.ts <build|deploy|check|tag|publish> --release vA.B.C --target <stage|prod> --commit <40-hex> --run <run-ts> [--host <h> --instance <i> --origin <url>]");
    return 2;
  }
  const target = loadTarget(join(import.meta.dir, "targets", `${targetName}.json`));
  const deps = realDeps();
  try {
    if (mode === "tag" || mode === "publish") {
      if (target.rmEnv !== "prod") {
        console.error(`[platform-bundle] REFUSE: ${mode} is production's (stage tags nothing and publishes nothing)`);
        return 2;
      }
      if (mode === "tag") return await tagWeb(commit, deps);
      const passed = stagePassed(release, commit);
      if ("problems" in passed) {
        for (const p of passed.problems) console.error(`[platform-bundle] REFUSE: ${p}`);
        return 1;
      }
      const id = parseBundleFileName(basename(passed.file));
      if (id === null) { console.error(`[platform-bundle] REFUSE: ${passed.file} is not a bundle file name`); return 1; }
      const input: PublishInput = { release, rcCommit: commit, tree: git(["rev-parse", `${commit}^{tree}`]), bundle: { file: passed.file, sha256: passed.sha256, version: id.version, commit: passed.commit } };
      return await publishWeb(input, join(storeDir(release), `${WEB_TAG_PREFIX}${id.version}-notes.md`), webTargetOf(target), stateRoot(process.env), deps);
    }
    if (mode === "check") {
      const host = flag("--host");
      const instance = flag("--instance");
      const origin = flag("--origin");
      if (!host || !instance || !origin) { console.error("[platform-bundle] check needs --host, --instance and --origin"); return 2; }
      const found = target.rmEnv === "stage" ? stageDeployed(release, runTs) : stagePassed(release, commit);
      if ("problems" in found) {
        for (const p of found.problems) console.error(`[platform-bundle] REFUSE: ${p}`);
        return 1;
      }
      const v = verifyAt(found.file, commit);
      if (!v.ok || v.manifest === null) { console.error(`[platform-bundle] REFUSE: ${found.file} ${v.ok ? "carries no readable manifest" : `fails verification: ${v.reason}`}`); return 1; }
      const t: WebTarget = { ...webTargetOf(target), host, instance, publicOrigin: origin.replace(/\/+$/, ""), serverImage: serverImageOf(instance) };
      return await siteCheck(t, { file: found.file, sha256: found.sha256, version: v.version, commit: v.commit, manifest: v.manifest }, deps, stateRoot(process.env));
    }
    let bundle: { file: string; sha256: string };
    if (target.rmEnv === "stage") {
      const built = buildOnStage(release, commit, realBuildDeps(deps));
      bundle = { file: built.file, sha256: built.sha256 };
    } else {
      const passed = stagePassed(release, commit);
      if ("problems" in passed) {
        for (const p of passed.problems) console.error(`[platform-bundle] REFUSE: ${p}`);
        return 1;
      }
      bundle = passed;
      console.log(`[platform-bundle] production deploys the stage-passed bundle ${bundle.file} (sha256 ${bundle.sha256})`);
    }
    if (mode === "build") return 0;
    const host = flag("--host");
    const instance = flag("--instance");
    const origin = flag("--origin");
    if (!host || !instance || !origin) {
      console.error("[platform-bundle] deploy needs --host, --instance and --origin");
      return 2;
    }
    // A version the image journal shows rolled back on this instance is spent: it is never deployed again.
    const id = parseBundleFileName(basename(bundle.file));
    if (id === null) { console.error(`[platform-bundle] REFUSE: ${bundle.file} is not a bundle file name`); return 1; }
    const spent = spentProblem({ host, instance }, id.version, stateRoot(process.env), deps);
    if (spent !== undefined) { console.error(`[platform-bundle] REFUSE: ${spent}`); return 1; }
    // The digest is read again just before the send: the bytes smoke:web sends are the bytes stage passed.
    if (sha256Of(bundle.file) !== bundle.sha256) {
      console.error(`[platform-bundle] REFUSE: ${bundle.file} no longer hashes to ${bundle.sha256}`);
      return 1;
    }
    const argv = deployArgv(host, instance, bundle.file, origin);
    const r = spawnSync(argv[0]!, argv.slice(1), { stdio: "inherit" });
    if (r.status !== 0) return r.status ?? 1;
    if (target.rmEnv === "stage") {
      const record: StageDeploy = { release, runTs, commit, sha256: bundle.sha256, file: bundle.file, at: new Date().toISOString() };
      writeFileSync(join(storeDir(release), "stage-deploy.json"), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      console.log(`[platform-bundle] recorded the stage deploy of sha256 ${bundle.sha256} in run ${runTs}; production deploys only these bytes, once that run passes`);
    }
    return 0;
  } catch (error) {
    console.error(`[platform-bundle] FAIL: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main());
