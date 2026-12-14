// A child `bun test` that boots a real stack through smoke-boot-harness and
// then waits to be signalled (scripts/tests/integration/test-run-cleanup.test.ts,
// issue 1868). Not named *.test.ts, so no suite collects it. It prints the
// compose project, and never tears down itself: the run scope's signal
// teardown is what is under test.
import { test } from "bun:test";
import { harness, spawnBoot } from "../../integration/smoke-boot-harness.ts";

test("boot, then wait for a signal", async () => {
  const h = harness("cleanup");
  console.log(`FIXTURE_PROJECT=${h.project}`);
  spawnBoot(h);
  await Bun.sleep(1_500_000);
}, 1_800_000);
