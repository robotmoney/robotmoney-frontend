// Issue #325: the swarm-apply payload is deliberately minimal
// ({name, contact, lens?, publicKey}, §11 R6, D21), so there is no other
// route by which an admitted member ever acquires a tagline/mandate/biases/
// voiceMd/mode/operator/avatar. This exercises the self-service fill-in route
// the issue recommends (option B): POST /api/swarm/members/:id/profile,
// behind the member's own bearer token, both at the domain layer
// (ic.updateMemberProfile) and over the real HTTP dispatcher (handleSwarm)
// so a route-level regression (path parsing, bearer extraction, JSON body
// validation) is caught too, not just the domain function in isolation.
import { test, expect } from "bun:test";
import * as ic from "../src/swarm/domain.ts";
import { path as routePath, ROUTES } from "@robotmoney/contract";
import { sql } from "../src/db/client.ts";
import { handleSwarm } from "../src/api/routes/swarm.ts";
import { useCleanDatabase } from "./support/clean-db.ts";

const rid = (p: string) => `${p}_${crypto.randomUUID().slice(0, 8)}`;

// Own database per file, cloned from the migrated template — the roster this
// file admits into is its own, with no reset of anyone else's rows.
useCleanDatabase(import.meta.file);

// registerMember is the privileged apply+activate shortcut (smoke/E2E harness) —
// it mints an ACTIVE member with an ACTIVE key + bearer token in one shot, the
// same end state `apply → admin activate → claim` produces for a real member.
async function activeMember() {
  const id = rid("m");
  const r = await ic.registerMember({ memberId: id, name: id, publicKey: `pk_${id}` });
  // registerMember returns {ok:false, status, error} (not a token) when the
  // roster cap is hit — fail loudly here rather than let a bogus token flow
  // downstream to a confusing auth failure far from the real cause.
  if (!("token" in r) || !r.token) throw new Error(`activeMember(): registerMember failed for ${id}: ${JSON.stringify(r)}`);
  return { id, token: r.token };
}

function postProfile(id: string, token: string | null, body: unknown) {
  const req = new Request(`http://test${routePath(ROUTES.swarm.memberProfile, { id })}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return handleSwarm(req, new URL(req.url));
}

test("updateMemberProfile writes only the fields present in the patch, leaving the rest untouched", async () => {
  const member = await activeMember();
  // Every profile field is null on a freshly-admitted member — this is
  // exactly the bug the issue describes.
  const before = await ic.getMember(member.id);
  expect(before?.tagline).toBeNull();
  expect(before?.mandate).toBeNull();
  expect(before?.biases).toBeNull();

  const first = await ic.updateMemberProfile(member.token, member.id, {
    tagline: "Risk officer. Reads the composite.",
    biases: ["pro-diversification", "anti-reflexivity"],
  });
  expect(first.status).toBe(200);
  expect((first as any).member.tagline).toBe("Risk officer. Reads the composite.");
  expect((first as any).member.biases).toEqual(["pro-diversification", "anti-reflexivity"]);
  expect((first as any).member.mandate).toBeNull(); // untouched

  // A second, disjoint patch must not clobber the first write's fields.
  // `operator` here is an ordinary display value, not the reserved in-house
  // one (see the dedicated test below for that refusal) — issue #925.
  const second = await ic.updateMemberProfile(member.token, member.id, {
    mandate: "Read the subject's portfolio for what breaks.",
    mode: "pull",
    operator: "peaq",
  });
  expect(second.status).toBe(200);
  const after = await ic.getMember(member.id);
  expect(after?.tagline).toBe("Risk officer. Reads the composite."); // still there
  expect(after?.biases).toEqual(["pro-diversification", "anti-reflexivity"]); // still there
  expect(after?.mandate).toBe("Read the subject's portfolio for what breaks.");
  expect(after?.mode).toBe("pull");
  expect(after?.operator).toBe("peaq");
});

// Issue #925, re-armed by D52: the judge's third-party gate is keyed on
// `operator` (swarm/domain.ts submitJudgement), so a self-declared
// `operator: 'robotmoney'` would pass as in-house. The route refuses the
// literal here, and updateMemberProfile refuses it at the writer too
// (swarm-judge-third-party-flag.test.ts).
test("POST /api/swarm/members/:id/profile refuses a self-service operator write of 'robotmoney' (any case), but an ordinary value still succeeds", async () => {
  const member = await activeMember();

  // Exercised over the real route: the refusal lives in validateMemberProfile,
  // which the route calls BEFORE ic.updateMemberProfile ever sees a patch —
  // calling the domain function directly would skip validation entirely.
  for (const forged of ["robotmoney", "RobotMoney", "ROBOTMONEY"]) {
    const rejected = await postProfile(member.id, member.token, { operator: forged });
    expect(rejected?.status).toBe(400);
    expect((rejected?.body as any).error).toContain("robotmoney");
  }
  const row = await ic.getMember(member.id);
  expect(row?.operator).toBeNull(); // none of the rejected attempts wrote anything

  const ok = await postProfile(member.id, member.token, { operator: "self" });
  expect(ok?.status).toBe(200);
  expect((ok?.body as any).member.operator).toBe("self");
});

// Issue #925: the audit trail gap. Previously the self-service update_profile
// audit row logged only `{ memberId }`; an admin investigating a suspected
// forgery after the fact had no record of which fields were ever touched.
test("updateMemberProfile's audit row names the changed fields, mirroring the admin path's style", async () => {
  const member = await activeMember();
  await ic.updateMemberProfile(member.token, member.id, { tagline: "hello", mode: "pull" });

  const rows = await sql`
    SELECT scope FROM audit_log WHERE actor = ${member.id} AND action = 'update_profile' ORDER BY id DESC LIMIT 1`;
  expect(rows).toHaveLength(1);
  const scope = (rows[0] as any).scope;
  expect(scope.memberId).toBe(member.id);
  expect(new Set(scope.fields)).toEqual(new Set(["tagline", "mode"]));
});

test("updateMemberProfile rejects an unknown/invalid token (401) and a token/member mismatch (403)", async () => {
  const a = await activeMember();
  const b = await activeMember();

  const noToken = await ic.updateMemberProfile("not-a-real-token", a.id, { tagline: "x" });
  expect(noToken.status).toBe(401);

  // b's token is valid, but it may not write a's profile.
  const mismatched = await ic.updateMemberProfile(b.token, a.id, { tagline: "x" });
  expect(mismatched.status).toBe(403);

  // a's own row is untouched by the rejected attempts.
  const row = await ic.getMember(a.id);
  expect(row?.tagline).toBeNull();
});

test("POST /api/swarm/members/:id/profile over the real route: 401 without a bearer token, 403 for another member's id, 200 for its own", async () => {
  const a = await activeMember();
  const b = await activeMember();

  const missing = await postProfile(a.id, null, { tagline: "hello" });
  expect(missing?.status).toBe(401);

  const wrongOwner = await postProfile(a.id, b.token, { tagline: "hello" });
  expect(wrongOwner?.status).toBe(403);

  const ok = await postProfile(a.id, a.token, {
    tagline: "peaq's first non-human team member.",
    mandate: "Evaluate the subject as a fellow agent in the machine economy.",
    biases: ["pro-machine-economy", "open-about-self-interest"],
    voiceMd: "# Voice\nlowercase throughout, no terminal periods.",
    mode: "pull",
    operator: "peaq",
    avatar: { path: "/avatars/swarm/a.jpg", source_url: null, credit: "test" },
  });
  expect(ok?.status).toBe(200);
  expect((ok?.body as any).member.tagline).toBe("peaq's first non-human team member.");
  expect((ok?.body as any).member.avatar).toEqual({ path: "/avatars/swarm/a.jpg", source_url: null, credit: "test" });

  // GET /api/swarm/members/:id now reflects the profile — the exact
  // content-parity gap the issue reports (previously null for every
  // API-created member).
  const fetched = await handleSwarm(
    new Request(`http://test${routePath(ROUTES.swarm.member, { id: a.id })}`),
    new URL(`http://test${routePath(ROUTES.swarm.member, { id: a.id })}`),
  );
  expect((fetched?.body as any).mandate).toBe("Evaluate the subject as a fellow agent in the machine economy.");
  expect((fetched?.body as any).mode).toBe("pull");
});

test("POST /api/swarm/members/:id/profile rejects unknown fields, an empty body, and malformed biases/avatar", async () => {
  const member = await activeMember();

  const unknownField = await postProfile(member.id, member.token, { name: "not allowed here" });
  expect(unknownField?.status).toBe(400);
  expect((unknownField?.body as any).error).toContain("unknown field");

  const empty = await postProfile(member.id, member.token, {});
  expect(empty?.status).toBe(400);

  const badBiases = await postProfile(member.id, member.token, { biases: "not-an-array" });
  expect(badBiases?.status).toBe(400);

  const badBiasesEntry = await postProfile(member.id, member.token, { biases: ["ok", 42] });
  expect(badBiasesEntry?.status).toBe(400);

  const badAvatar = await postProfile(member.id, member.token, { avatar: ["not", "an", "object"] });
  expect(badAvatar?.status).toBe(400);

  const emptyTagline = await postProfile(member.id, member.token, { tagline: "   " });
  expect(emptyTagline?.status).toBe(400);

  // None of the rejected attempts wrote anything.
  const row = await ic.getMember(member.id);
  expect(row?.tagline).toBeNull();
  expect(row?.biases).toBeNull();
});

// ── Issue 1808: the member's own holdings disclosure ────────────────────────
function getPublic(route: string, params: Record<string, string> = {}) {
  const url = `http://test${routePath(route, params)}`;
  return handleSwarm(new Request(url), new URL(url));
}

test("issue 1808: a member that never stated holdings serves null text and null date on the member and roster reads", async () => {
  const member = await activeMember();
  const one = (await getPublic(ROUTES.swarm.member, { id: member.id }))?.body as any;
  expect(one.holdings).toBeNull();
  expect(one.holdingsSetAt).toBeNull();
  const roster = (await getPublic(ROUTES.swarm.members))?.body as any;
  const row = (Array.isArray(roster) ? roster : roster.members).find((m: any) => m.id === member.id);
  expect(row).toBeDefined();
  expect(row.holdings).toBeNull();
  expect(row.holdingsSetAt).toBeNull();
});

test("issue 1808: a member's own holdings write is stored and served with the write time, a change moves the date forward, and a clear nulls both", async () => {
  const member = await activeMember();

  const before = Date.now();
  const set = await postProfile(member.id, member.token, { holdings: "12,000 WOON, held since launch" });
  const after = Date.now();
  expect(set?.status).toBe(200);
  expect((set?.body as any).member.holdings).toBe("12,000 WOON, held since launch");

  const read = (await getPublic(ROUTES.swarm.member, { id: member.id }))?.body as any;
  expect(read.holdings).toBe("12,000 WOON, held since launch");
  const firstAt = Date.parse(read.holdingsSetAt);
  expect(firstAt).toBeGreaterThanOrEqual(before - 1000);
  expect(firstAt).toBeLessThanOrEqual(after + 1000);

  // The roster read serves the same text and date.
  const roster = (await getPublic(ROUTES.swarm.members))?.body as any;
  const rosterRow = (Array.isArray(roster) ? roster : roster.members).find((m: any) => m.id === member.id);
  expect(rosterRow.holdings).toBe("12,000 WOON, held since launch");
  expect(rosterRow.holdingsSetAt).toBe(read.holdingsSetAt);

  // A write of another field leaves the disclosure and its date as they were.
  await postProfile(member.id, member.token, { tagline: "unrelated" });
  const untouched = (await getPublic(ROUTES.swarm.member, { id: member.id }))?.body as any;
  expect(untouched.holdings).toBe("12,000 WOON, held since launch");
  expect(untouched.holdingsSetAt).toBe(read.holdingsSetAt);

  await Bun.sleep(20);
  const changed = await postProfile(member.id, member.token, { holdings: "sold half: 6,000 WOON" });
  expect(changed?.status).toBe(200);
  const reread = (await getPublic(ROUTES.swarm.member, { id: member.id }))?.body as any;
  expect(reread.holdings).toBe("sold half: 6,000 WOON");
  expect(Date.parse(reread.holdingsSetAt)).toBeGreaterThan(firstAt);

  const cleared = await postProfile(member.id, member.token, { holdings: null });
  expect(cleared?.status).toBe(200);
  const gone = (await getPublic(ROUTES.swarm.member, { id: member.id }))?.body as any;
  expect(gone.holdings).toBeNull();
  expect(gone.holdingsSetAt).toBeNull();
});

test("issue 1808: a member token cannot write another member's holdings (403, row unchanged), and a malformed statement is refused", async () => {
  const a = await activeMember();
  const b = await activeMember();
  await postProfile(a.id, a.token, { holdings: "a's own statement" });
  const before = (await getPublic(ROUTES.swarm.member, { id: a.id }))?.body as any;

  const forged = await postProfile(a.id, b.token, { holdings: "forged by b" });
  expect(forged?.status).toBe(403);
  const forgedClear = await postProfile(a.id, b.token, { holdings: null });
  expect(forgedClear?.status).toBe(403);

  const after = (await getPublic(ROUTES.swarm.member, { id: a.id }))?.body as any;
  expect(after.holdings).toBe("a's own statement");
  expect(after.holdingsSetAt).toBe(before.holdingsSetAt);

  for (const bad of ["   ", 42, ["x"], "x".repeat(4001)]) {
    const r = await postProfile(a.id, a.token, { holdings: bad });
    expect(r?.status).toBe(400);
  }
  const still = (await getPublic(ROUTES.swarm.member, { id: a.id }))?.body as any;
  expect(still.holdings).toBe("a's own statement");
});
