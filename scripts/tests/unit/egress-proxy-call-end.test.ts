// Issue 1976: the egress proxy logs how each model call ENDED, once, and the line
// trips no release log gate. Its request line is logged when the call is sent.
import { afterEach, expect, test } from "bun:test";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createEgressProxy, egressRunToken, type EgressProxy } from "../../agent/participant/egress-proxy.ts";
import { inventory, lineLevel } from "../../lib/gate/log-inventory.ts";

const KEY = ["constructed", "Zx8cVb3nMq6wEr1tY"].join("-");
const TOKEN = "tok-0123456789";
let proxy: EgressProxy | undefined;
let upstream: Server | undefined;
afterEach(async () => {
  upstream?.closeAllConnections();
  upstream?.close();
  await proxy?.close();
});

/** One model call whose upstream answers as `serve` does. Returns the proxy's lines about it, once it is over. */
async function call(serve: ((req: IncomingMessage, res: ServerResponse) => void) | null, o: { model?: string; leaveAfterMs?: number } = {}): Promise<Record<string, any>[]> {
  const lines: string[] = [];
  let port = 1;
  if (serve !== null) {
    upstream = createServer((req, res) => { req.resume(); req.on("end", () => serve(req, res)); });
    port = await new Promise<number>((r) => upstream!.listen(0, "127.0.0.1", () => r((upstream!.address() as { port: number }).port)));
  }
  proxy = await createEgressProxy({ apiOrigin: "http://127.0.0.1:1", inferenceHosts: ["inference.test"], seats: { [TOKEN]: { memberId: "m-judge", role: "judge", modelKey: KEY, model: "m" } }, onLog: (l) => lines.push(l), resolveUpstream: () => ({ host: "127.0.0.1", port, tls: false }) }, 0, "127.0.0.1");
  await new Promise<void>((done) => {
    const body = JSON.stringify({ model: o.model ?? "m", messages: [{ role: "user", content: "constructed prompt text" }] });
    const req = request({ host: "127.0.0.1", port: proxy!.port, method: "POST", path: "http://inference.test:443/v1/chat/completions", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "proxy-authorization": `Basic ${Buffer.from(`run-r1:${egressRunToken(TOKEN, "r1")}`).toString("base64")}` } }, (res) => {
      res.resume();
      res.on("close", done);
    });
    req.on("error", () => done());
    if (o.leaveAfterMs !== undefined) setTimeout(() => { req.destroy(); done(); }, o.leaveAfterMs);
    req.end(body);
  });
  await Bun.sleep(60);
  for (const l of lines) for (const secret of [KEY, TOKEN, "constructed prompt text", "constructed answer"]) expect(l).not.toContain(secret);
  // No end line is a line the gates read, whatever its status.
  expect(inventory("egress-proxy-1", lines.filter((l) => l.includes('"egress":"end"')).map((text) => ({ ts: null, text })))).toEqual([]);
  return lines.map((l) => JSON.parse(l) as Record<string, any>).filter((l) => l.egress === "end" || l.egress === "allow");
}
const ms = (v: string): number => Number(/^(\d+)ms$/.exec(v)![1]);

test("a call that answers: status, times, the longest silence, bytes, and `complete`, once", async () => {
  const [sent, end, ...more] = await call((_, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("constructed answer 1");
    setTimeout(() => { res.write("2"); res.end("3"); }, 150);
  });
  expect(more).toEqual([]);
  expect(sent).toMatchObject({ egress: "allow", method: "POST" });
  expect(end).toMatchObject({ egress: "end", member: "m-judge", principal: "run-r1", status: "http_200", how: "complete", bytes: "22b" });
  expect(ms(end!.longestSilence)).toBeGreaterThanOrEqual(120);
  expect(ms(end!.took)).toBeGreaterThanOrEqual(ms(end!.longestSilence));
  expect(ms(end!.sinceLastByte)).toBeLessThan(120);
  expect(ms(end!.firstByte)).toBeLessThan(120);
});

test("an upstream status of 429 and of 503 is in the line, and neither trips the log gates", async () => {
  for (const status of [429, 503]) {
    const lines = await call((_, res) => { res.writeHead(status); res.end("constructed answer"); });
    expect(lines.slice(1)).toMatchObject([{ status: `http_${status}`, how: "complete" }]);
    upstream!.close();
    await proxy!.close();
  }
  // Red control: the bare number would.
  expect(lineLevel('{"egress":"end","status":429}')).toBe("WARN");
});

test("an upstream that breaks off, one that is not there, and a caller that leaves each give one line", async () => {
  const broke = await call((_, res) => { res.writeHead(200); res.write("constructed answer"); setTimeout(() => res.destroy(), 40); });
  expect(broke.slice(1)).toMatchObject([{ status: "http_200", bytes: "18b" }]);
  expect(broke[1]!.how).toStartWith("upstream_closed");
  await proxy!.close();
  const gone = await call(null);
  expect(gone.slice(1)).toMatchObject([{ status: "none", how: "upstream_unreachable:ECONNREFUSED", firstByte: "none", bytes: "0b" }]);
  await proxy!.close();
  const left = await call(() => {}, { leaveAfterMs: 80 });
  expect(left.slice(1)).toMatchObject([{ status: "none", how: "client_gone", sinceLastByte: "none" }]);
  expect(ms(left[1]!.longestSilence)).toBeGreaterThanOrEqual(30);
});

test("a call the proxy refuses is never sent, and has no end line", async () => {
  expect(await call((_, res) => res.end(), { model: "another" })).toEqual([]);
});
