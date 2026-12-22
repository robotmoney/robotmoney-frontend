// Two judge lines no rule matched, neither a platform fault (issue 1890, which also covers issue 1886):
//   - caddy's `aborting with incomplete response` when a judge client drops its subscribe stream;
//   - the judge's refusal when its model provider answers 429 "overloaded".
// RED CONTROLS: every neighbour of either line stays unclassified, fails, and never hides in its group.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, inventory, inventoryVerdict, validateRules } from "../../lib/gate/log-inventory.ts";

const committed = validateRules(JSON.parse(readFileSync(join(import.meta.dir, "../../lib/gate/log-classifications.json"), "utf8")));
const WEB = "rm_smoke_stack_d8f827cd30-website-server-1";
const JUDGE = "rm_smoke_stack_d8f827cd30-participant-judge-themis-1";
const API = "rm_smoke_stack_d8f827cd30-api-1";
const MODES = ["baseline", "post-release"] as const;
const groupsOf = (lines: string[], source: string) => classify(inventory(source, lines.map((text) => ({ ts: null, text }))), committed);
const verdictOf = (lines: string[], source: string, mode: (typeof MODES)[number]) => inventoryVerdict(groupsOf(lines, source), mode, "v0.13.1");

/** `text` with `from` replaced; throws when `from` is absent, so a red control cannot silently equal the recorded line. */
const swap = (text: string, from: string, to: string) => {
  if (!text.includes(from)) throw new Error(`fixture lacks ${from}`);
  return text.replaceAll(from, to);
};
const expectPasses = (line: string, source: string, id: string, cls: string) => {
  expect(groupsOf([line], source).map((g) => [g.level, g.rule?.id, g.rule?.class])).toEqual([["ERROR", id, cls]]);
  for (const mode of MODES) expect(verdictOf([line], source, mode)).toEqual({ failures: [], warnings: [], unclassifiedErrors: 0 });
};
const expectFails = (line: string, source: string) => {
  expect(groupsOf([line], source).map((g) => g.rule)).toEqual([null]);
  for (const mode of MODES) expect(verdictOf([line], source, mode).failures).toHaveLength(1);
};
/** Both orders: two groups, and only the other line fails. */
const expectSeparate = (known: string, other: string, source: string, id: string) => {
  for (const lines of [[known, other], [other, known]]) {
    const groups = groupsOf(lines, source);
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.rule?.id ?? null).sort()).toEqual([id, null].sort());
    for (const mode of MODES) expect(verdictOf(lines, source, mode).failures).toHaveLength(1);
  }
};

// The recorded line of production run 20261215T020501Z, C22-collect-logs, website-server, 2026-12-15T03:20:27Z,
// with its client address and Cloudflare ids masked at equal length. Every header and the field order are kept;
// the docker timestamp is stripped, as the gate reads it.
const ABORT = String.raw`{"level":"warn","ts":1797304827.1558514,"logger":"http.handlers.reverse_proxy","msg":"aborting with incomplete response","upstream":"api:8787","duration":0.006812194,"request":{"remote_ip":"172.18.0.1","remote_port":"49164","client_ip":"192.0.2.10","proto":"HTTP/1.1","method":"GET","host":"robotmoney.network","uri":"/api/swarm/participants/judge/subscribe","headers":{"X-Forwarded-For":["192.0.2.10, 172.18.0.1"],"Cdn-Loop":["cloudflare; loops=1"],"Authorization":["REDACTED"],"X-Forwarded-Proto":["https"],"X-Client-Ip":["192.0.2.10"],"Accept":["text/event-stream"],"Sec-Fetch-Mode":["cors"],"Cf-Connecting-Ip":["192.0.2.10"],"User-Agent":["node"],"Cf-Warp-Tag-Id":["00000000-0000-4000-8000-000000000000"],"X-Forwarded-Host":["robotmoney.network"],"Accept-Language":["*"],"Cf-Visitor":["{\"scheme\":\"https\"}"],"Via":["1.1 Caddy"],"Cf-Ipcountry":["US"],"Cf-Ray":["0000000000000000-XXX"],"Accept-Encoding":["gzip, br"]}},"error":"reading: context canceled"}`;
const ABORT_RULE = "expected-caddy-judge-stream-client-abort";
const SUBSCRIBE = "/api/swarm/participants/judge/subscribe";
const OTHER_URIS = ["/api/swarm/participants/agent/subscribe", `${SUBSCRIBE}?x=1`, "/api/swarm/sessions"].map((uri) => swap(ABORT, `"uri":"${SUBSCRIBE}"`, `"uri":"${uri}"`));
const OTHER_ERROR = swap(ABORT, "reading: context canceled", "reading: unexpected EOF");

describe("a judge client dropping its subscribe stream is expected", () => {
  test("the full recorded line passes in both modes", () => expectPasses(ABORT, WEB, ABORT_RULE, "expected"));

  test("RED CONTROL: another uri, error, method or container stays unclassified and fails", () => {
    for (const line of [...OTHER_URIS, OTHER_ERROR, swap(ABORT, '"method":"GET"', '"method":"POST"')]) expectFails(line, WEB);
    expectFails(ABORT, API);
  });

  test("RED CONTROL: a client header that spells the judge uri and the error does not supply them", () => {
    const forged = String.raw`node\",\"uri\":\"/api/swarm/participants/judge/subscribe\"},\"error\":\"reading: context canceled\"}`;
    expectFails(swap(swap(OTHER_ERROR, `"uri":"${SUBSCRIBE}"`, '"uri":"/api/swarm/sessions"'), '"User-Agent":["node"]', `"User-Agent":["${forged}"]`), WEB);
  });

  test("an abort on another uri or with another error never shares its group, in either order", () => {
    for (const other of [...OTHER_URIS, OTHER_ERROR]) expectSeparate(ABORT, other, WEB, ABORT_RULE);
  });

  test("uris that differ only in a number, or only past the key's 240 characters, are separate groups", () => {
    const at = (uri: string) => swap(ABORT, SUBSCRIBE, uri);
    const long = `/api/${"x".repeat(300)}`;
    expect(groupsOf([at("/api/a/1"), at("/api/a/2")], WEB)).toHaveLength(2);
    expect(groupsOf([at(`${long}/a`), at(`${long}/b`)], WEB)).toHaveLength(2);
  });

  test("repeats of the recorded abort at another time and from another client are one group", () => {
    const later = swap(swap(ABORT, "1797304827.1558514", "1797381256.0348792"), "192.0.2.10", "203.0.113.7");
    expect(groupsOf([ABORT, later], WEB).map((g) => [g.count, g.rule?.id])).toEqual([[2, ABORT_RULE]]);
  });
});

// Recorded verbatim: production preflight-20261215T015303Z, P08-log-baseline, 2026-12-15T00:52:25Z.
const OVERLOADED = String.raw`[judge:themis] {"kind":"refused","sessionId":"ef458289-2d59-4dd7-9f9b-2649bd996245","reason":"model_unavailable:429","detail":"HTTP 429: {\"error\":{\"type\":\"server_error\",\"message\":\"The inference service is overloaded. Please try again later.\"}}"}`;
const OVERLOADED_RULE = "external-judge-provider-overloaded";
const MESSAGE = "The inference service is overloaded. Please try again later.";
const OVERLOADED_503 = swap(OVERLOADED, "429", "503");
const OTHER_REFUSALS = [
  OVERLOADED_503,
  swap(swap(OVERLOADED, "model_unavailable:429", "credit_exhausted"), "HTTP 429", "HTTP 402"),
  swap(swap(OVERLOADED, "model_unavailable:429", "credit_exhausted"), MESSAGE, "Insufficient account funds"),
  swap(OVERLOADED, MESSAGE, "You have reached your account limit."),
  swap(OVERLOADED, MESSAGE, "slow down"),
  swap(OVERLOADED, MESSAGE, `${MESSAGE} Account limit reached.`),
];

describe("a judge refused by an overloaded model provider is external", () => {
  test("the recorded line passes in both modes", () => expectPasses(OVERLOADED, JUDGE, OVERLOADED_RULE, "external"));

  test("RED CONTROL: credit, an account limit, any other 429 text, a 503 and a non-judge container stay unclassified and fail", () => {
    for (const line of OTHER_REFUSALS) expectFails(line, JUDGE);
    for (const source of [API, "rm_smoke_stack_d8f827cd30-participant-agent-hermes-1"]) expectFails(OVERLOADED, source);
  });

  test("a 503 with the same text, and every other refusal, never shares its group, in either order", () => {
    for (const other of OTHER_REFUSALS) expectSeparate(OVERLOADED, other, JUDGE, OVERLOADED_RULE);
  });

  test("with a long judge name, text after the message never shares the group, in either order", () => {
    const named = swap(OVERLOADED, "[judge:themis]", `[judge:${"n".repeat(60)}]`);
    expectSeparate(named, swap(named, MESSAGE, `${MESSAGE} Account limit reached.`), JUDGE, OVERLOADED_RULE);
    const repeat = swap(named, "ef458289-2d59-4dd7-9f9b-2649bd996245", "3bd2d2ae-43d7-4bb4-9f6a-c4477e135775");
    expect(groupsOf([named, repeat], JUDGE).map((g) => [g.count, g.rule?.id])).toEqual([[2, OVERLOADED_RULE]]);
  });
});
