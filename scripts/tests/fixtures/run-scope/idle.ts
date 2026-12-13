// A test file the run-scope tests start as a child `bun test` (issue 1868).
// Not named *.test.ts, so `bun test scripts/tests` never collects it.
// RM_FIXTURE_IDLE_MS: how long the one test waits (default 0), so a parent can
// signal the run while it is up. It prints its TMPDIR, which the run scope set.
import { test } from "bun:test";
import { tmpdir } from "node:os";

test("idle", async () => {
  console.log(`FIXTURE_TMPDIR=${tmpdir()}`);
  await Bun.sleep(Number(process.env.RM_FIXTURE_IDLE_MS ?? "0"));
}, 600_000);
