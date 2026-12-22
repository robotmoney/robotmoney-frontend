// Issue 1911: the release gates (scripts/prod-gate.ts, scripts/twin-gate.ts) read
// which subjects should convene from `swarm_subjects`, through one shared query.
// Production after migration 0141 has one active subject and three retired ones.
import { expect, test } from "bun:test";
import { CONVENING_SUBJECTS_SQL, toConveningSubject, type ConveningSubjectRaw } from "../../scripts/lib/gate/subjects.ts";
import { sql } from "../src/db/client.ts";
import { useCleanDatabase } from "./support/clean-db.ts";

useCleanDatabase(import.meta.file);

// The gates run the text through `sql.unsafe` too (scripts/lib/gate/io.ts dbQuery).
const read = async () => (await sql.unsafe<ConveningSubjectRaw[]>(CONVENING_SUBJECTS_SQL)).map(toConveningSubject);

test("the shared query returns the active subject alone, with its durations and a last publish older than the window", async () => {
  await sql`UPDATE swarm_subjects SET status = 'inactive'`;
  expect(await read()).toEqual([]);

  for (const [id, status] of [["robotmoney-allocation", "active"], ["robotmoney-treasury", "inactive"], ["robotmoney-vault", "inactive"], ["woon", "inactive"]] as const) {
    await sql`INSERT INTO swarm_subjects (id, name, status, epoch_duration_seconds, judging_duration_seconds)
              VALUES (${id}, ${id}, ${status}, 86400, 900)
              ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, epoch_duration_seconds = 86400, judging_duration_seconds = 900`;
  }
  expect(await read()).toEqual([{ id: "robotmoney-allocation", epochSeconds: 86_400, judgingSeconds: 900, lastPublishedAtMs: null }]);

  // Two publishes, both before a 24 h window; a newer cancelled and an open session; a retired subject's newer publish.
  const now = Date.now();
  const ago = (h: number) => new Date(now - h * 3_600_000);
  await sql`INSERT INTO swarm_sessions (subject_id, state, convened_at, published_at) VALUES
    ('robotmoney-allocation', 'published', ${ago(73)}, ${ago(49)}),
    ('robotmoney-allocation', 'published', ${ago(49)}, ${ago(25)}),
    ('robotmoney-allocation', 'cancelled', ${ago(26)}, ${ago(2)}),
    ('robotmoney-allocation', 'collecting', ${ago(25)}, NULL),
    ('woon', 'published', ${ago(25)}, ${ago(1)})`;
  expect(await read()).toEqual([{ id: "robotmoney-allocation", epochSeconds: 86_400, judgingSeconds: 900, lastPublishedAtMs: now - 25 * 3_600_000 }]);

  // twin:accelerate shortens the epoch on the same row.
  await sql`UPDATE swarm_subjects SET epoch_duration_seconds = 900, judging_duration_seconds = 60 WHERE id = 'robotmoney-allocation'`;
  expect(await read()).toMatchObject([{ epochSeconds: 900, judgingSeconds: 60 }]);
});
