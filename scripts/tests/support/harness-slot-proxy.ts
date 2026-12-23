// Shared by the harness slot tests (issue 1974): the real egress proxy on loopback with ten analysts and two judges, and
// a take's configuration. A test file calls `afterEach(cleanup)`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEgressProxy, type EgressConfig, type EgressProxy } from "../../agent/participant/egress-proxy.ts";
import type { ParticipantConfig } from "../../agent/participant/main.ts";

export const analysts = Array.from({ length: 10 }, (_, i) => `analyst-token-${i}`);
export const judges = ["judge-token-0", "judge-token-1"];
const seats: EgressConfig["seats"] = Object.fromEntries([
  ...analysts.map((t) => [t, { memberId: t, role: "analyst" as const }]),
  ...judges.map((t) => [t, { memberId: t, role: "judge" as const }]),
]);
const open: EgressProxy[] = [];
const dirs: string[] = [];
export const cleanup = async (): Promise<void> => {
  await Promise.all(open.splice(0).map((p) => p.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
};
export const proxy = async (over: Partial<EgressConfig> = {}, port = 0) => {
  const p = await createEgressProxy({ apiOrigin: "http://api:8787", inferenceHosts: [], seats, harnessSlots: 4, harnessJudgeSlots: 2, onLog: () => {}, ...over }, port, "127.0.0.1");
  open.push(p);
  return { p, url: `http://127.0.0.1:${p.port}` };
};
export const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "slot-"));
  dirs.push(d);
  return d;
};
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const config = (url: string, over: Partial<ParticipantConfig> = {}): ParticipantConfig => ({
  apiUrl: "http://127.0.0.1:9", name: "a1", kind: "agent", memberId: "m-a1", token: "bearer",
  identity: { publicKeyB64: "p", privateJwk: {} } as unknown as ParticipantConfig["identity"],
  modelKey: "key", inferenceUrl: "https://models.example/v1", inferenceWireId: "kimi-k3",
  takeCommand: ["/bin/sh", "-c", "echo done"], pollIntervalMs: 1_000, takeTimeoutMs: 1_500, workspaceRoot: dir(),
  harness: true, egress: { url, token: analysts[0]! }, ...over,
});
export const work = { sessionId: "11111111-1111-4111-8111-111111111111", subjectId: "robotmoney-allocation", date: "2026-12-22" };
