// Q43-connect-timeout-log/C31-connect-timeout-log (PR 1879, issue 1872; tracking issue 1878): a postgres connect timeout
// the api answers with 503 names the driver's code on its log headline, so the log gate can classify it. On v0.12.0 the
// headline was `api error (503 <path>):` followed by bun's source excerpt of the driver, which no rule matched (the v0.13.0
// preflight's P08-log-baseline finding, production 2026-12-13T07:10:44Z). PR 1879 makes dbFailureLogPrefix name the code
// (`api error (503 <path>) CONNECT_TIMEOUT:`, backend/src/api/db-failure.ts) and adds the gate rule
// expected-api-db-connect-timeout-503. A real connect timeout cannot be forced on a target, so this step asks the
// running api's own code: it runs dbFailureLogPrefix inside the api container with an error that carries the driver's
// code, and classifies the headline it returns with this checkout's gate rules. The import opens no database connection
// (the driver connects on its first query) and nothing is written. Read-only: `docker exec` of `bun -e` in the api
// container, on the target host.
//
// WHAT IT REQUIRES:
//   - exactly one api container, in which the probe prints its JSON;
//   - the headline for a CONNECT_TIMEOUT answered with 503 is exactly `api error (503 <path>) CONNECT_TIMEOUT:`;
//   - a handler bug (no driver code, 500) keeps the old `api error (500 <path>):` prefix;
//   - this checkout's log-classifications.json classifies that headline, followed by bun's source excerpt, with
//     expected-api-db-connect-timeout-503 (class expected), and leaves the old source-excerpt headline unclassified.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, inventory, validateRules } from "../../../lib/gate/log-inventory.ts";
import type { VersionCheck } from "../../version-check.ts";
import { apiContainer, isObject, jsonOf } from "./_lib.ts";

export const PATH = "/api/swarm/participants/pending";
export const RULE = "expected-api-db-connect-timeout-503";
/** The first line of bun's source excerpt that followed the headline on production (issue 1872). */
export const EXCERPT = "260 |     chunk = nextWriteTimer = null";
export const WANT_TIMEOUT = `api error (503 ${PATH}) CONNECT_TIMEOUT:`;
export const WANT_BUG = `api error (500 ${PATH}):`;

/** The script `bun -e` runs in the api container (WORKDIR /app holds backend/). */
export const PROBE = [
  `import { dbFailureLogPrefix } from "/app/src/api/db-failure.ts";`,
  `const timeout = Object.assign(new Error("write CONNECT_TIMEOUT db:25060"), { code: "CONNECT_TIMEOUT" });`,
  `console.log(JSON.stringify({ timeout: dbFailureLogPrefix(503, ${JSON.stringify(PATH)}, timeout), bug: dbFailureLogPrefix(500, ${JSON.stringify(PATH)}, new Error("boom")) }));`,
].join("\n");

const rules = () => validateRules(JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "lib", "gate", "log-classifications.json"), "utf8")));

/** PURE given the rules. The rule id (or null) that classifies one api headline line. */
export function ruleOf(line: string, rs = rules()): string | null {
  const groups = classify(inventory("rm_smoke_stack_check-api-1", [{ ts: null, text: line }]), rs);
  const g = groups.find((x) => x.sample.startsWith("api error")) ?? groups[0];
  return g?.rule?.id ?? null;
}

/** PURE. Why the api's prefixes and the gate do not name and classify a connect timeout; empty when they do. */
export function prefixProblems(probe: { code: number; stdout: string; stderr: string } | null): string[] {
  if (probe === null) return ["there is not exactly one api container, so its code cannot be asked"];
  const line = probe.stdout.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
  const got = jsonOf<{ timeout?: unknown; bug?: unknown }>(line);
  if (probe.code !== 0 || !isObject(got)) return [`the probe in the api container exited ${probe.code} without its JSON: ${(probe.stderr || probe.stdout).trim().slice(0, 300)}`];
  const out: string[] = [];
  if (got.timeout !== WANT_TIMEOUT) out.push(`the api logs a 503 connect timeout as ${JSON.stringify(got.timeout)}, not ${JSON.stringify(WANT_TIMEOUT)}: the api is older than PR 1879`);
  if (got.bug !== WANT_BUG) out.push(`the api logs a 500 handler bug as ${JSON.stringify(got.bug)}, not ${JSON.stringify(WANT_BUG)}`);
  if (typeof got.timeout === "string") {
    const rule = ruleOf(`${got.timeout} ${EXCERPT}`);
    if (rule !== RULE) out.push(`the gate classifies the served headline with ${rule ?? "no rule"}, not ${RULE}`);
  }
  const old = ruleOf(`api error (503 ${PATH}): ${EXCERPT}`);
  if (old === RULE) out.push(`the gate classifies the old source-excerpt headline with ${RULE}, which must hold only to the code`);
  return out;
}

export default (async (ctx) => {
  const id = apiContainer(ctx);
  const probe = id === null ? null : ctx.docker(["exec", id, "bun", "-e", PROBE]);
  return {
    found: { api: id, exit: probe?.code ?? null, output: probe?.stdout.trim().split("\n").at(-1) ?? null },
    problems: prefixProblems(probe),
  };
}) satisfies VersionCheck;
