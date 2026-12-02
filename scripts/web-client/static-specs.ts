// Which browser specs run in web-client.yml against the assembled static site
// (scripts/web-client/static-site-server.ts), with no api and no Docker.
//
// The rule is "every spec, except the ones named here": a new spec joins the
// web-client gate by default, and one that needs a real api fails there until
// its author stubs the call or lists it below. Each excluded spec states why.
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { repoRoot } from "./version.ts";

export const SPEC_DIR = join(repoRoot, "frontend", "test", "browser");

export const NOT_STATIC: Record<string, string> = {
  "admin-live": "drives the live admin backend; refuses to run without it",
  "analytics-views": "reads live analytics routes at BACKEND_URL",
  "hero-width": "loads pages whose unmocked /api calls must answer, not 404",
  spa: "reads /api/dashboards/vault-economics and other live routes unmocked",
  "swarm-receipts": "verifies a receipt through the real api",
  "live-routes": "sweeps every route through the real nginx in front of a live api, for its CSP",
  // These start their own preview-server.ts and ignore BACKEND_URL; the
  // fixtures step in web-client.yml already runs them.
  "preview-smoke": "starts its own preview server",
  "preview-routes": "starts its own preview server",
  "api-unreachable": "starts its own preview server",
  "api-range-mismatch": "starts its own preview server",
  "footer-version": "starts its own preview server",
};

/**
 * The specs that start their own preview server. web-client's fixtures step
 * (`bun run --cwd frontend check`, scripts/web-client/browser.ts) runs them.
 */
export const FIXTURE_SPECS: readonly string[] = Object.freeze(["preview-smoke", "api-unreachable", "api-range-mismatch", "footer-version", "preview-routes"]);

export function allSpecs(dir: string = SPEC_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".spec.ts"))
    .map((f) => f.slice(0, -".spec.ts".length))
    .sort();
}

export function staticSpecs(dir: string = SPEC_DIR): string[] {
  return allSpecs(dir).filter((s) => !(s in NOT_STATIC));
}

/**
 * The specs that need a live api: NOT_STATIC less the fixture specs. e2e-web
 * runs these and only these (scripts/smoke-ci-checks.ts `--check browser`,
 * docs/plans/ci-reduction-engineering.md part 2). Every other spec runs in
 * web-client.
 */
export function liveSpecs(dir: string = SPEC_DIR): string[] {
  return allSpecs(dir).filter((s) => s in NOT_STATIC && !FIXTURE_SPECS.includes(s));
}

/** PURE. Every spec that runs in neither gate, or in both. */
export function specPartitionProblems(all: readonly string[], webClient: readonly string[], e2eWeb: readonly string[]): string[] {
  const out: string[] = [];
  for (const s of all) {
    const w = webClient.includes(s), e = e2eWeb.includes(s);
    if (!w && !e) out.push(`${s}: runs in neither web-client nor e2e-web`);
    if (w && e) out.push(`${s}: runs in both web-client and e2e-web`);
  }
  return out;
}

// Playwright reads each argument as a regex over a file's absolute path, so a
// bare name like "home" also matches /home/runner/... on CI and loads every
// spec, admin-live included. The gate passes repo-relative paths instead.
export function staticSpecFiles(dir: string = SPEC_DIR): string[] {
  return staticSpecs(dir).map((s) => relative(repoRoot, join(dir, `${s}.spec.ts`)));
}

/** The live specs as repo-relative paths, for the same reason as staticSpecFiles. */
export function liveSpecFiles(dir: string = SPEC_DIR): string[] {
  return liveSpecs(dir).map((s) => relative(repoRoot, join(dir, `${s}.spec.ts`)));
}
