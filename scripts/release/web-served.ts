// scripts/release/web-served.ts — the live check's reads and rules (web-serving-architecture.md §5.2),
// shared by the web content runner (./web-release-lib.ts, W06 and W11), the platform release's own
// bundle check (./platform-bundle.ts check: Q24c-site-check and C12c-site-check) and the v0.9.1 bundle
// version check (./version-checks/v0.9.1/web-bundle.ts).
//
// The five checks a site swap answers to:
//   1. {origin}/version.json names the bundle's version and commit (readServedVersion);
//   2. the running website-server's labels name the bundle's tag, commit and digest (labelProblems), and
//      the healthcheck it inherited reports healthy (healthProblem, settledHostWeb waits while it starts);
//   3. every file of the bundle's manifest is served with its sha256 (servedFiles, servedBundleProblems):
//      the web content runner reads the public origin (its own servedProblems), the platform check and
//      the version check read upstream of Cloudflare, on the container's loopback port over ssh;
//   4. the header table holds on / and every sitemap route (headerProblems);
//   5. every sitemap route answers 200 (pageProblems runs 4 and 5).
// The web content runner adds a sixth: the api and worker containers are unchanged. A platform release
// restarts them on purpose, so its check stops at five.
import { createHash } from "node:crypto";
import { identityFromVersionJson, type BundleManifest } from "../lib/web-bundle-manifest.ts";
import { WEBSITE_ASSET_CACHE, WEBSITE_HTML_CACHE, WEBSITE_IMAGE_LABELS, WEBSITE_SECURITY_HEADERS } from "../lib/website-image.ts";
import type { Deps, HostWeb, WebTarget } from "./web-release-lib.ts";

/** PURE. The URL a manifest path is served at: `index.html` at `/`, `<dir>/index.html` at `/<dir>` (the server's index fallback), any other file at its own path. */
export function manifestUrlPath(path: string): string {
  if (path === "index.html") return "/";
  if (path.endsWith("/index.html")) return `/${path.slice(0, -"/index.html".length)}`;
  return `/${path}`;
}

/** PURE. A URL path with each segment percent-encoded as a browser sends it. */
export const encodeUrlPath = (p: string): string => p.split("/").map((s) => encodeURIComponent(s)).join("/");

/** PURE. The sha256 of some bytes, hex. */
export const sha256Hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

/** PURE. Whether a URL path is an asset (a file extension other than .html), which the header table gives the asset Cache-Control. */
const isAssetPath = (path: string): boolean => /\.[a-z0-9]+$/i.test(path) && !/\.html$/i.test(path);

/**
 * PURE. Where an answer's headers differ from the platform's header table (web-serving-architecture.md
 * §3.3): every page carries the security headers and `Cache-Control: no-cache`; an asset carries the
 * asset Cache-Control. A missing header is a difference.
 */
export function headerProblems(path: string, headers: Readonly<Record<string, string>> | undefined): string[] {
  const got = Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const want: Record<string, string> = isAssetPath(path) ? { "cache-control": WEBSITE_ASSET_CACHE } : { ...WEBSITE_SECURITY_HEADERS, "cache-control": WEBSITE_HTML_CACHE };
  return Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${path}: header ${k} is ${JSON.stringify(got[k] ?? null)}, not the platform's ${JSON.stringify(v)}`);
}

/** PURE. Where a running website-server's labels differ from the bundle's tag, commit and digest. */
export function labelProblems(t: Pick<WebTarget, "host" | "instance">, web: HostWeb, rel: { readonly tag: string; readonly commit: string }, digest: string): string[] {
  const out: string[] = [];
  if (web.container === undefined) return [`no website-server runs for ${t.instance} on ${t.host}`];
  if (web.tag !== rel.tag) out.push(`the website-server's label ${WEBSITE_IMAGE_LABELS.tag} is ${web.tag ?? "(absent)"}, not ${rel.tag}`);
  if (web.commit !== rel.commit) out.push(`the website-server's label ${WEBSITE_IMAGE_LABELS.commit} is ${web.commit ?? "(absent)"}, not ${rel.commit}`);
  if (web.digest !== digest) out.push(`the website-server's label ${WEBSITE_IMAGE_LABELS.bundleSha256} is ${web.digest ?? "(absent)"}, not the bundle's ${digest}`);
  return out;
}

/** How long the live check waits for a swapped container's inherited healthcheck to leave `health: starting`. */
export const HEALTH_WAIT_MS = 90_000;
const HEALTH_POLL_MS = 5_000;

/** PURE. Why a container's status is not a passing inherited healthcheck: none ran, or it is unhealthy. Undefined when healthy; "starting" while it has not decided. */
export function healthProblem(status: string | undefined): string | "starting" | undefined {
  if (status === undefined) return "the website-server's status could not be read";
  if (/\(healthy\)/.test(status)) return undefined;
  if (/health: starting/.test(status)) return "starting";
  if (/\(unhealthy\)/.test(status)) return `the website-server's inherited healthcheck reports unhealthy (${status})`;
  return `the website-server runs with no healthcheck (${status}): the swap must keep the one compose gave it`;
}

/** PURE. Live check 2's health half as problems: none when healthy, one line while it still starts or when it fails. */
export function healthProblems(web: HostWeb): string[] {
  const health = healthProblem(web.status);
  if (health === "starting") return [`the website-server's inherited healthcheck still reports starting after ${HEALTH_WAIT_MS / 1000} s (${web.status})`];
  return health === undefined ? [] : [health];
}

/** The website-server once its inherited healthcheck has decided, polling `read` while it reports starting (up to HEALTH_WAIT_MS). */
export async function settledHostWeb(read: () => Promise<{ web: HostWeb } | { error: string }>, deps: Pick<Deps, "clock" | "sleep">): Promise<{ web: HostWeb } | { error: string }> {
  const deadline = deps.clock() + HEALTH_WAIT_MS;
  for (;;) {
    const web = await read();
    if ("error" in web || healthProblem(web.web.status) !== "starting" || deps.clock() >= deadline) return web;
    await deps.sleep(HEALTH_POLL_MS);
  }
}

/** Live check 1's read: what {origin}/version.json reports, or why it cannot be read. */
export async function readServedVersion(t: Pick<WebTarget, "publicOrigin">, deps: Pick<Deps, "http">): Promise<{ version: string; commit: string } | { error: string }> {
  try {
    const r = await deps.http(`${t.publicOrigin}/version.json`);
    if (r.status !== 200) return { error: `GET ${t.publicOrigin}/version.json answered ${r.status}` };
    const b = JSON.parse(r.body) as { version?: unknown; commit?: unknown };
    return { version: String(b.version), commit: String(b.commit) };
  } catch (e) {
    return { error: `GET ${t.publicOrigin}/version.json failed: ${(e as Error).message}` };
  }
}

/** The sitemap's routes, or why it could not be read. */
export async function sitemapRoutes(t: Pick<WebTarget, "publicOrigin">, deps: Pick<Deps, "http">): Promise<{ routes: string[] } | { error: string }> {
  try {
    const sm = await deps.http(`${t.publicOrigin}/sitemap.xml`);
    if (sm.status !== 200) return { error: `GET ${t.publicOrigin}/sitemap.xml answered ${sm.status}` };
    const routes = [...sm.body.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].flatMap((m) => { try { const u = new URL(m[1]!); return [`${u.pathname}${u.search}`]; } catch { return []; } });
    if (routes.length === 0) return { error: `${t.publicOrigin}/sitemap.xml lists no route` };
    return { routes };
  } catch (e) {
    return { error: `GET ${t.publicOrigin}/sitemap.xml failed: ${(e as Error).message}` };
  }
}

/** Live checks 4 and 5 through the origin: the header table on / and every sitemap route, each answering 200. */
export async function pageProblems(t: Pick<WebTarget, "publicOrigin">, deps: Pick<Deps, "http">): Promise<string[]> {
  const out: string[] = [];
  const sm = await sitemapRoutes(t, deps);
  const routes = "routes" in sm ? sm.routes : [];
  if ("error" in sm) out.push(sm.error);
  for (const route of [...new Set(["/", ...routes])]) {
    try {
      const r = await deps.http(`${t.publicOrigin}${route}`);
      if (r.status !== 200) out.push(`GET ${route} answered ${r.status}`);
      out.push(...headerProblems(route, r.headers));
    } catch (e) {
      out.push(`GET ${route} failed: ${(e as Error).message}`);
    }
  }
  return out;
}

// ── Live check 3, upstream of Cloudflare ─────────────────────────────────────

/** One manifest file as an origin served it. */
export interface Served {
  readonly path: string;
  readonly url: string;
  readonly status: number;
  readonly sha256: string | null;
}

/** PURE. The web tag a served /version.json belongs to, or why there is none. */
export function webTagOf(versionJson: string | null): { tag: string; version: string; commit: string } | { error: string } {
  if (versionJson === null) return { error: "/version.json did not answer 200" };
  const id = identityFromVersionJson(versionJson);
  if (id === null) return { error: `/version.json names no version and commit: ${versionJson.slice(0, 120)}` };
  return { tag: `web-v${id.version}`, ...id };
}

/**
 * PURE. Where the served files differ from the bundle's manifest; empty when every file is served as signed.
 * `except` names manifest paths whose bytes may differ (still answered 200): the edge check's `robots.txt`.
 */
export function servedBundleProblems(manifest: BundleManifest, served: readonly Served[], except: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  const byPath = new Map(served.map((s) => [s.path, s]));
  for (const f of manifest.files) {
    const s = byPath.get(f.path);
    if (s === undefined) out.push(`${f.path}: not fetched`);
    else if (s.status !== 200) out.push(`GET ${s.url} answered ${s.status}, not the bundle's ${f.path}`);
    else if (s.sha256 !== f.sha256 && !except.has(f.path)) out.push(`GET ${s.url} serves sha256 ${(s.sha256 ?? "?").slice(0, 16)}, not the manifest's ${f.path} (${f.sha256.slice(0, 16)})`);
  }
  if (manifest.files.length === 0) out.push("the bundle's manifest lists no file");
  return out;
}

/** GET a URL as bytes. */
export type FetchBytes = (url: string) => Promise<{ readonly status: number; readonly bytes: Uint8Array }>;

/** Every manifest file as `base` serves it, each URL with the one-off query `bust` so no cache answers. */
export async function servedFiles(base: string, manifest: BundleManifest, bust: string, fetchBytes: FetchBytes): Promise<Served[]> {
  const served: Served[] = [];
  for (const f of manifest.files) {
    const url = manifestUrlPath(f.path);
    const res = await fetchBytes(`${base}${encodeUrlPath(url)}?${bust}`);
    served.push({ path: f.path, url, status: res.status, sha256: res.status === 200 ? sha256Hex(res.bytes) : null });
  }
  return served;
}

/** PURE. The host port `docker port <container> <port>/tcp` names on loopback; null when it names none. */
export function loopbackPortOf(stdout: string): number | null {
  for (const l of stdout.split("\n").map((x) => x.trim()).filter(Boolean)) {
    const m = /:(\d+)$/.exec(l);
    if (m) return Number(m[1]);
  }
  return null;
}
