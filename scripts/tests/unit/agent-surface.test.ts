// Guards on the machine-readable surface: llms.txt, openapi.json, the shell's
// discovery links, and the per-route pointers scripts/prerender.ts bakes in.
//
// The failure this exists to prevent is not a crash, it is a quiet regression to
// the status quo it replaces. Every one of these artefacts is invisible in a
// browser: nobody loading robotmoney.network will ever notice that openapi.json
// went stale, that a new public endpoint never reached llms.txt, or that the
// prerender stopped injecting the <noscript> block. The only way any of it stays
// true is for something to assert it on every PR.
//
// It lives in scripts/tests/unit because unit.yml carries no paths filter and so
// runs on every PR regardless of which side was touched. The catalogue reads
// ROUTES from contract/, the generator writes into frontend/public/, and the
// prerender lives in scripts/, so a guard gated on any one of those three would be
// skipped by exactly the change that breaks it.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, cpSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ORIGIN,
  PUBLIC_ENDPOINTS,
  assertCatalogCoversRoutes,
  assertCatalogPathsExist,
  endpointsForRoute,
  openApiPath,
} from "../../lib/agent-endpoints.ts";
import { routeDownloads } from "../../../frontend/public/assets/js/app/seo.js";

const repoRoot = join(import.meta.dir, "../../..");
const read = (p: string) => readFileSync(join(repoRoot, p), "utf8");

describe("endpoint catalogue", () => {
  test("covers every public route in ROUTES", () => {
    // The anti-drift mechanism. Adding a public GET to ROUTES without either
    // cataloguing it or excluding it with a reason fails here, so the published
    // description cannot fall behind the API it describes.
    expect(assertCatalogCoversRoutes()).toEqual([]);
  });

  test("names no route that ROUTES has since renamed", () => {
    expect(assertCatalogPathsExist()).toEqual([]);
  });

  test("operation ids are unique", () => {
    const ids = PUBLIC_ENDPOINTS.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("every endpoint carries a summary, a description and a contract type", () => {
    for (const e of PUBLIC_ENDPOINTS) {
      expect(e.summary.length, `${e.id} summary`).toBeGreaterThan(10);
      expect(e.description.length, `${e.id} description`).toBeGreaterThan(40);
      expect(e.contractType.length, `${e.id} contractType`).toBeGreaterThan(0);
    }
  });

  test("every path parameter in the route template is documented", () => {
    // An undocumented :param leaves a caller holding a URL it cannot fill in.
    for (const e of PUBLIC_ENDPOINTS) {
      const declared = new Set((e.params ?? []).filter((p) => p.in === "path").map((p) => p.name));
      const inTemplate = Array.from(e.path.matchAll(/:([a-zA-Z_]+)/g), (m) => m[1]!);
      for (const name of inTemplate) expect(declared.has(name), `${e.id} path param ${name}`).toBe(true);
      expect(declared.size, `${e.id} declares params the path does not have`).toBe(inTemplate.length);
    }
  });

  test("every page a route claims to back is a real site route", () => {
    // `backs` drives the per-route links; a typo there silently produces a page
    // with no data pointers rather than an error.
    const sitemap = read("frontend/public/sitemap.xml");
    const routes = new Set(Array.from(sitemap.matchAll(/<loc>https:\/\/robotmoney\.network([^<]*)<\/loc>/g), (m) => m[1] || "/"));
    for (const e of PUBLIC_ENDPOINTS) {
      for (const page of e.backs) expect(routes.has(page), `${e.id} backs ${page}, which is not in sitemap.xml`).toBe(true);
    }
  });
});

describe("generated artefacts", () => {
  test("openapi.json and llms.txt are up to date with the catalogue", () => {
    const r = Bun.spawnSync(["bun", "scripts/build-agent-surface.ts", "--check"], { cwd: repoRoot });
    const output = new TextDecoder().decode(r.stderr) + new TextDecoder().decode(r.stdout);
    expect(output).not.toContain("Out of date");
    expect(r.exitCode).toBe(0);
  });

  test("neither openapi.json nor llms.txt names the removed archive/backups listing (issue 1689)", () => {
    for (const f of ["frontend/public/openapi.json", "frontend/public/llms.txt"]) expect(read(f), f).not.toContain("archive/backups");
    expect(PUBLIC_ENDPOINTS.some((e) => e.id === "getPublicArchiveBackups")).toBe(false);
  });

  test("openapi.json is a well-formed 3.1 document over an absolute origin", () => {
    const doc = JSON.parse(read("frontend/public/openapi.json"));
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.servers[0].url).toBe(ORIGIN);

    const seen = new Set<string>();
    for (const [path, item] of Object.entries<Record<string, any>>(doc.paths)) {
      expect(path.startsWith("/"), `${path} is not rooted`).toBe(true);
      expect(path).not.toContain(":");
      for (const op of Object.values(item)) {
        expect(op.operationId, `${path} operationId`).toBeTruthy();
        expect(seen.has(op.operationId), `duplicate operationId ${op.operationId}`).toBe(false);
        seen.add(op.operationId);
        expect(op.summary).toBeTruthy();
        expect(op.responses["200"]).toBeTruthy();
      }
    }
    expect(seen.size).toBe(PUBLIC_ENDPOINTS.length);
  });

  test("llms.txt carries every catalogued endpoint as an absolute URL", () => {
    const llms = read("frontend/public/llms.txt");
    for (const e of PUBLIC_ENDPOINTS) {
      // /health and /version are catalogued (so the drift guard covers them)
      // but deliberately outside the generated "Live data" block: neither is a
      // dataset, and both are named in llms.txt's own prose instead.
      if (e.path === "/health" || e.path === "/version") continue;
      expect(llms, `llms.txt is missing ${e.id}`).toContain(ORIGIN + openApiPath(e.path));
    }
  });

  test("llms.txt says plainly that fetching a page will not return the data", () => {
    // The single most load-bearing sentence in the file. An agent that skims
    // llms.txt and still tries to scrape /allocation has learned nothing.
    const llms = read("frontend/public/llms.txt").toLowerCase();
    expect(llms).toContain("single-page app");
    expect(llms).toContain("openapi.json");
    expect(llms).toContain("/health");
  });

  test("no artefact points at the retired robotmoney.net origin", () => {
    // .net is a re-registered ex-Ponzi domain the project inherited flags from;
    // .network is canonical. A stray absolute URL here would hand agents the
    // wrong host as a citation.
    for (const f of ["frontend/public/llms.txt", "frontend/public/openapi.json", "frontend/public/robots.txt"]) {
      const stray = read(f).match(/https:\/\/[a-z0-9.-]*robotmoney\.net(?!work)/g);
      expect(stray, `${f} points at robotmoney.net`).toBeNull();
    }
  });
});

describe("shell discovery links", () => {
  const shell = read("frontend/public/index.html");

  test("the shell advertises openapi.json and llms.txt on every route", () => {
    expect(shell).toContain(`<link rel="service-desc" type="application/json" href="${ORIGIN}/openapi.json"`);
    expect(shell).toContain(`<link rel="alternate" type="text/plain" href="${ORIGIN}/llms.txt"`);
  });

  test("the shell carries the marker the prerender fills", () => {
    expect(shell).toContain("<!--AGENT-DATA-->");
  });

  test("the docs view mount appears exactly once", () => {
    // scripts/prerender.ts's prerenderView() inlines every route's fragment —
    // docs included — by replacing the FIRST occurrence of this exact string.
    // A second copy anywhere above the mount, including inside a comment,
    // would redirect that replacement and silently stop docs pages
    // server-rendering, which is the one part of this site that already reads
    // correctly without JS.
    expect(shell.split('<main id="view"></main>').length - 1).toBe(1);
  });
});

describe("prerendered routes", () => {
  // Run the real prerender over a copy of frontend/public rather than asserting
  // against a committed fixture: the assertion is about what a deploy serves,
  // and a fixture would keep passing after the injection stopped happening.
  const dir = mkdtempSync(join(tmpdir(), "rm-agent-surface-"));
  cpSync(join(repoRoot, "frontend/public"), dir, { recursive: true });
  const result = Bun.spawnSync(["bun", "scripts/prerender.ts"], { cwd: repoRoot, env: { ...process.env, PRERENDER_DIR: dir, PRERENDER_REGIME: "off" } });

  test("prerender succeeds", () => {
    expect(new TextDecoder().decode(result.stderr)).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("a data route names its endpoints in <head> and in <noscript>", () => {
    const html = readFileSync(join(dir, "model-portfolio/index.html"), "utf8");
    const expected = endpointsForRoute("/model-portfolio");
    expect(expected.length).toBeGreaterThan(0);
    for (const e of expected) {
      const url = ORIGIN + openApiPath(e.path);
      expect(html, `head link for ${e.id}`).toContain(`<link rel="alternate" type="application/json" href="${url}"`);
      expect(html, `noscript entry for ${e.id}`).toContain(`>${url}</a>`);
    }
    expect(html).toContain("<noscript>");
    expect(html).toContain('<section id="agent-data">');
  });

  test("the noscript block is closed and sits outside the view mount", () => {
    // Inside the mount the client router would wipe it on first render. Compared
    // against the CLOSING tag, because since the prerender began inlining view
    // fragments the mount is never empty, and comparing against the empty-mount
    // literal would silently pass on indexOf's -1 forever.
    const html = readFileSync(join(dir, "model-portfolio/index.html"), "utf8");
    expect(html.indexOf("<noscript>")).toBeGreaterThan(html.lastIndexOf("</main>"));
    expect(html.split("<noscript>").length - 1).toBe(html.split("</noscript>").length - 1);
  });

  test("a route with no live data still points at the API index", () => {
    const html = readFileSync(join(dir, "faq/index.html"), "utf8");
    expect(html).toContain(`${ORIGIN}/openapi.json`);
    expect(html).toContain(`${ORIGIN}/llms.txt`);
  });

  test("a page that publishes a data file links it in <head> and lists it in <noscript>", () => {
    // The smart contract risks cases as JSON (RM-138): seo.js's `downloads`,
    // linked the way a data route's endpoints are.
    const html = readFileSync(join(dir, "smart-contract-risks/index.html"), "utf8");
    const downloads = routeDownloads("/smart-contract-risks");
    expect(downloads.length).toBeGreaterThan(0);
    for (const d of downloads) {
      expect(html, `head link for ${d.url}`).toContain(`<link rel="alternate" type="${d.type}" href="${d.url}"`);
      expect(html, `noscript entry for ${d.url}`).toContain(`<a href="${d.url}">${d.url}</a>`);
    }
    expect(html.indexOf(`<a href="${downloads[0]!.url}">`)).toBeGreaterThan(html.indexOf("<noscript>"));
  });

  test("a prerendered docs page has no empty view mount left for anything to inline into", () => {
    // backend/src/api/static.ts's docsShell USED TO inline a docs fragment at
    // request time by replacing the empty view mount (deleted, issue #892 —
    // the website-server nginx image that replaced it ships no app code, so
    // there is no request-time layer left at all). The prerender is now the
    // ONLY place a docs fragment is ever inlined, so this guard is really
    // about there being exactly one inlining, not two stacking: a route whose
    // build-time fill silently regressed to leaving the mount empty (or ran
    // twice) both fail here.
    const html = readFileSync(join(dir, "docs/investment-swarm/how-it-works/index.html"), "utf8");
    expect(html.includes('<main id="view"></main>')).toBe(false);
    expect(html).toContain("How it works");
    rmSync(dir, { recursive: true, force: true });
  });
});
