// What a house seat's model call may ask (issue 1974): the egress proxy checks its model, its fields and its size over real
// loopback sockets, and a malformed request ends nothing.
import { afterEach, describe, expect, test } from "bun:test";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askModel } from "../../agent/participant/author-take.ts";
import { checkedModelBody, MODEL_BODY_FIELDS, MODEL_BODY_MAX_BYTES, MODEL_BODY_MAX_DEPTH, MODEL_BODY_MAX_TOKENS, readEgressConfig, type EgressProxy } from "../../agent/participant/egress-proxy.ts";
import { runJudge } from "../../agent/participant/judge-runner.ts";
import { takeSlot } from "../../agent/participant/harness-slot.ts";
import { asRun, basic, BODY, call, CHAT, cleanup, KEY, log, MESSAGES, MODEL, OTHER, start, upstream } from "../support/house-seat-proxy.ts";

afterEach(cleanup);

describe("a model call names only its seat's own model", () => {
  /** An upstream that keeps what it was sent. */
  const recorder = async (on: (req: IncomingMessage, res: ServerResponse) => void = (_q, r) => { r.end("ok"); }) => {
    const got: { headers: IncomingMessage["headers"]; body: Buffer }[] = [];
    const port = await upstream((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => { got.push({ headers: req.headers, body: Buffer.concat(parts) }); on(req, res); });
    });
    return { got, port };
  };
  /** A body of exactly `bytes` bytes that names the seat's model and carries text of more than one byte a letter. */
  const bodyOf = (bytes: number): Buffer => {
    const head = `{"model":"${MODEL}","system":"d\u00e9j\u00e0 \u6f22\u5b57 \u{1f600}`;
    return Buffer.from(`${head}${"x".repeat(bytes - Buffer.byteLength(head) - 2)}"}`);
  };
  /** Open a call and send `parts` without ending it. */
  const open = (p: EgressProxy, headers: Record<string, string>, ...parts: (string | Buffer)[]) => {
    const state: { status: number; body: string } = { status: 0, body: "" };
    const r = request({ host: "127.0.0.1", port: p.port, method: "POST", path: CHAT, headers }, (res) => { state.status = res.statusCode ?? 0; res.on("data", (c) => (state.body += c)); res.on("error", () => {}); });
    r.on("error", () => {});
    for (const part of parts) r.write(part);
    return { r, state };
  };
  const until = async (ok: () => boolean) => { for (let i = 0; i < 400 && !ok(); i += 1) await Bun.sleep(10); expect(ok()).toBe(true); };
  const FULL = MODEL_BODY_MAX_BYTES;
  /** Whether the seat has all its bytes free: a body at the limit passes. */
  const allFree = async (p: EgressProxy, token = "tok-a") => (await call(p, CHAT, asRun(token), { body: bodyOf(FULL) })).status === 200;

  test("another model, none, or one that is no string is refused 403, and a body that is no JSON object 400; nothing is sent, on both paths", async () => {
    const { got, port } = await recorder();
    const p = await start(port);
    const wrong = "constructed-other-model";
    for (const path of [CHAT, MESSAGES]) {
      for (const body of [{ model: wrong }, {}, { model: [MODEL] }, { model: null }, { model: 4 }, { model: `${MODEL} ` }, { model: MODEL.toUpperCase() }, { model: `opencode/${MODEL}` }, { nested: { model: MODEL } }]) {
        expect(await call(p, path, asRun(), { body: JSON.stringify(body) }), JSON.stringify(body)).toMatchObject({ status: 403, body: '{"error":"the model call does not name this seat\'s own model"}' });
      }
      for (const body of ["", "constructed-not-json", `${BODY}${BODY}`, `[${BODY}]`, `"${MODEL}"`, "null", "7", Buffer.concat([Buffer.from(`{"model":"${MODEL}","a":"`), Buffer.from([0xff, 0x22, 0x7d])])]) {
        expect((await call(p, path, asRun(), { body })).status, String(body)).toBe(400);
      }
    }
    // The participant's own calls are under the same rule.
    expect((await call(p, CHAT, { "proxy-authorization": basic("participant", "tok-a") }, { body: JSON.stringify({ model: wrong }) })).status).toBe(403);
    expect(got).toHaveLength(0);
    expect(log.join()).not.toContain(wrong);
    expect(log.join()).not.toContain("constructed-not-json");
    expect(log.every((l) => JSON.parse(l).egress === "refuse")).toBe(true);
    // Control: the seat's own model passes on both paths.
    for (const path of [CHAT, MESSAGES]) expect((await call(p, path, asRun())).status).toBe(200);
    expect(got).toHaveLength(2);
  });

  test("a model named twice never carries another one through, in either order", async () => {
    const { got, port } = await recorder();
    const p = await start(port);
    expect((await call(p, CHAT, asRun(), { body: `{"model":"${MODEL}","model":"other"}` })).status).toBe(403);
    expect(got).toHaveLength(0);
    expect((await call(p, CHAT, asRun(), { body: `{"model":"other","m\\u006fdel":"${MODEL}"}` })).status).toBe(200);
    expect(got.map((g) => String(g.body))).toEqual([BODY]);
  });

  test("a field no house seat sends is refused 403 and never named, and every listed one passes", async () => {
    const { got, port } = await recorder();
    const p = await start(port);
    for (const field of ["models", "route", "provider", "Model", "metadata", "constructed-field", "__proto__"]) for (const path of [CHAT, MESSAGES]) {
      expect(await call(p, path, asRun(), { body: `{"model":"${MODEL}","messages":[],"${field}":"constructed-value"}` }), field).toMatchObject({ status: 403, body: '{"error":"the model call carries a field no house seat sends"}' });
    }
    expect(got).toHaveLength(0);
    expect(log).toHaveLength(14);
    for (const l of log) {
      expect(JSON.parse(l)).toMatchObject({ egress: "refuse", reason: "the model call carries a field no house seat sends" });
      expect(l).not.toMatch(/"models"|constructed-field|constructed-value|__proto__|metadata/);
    }
    const all = JSON.stringify({ ...Object.fromEntries([...MODEL_BODY_FIELDS].map((f) => [f, { nested: { models: 1 } }])), model: MODEL });
    expect((await call(p, CHAT, asRun(), { body: all })).status).toBe(200);
    expect(got.map((g) => String(g.body))).toEqual([all]);
  });

  test("the one-shot calls of a take and a judgement carry only listed fields", async () => {
    const { got, port } = await recorder((_q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] })); });
    const endpoint = `http://127.0.0.1:${port}/v1`;
    await askModel({ inferenceUrl: endpoint, inferenceKey: "constructed", inferenceWireId: MODEL } as Parameters<typeof askModel>[0], "constructed prompt");
    const dir = mkdtempSync(join(tmpdir(), "rm-one-shot-"));
    try {
      writeFileSync(join(dir, "prompt"), "constructed prompt");
      await runJudge({ endpoint, apiKey: "constructed", model: MODEL, promptFile: join(dir, "prompt"), timeoutMs: 5_000 } as Parameters<typeof runJudge>[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(got.map((g) => Object.keys(JSON.parse(String(g.body))))).toEqual([["model", "messages"], ["model", "temperature", "messages", "stream", "stream_options"]]);
    for (const g of got) expect(checkedModelBody(g.body, MODEL)).toEqual({ payload: g.body });
  });

  test("a query string is refused 403 before the body is read, and no log line holds it", async () => {
    const { got, port } = await recorder();
    const p = await start(port);
    for (const path of [CHAT, MESSAGES]) for (const query of [`?key=${KEY}`, "?constructed-text", "?"]) {
      const waiting = connect(p.port, "127.0.0.1");
      let answer = "";
      waiting.on("data", (c) => (answer += c));
      waiting.write(`POST ${path}${query} HTTP/1.1\r\nhost: x\r\nproxy-authorization: ${asRun()["proxy-authorization"]}\r\ncontent-length: 100\r\n\r\n`);
      await until(() => answer.includes("no query string"));
      expect(answer).toStartWith("HTTP/1.1 403");
      waiting.destroy();
    }
    expect((await call(p, `${CHAT}?key=${KEY}`, {})).status).toBe(407);
    expect((await call(p, `${CHAT}?key=${KEY}`, asRun(), { method: "GET" })).status).toBe(403);
    expect((await call(p, CHAT.replace("http://", `http://constructed-text:${KEY}@`), asRun(), { body: "{}" })).status).toBe(403);
    expect(got).toHaveLength(0);
    for (const l of log) for (const text of [KEY, "constructed-text", "?"]) expect(l).not.toContain(text);
    expect(log.filter((l) => JSON.parse(l).reason === "a model call carries no query string")).toHaveLength(6);
  });

  test("a body of too many parts is refused 413 before it is parsed; text in strings is no part", async () => {
    const { got, port } = await recorder();
    const p = await start(port);
    const head = `{"model":"${MODEL}","messages":`;
    const hostile = ["[", "[],"].map((part) => Buffer.from(head + part.repeat(Math.floor((FULL - head.length) / part.length))));
    for (const body of hostile) expect(await call(p, CHAT, asRun(), { body })).toMatchObject({ status: 413, body: '{"error":"the model call\'s body has too many parts or nests too deep"}' });
    expect(got).toHaveLength(0);
    // The head holds two parts, the array's own bracket is one, and each further item adds a comma.
    const exact = (parts: number) => `${head}[${Array.from({ length: parts - 2 }, () => "0").join(",")}]}`;
    expect((await call(p, CHAT, asRun(), { body: exact(MODEL_BODY_MAX_TOKENS + 1) })).status).toBe(413);
    expect(got).toHaveLength(0);
    expect((await call(p, CHAT, asRun(), { body: exact(MODEL_BODY_MAX_TOKENS) })).status).toBe(200);
    // Text at the size limit, with the counted characters, escaped quotes and escaped backslashes before a closing quote.
    const text = '[{,\\"[{,\\\\'.repeat(100_000);
    const most = `{"model":"${MODEL}","messages":["${text}","${text}"],"system":"`;
    const full = Buffer.from(`${most}${"x".repeat(FULL - most.length - 2)}"}`);
    expect(full.length).toBe(FULL);
    expect((await call(p, CHAT, asRun(), { body: full })).status).toBe(200);
    expect(got).toHaveLength(2);
    expect(got[1]!.body.equals(full)).toBe(true);
    expect(await allFree(p)).toBe(true);
  }, 30_000);

  test("a body that nests too deep is refused 413 before it is parsed; text in strings does not nest", async () => {
    const { got, port } = await recorder();
    const p = await start(port);
    // The outer object is the first level.
    const deep = (levels: number, open = "[", close = "]") => `{"model":"${MODEL}","messages":${open.repeat(levels - 1)}0${close.repeat(levels - 1)}}`;
    const tooDeep = { status: 413, body: '{"error":"the model call\'s body has too many parts or nests too deep"}' };
    for (const body of [deep(MODEL_BODY_MAX_DEPTH + 1), deep(MODEL_BODY_MAX_DEPTH + 1, '{"a":', "}")]) expect(await call(p, CHAT, asRun(), { body })).toMatchObject(tooDeep);
    expect(got).toHaveLength(0);
    const began = performance.now();
    expect(await call(p, CHAT, asRun(), { body: deep(60_000) })).toMatchObject(tooDeep);
    // Extra closing brackets hide no later nesting, and are no JSON on their own.
    expect(await call(p, CHAT, asRun(), { body: `${"]".repeat(60_000)}${deep(60_000)}` })).toMatchObject(tooDeep);
    expect((await call(p, CHAT, asRun(), { body: `${"]}".repeat(60_000)}${BODY}` })).status).toBe(400);
    expect(performance.now() - began).toBeLessThan(2_000);
    expect(got).toHaveLength(0);
    // At the limit, twice side by side, and with brackets in a string, it passes.
    const level = `${"[".repeat(MODEL_BODY_MAX_DEPTH - 2)}${"]".repeat(MODEL_BODY_MAX_DEPTH - 2)}`;
    const passing = [deep(MODEL_BODY_MAX_DEPTH), deep(MODEL_BODY_MAX_DEPTH, '{"a":', "}"), `{"model":"${MODEL}","messages":[${level},${level}]}`, `{"model":"${MODEL}","messages":["${"[{".repeat(1_000)}"]}`];
    for (const body of passing) expect((await call(p, CHAT, asRun(), { body })).status).toBe(200);
    expect(got.map((g) => String(g.body))).toEqual(passing);
  }, 30_000);

  test("the provider gets one plain JSON body with its own length, whatever the caller said about it", async () => {
    const { got, port } = await recorder();
    const p = await start(port);
    expect((await call(p, CHAT, { ...asRun(), "transfer-encoding": "chunked", "content-type": "application/json; charset=utf-16", "content-encoding": "gzip" }, { body: `{ "model": "${MODEL}", "system": "\u00e9" }` })).status).toBe(200);
    expect(got).toHaveLength(1);
    const { headers, body } = got[0]!;
    expect(String(body)).toBe(`{"model":"${MODEL}","system":"\u00e9"}`);
    expect([headers["content-length"], headers["transfer-encoding"], headers["content-type"], headers["content-encoding"]]).toEqual([String(body.length), undefined, "application/json", undefined]);
  });

  test("a body at the limit passes unchanged; one byte more is refused 413, with a length and chunked", async () => {
    const { got, port } = await recorder();
    const p = await start(port);
    const most = bodyOf(FULL);
    expect(most.length).toBe(FULL);
    for (const extra of [{ "content-length": String(FULL) }, { "transfer-encoding": "chunked" }] as Record<string, string>[]) expect((await call(p, CHAT, { ...asRun(), ...extra }, { body: most })).status).toBe(200);
    expect(got.map((g) => g.body.equals(most))).toEqual([true, true]);
    for (const extra of [{ "content-length": String(FULL + 1) }, { "transfer-encoding": "chunked" }] as Record<string, string>[]) expect((await call(p, CHAT, { ...asRun(), ...extra }, { body: bodyOf(FULL + 1) })).status, JSON.stringify(extra)).toBe(413);
    // A length over the limit is refused before the body is sent, and a chunked body by its own limit, not the seat's total.
    const early = open(p, { ...asRun(), "content-length": String(FULL + 1) }, "{");
    await until(() => early.state.status === 413);
    early.r.destroy();
    const chunked = await call(p, CHAT, { ...asRun(), "transfer-encoding": "chunked" }, { body: bodyOf(FULL + 1) });
    expect(chunked.body).toBe('{"error":"the model call\'s body is too large"}');
    expect(got).toHaveLength(2);
    expect(await allFree(p)).toBe(true);
  }, 30_000);

  test("one seat's open bodies share one limit, its participant's included, and another seat still calls", async () => {
    const { got, port } = await recorder();
    const p = await start(port);
    const half = Buffer.alloc(FULL / 2, " ");
    const a = open(p, asRun("tok-a", "r1"), half);
    const b = open(p, { "proxy-authorization": basic("participant", "tok-a") }, half.subarray(1));
    await Bun.sleep(500);
    const c = await call(p, CHAT, asRun("tok-a", "r2"), { body: BODY });
    expect(c).toMatchObject({ status: 413, body: '{"error":"this seat\'s open model calls are too large together"}' });
    expect(got).toHaveLength(0);
    expect((await call(p, CHAT, asRun("tok-j"))).status).toBe(200);
    expect(got).toHaveLength(1);
    for (const x of [a, b]) x.r.destroy();
    await Bun.sleep(300);
    expect(await allFree(p)).toBe(true);
    expect(got).toHaveLength(2);
  }, 30_000);

  test("a seat has all its bytes back after a success, a refusal, an upstream error and a caller that leaves", async () => {
    let drop = false;
    const { got, port } = await recorder((req, res) => { if (drop) req.socket.destroy(); else res.end("ok"); });
    const p = await start(port);
    const large = bodyOf(FULL - 1000);
    for (let i = 0; i < 2; i += 1) {
      expect((await call(p, CHAT, asRun(), { body: large })).status).toBe(200);
      expect((await call(p, CHAT, asRun(), { body: Buffer.from(String(large).replace(MODEL, "other")) })).status).toBe(403);
      expect((await call(p, CHAT, asRun(), { body: large.subarray(1) })).status).toBe(400);
      drop = true;
      expect((await call(p, CHAT, asRun(), { body: large })).status).toBe(502);
      drop = false;
      const gone = open(p, asRun(), large);
      await Bun.sleep(300);
      gone.r.destroy();
      await until(() => log.filter((l) => l.includes("the caller left")).length === i + 1);
    }
    expect(got).toHaveLength(4);
    expect(await allFree(p)).toBe(true);
    // Nor after an upstream that cannot be reached.
    const dead = await start(1);
    for (let i = 0; i < 2; i += 1) expect((await call(dead, CHAT, asRun(), { body: large })).status).toBe(502);
    // And no byte is given back twice: a full seat still takes no more.
    const held = open(p, asRun(), Buffer.alloc(FULL, " "));
    await Bun.sleep(400);
    expect((await call(p, CHAT, asRun("tok-a", "r2"))).status).toBe(413);
    held.r.destroy();
    await until(() => log.filter((l) => l.includes("the caller left")).length === 1);
    // Nor by a call that ends while another is open: 10 MiB stay held, so 10 MiB more do not fit.
    const part = Buffer.alloc(10 * 1024 * 1024, " ");
    const other = open(p, asRun(), part);
    await Bun.sleep(300);
    expect((await call(p, CHAT, asRun("tok-a", "r2"), { body: bodyOf(5 * 1024 * 1024) })).status).toBe(200);
    expect((await call(p, CHAT, asRun("tok-a", "r2"), { body: part })).status).toBe(413);
    other.r.destroy();
  }, 60_000);

  test("a caller that leaves before its body ends sends nothing, even when what it sent is a whole JSON body", async () => {
    const { got, port } = await recorder();
    const p = await start(port);
    for (const headers of [{ ...asRun(), "transfer-encoding": "chunked" }, { ...asRun(), "content-length": String(BODY.length + 10) }]) {
      const { r } = open(p, headers as Record<string, string>, BODY);
      await Bun.sleep(200);
      r.destroy();
    }
    await until(() => log.filter((l) => l.includes("the caller left before its body ended")).length === 2);
    await Bun.sleep(200);
    expect(got).toHaveLength(0);
    expect(log).toHaveLength(2);
  });

  test("a stalled body is refused 408, and a slow answer is not", async () => {
    const { got, port } = await recorder((_req, res) => { setTimeout(() => res.end("late"), 1_200); });
    const p = await start(port, { modelBodyWaitMs: 400 });
    const { state } = open(p, { ...asRun(), "transfer-encoding": "chunked" }, BODY);
    await until(() => state.status !== 0);
    expect(state.status).toBe(408);
    expect(got).toHaveLength(0);
    expect(await call(p, CHAT, asRun())).toMatchObject({ status: 200, body: "late" });
    expect(got).toHaveLength(1);
  });

  test("slot beats go on while four seats' bodies at the limit are read, and a held slot stays", async () => {
    const { got, port } = await recorder();
    const four = Object.fromEntries(["w", "x", "y", "z"].map((n) => [`tok-${n}`, { memberId: `m-${n}`, role: "analyst" as const, modelKey: KEY, model: MODEL }]));
    const p = await start(port, { slotBeatMs: 50, seats: { ...four, "tok-j": { memberId: "m-j", role: "judge", modelKey: OTHER, model: MODEL } } });
    const slot = await takeSlot({ url: `http://127.0.0.1:${p.port}`, token: "tok-j", silenceMs: 2_000, maxWaitMs: 5_000 });
    const answers = await Promise.all(Object.keys(four).map((t) => call(p, CHAT, asRun(t), { body: bodyOf(FULL) })));
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200]);
    expect(got).toHaveLength(4);
    await Bun.sleep(300);
    expect(slot.signal.aborted).toBe(false);
    slot.release();
  }, 30_000);

  test("the proxy's serialization keeps what a client's own JSON.stringify wrote, byte for byte", () => {
    const value = { model: MODEL, temperature: 0.1, max_tokens: 32000, messages: [{ big: Number.MAX_SAFE_INTEGER, tiny: 1e-7, none: null, "2": "b", "10": "a", text: "\ud83d\ude00 \ud800 \u2028 \u0000 \"" }], tools: [{ function: { parameters: { properties: { z: {}, a: {} } } } }] };
    const sent = JSON.stringify(value);
    const r = checkedModelBody(Buffer.from(sent), MODEL);
    expect("payload" in r && String(r.payload)).toBe(sent);
  });

  test("the proxy's env gives each seat its model, and one without a model keeps its other calls", () => {
    const env = (seat: Record<string, unknown>) => readEgressConfig({ RM_EGRESS_API_ORIGIN: "http://api:8787", RM_EGRESS_SEATS: JSON.stringify({ t: { memberId: "m", role: "analyst", modelKey: KEY, ...seat } }) }).config.seats.t;
    expect(env({ model: MODEL })).toEqual({ memberId: "m", role: "analyst", modelKey: KEY, model: MODEL });
    for (const seat of [{}, { model: "" }, { model: " " }, { model: 3 }, { model: null }]) expect(env(seat)).toEqual({ memberId: "m", role: "analyst", modelKey: KEY });
  });
});

describe("a malformed request ends nothing", () => {
  const raw = (p: EgressProxy, text: string): Promise<string> => new Promise((resolve) => {
    let out = "";
    const s = connect(p.port, "127.0.0.1", () => s.write(text));
    s.on("data", (d) => (out += d.toString("latin1")));
    s.on("error", () => resolve(out));
    s.on("close", () => resolve(out));
    s.setTimeout(700, () => s.destroy());
  });
  test("each answers an error, and the proxy still serves", async () => {
    const p = await start(await upstream((_req, res) => res.end("ok")));
    const auth = `Proxy-Authorization: ${asRun()["proxy-authorization"]}\r\n`;
    const bad: [string, RegExp][] = [
      ["GET // HTTP/1.1\r\nHost: x\r\n\r\n", /^HTTP\/1\.1 400/],
      ["GET //[ HTTP/1.1\r\nHost: x\r\n\r\n", /^HTTP\/1\.1 400/],
      [`GET http:// HTTP/1.1\r\nHost: x\r\n${auth}\r\n`, /^HTTP\/1\.1 400/],
      [`GET http://[::1 HTTP/1.1\r\nHost: x\r\n${auth}\r\n`, /^HTTP\/1\.1 400/],
      [`GET ftp://a/ HTTP/1.1\r\nHost: x\r\n${auth}\r\n`, /^HTTP\/1\.1 400/],
      [`GET http://a:99999/ HTTP/1.1\r\nHost: x\r\n${auth}\r\n`, /^HTTP\/1\.1 400/],
      [`GET http://127.0.0.1:1/api/swarm/members/%E0%A4%A/takes HTTP/1.1\r\nHost: x\r\n${auth}\r\n`, /^HTTP\/1\.1 4/],
      ["GET /__egress/fetch-log?run=%ZZ HTTP/1.1\r\nHost: :::\r\nProxy-Authorization: Basic %%%\r\n\r\n", /^HTTP\/1\.1 4/],
      ["GET /__egress/slot HTTP/1.1\r\nHost: x\r\nAuthorization: Basic\r\n\r\n", /^HTTP\/1\.1 4/],
      [`CONNECT : HTTP/1.1\r\nHost: x\r\n${auth}\r\n`, /^HTTP\/1\.1 4/],
      [`CONNECT a:b:c HTTP/1.1\r\nHost: x\r\n${auth}\r\n`, /^HTTP\/1\.1 4/],
      [`CONNECT alfred.stlouisfed.org:-1 HTTP/1.1\r\nHost: x\r\n${auth}\r\n`, /^HTTP\/1\.1 4/],
      ["CONNECT a:443 HTTP/1.1\r\nHost: x\r\nProxy-Authorization: Basic %%%\r\n\r\n", /^HTTP\/1\.1 407/],
      ["\x16\x03\x01garbage\r\n\r\n", /^(HTTP\/1\.1 400|$)/],
      ["GET", /^/],
    ];
    // Side by side: a request the proxy leaves open costs its whole wait.
    await Promise.all(bad.map(async ([text, want]) => {
      expect(await raw(p, text), JSON.stringify(text.slice(0, 50))).toMatch(want);
      expect((await fetch(`http://127.0.0.1:${p.port}/__egress/health`)).status, text.slice(0, 50)).toBe(200);
    }));
    expect((await call(p, CHAT, asRun())).status).toBe(200);
  }, 30_000);
});
