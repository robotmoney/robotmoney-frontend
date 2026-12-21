// THE STUB-MODEL SESSION (issue 1928): one session on the e2e stack in which a
// harness analyst files a take, two scoring judges score it and the session
// publishes a weighted consensus whose 1.1 receipt verifies offline. The seats
// run on the deterministic stub model (scripts/stub-model/), so no model
// credential is read, no inference is paid for and the run does not flake.
//
// Nothing here judges, scores or files a take. The check seats three members
// through the admin API, boots the roster, creates a subject and WAITS: the real
// scheduler opens the session, the analyst's OpenCode harness runs its scripted
// tool calls through the real egress proxy, the participant signs and files the
// take, the judges answer through the real judge client, and the real finalize
// publishes. The check then reads what the API served and verifies the receipt
// with contract/src/consensus-receipt.js.
//
// It is e2e-only twice over: the stub service is rendered only for a CI boot told
// it is the e2e stack (participant-compose.ts stubModelOption), and a roster
// entry that names a stub model is refused on any other boot.
import { createPrivateKey } from "node:crypto";
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import {
  canonicalizeReceipt,
  CONSENSUS_RULE_WEIGHTED,
  path as routePath,
  RECEIPT_HARD_ASSETS_BUCKET_ORDER,
  RECEIPT_SCHEMA_VERSION_1_1,
  receiptSemanticErrors,
  ROUTES,
  validateReceipt,
} from "@robotmoney/contract";
import spec from "@robotmoney/contract/fixtures/consensus-receipt.canonicalization.json" with { type: "json" };
import publishedSchema11 from "@robotmoney/contract/fixtures/consensus-receipt.schema-1.1.json" with { type: "json" };
import { PINNED_JUDGE_MODEL } from "../../../backend/src/swarm/judge-model-policy.ts";
import { STUB_MODEL_BOOT_ENV } from "../participant-compose.ts";

/** The fixture roster: one harness analyst and two scoring judges, fixture keys only. */
export const STUB_PARTICIPANTS_FIXTURE = join("test-fixtures", "smoke", "stub-participants.fixture.json");
export const STUB_SUBJECT_ID = "e2e-stub-session";
export const STUB_EPOCH_SECONDS = 120;
export const STUB_JUDGING_SECONDS = 60;

interface FixtureEntry { name: string; privateD: string; modelKey: string; model: string; persona?: string; dailyTokenCap?: number; takeTimeoutMs?: number }
export interface StubFixture { agents: Record<string, FixtureEntry>; judges: Record<string, FixtureEntry> }

/** The Ed25519 identity whose private seed is exactly `d` (base64url). */
function identityFromSeed(d: string): { privateJwk: Record<string, unknown>; publicKeyB64: string } {
  const seed = Buffer.from(d, "base64url");
  if (seed.length !== 32 || seed.toString("base64url") !== d) throw new Error(`${d} is not a canonical 32-byte base64url seed`);
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const jwk = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, seed]), format: "der", type: "pkcs8" }).export({ format: "jwk" }) as Record<string, unknown>;
  return { privateJwk: jwk, publicKeyB64: Buffer.from(String(jwk.x), "base64url").toString("base64") };
}

/** The env the reboot runs under: the caller's, with no model credential, told it is the e2e stack. PURE. */
export function stubBootEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && k !== "OPENCODE_API_KEY") out[k] = v;
  out.CI = "true";
  out.RM_ENV = "stage";
  out[STUB_MODEL_BOOT_ENV] = "1";
  return out;
}

/** What a published session must show for the stub session to pass. PURE: returns the failures, none when it passes. */
export function stubSessionProblems(input: {
  envelope: { verified?: boolean; receipt?: Record<string, any> };
  canonical: string;
  session: Record<string, any>;
  judgeMemberIds: readonly string[];
  analystMemberId: string;
}): string[] {
  const problems: string[] = [];
  const { receipt } = input.envelope;
  if (!receipt) return ["the consensus receipt envelope carries no receipt"];
  if (receipt.schema_version !== RECEIPT_SCHEMA_VERSION_1_1) problems.push(`receipt schema_version is ${receipt.schema_version}, not ${RECEIPT_SCHEMA_VERSION_1_1}`);
  if (receipt.consensus_rule !== CONSENSUS_RULE_WEIGHTED) problems.push(`receipt consensus_rule is ${receipt.consensus_rule}, not ${CONSENSUS_RULE_WEIGHTED}`);
  if (input.envelope.verified !== true) problems.push("the API served the receipt with verified !== true");
  // Offline, with the contract module alone: the 1.1 schema (its bucket enum widened to the Hard Assets list, as the assembler does),
  // the semantic invariants, and the canonical bytes the API publishes.
  const schema = JSON.parse(
    JSON.stringify(publishedSchema11).replace(
      '["agent_tokens","conservative_defi_yield","protocol_tokens","real_world_assets"]',
      '["agent_tokens","conservative_defi_yield","hard_assets","protocol_tokens","real_world_assets"]',
    ),
  );
  const spec11 = { ...spec, schema_version: RECEIPT_SCHEMA_VERSION_1_1 };
  const structural = validateReceipt(receipt, schema);
  for (const e of structural) problems.push(`offline schema: ${e}`);
  if (structural.length === 0) {
    for (const e of receiptSemanticErrors(receipt as never, { ...spec11, canonical_bucket_order: RECEIPT_HARD_ASSETS_BUCKET_ORDER } as never)) problems.push(`offline invariant: ${e}`);
    try {
      if (canonicalizeReceipt(receipt as never, spec11 as never) !== input.canonical) problems.push("offline canonicalization does not equal the canonical bytes the API publishes");
    } catch (e) {
      problems.push(`offline canonicalization: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const signed = (receipt.analyst_signatures ?? []).map((s: { member_id: string }) => s.member_id);
  if (signed.length !== 1 || signed[0] !== input.analystMemberId) problems.push(`the receipt holds ${JSON.stringify(signed)} as its analyst signatures, not the stub analyst's one take`);
  const scoring = input.session.scoring;
  if (!scoring) problems.push("the published session carries no scoring block");
  else {
    if (scoring.rule !== CONSENSUS_RULE_WEIGHTED) problems.push(`the session's scoring rule is ${scoring.rule}`);
    const scored = (scoring.judges ?? []).filter((j: { scored?: boolean }) => j.scored).map((j: { memberId: string }) => j.memberId).sort();
    if (JSON.stringify(scored) !== JSON.stringify([...input.judgeMemberIds].sort())) problems.push(`the scoring judges are ${JSON.stringify(scored)}, not both stub judges ${JSON.stringify([...input.judgeMemberIds].sort())}`);
  }
  return problems;
}

export interface StubSessionContext {
  repoRoot: string;
  /** The instance's state directory (the roster file is written there). */
  stateDir: string;
  instance: string;
  backendUrl: string;
  operatorToken: string;
  /** Runs a command with the given env, returns its exit code. */
  run: (cmd: string[], env: Record<string, string>, label: string) => Promise<void>;
  log?: (line: string) => void;
}

async function until<T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined | false>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${what}`);
    await Bun.sleep(2000);
  }
}

/** Run the stub-model session. Throws naming every failure. */
export async function runStubModelSession(ctx: StubSessionContext): Promise<void> {
  const log = ctx.log ?? ((l: string) => console.log(l));
  if (process.env.OPENCODE_API_KEY) throw new Error("the stub-model-session check runs with OPENCODE_API_KEY unset: the stub seats read no model credential");
  const admin = { "X-Automation-Token": ctx.operatorToken, "Content-Type": "application/json" };
  const call = async (method: string, route: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${ctx.backendUrl}${route}`, { method, headers: admin, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* keep the text */ }
    return { status: res.status, body: parsed };
  };

  const fixture = JSON.parse(readFileSync(join(ctx.repoRoot, STUB_PARTICIPANTS_FIXTURE), "utf8")) as StubFixture;
  const seat = async (planted: FixtureEntry, role: "member" | "judge") => {
    const { privateJwk, publicKeyB64 } = identityFromSeed(planted.privateD);
    const created = await call("POST", ROUTES.swarm.admin.members, { name: planted.name, publicKey: publicKeyB64 });
    if (created.status !== 201 || !created.body?.member?.id || !created.body?.token) throw new Error(`seating ${planted.name} failed: HTTP ${created.status} ${JSON.stringify(created.body)}`);
    if (role === "judge") {
      const r = await call("POST", `${ROUTES.swarm.admin.members}/${encodeURIComponent(created.body.member.id)}/role`, { role: "judge", expectedVersion: created.body.member.version ?? 1 });
      if (r.status >= 300) throw new Error(`making ${planted.name} a judge failed: HTTP ${r.status} ${JSON.stringify(r.body)}`);
    }
    const { name: _n, privateD: _d, ...settings } = planted;
    return { memberId: created.body.member.id as string, publicKeyB64, privateJwk, bearer: created.body.token as string, ...settings };
  };
  const agents: Record<string, any> = {};
  const judges: Record<string, any> = {};
  for (const [k, e] of Object.entries(fixture.agents)) agents[k] = await seat(e, "member");
  for (const [k, e] of Object.entries(fixture.judges)) judges[k] = await seat(e, "judge");
  const roster = join(ctx.stateDir, "e2e-stub-roster.credentials.json");
  writeFileSync(roster, JSON.stringify({ agents, judges }), { mode: 0o600 });
  chmodSync(roster, 0o600);

  // Judging on: the pinned config model (the API's own acceptance rule), the stub seats' own model on their entries.
  // minTakes 1: the session has the one stub analyst's take. The stub judges are not in-house, so third-party judging is on.
  const config = await call("POST", ROUTES.swarm.admin.judgeConfig, { mode: "enforce", minTakes: 1, model: PINNED_JUDGE_MODEL, thirdPartyEnabled: true });
  if (config.status >= 300) throw new Error(`setting the judge config failed: HTTP ${config.status} ${JSON.stringify(config.body)}`);

  log("[stub-session] booting the roster (the stub model service starts with it)…");
  await ctx.run(
    ["bun", "scripts/smoke.ts", "--local", "volume", "--credentials", roster, "--instance", ctx.instance],
    stubBootEnv(process.env),
    "stub-model roster boot",
  );

  const subject = await call("POST", ROUTES.swarm.admin.subjects, {
    id: STUB_SUBJECT_ID,
    name: "E2E Stub Session",
    recommendationType: "bucket_weights",
    epochDuration: STUB_EPOCH_SECONDS,
    judgingDurationSeconds: STUB_JUDGING_SECONDS,
  });
  if (subject.status !== 201) throw new Error(`creating subject ${STUB_SUBJECT_ID} failed: HTTP ${subject.status} ${JSON.stringify(subject.body)}`);

  const timeout = (STUB_EPOCH_SECONDS * 1.5 + STUB_JUDGING_SECONDS + 300) * 1000;
  const published = await until(`a published session of ${STUB_SUBJECT_ID}`, timeout, async () => {
    const list = await call("GET", ROUTES.swarm.sessions);
    const rows = (list.body?.sessions ?? []) as { id: string; subjectId: string; state: string }[];
    return rows.find((r) => r.subjectId === STUB_SUBJECT_ID && r.state === "published");
  });
  log(`[stub-session] session ${published.id} published`);

  const envelope = (await call("GET", routePath(ROUTES.swarm.sessionConsensusReceipt, { id: published.id }))).body;
  const canonicalRes = await fetch(`${ctx.backendUrl}${routePath(ROUTES.swarm.sessionConsensusReceiptCanonical, { id: published.id })}`);
  const sessionBody = (await call("GET", routePath(ROUTES.swarm.sessionById, { id: published.id }))).body;
  const problems = stubSessionProblems({
    envelope,
    canonical: await canonicalRes.text(),
    session: sessionBody?.session ?? sessionBody,
    judgeMemberIds: Object.values(judges).map((j: any) => j.memberId),
    analystMemberId: Object.values(agents)[0].memberId,
  });
  if (problems.length > 0) throw new Error(`the stub-model session did not verify:\n  - ${problems.join("\n  - ")}`);
  log(`[stub-session] session ${published.id}: reputation-weighted-v1, schema 1.1, two scoring judges, receipt verifies offline ✓`);
}
