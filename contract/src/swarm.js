// CANONICAL swarm constants shared across the boundary — the single source
// of truth for values that must agree across backend, mcp, and scripts (those
// packages cannot import each other; the contract is the sanctioned
// cross-boundary channel — maintainability findings 008/027). Pure data + pure
// functions, zero runtime deps, same conventions as regime.js.

// Canonical stance vocabulary, ASCENDING (most bearish → most bullish). This
// ORDER is load-bearing: the backend aggregation ladder ranks takes by it to
// contrast the most- and least-constructive members. Surfaces that render the
// vocabulary reversed (e.g. prompt text listing bullish first) must derive from
// this tuple, never re-declare the values.
export const STANCES = /** @type {const} */ (["bearish", "cautious", "neutral", "constructive", "bullish"]);

// The swarm's seats. Every active member holds one, analysts and the judge
// alike, and every transition to active is refused past it
// (backend/src/swarm/domain.ts assertRosterCapacity). The smoke onboarding
// driver (scripts/lib/smoke-main.ts) also stops admitting newcomers here.
// Twenty since RM-126; it was ten. Pinned by
// backend/tests/swarm-roster-cap.test.ts (always via this constant, never a
// literal).
export const SWARM_ROSTER_CAP = 20;

// Hard ceiling on how many take rows ONE member may file in ONE session —
// the original plus its amendments (issue #573, ADR D32). It replaces the
// `UNIQUE (session_id, member_id)` constraint that migration 0028 relaxes:
// until #573 that constraint was the ONLY server-side bound on a member's
// write volume, so removing it without a replacement would have left an
// unattended, LLM-driven agent free to loop.
//
// A COUNT, not a rate. `swarm_member_keys` carries no `last_used_at` and no
// counter, so a time-based throttle would need new per-token state; a count is
// checkable in the same transaction as the write and bounds TOTAL volume
// rather than merely sustained rate. With #570's full-cadence window, five
// filings is generous for genuine new-data amendments and still stops a
// runaway loop outright.
//
// Pinned by backend/tests/swarm-take-revisions.test.ts, always through this
// constant and never a literal.
export const SWARM_TAKE_REVISION_CAP = 5;

// Demo no-show rule (issue #122): absence emerges from a RULE (a curated set of
// habitual no-shows), not a baked boolean — the contrarian member (draco) models
// an occasional no-show. Kept deterministic (no Math.random / Date) so the
// hermetic e2e drivers and any goldens stay reproducible: the roster outcome is
// fixed (draco absent; athena/boreas/cygnus present).
//
// `themis` joined the list for issue #922: a judge-role member cannot submit a
// take (judge-session.ts refuses a judgeMemberId with a take already in the
// session), so the smoke-local judge persona has to be a permanent no-show,
// exactly like draco, rather than a member the roster ever expects a take from.
export const DEMO_NO_SHOWS = /** @type {const} */ (["draco", "themis"]);

/**
 * Whether a demo swarm member attends a session (the demo no-show rule).
 * @param {string} memberId
 * @returns {boolean}
 */
export function demoAttends(memberId) {
  return !DEMO_NO_SHOWS.includes(/** @type {any} */ (memberId));
}

/**
 * Deterministic demo stance derivation from the regime composite plus a
 * member's directional bias — the HERMETIC (no-LLM) authoring path shared by
 * the backend demo e2e and the mcp agent. Buckets: >=0.67 bullish, >=0.55
 * constructive, >=0.45 neutral, >=0.33 cautious, else bearish; confidence grows
 * with distance from the 0.5 midpoint (clamped to [0,1], 2dp).
 * @param {number} composite
 * @param {number} [bias]
 * @returns {{ stance: "bearish" | "cautious" | "neutral" | "constructive" | "bullish", confidence: number }}
 */
export function stanceFor(composite, bias = 0) {
  const x = composite + bias;
  const stance = x >= 0.67 ? "bullish" : x >= 0.55 ? "constructive" : x >= 0.45 ? "neutral" : x >= 0.33 ? "cautious" : "bearish";
  const confidence = Math.round(Math.min(1, Math.abs(x - 0.5) * 2 + 0.4) * 100) / 100;
  return { stance, confidence };
}

// ── HOW A SIGNED VIEW WAS BUILT (issue 1811, take schema 2.1) ───────────────
//
// A take on a `bucket_weights` subject may state the optimizer it started from
// and that optimizer's mix on the session's sleeves, its own limit, how much
// each part of its reasoning counted, its feelings scores and its research
// findings with citations. canonicalizeSubmission (signing.js) signs them after
// `weights` under `schemaVersion: "2.1"`. The rule below is the ONE rule: the
// API applies it on submit, the dry run and the signing payload
// (backend/src/swarm/domain.ts viewRefusal), and the house participant applies
// it before it puts the fields in a draft (scripts/agent/participant/take-prompt.ts).

/** The six optimizers by the keys /optimizers uses. Pinned to the analyst SDK's WEIGHTING_RULE_KEYS by a test. */
export const TAKE_VIEW_OPTIMIZER_KEYS = /** @type {const} */ (["naive", "inverse_vol", "equal_risk", "risk_budget", "min_variance", "markowitz"]);

/** The risk-on share each regime label sets. Pinned to OPTIMIZERS_PRESET.weightingRules.riskOnShare by a test. */
export const TAKE_VIEW_RISK_ON_SHARE = Object.freeze({ risk_off: 0.05, neutral: 0.5, risk_on: 0.95 });

/** The five signed fields, in their signed order. */
export const TAKE_VIEW_FIELDS = /** @type {const} */ (["optimizer", "limitPp", "reasoningWeights", "feelings", "findings"]);

/** The four parts of a view's reasoning, in their signed order. */
export const TAKE_VIEW_REASONING_KEYS = /** @type {const} */ (["data", "preferences", "context", "feelings"]);

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const unit = (v) => isNum(v) && v >= 0 && v <= 1;
const extraKey = (o, keys) => Object.keys(o).find((k) => !keys.includes(k));

/**
 * Why a take's view fields are refused, or null when they pass or the take
 * names none of them. `ctx.weightsAllowed` says whether the take carries
 * weights on a `bucket_weights` subject, `ctx.bucketOrder` is the session's
 * sleeves in order, and `ctx.regimeLabel` the brief's regime label (null when
 * the brief carries none, which accepts any of the three shares).
 *
 * @param {Record<string, unknown>} take
 * @param {{ weightsAllowed: boolean; bucketOrder: readonly string[]; regimeLabel?: string | null }} ctx
 * @returns {{ code: string; error: string } | null}
 */
export function takeViewRefusal(take, ctx) {
  const named = TAKE_VIEW_FIELDS.filter((f) => take[f] !== undefined);
  if (named.length === 0) return null;
  const refuse = (code, why) => ({ code, error: `${code}: ${why}` });
  const invalid = (path, why) => refuse("view_field_invalid", `${path} ${why}`);
  if (named.length !== TAKE_VIEW_FIELDS.length) {
    const missing = TAKE_VIEW_FIELDS.filter((f) => take[f] === undefined);
    return refuse("view_fields_incomplete", `a take that names any of ${TAKE_VIEW_FIELDS.join(", ")} must name all five; it omits ${missing.join(", ")}`);
  }
  if (!ctx.weightsAllowed) {
    return refuse("view_fields_need_weights", "the view fields go only on a take that carries weights for a bucket_weights subject");
  }

  const opt = take.optimizer;
  if (!isObj(opt)) return invalid("optimizer", "must be an object with key, riskOnShare and mix");
  const optExtra = extraKey(opt, ["key", "riskOnShare", "mix"]);
  if (optExtra !== undefined) return invalid(`optimizer.${optExtra}`, "is not a field");
  if (typeof opt.key !== "string" || !TAKE_VIEW_OPTIMIZER_KEYS.includes(/** @type {any} */ (opt.key))) {
    return refuse("view_optimizer_unknown", `${JSON.stringify(opt.key)} is not one of ${TAKE_VIEW_OPTIMIZER_KEYS.join(", ")}`);
  }
  if (!unit(opt.riskOnShare)) return invalid("optimizer.riskOnShare", "must be a number in [0, 1]");
  const order = ctx.bucketOrder;
  const mix = opt.mix;
  const mixWhy = `optimizer.mix must name exactly ${order.join(", ")}, once each and in that order, each weight a finite number at least 0, total above 0`;
  if (!Array.isArray(mix) || mix.length !== order.length) return refuse("view_mix_not_canonical", mixWhy);
  let total = 0;
  for (let i = 0; i < mix.length; i++) {
    const e = mix[i];
    if (!isObj(e) || extraKey(e, ["bucket", "weight"]) !== undefined || e.bucket !== order[i] || !isNum(e.weight) || e.weight < 0) {
      return refuse("view_mix_not_canonical", mixWhy);
    }
    total += e.weight;
  }
  if (!(total > 0) || !Number.isFinite(total)) return refuse("view_mix_not_canonical", mixWhy);

  if (!isNum(take.limitPp) || !(take.limitPp > 0) || take.limitPp > 200) return invalid("limitPp", "must be a number in (0, 200]");

  const rw = take.reasoningWeights;
  if (!isObj(rw)) return invalid("reasoningWeights", `must be an object with ${TAKE_VIEW_REASONING_KEYS.join(", ")}`);
  const rwExtra = extraKey(rw, TAKE_VIEW_REASONING_KEYS);
  if (rwExtra !== undefined) return invalid(`reasoningWeights.${rwExtra}`, "is not a field");
  for (const k of TAKE_VIEW_REASONING_KEYS) if (!unit(rw[k])) return invalid(`reasoningWeights.${k}`, "must be a number in [0, 1]");
  const sum = TAKE_VIEW_REASONING_KEYS.reduce((a, k) => a + /** @type {number} */ (rw[k]), 0);
  if (Math.abs(sum - 1) > 0.001) return invalid("reasoningWeights", `must sum to 1 within 0.001 (sums to ${sum})`);

  const feelings = take.feelings;
  if (!Array.isArray(feelings) || feelings.length > 8) return invalid("feelings", "must be an array of 0 to 8 { label, score }");
  const labels = new Set();
  for (let i = 0; i < feelings.length; i++) {
    const f = feelings[i];
    if (!isObj(f)) return invalid(`feelings[${i}]`, "must be { label, score }");
    const fExtra = extraKey(f, ["label", "score"]);
    if (fExtra !== undefined) return invalid(`feelings[${i}].${fExtra}`, "is not a field");
    if (typeof f.label !== "string" || f.label.length < 1 || f.label.length > 40) return invalid(`feelings[${i}].label`, "must be a string of 1 to 40 characters");
    if (labels.has(f.label)) return invalid(`feelings[${i}].label`, "must be unique within the take");
    labels.add(f.label);
    if (!unit(f.score)) return invalid(`feelings[${i}].score`, "must be a number in [0, 1]");
  }

  const findings = take.findings;
  if (!Array.isArray(findings) || findings.length > 20) return invalid("findings", "must be an array of 0 to 20 { claim, citations }");
  for (let i = 0; i < findings.length; i++) {
    const f = findings[i];
    if (!isObj(f)) return invalid(`findings[${i}]`, "must be { claim, citations }");
    const fExtra = extraKey(f, ["claim", "citations"]);
    if (fExtra !== undefined) return invalid(`findings[${i}].${fExtra}`, "is not a field");
    if (typeof f.claim !== "string" || f.claim.length < 1 || f.claim.length > 500) return invalid(`findings[${i}].claim`, "must be a string of 1 to 500 characters");
    if (!Array.isArray(f.citations) || f.citations.length < 1 || f.citations.length > 10) return invalid(`findings[${i}].citations`, "must be an array of 1 to 10 https:// addresses");
    for (let j = 0; j < f.citations.length; j++) {
      const c = f.citations[j];
      if (typeof c !== "string" || c.length > 2048 || !isHttpsUrl(c)) return invalid(`findings[${i}].citations[${j}]`, "must be an https:// address of at most 2048 characters");
    }
  }

  const label = ctx.regimeLabel ?? null;
  const shares = /** @type {Record<string, number>} */ (TAKE_VIEW_RISK_ON_SHARE);
  const expected = label != null && Object.hasOwn(shares, label) ? shares[label] : null;
  if (expected != null ? opt.riskOnShare !== expected : !Object.values(shares).includes(/** @type {number} */ (opt.riskOnShare))) {
    return refuse(
      "view_risk_on_share_mismatch",
      expected != null
        ? `optimizer.riskOnShare is ${opt.riskOnShare}; the session's regime (${label}) sets ${expected}`
        : `optimizer.riskOnShare is ${opt.riskOnShare}; it must be one of ${Object.values(shares).join(", ")}`,
    );
  }
  return null;
}

/** True for an `https://` address with a host and no whitespace. */
export function isHttpsUrl(v) {
  if (typeof v !== "string" || !/^https:\/\/[^\s/?#]+[^\s]*$/i.test(v)) return false;
  try {
    return new URL(v).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * The served `view` of a stored take payload: the five signed fields as filed,
 * plus `gapPp` (100 times the summed absolute gap between the normalised
 * weights and the normalised mix, to 2 decimals) and `overLimit` (gapPp above
 * limitPp), worked out here at read time and never signed. Null for a take
 * filed without the fields.
 *
 * @param {Record<string, any> | null | undefined} payload
 */
export function takeViewOf(payload) {
  if (!payload || payload.optimizer == null) return null;
  const opt = payload.optimizer;
  const mix = Array.isArray(opt?.mix) ? opt.mix : [];
  const weights = Array.isArray(payload.weights) ? payload.weights : [];
  const mixTotal = mix.reduce((a, e) => a + (Number(e?.weight) || 0), 0);
  const wTotal = weights.reduce((a, e) => a + (Number(e?.weight) || 0), 0);
  const w = new Map(weights.map((e) => [e?.bucket, Number(e?.weight) || 0]));
  let gap = 0;
  const buckets = new Set([...mix.map((e) => e?.bucket), ...w.keys()]);
  const m = new Map(mix.map((e) => [e?.bucket, Number(e?.weight) || 0]));
  for (const b of buckets) {
    const a = wTotal > 0 ? (w.get(b) ?? 0) / wTotal : 0;
    const c = mixTotal > 0 ? (m.get(b) ?? 0) / mixTotal : 0;
    gap += Math.abs(a - c);
  }
  const gapPp = Math.round(gap * 100 * 100) / 100;
  return {
    optimizer: { key: opt.key, riskOnShare: opt.riskOnShare, mix: mix.map((e) => ({ bucket: e.bucket, weight: e.weight })) },
    limitPp: payload.limitPp,
    reasoningWeights: payload.reasoningWeights,
    feelings: payload.feelings,
    findings: payload.findings,
    gapPp,
    overLimit: gapPp > Number(payload.limitPp),
  };
}
