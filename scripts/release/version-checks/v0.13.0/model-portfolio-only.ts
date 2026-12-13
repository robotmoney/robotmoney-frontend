// Q42-model-portfolio-only/C30-model-portfolio-only (PR 1848, issue 1830, migration 0141; with PR 1855, issue 1831, and
// PR 1859, issue 1838, migration 0144; tracking issue 1860): only the model portfolio convenes. 0141 sets
// robotmoney-vault, robotmoney-treasury and woon inactive, so none opens a session after the migrate; PR 1855 serves
// the model portfolio's own next session (`subjectNextSessionAt` on GET /api/swarm/sessions?subject=); 0144 rewrites
// the model portfolio's operator notes. Read-only: schema_migrations, swarm_subjects and swarm_sessions as
// rm_readonly, and one GET through the public origin.
//
// WHAT IT REQUIRES:
//   - the ledger records 0141_only_model_portfolio_convenes and 0144_model_portfolio_operator_notes;
//   - each of the three retired subjects that exists is not active, and robotmoney-allocation is active;
//   - no session of a retired subject was generated after 0141 was applied;
//   - robotmoney-allocation's structural_notes are 0144's four notes;
//   - GET /api/swarm/sessions?subject=robotmoney-allocation answers 200 with subjectNextSessionAt present, equal to the
//     earliest window close of that subject's collecting sessions (null when none collects).
import type { VersionCheck } from "../../version-check.ts";
import { type Db, jsonOf, ledgerHas, ledgerProblems, lit, readLedger } from "./_ledger.ts";

export const MIGRATION = "0141_only_model_portfolio_convenes.sql";
export const NOTES_MIGRATION = "0144_model_portfolio_operator_notes.sql";
export const PORTFOLIO_SUBJECT = "robotmoney-allocation";
export const RETIRED = ["robotmoney-vault", "robotmoney-treasury", "woon"] as const;
/** 0144's notes, verbatim. */
export const OPERATOR_NOTES = [
  "no portfolio to scrape: the subject is the model portfolio's target weights in force across four sleeves: risk-off assets, crypto, US equities and gold",
  "the swarm reviews whether the weights in force still fit the regime; never treat a target as right because it is the target",
  "a view covers the sleeve mix: how the four sleeves should split, read against the regime, the research and market conditions",
  "the brief carries the weights in force and the regime; a view that moves a sleeve says what it reads that the targets do not",
] as const;

export interface PortfolioRead {
  readonly ledger: readonly string[];
  /** Subject id to status, for the four subjects that exist. */
  readonly statuses: Readonly<Record<string, string>>;
  /** Sessions of a retired subject generated after 0141 was applied: "<subject> <session id>". */
  readonly lateSessions: readonly string[];
  readonly notes: unknown;
  /** The earliest window close of the model portfolio's collecting sessions, ISO, or null. */
  readonly nextClose: string | null;
}

/** PURE. Why only the model portfolio does not convene, or its notes and next session are not this release's; empty when they are. */
export function portfolioProblems(r: PortfolioRead, sessions: { status: number; text: string }): string[] {
  const out = ledgerProblems(r.ledger, [MIGRATION, NOTES_MIGRATION]);
  for (const id of RETIRED) if (r.statuses[id] === "active") out.push(`${id} is still active: 0141 retires it`);
  if (r.statuses[PORTFOLIO_SUBJECT] !== "active") out.push(`${PORTFOLIO_SUBJECT} is ${r.statuses[PORTFOLIO_SUBJECT] ?? "absent"}, not active`);
  for (const s of r.lateSessions) out.push(`a retired subject opened a session after 0141: ${s}`);
  if (JSON.stringify(r.notes) !== JSON.stringify(OPERATOR_NOTES)) out.push(`${PORTFOLIO_SUBJECT}'s structural_notes are not 0144's four notes: ${JSON.stringify(r.notes)}`);
  const where = `GET /api/swarm/sessions?subject=${PORTFOLIO_SUBJECT}`;
  const body = sessions.status === 200 ? jsonOf<Record<string, unknown>>(sessions.text) : null;
  if (sessions.status !== 200) out.push(`${where} answered ${sessions.status}, not 200`);
  else if (body === null) out.push(`${where} is not JSON`);
  else if (!("subjectNextSessionAt" in body)) out.push(`${where} carries no subjectNextSessionAt: the api is older than PR 1855`);
  else {
    const got = body.subjectNextSessionAt;
    const same = got === null ? r.nextClose === null : typeof got === "string" && r.nextClose !== null && Date.parse(got) === Date.parse(r.nextClose);
    if (!same) out.push(`${where} reports subjectNextSessionAt ${JSON.stringify(got)}, the earliest collecting window of ${PORTFOLIO_SUBJECT} closes at ${r.nextClose ?? "(none)"}`);
  }
  return out;
}

export async function readPortfolio(db: Db): Promise<PortfolioRead> {
  const ledger = await readLedger(db);
  const ids = [PORTFOLIO_SUBJECT, ...RETIRED].map(lit).join(", ");
  const subjects = await db.query<{ id: string; status: string; notes: unknown }>(`SELECT id, status, structural_notes AS notes FROM swarm_subjects WHERE id IN (${ids})`);
  const statuses = Object.fromEntries(subjects.map((s) => [s.id, s.status]));
  const name = ledgerHas(ledger, MIGRATION) ? (ledger.includes(MIGRATION) ? MIGRATION : MIGRATION.replace(/\.sql$/, "")) : null;
  const late = name === null ? [] : await db.query<{ subject: string; id: string }>(
    `SELECT s.subject_id AS subject, s.id::text AS id FROM swarm_sessions s
      WHERE s.subject_id IN (${RETIRED.map(lit).join(", ")})
        AND s.generated_at > (SELECT applied_at FROM schema_migrations WHERE name = ${lit(name)})
      ORDER BY s.generated_at`,
  );
  const [next] = await db.query<{ at: string | null }>(
    `SELECT to_char(min(window_closes_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at FROM swarm_sessions
      WHERE subject_id = ${lit(PORTFOLIO_SUBJECT)} AND state = 'collecting' AND window_closes_at IS NOT NULL`,
  );
  return { ledger, statuses, lateSessions: late.map((l) => `${l.subject} ${l.id}`), notes: subjects.find((s) => s.id === PORTFOLIO_SUBJECT)?.notes ?? null, nextClose: next?.at ?? null };
}

export default (async (ctx) => {
  const read = await readPortfolio(await ctx.db());
  const sessions = await ctx.http(`/api/swarm/sessions?subject=${PORTFOLIO_SUBJECT}&limit=1&rm-v0130-portfolio=${Date.now()}`);
  return { found: { recorded: read.ledger.filter((m) => m.startsWith("0141") || m.startsWith("0144")), statuses: read.statuses, lateSessions: read.lateSessions, nextClose: read.nextClose, sessionsStatus: sessions.status }, problems: portfolioProblems(read, sessions) };
}) satisfies VersionCheck;
