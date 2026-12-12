// Issue 1811: each signed view states its optimizer, its limit and its reasons.
//
// The signed view page fills its "weighs its reasons" part and puts the
// optimizer, its mix, the view's limit and its gap under the weights, flagging
// a view over its own limit. The session page lists each view's optimizer and
// gap. A citation is linked only when it is an https:// address, and a view
// filed without the fields shows none of it. The house participant's prompt
// asks for the five fields, and what it files passes the API's own rule.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  RECEIPT_HARD_ASSETS_BUCKET_ORDER,
  TAKE_VIEW_OPTIMIZER_KEYS,
  TAKE_VIEW_RISK_ON_SHARE,
  takeViewOf,
  takeViewRefusal,
} from "@robotmoney/contract";
import { citationHref, OVER_LIMIT, sessionViewLines, takeViewParts } from "../../../frontend/public/assets/js/app/lib/take-view.js";
import { OPTIMIZERS_PRESET, WEIGHTING_RULE_KEYS } from "../../../packages/analyst-sdk/src/allocate/weighting-rules.ts";
import { parseTakeAnswer, readAuthorTakeEnv, type TakeContext } from "../../agent/participant/author-take.ts";
import { MIN_TAKE_WORDS, promptFor, TAKE_VIEW_LEAD_IN, viewAskFromBrief } from "../../agent/participant/take-prompt.ts";

const SLEEVES = [...RECEIPT_HARD_ASSETS_BUCKET_ORDER];
const vector = (shares: number[]) => SLEEVES.map((bucket, i) => ({ bucket, weight: shares[i]! }));

const payload = {
  weights: vector([0.35, 0.3, 0.25, 0.1]),
  optimizer: { key: "min_variance", riskOnShare: 0.5, mix: vector([0.4, 0.3, 0.2, 0.1]) },
  limitPp: 5,
  reasoningWeights: { data: 0.4, preferences: 0.2, context: 0.3, feelings: 0.1 },
  feelings: [{ label: "fear", score: 0.3 }],
  findings: [{ claim: "Gold held its bid.", citations: ["https://example.org/gold", "javascript:alert(1)", "http://example.org/plain"] }],
};
const served = { id: "t1", memberId: "athena", memberName: "Athena", weights: payload.weights, view: takeViewOf(payload) };
const older = { id: "t2", memberId: "boreas", memberName: "Boreas", weights: payload.weights };

const root = new URL("../../../frontend/public/views/swarm/", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, root), "utf8");

describe("the signed view page", () => {
  test("a citation is linked only when it is an https:// address", () => {
    expect(citationHref("https://example.org/a")).toBe("https://example.org/a");
    expect(citationHref("  https://example.org/a  ")).toBe("https://example.org/a");
    for (const bad of ["http://example.org/a", "javascript:alert(1)", "JAVASCRIPT:alert(1)", "data:text/html,x", "//example.org", "example.org", "https://ex ample.org", "", null, undefined, 7]) {
      expect(citationHref(bad)).toBe("");
    }
  });

  test("a 2.1 view gives the reasoning weights, feelings, findings, optimizer, mix, limit, gap and the over-limit flag", () => {
    const parts = takeViewParts(served)!;
    expect(parts.reasoning.map((r) => [r.label, r.text])).toEqual([["Data", "40%"], ["Preferences", "20%"], ["Context", "30%"], ["Feelings", "10%"]]);
    expect(parts.feelings).toEqual([{ label: "fear", text: "30%" }]);
    expect(parts.findings[0]!.claim).toBe("Gold held its bid.");
    expect(parts.findings[0]!.citations.map((c: { href: string }) => c.href)).toEqual(["https://example.org/gold", "", ""]);
    expect(parts.optimizer.name).toBe("Minimum variance");
    expect(parts.mix.map((m: { text: string }) => m.text)).toEqual(["40%", "30%", "20%", "10%"]);
    expect(parts.mixLine).toContain("40%");
    expect(parts.limitText).toBe("5 pp");
    expect(parts.gapText).toBe("10 pp from its mix");
    expect(parts.overLimit).toBe(true);
    expect(takeViewParts({ ...served, view: takeViewOf({ ...payload, limitPp: 25 }) })!.overLimit).toBe(false);
  });

  test("an older view gives nothing to draw", () => {
    expect(takeViewParts(older)).toBeNull();
    expect(takeViewParts(null)).toBeNull();
    expect(takeViewOf(older)).toBeNull();
  });

  test("take.html draws the part only for a view that has it, links citations through citationHref and flags the limit", () => {
    const take = read("take.html");
    const reasons = take.slice(take.indexOf('<template x-if="viewParts()">'), take.indexOf("PART THREE"));
    expect(reasons).toContain('id="reasons"');
    for (const bind of ["viewParts().reasoning", "viewParts().feelings", "viewParts().findings", 'x-text="f.claim"']) expect(reasons).toContain(bind);
    // A citation's href is the vetted one, never the raw text.
    expect(reasons).toContain('<template x-if="c.href"><a class="rr-lnk" :href="c.href"');
    expect(reasons).toContain('<template x-if="!c.href"><span class="rr-dim" x-text="c.text">');
    expect(take).not.toMatch(/:href="[^"]*citations/);
    const optimizer = take.slice(take.indexOf("data-take-optimizer") - 200);
    for (const bind of ["viewParts().optimizer.name", "viewParts().mixLine", "viewParts().limitText", "viewParts().gapText", 'x-if="viewParts().overLimit"', "overLimitText"]) {
      expect(optimizer).toContain(bind);
    }
    expect(OVER_LIMIT).toBe("over its own limit");
    // Every binding sits inside a viewParts() guard, so an older view renders none of it.
    expect(take.match(/x-if="viewParts\(\)"/g)!.length).toBe(2);
  });

  test("static-views.js serves viewParts from the take and the session's view lines from its takes", () => {
    const js = readFileSync(new URL("../../../frontend/public/assets/js/app/alpine/static-views.js", import.meta.url), "utf8");
    expect(js).toContain("viewParts() { return takeViewParts(this.take); }");
    expect(js).toContain("viewOptimizers() { return sessionViewLines(this.takes); }");
  });
});

describe("the session page", () => {
  test("lists each view's optimizer and its gap against its limit, with the flag, and leaves an older view out", () => {
    const lines = sessionViewLines([served, older]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ name: "Athena", optimizer: "Minimum variance", gapText: "10 pp from its mix, limit 5 pp", overLimit: true, href: "/swarm/takes/t1" });
    expect(sessionViewLines([older])).toEqual([]);
    const session = read("session.html");
    expect(session).toContain('<template x-if="viewOptimizers().length">');
    for (const bind of ["v.optimizer", "v.gapText", 'x-if="v.overLimit"', "overLimitText"]) expect(session).toContain(bind);
  });
});

describe("the house participant files the five fields", () => {
  const ask = { bucketOrder: SLEEVES, riskOnShare: 0.95 };
  const persona = { memberId: "athena", name: "Athena", lens: "macro risk", bias: -0.1 };
  const regime = { composite: 0.8, regime: "risk_on" };

  test("the contract's six keys and three shares are the analyst SDK's", () => {
    expect([...TAKE_VIEW_OPTIMIZER_KEYS]).toEqual([...WEIGHTING_RULE_KEYS]);
    expect({ ...TAKE_VIEW_RISK_ON_SHARE }).toEqual({ ...OPTIMIZERS_PRESET.weightingRules.riskOnShare });
  });

  test("the prompt asks for the VIEW line with the five fields, above the weights, only when the brief hands the ask", () => {
    const prompt = promptFor(persona, regime, "allocation", { requireWeights: true, view: ask });
    const viewAt = prompt.indexOf(`${TAKE_VIEW_LEAD_IN} {`);
    expect(viewAt).toBeGreaterThan(0);
    expect(viewAt).toBeLessThan(prompt.lastIndexOf("WEIGHTS:"));
    for (const f of ['"optimizer"', '"mix"', '"limitPp"', '"reasoningWeights"', '"feelings"', '"findings"']) expect(prompt).toContain(f);
    for (const key of TAKE_VIEW_OPTIMIZER_KEYS) expect(prompt).toContain(key);
    expect(prompt).toContain("risk-on share of 0.95");
    expect(prompt).toContain("Conclude with these 3 lines");
    // No ask, or no weights: the prompt is as it was.
    expect(promptFor(persona, regime, "allocation", { requireWeights: true })).not.toContain(TAKE_VIEW_LEAD_IN);
    expect(promptFor(persona, regime, "woon", { requireWeights: false, view: ask })).not.toContain(TAKE_VIEW_LEAD_IN);
  });

  test("the brief's takeSchema hands the ask, and a brief without it hands none", () => {
    const body = { takeSchema: { optimizer: { riskOnShare: 0.5, mix: { buckets: SLEEVES } } } };
    expect(viewAskFromBrief(body)).toEqual({ bucketOrder: SLEEVES, riskOnShare: 0.5 });
    expect(viewAskFromBrief({ takeSchema: { optimizer: { riskOnShare: null, mix: { buckets: SLEEVES } } } })).toBeNull();
    expect(viewAskFromBrief({ takeSchema: {} })).toBeNull();
  });

  const cfg = readAuthorTakeEnv({
    RM_API_URL: "http://api.test", RM_MEMBER_ID: "athena", RM_MEMBER_NAME: "Athena", RM_MEMBER_TOKEN: "tok",
    RM_SESSION_ID: "s-1", RM_SUBJECT_ID: "allocation", RM_SESSION_DATE: "2026-12-01",
    RM_INFERENCE_KEY: "k", RM_INFERENCE_URL: "http://model.test/v1", RM_INFERENCE_WIRE_ID: "w",
  });
  const context: TakeContext = { persona, regime, requireWeights: true, targets: [], view: ask };
  const prose = Array.from({ length: MIN_TAKE_WORDS + 10 }, () => "tape").join(" ");
  const weightsLine = `WEIGHTS: ${SLEEVES.map((b, i) => `${b}=${[0.2, 0.3, 0.4, 0.1][i]}`).join(" | ")}`;
  const viewLine = `VIEW: ${JSON.stringify({
    optimizer: "risk_budget",
    mix: Object.fromEntries(SLEEVES.map((b, i) => [b, [0.25, 0.25, 0.4, 0.1][i]])),
    limitPp: 20,
    reasoningWeights: { data: 0.5, preferences: 0.1, context: 0.3, feelings: 0.1 },
    feelings: [{ label: "conviction", score: 0.7 }],
    findings: [{ claim: "Funding rates reset.", citations: ["https://example.org/funding"] }],
  })}`;

  test("its answer, parsed, files the five fields in their signed shape, and they pass the API's rule", () => {
    const draft = parseTakeAnswer(`**REGIME**\n- ${prose}\n\n${viewLine}\n${weightsLine}\nSTANCE: constructive | CONFIDENCE: 0.7`, cfg, context);
    expect(draft.optimizer).toEqual({ key: "risk_budget", riskOnShare: 0.95, mix: vector([0.25, 0.25, 0.4, 0.1]) });
    expect(draft.limitPp).toBe(20);
    expect(Object.keys(draft.reasoningWeights as object)).toEqual(["data", "preferences", "context", "feelings"]);
    expect(String(draft.body)).not.toContain("VIEW:");
    expect(takeViewRefusal(draft, { weightsAllowed: true, bucketOrder: SLEEVES, regimeLabel: "risk_on" })).toBeNull();
    // The served view of that draft: 10 pp from its mix (5 + 5 + 0 + 0) against a 20 pp limit.
    expect(takeViewOf(draft)).toMatchObject({ gapPp: 10, overLimit: false });
  });

  test("a missing or invalid VIEW line files the take without the fields, never a repaired set", () => {
    const none = parseTakeAnswer(`**REGIME**\n- ${prose}\n\n${weightsLine}\nSTANCE: constructive | CONFIDENCE: 0.7`, cfg, context);
    expect(none.weights).toBeDefined();
    expect("optimizer" in none).toBe(false);
    const bad = parseTakeAnswer(`**REGIME**\n- ${prose}\n\n${viewLine.replace("risk_budget", "momentum")}\n${weightsLine}\nSTANCE: constructive | CONFIDENCE: 0.7`, cfg, context);
    expect("optimizer" in bad).toBe(false);
    expect(String(bad.body)).not.toContain("VIEW:");
  });
});
