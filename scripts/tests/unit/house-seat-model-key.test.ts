// The model key stays in the egress proxy (issue 1974): the text match, the stream redaction, the publish check, and the
// proxy's model path over real loopback sockets. Every key here is constructed.
import { afterEach, describe, expect, test } from "bun:test";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { createEgressProxy, egressRunToken, type EgressConfig, type EgressProxy } from "../../agent/participant/egress-proxy.ts";
import { takeSlot } from "../../agent/participant/harness-slot.ts";
import { askKeyCheck, assertPublishable, EGRESS_HELD_KEY, EGRESS_KEY_CHECK_PATH, holdsKey, KeyCheckUnavailableError, KeyHeldError, loggable, publishedText, redactKeyStream } from "../../agent/participant/model-key.ts";
import type { RosterEntry } from "../../lib/swarm/credential-file.ts";
import { renderParticipantServices, viaProxyUrl } from "../../lib/participant-compose.ts";

const KEY = ["sk", "constructed", "Ab3dEf6hIj9kLmNoP"].join("-");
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
    seats: { "tok-a": { memberId: "m-a", role: "analyst", modelKey: KEY }, "tok-j": { memberId: "m-j", role: "judge", modelKey: OTHER }, "tok-n": { memberId: "m-n", role: "analyst" } },
    onLog: (l) => log.push(l), resolveUpstream: (host, pt) => (host === "127.0.0.1" ? { host, port: pt, tls: false } : { host: "127.0.0.1", port, tls: false }), ...over,
  }, 0, "127.0.0.1");
  proxies.push(p);
  return p;
};
const basic = (user: string, secret: string) => `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;
const asRun = (token = "tok-a", id = "r1") => ({ "proxy-authorization": basic(`run-${id}`, egressRunToken(token, id)) });
interface Got { status: number; headers: Record<string, unknown>; body: string }
const call = (p: EgressProxy, path: string, headers: Record<string, string>, o: { method?: string; body?: string } = {}): Promise<Got> => new Promise((resolve, reject) => {
  const r = request({ host: "127.0.0.1", port: p.port, method: o.method ?? "POST", path, headers }, (res) => {
    let body = "";
    res.on("data", (c) => (body += c));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    res.on("error", reject);
  });
  r.on("error", reject);
  r.end(o.body ?? (o.method === "GET" ? undefined : "{}"));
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
    expect((await call(p, CHAT, asRun("tok-n"))).status).toBe(503);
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

  test("a redirect is handed back, not followed", async () => {
    const urls: string[] = [];
    const p = await start(await upstream((req, res) => { urls.push(req.url!); res.writeHead(307, { location: "/elsewhere" }); res.end(); }));
    expect((await call(p, CHAT, asRun())).status).toBe(307);
    expect(urls).toEqual(["/zen/v1/chat/completions"]);
  });

  test("both bodies stream: the upstream sees the first part before the last is sent, and the caller the first answer before the end", async () => {
    const steps: string[] = [];
    const p = await start(await upstream((req, res) => {
      req.on("data", (c: Buffer) => { steps.push(`up ${c}`); });
      req.on("end", () => { res.write("one\n\n"); setTimeout(() => res.end("two"), 300); });
    }));
    await new Promise<void>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port: p.port, method: "POST", path: CHAT, headers: { ...asRun(), "transfer-encoding": "chunked" } }, (res) => {
        res.on("data", (c: Buffer) => steps.push(`down ${String(c).trim()}`));
        res.on("end", () => resolve());
      });
      r.on("error", reject);
      r.write("first");
      setTimeout(() => { steps.push("sending last"); r.end("last"); }, 300);
    });
    expect(steps).toEqual(["up first", "sending last", "up last", "down one", "down two"]);
  });

  test("a caller that goes away ends the upstream call, before and after the answer starts", async () => {
    for (const answer of [false, true]) {
      let closed = 0;
      let reached = 0;
      const p = await start(await upstream((_req, res) => { reached += 1; res.on("close", () => (closed += 1)); if (answer) res.write("one\n\n"); }));
      const r = request({ host: "127.0.0.1", port: p.port, method: "POST", path: CHAT, headers: asRun() }, (res) => res.on("error", () => {}));
      r.on("error", () => {});
      r.end("{}");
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
      r.end("{}");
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
