// Issue 1974: every page that states the take text limit states the contract's number.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TAKE_BODY_MAX_CHARS } from "@robotmoney/contract";

const LIMIT = TAKE_BODY_MAX_CHARS.toLocaleString("en-US");
const page = (path: string) => readFileSync(join(import.meta.dir, "..", "..", "..", "frontend", "public", path), "utf8");

for (const [path, says] of [
  ["skills/swarm-onboarding/SKILL.md", `| \`body\` | Your take, up to ${LIMIT} characters`],
  ["skills/swarm-onboarding/SKILL.md", `A \`body\` over ${LIMIT} characters`],
  ["skills/house-analyst-session/SKILL.md", `it is at most ${LIMIT} characters`],
  ["views/docs/investment-swarm/api-reference.html", `<td>&le;${LIMIT} chars, optional</td>`],
  ["views/docs/investment-swarm/how-it-works.html", `The API caps <code>body</code> at ${LIMIT} characters`],
] as const) {
  test(`${path} says: ${says}`, () => {
    expect(page(path)).toContain(says);
  });
}
