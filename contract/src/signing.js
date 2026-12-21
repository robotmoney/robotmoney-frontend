// Canonical signing payload for swarm submissions — part of the protocol, so
// it lives in the contract and is shared by the backend (verify), the MCP server
// (get_signing_payload), and member agents (sign). Deterministic: fixed key order
// + JSON.stringify, so every party produces identical bytes.
//
// SCHEMA 1.0 (legacy, unversioned) vs SCHEMA 2.0 (issue #978). Every
// submission ever signed before #978 has no `reportSnapshotId` field at all,
// so schema 1.0's bytes are EXACTLY what this function has always produced —
// no `schemaVersion` marker, unchanged byte for byte, for a submission that
// omits `reportSnapshotId`. A submission that NAMES one (the analytics
// report snapshot its author saw when composing the take — see
// swarm/domain.ts submitRecommendation) signs schema 2.0 instead: an explicit
// `schemaVersion: "2.0"` marker first, then the same fields in the same
// order, PLUS `reportSnapshotId` appended after `memoUrl` and before
// `weights`. Same "append an optional field, never reorder or retype an
// existing one" discipline consensus-receipt.js's schema_version documents —
// a version bump publishes new bytes going forward and never touches a
// historical row's already-signed bytes, which is exactly what lets a
// pre-#978 fixture keep verifying under this SAME function with no branch on
// the caller's part.
//
// SCHEMA 2.1 (issue 1811): a take that states how its view was built names
// the optimizer it started from (`optimizer`: its key, the regime's risk-on
// share and the optimizer's mix on the session's sleeves), its own limit
// (`limitPp`), how much each part of its reasoning counted
// (`reasoningWeights`), its feelings scores (`feelings`) and its research
// findings with citations (`findings`). The five are all or nothing, so
// `optimizer` alone decides the marker: `schemaVersion: "2.1"` first, with or
// without `reportSnapshotId`, and the five appended after `weights` in that
// order. A take without them signs exactly its 1.0 or 2.0 bytes.
//
// SCHEMA 2.2 (issue 1914): a take that also names a `profile` (its risk budget,
// rule following, class multipliers, settings changes and recheck result)
// signs `schemaVersion: "2.2"`, with the profile appended after `findings`. The
// profile is optional for every member; a take without it signs exactly its
// 2.1 bytes.
export function canonicalizeSubmission(s) {
  const schemaVersion = s.profile != null ? "2.2" : s.optimizer != null ? "2.1" : s.reportSnapshotId != null ? "2.0" : null;
  const ordered = {
    ...(schemaVersion != null ? { schemaVersion } : {}),
    memberId: s.memberId,
    date: s.date,
    subjectId: s.subjectId,
    nonce: s.nonce,
    stance: s.stance,
    confidence: s.confidence,
    body: s.body ?? "",
    memoUrl: s.memoUrl ?? "",
    ...(s.reportSnapshotId != null ? { reportSnapshotId: s.reportSnapshotId } : {}),
    ...(s.weights != null ? {
      weights: s.weights.map((entry) => ({ bucket: entry.bucket, weight: entry.weight })),
    } : {}),
    ...(s.optimizer != null ? {
      optimizer: {
        key: s.optimizer.key,
        riskOnShare: s.optimizer.riskOnShare,
        mix: (s.optimizer.mix ?? []).map((entry) => ({ bucket: entry.bucket, weight: entry.weight })),
      },
      limitPp: s.limitPp,
      reasoningWeights: {
        data: s.reasoningWeights?.data,
        preferences: s.reasoningWeights?.preferences,
        context: s.reasoningWeights?.context,
        feelings: s.reasoningWeights?.feelings,
      },
      feelings: (s.feelings ?? []).map((f) => ({ label: f.label, score: f.score })),
      findings: (s.findings ?? []).map((f) => ({ claim: f.claim, citations: [...(f.citations ?? [])] })),
    } : {}),
    ...(s.profile != null ? { profile: canonicalProfile(s.profile) } : {}),
  };
  return JSON.stringify(ordered);
}

// Token-claim challenges deliberately use a separate signing domain from
// swarm submissions. Issue #205 owns persistence, expiry enforcement, and
// claim behavior; this scout only establishes the protocol seam. Canonical
// onboarding behavior is documented in
// frontend/public/views/docs/investment-swarm/participation.html.
export function canonicalizeClaimChallenge(challenge) {
  return JSON.stringify({
    purpose: "swarm-token-claim-v1",
    memberId: challenge.memberId,
    challenge: challenge.challenge,
    expiresAt: challenge.expiresAt,
  });
}

// A JUDGEMENT is signed in its own domain, exactly as a claim challenge is
// (issue #1026 W3, smoke-production-spec.md §6.2: "The judge is a participant
// exactly like an agent", and a participant signs what it submits). `purpose`
// comes first so the bytes of a judgement can never collide with a take's or a
// claim's, whatever the fields hold.
//
// WHAT THE SIGNATURE BINDS. The session, the model that answered, the prompt it
// was given (`promptHash`), the frozen take set it read (`inputsDigest`), a
// fresh `nonce`, and the model's RAW answer text. The raw text, not a parsed
// object: the server parses it with the same parser the receipt trusts, and a
// signature over a re-serialized object would bind whatever one serializer
// happened to produce rather than what the model said.
export function canonicalizeJudgement(j) {
  return JSON.stringify({
    purpose: "swarm-judgement-v1",
    memberId: j.memberId,
    sessionId: j.sessionId,
    nonce: j.nonce,
    model: j.model,
    promptHash: j.promptHash,
    inputsDigest: j.inputsDigest,
    opinion: j.opinion,
  });
}

// The profile's fixed key order (issue 1914): the same bytes whoever builds it.
function canonicalProfile(p) {
  const c = p.classMultipliers ?? {};
  const r = p.recheck ?? {};
  return {
    riskBudget: p.riskBudget,
    ruleFollowing: p.ruleFollowing,
    classMultipliers: { crypto: c.crypto, us_equities: c.us_equities, gold: c.gold, cash: c.cash },
    settingsChanges: (p.settingsChanges ?? []).map((e) => ({ setting: e.setting, old: e.old, new: e.new, event: e.event, rule: e.rule })),
    recheck: {
      result: r.result,
      ...(r.fields != null ? { fields: r.fields.map((f) => ({ field: f.field, published: f.published, replayed: f.replayed })) } : {}),
      ...(r.reason != null ? { reason: r.reason } : {}),
    },
  };
}
