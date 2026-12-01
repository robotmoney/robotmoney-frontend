import { test, expect } from "bun:test";
import { sql } from "../src/db/client.ts";
import {
  aggregateSession,
  buildRegimeSummary,
  closeWindow,
  ensureSubject,
  openSession,
  publishBrief,
  registerMember,
  submitRecommendation,
} from "../src/swarm/domain.ts";
import { canonicalizeSubmission } from "@robotmoney/contract";
import { generateKeyPair, signMessage } from "../src/lib/signing.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";

useCleanDatabasePerTest(import.meta.file);

const rid = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;

test("buildRegimeSummary(endDate) selects the snapshot row matching endDate even when a newer row exists", async () => {
  // Scenario described in issue #962:
  // On 2026-09-10, composite is 0.6045.
  // On 2026-09-11, a newer row is inserted with composite 0.5978.
  // buildRegimeSummary("2026-09-10") must select the 2026-09-10 row, not 2026-09-11.
  await sql`
    INSERT INTO regime_snapshots (date, composite, composite_percentile, regime, macro_percentile, onchain_percentile, factor_percentile, version)
    VALUES
      ('2026-09-08', 0.5500, 0.50, 'neutral', 0.52, 0.48, 0.51, 'v5'),
      ('2026-09-09', 0.5800, 0.56, 'neutral', 0.55, 0.53, 0.54, 'v5'),
      ('2026-09-10', 0.6045, 0.62, 'neutral', 0.60, 0.58, 0.61, 'v5'),
      ('2026-09-11', 0.5978, 0.59, 'neutral', 0.57, 0.56, 0.58, 'v5'),
      ('2026-09-12', 0.7200, 0.75, 'risk_on', 0.71, 0.70, 0.73, 'v5')
  `;

  const summary = await buildRegimeSummary("2026-09-10");

  // Latest selected snapshot matches 2026-09-10. Issue 1798: a v5 row's stored
  // cell is the composite's rank, served as composite_rank.
  expect(summary.composite_rank).toBe(0.6045);
  // Issue 1660: the swarm is served the composite, never its percentile.
  expect(summary.composite_percentile).toBeNull();
  expect(summary.regime).toBe("neutral");
  expect(summary.macro_percentile).toBe(0.60);
  expect(summary.onchain_percentile).toBe(0.58);
  expect(summary.factor_percentile).toBe(0.61);

  // Trailing history contains only points on or before endDate (<= 2026-09-10)
  expect(summary.history.length).toBe(3);
  const dates = summary.history.map((h) => h.date);
  expect(dates).toEqual(["2026-09-08", "2026-09-09", "2026-09-10"]);

  const lastPoint = summary.history[summary.history.length - 1];
  expect(lastPoint.date).toBe("2026-09-10");
  expect(lastPoint.composite_rank).toBe(0.6045);
  expect(lastPoint.composite_percentile).toBeNull();
  expect(lastPoint.regime).toBe("neutral");
  // Every history point, not just the last, carries a null percentile and the snapshot's own composite and regime.
  expect(summary.history.map((h) => h.composite_percentile)).toEqual([null, null, null]);
  expect(summary.history.map((h) => h.composite_rank)).toEqual([0.55, 0.58, 0.6045]);
  expect(summary.history.map((h) => h.regime)).toEqual(["neutral", "neutral", "neutral"]);

  // Newer dates are excluded
  expect(dates).not.toContain("2026-09-11");
  expect(dates).not.toContain("2026-09-12");
});

test("publishBrief and session summary agree on the regime row when newer snapshot is added after brief publish", async () => {
  // 1. Initial state at brief publish time: latest regime snapshot is 2026-09-10
  await sql`
    INSERT INTO regime_snapshots (date, composite, composite_percentile, regime, version)
    VALUES ('2026-09-10', 0.6045, 0.62, 'neutral', 'v5')
  `;

  const subjectId = rid("subj");
  await ensureSubject(subjectId, "Agreement Subject");

  // Create session dated 2026-09-10 via convened_at (date is a generated column)
  const sessionRow = (
    await sql`
      INSERT INTO swarm_sessions (subject_id, subject_name, state, convened_at)
      VALUES (${subjectId}, 'Agreement Subject', 'scheduled', '2026-09-10T12:00:00Z')
      RETURNING id, date, subject_id, state
    `
  )[0];
  const sessionId = sessionRow.id;

  await publishBrief(sessionId, 60);
  const briefRow = (await sql`SELECT body FROM swarm_briefs WHERE session_id = ${sessionId}`)[0];
  const briefRegime = (briefRow.body as any)?.regime;
  expect(Number(briefRegime.composite_rank)).toBe(0.6045); // a v5 row's stored cell is its rank (issue 1798)

  // 2. Later, before aggregation, a newer snapshot for 2026-09-11 is inserted
  await sql`
    INSERT INTO regime_snapshots (date, composite, composite_percentile, regime, version)
    VALUES ('2026-09-11', 0.5978, 0.59, 'neutral', 'v5')
  `;

  // Submit a recommendation so session can aggregate
  const memberId = rid("mem");
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const reg = await registerMember({ memberId, name: memberId, publicKey: publicKeyB64 });
  const token = (reg as any).token;

  const sub = {
    memberId,
    date: "2026-09-10",
    subjectId,
    nonce: rid("n"),
    stance: "neutral",
    confidence: 0.7,
    body: "take body",
  };
  const sig = await signMessage(canonicalizeSubmission(sub), privateKey);
  await submitRecommendation(token, { ...sub, signature: sig });

  await closeWindow(sessionId);
  await aggregateSession(sessionId);

  // 3. Verify session regimeSummary matches the brief (0.6045), NOT the newer snapshot (0.5978)
  const sessionAfter = (await sql`SELECT regime_summary FROM swarm_sessions WHERE id = ${sessionId}`)[0];
  const rs = sessionAfter.regime_summary;

  expect(rs).toBeTruthy();
  expect(rs.composite_rank).toBe(0.6045);
  expect(rs.composite_rank).toBe(Number(briefRegime.composite_rank));
  expect(rs.history[rs.history.length - 1].date).toBe("2026-09-10");
  expect(rs.history[rs.history.length - 1].composite_rank).toBe(0.6045);
});

// Issue 1798: a v5 row stores the composite's rank. The session summary serves
// the composite as the 1/n mean of the row's panel indices and the stored cell
// as composite_rank (the 2026-11-30 stage row), and a missing label falls back
// to the rank, the series the label is cut on.
test("buildRegimeSummary serves a v5 row's panel mean as composite and its stored rank as composite_rank", async () => {
  await sql`
    INSERT INTO regime_snapshots (date, composite, regime, macro_index, onchain_index, factor_index, version)
    VALUES
      ('2026-11-29', 0.5, NULL, 0.1, 0.2, 0.3, 'v5'),
      ('2026-11-30', 0.018465909090909092, 'risk_off', 0.33213364572366744, 0.29613291189648355, 0.3326220106105975, 'v5')
  `;
  const summary = await buildRegimeSummary("2026-11-30");
  expect(summary.composite).toBe(0.3203);
  expect(summary.composite_rank).toBe(0.0185);
  expect(summary.regime).toBe("risk_off");
  const [first, last] = summary.history;
  expect(last).toMatchObject({ date: "2026-11-30", composite: 0.3203, composite_rank: 0.0185, regime: "risk_off" });
  // No label stored: classified on the rank 0.5 (neutral), never on the mean 0.2 (risk_off).
  expect(first).toMatchObject({ date: "2026-11-29", composite: 0.2, composite_rank: 0.5, regime: "neutral" });
});
