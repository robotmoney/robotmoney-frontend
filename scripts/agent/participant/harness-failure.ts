// WHY A HARNESS RUN FAILED, in one bounded line for the operator (issue 1976).
//
// On stage two judge runs ended with "the agent harness exited 1: " and nothing
// more: OpenCode writes its failure as an `error` event on stdout, and leaves
// stderr empty. This file reads the run's event stream for that event and for
// what the run was doing, and says both.
//
// WHAT IS NOT CARRIED. An error's message can echo the provider's body, the
// prompt or the model's own answer. So the line has its name, its HTTP status and
// a type or code of a fixed shape. Of the message it has only phrases from the
// fixed list below, and the length of the rest. The line goes to the log and to
// the admin view of refusals, never into a prompt.

/** The end of stderr the line keeps. */
const STDERR_MAX = 100;
/** The last events the line names. */
const LAST_EVENTS = 4;
/** The whole line. The API keeps 400 characters of a refusal's detail. */
export const FAILURE_MAX = 400;
/** An event longer than this is counted and named, not parsed. */
const EVENT_MAX = 4 * 1024 * 1024;

const TOKEN = /^[A-Za-z0-9_.-]{1,60}$/;
/** What a client library or a provider says of a broken call. Matched without case, and printed as written here. */
const PHRASES = [
  "socket connection was closed", "socket hang up", "unable to connect", "cannot connect to API", "fetch failed", "network connection lost", "terminated", "timed out", "timeout", "aborted",
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOMEM", "ENOSPC", "out of memory", "certificate",
  "rate limit", "quota", "insufficient balance", "credit", "overloaded", "internal server error", "bad gateway", "service unavailable", "gateway timeout", "too many requests",
  "context length", "maximum context", "too many tokens", "max_tokens", "invalid api key", "unauthorized", "model not found",
  "JSON parsing failed", "unexpected end", "type validation failed", "invalid tool", "tool_call", "stream error", "no output generated",
] as const;

/** PURE. `text` in at most `max` characters. A word the cut would go through is dropped whole, so no part of a key is left. */
export function cutWords(text: string, max: number, keep: "start" | "end" = "start"): string {
  const t = text.trim();
  if (t.length <= max) return t;
  if (keep === "start") return t.slice(0, max + 1).replace(/\S*$/, "").trimEnd();
  return t.slice(-(max + 1)).replace(/^\S*/, "").trimStart();
}

const named = (v: unknown): string | undefined => (typeof v === "string" && TOKEN.test(v) ? v : undefined);

/** PURE. What an `error` event says, in names, codes and known phrases. */
function errorSummary(ev: any): string {
  const error = ev?.error ?? ev?.part?.error;
  const data = error?.data ?? {};
  const status = Number.isInteger(data.statusCode) ? ` HTTP ${data.statusCode}` : "";
  let inner: any;
  try {
    const body = JSON.parse(typeof data.responseBody === "string" ? data.responseBody : "null");
    inner = body?.error ?? body;
  } catch {
    // A body that is no JSON has no code to read.
  }
  const codes = [...new Set([named(data.code), named(inner?.type), named(inner?.code)].filter((c) => c !== undefined))];
  const message = typeof data.message === "string" ? data.message : typeof error?.message === "string" ? error.message : "";
  const said = PHRASES.filter((p) => message.toLowerCase().includes(p.toLowerCase())).slice(0, 4);
  return `error event ${named(error?.name) ?? "with no name"}${status}${codes.length === 0 ? "" : ` (${codes.join(", ")})`}`
    + (message === "" ? ", no message" : `, message of ${message.length} characters${said.length === 0 ? " with no known phrase" : `: ${said.join(", ")}`}`);
}

/** What a run's event stream looked like. */
export interface HarnessTrail {
  events: number;
  finishedSteps: number;
  /** The first `error` event, summarised, and the last one when it says something else. */
  error?: string;
  lastError?: string;
  /** Some error event was the model's context running over: the same conversation would run over again. */
  overflow?: true;
  /** The last few, oldest first: the type, a tool's name and state, and how long before the end of the run. Never an input, an output or a text. */
  last: { type: string; tool?: string; agoMs: number }[];
}

/** Follows OpenCode's `--format json` lines as they arrive, however long the run's output is. */
export class TrailReader {
  private pending = "";
  private events = 0;
  private steps = 0;
  private error: string | undefined;
  private lastError: string | undefined;
  private overflow = false;
  private last: { type: string; tool?: string; at: number }[] = [];
  constructor(private readonly now: () => number = Date.now) {}

  push(chunk: string): void {
    const lines = (this.pending + chunk).split("\n");
    this.pending = lines.pop()!.slice(0, EVENT_MAX);
    for (const line of lines) this.line(line);
  }

  private line(raw: string): void {
    const type = /^\s*\{"type":"([A-Za-z0-9_.-]{1,60})"/.exec(raw)?.[1];
    if (type === undefined) return;
    this.events += 1;
    if (type === "step_finish") this.steps += 1;
    let ev: any;
    if (type === "error" || type === "tool_use") {
      try {
        ev = JSON.parse(raw);
      } catch {
        // Named by its type, with nothing else to say.
      }
    }
    if (type === "error") {
      this.lastError = errorSummary(ev);
      this.error ??= this.lastError;
      if (/ContextOverflow|maximum context|context length|context_length|prompt is too long/i.test(JSON.stringify(ev?.error ?? {}))) this.overflow = true;
    }
    const tool = type === "tool_use" ? [named(ev?.part?.tool), named(ev?.part?.state?.status)].filter((v) => v !== undefined).join(" ") : "";
    this.last = [...this.last, { type, ...(tool === "" ? {} : { tool }), at: this.now() }].slice(-LAST_EVENTS);
  }

  end(): HarnessTrail {
    this.line(this.pending);
    this.pending = "";
    const end = this.now();
    return {
      events: this.events,
      finishedSteps: this.steps,
      ...(this.error === undefined ? {} : { error: this.error }),
      ...(this.lastError === this.error ? {} : { lastError: this.lastError }),
      ...(this.overflow ? { overflow: true as const } : {}),
      last: this.last.map(({ at, ...e }) => ({ ...e, agoMs: Math.max(0, end - at) })),
    };
  }
}

/** PURE. The one line: how it ended, the error event, the last events, the end of stderr, and the totals. */
export function harnessFailure(r: { status: string; exitCode: number | null; signal?: string | null; stderr: string; trail?: HarnessTrail }, max: number = FAILURE_MAX): string {
  const how = r.status === "timeout" ? "timed out" : r.signal ? `was killed by ${r.signal}` : `exited ${r.exitCode}`;
  const { trail } = r;
  const parts = [
    ...(trail === undefined ? [] : [
      ...(trail.overflow ? ["the model's context ran over"] : []),
      trail.error === undefined ? "no error event" : trail.lastError === undefined ? trail.error : `first ${trail.error}; last ${trail.lastError}`,
      trail.last.length === 0 ? "no event at all" : `before the end: ${trail.last.map((e) => `${e.type}${e.tool === undefined ? "" : ` ${e.tool}`} ${Math.round(e.agoMs / 1000)} s`).join(", ")}`,
    ]),
    r.stderr.trim() === "" ? "stderr empty" : `stderr: ${cutWords(r.stderr, STDERR_MAX, "end").replace(/\s+/g, " ")}`,
    ...(trail === undefined ? [] : [`${trail.events} events, ${trail.finishedSteps} finished steps`]),
  ];
  return cutWords(`${how}: ${parts.join("; ")}`, max);
}
