// A judge's instruction text and the prompt hash it submits (house swarm
// seats spec §10.3; issue 1913). A persona judge's `judgeBlock` follows the
// current instruction text; the judge submits the sha256 of exactly that text.
// A judge with no block submits `JUDGE_PROMPT_HASH` as before.
import { createHash } from "node:crypto";
import { JUDGE_PROMPT_HASH, JUDGE_PROMPT_TEMPLATE, renderJudgePrompt, type JudgeInput } from "../../../backend/src/swarm/judge.ts";

/**
 * The judge's instruction text: the current template, followed by a persona
 * judge's `judgeBlock` (house swarm seats spec §10.3). A judge submits the
 * sha256 of exactly this text as its `promptHash`; with no block it is the
 * template, whose hash is `JUDGE_PROMPT_HASH`.
 */
export function judgeInstruction(judgeBlock?: string): string {
  return judgeBlock === undefined ? JUDGE_PROMPT_TEMPLATE : `${JUDGE_PROMPT_TEMPLATE}\n\n${judgeBlock}`;
}

/** The `promptHash` a judge submits: `JUDGE_PROMPT_HASH`, or the sha256 of the template followed by its block. */
export function judgePromptHash(judgeBlock?: string): string {
  return judgeBlock === undefined ? JUDGE_PROMPT_HASH : createHash("sha256").update(judgeInstruction(judgeBlock), "utf8").digest("hex");
}

/** The whole prompt: the instruction text, then the served inputs exactly as `renderJudgePrompt` frames them. */
export function judgePromptFor(input: JudgeInput, judgeBlock?: string): string {
  const rendered = renderJudgePrompt(input);
  return judgeBlock === undefined ? rendered : `${judgeInstruction(judgeBlock)}${rendered.slice(JUDGE_PROMPT_TEMPLATE.length)}`;
}

