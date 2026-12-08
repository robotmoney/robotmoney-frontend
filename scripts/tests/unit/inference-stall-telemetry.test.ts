// Issue 1814: a CI member whose stream request goes out and never answers must
// leave enough behind to say so. Drives the real runner against a fake CLI
// (no network, no model) that logs the primary `message=stream` line, emits one
// tool call, then hangs past a short bound.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorTake, type InferenceTelemetryEvent, type Persona, type RegimeContext } from "../../lib/swarm/inference.ts";

const dir = mkdtempSync(join(tmpdir(), "rm-stall-telemetry-"));
const FAKE_KEY = "zk-fakekeyfortelemetrytest0123456789";
const PRIMARY_STREAM =
  "timestamp=2026-12-02T23:42:42.285Z level=INFO run=ab98df2d message=stream providerID=opencode " +
  "modelID=deepseek-v4.1-flash session.id=ses_test small=false agent=build mode=primary";
const TITLE_STREAM =
  "timestamp=2026-12-02T23:42:42.285Z level=INFO run=ab98df2d message=stream providerID=opencode " +
  "modelID=gpt-5-nano session.id=ses_test small=true agent=title mode=primary";
const TOOL_USE = JSON.stringify({ type: "tool_use", part: { type: "tool", tool: "bash", state: { status: "completed" } } });

const persona: Persona = { memberId: "m1", name: "Probe", lens: "probe lens", bias: 0 };
const regime: RegimeContext = { composite: 0.5, regime: "risk_on" };

function fakeCli(name: string, stderrLines: string[], stdoutLines: string[] = []): string {
  const path = join(dir, name);
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  writeFileSync(path, [
    "#!/bin/sh",
    ...stderrLines.map((l) => `>&2 echo ${q(l)}`),
    `>&2 echo "level=DEBUG key=$OPENCODE_API_KEY"`,
    ...stdoutLines.map((l) => `echo ${q(l)}`),
    "sleep 20",
    "",
  ].join("\n"));
  chmodSync(path, 0o755);
  return path;
}

const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ["OPENCODE_BIN", "AGENT_MODEL", "OPENCODE_TIMEOUT_MS", "OPENCODE_API_KEY"]) saved[k] = process.env[k];
  process.env.AGENT_MODEL = "opencode/deepseek-v4.1-flash";
  process.env.OPENCODE_TIMEOUT_MS = "2500";
  process.env.OPENCODE_API_KEY = FAKE_KEY;
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

async function run(bin: string) {
  process.env.OPENCODE_BIN = bin;
  const milestones: InferenceTelemetryEvent[] = [];
  const lines: { stream: string; line: string }[] = [];
  await authorTake(persona, regime, "subject-1", {
    structureAttempts: 1,
    telemetry: (e) => milestones.push(e),
    onOpenCodeLine: (stream, line) => lines.push({ stream, line }),
  }).catch(() => undefined);
  return { milestones, lines };
}

describe("a stalled primary stream is timestamped, and OpenCode's own lines reach the caller", () => {
  test("stream request, tool call and timeout are milestones; every line is forwarded with the key redacted", async () => {
    const { milestones, lines } = await run(fakeCli("opencode-stall", [PRIMARY_STREAM], [TOOL_USE]));
    const names = milestones.map((m) => m.milestone);
    expect(names).toContain("provider_stream_requested");
    expect(names).toContain("tool_call");
    expect(milestones.find((m) => m.milestone === "tool_call")?.detail).toBe("tool=bash");
    expect(names).toContain("timeout_reached");
    expect(names.indexOf("provider_stream_requested")).toBeLessThan(names.indexOf("timeout_reached"));
    expect(lines.some((l) => l.stream === "stderr" && l.line.includes("message=stream"))).toBe(true);
    expect(lines.some((l) => l.stream === "stdout" && l.line.includes('"tool_use"'))).toBe(true);
    const keyLine = lines.find((l) => l.line.startsWith("level=DEBUG key="));
    expect(keyLine).toBeDefined();
    expect(keyLine!.line).not.toContain(FAKE_KEY);
  }, 30_000);

  test("red control: the auxiliary title agent's stream line is not the primary stream request", async () => {
    const { milestones } = await run(fakeCli("opencode-title", [TITLE_STREAM]));
    const names = milestones.map((m) => m.milestone);
    expect(names).not.toContain("provider_stream_requested");
    expect(names).toContain("timeout_reached");
  }, 30_000);
});
