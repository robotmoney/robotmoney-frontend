// Issue 1814: the CI provider probe's pure summarizer. The probe itself is
// scripts/opencode-provider-probe.ts; this pins how its curl output is read.
import { describe, expect, test } from "bun:test";
import { describeChatRequest, formatProbe, parseHeaderJson, summarizeProbe } from "../../lib/provider-probe.ts";

const HEADERS = JSON.stringify({
  "content-type": ["text/event-stream"],
  "cf-ray": ["a266c66fac0042d9-IAD"],
  "cf-placement": ["remote-ORD"],
  "x-request-id": ["req_123"],
});

const METRICS = JSON.stringify({
  http_code: 200, time_namelookup: 0.004, time_connect: 0.012, time_appconnect: 0.041,
  time_starttransfer: 0.512, time_total: 3.25, size_download: 640, errormsg: null,
});

const sse = (delta: Record<string, string>) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;

describe("summarizeProbe", () => {
  test("a healthy stream: status, request ids, curl times and the first reasoning and content deltas", () => {
    const s = summarizeProbe({
      headersJson: HEADERS,
      metricsJson: METRICS,
      chunks: [
        { atS: 0.6, text: sse({ role: "assistant" }) },
        { atS: 0.9, text: sse({ reasoning_content: "thinking" }) },
        { atS: 2.1, text: sse({ content: "ok" }) + "data: [DONE]\n\n" },
      ],
      curlExit: 0,
    });
    expect(s.status).toBe(200);
    expect(s.requestIds).toEqual({ "cf-ray": "a266c66fac0042d9-IAD", "cf-placement": "remote-ORD", "x-request-id": "req_123" });
    expect([s.dnsS, s.connectS, s.tlsS, s.firstByteS, s.totalS]).toEqual([0.004, 0.012, 0.041, 0.512, 3.25]);
    expect([s.firstDataS, s.firstReasoningS, s.firstContentS]).toEqual([0.6, 0.9, 2.1]);
    expect([s.lastDataS, s.reasoningChars, s.contentChars]).toEqual([2.1, 8, 2]);
    expect(s.dataEvents).toBe(3);
    expect(s.done).toBe(true);
    expect(s.errorBody).toBeNull();
    expect(formatProbe("opencode/deepseek-v4.1-flash", s)).toContain(
      "status=200 requestIds=cf-ray=a266c66fac0042d9-IAD,cf-placement=remote-ORD,x-request-id=req_123 dns=0.004s",
    );
  });

  test("a provider error keeps its body whole", () => {
    const body = JSON.stringify({ type: "error", error: { type: "UnknownError", message: "Unexpected server error" } }) + " ".repeat(3000) + "end";
    const s = summarizeProbe({
      headersJson: JSON.stringify({ "cf-ray": ["x1"] }),
      metricsJson: JSON.stringify({ http_code: 500, time_total: 1.2 }),
      chunks: [{ atS: 1.1, text: body }],
      curlExit: 0,
    });
    expect(s.status).toBe(500);
    expect(s.errorBody).toBe(body);
    expect(s.firstContentS).toBeNull();
  });

  test("red control: a stall that never answers is not reported as a reply, and a curl timeout is named", () => {
    const s = summarizeProbe({
      headersJson: "{}",
      metricsJson: JSON.stringify({ http_code: 0, time_connect: 0.01, time_total: 180.0, size_download: 0, errormsg: "Operation timed out" }),
      chunks: [],
      curlExit: 28,
    });
    expect(s.status).toBeNull();
    expect(s.firstDataS).toBeNull();
    expect(s.firstContentS).toBeNull();
    expect(s.done).toBe(false);
    expect([s.lastDataS, s.reasoningChars, s.contentChars]).toEqual([null, 0, 0]);
    expect(s.curlError).toBe("Operation timed out");
    const line = formatProbe("opencode/deepseek-v4.1-flash", s);
    expect(line).toContain("status=- ");
    expect(line).toContain("firstContent=- ");
    expect(line).toContain("curlExit=28");
    // Unparseable metrics never throw.
    expect(summarizeProbe({ headersJson: "{bad", metricsJson: "{bad", chunks: [], curlExit: null }).totalS).toBeNull();
  });

  test("parseHeaderJson joins repeated values and lower-cases names", () => {
    expect(parseHeaderJson(JSON.stringify({ "Retry-After": ["5"], "set-cookie": ["a", "b"] })))
      .toEqual({ "retry-after": "5", "set-cookie": "a, b" });
  });

  test("usage and tool-call deltas are read from the stream, and a non-streamed body is read too", () => {
    const final = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0 }] } }], usage: { prompt_tokens: 6401, completion_tokens: 2271, completion_tokens_details: { reasoning_tokens: 1935 }, prompt_tokens_details: { cached_tokens: 1792 } } })}\n\n`;
    const s = summarizeProbe({ headersJson: "{}", metricsJson: JSON.stringify({ http_code: 200 }), chunks: [{ atS: 1, text: final }], curlExit: 0 });
    expect(s.usage).toEqual({ promptTokens: 6401, completionTokens: 2271, reasoningTokens: 1935, cachedTokens: 1792 });
    expect(s.toolCallDeltas).toBe(1);
    const whole = JSON.stringify({ choices: [{ message: { content: "ok", reasoning_content: "hmm" } }], usage: { prompt_tokens: 9, completion_tokens: 3 } });
    const n = summarizeProbe({ headersJson: "{}", metricsJson: JSON.stringify({ http_code: 200 }), chunks: [{ atS: 2, text: whole }], curlExit: 0 });
    expect([n.contentChars, n.reasoningChars, n.usage?.promptTokens]).toEqual([2, 3, 9]);
  });
});

describe("describeChatRequest", () => {
  test("names the shape without the text", () => {
    const body = JSON.stringify({
      model: "deepseek-v4.1-flash", stream: true, stream_options: { include_usage: true }, max_tokens: 32000,
      messages: [{ role: "system", content: "s".repeat(20) }, { role: "user", content: [{ type: "text", text: "u".repeat(7) }] }],
      tools: [{}, {}, {}],
    });
    expect(describeChatRequest(body)).toEqual({
      bytes: new TextEncoder().encode(body).byteLength, model: "deepseek-v4.1-flash", stream: true, messages: 2,
      roles: "system,user", systemChars: 20, userChars: 7, tools: 3, maxTokens: 32000, otherKeys: ["stream_options"],
    });
  });

  test("red control: a body that is not a chat request is refused, not described", () => {
    expect(describeChatRequest("not json")).toBeNull();
    expect(describeChatRequest(JSON.stringify({ model: "x" }))).toBeNull();
  });
});
