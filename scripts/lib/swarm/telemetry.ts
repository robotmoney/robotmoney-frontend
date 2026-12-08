import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { transcriptSpend } from "../../agent/transcript.ts";
import {
  redactTelemetryText,
  type OnboardingEvent,
  type OnboardingEventSink,
  type RedactionSecret,
} from "../onboarding-telemetry.ts";

const STREAM_TAIL_BYTES = 64 * 1024;
const EVENTS_MAX_BYTES = 512 * 1024;
const EVENT_MESSAGE_MAX_BYTES = 32 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function safeSegment(value: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9_.-]/g, "-");
  return !cleaned || cleaned === "." || cleaned === ".." ? "_" : cleaned;
}

function ownerOnlyDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function utf8Tail(value: string, maxBytes: number): string {
  const bytes = encoder.encode(value);
  if (bytes.byteLength <= maxBytes) return value;
  let tail = decoder.decode(bytes.slice(bytes.byteLength - maxBytes));
  while (encoder.encode(tail).byteLength > maxBytes) tail = tail.slice(1);
  return tail;
}

function utf8Head(value: string, maxBytes: number): string {
  const bytes = encoder.encode(value);
  if (bytes.byteLength <= maxBytes) return value;
  const marker = "<truncated to UTF-8 byte cap>";
  const markerBytes = encoder.encode(marker);
  let head = decoder.decode(bytes.slice(0, Math.max(0, maxBytes - markerBytes.byteLength))) + marker;
  while (encoder.encode(head).byteLength > maxBytes) head = head.slice(0, -1 - marker.length) + marker;
  return head;
}

function bounded(value: string, redactions: RedactionSecret[] = []): string {
  const safe = redactTelemetryText(value, redactions);
  return utf8Tail(safe, STREAM_TAIL_BYTES);
}

export interface ContainerStateProjection {
  status: string | null;
  exitCode: number | null;
  oomKilled: boolean | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  image: string | null;
}

/** Convert raw Docker inspect JSON into the only fields safe to retain. */
export function projectContainerInspect(raw: string): ContainerStateProjection {
  const value = JSON.parse(raw)?.[0] ?? {};
  const state = value.State ?? {};
  return {
    status: typeof state.Status === "string" ? state.Status : null,
    exitCode: typeof state.ExitCode === "number" ? state.ExitCode : null,
    oomKilled: typeof state.OOMKilled === "boolean" ? state.OOMKilled : null,
    error: typeof state.Error === "string" ? redactTelemetryText(state.Error).slice(0, 1000) : null,
    startedAt: typeof state.StartedAt === "string" ? state.StartedAt : null,
    finishedAt: typeof state.FinishedAt === "string" ? state.FinishedAt : null,
    image: typeof value?.Config?.Image === "string" ? value.Config.Image : null,
  };
}

export interface SwarmSessionArtifactWriter {
  readonly directory: string;
  readonly sink: OnboardingEventSink;
  captureInspect(containerName: string, env: Record<string, string>): void;
  /** OpenCode's log files and this run's session rows, redacted (issue 1814). */
  captureOpenCodeState(containerName: string, env: Record<string, string>, sinceMs: number): void;
  /** The member's WHOLE transcript, redacted and uncapped (issue 1814). */
  writeTranscript(transcript: string): void;
  finish(result: unknown): void;
}

/** Durable diagnostics for one session/member/container attempt. */
export function createSwarmSessionArtifactWriter(input: {
  repoRoot: string;
  composeProject: string;
  sessionId: string;
  memberId: string;
  runId: string;
  model: string;
  timeoutMs: number;
  redactions?: RedactionSecret[];
}): SwarmSessionArtifactWriter {
  const redactions = input.redactions ?? [];
  const artifactRoot = resolve(input.repoRoot, ".agents", "swarm-sessions");
  const directory = resolve(
    artifactRoot,
    safeSegment(input.composeProject),
    safeSegment(input.sessionId),
    safeSegment(input.memberId),
    safeSegment(input.runId),
  );
  if (!directory.startsWith(`${artifactRoot}${sep}`)) {
    throw new Error("swarm telemetry artifact path escaped its .agents/swarm-sessions root");
  }
  ownerOnlyDirectory(directory);
  const paths = {
    manifest: join(directory, "manifest.json"),
    events: join(directory, "events.ndjson"),
    stdout: join(directory, "stdout.log"),
    stderr: join(directory, "stderr.log"),
    inspect: join(directory, "container-inspect.json"),
    result: join(directory, "result.json"),
    transcript: join(directory, "transcript.log"),
  };
  for (const path of Object.values(paths)) writeFileSync(path, "", { mode: 0o600 });
  const manifest: Record<string, unknown> = {
    version: 1,
    composeProject: input.composeProject,
    sessionId: input.sessionId,
    memberId: input.memberId,
    runId: input.runId,
    model: input.model,
    timeoutMs: input.timeoutMs,
    startedAt: new Date().toISOString(),
    streamTailBytes: STREAM_TAIL_BYTES,
    // R19 — filled at finish() from the run's own transcript. Present from the
    // start, and `null` until then, so a manifest for a run that DIED carries
    // the field saying "nothing was reported" rather than lacking it: an absent
    // key and an unreported spend are the same shape to every reader, and only
    // one of them is a truthful answer.
    spend: null,
  };
  const writeManifest = () =>
    writeFileSync(paths.manifest, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
  writeManifest();

  // R19 — the provider's own token/cost report for this member run, accumulated
  // from the `step_finish` events as they stream rather than re-read from the
  // bounded stdout tail at the end: the tail is capped and a long run's spend
  // lines are exactly what a cap drops.
  let spendTranscript = "";

  let stdout = "";
  let stderr = "";
  let eventLines: string[] = [];
  let eventsTruncated = false;
  const sink = (event: OnboardingEvent) => {
    const safeEvent = {
      ...event,
      message: utf8Head(redactTelemetryText(event.message, redactions), EVENT_MESSAGE_MAX_BYTES),
    };
    eventLines.push(JSON.stringify(safeEvent) + "\n");
    const marker = JSON.stringify({ version: 1, truncated: true, message: `older events dropped to ${EVENTS_MAX_BYTES}-byte cap` }) + "\n";
    while (eventLines.length > 1 && encoder.encode(marker + eventLines.join("")).byteLength > EVENTS_MAX_BYTES) {
      eventLines.shift();
      eventsTruncated = true;
    }
    const eventBody = eventLines.join("");
    writeFileSync(paths.events, eventsTruncated ? marker + eventBody : eventBody, { mode: 0o600 });
    if (event.source === "agent" && event.stream === "stdout") {
      // Only the step_finish lines are retained for the spend accumulator, so
      // this buffer is bounded by the step count rather than by the transcript.
      if (event.message.includes('"step_finish"')) spendTranscript += `${event.message}\n`;
      stdout = bounded(`${stdout}${safeEvent.message}\n`, redactions);
      writeFileSync(paths.stdout, stdout, { mode: 0o600 });
    }
    if (event.source === "agent" && event.stream === "stderr") {
      stderr = bounded(`${stderr}${safeEvent.message}\n`, redactions);
      writeFileSync(paths.stderr, stderr, { mode: 0o600 });
    }
  };

  return {
    directory,
    sink,
    captureInspect(containerName, env) {
      const inspected = Bun.spawnSync(["docker", "inspect", "--type", "container", containerName], {
        env,
        stdin: "ignore",
        stderr: "pipe",
        stdout: "pipe",
      });
      const projection = inspected.exitCode === 0
        ? projectContainerInspect(inspected.stdout.toString())
        : { unavailable: true, exitCode: inspected.exitCode, error: bounded(inspected.stderr.toString(), redactions).slice(-1000) };
      writeFileSync(paths.inspect, JSON.stringify(projection, null, 2) + "\n", { mode: 0o600 });
    },
    captureOpenCodeState(containerName, env, sinceMs) {
      // ISSUE 1814: OpenCode's own record of the run, taken from the stopped
      // (or killed) container before `docker rm -f`, so a timeout keeps it.
      // The raw data folder is copied to a scratch dir and NEVER into the
      // artifact whole: opencode.db also holds account/credential tables, and
      // HOME is the member's keystore volume. Only text logs and the
      // session/message/part/event rows of this run go in, redacted.
      const scratch = mkdtempSync(join(tmpdir(), "rm-opencode-state-"));
      const out = join(directory, "opencode");
      ownerOnlyDirectory(out);
      const notes: string[] = [];
      try {
        const cp = Bun.spawnSync(
          ["docker", "cp", `${containerName}:/home/agent/.local/share/opencode`, scratch],
          { env, stdin: "ignore", stdout: "ignore", stderr: "pipe" },
        );
        if (cp.exitCode !== 0) {
          notes.push(`docker cp exit=${cp.exitCode}: ${redactTelemetryText(cp.stderr.toString(), redactions).slice(0, 500)}`);
          return;
        }
        const data = join(scratch, "opencode");
        const logDir = join(data, "log");
        if (existsSync(logDir)) {
          for (const name of readdirSync(logDir)) {
            if (!name.endsWith(".log")) continue;
            const text = readFileSync(join(logDir, name), "utf8");
            writeFileSync(join(out, `log-${safeSegment(name)}`), redactTelemetryText(text, redactions), { mode: 0o600 });
          }
        } else notes.push("no OpenCode log directory");
        const dbPath = join(data, "opencode.db");
        if (!existsSync(dbPath)) {
          notes.push("no opencode.db");
          return;
        }
        const db = new Database(dbPath);
        try {
          const since = Math.max(0, sinceMs - 60_000);
          const sessions = db.query("select * from session where time_updated >= ? order by time_created").all(since) as Array<{ id: string }>;
          const ids = sessions.map((s) => s.id);
          const inIds = (table: string, order: string) => ids.length === 0
            ? []
            : db.query(`select * from ${table} where session_id in (${ids.map(() => "?").join(",")}) order by ${order}`).all(...ids);
          const eventRows = ids.length === 0
            ? []
            : db.query(`select * from event where aggregate_id in (${ids.map(() => "?").join(",")}) order by aggregate_id, seq`).all(...ids);
          const exported = {
            exportedAt: new Date().toISOString(),
            note: "session/message/part/event rows for sessions touched by this run; times are epoch ms",
            sessions,
            messages: inIds("message", "time_created"),
            parts: inIds("part", "time_created"),
            events: eventRows,
          };
          writeFileSync(join(out, "session-export.json"), redactTelemetryText(JSON.stringify(exported, null, 2), redactions) + "\n", { mode: 0o600 });
        } finally {
          db.close();
        }
      } catch (error) {
        notes.push(`capture failed: ${redactTelemetryText(error instanceof Error ? error.message : String(error), redactions).slice(0, 500)}`);
      } finally {
        if (notes.length > 0) writeFileSync(join(out, "capture-notes.txt"), notes.join("\n") + "\n", { mode: 0o600 });
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    writeTranscript(transcript) {
      writeFileSync(paths.transcript, redactTelemetryText(transcript, redactions), { mode: 0o600 });
    },
    finish(result) {
      // The manifest is rewritten, not appended to: it is the one file a reader
      // opens to ask "what was this run, and what did it cost".
      manifest.spend = transcriptSpend(spendTranscript);
      manifest.finishedAt = new Date().toISOString();
      writeManifest();
      writeFileSync(paths.result, redactTelemetryText(JSON.stringify(result, null, 2), redactions) + "\n", { mode: 0o600 });
    },
  };
}
