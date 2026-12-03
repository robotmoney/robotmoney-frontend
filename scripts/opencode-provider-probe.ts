#!/usr/bin/env bun
// CI provider probe (issue 1814). Diagnostic only: it ALWAYS exits 0.
//
// From the GitHub runner, against the Zen endpoint and model the swarm members
// use (AGENT_MODEL, default from scripts/lib/model-registry.ts), with the CI
// key (OPENCODE_API_KEY). Modes:
//
//   (default)        one minimal streamed chat completion.
//   --capture-replay the controlled comparison. The real member prompt runs
//                    through `opencode run` (OPENCODE_BIN, under
//                    OPENCODE_TIMEOUT_MS) with OpenCode's provider baseURL
//                    pointed at a local logging proxy that forwards to Zen. The
//                    proxy records OpenCode's EXACT request body and times the
//                    upstream stream. Then that exact body is replayed straight
//                    to Zen with curl. Same body, same key, same host: the only
//                    variable left is the OpenCode process.
//   --ab             interleaved A/B, twice: the member prompt through
//                    `opencode run` holding its own upstream connection (A),
//                    then through the local proxy (B). Only who holds the
//                    upstream connection differs.
//
// Each prints one line: HTTP status, the provider's request ids, curl's DNS /
// connect / TLS / first-byte / total times, delta timings and sizes. A non-200
// body is printed in full. The key never reaches argv or the log: curl reads
// the Authorization header from stdin (`--config -`).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveAgentModel } from "./lib/model-registry.ts";
import { ZEN_API_BASE_URL, zenApiKey } from "./lib/opencode-key.ts";
import {
  describeChatRequest,
  formatChatRequestShape,
  formatProbe,
  summarizeProbe,
  type ProbeChunk,
} from "./lib/provider-probe.ts";
import { redactProviderText } from "./agent/transcript.ts";
import { type Persona, type RegimeContext } from "./agent/participant/take-prompt.ts";
import { authorTake } from "./lib/swarm/inference.ts";
import { buildOpenCodeSpawnEnv } from "./agent/opencode-run.ts";

const MAX_TIME_S = 300;
const METRICS_TAG = "RM_CURL_METRICS ";
const HEADERS_TAG = "RM_CURL_HEADERS ";

// A fixed persona and regime, close to what a CI member is handed: the prompt
// SHAPE and size are what matter here, not its numbers.
const PROBE_PERSONA: Persona = { memberId: "athena", name: "Athena", lens: "macro regime and liquidity", bias: 0 };
const PROBE_REGIME: RegimeContext = { composite: 0.39, regime: "risk_off" };

async function streamProbe(label: string, key: string, model: string, body: string, baseUrl = ZEN_API_BASE_URL): Promise<void> {
  const started = performance.now();
  console.log(`[provider-probe] ${label} start=${new Date().toISOString()} url=${baseUrl}/chat/completions model=${model}`);
  const shape = describeChatRequest(body);
  if (shape) console.log(formatChatRequestShape(label, shape));
  const proc = Bun.spawn([
    "curl", "-sS", "-N", "--max-time", String(MAX_TIME_S),
    "--config", "-",
    "-w", `%{stderr}\n${METRICS_TAG}%{json}\n${HEADERS_TAG}%{header_json}\n`,
    "-H", "Content-Type: application/json",
    "--data-binary", body,
    `${baseUrl}/chat/completions`,
  ], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(`header = "Authorization: Bearer ${key}"\n`);
  await proc.stdin.end();

  const chunks: ProbeChunk[] = [];
  const decoder = new TextDecoder();
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push({ atS: (performance.now() - started) / 1000, text: decoder.decode(value, { stream: true }) });
  }
  const stderr = await new Response(proc.stderr as ReadableStream<Uint8Array>).text();
  const curlExit = await proc.exited;
  const lines = stderr.split("\n");
  const metricsLine = lines.find((l) => l.startsWith(METRICS_TAG));
  // %{header_json} spans several lines, so it is printed LAST and read to the end.
  const headersAt = stderr.indexOf(HEADERS_TAG);
  const summary = summarizeProbe({
    headersJson: headersAt >= 0 ? stderr.slice(headersAt + HEADERS_TAG.length) : null,
    metricsJson: metricsLine ? metricsLine.slice(METRICS_TAG.length) : null,
    chunks,
    curlExit,
  });
  console.log(redactProviderText(formatProbe(model, summary).replace("[provider-probe]", `[provider-probe] ${label}`), [key]));
  if (summary.errorBody) {
    console.log(`[provider-probe] ${label} error body (full): ${redactProviderText(summary.errorBody, [key])}`);
  }
  for (const l of lines.filter((x) => x.startsWith("curl:"))) console.log(`[provider-probe] ${label} ${redactProviderText(l, [key])}`);
}

interface CapturedRequest {
  path: string;
  body: string;
  receivedAtMs: number;
  status: number | null;
  headersJson: string;
  chunks: ProbeChunk[];
}

function readCatalogue(home: string, wireId: string): { providerApi: string | null; modelApi: string | null; listed: boolean; facts: string } {
  try {
    const all = JSON.parse(readFileSync(join(home, ".cache", "opencode", "models.json"), "utf8"));
    const provider = all?.opencode ?? {};
    const entry = provider?.models?.[wireId];
    const facts = entry
      ? `reasoning=${entry.reasoning} toolCall=${entry.tool_call} context=${entry.limit?.context} output=${entry.limit?.output} status=${entry.status ?? "-"} lastUpdated=${entry.last_updated ?? "-"}`
      : "";
    return {
      providerApi: typeof provider.api === "string" ? provider.api : null,
      modelApi: typeof entry?.provider?.api === "string" ? entry.provider.api : null,
      listed: Boolean(entry),
      facts,
    };
  } catch {
    return { providerApi: null, modelApi: null, listed: false, facts: "catalogue=unreadable" };
  }
}

async function captureReplay(key: string, model: string, opts: { proxy: boolean; replay: boolean; label: string } = { proxy: true, replay: true, label: "opencode-via-proxy" }): Promise<void> {
  const wireId = model.slice("opencode/".length);
  const scratchRoot = process.env.RUNNER_TEMP ?? join(homedir(), "tmp");
  mkdirSync(scratchRoot, { recursive: true });
  const work = mkdtempSync(join(scratchRoot, "rm-oc-capture-"));
  const captured: CapturedRequest[] = [];
  const home = join(work, "home");
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const spawnEnv = { ...buildOpenCodeSpawnEnv(process.env), HOME: home };
  // Warm the models.dev catalogue first, as a member's first call does. The
  // catalogue, not this repo, names the endpoint OpenCode calls; a cold
  // catalogue can also miss the model (ProviderModelNotFoundError).
  const bin = process.env.OPENCODE_BIN?.trim() || "opencode";
  const refresh = Bun.spawnSync([bin, "models", "opencode", "--refresh"], { env: spawnEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const catalogue = readCatalogue(home, wireId);
  console.log(`[provider-probe] catalogue refreshExit=${refresh.exitCode} providerApi=${catalogue.providerApi ?? "-"} modelApi=${catalogue.modelApi ?? "-"} modelListed=${catalogue.listed} ${catalogue.facts}`);
  const catalogueBase = catalogue.modelApi ?? catalogue.providerApi ?? ZEN_API_BASE_URL;
  const upstreamBase = new URL(catalogueBase);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 255,
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.text();
      const rec: CapturedRequest = { path: url.pathname, body, receivedAtMs: performance.now(), status: null, headersJson: "{}", chunks: [] };
      captured.push(rec);
      // What OpenCode itself sends, the credential excepted.
      const sent: string[] = [];
      req.headers.forEach((v, k) => sent.push(/authorization|api-key|cookie/i.test(k) ? `${k}=<redacted>` : `${k}=${v}`));
      console.log(`[provider-probe] ${opts.label} request-headers ${url.pathname} ${sent.join(" ")}`);
      // The proxy listens at /zen/v1, as Zen does, so the path maps 1:1.
      const target = new URL(url.pathname + url.search, upstreamBase.origin);
      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.delete("content-length");
      const upstream = await fetch(target, { method: req.method, headers, body: req.method === "GET" ? undefined : body });
      rec.status = upstream.status;
      const kept: Record<string, string[]> = {};
      upstream.headers.forEach((v, k) => { kept[k] = [v]; });
      rec.headersJson = JSON.stringify(kept);
      const out = new Headers(upstream.headers);
      out.delete("content-encoding");
      out.delete("content-length");
      const reader = upstream.body?.getReader();
      const decoder = new TextDecoder();
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!reader) return controller.close();
          const { done, value } = await reader.read();
          if (done) return controller.close();
          rec.chunks.push({ atS: (performance.now() - rec.receivedAtMs) / 1000, text: decoder.decode(value, { stream: true }) });
          controller.enqueue(value);
        },
      });
      return new Response(stream, { status: upstream.status, headers: out });
    },
  });
  // The member image's config (opencode-run.ts buildOpenCodeConfig) plus ONE
  // change: the provider's baseURL points at the proxy.
  writeFileSync(join(home, ".config", "opencode", "opencode.json"), JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    model,
    autoupdate: false,
    permission: { "*": "allow" },
    ...(opts.proxy
      ? { provider: { opencode: { options: { baseURL: `http://127.0.0.1:${server.port}${upstreamBase.pathname.replace(/\/+$/, "")}` } } } }
      : {}),
  }, null, 2));
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  const started = Date.now();
  console.log(`[provider-probe] ${opts.label} start=${new Date(started).toISOString()} timeoutMs=${process.env.OPENCODE_TIMEOUT_MS ?? "default"}`);
  try {
    const take = await authorTake(PROBE_PERSONA, PROBE_REGIME, "woon", {
      structureAttempts: 1,
      onOpenCodeLine: (stream, line) => {
        if (stream === "stderr" && /level=(ERROR|WARN)|message=stream\b/.test(line)) console.log(`[provider-probe] ${opts.label} ${line}`);
      },
      telemetry: (e) => {
        if (["provider_stream_requested", "first_ndjson_event", "first_assistant_text_part", "timeout_reached", "process_exit", "completion", "primary_provider_error", "provider_error_raw"].includes(e.milestone)) {
          console.log(`[provider-probe] ${opts.label} milestone=${e.milestone} at=${e.timestamp}${e.detail ? ` detail=${JSON.stringify(e.detail)}` : ""}`);
        }
      },
    });
    console.log(`[provider-probe] ${opts.label} result=reply elapsed=${((Date.now() - started) / 1000).toFixed(1)}s bodyChars=${take.body.length}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`[provider-probe] ${opts.label} result=failed elapsed=${((Date.now() - started) / 1000).toFixed(1)}s error=${redactProviderText(msg, [key]).slice(0, 600)}`);
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  }
  server.stop(true);
  for (const rec of captured) {
    const shape = describeChatRequest(rec.body);
    console.log(`[provider-probe] ${opts.label} saw ${rec.path} status=${rec.status ?? "-"} ${shape ? `model=${shape.model} bytes=${shape.bytes}` : `bytes=${rec.body.length}`}`);
  }
  const primary = captured.filter((r) => describeChatRequest(r.body)?.model === wireId).at(-1);
  if (!primary) {
    console.log(`[provider-probe] ${opts.label} captured no primary chat request${opts.proxy ? " (the baseURL override did not take)" : " (direct: OpenCode held the upstream connection itself)"}; no replay`);
    rmSync(work, { recursive: true, force: true });
    return;
  }
  console.log(formatChatRequestShape(opts.label, describeChatRequest(primary.body)!));
  const upstream = summarizeProbe({ headersJson: primary.headersJson, metricsJson: JSON.stringify({ http_code: primary.status }), chunks: primary.chunks, curlExit: null });
  console.log(redactProviderText(formatProbe(model, upstream).replace("[provider-probe]", `[provider-probe] ${opts.label} upstream`), [key]));
  if (upstream.errorBody) console.log(`[provider-probe] ${opts.label} error body (full): ${redactProviderText(upstream.errorBody, [key])}`);
  if (!opts.replay) {
    rmSync(work, { recursive: true, force: true });
    return;
  }
  // The SAME bytes, from the same host, with no OpenCode in the path: first to
  // the endpoint OpenCode used, then to the Zen endpoint this repo names.
  await streamProbe("exact-replay-catalogue-endpoint", key, model, primary.body, catalogueBase.replace(/\/+$/, ""));
  if (catalogueBase.replace(/\/+$/, "") !== ZEN_API_BASE_URL) {
    await streamProbe("exact-replay-zen-endpoint", key, model, primary.body, ZEN_API_BASE_URL);
  }
  rmSync(work, { recursive: true, force: true });
}

async function main(): Promise<void> {
  const key = zenApiKey();
  const model = resolveAgentModel(process.env);
  if (!key) {
    console.log("[provider-probe] skipped: no OPENCODE_API_KEY in this job");
    return;
  }
  if (!model.startsWith("opencode/")) {
    console.log(`[provider-probe] skipped: model ${model} is not served by Zen`);
    return;
  }
  const mode = process.argv[2] ?? "";
  if (mode === "--capture-replay") return captureReplay(key, model);
  if (mode === "--ab") {
    // Interleaved, so time of day cannot explain a difference: the ONLY change
    // between A and B is whether OpenCode's process holds the upstream
    // connection itself (A) or hands it to a local Bun proxy (B).
    for (const round of [1, 2]) {
      await captureReplay(key, model, { proxy: false, replay: false, label: `ab-round${round}-A-opencode-direct` });
      await captureReplay(key, model, { proxy: true, replay: false, label: `ab-round${round}-B-opencode-via-proxy` });
    }
    return;
  }
  const minimal = JSON.stringify({
    model: model.slice("opencode/".length),
    messages: [{ role: "user", content: "Reply with the single word: ok" }],
    stream: true,
  });
  return streamProbe("minimal", key, model, minimal);
}

main().catch((err) => {
  console.log(`[provider-probe] probe itself failed (diagnostic only, not a job failure): ${err instanceof Error ? err.message : String(err)}`);
}).finally(() => process.exit(0));
