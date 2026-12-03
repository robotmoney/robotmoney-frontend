// The pure half of the CI provider probe (issue 1814,
// scripts/opencode-provider-probe.ts). One minimal streamed chat completion to
// the same Zen endpoint and model the swarm members use, from the runner, so a
// failing e2e run can tell the runner's network path and the provider apart
// from OpenCode inside the member container.
//
// Pure: it reads curl's `-w` `%{header_json}` and `%{json}` output, plus the
// arrival times of the SSE body chunks the runner recorded. Tested in
// scripts/tests/unit/provider-probe.test.ts.

/** Headers worth naming in a support ticket: request ids and edge placement. */
const REQUEST_ID_HEADER = /^(x-opencode-log-id|x-request-id|request-id|x-amzn-requestid|cf-ray|cf-placement|server-timing|x-trace-id|traceparent)$/i;

export interface ProbeChunk {
  /** Seconds since the probe started. */
  atS: number;
  text: string;
}

export interface ProbeSummary {
  status: number | null;
  requestIds: Record<string, string>;
  dnsS: number | null;
  connectS: number | null;
  tlsS: number | null;
  firstByteS: number | null;
  totalS: number | null;
  responseBytes: number;
  firstDataS: number | null;
  firstReasoningS: number | null;
  firstContentS: number | null;
  lastDataS: number | null;
  reasoningChars: number;
  contentChars: number;
  dataEvents: number;
  done: boolean;
  curlExit: number | null;
  curlError: string | null;
  /** The body in full when the provider answered anything but 200. */
  errorBody: string | null;
}

/** curl's `%{header_json}`: lower-cased names, each an array of values. */
export function parseHeaderJson(json: string | null): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!json) return headers;
  try {
    const parsed = JSON.parse(json);
    for (const [k, v] of Object.entries(parsed ?? {})) {
      headers[k.toLowerCase()] = Array.isArray(v) ? v.map(String).join(", ") : String(v);
    }
  } catch {
    // An unreadable dump names no headers; the metrics still stand.
  }
  return headers;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function summarizeProbe(input: {
  headersJson: string | null;
  metricsJson: string | null;
  chunks: readonly ProbeChunk[];
  curlExit: number | null;
}): ProbeSummary {
  const headers = parseHeaderJson(input.headersJson);
  let metrics: Record<string, unknown> = {};
  try {
    metrics = input.metricsJson ? JSON.parse(input.metricsJson) : {};
  } catch {
    metrics = {};
  }
  const requestIds: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (REQUEST_ID_HEADER.test(k)) requestIds[k] = v;

  let firstDataS: number | null = null;
  let firstReasoningS: number | null = null;
  let firstContentS: number | null = null;
  let lastDataS: number | null = null;
  let reasoningChars = 0;
  let contentChars = 0;
  let dataEvents = 0;
  let done = false;
  let pending = "";
  let body = "";
  for (const chunk of input.chunks) {
    body += chunk.text;
    pending += chunk.text;
    for (;;) {
      const nl = pending.indexOf("\n");
      if (nl < 0) break;
      const line = pending.slice(0, nl).trim();
      pending = pending.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") { done = true; continue; }
      dataEvents += 1;
      firstDataS ??= chunk.atS;
      lastDataS = chunk.atS;
      try {
        const delta = JSON.parse(data)?.choices?.[0]?.delta ?? {};
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === "string" && reasoning.length > 0) {
          firstReasoningS ??= chunk.atS;
          reasoningChars += reasoning.length;
        }
        if (typeof delta.content === "string" && delta.content.length > 0) {
          firstContentS ??= chunk.atS;
          contentChars += delta.content.length;
        }
      } catch {
        // A non-JSON data line still counts as data; it simply carries no delta.
      }
    }
  }
  const status = num(metrics.http_code);
  const curlError = typeof metrics.errormsg === "string" && metrics.errormsg ? metrics.errormsg : null;
  return {
    status: status === 0 ? null : status,
    requestIds,
    dnsS: num(metrics.time_namelookup),
    connectS: num(metrics.time_connect),
    tlsS: num(metrics.time_appconnect),
    firstByteS: num(metrics.time_starttransfer),
    totalS: num(metrics.time_total),
    responseBytes: num(metrics.size_download) ?? new TextEncoder().encode(body).byteLength,
    firstDataS,
    firstReasoningS,
    firstContentS,
    lastDataS,
    reasoningChars,
    contentChars,
    dataEvents,
    done,
    curlExit: input.curlExit,
    curlError,
    errorBody: status !== 200 && body ? body : null,
  };
}

/** One job-log line. Never carries a credential: the inputs never held one. */
export function formatProbe(model: string, s: ProbeSummary): string {
  const t = (v: number | null) => (v === null ? "-" : `${v.toFixed(3)}s`);
  const ids = Object.entries(s.requestIds).map(([k, v]) => `${k}=${v}`).join(",") || "-";
  return [
    `[provider-probe] model=${model}`,
    `status=${s.status ?? "-"}`,
    `requestIds=${ids}`,
    `dns=${t(s.dnsS)}`,
    `connect=${t(s.connectS)}`,
    `tls=${t(s.tlsS)}`,
    `firstByte=${t(s.firstByteS)}`,
    `firstData=${t(s.firstDataS)}`,
    `firstReasoning=${t(s.firstReasoningS)}`,
    `firstContent=${t(s.firstContentS)}`,
    `lastData=${t(s.lastDataS)}`,
    `reasoningChars=${s.reasoningChars}`,
    `contentChars=${s.contentChars}`,
    `total=${t(s.totalS)}`,
    `bytes=${s.responseBytes}`,
    `dataEvents=${s.dataEvents}`,
    `done=${s.done}`,
    `curlExit=${s.curlExit ?? "-"}`,
    ...(s.curlError ? [`curlError=${JSON.stringify(s.curlError)}`] : []),
  ].join(" ");
}
