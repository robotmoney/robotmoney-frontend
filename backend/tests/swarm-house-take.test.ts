// Issue 1914: a constructed house take (CONSTRUCTED TEST DATA, not model output).
//
// scripts/tests/fixtures/house-take/constructed-draft.json is a hand-built draft
// that satisfies the runner's eight final-gate checks. Here the gate accepts it,
// and the API accepts its signed form with no `view_fields_required_from` warning
// the day before the grace date and no `view_fields_required` refusal on it,
// with `overLimit` false. Real inference is proven on the stage rehearsal.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalizeSubmission, RECEIPT_HARD_ASSETS_BUCKET_ORDER } from "@robotmoney/contract";
import * as ic from "../src/swarm/domain.ts";
import { sql } from "../src/db/client.ts";
import { generateKeyPair, signMessage } from "../src/lib/signing.ts";
import { runFinalGate, type GateContext } from "../../scripts/agent/participant/final-gate.ts";
import { useCleanDatabase } from "./support/clean-db.ts";

useCleanDatabase(import.meta.file);

const ROOT = join(import.meta.dir, "..", "..");
const FIXTURE = JSON.parse(readFileSync(join(ROOT, "scripts", "tests", "fixtures", "house-take", "constructed-draft.json"), "utf8")) as { _constructed_test_data: string; draft: Record<string, any> };
const OPTIMIZERS = JSON.parse(readFileSync(join(ROOT, "frontend", "public", "data", "optimizers.json"), "utf8"));
const SLEEVES = [...RECEIPT_HARD_ASSETS_BUCKET_ORDER];
const API = "http://api:8787";
const rid = (p: string) => `${p}_${crypto.randomUUID().slice(0, 8)}`;
const dayOf = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

const gateCtx: GateContext = {
  persona: { handle: "fixture", limitPp: 50, optimizers: ["min_variance"], params: {} },
  bucketOrder: SLEEVES as string[],
  regimeLabel: "neutral",
  optimizers: OPTIMIZERS,
  fetchLog: [`${API}/api/dashboards/optimizers?include=backtests`],
  apiOrigin: API,
};

async function atDate<T>(today: string, fn: () => Promise<T>): Promise<T> {
  ic.setViewFieldsToday(today);
  try {
    return await fn();
  } finally {
    ic.setViewFieldsToday("2000-01-01");
  }
}

async function houseTake(today: string) {
  const subjectId = rid("house");
  await ic.ensureSubject(subjectId, "house subject");
  await sql`UPDATE swarm_subjects SET recommendation_type = 'bucket_weights' WHERE id = ${subjectId}`;
  const s = await ic.openSession(subjectId);
  await ic.publishBrief(s.id, 60);
  await sql`UPDATE swarm_briefs SET body = jsonb_set(body, '{regime}', jsonb_build_object('regime', 'neutral'::text)) WHERE session_id = ${s.id}`;
  const id = rid("m");
  const { publicKeyB64, privateKey } = await generateKeyPair();
  const reg = await ic.registerMember({ memberId: id, name: id, publicKey: publicKeyB64 });
  if (!("token" in reg) || !reg.token) throw new Error("member");
  const draft = { ...structuredClone(FIXTURE.draft), memberId: id, date: dayOf(s.date), subjectId, nonce: rid("n") };
  // What the participant signs: the draft the gate passed, minus the optimizer parameters.
  const gate = runFinalGate(draft, gateCtx);
  const signed = { ...gate.signed, nonce: draft.nonce };
  const signature = await signMessage(canonicalizeSubmission(signed as any), privateKey);
  const result: any = await atDate(today, () => ic.submitRecommendation(reg.token!, { ...(signed as any), signature }));
  return { gate, result, session: String(s.id), memberId: id };
}

test("the fixture is labelled constructed test data", () => {
  expect(FIXTURE._constructed_test_data).toStartWith("CONSTRUCTED TEST DATA");
});

test("the constructed draft passes all eight checks and carries no optimizer parameter once signed", () => {
  const gate = runFinalGate({ ...structuredClone(FIXTURE.draft), memberId: "m", date: "2026-12-28", subjectId: "s" }, gateCtx);
  expect(gate.refusal).toBeNull();
  expect(gate.checks.every((c) => c.ok)).toBe(true);
  expect("optimizerParams" in gate.signed).toBe(false);
});

test("the API accepts it the day before the grace date with no view_fields_required_from warning, and overLimit is false", async () => {
  const day = dayBefore(ic.VIEW_FIELDS_REQUIRED_FROM);
  expect(day).toBe("2026-12-28");
  const { gate, result, session, memberId } = await houseTake(day);
  expect(gate.ok).toBe(true);
  expect(result.ok).toBe(true);
  expect(result.warnings).toBeUndefined();
  const take = (await ic.getSessionById(session, memberId))!.takes.find((t) => t.memberId === memberId)!;
  expect(take.verified).toBe(true);
  expect(take.view!.overLimit).toBe(false);
  expect(take.view!.gapPp).toBeCloseTo(10, 6);
  expect(take.profile!.recheck).toEqual({ result: "agree" });
});

test("on the grace date it is accepted with no view_fields_required refusal", async () => {
  expect(ic.VIEW_FIELDS_REQUIRED_FROM).toBe("2026-12-29");
  const { result } = await houseTake(ic.VIEW_FIELDS_REQUIRED_FROM);
  expect(result.ok).toBe(true);
  expect(String(result.error ?? "")).not.toContain("view_fields_required");
  expect(result.warnings).toBeUndefined();
});
