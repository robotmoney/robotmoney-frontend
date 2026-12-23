// Shared by the house harness tests (issue 1974): the real runTake on the real
// harness entrypoint, with a stub `opencode` and a stand-in API. CONSTRUCTED
// TEST DATA throughout. A test file calls `afterEach(cleanup)`.
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROUTES } from "@robotmoney/contract";
import { HARNESS_SKILLS } from "../../agent/participant/agent-harness.ts";
import type { ParticipantConfig, PendingWork } from "../../agent/participant/main.ts";
import { loadPersona } from "../../agent/participant/personas.ts";
import { TAKE_SECTIONS } from "../../agent/participant/take-sections.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const realFetch = globalThis.fetch;
const dirs: string[] = [];
export const cleanup = (): void => {
  globalThis.fetch = realFetch;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
};
export const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "house-"));
  dirs.push(d);
  return d;
};

export const work: PendingWork = { sessionId: "11111111-1111-4111-8111-111111111111", subjectId: "robotmoney-allocation", date: "2026-12-22" };
const FIXTURE = JSON.parse(readFileSync(join(ROOT, "scripts/tests/fixtures/house-take/constructed-draft.json"), "utf8")) as { draft: Record<string, any> };
/** A draft that passes the gate once its sections are joined to it: draft.json carries no text. */
export const goodDraft = (): Record<string, any> => ({ ...structuredClone(FIXTURE.draft), body: undefined, findings: [] });

/** The API a take needs. What it was sent is recorded; every other fetch (the proxy's control paths) is real. */
export function api() {
  const optimizers = readFileSync(join(ROOT, "frontend/public/data/optimizers.json"), "utf8");
  const buckets = ["conservative_defi_yield", "hard_assets", "protocol_tokens", "real_world_assets"];
  const submits: Record<string, any>[] = [];
  const memos: Record<string, any>[] = [];
  globalThis.fetch = (async (input: any, init?: any): Promise<Response> => {
    const url = String(input);
    if (!url.startsWith("http://api.test")) return realFetch(input, init);
    const sent = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.includes(ROUTES.swarm.brief)) return Response.json({ reportSnapshotId: null, body: { regime: { regime: "neutral" }, takeSchema: { optimizer: { mix: { buckets } } } } });
    if (url.includes(ROUTES.dashboards.optimizers)) return new Response(optimizers);
    if (url.includes(ROUTES.swarm.memos)) { memos.push(sent); return Response.json({ ok: true, url: "https://example.test/memo/1" }); }
    if (url.includes(ROUTES.swarm.signingPayload)) return Response.json({ canonical: JSON.stringify(sent) });
    if (url.includes(ROUTES.swarm.submit)) { submits.push(sent); return Response.json({ ok: true, recommendationId: "take-1", verified: true, revision: 1 }, { status: 201 }); }
    return Response.json({ error: "not stubbed" }, { status: 404 });
  }) as typeof fetch;
  return { submits, memos };
}

/** The events one stub run prints: a session id, one tool call and one step of `tokens`. */
export const events = (tokens = 1_000, session = "ses_stub"): string => [
  { type: "tool_use", sessionID: session, part: { type: "tool", tool: "write" } },
  { type: "step_finish", sessionID: session, part: { tokens: { input: tokens, output: 0 } } },
].map((e) => `echo '${JSON.stringify(e)}'`).join("\n");

/**
 * A stub `opencode`: call n runs `runs[n-1]` (shell, in the workspace), and the
 * last one again after that. `calls()` returns the arguments of every call.
 */
export function stubOpenCode(runs: string[]): { bin: string; calls: () => string[][] } {
  const box = dir();
  runs.forEach((r, i) => writeFileSync(join(box, `run-${i + 1}.sh`), `${r}\n`));
  writeFileSync(join(box, "opencode"), [
    "#!/bin/bash",
    `n=$(( $(ls '${box}' | grep -c '^args-') + 1 ))`,
    `printf '%s\\0' "$@" > '${box}/args-'$n`,
    `[ $n -gt ${runs.length} ] && n=${runs.length}`,
    `. '${box}/run-'$n.sh`,
    "",
  ].join("\n"), { mode: 0o755 });
  const calls = () => readdirSync(box).filter((f) => f.startsWith("args-")).sort().map((f) => readFileSync(join(box, f), "utf8").split("\0").slice(0, -1));
  return { bin: join(box, "opencode"), calls };
}

const KEY = generateKeyPairSync("ed25519");
export function houseConfig(bin: string, over: Partial<ParticipantConfig> = {}): ParticipantConfig {
  const skills = dir();
  for (const s of HARNESS_SKILLS.analyst) {
    if (existsSync(join(skills, s))) continue;
    mkdirSync(join(skills, s));
    writeFileSync(join(skills, s, "SKILL.md"), "# skill\n");
  }
  return {
    apiUrl: "http://api.test", name: "athena", kind: "agent", memberId: "m-athena", token: "bearer",
    identity: { publicKeyB64: "p", privateJwk: KEY.privateKey.export({ format: "jwk" }) } as unknown as ParticipantConfig["identity"],
    modelKey: "stub-key", inferenceUrl: "http://models.test/v1", inferenceWireId: "kimi-k3",
    takeCommand: ["/usr/bin/env", `RM_HARNESS_BIN=${bin}`, `RM_SDK_PATH=${join(ROOT, "packages/analyst-sdk")}`, "bun", "run", join(ROOT, "scripts/agent/participant/agent-harness.ts")],
    pollIntervalMs: 1_000, takeTimeoutMs: 60_000, workspaceRoot: dir(), harness: true, skillsPath: skills,
    persona: { ...loadPersona("athena"), optimizers: ["min_variance"], limitPp: 50, params: {} } as unknown as ParticipantConfig["persona"],
    ...over,
  };
}
/** The ten section files as a run writes them, from the constructed draft's own text; `over` replaces some, null leaves one out. */
export function sectionFiles(over: Record<string, string | null> = {}): Record<string, string> {
  const parts = (FIXTURE.draft.body as string).split(/^(?=## )/m);
  return Object.fromEntries(TAKE_SECTIONS.map((s, i) => [s.file, over[s.file] === undefined ? parts[i]! : over[s.file]]).filter(([, t]) => t !== null)) as Record<string, string>;
}
/** The text the constructed sections join to. */
export const joined = (files = sectionFiles()): string => TAKE_SECTIONS.map((s) => files[s.file]!.trim()).join("\n\n");
/** Shell of a run that writes its draft, then its sections, and prints its events. */
export const authors = (draft: unknown, files = sectionFiles(), tokens = 1_000): string => [
  writes("draft.json", draft), "mkdir -p sections", ...Object.entries(files).map(([f, t]) => writes(`sections/${f}`, t)), events(tokens),
].join("\n");
/** Shell that writes `value` as JSON to `./<file>`. */
export const writes = (file: string, value: unknown): string => `cat > '${file}' <<'STUB_EOF'\n${typeof value === "string" ? value : JSON.stringify(value)}\nSTUB_EOF`;
