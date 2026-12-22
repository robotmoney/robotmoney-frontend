import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..", "..");

test("the stale roster-cap and score-read comments are gone", () => {
  expect(readFileSync(join(root, "backend", "src", "swarm", "judge.ts"), "utf8")).not.toContain("until RM-126 made the roster 20");
  expect(readFileSync(join(root, "scripts", "agent", "participant", "egress-proxy.ts"), "utf8")).not.toContain("no score reads");
});
