// Who sets each field of a house take (issue 1974).
//
// The model authors a view. It does not say who filed it, for which session or
// day, under which nonce, or what the run cost: the runner knows those, and
// what the draft claims about them is dropped. Any other field is one the API
// refuses, so the final gate refuses it first, while a retry can still fix it.
// participant-take-fields.test.ts holds both lists against the API's own.
import { TAKE_VIEW_FIELDS } from "@robotmoney/contract";

/** The fields of a take the model authors. */
export const MODEL_FIELDS: readonly string[] = Object.freeze(["stance", "confidence", "body", "weights", ...TAKE_VIEW_FIELDS, "profile"]);

/** The fields the runner sets itself: a draft's own value for one is dropped without a refusal. */
export const RUNNER_FIELDS: readonly string[] = Object.freeze(["memberId", "date", "subjectId", "sessionId", "nonce", "reportSnapshotId", "memoUrl", "usage", "signature"]);

/** PURE. The draft under this seat's identity and this session. The nonce is left out: `submitTake` mints it. */
export function ownTake(
  draft: Record<string, unknown>,
  memberId: string,
  work: { sessionId: string; subjectId: string; date: string },
): Record<string, unknown> {
  const authored = Object.fromEntries(Object.entries(draft).filter(([key]) => !RUNNER_FIELDS.includes(key)));
  return { ...authored, memberId, date: work.date, subjectId: work.subjectId, sessionId: work.sessionId };
}
