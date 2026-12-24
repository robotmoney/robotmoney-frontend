// A model provider's streamed completion, in the wire format an OpenAI-compatible
// endpoint sends for `stream: true` with `include_usage`. CONSTRUCTED TEST DATA.

export interface StreamParts {
  /** The finish reason of the last chunk. Null: the stream has none. Default `stop`. */
  finish?: string | null;
  /** The usage of the last event. Omitted: the provider reports none. */
  usage?: Record<string, unknown>;
}

const event = (e: unknown): string => `data: ${JSON.stringify(e)}\n\n`;
/** One piece of the answer. */
export const textEvent = (content: string): string => event({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
/** What follows the text: the finish reason, the usage and the end mark. */
export const endEvents = ({ finish = "stop", usage }: StreamParts = {}): string =>
  (finish === null ? "" : event({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })) + (usage === undefined ? "" : event({ choices: [], usage })) + "data: [DONE]\n\n";

/** The whole body: a keepalive, a reasoning piece, `content` in two pieces, and the end. */
export function streamedAnswer(content: string, parts: StreamParts = {}): string {
  const half = Math.ceil(content.length / 2);
  return `: keepalive\n\n${event({ choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "constructed" }, finish_reason: null }] })}${textEvent(content.slice(0, half))}${textEvent(content.slice(half))}${endEvents(parts)}`;
}
