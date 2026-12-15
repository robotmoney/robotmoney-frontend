// Q38-api-contract/C26-api-contract (tracking issue 1860): the running api speaks this release's contract. From v0.12.0
// (0.5.15) the range moves contract/package.json to 0.5.25: the allocation changes record (PR 1841), the vault feed's
// whole-share price and holdings (PR 1845), the holdings disclosure (PR 1849), the vault rebalances route (PR 1852),
// the vault history route (PR 1854), the paper track record (PR 1857), each coin's liquidityUsd (PR 1871) and the fields
// beside them. `GET /api/version` names that number as `api` (backend/src/ops/api-version.ts) and the image's build
// commit as `commit`. Read-only: one GET through the public origin.
//
// WHAT IT REQUIRES:
//   - /api/version answers 200 with JSON;
//   - `api` is exactly EXPECTED_CONTRACT (contract/package.json at the release commit; the unit test holds them equal);
//   - when the step passes --commit, `commit` is that release commit (the image is this release's, not v0.12.0's).
import type { VersionCheck } from "../../version-check.ts";
import { jsonOf } from "./_ledger.ts";

/** The contract version this release ships (contract/package.json at the release commit). */
export const EXPECTED_CONTRACT = "0.5.25";

/** PURE. Why the answer is not this release's api; empty when it is. */
export function apiContractProblems(res: { status: number; text: string }, commit: string | undefined): { problems: string[]; api: string | null; commit: string | null } {
  if (res.status !== 200) return { problems: [`GET /api/version answered ${res.status}, not 200`], api: null, commit: null };
  const body = jsonOf<{ api?: unknown; commit?: unknown }>(res.text);
  if (body === null) return { problems: ["GET /api/version is not JSON"], api: null, commit: null };
  const api = typeof body.api === "string" ? body.api : null;
  const got = typeof body.commit === "string" ? body.commit : null;
  const problems: string[] = [];
  if (api !== EXPECTED_CONTRACT) problems.push(`/api/version reports api ${api ?? "(absent)"}, this release's contract is ${EXPECTED_CONTRACT}`);
  if (commit !== undefined && got !== commit) problems.push(`/api/version reports commit ${got ?? "(null)"}, not the release commit ${commit}`);
  return { problems, api, commit: got };
}

export default (async (ctx) => {
  const res = await ctx.http(`/api/version?rm-v0130-contract=${Date.now()}`);
  const { problems, api, commit } = apiContractProblems(res, ctx.commit);
  return { found: { status: res.status, api, commit, expected: EXPECTED_CONTRACT }, problems };
}) satisfies VersionCheck;
