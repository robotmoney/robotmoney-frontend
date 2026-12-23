// Shared by the house seats' model key and model call tests (issue 1974): the real egress proxy on loopback in front of a
// stub provider. Every key here is constructed. A test file calls `afterEach(cleanup)`.
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createEgressProxy, egressRunToken, type EgressConfig, type EgressProxy } from "../../agent/participant/egress-proxy.ts";

export const KEY = ["sk", "constructed", "Ab3dEf6hIj9kLmNoP"].join("-");
export const MODEL = "deepseek-v4.1-flash";
export const BODY = JSON.stringify({ model: MODEL });
export const OTHER = ["sk", "constructed", "Zz8yXw5vUt2sRqPoN"].join("-");

const servers: Server[] = [];
const proxies: EgressProxy[] = [];
export const cleanup = async (): Promise<void> => {
  await Promise.all(proxies.splice(0).map((p) => p.close()));
  for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); }
};
export const upstream = async (on: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> => {
  const s = createServer(on);
  servers.push(s);
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as { port: number }).port)));
};
export const log: string[] = [];
export const start = async (port: number, over: Partial<EgressConfig> = {}) => {
  log.length = 0;
  const p = await createEgressProxy({
    apiOrigin: `http://127.0.0.1:${port}`, inferenceHosts: ["inference.test"], inferenceBasePath: "/zen/v1",
    seats: { "tok-a": { memberId: "m-a", role: "analyst", modelKey: KEY, model: MODEL }, "tok-j": { memberId: "m-j", role: "judge", modelKey: OTHER, model: MODEL }, "tok-n": { memberId: "m-n", role: "analyst", model: MODEL }, "tok-m": { memberId: "m-m", role: "analyst", modelKey: KEY } },
    onLog: (l) => log.push(l), resolveUpstream: (host, pt) => (host === "127.0.0.1" ? { host, port: pt, tls: false } : { host: "127.0.0.1", port, tls: false }), ...over,
  }, 0, "127.0.0.1");
  proxies.push(p);
  return p;
};
export const basic = (user: string, secret: string) => `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;
export const asRun = (token = "tok-a", id = "r1") => ({ "proxy-authorization": basic(`run-${id}`, egressRunToken(token, id)) });
export interface Got { status: number; headers: Record<string, unknown>; body: string }
export const call = (p: EgressProxy, path: string, headers: Record<string, string>, o: { method?: string; body?: string | Buffer } = {}): Promise<Got> => new Promise((resolve, reject) => {
  const r = request({ host: "127.0.0.1", port: p.port, method: o.method ?? "POST", path, headers }, (res) => {
    let body = "";
    res.on("data", (c) => (body += c));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    res.on("error", reject);
  });
  r.on("error", reject);
  r.end(o.body ?? (o.method === "GET" ? undefined : BODY));
});
export const CHAT = "http://inference.test:443/zen/v1/chat/completions";
export const MESSAGES = "http://inference.test:443/zen/v1/messages";
