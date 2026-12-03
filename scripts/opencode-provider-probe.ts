#!/usr/bin/env bun
// CI provider probe (issue 1814). Diagnostic only: it ALWAYS exits 0.
//
// From the GitHub runner, against the Zen endpoint and model the swarm members
// use (AGENT_MODEL, default from scripts/lib/model-registry.ts), with the CI
// key (OPENCODE_API_KEY). Modes:
//
//   (default)        one minimal streamed chat completion.
//   --member-prompt  the REAL member prompt (take-prompt.ts promptFor), streamed
//                    straight to Zen with no OpenCode: when do the first
//                    reasoning and content deltas arrive, and when does it end?
//   --opencode-cli   the same prompt through the host's `opencode run`, the
//                    member's own runner, under OPENCODE_TIMEOUT_MS: does the
//                    reply arrive late, or never, when OpenCode is in the path?
//
// Each prints one line: HTTP status, the provider's request ids, curl's DNS /
// connect / TLS / first-byte / total times, delta timings and sizes. A non-200
// body is printed in full. The key never reaches argv or the log: curl reads
// the Authorization header from stdin (`--config -`).
import { resolveAgentModel } from "./lib/model-registry.ts";
import { ZEN_API_BASE_URL, zenApiKey } from "./lib/opencode-key.ts";
import { formatProbe, summarizeProbe, type ProbeChunk } from "./lib/provider-probe.ts";
import { redactProviderText } from "./agent/transcript.ts";
import { promptFor, type Persona, type RegimeContext } from "./agent/participant/take-prompt.ts";
import { authorTake } from "./lib/swarm/inference.ts";

const MAX_TIME_S = 300;
const METRICS_TAG = "RM_CURL_METRICS ";
const HEADERS_TAG = "RM_CURL_HEADERS ";

// A fixed persona and regime, close to what a CI member is handed: the prompt
// SHAPE and size are what matter here, not its numbers.
const PROBE_PERSONA: Persona = { memberId: "athena", name: "Athena", lens: "macro regime and liquidity", bias: 0 };
const PROBE_REGIME: RegimeContext = { composite: 0.39, regime: "risk_off" };
const memberPrompt = () => promptFor(PROBE_PERSONA, PROBE_REGIME, "woon");

async function streamProbe(label: string, key: string, model: string, content: string): Promise<void> {
  const wireId = model.slice("opencode/".length);
  const body = JSON.stringify({ model: wireId, messages: [{ role: "user", content }], stream: true });
  const started = performance.now();
  console.log(`[provider-probe] ${label} start=${new Date().toISOString()} url=${ZEN_API_BASE_URL}/chat/completions model=${model} promptChars=${content.length}`);
  const proc = Bun.spawn([
    "curl", "-sS", "-N", "--max-time", String(MAX_TIME_S),
    "--config", "-",
    "-w", `%{stderr}\n${METRICS_TAG}%{json}\n${HEADERS_TAG}%{header_json}\n`,
    "-H", "Content-Type: application/json",
    "--data-binary", body,
    `${ZEN_API_BASE_URL}/chat/completions`,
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

async function opencodeProbe(): Promise<void> {
  const started = Date.now();
  console.log(`[provider-probe] opencode-cli start=${new Date(started).toISOString()} timeoutMs=${process.env.OPENCODE_TIMEOUT_MS ?? "default"}`);
  try {
    const take = await authorTake(PROBE_PERSONA, PROBE_REGIME, "woon", {
      structureAttempts: 1,
      telemetry: (e) => console.log(`[provider-probe] opencode-cli milestone=${e.milestone} at=${e.timestamp}${e.detail ? ` detail=${JSON.stringify(e.detail)}` : ""}`),
      onOpenCodeLine: (stream, line) => console.log(`[provider-probe] opencode-cli ${stream}: ${line}`),
    });
    console.log(`[provider-probe] opencode-cli result=reply elapsed=${((Date.now() - started) / 1000).toFixed(1)}s stance=${take.stance} bodyChars=${take.body.length}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`[provider-probe] opencode-cli result=failed elapsed=${((Date.now() - started) / 1000).toFixed(1)}s error=${msg.slice(0, 600)}`);
  }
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
  if (mode === "--opencode-cli") return opencodeProbe();
  if (mode === "--member-prompt") return streamProbe("member-prompt", key, model, memberPrompt());
  return streamProbe("minimal", key, model, "Reply with the single word: ok");
}

main().catch((err) => {
  console.log(`[provider-probe] probe itself failed (diagnostic only, not a job failure): ${err instanceof Error ? err.message : String(err)}`);
}).finally(() => process.exit(0));
