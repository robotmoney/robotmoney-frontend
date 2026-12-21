// The house seat egress proxy's RULES, pure (house-swarm-seats-spec.md §5.1 to
// §5.3, issue 1913). The socket behaviour is pinned by
// scripts/tests/integration/house-seat-egress.test.ts; this file pins the
// decision table and the credential parsing with no network.
import { describe, expect, test } from "bun:test";
import * as proxyModule from "../../agent/participant/egress-proxy.ts";
import {
  egressDecision,
  egressProxyUrl,
  egressRunProxyUrl,
  egressRunToken,
  identityFromAuthorization,
  readEgressConfig,
  RUN_API_ROUTES,
  SDK_SOURCE_HOSTS,
  type EgressConfig,
  type EgressIdentity,
  type EgressRequest,
} from "../../agent/participant/egress-proxy.ts";

const config: EgressConfig = {
  apiOrigin: "http://api:8787",
  inferenceHosts: ["opencode.ai"],
  seats: { "tok-a": { memberId: "m-a", role: "analyst" }, "tok-j": { memberId: "m-j", role: "judge" } },
};
const analystRun: EgressIdentity = { seat: { memberId: "m-a", role: "analyst" }, user: { kind: "run", runId: "r1" } };
const judgeRun: EgressIdentity = { seat: { memberId: "m-j", role: "judge" }, user: { kind: "run", runId: "r2" } };
const participant: EgressIdentity = { seat: { memberId: "m-a", role: "analyst" }, user: { kind: "participant" } };
const api = (pathname: string, method = "GET"): EgressRequest => ({ method, scheme: "http", host: "api", port: 8787, pathname });
const tls = (host: string): EgressRequest => ({ method: "CONNECT", scheme: "https", host, port: 443, pathname: null });

describe("egressDecision: a one-shot run", () => {
  test("GETs every §5.1 API route family", () => {
    for (const p of [
      "/api/swarm/brief",
      "/api/dashboards/regime-snapshots",
      "/api/dashboards/optimizers",
      "/api/swarm/members/m-a/takes",
      "/api/swarm/sessions",
      "/api/swarm/sessions/2026-12-17/robotmoney-allocation",
      "/api/public/analytics/archive/",
      "/api/public/analytics/sources",
    ]) {
      expect(egressDecision(config, analystRun, api(p))).toEqual({ allow: true });
    }
  });

  test("never writes to the API", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(egressDecision(config, analystRun, api("/api/swarm/brief", method)).allow).toBe(false);
    }
  });

  test("reads no route outside the list", () => {
    for (const p of ["/api/swarm/submit", "/api/swarm/admin/members", "/api/swarm/members/m-a", "/api/public/analyticsX", "/api/public/analytics/../../swarm/admin"]) {
      expect(egressDecision(config, analystRun, api(p)).allow).toBe(false);
    }
  });

  test("a seat reads only its own takes", () => {
    expect(egressDecision(config, analystRun, api("/api/swarm/members/m-a/takes")).allow).toBe(true);
    const other = egressDecision(config, analystRun, api("/api/swarm/members/m-b/takes"));
    expect(other).toEqual({ allow: false, reason: "a seat reads only its own takes" });
  });

  test("no judge-only rule remains: no export and no judge flag on a route", () => {
    expect("JUDGE_FORBIDDEN_SEGMENT" in proxyModule).toBe(false);
    for (const r of RUN_API_ROUTES) expect("judge" in r, r.name).toBe(false);
  });

  test("a judge is decided exactly as an analyst across the route table", () => {
    const judgeSameId: EgressIdentity = { seat: { memberId: "m-a", role: "judge" }, user: { kind: "run", runId: "r2" } };
    const paths = [
      ...RUN_API_ROUTES.map((r) => (r.name === "member-takes" ? "/api/swarm/members/m-a/takes" : r.name === "session" ? "/api/swarm/sessions/2026-12-17/robotmoney-allocation" : r.name === "public-analytics" ? "/api/public/analytics/scores" : r.name === "sessions" ? "/api/swarm/sessions" : r.name === "brief" ? "/api/swarm/brief" : r.name === "regime-snapshots" ? "/api/dashboards/regime-snapshots" : "/api/dashboards/optimizers")),
      "/api/swarm/members/m-b/takes",
      "/api/public/analytics/reputation/m-a",
      "/api/swarm/submit",
      "/api/swarm/admin/members",
    ];
    for (const p of paths) {
      expect(egressDecision(config, judgeSameId, api(p)), p).toEqual(egressDecision(config, analystRun, api(p)));
    }
    expect(egressDecision(config, judgeRun, api("/api/swarm/sessions")).allow).toBe(true);
    expect(egressDecision(config, judgeRun, api("/api/public/analytics/scores")).allow).toBe(true);
    expect(egressDecision(config, judgeRun, api("/api/swarm/members/m-b/takes")).allow).toBe(false);
  });

  test("reaches the inference provider and the SDK's source hosts, and nothing else", () => {
    expect(egressDecision(config, analystRun, tls("opencode.ai")).allow).toBe(true);
    for (const h of SDK_SOURCE_HOSTS) expect(egressDecision(config, analystRun, tls(h)).allow).toBe(true);
    expect(egressDecision(config, analystRun, tls("alfred.stlouisfed.org")).allow).toBe(true);
    expect(egressDecision(config, analystRun, tls("fred.stlouisfed.org")).allow).toBe(false);
    expect(egressDecision(config, analystRun, tls("example.com")).allow).toBe(false);
    expect(egressDecision(config, analystRun, { ...tls("alfred.stlouisfed.org"), port: 8443 }).allow).toBe(false);
    expect(egressDecision(config, analystRun, tls("api")).allow).toBe(false);
  });
});

describe("egressDecision: the participant", () => {
  test("reaches the API with any method, and the inference provider", () => {
    expect(egressDecision(config, participant, api("/api/swarm/submit", "POST")).allow).toBe(true);
    expect(egressDecision(config, participant, tls("opencode.ai")).allow).toBe(true);
  });
  test("reaches no SDK source or other host", () => {
    expect(egressDecision(config, participant, tls("fred.stlouisfed.org")).allow).toBe(false);
    expect(egressDecision(config, participant, tls("example.com")).allow).toBe(false);
  });
});

describe("credentials", () => {
  const basic = (user: string, token: string) => `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;
  const runToken = (seatToken: string, runId: string) => egressRunToken(seatToken, runId);
  test("the seat token is the participant; a run token is its own run", () => {
    expect(identityFromAuthorization(config, basic("participant", "tok-a"))).toEqual(participant);
    expect(identityFromAuthorization(config, basic("run-r1", runToken("tok-a", "r1")))).toEqual(analystRun);
    expect(identityFromAuthorization(config, basic("run-r2", runToken("tok-j", "r2")))).toEqual(judgeRun);
  });
  test("each credential is bound to exactly one principal: the user name cannot change it", () => {
    // A run that renames itself `participant` keeps no credential.
    expect(identityFromAuthorization(config, basic("participant", runToken("tok-a", "r1")))).toBeNull();
    // The seat token is never a run's credential.
    expect(identityFromAuthorization(config, basic("run-r1", "tok-a"))).toBeNull();
    // A run token is valid for its own run id only.
    expect(identityFromAuthorization(config, basic("run-r2", runToken("tok-a", "r1")))).toBeNull();
    // A token derived from an unknown seat names nobody.
    expect(identityFromAuthorization(config, basic("run-r1", runToken("tok-x", "r1")))).toBeNull();
  });
  test("an unknown token, a bad user or no header names none", () => {
    expect(identityFromAuthorization(config, basic("participant", "nope"))).toBeNull();
    expect(identityFromAuthorization(config, basic("participant", ""))).toBeNull();
    expect(identityFromAuthorization(config, basic("admin", "tok-a"))).toBeNull();
    expect(identityFromAuthorization(config, basic("run-a/b", runToken("tok-a", "a/b")))).toBeNull();
    expect(identityFromAuthorization(config, undefined)).toBeNull();
  });
  test("a run's proxy URL carries its own run token, never the seat token", () => {
    const url = egressRunProxyUrl("http://egress-proxy:3128", "tok-a", "r1");
    expect(url).toBe(`http://run-r1:${runToken("tok-a", "r1")}@egress-proxy:3128`);
    expect(url).not.toContain("tok-a@");
    expect(runToken("tok-a", "r1")).not.toBe(runToken("tok-a", "r2"));
  });
  test("egressProxyUrl carries the user and token", () => {
    expect(egressProxyUrl("http://egress-proxy:3128", "run-r1", "tok-a")).toBe("http://run-r1:tok-a@egress-proxy:3128");
  });
  test("readEgressConfig refuses a missing API origin and a malformed seat", () => {
    expect(() => readEgressConfig({})).toThrow(/RM_EGRESS_API_ORIGIN/);
    expect(() => readEgressConfig({ RM_EGRESS_API_ORIGIN: "http://api:8787", RM_EGRESS_SEATS: '{"t":{"memberId":"m"}}' })).toThrow(/RM_EGRESS_SEATS/);
    const ok = readEgressConfig({ RM_EGRESS_API_ORIGIN: "http://api:8787", RM_EGRESS_INFERENCE_HOSTS: "opencode.ai, x.ai", RM_EGRESS_SEATS: '{"t":{"memberId":"m","role":"judge"}}' });
    expect(ok.port).toBe(3128);
    expect(ok.config.inferenceHosts).toEqual(["opencode.ai", "x.ai"]);
  });
});
