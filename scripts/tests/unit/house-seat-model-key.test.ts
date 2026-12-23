// The model key stays in the egress proxy (issue 1974): the text match, the stream redaction, the publish check, and the
// proxy's model path over real loopback sockets. Every key here is constructed.
import { afterEach, describe, expect, test } from "bun:test";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askModel } from "../../agent/participant/author-take.ts";
import { checkedModelBody, createEgressProxy, egressRunToken, MODEL_BODY_FIELDS, MODEL_BODY_MAX_BYTES, MODEL_BODY_MAX_DEPTH, MODEL_BODY_MAX_TOKENS, readEgressConfig, type EgressConfig, type EgressProxy } from "../../agent/participant/egress-proxy.ts";
import { runJudge } from "../../agent/participant/judge-runner.ts";
import { takeSlot } from "../../agent/participant/harness-slot.ts";
import { askKeyCheck, assertPublishable, EGRESS_HELD_KEY, EGRESS_KEY_CHECK_PATH, holdsKey, KeyCheckUnavailableError, KeyHeldError, loggable, publishedText, redactKeyStream } from "../../agent/participant/model-key.ts";
import type { RosterEntry } from "../../lib/swarm/credential-file.ts";
import { renderParticipantServices, viaProxyUrl } from "../../lib/participant-compose.ts";

const KEY = ["sk", "constructed", "Ab3dEf6hIj9kLmNoP"].join("-");
const MODEL = "deepseek-v4.1-flash";
const BODY = JSON.stringify({ model: MODEL });
const OTHER = ["sk", "constructed", "Zz8yXw5vUt2sRqPoN"].join("-");

describe("the text match", () => {
  test("finds the key plain, split, and base64 at every alignment", () => {
    const split = [...KEY].map((c, i) => (i % 5 === 4 ? `${c}\n ` : c)).join("");
    for (const text of [`a ${KEY} b`, split, `"${KEY.slice(0, 9)}" + "${KEY.slice(9)}"`]) expect(holdsKey(text, [OTHER, KEY]), text).toBe(true);
    for (const around of ["", "x", "xy", "xyz", "Bearer "]) for (const end of ["", "q", "qr"]) for (const enc of ["base64", "base64url"] as const) {
      expect(holdsKey(`t ${Buffer.from(around + KEY + end).toString(enc)}`, [KEY]), `${around}|${end}|${enc}`).toBe(true);
    }
  });
  test("ordinary text and another key are not it", () => {
    expect(holdsKey(`The regime is neutral. ${OTHER} ${KEY.slice(0, -1)}`, [KEY])).toBe(false);
  });
  test("a key split over the fields of a take is one text", () => {
    expect(holdsKey(publishedText({ body: `end ${KEY.slice(0, 10)}`, findings: [{ claim: KEY.slice(10) }] }), [KEY])).toBe(true);
    expect(holdsKey(publishedText({ params: { [KEY]: 1 } }), [KEY])).toBe(true);
  });
});

describe("the stream redaction", () => {
  const collect = async (chunks: string[]) => {
    const s = redactKeyStream(KEY);
    const out: string[] = [];
    s.on("data", (c: Buffer) => out.push(c.toString("latin1")));
    const seen: string[] = [];
    for (const c of chunks) {
      s.write(Buffer.from(c, "latin1"));
      await Bun.sleep(1);
      seen.push(out.join(""));
    }
    await new Promise<void>((r) => { s.on("end", () => r()); s.end(); });
    return { all: out.join(""), seen };
  };
  test("removes the key wherever the chunks break", async () => {
    for (let at = 1; at < KEY.length; at += 1) expect((await collect([`data: ${KEY.slice(0, at)}`, `${KEY.slice(at)}\n\n${KEY}`])).all).toBe("data: [redacted]\n\n[redacted]");
  });
  test("holds back only a tail that could start the key, and sends it at the end", async () => {
    const r = await collect(["data: one\n\n", `data: ${KEY.slice(0, 4)}`]);
    expect(r.seen).toEqual(["data: one\n\n", "data: one\n\ndata: "]);
    expect(r.all).toBe(`data: one\n\ndata: ${KEY.slice(0, 4)}`);
  });
});

const servers: Server[] = [];
const proxies: EgressProxy[] = [];
afterEach(async () => {
  await Promise.all(proxies.splice(0).map((p) => p.close()));
  for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); }
});
const upstream = async (on: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> => {
  const s = createServer(on);
  servers.push(s);
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as { port: number }).port)));
};
const log: string[] = [];
const start = async (port: number, over: Partial<EgressConfig> = {}) => {
  log.length = 0;
  const p = await createEgressProxy({
    apiOrigin: `http://127.0.0.1:${port}`, inferenceHosts: ["inference.test"], inferenceBasePath: "/zen/v1",
    seats: { "tok-a": { memberId: "m-a", role: "analyst", modelKey: KEY, model: MODEL }, "tok-j": { memberId: "m-j", role: "judge", modelKey: OTHER, model: MODEL }, "tok-n": { memberId: "m-n", role: "analyst", model: MODEL }, "tok-m": { memberId: "m-m", role: "analyst", modelKey: KEY } },
    onLog: (l) => log.push(l), resolveUpstream: (host, pt) => (host === "127.0.0.1" ? { host, port: pt, tls: false } : { host: "127.0.0.1", port, tls: false }), ...over,
  }, 0, "127.0.0.1");
  proxies.push(p);
  return p;
};
const basic = (user: string, secret: string) => `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;
const asRun = (token = "tok-a", id = "r1") => ({ "proxy-authorization": basic(`run-${id}`, egressRunToken(token, id)) });
interface Got { status: number; headers: Record<string, unknown>; body: string }
const call = (p: EgressProxy, path: string, headers: Record<string, string>, o: { method?: string; body?: string | Buffer } = {}): Promise<Got> => new Promise((resolve, reject) => {
  const r = request({ host: "127.0.0.1", port: p.port, method: o.method ?? "POST", path, headers }, (res) => {
    let body = "";
    res.on("data", (c) => (body += c));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    res.on("error", reject);
  });
  r.on("error", reject);
  r.end(o.body ?? (o.method === "GET" ? undefined : BODY));
});
const CHAT = "http://inference.test:443/zen/v1/chat/completions";
const MESSAGES = "http://inference.test:443/zen/v1/messages";

describe("the proxy adds the key to a model call", () => {
  test("each path gets the seat's own key in its own header, and the caller's key headers are dropped", async () => {
    const got: IncomingMessage["headers"][] = [];
    const p = await start(await upstream((req, res) => { got.push(req.headers); res.end("ok"); }));
    const mine = { authorization: `Bearer ${EGRESS_HELD_KEY}`, "x-api-key": "constructed-by-the-run", "api-key": "constructed-by-the-run" };
    expect((await call(p, CHAT, { ...asRun(), ...mine })).status).toBe(200);
    expect((await call(p, MESSAGES, { ...asRun(), ...mine })).status).toBe(200);
    expect((await call(p, CHAT, { ...asRun("tok-j"), ...mine })).status).toBe(200);
    expect(got.map((h) => [h.authorization, h["x-api-key"], h["api-key"], h["proxy-authorization"]])).toEqual([
      [`Bearer ${KEY}`, undefined, undefined, undefined],
      [undefined, KEY, undefined, undefined],
      [`Bearer ${OTHER}`, undefined, undefined, undefined],
    ]);
  });

  test("no other host, path or method gets it", async () => {
    const got: string[] = [];
    const port = await upstream((req, res) => { got.push(JSON.stringify([req.url, req.headers])); res.end("ok"); });
    const p = await start(port);
    expect((await call(p, `http://127.0.0.1:${port}/api/swarm/brief`, asRun(), { method: "GET" })).status).toBe(200);
    expect((await call(p, "https://alfred.stlouisfed.org/zen/v1/messages", asRun())).status).toBe(200);
    expect(got).toHaveLength(2);
    expect(got.join()).not.toContain(KEY);
    for (const [path, method] of [["http://inference.test:443/zen/v1/models", "GET"], [CHAT, "GET"], ["http://inference.test:443/other", "POST"], ["http://inference.test/zen/v1/messages", "POST"]] as const) expect((await call(p, path, asRun(), { method })).status, path).toBe(403);
    expect(await call(p, CHAT, asRun("tok-n"))).toMatchObject({ status: 503, body: '{"error":"the egress proxy holds no model key for this seat"}' });
    expect(await call(p, CHAT, asRun("tok-m"))).toMatchObject({ status: 503, body: '{"error":"the egress proxy holds no model for this seat"}' });
    expect(log.slice(-2).map((l) => JSON.parse(l).reason)).toEqual(["the egress proxy holds no model key for this seat", "the egress proxy holds no model for this seat"]);
    expect(got).toHaveLength(2);
  });

  test("the key leaves in no answer, header, error or log line", async () => {
    const p = await start(await upstream((_req, res) => { res.writeHead(401, { "x-echo": `Bearer ${KEY}`, "content-length": String(KEY.length + 4) }); res.write(KEY.slice(0, 8)); setTimeout(() => res.end(`${KEY.slice(8)} bad`), 20); }));
    const r = await call(p, CHAT, asRun());
    expect(r).toMatchObject({ status: 401, body: "[redacted] bad" });
    expect(r.headers["x-echo"]).toBe("Bearer [redacted]");
    const zipped = await start(await upstream((_req, res) => { res.writeHead(200, { "content-encoding": "gzip" }); res.end(Bun.gzipSync(Buffer.from(KEY))); }));
    expect((await call(zipped, CHAT, asRun())).status).toBe(502);
    const dead = await start(1);
    const down = await call(dead, CHAT, asRun());
    expect(down.status).toBe(502);
    expect(JSON.stringify([r, down, log])).not.toContain(KEY);
  });

  test("a call whose upstream drops the connection is sent once", async () => {
    let calls = 0;
    const p = await start(await upstream((req, res) => { calls += 1; if (calls === 1) res.end("ok"); else req.socket.destroy(); }));
    expect((await call(p, CHAT, asRun())).status).toBe(200);
    expect((await call(p, CHAT, asRun())).status).toBe(502);
    await Bun.sleep(100);
    expect(calls).toBe(2);
  });

  test("a 503 and a 429 are handed back, each after one call", async () => {
    for (const status of [503, 429]) {
      let calls = 0;
      const p = await start(await upstream((_req, res) => { calls += 1; res.writeHead(status, { "retry-after": "0" }); res.end("later"); }));
      expect(await call(p, CHAT, asRun())).toMatchObject({ status, body: "later" });
      await Bun.sleep(200);
      expect(calls, String(status)).toBe(1);
    }
  });

  test("two calls use two connections", async () => {
    const ports: (number | undefined)[] = [];
    const p = await start(await upstream((req, res) => { ports.push(req.socket.remotePort); req.resume(); req.on("end", () => res.end("ok")); }));
    for (let i = 0; i < 2; i += 1) expect((await call(p, CHAT, asRun())).status).toBe(200);
    expect(ports).toHaveLength(2);
    expect(new Set(ports).size).toBe(2);
  });

  test("a redirect is handed back, not followed", async () => {
    const urls: string[] = [];
    const p = await start(await upstream((req, res) => { urls.push(req.url!); res.writeHead(307, { location: "/elsewhere" }); res.end(); }));
    expect((await call(p, CHAT, asRun())).status).toBe(307);
    expect(urls).toEqual(["/zen/v1/chat/completions"]);
  });

  test("the answer streams, and the call is sent only after its body has ended", async () => {
    const steps: string[] = [];
    const p = await start(await upstream((req, res) => {
      steps.push("asked");
      req.resume();
      req.on("end", () => { res.write("one\n\n"); setTimeout(() => res.end("two"), 300); });
    }));
    await new Promise<void>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port: p.port, method: "POST", path: CHAT, headers: { ...asRun(), "transfer-encoding": "chunked" } }, (res) => {
        res.on("data", (c: Buffer) => steps.push(`down ${String(c).trim()}`));
        res.on("end", () => resolve());
      });
      r.on("error", reject);
      r.write(BODY.slice(0, 9));
      setTimeout(() => { steps.push("sending last"); r.end(BODY.slice(9)); }, 300);
    });
    expect(steps).toEqual(["sending last", "asked", "down one", "down two"]);
  });

  test("a caller that goes away ends the upstream call, before and after the answer starts", async () => {
    for (const answer of [false, true]) {
      let closed = 0;
      let reached = 0;
      const p = await start(await upstream((_req, res) => { reached += 1; res.on("close", () => (closed += 1)); if (answer) res.write("one\n\n"); }));
      const r = request({ host: "127.0.0.1", port: p.port, method: "POST", path: CHAT, headers: asRun() }, (res) => res.on("error", () => {}));
      r.on("error", () => {});
      r.end(BODY);
      while (reached === 0) await Bun.sleep(5);
      await Bun.sleep(50);
      expect(closed).toBe(0);
      r.destroy();
      for (let i = 0; i < 100 && closed === 0; i += 1) await Bun.sleep(20);
      expect(closed, `answer started: ${answer}`).toBe(1);
    }
  });

  test("slot beats and the key check go on during a large stream", async () => {
    const block = Buffer.alloc(256 * 1024, "x");
    let stop = false;
    const p = await start(await upstream((_req, res) => { const more = (): void => { while (!stop && res.write(block)); if (stop) res.end(); }; res.on("drain", more); more(); }), { slotBeatMs: 50 });
    const url = `http://127.0.0.1:${p.port}`;
    let bytes = 0;
    const done = new Promise<void>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port: p.port, method: "POST", path: CHAT, headers: asRun() }, (res) => { res.on("data", (c: Buffer) => (bytes += c.length)); res.on("end", () => resolve()); });
      r.on("error", reject);
      r.end(BODY);
    });
    while (bytes === 0) await Bun.sleep(5);
    // A holder that hears nothing for 1 s loses its slot.
    const slot = await takeSlot({ url, token: "tok-j", silenceMs: 1_000, maxWaitMs: 5_000 });
    const before = bytes;
    await Bun.sleep(2_000);
    expect(slot.signal.aborted).toBe(false);
    expect(await askKeyCheck({ url, token: "tok-a" }, `x ${KEY}`, { waitMs: 3_000 })).toBe(true);
    expect(bytes - before).toBeGreaterThan(4 * 1024 * 1024);
    slot.release();
    stop = true;
    await done;
  }, 20_000);
});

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
    expect(got.map((g) => Object.keys(JSON.parse(String(g.body))))).toEqual([["model", "messages"], ["model", "temperature", "messages"]]);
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

describe("the publish check", () => {
  test("answers a participant yes or no, and a run not at all", async () => {
    const p = await start(1);
    const egress = { url: `http://127.0.0.1:${p.port}`, token: "tok-a" };
    await assertPublishable(egress, "take", { body: "clean" });
    // Every seat's key counts, not only the asking seat's.
    for (const k of [KEY, OTHER]) expect(assertPublishable(egress, "take", { body: k })).rejects.toBeInstanceOf(KeyHeldError);
    expect(await loggable(egress, `exit 1: ${KEY}`)).toBe("[withheld: the text holds the model key]");
    expect(await loggable(egress, "exit 1")).toBe("exit 1");
    const run = await fetch(`${egress.url}${EGRESS_KEY_CHECK_PATH}`, { method: "POST", headers: { authorization: basic("run-r1", egressRunToken("tok-a", "r1")) }, body: KEY });
    expect(run.status).toBe(407);
    expect(log.join()).not.toContain(KEY);
  });
  test("a proxy that is down refuses within the bound, by another name than a refusal; one that comes back is asked again", async () => {
    const down = { url: "http://127.0.0.1:1", token: "tok-a" };
    const began = Date.now();
    const err = await assertPublishable(down, "take", "x", { waitMs: 300, retryMs: 50 }).catch((e) => e);
    expect(err).toBeInstanceOf(KeyCheckUnavailableError);
    expect(err.message).toStartWith("key_check_unavailable: the egress proxy gave no answer");
    expect(Date.now() - began).toBeLessThan(3_000);
    expect(await loggable(down, "exit 1", { waitMs: 100, retryMs: 50 })).toStartWith("[withheld: key_check_unavailable");
    let tries = 0;
    const back = (async () => { tries += 1; if (tries < 3) throw new Error("refused"); return Response.json({ holds: false }); }) as unknown as typeof fetch;
    expect(await askKeyCheck(down, "x", { fetchImpl: back, retryMs: 5 })).toBe(false);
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
    for (const [text, want] of bad) {
      expect(await raw(p, text), JSON.stringify(text.slice(0, 50))).toMatch(want);
      expect((await fetch(`http://127.0.0.1:${p.port}/__egress/health`)).status, text.slice(0, 50)).toBe(200);
    }
    expect((await call(p, CHAT, asRun())).status).toBe(200);
  }, 30_000);
});

test("a house seat's endpoint is plain http on the TLS port, and only an https endpoint has one", () => {
  expect(viaProxyUrl("https://opencode.ai/zen/v1")).toBe("http://opencode.ai:443/zen/v1");
  for (const u of ["http://opencode.ai/zen/v1", "https://opencode.ai:8443/zen/v1"]) expect(() => viaProxyUrl(u)).toThrow("not https on port 443");
});

test("a rendered house seat holds no model key, and a rotated key changes the proxy's env file and the older seats' only", () => {
  const files = (key: string) => {
    const entry = (kind: "agent" | "judge", name: string, persona?: string): RosterEntry => ({ kind, name, credential: { memberId: `m-${name}`, publicKeyB64: "p", privateJwk: { kty: "OKP" }, bearer: `bearer-${name}`, modelKey: key, ...(persona ? { persona } : {}) } });
    return renderParticipantServices([entry("agent", "athena"), entry("agent", "evenfold", "evenfold"), entry("judge", "ledgerlaw", "ledgerlaw"), entry("judge", "themis")], { instance: "t", envDir: "/env", apiUrl: "http://api:8787", inference: { wireId: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/v1" }, image: "img" });
  };
  const [a, b] = [files(KEY), files(OTHER)];
  const names = (pick: (path: string, text: string) => boolean) => Object.entries(a.envFiles).filter(([p, t]) => pick(p, t)).map(([p]) => p.replace(/^\/env\/t\.|\.env$/g, "")).sort();
  const holders = ["egress-proxy", "participant-agent-athena", "participant-judge-themis"];
  expect(names((_p, t) => t.includes(KEY))).toEqual(holders);
  expect(names((p, t) => b.envFiles[p] !== t)).toEqual(holders);
  expect(JSON.stringify(a.compose)).not.toContain(KEY);
});

test("the boot gives the proxy each seat's resolved model id, and none for a harness seat with no usable model", () => {
  const entry = (kind: "agent" | "judge", name: string, model?: string): RosterEntry => ({ kind, name, credential: { memberId: `m-${name}`, publicKeyB64: "p", privateJwk: { kty: "OKP" }, bearer: `bearer-${name}`, modelKey: KEY, persona: name, ...(model === undefined ? {} : { model }) } });
  const r = renderParticipantServices([entry("agent", "evenfold", "deepseek/v4-flash"), entry("agent", "ballast", "kimi/k3"), entry("judge", "ledgerlaw", "deepseek"), entry("agent", "ironoak"), entry("agent", "hardcap", "nosuch/model")], { instance: "t", envDir: "/env", apiUrl: "http://api:8787", inference: { wireId: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/v1" }, image: "img" });
  const seats = JSON.parse(/^RM_EGRESS_SEATS='(.*)'$/m.exec(r.envFiles["/env/t.egress-proxy.env"]!)![1]!) as Record<string, { memberId: string; model?: string }>;
  expect(Object.fromEntries(Object.values(seats).map((x) => [x.memberId, x.model]))).toEqual({ "m-evenfold": "deepseek-v4.1-flash", "m-ballast": "kimi-k3", "m-ledgerlaw": "deepseek-v4.1-flash", "m-ironoak": undefined, "m-hardcap": undefined });
});
