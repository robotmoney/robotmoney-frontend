// INVARIANT #1 — the Investment Swarm decision pipeline produces decisions,
// and INVARIANT #2 — the published allocation vector is recomputable from the
// published takes.
//
// These two are one leg because #2 is meaningless without #1: a vector that
// recomputes from an empty take set proves nothing, and a pipeline that runs
// without a checkable output is the thing D42 exists to rule out.
//
// EVERYTHING HERE IS HTTP AND READ-ONLY, on purpose. The check reads the same
// payloads the site serves, so it asserts what a reader actually sees rather
// than what the database happens to hold behind a projection — the principle
// smoke-e2e-assert.ts already follows ("the subject list is derived from the
// sessions feed exactly as swarm.js derives it"). It also means this leg is
// safe against production and needs no database credential, which is what lets
// the same code run in CI, in the stage rehearsal, and at cutover.
//
// WHY #2 IS THE CHECK THAT MATTERS. D42: the allocation vector stays on
// `meanTakeWeights()` and the judge authors no number, so that ANYONE HOLDING
// THE TAKE SET CAN RECOMPUTE THE VECTOR THEMSELVES. Until now nothing
// exercised that claim anywhere — a judge regression, an aggregation bug, or a
// tampered stored vector would pass every check the release runs. This leg
// recomputes with an INDEPENDENT implementation
// (../recompute-weights.ts, held to the real derivation by
// scripts/tests/unit/verify-recompute-weights.test.ts) rather than importing
// the function under test.
import { ROUTES, path as routePath } from "@robotmoney/contract";
import type { VerifyContext, VerifyLeg } from "../harness.ts";
import { recomputeMeanTakeWeights, diffWeightVectors } from "../recompute-weights.ts";

/** Starvation guard (#101): a single wedged worker lane publishes one session
 *  and stops. Two is the smallest count that distinguishes "it ran" from "it
 *  ran once" — the same constant smoke-live-smoke.ts guards on. */
const MIN_PUBLISHED_SESSIONS = 2;

/** How many published sessions to recompute. Bounded because the leg runs at
 *  cutover against a feed with hundreds of rows and each one is a fetch; the
 *  newest are the ones a regression would have touched. */
const RECOMPUTE_DEPTH = 5;
/** How far back the published-only listing looks for a session that carries a
 *  vector; the API caps a page at 100. */
const PUBLISHED_LOOKBACK = 100;

/** A session may sit in `collecting` for its window; past the window plus this
 *  grace it is wedged, not waiting. */
const COLLECTING_GRACE_MS = 60 * 60 * 1000;

interface SessionRow {
  id: string;
  date: string;
  subjectId: string;
  state: string;
  windowClosesAt: string | null;
  publishedAt: string | null;
  swarmRecommendation: {
    type?: string;
    weights?: { bucket: string; weight: number }[];
    /** Set when the session was held below its minimum (issue 1805). */
    held?: { submitted: number; minimum: number } | null;
  } | null;
  /** Served on a published session's detail (issue 1839). */
  scoring?: { noPortfolio?: boolean; held?: boolean } | null;
}

type ServedTake = { weights?: { bucket: string; weight: number }[] | null };

/**
 * How `swarm:lifecycle-complete` reads a published session that carries no
 * weights (issue 1939). A `position_actions` session never has a vector. A
 * `bucket_weights` one with no weighted take on file is an empty epoch. One
 * with weighted takes on file is legitimate only when it was held below its
 * minimum (issue 1805) or no scoring judge had a portfolio (issue 1922).
 * Anything else is the partial row the check exists to catch.
 */
export type NoWeightsVerdict =
  | { kind: "not-weighted" }
  | { kind: "empty-epoch" }
  | { kind: "held" }
  | { kind: "no-portfolio" }
  | { kind: "incomplete"; message: string };

export function classifyNoWeightsSession(
  session: Pick<SessionRow, "id" | "swarmRecommendation" | "scoring">,
  takes: ServedTake[],
): NoWeightsVerdict {
  if (session.swarmRecommendation?.type !== "bucket_weights") return { kind: "not-weighted" };
  const weighted = takes.filter((t) => (t.weights?.length ?? 0) > 0);
  if (weighted.length === 0) return { kind: "empty-epoch" };
  if (session.swarmRecommendation.held || session.scoring?.held === true) return { kind: "held" };
  if (session.scoring?.noPortfolio === true) return { kind: "no-portfolio" };
  return {
    kind: "incomplete",
    message: `${session.id}: bucket_weights session published no weights though ${weighted.length} weighted take(s) are on file`,
  };
}
/**
 * GET /api/swarm/sessions/:id returns `{ session, takes }` — the
 * session is NOT at the top level. Reading it flat yields `undefined` for every
 * session field, which surfaces as "published but no publishedAt" for EVERY
 * row: a uniform failure across unrelated sessions, which is the signature of a
 * reader bug rather than a product one.
 */
interface SessionDetail {
  session: SessionRow;
  takes?: {
    memberId: string;
    weights?: { bucket: string; weight: number }[] | null;
    verified: boolean;
    archival?: boolean;
    revision?: number;
  }[];
}

export const swarmPipelineLeg: VerifyLeg = {
  name: "swarm",
  tier: "readonly",

  async run(ctx: VerifyContext): Promise<void> {
    const { checker } = ctx;

    // (a) The feed exists at all. Polled: right after a boot the first session
    //     may still be publishing, and a hard read here would report a product
    //     failure for a stack that simply had not finished starting.
    const feed = await ctx.until("the sessions feed to serve published sessions", async () => {
      const body = await ctx.json<{ sessions?: SessionRow[] }>(ROUTES.swarm.sessions);
      const sessions = body.sessions ?? [];
      const published = sessions.filter((s) => s.state === "published");
      return published.length >= MIN_PUBLISHED_SESSIONS ? { sessions, published } : null;
    });

    if (!feed) {
      checker.record(
        "swarm:published-sessions",
        "FAIL",
        `fewer than ${MIN_PUBLISHED_SESSIONS} published session(s) within the deadline`,
        "One published session is the #101 starvation signature: one epoch turned over and nothing after it. Sessions are timed by `system-scheduler` now (system-scheduler-spec.md §1), so check that container's /health — an unauthenticated, unsynchronized or exhausted scheduler answers 503 with the subject and the last error.",
      );
      return; // every check below reads from this feed; continuing would report noise
    }
    checker.record(
      "swarm:published-sessions",
      "PASS",
      `${feed.published.length} published of ${feed.sessions.length} session(s)`,
    );

    // (b) Nothing wedged mid-lifecycle. A session stuck in `collecting` long
    //     past its own window is the shape a stalled lane leaves behind, and it
    //     is invisible in a published-count check.
    const now = Date.now();
    const wedged = feed.sessions.filter((s) => {
      if (s.state !== "collecting" || !s.windowClosesAt) return false;
      const closes = Date.parse(s.windowClosesAt);
      return Number.isFinite(closes) && now > closes + COLLECTING_GRACE_MS;
    });
    checker.record(
      "swarm:no-wedged-sessions",
      wedged.length ? "FAIL" : "PASS",
      wedged.length
        ? wedged.map((s) => `${s.id} (${s.subjectId}) still collecting, window closed ${s.windowClosesAt}`)
        : "no session is past its collection window",
      "A session past its window that never closed means the lifecycle job that advances it did not run.",
    );

    // (c)(d) Lifecycle completeness and THE RECOMPUTE.
    //
    // Two DIFFERENT selections, deliberately. Lifecycle completeness is a
    // property of whatever published most recently, so it reads the newest
    // slice. The recompute can only run on a `bucket_weights` session — a
    // `position_actions` subject produces no vector at all — and those are not
    // necessarily the newest rows, so it filters the whole feed by type rather
    // than hoping the newest slice contains one. List rows carry the
    // recommendation rollup (issue #243), so this costs no extra fetches.
    const newest = (rows: SessionRow[]) =>
      rows.slice().sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));

    const recentRows = newest(feed.published).slice(0, RECOMPUTE_DEPTH);
    // The recompute wants sessions that PUBLISHED A VECTOR. The scheduler opens
    // the next epoch of every active subject the moment one settles
    // (system-scheduler-spec.md §3), so a subject nobody is filing on turns
    // over an empty epoch every duration, and the newest slice of the feed is
    // soon nothing but those. They carry no vector, so they are read from a
    // deeper, published-only listing rather than from the default page.
    const deeper = await ctx.json<{ sessions?: SessionRow[] }>(
      `${ROUTES.swarm.sessions}?state=published&limit=${PUBLISHED_LOOKBACK}`,
    );
    const publishedDeep = (deeper.sessions ?? []).filter((s) => s.state === "published");
    const weightRows = newest(
      publishedDeep.filter(
        (s) => s.swarmRecommendation?.type === "bucket_weights" && (s.swarmRecommendation.weights?.length ?? 0) > 0,
      ),
    ).slice(0, RECOMPUTE_DEPTH);
    // Union, so a bucket_weights session outside the newest slice still gets
    // its lifecycle checked, and the newest slice still gets recomputed if it
    // happens to carry weights.
    const recent = [...new Map([...recentRows, ...weightRows].map((r) => [r.id, r])).values()];

    const incomplete: string[] = [];
    const emptyEpochs: string[] = [];
    const heldSessions: string[] = [];
    const noPortfolio: string[] = [];
    const divergent: string[] = [];
    const unverifiable: string[] = [];
    const archivalClaims: string[] = [];
    let recomputed = 0;

    for (const row of recent) {
      let detail: SessionDetail;
      try {
        detail = await ctx.json<SessionDetail>(routePath(ROUTES.swarm.sessionById, { id: row.id }));
      } catch (e) {
        incomplete.push(`${row.id}: detail did not load — ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      const session = detail.session;
      if (!session) {
        incomplete.push(`${row.id}: detail carried no session object`);
        continue;
      }

      if (!session.publishedAt) incomplete.push(`${session.id}: state=published but no publishedAt`);
      if (!session.swarmRecommendation) {
        incomplete.push(`${session.id}: published with no swarmRecommendation`);
        continue;
      }

      // An archival take was never member-signed, so it cannot also be a
      // verified one. The two fields carry different meanings (#498) and a row
      // claiming both would make "verified" unreadable.
      for (const t of detail.takes ?? []) {
        if (t.archival === true && t.verified === true) {
          archivalClaims.push(`${session.id}/${t.memberId}: archival take also claims verified`);
        }
      }

      const published = session.swarmRecommendation.weights;
      const takes = detail.takes ?? [];
      if (!published || published.length === 0) {
        // An empty epoch, a held session and a session with no judge
        // portfolio all publish no vector legitimately (classifyNoWeightsSession).
        const verdict = classifyNoWeightsSession(session, takes);
        if (verdict.kind === "incomplete") incomplete.push(verdict.message);
        else if (verdict.kind === "empty-epoch") emptyEpochs.push(session.id);
        else if (verdict.kind === "held") heldSessions.push(session.id);
        else if (verdict.kind === "no-portfolio") noPortfolio.push(session.id);
        continue;
      }

      if (takes.length === 0) {
        unverifiable.push(`${session.id}: published a vector but serves no takes — the claim cannot be checked by anyone`);
        continue;
      }

      // The DTO exposes a take's weights at `take.weights`; the derivation
      // reads the row shape `take.payload.weights`. Map, don't re-derive.
      const mine = recomputeMeanTakeWeights(takes.map((t) => ({ payload: { weights: t.weights ?? undefined } })));
      if (!mine) {
        unverifiable.push(`${session.id}: no take carries usable weights, yet a vector was published`);
        continue;
      }
      const problems = diffWeightVectors(published, mine);
      recomputed++;
      if (problems.length) divergent.push(...problems.map((p) => `${session.id}: ${p}`));
    }

    checker.record(
      "swarm:lifecycle-complete",
      incomplete.length ? "FAIL" : "PASS",
      incomplete.length
        ? incomplete
        : `${recent.length} newest published session(s) carry a complete recommendation` +
          (emptyEpochs.length ? ` (${emptyEpochs.length} of them an empty epoch: no weighted take filed, no vector published)` : "") +
          (heldSessions.length ? ` (${heldSessions.length} held below its minimum)` : "") +
          (noPortfolio.length ? ` (${noPortfolio.length} with no judge portfolio)` : ""),
      "A published session missing its recommendation or publish timestamp means the aggregate/publish step wrote a partial row.",
    );

    checker.record(
      "swarm:takes-served",
      unverifiable.length ? "FAIL" : "PASS",
      unverifiable.length ? unverifiable : `every recomputed session serves the take set its vector came from`,
      "D42's guarantee is that a reader can recompute the vector. A published vector whose takes are not served is unfalsifiable by construction.",
    );

    checker.record(
      "swarm:archival-semantics",
      archivalClaims.length ? "FAIL" : "PASS",
      archivalClaims.length ? archivalClaims : "no archival take claims signature verification",
    );

    // THE CHECK. Everything above is precondition.
    checker.record(
      "swarm:vector-recomputable",
      divergent.length ? "FAIL" : recomputed === 0 ? "WARN" : "PASS",
      divergent.length
        ? divergent
        : recomputed === 0
          ? [
              "NOT A PASS: no published bucket_weights session was available to recompute.",
              `feed carried ${feed.published.length} published session(s), ${weightRows.length} of them bucket_weights.`,
              "Expected on a database whose history predates 0051 (the migration that repairs robotmoney-vault/robotmoney-allocation back to bucket_weights after a smoke fixture clobbered them to position_actions). Until a bucket_weights session publishes, D42's recomputability claim has nothing to verify here.",
            ]
          : `${recomputed} published vector(s) recompute exactly from their takes`,
      // Remediation is only read for WARN/FAIL, and the two carry DIFFERENT
      // causes: a divergence is a defect to chase, while "nothing to recompute"
      // is a coverage gap to wait out. Printing the divergence text for the
      // empty case would send an operator hunting a bug that is not there.
      divergent.length
        ? "The published vector does not equal the mean of its own published takes. Either the aggregation path wrote something meanTakeWeights() did not produce, a stored vector was altered after publication, or the derivation changed without the reference implementation being updated with it (D42; scripts/lib/verify/recompute-weights.ts)."
        : "Nothing to fix and nothing proven. Re-run once a bucket_weights subject publishes a session; until then this invariant is unverified on this target.",
    );
  },
};
