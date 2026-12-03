// The HARNESS side of swarm-member session participation on the
// member-agent CONTAINER rail (issue #361 Phase 2/3; docs/decisions.md D25,
// docs/architecture.md §9.7). This module launches — and only launches — one
// container per member per session via the shared runMemberAgent() primitive
// (scripts/agent/member-agent.ts, the SAME rail the §11.3 onboarding eval
// rides). Everything member-scoped — fetching the brief/regime, authoring the
// take with a real in-container opencode call, holding the ed25519 key,
// signing, posting the memo, submitting — happens INSIDE the container, in
// scripts/agent/member-session-client.ts. The harness plays only the operator
// (E7): it opens/closes the session window (session.ts), registers a roster
// member's PUBLIC key at enrollment, and observes.
//
// This replaces the retired host-run driver that lived in this file, which
// authored the prompt, held every member's private key, signed, and submitted
// from the single orchestrator process while its opencode subprocesses
// inherited the harness's whole credential set. None of that survives: the
// harness now holds NO member private key, and a member-container failure of
// any kind renders that member ABSENT (#122 semantics — session.ts settles
// per-member rejections into no-shows).
//
// IDENTITY CONTINUITY (Phase 3): each member's HOME is a persistent, labeled
// named volume (memberHomeVolumeName), so the key that enrolled — or, for a
// real-onboarded member, the rmpc keystore its own vanilla agent created
// during admission — is the key that signs every subsequent take. Enrollment
// for the FIXED smoke roster is the one remaining privileged-register use: the
// harness, playing the RM operator seeding a smoke swarm, registers the
// container-generated public key ONCE per identity; ongoing participation
// never re-registers and never mints a "smoke-only simulation key" (that path
// is retired). A real-onboarded member is never registered from here at all —
// its admission already bound its key, and a broken stored credential renders
// it absent rather than re-keyed.
import { ROUTES } from "@robotmoney/contract";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ensureMemberVolume,
  memberHomeVolumeName,
  runMemberAgent,
  type MemberAgentMount,
  type MemberAgentModel,
} from "../../agent/member-agent.ts";
import { DEFAULT_API_URL_INTERNAL, resolveModelConfig } from "../onboarding-eval.ts";
import { DEFAULT_COMPOSE_FILES } from "../../stack/config.ts";
import { operatorTokenFromEnv } from "../operator-token.ts";
import { createSwarmSessionArtifactWriter } from "./telemetry.ts";
import { opencodeTimeoutEnv } from "../opencode-env.ts";
import { resolveOpenCodeTimeoutMs } from "../../agent/opencode-run.ts";
import { formatMemberTiming, summarizeMemberTiming, type MemberTimingEvent } from "./member-timing.ts";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(scriptDir, "..", "..", "..");
// Where the member's own client software lives inside the container. The host
// builds one self-contained artifact into a per-run OS temp directory and
// mounts ONLY that file read-only. The repository/worktree is never mounted:
// read-only access would still disclose .env, .agents, and unrelated source or
// credentials to a model-driven member process.
export const CLIENT_ENTRY = "/opt/robotmoney/member-session-client.js";

export interface MemberSessionRuntime {
  artifactPath: string;
  dispose(): void;
}

/** Build the minimal member runtime outside the repository/worktree. */
export async function buildMemberSessionRuntime(repoRoot: string): Promise<MemberSessionRuntime> {
  const runtimeDir = mkdtempSync(join(tmpdir(), "robotmoney-member-client-"));
  const artifactPath = join(runtimeDir, "member-session-client.js");
  try {
    const built = await Bun.build({
      entrypoints: [join(repoRoot, "scripts", "agent", "member-session-client.ts")],
      outdir: runtimeDir,
      naming: "member-session-client.js",
      target: "bun",
      format: "esm",
      sourcemap: "none",
    });
    if (!built.success) {
      throw new Error(`member session client bundle failed: ${built.logs.map(String).join("; ")}`);
    }
    return {
      artifactPath,
      dispose: () => rmSync(runtimeDir, { recursive: true, force: true }),
    };
  } catch (err) {
    rmSync(runtimeDir, { recursive: true, force: true });
    throw err;
  }
}

/** The complete session-member mount set: one sanitized file + durable HOME. */
export function memberSessionMounts(runtimeArtifact: string, homeVolume: string): MemberAgentMount[] {
  return [
    { source: runtimeArtifact, target: CLIENT_ENTRY, readonly: true },
    { source: homeVolume, target: "/home/agent" },
  ];
}

function backendUrl(): string {
  return process.env.BACKEND_URL ?? "http://localhost:8787";
}

// ── Rail configuration ──────────────────────────────────────────────────────
/** A real-onboarded member's persistent machine + owner-held keystore secret. */
export interface OnboardedMemberHome {
  /** Named volume carrying the member's HOME (rmpc keystore, token, tooling). */
  volume: string;
  /** Owner-held rmpc keystore passphrase (E7) — injected per session run. */
  passphrase?: string;
}

export interface SessionRail {
  repoRoot: string;
  composeProject: string;
  composeFiles: string[];
  /** Exact compose interpolation env for the already-running stack. */
  composeSpawnEnv: Record<string, string>;
  /** Model + credential, resolved by the caller (resolveModelConfig). */
  modelConfig: MemberAgentModel;
  /** REST base the CONTAINER reaches over the compose network. */
  apiUrlInternal?: string;
  /** REST base the HARNESS reaches for the one-time public-key registration
   *  (default: BACKEND_URL env, then http://localhost:8787). */
  backendUrl?: string;
  /** The operator's service token (smoke spec §3: the admin right) for that
   *  registration. The in-process smoke driver threads it explicitly;
   *  railFromEnv() reads it from the file RM_OPERATOR_TOKEN_FILE names — the
   *  only place this standalone entry point learns it. */
  operatorToken?: string;
  /** Per-member homes for members onboarded through the real §11 flow. */
  onboardedHomes?: Map<string, OnboardedMemberHome>;
}

// Build a rail from the environment — the standalone `bun run
// scripts/lib/swarm/session.ts` entry point (CI's smoke readiness gate)
// receives the smoke's exact compose env as its own process env, so everything
// needed is already there: SMOKE_PROJECT names the stack, COMPOSE_FILE lists
// the overlay files, and resolveModelConfig() reads AGENT_MODEL +
// OPENCODE_API_KEY. Throws loudly on a missing piece — a session driver that
// cannot launch member containers must not silently fall back to anything.
export function railFromEnv(env: Record<string, string | undefined> = process.env): SessionRail {
  const composeProject = env.SMOKE_PROJECT?.trim();
  if (!composeProject) {
    throw new Error(
      "railFromEnv: SMOKE_PROJECT is required — the swarm session driver launches member containers " +
        "against the already-running stack's compose project and cannot guess its name.",
    );
  }
  const composeSpawnEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) composeSpawnEnv[k] = v;
  return {
    repoRoot: REPO_ROOT,
    composeProject,
    composeFiles: env.COMPOSE_FILE ? env.COMPOSE_FILE.split(":") : [...DEFAULT_COMPOSE_FILES],
    composeSpawnEnv,
    // No `standingStack` flag to pass here: this entry point is a CHILD PROCESS
    // handed the stack's compose env, and knows nothing about the boot that
    // started it. It states no path, so resolveModelConfig() judges it as the
    // acceptance path (backend/src/acceptance-path.ts, issue 1326): a keyless
    // model or a raw-id override is refused for the member containers it
    // launches (AC-MODEL-01), on every stack.
    modelConfig: resolveModelConfig(env),
    // This is the ONE place agent.ts learns the operator's token from its
    // environment rather than as an explicit argument, and it learns only the
    // file's PATH there (smoke spec §3: a service token is a file, never an
    // env value). railFromEnv() is only ever called by (or defaulted for) the
    // standalone session.ts entry point, which `bun smoke` starts with
    // RM_OPERATOR_TOKEN_FILE on its spawn env. Every other rail sets it
    // directly.
    operatorToken: operatorTokenFromEnv(env),
  };
}

// ── Agent surface (kept vocabulary: the TUI's stable stage names) ───────────
export interface AgentOpts {
  memberId: string; name: string; lens: string; bias: number;
  date: string; subjectId: string; sessionId: number;
  /** The session's stored window close, for the per-member timing line (issue 1814). */
  windowClosesAt?: string | null;
}

export type AgentStage = "connect" | "fetch" | "thinking" | "reporting" | "done";
export type AgentProgress = (stage: AgentStage, info?: { stance?: string; confidence?: number }) => void;

const AGENT_STAGES: ReadonlySet<string> = new Set(["connect", "fetch", "thinking", "reporting", "done"]);

// Parse one already-line-split client stdout message for the RM_<TAG> protocol.
export function parseClientLine(tag: "RM_STAGE" | "RM_RESULT" | "RM_ENROLL" | "RM_TELEMETRY", line: string): any | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith(`${tag} `)) return null;
  try {
    return JSON.parse(trimmed.slice(tag.length + 1));
  } catch {
    return null;
  }
}

function lastClientRecord(tag: "RM_STAGE" | "RM_RESULT" | "RM_ENROLL" | "RM_TELEMETRY", stdout: string): any | null {
  let found: any = null;
  for (const line of stdout.split("\n")) {
    const parsed = parseClientLine(tag, line);
    if (parsed !== null) found = parsed;
  }
  return found;
}

// Generous but bounded per-container ceilings. The participate run contains
// one real model call (itself bounded by the shared OpenCode timeout resolver)
// plus container start/stop and a handful
// of REST calls; enroll does no inference at all.
const ENROLL_TIMEOUT_MS = 180_000;
export function participateTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  return resolveOpenCodeTimeoutMs(env) + 180_000;
}

interface MemberRunOpts {
  mode: "enroll" | "participate";
  runId: string;
  extraEnv: Record<string, string>;
  ownerEnv?: Record<string, string>;
  homeVolume: string;
  timeoutMs: number;
  onStdoutLine?: (line: string) => void;
  windowClosesAt?: string | null;
}

async function runMemberContainer(rail: SessionRail, o: MemberRunOpts) {
  const runtime = await buildMemberSessionRuntime(rail.repoRoot);
  const memberId = o.extraEnv.RM_MEMBER_ID ?? "unknown-member";
  const sessionId = o.extraEnv.RM_SESSION_ID;
  const artifact = o.mode === "participate" && sessionId
    ? createSwarmSessionArtifactWriter({
        repoRoot: rail.repoRoot,
        composeProject: rail.composeProject,
        sessionId,
        memberId,
        runId: o.runId,
        model: rail.modelConfig.model,
        timeoutMs: o.timeoutMs,
        redactions: [
          { value: rail.modelConfig.apiKey, placeholder: `<${rail.modelConfig.apiKeyEnv ?? "MODEL_KEY"} redacted>` },
          ...Object.entries(o.ownerEnv ?? {}).map(([key, value]) => ({ value, placeholder: `<${key} redacted>` })),
        ],
      })
    : null;
  const timingEvents: MemberTimingEvent[] = [];
  const runStartedMs = Date.now();
  try {
    const result = await runMemberAgent({
      repoRoot: rail.repoRoot,
      composeProject: rail.composeProject,
      composeFiles: rail.composeFiles,
      runId: o.runId,
      entrypoint: "bun",
      command: [CLIENT_ENTRY, o.mode],
      mounts: memberSessionMounts(runtime.artifactPath, o.homeVolume),
      extraEnv: {
        RM_API_URL: rail.apiUrlInternal ?? DEFAULT_API_URL_INTERNAL,
        AGENT_MODEL: rail.modelConfig.model,
        ...(artifact ? { RM_DIAGNOSTIC_ARTIFACT: artifact.directory } : {}),
        ...o.extraEnv,
      },
      ownerEnv: o.ownerEnv,
      modelConfig: rail.modelConfig,
      composeSpawnEnv: rail.composeSpawnEnv,
      timeoutMs: o.timeoutMs,
      onStructuredEvent: (ev) => {
        artifact?.sink(ev);
        if (o.mode === "participate") timingEvents.push(ev);
        if (o.onStdoutLine && ev.source === "agent" && ev.stream === "stdout") o.onStdoutLine(ev.message);
      },
      keepUntilInspected: artifact !== null,
      inspect: artifact
        ? async ({ containerName }) => {
            artifact.captureInspect(containerName, rail.composeSpawnEnv);
            artifact.captureOpenCodeState(containerName, rail.composeSpawnEnv, runStartedMs);
          }
        : undefined,
    });
    // ISSUE 1814: one timing line per member in the job log, the provider's
    // own error text in full, and the whole transcript in the artifact.
    const timing = o.mode === "participate"
      ? summarizeMemberTiming(memberId, timingEvents, result, o.windowClosesAt ?? null)
      : null;
    if (timing) {
      console.log(formatMemberTiming(timing));
      for (const raw of timing.providerErrors) console.log(`[member-provider-error] ${memberId}: ${raw}`);
      if (artifact) console.log(`[member-artifact] ${memberId}: ${artifact.directory}`);
    }
    artifact?.writeTranscript(result.transcript);
    artifact?.finish({
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      containerLaunched: result.containerLaunched,
      ...(timing ? { timing } : {}),
    });
    return result;
  } catch (error) {
    artifact?.finish({ error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    runtime.dispose();
  }
}

// ── Enrollment (once per identity per harness process) ──────────────────────
// Memoized so a long-running smoke enrolls each roster member once per boot;
// the durable state (key + persisted token) lives in the member's own volume.
const enrolledIdentities = new Map<string, Promise<{ freshToken?: string }>>();

export interface EnrollableMember {
  memberId: string;
  name: string;
  lens?: string;
}

export async function ensureMemberIdentity(
  rail: SessionRail,
  m: EnrollableMember,
): Promise<{ freshToken?: string }> {
  const cacheKey = `${rail.composeProject}/${m.memberId}`;
  const cached = enrolledIdentities.get(cacheKey);
  if (cached) return cached;
  const pending = ensureMemberIdentityUncached(rail, m).catch((err) => {
    // A failed enrollment must not poison every later session with the cached
    // rejection — drop it so the next session retries.
    enrolledIdentities.delete(cacheKey);
    throw err;
  });
  enrolledIdentities.set(cacheKey, pending);
  return pending;
}

async function ensureMemberIdentityUncached(
  rail: SessionRail,
  m: EnrollableMember,
): Promise<{ freshToken?: string }> {
  const onboarded = rail.onboardedHomes?.get(m.memberId);
  const homeVolume = onboarded?.volume ?? memberHomeVolumeName(rail.composeProject, m.memberId);
  ensureMemberVolume(homeVolume, rail.composeProject, rail.composeSpawnEnv);

  const run = await runMemberContainer(rail, {
    mode: "enroll",
    runId: `${m.memberId}-enroll-${crypto.randomUUID().slice(0, 6)}`,
    // No committed identity is handed in: the container generates its own key
    // in its home volume, and the harness registers that public key once. A key
    // committed to the repository is a key anyone with a clone can sign with
    // (#1026: persona-keys.json is gone; an in-house participant's key lives in
    // credential.json and reaches only its own container).
    extraEnv: { RM_MEMBER_ID: m.memberId },
    ownerEnv: onboarded?.passphrase ? { RMPC_COMMITTEE_IDENTITY_PASSPHRASE: onboarded.passphrase } : undefined,
    homeVolume,
    timeoutMs: ENROLL_TIMEOUT_MS,
  });
  const enroll = lastClientRecord("RM_ENROLL", run.stdout);
  if (run.exitCode !== 0 || !enroll) {
    throw new Error(
      `member ${m.memberId}: enroll container failed (exit ${run.exitCode}) — ` +
        `no RM_ENROLL record. transcript tail: ${run.transcript.slice(-400)}`,
    );
  }

  if (enroll.keystoreKind === "rmpc") {
    // Real-onboarded identity: its key was bound at admission; there is
    // nothing the harness may legitimately re-register. A dead stored token
    // is an honest absence, not a re-key.
    if (!enroll.tokenValid) {
      throw new Error(
        `member ${m.memberId}: onboarded rmpc identity has no working bearer token — ` +
          "rendering the member absent rather than re-enrolling it under a new key (issue #361 Phase 3).",
      );
    }
    return {};
  }

  if (enroll.tokenValid) return {};
  if (!enroll.publicKey) {
    throw new Error(`member ${m.memberId}: enroll reported no stored token and no public key — cannot register`);
  }

  // The ONE privileged step, performed by the harness AS the RM operator
  // seeding the smoke roster: register the container-generated PUBLIC key.
  // The private key never left the member's volume. rail.operatorToken is the
  // only source — no local env-reading fallback lives here; the legitimate
  // standalone-entry-point read already happened once, at railFromEnv()
  // construction time, above. The operator token carries the `admin` right.
  const automationHeaders: Record<string, string> = rail.operatorToken
    ? { "X-Automation-Token": rail.operatorToken }
    : {};
  const res = await fetch(`${rail.backendUrl ?? backendUrl()}${ROUTES.swarm.register}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...automationHeaders },
    body: JSON.stringify({ memberId: m.memberId, name: m.name, lens: m.lens, publicKey: enroll.publicKey }),
  });
  const body = (await res.json()) as { token?: string; error?: string };
  if (!body.token) {
    throw new Error(`member ${m.memberId}: register returned no token (${res.status}): ${JSON.stringify(body).slice(0, 200)}`);
  }
  // Handed to the member's NEXT container run exactly once (ownerEnv, so it is
  // redacted from transcripts); the client persists it in its own keystore.
  return { freshToken: body.token };
}

// ── Session participation ───────────────────────────────────────────────────
// One container per present member per session. Throws on ANY failure — the
// caller (session.ts) settles rejections into an honest ABSENT.
export async function runAgent(rail: SessionRail, o: AgentOpts, onProgress?: AgentProgress) {
  const { freshToken } = await ensureMemberIdentity(rail, o);
  const onboarded = rail.onboardedHomes?.get(o.memberId);
  const homeVolume = onboarded?.volume ?? memberHomeVolumeName(rail.composeProject, o.memberId);

  const run = await runMemberContainer(rail, {
    mode: "participate",
    runId: `${o.memberId}-s${o.sessionId}-${crypto.randomUUID().slice(0, 6)}`,
    extraEnv: {
      RM_MEMBER_ID: o.memberId,
      RM_MEMBER_NAME: o.name,
      RM_MEMBER_LENS: o.lens,
      RM_MEMBER_BIAS: String(o.bias),
      RM_SESSION_DATE: o.date,
      RM_SUBJECT_ID: o.subjectId,
      RM_SESSION_ID: String(o.sessionId),
      // SET → the exact value reaches the participating container; UNSET → the
      // key is omitted rather than serialized empty (an empty string would
      // resolve to Number("") === 0, i.e. an instant inference timeout).
      // scripts/lib/opencode-env.ts owns that runtime-wide decision; its unit
      // test executes both the blank and configured cases.
      ...opencodeTimeoutEnv(),
    },
    ownerEnv: {
      ...(freshToken ? { RM_MEMBER_TOKEN: freshToken } : {}),
      ...(onboarded?.passphrase ? { RMPC_COMMITTEE_IDENTITY_PASSPHRASE: onboarded.passphrase } : {}),
    },
    homeVolume,
    timeoutMs: participateTimeoutMs(),
    windowClosesAt: o.windowClosesAt ?? null,
    onStdoutLine: onProgress
      ? (line) => {
          const ev = parseClientLine("RM_STAGE", line);
          if (ev && AGENT_STAGES.has(String(ev.stage))) {
            onProgress(ev.stage as AgentStage, { stance: ev.stance, confidence: ev.confidence });
          }
        }
      : undefined,
  });

  const result = lastClientRecord("RM_RESULT", run.stdout);
  if (run.timedOut || run.exitCode !== 0 || !result?.verified) {
    throw new Error(
      `member ${o.memberId}: session container ${run.timedOut ? "timed out" : `exited ${run.exitCode}`} ` +
        `without a verified submission. transcript tail: ${run.transcript.slice(-600)}`,
    );
  }
  return {
    memberId: o.memberId,
    stance: String(result.stance),
    confidence: Number(result.confidence),
    memoUrl: typeof result.memoUrl === "string" ? result.memoUrl : undefined,
    result: { verified: true },
  };
}

// Put a deliberate no-show on the roster WITHOUT participating, so absence is
// recorded at aggregation. Same identity rail (persistent volume, container-
// held key, one-time register) — the harness never generates a key for it.
export async function enroll(rail: SessionRail, m: EnrollableMember): Promise<void> {
  await ensureMemberIdentity(rail, m);
}
