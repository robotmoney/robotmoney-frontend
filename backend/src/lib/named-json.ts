// The one message for a credential, identity or seat value that is not JSON
// (issue 1971): it names the file or the setting, and nothing else. The JSON
// parser's own message can quote the text it stopped at, which can be a key, so
// it is neither printed nor kept as the error's cause.
//
// Pure, with no import: the participant image, the operator scripts and the
// bundled member client all use it.

/** What the refusal of `name` (a file path or a setting's name) says. */
export function notJsonMessage(name: string): string {
  return `${name} is not JSON`;
}

/** `text` as JSON, or an Error whose whole message is {@link notJsonMessage}. */
export function parseNamedJson(text: string, name: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(notJsonMessage(name));
  }
}
