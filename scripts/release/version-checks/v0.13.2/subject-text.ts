// Q40-subject-text/C28-subject-text (PR 1901, issue 1897, migration 0148; tracking issue 1906): the model portfolio
// subject's thesis_blurb and homepage describe today's swarm. 0148 sets them on `robotmoney-allocation` (compat:
// additive, idempotent; D66: a production data change ships as a migration). Briefs already written keep the text they
// were handed. Read-only: the ledger and swarm_subjects as rm_readonly.
//
// WHAT IT REQUIRES:
//   - the ledger records 0148_model_portfolio_subject_text;
//   - swarm_subjects `robotmoney-allocation` has exactly the blurb and homepage the migration writes (a database with no such row fails: production has it).
import type { VersionCheck } from "../../version-check.ts";
import { type Db, ledgerProblems, readLedger } from "./_lib.ts";

export const MIGRATION = "0148_model_portfolio_subject_text.sql";
export const BLURB = "The model portfolio's target weights in force across four sleeves: risk-off assets, crypto, US equities and gold. The swarm reviews whether those weights still fit the regime.";
export const HOMEPAGE = "https://robotmoney.network/model-portfolio";
export interface SubjectRead { readonly ledger: readonly string[]; readonly subject: { blurb: string | null; homepage: string | null } | null }

/** PURE. Why the subject text is not 0148's; empty when it is. */
export function subjectProblems(r: SubjectRead): string[] {
  const out = ledgerProblems(r.ledger, [MIGRATION]);
  if (r.subject === null) return [...out, "swarm_subjects has no robotmoney-allocation row"];
  if (r.subject.blurb !== BLURB) out.push(`robotmoney-allocation thesis_blurb is ${JSON.stringify(r.subject.blurb)}, not 0148's text`);
  if (r.subject.homepage !== HOMEPAGE) out.push(`robotmoney-allocation homepage is ${JSON.stringify(r.subject.homepage)}, not ${HOMEPAGE}`);
  return out;
}

export async function readSubject(db: Db): Promise<SubjectRead> {
  const ledger = await readLedger(db);
  const rows = await db.query<{ blurb: string | null; homepage: string | null }>(`SELECT thesis_blurb AS blurb, homepage FROM swarm_subjects WHERE id = 'robotmoney-allocation'`);
  return { ledger, subject: rows[0] ?? null };
}

export default (async (ctx) => {
  const r = await readSubject(await ctx.db());
  return { found: { recorded: r.ledger.filter((m) => m.startsWith("0148")), subject: r.subject }, problems: subjectProblems(r) };
}) satisfies VersionCheck;
