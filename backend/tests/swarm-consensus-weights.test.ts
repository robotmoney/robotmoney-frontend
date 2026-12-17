// meanTakeWeights is LOAD-BEARING (issue #752, 2.3).
//
// Project Fusion's rule is that math decides and the judge explains. That rule
// is only worth anything if the math is (a) correct and (b) the ONLY math: a
// second averaging routine somewhere else, or a model quietly authoring a
// number, and the reproducibility property the receipt rests on is gone.
//
// This file therefore does two different jobs. The first half is properties —
// exercised over generated inputs, not three hand-picked ones, because the
// claim being made ("always sums to exactly 1") is universal. The second half
// is the no-bypass/no-reimplementation guard, which reads the shipped source.
//
// The last section drives a real session to publication: a session below its
// minimum takes is HELD and publishes no average (issue 1805). It runs against
// a clean database of its own; without Postgres the file fails loudly.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { canonicalizeSubmission } from "@robotmoney/contract";
import * as domain from "../src/swarm/domain.ts";
import { buildRationale, buildSynthesis, meanTakeWeights, normalizedTakeWeights } from "../src/swarm/domain.ts";
import { findWeightLikeKey, WEIGHT_LIKE_KEYS } from "../src/swarm/judge.ts";
import * as admin from "../src/swarm/admin.ts";
import { finalizeEpoch } from "../src/swarm/epoch.ts";
import { setJudgeConfig } from "../src/swarm/judge-config.ts";
import { detectMissingReceiptSessions } from "../src/swarm/receipt-gap.ts";
import { sql } from "../src/db/client.ts";
import { generateKeyPair, signMessage } from "../src/lib/signing.ts";
import * as verbs from "./support/session-verbs.ts";
import { drawNow, inHouseJudge, requestJudgingFor, STUB_JUDGE_MODEL, submitSigned } from "./support/stub-judge.ts";
import { useCleanDatabasePerTest } from "./support/clean-db.ts";

useCleanDatabasePerTest(import.meta.file);

const take = (weights: { bucket: string; weight: number }[] | undefined) => ({ payload: weights ? { weights } : {} });
// Summed as SCALED INTEGERS, not floats. Every published weight is an 8-decimal
// value (domain.ts's round(v, 8)), so "the vector sums to exactly 1" is a claim
// about those decimals — 0.1 + 0.2 + 0.7 is 1.0000000000000002 in binary
// floating point no matter how correct the aggregator is, and asserting on that
// would be testing IEEE-754 rather than meanTakeWeights.
const SCALE = 1e8;
const scaledSum = (v: { bucket: string; weight: number }[]) =>
  v.reduce((t, e) => t + Math.round(e.weight * SCALE), 0);

// Deterministic PRNG so a failure is reproducible from the printed seed rather
// than "it went red once in CI".
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const BUCKETS = ["conservative_defi_yield", "agent_tokens", "protocol", "rwa"];

// ── Properties ──────────────────────────────────────────────────────────────

test("property: any set of member vectors averages to a vector summing to EXACTLY 1", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const next = rng(seed);
    const memberCount = 1 + Math.floor(next() * 7);
    const takes = [];
    for (let m = 0; m < memberCount; m++) {
      // A member may weight any non-empty subset of the buckets, on any scale —
      // normalization is the aggregator's job, not the member's.
      const bucketCount = 1 + Math.floor(next() * BUCKETS.length);
      const scale = 10 ** Math.floor(next() * 6 - 2);
      const weights = BUCKETS.slice(0, bucketCount).map((bucket) => ({ bucket, weight: next() * scale }));
      takes.push(take(weights));
    }
    const result = meanTakeWeights(takes);
    expect(result, `seed ${seed}`).toBeDefined();
    // EXACTLY 1, not "within epsilon". meanTakeWeights closes the vector by
    // assigning the final bucket 1 - (sum of the rest), so the published vector
    // never sums to 0.99999999.
    expect(scaledSum(result!), `seed ${seed}`).toBe(SCALE);
    // …and every component really is an 8-decimal value, which is what makes
    // the scaled sum above the right question to ask.
    for (const entry of result!) expect(Math.round(entry.weight * SCALE) / SCALE, `seed ${seed}`).toBe(entry.weight);
    for (const entry of result!) expect(entry.weight, `seed ${seed} bucket ${entry.bucket}`).toBeGreaterThanOrEqual(0);
  }
});

test("property: a single member's vector is that member's vector, normalized", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const next = rng(seed * 7919);
    const raw = BUCKETS.map((bucket) => ({ bucket, weight: next() * 100 }));
    const total = raw.reduce((t, e) => t + e.weight, 0);
    const result = meanTakeWeights([take(raw)])!;
    expect(scaledSum(result)).toBe(SCALE);
    for (const entry of result) {
      const original = raw.find((r) => r.bucket === entry.bucket)!;
      expect(Math.abs(entry.weight - original.weight / total), `seed ${seed}`).toBeLessThan(1e-7);
    }
  }
});

// Issue 1811: a view's optimizer, limit and reasons change nothing in the
// average. Every view counts equally, a view far over its own limit included.
test("the view fields leave the equal-weight average unchanged, a view over its own limit included", () => {
  const a = [{ bucket: BUCKETS[0]!, weight: 0.7 }, { bucket: BUCKETS[1]!, weight: 0.3 }];
  const b = [{ bucket: BUCKETS[0]!, weight: 0.1 }, { bucket: BUCKETS[1]!, weight: 0.9 }];
  const plain = meanTakeWeights([take(a), take(b)]);
  const fields = (limitPp: number, mix: { bucket: string; weight: number }[]) => ({
    optimizer: { key: "naive", riskOnShare: 0.5, mix },
    limitPp,
    reasoningWeights: { data: 1, preferences: 0, context: 0, feelings: 0 },
    feelings: [{ label: "fear", score: 1 }],
    findings: [],
  });
  // `b` is 80 pp from its stated mix against a 1 pp limit: over it, and still counted once.
  const withViews = meanTakeWeights([
    { payload: { weights: a, ...fields(50, a) } },
    { payload: { weights: b, ...fields(1, a) } },
  ]);
  expect(withViews).toEqual(plain!);
  expect(plain).toEqual([{ bucket: BUCKETS[1]!, weight: 0.6 }, { bucket: BUCKETS[0]!, weight: 0.4 }]);
});

test("near-ties and long tails still close to exactly 1", () => {
  // Three members a hair apart across four buckets: the case where naive
  // rounding leaves a 1e-8 hole in the published vector.
  const nudge = [0, 1e-9, -1e-9];
  const takes = nudge.map((d) => take(BUCKETS.map((bucket) => ({ bucket, weight: 0.25 + d }))));
  const result = meanTakeWeights(takes)!;
  expect(scaledSum(result)).toBe(SCALE);
  expect(result.length).toBe(BUCKETS.length);

  // A dust bucket that rounds to zero must not open a hole either.
  const dust = meanTakeWeights([take([{ bucket: "a", weight: 1 }, { bucket: "b", weight: 1e-12 }])])!;
  expect(scaledSum(dust)).toBe(SCALE);
});

test("takes that carry no usable weights contribute nothing, and an all-empty set yields no vector", () => {
  expect(meanTakeWeights([])).toBeUndefined();
  expect(meanTakeWeights([take(undefined), take([])])).toBeUndefined();
  // A negative weight, a duplicate bucket, a non-finite weight, or a zero total
  // invalidates that member's whole vector — it is never partially salvaged.
  expect(normalizedTakeWeights([{ bucket: "a", weight: -1 }])).toBeNull();
  expect(normalizedTakeWeights([{ bucket: "a", weight: 1 }, { bucket: "a", weight: 1 }])).toBeNull();
  expect(normalizedTakeWeights([{ bucket: "a", weight: Number.POSITIVE_INFINITY }])).toBeNull();
  expect(normalizedTakeWeights([{ bucket: "a", weight: 0 }])).toBeNull();
  // …and one bad member does not poison a good one.
  const mixed = meanTakeWeights([take([{ bucket: "a", weight: -1 }]), take([{ bucket: "a", weight: 3 }])])!;
  expect(mixed).toEqual([{ bucket: "a", weight: 1 }]);
});

test("order of members never changes the vector", () => {
  const a = take([{ bucket: "x", weight: 3 }, { bucket: "y", weight: 1 }]);
  const b = take([{ bucket: "x", weight: 1 }, { bucket: "y", weight: 1 }]);
  const c = take([{ bucket: "y", weight: 5 }]);
  expect(JSON.stringify(meanTakeWeights([a, b, c]))).toBe(JSON.stringify(meanTakeWeights([c, b, a])));
});

// ── The no-bypass guard ─────────────────────────────────────────────────────
// Grep-based on purpose: what is being defended is a NEGATIVE ("nothing else
// computes a weight"), and a negative over a whole source tree cannot be
// asserted by executing one code path. A future edit that adds a second
// averaging routine, or lets the judge write `weights`, fails here.

const SRC = join(process.cwd(), "src");

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...tsFiles(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

// Comments legitimately discuss weights at length (this whole phase is about
// them); only CODE is scanned. The `[^:]` guard keeps `https://` from reading
// as a line comment.
function codeOnly(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

test("meanTakeWeights is defined exactly once in the backend source", () => {
  const definitions = tsFiles(SRC).filter((f) => /function\s+meanTakeWeights\s*\(/.test(codeOnly(f)));
  expect(definitions.map((f) => f.replace(`${SRC}/`, ""))).toEqual(["swarm/domain.ts"]);
});

test("meanTakeWeights has exactly two callers: its own aggregator, and the read-only replay audit", () => {
  // ONE WRITER, ONE AUDITOR (issue #766). `domain.ts` is the aggregator that
  // AUTHORS the vector. `swarm/judge-replay.ts` is an offline, read-only audit
  // that recomputes one purely to compare it against what a published session
  // stored — the reproducibility property D4 puts the signed number on, which
  // nothing asserted against real history before. Recomputing to CHECK is the
  // opposite of the danger this guard exists for; recomputing to WRITE is the
  // danger, and the next two tests are what hold that line.
  //
  // The allowlist is exactly two entries and stays that way. A third caller is
  // a review conversation, not a test edit.
  const callers = tsFiles(SRC).filter((f) => /\bmeanTakeWeights\s*\(/.test(codeOnly(f)));
  expect(callers.map((f) => f.replace(`${SRC}/`, "")).sort())
    .toEqual(["swarm/domain.ts", "swarm/judge-replay.ts"]);
});

test("the replay audit is READ ONLY — it may recompute a vector, it may not write one anywhere", () => {
  // What makes the allowlist entry above safe is not the file's name; it is
  // that the file cannot write. Asserted, not asserted-in-a-comment: no DML at
  // all, and no `weights` authored, in the one module permitted to reach the
  // derivation from outside domain.ts. D42 turns on the same property — the
  // tie-break report identifies affected published sessions and must never
  // repair one.
  const src = codeOnly(join(SRC, "swarm/judge-replay.ts"));
  for (const dml of [/\bINSERT\s+INTO\b/i, /\bUPDATE\s+\w/i, /\bDELETE\s+FROM\b/i, /\bTRUNCATE\b/i]) {
    expect(dml.test(src), `swarm/judge-replay.ts must not write: ${dml}`).toBe(false);
  }
  expect(/\bweights\s*[:=][^=]/.test(src), "swarm/judge-replay.ts must not author a weights field").toBe(false);
});

test("swarm_recommendation is written from exactly two files: domain.ts and the weighted result's own module", () => {
  // The recommendation object is where a weight vector would have to land to
  // reach a receipt. Pinning the set of files that WRITE it keeps that a
  // reviewable list rather than an open question about the tree. It was two
  // until the inline judge's session module was deleted (issue #1026, D53):
  // the judge's opinion now reaches the session through `applyOpinion` in
  // domain.ts, which the next test holds to the same rule the judge's own
  // module was held to. Issue 1839 (D104) adds the one module that writes the
  // reputation-weighted result at finalize, held to its own rule below.
  const writers = tsFiles(SRC)
    .filter((f) => /UPDATE\s+swarm_sessions[\s\S]{0,400}?swarm_recommendation\s*=/.test(codeOnly(f)))
    .map((f) => f.replace(`${SRC}/`, ""))
    .sort();
  expect(writers).toEqual(["swarm/domain.ts", "swarm/weighted-consensus.ts"]);
});

test("weightedConsensus is the only function that writes the published result, and it runs inside the finalize transaction (issue 1839)", () => {
  // ONE AUTHOR OF THE RESULT (D104 item 7). A `weights` field is assigned in
  // exactly two places: the aggregator's plain mean at close (domain.ts,
  // before any judge answers) and weightedConsensus at finalize, which
  // replaces it with the result or removes it. holdThinSession may only
  // remove one. Nothing else in the backend may assign or delete one.
  const assigners = tsFiles(SRC)
    .flatMap((f) => [...codeOnly(f).matchAll(/\brec\.weights\s*=[^=]|delete\s+rec\.weights\b/g)].map(() => f.replace(`${SRC}/`, "")))
    .sort();
  expect(assigners).toEqual(["swarm/domain.ts", "swarm/domain.ts", "swarm/weighted-consensus.ts", "swarm/weighted-consensus.ts"]);
  const wc = codeOnly(join(SRC, "swarm/weighted-consensus.ts"));
  const fn = wc.slice(wc.indexOf("export async function weightedConsensus("), wc.indexOf("\n}\n", wc.indexOf("export async function weightedConsensus(")));
  expect(fn).toContain("rec.weights = result");
  expect(fn).toContain("delete rec.weights");
  expect(fn).toContain("INSERT INTO swarm_session_weighted_consensus");
  // The frozen record has exactly one writer too.
  const freezers = tsFiles(SRC).filter((f) => /INSERT\s+INTO\s+swarm_session_weighted_consensus/.test(codeOnly(f))).map((f) => f.replace(`${SRC}/`, ""));
  expect(freezers).toEqual(["swarm/weighted-consensus.ts"]);
  // In domain.ts the assignment is the aggregator's plain mean and the hold's removal, nothing more.
  const dom = codeOnly(join(SRC, "swarm/domain.ts"));
  const agg = dom.slice(dom.indexOf("export async function aggregateSession("), dom.indexOf("\n}\n", dom.indexOf("export async function aggregateSession(")));
  expect(agg).toContain("rec.weights = weights");
  const hold = dom.slice(dom.indexOf("export async function holdThinSession("), dom.indexOf("\n}\n", dom.indexOf("export async function holdThinSession(")));
  expect(hold).toContain("delete rec.weights");
  // It is called from finalize, inside the draw's transaction, and from nowhere else.
  const callers = tsFiles(SRC).filter((f) => /\bweightedConsensus\s*\(/.test(codeOnly(f))).map((f) => f.replace(`${SRC}/`, "")).sort();
  expect(callers).toEqual(["swarm/epoch.ts", "swarm/weighted-consensus.ts"]);
  const epoch = codeOnly(join(SRC, "swarm/epoch.ts"));
  const call = epoch.indexOf("await weightedConsensus(tx, sessionId");
  const opened = epoch.lastIndexOf("sql.begin(async (tx)", call);
  expect(call).toBeGreaterThan(-1);
  expect(opened).toBeGreaterThan(epoch.lastIndexOf("export async function finalizeEpoch(", call));
});

test("the judge modules never reach the derivation and never ASSIGN a weights field", () => {
  // DELIBERATELY NOT WIDENED FOR #766. The replay audit that does read the
  // derivation was moved OUT of the judging modules into its own module
  // precisely so this list — the judging path — could stay exactly as strict
  // as it was. The inline judge's session module is deleted (D53); what is
  // left of the judge is these two modules, plus the one domain.ts function
  // that writes an opinion onto the session, checked on its own below.
  for (const rel of ["swarm/judge.ts", "swarm/judge-config.ts"]) {
    const src = codeOnly(join(SRC, rel));
    expect(src.includes("meanTakeWeights"), `${rel} must not reach the derivation`).toBe(false);
    // `weights:` in an object literal or `weights =` as an assignment. READING
    // one (`rec.weights ?? null`) is fine and necessary — the replay path
    // compares vectors; AUTHORING one is what is forbidden.
    expect(/\bweights\s*[:=][^=]/.test(src), `${rel} must not author a weights field`).toBe(false);
  }
});

test("the one function that writes a judgement onto the session never reaches the derivation or authors a weight", () => {
  // `applyOpinion` (domain.ts) is where a judge's opinion lands on
  // `swarm_recommendation`. domain.ts as a whole OWNS the derivation, so the
  // file cannot be held to the rule above — the function is. Its body is cut
  // out by its signature and its closing brace at column 0.
  const src = codeOnly(join(SRC, "swarm/domain.ts"));
  const start = src.indexOf("async function applyOpinion(");
  expect(start, "applyOpinion must exist in domain.ts").toBeGreaterThan(-1);
  const body = src.slice(start, src.indexOf("\n}\n", start));
  expect(body.length).toBeGreaterThan(200);
  expect(body.includes("meanTakeWeights"), "applyOpinion must not reach the derivation").toBe(false);
  expect(/\bweights\s*[:=][^=]/.test(body), "applyOpinion must not author a weights field").toBe(false);
  // It copies exactly the three opinion fields and the judge fingerprint.
  for (const field of ["rec.rationale", "rec.disagreements", "rec.release_safety", "rec.judge"]) {
    expect(body).toContain(field);
  }
});

// ── The template producers are order-independent ────────────────────────────
// Promoting the derivation to load-bearing means the prose that describes it
// has to be reproducible too: the judge's retired fallback re-derived it from a
// stored `swarm_recommendation.stances`, the D42 ladder audit still does, and
// postgres does not preserve jsonb key order. A rationale that depended on key
// order would make a re-derivation disagree with the prose on any tie.

test("buildRationale and buildSynthesis do not depend on the key order of the stance counts", () => {
  const forward = { neutral: 1, bullish: 1, cautious: 1 };
  const reversed = { cautious: 1, bullish: 1, neutral: 1 };
  expect(buildRationale("Subj", reversed, 3, 0.5, null)).toBe(buildRationale("Subj", forward, 3, 0.5, null));
  expect(buildSynthesis("Subj", 3, 3, 1, reversed)).toBe(buildSynthesis("Subj", 3, 3, 1, forward));
  // The ladder decides a tie, so the named majority is the LOWEST-ranked stance
  // in play — the same one stanceBreakdown lists first.
  expect(buildRationale("Subj", forward, 3, null, null)).toContain("Majority stance is cautious");
});

// ── The rejection itself ────────────────────────────────────────────────────

test("findWeightLikeKey catches a weight at any depth, under any casing or separator", () => {
  expect(findWeightLikeKey({ rationale: "fine", disagreements: [] })).toBeNull();
  expect(findWeightLikeKey({ weights: [] })).toBe("weights");
  expect(findWeightLikeKey({ release_safety: { concerns: [{ Allocation: 0.5 }] } }))
    .toBe("release_safety.concerns.0.Allocation");
  expect(findWeightLikeKey({ a: [{ b: { "target weights": 1 } }] })).toBe("a.0.b.target weights");
  expect(findWeightLikeKey({ a: { "bucket-weights": 1 } })).toBe("a.bucket-weights");
  // A weight-like WORD inside prose is not a weight-like FIELD.
  expect(findWeightLikeKey({ rationale: "the weights are unchanged" })).toBeNull();
  for (const key of WEIGHT_LIKE_KEYS) expect(findWeightLikeKey({ [key]: 1 })).toBe(key);
});

// ── A session below its minimum is held (issue 1805) ────────────────────────
// Seat three analysts, let some of them file, and run the session through
// close, aggregate, judging and finalize exactly as the scheduler does.

const rid = (p: string) => `${p}_${crypto.randomUUID().slice(0, 8)}`;
const CANONICAL_FOUR = ["conservative_defi_yield", "hard_assets", "protocol_tokens", "real_world_assets"];

async function analyst() {
  const id = rid("analyst");
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const r = await domain.registerMember({ memberId: id, name: id, publicKey: publicKeyB64 });
  if (!("token" in r) || !r.token) throw new Error(`registerMember failed: ${JSON.stringify(r)}`);
  return { id, token: r.token, privateKey };
}

/** A published bucket_weights session: three analysts seated, `filing` of them file a take. */
async function publishedSession(filing: number, o: { minTakes: number; judge: boolean }) {
  await setJudgeConfig({ mode: "enforce", minTakes: o.minTakes, model: STUB_JUDGE_MODEL });
  const subjectId = rid("held");
  await domain.ensureSubject(subjectId, subjectId);
  await sql`UPDATE swarm_subjects SET recommendation_type = 'bucket_weights' WHERE id = ${subjectId}`;
  const seated = [await analyst(), await analyst(), await analyst()];
  const session = await domain.openSession(subjectId);
  await domain.publishBrief(session.id, 60);
  const date = session.date instanceof Date ? session.date.toISOString().slice(0, 10) : String(session.date).slice(0, 10);
  for (const m of seated.slice(0, filing)) {
    const sub = {
      memberId: m.id, date, subjectId, nonce: rid("n"), stance: "neutral", confidence: 0.5, body: `${m.id} take`,
      weights: CANONICAL_FOUR.map((bucket) => ({ bucket, weight: 0.25 })),
    };
    const signature = await signMessage(canonicalizeSubmission(sub), m.privateKey);
    const res = await domain.submitRecommendation(m.token, { ...sub, signature });
    if (res.status !== 201) throw new Error(`submit failed: ${JSON.stringify(res)}`);
  }
  expect((await verbs.closeSessionAdmin(session.id, undefined)).ok).toBe(true);
  expect((await verbs.aggregateSessionAdmin(session.id, undefined)).ok).toBe(true);
  await requestJudgingFor(session.id);
  if (o.judge) {
    const judged = await submitSigned(await inHouseJudge(), session.id);
    if (!judged.ok) throw new Error(`judgement refused: ${JSON.stringify(judged)}`);
  }
  const published = await drawNow(session.id);
  if (!published.ok) throw new Error(`finalize failed: ${JSON.stringify(published)}`);
  expect(published.outcome).toBe(o.judge ? "judged" : "no_consensus");
  return { sessionId: String(session.id), subjectId };
}

test("a session closing with 2 final takes against a minimum of 3 is held, with no average, its takes still signed", async () => {
  const { sessionId, subjectId } = await publishedSession(2, { minTakes: 3, judge: true });

  const read = (await domain.getSessionById(sessionId))!;
  const rec = read.session.swarmRecommendation!;
  expect(read.session.state).toBe("published");
  expect(rec.held).toEqual({ submitted: 2, minimum: 3 });
  // No swarm average: the vector the aggregator wrote is withheld.
  expect("weights" in rec).toBe(false);
  // The judge's own flag still rides beside it, and agrees.
  expect(rec.release_safety?.thinly_supported).toBe(true);
  expect(rec.release_safety?.min_takes).toBe(3);
  // The takes stay public, and their signatures verify.
  expect(read.takes.length).toBe(2);
  expect(read.takes.every((t) => t.verified === true)).toBe(true);

  // The session list carries the same held record.
  const listed = (await domain.listSessions({ subject: subjectId })).sessions.find((s) => s.id === sessionId)!;
  expect(listed.swarmRecommendation?.held).toEqual({ submitted: 2, minimum: 3 });
  expect(listed.swarmRecommendation?.weights).toBeUndefined();

  // No receipt is owed: refused by name, an expected refusal, not a failure.
  const receipt = await admin.publishConsensusReceiptAdmin(sessionId);
  expect(receipt.ok).toBe(false);
  expect((receipt as { error: string }).error).toBe("session_held");
  // …and the missing-receipt alert does not name it.
  const gap = await detectMissingReceiptSessions(sql);
  expect(gap.sessions.map((s) => s.sessionId)).not.toContain(sessionId);
});

test("a held session that reached no consensus is held against today's minimum, and the receipt gap stays quiet", async () => {
  // No judge answers: finalize decides no_consensus, which the receipt-gap scan
  // names on its own. Held, the session owes no receipt, so it is not named.
  const { sessionId } = await publishedSession(2, { minTakes: 3, judge: false });
  const rec = (await domain.getSessionById(sessionId))!.session.swarmRecommendation!;
  expect(rec.held).toEqual({ submitted: 2, minimum: 3 });
  expect(rec.weights).toBeUndefined();
  const gap = await detectMissingReceiptSessions(sql);
  expect(gap.sessions.map((s) => s.sessionId)).not.toContain(sessionId);
});

test("the same session with three takes is at the minimum and publishes its swarm average as today", async () => {
  const { sessionId } = await publishedSession(3, { minTakes: 3, judge: true });
  const rec = (await domain.getSessionById(sessionId))!.session.swarmRecommendation!;
  expect(rec.held).toBeUndefined();
  expect(rec.weights?.length).toBe(4);
  expect(rec.release_safety?.thinly_supported).toBe(false);
  const receipt = await admin.publishConsensusReceiptAdmin(sessionId);
  expect(receipt.ok).toBe(true);
});

test("a session published before the rule is served unchanged: finalize never revisits it", async () => {
  // Published at a minimum of 2, so it carries its average and its receipt.
  const { sessionId } = await publishedSession(2, { minTakes: 2, judge: true });
  expect((await admin.publishConsensusReceiptAdmin(sessionId)).ok).toBe(true);
  const before = (await sql`SELECT swarm_recommendation, version FROM swarm_sessions WHERE id = ${sessionId}`)[0] as any;
  expect(before.swarm_recommendation.weights.length).toBe(4);
  // The minimum rises. A repeated finalize replays the decided outcome and
  // writes nothing, so the record stays as published.
  await setJudgeConfig({ minTakes: 3 });
  const again = await finalizeEpoch(sessionId);
  expect(again.ok && again.replayed).toBe(true);
  const after = (await sql`SELECT swarm_recommendation, version FROM swarm_sessions WHERE id = ${sessionId}`)[0] as any;
  expect(after.swarm_recommendation).toEqual(before.swarm_recommendation);
  expect(after.version).toBe(before.version);
  expect(after.swarm_recommendation.held).toBeUndefined();
});
