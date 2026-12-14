#!/usr/bin/env bun
// scripts/release/identity-check.ts — release step Q26-verify-version/C14-verify-version, run ON THE TARGET HOST.
// Standing check SV.1.
//
//   bun scripts/release/identity-check.ts --origin <https://host> --commit <sha> [--ref <tag|sha>] [--site-only | --api-only] --receipt-dir <dir>
//
// GET <origin>/api/version must carry the release commit; GET
// <origin>/version.json must name it too. Neither may say `+dirty` or
// `+unknown`. When `--ref` is the rc tag the go named (a production run,
// D64), GET <origin>/version must carry it as `tag`: the boot's RM_BUILD_TAG,
// from the tag Q06-checkout/P01-checkout fetched. /version is buildIdentityJson(), the
// resolver /health reads; /api/version stays `{api, commit}` (D55 (1)) and
// never serves the tag. Writes identity-check.json to --receipt-dir.
//
// `--site-only` is the web template's (runbooks/templates/web.yaml, owner
// 2026-11-11): a web-only release restarts no backend, so /api/version keeps
// the running release's commit and /version its tag. Then only /version.json
// must name the release commit; /api/version must still answer 200 as JSON
// with no +dirty or +unknown, and neither its commit nor /version's tag is compared.
//
// `--api-only` is the kitchen-sink template's, the mirror case. Since the web
// split (D54, D81) a platform release keeps the bundle the site serves
// (P/Q site step: `bun smoke:web --bundle serving`), so /version.json names the
// web release's commit (a `web-vA.B.C` tag on web/releases-A.B.x), never the
// platform's. Then /api/version and /version are compared as above; /version.json
// must still answer 200 as JSON naming a commit, with no +dirty or +unknown, and
// its commit is not compared. v0.11.0's C14 stopped on this (issue 1754).
//
// The release runbook's `web:` key decides which of the two `--api-only` means (D81 amendment 2026-11-30;
// the runner exports RM_RELEASE to this step, as it does to the baseline step for `breaking:`):
//   - `web: serving` (or no key): the site keeps the serving bundle, so /version.json's commit must name
//     the release commit or the commit of the git tag `web-v<served version>` (resolved in this checkout,
//     whose checkout step fetched the tags), or a commit whose site tree equals that tag's commit's (issue
//     1878: a kitchen-sink web release's bundle is built at the QA commit stage ran, while C06a-web-tag tags the
//     rc's squash commit with the same tree, so v0.13.0's web 0.6.0 serves de51572c and web-v0.6.0 names
//     cf49d227). Any other commit is a problem naming both.
//   - `web: release`: the release deployed its own bundle (Q24b/C12b-site-bundle-deploy), so every
//     identity is compared as without a flag, the same-tree rule below included.
//
// A signed bundle's /version.json names the commit the bundle was BUILT at. A platform release that deploys
// one (v0.9.0's first rollout, scripts/release/platform-bundle.ts) builds it once, at the QA commit stage
// ran, and production deploys those same bytes (R13) at the rc's squash commit, whose tree is the same
// (D70). So /version.json may also name a commit the release commit differs from only in check-only paths
// (journal.ts CHECK_ONLY_PATHS; an empty diff included), which `sameSite` decides with git in the checkout.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { notCheckOnly } from "./journal.ts";
import { loadReleaseRunbook } from "./runbook.ts";

/**
 * PURE. Every way the served identity is not the release's. `ref` is the go's
 * ref; a tag must be served as `tag` at /version (`versionText`). A commit ref
 * (stage) compares no tag, so /version is not read.
 */
export type IdentityScope = "all" | "site" | "api";

/**
 * `webTagCommit`, under scope `api`: the commit the git tag `web-v<version>` names, or null when there is no
 * such tag. Given, /version.json's commit must name the release commit or that tag's commit (`web: serving`),
 * or a commit `sameSiteAs` finds differs from the tag's commit only in check-only paths (issue 1878);
 * absent, any clean commit passes.
 */
export function identityProblems(
  apiText: string | null, versionText: string | null, siteText: string | null, commit: string, ref: string = commit, scope: IdentityScope = "all",
  sameSite: (siteCommit: string) => boolean = () => false, webTagCommit?: (version: string) => string | null,
  sameSiteAs: (siteCommit: string, other: string) => boolean = () => false,
): string[] {
  const siteOnly = scope === "site";
  const out: string[] = [];
  const tag = ref === commit || siteOnly ? undefined : ref;
  if (apiText === null) out.push("/api/version did not answer 200");
  else {
    let body: { api?: unknown; commit?: unknown } | null = null;
    try { body = JSON.parse(apiText) as { api?: unknown; commit?: unknown }; } catch { out.push("/api/version is not JSON"); }
    if (body && !siteOnly && body.commit !== commit) out.push(`/api/version commit is ${String(body.commit)}, expected ${commit}`);
    if (/\+(dirty|unknown)/.test(apiText)) out.push("/api/version carries +dirty or +unknown");
  }
  if (tag !== undefined) {
    if (versionText === null) out.push("/version did not answer 200");
    else {
      let version: { tag?: unknown } | null = null;
      try { version = JSON.parse(versionText) as { tag?: unknown }; } catch { out.push("/version is not JSON"); }
      if (version && version.tag !== tag) out.push(`/version tag is ${String(version.tag ?? null)}, expected ${tag} (RM_BUILD_TAG: the host must hold the rc tag at the boot)`);
    }
  }
  if (siteText === null) out.push("/version.json did not answer 200");
  else {
    // The site's build stamps its short commit (`"commit":"642a0057"`): a prefix of
    // at least 7 hex characters names the release commit; any other value does not.
    let site: { commit?: unknown; version?: unknown } | null = null;
    try { site = JSON.parse(siteText) as { commit?: unknown; version?: unknown }; } catch { out.push("/version.json is not JSON"); }
    const siteCommit = site && typeof site.commit === "string" ? site.commit.replace(/\+.*$/, "") : "";
    const hex = siteCommit.length >= 7 && /^[0-9a-f]+$/.test(siteCommit);
    if (site && scope === "api") {
      if (!hex) out.push(`/version.json commit is ${String(site.commit)}, not a commit`);
      else if (webTagCommit !== undefined && !commit.startsWith(siteCommit)) {
        const tag = `web-v${String(site.version)}`;
        const tagCommit = typeof site.version === "string" ? webTagCommit(site.version) : null;
        if (tagCommit === null) out.push(`/version.json commit is ${siteCommit}, which is not the release commit ${commit}, and there is no ${tag} tag whose commit it could name`);
        else if (!tagCommit.startsWith(siteCommit) && !sameSiteAs(siteCommit, tagCommit)) out.push(`/version.json commit is ${siteCommit}, which names neither the release commit ${commit} nor ${tag}'s commit ${tagCommit}`);
      }
    } else if (site && !(hex && (commit.startsWith(siteCommit) || sameSite(siteCommit)))) {
      out.push(`/version.json commit is ${String(site.commit)}, which does not name ${commit} or a commit whose site tree equals it`);
    }
    if (/\+(dirty|unknown)/.test(siteText)) out.push("/version.json carries +dirty or +unknown");
  }
  return out;
}

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

/** The commit the git tag `web-v<version>` names in this checkout; null when there is none. */
function webTagCommitOf(version: string): string | null {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return null;
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/tags/web-v${version}^{commit}`], { encoding: "utf8" });
  const sha = r.status === 0 ? r.stdout.trim() : "";
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/** The release runbook's `web:` key for RM_RELEASE: `serving` when the variable is unset or the runbook names none. */
function webModeOf(release: string | undefined): { web: "release" | "serving" } | { error: string } {
  if (release === undefined || release === "") return { web: "serving" };
  try {
    return { web: loadReleaseRunbook(release).web ?? "serving" };
  } catch (error) {
    return { error: `the runbook of ${release} could not be read for its web: declaration: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}` };
  }
}

/** Whether `siteCommit` differs from `commit` only in check-only paths, by `git diff` in this checkout; false when git cannot tell. */
function siteTreeMatches(siteCommit: string, commit: string): boolean {
  const r = spawnSync("git", ["diff", "--name-only", siteCommit, commit], { encoding: "utf8" });
  return r.status === 0 && notCheckOnly(r.stdout.split("\n").map((l) => l.trim()).filter(Boolean)).length === 0;
}

async function get(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { "cache-control": "no-cache" } });
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

async function main(): Promise<number> {
  const origin = flag("--origin")?.replace(/\/+$/, "");
  const commit = flag("--commit");
  const ref = flag("--ref") ?? commit;
  const receiptDir = flag("--receipt-dir");
  const siteOnly = process.argv.includes("--site-only");
  const apiOnly = process.argv.includes("--api-only");
  if (siteOnly && apiOnly) {
    console.error("[identity-check] --site-only and --api-only exclude each other");
    return 2;
  }
  // --api-only: the release runbook's web: key says whether the site kept the serving bundle or got the release's own.
  const mode = apiOnly ? webModeOf(process.env.RM_RELEASE) : { web: "serving" as const };
  const shipsOwnBundle = "web" in mode && mode.web === "release";
  const scope: IdentityScope = siteOnly ? "site" : apiOnly && !shipsOwnBundle ? "api" : "all";
  if (!origin || !commit || !/^[0-9a-f]{40}$/.test(commit) || !receiptDir || !ref) {
    console.error("usage: bun scripts/release/identity-check.ts --origin <url> --commit <sha> [--ref <tag|sha>] [--site-only | --api-only] --receipt-dir <dir>");
    return 2;
  }
  const apiText = await get(`${origin}/api/version`);
  const versionText = await get(`${origin}/version`);
  const siteText = await get(`${origin}/version.json`);
  const problems = [
    ...("error" in mode ? [mode.error] : []),
    ...identityProblems(apiText, versionText, siteText, commit, ref, scope, (siteCommit) => siteTreeMatches(siteCommit, commit), scope === "api" ? webTagCommitOf : undefined, siteTreeMatches),
  ];
  mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
  const file = join(receiptDir, "identity-check.json");
  writeFileSync(file, `${JSON.stringify({ step: "verify-version", origin, commit, ref, scope, web: "web" in mode ? mode.web : null, api: apiText, version: versionText, site: siteText, problems, at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  console.log(`[identity-check] ${origin}/api/version: ${apiText ?? "(no answer)"}`);
  console.log(`[identity-check] ${origin}/version: ${versionText ?? "(no answer)"}`);
  console.log(`[identity-check] ${origin}/version.json: ${siteText ?? "(no answer)"}`);
  console.log(`[identity-check] receipt: ${file}`);
  for (const p of problems) console.error(`[identity-check] FAIL: ${p}`);
  return problems.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main();
