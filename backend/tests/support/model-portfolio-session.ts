// A model portfolio session driven through the real ladder (issue 1813): real
// members sign real takes with weight vectors, the real aggregator averages
// them, a real judge participant files a signed answer, and the real finalize
// draws it and publishes. Nothing is patched except what a case names.
//
// Shared by the test files that assert on what an applied Update leaves
// behind: the settlement, the allocation read, the next brief and the receipt.
import { canonicalizeSubmission } from "@robotmoney/contract";
import { sql } from "../../src/db/client.ts";
import * as ic from "../../src/swarm/domain.ts";
import { setJudgeConfig } from "../../src/swarm/judge-config.ts";
import { generateKeyPair, signMessage } from "../../src/lib/signing.ts";
import { MODEL_PORTFOLIO_SUBJECT } from "../../src/swarm/model-portfolio-targets.ts";

export { MODEL_PORTFOLIO_SUBJECT };
import * as verbs from "./session-verbs.ts";
import { drawNow, inHouseJudge, requestJudgingFor, STUB_JUDGE_MODEL, STUB_JUDGE_REPLY, submitSigned } from "./stub-judge.ts";

/** A take's weights, keyed by sleeve id. */
export type SleeveWeights = Record<string, number>;

/** An answer that advises Hold, with the concern a Hold must name. */
export const HOLD_REPLY = JSON.stringify({
  rationale: "Stub judge: the session is not safe to release.",
  disagreements: [],
  release_safety: { release: "hold", concerns: [{ text: "The takes disagree on the defi sleeve.", about: "session" }] },
});

/** Make `id` an active, framework-sourced `bucket_weights` subject (the model portfolio's shape). */
export async function allocationSubject(id: string = MODEL_PORTFOLIO_SUBJECT): Promise<string> {
  await sql`INSERT INTO swarm_subjects (id, status, name, source, recommendation_type)
            VALUES (${id}, 'active', 'Robot Money Allocation', ${sql.json({ type: "framework" })}, 'bucket_weights')
            ON CONFLICT (id) DO UPDATE SET status = 'active', source = EXCLUDED.source, recommendation_type = 'bucket_weights'`;
  return id;
}

async function member() {
  const id = `m_${crypto.randomUUID().slice(0, 8)}`;
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const r = await ic.registerMember({ memberId: id, name: id, publicKey: publicKeyB64 });
  if (!("token" in r) || !r.token) throw new Error(`member(): ${JSON.stringify(r)}`);
  return { id, token: r.token, privateKey };
}

/**
 * An aggregated session on `subjectId` with one signed take per vector, closed
 * under `mode`. Under `enforce` judging is requested and the session waits in
 * `judging` for an answer; under `off` it waits in `aggregated`.
 */
export async function aggregatedSession(
  vectors: SleeveWeights[],
  o: { subjectId?: string; mode?: "off" | "enforce" } = {},
): Promise<{ sessionId: string; date: string; subjectId: string }> {
  const subjectId = await allocationSubject(o.subjectId);
  const mode = o.mode ?? "enforce";
  await setJudgeConfig({ mode, minTakes: 2, model: mode === "off" ? null : STUB_JUDGE_MODEL });
  const session = await ic.openSession(subjectId);
  await ic.publishBrief(session.id, 60);
  const date = session.date instanceof Date ? session.date.toISOString().slice(0, 10) : String(session.date).slice(0, 10);
  for (const vector of vectors) {
    const m = await member();
    const sub = {
      memberId: m.id, date, subjectId, nonce: `n_${crypto.randomUUID()}`,
      stance: "neutral", confidence: 0.5, body: `${m.id} take`,
      weights: Object.entries(vector).map(([bucket, weight]) => ({ bucket, weight })),
    };
    const signature = await signMessage(canonicalizeSubmission(sub), m.privateKey);
    const res = await ic.submitRecommendation(m.token, { ...sub, signature });
    if (res.status !== 201) throw new Error(`submit: ${JSON.stringify(res)}`);
  }
  const closed = await verbs.closeSessionAdmin(session.id, undefined);
  if (!closed.ok) throw new Error(`close: ${JSON.stringify(closed)}`);
  const aggregated = await verbs.aggregateSessionAdmin(session.id, undefined);
  if (!aggregated.ok) throw new Error(`aggregate: ${JSON.stringify(aggregated)}`);
  if (mode === "enforce") await requestJudgingFor(session.id);
  return { sessionId: session.id, date, subjectId };
}

/** File the in-house judge's signed answer, as the participant route does. */
export async function answer(sessionId: string, opinion: string = STUB_JUDGE_REPLY): Promise<void> {
  const r = await submitSigned(await inHouseJudge(), sessionId, opinion);
  if (!r.ok) throw new Error(`judgement refused: ${JSON.stringify(r)}`);
}

/**
 * Two takes whose average is 45 / 7.5 / 27.5 / 20 (defi, hard assets,
 * protocol, rwa): whole percents 45 / 28 / 20 / 7 in the published order,
 * the tie between protocol and hard assets settled to protocol, which comes
 * first.
 */
export const UPDATE_VECTORS: SleeveWeights[] = [
  { conservative_defi_yield: 0.4, hard_assets: 0.1, protocol_tokens: 0.3, real_world_assets: 0.2 },
  { conservative_defi_yield: 0.5, hard_assets: 0.05, protocol_tokens: 0.25, real_world_assets: 0.2 },
];

/** The targets UPDATE_VECTORS applies, as fractions keyed by sleeve id. */
export const UPDATE_TARGETS: SleeveWeights = {
  conservative_defi_yield: 0.45, protocol_tokens: 0.28, real_world_assets: 0.2, hard_assets: 0.07,
};

/** A published model portfolio session whose drawn judgement advises Update. */
export async function updateSession(vectors: SleeveWeights[] = UPDATE_VECTORS, subjectId?: string) {
  const s = await aggregatedSession(vectors, { subjectId });
  await answer(s.sessionId);
  const fin = await drawNow(s.sessionId);
  if (!fin.ok) throw new Error(`finalize: ${JSON.stringify(fin)}`);
  return s;
}
