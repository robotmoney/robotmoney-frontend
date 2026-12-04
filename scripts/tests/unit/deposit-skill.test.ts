// The robotmoney-deposit skill (RM-147) is text an agent follows, so this holds
// it to the deposit page's shared core (lib/deposit): the same contracts and
// implementation pins as the manifest, only functions the core's ABIs declare,
// with the same argument and return types, the request events the page reads
// ids from, the redemption's gas, and the stage words of stages.js. When an
// upgrade moves the pins in manifest.js, this fails until the skill moves too.
// It proves what the skill SAYS; the fork run on the PR proves the calls work.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// Imported by a computed path, as optimizers-view-data.test.ts does, so the
// repo's strict type check does not pull in the deposit core's JavaScript.
const LIB = "../../../frontend/public/assets/js/app/lib/deposit/";
const { MANIFEST } = await import(LIB + "manifest.js");
const { QUEUE_ABI, FUND_ABI, ERC20_ABI, REQUEST_TOPICS } = await import(LIB + "abi.js");
const { REDEEM_GAS } = await import(LIB + "builder.js");
const { STAGE } = await import(LIB + "stages.js");

const root = join(import.meta.dir, "..", "..", "..");
const lib = join(root, "frontend/public/assets/js/app/lib/deposit");
const skill = readFileSync(join(root, "frontend/public/skills/robotmoney-deposit/SKILL.md"), "utf8");
const constant = (name: string) => skill.match(new RegExp(`^${name}=(0x[0-9a-fA-F]+)`, "m"))?.[1];
const section = (heading: string) => {
  const start = skill.indexOf(`\n## ${heading}\n`);
  const end = skill.indexOf("\n## ", start + 1);
  return skill.slice(start, end < 0 ? undefined : end);
};

/** A type as cast writes it: a tuple is its components in parentheses. */
const typeOf = (p: any): string => (p.type === "tuple" ? `(${p.components.map(typeOf).join(",")})` : p.type);
/** Reads the core's ABIs leave out, which the skill uses only to check the contracts. */
const EXTRA = new Set(["FUND.flowQueue()(address)"]);

describe("robotmoney-deposit SKILL.md", () => {
  test("is named for its folder, as the Agent Skills spec requires", () => {
    const front = skill.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
    expect(front).toMatch(/^name: robotmoney-deposit$/m);
    const description = front.slice(front.indexOf("description:"));
    expect(description.length).toBeGreaterThan(200);
    expect(description.length).toBeLessThan(1024);
  });

  test("carries the manifest's contracts and the implementations it pins", () => {
    expect(MANIFEST.pins).not.toBeNull();
    expect(constant("USDC")).toBe(MANIFEST.usdc);
    expect(constant("FUND")).toBe(MANIFEST.fund);
    expect(constant("QUEUE")).toBe(MANIFEST.queue);
    expect(MANIFEST.pins.fund).toContain(constant("FUND_IMPL")!);
    expect(MANIFEST.pins.queue).toContain(constant("QUEUE_IMPL")!);
    expect(skill).toContain(`chain id ${MANIFEST.chainId}`);
    // The slot the page reads the implementation from (wallet.js).
    const slot = readFileSync(join(lib, "wallet.js"), "utf8").match(/IMPL_SLOT = "(0x[0-9a-f]{64})"/)?.[1];
    expect(constant("IMPL_SLOT")).toBe(slot!);
  });

  test("calls only what the core's ABIs declare, with their argument and return types", () => {
    const abis: Record<string, any[]> = { QUEUE: QUEUE_ABI, FUND: FUND_ABI, USDC: ERC20_ABI };
    const calls = [...skill.matchAll(/cast (?:send|call) \$(QUEUE|FUND|USDC) "(\w+)\(([^)]*)\)(?:\((.*)\))?"/g)];
    expect(calls.length).toBeGreaterThan(30);
    for (const [, contract, name, args, ret] of calls) {
      const sig = `${contract}.${name}(${args})${ret === undefined ? "" : `(${ret})`}`;
      if (EXTRA.has(sig)) continue;
      const fn = abis[contract].find((x) => x.type === "function" && x.name === name && x.inputs.map(typeOf).join(",") === args);
      expect(fn, sig).toBeDefined();
      if (ret === undefined) continue;
      const outs = fn.outputs.map(typeOf).join(",");
      // A struct's leading fields alone are a valid read of a static tuple.
      const ok = outs === ret || (fn.outputs.length === 1 && fn.outputs[0].type === "tuple" && outs.startsWith(`(${ret},`));
      expect(ok, `${sig} returns ${outs}`).toBe(true);
    }
  });

  test("reads a new request's id from the events the page reads it from", () => {
    const [deposited, redeemRequested] = REQUEST_TOPICS;
    expect(section("Deposit")).toContain(deposited);
    expect(section("Redeem")).toContain(redeemRequested);
  });

  test("sends a redemption request with the page's fixed gas", () => {
    expect(section("Redeem")).toContain(`requestRedeem(uint256,address)" $SHARES $OWNER --gas-limit ${REDEEM_GAS}`);
  });

  test("names every stage in stages.js's words, and no others", () => {
    const table = skill.slice(skill.indexOf("| Stage |"), skill.indexOf("\n\n", skill.indexOf("| Stage |")));
    const rows = table.split("\n").slice(2).map((r) => r.split("|")[1].trim());
    expect(rows.sort()).toEqual((Object.values(STAGE) as string[]).sort());
  });

  test("never takes a key, and has no em dash", () => {
    expect(skill).not.toContain("--private-key");
    expect(skill).not.toContain("\u2014");
  });
});
