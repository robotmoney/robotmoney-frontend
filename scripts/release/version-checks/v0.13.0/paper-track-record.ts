// Q46-paper-track-record/C34-paper-track-record (PR 1857, issue 1772; tracking issue 1860): a paper track record for the
// targets in force and for the swarm average. GET /api/swarm/subjects/robotmoney-allocation/track-record serves the
// model portfolio's two daily paper portfolios, each from 100 on 2026-11-04, recomputed at read time
// (backend/src/analytics/report/track-record.ts); every other subject answers 404. Read-only: two GETs through the
// public origin.
//
// WHAT IT REQUIRES:
//   - the model portfolio's route answers 200 with subjectId robotmoney-allocation, start 2026-11-04, methodVersion
//     track-record-v1, base 100 and an asof day on or after start;
//   - portfolios are exactly swarm-average and swarm-average-on-update, each with one value per calendar day from start
//     to its asof, the first near 100 (one day's return from it), a maxDrawdown of 0 or below (or null), and targets whose first entry has no session;
//   - another subject's route (robotmoney-vault) answers 404.
import type { VersionCheck } from "../../version-check.ts";
import { isObject, ISO_DAY, jsonOf } from "./_ledger.ts";

export const SUBJECT = "robotmoney-allocation";
export const OTHER_SUBJECT = "robotmoney-vault";
export const START = "2026-11-04";
export const METHOD = "track-record-v1";
export const PORTFOLIOS = ["swarm-average", "swarm-average-on-update"] as const;

const nextDay = (d: string): string => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** PURE. Why one served paper portfolio is not a daily series from 100 on `start`; empty when it is. */
export function portfolioProblems(p: Record<string, unknown>, start: string, base: number): string[] {
  const id = String(p.id);
  const out: string[] = [];
  const values = Array.isArray(p.values) ? (p.values as unknown[]) : null;
  if (values === null || values.length === 0) return [`portfolio ${id} serves no values`];
  const first = values[0];
  // The series opens the day before start on the targets in force, so start's value is 100 moved by one day's return
  // (packages/analyst-sdk/src/analyze/track-record.ts trackRecordSeries): within 10% of the base, not exactly it.
  if (!isObject(first) || first.date !== start || typeof first.value !== "number" || !(Math.abs(first.value - base) <= base * 0.1)) out.push(`portfolio ${id} does not start near ${base} on ${start}: ${JSON.stringify(first)}`);
  for (let i = 1; i < values.length; i++) {
    const a = values[i - 1], b = values[i];
    if (!isObject(a) || !isObject(b) || typeof b.date !== "string" || typeof b.value !== "number" || !Number.isFinite(b.value)) { out.push(`portfolio ${id}: value ${i} is not {date, value}`); break; }
    if (b.date !== nextDay(String(a.date))) { out.push(`portfolio ${id}: ${String(b.date)} does not follow ${String(a.date)}: one value per calendar day`); break; }
  }
  const last = values.at(-1);
  if (isObject(last) && last.date !== p.asof) out.push(`portfolio ${id}'s last value is ${String(last.date)}, its asof ${String(p.asof)}`);
  if (!(p.maxDrawdown === null || (typeof p.maxDrawdown === "number" && p.maxDrawdown <= 0))) out.push(`portfolio ${id}'s maxDrawdown is ${JSON.stringify(p.maxDrawdown)}, not 0 or below`);
  const targets = Array.isArray(p.targets) ? (p.targets as unknown[]) : [];
  if (targets.length === 0 || !isObject(targets[0]) || targets[0].sessionId !== null) out.push(`portfolio ${id}'s targets do not start with the targets in force (sessionId null)`);
  return out;
}

/** PURE. Why the track record route is not PR 1857's; empty when it is. */
export function trackRecordProblems(res: { status: number; text: string }, other: { status: number }): string[] {
  const where = `GET /api/swarm/subjects/${SUBJECT}/track-record`;
  const out: string[] = [];
  if (other.status !== 404) out.push(`GET /api/swarm/subjects/${OTHER_SUBJECT}/track-record answered ${other.status}, not 404: only ${SUBJECT} has a track record`);
  if (res.status !== 200) return [`${where} answered ${res.status}, not 200`, ...out];
  const b = jsonOf<Record<string, unknown>>(res.text);
  if (b === null) return [`${where} is not JSON`, ...out];
  if (b.subjectId !== SUBJECT) out.push(`${where} names subject ${JSON.stringify(b.subjectId)}`);
  if (b.start !== START) out.push(`${where} starts ${JSON.stringify(b.start)}, not ${START}`);
  if (b.methodVersion !== METHOD) out.push(`${where} names method ${JSON.stringify(b.methodVersion)}, not ${METHOD}`);
  if (b.base !== 100) out.push(`${where} names base ${JSON.stringify(b.base)}, not 100`);
  if (typeof b.asof !== "string" || !ISO_DAY.test(b.asof) || b.asof < START) out.push(`${where} names asof ${JSON.stringify(b.asof)}, not a day on or after ${START}`);
  const portfolios = Array.isArray(b.portfolios) ? (b.portfolios as unknown[]).filter(isObject) : [];
  const ids = portfolios.map((p) => String(p.id));
  if (ids.join(",") !== PORTFOLIOS.join(",")) out.push(`${where} serves portfolios ${ids.join(", ") || "none"}, not ${PORTFOLIOS.join(", ")}`);
  for (const p of portfolios) out.push(...portfolioProblems(p, START, 100));
  return out;
}

export default (async (ctx) => {
  const t = Date.now();
  const res = await ctx.http(`/api/swarm/subjects/${SUBJECT}/track-record?rm-v0130-track=${t}`);
  const other = await ctx.http(`/api/swarm/subjects/${OTHER_SUBJECT}/track-record?rm-v0130-track=${t}`);
  const b = jsonOf<{ asof?: unknown; portfolios?: { id?: unknown; values?: unknown[] }[] }>(res.text);
  return {
    found: { status: res.status, otherStatus: other.status, asof: b?.asof ?? null, portfolios: (b?.portfolios ?? []).map((p) => ({ id: p.id, values: p.values?.length ?? 0 })) },
    problems: trackRecordProblems(res, other),
  };
}) satisfies VersionCheck;
