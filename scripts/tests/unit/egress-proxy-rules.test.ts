// The house seat egress proxy's RULES, pure (house-swarm-seats-spec.md §5.1 to
// §5.3, issue 1913). The socket behaviour is pinned by
// scripts/tests/integration/house-seat-egress.test.ts; this file pins the
// decision table and the credential parsing with no network.
import { describe, expect, test } from "bun:test";
import {
  egressDecision,
  egressProxyUrl,
  identityFromAuthorization,
  readEgressConfig,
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

  test("an analyst reads only its own takes", () => {
    expect(egressDecision(config, analystRun, api("/api/swarm/members/m-a/takes")).allow).toBe(true);
    const other = egressDecision(config, analystRun, api("/api/swarm/members/m-b/takes"));
    expect(other).toEqual({ allow: false, reason: "an analyst reads only its own takes" });
  });

  test("a judge reads no score or reputation route", () => {
    expect(egressDecision(config, judgeRun, api("/api/public/analytics/scores")).allow).toBe(false);
    expect(egressDecision(config, judgeRun, api("/api/public/analytics/reputation/m-a")).allow).toBe(false);
    expect(egressDecision(config, judgeRun, api("/api/swarm/brief")).allow).toBe(true);
  });

  test("reaches the inference provider and the SDK's source hosts, and nothing else", () => {
    expect(egressDecision(config, analystRun, tls("opencode.ai")).allow).toBe(true);
    for (const h of SDK_SOURCE_HOSTS) expect(egressDecision(config, analystRun, tls(h)).allow).toBe(true);
    expect(egressDecision(config, analystRun, tls("example.com")).allow).toBe(false);
    expect(egressDecision(config, analystRun, { ...tls("fred.stlouisfed.org"), port: 8443 }).allow).toBe(false);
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
  test("a seat token and a user name an identity", () => {
    expect(identityFromAuthorization(config, basic("participant", "tok-a"))).toEqual(participant);
    expect(identityFromAuthorization(config, basic("run-r1", "tok-a"))).toEqual(analystRun);
  });
  test("an unknown token, a bad user or no header names none", () => {
    expect(identityFromAuthorization(config, basic("participant", "nope"))).toBeNull();
    expect(identityFromAuthorization(config, basic("admin", "tok-a"))).toBeNull();
    expect(identityFromAuthorization(config, basic("run-a/b", "tok-a"))).toBeNull();
    expect(identityFromAuthorization(config, undefined)).toBeNull();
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
