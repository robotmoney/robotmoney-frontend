#!/usr/bin/env bun
// CI provider probe (issue 1814). Diagnostic only: it ALWAYS exits 0.
//
// From the GitHub runner, sends ONE minimal streamed chat completion to the
// Zen endpoint and model the swarm members use (AGENT_MODEL, default from
// scripts/lib/model-registry.ts), with the CI key (OPENCODE_API_KEY), and logs
// one line: HTTP status, the provider's request ids, curl's DNS / connect /
// TLS / first-byte / total times, when the first SSE data, reasoning and
// content deltas arrived, and the response size. A non-200 body is printed in
// full. The key never reaches argv or the log: curl reads the Authorization
// header from stdin (`--config -`).
//
// Read beside the [member-timing] lines: a fast probe next to members that
// never get a reply points at OpenCode or the container path, not the
// provider or the runner's network.
import { resolveAgentModel } from "./lib/model-registry.ts";
import { ZEN_API_BASE_URL, zenApiKey } from "./lib/opencode-key.ts";
import { formatProbe, summarizeProbe, type ProbeChunk } from "./lib/provider-probe.ts";
import { redactProviderText } from "./agent/transcript.ts";

const MAX_TIME_S = 180;
const METRICS_TAG = "RM_CURL_METRICS ";
const HEADERS_TAG = "RM_CURL_HEADERS ";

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
  const wireId = model.slice("opencode/".length);
  const body = JSON.stringify({
    model: wireId,
    messages: [{ role: "user", content: "Reply with the single word: ok" }],
    stream: true,
  });
  const started = performance.now();
  console.log(`[provider-probe] start=${new Date().toISOString()} url=${ZEN_API_BASE_URL}/chat/completions model=${model}`);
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
  console.log(redactProviderText(formatProbe(model, summary), [key]));
  if (summary.errorBody) {
    console.log(`[provider-probe] error body (full): ${redactProviderText(summary.errorBody, [key])}`);
  }
  const curlNoise = lines.filter((l) => l.startsWith("curl:"));
  for (const l of curlNoise) console.log(`[provider-probe] ${redactProviderText(l, [key])}`);
}

main().catch((err) => {
  console.log(`[provider-probe] probe itself failed (diagnostic only, not a job failure): ${err instanceof Error ? err.message : String(err)}`);
}).finally(() => process.exit(0));
