// The default-deny log inventory both gates grade (scripts/lib/gate/).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  classify,
  inventory,
  inventoryVerdict,
  lineLevel,
  renderInventory,
  validateRules,
  type ClassificationRule,
} from "../../lib/gate/log-inventory.ts";

const rules: ClassificationRule[] = [
  { id: "guard", match: "is immutable: DELETE is not permitted", class: "expected", reason: "the guard probe must be refused" },
  { id: "gecko", match: "geckoterminal.*throttled", class: "external", reason: "third-party rate limit, degraded around" },
  { id: "ro", match: "read-only transaction", class: "known-issue", issue: "1035", reason: "cluster read-only as its disk fills" },
];

describe("inventory", () => {
  test("groups error- and warning-like lines by normalised message, with counts and first/last", () => {
    const g = inventory("api", [
      { ts: "2026-09-25T10:00:00Z", text: "job 1 failed: boom" },
      { ts: "2026-09-25T11:00:00Z", text: "job 2 failed: boom" },
      { ts: "2026-09-25T11:30:00Z", text: "retrying in 500ms" },
      { ts: "2026-09-25T12:00:00Z", text: "all good" },
    ]);
    expect(g.map((x) => [x.level, x.key, x.count, x.first, x.last])).toEqual([
      ["ERROR", "job <n> failed: boom", 2, "2026-09-25T10:00:00Z", "2026-09-25T11:00:00Z"],
      ["WARN", "retrying in <n>ms", 1, "2026-09-25T11:30:00Z", "2026-09-25T11:30:00Z"],
    ]);
  });

  test("the level words cover what production actually logged on 2026-09-25", () => {
    for (const l of ["cannot execute UPDATE in a read-only transaction", "No space left on device... could not extend file", "permission denied for table x", "The socket connection was closed unexpectedly: request timed out"]) {
      expect(lineLevel(l)).toBe("ERROR");
    }
    expect(lineLevel("level=warning msg=x")).toBe("WARN");
    expect(lineLevel("session published")).toBeNull();
  });
});

describe("default deny", () => {
  const groups = classify(
    [
      ...inventory("db", [{ ts: null, text: "ERROR: ledger is immutable: DELETE is not permitted on t" }]),
      ...inventory("worker", [{ ts: null, text: "PostgresError: cannot execute UPDATE in a read-only transaction" }]),
      ...inventory("producer", [{ ts: null, text: "[geckoterminal] still throttled (HTTP 429)" }]),
      ...inventory("api", [{ ts: null, text: "something brand new failed" }]),
    ],
    rules,
  );

  test("an unclassified error fails in every mode", () => {
    for (const mode of ["baseline", "post-release"] as const) {
      const v = inventoryVerdict(groups, mode);
      expect(v.unclassifiedErrors).toBe(1);
      expect(v.failures.join("\n")).toContain('unclassified error — api: ×1 "something brand new failed"');
    }
  });

  test("a known issue is a warning in a baseline and a failure after the release", () => {
    expect(inventoryVerdict(groups, "baseline").warnings.join("\n")).toContain("known issue ro (1035)");
    expect(inventoryVerdict(groups, "post-release").failures.join("\n")).toContain("known issue ro (1035) still present after the release");
  });

  test("a known issue may be tolerated after the release only with a written reason", () => {
    const tolerant = classify(inventory("w", [{ ts: null, text: "read-only transaction x" }]), [{ ...rules[2]!, tolerateAfterRelease: "provider-side, tracked" }]);
    expect(inventoryVerdict(tolerant, "post-release").failures).toEqual([]);
  });

  test("the rendered inventory marks every unclassified group", () => {
    expect(renderInventory(groups).join("\n")).toContain("**UNCLASSIFIED**");
  });
});

describe("the committed classification file", () => {
  const file = JSON.parse(readFileSync(join(import.meta.dir, "../../lib/gate/log-classifications.json"), "utf8"));

  test("every rule is valid: an id, a compiling regex, a class and a real reason", () => {
    expect(() => validateRules(file)).not.toThrow();
  });

  test("every known issue names its issue", () => {
    for (const r of validateRules(file).filter((x) => x.class === "known-issue")) expect(r.issue).toBeTruthy();
  });

  test("validation rejects a rule with no reason", () => {
    expect(() => validateRules([{ id: "x", match: "y", class: "expected", reason: "" }])).toThrow("reason");
  });

  test("production's 2026-09-25 read-only and disk-full lines are known issues, not silently expected", () => {
    const committed = validateRules(file);
    const g = classify(inventory("w", [
      { ts: null, text: "PostgresError: cannot execute UPDATE in a read-only transaction" },
      { ts: null, text: 'PostgresError: could not write to file "base/pgsql_tmp/x": No space left on device' },
    ]), committed);
    expect(g.map((x) => x.rule?.class)).toEqual(["known-issue", "known-issue"]);
  });
});

describe("main's services against the committed classifications (default deny, with red controls)", () => {
  const committed = validateRules(JSON.parse(readFileSync(join(import.meta.dir, "../../lib/gate/log-classifications.json"), "utf8")));
  const sid = "3bd2d2ae-43d7-4bb4-9f6a-c4477e135775";
  const agent = (rest: string) => `[agent:athena] {"sessionId":"${sid}","memberId":"m1",${rest}}`;
  const judge = (reason: string) => `[judge:rm-judge] {"kind":"refused","sessionId":"${sid}","reason":"${reason}","detail":"x"}`;
  const verdictOf = (source: string, lines: string[], rules = committed) =>
    inventoryVerdict(classify(inventory(source, lines.map((text) => ({ ts: null, text }))), rules), "post-release", "v0.6.0");

  const timeout = agent('"oneShot":"timeout","submission":null,"durationMs":120000,"reason":"opencode inference timed out after 120000ms"');
  const rejected = agent('"oneShot":"ok","submission":"refused","nonce":"n1","durationMs":900,"reason":"weights_not_canonical_four: this take names {a, b}"');

  test("a participant's model timeout and a rejected take are external outcomes: reported, not failing", () => {
    const g = classify(inventory("participant-agent-athena", [timeout, rejected].map((text) => ({ ts: null, text }))), committed);
    expect(g.map((x) => [x.rule?.id, x.rule?.class])).toEqual([
      ["external-participant-take-timeout", "external"],
      ["external-participant-take-rejected", "external"],
    ]);
    expect(verdictOf("participant-agent-athena", [timeout, rejected]).failures).toEqual([]);
  });

  test("a judge's model timeout is external", () => {
    expect(verdictOf("participant-judge-rm", [judge("model_timeout")]).failures).toEqual([]);
  });

  test("RED CONTROL: a dead judge (credit, credential, model, runner) is unclassified and fails", () => {
    for (const reason of ["credit_exhausted", "credential_rejected", "model_not_supported", "model_unconfigured", "runner"]) {
      const v = verdictOf("participant-judge-rm", [judge(reason)]);
      expect(v.unclassifiedErrors).toBe(1);
      expect(v.failures.join("\n")).toContain("unclassified error");
    }
  });

  test("RED CONTROL: a refusal that is not a model outcome (a closed window) is unclassified and fails", () => {
    const closed = agent('"oneShot":"ok","submission":"refused","nonce":"n1","durationMs":9,"reason":"window_closed"');
    expect(verdictOf("participant-agent-athena", [closed]).failures.join("\n")).toContain("unclassified error");
  });

  test("RED CONTROL: a brand-new error in any service fails, and so does the same timeout once its rule is gone", () => {
    expect(verdictOf("system-scheduler", ["[system-scheduler] automation token rejected: 401 — unhealthy until restarted"]).failures).toHaveLength(1);
    expect(verdictOf("website-server", ["2026/10/03 [error] 7#7: *1 open() failed"]).failures).toHaveLength(1);
    expect(verdictOf("participant-agent-athena", [timeout], []).failures).toHaveLength(1);
  });

  // Issue 1627: the immutable website-server's Caddy access log, one JSON line
  // per request. The samples are real lines from the image, with the client's
  // URI and user agent carrying error words.
  const csp = "default-src 'self'; script-src 'self' 'unsafe-eval' https://challenges.cloudflare.com; object-src 'none'";
  const caddyAccess = (level: "info" | "error", uri: string, status: number, ua = "curl/8.5.0") =>
    `{"level":"${level}","ts":1794548374.5513544,"logger":"http.log.access.log0","msg":"handled request","request":{"remote_ip":"172.17.0.1","remote_port":"57074","client_ip":"172.17.0.1","proto":"HTTP/1.1","method":"GET","host":"localhost:32809","uri":"${uri}","headers":{"Accept":["*/*"],"User-Agent":["${ua}"]}},"bytes_read":0,"user_id":"","duration":0.000119119,"size":0,"status":${status},"resp_headers":{"Cache-Control":["public, max-age=300"],"Content-Security-Policy":["${csp}"],"Referrer-Policy":["strict-origin-when-cross-origin"],"X-Content-Type-Options":["nosniff"],"Server":["Caddy"]}}`;

  test("the Caddy website-server's access lines below 500 are expected, whatever words the client put in them", () => {
    const lines = [
      caddyAccess("info", "/regime?state=failed", 200),
      caddyAccess("info", "/error.php?SERVER_NAME=fatal", 404),
      caddyAccess("info", "/assets/js/app/missing.js", 404, "timeout-scanner/1.0 (invalid)"),
    ];
    for (const l of lines) expect(lineLevel(l)).toBe("ERROR");
    const g = classify(inventory("rm_stage-website-server-1", lines.map((text) => ({ ts: null, text }))), committed);
    expect(g.map((x) => x.rule?.id)).toEqual(lines.map(() => "expected-caddy-access-line-below-5xx"));
    expect(verdictOf("rm_stage-website-server-1", lines).failures).toEqual([]);
  });

  test("RED CONTROL: a Caddy 5xx access line, a forged prefix and the same line from another container stay unclassified", () => {
    expect(verdictOf("website-server", [caddyAccess("error", "/api/swarm/x", 502)]).failures).toHaveLength(1);
    // A client cannot open a line: its words sit inside the request object, after the prefix.
    const forgedUa = caddyAccess("error", "/x?failed", 500, '{\\"level\\":\\"info\\",\\"logger\\":\\"http.log.access\\"');
    expect(verdictOf("website-server", [forgedUa]).failures).toHaveLength(1);
    expect(verdictOf("api", [caddyAccess("info", "/x?state=failed", 200)]).failures).toHaveLength(1);
  });

  // Issue 1754: the archive's backup record answers 503 + Retry-After while it builds (RECORD_WAIT_MS).
  const record = "/api/public/analytics/archive/csv/2026-11-27T000000Z/backup.json";
  test("a Caddy 503 for a backup record still being built is expected", () => {
    const line = caddyAccess("error", record, 503, "Bun/1.4.4");
    const g = classify(inventory("rm_prod-website-server-1", [{ ts: null, text: line }]), committed);
    expect(g.map((x) => x.rule?.id)).toEqual(["expected-caddy-archive-record-building-503"]);
    expect(verdictOf("rm_prod-website-server-1", [line]).failures).toEqual([]);
  });

  test("a Caddy access line groups by its method, URI and status, so a 502 never hides in a 503's group", () => {
    const g = classify(inventory("website-server", [caddyAccess("error", record, 503), caddyAccess("error", record, 502), caddyAccess("error", record, 503, "other/1.0")].map((text) => ({ ts: null, text }))), committed);
    expect(g.map((x) => [x.count, x.rule?.id ?? null])).toEqual([[2, "expected-caddy-archive-record-building-503"], [1, null]]);
  });

  test("RED CONTROL: another status, another archive path, a forged URI or status, or another container stays unclassified", () => {
    expect(verdictOf("website-server", [caddyAccess("error", record, 502)]).failures).toHaveLength(1);
    expect(verdictOf("website-server", [caddyAccess("error", record, 500)]).failures).toHaveLength(1);
    expect(verdictOf("website-server", [caddyAccess("error", "/api/public/analytics/archive/csv/2026-11-27T000000Z/data/x.2026-11-26T000000Z_2026-11-27T000000Z.csv.gz", 503)]).failures).toHaveLength(1);
    expect(verdictOf("website-server", [caddyAccess("error", "/api/swarm/x", 503)]).failures).toHaveLength(1);
    expect(verdictOf("website-server", [caddyAccess("error", `${record}?x`, 503)]).failures).toHaveLength(1);
    // A client's words are escaped, so a header cannot supply the status or the URI field.
    expect(verdictOf("website-server", [caddyAccess("error", "/api/swarm/x", 500, `\\",\\"uri\\":\\"${record}\\",\\"status\\":503,`)]).failures).toHaveLength(1);
    expect(verdictOf("api", [caddyAccess("error", record, 503)]).failures).toHaveLength(1);
  });

  // Issue 1754: production's v0.11.0 cutover logs.
  test("a FRED series 404 or 5xx and an unreachable multpl are external; other shapes stay unclassified", () => {
    const fred = (status: string, id = "DFII10") => `[extract] fetch ${id} (fred) FAILED: ${status} for https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=2010-01-01`;
    const shiller = (why: string) => `[shiller] datahub fallback only: 1713 rows (multpl failed: ${why})`;
    expect(verdictOf("analytics-producer", [fred("404 Not Found"), fred("503 Service Unavailable", "MTSDS133FMS"), shiller("ECONNREFUSED: Unable to connect. Is the computer able to access the url?")]).failures).toEqual([]);
    // red controls: a 400, a 403, '0 rows' and another container stay unclassified.
    expect(verdictOf("analytics-producer", [fred("400 Bad Request")]).failures).toHaveLength(1);
    expect(verdictOf("analytics-producer", [fred("403 Forbidden")]).failures).toHaveLength(1);
    expect(verdictOf("analytics-producer", [shiller("0 rows")]).failures).toHaveLength(1);
    expect(verdictOf("api", [fred("404 Not Found")]).failures).toHaveLength(1);
  });

  // Issue 1927: fetchFred reads ALFRED's latest vintage, since fredgraph.csv refuses automated clients.
  test("a FRED series 404, 429 or 5xx from ALFRED's alfredgraph.csv is external; a 400 or 403 there stays unclassified", () => {
    const alfred = (status: string, id = "T10Y2Y") => `[extract] fetch ${id} (fred) FAILED: ${status} for https://alfred.stlouisfed.org/graph/alfredgraph.csv?id=${id}&cosd=2010-01-01`;
    expect(verdictOf("analytics-producer", [alfred("404 Not Found"), alfred("429 Too Many Requests", "ICSA"), alfred("503 Service Unavailable", "MTSDS133FMS")]).failures).toEqual([]);
    expect(classify(inventory("analytics-producer", [{ ts: null, text: alfred("429 Too Many Requests") }]), committed)[0]!.rule?.id).toBe("external-fred-series-http-error");
    // the old fredgraph.csv URL still classifies on a 429.
    expect(classify(inventory("analytics-producer", [{ ts: null, text: "[extract] fetch ICSA (fred) FAILED: 429 Too Many Requests for https://fred.stlouisfed.org/graph/fredgraph.csv?id=ICSA&cosd=2010-01-01" }]), committed)[0]!.rule?.id).toBe("external-fred-series-http-error");
    // red controls: a refusal says the request is wrong, and another host or container stays unclassified.
    expect(verdictOf("analytics-producer", [alfred("403 Forbidden")]).failures).toHaveLength(1);
    expect(verdictOf("analytics-producer", [alfred("400 Bad Request")]).failures).toHaveLength(1);
    expect(verdictOf("analytics-producer", [alfred("404 Not Found").replace("alfred.stlouisfed.org", "alfred.example.org")]).failures).toHaveLength(1);
    expect(verdictOf("api", [alfred("404 Not Found")]).failures).toHaveLength(1);
  });

  test("lines of components main retired are no longer excused", () => {
    for (const line of [
      "swarm session failed (stack still running): independent analytics producer exited 1 for regime",
      "member-session-client failed: opencode inference timed out after 120000ms",
      "job 12 (swarm.judge) failed, retry in 30s: judge produced no judgement (model_timeout)",
      "[window] session read failed (attempt 2): GET /api/swarm/sessions/x -> HTTP 502; retrying",
    ]) {
      expect(verdictOf("old", [line]).failures).toHaveLength(1);
    }
  });

  test("a participant that cannot start is fatal in the log scan", async () => {
    const { classifyLog } = await import("../../twin-gate.ts");
    const v = classifyLog(["participant judge rm-judge refuses to subscribe: apiReachable=true tokenValid=false serverMemberId=none expected=m9"], []);
    expect([...v.fatal.keys()]).toEqual(["refuses to subscribe"]);
  });
});

// Issue 1971: the group key was cut at 240 characters, so a long path hid the error code and the path's own end.
describe("an api error line is grouped by its whole path and its error code", () => {
  const LONG = `/api/public/analytics/archive/csv/${"segment-of-a-long-path/".repeat(12)}file`;
  const group = (texts: string[], r: ClassificationRule[] = []) =>
    classify(inventory("api", texts.map((text) => ({ ts: null, text }))), r).map((g) => [g.count, g.rule?.id ?? null]);
  const rule = (id: string, code: string): ClassificationRule => ({ id, match: `^api error \\(503 /[^\\s)]*\\) ${code}`, class: "expected", reason: "constructed for this test" });

  test("two codes on one path of more than 240 characters are two groups, each under its own rule or none", () => {
    expect(LONG.length).toBeGreaterThan(240);
    const lines = ["CONNECT_TIMEOUT:", "57P01:", "57P02:", "db_saturated gate=batch:", "db_saturated gate=request:"].map((code) => `api error (503 ${LONG}) ${code} 92 |           grant`);
    expect(group([...lines, lines[0]!], [rule("timeout", "CONNECT_TIMEOUT:"), rule("batch", "db_saturated gate=batch:")]))
      .toEqual([[2, "timeout"], [1, null], [1, null], [1, "batch"], [1, null]]);
    // The report of an unclassified group names its code, however long the path is.
    const groups = classify(inventory("api", lines.map((text) => ({ ts: null, text }))), []);
    for (const code of ["57P01:", "57P02:"]) {
      expect(inventoryVerdict(groups, "baseline").failures.filter((f) => f.includes(code))).toHaveLength(1);
      expect(renderInventory(groups).filter((l) => l.includes(code))).toHaveLength(1);
    }
  });

  test("two paths that differ only after character 240 are two groups, and repeats of one line are one", () => {
    const line = (end: string) => `api error (503 ${LONG}${end}): PostgresError: canceling statement due to statement timeout`;
    expect(group([line("/a"), line("/b"), line("/a"), line("/7"), line("/8")])).toEqual([[2, null], [1, null], [1, null], [1, null]]);
  });

  test("the status separates groups, and only the numbers of the message after the code are collapsed", () => {
    const line = (status: number, ms: number) => `api error (${status} /api/x/1): Error: no answer in ${ms} ms`;
    expect(group([line(500, 10), line(500, 20), line(503, 10)])).toEqual([[2, null], [1, null]]);
    expect(inventory("api", [{ ts: null, text: line(500, 10) }])[0]!.key).toBe("api error (500 /api/x/1): Error: no answer in <n> ms");
  });
});
