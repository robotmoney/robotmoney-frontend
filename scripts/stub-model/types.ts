// The stub model's script contract (issue 1928). A script is a pure function of
// the request it is given: same request, same turn, on every run. Nothing here
// reads a clock, a random source or the network.

/** One chat message as the provider protocol carries it. */
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Present on an assistant message that called tools. */
  toolCalls?: { id: string; name: string; arguments: string }[];
  toolCallId?: string;
}

/** What a script sees of one request. */
export interface StubRequest {
  /** The wire model id the caller asked for. */
  model: string;
  /** The Bearer token the caller sent, or "". A script may pick a variant by it; the stub never validates it. */
  apiKey: string;
  messages: readonly ChatMessage[];
  /** The names of the tools the caller offered. */
  toolNames: readonly string[];
  /** Tool results since the last user message: how far into its scripted tool calls the conversation is. */
  toolResults: number;
  /** The text of the first user message, where the task is. */
  prompt: string;
}

/** One scripted turn: tool calls the caller executes, or the final message. */
export type StubTurn =
  | { kind: "tool_calls"; calls: { name: string; arguments: Record<string, unknown> }[] }
  | { kind: "text"; text: string };

/** A script refuses a request it has no turn for, with a reason. The stub answers it as an error. */
export class UnscriptedRequest extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "UnscriptedRequest";
  }
}

/** One scripted conversation. Throws UnscriptedRequest for a request it does not script. */
export type StubScript = (request: StubRequest) => StubTurn;
