// The judge REPLAY — an offline, read-only audit of published history
// (issue #752 §2.9; rebuilt by #766, which folded in #769).
//
// ITS OWN MODULE, AND THAT IS THE POINT. This is the one place in the swarm
// tree outside `domain.ts` permitted to CALL `meanTakeWeights()`, and
// `backend/tests/swarm-consensus-weights.test.ts` allowlists exactly this file
// for it. Keeping it out of the judging modules is what lets that guard stay
// absolutely strict about the production seam: the judging path — judge.ts,
// judge-config.ts and domain.ts's `applyOpinion` — still may not reach the
// derivation, may not author a `weights` field, and is still pinned by the
// same test. An auditor that reads the derivation and a writer that must
// never touch it do not belong in one file.
//
// NOTHING HERE WRITES. No judgement row, no session update, no state
// transition, and — per D42 — no repair of a published row. That is what makes
// it safe to point at a production database with a read-only role, which is the
// only way "validated against real traffic" means anything. The guard test
// asserts the absence of INSERT/UPDATE/DELETE in this file rather than trusting
// this paragraph.
import { replayWeightedResult } from "./weighted-consensus.ts";
import { STANCES } from "@robotmoney/contract";
import { sql } from "../db/client.ts";
import { on, registerQuery } from "../db/registry.ts";
import {
  buildRationale, judgeInputFromFrozen, latestJudgement, loadFrozenTakeSet, majorityStance, meanTakeWeights,
  type RegimeTextSummary,
} from "./domain.ts";
import { DIGEST_SCHEMES, inputsDigest } from "./judge.ts";
import { DRAW_RULE, recomputeDrawnIndex } from "./judge-draw.ts";
import { getJudgeConfig } from "./judge-config.ts";

// Registered queries (smoke-production-spec.md §7.1), all reads of
// swarm_sessions. The replay audit is an operator CLI on the api's pool (the
// same role getJudgeConfig declares for it); the rationale-ladder drift report
// is reached only from that CLI too.
const REPLAY_CLI = "scripts/swarm-judge-replay";
const SAMPLE_SESSION = "00000000-0000-0000-0000-000000000000";

const sessionBefore = registerQuery({
  role: "rm_app",
  object: "swarm_sessions",
  privileges: ["SELECT"],
  site: "src/swarm/judge-replay:replaySessionJudge.before",
  purpose: "Read a session's state and stored recommendation before the replay compares it.",
  callers: [REPLAY_CLI],
  probe: {
    statement: "SELECT state, swarm_recommendation FROM swarm_sessions WHERE id = $1::uuid",
    params: [SAMPLE_SESSION],
  },
});

const sessionAfter = registerQuery({
  role: "rm_app",
  object: "swarm_sessions",
  privileges: ["SELECT"],
  site: "src/swarm/judge-replay:replaySessionJudge.after",
  purpose: "Re-read the session's recommendation after the replay, to show it did not move.",
  callers: [REPLAY_CLI],
  probe: {
    statement: "SELECT swarm_recommendation FROM swarm_sessions WHERE id = $1::uuid",
    params: [SAMPLE_SESSION],
  },
});

const ladderCandidates = registerQuery({
  role: "rm_app",
  object: "swarm_sessions",
  privileges: ["SELECT"],
  site: "src/swarm/judge-replay:listRationaleLadderDrift",
  purpose: "Read published sessions carrying stances and a rationale, to report rationale-ladder drift.",
  callers: [REPLAY_CLI],
  probe: {
    statement: `SELECT id, date, subject_id, subject_name, swarm_recommendation, regime_summary FROM swarm_sessions
      WHERE state = 'published'
        AND jsonb_typeof(swarm_recommendation -> 'stances') = 'object'
        AND jsonb_typeof(swarm_recommendation -> 'rationale') = 'string'
      ORDER BY date DESC, id LIMIT $1`,
    params: [5000],
  },
});

const drawnJudgement = registerQuery({
  role: "rm_app",
  object: "swarm_session_judgements",
  privileges: ["SELECT"],
  site: "src/swarm/judge-replay:replaySessionJudge.drawn",
  purpose: "Read the judgement the session's draw picked, by the id its judge block names.",
  callers: [REPLAY_CLI],
  probe: {
    statement: `SELECT id, inputs_digest, min_takes, digest_scheme, source, fallback_reason, model
      FROM swarm_session_judgements WHERE id = $1::bigint AND session_id = $2::uuid`,
    params: [1, SAMPLE_SESSION],
  },
});

const timelyAnswers = registerQuery({
  role: "rm_app",
  object: "swarm_session_judgements",
  privileges: ["SELECT"],
  site: "src/swarm/judge-replay:replaySessionJudge.timely",
  purpose: "Read the on-time answers a session's draw chose from: model answers filed awaiting the draw, oldest first.",
  callers: [REPLAY_CLI],
  probe: {
    statement: `SELECT id, judged_by_member_id FROM swarm_session_judgements
      WHERE session_id = $1::uuid AND mode = 'enforce' AND source = 'model' AND applied_skipped_reason = 'awaiting_draw'
      ORDER BY id`,
    params: [SAMPLE_SESSION],
  },
});

const judgeableSessions = registerQuery({
  role: "rm_app",
  object: "swarm_sessions",
  privileges: ["SELECT"],
  site: "src/swarm/judge-replay:recentJudgeableSessions",
  purpose: "List the most recently convened sessions that have something to judge.",
  callers: [REPLAY_CLI],
  probe: {
    statement: `SELECT id FROM swarm_sessions WHERE state IN ('aggregated', 'judged', 'published')
      ORDER BY convened_at DESC LIMIT $1`,
    params: [10],
  },
});

// WHAT IT USED TO CHECK, AND WHY THAT WAS WORTHLESS (issue #766). The original
// version read `swarm_recommendation.weights`, called the (since deleted)
// backend `judge()` — which wrote nothing — then re-read the SAME COLUMN and
// compared the two. A comparison of a value against itself across a call that
// cannot write is true by construction: the only defect it could ever report is
// `judge()` starting to write. docs/architecture.md presented that as the
// evidence that judging never moves a vector against real history. It was not
// evidence of anything.
//
// WHAT IT CHECKS NOW. Four assertions, named separately, because they fail for
// different reasons and only one of them is the headline:
//
//   1. REPRODUCIBILITY (the headline). The session's STORED `weights` still
//      equal `meanTakeWeights()` over its CURRENT frozen take set. D4 puts the
//      signed number on `meanTakeWeights`, so "anyone holding the take set can
//      recompute the vector" is the property the whole receipt rests on — and
//      until #766 nothing asserted it against real history. It is the check
//      that would have surfaced the `judged`-state amendment defect PR #757
//      fixed: an amendment landing after aggregation moves the derivation while
//      the stored vector stays where it was.
//   2. THE JUDGE WROTE NOTHING (kept, demoted). Still worth having — it is the
//      guard that a future `applyOpinion` call sneaking into the replay path
//      would trip — but it is a property of THIS FUNCTION, not of history, so
//      it is named `judgeWroteNothing` rather than dressed up as the answer.
//   3. RATIONALE / LADDER AGREEMENT, per session — see
//      `listRationaleLadderDrift()` below for the deployment-wide enumeration
//      D42 promises.
//   4. inputs_digest REPRODUCIBILITY (issue #829, third instance of the shape
//      #766 fixed — this script used to print the freshly recomputed digest
//      on every row and never compare it against
//      `swarm_session_judgements.inputs_digest` at all). #808 widened what the
//      digest commits to, which made a divergence EXPECTED for any row
//      written before that change and unremarkable for one written after —
//      and the tool could not tell an operator which they were looking at.
//      `digest_scheme` (migration 0052) is the discriminator: a row is
//      recomputed under the scheme stamped on IT (issue 1660), so a row
//      stamped with any scheme this code still implements that fails to
//      reproduce is a real finding (`mismatch`, fails the run); a row stamped
//      with a scheme this code does not know is expected history
//      (`historical_divergence`, reports and exits 0) — see D44 and the
//      derivation-v2 entry (docs/decisions.md) and judge.ts's `DIGEST_SCHEMES`.

/** Which of the three verdicts the weight-reproducibility check reached. */
export type WeightsVerdict =
  /** Stored vector equals `meanTakeWeights()` over the current frozen take set. */
  | "reproduced"
  /** It does NOT — the published number can no longer be re-derived from the takes. */
  | "mismatch"
  /** Not a `bucket_weights` session and carrying no vector: nothing to reproduce. */
  | "not_applicable";

/**
 * Which of the FOUR outcomes the `inputs_digest` reproducibility check
 * reached (issue #829, D44). Unlike `WeightsVerdict`, a bare "reproduced" /
 * "mismatch" split is not enough here: `#808` changed what the digest
 * commits to, so a row stamped under an older scheme is EXPECTED to diverge
 * from a recomputation under today's rule, and reporting that as a fault
 * would make the tool cry wolf on exactly the history #808's own gate
 * accepted as non-recomputable.
 */
export type DigestVerdict =
  /** The row's OWN stamped `digest_scheme` reproduces exactly. */
  | "reproduced"
  /** Differs under the row's own stamped scheme, which this code implements — a real finding. */
  | "mismatch"
  /** Differs, and the row is stamped with a scheme this code does not implement (or none) — expected, not a fault. */
  | "historical_divergence"
  /** No judgement is on file for this session at all: nothing to compare. */
  | "not_applicable";

export interface JudgeReplayResult {
  sessionId: string;
  date: string;
  subjectId: string;
  subjectLabel: string;
  state: string;
  takeCount: number;

  // ── 1. Reproducibility: stored vs re-derived. THE headline.
  /** `swarm_recommendation.weights` as published. */
  weightsStored: { bucket: string; weight: number }[] | null;
  /** `meanTakeWeights()` recomputed now, over the session's current frozen take set. */
  weightsRederived: { bucket: string; weight: number }[] | null;
  weightsVerdict: WeightsVerdict;
  /** The rule the recomputation followed: the weighted result for a session frozen under it, else the plain mean. */
  weightsRule: "reputation-weighted-v1" | "plain-mean-v1";
  /** Convenience: `weightsVerdict !== "mismatch"`. */
  weightsReproducible: boolean;

  // ── 2. The kept, explicitly-named "the replay wrote nothing" assertion.
  weightsBefore: unknown;
  weightsAfter: unknown;
  /** The stored column is byte-identical either side of this replay. */
  judgeWroteNothing: boolean;

  // ── 3. Per-session rationale/ladder agreement (the D42 half, one session).
  rationale: RationaleLadderCheck;

  // ── 4. inputs_digest reproducibility (issue #829). The digest ON FILE for
  // this session's most recent judgement, compared against a fresh
  // recomputation over the frozen set just loaded — reported as a
  // COMPARISON, not printed as a bare value.
  /** `swarm_session_judgements.inputs_digest` for the session's latest judgement, or null if never judged. */
  digestStored: string | null;
  /** `inputsDigest()` recomputed now, over the same frozen set, under that row's own recorded `min_takes` and stamped scheme. */
  digestRederived: string | null;
  /** The scheme the stored row was stamped with (`swarm_session_judgements.digest_scheme`), or null if never judged. */
  digestScheme: string | null;
  digestVerdict: DigestVerdict;
  /** Convenience: true unless `digestVerdict === "mismatch"` — a historical divergence is not a fault. */
  digestReproducible: boolean;

  // ── 5. What the RECORDED judgement says, read off the row.
  //
  // This used to be `outcome: JudgeOutcome` — a judgement this auditor authored
  // ITSELF, by calling judge() during the replay. That was wrong twice over.
  // It audited a fresh opinion instead of the one on file, which is the only
  // one anything published; and with no model configured (the normal case for
  // an offline audit) the opinion it graded was template prose, so the auditor's
  // headline field described the fallback path rather than the record. An
  // auditor reports what IS recorded.
  /** `swarm_session_judgements.source` for the latest judgement, or null if never judged. */
  judgementSource: string | null;
  /** That row's `fallback_reason` — historical rows only; nothing writes one now. */
  judgementFallbackReason: string | null;
  /** That row's model, or null. */
  judgementModel: string | null;

  // ── 6. The stored draw (issue #1336, D71), recomputed read-only.
  /**
   * `verified` when the stored random value and list recompute to the stored winner and every
   * listed answer is an on-time row on file; `mismatch` when they do not; `not_applicable` for a
   * session with no draw (published before it, `no_consensus`, or `not_judged`).
   */
  drawVerdict: DrawVerdict;
  /** What failed to verify, empty unless `drawVerdict` is `mismatch`. */
  drawProblems: string[];
}

export type DrawVerdict = "verified" | "mismatch" | "not_applicable";

/**
 * Re-verify a stored draw from its own record and the on-time rows (read-only).
 *
 * Anyone can recompute the pick from the list and the number: the accepted
 * random value `v` is not rejected by the stored rule, `v mod n` is the stored
 * `drawn_index`, and the answer at that position in the list is the one the
 * session names. The list itself must be ascending, one per judge, and made of
 * on-time rows that are on file. The random value is trusted, not verified
 * (commit-reveal is out of scope).
 */
export function verifyStoredDraw(
  judge: Record<string, unknown> | null,
  timely: { id: string; judged_by_member_id: string | null }[],
): { verdict: DrawVerdict; problems: string[] } {
  const draw = (judge?.draw ?? null) as Record<string, unknown> | null;
  if (!judge || !draw) return { verdict: "not_applicable", problems: [] };
  const problems: string[] = [];
  const ids = Array.isArray(draw.candidate_judgement_ids) ? draw.candidate_judgement_ids.map(Number) : [];
  const members = Array.isArray(draw.candidate_member_ids) ? draw.candidate_member_ids.map(String) : [];
  if (draw.draw_rule !== DRAW_RULE) problems.push(`unknown draw rule ${String(draw.draw_rule)}`);
  if (ids.length === 0 || ids.length !== members.length) problems.push("candidate lists are empty or differ in length");
  if (new Set(members).size !== members.length) problems.push("a judge is listed twice");
  if (ids.some((id, i) => i > 0 && id <= ids[i - 1]!)) problems.push("candidate ids are not ascending");
  const index = recomputeDrawnIndex(Number(draw.random_value), ids.length);
  if (index === null) problems.push("random value is rejected by the rule");
  else if (index !== Number(draw.drawn_index)) problems.push(`random value picks position ${index}, record says ${String(draw.drawn_index)}`);
  if (ids[Number(draw.drawn_index)] !== Number(judge.judgement_id)) problems.push("the winner is not the answer at the drawn position");
  const onFile = new Map(timely.map((r) => [Number(r.id), r.judged_by_member_id]));
  ids.forEach((id, i) => {
    if (!onFile.has(id)) problems.push(`candidate ${id} is not an on-time answer on file`);
    else if (onFile.get(id) !== members[i]) problems.push(`candidate ${id} names a different judge than the list`);
  });
  return { verdict: problems.length === 0 ? "verified" : "mismatch", problems };
}

/**
 * COMPARE THE VECTORS CANONICALLY, NOT BYTEWISE.
 *
 * The stored side comes back through `jsonb`, which does NOT preserve the key
 * order it was written with (it sorts by key length, then bytewise), and the
 * re-derived side is a fresh JS object. A `JSON.stringify` equality over the
 * two would therefore be asserting a Postgres storage detail alongside the
 * property we actually care about. Sorting by bucket and comparing
 * `[bucket, weight]` pairs asserts exactly the property: same buckets, same
 * numbers. The NUMBERS are still compared exactly — both sides are
 * `round(_, 8)` out of `meanTakeWeights`, so a rounding change must fail here
 * as loudly as a missing bucket would.
 */
function canonicalWeights(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const pairs: [string, number][] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") return null;
    const bucket = (entry as { bucket?: unknown }).bucket;
    const weight = (entry as { weight?: unknown }).weight;
    if (typeof bucket !== "string" || typeof weight !== "number") return null;
    pairs.push([bucket, weight]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return JSON.stringify(pairs);
}

export async function replaySessionJudge(
  sessionId: string,
  minTakesOverride?: number,
): Promise<JudgeReplayResult | null> {
  const config = await getJudgeConfig();
  const minTakes = minTakesOverride ?? config.minTakes;
  // ONE load of the frozen set, used for BOTH the judged input and the
  // re-derivation — see judgeInputFromFrozen's note on why the set must not be
  // read twice around a comparison that is about that set.
  const frozen = await loadFrozenTakeSet(sessionId);
  if (!frozen) return null;
  const input = await judgeInputFromFrozen(frozen, minTakes);

  const [before] = await on(sql, sessionBefore)<{ state: string; swarm_recommendation: Record<string, unknown> | null }>`
    SELECT state, swarm_recommendation FROM swarm_sessions WHERE id = ${sessionId}`;
  const rec = (before?.swarm_recommendation ?? {}) as Record<string, unknown>;
  const weightsBefore = rec.weights ?? null;

  // ── 1. Reproducibility. The stored vector against the derivation, NOW.
  // A session finalize froze under reputation-weighted-v1 (issue 1839, D104)
  // published the weighted result: it is recomputed from the stored scores and
  // the folded reputations. Every older session, and every plain-mean-v1
  // session, published the plain mean.
  const weighted = await replayWeightedResult(sessionId);
  const rederived = weighted ? (weighted.held ? null : weighted.result) : meanTakeWeights(frozen.takes) ?? null;
  const storedCanonical = canonicalWeights(weightsBefore);
  const rederivedCanonical = canonicalWeights(rederived);
  // WHEN THERE IS NOTHING TO REPRODUCE, SAY SO — do not report it as a defect.
  // Two sessions carry no vector legitimately, and calling either a mismatch
  // would make the tool cry wolf on a large share of production history:
  //
  //   * a `position_actions` session, for which `aggregateSession` never writes
  //     `weights` at all — even though its takes may carry them, which is why
  //     the type is consulted rather than just the derivation; and
  //   * a `bucket_weights` session in which no member filed a vector, so both
  //     the stored side and the derivation are legitimately absent.
  //
  // Everything else IS compared, including the asymmetric cases: a stored
  // vector whose takes no longer derive one, and takes that now derive one the
  // session never stored, are both real mismatches.
  const nothingToReproduce = storedCanonical === null &&
    (rec.type !== "bucket_weights" || rederivedCanonical === null);
  const weightsVerdict: WeightsVerdict = nothingToReproduce
    ? "not_applicable"
    : storedCanonical !== null && storedCanonical === rederivedCanonical
    ? "reproduced"
    : "mismatch";

  // NO judge() CALL. The audit is arithmetic and comparison: meanTakeWeights()
  // over the frozen set against the stored vector, and inputsDigest() over that
  // same set against the digest on file. Authoring an opinion proved nothing
  // about either, cost a model call per session at cutover scale, and — with no
  // model configured — graded template prose. The "wrote nothing" assertion
  // below is now a property of the whole replay rather than of one call inside it.

  // ── 2. The kept assertion, under its own name.
  const [after] = await on(sql, sessionAfter)<{ swarm_recommendation: Record<string, unknown> | null }>`
    SELECT swarm_recommendation FROM swarm_sessions WHERE id = ${sessionId}`;
  const weightsAfter = after?.swarm_recommendation?.weights ?? null;

  // ── 4. inputs_digest reproducibility (issue #829, D44). The digest ON FILE
  // for this session's latest judgement, recomputed over the SAME frozen set
  // already loaded above, and reported as a comparison rather than printed
  // as a bare value.
  //
  // THE JUDGEMENT ON FILE is the one the session names (`judge.judgement_id`,
  // D71) when it names one, and the newest row otherwise: a session published
  // before the draw existed has no id, and the newest row is what it always meant.
  const judgeBlock = (rec.judge ?? null) as Record<string, unknown> | null;
  const drawnId = judgeBlock?.judgement_id == null ? null : Number(judgeBlock.judgement_id);
  const judgement = (drawnId !== null && Number.isInteger(drawnId)
    ? (await on(sql, drawnJudgement)`
        SELECT id, inputs_digest, min_takes, digest_scheme, source, fallback_reason, model
          FROM swarm_session_judgements WHERE id = ${drawnId}::bigint AND session_id = ${sessionId}::uuid`)[0] ?? null
    : await latestJudgement(sessionId)) as
    | { inputs_digest: unknown; min_takes: unknown; digest_scheme: unknown; source?: unknown; fallback_reason?: unknown; model?: unknown }
    | null;
  const timely = judgeBlock?.draw
    ? (await on(sql, timelyAnswers)`
        SELECT id, judged_by_member_id FROM swarm_session_judgements
         WHERE session_id = ${sessionId}::uuid AND mode = 'enforce' AND source = 'model' AND applied_skipped_reason = 'awaiting_draw'
         ORDER BY id`) as unknown as { id: string; judged_by_member_id: string | null }[]
    : [];
  const drawCheck = verifyStoredDraw(judgeBlock, timely);
  // Same row, read for §5 as well: the auditor reports the judgement ON FILE.
  const judgementRow = judgement;
  let digestStored: string | null = null;
  let digestRederived: string | null = null;
  let digestScheme: string | null = null;
  let digestVerdict: DigestVerdict;
  if (!judgement) {
    // Never judged: nothing on file to compare against.
    digestVerdict = "not_applicable";
  } else {
    digestStored = String(judgement.inputs_digest);
    digestScheme = judgement.digest_scheme == null ? null : String(judgement.digest_scheme);
    // THAT ROW'S OWN recorded `min_takes`, not the caller's current config —
    // `inputsDigest()` covers `minTakes` (issue #765), so recomputing under
    // today's threshold would report an operator changing the config as a
    // digest mismatch, which is a different fact than "this opinion can no
    // longer be re-derived from what produced it".
    const digestInput = await judgeInputFromFrozen(frozen, Number(judgement.min_takes));
    // THAT ROW'S OWN stamped scheme too (issue 1660): a `derivation-v1` row is
    // recomputed under v1 and a `derivation-v2` row under v2, so a scheme bump
    // never turns honest history into noise.
    const known = digestScheme !== null && DIGEST_SCHEMES.includes(digestScheme);
    digestRederived = known ? inputsDigest(digestInput, digestScheme!) : inputsDigest(digestInput);
    const matches = digestRederived === digestStored;
    // THE DISCRIMINATOR (D44): a mismatch is a real finding whenever the row
    // is stamped with a scheme this code can recompute. Any other stamped
    // value (one this deployment has never seen, or none) means the row was
    // written under a canonical form this code cannot rebuild, so failing to
    // reproduce it is expected — history, not a fault, and reported rather
    // than failed exactly as D42's tie-break drift is (see the file header).
    digestVerdict = matches
      ? "reproduced"
      : known
      ? "mismatch"
      : "historical_divergence";
  }

  const date = frozen.session.date instanceof Date
    ? frozen.session.date.toISOString().slice(0, 10)
    : String(frozen.session.date).slice(0, 10);
  const subjectLabel = String(frozen.session.subject_name ?? frozen.session.subject_id);

  return {
    sessionId,
    date,
    subjectId: String(frozen.session.subject_id),
    subjectLabel,
    state: before?.state ?? "unknown",
    takeCount: input.takes.length,
    weightsStored: (weightsBefore as { bucket: string; weight: number }[] | null) ?? null,
    weightsRederived: rederived,
    weightsVerdict,
    weightsRule: weighted ? "reputation-weighted-v1" : "plain-mean-v1",
    weightsReproducible: weightsVerdict !== "mismatch",
    weightsBefore,
    weightsAfter,
    // BYTE-IDENTICAL is right HERE, unlike above: both sides are the same
    // column read twice through the same driver, so a difference in the bytes
    // is a difference in the row.
    judgeWroteNothing: JSON.stringify(weightsBefore) === JSON.stringify(weightsAfter),
    rationale: checkRationaleLadder(rec, subjectLabel, frozen.session.regime_summary ?? null),
    digestStored,
    digestRederived,
    digestScheme,
    digestVerdict,
    digestReproducible: digestVerdict !== "mismatch",
    judgementSource: judgementRow?.source == null ? null : String(judgementRow.source),
    judgementFallbackReason: judgementRow?.fallback_reason == null ? null : String(judgementRow.fallback_reason),
    judgementModel: judgementRow?.model == null ? null : String(judgementRow.model),
    drawVerdict: drawCheck.verdict,
    drawProblems: drawCheck.problems,
  };
}

// ── The D42 enumeration (issue #766, folded from #769) ──────────────────────
// D42 says the published sessions affected by the `majorityStance()` tie-break
// fix are "identified and reported" rather than rewritten. NOT REWRITING THEM
// IS THE RIGHT CALL and is not revisited here: append-only history stays as it
// was filed. The operator-facing half of that sentence — the reporting — did
// not exist until this function.
//
// THE AFFECTED SET, exactly as D42 describes it: a published session whose
// `stances` has two or more keys TIED AT THE MAXIMUM, and whose stored
// `rationale` leads with a stance the fixed ladder would not elect. Before the
// fix, `majorityStance()` reduced over `Object.entries()` and named whichever
// tied stance arrived first — and postgres reorders `jsonb` keys, so the same
// stored `stances` could re-derive a different majority than the aggregation
// that wrote it. After the fix, ties break on the canonical ascending STANCES
// ladder. A session filed under the old rule whose arrival order disagreed with
// the ladder is exactly a session in this set.
//
// ONLY A TEMPLATE-SHAPED RATIONALE IS IN SCOPE, and that is a narrowing on
// purpose rather than a convenience. D42's defect lives in `buildRationale()`,
// which opens `Majority stance is <stance> (<n> of <m> submitted takes)`. The
// JUDGE never calls `majorityStance()` at all, so a model-authored rationale
// cannot carry the defect — and scoring it by "which stance word appears
// first" would list every `enforce` session whose prose happens to say
// "constructive" before it says anything else. That is a report an operator
// learns to ignore, which is the same failure as no report. A session whose
// template prose was REPLACED by an enforce judging no longer carries the
// mis-elected sentence anyway; there is nothing left to identify on it.
//
// The counts are reported alongside the list for the same reason: a tool that
// prints nothing on healthy data must be distinguishable from one that cannot
// print. `scanned` / `tied` / `templateShaped` / the list say which it is.

export interface RationaleLadderCheck {
  /** Stances tied at the maximum count. Fewer than two means the ladder never arbitrated. */
  tiedStances: string[];
  /** The stored `swarm_recommendation.rationale`, verbatim, or null. */
  storedRationale: string | null;
  /**
   * `template` when the stored rationale is `buildRationale()`'s sentence (the
   * only prose D42's defect could have produced), `authored` when a judging
   * replaced it, `absent` when the session carries none.
   */
  storedRationaleShape: "template" | "authored" | "absent";
  /** The stance the stored TEMPLATE rationale names as the majority, or null. */
  storedLeadStance: string | null;
  /** `buildRationale()` re-derived now, under the fixed ladder. */
  rederivedRationale: string | null;
  /** The stance the fixed ladder elects. */
  rederivedLeadStance: string | null;
  /**
   * TRUE only for the set D42 promises: a real tie, a template-shaped stored
   * rationale, and the two elections disagreeing.
   */
  disagrees: boolean;
}

/**
 * The majority `buildRationale()` named, when the stored prose is still its.
 *
 * Anchored at the start of the string, because that sentence is the ONLY thing
 * this can read without guessing: `buildRationale()` emits
 * `Majority stance is <stance> (<n> of <m> submitted takes)…`, or
 * `No stance data available on <subject>.` when there is no stance data at all.
 * Anything else is authored prose and out of scope — see the note above.
 */
const TEMPLATE_RATIONALE_LEAD = /^Majority stance is ([a-z]+) \(\d+ of \d+ submitted takes\)/;

function templateLeadStance(rationale: string): string | null {
  const named = TEMPLATE_RATIONALE_LEAD.exec(rationale)?.[1];
  return named && (STANCES as readonly string[]).includes(named) ? named : null;
}

/** One session's rationale/ladder check, over its stored recommendation. */
export function checkRationaleLadder(
  rec: Record<string, unknown>,
  subjectLabel: string,
  regimeSummary: unknown,
): RationaleLadderCheck {
  const byStance = (rec.stances && typeof rec.stances === "object" && !Array.isArray(rec.stances)
    ? rec.stances
    : {}) as Record<string, number>;
  const counts = Object.values(byStance).filter((n): n is number => typeof n === "number");
  const max = counts.length ? Math.max(...counts) : 0;
  const tiedStances = max > 0 ? Object.keys(byStance).filter((k) => byStance[k] === max).sort() : [];

  const storedRationale = typeof rec.rationale === "string" ? rec.rationale : null;
  const storedLeadStance = storedRationale === null ? null : templateLeadStance(storedRationale);
  const storedRationaleShape = storedRationale === null
    ? "absent" as const
    : storedLeadStance === null
    ? "authored" as const
    : "template" as const;

  const elected = majorityStance(byStance);
  const quorum = (rec.quorum ?? {}) as { submitted?: unknown };
  const submitted = typeof quorum.submitted === "number" ? quorum.submitted : counts.reduce((a, b) => a + b, 0);
  const rederivedRationale = elected
    ? buildRationale(
      subjectLabel,
      byStance,
      submitted,
      typeof rec.meanConfidence === "number" ? rec.meanConfidence : null,
      (regimeSummary as RegimeTextSummary | null) ?? null,
    )
    : null;

  return {
    tiedStances,
    storedRationale,
    storedRationaleShape,
    storedLeadStance,
    rederivedRationale,
    rederivedLeadStance: elected?.stance ?? null,
    disagrees: tiedStances.length >= 2 && storedLeadStance !== null && elected !== null &&
      storedLeadStance !== elected.stance,
  };
}

export interface RationaleLadderDrift extends RationaleLadderCheck {
  sessionId: string;
  date: string;
  subjectId: string;
  subjectLabel: string;
  disagrees: true;
}

export interface RationaleLadderReport {
  /** Published sessions carrying a `stances` object and a `rationale` string. */
  scanned: number;
  /** …of those, how many had two or more stances tied at the maximum. */
  tied: number;
  /** …of THOSE, how many still carry `buildRationale()`'s sentence rather than authored prose. */
  templateShaped: number;
  /** The affected set D42 promises to report. */
  drifted: RationaleLadderDrift[];
}

/**
 * Every PUBLISHED session in the set D42 promises to report.
 *
 * READ ONLY, per D42 — this SELECTs and returns; nothing here writes a
 * published row, and nothing should be added that does. The remedy for a listed
 * session is an operator reading the two strings, not a rewrite.
 *
 * It scans the whole published table rather than the replay's `--limit N`
 * window, because "the affected set" is not "the affected set among the ten
 * most recent sessions".
 */
export async function listRationaleLadderDrift(limit = 5000): Promise<RationaleLadderReport> {
  const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 20000) : 5000;
  const rows = await on(sql, ladderCandidates)<{
      id: string;
      date: Date | string;
      subject_id: string;
      subject_name: string | null;
      swarm_recommendation: Record<string, unknown> | null;
      regime_summary: unknown;
    }>`
    SELECT id, date, subject_id, subject_name, swarm_recommendation, regime_summary
      FROM swarm_sessions
     WHERE state = 'published'
       AND jsonb_typeof(swarm_recommendation -> 'stances') = 'object'
       AND jsonb_typeof(swarm_recommendation -> 'rationale') = 'string'
     ORDER BY date DESC, id
     LIMIT ${bounded}`;

  const report: RationaleLadderReport = { scanned: rows.length, tied: 0, templateShaped: 0, drifted: [] };
  for (const row of rows) {
    const subjectLabel = String(row.subject_name ?? row.subject_id);
    const check = checkRationaleLadder(row.swarm_recommendation ?? {}, subjectLabel, row.regime_summary ?? null);
    if (check.tiedStances.length < 2) continue;
    report.tied++;
    if (check.storedRationaleShape === "template") report.templateShaped++;
    if (!check.disagrees) continue;
    report.drifted.push({
      ...check,
      disagrees: true,
      sessionId: String(row.id),
      date: row.date instanceof Date ? row.date.toISOString().slice(0, 10) : String(row.date).slice(0, 10),
      subjectId: String(row.subject_id),
      subjectLabel,
    });
  }
  return report;
}

/** The N most recently convened sessions that have something to judge. */
export async function recentJudgeableSessions(limit = 10): Promise<string[]> {
  const rows = await on(sql, judgeableSessions)<{ id: string }>`
    SELECT id FROM swarm_sessions
    WHERE state IN ('aggregated', 'judged', 'published')
    ORDER BY convened_at DESC LIMIT ${Math.max(1, Math.min(limit, 200))}`;
  return rows.map((r) => String(r.id));
}
