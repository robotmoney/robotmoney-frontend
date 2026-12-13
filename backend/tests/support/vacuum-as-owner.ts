// VACUUM ANALYZE for a plan test (issue 1690), and a check that it worked.
//
// An index-only scan is costed, and runs, as one only where the visibility map
// marks the heap pages all-visible. The test cluster commits asynchronously
// (tests/preload.ts), and VACUUM does not mark a page all-visible while its
// rows' commit records may still be unflushed, so a VACUUM straight after a
// seed leaves the map empty and the plan test proves nothing. This flushes
// the WAL with one synchronous commit, waits a moment, then runs VACUUM
// ANALYZE as rm_owner (the tables' owner) on the file's own database. It
// returns the share of each table's pages the map covers (1 = all), which the
// caller asserts.
//
// One VACUUM can still leave pages unmarked: a page VACUUM cannot take a
// cleanup lock on is skipped, and a concurrent autovacuum or autoanalyze
// snapshot holds the xmin horizon back past the seed. Both are timing, and a
// CI shard once hit one (PR 1864, run 49077427211). So the tables the map
// does not yet cover are vacuumed again, a second apart, until it covers them
// all or the deadline passes. The caller still asserts the final shares.
import postgres from "postgres";

/** How long the helper keeps vacuuming tables the visibility map does not yet cover. */
const deadlineMs = 60_000;

export async function vacuumAnalyzeAsOwner(...tables: readonly string[]): Promise<{ table: string; allVisible: number }[]> {
  const db = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  try {
    await db.unsafe("SET ROLE rm_owner");
    // The test cluster commits asynchronously (tests/preload.ts), and VACUUM
    // does not mark a page all-visible while its rows' commit records may be
    // unflushed. A synchronous commit flushes the WAL up to here, and the pause
    // lets the inserts' commits age past the vacuum's cutoff.
    await db.unsafe("SET synchronous_commit = on");
    await db.unsafe("SELECT txid_current()");
    await db.unsafe("SELECT pg_sleep(1)");
    const deadline = Date.now() + deadlineMs;
    let pending: readonly string[] = tables;
    for (;;) {
      for (const table of pending) await db.unsafe(`VACUUM ANALYZE ${table}`);
      const rows = await db<{ table: string; allVisible: number }[]>`
        SELECT relname AS table, CASE WHEN relpages = 0 THEN 1 ELSE relallvisible::float8 / relpages END AS "allVisible"
          FROM pg_class WHERE relname = ANY(${[...tables]}) ORDER BY 1`;
      pending = rows.filter((r) => r.allVisible !== 1).map((r) => r.table);
      if (pending.length === 0 || Date.now() >= deadline) return [...rows];
      await db.unsafe("SELECT pg_sleep(1)");
    }
  } finally {
    await db.end({ timeout: 5 });
  }
}
