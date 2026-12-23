// The standing soak check R8.h compares a session's quorum with the session's OWN frozen roster (issue 1976). The
// v0.14.0 stage run seated ten analysts while a session was open: it published with a quorum of 9 and the check, which
// counted the active analysts, failed at 19. Runs the check's real SQL on the ephemeral Postgres from tests/preload.ts.
import { expect, test } from "bun:test";
import { quorumSql } from "../../scripts/lib/gate/standing.ts";
import { sql } from "../src/db/client.ts";
import { generateKeyPair } from "../src/lib/signing.ts";
import * as admin from "../src/swarm/admin.ts";
import * as ic from "../src/swarm/domain.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";
import { activeSubject } from "./support/epoch-fixtures.ts";

useCleanDatabasePerTest(import.meta.file);

async function analyst(name: string): Promise<string> {
  const { publicKeyB64 } = await generateKeyPair();
  const added = await admin.addMemberAdmin({ name, publicKey: publicKeyB64 });
  if (added.status !== 201) throw new Error(JSON.stringify(added));
  return (added as any).member.id;
}
const activeNow = async (): Promise<number> => (await sql`SELECT count(*)::int AS n FROM swarm_members WHERE status = 'active' AND role = 'member'`)[0]!.n;
const badQuorum = async (): Promise<{ published: number; bad: number }> => {
  const [r] = await sql.unsafe(quorumSql("2000-01-01T00:00:00Z", await activeNow())) as { published: number; bad_quorum: number }[];
  return { published: r!.published, bad: r!.bad_quorum };
};
const publish = (id: string, active: number | null) =>
  sql`UPDATE swarm_sessions SET state = 'published', published_at = now(), swarm_recommendation = ${JSON.stringify(active === null ? {} : { quorum: { active } })}::text::jsonb WHERE id = ${id}`;

test("a seat added while a session is open is not on it, and a quorum that really differs still fails", async () => {
  const before = await activeNow();
  await analyst("one");
  await analyst("two");
  const opened = await ic.openEpoch(await activeSubject("subj", 3600));
  if (!opened.ok) throw new Error(JSON.stringify(opened));
  const own = before + 2;
  await analyst("late");
  expect(await activeNow()).toBe(own + 1);

  await publish(opened.sessionId, own);
  expect(await badQuorum()).toEqual({ published: 1, bad: 0 });
  // Red controls: the count of today's analysts, one seat too few, and no quorum at all.
  for (const wrong of [own + 1, own - 1, null]) {
    await publish(opened.sessionId, wrong);
    expect(await badQuorum()).toEqual({ published: 1, bad: 1 });
  }
  // A judge frozen into the roster is no analyst, so a quorum that counts it fails.
  await sql`UPDATE swarm_members SET role = 'judge' WHERE name = 'two'`;
  await publish(opened.sessionId, own);
  expect(await badQuorum()).toEqual({ published: 1, bad: 1 });
});
