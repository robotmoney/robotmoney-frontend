// Q40-targets-in-force/C28-targets-in-force (PR 1874, issue 1812; tracking issue 1878): the targets in force have a
// daily performance series from 4 Nov, with the S&P 500 and T-bills beside it. GET
// /api/swarm/subjects/robotmoney-allocation/track-record (recomputed at read time, backend/src/analytics/report/
// track-record.ts) now also serves `rebalanceFrequency` "daily", `targetsInForce` (the targets in force as a paper
// portfolio, moving to each applied target change from the day it takes effect) and `benchmarks` {sp500, tbills}, each
// held from 100 on the start over the same days (contract 0.5.26). Read-only: one GET through the public origin.
//
// WHAT IT REQUIRES:
//   - the route answers 200 with JSON, start 2026-11-04 and rebalanceFrequency "daily";
//   - targetsInForce: asof the track record's asof, one value per calendar day from start to asof, the first near 100
//     (one day's return from it, as the paper portfolios), each figure a number or null where the contract allows it,
//     turnover and rebalances numbers >= 0, window returns {oneMonth, threeMonths, sinceStart} each a number or null,
//     and targets whose first entry is dated start, each later one on or after the one before and on or before asof, every
//     weight set a sleeve-to-fraction map;
//   - benchmarks.sp500 and benchmarks.tbills: the same days as targetsInForce, the first value near 100, and window returns.
import type { VersionCheck } from "../../version-check.ts";
import { isObject, ISO_DAY, jsonOf } from "./_lib.ts";

export const SUBJECT = "robotmoney-allocation";
export const START = "2026-11-04";
export const BENCHMARKS = ["sp500", "tbills"] as const;
export const WHERE = `GET /api/swarm/subjects/${SUBJECT}/track-record`;

const nextDay = (d: string): string => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const numOrNull = (v: unknown): boolean => v === null || (typeof v === "number" && Number.isFinite(v));

/** PURE. Why a served series is not one value per calendar day from `start` to `asof`, the first near 100; empty when it is. */
export function seriesProblems(name: string, values: unknown, start: string, asof: string): string[] {
  if (!Array.isArray(values) || values.length === 0) return [`${name} serves no values`];
  const out: string[] = [];
  const first = values[0];
  // The series opens the day before start on the targets in force, so start's value is 100 moved by one day's return.
  if (!isObject(first) || first.date !== start || typeof first.value !== "number" || !(Math.abs(first.value - 100) <= 10)) out.push(`${name} does not start near 100 on ${start}: ${JSON.stringify(first)}`);
  for (let i = 1; i < values.length; i++) {
    const a = values[i - 1], b = values[i];
    if (!isObject(a) || !isObject(b) || typeof b.date !== "string" || typeof b.value !== "number" || !Number.isFinite(b.value)) { out.push(`${name}: value ${i} is not {date, value}`); break; }
    if (b.date !== nextDay(String(a.date))) { out.push(`${name}: ${String(b.date)} does not follow ${String(a.date)}: one value per calendar day`); break; }
  }
  const last = values.at(-1);
  if (isObject(last) && last.date !== asof) out.push(`${name}'s last value is ${String(last.date)}, not the asof ${asof}`);
  return out;
}

/** PURE. Why window returns are not {oneMonth, threeMonths, sinceStart}, each a number or null; empty when they are. */
export function returnsProblems(name: string, r: unknown): string[] {
  if (!isObject(r)) return [`${name} serves no window returns`];
  return (["oneMonth", "threeMonths", "sinceStart"] as const).filter((k) => !(k in r) || !numOrNull(r[k])).map((k) => `${name}'s returns.${k} is ${JSON.stringify(r[k])}, not a number or null`);
}

/** PURE. Why the track record does not serve PR 1874's targets in force and benchmarks; empty when it does. */
export function targetsInForceProblems(res: { status: number; text: string }): string[] {
  if (res.status !== 200) return [`${WHERE} answered ${res.status}, not 200`];
  const b = jsonOf<Record<string, unknown>>(res.text);
  if (b === null) return [`${WHERE} is not JSON`];
  const out: string[] = [];
  if (b.start !== START) out.push(`${WHERE} starts ${JSON.stringify(b.start)}, not ${START}`);
  if (b.rebalanceFrequency !== "daily") out.push(`${WHERE} names rebalanceFrequency ${JSON.stringify(b.rebalanceFrequency)}, not "daily": the api is older than PR 1874`);
  const asof = typeof b.asof === "string" && ISO_DAY.test(b.asof) ? b.asof : null;
  if (asof === null) out.push(`${WHERE} names asof ${JSON.stringify(b.asof)}, not a day`);

  const t = b.targetsInForce;
  if (!isObject(t)) out.push(`${WHERE} serves no targetsInForce: the api is older than PR 1874`);
  else if (asof !== null) {
    if (t.asof !== asof) out.push(`targetsInForce's asof ${JSON.stringify(t.asof)} is not the track record's ${asof}`);
    out.push(...seriesProblems("targetsInForce", t.values, START, asof));
    for (const k of ["cumulativeReturn", "annualisedVolatility", "maxDrawdown", "sharpe"] as const) if (!numOrNull(t[k])) out.push(`targetsInForce's ${k} is ${JSON.stringify(t[k])}, not a number or null`);
    if (!(t.maxDrawdown === null || (typeof t.maxDrawdown === "number" && t.maxDrawdown <= 0))) out.push(`targetsInForce's maxDrawdown is ${JSON.stringify(t.maxDrawdown)}, not 0 or below`);
    for (const k of ["turnover", "rebalances"] as const) if (!(typeof t[k] === "number" && (t[k] as number) >= 0)) out.push(`targetsInForce's ${k} is ${JSON.stringify(t[k])}, not a number >= 0`);
    out.push(...returnsProblems("targetsInForce", t.returns));
    const targets = Array.isArray(t.targets) ? (t.targets as unknown[]) : [];
    if (targets.length === 0 || !isObject(targets[0]) || targets[0].date !== START) out.push(`targetsInForce's targets do not start on ${START}`);
    for (let i = 0; i < targets.length; i++) {
      const x = targets[i];
      if (!isObject(x) || typeof x.date !== "string" || !ISO_DAY.test(x.date) || !isObject(x.weights) || Object.values(x.weights).some((w) => typeof w !== "number" || !Number.isFinite(w))) { out.push(`targetsInForce's target ${i} is not {date, weights}`); continue; }
      const prev = targets[i - 1];
      if (i > 0 && isObject(prev) && x.date < String(prev.date)) out.push(`targetsInForce's target ${x.date} comes before ${String(prev.date)}`);
      if (x.date > asof) out.push(`targetsInForce's target ${x.date} is after the asof ${asof}`);
    }
  }

  const benches = b.benchmarks;
  if (!isObject(benches)) out.push(`${WHERE} serves no benchmarks: the api is older than PR 1874`);
  else if (asof !== null) {
    for (const k of BENCHMARKS) {
      const x = benches[k];
      if (!isObject(x)) { out.push(`${WHERE} serves no benchmarks.${k}`); continue; }
      out.push(...seriesProblems(`benchmarks.${k}`, x.values, START, asof));
      out.push(...returnsProblems(`benchmarks.${k}`, x.returns));
    }
  }
  return out;
}

export default (async (ctx) => {
  const res = await ctx.http(`/api/swarm/subjects/${SUBJECT}/track-record?rm-v0131-tif=${Date.now()}`);
  const b = jsonOf<{ asof?: unknown; rebalanceFrequency?: unknown; targetsInForce?: { values?: unknown[]; targets?: unknown[] }; benchmarks?: Record<string, { values?: unknown[] }> }>(res.text);
  return {
    found: {
      status: res.status, asof: b?.asof ?? null, rebalanceFrequency: b?.rebalanceFrequency ?? null,
      targetsInForce: b?.targetsInForce ? { values: b.targetsInForce.values?.length ?? 0, targets: b.targetsInForce.targets?.length ?? 0 } : null,
      benchmarks: b?.benchmarks ? Object.fromEntries(Object.entries(b.benchmarks).map(([k, v]) => [k, v?.values?.length ?? 0])) : null,
    },
    problems: targetsInForceProblems(res),
  };
}) satisfies VersionCheck;
