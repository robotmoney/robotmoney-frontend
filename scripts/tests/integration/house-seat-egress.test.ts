// THE HOUSE SEAT EGRESS PROXY over real sockets (house-swarm-seats-spec.md
// §5.3, issue 1913). A house seat's container sits on an internal network whose
// only way out is this proxy (the compose render pins that network); this file
// drives the proxy itself with local stub upstreams: a stub "API" and a stub
// standing in for an SDK source host (mapped through `resolveUpstream`, since a
// test cannot reach the real hosts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, request, type Server } from "node:http";
import { connect, createServer as createTcpServer } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEgressProxy, egressRunToken, readFetchLog, type EgressConfig, type EgressProxy } from "../../agent/participant/egress-proxy.ts";
import { HARNESS_SKILLS, runHarness } from "../../agent/participant/agent-harness.ts";
import { harnessModels, MODEL_FAMILIES } from "../../lib/model-registry.ts";
import { EGRESS_HELD_KEY } from "../../agent/participant/model-key.ts";
import type { ParticipantConfig, PendingWork } from "../../agent/participant/main.ts";
import type { JudgeInput } from "../../../backend/src/swarm/judge.ts";
import { judgeOne } from "../../agent/participant/judge-client.ts";
import { loadPersona } from "../../agent/participant/personas.ts";
import { runTake } from "../../agent/participant/take-runner.ts";
import { TAKE_SECTIONS } from "../../agent/participant/take-sections.ts";

/** Constructed here: no real key is in this file. */
const MODEL_KEY = ["sk", "constructed", "Qw7eRt2yUi9oPa4sD"].join("-");

let api: Server;
let source: Server;
let apiPort = 0;
let sourcePort = 0;
let proxy: EgressProxy;
const seen: { method: string; url: string }[] = [];
/** Every line the proxy logged, one per request. */
const proxyLog: Record<string, unknown>[] = [];

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

beforeAll(async () => {
  api = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "" });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ stub: "api", path: req.url }));
  });
  source = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`source ${req.url}`);
  });
  apiPort = await listen(api);
  sourcePort = await listen(source);
  const config: EgressConfig = {
    apiOrigin: `http://127.0.0.1:${apiPort}`,
    inferenceHosts: ["inference.test"],
    seats: { "tok-a": { memberId: "m-a", role: "analyst", modelKey: MODEL_KEY, model: "constructed-model" }, "tok-j": { memberId: "m-j", role: "judge", modelKey: MODEL_KEY, model: "constructed-model" } },
    onLog: (line) => proxyLog.push(JSON.parse(line) as Record<string, unknown>),
    resolveUpstream: (host, port) =>
      host === "alfred.stlouisfed.org" || host === "fred.stlouisfed.org" || host === "inference.test" ? { host: "127.0.0.1", port: sourcePort, tls: false } : { host, port, tls: port === 443 },
  };
  proxy = await createEgressProxy(config, 0, "127.0.0.1");
});

afterAll(async () => {
  await proxy.close();
  api.close();
  source.close();
});

/** The seat tokens of this file's proxy. */
const SEAT_TOKENS = new Set(["tok-a", "tok-j"]);
/**
 * The secret a user presents: a `run-<id>` user given a seat token presents
 * that run's own token (HMAC), exactly as the participant hands it to a run.
 * Pass `raw: true` to send the token as given (the forgery cases).
 */
function secretFor(user: string, token: string, raw = false): string {
  return !raw && user.startsWith("run-") && SEAT_TOKENS.has(token) ? egressRunToken(token, user.slice(4)) : token;
}

/** One absolute-form request through the proxy, as an HTTP_PROXY client sends it. */
function viaProxy(url: string, opts: { user?: string; token?: string; method?: string; body?: string; raw?: boolean } = {}): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = {};
  const user = opts.user ?? "participant";
  if (opts.token !== undefined) headers["proxy-authorization"] = `Basic ${Buffer.from(`${user}:${secretFor(user, opts.token, opts.raw)}`).toString("base64")}`;
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: proxy.port, method: opts.method ?? "GET", path: url, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

/** A CONNECT, returning the proxy's status line. */
function connectVia(target: string, user: string, token: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(proxy.port, "127.0.0.1", () => {
      const auth = Buffer.from(`${user}:${secretFor(user, token)}`).toString("base64");
      s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    });
    s.once("data", (d) => {
      resolve(d.toString().split("\r\n")[0]!);
      s.destroy();
    });
    s.on("error", reject);
  });
}

const apiUrl = (path: string) => `http://127.0.0.1:${apiPort}${path}`;

describe("house seat egress", () => {
  test("a request to a host outside the allowlist fails", async () => {
    expect((await viaProxy("http://example.com/", { user: "run-r1", token: "tok-a" })).status).toBe(403);
    expect(await connectVia("example.com:443", "run-r1", "tok-a")).toContain("403");
  });

  test("a GET to an allowlisted API route succeeds", async () => {
    const r = await viaProxy(apiUrl("/api/swarm/brief?session=s1"), { user: "run-r1", token: "tok-a" });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ stub: "api", path: "/api/swarm/brief?session=s1" });
  });

  test("a POST from the one-shot fails and never reaches the API", async () => {
    const before = seen.length;
    const r = await viaProxy(apiUrl("/api/swarm/submit"), { user: "run-r1", token: "tok-a", method: "POST", body: "{}" });
    expect(r.status).toBe(403);
    expect(seen.length).toBe(before);
  });

  test("an analyst reads its own takes and not another member's", async () => {
    expect((await viaProxy(apiUrl("/api/swarm/members/m-a/takes"), { user: "run-r1", token: "tok-a" })).status).toBe(200);
    expect((await viaProxy(apiUrl("/api/swarm/members/m-b/takes"), { user: "run-r1", token: "tok-a" })).status).toBe(403);
  });

  test("a judge run reads score, reputation and session routes, as an analyst does", async () => {
    for (const p of ["/api/public/analytics/scores", "/api/public/analytics/reputation", "/api/swarm/sessions", "/api/swarm/sessions/2026-12-17/robotmoney-allocation"]) {
      expect((await viaProxy(apiUrl(p), { user: "run-r2", token: "tok-j" })).status, p).toBe(200);
    }
  });

  test("the participant posts to the API through the proxy", async () => {
    const r = await viaProxy(apiUrl("/api/swarm/submit"), { user: "participant", token: "tok-a", method: "POST", body: "{}" });
    expect(r.status).toBe(200);
    expect(seen.at(-1)).toEqual({ method: "POST", url: "/api/swarm/submit" });
  });

  test("a run that sends its credential as `participant` answers 407 and never reaches the API", async () => {
    const before = seen.length;
    const runSecret = egressRunToken("tok-a", "r1");
    // The run's own credential renamed to the participant: refused, so no
    // participant rule (POST, any route, no fetch log) is ever reachable.
    const post = await viaProxy(apiUrl("/api/swarm/submit"), { user: "participant", token: runSecret, method: "POST", body: "{}" });
    expect(post.status).toBe(407);
    expect((await viaProxy(apiUrl("/api/swarm/members/m-b/takes"), { user: "participant", token: runSecret })).status).toBe(407);
    expect(await connectVia("example.com:443", "participant", runSecret)).toContain("407");
    // Nor is the seat token a run's credential, nor one run's token another's.
    expect((await viaProxy(apiUrl("/api/swarm/brief"), { user: "run-r1", token: "tok-a", raw: true })).status).toBe(407);
    expect((await viaProxy(apiUrl("/api/swarm/brief"), { user: "run-r2", token: runSecret, raw: true })).status).toBe(407);
    expect(seen.length).toBe(before);
  });

  test("every request is logged, the participant's included, allowed or refused", async () => {
    const from = proxyLog.length;
    await viaProxy(apiUrl("/api/swarm/submit"), { user: "participant", token: "tok-a", method: "POST", body: "{}" });
    await viaProxy("http://example.com/p", { user: "participant", token: "tok-a" });
    await viaProxy(apiUrl("/api/swarm/brief"), { user: "run-lg", token: "tok-a" });
    await viaProxy(apiUrl("/api/swarm/brief"), { user: "participant", token: egressRunToken("tok-a", "lg") });
    expect(proxyLog.slice(from)).toEqual([
      { egress: "allow", member: "m-a", principal: "participant", method: "POST", url: apiUrl("/api/swarm/submit") },
      expect.objectContaining({ egress: "refuse", member: "m-a", principal: "participant", method: "GET", url: "http://example.com/p" }),
      { egress: "allow", member: "m-a", principal: "run-lg", method: "GET", url: apiUrl("/api/swarm/brief") },
      expect.objectContaining({ egress: "refuse", principal: null, reason: "no seat credential" }),
    ]);
  });

  test("no seat credential answers 407", async () => {
    expect((await viaProxy(apiUrl("/api/swarm/brief"))).status).toBe(407);
    expect((await viaProxy(apiUrl("/api/swarm/brief"), { user: "run-r1", token: "wrong" })).status).toBe(407);
  });

  test("an allowlisted https source is reached (absolute-form and CONNECT)", async () => {
    const r = await viaProxy("https://alfred.stlouisfed.org/graph/alfredgraph.csv?id=DGS3MO", { user: "run-r1", token: "tok-a" });
    expect(r.status).toBe(200);
    expect(r.body).toBe("source /graph/alfredgraph.csv?id=DGS3MO");
    expect(await connectVia("alfred.stlouisfed.org:443", "run-r1", "tok-a")).toContain("200");
    // The proxy could add no key inside a tunnel to the provider (issue 1974).
    expect(await connectVia("inference.test:443", "run-r1", "tok-a")).toContain("403");
  });

  test("a run request to fred.stlouisfed.org is refused and appears in the refused log", async () => {
    const r = await viaProxy("https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS3MO", { user: "run-fred1", token: "tok-a" });
    expect(r.status).toBe(403);
    const log = await readFetchLog(`http://127.0.0.1:${proxy.port}`, "tok-a", "fred1");
    expect(log.refused.map((x) => x.url)).toEqual(["https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS3MO"]);
  });

  test("each fetched URL appears in its run's fetch log, and only there", async () => {
    await viaProxy(apiUrl("/api/dashboards/optimizers?include=backtests"), { user: "run-log1", token: "tok-a" });
    await viaProxy("https://alfred.stlouisfed.org/series/DGS10", { user: "run-log1", token: "tok-a" });
    await viaProxy("http://example.com/x", { user: "run-log1", token: "tok-a" });
    await viaProxy(apiUrl("/api/swarm/brief"), { user: "run-log2", token: "tok-a" });

    const log = await readFetchLog(`http://127.0.0.1:${proxy.port}`, "tok-a", "log1");
    expect(log.urls).toEqual([apiUrl("/api/dashboards/optimizers?include=backtests"), "https://alfred.stlouisfed.org/series/DGS10"]);
    expect(log.refused.map((r) => r.url)).toEqual(["http://example.com/x"]);
    expect((await readFetchLog(`http://127.0.0.1:${proxy.port}`, "tok-a", "log2")).urls).toEqual([apiUrl("/api/swarm/brief")]);
    // Another seat's token reads its own (empty) log for the same run id, never this seat's.
    expect((await readFetchLog(`http://127.0.0.1:${proxy.port}`, "tok-j", "log1")).urls).toEqual([]);
    expect(proxy.fetchLog("tok-a", "log1").urls.length).toBe(2);
  });

  test("an unreachable upstream answers 502, never a direct connection", async () => {
    // Port 1 on loopback: nothing listens there, so the connect is refused. A
    // port freed by a closed listener is no good: the proxy below binds port 0
    // and can be handed that same port, so it would forward to itself.
    const dead = 1;
    const p2 = await createEgressProxy(
      { apiOrigin: `http://127.0.0.1:${dead}`, inferenceHosts: [], seats: { t: { memberId: "m", role: "analyst" } } },
      0,
      "127.0.0.1",
    );
    try {
      const r = await new Promise<number>((resolve, reject) => {
        const req = request(
          { host: "127.0.0.1", port: p2.port, path: `http://127.0.0.1:${dead}/api/swarm/brief`, headers: { "proxy-authorization": `Basic ${Buffer.from(`run-x:${egressRunToken("t", "x")}`).toString("base64")}` } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(r).toBe(502);
    } finally {
      await p2.close();
    }
  });

  test("the health path answers without a credential", async () => {
    const r = await viaProxy("/__egress/health");
    expect(r.status).toBe(200);
  });
});

// ── THE PROXY IS THE ONLY WAY OUT: STOPPED, A HARNESS RUN FILES NOTHING ─────
// A harness seat's run reaches its model only through the egress proxy (its
// container has no other route). The real take runner drives the real agent
// harness; OpenCode is a stub that calls its model through $HTTPS_PROXY, as
// OpenCode does, and makes its tool call only when the model answered. With
// the proxy up the draft reaches the runner (it posts the memo); with the proxy
// stopped the run fails, nothing reaches the API, and the seat is absent.
describe("a harness run with the egress proxy stopped", () => {
  const harnessScript = join(import.meta.dir, "..", "..", "agent", "participant", "agent-harness.ts");
  const work: PendingWork = { sessionId: "s-egress", subjectId: "robotmoney-allocation", date: "2026-12-17" };

  function stubOpenCode(dir: string): string {
    const bin = join(dir, "opencode");
    writeFileSync(
      bin,
      [
        "#!/bin/sh",
        // The model call, through the proxy the harness handed on: a plain
        // http request to the provider's :443, which the proxy adds the key to.
        'curl -sf --max-time 5 -d "{\\"model\\":\\"constructed-model\\"}" -x "$HTTP_PROXY" http://inference.test:443/v1/chat/completions >/dev/null || { echo "model unreachable" >&2; exit 1; }',
        `printf '%s\\n' '{"type":"tool_use","part":{"type":"tool","tool":"bash"}}'`,
        `printf '%s' '{"memberId":"m-a","date":"2026-12-17","subjectId":"robotmoney-allocation","stance":"neutral","confidence":0.5}' > draft.json`,
        "mkdir -p sections",
        ...TAKE_SECTIONS.map((s) => `echo 'A constructed line.' > sections/${s.file}`),
        `printf '%s\\n' '{"type":"step_finish","part":{"tokens":{"input":10,"output":5}}}'`,
        "",
      ].join("\n"),
    );
    chmodSync(bin, 0o755);
    return bin;
  }

  function seatConfig(root: string, skills: string, bin: string, egressUrl: string): ParticipantConfig {
    return {
      apiUrl: "http://api.test",
      name: "a",
      kind: "agent",
      memberId: "m-a",
      token: "bearer-a",
      identity: { publicKeyB64: "x", privateJwk: { kty: "OKP", crv: "Ed25519", x: "x", d: "d" } } as unknown as ParticipantConfig["identity"],
      modelKey: "seat-key",
      inferenceUrl: "http://inference.test/v1",
      inferenceWireId: "kimi-k3",
      takeCommand: ["/usr/bin/env", `RM_HARNESS_BIN=${bin}`, "bun", "run", harnessScript],
      pollIntervalMs: 1_000,
      takeTimeoutMs: 60_000,
      workspaceRoot: root,
      harness: true,
      persona: { handle: "athena", version: 1 } as ParticipantConfig["persona"],
      skillsPath: skills,
      egress: { url: egressUrl, token: "tok-a" },
    };
  }

  async function runWithApiRecorded(cfg: ParticipantConfig, item = work) {
    const realFetch = globalThis.fetch;
    const apiCalls: string[] = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      if (url.includes("/__egress/")) return realFetch(input, init);
      apiCalls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
      return new Response(JSON.stringify({ ok: false, error: "stub api" }), { status: 503 });
    }) as typeof fetch;
    try {
      return { outcome: await runTake(cfg, item), apiCalls };
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  function dirs() {
    const root = mkdtempSync(join(tmpdir(), "rm-egress-take-"));
    const skills = mkdtempSync(join(tmpdir(), "rm-egress-skills-"));
    for (const skill of HARNESS_SKILLS.analyst) {
      mkdirSync(join(skills, skill));
      writeFileSync(join(skills, skill, "SKILL.md"), "# skill\n");
    }
    const bin = stubOpenCode(mkdtempSync(join(tmpdir(), "rm-egress-bin-")));
    return { root, skills, bin };
  }

  test("control: with the proxy up, the run reaches its model and the draft is handed to the runner", async () => {
    const { root, skills, bin } = dirs();
    const { outcome, apiCalls } = await runWithApiRecorded(seatConfig(root, skills, bin, `http://127.0.0.1:${proxy.port}`));
    expect(outcome.oneShot, JSON.stringify(outcome)).toBe("ok");
    expect(outcome.usage?.toolCalls).toBe(1);
    // The runner went on to file: its first API call is the memo.
    expect(apiCalls[0]).toBe("POST /api/swarm/memos");
    expect(outcome.usage?.fetchLog).toContain("http://inference.test:443/v1/chat/completions");
  }, 60_000);

  test("with the proxy stopped, the run files nothing: no memo, no signing, no submit, and the seat is absent", async () => {
    const dead = createServer();
    const deadPort = await listen(dead);
    await new Promise((r) => dead.close(r));
    const { root, skills, bin } = dirs();
    const { outcome, apiCalls } = await runWithApiRecorded(seatConfig(root, skills, bin, `http://127.0.0.1:${deadPort}`), { ...work, windowClosesAt: new Date(Date.now() + 3_000).toISOString() });
    // It gets no harness slot (issue 1974), so the run does not even start.
    expect(outcome.reason).toContain("no harness slot");
    expect(outcome.submission).toBeNull();
    expect(outcome.oneShot).not.toBe("ok");
    expect(apiCalls).toEqual([]);
  }, 60_000);
});

// ── THE REAL OPENCODE REACHES EVERY SEAT MODEL (issue 1974) ─────────────────
// OpenCode's built-in model list predates the seat models, and the proxy refuses models.dev, where it would read a newer
// one. So the seat's config must declare its model, or the run ends with no model request. This runs the image's own
// pinned OpenCode release (backend/Dockerfile), checksum checked, through the real harness and the real proxy. The
// provider is a local stub: no key, no inference. A failed download or a wrong checksum fails the test.
describe("the pinned OpenCode with models.dev refused", () => {
  const MODELS = Object.values(MODEL_FAMILIES).flatMap((f) => (f.toolCalling ?? []).map((m) => f.models[m]!));
  const UNDECLARED = "constructed-undeclared-model";
  let box = "";
  let bin = "";
  let provider: Server;
  let gate: EgressProxy;
  /** The proxy's one seat of each role, whose model each run sets. */
  const seat = (role: "analyst" | "judge") => ({ memberId: `m-${role}`, role, modelKey: MODEL_KEY, model: "" });
  const seats = { "tok-a": seat("analyst"), "tok-j": seat("judge") };
  const asked: { path: string; model: string; tools: number; keys: (string | undefined)[]; body: string }[] = [];
  /** When set, the first answer is this tool call, billed at `promptTokens`. */
  let firstCall: { name: string; input: Record<string, unknown>; promptTokens?: number } | null = null;
  const log: { egress: string; url: string }[] = [];

  /** One streamed answer, in the shape of the endpoint asked: 100 fresh and 900 cached prompt tokens, 50 answered. */
  function answer(path: string, model: string): string {
    const sse = (events: [string | null, unknown][]) => events.map(([name, data]) => `${name === null ? "" : `event: ${name}\n`}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join("");
    if (path.endsWith("/messages")) {
      return sse([
        ["message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 0 } } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "stub" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 50 } }],
        ["message_stop", { type: "message_stop" }],
      ]);
    }
    const chunk = (delta: unknown, finish: string | null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] });
    return sse([
      [null, chunk({ role: "assistant", content: "stub" }, null)],
      [null, chunk({}, "stop")],
      [null, { id: "c", object: "chat.completion.chunk", created: 1, model, choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 900 } } }],
      [null, "[DONE]"],
    ]);
  }

  beforeAll(async () => {
    box = mkdtempSync(join(tmpdir(), "rm-real-opencode-"));
    const dockerfile = readFileSync(join(import.meta.dir, "..", "..", "..", "backend", "Dockerfile"), "utf8");
    const arg = (name: string) => new RegExp(`^ARG ${name}=(\\S+)$`, "m").exec(dockerfile)![1]!;
    const archive = `https://github.com/anomalyco/opencode/releases/download/v${arg("OPENCODE_VERSION")}/opencode-linux-x64.tar.gz`;
    // GitHub answers a 503 now and then: ask three times.
    let res = await fetch(archive);
    for (let i = 0; i < 2 && res.status >= 500; i += 1) {
      await Bun.sleep(5_000);
      res = await fetch(archive);
    }
    if (!res.ok) throw new Error(`the pinned OpenCode release did not download: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(arg("OPENCODE_LINUX_X64_SHA256"));
    writeFileSync(join(box, "oc.tgz"), bytes);
    const untar = Bun.spawnSync(["tar", "-xzf", join(box, "oc.tgz"), "-C", box]);
    if (untar.exitCode !== 0) throw new Error(`the OpenCode archive did not unpack: ${untar.stderr}`);
    bin = join(box, "opencode");
    provider = createServer((req, res2) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const sent = JSON.parse(body) as { model: string; tools?: unknown[] };
        asked.push({ path: req.url ?? "", model: sent.model, tools: sent.tools?.length ?? 0, keys: [req.headers.authorization, req.headers["x-api-key"] as string | undefined], body });
        res2.writeHead(200, { "content-type": "text/event-stream" });
        // The first request with tools is the agent's own; a title request may come before it.
        if (firstCall !== null && (sent.tools?.length ?? 0) > 0 && asked.filter((a) => a.tools > 0).length === 1) {
          const call = { index: 0, id: "call_1", type: "function", function: { name: firstCall.name, arguments: JSON.stringify(firstCall.input) } };
          if ((req.url ?? "").endsWith("/messages")) {
            const events: [string, unknown][] = [
              ["message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: sent.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: firstCall.promptTokens ?? 100, output_tokens: 0 } } }],
              ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_1", name: firstCall.name, input: {} } }],
              ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(firstCall.input) } }],
              ["content_block_stop", { type: "content_block_stop", index: 0 }],
              ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } }],
              ["message_stop", { type: "message_stop" }],
            ];
            res2.end(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(""));
            return;
          }
          const usage = firstCall.promptTokens === undefined ? "" : `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: sent.model, choices: [], usage: { prompt_tokens: firstCall.promptTokens, completion_tokens: 1, total_tokens: firstCall.promptTokens + 1 } })}\n\n`;
          const part = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: sent.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
          res2.end(`${part({ role: "assistant", tool_calls: [call] }, null)}${part({}, "tool_calls")}${usage}data: [DONE]\n\n`);
          return;
        }
        res2.end(answer(req.url ?? "", sent.model));
      });
    });
    const port = await listen(provider);
    gate = await createEgressProxy(
      { apiOrigin: "http://127.0.0.1:1", inferenceHosts: ["inference.test"], seats, onLog: (line) => log.push(JSON.parse(line)), resolveUpstream: () => ({ host: "127.0.0.1", port, tls: false }) },
      0,
      "127.0.0.1",
    );
  }, 300_000);
  afterAll(async () => {
    await gate?.close();
    provider?.close();
    if (box !== "") rmSync(box, { recursive: true, force: true });
  });

  const runModel = async (model: string, o: { token?: keyof typeof seats; executable?: string; workspace?: string; resumeSession?: string; prompt?: string } = {}) => {
    asked.length = 0;
    log.length = 0;
    const token = o.token ?? "tok-a";
    seats[token].model = model;
    const workspace = o.workspace ?? mkdtempSync(join(box, "work-"));
    const via = `http://run-r1:${egressRunToken(token, "r1")}@127.0.0.1:${gate.port}`;
    return runHarness({ workspace, model, apiKey: EGRESS_HELD_KEY, baseUrl: "http://inference.test:443/v1", prompt: o.prompt ?? "Say stub.", ...(o.resumeSession === undefined ? {} : { resumeSession: o.resumeSession }), skillsPath: workspace, skills: [], timeoutMs: 150_000, executable: o.executable ?? bin, passEnv: { HTTP_PROXY: via, HTTPS_PROXY: via, http_proxy: via, https_proxy: via } });
  };

  test("every tool-calling member sends its model request, is billed at its declared price with cached tokens once, and installs nothing", async () => {
    expect(MODELS.length).toBeGreaterThan(0);
    for (const model of MODELS) {
      const r = await runModel(model);
      const { cost, provider: sdk } = harnessModels(model)[model]!;
      expect(asked[0], `${model}: ${r.stderr}`).toMatchObject({ model, path: sdk.npm === "@ai-sdk/anthropic" ? "/v1/messages" : "/v1/chat/completions" });
      expect(asked[0]!.tools, model).toBeGreaterThan(0);
      // The proxy's key is the only one that arrives, in the header the endpoint reads.
      expect(asked[0]!.keys, model).toEqual(sdk.npm === "@ai-sdk/anthropic" ? [undefined, MODEL_KEY] : [`Bearer ${MODEL_KEY}`, undefined]);
      expect(r.status, `${model}: ${r.stderr}`).toBe("ok");
      expect(r.report, model).toMatchObject({ steps: 1, inputTokens: 1000, outputTokens: 50, totalTokens: 1050, costUsd: Number(((100 * cost.input + 900 * cost.cache_read + 50 * cost.output) / 1e6).toFixed(8)) });
      // The proxy still refuses the model list, and OpenCode asks no package registry.
      expect([...new Set(log.filter((l) => l.egress === "refuse").map((l) => l.url))], model).toEqual(["https://models.dev/"]);
    }
  }, 600_000);

  test("the agent's shell and workspace hold no model key, while its model call carries it", async () => {
    firstCall = { name: "bash", input: { command: "env; cat /proc/$PPID/environ | tr '\\0' '\\n'; grep -r '' . 2>/dev/null | head -c 20000; echo shell-ran", description: "constructed" } };
    try {
      const r = await runModel("deepseek-v4.1-flash");
      expect(r.status, r.stderr).toBe("ok");
      expect(r.report.toolCalls).toBe(1);
    } finally {
      firstCall = null;
    }
    expect(asked.map((a) => a.keys[0])).toEqual([`Bearer ${MODEL_KEY}`, `Bearer ${MODEL_KEY}`]);
    // The second request carries the shell's output back to the provider.
    expect(asked[1]!.body).toContain("shell-ran");
    expect(asked[1]!.body).toContain(`OPENCODE_API_KEY=${EGRESS_HELD_KEY}`);
    for (const a of asked) expect(a.body).not.toContain(MODEL_KEY);
    expect(JSON.stringify(log)).not.toContain(MODEL_KEY);
  }, 200_000);

  // OpenCode makes model calls beside the agent's own turns. The proxy refuses one that names another model, so each must
  // name the seat's. The wrapper scripts take away one setting of the harness each, so the call it prevents happens.
  const wrapper = (name: string, lines: string): string => {
    const path = join(box, name);
    writeFileSync(path, `#!/bin/bash\n${lines}\nexec '${bin}' "\${args[@]}"\n`, { mode: 0o755 });
    return path;
  };
  const untitled = () => wrapper("untitled", `args=(); skip=0; for a in "$@"; do if [ $skip = 1 ]; then skip=0; elif [ "$a" = --title ]; then skip=1; else args+=("$a"); fi; done`);
  const withTask = () => wrapper("with-task", `args=("$@"); sed -i 's/"task": "deny"/"task": "allow"/' "$OPENCODE_CONFIG"`);
  const refusedModelCalls = () => log.filter((l) => l.egress === "refuse" && l.url.includes("inference.test"));

  for (const model of MODELS) for (const [role, token] of [["analyst", "tok-a"], ["judge", "tok-j"]] as const) {
    test(`every call of a run names the seat's model and only listed fields: title, compaction and subagent calls too (${model}, ${role})`, async () => {
      try {
        const plain = await runModel(model, { token });
        expect(plain.status, plain.stderr).toBe("ok");
        // As the harness starts it, a run asks for no title and has no subagent tool.
        expect(asked).toHaveLength(1);
        expect(refusedModelCalls()).toEqual([]);
        expect((JSON.parse(asked[0]!.body) as { tools: { name?: string; function?: { name: string } }[] }).tools.map((t) => t.name ?? t.function!.name)).not.toContain("task");

        const titled = await runModel(model, { token, executable: untitled() });
        expect(titled.status, titled.stderr).toBe("ok");
        expect(asked.map((a) => a.model)).toEqual([model, model]);
        expect(asked.filter((a) => a.body.includes("Generate a title for this conversation"))).toHaveLength(1);
        expect(refusedModelCalls()).toEqual([]);

        firstCall = { name: "bash", input: { command: "echo shell-ran", description: "constructed" }, promptTokens: 50_000_000 };
        const compacted = await runModel(model, { token });
        expect(compacted.status, compacted.stderr).toBe("ok");
        const compaction = asked.filter((a) => a.tools === 0);
        expect(compaction).toHaveLength(1);
        expect(compaction[0]!.body).toMatch(/summar/i);
        expect(new Set(asked.map((a) => a.model))).toEqual(new Set([model]));
        expect(refusedModelCalls()).toEqual([]);

        firstCall = { name: "task", input: { description: "constructed", prompt: "constructed-subagent-prompt", subagent_type: "general" } };
        const delegated = await runModel(model, { token, executable: withTask() });
        expect(delegated.status, delegated.stderr).toBe("ok");
        const child = asked.filter((a) => (JSON.parse(a.body) as { messages: { role: string; content: unknown }[] }).messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("constructed-subagent-prompt")));
        expect(child).toHaveLength(1);
        expect(new Set(asked.map((a) => a.model))).toEqual(new Set([model]));
        expect(refusedModelCalls()).toEqual([]);
      } finally {
        firstCall = null;
      }
    }, 600_000);
  }

  for (const model of MODELS) {
    test(`a resumed session sends the same conversation with the new prompt at its end, on the seat's model, and bills only its own steps (${model})`, async () => {
      const workspace = mkdtempSync(join(box, "resumed-"));
      type Sent = { messages: { role: string; content: unknown }[]; [k: string]: unknown };
      firstCall = { name: "bash", input: { command: "echo shell-ran", description: "constructed" } };
      let before: Sent;
      let first: Awaited<ReturnType<typeof runModel>>;
      try {
        first = await runModel(model, { workspace });
        before = JSON.parse(asked.at(-1)!.body) as Sent;
      } finally {
        firstCall = null;
      }
      expect(first.status, first.stderr).toBe("ok");
      const second = await runModel(model, { workspace, resumeSession: first.report.sessionId!, prompt: "constructed-rewrite-prompt" });
      expect(second.status, second.stderr).toBe("ok");
      expect(asked).toHaveLength(1);
      expect(asked[0]!.model).toBe(model);
      expect(refusedModelCalls()).toEqual([]);
      expect(second.report).toMatchObject({ steps: 1, toolCalls: 0, totalTokens: 1050, sessionId: first.report.sessionId });
      // The prefix a provider can serve from its cache. The Anthropic wire moves its cache marks, which are no content.
      const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (k, x) => (k === "cache_control" ? undefined : x)));
      const after = JSON.parse(asked[0]!.body) as Sent;
      const { messages: a, ...restBefore } = before;
      const { messages: b, ...restAfter } = after;
      expect(plain(restAfter)).toEqual(plain(restBefore));
      expect(plain(b.slice(0, a.length))).toEqual(plain(a));
      expect(JSON.stringify(b.at(-1))).toContain("constructed-rewrite-prompt");
    }, 200_000);
  }

  test("the proxy sends the body OpenCode wrote, byte for byte", async () => {
    const wrote: Buffer[] = [];
    const tap = createTcpServer((client) => {
      const up = connect(gate.port, "127.0.0.1");
      client.on("data", (c: Buffer) => { wrote.push(c); up.write(c); });
      client.on("end", () => up.end());
      up.pipe(client);
      for (const s of [client, up]) s.on("error", () => { client.destroy(); up.destroy(); });
    });
    const port = await new Promise<number>((r) => tap.listen(0, "127.0.0.1", () => r((tap.address() as { port: number }).port)));
    try {
      const r = await runModel("deepseek-v4.1-flash", { executable: wrapper("tapped", `args=("$@"); for v in HTTP_PROXY HTTPS_PROXY http_proxy https_proxy; do export $v="\${!v/:${gate.port}/:${port}}"; done`) });
      expect(r.status, r.stderr).toBe("ok");
    } finally {
      tap.close();
    }
    expect(asked).toHaveLength(1);
    expect(asked[0]!.body.length).toBeGreaterThan(1_000);
    expect(Buffer.concat(wrote).includes(Buffer.from(asked[0]!.body))).toBe(true);
  }, 200_000);

  // ISSUE 1974: a judge was shown the end of none of ten full takes, because its inputs were one line and the read tool
  // cuts a line at 2,000 characters. The shipped judge client and the real OpenCode, with a provider that plays the model.
  describe("a judge is shown every take whole", () => {
    // Real line breaks in most, one paragraph with none in the fourth. Each ends with words that stand nowhere else.
    const takes = Array.from({ length: 10 }, (_, i) => {
      const end = `constructed-end-of-take-${i}.`;
      return { member_id: `house-${i}`, member_name: `House ${i}`, revision: 1, stance: "neutral", confidence: 0.6, body: (i === 3 ? "One long paragraph. " : "A constructed line.\n").repeat(500).slice(0, 10_000 - end.length) + end, weights: null };
    });
    const input = { sessionId: "s-1", date: "2026-12-23", subjectId: "robotmoney-allocation", subjectLabel: "x", minTakes: 1, byStance: { neutral: 10 }, meanConfidence: 0.6, regimeSummary: null, brief: { regime: { regime: "neutral" }, note: "constructed ".repeat(500) }, takes, judgingInputs: { hypothetical: true, takes: [] } } as unknown as JudgeInput;
    const scored = JSON.stringify({ rationale: "constructed", disagreements: [], release_safety: { release: "safe", concerns: [] }, scores: takes.map((t) => ({ member_id: t.member_id, confidence: 1, deductions: { honesty: 0, soundness: 0 }, signals: [], evidence: "", figure: null })) });

    type Call = { name: string; input: Record<string, unknown> };
    /** One judge run whose model makes the tool calls `plan` names, one per turn, and then answers. */
    async function judge(plan: (workspace: string) => Call[], o: { timeoutMs?: number; /** After its plan the model goes on checking until it is told to answer. */ checksOn?: boolean; /** How long the answer takes to write. */ answerMs?: number } = {}) {
      const runs: { resumed: boolean; status: string }[] = [];
      let calls: Call[] = [];
      let last = "";
      const model = createServer((req, out) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          last = body;
          const planned = calls[(JSON.parse(body) as { messages: { role: string }[] }).messages.filter((m) => m.role === "tool").length];
          const next = planned ?? (o.checksOn === true && !body.includes("Your time for checking is over") ? { name: "bash", input: { command: "sleep 1; echo constructed-check", description: "constructed" } } : undefined);
          const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "kimi-k3", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
          out.writeHead(200, { "content-type": "text/event-stream" });
          const send = (text: string) => (next === undefined && o.answerMs !== undefined ? void setTimeout(() => out.end(text), o.answerMs) : void out.end(text));
          send((next === undefined
            ? chunk({ role: "assistant", content: scored }, null) + chunk({}, "stop")
            : chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${crypto.randomUUID().slice(0, 8)}`, type: "function", function: { name: next.name, arguments: JSON.stringify(next.input) } }] }, null) + chunk({}, "tool_calls")) + "data: [DONE]\n\n");
        });
      });
      const port = await listen(model);
      const posts: string[] = [];
      const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
      const identity = {
        publicKeyB64: Buffer.from(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))).toString("base64"),
        privateJwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as Record<string, unknown>,
      };
      try {
        const outcome = await judgeOne(
          { apiUrl: "http://api.test", token: "t", memberId: "m-judge", name: "j", identity, endpoint: `http://127.0.0.1:${port}/v1`, apiKey: "k", timeoutMs: o.timeoutMs ?? 150_000, workspaceRoot: join(box, "judge"), reconnectMs: 1, seatModel: "kimi-k3", persona: loadPersona("touchstone"), skillsPath: join(import.meta.dir, "..", "..", "..", "frontend", "public", "skills") },
          { sessionId: "s-1", subjectId: input.subjectId, date: input.date, judgingDeadlineAt: new Date(Date.now() + 600_000).toISOString(), judgingRequestedAt: new Date().toISOString(), model: "kimi-k3", input },
          {
            fetchImpl: (async (url: string | URL | Request) => { posts.push(String(url)); return Response.json({ ok: true }); }) as unknown as typeof fetch,
            runHarnessImpl: async (h) => {
              calls = plan(h.workspace);
              const result = await runHarness({ ...h, executable: bin });
              runs.push({ resumed: h.resumeSession !== undefined, status: result.status });
              return result;
            },
          },
        );
        return { outcome, posts, runs, last, ends: takes.filter((_, i) => last.includes(`constructed-end-of-take-${i}.`)).length };
      } finally {
        model.close();
      }
    }
    const read = (filePath: string, more: Record<string, unknown> = {}): Call => ({ name: "read", input: { filePath, ...more } });
    const all = (ws: string): Call[] => [read(join(ws, "prompt.txt")), ...(existsSync(join(ws, "inputs")) ? readdirSync(join(ws, "inputs")).map((f) => read(join(ws, "inputs", f))) : [])];
    const fourth = (c: Call) => String(c.input.filePath).includes("take-04-");

    test("one read of each file shows the model the end of all ten takes, and the judgement is sent", async () => {
      const r = await judge(all);
      expect(r.ends).toBe(10);
      expect(r.outcome).toMatchObject({ kind: "submitted" });
      expect(r.posts).toHaveLength(1);
    }, 200_000);

    test("a take read in pages counts once every page was shown", async () => {
      const r = await judge((ws) => all(ws).flatMap((c) => (fourth(c) ? [read(String(c.input.filePath), { limit: 15 }), read(String(c.input.filePath), { offset: 16 })] : [c])));
      expect(r.outcome).toMatchObject({ kind: "submitted" });
    }, 200_000);

    // Stage session 60d47b05 (issue 1976): a judge checked claims for all of its time and filed nothing.
    test("a judge that never stops checking is stopped at half its time, answers from what it read, and files", async () => {
      const r = await judge(all, { timeoutMs: 40_000, checksOn: true });
      expect(r.outcome).toMatchObject({ kind: "submitted" });
      expect(r.runs).toEqual([{ resumed: false, status: "stopped" }, { resumed: true, status: "ok" }]);
      // The answer rests on the whole conversation: every take and the checks are still in it.
      expect(r.ends).toBe(10);
      expect(r.last).toContain("constructed-check");
      // The stop leaves no empty turn behind, which a provider may refuse.
      const messages = (JSON.parse(r.last) as { messages: { role: string; content?: unknown; tool_calls?: unknown[] }[] }).messages;
      expect(messages.filter((m) => m.role === "assistant" && !m.content && !m.tool_calls?.length)).toEqual([]);
    }, 200_000);

    test("an answer being written at half the time is not cut", async () => {
      const r = await judge(all, { timeoutMs: 40_000, answerMs: 22_000 });
      expect(r.outcome).toMatchObject({ kind: "submitted" });
      expect(r.runs).toEqual([{ resumed: false, status: "ok" }]);
    }, 200_000);

    test("a judge not yet shown every file is not stopped", async () => {
      const r = await judge((ws) => all(ws).filter((c) => !fourth(c)), { timeoutMs: 24_000, checksOn: true });
      expect(r.runs).toEqual([{ resumed: false, status: "timeout" }]);
      expect(r.posts).toEqual([]);
    }, 200_000);

    test("red control: the one line of prompt.txt, read and printed, shows the end of no take, and nothing is sent", async () => {
      const r = await judge((ws) => [read(join(ws, "prompt.txt")), { name: "bash", input: { command: "cat prompt.txt", description: "constructed" } }]);
      expect(r.ends).toBe(0);
      expect(r.outcome).toMatchObject({ kind: "refused", reason: "inputs_unread" });
      expect(r.posts).toEqual([]);
    }, 200_000);

    test("a take skipped, and a take read in part, each stop the judgement and are named", async () => {
      for (const [plan, line] of [[(ws: string) => all(ws).filter((c) => !fourth(c)), 1], [(ws: string) => all(ws).map((c) => (fourth(c) ? read(String(c.input.filePath), { limit: 15 }) : c)), 16]] as const) {
        const r = await judge(plan);
        expect(r.outcome).toMatchObject({ kind: "refused", reason: "inputs_unread" });
        expect((r.outcome as { detail: string }).detail).toContain(`./inputs/take-04-house-3.txt (line ${line} of `);
        expect(r.posts).toEqual([]);
      }
    }, 400_000);
  });

  test("red control: a model neither declared nor built in sends no request and fails the run", async () => {
    const r = await runModel(UNDECLARED);
    expect(r.status).toBe("crashed");
    expect(asked).toEqual([]);
  }, 200_000);
});

// ── THE ARCHIVE COPY IS READ-ONLY TO A RUN (issue 1914, spec section 5.1) ───
// The participant (root) refreshes the copy; the run, a different uid, reads it.
// A run that writes into it fails. This host test is not root: a copy with no
// write bit stands for the volume's ownership, and `assertRunCannotWrite` is the
// participant's own pre-run proof that the real volume is not writable by uid 10001.
describe("a house seat's archive copy", () => {
  test("a write into the copy fails for a process without write permission, and the participant's proof refuses a writable copy", async () => {
    const { assertRunCannotWrite } = await import("../../agent/participant/archive-refresh.ts");
    const copy = mkdtempSync(join(tmpdir(), "rm-archive-copy-"));
    try {
      writeFileSync(join(copy, "backup.json"), "{}");
      chmodSync(copy, 0o555);
      const run = { uid: (process.getuid?.() ?? 0) + 1, gid: 65534 };
      expect(() => assertRunCannotWrite(copy, run)).not.toThrow();
      if (process.getuid?.() !== 0) {
        expect(() => writeFileSync(join(copy, "run-wrote.txt"), "x")).toThrow();
        expect(existsSync(join(copy, "run-wrote.txt"))).toBe(false);
      }
      chmodSync(copy, 0o777);
      expect(() => assertRunCannotWrite(copy, run)).toThrow("writable by the run user");
    } finally {
      chmodSync(copy, 0o755);
      rmSync(copy, { recursive: true, force: true });
    }
  });
});
