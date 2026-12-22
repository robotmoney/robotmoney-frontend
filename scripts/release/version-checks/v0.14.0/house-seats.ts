// Q-house-seats (issue 1918, D103, D104, docs/technical/house-swarm-seats-spec.md section 14): the stage proof that the
// twelve house seats work, and the measured run that sizes each seat's spend cap and timeout (a seat with no measured
// run does not go to production). Stage only: three consecutive daily model portfolio sessions must have published
// after READY. On production the same check is a report after the cutover, not a gate.
//
// READS ONLY: swarm_* tables as rm_readonly, GET /api/swarm/sessions/<id>/consensus-receipt through the public origin,
// and the handles, models and caps in the host's credential.json (never a key, a bearer or a token: none is read into
// the check's output).
//
// WHAT IT REQUIRES, over the last N consecutive daily sessions (`--sessions N`, default 3):
//   1. each session is `published` with a drawn judgement;
//   2. the session dates are consecutive UTC days;
//   3. each of the ten house analysts has an accepted final take in each session;
//   4. each of those takes carries the five view fields, and its served view has overLimit false;
//   5. each take's usage record shows at least one tool call, a fetch log with the session's brief and the /optimizers
//      reads, a regime recheck result and a passed final gate;
//   6. in each session at least one analyst's recheck is agree or differ, not all not_rechecked;
//   7. J1, J2 and Themis each have an on-time judgement in each session that scores every final take;
//   8. J1, J2 and Themis ran on three different model families in every session, and no family ran more than four analysts;
//   9. each session's result is under reputation-weighted-v1, and its consensus receipt is schema 1.1, verifies, and
//      recomputes (contract receiptSemanticErrors);
//  10. every take and judgement of the twelve seats records its model, tokens and wall time;
//  11. each seat's recorded tokens for each UTC day are at most its dailyTokenCap in credential.json.
//
// THE RECEIPT (`version-check-house-seats.json`) is the measured run: per seat and session the model, tokens, wall time,
// tool calls, retries and recheck result, and per seat the largest run, the suggested daily cap (1.5 x the largest
// run x sessions per day) and the suggested take timeout (1.5 x the largest wall time, in whole seconds).
//
// Its logic is a pure function of an Observation, tested against constructed observations and recorded responses with
// no model service (scripts/tests/unit/version-checks-v0140.test.ts). The real-inference proof is the release stage run.
import { ROUTES, takeViewOf } from "@robotmoney/contract";
import { receiptSemanticErrors } from "@robotmoney/contract/consensus-receipt";
import { homeEnvFilePath, loadEnvFile } from "../../../lib/env-role.ts";
import { familyOf } from "../../../lib/model-registry.ts";
import { loadCredentialFile } from "../../../lib/swarm/credential-file.ts";
import { defaultCredentialPath } from "../../credentials-init.ts";
import type { VersionCheck } from "../../version-check.ts";
import { isObject, jsonOf, lit } from "../v0.13.0/_ledger.ts";

export const DEFAULT_SESSIONS = 3;
/** The model portfolio convenes once a day (migration 0121). */
export const SESSIONS_PER_DAY = 1;
export const SAFETY_FACTOR = 1.5;
export const MAX_ANALYSTS_PER_FAMILY = 4;
export const EXPECTED_ANALYSTS = 10;
export const EXPECTED_NEW_JUDGES = 2;
export const MODEL_PORTFOLIO_SUBJECT = "robotmoney-allocation";
export const WEIGHTED_RULE = "reputation-weighted-v1";
/** The four seats that predate the house roster (migration 0150's seed). */
export const PREDATING = ["athena", "noop-analyst", "robot-money", "themis"] as const;
export const VIEW_FIELDS = ["optimizer", "limitPp", "reasoningWeights", "feelings", "findings"] as const;
const RECHECK_RESULTS = ["agree", "differ", "not_rechecked"] as const;

export interface SeatRef { readonly handle: string; readonly role: "analyst" | "judge"; readonly memberId: string }
export interface CredentialSeat { readonly model?: string; readonly dailyTokenCap?: number; readonly takeTimeoutMs?: number }
export interface TakeObs { readonly handle: string; readonly payload: unknown; readonly usage: Record<string, unknown> | null }
export interface JudgementObs {
  readonly id: number;
  readonly handle: string;
  readonly model: string | null;
  readonly totalTokens: number | null;
  readonly wallMs: number | null;
  readonly toolCalls: number | null;
  /** True when the judgement is one of the session's on-time candidates (swarm_session_weighted_consensus). */
  readonly onTime: boolean;
  /** The handles of the takes it scored (swarm_judgement_scores). */
  readonly scored: readonly string[];
}
export interface SessionObs {
  readonly id: string;
  /** The session's UTC day, YYYY-MM-DD. */
  readonly date: string;
  readonly state: string;
  readonly drawnJudgementId: number | null;
  /** The accepted final take of each member that filed one. */
  readonly takes: readonly TakeObs[];
  readonly judgements: readonly JudgementObs[];
  /** The frozen result's rule, or null when no result row exists. */
  readonly rule: string | null;
  /** GET /api/swarm/sessions/<id>/consensus-receipt, or null when it was not read. */
  readonly receipt: { readonly status: number; readonly text: string } | null;
}
export interface Observation {
  readonly seats: readonly SeatRef[];
  /** Ascending by date. */
  readonly sessions: readonly SessionObs[];
  /** Tokens each seat's takes and judgements recorded on each UTC day. */
  readonly dayTokens: readonly { readonly handle: string; readonly day: string; readonly tokens: number }[];
  readonly credential: Readonly<Record<string, CredentialSeat>>;
  /** allocation_framework's bucket switch date, which selects the receipt's bucket list. */
  readonly frameworkAsOf: string;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** PURE. `--sessions N` from the step's arguments; the default is three. NaN, zero and a non-integer refuse. */
export function sessionsAsked(args: readonly string[]): number {
  const i = args.indexOf("--sessions");
  if (i < 0) return DEFAULT_SESSIONS;
  const n = Number(args[i + 1]);
  if (!Number.isInteger(n) || n < 1 || n > 30) throw new Error(`--sessions is a whole number from 1 to 30, got ${JSON.stringify(args[i + 1])}`);
  return n;
}

/** PURE. The day after an ISO day. */
export function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/** PURE. Why a take's payload does not carry the five view fields with a served view inside its limit; empty when it does. */
export function viewProblems(payload: unknown): string[] {
  const view = takeViewOf(payload as Record<string, unknown>) as (Record<string, unknown> & { overLimit?: boolean }) | null;
  if (view === null) return ["the take carries no view (no optimizer)"];
  const missing = VIEW_FIELDS.filter((f) => view[f] === undefined || view[f] === null);
  const out = missing.length > 0 ? [`the view lacks ${missing.join(", ")}`] : [];
  if (view.overLimit === true) out.push(`the served view is over its limit (gap ${String(view.gapPp)} pp, limit ${String(view.limitPp)} pp)`);
  return out;
}

/** PURE. The recheck result of a usage record: agree, differ or not_rechecked; null when it records none. */
export function recheckOf(usage: Record<string, unknown> | null): string | null {
  const r = usage?.recheck;
  const result = typeof r === "string" ? r : isObject(r) ? r.result : undefined;
  return typeof result === "string" && (RECHECK_RESULTS as readonly string[]).includes(result) ? result : null;
}

/** PURE. Whether a fetch log holds the session's brief read. */
export function readBrief(log: readonly string[], sessionId: string, date: string): boolean {
  return log.some((u) => {
    try {
      const url = new URL(u);
      return url.pathname === ROUTES.swarm.brief && (url.searchParams.get("session") === sessionId || url.searchParams.get("date") === date);
    } catch {
      return false;
    }
  });
}

/** PURE. Whether a fetch log holds a read of /optimizers. */
export function readOptimizers(log: readonly string[]): boolean {
  return log.some((u) => {
    try {
      return new URL(u).pathname === ROUTES.dashboards.optimizers;
    } catch {
      return false;
    }
  });
}

/** PURE. Why a take's usage record is not that of a real run that passed the final gate; empty when it is. */
export function usageProblems(usage: Record<string, unknown> | null, sessionId: string, date: string): string[] {
  if (usage === null) return ["the take has no usage record"];
  const out: string[] = [];
  if ((num(usage.toolCalls) ?? 0) < 1) out.push("the run made no tool call");
  const log = Array.isArray(usage.fetchLog) ? usage.fetchLog.filter((u): u is string => typeof u === "string") : [];
  if (!readBrief(log, sessionId, date)) out.push("the fetch log holds no read of the session's brief");
  if (!readOptimizers(log)) out.push("the fetch log holds no read of /optimizers");
  if (recheckOf(usage) === null) out.push("the usage record has no regime recheck result");
  const gate = usage.gate;
  if (!isObject(gate) || gate.result !== "pass") out.push("the usage record does not show a passed final gate");
  return out;
}

/** PURE. Why a served consensus receipt is not a schema 1.1 receipt that verifies and recomputes; empty when it is. */
export function receiptProblems(res: { status: number; text: string } | null, frameworkAsOf: string): string[] {
  if (res === null) return ["the consensus receipt was not read"];
  if (res.status !== 200) return [`the consensus receipt answered ${res.status}, not 200`];
  const body = jsonOf<{ receipt?: Record<string, unknown>; verified?: unknown; schemaVersion?: unknown }>(res.text);
  if (body === null || !isObject(body.receipt)) return ["the consensus receipt is not JSON with a receipt"];
  const out: string[] = [];
  const version = body.receipt.schema_version;
  if (version !== "1.1") out.push(`the receipt is schema ${JSON.stringify(version ?? null)}, not 1.1`);
  if (body.verified !== true) out.push("the served receipt does not verify (verified is not true)");
  if (version === "1.1") {
    if (body.receipt.consensus_rule !== WEIGHTED_RULE) out.push(`the receipt's consensus_rule is ${JSON.stringify(body.receipt.consensus_rule ?? null)}, not ${WEIGHTED_RULE}`);
    try {
      for (const e of receiptSemanticErrors(body.receipt as never, undefined as never, { frameworkAsOf } as never)) out.push(`the receipt does not recompute: ${e}`);
    } catch (error) {
      out.push(`the receipt does not recompute: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return out;
}

export interface SeatRun {
  readonly handle: string;
  readonly session: string;
  readonly model: string | null;
  readonly tokens: number | null;
  readonly wallMs: number | null;
  readonly toolCalls: number | null;
  readonly retries: number | null;
  readonly recheck: string | null;
}
export interface SeatSizing {
  readonly handle: string;
  readonly largestRunTokens: number | null;
  readonly largestRunWallMs: number | null;
  /** 1.5 x the largest run x sessions per day; null with no measured run. */
  readonly suggestedDailyTokenCap: number | null;
  /** 1.5 x the largest wall time, in whole seconds, in ms; null with no measured run. */
  readonly suggestedTakeTimeoutMs: number | null;
}

/** PURE. A seat's suggested cap and timeout from its runs (the measured run, spec section 14). */
export function sizing(handle: string, runs: readonly SeatRun[]): SeatSizing {
  const tokens = runs.map((r) => r.tokens).filter((t): t is number => t !== null);
  const wall = runs.map((r) => r.wallMs).filter((t): t is number => t !== null);
  const maxTokens = tokens.length > 0 ? Math.max(...tokens) : null;
  const maxWall = wall.length > 0 ? Math.max(...wall) : null;
  return {
    handle,
    largestRunTokens: maxTokens,
    largestRunWallMs: maxWall,
    suggestedDailyTokenCap: maxTokens === null ? null : Math.ceil(SAFETY_FACTOR * maxTokens * SESSIONS_PER_DAY),
    suggestedTakeTimeoutMs: maxWall === null ? null : Math.ceil((SAFETY_FACTOR * maxWall) / 1000) * 1000,
  };
}

const familyName = (model: string | null): string | null => (model === null ? null : familyOf(model));

/** PURE. The decision over what was observed: every problem naming the seat and the session date, and the measured run. */
export function decide(obs: Observation, asked: number): { problems: string[]; found: Record<string, unknown> } {
  const problems: string[] = [];
  const analysts = obs.seats.filter((s) => s.role === "analyst" && !(PREDATING as readonly string[]).includes(s.handle));
  const newJudges = obs.seats.filter((s) => s.role === "judge" && !(PREDATING as readonly string[]).includes(s.handle));
  const judges = obs.seats.filter((s) => s.role === "judge");
  const twelve = [...analysts, ...newJudges];
  if (analysts.length !== EXPECTED_ANALYSTS) problems.push(`the database holds ${analysts.length} house analysts, not ${EXPECTED_ANALYSTS}`);
  if (newJudges.length !== EXPECTED_NEW_JUDGES) problems.push(`the database holds ${newJudges.length} new house judges, not ${EXPECTED_NEW_JUDGES}`);
  if (!judges.some((j) => j.handle === "themis")) problems.push("the database holds no judge seat themis");

  const sessions = [...obs.sessions].sort((a, b) => a.date.localeCompare(b.date));
  if (sessions.length < asked) problems.push(`found ${sessions.length} of the ${asked} daily model portfolio sessions asked for`);
  const runs: SeatRun[] = [];

  sessions.forEach((s, i) => {
    const where = `session ${s.date}`;
    if (s.state !== "published") problems.push(`${where}: state is ${s.state}, not published`);
    if (s.drawnJudgementId === null) problems.push(`${where}: no drawn judgement`);
    if (i > 0 && nextDay(sessions[i - 1]!.date) !== s.date) problems.push(`${where}: not the day after ${sessions[i - 1]!.date}; the sessions are not consecutive UTC days`);

    const byHandle = new Map(s.takes.map((t) => [t.handle, t]));
    const rechecks: (string | null)[] = [];
    const families = new Map<string, string[]>();
    for (const a of analysts) {
      const take = byHandle.get(a.handle);
      if (take === undefined) { problems.push(`${a.handle} ${s.date}: no accepted final take`); continue; }
      for (const p of viewProblems(take.payload)) problems.push(`${a.handle} ${s.date}: ${p}`);
      for (const p of usageProblems(take.usage, s.id, s.date)) problems.push(`${a.handle} ${s.date}: ${p}`);
      const u = take.usage;
      const model = typeof u?.model === "string" && u.model !== "" ? u.model : null;
      const tokens = num(u?.totalTokens);
      const wallMs = num(u?.wallMs);
      if (model === null) problems.push(`${a.handle} ${s.date}: the take records no model`);
      if (tokens === null) problems.push(`${a.handle} ${s.date}: the take records no tokens`);
      if (wallMs === null) problems.push(`${a.handle} ${s.date}: the take records no wall time`);
      const recheck = recheckOf(u);
      rechecks.push(recheck);
      const gate = u !== null && isObject(u.gate) ? u.gate : null;
      runs.push({ handle: a.handle, session: s.date, model, tokens, wallMs, toolCalls: num(u?.toolCalls), retries: gate !== null && typeof gate.retry === "boolean" ? (gate.retry ? 1 : 0) : null, recheck });
      const f = familyName(model);
      if (model !== null && f === null) problems.push(`${a.handle} ${s.date}: model ${model} is not in the registry, so its family is unknown`);
      if (f !== null) families.set(f, [...(families.get(f) ?? []), a.handle]);
    }
    if (rechecks.length > 0 && !rechecks.some((r) => r === "agree" || r === "differ")) problems.push(`${where}: every analyst's recheck is not_rechecked or missing`);
    for (const [f, handles] of families) if (handles.length > MAX_ANALYSTS_PER_FAMILY) problems.push(`${where}: ${handles.length} analysts ran on the ${f} family (${handles.join(", ")}); at most ${MAX_ANALYSTS_PER_FAMILY}`);

    // Judges: an on-time judgement that scores every final take, and three different families.
    const finalHandles = [...byHandle.keys()].sort();
    const judgeFamily = new Map<string, string>();
    for (const j of judges) {
      const mine = s.judgements.filter((x) => x.handle === j.handle).sort((a, b) => b.id - a.id);
      const onTime = mine.find((x) => x.onTime);
      if (onTime === undefined) { problems.push(`${j.handle} ${s.date}: ${mine.length === 0 ? "no judgement" : "no on-time judgement"}`); continue; }
      const unscored = finalHandles.filter((h) => !onTime.scored.includes(h));
      if (unscored.length > 0) problems.push(`${j.handle} ${s.date}: the judgement leaves ${unscored.join(", ")} unscored`);
      const f = familyName(onTime.model);
      if (onTime.model !== null && f === null) problems.push(`${j.handle} ${s.date}: model ${onTime.model} is not in the registry, so its family is unknown`);
      if (f !== null) {
        const other = judgeFamily.get(f);
        if (other !== undefined) problems.push(`${j.handle} ${s.date}: runs on the ${f} family, the same as ${other}; J1, J2 and Themis run on three different families`);
        else judgeFamily.set(f, j.handle);
      }
      if (newJudges.some((n) => n.handle === j.handle)) {
        if (onTime.model === null || onTime.model === "") problems.push(`${j.handle} ${s.date}: the judgement records no model`);
        if (onTime.totalTokens === null) problems.push(`${j.handle} ${s.date}: the judgement records no tokens`);
        if (onTime.wallMs === null) problems.push(`${j.handle} ${s.date}: the judgement records no wall time`);
      }
      runs.push({ handle: j.handle, session: s.date, model: onTime.model, tokens: onTime.totalTokens, wallMs: onTime.wallMs, toolCalls: onTime.toolCalls, retries: null, recheck: null });
    }

    if (s.rule !== WEIGHTED_RULE) problems.push(`${where}: the result is under ${JSON.stringify(s.rule)}, not ${WEIGHTED_RULE}`);
    for (const p of receiptProblems(s.receipt, obs.frameworkAsOf)) problems.push(`${where}: ${p}`);
  });

  // Requirement 11: each seat's tokens for each UTC day against its cap.
  for (const seat of twelve) {
    const cap = obs.credential[seat.handle]?.dailyTokenCap;
    if (cap === undefined) { problems.push(`${seat.handle}: credential.json holds no dailyTokenCap for the seat`); continue; }
    for (const d of obs.dayTokens.filter((x) => x.handle === seat.handle && sessions.some((s) => s.date === x.day))) {
      if (d.tokens > cap) problems.push(`${seat.handle} ${d.day}: recorded ${d.tokens} tokens, over its dailyTokenCap ${cap}`);
    }
  }

  const perSeat = twelve.map((s) => sizing(s.handle, runs.filter((r) => r.handle === s.handle)));
  for (const s of perSeat) if (s.largestRunTokens === null && sessions.length > 0) problems.push(`${s.handle}: no measured run, so no cap or timeout can be suggested`);
  return {
    problems,
    found: {
      sessionsAsked: asked,
      sessionsFound: sessions.length,
      sessionsPerDay: SESSIONS_PER_DAY,
      sessions: sessions.map((s) => ({ date: s.date, id: s.id, state: s.state })),
      runs: runs.filter((r) => twelve.some((t) => t.handle === r.handle)),
      perSeat,
    },
  };
}

/** The seats' own settings in credential.json: handle, model, cap and timeout, never a key or a bearer. */
function readCredentialSeats(): Record<string, CredentialSeat> {
  const home = process.env.HOME ?? "/root";
  const configured = (loadEnvFile(homeEnvFilePath(home))?.RM_CREDENTIALS ?? "").trim();
  const file = loadCredentialFile(configured !== "" ? configured : defaultCredentialPath(home));
  const out: Record<string, CredentialSeat> = {};
  for (const ns of ["agents", "judges"] as const) {
    for (const [handle, e] of Object.entries(file[ns])) {
      out[handle] = { ...(e.model === undefined ? {} : { model: e.model }), ...(e.dailyTokenCap === undefined ? {} : { dailyTokenCap: e.dailyTokenCap }), ...(e.takeTimeoutMs === undefined ? {} : { takeTimeoutMs: e.takeTimeoutMs }) };
    }
  }
  return out;
}

export default (async (ctx) => {
  const asked = sessionsAsked(ctx.args ?? []);
  const db = await ctx.db();
  const seats = (await db.query<{ id: string; handle: string; role: string }>(
    "SELECT id::text AS id, handle, role FROM swarm_members WHERE in_house AND status = 'active' ORDER BY handle",
  )).map((r): SeatRef => ({ handle: r.handle, memberId: r.id, role: r.role === "judge" ? "judge" : "analyst" }));
  const rows = await db.query<{ id: string; date: string; state: string }>(
    `SELECT s.id::text AS id, s.date::text AS date, s.state FROM swarm_sessions s
      WHERE s.subject_id = ${lit(MODEL_PORTFOLIO_SUBJECT)} AND s.state NOT IN ('scheduled', 'cancelled')
      ORDER BY s.date DESC LIMIT ${asked}`,
  );
  const sessions: SessionObs[] = [];
  for (const r of rows) {
    if (!/^[0-9a-f-]{36}$/.test(r.id)) throw new Error(`not a session id: ${r.id}`);
    const takes = (await db.query<{ handle: string; payload: unknown; usage: Record<string, unknown> | null }>(
      `SELECT DISTINCT ON (r.member_id) m.handle, r.payload, r.usage
         FROM swarm_recommendations r JOIN swarm_members m ON m.id = r.member_id
        WHERE r.session_id = ${lit(r.id)} AND r.final ORDER BY r.member_id, r.revision DESC`,
    )).map((t): TakeObs => ({ handle: t.handle, payload: t.payload, usage: t.usage }));
    const drawn = await db.query<{ id: string }>(`SELECT id::text AS id FROM swarm_session_judgements WHERE session_id = ${lit(r.id)} AND applied ORDER BY id LIMIT 1`);
    const result = await db.query<{ rule: string; candidates: string[] | null }>(
      `SELECT rule, candidate_judgement_ids::text[] AS candidates FROM swarm_session_weighted_consensus WHERE session_id = ${lit(r.id)}`,
    );
    const onTime = new Set(result[0]?.candidates ?? []);
    const scores = await db.query<{ judgement_id: string; handle: string }>(
      `SELECT sc.judgement_id::text AS judgement_id, m.handle FROM swarm_judgement_scores sc JOIN swarm_members m ON m.id = sc.member_id WHERE sc.session_id = ${lit(r.id)}`,
    );
    const judgements = (await db.query<{ id: string; handle: string; model: string | null; tokens: number | null; wall: number | null; tools: number | null }>(
      `SELECT j.id::text AS id, m.handle, j.model, j.usage_total_tokens AS tokens, j.usage_wall_ms AS wall, j.usage_tool_calls AS tools
         FROM swarm_session_judgements j JOIN swarm_members m ON m.id = j.judged_by_member_id WHERE j.session_id = ${lit(r.id)} ORDER BY j.id`,
    )).map((j): JudgementObs => ({
      id: Number(j.id), handle: j.handle, model: j.model, totalTokens: j.tokens === null ? null : Number(j.tokens), wallMs: j.wall === null ? null : Number(j.wall),
      toolCalls: j.tools === null ? null : Number(j.tools), onTime: onTime.has(j.id), scored: scores.filter((x) => x.judgement_id === j.id).map((x) => x.handle),
    }));
    const receipt = await ctx.http(`/api/swarm/sessions/${r.id}/consensus-receipt?rm-v0140-house-seats=${Date.now()}`);
    sessions.push({ id: r.id, date: r.date, state: r.state, drawnJudgementId: drawn[0] ? Number(drawn[0].id) : null, takes, judgements, rule: result[0]?.rule ?? null, receipt });
  }
  const first = sessions.map((s) => s.date).sort()[0];
  const last = sessions.map((s) => s.date).sort().at(-1);
  const dayTokens: { handle: string; day: string; tokens: number }[] = [];
  if (first !== undefined && last !== undefined) {
    const range = (col: string) => `${col} >= ${lit(first)}::date AND ${col} < ${lit(nextDay(last))}::date`;
    const takes = await db.query<{ handle: string; day: string; tokens: string }>(
      `SELECT m.handle, (r.received_at AT TIME ZONE 'UTC')::date::text AS day, coalesce(sum((r.usage->>'totalTokens')::bigint), 0)::text AS tokens
         FROM swarm_recommendations r JOIN swarm_members m ON m.id = r.member_id
        WHERE ${range("r.received_at")} AND m.in_house GROUP BY 1, 2`,
    );
    const judged = await db.query<{ handle: string; day: string; tokens: string }>(
      `SELECT m.handle, (j.created_at AT TIME ZONE 'UTC')::date::text AS day, coalesce(sum(j.usage_total_tokens), 0)::text AS tokens
         FROM swarm_session_judgements j JOIN swarm_members m ON m.id = j.judged_by_member_id
        WHERE ${range("j.created_at")} AND m.in_house GROUP BY 1, 2`,
    );
    const sum = new Map<string, number>();
    for (const x of [...takes, ...judged]) sum.set(`${x.handle}|${x.day}`, (sum.get(`${x.handle}|${x.day}`) ?? 0) + Number(x.tokens));
    for (const [k, tokens] of sum) { const [handle, day] = k.split("|") as [string, string]; dayTokens.push({ handle, day, tokens }); }
  }
  const fw = await db.query<{ asof: string }>("SELECT COALESCE(bucket_switch_date, asof)::text AS asof FROM allocation_framework WHERE id = 1");
  const obs: Observation = { seats, sessions, dayTokens, credential: readCredentialSeats(), frameworkAsOf: fw[0]?.asof ?? "1970-01-01" };
  return decide(obs, asked);
}) satisfies VersionCheck;
