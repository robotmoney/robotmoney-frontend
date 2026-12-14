// The e2e-web suite's standing [object Object] guard stays wired (tracking issue 1860; owner rule 2026-12-13:
// `[object Object]` is always an error). Every spec e2e-web runs (liveSpecs(), scripts/smoke-ci-checks.ts --check
// browser) takes `test` from frontend/test/browser/no-object-object.ts, whose auto fixture checks every page the
// spec visits, so a new live spec, or one that goes back to @playwright/test's bare `test`, is refused here.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { liveSpecs, SPEC_DIR } from "../../web-client/static-specs.ts";

describe("every e2e-web spec runs under the [object Object] guard", () => {
  const specs = liveSpecs();
  test("e2e-web runs live specs", () => {
    expect(specs.length).toBeGreaterThanOrEqual(6);
  });
  for (const spec of specs) {
    test(`${spec}.spec.ts takes test and expect from ./no-object-object.ts`, () => {
      const src = readFileSync(join(SPEC_DIR, `${spec}.spec.ts`), "utf8");
      expect(src).toMatch(/^import \{ expect, test \} from "\.\/no-object-object\.ts";$/m);
      expect(src).not.toMatch(/import \{[^}]*\btest\b[^}]*\} from "@playwright\/test"/);
    });
  }
  test("the guard is an auto fixture that checks after every goto and when the test ends", () => {
    const src = readFileSync(join(SPEC_DIR, "no-object-object.ts"), "utf8");
    expect(src).toContain('export const OBJECT_OBJECT = "[object Object]";');
    expect(src).toContain("{ auto: true }");
    expect(src).toContain("page.goto = ");
    expect(src).toContain("new MutationObserver(");
    expect(src.match(/await expectNoObjectObject\(page\);/g)?.length).toBe(3);
  });
});
