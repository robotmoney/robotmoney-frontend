// The api's boot receipt sweep reports its result in one line with the word "refused" (issue 1976, found by the v0.14.0
// stage run 20261223T122425Z). With none refused and none left it is a success and must not fail the log gate.
// RED CONTROLS: a refused session, a session left over, the line of one refusal and a failed sweep all still fail.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, inventory, inventoryVerdict, validateRules } from "../../lib/gate/log-inventory.ts";

const read = (path: string) => readFileSync(join(import.meta.dir, "../../..", path), "utf8");
const rules = validateRules(JSON.parse(read("scripts/lib/gate/log-classifications.json")));
const API = "rm_smoke_stack_75e6ee6b55-api-1";
const line = (written: number, refused: number, left: number) => `receipt sweep: ${written} receipt(s) written, ${refused} still refused, ${left} session(s) left for the next boot`;
const groupsOf = (text: string, source = API) => classify(inventory(source, [{ ts: null, text }]), rules);
const failures = (text: string, source?: string) => (["baseline", "post-release"] as const).map((mode) => inventoryVerdict(groupsOf(text, source), mode, "v0.14.0").failures.length);

test("the fixture is the line the sweep logs", () => {
  const source = read("backend/src/swarm/receipt-backfill.ts");
  for (const part of ["`receipt sweep: ${result.healed.length} receipt(s) written, ${result.refused.length} still refused, `", "`${result.remaining} session(s) left for the next boot`"]) expect(source).toContain(part);
});

test("a sweep that refused none and left none passes, whatever it wrote", () => {
  for (const written of [0, 6, 120]) {
    expect(groupsOf(line(written, 0, 0)).map((g) => g.rule?.id)).toEqual(["expected-receipt-sweep-complete"]);
    expect(failures(line(written, 0, 0))).toEqual([0, 0]);
  }
});

test("RED CONTROL: a refused or left-over session, one refusal's own line, a failed sweep and another container fail", () => {
  for (const bad of [line(6, 1, 0), line(6, 10, 0), line(6, 0, 1), line(6, 0, 20), "receipt sweep: session ef458289-2d59-4dd7-9f9b-2649bd996245 still refused: receipt_invalid", "receipt sweep failed: connection refused"]) expect(failures(bad)).toEqual([1, 1]);
  expect(failures(line(6, 0, 0), "rm_smoke_stack_75e6ee6b55-worker-analytics-1")).toEqual([1, 1]);
});
