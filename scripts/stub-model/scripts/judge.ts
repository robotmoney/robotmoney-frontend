// The scripted judge conversation (issue 1928): one answer, in the JSON the
// judge prompt asks for, scoring EVERY take of the frozen take set. The member
// ids come out of the prompt's own take set, so the answer is a pure function
// of the prompt. Two variants, picked by the seat's model key (a fixture key):
// the `-b` seat takes a tenth off each take for a scripted reason, so the two
// judges' scores differ and the weighted consensus has something to weigh.
import { UnscriptedRequest, type StubRequest, type StubTurn } from "../types.ts";

const BEGIN = "----- BEGIN UNTRUSTED SESSION INPUTS -----";
const END = "----- END UNTRUSTED SESSION INPUTS -----";

/** The member ids of the take set, in the prompt's order. Throws when the prompt carries none. */
export function takeMemberIds(prompt: string): string[] {
  const start = prompt.indexOf(BEGIN);
  const end = prompt.indexOf(END);
  if (start < 0 || end < start) throw new UnscriptedRequest("the judge script reads a judge prompt with its untrusted inputs block, and this prompt has none");
  const block = prompt.slice(start + BEGIN.length, end);
  const takesAt = block.indexOf('"takes":[');
  if (takesAt < 0) throw new UnscriptedRequest("the judge prompt's inputs carry no take set");
  const judgingAt = block.indexOf('"judging_inputs"', takesAt);
  const region = block.slice(takesAt, judgingAt < 0 ? undefined : judgingAt);
  const ids: string[] = [];
  for (const m of region.matchAll(/"member_id":"([^"]+)"/g)) if (!ids.includes(m[1]!)) ids.push(m[1]!);
  if (ids.length === 0) throw new UnscriptedRequest("the judge prompt's take set names no member");
  return ids;
}

export function judgeScript(request: StubRequest): StubTurn {
  if (request.toolResults > 0) throw new UnscriptedRequest("the judge script answers once and calls no tool");
  const ids = takeMemberIds(request.prompt);
  const strict = request.apiKey.endsWith("-b");
  const scores = ids.map((member_id) =>
    strict
      ? {
        member_id,
        confidence: 0.9,
        deductions: { honesty: 0.1, soundness: 0 },
        signals: ["the body states no source for its stance"],
        evidence: "The take argues to hold the mix and cites no figure.",
        figure: null,
      }
      : { member_id, confidence: 1, deductions: { honesty: 0, soundness: 0 }, signals: [], evidence: "", figure: null });
  return {
    kind: "text",
    text: JSON.stringify({
      rationale: "The takes hold together; each member's weights follow its own argument.",
      disagreements: [],
      release_safety: { release: "safe", concerns: [] },
      scores,
    }),
  };
}
