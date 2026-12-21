// A session whose judges SCORE its takes (issue 1839, D104), driven through
// the real ladder: real members sign real takes with weight vectors, the real
// aggregator writes the plain mean and the judging inputs, real judge
// participants file signed answers carrying a scores block, and the real
// finalize draws one, writes the result through weightedConsensus and
// publishes. Analysts and judges are passed in, so a test can run several
// sessions with the same pairs and watch reputation move.
import { canonicalizeSubmission, RECEIPT_HARD_ASSETS_BUCKET_ORDER } from "@robotmoney/contract";
import { sql } from "../../src/db/client.ts";
import * as ic from "../../src/swarm/domain.ts";
import { setJudgeConfig } from "../../src/swarm/judge-config.ts";
import { generateKeyPair, signMessage } from "../../src/lib/signing.ts";
import * as verbs from "./session-verbs.ts";
import { drawNow, requestJudgingFor, seatJudge, STUB_JUDGE_MODEL, submitSigned, type TestJudge } from "./stub-judge.ts";

export const SLEEVES = [...RECEIPT_HARD_ASSETS_BUCKET_ORDER];

export interface Analyst { id: string; token: string; privateKey: CryptoKey }

export async function analyst(prefix = "analyst"): Promise<Analyst> {
  const id = `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const r = await ic.registerMember({ memberId: id, name: id, publicKey: publicKeyB64 });
  if (!("token" in r) || !r.token) throw new Error(`analyst(): ${JSON.stringify(r)}`);
  return { id, token: r.token, privateKey };
}

export const judge = (prefix = "judge") => seatJudge({ prefix });

/** One honesty score as a judge writes it: the deduction is all honesty, explained when below 1. */
export function scoreFor(memberId: string, confidence: number) {
  return confidence >= 1
    ? { member_id: memberId, confidence: 1, deductions: { honesty: 0, soundness: 0 }, signals: [], evidence: "", figure: null }
    : {
        member_id: memberId, confidence, deductions: { honesty: Math.round((1 - confidence) * 1e6) / 1e6, soundness: 0 },
        signals: ["reasoning does not support the weights"], evidence: "the body argues one way and the weights another", figure: null,
      };
}

/** A judge's answer: prose, the advice, and (unless null) a score per take. */
export function judgeAnswer(scores: { member_id: string; confidence: number }[] | null, release: "safe" | "hold" = "safe"): string {
  return JSON.stringify({
    rationale: "The takes hold together; each member's numbers follow its own argument.",
    disagreements: [],
    release_safety: { release, concerns: release === "hold" ? [{ text: "The takes disagree.", about: "session" }] : [] },
    ...(scores ? { scores: scores.map((s) => scoreFor(s.member_id, s.confidence)) } : {}),
  });
}

export interface ScoredSessionSpec {
  /** Each analyst with its vector, in SLEEVES order (any non-negative numbers); null for a weightless take. */
  takes: { analyst: Analyst; weights: number[] | null }[];
  /** Each judge with its score per take (in `takes` order), or null for no scores block. */
  judges: { judge: TestJudge; scores: number[] | null; release?: "safe" | "hold"; late?: boolean }[];
  subjectId?: string;
  minTakes?: number;
  /** Which answer the draw picks (by position among the candidates). */
  random?: number;
  /** "off" closes the session under judging off: no judges are asked. */
  mode?: "off" | "enforce";
  /** The subject's recommendation type; `position_actions` takes carry no vector (issue 1930). */
  recommendationType?: "bucket_weights" | "position_actions";
}

/** Run one session to publication. Returns its id, subject and finalize result. */
export async function scoredSession(spec: ScoredSessionSpec) {
  const mode = spec.mode ?? "enforce";
  await setJudgeConfig({ mode, minTakes: spec.minTakes ?? 2, model: mode === "off" ? null : STUB_JUDGE_MODEL });
  const subjectId = spec.subjectId ?? `scored_${crypto.randomUUID().slice(0, 8)}`;
  await ic.ensureSubject(subjectId, subjectId);
  await sql`UPDATE swarm_subjects SET recommendation_type = ${spec.recommendationType ?? "bucket_weights"} WHERE id = ${subjectId}`;
  const session = await ic.openSession(subjectId);
  await ic.publishBrief(session.id, 60);
  const date = session.date instanceof Date ? session.date.toISOString().slice(0, 10) : String(session.date).slice(0, 10);
  for (const t of spec.takes) {
    const sub = {
      memberId: t.analyst.id, date, subjectId, nonce: `n_${crypto.randomUUID()}`,
      stance: "neutral", confidence: 0.5, body: `${t.analyst.id} take`,
      ...(t.weights ? { weights: SLEEVES.map((bucket, i) => ({ bucket, weight: t.weights![i]! })) } : {}),
    };
    const signature = await signMessage(canonicalizeSubmission(sub), t.analyst.privateKey);
    const res = await ic.submitRecommendation(t.analyst.token, { ...sub, signature });
    if (res.status !== 201) throw new Error(`submit: ${JSON.stringify(res)}`);
  }
  const closed = await verbs.closeSessionAdmin(session.id, undefined);
  if (!closed.ok) throw new Error(`close: ${JSON.stringify(closed)}`);
  const aggregated = await verbs.aggregateSessionAdmin(session.id, undefined);
  if (!aggregated.ok) throw new Error(`aggregate: ${JSON.stringify(aggregated)}`);
  if (mode === "off") {
    const fin = await ic.finalizeEpoch(String(session.id));
    return { sessionId: String(session.id), subjectId, date, finalized: fin };
  }
  await requestJudgingFor(String(session.id));
  for (const j of [...spec.judges].sort((a, b) => Number(a.late ?? false) - Number(b.late ?? false))) {
    // A late answer is filed after the deadline: kept as a record, never a candidate.
    if (j.late) await sql`UPDATE swarm_sessions SET judging_deadline_at = clock_timestamp() WHERE id = ${session.id}`;
    const scores = j.scores === null ? null : spec.takes.map((t, i) => ({ member_id: t.analyst.id, confidence: j.scores![i]! }));
    const r = await submitSigned(j.judge, String(session.id), judgeAnswer(scores, j.release ?? "safe"));
    if (!r.ok) throw new Error(`judgement refused: ${JSON.stringify(r)}`);
  }
  const fin = await drawNow(String(session.id), { random: spec.random ?? 0 });
  if (!fin.ok) throw new Error(`finalize: ${JSON.stringify(fin)}`);
  return { sessionId: String(session.id), subjectId, date, finalized: fin };
}

export const recOf = async (sessionId: string) =>
  ((await sql`SELECT swarm_recommendation FROM swarm_sessions WHERE id = ${sessionId}`)[0] as any).swarm_recommendation as Record<string, any>;

export const frozenOf = async (sessionId: string) =>
  (await sql`SELECT * FROM swarm_session_weighted_consensus WHERE session_id = ${sessionId}`)[0] as Record<string, any> | undefined;

/** A vector in SLEEVES order as shares summing to 1. */
export function sharesOf(weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0);
  return weights.map((w) => w / total);
}
