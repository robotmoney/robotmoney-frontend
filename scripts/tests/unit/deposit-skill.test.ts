// The robotmoney-deposit skill (RM-147) is text an agent follows, so this holds
// it to the deposit page's shared core (lib/deposit): the same contracts and
// implementation pins as the manifest, only functions the core's ABIs declare,
// with the same argument and return types, the request events the page reads
// ids from, the redemption's gas, and the stage words of stages.js. When an
// upgrade moves the pins in manifest.js, this fails until the skill moves too.
// It proves what the skill SAYS; the fork run on the PR proves the calls work.
// Deposits are for early access members only (owner decision, 2026-12-11), so
// it also pins that wording in the skill and in every line of copy about it.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFunctionData, parseAbiItem } from "viem";
// Imported by a computed path, as optimizers-view-data.test.ts does, so the
// repo's strict type check does not pull in the deposit core's JavaScript.
const LIB = "../../../frontend/public/assets/js/app/lib/deposit/";
const { MANIFEST } = await import(LIB + "manifest.js");
const { QUEUE_ABI, FUND_ABI, ERC20_ABI, REQUEST_TOPICS } = await import(LIB + "abi.js");
const B = await import(LIB + "builder.js");
const { REDEEM_GAS } = B;
const { STAGE } = await import(LIB + "stages.js");

const root = join(import.meta.dir, "..", "..", "..");
const lib = join(root, "frontend/public/assets/js/app/lib/deposit");
const skill = readFileSync(join(root, "frontend/public/skills/robotmoney-deposit/SKILL.md"), "utf8");
const constant = (name: string) => skill.match(new RegExp(`^${name}=(0x[0-9a-fA-F]+)`, "m"))?.[1];
const view = (name: string) => readFileSync(join(root, `frontend/public/${name}`), "utf8");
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

  test("each send's calldata, from the skill's own signature, matches builder.js byte for byte", () => {
    const owner = "0x000000000000000000000000000000000000bEEF";
    const calls = [
      ...B.buildDeposit({ usdc: "50", owner }),
      ...B.buildRedeem({ shares: "2.5", owner }),
      ...B.buildCancel(13),
      ...B.buildWithdrawCredit(),
      ...B.buildWithdrawExpired(13),
      ...B.buildClaimShares(50_000_000n, owner),
      ...B.buildClaimUsdc(2_500_000_000_000_000_000_000_000n, owner),
      ...B.buildGiveNotice(13),
      ...B.buildTakeBackNotice(13),
      ...B.buildReleaseWindDown(owner),
      ...B.buildExitInKind("2.5", owner),
    ];
    const byAddress: Record<string, string> = { [MANIFEST.usdc.toLowerCase()]: "USDC", [MANIFEST.fund.toLowerCase()]: "FUND", [MANIFEST.queue.toLowerCase()]: "QUEUE" };
    const sends = [...skill.matchAll(/cast send \$(QUEUE|FUND|USDC) "((\w+)\([^)]*\))"/g)];
    const names = new Set<string>();
    for (const call of calls) {
      const contract = byAddress[call.to.toLowerCase()];
      const sig = sends.find(([, c, , name]) => c === contract && name === call.functionName)?.[2];
      expect(sig, `${contract}.${call.functionName}`).toBeDefined();
      const fromSkill = encodeFunctionData({ abi: [parseAbiItem(`function ${sig}`)], args: call.args });
      expect(fromSkill, sig).toBe(encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args }));
      names.add(`${contract}.${call.functionName}`);
    }
    // approve (USDC and rmFUND), requestDeposit, requestRedeem, cancel,
    // withdrawCredit, withdrawExpired, deposit, redeem, giveRedemptionNotice,
    // claimNoticeReturn, releaseWindDown and redeemInKind.
    expect(names.size).toBe(13);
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

const CHANGELOG_LINE =
  '<li>Early access members\' agents deposit too. The <a href="/skills">deposit skill</a> takes an agent through a deposit into the Robot Money Vault, the claim and a redemption, from the member\'s own wallet on Base.</li>';
const FAQ_ROW =
  '<details class="dp__faqrow" id="faq-agent"><summary>Can my agent deposit?</summary><div class="dp__faqa">Yes, if you are an early access member. The <a href="/skills/robotmoney-deposit/SKILL.md">deposit skill</a> lets your agent deposit, follow the request, claim and redeem from your own wallet on Base. The wallet signs every step.</div></details>';

describe("the deposit skill is for early access members", () => {
  const skills = view("views/skills.html");
  const card = skills.slice(skills.indexOf('<article class="skx" id="robotmoney-deposit"'), skills.indexOf("</article>", skills.indexOf('id="robotmoney-deposit"')));
  const llms = view("llms.txt").split("\n").find((l) => l.startsWith("- [robotmoney-deposit]("))!;

  test("the skill says so before its deposit steps, and the contract does not check it", () => {
    const early = section("Early access");
    expect(skill.indexOf("\n## Early access\n")).toBeGreaterThan(0);
    expect(skill.indexOf("\n## Early access\n")).toBeLessThan(skill.indexOf("\n## Deposit\n"));
    expect(early).toContain(
      "Deposits are open to early access members only. Before a new deposit, ask the owner whether they are an early access member with their own code. If they are not, stop and send them to https://robotmoney.network/early-access. The vault contract does not check this. The skill does.",
    );
    expect(early).toContain("early access members only");
    expect(early).toContain("https://robotmoney.network/early-access");
    expect(skill).not.toMatch(/^## Any wallet$/m);
    expect(skill).toMatch(/^## Other wallets$/m);
  });

  test("the changelog carries its line, and /deposit its FAQ row after the contracts row", () => {
    expect(view("views/changelog.html")).toContain(CHANGELOG_LINE);
    const deposit = view("views/deposit.html");
    expect(deposit).toContain(FAQ_ROW);
    expect(deposit.indexOf('id="faq-agent"')).toBeGreaterThan(deposit.indexOf('id="faq-contracts"'));
  });

  test("the /skills card and the llms.txt line say early access members", () => {
    expect(card).toMatch(/<p class="skx__what">\s*For early access members\./);
    expect(card).toContain('href="/early-access"');
    expect(card).toContain("early access members");
    expect(llms).toContain(
      "(https://robotmoney.network/skills/robotmoney-deposit/SKILL.md): for early access members, deposit USDC into the Robot Money Vault (rmFUND) on Base from the member's own wallet",
    );
    expect(llms).toContain("early access members");
    expect(view("llms.txt")).toMatch(/^- \[Agent skills\]\(https:\/\/robotmoney\.network\/skills\): .*swarm onboarding.*regime read.*deposit skill/m);
  });

  test("no copy about it says any wallet", () => {
    for (const [where, text] of Object.entries({ CHANGELOG_LINE, FAQ_ROW, card, llms, skill })) {
      expect(text.toLowerCase(), where).not.toContain("any wallet");
    }
    const header = skills.slice(0, skills.indexOf("-->"));
    expect(header.toLowerCase()).not.toContain("any wallet");
    expect(header).not.toContain("off the site");
    expect(header).toContain("early access members");
  });

  test("/skills shows the three skills side by side, and does not link the gated /deposit", () => {
    for (const id of ["swarm-onboarding", "robotmoney-regime-read", "robotmoney-deposit"]) expect(skills).toContain(`id="${id}"`);
    expect(skills).toContain('href="/skills/robotmoney-regime-read/SKILL.md"');
    expect(skills).not.toContain('href="/deposit"');
  });
});
