// Q41-judge-stopped-submits (issue 1976), stage only, the last QA step: a house judge that is still checking at half its
// time is stopped, answers from what it read, and the API stores that answer. A real model runs. A replay of a judge's
// input proved the stop and the answer; only a real session proves the submission.
//
// HOW. It writes, so it runs on the stage target and nowhere else (`refusal`, and the UPDATE itself asks for a rehearsal
// database). It stops the analysts, so the session that opens next costs nothing, and replaces the two house judges with
// containers of the same image, settings and keys and a judge time of JUDGE_MS. The stop then comes at JUDGE_MS / 2, which
// most runs pass. It ends the open session's window; the scheduler and the API do every transition. The seat file, the
// credential file and production's settings are not touched. Every seat it stopped starts again at the end, pass or fail.
// A try that was killed could not do that, so each try first removes the stand-ins and starts the seats an earlier one left
// stopped, and lets a session that is already being judged finish.
//
// PASS: at least one of the two judges was stopped and then, in the same attempt, submitted a judgement the API stored on
// time, from the model, with a score for every final take. One is enough: a judge that finishes early is not a fault.
// INCONCLUSIVE: no judge reached the stop, and the evidence shows why for each one: it had filed before half its time, or
// it ran out of time in one model call that began before half. The step still fails, with that word first: nothing is
// wrong with the build, and nothing is proven. Run it again. Anything else with no stop is what a stop that never fires
// looks like too, so it is reported as a fault to look at.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { PARTICIPANT_KIND_LABEL, PARTICIPANT_LABEL, PARTICIPANT_NAME_LABEL } from "../../../lib/participant-compose.ts";
import { productionHostRefusal, STAGE_TARGET } from "../../stage-target-lib.ts";
import type { VersionCheck, VersionCheckContext } from "../../version-check.ts";
import { lit } from "../v0.13.0/_ledger.ts";
import { HOUSE_SEATS } from "./house-roster.ts";
import { PORTFOLIO_SUBJECT_ID } from "./house-seats.ts";

/**
 * The judge time here: the stop comes at 180 s, and the answer has the rest. In eight replays with DeepSeek the answer took
 * 16 to 149 s after the stop (2026-12-23). A run that times out is tried again until the judging deadline.
 */
export const JUDGE_MS = 360_000;
/** The final takes the session must hold before it is closed. */
export const MIN_TAKES = 3;
const TAKES_WAIT_MS = 40 * 60_000;
const STEP_WAIT_MS = 5 * 60_000;
/** The judging time and the scheduler's own minutes. */
const JUDGING_WAIT_MS = 20 * 60_000;
const POLL_MS = 5_000;

/** PURE. Why this may not run here, or null. */
export function refusal(p: { rmEnv: string | undefined; productionHost: string | undefined; instance: string; host: string | undefined }): string | null {
  if (p.rmEnv !== "stage") return `RM_ENV is ${JSON.stringify(p.rmEnv ?? null)}, not "stage"`;
  if (p.productionHost !== undefined) return p.productionHost;
  if (p.host !== undefined) return "it runs on the stage host itself and takes no --host";
  if (p.instance !== STAGE_TARGET.instance) return `--instance is ${p.instance}, not the stage target's ${STAGE_TARGET.instance}`;
  return null;
}

/** PURE. End one collecting window now, in a rehearsal database only. */
export function closeSql(id: string): string {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("not a session id");
  return `UPDATE swarm_sessions SET window_closes_at = clock_timestamp() WHERE id = '${id}' AND state = 'collecting' AND window_closes_at > clock_timestamp() AND (SELECT array_agg(kind) FROM deployment_identity) = ARRAY['rehearsal'] RETURNING id`;
}

export interface JudgeLog { readonly settled: boolean; readonly stops: number; readonly stoppedThenSubmitted: number | null; readonly outcomes: readonly string[] }

/** What a run's end may add to the age of its last event: two seconds to die, the end of its processes, and rounding. */
const END_MARGIN_S = 10;
const WRITING = "refused: model_timeout, in one model call since before half its time";

/**
 * PURE. Whether a timed-out run (harness-failure.ts) was in one model call from before half its time to its end: its last
 * event is that call's start. A step that ended after half is one the stop should have taken.
 */
export function wroteFromHalf(detail: string): boolean {
  const limit = /^no answer within (\d+) ms: /.exec(detail);
  const last = /before the end: (?:[^;]*, )?step_start (\d+) s;/.exec(detail);
  return limit !== null && last !== null && Number(last[1]) >= Number(limit[1]) / 2_000 + END_MARGIN_S;
}

/** PURE. What one judge's log says of one session. A stop counts only for the attempt it belongs to. */
export function readJudgeLog(log: string, sessionId: string): JudgeLog {
  let stopped = false;
  let stops = 0;
  let id: number | null = null;
  let settled = false;
  const outcomes: string[] = [];
  for (const line of log.split("\n")) {
    if (line.includes("[judge] checking stopped after ")) { stopped = true; stops += 1; }
    if (line.includes(`gave up on ${sessionId}`)) settled = true;
    const at = line.indexOf("] {");
    if (at < 0) continue;
    let o: { kind?: string; sessionId?: string; judgementId?: number; duplicate?: boolean; lateEvidence?: boolean; reason?: string; error?: string; detail?: string };
    try { o = JSON.parse(line.slice(at + 2)); } catch { continue; }
    if (o.sessionId !== sessionId) { stopped = false; continue; }
    const said = o.reason === "model_timeout" && wroteFromHalf(o.detail ?? "") ? WRITING : `${o.kind}${o.reason ?? o.error ? `: ${o.reason ?? o.error}` : ""}`;
    outcomes.push(`${stopped ? "stopped, then " : ""}${said}`);
    if (o.kind === "submitted") {
      settled = true;
      if (stopped && (o.judgementId ?? 0) > 0 && o.duplicate !== true && o.lateEvidence !== true) id = o.judgementId!;
    }
    stopped = false;
  }
  return { settled, stops, stoppedThenSubmitted: id, outcomes };
}

export interface JudgementRow { readonly id: number; readonly memberId: string; readonly source: string; readonly onTime: boolean; readonly scored: number; /** How long the judge's run took, as it reported it. */ readonly wallMs: number | null }

/** PURE. No judge was stopped, and for each one the evidence shows that the stop was never due. */
export function inconclusive(logs: Readonly<Record<string, JudgeLog>>, rows: readonly JudgementRow[]): boolean {
  const all = Object.entries(logs);
  const early = (handle: string): boolean => {
    const wallMs = rows.find((r) => r.memberId === HOUSE_SEATS.find((s) => s.handle === handle)?.id)?.wallMs;
    return typeof wallMs === "number" && wallMs < JUDGE_MS / 2;
  };
  return all.length > 0 && all.every(([handle, l]) => l.stops === 0 && l.outcomes.length > 0 && l.outcomes.every((o) => o === WRITING || (o === "submitted" && early(handle))));
}

/** PURE. Empty when at least one judge was stopped and its stored judgement is whole. */
export function stoppedProblems(logs: Readonly<Record<string, JudgeLog>>, rows: readonly JudgementRow[], takes: number): string[] {
  const why: string[] = [];
  for (const [handle, l] of Object.entries(logs)) {
    if (l.stoppedThenSubmitted === null) { why.push(`${handle}: ${l.outcomes.join("; ") || "no outcome"} (${l.stops} stops)`); continue; }
    const row = rows.find((r) => r.id === l.stoppedThenSubmitted && r.memberId === HOUSE_SEATS.find((s) => s.handle === handle)?.id);
    if (row === undefined) why.push(`${handle}: judgement ${l.stoppedThenSubmitted} is not stored for this session`);
    else if (row.source !== "model") why.push(`${handle}: judgement ${row.id} has source ${row.source}, not model`);
    else if (!row.onTime) why.push(`${handle}: judgement ${row.id} came after the judging deadline`);
    else if (row.scored !== takes) why.push(`${handle}: judgement ${row.id} scores ${row.scored} of ${takes} takes`);
    else return [];
  }
  if (inconclusive(logs, rows)) return ["INCONCLUSIVE: no judge reached the stop at half its time, so this run proves nothing about it and shows no fault. Run the check again", ...why];
  return ["no judge was stopped at half its time and then submitted a whole judgement", ...why];
}

interface Inspected { Config: { Image: string; Env: string[]; Cmd: string[] | null }; HostConfig: { Binds: string[] | null; Memory: number; MemorySwap: number; OomScoreAdj: number }; NetworkSettings: { Networks: Record<string, unknown> }; Image: string }

/** PURE. The stand-in's `docker run` argv and environment. Values go through the environment, so no key is on a command line. */
export function standIn(name: string, c: Inspected): { argv: string[]; env: Record<string, string> } {
  const env = Object.fromEntries(c.Config.Env.map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
  env.RM_JUDGE_TIMEOUT_MS = String(JUDGE_MS);
  const networks = Object.keys(c.NetworkSettings.Networks);
  if (networks.length !== 1) throw new Error(`${name}: the judge is on ${networks.length} networks, not one`);
  // PATH would also change which docker runs; the image brings its own.
  delete env.PATH;
  const argv = ["run", "-d", "--name", name, "--network", networks[0]!, "--memory", String(c.HostConfig.Memory), "--memory-swap", String(c.HostConfig.MemorySwap), "--oom-score-adj", String(c.HostConfig.OomScoreAdj),
    ...(c.HostConfig.Binds ?? []).flatMap((b) => ["-v", b]), ...Object.keys(env).flatMap((k) => ["-e", k]), c.Image, ...(c.Config.Cmd ?? [])];
  return { argv, env };
}

const JUDGES = HOUSE_SEATS.filter((s) => s.role === "judge").map((s) => s.handle);

export default (async (ctx) => {
  const no = refusal({ rmEnv: process.env.RM_ENV, productionHost: productionHostRefusal(existsSync), instance: ctx.instance, host: ctx.host });
  if (no !== null) throw new Error(`REFUSE: ${no}`);
  const docker = (args: readonly string[]): string => {
    const r = ctx.docker(args);
    if (r.code !== 0) throw new Error(`docker ${args.slice(0, 2).join(" ")} failed: ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout.trim();
  };
  const [key, value] = STAGE_TARGET.label.split("=") as [string, string];
  if (docker(["inspect", "-f", `{{index .Config.Labels "${key}"}}`, STAGE_TARGET.pgContainer]) !== value) throw new Error(`REFUSE: ${STAGE_TARGET.pgContainer} is not the stage target's database`);

  const project = ctx.project();
  const seats = docker(["ps", "-a", "--filter", `label=com.docker.compose.project=${project}`, "--filter", `label=${PARTICIPANT_LABEL}=1`,
    "--format", `{{.Names}}\t{{.State}}\t{{.Label "${PARTICIPANT_KIND_LABEL}"}}\t{{.Label "${PARTICIPANT_NAME_LABEL}"}}`]).split("\n").filter(Boolean).map((l) => {
    const [name, state, kind, handle] = l.split("\t") as [string, string, string, string];
    return { name, state, kind, handle };
  });
  const judges = JUDGES.map((handle) => {
    const c = seats.find((s) => s.kind === "judge" && s.handle === handle);
    if (c === undefined) throw new Error(`${handle} has no judge container`);
    return { handle, own: c.name, name: `rm-stage-stopped-judge-${handle}` };
  });
  const scheduler = docker(["ps", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=com.docker.compose.service=system-scheduler", "--format", "{{.Names}}"]);

  // What a killed try left: its stand-ins hold the judges' harness slots, and the seats it stopped are still down.
  for (const j of judges) ctx.docker(["rm", "-f", j.name]);
  const down = seats.filter((s) => s.state !== "running" && s.state !== "restarting").map((s) => s.name);
  if (down.length > 0) docker(["start", ...down]);
  // A judge takes one session at a time: an older one would use up the stand-ins' time.
  await until("a session already being judged to finish", JUDGING_WAIT_MS, async () =>
    Number((await read<{ n: number }>(ctx, "SELECT count(*)::int AS n FROM swarm_sessions WHERE state = 'judging'"))[0]?.n ?? 0) === 0 ? true : null);

  const session = await until("the open session to hold enough final takes", TAKES_WAIT_MS, async () => {
    const s = (await read<{ id: string; takes: number }>(ctx, `SELECT s.id::text AS id, (SELECT count(DISTINCT r.member_id) FROM swarm_recommendations r WHERE r.session_id = s.id AND r.final)::int AS takes
      FROM swarm_sessions s WHERE s.subject_id = ${lit(PORTFOLIO_SUBJECT_ID)} AND s.state = 'collecting' AND s.window_closes_at > clock_timestamp()`))[0];
    return s !== undefined && Number(s.takes) >= MIN_TAKES ? s : null;
  });

  const logs: Record<string, JudgeLog> = {};
  const analysts = seats.filter((s) => s.kind === "agent").map((s) => s.name);
  let restartFailed: string | null = null;
  try {
    if (analysts.length > 0) docker(["stop", "-t", "5", ...analysts]);
    for (const j of judges) {
      const { argv, env } = standIn(j.name, (JSON.parse(docker(["inspect", j.own])) as Inspected[])[0]!);
      docker(["stop", "-t", "5", j.own]);
      const r = spawnSync("docker", argv, { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env } });
      if (r.status !== 0) throw new Error(`${j.handle}: its stand-in did not start: ${(r.stderr ?? "").trim().slice(0, 300)}`);
    }
    if (docker(["exec", STAGE_TARGET.pgContainer, "psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-U", STAGE_TARGET.superuser, "-d", STAGE_TARGET.database, "-c", closeSql(session.id)]) !== session.id) {
      throw new Error(`session ${session.id} was not closed: it is no longer collecting, or the database is no rehearsal`);
    }
    // Its rebuild acts at once on an instant that has passed (clock.ts).
    docker(["restart", "-t", "5", scheduler]);
    const deadlineMs = await until("the session to be judged", STEP_WAIT_MS, async () => {
      const s = (await read<{ ms: number | null }>(ctx, `SELECT (extract(epoch FROM judging_deadline_at) * 1000)::float8 AS ms FROM swarm_sessions WHERE id = ${lit(session.id)} AND state = 'judging'`))[0];
      return s?.ms == null ? null : Number(s.ms);
    });
    for (;;) {
      for (const j of judges) {
        const r = ctx.docker(["logs", j.name]);
        logs[j.handle] = readJudgeLog(`${r.stdout}\n${r.stderr}`, session.id);
      }
      if (Object.values(logs).every((l) => l.settled) || Date.now() > deadlineMs) break;
      await Bun.sleep(POLL_MS);
    }
  } finally {
    for (const j of judges) ctx.docker(["rm", "-f", j.name]);
    const r = ctx.docker(["start", ...judges.map((j) => j.own), ...analysts]);
    if (r.code !== 0) restartFailed = `not every seat started again: ${r.stderr.trim().slice(0, 300)}`;
    if (restartFailed !== null) console.error(`[judge-stopped-submits] ${restartFailed}`);
  }
  const takes = Number((await read<{ n: number }>(ctx, `SELECT count(DISTINCT member_id)::int AS n FROM swarm_recommendations WHERE session_id = ${lit(session.id)} AND final`))[0]?.n ?? 0);
  const rows = (await read<JudgementRow>(ctx, `SELECT j.id::int AS id, j.judged_by_member_id::text AS "memberId", j.source, j.created_at <= s.judging_deadline_at AS "onTime",
      (SELECT count(*) FROM swarm_judgement_scores c WHERE c.judgement_id = j.id)::int AS scored, j.usage_wall_ms AS "wallMs"
    FROM swarm_session_judgements j JOIN swarm_sessions s ON s.id = j.session_id WHERE j.session_id = ${lit(session.id)}`)).map((r) => ({ ...r, id: Number(r.id), scored: Number(r.scored), wallMs: r.wallMs === null ? null : Number(r.wallMs) }));
  return { found: { session: session.id, takes, judgeMs: JUDGE_MS, judges: logs, judgements: rows, inconclusive: inconclusive(logs, rows), leftByAnEarlierTry: down },
    problems: [...stoppedProblems(logs, rows, takes), ...(restartFailed === null ? [] : [restartFailed])] };
}) satisfies VersionCheck;

async function read<T>(ctx: VersionCheckContext, sql: string): Promise<T[]> {
  return (await (await ctx.db()).query<T & Record<string, unknown>>(sql)) as T[];
}

/** Poll until `ready` answers something other than null. */
async function until<T>(what: string, waitMs: number, ready: () => Promise<T | null>): Promise<T> {
  const end = Date.now() + waitMs;
  for (;;) {
    const got = await ready();
    if (got !== null) return got;
    if (Date.now() > end) throw new Error(`waited ${Math.round(waitMs / 1000)} s for ${what}`);
    await Bun.sleep(POLL_MS);
  }
}
