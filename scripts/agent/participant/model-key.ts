// THE MODEL KEY STAYS IN THE EGRESS PROXY (house-swarm-seats-spec.md section 5.3, issue 1974).
//
// A house seat holds no model key: the proxy adds it to each model call. This file has the three pieces around that: the
// placeholder a seat holds instead, the text match and the stream redaction the proxy uses, and the question a participant asks
// the proxy before it publishes. The answer is yes or no; the key is never in it.
import { LOST_SLOT } from "./harness-slot.ts";
import { Transform } from "node:stream";

/** What a house seat's OpenCode presents as its key. The proxy drops it and adds the real one. */
export const EGRESS_HELD_KEY = "held-by-the-egress-proxy";
/** The proxy's control path: POST a text, read `{ holds }`. Participants only. */
export const EGRESS_KEY_CHECK_PATH = "/__egress/key-check";
/** The longest text one check takes. */
export const KEY_CHECK_MAX_BYTES = 4 * 1024 * 1024;
/** How long a participant waits for an answer, over all tries, before it refuses to publish. */
export const KEY_CHECK_WAIT_MS = 30_000;
/** A log line waits less than a take: it is withheld, not lost work. */
export const LOG_CHECK_WAIT_MS = 5_000;
/** The proxy takes no shorter key: it would match ordinary text. */
export const MIN_KEY_CHARS = 16;

/** Letters and digits only, so white space, quotes and punctuation between the parts hide nothing. */
const plain = (s: string): string => s.replace(/[^A-Za-z0-9]/g, "");

/** PURE. The forms of `key` a text is searched for: itself, and its base64 at each of the three alignments. */
export function keyForms(key: string): string[] {
  const forms = [plain(key)];
  for (const lead of [0, 1, 2]) {
    const b64 = Buffer.concat([Buffer.alloc(lead), Buffer.from(key, "utf8")]).toString("base64").replace(/=+$/, "");
    // The first and last characters also carry bits of the neighbours.
    const from = lead === 0 ? 0 : lead + 1;
    forms.push(plain(b64.slice(from, (lead + Buffer.byteLength(key)) % 3 === 0 ? undefined : -1)));
  }
  return forms;
}

/** PURE. Whether `text` holds one of `keys` in a form of `keyForms`. */
export function holdsKey(text: string, keys: Iterable<string>): boolean {
  const flat = plain(text);
  for (const key of keys) if (keyForms(key).some((f) => flat.includes(f))) return true;
  return false;
}

/** PURE. Every string a value publishes, in order and joined, so a key split over neighbouring fields is one text. */
export function publishedText(value: unknown): string {
  const strings: string[] = [];
  const names: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) { names.push(k); walk(x); }
  };
  walk(value);
  return [...strings, "", ...names].join("\n");
}

/** A stream that replaces `key`. It holds back only a tail that could be the start of the key, and sends it at the end. */
export function redactKeyStream(key: string): Transform {
  const needle = Buffer.from(key, "utf8");
  const mark = Buffer.from("[redacted]");
  let tail: Buffer = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      let buf = tail.length === 0 ? chunk : Buffer.concat([tail, chunk]);
      for (let at = buf.indexOf(needle); at !== -1; at = buf.indexOf(needle)) {
        this.push(Buffer.concat([buf.subarray(0, at), mark]));
        buf = buf.subarray(at + needle.length);
      }
      let hold = Math.min(needle.length - 1, buf.length);
      while (hold > 0 && !buf.subarray(buf.length - hold).equals(needle.subarray(0, hold))) hold -= 1;
      tail = Buffer.from(buf.subarray(buf.length - hold));
      if (buf.length > hold) this.push(buf.subarray(0, buf.length - hold));
      done();
    },
    flush(done) {
      if (tail.length > 0) this.push(tail);
      done();
    },
  });
}

/** The text holds the model key: nothing is published. */
export class KeyHeldError extends Error {}
/** The proxy did not answer the check: nothing is published, and the text was not judged. */
export class KeyCheckUnavailableError extends Error {}

export interface KeyCheckOptions { waitMs?: number; retryMs?: number; fetchImpl?: typeof fetch }

/** Ask the proxy whether `text` holds a model key. Throws KeyCheckUnavailableError when it gives no answer within `waitMs`. */
export async function askKeyCheck(egress: { url: string; token: string }, text: string, o: KeyCheckOptions = {}): Promise<boolean> {
  const until = Date.now() + (o.waitMs ?? KEY_CHECK_WAIT_MS);
  const auth = `Basic ${Buffer.from(`participant:${egress.token}`).toString("base64")}`;
  let last = "no try was made";
  for (;;) {
    const left = until - Date.now();
    if (left <= 0) throw new KeyCheckUnavailableError(`key_check_unavailable: the egress proxy gave no answer in ${Math.round((o.waitMs ?? KEY_CHECK_WAIT_MS) / 1000)} s (${last})`);
    try {
      const res = await (o.fetchImpl ?? fetch)(`${new URL(egress.url).origin}${EGRESS_KEY_CHECK_PATH}`, { method: "POST", headers: { authorization: auth, "content-type": "text/plain" }, body: text, signal: AbortSignal.timeout(left) });
      const answer = res.ok ? ((await res.json()) as { holds?: unknown }).holds : undefined;
      if (typeof answer === "boolean") return answer;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, Math.min(o.retryMs ?? 1_000, Math.max(0, until - Date.now()))));
  }
}

/** Refuse to publish `value` when it holds the model key, or when the proxy cannot say. A seat with no egress proxy is not checked here. */
export async function assertPublishable(egress: { url: string; token: string } | undefined, what: string, value: unknown, o?: KeyCheckOptions): Promise<void> {
  if (egress === undefined) return;
  if (await askKeyCheck(egress, publishedText(value), o)) throw new KeyHeldError(`model_key_in_text: the ${what} holds the model key; nothing is published`);
}

/** `text` as a log or a report may keep it: withheld when it holds the key, or when the proxy cannot say. */
export async function loggable(egress: { url: string; token: string } | undefined, text: string, o?: KeyCheckOptions): Promise<string> {
  if (egress === undefined || text === "") return text;
  try {
    return (await askKeyCheck(egress, text, { waitMs: LOG_CHECK_WAIT_MS, ...o })) ? "[withheld: the text holds the model key]" : text;
  } catch (err) {
    // The runner's own words stay: a lost slot and a stopped proxy come together.
    return `${text.includes(LOST_SLOT) ? `${LOST_SLOT} ` : ""}[withheld: ${err instanceof Error ? err.message : String(err)}]`;
  }
}
