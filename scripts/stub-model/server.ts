#!/usr/bin/env bun
// THE STUB MODEL SERVICE (issue 1928): a deterministic stand-in for the model
// on the far side of the provider protocol, for the e2e stack ONLY.
//
// It speaks the OpenAI-compatible chat-completions protocol OpenCode and the
// plain judge runner both use, streaming and not, tool calls included, and it
// replays a script per model id (scripts/stub-model/scripts/). It does no
// inference and reads no credential: the Bearer token is only handed to the
// script, which may pick a fixture variant by it, and is never checked.
//
// WHY THIS IS NOT A FAKE JUDGE. Everything on the near side runs its real code:
// the OpenCode harness, the egress proxy, the judge client's validation, the
// signing, the reputation update, the weighted consensus and the receipt. Only
// the model's words are scripted, and the script is a pure function of the
// request, so nothing writes a take, a judgement or a score on a seat's behalf
// outside the seat's own pipeline (D53, D104 item 10).
//
// IT REFUSES, IT NEVER INVENTS. A request for a model with no script, a request
// a script has no turn for, and a body that is not a chat completion each answer
// an HTTP error with a reason. There is no default reply.
//
// IT RUNS ONLY WHERE IT IS RENDERED. The participants renderer
// (scripts/lib/participant-compose.ts) starts it only when a roster entry names
// a stub model and the boot said it is the e2e stack. No compose file lists it.
import { analystScript } from "./scripts/analyst.ts";
import { judgeScript } from "./scripts/judge.ts";
import { STUB_MODEL_PORT, STUB_MODEL_PORT_ENV } from "./constants.ts";
import { UnscriptedRequest, type ChatMessage, type StubRequest, type StubScript, type StubTurn } from "./types.ts";

/** The wire model ids the stub serves and their scripts. Kept in lockstep with E2E_STUB_MODELS (scripts/lib/model-registry.ts) by a test. */
export const STUB_SCRIPTS: Readonly<Record<string, StubScript>> = Object.freeze({
  "stub-analyst": analystScript,
  "stub-judge": judgeScript,
});

export { STUB_MODEL_PORT, STUB_MODEL_PORT_ENV };

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const refuse = (status: number, type: string, message: string): Response => json(status, { error: { type, message } });

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")).join("");
  return "";
}

/** Read a chat-completions body into the script's view, or an error message. */
export function readRequest(body: unknown, apiKey: string): { request: StubRequest; stream: boolean } | { error: string } {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { error: "the body is not a JSON object" };
  const b = body as Record<string, unknown>;
  if (typeof b.model !== "string" || b.model.trim() === "") return { error: "the body names no model" };
  if (!Array.isArray(b.messages) || b.messages.length === 0) return { error: "the body carries no messages" };
  const messages: ChatMessage[] = [];
  for (const raw of b.messages) {
    const m = raw as Record<string, unknown> | null;
    if (m === null || typeof m !== "object") return { error: "a message is not an object" };
    const role = m.role === "developer" ? "system" : m.role;
    if (role !== "system" && role !== "user" && role !== "assistant" && role !== "tool") return { error: `a message has the unknown role ${JSON.stringify(m.role)}` };
    const toolCalls = Array.isArray(m.tool_calls)
      ? (m.tool_calls as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }[]).map((c) => ({
        id: String(c.id ?? ""),
        name: String(c.function?.name ?? ""),
        arguments: String(c.function?.arguments ?? ""),
      }))
      : undefined;
    messages.push({
      role,
      content: textOf(m.content),
      ...(toolCalls === undefined ? {} : { toolCalls }),
      ...(typeof m.tool_call_id === "string" ? { toolCallId: m.tool_call_id } : {}),
    });
  }
  const tools = Array.isArray(b.tools) ? b.tools : [];
  const toolNames = tools
    .map((t) => (t as { function?: { name?: unknown } } | null)?.function?.name)
    .filter((n): n is string => typeof n === "string");
  const lastUser = messages.map((m) => m.role).lastIndexOf("user");
  const toolResults = messages.slice(lastUser + 1).filter((m) => m.role === "tool").length;
  const prompt = messages.find((m) => m.role === "user")?.content ?? "";
  return {
    request: { model: b.model.trim(), apiKey, messages, toolNames, toolResults, prompt },
    stream: b.stream === true,
  };
}

/** A token count that is a pure function of the text: a quarter of its characters, rounded up. */
const tokensOf = (text: string): number => Math.ceil(text.length / 4);

function usageOf(request: StubRequest, turn: StubTurn): { prompt_tokens: number; completion_tokens: number; total_tokens: number } {
  const prompt = tokensOf(request.messages.map((m) => m.content).join("\n"));
  const out = tokensOf(turn.kind === "text" ? turn.text : JSON.stringify(turn.calls));
  return { prompt_tokens: prompt, completion_tokens: out, total_tokens: prompt + out };
}

/** The tool calls of a turn with their ids. The id is a function of the model and the position in the conversation. */
function callsOf(request: StubRequest, turn: Extract<StubTurn, { kind: "tool_calls" }>) {
  return turn.calls.map((c, i) => ({
    id: `call_${request.model}_${request.toolResults}_${i}`,
    type: "function" as const,
    function: { name: c.name, arguments: JSON.stringify(c.arguments) },
  }));
}

const completionId = (request: StubRequest): string => `chatcmpl-${request.model}-${request.toolResults}`;

function completionBody(request: StubRequest, turn: StubTurn): unknown {
  const message = turn.kind === "text"
    ? { role: "assistant", content: turn.text }
    : { role: "assistant", content: null, tool_calls: callsOf(request, turn) };
  return {
    id: completionId(request),
    object: "chat.completion",
    created: 0,
    model: request.model,
    choices: [{ index: 0, message, finish_reason: turn.kind === "text" ? "stop" : "tool_calls" }],
    usage: usageOf(request, turn),
  };
}

function streamBody(request: StubRequest, turn: StubTurn): string {
  const base = { id: completionId(request), object: "chat.completion.chunk", created: 0, model: request.model };
  const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const lines: string[] = [chunk({ role: "assistant", content: turn.kind === "text" ? "" : null }, null)];
  if (turn.kind === "text") {
    lines.push(chunk({ content: turn.text }, null));
  } else {
    callsOf(request, turn).forEach((c, index) => lines.push(chunk({ tool_calls: [{ index, id: c.id, type: "function", function: c.function }] }, null)));
  }
  lines.push(chunk({}, turn.kind === "text" ? "stop" : "tool_calls"));
  // The usage chunk always follows: a client that did not ask ignores a chunk with no choices, and OpenCode's step cost reads it.
  lines.push(`data: ${JSON.stringify({ ...base, choices: [], usage: usageOf(request, turn) })}\n\n`);
  lines.push("data: [DONE]\n\n");
  return lines.join("");
}

/** The stub's request handler, with the scripts it replays (default: the e2e ones). */
export function createStubModel(scripts: Readonly<Record<string, StubScript>> = STUB_SCRIPTS): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname === "/health") return json(200, { ok: true });
    if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      return refuse(404, "unscripted", `the stub model serves POST .../chat/completions and GET /health, not ${req.method} ${url.pathname}`);
    }
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return refuse(400, "bad_request", "the body is not JSON");
    }
    const bearer = /^Bearer\s+(.*)$/i.exec(req.headers.get("authorization") ?? "")?.[1]?.trim() ?? "";
    const read = readRequest(body, bearer);
    if ("error" in read) return refuse(400, "bad_request", read.error);
    const script = Object.hasOwn(scripts, read.request.model) ? scripts[read.request.model] : undefined;
    if (script === undefined) return refuse(404, "unscripted", `the stub model has no script for model "${read.request.model}"`);
    let turn: StubTurn;
    try {
      turn = script(read.request);
    } catch (err) {
      if (err instanceof UnscriptedRequest) return refuse(422, "unscripted", err.message);
      throw err;
    }
    if (read.stream) {
      return new Response(streamBody(read.request, turn), { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    }
    return json(200, completionBody(read.request, turn));
  };
}

if (import.meta.main) {
  const raw = (process.env[STUB_MODEL_PORT_ENV] ?? "").trim();
  const port = raw === "" ? STUB_MODEL_PORT : Number(raw);
  if (!Number.isSafeInteger(port) || port <= 0) {
    console.error(`${STUB_MODEL_PORT_ENV}=${raw} is not a port`);
    process.exit(1);
  }
  const handler = createStubModel();
  const server = Bun.serve({
    port,
    hostname: "0.0.0.0",
    fetch: async (req) => {
      try {
        return await handler(req);
      } catch (err) {
        return refuse(500, "stub_fault", err instanceof Error ? err.message : String(err));
      }
    },
  });
  console.log(`[stub-model] listening on ${server.port} for ${Object.keys(STUB_SCRIPTS).join(", ")}`);
}
