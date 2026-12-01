// /vault, the Robot Money Vault (RM-224): the pure readings behind the page
// (alpine/views/robotmoney-vault.js). The fund comes from the flow API's
// `vault` object, shaped as backend/src/chain/flow-vault.ts returns it; the
// browser half is frontend/test/browser/robotmoney-vault.spec.ts.
import { describe, expect, test } from "bun:test";
import { flowDormant, flowReadable, fmtStamp, modelRows, swarmSummary, vaultModel } from "../../../frontend/public/assets/js/app/alpine/views/robotmoney-vault.js";

const AAVE = "0x1ccaa5fd0cd17df9f1e4c278bf372476dd86be55";
const COMPOUND = "0x1420381b3bf85a669a9be73bc5ec14c76a73ca24";
const WETH = "0x4200000000000000000000000000000000000006";
const ZERO = "0x0000000000000000000000000000000000000000";
const holding = (index: number, kind: string, adapter: string, token: string, held: string, targetBps: string) =>
  ({ index, kind, active: true, capBps: "5000", adapter, token, pool: ZERO, held, targetBps });
const fund = (over: Record<string, unknown> = {}) => ({
  navUsdc: "3000000", navObservedAt: "1796029200", totalShares: "3000000000000000000000000",
  tvlCapUsdc: "1000000000", roomAtLastGoodNavUsdc: "997000000", perDepositCapUsdc: "100000000", exitFeeBps: "10",
  pricePerMillionSharesUsdc: "0", priceBinding: false, idleUsdc: "3000000",
  holdings: [holding(0, "0", AAVE, ZERO, "0", "3500"), holding(1, "0", COMPOUND, ZERO, "0", "2500"), holding(2, "1", ZERO, WETH, "0", "4000")],
  keeperConfigured: true, queuePaused: false, queuePausedUntil: "0", depositsStopped: false, windDown: false,
  epoch: "1", settleableAt: "0", cancelCutoff: "0",
  ...over,
});
const allocation = { asOf: "2026-11-04", strategy: [
  { label: "Conservative DeFi Yield", targetPct: 50 }, { label: "Protocol Tokens", targetPct: 7 },
  { label: "Real World Assets", targetPct: 29 }, { label: "Hard Assets", targetPct: 14 },
] };

describe("vaultModel", () => {
  test("reads net assets, the share price from 24-decimal shares, and the caps in USDC", () => {
    const m = vaultModel(fund());
    expect(m.nav).toBe(3);
    expect(m.price).toBe(1);
    expect(m.perDeposit).toBe(100);
    expect(m.tvlCap).toBe(1000);
    expect(m.room).toBe(997);
    expect(m.exitFeeBps).toBe(10);
  });

  test("names lending by its venue and a token by its symbol, grouped by sleeve in the published order", () => {
    const m = vaultModel(fund());
    expect(m.holdings.map((h) => [h.name, h.venue])).toEqual([["USDC lending", "Aave"], ["USDC lending", "Compound"], ["WETH", "In the vault"]]);
    expect(m.sleeves.map((s) => [s.label, s.targetBps])).toEqual([["Risk-off assets", 6000], ["Crypto", 4000]]);
  });

  test("a fund with nothing invested is all cash, so every weight is known", () => {
    const m = vaultModel(fund());
    expect(m.allCash).toBe(true);
    expect(m.cashPct).toBe(100);
    expect(m.holdings.every((h: any) => h.weight === 0 && h.value === 0)).toBe(true);
  });

  test("once a holding is bought, its value is not invented: only cash keeps a weight", () => {
    const m = vaultModel(fund({ idleUsdc: "1000000", holdings: [holding(0, "0", AAVE, ZERO, "2000000", "6000"), holding(1, "1", ZERO, WETH, "0", "4000")] }));
    expect(m.allCash).toBe(false);
    expect(m.cashPct).toBeCloseTo(33.33, 1);
    expect((m.holdings[0] as any).weight).toBeNull();
    expect((m.holdings[0] as any).value).toBeNull();
    expect(m.holdings[0]!.qty).toBeNull(); // what a venue owes is a value the API does not serve
    expect(m.sleeves[0]!.weight).toBeNull();
  });
});

describe("modelRows", () => {
  test("rescales the model over the sleeves the vault holds, and marks the rest not held", () => {
    const rows = modelRows(allocation, vaultModel(fund()));
    const by = Object.fromEntries(rows.map((r: any) => [r.label, r]));
    expect(rows.map((r: any) => r.label)).toEqual(["Risk-off assets", "Crypto", "US equities", "Commodities"]);
    expect(by["Risk-off assets"].rescaled).toBeCloseTo(87.72, 2);
    expect(by["Crypto"].rescaled).toBeCloseTo(12.28, 2);
    expect(by["Risk-off assets"].vault).toBe(60);
    expect(by["US equities"].held).toBe(false);
    expect(by["US equities"].rescaled).toBeNull();
  });

  test("with no fund read, the model's targets still show and nothing of the vault does", () => {
    const rows = modelRows(allocation, null);
    expect(rows.map((r: any) => r.model)).toEqual([50, 7, 29, 14]);
    expect(rows.every((r: any) => r.held === null && r.rescaled === null && r.vault === null)).toBe(true);
  });
});

describe("swarmSummary", () => {
  const session = (state: string, stances: Record<string, number>, release = "hold") => ({
    id: "4ea2e17a-bcd5-40ac-be8c-ae27918826f7", date: "2026-11-29", state,
    swarmRecommendation: { type: "position_actions", stances, meanConfidence: 0.62, quorum: { active: 9, submitted: 7 }, absent: [], release_safety: { release } },
  });

  test("skips a session still collecting, and tallies the newest published one in words", () => {
    const s = swarmSummary([{ id: "x", state: "collecting", swarmRecommendation: null }, session("published", { neutral: 2, cautious: 5 })])!;
    expect(s.lead).toEqual(["cautious"]);
    expect(s.line).toBe("Five of the seven views are cautious and two neutral. Mean self-rated confidence 62%.");
    expect(s.call).toEqual({ key: "hold", label: "Hold" });
    expect(s.href).toBe("/swarm/sessions/4ea2e17a-bcd5-40ac-be8c-ae27918826f7");
  });

  test("a tie leads with both stances, and safe reads as Update", () => {
    const s = swarmSummary([session("published", { cautious: 3, neutral: 3, constructive: 1 }, "safe")])!;
    expect(s.lead.sort()).toEqual(["cautious", "neutral"]);
    expect(s.call).toEqual({ key: "update", label: "Update" });
  });

  test("no published session is no summary", () => {
    expect(swarmSummary([])).toBeNull();
  });
});

test("times read in UTC with the day first", () => {
  expect(fmtStamp("2026-11-26T10:00:00Z")).toBe("26 Nov 2026, 10:00 UTC");
  expect(fmtStamp("not a date")).toBe("–");
});

describe("the flow feature off is a state, not a failure", () => {
  test("a 404 that says enabled:false is dormant; any other failure is not", () => {
    expect(flowDormant({ status: 404, detail: '{"schemaVersion":1,"enabled":false,"error":"flow feature is not enabled"}' })).toBe(true);
    expect(flowDormant({ status: 404, detail: '{"error":"not found"}' })).toBe(false);
    expect(flowDormant({ status: 503, detail: '{"error":"flow vault unavailable"}' })).toBe(false);
    expect(flowDormant({ status: 0 })).toBe(false);
  });

  test("only a payload with the fund's figures and holdings is read as figures", () => {
    expect(flowReadable({ vault: fund() })).toBe(true);
    expect(flowReadable({ vault: { ...fund(), navUsdc: "n/a" } })).toBe(false);
    expect(flowReadable({ vault: { ...fund(), holdings: null } })).toBe(false);
    expect(flowReadable({ schemaVersion: 1, enabled: false })).toBe(false);
  });
});
