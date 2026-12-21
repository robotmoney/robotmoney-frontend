// The stub model service (issue 1928): its protocol and its determinism. It must
// answer the same request with the same bytes every time, speak the tool-call
// protocol streaming and not, and refuse what it has no script for instead of
// inventing text.
import { describe, expect, test } from "bun:test";
import { RECEIPT_HARD_ASSETS_BUCKET_ORDER } from "@robotmoney/contract";
import { createStubModel, STUB_SCRIPTS } from "../../stub-model/server.ts";
import { analystWeights } from "../../stub-model/scripts/analyst.ts";
import { takeMemberIds } from "../../stub-model/scripts/judge.ts";
import { E2E_STUB_MODELS } from "../../lib/model-registry.ts";
import { E2E_STUB_JUDGE_MODEL } from "../../../backend/src/swarm/judge-model-policy.ts";

const stub = createStubModel();
const URL_BASE = "http://stub-model:8099/v1/chat/completions";

const post = (body: unknown, key = "fixture-model-key-stub-judge-a"): Promise<Response> =>
  stub(new Request(URL_BASE, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(body) }));

const tools = [{ type: "function", function: { name: "bash", description: "run", parameters: { type: "object" } } }];
const analystTurn = (toolResults: number, extra: Record<string, unknown> = {}) => {
  const messages: unknown[] = [{ role: "system", content: "sys" }, { role: "user", content: "You are a house analyst." }];
  for (let i = 0; i < toolResults; i++) {
    messages.push({ role: "assistant", content: null, tool_calls: [{ id: `call_stub-analyst_${i}_0`, type: "function", function: { name: "bash", arguments: "{}" } }] });
    messages.push({ role: "tool", tool_call_id: `call_stub-analyst_${i}_0`, content: "ok" });
  }
  return { model: "stub-analyst", messages, tools, ...extra };
};

const judgePrompt = (ids: string[]) =>
  [
    "JUDGE TEMPLATE",
    "----- BEGIN UNTRUSTED SESSION INPUTS -----",
    JSON.stringify({
      sessionId: "s",
      takes: ids.map((member_id) => ({ member_id, revision: 1, stance: "neutral", confidence: 0.5, body: "b", weights: null })),
      judging_inputs: { takes: [{ member_id: "ignored-in-judging-inputs" }] },
    }),
    "----- END UNTRUSTED SESSION INPUTS -----",
  ].join("\n");

describe("the stub model is deterministic", () => {
  test("the same request gets the same bytes, twice", async () => {
    const a = await (await post(analystTurn(1))).text();
    const b = await (await post(analystTurn(1))).text();
    expect(a).toBe(b);
  });

  test("the analyst script calls bash to read the brief, calls bash to write the draft, then answers in text", async () => {
    const first = (await (await post(analystTurn(0))).json()) as any;
    expect(first.choices[0].finish_reason).toBe("tool_calls");
    const call0 = first.choices[0].message.tool_calls[0];
    expect(call0.function.name).toBe("bash");
    expect(JSON.parse(call0.function.arguments).command).toContain("/api/swarm/brief");

    const second = (await (await post(analystTurn(1))).json()) as any;
    const command = JSON.parse(second.choices[0].message.tool_calls[0].function.arguments).command as string;
    expect(command).toContain("draft.json");
    expect(command).toContain("$RM_MEMBER_ID");
    const heredoc = command.split("\n")[1]!;
    const draft = JSON.parse(heredoc);
    expect(draft.weights.map((w: { bucket: string }) => w.bucket)).toEqual([...RECEIPT_HARD_ASSETS_BUCKET_ORDER]);
    expect(analystWeights().reduce((a, w) => a + w.weight, 0)).toBeCloseTo(1, 3);

    const third = (await (await post(analystTurn(2))).json()) as any;
    expect(third.choices[0].finish_reason).toBe("stop");
    expect(typeof third.choices[0].message.content).toBe("string");
  });

  test("a streamed tool-call turn is SSE with the call, a finish reason, usage and [DONE]", async () => {
    const res = await post(analystTurn(0, { stream: true }));
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const text = await res.text();
    const events = text.split("\n\n").filter((e) => e.startsWith("data: ") && !e.includes("[DONE]")).map((e) => JSON.parse(e.slice(6)));
    const call = events.flatMap((e) => e.choices).map((c: any) => c.delta?.tool_calls?.[0]).find(Boolean);
    expect(call.function.name).toBe("bash");
    expect(call.id).toBe("call_stub-analyst_0_0");
    expect(events.some((e) => e.choices[0]?.finish_reason === "tool_calls")).toBe(true);
    expect(events.at(-1).usage.total_tokens).toBeGreaterThan(0);
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
    expect(await (await post(analystTurn(0, { stream: true }))).text()).toBe(text);
  });
});

describe("the judge script scores every take from the prompt", () => {
  test("it reads the member ids from the take set and answers one score per take", async () => {
    const res = (await (await post({ model: "stub-judge", messages: [{ role: "user", content: judgePrompt(["m_1", "m_2"]) }] })).json()) as any;
    const answer = JSON.parse(res.choices[0].message.content);
    expect(answer.scores.map((s: { member_id: string }) => s.member_id)).toEqual(["m_1", "m_2"]);
    expect(answer.scores.every((s: { confidence: number }) => s.confidence === 1)).toBe(true);
    expect(answer.release_safety.release).toBe("safe");
  });

  test("the -b fixture key takes a tenth off with a signal and evidence, as the score rules require", async () => {
    const res = (await (await post({ model: "stub-judge", messages: [{ role: "user", content: judgePrompt(["m_1"]) }] }, "fixture-model-key-stub-judge-b")).json()) as any;
    const [score] = JSON.parse(res.choices[0].message.content).scores;
    expect(score.confidence).toBe(0.9);
    expect(score.deductions).toEqual({ honesty: 0.1, soundness: 0 });
    expect(score.signals.length).toBeGreaterThan(0);
    expect(score.evidence).not.toBe("");
  });

  test("a prompt with no inputs block is refused, not scored", async () => {
    expect(() => takeMemberIds("no block here")).toThrow(/untrusted inputs block/);
    const res = await post({ model: "stub-judge", messages: [{ role: "user", content: "no block here" }] });
    expect(res.status).toBe(422);
  });
});

describe("the stub answers an unscripted request with an error, never invented text", () => {
  test("an unknown model is a 404 naming it", async () => {
    const res = await post({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.error.message).toContain("deepseek-v4.1-flash");
    expect(body.choices).toBeUndefined();
  });

  test("a conversation past the end of the analyst script is a 422", async () => {
    const res = await post(analystTurn(3));
    expect(res.status).toBe(422);
  });

  test("an analyst request that offers no bash tool is a 422", async () => {
    const res = await post({ model: "stub-analyst", messages: [{ role: "user", content: "x" }] });
    expect(res.status).toBe(422);
  });

  test("a body that is not a chat completion, and any other route, are refused", async () => {
    expect((await post({ model: "stub-analyst" })).status).toBe(400);
    expect((await stub(new Request(URL_BASE, { method: "POST", body: "not json" }))).status).toBe(400);
    expect((await stub(new Request("http://stub-model:8099/v1/embeddings", { method: "POST", body: "{}" }))).status).toBe(404);
    expect((await stub(new Request("http://stub-model:8099/health"))).status).toBe(200);
  });

  test("it reads no credential: a request with no Authorization header is served", async () => {
    const res = await stub(new Request(URL_BASE, { method: "POST", body: JSON.stringify(analystTurn(0)) }));
    expect(res.status).toBe(200);
  });
});

describe("the stub's scripts and the registry name the same models", () => {
  test("every registry stub model has a script, and no script lacks one", () => {
    expect(Object.keys(STUB_SCRIPTS).sort()).toEqual(Object.values(E2E_STUB_MODELS).sort());
    expect(E2E_STUB_MODELS.judge).toBe(E2E_STUB_JUDGE_MODEL);
  });
});
