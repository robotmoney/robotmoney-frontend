// Q42-archive-record-build/C30-archive-record-build (PR 1881, issue 1877; tracking issue 1878): the public archive's
// record build no longer hits the public read's 5 s statement timeout after an api start. At the v0.13.0 production
// cutover the api logged `[public-archive] backup 2026-12-14T000000Z: the record build failed: canceling statement due
// to statement timeout` three times while C23 to C25 read the archive, about 4 minutes after the rolling boot. The
// analytics_vintage_members chain step read a day's members three times; PR 1881 reads them once, and a failed build
// now names the table and the statement (backend/src/analytics/store/public-archive-store.ts recordFor). The gate rule
// known-public-archive-record-build-statement-timeout (fixedIn 0.13.1) fails the log verdicts if the new line appears.
//
// This step runs after the archive and SDK checks (Q35 to Q37, C23 to C25), the reads that start the first record
// builds after the api start, as on production. Read-only: `docker logs` of the api container, on the target host.
//
// WHAT IT REQUIRES:
//   - exactly one api container, whose log since its start is readable;
//   - no line of that log reports a failed record build (`[public-archive] backup <id>: the record build failed`), in
//     the v0.13.0 shape or in PR 1881's (which names the table and statement).
import type { VersionCheck } from "../../version-check.ts";
import { apiContainer, apiStartedAt } from "./_lib.ts";

export const FAILED_BUILD = /\[public-archive\] backup \S+: the record build failed:/;

/** PURE. The log's failed record build lines, in order. */
export function failedBuildLines(log: string): string[] {
  return log.split("\n").filter((l) => FAILED_BUILD.test(l));
}

/** PURE. Why the api log shows a failed record build since the api started; empty when it does not. */
export function buildProblems(log: { code: number; text: string } | null): string[] {
  if (log === null) return ["there is not exactly one api container, so its log cannot be read"];
  if (log.code !== 0) return [`docker logs of the api container exited ${log.code}`];
  return failedBuildLines(log.text).map((l) => `the api logged a failed public-archive record build since it started: ${l.trim().slice(0, 300)}`);
}

export default (async (ctx) => {
  const id = apiContainer(ctx);
  const startedAt = id === null ? null : apiStartedAt(ctx, id);
  const r = id === null ? null : ctx.docker(["logs", "--timestamps", id]);
  const log = r === null ? null : { code: r.code, text: `${r.stdout}\n${r.stderr}` };
  return {
    found: { api: id, apiStartedAt: startedAt, lines: log === null ? null : log.text.split("\n").length, failedBuilds: log === null ? null : failedBuildLines(log.text).length },
    problems: buildProblems(log),
  };
}) satisfies VersionCheck;
