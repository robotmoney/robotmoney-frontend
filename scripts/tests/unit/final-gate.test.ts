// Issue 1914: the runner's final gate (house swarm seats spec section 9).
//
// The base draft is CONSTRUCTED TEST DATA (scripts/tests/fixtures/house-take/
// constructed-draft.json), not model output. The recorded /optimizers answer is
// frontend/public/data/optimizers.json, the real served shape.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { takeViewOf } from "@robotmoney/contract";
import { SDK_SOURCE_HOSTS } from "../../agent/participant/egress-proxy.ts";
import { STANCES, TAKE_BODY_MAX_CHARS } from "@robotmoney/contract";
import { TAKE_SECTIONS } from "../../agent/participant/take-sections.ts";
import { validateSigningDraft, validateSubmission } from "../../../backend/src/api/validation.ts";
import { citationFetched, GATE_CHECKS, runFinalGate, signedDraftOf, type GateCheckName, type GateContext } from "../../agent/participant/final-gate.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const FIXTURE = JSON.parse(readFileSync(join(import.meta.dir, "..", "fixtures", "house-take", "constructed-draft.json"), "utf8")) as { draft: Record<string, unknown> };
const OPTIMIZERS = JSON.parse(readFileSync(join(ROOT, "frontend", "public", "data", "optimizers.json"), "utf8"));
const SLEEVES = ["conservative_defi_yield", "hard_assets", "protocol_tokens", "real_world_assets"];
const API = "http://api:8787";

const ctx = (over: Partial<GateContext> = {}): GateContext => ({
  persona: { handle: "fixture", limitPp: 50, optimizers: ["min_variance", "risk_budget", "markowitz"] as GateContext["persona"]["optimizers"], params: { risk_budget: { cryptoRiskBudget: [0.1, 0.9] }, markowitz: { "expectedReturn.crypto": [0, 0.5] } } },
  bucketOrder: SLEEVES,
  regimeLabel: "neutral",
  optimizers: OPTIMIZERS,
  fetchLog: [`${API}/api/dashboards/optimizers?include=backtests`],
  apiOrigin: API,
  ...over,
});
const base = (): Record<string, any> => structuredClone(FIXTURE.draft);
const failing = (draft: Record<string, unknown>, c = ctx()) => runFinalGate(draft, c).checks.filter((x) => !x.ok).map((x) => x.name);

describe("the final gate", () => {
  test("the constructed draft passes all thirteen checks", () => {
    const r = runFinalGate(base(), ctx());
    expect(r.checks.length).toBe(13);
    expect(r.refusal).toBeNull();
    expect(r.ok).toBe(true);
  });

  test("the signed draft carries no optimizer parameter", () => {
    const d = base();
    d.optimizerParams = { x: 1 };
    expect(signedDraftOf(d)).not.toHaveProperty("optimizerParams");
    expect(JSON.stringify(runFinalGate(d, ctx()).signed)).not.toContain("optimizerParams");
  });

  const cases: Array<[string, (d: Record<string, any>) => void, GateCheckName, Partial<GateContext>?]> = [
    ["weights_sum", (d) => (d.weights[0].weight += 0.01), "weights_sum"],
    ["weights_sleeves", (d) => (d.weights[0].bucket = "agent_tokens"), "weights_sleeves"],
    ["risk_on_share", (d) => (d.optimizer.riskOnShare = 0.95), "risk_on_share"],
    ["optimizer key outside the persona", (d) => (d.optimizer.key = "naive"), "optimizer"],
    ["optimizer mix not recomputable", (d) => ((d.optimizer.mix[1].weight += 0.01), (d.optimizer.mix[3].weight -= 0.01)), "optimizer"],
    ["unknown optimizer parameter", (d) => (d.optimizerParams = { nonsense: 1 }), "optimizer"],
    ["parameter outside the persona bound", (d) => ((d.optimizer.key = "risk_budget"), (d.optimizerParams = { cryptoRiskBudget: 0.99 })), "optimizer"],
    ["limit_pp", (d) => (d.limitPp = 40), "limit_pp"],
    ["gap", (d) => ((d.weights[0].weight = 0.1), (d.weights[3].weight += 0.35)), "gap"],
    ["view_fields", (d) => (d.reasoningWeights = { data: 1, preferences: 1, context: 1, feelings: 1 }), "view_fields"],
    ["view_fields: a missing profile", (d) => delete d.profile, "view_fields"],
    ["citations: not fetched", (d) => (d.findings[0].citations = ["https://robotmoney.network/api/never/read"]), "citations"],
    ["citations: not https", (d) => (d.findings[0].citations = ["http://robotmoney.network/x"]), "citations"],
  ];
  for (const [label, mutate, check, over] of cases) {
    test(`check ${check} refuses its own failing draft: ${label}`, () => {
      const d = base();
      mutate(d);
      const names = failing(d, ctx(over));
      expect(names).toContain(check);
      const r = runFinalGate(d, ctx(over));
      expect(r.ok).toBe(false);
      expect(r.refusal).toContain(`(${check})`);
    });
  }

  test("every check name is spelled once", () => {
    expect(new Set(GATE_CHECKS).size).toBe(13);
  });

  // The gate refuses what the API would refuse, or would store as no text at all (issue 1974).
  /** The text the API's two validators keep, or their refusal: what is signed, and what is stored. */
  const keptByApi = (body: unknown): unknown[] => {
    const sent = { memberId: "m", date: "2026-12-23", subjectId: "s", nonce: "n", stance: "neutral", confidence: 0.5, body };
    return [validateSigningDraft(sent), validateSubmission({ ...sent, signature: "sig" })].map((r) => (r.ok ? r.data.body : "refused"));
  };
  const longest = "x".repeat(TAKE_BODY_MAX_CHARS);
  for (const [label, body, kept] of [
    ["at the limit", longest, longest],
    ["at the limit after the trim", `\n ${longest} \n`, longest],
    ["one character over the limit", `${longest}x`, "refused"],
    ["over the limit in UTF-16 units, as the API counts them", "\u{1F600}".repeat(TAKE_BODY_MAX_CHARS / 2) + "x", "refused"],
    ["not a string", 7, "refused"],
    ["missing", undefined, undefined],
    ["null", null, undefined],
    ["empty", "", undefined],
    ["blank", " \n\t ", undefined],
  ] as const) {
    test(`check body: ${label}: ${kept === longest ? "passes" : "refused"}`, () => {
      expect(keptByApi(body)).toEqual([kept, kept]);
      // A text with no sections fails check 13 too, whatever its length.
      expect(failing({ ...base(), body }).filter((n) => n !== "sections")).toEqual(kept === longest ? [] : ["body"]);
    });
  }

  test("check body: the refusal states the limit and the actual length, beside every other failing check", () => {
    const r = runFinalGate({ ...base(), body: `  ${longest}abc`, limitPp: 40 }, ctx());
    expect(r.refusal).toContain(`check 9 (body): the text is ${TAKE_BODY_MAX_CHARS + 3} characters; the limit is ${TAKE_BODY_MAX_CHARS}`);
    expect(r.refusal).toContain("check 5 (limit_pp)");
  });

  test("check sections: a text that is not the ten sections in order and in budget is refused, and so is a stated problem", () => {
    const of = (body: string) => { const r = runFinalGate({ ...base(), body }, ctx()); return [r.checks.filter((c) => !c.ok).map((c) => c.name), r.refusal ?? ""] as const; };
    const body = base().body as string;
    const limit = TAKE_SECTIONS.find((s) => s.heading === "## Limit")!;
    expect(of(body)).toEqual([[], ""]);
    const long = of(body.replace("10 pp, inside 50 pp.", "x".repeat(300)));
    expect(long[0]).toEqual(["sections"]);
    expect(long[1]).toContain(`check 13 (sections): ## Limit is 309 characters; its limit is ${limit.max}, heading included`);
    for (const bad of [body.replace("## Limit\n", ""), `Preface.\n${body}`, `${body}\n## Limit\nagain`, body.replace("## Inputs", "## Challenge")]) expect(of(bad)[0]).toEqual(["sections"]);
    const stated = runFinalGate({ ...base(), body: undefined, sectionProblems: ["## Limit (09-limit.txt) is missing"] }, ctx());
    expect(stated.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["sections"]);
    expect(stated.refusal).toContain("## Limit (09-limit.txt) is missing");
  });

  test("checks stance and confidence: refused exactly when the API refuses them", () => {
    const apiTakes = (stance: unknown, confidence: unknown) => validateSubmission({ stance, confidence, memberId: "m", date: "2026-12-23", subjectId: "s", nonce: "n", signature: "x" }).ok;
    for (const stance of [...STANCES, " neutral ", "Neutral", "positive", "", undefined, null, 3]) {
      expect({ stance, failing: failing({ ...base(), stance }) }).toEqual({ stance, failing: apiTakes(stance, 0.5) ? [] : ["stance"] });
    }
    for (const confidence of [0, 1, 0.6, -0.1, 1.1, 60, "0.6", NaN, Infinity, undefined, null]) {
      expect({ confidence, failing: failing({ ...base(), confidence }) }).toEqual({ confidence, failing: apiTakes("neutral", confidence) ? [] : ["confidence"] });
    }
  });

  test("check fields: a field no take carries is refused by name, and one the runner owns is not", () => {
    const r = runFinalGate({ ...base(), cites: ["https://x.example"], gapPp: 3, ["n".repeat(90)]: 1, nonce: "mine", usage: {}, signature: "s", memoUrl: "https://x.example", reportSnapshotId: "9" }, ctx());
    expect(r.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["fields"]);
    expect(r.refusal).toContain(`check 12 (fields): the draft carries fields no take has: cites, gapPp, ${"n".repeat(40)}`);
    expect(r.refusal).not.toContain("n".repeat(41));
  });

  test("the gate's gap is the contract's gapPp, a draft at exactly the limit passes and 0.01 above fails", () => {
    const d = base();
    const gap = takeViewOf(d)!.gapPp;
    expect(runFinalGate(d, ctx()).gapPp).toBe(gap);
    expect(gap).toBeCloseTo(10, 6);
    const exact = { ...d, limitPp: gap };
    // The limit equals the persona's, so give the persona that limit.
    const c = (limit: number) => ctx({ persona: { ...ctx().persona, limitPp: limit } });
    expect(runFinalGate(exact, c(gap)).checks.find((x) => x.name === "gap")!.ok).toBe(true);
    const above = { ...d, limitPp: gap - 0.01 };
    expect(runFinalGate(above, c(gap - 0.01)).checks.find((x) => x.name === "gap")!.ok).toBe(false);
  });

  test("a retry's fetch log is the union: a citation fetched on either attempt passes", () => {
    const d = base();
    d.findings[0].citations = ["https://robotmoney.network/api/swarm/brief?session=s1"];
    expect(failing(d)).toContain("citations");
    expect(failing(d, ctx({ fetchLog: [`${API}/api/dashboards/optimizers?include=backtests`, `${API}/api/swarm/brief?session=s1`] }))).not.toContain("citations");
  });

  test("citation matching: a tunnel vouches for its host only, an SDK source host by exact URL", () => {
    const c = ctx({ fetchLog: ["https://alfred.stlouisfed.org/series/DGS10", "https://query1.finance.yahoo.com/"] });
    expect(citationFetched("https://alfred.stlouisfed.org/series/DGS10", c).ok).toBe(true);
    expect(citationFetched("https://alfred.stlouisfed.org/series/DGS2", c).ok).toBe(false);
    expect(citationFetched("https://example.com/", c).ok).toBe(false);
  });

  test("check 8: a CONNECT-only host vouches for its root, not a deeper path; a fetched path passes, a host-only fetch does not", () => {
    const connect = ctx({ fetchLog: ["https://alfred.stlouisfed.org/"] });
    expect(citationFetched("https://alfred.stlouisfed.org/", connect).ok).toBe(true);
    expect(citationFetched("https://alfred.stlouisfed.org/series/DGS10", connect).ok).toBe(false);
    const path = ctx({ fetchLog: ["https://alfred.stlouisfed.org/series/DGS10"] });
    expect(citationFetched("https://alfred.stlouisfed.org/series/DGS10", path).ok).toBe(true);
    expect(citationFetched("https://alfred.stlouisfed.org/series/DGS2", path).ok).toBe(false);
  });

  test("the citation form the session skill states for a tunnelled source passes; a deep URL on that host fails check 8 alone (issue 1959)", () => {
    const skill = readFileSync(join(ROOT, "frontend", "public", "skills", "house-analyst-session", "SKILL.md"), "utf8");
    const stated = [...skill.matchAll(/`(https:\/\/[^`\s]+)`/g)].map((m) => m[1]!);
    for (const host of SDK_SOURCE_HOSTS) {
      const forms = [...new Set(stated.filter((u) => new URL(u).hostname === host))];
      expect(forms.length, `the skill states one form for ${host}`).toBe(1);
      // What the proxy logs for a CONNECT tunnel: the host, never the path.
      const c = ctx({ fetchLog: [`${API}/api/dashboards/optimizers?include=backtests`, `https://${host}/`] });
      const d = base();
      d.findings[0].citations = [forms[0]!];
      const r = runFinalGate(d, c);
      expect(r.checks.filter((x) => !x.ok)).toEqual([]);
      expect(r.checks.length).toBe(13);
      expect(r.ok).toBe(true);
      d.findings[0].citations = [`https://${host}/v8/finance/chart/GC=F`];
      expect(failing(d, c)).toEqual(["citations"]);
    }
  });
});
