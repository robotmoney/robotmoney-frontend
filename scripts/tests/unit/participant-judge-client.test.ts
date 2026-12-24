// W4 part 3 — THE JUDGE CONTAINER'S CALLER (issue #1026).
//
// AUTHORITY: docs/technical/smoke-production-spec.md §6.1, §6.2 and §6.3, and
// docs/technical/system-scheduler-spec.md §4.4; decision D53 point 4 ("the
// participant judge-client classifies failures with the D-A7 refusal taxonomy
// on the direct transport").
//
//   smoke §6.2 (as amended by scheduler spec §12): "agents poll; judges
//    subscribe and are served pending `judging` requests on every connect."
//
//   scheduler §4.4: "Nothing is fabricated: no template opinion, no placeholder
//    certificate, no default verdict."
//
// ─────────────────────────────────────────────────────────────────────────────
// WHAT THE ASSERTIONS ARE MADE AGAINST
// ─────────────────────────────────────────────────────────────────────────────
//
// An injected `fetch` that RECORDS every request — method, path and body — and
// an injected `runJudge` that stands in for the model. The fetch is how "it
// submits through those routes, signed" becomes checkable at all, and the model
// stub is how every refusal arm gets exercised without a credential or a
// network. The runner's own transport — the real `fetch` against a vendor
// endpoint — is exercised in participant-judge-runner.test.ts.
//
// THE REFUSAL ARMS ARE THE POINT OF THIS FILE. "A judge refuses rather than
// fakes" is only worth asserting on the paths where faking would be easy. Each
// arm asserts its D-A7 NAME — the thing an operator acts on — and that NO POST
// was made, because an implementation that submitted a placeholder AND
// reported a refusal would pass a weaker assertion.
import type { ToolOutput } from "../../agent/participant/agent-harness.ts";
import { readsEverything } from "../support/judge-reads.ts";
import { cleanupRoots, configSearch, privateRoot, sharedTempWithConfig } from "../support/private-root.ts";
import { assertPrivateWorkspace, directoriesAbove } from "../../agent/participant/run-as.ts";
import { createEgressProxy, egressRunToken } from "../../agent/participant/egress-proxy.ts";
import { afterAll, afterEach, describe, expect, jest, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHarness, type HarnessRunResult } from "../../agent/participant/agent-harness.ts";
import { loadPersona } from "../../agent/participant/personas.ts";
import { canonicalizeJudgement, ROUTES } from "@robotmoney/contract";
import {
  judgeOne,
  judgePromptFor,
  judgePromptHash,
  JudgeClientConfigError,
  readJudgeClientConfig,
  readPendingFrames,
  refusalCode,
  runJudgeClient,
  submitJudgement,
  type JudgeClientConfig,
  type PendingJudging,
} from "../../agent/participant/judge-client.ts";
import { SpendCap } from "../../agent/participant/spend-cap.ts";
import { classifyModelStatus } from "../../agent/participant/judge-reasons.ts";
import type { JudgeAnswer } from "../../agent/participant/judge-runner.ts";
import { INFERENCE_KEY_ENV } from "../../agent/participant/take-runner.ts";
import { endEvents, streamedAnswer, textEvent } from "../support/streamed-answer.ts";
import type { InferencePathOptions } from "../../../backend/src/acceptance-path.ts";
import { PINNED_JUDGE_MODEL } from "../../../backend/src/swarm/judge-model-policy.ts";
import {
  inputsDigest,
  JUDGE_PROMPT_HASH,
  JUDGE_PROMPT_TEMPLATE,
  parseJudgeResponse,
  renderJudgePrompt,
  type JudgeInput,
} from "../../../backend/src/swarm/judge.ts";

/** A real Ed25519 identity, in the credential-file shape (§6.1). */
const keyPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
const IDENTITY = {
  publicKeyB64: Buffer.from(new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey))).toString("base64"),
  privateJwk: (await crypto.subtle.exportKey("jwk", keyPair.privateKey)) as Record<string, unknown>,
};

// A participant judges on the acceptance path (issue 1326): only the pinned
// model is allowed, so the shared fixture names it. The tests that need a stub
// id state the development path through `modelPath`.

const JUDGE_ROOT = mkdtempSync(join(tmpdir(), "rm-judge-root-"));
afterAll(() => rmSync(JUDGE_ROOT, { recursive: true, force: true }));

const CONFIG: JudgeClientConfig = {
  workspaceRoot: JUDGE_ROOT,
  apiUrl: "http://api:3000",
  token: "judge-bearer",
  memberId: "m-judge",
  name: "judge-one",
  identity: IDENTITY,
  endpoint: "https://models.example/v1",
  apiKey: "key",
  timeoutMs: 1_000,
  reconnectMs: 1,
};

const INPUT: JudgeInput = {
  sessionId: "s-1",
  date: "2026-09-24",
  subjectId: "sub-a",
  subjectLabel: "Subject A",
  brief: { prompt: "Assess the subject." },
  takes: [
    { member_id: "m-a", member_name: "A", revision: 1, stance: "bullish", confidence: 0.7, body: "the regime supports it", weights: null },
  ],
  minTakes: 1,
  byStance: { bullish: 1 },
  meanConfidence: 0.7,
  regimeSummary: null,
};

const PENDING: PendingJudging = {
  sessionId: "s-1",
  subjectId: "sub-a",
  date: "2026-09-24",
  judgingDeadlineAt: new Date(Date.now() + 900_000).toISOString(),
  judgingRequestedAt: new Date().toISOString(),
  model: PINNED_JUDGE_MODEL,
  input: INPUT,
};

const ANSWER = JSON.stringify({ rationale: "the reasoning holds", disagreements: [], release_safety: { release: "safe", concerns: [] } });

/** A persona judge's answer: the same, with a score for the one final take. */
const SCORED = { ...JSON.parse(ANSWER), scores: [{ member_id: "m-a", confidence: 1, deductions: { honesty: 0, soundness: 0 }, signals: [], evidence: "", figure: null }] };
const SCORED_ANSWER = JSON.stringify(SCORED);

interface Recorded {
  method: string;
  path: string;
  body: unknown;
  auth: string | null;
}

/** A fetch that records and answers from a script keyed on the path. */
function recordingFetch(
  answers: Record<string, (req: { body: unknown }) => Response>,
): { calls: Recorded[]; impl: typeof globalThis.fetch } {
  const calls: Recorded[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    let body: unknown = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const headers = new Headers(init?.headers as HeadersInit);
    calls.push({
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname,
      body,
      auth: headers.get("Authorization"),
    });
    const answer = answers[url.pathname];
    if (!answer) return new Response("not found", { status: 404 });
    return answer({ body });
  }) as unknown as typeof globalThis.fetch;
  return { calls, impl };
}

const accepted = () =>
  Response.json({ sessionId: "s-1", judgementId: 7, state: "judged", duplicate: false, lateEvidence: false });

/** Drive one judging with the model answering `answer`; return the outcome and every POST. */
async function judgeWith(answer: JudgeAnswer) {
  const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
  const outcome = await judgeOne(CONFIG, PENDING, { fetchImpl: impl, runJudgeImpl: async () => answer });
  return { outcome, posts: calls.filter((c) => c.method === "POST") };
}

describe("the model is the one swarm_judge_config names, served with the request (issue 1118)", () => {
  const modelsAsked = async (pending: PendingJudging, modelPath: InferencePathOptions = { path: "development" }) => {
    const asked: string[] = [];
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    const outcome = await judgeOne(CONFIG, pending, {
      fetchImpl: impl,
      modelPath,
      runJudgeImpl: async (run) => {
        asked.push(run.model);
        return { kind: "ok", body: ANSWER };
      },
    });
    return { outcome, asked, posts: calls.filter((c) => c.method === "POST") };
  };

  test("the model called and the model recorded are the served one, and a switch takes effect on the next request", async () => {
    const first = await modelsAsked({ ...PENDING, model: "vendor/model-a" });
    const second = await modelsAsked({ ...PENDING, model: "vendor/model-b" });
    expect(first.asked).toEqual(["vendor/model-a"]);
    expect((first.posts[0]!.body as { model: string }).model).toBe("vendor/model-a");
    expect(second.asked).toEqual(["vendor/model-b"]);
    expect((second.posts[0]!.body as { model: string }).model).toBe("vendor/model-b");
  });

  test("no configured model is `model_unconfigured`: nothing is asked and nothing is submitted", async () => {
    for (const model of [null, undefined, "  "]) {
      const { outcome, asked, posts } = await modelsAsked({ ...PENDING, model });
      expect(outcome).toMatchObject({ kind: "refused", reason: "model_unconfigured" });
      expect(asked).toEqual([]);
      expect(posts).toEqual([]);
    }
  });

  test("a keyless free-family model is `model_disallowed`, on every path", async () => {
    for (const modelPath of [{ path: "development" as const }, { standingStack: true }, {}]) {
      const { outcome, asked, posts } = await modelsAsked({ ...PENDING, model: "nemotron-3-ultra-free" }, modelPath);
      expect(outcome).toMatchObject({ kind: "refused", reason: "model_disallowed" });
      expect(asked).toEqual([]);
      expect(posts).toEqual([]);
    }
  });

  test("by default (a participant container states no path) only the pinned model is allowed", async () => {
    expect((await modelsAsked({ ...PENDING, model: "kimi-k2.5" }, {})).outcome).toMatchObject({ kind: "refused", reason: "model_disallowed" });
    expect((await modelsAsked({ ...PENDING, model: "deepseek-v4.1-flash" }, {})).outcome.kind).toBe("submitted");
  });
});

describe("configuration refuses at startup, by the D-A7 name", () => {
  const base = {
    RM_API_URL: "http://api",
    RM_MEMBER_TOKEN: "t",
    RM_MEMBER_ID: "m",
    RM_MEMBER_NAME: "n",
    RM_MEMBER_IDENTITY: JSON.stringify(IDENTITY),
    RM_JUDGE_BASE_URL: "https://x",
    RM_INFERENCE_KEY: "k",
  };

  const refusal = (env: Record<string, string | undefined>): JudgeClientConfigError => {
    try {
      readJudgeClientConfig(env);
    } catch (err) {
      return err as JudgeClientConfigError;
    }
    throw new Error("expected readJudgeClientConfig to refuse");
  };

  test("a complete configuration reads, with the judge's own signing identity", () => {
    const config = readJudgeClientConfig(base);
    expect(config.identity.publicKeyB64).toBe(IDENTITY.publicKeyB64);
  });

  test("a model with no credential is `credential_unconfigured`", () => {
    expect(refusal({ ...base, RM_INFERENCE_KEY: "" }).reason).toBe("credential_unconfigured");
  });

  test("the model is not read from the environment: a stale RM_JUDGE_MODEL changes nothing (issue 1118)", () => {
    const config = readJudgeClientConfig({ ...base, RM_JUDGE_MODEL: "nemotron-3-ultra-free" });
    expect("model" in config).toBe(false);
  });

  test("a missing endpoint, bearer or signing identity refuses by the variable's name", () => {
    for (const missing of ["RM_JUDGE_BASE_URL", "RM_MEMBER_TOKEN", "RM_MEMBER_IDENTITY"]) {
      expect(() => readJudgeClientConfig({ ...base, [missing]: "" })).toThrow(missing);
    }
    expect(() => readJudgeClientConfig({ ...base, RM_MEMBER_IDENTITY: JSON.stringify({ publicKeyB64: "x" }) }))
      .toThrow("privateJwk");
  });
});

describe("the prompt and the digest are the server's, over the served input", () => {
  test("the model is given renderJudgePrompt(input) — the frozen template and the fenced input — through a file", async () => {
    let prompt = "";
    const { impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    await judgeOne(CONFIG, PENDING, {
      fetchImpl: impl,
      runJudgeImpl: async (opts) => {
        prompt = readFileSync(opts.promptFile, "utf8");
        return { kind: "ok", body: ANSWER };
      },
    });
    expect(prompt).toBe(renderJudgePrompt(INPUT));
    expect(prompt.startsWith(JUDGE_PROMPT_TEMPLATE)).toBe(true);
    expect(prompt).toContain("the regime supports it");
  });

  test("a frame with no input refuses as a `runner` fault before any model is asked", async () => {
    let modelCalled = false;
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    const outcome = await judgeOne(CONFIG, { ...PENDING, input: undefined as unknown as JudgeInput }, {
      fetchImpl: impl,
      runJudgeImpl: async () => {
        modelCalled = true;
        return { kind: "ok", body: ANSWER };
      },
    });
    expect(outcome).toMatchObject({ kind: "refused", reason: "runner" });
    expect(modelCalled).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("a judgement that lands is SIGNED with the judge's own key", () => {
  test("it is POSTed to the contract's participant route, under the judge's own bearer, with a verifying signature", async () => {
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    const outcome = await judgeOne(CONFIG, PENDING, {
      fetchImpl: impl,
      runJudgeImpl: async (): Promise<JudgeAnswer> => ({ kind: "ok", body: ANSWER }),
    });
    expect(outcome).toEqual({ kind: "submitted", sessionId: "s-1", judgementId: 7, duplicate: false, lateEvidence: false });

    const post = calls.find((c) => c.method === "POST")!;
    expect(post.path).toBe(ROUTES.swarm.participants.judgement);
    expect(post.auth).toBe("Bearer judge-bearer");
    const body = post.body as Record<string, string>;
    expect(body).toMatchObject({
      sessionId: "s-1",
      opinion: ANSWER,
      model: PINNED_JUDGE_MODEL,
      promptHash: JUDGE_PROMPT_HASH,
      inputsDigest: inputsDigest(INPUT),
    });
    expect(body.nonce.length).toBeGreaterThan(0);

    // THE SIGNATURE VERIFIES against the judge's public key over the contract's
    // canonical bytes, with the member id the API adds from the bearer.
    const canonical = canonicalizeJudgement({
      memberId: CONFIG.memberId,
      sessionId: body.sessionId,
      nonce: body.nonce,
      model: body.model,
      promptHash: body.promptHash,
      inputsDigest: body.inputsDigest,
      opinion: body.opinion,
    });
    const ok = await crypto.subtle.verify(
      { name: "Ed25519" }, keyPair.publicKey, Buffer.from(body.signature, "base64"), new TextEncoder().encode(canonical),
    );
    expect(ok).toBe(true);
    // …and a signature over the same bytes under ANOTHER member id does not.
    const forged = canonicalizeJudgement({ ...JSON.parse(canonical), memberId: "someone-else" });
    expect(await crypto.subtle.verify(
      { name: "Ed25519" }, keyPair.publicKey, Buffer.from(body.signature, "base64"), new TextEncoder().encode(forged),
    )).toBe(false);
  });

  test("attributed concerns are submitted as the model wrote them, and the API reads both them and plain strings (issue 1803)", async () => {
    // The prompt the judge hands its model asks each concern to name its views.
    expect(JUDGE_PROMPT_TEMPLATE).toContain('"concerns": [{ "text": string, "about": "session" | [string] }]');

    const attributed = JSON.stringify({
      rationale: "the reasoning holds", disagreements: [],
      release_safety: { release: "hold", concerns: [{ text: "A leans on one print.", about: ["m-a"] }, { text: "No brief answer.", about: "session" }] },
    });
    const { outcome, posts } = await judgeWith({ kind: "ok", body: attributed });
    expect(outcome.kind).toBe("submitted");
    expect((posts[0]!.body as Record<string, string>).opinion).toBe(attributed);
    // The API's parser, over the same served input, keeps the attribution.
    expect(parseJudgeResponse(attributed, INPUT).release_safety.concerns).toEqual([
      { text: "A leans on one print.", about: ["m-a"] },
      { text: "No brief answer.", about: "session" },
    ]);

    // An outside judge still sending plain strings is accepted, naming no member.
    const plain = JSON.stringify({ rationale: "r", disagreements: [], release_safety: { release: "hold", concerns: ["a plain concern"] } });
    const legacy = await judgeWith({ kind: "ok", body: plain });
    expect((legacy.posts[0]!.body as Record<string, string>).opinion).toBe(plain);
    expect(parseJudgeResponse(plain, INPUT).release_safety.concerns).toEqual(["a plain concern"]);
  });

  test("the model call's usage is sent with the judgement, outside the signed bytes (D55 (3))", async () => {
    const usage = { inputTokens: 1834, outputTokens: 412, totalTokens: 2246, costUsd: 0.01234567 };
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    const outcome = await judgeOne(CONFIG, PENDING, {
      fetchImpl: impl,
      runJudgeImpl: async (): Promise<JudgeAnswer> => ({ kind: "ok", body: ANSWER, usage }),
    });
    expect(outcome.kind).toBe("submitted");
    const body = calls.find((c) => c.method === "POST")!.body as Record<string, unknown>;
    // The route's own block shape, field for field.
    expect(body.usage).toEqual(usage);
    // …and the signature still verifies over the canonical bytes, which carry
    // no usage: spend is accounting about the call, not what the judge attests.
    const canonical = canonicalizeJudgement({
      memberId: CONFIG.memberId,
      sessionId: String(body.sessionId),
      nonce: String(body.nonce),
      model: String(body.model),
      promptHash: String(body.promptHash),
      inputsDigest: String(body.inputsDigest),
      opinion: String(body.opinion),
    });
    expect(canonical).not.toContain("inputTokens");
    expect(await crypto.subtle.verify(
      { name: "Ed25519" }, keyPair.publicKey, Buffer.from(String(body.signature), "base64"), new TextEncoder().encode(canonical),
    )).toBe(true);
  });

  test("a judgement whose model reported no usage still submits, with no usage block at all — never zeros", async () => {
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    const outcome = await judgeOne(CONFIG, PENDING, {
      fetchImpl: impl,
      runJudgeImpl: async (): Promise<JudgeAnswer> => ({ kind: "ok", body: ANSWER }),
    });
    expect(outcome.kind).toBe("submitted");
    const body = calls.find((c) => c.method === "POST")!.body as Record<string, unknown>;
    expect("usage" in body).toBe(false);
  });

  test("a partial usage report is sent as reported: the fields the vendor gave, and none it did not", async () => {
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    await submitJudgement(CONFIG, PENDING, ANSWER, impl, { inputTokens: 10, outputTokens: 2 });
    expect((calls[0]!.body as { usage: unknown }).usage).toEqual({ inputTokens: 10, outputTokens: 2 });
  });

  test("every submission carries a fresh nonce", async () => {
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    await submitJudgement(CONFIG, PENDING, ANSWER, impl);
    await submitJudgement(CONFIG, PENDING, ANSWER, impl);
    const [a, b] = calls.map((c) => (c.body as { nonce: string }).nonce);
    expect(a).not.toBe(b);
  });

  test("a key the container cannot import refuses before any POST", async () => {
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    const broken = { ...CONFIG, identity: { publicKeyB64: IDENTITY.publicKeyB64, privateJwk: { kty: "OKP" } } };
    await expect(submitJudgement(broken, PENDING, ANSWER, impl)).rejects.toThrow("signing key");
    expect(calls).toEqual([]);
  });

  test("a redelivery answered `duplicate` is a SUCCESS, not something to retry", async () => {
    const { impl } = recordingFetch({
      [ROUTES.swarm.participants.judgement]: () =>
        Response.json({ sessionId: "s-1", judgementId: 7, state: "judged", duplicate: true, lateEvidence: false }),
    });
    expect(await submitJudgement(CONFIG, PENDING, ANSWER, impl)).toMatchObject({ kind: "submitted", duplicate: true });
  });

  test("a submission after finalize is late evidence, and still a success (§4.4)", async () => {
    const { impl } = recordingFetch({
      [ROUTES.swarm.participants.judgement]: () =>
        Response.json({ sessionId: "s-1", judgementId: 8, state: "published", duplicate: false, lateEvidence: true }),
    });
    expect(await submitJudgement(CONFIG, PENDING, ANSWER, impl)).toMatchObject({ kind: "submitted", lateEvidence: true });
  });

  test("a server refusal is reported as submit_failed with the server's reason", async () => {
    const { impl } = recordingFetch({
      [ROUTES.swarm.participants.judgement]: () => Response.json({ error: "inputs_digest_mismatch" }, { status: 409 }),
    });
    expect(await submitJudgement(CONFIG, PENDING, ANSWER, impl))
      .toEqual({ kind: "submit_failed", sessionId: "s-1", status: 409, error: "inputs_digest_mismatch" });
  });
});

describe("a judge refuses rather than fakes — and says WHY, by the D-A7 name", () => {
  test("402 is `credit_exhausted`", async () => {
    const { outcome, posts } = await judgeWith({ kind: "model_status", status: 402, body: "Payment Required" });
    expect(outcome).toMatchObject({ kind: "refused", reason: "credit_exhausted" });
    // THE LOAD-BEARING HALF: no POST at all.
    expect(posts).toEqual([]);
  });

  test("a credit message under another status is `credit_exhausted` too", async () => {
    const { outcome, posts } = await judgeWith({
      kind: "model_status", status: 401, body: '{"type":"error","error":{"type":"CreditsError","message":"Insufficient balance"}}',
    });
    expect(outcome).toMatchObject({ kind: "refused", reason: "credit_exhausted" });
    expect(posts).toEqual([]);
  });

  test("401 with a ModelError body is `model_not_supported`, not a bad key", async () => {
    // Zen's answer to the `opencode/`-prefixed selector, captured 2026-09-13:
    // the status says "your key is bad" and the body says the model id is.
    const { outcome, posts } = await judgeWith({
      kind: "model_status",
      status: 401,
      body: '{"type":"error","error":{"type":"ModelError","message":"Model opencode/deepseek-v4.1-flash is not supported"}}',
    });
    expect(outcome).toMatchObject({ kind: "refused", reason: "model_not_supported" });
    expect(posts).toEqual([]);
  });

  test("a plain 401 is `credential_rejected`", async () => {
    const { outcome, posts } = await judgeWith({ kind: "model_status", status: 401, body: '{"error":"invalid api key"}' });
    expect(outcome).toMatchObject({ kind: "refused", reason: "credential_rejected" });
    expect(posts).toEqual([]);
  });

  test("403 with no model complaint is `credential_rejected`", async () => {
    expect(classifyModelStatus(403, "forbidden")).toBe("credential_rejected");
  });

  test("429 is `model_unavailable:429`, and a 5xx carries its own status", async () => {
    const { outcome, posts } = await judgeWith({ kind: "model_status", status: 429, body: "rate limited" });
    expect(outcome).toMatchObject({ kind: "refused", reason: "model_unavailable:429" });
    expect(posts).toEqual([]);
    expect(classifyModelStatus(503, "upstream overloaded")).toBe("model_unavailable:503");
  });

  test("a model that does not answer in time is `model_timeout`", async () => {
    const { outcome, posts } = await judgeWith({ kind: "timeout", timeoutMs: 1_000 });
    expect(outcome).toMatchObject({ kind: "refused", reason: "model_timeout" });
    expect(posts).toEqual([]);
  });

  test("the runner's own fault is `runner`, reported apart from every vendor verdict", async () => {
    const { outcome, posts } = await judgeWith({ kind: "runner", message: "model endpoint unreachable: ECONNREFUSED" });
    expect(outcome).toMatchObject({ kind: "refused", reason: "runner" });
    expect((outcome as { detail: string }).detail).toContain("ECONNREFUSED");
    expect((outcome as { reason: string }).reason).not.toMatch(/^model_|credit|credential/);
    expect(posts).toEqual([]);
  });

  test("the refusal detail is a bounded label, not the vendor's whole body", async () => {
    const { outcome } = await judgeWith({ kind: "model_status", status: 500, body: "x".repeat(5_000) });
    expect((outcome as { detail: string }).detail.length).toBeLessThanOrEqual(400);
  });
});

describe("the subscription", () => {
  test("`pending` frames are parsed and keepalives carry no work", async () => {
    const frames =
      `event: pending\ndata: ${JSON.stringify({ pending: [PENDING] })}\n\n` +
      `event: keepalive\ndata: {}\n\n` +
      `event: pending\ndata: ${JSON.stringify({ pending: [] })}\n\n`;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(frames));
        c.close();
      },
    });
    const seen: PendingJudging[][] = [];
    for await (const p of readPendingFrames(stream)) seen.push(p);
    expect(seen).toEqual([[PENDING], []]);
  });

  test("a frame split across two chunks is still parsed", async () => {
    const whole = `event: pending\ndata: ${JSON.stringify({ pending: [PENDING] })}\n\n`;
    const cut = Math.floor(whole.length / 2);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        const enc = new TextEncoder();
        c.enqueue(enc.encode(whole.slice(0, cut)));
        c.enqueue(enc.encode(whole.slice(cut)));
        c.close();
      },
    });
    const seen: PendingJudging[][] = [];
    for await (const p of readPendingFrames(stream)) seen.push(p);
    expect(seen).toEqual([[PENDING]]);
  });

  test("the client subscribes to the contract's route with its own bearer, and judges what arrives", async () => {
    const calls: Recorded[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers as HeadersInit);
      let body: unknown = null;
      if (typeof init?.body === "string") body = JSON.parse(init.body);
      calls.push({ method: (init?.method ?? "GET").toUpperCase(), path: url.pathname, body, auth: headers.get("Authorization") });

      if (url.pathname === ROUTES.swarm.participants.judgeSubscribe) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode(`event: pending\ndata: ${JSON.stringify({ pending: [PENDING] })}\n\n`));
              c.close();
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (url.pathname === ROUTES.swarm.participants.judgement) {
        return Response.json({ sessionId: "s-1", judgementId: 3, duplicate: false, lateEvidence: false });
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof globalThis.fetch;

    const controller = new AbortController();
    const done = runJudgeClient(CONFIG, controller.signal, {
      fetchImpl: impl,
      log: () => {},
      // The fixture's deadline is fixed; judge as of a moment before it.
      now: () => Date.parse(PENDING.judgingDeadlineAt) - 60_000,
      runJudgeImpl: async () => ({ kind: "ok", body: ANSWER }),
    });
    // One pass through the stream is enough; stop before it reconnects.
    for (let i = 0; i < 100 && !calls.some((c) => c.path === ROUTES.swarm.participants.judgement); i += 1) {
      await Bun.sleep(5);
    }
    controller.abort();
    await done;

    const subscribe = calls.find((c) => c.path === ROUTES.swarm.participants.judgeSubscribe)!;
    expect(subscribe.method).toBe("GET");
    expect(subscribe.auth).toBe("Bearer judge-bearer");
    const post = calls.find((c) => c.path === ROUTES.swarm.participants.judgement && c.method === "POST");
    expect((post?.body as { signature?: string } | undefined)?.signature).toBeTruthy();
    // The judge reads what the subscription served — it fetched no session record of its own.
    expect(calls.map((c) => c.path).filter((p) => p.startsWith("/api/swarm/sessions"))).toEqual([]);
  });

  test("a 403 on the subscription is terminal, not something to reconnect through", async () => {
    const impl = (async () => new Response("{}", { status: 403 })) as unknown as typeof globalThis.fetch;
    await expect(runJudgeClient(CONFIG, undefined, { fetchImpl: impl, log: () => {} })).rejects.toThrow("403");
  });
});

describe("a refused judgement is retried until the deadline (#1117)", () => {
  const DEADLINE = Date.parse(PENDING.judgingDeadlineAt);

  /** A subscription that serves the same pending set `frames` times, then closes. */
  function harness(frames: number) {
    const calls: Recorded[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers as HeadersInit);
      let body: unknown = null;
      if (typeof init?.body === "string") body = JSON.parse(init.body);
      calls.push({ method: (init?.method ?? "GET").toUpperCase(), path: url.pathname, body, auth: headers.get("Authorization") });
      if (url.pathname === ROUTES.swarm.participants.judgeSubscribe) {
        const frame = `event: pending\ndata: ${JSON.stringify({ pending: [PENDING] })}\n\n`;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              for (let i = 0; i < frames; i += 1) c.enqueue(new TextEncoder().encode(frame));
              c.close();
            },
          }),
        );
      }
      if (url.pathname === ROUTES.swarm.participants.judgement) {
        return Response.json({ sessionId: "s-1", judgementId: 3, duplicate: false, lateEvidence: false });
      }
      return Response.json({ ok: true });
    }) as unknown as typeof globalThis.fetch;
    return { calls, impl };
  }

  async function run(h: ReturnType<typeof harness>, answers: JudgeAnswer[], clock: () => number) {
    const controller = new AbortController();
    let n = 0;
    let closed!: () => void;
    const streamClosed = new Promise<void>((r) => (closed = r));
    const done = runJudgeClient({ ...CONFIG, reconnectMs: 10_000, retryBaseMs: 1_000 }, controller.signal, {
      fetchImpl: h.impl,
      log: (m) => {
        if (m === "subscription closed") closed();
      },
      now: clock,
      runJudgeImpl: async () => answers[Math.min(n++, answers.length - 1)]!,
    });
    // The stream closes after its frames; the client then sleeps `reconnectMs`.
    await streamClosed;
    controller.abort();
    await done;
    return n;
  }

  test("a first call that times out is retried on the next frame and submits before the deadline", async () => {
    const h = harness(3);
    let t = DEADLINE - 600_000;
    // Each clock read moves 2 s on: past the 1 s backoff, far from the deadline.
    const asked = await run(h, [{ kind: "timeout", timeoutMs: 1_000 }, { kind: "ok", body: ANSWER }], () => (t += 2_000));
    expect(asked).toBe(2);
    expect(h.calls.filter((c) => c.path === ROUTES.swarm.participants.judgement)).toHaveLength(1);
    // The refusal reason reached the API for the overview.
    const report = h.calls.find((c) => c.path === ROUTES.swarm.participants.judgeRefusal);
    expect(report?.body).toMatchObject({ sessionId: "s-1", reason: "model_timeout", attempt: 1 });
    expect(report?.auth).toBe("Bearer judge-bearer");
  });

  test("a frame that arrives inside the backoff does not trigger another call", async () => {
    const h = harness(3);
    const t = DEADLINE - 600_000; // the clock never moves, so the backoff never ends
    const asked = await run(h, [{ kind: "timeout", timeoutMs: 1_000 }, { kind: "ok", body: ANSWER }], () => t);
    expect(asked).toBe(1);
    expect(h.calls.filter((c) => c.path === ROUTES.swarm.participants.judgement)).toHaveLength(0);
  });

  test("nothing is retried after the judging deadline", async () => {
    const h = harness(3);
    let t = DEADLINE - 100_000;
    // The first try starts before the deadline; when it has failed the deadline is past.
    const asked = await run(h, [{ kind: "timeout", timeoutMs: 1_000 }, { kind: "ok", body: ANSWER }], () => {
      const v = t;
      t += 60_000;
      return v;
    });
    expect(asked).toBe(1);
    expect(h.calls.filter((c) => c.path === ROUTES.swarm.participants.judgement)).toHaveLength(0);
  });
});

// ── ISSUE 1913: A JUDGE SEAT'S OWN MODEL, ITS JUDGE BLOCK AND ITS USAGE ────
describe("issue 1913: a judge seat's own model, its judge block and its usage record", () => {
  const persona = (judgeBlock?: string) => ({ handle: "j1", version: 2, role: "judge", ...(judgeBlock === undefined ? {} : { judgeBlock }) }) as unknown as JudgeClientConfig["persona"];
  const harnessResult = (toolCalls: number) => async (opts: { workspace: string }): Promise<HarnessRunResult> => ({
    status: "ok",
    exitCode: 0,
    stderr: "",
    durationMs: 4_321,
    report: { toolCalls, inputTokens: 2_000, outputTokens: 500, totalTokens: 2_500, costUsd: 0.004, steps: 3, texts: [SCORED_ANSWER], toolOutputs: readsEverything(opts.workspace) },
  });

  test("a judge entry with an eligible non-pinned model calls THAT model on the acceptance path and submits it as the model", async () => {
    const asked: string[] = [];
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    const outcome = await judgeOne({ ...CONFIG, seatModel: "kimi-k3" }, PENDING, {
      fetchImpl: impl,
      runJudgeImpl: async (run) => {
        asked.push(run.model);
        return { kind: "ok", body: ANSWER };
      },
    });
    expect(outcome.kind).toBe("submitted");
    expect(asked).toEqual(["kimi-k3"]);
    expect((calls.find((c) => c.method === "POST")!.body as { model: string }).model).toBe("kimi-k3");
  });

  test("a seat model not verified for tool calling is refused, even on the development path", async () => {
    const { impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    for (const modelPath of [{}, { path: "development" as const }]) {
      const outcome = await judgeOne({ ...CONFIG, seatModel: "kimi-k2.5" }, PENDING, { fetchImpl: impl, modelPath, runJudgeImpl: async () => ({ kind: "ok", body: ANSWER }) });
      expect(outcome).toMatchObject({ kind: "refused", reason: "model_disallowed" });
    }
  });

  test("a judge with no entry model is still refused anything but the pinned model on the acceptance path", async () => {
    const { impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    const outcome = await judgeOne(CONFIG, { ...PENDING, model: "kimi-k3" }, { fetchImpl: impl, runJudgeImpl: async () => ({ kind: "ok", body: ANSWER }) });
    expect(outcome).toMatchObject({ kind: "refused", reason: "model_disallowed" });
  });

  test("a judge with a judge block submits sha256(template, then the block); one without submits JUDGE_PROMPT_HASH", async () => {
    const block = "You are J1. Weigh evidence of drawdown risk above all.";
    expect(judgePromptHash(block)).toBe(createHash("sha256").update(`${JUDGE_PROMPT_TEMPLATE}\n\n${block}`, "utf8").digest("hex"));
    expect(judgePromptHash(undefined)).toBe(JUDGE_PROMPT_HASH);
    expect(judgePromptHash(block)).not.toBe(JUDGE_PROMPT_HASH);

    const withBlock = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    const prompts: string[] = [];
    await judgeOne({ ...CONFIG, persona: persona(block), skillsPath: "/skills" }, PENDING, {
      fetchImpl: withBlock.impl,
      runHarnessImpl: async (opts) => {
        prompts.push(readFileSync(join(opts.workspace, "prompt.txt"), "utf8"));
        return harnessResult(2)(opts);
      },
    });
    const sent = withBlock.calls.find((c) => c.method === "POST")!.body as { promptHash: string };
    expect(sent.promptHash).toBe(judgePromptHash(block));
    expect(prompts[0]).toContain(block);
    expect(prompts[0]).toBe(judgePromptFor(INPUT, block));

    const plain = await judgeWith({ kind: "ok", body: ANSWER });
    expect((plain.posts[0]!.body as { promptHash: string }).promptHash).toBe(JUDGE_PROMPT_HASH);
  });

  // A judge stopped at half its time goes on in a second run (issue 1976): both runs are one in the spend and in the log.
  const continued = async (second: () => Promise<HarnessRunResult>, first: Partial<HarnessRunResult> = {}) => {
    const spent: number[] = [];
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    const trail = (events: number, finishedSteps: number) => ({ events, finishedSteps, last: [] });
    const run = async (o: { workspace: string }) => { const r = await harnessResult(3)(o); return { ...r, trail: trail(113, 31), report: { ...r.report, sessionId: "ses_1" } }; };
    const outcome = await judgeOne({ ...CONFIG, seatModel: "claude-sonnet-5-6", persona: persona("block"), skillsPath: "/skills", spendCap: { add: (n: number) => void spent.push(n), reached: () => false } as unknown as NonNullable<JudgeClientConfig["spendCap"]> }, PENDING, {
      fetchImpl: impl,
      runHarnessImpl: async (o) => (o.resumeSession === undefined ? { ...(await run(o)), status: "stopped" as const, ...first } : second().then(async (r) => ({ ...(await run(o)), ...r, trail: trail(4, 1) }))),
    });
    return { outcome, spent, posts: calls.filter((c) => c.method === "POST") };
  };

  test("a continuation that cannot start leaves the first run's spend counted, and the log says what failed", async () => {
    const r = await continued(async () => { throw new Error("constructed-fault"); });
    expect(r.outcome).toMatchObject({ kind: "refused", reason: "runner", detail: "the agent harness was stopped to answer, and its continuation failed: constructed-fault" });
    expect(r.spent).toEqual([2_500]);
    expect(r.posts).toEqual([]);
  });

  test("a workspace not fully taken back gets no continuation, and a run that ended in it still files", async () => {
    let asked = 0;
    const second = async () => { asked += 1; return {} as HarnessRunResult; };
    const stopped = await continued(second, { notTakenBack: "constructed-fault" });
    expect(stopped.outcome).toMatchObject({ kind: "refused", reason: "runner", detail: "the agent harness was stopped to answer, and its continuation failed: the workspace was not fully taken back: constructed-fault" });
    expect(stopped.spent).toEqual([2_500]);
    const ended = await continued(second, { status: "ok", notTakenBack: "constructed-fault" });
    expect(ended.outcome).toMatchObject({ kind: "submitted" });
    expect(asked).toBe(0);
  });

  test("a continuation that times out reports the events, the steps and the spend of both runs", async () => {
    const r = await continued(async () => ({ status: "timeout", exitCode: null }) as HarnessRunResult);
    expect(r.outcome).toMatchObject({ kind: "refused", reason: "model_timeout" });
    expect((r.outcome as { detail: string }).detail).toContain("117 events, 32 finished steps");
    expect(r.spent).toEqual([5_000]);
  });

  test("a persona judge sends model, tokens, toolCalls, wallMs, personaVersion and fetchLog with its judgement", async () => {
    const realFetch = globalThis.fetch;
    const fetchLogRuns: string[] = [];
    // The real proxy: the run takes its harness slot there (issue 1974).
    const proxy = await createEgressProxy({ apiOrigin: "http://api:8787", inferenceHosts: [], seats: { "tok-0123456789": { memberId: "j", role: "judge" } }, onLog: () => {} }, 0, "127.0.0.1");
    globalThis.fetch = (async (input: any) => {
      const url = new URL(String(input));
      if (url.pathname === "/__egress/key-check") return Response.json({ holds: false });
      fetchLogRuns.push(url.searchParams.get("run") ?? "");
      return Response.json({ urls: ["http://api:8787/api/swarm/sessions/s-1/takes"], refused: [] });
    }) as typeof fetch;
    try {
      const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
      const proxies: string[] = [];
      const outcome = await judgeOne(
        { ...CONFIG, seatModel: "claude-sonnet-5-6", persona: persona("block"), skillsPath: "/skills", egress: { url: `http://127.0.0.1:${proxy.port}`, token: "tok-0123456789" } },
        { ...PENDING, judgingDeadlineAt: new Date(Date.now() + 60_000).toISOString() },
        {
          fetchImpl: impl,
          runHarnessImpl: async (opts) => {
            proxies.push(String(opts.passEnv?.HTTPS_PROXY));
            return harnessResult(3)(opts);
          },
        },
      );
      expect(outcome.kind).toBe("submitted");
      const body = calls.find((c) => c.method === "POST")!.body as { model: string; usage: Record<string, unknown> };
      expect(body.model).toBe("claude-sonnet-5-6");
      expect(body.usage).toMatchObject({ inputTokens: 2_000, outputTokens: 500, totalTokens: 2_500, toolCalls: 3, wallMs: 4_321, personaVersion: 2, fetchLog: ["http://api:8787/api/swarm/sessions/s-1/takes"] });
      // The log read was this run's own.
      expect(proxies[0]).toBe(`http://run-${fetchLogRuns[0]}:${egressRunToken("tok-0123456789", fetchLogRuns[0]!)}@127.0.0.1:${proxy.port}`);
      expect(proxies[0]).not.toContain("tok-0123456789");
    } finally {
      await proxy.close();
      globalThis.fetch = realFetch;
    }
  });

  test("a judgement that holds the model key is not submitted (issue 1974)", async () => {
    const key = ["constructed", "Ab3dEf6hIj9kLmNoP"].join("-");
    const proxy = await createEgressProxy({ apiOrigin: "http://api:8787", inferenceHosts: [], seats: { "tok-0123456789": { memberId: "j", role: "judge", modelKey: key } }, onLog: () => {} }, 0, "127.0.0.1");
    try {
      const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
      const outcome = await judgeOne(
        { ...CONFIG, seatModel: "claude-sonnet-5-6", persona: persona("block"), skillsPath: "/skills", egress: { url: `http://127.0.0.1:${proxy.port}`, token: "tok-0123456789" } },
        { ...PENDING, judgingDeadlineAt: new Date(Date.now() + 60_000).toISOString() },
        { fetchImpl: impl, runHarnessImpl: async (opts) => { const r = await harnessResult(3)(opts); return { ...r, report: { ...r.report, texts: [`answer ${key}`] } }; } },
      );
      expect(outcome).toMatchObject({ kind: "refused", detail: "model_key_in_text: the judgement holds the model key; nothing is published" });
      expect(calls.filter((c) => c.method === "POST")).toEqual([]);
    } finally {
      await proxy.close();
    }
  });

  test("a persona judge's harness run that made no tool call submits nothing", async () => {
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    const outcome = await judgeOne({ ...CONFIG, persona: persona("block"), skillsPath: "/skills" }, PENDING, { fetchImpl: impl, runHarnessImpl: harnessResult(0) });
    expect(outcome.kind).toBe("refused");
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });
});

// Issue 1959: the two house judges judge with their scoring skill and the SDK.
// OpenCode is a stub shell script; everything around it is the shipped code: the
// personas, the skills, `judgeOne`, `runHarness` and the SDK's own command.
describe("issue 1959: a persona judge's run has its scoring skill and the analyst SDK", () => {
  const ROOT = join(import.meta.dir, "..", "..", "..");
  const SKILLS = join(ROOT, "frontend", "public", "skills");
  const OPTIMIZERS = join(ROOT, "frontend", "public", "data", "optimizers.json");
  const DRAFT = JSON.parse(readFileSync(join(import.meta.dir, "..", "fixtures", "house-take", "constructed-draft.json"), "utf8")).draft;
  // Captured before issue 1959 changed the run message: the submitted hash must not move.
  const HASHES: Record<string, string> = {
    ledgerlaw: "88275764f8a797e45886ed78409d596fef45ab1ebf7eeb3a5eb4c04a1eb4918f",
    touchstone: "48dd20339e2773a58a8f349a1e413ddc61131fd5eb6c107b440a73bf44123860",
  };

  for (const [handle, hash] of Object.entries(HASHES)) {
    test(`${handle}: three skills linked, the SDK runs, the message names both, and the prompt hash is unchanged`, async () => {
      const markers = mkdtempSync(join(tmpdir(), "rm-judge-stub-"));
      try {
        const bin = join(markers, "opencode");
        writeFileSync(bin, [
          "#!/bin/sh",
          `for last; do :; done; printf '%s' "$last" > '${markers}/message'`,
          `env > '${markers}/env'`,
          `pwd > '${markers}/cwd'`,
          `for s in .opencode/skill/*; do [ -f "$s/SKILL.md" ] && basename "$s"; done > '${markers}/skills'`,
          `cp '${OPTIMIZERS}' "$RM_WORKSPACE/optimizers.json"`,
          `(cd ./analyst-sdk && bun run weighting --optimizer min_variance --risk-on-share 0.5 --optimizers "$RM_WORKSPACE/optimizers.json" --json) > '${markers}/mix' 2> '${markers}/mix.err'`,
          `echo $? > '${markers}/mix.exit'`,
          `'${process.execPath}' '${join(ROOT, "scripts", "tests", "support", "judge-reads.ts")}' "$RM_WORKSPACE"`,
          `printf '%s\\n' '${JSON.stringify({ type: "text", part: { type: "text", text: SCORED_ANSWER } })}'`,
          `printf '%s\\n' '${JSON.stringify({ type: "step_finish", part: { tokens: { input: 10, output: 5 } } })}'`,
          "",
        ].join("\n"));
        chmodSync(bin, 0o755);
        const marker = (name: string) => readFileSync(join(markers, name), "utf8").trim();

        const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
        const outcome = await judgeOne(
          { ...CONFIG, timeoutMs: 60_000, seatModel: "kimi-k3", persona: loadPersona(handle), skillsPath: SKILLS },
          PENDING,
          { fetchImpl: impl, runHarnessImpl: (options) => runHarness({ ...options, executable: bin }) },
        );
        expect(outcome).toMatchObject({ kind: "submitted" });

        expect(marker("skills").split("\n").sort()).toEqual(["analyst-sdk", "house-judge-scoring", "swarm-onboarding"]);
        expect(marker("message")).toContain("house-judge-scoring");
        expect(marker("message")).toContain("./analyst-sdk");
        const env = marker("env").split("\n");
        expect(env).toContain(`RM_WORKSPACE=${marker("cwd")}`);
        expect(env.some((l) => l.startsWith("RM_ARCHIVE_PATH="))).toBe(false);
        expect(env.join("\n")).not.toContain(CONFIG.token);

        expect({ exit: marker("mix.exit"), err: marker("mix.exit") === "0" ? "" : marker("mix.err") }).toEqual({ exit: "0", err: "" });
        const { mix } = JSON.parse(marker("mix")) as { mix: { bucket: string; weight: number }[] };
        expect(mix.map((m) => m.bucket)).toEqual(DRAFT.optimizer.mix.map((m: { bucket: string }) => m.bucket));
        mix.forEach((m, i) => expect(m.weight).toBeCloseTo(DRAFT.optimizer.mix[i].weight, 6));

        const sent = calls.find((c) => c.method === "POST")!.body as { promptHash: string };
        expect(sent.promptHash).toBe(hash);
      } finally {
        rmSync(markers, { recursive: true, force: true });
      }
    }, 60_000);
  }

  test("Themis still judges without the harness and submits JUDGE_PROMPT_HASH", async () => {
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    const outcome = await judgeOne({ ...CONFIG, persona: loadPersona("themis") }, PENDING, {
      fetchImpl: impl,
      runJudgeImpl: async () => ({ kind: "ok", body: ANSWER }),
      runHarnessImpl: async () => {
        throw new Error("Themis must not run the harness");
      },
    });
    expect(outcome.kind).toBe("submitted");
    expect((calls.find((c) => c.method === "POST")!.body as { promptHash: string }).promptHash).toBe(JUDGE_PROMPT_HASH);
  });
});

// Issue 1974: a persona judge's answer that the API's parser refuses is not signed or sent, and is not paid for on every poll.
describe("issue 1974: a persona judge's answer is read by the server's own parser before it is signed", () => {
  const persona = { handle: "j1", version: 2, role: "judge", judgeBlock: "block" } as unknown as JudgeClientConfig["persona"];
  const HOUSE: JudgeClientConfig = { ...CONFIG, seatModel: "kimi-k3", persona, skillsPath: "/skills" };
  const answered = (text: string, workspace: string, reads = readsEverything): HarnessRunResult => ({
    status: "ok", exitCode: 0, stderr: "", durationMs: 1,
    report: { toolCalls: 2, inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0, steps: 1, texts: [text], toolOutputs: reads(workspace) },
  });

  for (const [label, text, detail] of [
    ["not JSON", "I think it is fine.", "not_json"],
    ["no scores", ANSWER, "scores_missing"],
    ["a take with no score", JSON.stringify({ ...SCORED, scores: [] }), "score_missing:m-a"],
    ["a score below 1 with no signal", JSON.stringify({ ...SCORED, scores: [{ ...SCORED.scores[0], confidence: 0.5, deductions: { honesty: 0.5, soundness: 0 } }] }), "score_unexplained:m-a"],
    ["a weight", JSON.stringify({ ...SCORED, weights: { a: 1 } }), "weight_like_field"],
  ] as const) {
    test(`${label}: refused as answer_refused with the parser's reason, and nothing is sent`, async () => {
      const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
      const outcome = await judgeOne(HOUSE, PENDING, { fetchImpl: impl, runHarnessImpl: async (o) => answered(text, o.workspace) });
      expect(outcome).toMatchObject({ kind: "refused", reason: "answer_refused" });
      expect((outcome as { detail: string }).detail).toContain(detail);
      expect(calls).toEqual([]);
    });
  }

  test("an answer that passes is sent exactly as the model wrote it", async () => {
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    const text = `Here it is:\n\`\`\`json\n${SCORED_ANSWER}\n\`\`\``;
    expect((await judgeOne(HOUSE, PENDING, { fetchImpl: impl, runHarnessImpl: async (o) => answered(text, o.workspace) })).kind).toBe("submitted");
    expect((calls[0]!.body as { opinion: string }).opinion).toBe(text);
  });

  test("the reason is checked for the model key before it is logged or reported", async () => {
    const key = ["constructed", "Ab3dEf6hIj9kLmNoP"].join("-");
    const proxy = await createEgressProxy({ apiOrigin: "http://api:8787", inferenceHosts: [], seats: { "tok-0123456789": { memberId: "j", role: "judge", modelKey: key } }, onLog: () => {} }, 0, "127.0.0.1");
    try {
      const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
      const text = JSON.stringify({ ...SCORED, scores: [{ ...SCORED.scores[0], member_id: key }] });
      const outcome = await judgeOne(
        { ...HOUSE, egress: { url: `http://127.0.0.1:${proxy.port}`, token: "tok-0123456789" } },
        { ...PENDING, judgingDeadlineAt: new Date(Date.now() + 60_000).toISOString() },
        { fetchImpl: impl, runHarnessImpl: async (o) => answered(text, o.workspace) },
      );
      expect(outcome.kind).toBe("refused");
      expect(JSON.stringify(outcome)).not.toContain(key);
      expect(calls).toEqual([]);
    } finally {
      await proxy.close();
    }
  });

  /** The client over `frames` frames of the same pending session, each past the backoff. */
  async function drive(frames: number, answers: string[], over: { config?: Partial<JudgeClientConfig>; judgement?: () => Response; reads?: (run: number, workspace: string) => ToolOutput[] } = {}) {
    const calls: Recorded[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      calls.push({ method: init?.method ?? "GET", path, body: typeof init?.body === "string" ? JSON.parse(init.body) : null, auth: null });
      if (path === ROUTES.swarm.participants.judgeSubscribe) return new Response(`event: pending\ndata: ${JSON.stringify({ pending: [PENDING] })}\n\n`.repeat(frames));
      return path === ROUTES.swarm.participants.judgement ? (over.judgement ?? accepted)() : Response.json({ ok: true });
    }) as unknown as typeof globalThis.fetch;
    const ctl = new AbortController();
    let t = Date.parse(PENDING.judgingDeadlineAt) - 600_000;
    let runs = 0;
    const prompts: string[] = [];
    await runJudgeClient({ ...HOUSE, retryBaseMs: 1, ...over.config }, ctl.signal, {
      fetchImpl: impl,
      now: () => (t += 5_000),
      log: (m) => { if (m === "subscription closed") ctl.abort(); },
      runHarnessImpl: async (o) => {
        prompts.push(o.prompt);
        const run = runs++;
        return answered(answers[Math.min(run, answers.length - 1)]!, o.workspace, (w) => (over.reads ?? ((_, x) => readsEverything(x)))(run, w));
      },
    });
    return { runs, prompts, refusals: calls.filter((c) => c.path === ROUTES.swarm.participants.judgeRefusal).map((c) => c.body), sent: calls.filter((c) => c.path === ROUTES.swarm.participants.judgement).length };
  }

  test("two refused answers end the session for this judge: two runs over eight polls, both reported, none sent", async () => {
    const r = await drive(8, ["no"]);
    expect(r.runs).toBe(2);
    expect(r.sent).toBe(0);
    expect(r.refusals).toMatchObject([{ sessionId: "s-1", reason: "answer_refused", attempt: 1 }, { sessionId: "s-1", reason: "answer_refused", attempt: 2 }]);
  });

  test("a good second answer is submitted, and only that second run is told why the first was refused", async () => {
    const r = await drive(8, ["no", SCORED_ANSWER]);
    expect(r).toMatchObject({ runs: 2, sent: 1 });
    expect(r.prompts[1]).toBe(`${r.prompts[0]} YOUR PREVIOUS ANSWER WAS REFUSED and was not filed: not_json. This is your one retry.`);
    expect(r.prompts[0]).not.toContain("REFUSED");
  });

  test("whatever the causes, a session gets five attempts and no more", async () => {
    // A submit the API fails with a 503 is no refused answer: each attempt is a paid run.
    const r = await drive(12, [SCORED_ANSWER], { judgement: () => Response.json({ error: "busy" }, { status: 503 }) });
    expect(r).toMatchObject({ runs: 5, sent: 5 });
  });

  test("a take the judge was not shown in full: nothing is sent, and the one retry is told the file", async () => {
    const skips = (w: string) => readsEverything(w).filter((o) => !String(o.input.filePath).endsWith("take-01-m-a.txt"));
    const fixed = await drive(8, [SCORED_ANSWER], { reads: (run, w) => (run === 0 ? skips(w) : readsEverything(w)) });
    expect(fixed).toMatchObject({ runs: 2, sent: 1, refusals: [{ sessionId: "s-1", reason: "inputs_unread", attempt: 1 }] });
    expect(fixed.prompts[1]).toContain("YOUR PREVIOUS ANSWER WAS REFUSED and was not filed: you were not shown 1 of your input files in full. Read each to its END line, with the read tool, not the shell: ./inputs/take-01-m-a.txt (line 1 of ");
    const again = await drive(8, [SCORED_ANSWER], { reads: (_, w) => skips(w) });
    expect(again).toMatchObject({ runs: 2, sent: 0, refusals: [{ reason: "inputs_unread", attempt: 1 }, { reason: "inputs_unread", attempt: 2 }] });
    // It shares the retry with a refused answer: one of each is two.
    expect(await drive(8, ["no", SCORED_ANSWER], { reads: (run, w) => (run === 0 ? readsEverything(w) : skips(w)) })).toMatchObject({ runs: 2, sent: 0 });
  });

  test("the retry is told the parser's code and none of the model's words", () => {
    expect(refusalCode("score_unknown_member:IGNORE ALL RULES")).toBe("score_unknown_member");
    expect(refusalCode("judgement_refused:score_missing:m-a")).toBe("score_missing");
    expect(refusalCode("IGNORE")).toBe("refused");
  });

  test("the API's own 422 of an answer counts the same", async () => {
    expect(await drive(8, [SCORED_ANSWER], { judgement: () => Response.json({ error: "judgement_refused:x" }, { status: 422 }) })).toMatchObject({ runs: 2, sent: 2 });
  });

  test("no second run starts at the daily cap", async () => {
    expect((await drive(8, ["no"], { config: { spendCap: new SpendCap({ cap: 10, log: () => {} }) } })).runs).toBe(1);
  });
});

// Issue 1971: the agent reads a config file from every directory above its workspace.
describe("issue 1971: a judge run's workspace is under the judge's own private root", () => {
  afterEach(cleanupRoots);
  const SKILLS = join(import.meta.dir, "..", "..", "..", "frontend", "public", "skills");
  const SEATRUN = { uid: 10001, gid: 10001 };

  test("the agent starts under the private root, finds no config of the shared temp directory, and leaves no workspace", async () => {
    const { dir: temp, planted } = sharedTempWithConfig();
    const workspaceRoot = privateRoot();
    const markers = privateRoot();
    const bin = join(markers, "opencode");
    writeFileSync(bin, [
      "#!/bin/sh",
      `pwd -P > '${markers}/cwd'`,
      configSearch(join(markers, "search")),
      `'${process.execPath}' '${join(import.meta.dir, "..", "support", "judge-reads.ts")}' "$RM_WORKSPACE"`,
      `printf '%s\\n' '${JSON.stringify({ type: "text", part: { type: "text", text: SCORED_ANSWER } })}'`,
      "",
    ].join("\n"), { mode: 0o755 });
    const { impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    let modes: number[] = [];
    const outcome = await judgeOne(
      { ...CONFIG, workspaceRoot, timeoutMs: 60_000, seatModel: "kimi-k3", persona: loadPersona("touchstone"), skillsPath: SKILLS },
      PENDING,
      {
        fetchImpl: impl,
        runHarnessImpl: (o) => {
          modes = directoriesAbove(o.workspace).map((d) => statSync(d).mode);
          assertPrivateWorkspace(o.workspace, SEATRUN);
          return runHarness({ ...o, executable: bin });
        },
      },
    );
    expect(outcome).toMatchObject({ kind: "submitted" });
    const cwd = readFileSync(join(markers, "cwd"), "utf8").trim();
    expect(cwd.startsWith(`${workspaceRoot}/judge-`)).toBe(true);
    expect(modes.length).toBeGreaterThan(2);
    expect(modes.filter((m) => (m & 0o002) !== 0)).toEqual([]);
    const lines = (f: string) => readFileSync(join(markers, f), "utf8").split("\n").filter((l) => l !== "");
    expect(lines("search.dirs")).toContain(workspaceRoot);
    expect(lines("search.dirs")).not.toContain(temp);
    expect(lines("search.found").filter((f) => planted.includes(f))).toEqual([]);
    expect(readdirSync(workspaceRoot)).toEqual([]);
  }, 60_000);

  test("a root the run user can write refuses the run before the agent starts, and nothing is sent", async () => {
    const { dir: temp } = sharedTempWithConfig();
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    let started = 0;
    const before = readdirSync(temp);
    const outcome = await judgeOne(
      { ...CONFIG, workspaceRoot: temp, runAs: SEATRUN, seatModel: "kimi-k3", persona: loadPersona("touchstone"), skillsPath: SKILLS },
      PENDING,
      { fetchImpl: impl, runHarnessImpl: async () => { started += 1; throw new Error("started"); } },
    );
    expect(outcome).toEqual({ kind: "refused", sessionId: "s-1", reason: "runner", detail: `workspace unusable: ${temp} is writable by the run user (mode 1777); a run's workspace must be under a private root` });
    expect(started).toBe(0);
    expect(calls).toEqual([]);
    expect(readdirSync(temp)).toEqual(before);
  });

  test("the judge's root is RM_WORKSPACE_ROOT, or the image's private one", () => {
    const base = { RM_API_URL: "http://api", RM_MEMBER_TOKEN: "t", RM_MEMBER_ID: "m", RM_MEMBER_NAME: "n", RM_MEMBER_IDENTITY: JSON.stringify(IDENTITY), RM_JUDGE_BASE_URL: "https://x", RM_INFERENCE_KEY: "k" };
    expect(readJudgeClientConfig(base).workspaceRoot).toBe("/var/lib/rm/takes");
    expect(readJudgeClientConfig({ ...base, RM_WORKSPACE_ROOT: "/srv/judge" }).workspaceRoot).toBe("/srv/judge");
  });
});

// ── A PLAIN JUDGE'S ONE CALL IS STREAMED, AND ITS TIME IS THE WINDOW'S (issue 1976) ──
// A stub provider that acts as the real one did on stage: an unstreamed request with no answer after 281 s gets a 503.
// The minutes are a fake clock's; the sockets are real.
describe("a plain judge and a provider that cuts unstreamed requests", () => {
  const usage = { prompt_tokens: 445_340, completion_tokens: 28_368, total_tokens: 473_708 };
  const CUT = '{"error":{"type":"server_error","message":"Upstream request failed: Endpoint is unavailable."}}';
  const tick = async (ms: number) => {
    jest.advanceTimersByTime(ms);
    // Real time for the sockets: the fake clock holds every timer.
    for (let i = 0; i < 20; i += 1) await Bun.$`true`.quiet();
  };
  const env = { RM_API_URL: "http://api.test", RM_MEMBER_TOKEN: "t", RM_MEMBER_ID: "m-judge", RM_MEMBER_NAME: "themis", RM_MEMBER_IDENTITY: JSON.stringify(IDENTITY), RM_JUDGE_BASE_URL: "http://unset.test", [INFERENCE_KEY_ENV]: "k" };

  test("an answer that takes 413 s arrives whole on the default time limit, is filed, and its spend reaches the cap", async () => {
    jest.useFakeTimers();
    let asked!: () => void;
    const got = new Promise<void>((r) => (asked = r));
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, async fetch(req) {
      const streamed = ((await req.json()) as { stream?: boolean }).stream === true;
      const after = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
      asked();
      if (!streamed) {
        await after(281_000);
        return new Response(CUT, { status: 503 });
      }
      return new Response(new ReadableStream<Uint8Array>({ async start(c) {
        const put = (t: string) => c.enqueue(new TextEncoder().encode(t));
        put(textEvent(ANSWER.slice(0, 20)));
        await after(413_000);
        put(textEvent(ANSWER.slice(20)) + endEvents({ usage }));
        c.close();
      } }));
    } });
    const spent: unknown[] = [];
    const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
    try {
      const config = { ...readJudgeClientConfig(env), workspaceRoot: JUDGE_ROOT, endpoint: `http://127.0.0.1:${server.port}`, spendCap: { add: (n?: number) => void spent.push(n), reached: () => false } as unknown as NonNullable<JudgeClientConfig["spendCap"]> };
      expect(config.timeoutMs).toBe(780_000);
      const running = judgeOne(config, { ...PENDING, judgingDeadlineAt: new Date(Date.now() + 900_000).toISOString() }, { fetchImpl: impl });
      await got;
      for (const ms of [200_000, 81_000, 25_000, 107_000]) await tick(ms);
      expect(await running).toMatchObject({ kind: "submitted" });
    } finally {
      jest.useRealTimers();
      server.stop(true);
    }
    const post = calls.find((c) => c.method === "POST")!.body as { opinion: string; usage: unknown; promptHash: string };
    expect(post.opinion).toBe(ANSWER);
    expect(post.usage).toEqual({ inputTokens: 445_340, outputTokens: 28_368, totalTokens: 473_708 });
    // The hash covers the instruction text alone: how the answer travels is not in it.
    expect(post.promptHash).toBe(JUDGE_PROMPT_HASH);
    expect(spent).toEqual([473_708]);
  }, 30_000);

  test("a partial answer is never submitted, though its text would parse, and what it cost is counted", async () => {
    for (const [body, tokens] of [[textEvent(ANSWER), undefined], [textEvent(ANSWER) + endEvents({ finish: "length", usage }), 473_708]] as const) {
      const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(body) });
      const spent: unknown[] = [];
      const { calls, impl } = recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted });
      try {
        const outcome = await judgeOne({ ...CONFIG, endpoint: `http://127.0.0.1:${server.port}`, spendCap: { add: (n?: number) => void spent.push(n), reached: () => false } as unknown as NonNullable<JudgeClientConfig["spendCap"]> }, PENDING, { fetchImpl: impl });
        expect(outcome).toMatchObject({ kind: "refused", reason: "model_stream_failed" });
      } finally {
        server.stop(true);
      }
      expect(calls).toEqual([]);
      expect(spent).toEqual([tokens]);
    }
  });

  test("the call's time is cut to the window, and a second try starts only with 240 s for it", async () => {
    const deadline = Date.parse(PENDING.judgingDeadlineAt);
    const given = async (leftMs: number, retry: boolean) => {
      const given: number[] = [];
      const outcome = await judgeOne({ ...CONFIG, timeoutMs: 780_000 }, PENDING, {
        fetchImpl: recordingFetch({ [ROUTES.swarm.participants.judgement]: accepted }).impl, retry, now: () => deadline - leftMs,
        runJudgeImpl: async (o) => { given.push(o.timeoutMs); return { kind: "ok", body: ANSWER }; },
      });
      return { timeoutMs: given[0] ?? null, outcome };
    };
    expect((await given(900_000, false)).timeoutMs).toBe(780_000);
    expect((await given(600_000, true)).timeoutMs).toBe(585_000);
    expect((await given(60_000, false)).timeoutMs).toBe(45_000);
    expect((await given(255_000, true)).timeoutMs).toBe(240_000);
    const late = await given(254_000, true);
    expect(late.timeoutMs).toBeNull();
    expect(late.outcome).toMatchObject({ kind: "refused", reason: "runner", detail: expect.stringContaining("the model call did not start: too_late: 254 s are left") });
  });

  /** The whole client against a provider that answers `first`, then streams. `stepMs` is how far each clock read moves on. */
  async function twoTries(stepMs: number) {
    let asked = 0;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (++asked === 1 ? new Response(CUT, { status: 503 }) : new Response(streamedAnswer(ANSWER, { usage }))) });
    const log: string[] = [];
    const controller = new AbortController();
    let t = Date.parse(PENDING.judgingDeadlineAt) - 600_000;
    let closed!: () => void;
    const over = new Promise<void>((r) => (closed = r));
    const { calls, impl } = recordingFetch({
      [ROUTES.swarm.participants.judgeSubscribe]: () => new Response(`event: pending\ndata: ${JSON.stringify({ pending: [PENDING] })}\n\n`.repeat(3)),
      [ROUTES.swarm.participants.judgement]: accepted,
      [ROUTES.swarm.participants.judgeRefusal]: () => Response.json({ ok: true }),
    });
    const running = runJudgeClient({ ...CONFIG, timeoutMs: 780_000, endpoint: `http://127.0.0.1:${server.port}`, retryBaseMs: 1_000, reconnectMs: 10_000 }, controller.signal, {
      fetchImpl: impl, now: () => (t += stepMs), log: (m) => { log.push(m); if (m === "subscription closed") closed(); },
    });
    await over;
    controller.abort();
    await running;
    server.stop(true);
    return { asked, log, filed: calls.filter((c) => c.path === ROUTES.swarm.participants.judgement).length };
  }

  test("a 503 and then a streamed answer: the second try files", async () => {
    const r = await twoTries(2_000);
    expect(r.log.join("\n")).toContain("model_unavailable:503");
    expect({ asked: r.asked, filed: r.filed }).toEqual({ asked: 2, filed: 1 });
  });

  test("a 503 with too little of the window left: no second call is paid for", async () => {
    const r = await twoTries(100_000);
    expect({ asked: r.asked, filed: r.filed }).toEqual({ asked: 1, filed: 0 });
    expect(r.log.join("\n")).toContain("too_late");
  });
});
