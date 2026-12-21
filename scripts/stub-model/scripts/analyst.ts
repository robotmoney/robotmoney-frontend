// The scripted analyst conversation (issue 1928): the harness analyst reads the
// session brief through the API, then writes its take to ./draft.json, then
// says it is done. The harness executes both tool calls for real: the first is
// a request through the egress proxy, the second writes the file the harness
// reads back. Every value the take needs comes from the env the harness hands
// its tools (RM_MEMBER_ID, RM_SESSION_DATE, RM_SUBJECT_ID, RM_API_URL), so the
// script holds no per-session value and is the same on every run.
import { RECEIPT_HARD_ASSETS_BUCKET_ORDER, ROUTES } from "@robotmoney/contract";
import { UnscriptedRequest, type StubRequest, type StubTurn } from "../types.ts";

/** The take's weights: a fixed descending split of the session's sleeves, in their order. */
export function analystWeights(): { bucket: string; weight: number }[] {
  const n = RECEIPT_HARD_ASSETS_BUCKET_ORDER.length;
  const total = (n * (n + 1)) / 2;
  return RECEIPT_HARD_ASSETS_BUCKET_ORDER.map((bucket, i) => ({ bucket, weight: Number(((n - i) / total).toFixed(4)) }));
}

/** The shell command that writes the draft. The unquoted heredoc expands the RM_* values from the tool's env. */
export function draftCommand(): string {
  const draft = {
    memberId: "$RM_MEMBER_ID",
    date: "$RM_SESSION_DATE",
    subjectId: "$RM_SUBJECT_ID",
    stance: "neutral",
    confidence: 0.5,
    body: "A scripted take from the e2e stub model: hold the model portfolio near its current mix until the regime read changes.",
    weights: analystWeights(),
  };
  return `cat > draft.json <<EOF\n${JSON.stringify(draft)}\nEOF\ncat draft.json`;
}

export function analystScript(request: StubRequest): StubTurn {
  if (!request.toolNames.includes("bash")) throw new UnscriptedRequest("the analyst script runs its steps with the bash tool, and the request offers none");
  switch (request.toolResults) {
    case 0:
      return {
        kind: "tool_calls",
        calls: [{ name: "bash", arguments: { command: `curl -sS --max-time 30 "$RM_API_URL${ROUTES.swarm.brief}?date=$RM_SESSION_DATE&subject=$RM_SUBJECT_ID" | head -c 4000`, description: "Read the session brief through the API" } }],
      };
    case 1:
      return { kind: "tool_calls", calls: [{ name: "bash", arguments: { command: draftCommand(), description: "Write the take to draft.json" } }] };
    case 2:
      return { kind: "text", text: "My take is written to draft.json." };
    default:
      throw new UnscriptedRequest(`the analyst script has no turn after ${request.toolResults} tool results`);
  }
}
