#!/usr/bin/env bun
// THE AGENT'S TAKE ONE-SHOT — the program a standing agent participant runs
// once per take (`RM_TAKE_COMMAND`, take-runner.ts; smoke-production-spec.md
// §6.2). scripts/lib/participant-compose.ts renders it into every agent's
// container environment, so the chain the take runner drives is a real one:
// fresh workspace → this process → a draft line → a signed submission.
//
// ── WHAT IT DOES, AND ONLY THAT ─────────────────────────────────────────────
//   1. Reads its own context over public REST routes — it holds no bearer
//      and no signing key (issue 1913): the member record (lens), the
//      session's brief (sleeve targets, report binding), and its persona file
//      (bias) when its entry names one.
//   2. Asks the model on this member's OWN key (`RM_INFERENCE_KEY`, from its
//      credential-file entry, D52), at the endpoint and model id the boot
//      resolved (`RM_INFERENCE_URL`, `RM_INFERENCE_WIRE_ID`). The prompt is
//      production's persona prompt (take-prompt.ts `promptFor`): lens, bias,
//      regime numbers, bold REGIME / ALLOCATION-or-SUBJECT sections (guidance),
//      and a STANCE control line. A take the judge cannot read (stance, weights
//      on an allocation session, a body past the word floor) is asked for once
//      more, then refused. Sections are never what refuses it.
//   3. Prints exactly one `RM_TAKE_DRAFT {json}` line: memberId, date,
//      subjectId, stance, confidence, body — plus the allocation weights when
//      the session asks for them, and the brief's report binding when it has
//      one — and one `RM_TAKE_USAGE {json}` line with the model call's spend.
//      The long-running participant posts the memo, signs and submits it.
//
// ── IT REFUSES RATHER THAN INVENTS ──────────────────────────────────────────
// A model that cannot be reached, answers a status, or answers something that
// is not a well-formed take makes this process exit non-zero with the reason
// on stderr. The take runner reports that outcome and submits nothing. There
// is no default stance and no stock body: a take this member did not author is
// worse than no take.
import { classifyRegime, ROUTES, path as routePath } from "@robotmoney/contract";
import {
  judgeShortfalls,
  parseStanceFromBody,
  parseViewFromBody,
  parseWeightsFromBody,
  promptFor,
  regimeFromBrief,
  sleeveTargetsFromBrief,
  viewAskFromBrief,
  type Persona,
  type RegimeContext,
  type SleeveTarget,
  type TakeViewAsk,
  type TakeWeight,
} from "./take-prompt.ts";
import { TAKE_DRAFT_TAG, TAKE_USAGE_TAG } from "./take-runner.ts";
import { loadPersona } from "./personas.ts";

/** What this one-shot is handed (take-runner.ts `oneShotEnv`). */
export interface AuthorTakeEnv {
  apiUrl: string;
  memberId: string;
  memberName: string;
  /** The persona handle this seat runs (`RM_PERSONA`), when its entry names one. */
  persona?: string;
  sessionId: string;
  subjectId: string;
  date: string;
  inferenceKey: string;
  inferenceUrl: string;
  inferenceWireId: string;
}

/** Read the one-shot's environment, refusing by NAME on anything missing. */
export function readAuthorTakeEnv(env: Record<string, string | undefined>): AuthorTakeEnv {
  const need = (key: string): string => {
    const value = (env[key] ?? "").trim();
    if (value === "") throw new Error(`${key} was not handed to the take one-shot`);
    return value;
  };
  return {
    apiUrl: need("RM_API_URL").replace(/\/+$/, ""),
    memberId: need("RM_MEMBER_ID"),
    memberName: need("RM_MEMBER_NAME"),
    ...((env.RM_PERSONA ?? "").trim() === "" ? {} : { persona: (env.RM_PERSONA as string).trim() }),
    sessionId: need("RM_SESSION_ID"),
    subjectId: need("RM_SUBJECT_ID"),
    date: need("RM_SESSION_DATE"),
    inferenceKey: need("RM_INFERENCE_KEY"),
    inferenceUrl: need("RM_INFERENCE_URL"),
    inferenceWireId: need("RM_INFERENCE_WIRE_ID"),
  };
}

/** What the session tells this take: who is writing, the regime, the brief's targets, the report binding. */
export interface TakeContext {
  persona: Persona;
  regime: RegimeContext;
  requireWeights: boolean;
  targets: SleeveTarget[];
  task?: string;
  reportSnapshotId?: string;
  /** The brief's view ask (issue 1811): its sleeves and risk-on share. Absent when the brief hands none. */
  view?: TakeViewAsk;
}

/**
 * Read what the prompt is built from, all over public REST routes (the one-shot
 * holds no bearer, no signing key and no database credential):
 *  - the member's own record, for its lens (a failed read falls back to a
 *    neutral lens, never to a made-up one), and its persona file for its bias
 *    (no persona is bias 0, as an outside member runs);
 *  - the session's brief (404 is legitimate: no brief yet) for the sleeve
 *    readings and task every take cites (issue 1695), the sleeve
 *    targets in force, the report binding and, when the brief does not say which
 *    kind of recommendation it wants, the subject.
 */
export async function readTakeContext(cfg: AuthorTakeEnv, fetchImpl: typeof fetch = fetch): Promise<TakeContext> {
  const headers = {};
  const memberRes = await fetchImpl(`${cfg.apiUrl}${routePath(ROUTES.swarm.member, { id: cfg.memberId })}`, { headers });
  const member = memberRes.ok ? ((await memberRes.json()) as { lens?: unknown } | null) : null;
  const known = cfg.persona === undefined ? null : loadPersona(cfg.persona);
  const lens = typeof member?.lens === "string" && member.lens.trim() !== "" ? member.lens.trim() : "generalist";

  const briefRes = await fetchImpl(`${cfg.apiUrl}${ROUTES.swarm.brief}?session=${encodeURIComponent(cfg.sessionId)}`, { headers });
  if (!briefRes.ok && briefRes.status !== 404) throw new Error(`${ROUTES.swarm.brief} answered HTTP ${briefRes.status}`);
  const brief = briefRes.ok
    ? ((await briefRes.json()) as { body?: { subject?: { recommendationType?: string | null }; prompt?: { user?: unknown } }; reportSnapshotId?: unknown })
    : null;
  // Issue 1695: the readings and the task are the served brief's, the same ones
  // outside members read. No brief yet means every reading is missing.
  const regime = regimeFromBrief(brief?.body);
  const task = typeof brief?.body?.prompt?.user === "string" ? brief.body.prompt.user : undefined;
  let recommendationType = brief?.body?.subject?.recommendationType ?? null;
  if (recommendationType == null) {
    const subjectRes = await fetchImpl(`${cfg.apiUrl}${routePath(ROUTES.swarm.subject, { id: cfg.subjectId })}`, { headers });
    if (subjectRes.ok) recommendationType = ((await subjectRes.json()) as { recommendationType?: string | null }).recommendationType ?? null;
  }
  const reportSnapshotId = typeof brief?.reportSnapshotId === "string" && brief.reportSnapshotId !== "" ? brief.reportSnapshotId : undefined;
  const view = recommendationType === "bucket_weights" ? viewAskFromBrief(brief?.body) : null;
  return {
    persona: { memberId: cfg.memberId, name: cfg.memberName, lens, bias: known?.bias ?? 0 },
    regime,
    requireWeights: recommendationType === "bucket_weights",
    targets: sleeveTargetsFromBrief(brief?.body),
    ...(task === undefined ? {} : { task }),
    ...(reportSnapshotId === undefined ? {} : { reportSnapshotId }),
    ...(view === null ? {} : { view }),
  };
}

/** The one prompt: production's persona prompt, built from this member's context. */
export function takePrompt(cfg: AuthorTakeEnv, context: TakeContext): string {
  return promptFor(context.persona, context.regime, cfg.subjectId, {
    requireWeights: context.requireWeights,
    targets: context.targets,
    task: context.task,
    view: context.view ?? null,
  });
}

/**
 * A readable answer the judge cannot use (too short, or no allocation): an
 * unlucky sample, so the caller asks again and refuses once attempts run out.
 */
export class ShortTakeError extends Error {}

/** How many times the model is asked for a take the judge can read. Production's number. */
export const STRUCTURE_ATTEMPTS = 2;

/** The draft the take runner signs, or a refusal naming what was wrong. */
export function parseTakeAnswer(
  answer: string,
  cfg: AuthorTakeEnv,
  context: TakeContext,
): Record<string, unknown> {
  // A missing control line or a stance outside the vocabulary is the model
  // saying something else entirely: it throws here and is not re-sampled.
  const parsed = parseStanceFromBody(answer);
  let body = parsed.body;
  // How the view was built (issue 1811): read and removed first, wherever the
  // model put it. A missing or invalid line files the take without the fields.
  let view: ReturnType<typeof parseViewFromBody>["view"] = null;
  if (context.requireWeights && context.view) {
    const withView = parseViewFromBody(body, context.view);
    body = withView.body;
    view = withView.view;
    if (!view) console.error(`take filed without its view fields: ${withView.problem}`);
  }
  let weights: TakeWeight[] | undefined;
  if (context.requireWeights) {
    try {
      const withWeights = parseWeightsFromBody(body);
      weights = withWeights.weights;
      body = withWeights.body;
    } catch (err) {
      throw new ShortTakeError(err instanceof Error ? err.message : String(err));
    }
  }
  const shortfalls = judgeShortfalls(body);
  if (shortfalls.length > 0) throw new ShortTakeError(shortfalls.join("; "));
  // Production's one provenance footnote, from the shared classifier.
  if (cfg.memberId === "cygnus" && context.regime.composite !== null) {
    body += `\n\n_Provenance: RM classifier: composite ${context.regime.composite.toFixed(3)} → ${classifyRegime(context.regime.composite)}_`;
  }
  const draft: Record<string, unknown> = {
    memberId: cfg.memberId,
    date: cfg.date,
    subjectId: cfg.subjectId,
    stance: parsed.stance,
    confidence: parsed.confidence,
    body,
  };
  if (weights) draft.weights = weights;
  if (weights && view) Object.assign(draft, view);
  if (context.reportSnapshotId !== undefined) draft.reportSnapshotId = context.reportSnapshotId;
  return draft;
}

/** The model call's spend as the vendor reported it, for the usage record (issue 1913). */
export interface TakeCallUsage {
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** One model call on this member's own key. Throws on any status or unreadable answer. */
export async function askModel(
  cfg: AuthorTakeEnv,
  prompt: string,
  fetchImpl: typeof fetch = fetch,
  spend?: TakeCallUsage,
): Promise<string> {
  const res = await fetchImpl(`${cfg.inferenceUrl.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.inferenceKey}` },
    body: JSON.stringify({ model: cfg.inferenceWireId, messages: [{ role: "user", content: prompt }] }),
  });
  if (!res.ok) throw new Error(`the model endpoint answered HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 400)}`);
  const parsed = (await res.json()) as { choices?: { message?: { content?: unknown } }[]; usage?: Record<string, unknown> } | null;
  if (spend) {
    // Summed over every call this one-shot makes: the spend cap counts them all.
    for (const [field, wire] of [["inputTokens", "prompt_tokens"], ["outputTokens", "completion_tokens"], ["totalTokens", "total_tokens"]] as const) {
      const v = parsed?.usage?.[wire];
      if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) spend[field] = (spend[field] ?? 0) + v;
    }
  }
  const content = parsed?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.trim() === "") throw new Error("the model's answer carried no text");
  return content;
}

/** The whole one-shot: context, one model call, one draft. `spend` collects the calls' usage. */
export async function authorTakeDraft(
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch = fetch,
  spend?: TakeCallUsage,
): Promise<Record<string, unknown>> {
  const cfg = readAuthorTakeEnv(env);
  const context = await readTakeContext(cfg, fetchImpl);
  const prompt = takePrompt(cfg, context);
  let shortfall = "";
  for (let attempt = 1; attempt <= STRUCTURE_ATTEMPTS; attempt++) {
    const answer = await askModel(cfg, prompt, fetchImpl, spend);
    let draft: Record<string, unknown>;
    try {
      draft = parseTakeAnswer(answer, cfg, context);
    } catch (err) {
      if (!(err instanceof ShortTakeError)) throw err;
      shortfall = err.message;
      console.error(`take attempt ${attempt}/${STRUCTURE_ATTEMPTS}: ${shortfall}; asking again`);
      continue;
    }
    return draft;
  }
  throw new Error(
    `the take failed the structure contract on all ${STRUCTURE_ATTEMPTS} attempts (${shortfall}); nothing is published`,
  );
}

if (import.meta.main) {
  try {
    const spend: TakeCallUsage = { model: (process.env.RM_INFERENCE_WIRE_ID ?? "").trim() };
    const draft = await authorTakeDraft(process.env, fetch, spend);
    console.log(`${TAKE_USAGE_TAG} ${JSON.stringify({ ...spend, toolCalls: 0 })}`);
    console.log(`${TAKE_DRAFT_TAG} ${JSON.stringify(draft)}`);
  } catch (err) {
    // No fallback: the take runner reports the refusal and submits nothing.
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
