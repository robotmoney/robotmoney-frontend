// Issue 1814: the CI provider probe's pure summarizer. The probe itself is
// scripts/opencode-provider-probe.ts; this pins how its curl output is read.
import { describe, expect, test } from "bun:test";
import { formatProbe, parseHeaderJson, summarizeProbe } from "../../lib/provider-probe.ts";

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
});
