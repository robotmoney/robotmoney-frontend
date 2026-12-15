// No page renders `[object Object]` in any window of the v0.13.0 cutover
// (issue 1860; owner rule 2026-12-13: `[object Object]` is always an error).
//
// The api moves a judge concern from a plain string (api 0.5.15) to an object
// naming its view, `{ text, about }` (1847, D102). The site that serves during
// the cutover is web 0.5.2 (api 0.5.15, then the new api until the site swap)
// and then web 0.6.0. The SAME file is committed on web/releases-0.5.x and on
// the release line, so each tree's own CI renders its own views: on the 0.5.2
// branch it covers 0.5.2, on the release line it covers 0.6.0.
//
// RENDERED, not read off one function: each page's view (views/swarm/
// judgement.html, views/swarm/session.html, views/admin/swarm-session.html) is
// walked by a small Alpine subset below (x-data, x-if, x-for, x-text, x-html,
// and the shared parts' x-part) against the page's own registered component,
// loaded from api fixtures through the tree's own loaders with fetch stubbed.
// The text a reader would see is asserted: no `[object Object]` anywhere, and
// each concern's words present. The walker uses no DOM: an expression that
// throws on a fixture this sparse renders as nothing, and the assertion on the
// concern words is what proves the concern path itself rendered.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../../..");
const VIEWS = join(root, "frontend/public/views");
const JS = join(root, "frontend/public/assets/js/app");

// ── the cutover's two concern shapes ───────────────────────────────────────
const CONCERN_WORDS = [
  "The momentum read leans on a single weekly print",
  "No analyst answered the brief's funding question",
];
const SHAPES: Record<string, { label: string; concerns: unknown[] }> = {
  string: { label: "api 0.5.15: concerns are strings", concerns: [...CONCERN_WORDS] },
  object: {
    label: "1847: concerns are objects naming their view",
    concerns: [
      { text: CONCERN_WORDS[0], about: ["m-athena"] },
      { text: CONCERN_WORDS[1], about: "session" },
    ],
  },
};
// One concern alone goes beside the call as its reason, not in the list.
const single = (shape: string) => SHAPES[shape]!.concerns.slice(0, 1);

// ── api fixtures ─────────────────────────────────────────────────────────
const SESSION_ID = "0b6d2c1e-6f0a-4c56-9a51-3c2f6d7e8a90";
const JUDGEMENT_ID = "41";
function releaseSafety(concerns: unknown[]) {
  return { release: "hold", thinly_supported: false, take_count: 5, min_takes: 3, concerns };
}
function apiJudgement(concerns: unknown[]) {
  return {
    id: JUDGEMENT_ID,
    sessionId: SESSION_ID,
    subjectId: "model-portfolio",
    sessionDate: "2026-12-10",
    sessionOpenedAt: "2026-12-10T00:00:00.000Z",
    judgedBy: "m-themis",
    judgedByMemberId: "m-themis",
    source: "model",
    model: "judge-model",
    promptHash: "a".repeat(64),
    inputsDigest: "b".repeat(64),
    rationale: "The views agree on direction and differ on size.",
    disagreements: [],
    releaseSafety: releaseSafety(concerns),
    recommendsWeights: true,
    createdAt: "2026-12-10T06:00:00.000Z",
  };
}
function apiSession(concerns: unknown[]) {
  return {
    id: SESSION_ID,
    date: "2026-12-10",
    subjectId: "model-portfolio",
    subjectName: "Model portfolio",
    state: "published",
    openedAt: "2026-12-10T00:00:00.000Z",
    publishedAt: "2026-12-10T06:00:00.000Z",
    windowClosesAt: "2026-12-10T04:00:00.000Z",
    generatedAt: "2026-12-10T00:00:00.000Z",
    synthesis: "",
    swarmRecommendation: {
      kind: "rollup",
      weights: { BTC: 0.6, ETH: 0.4 },
      rationale: "The views agree on direction and differ on size.",
      disagreements: [],
      release_safety: releaseSafety(concerns),
      judge: {
        source: "model",
        judged_by: "m-themis",
        judged_by_member_id: "m-themis",
        model: "judge-model",
        prompt_hash: "a".repeat(64),
        inputs_digest: "b".repeat(64),
      },
    },
  };
}
function adminJudgements(concerns: unknown[]) {
  return {
    inForce: { judgementId: JUDGEMENT_ID },
    judgements: [{
      id: JUDGEMENT_ID,
      judgedBy: "m-themis",
      judgedByMemberId: "m-themis",
      source: "model",
      promptHash: "a".repeat(64),
      inputsDigest: "b".repeat(64),
      opinion: { rationale: "The views agree.", disagreements: [], release_safety: releaseSafety(concerns) },
      createdAt: "2026-12-10T06:00:00.000Z",
    }],
  };
}

// The api, answered from the fixtures by path; every other path is a 404.
let routes: Array<[RegExp, () => unknown]> = [];
function serve(table: Array<[RegExp, () => unknown]>) { routes = table; }

// ── browser globals the components touch ─────────────────────────────────
const saved: Record<string, unknown> = {};
const G = globalThis as Record<string, unknown>;
const memoryStore = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), removeItem: (k: string) => void m.delete(k), clear: () => m.clear(), key: () => null, length: 0 };
};
beforeAll(() => {
  for (const k of ["window", "document", "location", "fetch", "localStorage", "sessionStorage", "history"]) saved[k] = G[k];
  const location = { pathname: "/", search: "", hash: "", href: "http://localhost/", origin: "http://localhost", host: "localhost" };
  G.location = location;
  G.localStorage = memoryStore();
  G.sessionStorage = memoryStore();
  G.history = { replaceState() {}, pushState() {} };
  G.document = {
    title: "",
    documentElement: { dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } },
    body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, classList: { add() {} } }),
  };
  G.window = {
    RM_CONFIG: { API_BASE_URL: "" },
    location,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    localStorage: G.localStorage,
    sessionStorage: G.sessionStorage,
  };
  G.fetch = (async (input: unknown) => {
    const url = new URL(String(input), "http://localhost");
    const hit = routes.find(([re]) => re.test(url.pathname));
    const body = hit ? hit[1]() : { error: "not_found" };
    return new Response(JSON.stringify(body), { status: hit ? 200 : 404, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) G[k] = v;
});

// ── a small HTML parser ──────────────────────────────────────────────────
type Node = { tag: string; attrs: Array<[string, string]>; kids: Node[] } | { text: string };
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", times: "×", rarr: "→", larr: "←" };
function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
function parse(html: string): Node[] {
  const top: Node[] = [];
  const stack: Array<{ tag: string; kids: Node[] }> = [{ tag: "#root", kids: top }];
  let i = 0;
  const cur = () => stack[stack.length - 1]!.kids;
  while (i < html.length) {
    if (html.startsWith("<!--", i)) { const e = html.indexOf("-->", i + 4); i = e < 0 ? html.length : e + 3; continue; }
    if (html.startsWith("</", i)) {
      const e = html.indexOf(">", i);
      const name = html.slice(i + 2, e).trim().toLowerCase();
      for (let d = stack.length - 1; d > 0; d--) if (stack[d]!.tag === name) { stack.length = d; break; }
      i = e + 1;
      continue;
    }
    if (html[i] === "<" && /[a-zA-Z!]/.test(html[i + 1] ?? "")) {
      if (html[i + 1] === "!") { i = html.indexOf(">", i) + 1; continue; }
      let j = i + 1;
      while (j < html.length && /[^\s/>]/.test(html[j]!)) j++;
      const tag = html.slice(i + 1, j).toLowerCase();
      const attrs: Array<[string, string]> = [];
      let selfClose = false;
      while (j < html.length) {
        while (/\s/.test(html[j]!)) j++;
        if (html[j] === ">") { j++; break; }
        if (html[j] === "/" && html[j + 1] === ">") { selfClose = true; j += 2; break; }
        let k = j;
        while (k < html.length && /[^\s=>]/.test(html[k]!) && !(html[k] === "/" && html[k + 1] === ">")) k++;
        const name = html.slice(j, k);
        let value = "";
        j = k;
        while (/\s/.test(html[j]!)) j++;
        if (html[j] === "=") {
          j++;
          while (/\s/.test(html[j]!)) j++;
          const q = html[j];
          if (q === '"' || q === "'") { const e = html.indexOf(q, j + 1); value = html.slice(j + 1, e); j = e + 1; }
          else { let e = j; while (e < html.length && /[^\s>]/.test(html[e]!)) e++; value = html.slice(j, e); j = e; }
        } else if (!name) { j++; continue; }
        attrs.push([name, decode(value)]);
      }
      i = j;
      if (tag === "script" || tag === "style") { const e = html.toLowerCase().indexOf(`</${tag}`, i); i = e < 0 ? html.length : html.indexOf(">", e) + 1; continue; }
      const node = { tag, attrs, kids: [] as Node[] };
      cur().push(node);
      if (!selfClose && !VOID.has(tag)) stack.push(node);
      continue;
    }
    const e = html.indexOf("<", i + 1);
    const end = e < 0 ? html.length : e;
    cur().push({ text: decode(html.slice(i, end)) });
    i = end;
  }
  return top;
}
const attr = (n: Node, name: string) => ("tag" in n ? n.attrs.find(([k]) => k === name)?.[1] : undefined);
function find(nodes: Node[], pred: (n: Node) => boolean): Node | null {
  for (const n of nodes) {
    if (pred(n)) return n;
    if ("tag" in n) { const hit = find(n.kids, pred); if (hit) return hit; }
  }
  return null;
}

// ── an Alpine subset over the parsed view ─────────────────────────────────
type Scope = Record<string | symbol, unknown>;
const MAGICS: Scope = { $refs: {}, $el: {}, $root: {}, $nextTick: () => {}, $watch: () => {}, $dispatch: () => {}, $store: {}, $id: (s: string) => s };
function evaluate(expr: string, scopes: Scope[], errors: string[]): unknown {
  const proxy: Scope = new Proxy({} as Scope, {
    has: (_t, k) => typeof k === "string" && (scopes.some((s) => k in s) || k in MAGICS),
    get: (_t, k) => {
      if (k === Symbol.unscopables) return undefined;
      for (let d = scopes.length - 1; d >= 0; d--) if (k in scopes[d]!) return scopes[d]![k];
      return MAGICS[k];
    },
    set: (_t, k, v) => {
      for (let d = scopes.length - 1; d >= 0; d--) if (k in scopes[d]!) { scopes[d]![k] = v; return true; }
      scopes[0]![k] = v;
      return true;
    },
  });
  try {
    // eslint-disable-next-line no-new-func
    return new Function("__scope", `with (__scope) { return (${expr}); }`)(proxy);
  } catch (e) {
    errors.push(`${expr}: ${(e as Error).message}`);
    return undefined;
  }
}
const textOf = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const stripTags = (h: string) => decode(h.replace(/<[^>]*>/g, " "));

type Ctx = { parts: Map<string, Node[]>; factories: Record<string, () => Scope>; errors: string[]; opened: boolean };
function render(nodes: Node[], scopes: Scope[], ctx: Ctx): string {
  let out = "";
  for (const n of nodes) {
    if (!("tag" in n)) { out += n.text; continue; }
    let s = scopes;
    const xData = attr(n, "x-data");
    if (xData !== undefined) {
      const call = xData.trim().match(/^([A-Za-z_$][\w$]*)(?:\(\))?$/);
      const made = call
        ? ctx.factories[call[1]!]?.() ?? {}
        : xData.trim() ? evaluate(xData, scopes, ctx.errors) : {};
      const frame = (made && typeof made === "object" ? made : {}) as Scope;
      // Opened: every disclosure a reader can open (`{ whole: false }`, `{ open:
      // false }`) is open, as if each "Read more" had been pressed.
      if (ctx.opened && !call) for (const k of Object.keys(frame)) if (frame[k] === false) frame[k] = true;
      s = [...scopes, frame];
    }
    if (n.tag === "template") {
      const cond = attr(n, "x-if");
      const loop = attr(n, "x-for");
      if (cond !== undefined) { if (evaluate(cond, s, ctx.errors)) out += ` ${render(n.kids, s, ctx)} `; continue; }
      if (loop !== undefined) {
        const m = loop.match(/^\s*(?:\(\s*([\w$]+)\s*(?:,\s*([\w$]+)\s*)?\)|([\w$]+))\s+(?:in|of)\s+([\s\S]+)$/);
        if (!m) { ctx.errors.push(`x-for: ${loop}`); continue; }
        const item = m[1] ?? m[3]!;
        const index = m[2];
        let list = evaluate(m[4]!, s, ctx.errors);
        if (typeof list === "number") list = Array.from({ length: list }, (_v, k) => k + 1);
        if (!Array.isArray(list)) list = list && typeof list === "object" ? Object.values(list) : [];
        (list as unknown[]).forEach((v, k) => {
          const frame: Scope = { [item]: v };
          if (index) frame[index] = k;
          out += ` ${render(n.kids, [...s, frame], ctx)} `;
        });
        continue;
      }
      continue; // an inert template (a part's definition, a clone source)
    }
    const part = n.attrs.find(([k]) => k.startsWith("x-part:"));
    if (part) {
      const def = ctx.parts.get(part[0].slice("x-part:".length));
      if (!def) { ctx.errors.push(`no part ${part[0]}`); continue; }
      const it = evaluate(part[1] || "null", s, ctx.errors);
      out += ` ${render(def, [...s, { it }], ctx)} `;
      continue;
    }
    const xText = attr(n, "x-text");
    const xHtml = attr(n, "x-html");
    if (xText !== undefined) out += ` ${textOf(evaluate(xText, s, ctx.errors))} `;
    else if (xHtml !== undefined) out += ` ${stripTags(textOf(evaluate(xHtml, s, ctx.errors)))} `;
    else out += ` ${render(n.kids, s, ctx)} `;
  }
  return out;
}

// ── the tree's own components ─────────────────────────────────────────────
function captureFactories(...registrars: Array<(a: unknown) => void>): Record<string, () => Scope> {
  const registry: Record<string, () => Scope> = {};
  const stub = new Proxy({}, {
    get: (_t, prop) => prop === "data" ? (name: string, factory: () => Scope) => { registry[name] = factory; } : () => {},
  });
  for (const register of registrars) register(stub);
  return registry;
}
let factories: Record<string, () => Scope> = {};
let parts = new Map<string, Node[]>();
let loaders: { camelSession: (r: unknown) => unknown; loadSessionJudgements: (id: string) => Promise<unknown[] | null> };
beforeAll(async () => {
  const sv = await import(join(JS, "alpine/static-views.js"));
  const admin = await import(join(JS, "alpine/views/admin/swarm-session.js"));
  const judgements = await import(join(JS, "lib/judgements.js"));
  factories = captureFactories(sv.registerStaticViews, admin.registerAdminSwarmSession);
  loaders = { camelSession: sv.camelSession, loadSessionJudgements: judgements.loadSessionJudgements };
  // The shared parts (views/_parts.html) and their $parts helpers, on a tree
  // that has them (web 0.6.0); web 0.5.x has none.
  const partsFile = join(VIEWS, "_parts.html");
  if (existsSync(partsFile)) {
    for (const n of parse(readFileSync(partsFile, "utf8"))) {
      const name = attr(n, "data-part");
      if (name && "tag" in n) parts.set(name, n.kids);
    }
    const lib = join(JS, "lib/parts.js");
    if (existsSync(lib)) { const m = await import(lib); if (m.partHelpers) MAGICS.$parts = m.partHelpers; }
  }
});

// The page as it first paints, then with every disclosure opened; both are
// returned as one text, since a reader sees each.
function renderView(file: string, component: string, instance: Scope): { text: string; errors: string[] } {
  const tree = parse(readFileSync(join(VIEWS, file), "utf8"));
  const host = find(tree, (n) => [component, `${component}()`].includes((attr(n, "x-data") ?? "").trim()));
  if (!host || !("tag" in host)) throw new Error(`${file} has no x-data="${component}"`);
  const errors: string[] = [];
  const text = [false, true]
    .map((opened) => render(host.kids, [instance], { parts, factories, errors, opened }))
    .join(" \n ")
    .replace(/\s+/g, " ")
    .trim();
  return { text, errors };
}
function expectReadable(text: string, words: string[]) {
  expect(text).not.toContain("[object Object]");
  for (const w of words) expect(text).toContain(w);
}

// ── the pages ────────────────────────────────────────────────────────────
async function judgementPage(concerns: unknown[]) {
  serve([[new RegExp(`^/api/swarm/judgements/${JUDGEMENT_ID}$`), () => apiJudgement(concerns)]]);
  (G.location as Record<string, string>).pathname = `/swarm/judgements/${JUDGEMENT_ID}`;
  const c = factories.swarmJudgement!();
  await (c.init as () => Promise<void>).call(c);
  expect(c.judgement).toBeTruthy();
  return renderView("swarm/judgement.html", "swarmJudgement", c);
}

async function sessionPage(concerns: unknown[]) {
  serve([[new RegExp(`^/api/swarm/sessions/${SESSION_ID}/judgements$`), () => ({ judgements: [apiJudgement(concerns)] })]]);
  const c = factories.swarmSessionDetail!();
  // The session as the api serves it, through the tree's own reader, and its
  // judgements through the tree's own loader: the page's init() also reads
  // the brief, the subject and the neighbours, none of which a concern needs.
  c.session = loaders.camelSession(apiSession(concerns));
  c.judgements = (await loaders.loadSessionJudgements(SESSION_ID)) ?? [];
  c.source = "api";
  c.loading = false;
  expect((c.judgements as unknown[]).length).toBe(1);
  return renderView("swarm/session.html", "swarmSessionDetail", c);
}

async function adminSessionPage(concerns: unknown[]) {
  serve([[new RegExp(`^/api/swarm/admin/sessions/${SESSION_ID}/judgements$`), () => adminJudgements(concerns)]]);
  const c = factories.adminSwarmSession!();
  c.sessionId = SESSION_ID;
  c._token = () => "admin-token";
  await (c.loadJudgements as () => Promise<void>).call(c);
  expect((c.judgements as unknown[]).length).toBe(1);
  c.authed = true;
  c.loading = false;
  c.session = { id: SESSION_ID, date: "2026-12-10", subjectId: "model-portfolio", state: "published", roster: [] };
  return renderView("admin/swarm-session.html", "adminSwarmSession", c);
}

for (const shape of Object.keys(SHAPES)) {
  describe(`${SHAPES[shape]!.label}: no page renders [object Object] (issue 1860)`, () => {
    test("the judgement page lists each concern in words", async () => {
      expectReadable((await judgementPage(SHAPES[shape]!.concerns)).text, CONCERN_WORDS);
    });
    test("the judgement page gives a lone concern as the hold's reason", async () => {
      expectReadable((await judgementPage(single(shape))).text, CONCERN_WORDS.slice(0, 1));
    });
    test("the session page shows the judge's concerns in words", async () => {
      expectReadable((await sessionPage(SHAPES[shape]!.concerns)).text, CONCERN_WORDS);
    });
    test("the session page gives a lone concern in words", async () => {
      expectReadable((await sessionPage(single(shape))).text, CONCERN_WORDS.slice(0, 1));
    });
    test("the admin session page lists each concern in words", async () => {
      expectReadable((await adminSessionPage(SHAPES[shape]!.concerns)).text, CONCERN_WORDS);
    });
  });
}
