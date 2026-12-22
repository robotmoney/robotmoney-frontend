// Q38-api-contract/C26-api-contract (release spec issue 1912): the running api speaks this release's contract.
// `GET /api/version` names it as `api` and the image's build commit as `commit`. Read-only: one GET through the public
// origin.
//
// WHAT IT REQUIRES:
//   - /api/version answers 200 with JSON;
//   - `api` is the version contract/package.json carries in this checkout, which the step runs at the release commit;
//   - when the step passes --commit, `commit` is that release commit (the image is this release's, not v0.13.2's).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { VersionCheck } from "../../version-check.ts";
import { jsonOf } from "../v0.13.0/_ledger.ts";

/** The contract version of the checkout this file sits in. */
export function expectedContract(root: string = join(import.meta.dir, "..", "..", "..", "..")): string {
  return (JSON.parse(readFileSync(join(root, "contract", "package.json"), "utf8")) as { version: string }).version;
}

/** PURE. Why the answer is not this release's api; empty when it is. */
export function apiContractProblems(res: { status: number; text: string }, expected: string, commit: string | undefined): { problems: string[]; api: string | null; commit: string | null } {
  if (res.status !== 200) return { problems: [`GET /api/version answered ${res.status}, not 200`], api: null, commit: null };
  const body = jsonOf<{ api?: unknown; commit?: unknown }>(res.text);
  if (body === null) return { problems: ["GET /api/version is not JSON"], api: null, commit: null };
  const api = typeof body.api === "string" ? body.api : null;
  const got = typeof body.commit === "string" ? body.commit : null;
  const problems: string[] = [];
  if (api !== expected) problems.push(`/api/version reports api ${api ?? "(absent)"}, this release's contract is ${expected}`);
  if (commit !== undefined && got !== commit) problems.push(`/api/version reports commit ${got ?? "(null)"}, not the release commit ${commit}`);
  return { problems, api, commit: got };
}

export default (async (ctx) => {
  const expected = expectedContract();
  const { problems, api, commit } = apiContractProblems(await ctx.http(`/api/version?rm-v0140-contract=${Date.now()}`), expected, ctx.commit);
  return { found: { api, commit, expected }, problems };
}) satisfies VersionCheck;
