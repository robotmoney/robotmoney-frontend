import { expect, test, type Page, type Route } from "@playwright/test";
import { navigate } from "./navigation.ts";

// The swarm subject template (RM-224): /swarm/subjects/:id for every portfolio
// the swarm reviews, drawn on Woon Treasury and the Robot Money Vault. Every
// API answer is stubbed, so the page enters through /index.html and the router
// (no server-side fallback is needed) and each state is reached from the data
// shape that produces it in production.

const DAY = 86_400_000;
const iso = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);

const MEMBERS = [
  { id: "m-athena", handle: "athena", role: "member", name: "Athena", lens: "quant risk", biases: ["pro-diversification", "pro-drawdown-survival"], operator: "robotmoney", status: "active" },
  { id: "m-woon", handle: "woon", role: "member", name: "Woon", lens: "Woon, peaq's social media intern, paid in stables and PEAQ, long its own token, reading the machine economy in the first person.", biases: ["openly-conflicted"], operator: "peaq", status: "active" },
  { id: "m-dual", handle: "dualmint", role: "member", name: "DualMint", lens: null, biases: null, operator: null, status: "active" },
  { id: "m-minds", handle: "minds", role: "member", name: "Minds by Animoca Brands", lens: "AI agents", biases: null, operator: null, status: "active" },
  { id: "themis", handle: "themis", role: "judge", name: "Themis", lens: "consensus judge", biases: null, operator: "RM Protocol Labs", status: "active" },
];

const WOON = {
  id: "woon", name: "Woon Treasury", operator: "peaq", homepage: "https://woon.peaq.xyz/treasury/", xHandle: "@Woon_agent",
  thesisBlurb: "The treasury of Woon, peaq's tokenized agent.",
  wallets: [
    { chain: "base", label: "main", address: "0x0227c836d96A22ba3265CF66333BCB7d70fabF22" },
    { chain: "peaq", label: "holdings-peaq", address: "0x117698A995120c7e0C2888e337908a6b7d9E7cFb" },
  ],
  nftContracts: [], source: { type: "rpc" }, recommendationType: "position_actions", linkedMemberId: "m-woon", structuralNotes: [],
};

type Session = Record<string, unknown>;
function session(n: number, over: Record<string, unknown> = {}): Session {
  const date = iso(n + 1);
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, date, subjectId: "woon", subjectName: "Woon Treasury", state: "published",
    openedAt: `${date}T06:52:00.000Z`, publishedAt: `${iso(n)}T07:07:00.000Z`, windowClosesAt: `${iso(n)}T06:52:00.000Z`,
    regimeSummary: { regime: "neutral" }, synthesis: "", takeCount: 3,
    swarmRecommendation: {
      type: "position_actions",
      stances: { neutral: 1, cautious: 2 },
      quorum: { active: 4, submitted: 3, absent: 1 },
      absent: ["m-minds"],
      meanConfidence: 0.62,
      judge: { judged_by: "themis", judged_by_member_id: "themis", judgement_id: 300 + n, source: "model" },
      release_safety: n === 0
        ? { release: "hold", concerns: ["The brief omits the hourly rows.", "Woon's read is thin."], take_count: 3, min_takes: 3 }
        : n === 2 ? undefined : { release: "safe", concerns: [], take_count: 3, min_takes: 3 },
      disagreements: [{ topic: "Whether Woon should cut risk now", positions: [] }],
      rationale: n === 2 ? undefined : "The take set supports a cautious read of Woon Treasury: hold the book and slow the flywheel. Athena and Woon cohere in prose.",
    },
    ...over,
  };
}
const TAKES = [
  { id: "t-athena", memberId: "m-athena", memberHandle: "athena", memberName: "Athena", stance: "cautious", confidence: 0.64, verified: true, archival: false, body: "", receivedAt: "2026-01-01T06:53:00.000Z" },
  { id: "t-woon", memberId: "m-woon", memberHandle: "woon", memberName: "Woon", stance: "cautious", confidence: 0.42, verified: true, archival: false, body: "", receivedAt: "2026-01-01T09:25:00.000Z" },
  { id: "t-dual", memberId: "m-dual", memberHandle: "dualmint", memberName: "DualMint", stance: "neutral", confidence: 0.7, verified: true, archival: false, body: "", receivedAt: "2026-01-01T06:52:00.000Z" },
];

interface Stub {
  subject?: Record<string, unknown> | null;
  snapshots?: unknown[];
  sessions?: Session[];
  pages?: Session[][];
  collecting?: Session | null;
  nextSessionAt?: string | null;
  live?: { sleeves: unknown; balances: unknown } | null;
  failSubject?: boolean;
}

async function stub(page: Page, s: Stub) {
  const calls = { cursors: [] as (string | null)[] };
  const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/**", (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    if (/^\/api\/swarm\/subjects\/[^/]+$/.test(p)) return s.failSubject ? json(route, {}, 503) : json(route, s.subject ?? null);
    if (/^\/api\/swarm\/subjects\/[^/]+\/snapshots$/.test(p)) return json(route, { snapshots: s.snapshots ?? [] });
    if (p === "/api/swarm/members") return json(route, { members: MEMBERS });
    if (p === "/api/swarm/sessions") {
      if (u.searchParams.get("state") !== "published") {
        const newest = s.collecting ?? (s.sessions ?? [])[0];
        return json(route, { sessions: newest ? [newest] : [], nextCursor: null, nextSessionAt: s.nextSessionAt ?? null });
      }
      const cursor = u.searchParams.get("cursor");
      calls.cursors.push(cursor);
      if (s.pages) {
        const i = cursor ? Number(cursor) : 0;
        return json(route, { sessions: s.pages[i], nextCursor: i + 1 < s.pages.length ? String(i + 1) : null, nextSessionAt: s.nextSessionAt ?? null });
      }
      return json(route, { sessions: s.sessions ?? [], nextCursor: null, nextSessionAt: s.nextSessionAt ?? null });
    }
    if (/^\/api\/swarm\/sessions\/[^/]+$/.test(p)) {
      const id = p.split("/").pop();
      // The session collecting has two views filed so far: Athena's and Woon's.
      if (s.collecting && s.collecting.id === id) return json(route, { session: s.collecting, takes: TAKES.slice(0, 2) });
      const all = [...(s.sessions ?? []), ...(s.pages ?? []).flat()];
      const row = all.find((r) => r.id === id);
      return row ? json(route, { session: row, takes: TAKES }) : json(route, { error: "not found" }, 404);
    }
    if (p === "/api/dashboards/wallet-sleeves") return s.live ? json(route, s.live.sleeves) : json(route, { wallets: [] });
    if (p === "/api/dashboards/wallet-balances") return s.live ? json(route, s.live.balances) : json(route, {}, 503);
    return json(route, {}, 503);
  });
  return calls;
}

// No page error and no console error on any state. Failed stubbed requests
// log a browser line of their own, which is not the page's.
let errors: string[] = [];
test.beforeEach(({ page }) => {
  errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`);
  });
});
test.afterEach(() => { expect(errors).toEqual([]); });

async function open(page: Page, id: string) {
  await page.goto("/index.html");
  await navigate(page, `/swarm/subjects/${id}`);
  await expect(page.locator(".sbj .sv__detail-title, .sbj .sv__error").first()).toBeVisible();
}

// A genuine reading lists the wallets it read; the smoke fixture's never does.
const reading = (date: string, positions: unknown[], total: number) => ({ subjectId: "woon", date, totalValueUsd: total, positions, wallets: [{ chain: "base", address: WOON.wallets[0].address }] });

test("holdings read today: the ring, the table and the chart share one holding in focus", async ({ page }) => {
  const days = Array.from({ length: 60 }, (_, i) => 59 - i);
  await stub(page, {
    subject: WOON,
    snapshots: days.map((ago) => reading(iso(ago), [
      { token: "WOON", chain: "peaq", balance: 1000, price_usd: 20 + (60 - ago) / 10, value_usd: 1000 * (20 + (60 - ago) / 10) },
      { token: "PEAQ", chain: "peaq", balance: 300000, price_usd: 0.05, value_usd: 15000 },
      { token: "USDC", chain: "base", balance: 2915, price_usd: 1, value_usd: 2915 },
    ], 1000 * (20 + (60 - ago) / 10) + 15000 + 2915)),
    sessions: [session(0), session(1), session(2)],
  });
  await open(page, "woon");

  const meta = page.locator(".sbj .rr-meta").first();
  await expect(meta.locator(".rr-meta__i").first()).toHaveText(/^Operator\s*peaq$/);
  await expect(meta.locator(".rr-meta__i").nth(1)).toContainText("Value");
  await expect(meta.locator(".rr-meta__i").nth(1).locator("b")).toHaveText("$43,915");
  await expect(meta).toContainText("Regime");

  const rows = page.locator(".sbj__hold tbody tr");
  await expect(rows.locator("th")).toHaveText(["WOON", "PEAQ", "USDC"]);
  await expect(page.locator(".sbj__hold tfoot")).toContainText("$43,915");
  // An asset in a sleeve wears the sleeve's hue (USDC: Risk-off assets,
  // teal). The rest never wear the hue of a sleeve held here, and no two
  // holdings share one (David, 5 Dec: Woon's chart was four greens); never
  // grey, which is retired as a data colour.
  const swatch = (token: string) => page.locator(".sbj__hold tbody th").filter({ hasText: new RegExp(`^${token}$`) }).locator("i").evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(await swatch("USDC")).toBe("rgb(95, 179, 161)");
  const hues = [await swatch("WOON"), await swatch("PEAQ"), await swatch("USDC")];
  expect(new Set(hues).size).toBe(3);
  expect(hues).not.toContain("rgb(126, 136, 158)");
  expect(await swatch("WOON")).not.toBe(await swatch("PEAQ"));
  for (const t of ["WOON", "PEAQ"]) expect(await swatch(t)).not.toBe("rgb(126, 136, 158)");

  // Focus one holding from the legend: its arc stays, the rest recede, and
  // its table row lights.
  await page.locator(".sbj__legend li", { hasText: "PEAQ" }).hover();
  await expect(page.locator(".sbj__ring figcaption")).toContainText("PEAQ");
  await expect(page.locator(".sbj__ring circle.is-muted")).toHaveCount(2);
  await expect(page.locator(".sbj__hold tbody tr.is-active th")).toHaveText("PEAQ");

  // The chart: range chips, the ends move with the range.
  const ends = page.locator(".sbj__ends");
  const all = await ends.innerText();
  await page.locator(".rm-chip", { hasText: "1M" }).click();
  await expect(page.locator(".rm-chip", { hasText: "1M" })).toHaveAttribute("aria-pressed", "true");
  await expect(ends).not.toHaveText(all);
  await expect(page.locator(".rm-chip").last()).toHaveText(/Since first reading/i);
  // Arrow keys step the readings.
  await page.locator(".sbj__chart .rr-area__plot").focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".sbj__chart .rr-area__tip")).toContainText(/\$/);
  // Stacked bands are series marks.
  expect(await page.locator(".sbj__chart .rr-area__svg [data-mark=series]").count()).toBeGreaterThan(0);
});

test("wallets link to their network's explorer, and an outside subject's homepage shows where it goes", async ({ page }) => {
  await stub(page, { subject: WOON, snapshots: [], sessions: [session(0)] });
  await open(page, "woon");
  const links = page.locator(".sbj__wallets tbody a");
  await expect(links.nth(0)).toHaveAttribute("href", `https://basescan.org/address/${WOON.wallets[0].address}`);
  await expect(links.nth(1)).toHaveAttribute("href", `https://peaq.subscan.io/account/${WOON.wallets[1].address}`);
  await expect(page.locator(".sbj .rr-head .rr-links a").first()).toHaveText("woon.peaq.xyz/treasury");
  await expect(page.locator(".sbj .rr-dl")).toContainText("1 on Base");
  await expect(page.locator(".sbj .rr-dl")).toContainText("1 on peaq");
  await expect(page.locator(".sbj .rr-dl")).toContainText("Woon, analyst");
});

test("our own subjects link to their product page, never to a homepage", async ({ page }) => {
  await stub(page, {
    subject: { ...WOON, id: "robotmoney-vault", name: "Robot Money Vault", operator: "robotmoney", homepage: "https://www.robotmoney.net/allocation", xHandle: null,
      linkedMemberId: null, source: { type: "vault_tvl" }, wallets: [{ chain: "base", label: "vault", address: "0x4f835c9f54bcf17daf9040f60cb72951ccbb49dd" }] },
    snapshots: [], sessions: [session(0, { subjectId: "robotmoney-vault" })],
  });
  await open(page, "robotmoney-vault");
  await expect(page.locator(".sbj .sv__eyebrow")).toHaveText("Portfolio");
  await expect(page.locator(".sbj .rr-meta").first()).toContainText("Operator RM Protocol Labs");
  // The vault's advice line names who acts on it.
  await expect(page.locator("#latest .sbj__advice-t")).toHaveText("Recommendation only. The vault's signers decide whether to act, and rebalance accordingly.", { useInnerText: true });
  await expect(page.locator(".sbj .rr-head .rr-links a")).toHaveCount(1);
  await expect(page.locator(".sbj .rr-head .rr-links a")).toHaveAttribute("href", "/vault");
  await expect(page.locator('.sbj a[href*="robotmoney.net"], .sbj a[href*="/allocation"]')).toHaveCount(0);
  await expect(page.locator(".sbj__wallets thead th").first()).toHaveText("Contract");
  // No rmFUND figure without its feed: the vault's holdings keep the empty frame.
  await expect(page.locator("#holdings .rm-nodata")).toBeVisible();
});

// David, 4 Dec: a reading older than two days still shows, dated, rather than
// an empty frame; the smoke fixture's basket is never the last read.
test("holdings not current: the last genuine reading shows, dated, and a fabricated reading is never the last read", async ({ page }) => {
  await stub(page, {
    subject: WOON,
    snapshots: [
      reading("2026-08-03", [{ token: "PEAQ", chain: "peaq", balance: 1, price_usd: 1, value_usd: 3000 }], 3000),
      reading("2026-08-04", [{ token: "PEAQ", chain: "peaq", balance: 1, price_usd: 1, value_usd: 3100 }], 3100),
      // The cutover's basket: no wallets, a token Woon does not hold.
      { subjectId: "woon", date: "2026-09-21", totalValueUsd: 44167, wallets: [], positions: [{ token: "ROBOT", chain: "base", value_usd: 44167 }] },
    ],
    sessions: [session(0)],
  });
  await open(page, "woon");
  const meta = page.locator(".sbj .rr-meta").first();
  await expect(meta).toContainText("Value $3,100");
  await expect(meta).toContainText("Last read Aug 4, 2026");
  await expect(page.locator("#holdings .rr-sec__aside")).toHaveText("Last read Aug 4, 2026");
  await expect(page.locator("#holdings .sbj__stale")).toContainText("last read on Aug 4, 2026");
  await expect(page.locator(".sbj__hold tbody th")).toHaveText(["PEAQ"]);
  await expect(page.locator(".sbj")).not.toContainText("ROBOT ");
  await expect(page.locator(".sbj")).not.toContainText("44,167");
});

test("a holding with no price keeps its amount and leaves the ring and the total", async ({ page }) => {
  await stub(page, {
    subject: WOON,
    snapshots: [
      reading(iso(1), [{ token: "PEAQ", chain: "peaq", balance: 300000, price_usd: 0.05, value_usd: 15000 }, { token: "USDC", chain: "base", balance: 3000, price_usd: 1, value_usd: 3000 }], 18000),
      reading(iso(0), [
        { token: "WOON", chain: "peaq", balance: 2400000, price_usd: null, value_usd: null },
        { token: "PEAQ", chain: "peaq", balance: 300000, price_usd: 0.05, value_usd: 15000 },
        { token: "USDC", chain: "base", balance: 3000, price_usd: 1, value_usd: 3000 },
      ], 18000),
    ],
    sessions: [session(0)],
  });
  await open(page, "woon");
  const woon = page.locator(".sbj__hold tbody tr", { hasText: "WOON" });
  await expect(woon).toContainText("2.40M");
  await expect(woon).toContainText("No price");
  await expect(page.locator(".sbj__legend")).not.toContainText("WOON");
  await expect(page.locator(".sbj__hold tfoot th")).toHaveText("Total, priced holdings");
  await expect(page.locator(".sbj__ring figcaption")).toContainText("Priced holdings");
  await expect(page.locator("#holdings .rr-note")).toContainText("No price for WOON");
});

// David, 5 Dec: "the memo". On a portfolio the swarm gives a recommendation
// in words: the judge's call as the verdict chip, its read as a quote, where
// the analysts split and its concerns; beside it the roster of every seat,
// which replaces the signed-views table.
test("the recommendation: the call, the judge's read as a quote, the split and the concerns, beside every seat", async ({ page }) => {
  await stub(page, { subject: WOON, snapshots: [], sessions: [session(0), session(1), session(2)] });
  await open(page, "woon");
  const latest = page.locator("#latest");
  await expect(latest.locator(".rr-sec__h")).toHaveText("Swarm recommendation");
  const memo = latest.locator(".sbj__memo-main");
  await expect(memo.locator(".rr-advice-badge--hold")).toHaveText("Hold");
  await expect(memo.locator(".sbj__memo-by")).toContainText("Judge Themis");
  await expect(memo.locator(".sbj__memo-by a")).toHaveAttribute("href", "/swarm/judgements/300");
  // The read is the rationale's first sentence, nothing after it.
  await expect(memo.locator(".sbj__quote p")).toHaveText("The take set supports a cautious read of Woon Treasury: hold the book and slow the flywheel.");
  await expect(memo).not.toContainText("cohere in prose");
  await expect(memo.locator("#split-h")).toContainText("Where the analysts split");
  await expect(memo.locator(".sbj__rec-list").first().locator("li")).toHaveText(["Whether Woon should cut risk now"]);
  await expect(memo.locator(".sbj__rec-list").last().locator("li")).toHaveText(["The brief omits the hourly rows.", "Woon's read is thin."]);
  await expect(memo.locator(".sbj__advice-t")).toHaveText("Recommendation only. peaq decides whether to act, and makes any trade itself.", { useInnerText: true });
  // The verdict explains itself in one sentence on every subject (RM-225),
  // the history's header too; the footnote says who decides.
  await memo.locator(".sbj__memo-head .rm-tip__btn").hover();
  await expect(memo.locator(".sbj__memo-head .rm-tip__bub")).toBeVisible();
  await expect(memo.locator(".sbj__memo-head .rm-tip__bub")).toHaveText("Update: adopt the swarm recommendation as the targets. Hold: keep the targets in force.");
  await expect(page.locator(".sbj__history thead .rm-tip__bub").last()).toContainText("Update: adopt the swarm recommendation as the targets");
  // No donut, no stance board and no signed-views table: the roster carries them.
  await expect(latest.locator(".sbj__stancering, .sv__wdonut, .sbj__standcard, .sbj__views")).toHaveCount(0);
  // The footer links the disclaimer; the page repeats none (David, 5 Dec).
  await expect(page.locator(".rm-disclaimer")).toHaveCount(0);

  // The roster: every seat, the views in filing order, then the seat with none.
  const roster = latest.locator(".sbj__roster");
  await expect(roster.locator(".sbj__roster-n")).toHaveText("3/4");
  await expect(roster.locator(".sbj__meter i")).toHaveCount(4);
  await expect(roster.locator(".sbj__roster-tally .sbj__tally-i").first()).toHaveText(/^\s*2\s*cautious\s*$/);
  await expect(roster.locator(".sbj__tally-conf")).toHaveText(/^\s*62%\s*mean self-rated confidence\s*$/);
  const seats = roster.locator(".sbj__seats-list li");
  await expect(seats.locator(".sbj__seat-name")).toHaveText(["DualMint", "Athena", "Woon", "Minds by Animoca Brands"]);
  await expect(seats.nth(0).locator(".sbj__seat-meta")).toHaveText(/^Neutral · .*06:52$/);
  await expect(seats.nth(1).locator(".sbj__seat-conf")).toHaveText("64%");
  await expect(seats.nth(3)).toHaveClass(/is-open/);
  await expect(seats.nth(3).locator(".sbj__seat-meta")).toHaveText("No view");
  await expect(seats.nth(3).locator(".sbj__seat-read")).toHaveCount(0);
  const read = seats.nth(1).locator(".sbj__seat-read");
  await expect(read).toHaveAttribute("href", "/swarm/takes/t-athena");
  await expect(read).toHaveAttribute("aria-label", /^Read Athena's signed view in the session of \w+ \d+, \d{4}$/);
  // The stance is a round dot in its hue: a reading, never a square.
  const dot = await seats.nth(1).locator(".sbj__seat-dot").evaluate((el) => ({ w: el.getBoundingClientRect().width, r: getComputedStyle(el).borderRadius }));
  expect(dot.w).toBeGreaterThan(4);
  expect(dot.r).toBe("50%");
  await expect(roster.locator(".sbj__roster-lnk")).toHaveAttribute("href", /\/swarm\/sessions\/00000000-0000-4000-8000-000000000000$/);

  // The history: one row per session, advice as a badge, and none where no judgement was filed.
  const hist = page.locator(".sbj__history tbody tr.mpf__chgrow");
  await expect(hist).toHaveCount(3);
  await expect(hist.nth(1).locator(".rr-advice-badge--update")).toHaveText("Update");
  await expect(hist.nth(2)).toContainText("No judgement");
  await expect(hist.first().locator("td.sma__part")).toHaveText(/^\s*\d+\/\d+\s*\d+%\s*$/);
  await expect(hist.first().locator(".sbj__leancell")).toHaveText(/^\s*Cautious\s*2\/3\s*$/);
  const regDot = await hist.first().locator(".sma__regcell i").first().evaluate((el) => {
    const cs = getComputedStyle(el);
    return { w: el.getBoundingClientRect().width, r: cs.borderRadius };
  });
  expect(regDot.w).toBeGreaterThan(4);
  expect(regDot.r).toBe("50%");
  // A row opens in place to its session's recommendation, and links the session.
  await hist.nth(1).locator("td").first().click();
  const detail = page.locator(".sbj__history .sbj__chg:not(.is-folding)");
  await expect(detail.locator(".sbj__chg-lede")).toHaveText("The take set supports a cautious read of Woon Treasury: hold the book and slow the flywheel.");
  await expect(detail).toContainText("Whether Woon should cut risk now");
  // The stances in colour, one dot per view, each count a figure.
  await expect(detail.locator(".sbj__tally .sbj__seat-dots i")).toHaveCount(3);
  await expect(detail.locator(".sbj__tally-i").first()).toHaveText(/^\s*2\s*cautious\s*$/);
  await expect(detail.locator(".sbj__tally-conf")).toHaveText(/^\s*62%\s*mean self-rated confidence\s*$/);
  await expect(detail.locator("a", { hasText: "See full session" })).toHaveAttribute("href", /\/swarm\/sessions\/00000000-0000-4000-8000-000000000001$/);
  await expect(hist.nth(1).locator(".mpf__rowpick")).toHaveAttribute("aria-expanded", "true");
});

// David, 5 Dec: the same card while the session collects. The memo leads
// with the time left and holds the finished memo's sections as ghosts; the
// roster shows the views so far, then the seats still to file.
test("a session in progress: the recommendation waits, the seats so far, who is still to file", async ({ page }) => {
  const open1 = session(9, { id: "c0ffee00-0000-4000-8000-000000000000", state: "collecting", date: iso(0), openedAt: `${iso(0)}T06:52:00.000Z`, publishedAt: null,
    windowClosesAt: new Date(Date.now() + 20 * 3600_000).toISOString(), swarmRecommendation: null, takeCount: 2 });
  await stub(page, { subject: WOON, snapshots: [], sessions: [session(0)], collecting: open1 });
  await open(page, "woon");
  const latest = page.locator("#latest");
  const memo = latest.locator(".sbj__memo.is-live");
  await expect(memo.locator(".rm-sphase")).toHaveText("collecting");
  await expect(memo.locator(".sbj__clock-h")).toHaveText("The analysts are filing.");
  await expect(memo.locator(".sbj__clock-n")).toHaveText(/^\d+h \d+m$/);
  await expect(memo.locator(".sbj__clock-t")).toContainText("Left until the window closes, ");
  await expect(memo.locator(".sbj__ghost .sbj__memo-sh")).toHaveText([/The judge's read\s*Pending/, /Where the analysts split\s*Pending/, /The judge's concerns\s*Pending/]);
  await expect(memo.locator(".sbj__advice-t")).toHaveText("Recommendation only. peaq decides whether to act, and makes any trade itself.", { useInnerText: true });
  // Nothing from the session before stands in for the recommendation.
  await expect(latest.locator(".sbj__quote, .rr-advice-badge")).toHaveCount(0);
  await expect(latest.locator(".rr-sec__aside")).toHaveCount(0);
  await expect(latest.locator(".sbj__standcard, .sbj__views")).toHaveCount(0);
  // The roster: 2/4, a segment per seat, the views so far, then one row
  // counting the seats still to file, never naming them (#1802; David, 7 Dec).
  const roster = memo.locator(".sbj__roster");
  await expect(roster.locator(".sbj__roster-n")).toHaveText("2/4");
  await expect(roster.locator(".sbj__meter i")).toHaveCount(4);
  const seats = roster.locator(".sbj__seats-list li");
  await expect(seats.locator(".sbj__seat-name")).toHaveText(["Athena", "Woon", "2 seats still to file"]);
  await expect(roster.locator("li.is-open")).toHaveCount(1);
  await expect(seats.nth(2).locator("a, .sbj__seat-meta")).toHaveCount(0);
  await expect(roster.locator(".sbj__roster-lnk")).toHaveAttribute("href", "/swarm/sessions/c0ffee00-0000-4000-8000-000000000000");
  // First after the facts strip, then the holdings (David, 4 Dec).
  const order = await latest.evaluate((el) => {
    let p = el.previousElementSibling;
    while (p && p.tagName === "TEMPLATE") p = p.previousElementSibling;
    let n = el.nextElementSibling;
    while (n && n.tagName === "TEMPLATE") n = n.nextElementSibling;
    return [p?.className, n?.id];
  });
  expect(order).toEqual(["rr-meta", "holdings"]);
  const ids = await page.locator("section.rr-sec").evaluateAll((els) => els.map((e) => e.id));
  expect(ids).toEqual(["latest", "holdings", "history", "profile"]);
});

// David, 30 Nov: a session in progress shows in the first screen, without
// scrolling, on a desktop and on a phone, even under a long name and lede.
for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`at ${width}x${height} the session in progress is in the first screen`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const open1 = session(9, { id: "c0ffee00-0000-4000-8000-000000000001", state: "collecting", date: iso(0), openedAt: `${iso(0)}T06:52:00.000Z`, publishedAt: null,
      windowClosesAt: new Date(Date.now() + 20 * 3600_000).toISOString(), swarmRecommendation: null, takeCount: 2 });
    const days = [2, 1, 0].map((ago) => reading(iso(ago), [{ token: "PEAQ", chain: "peaq", balance: 300000, price_usd: 0.05, value_usd: 15000 }], 15000));
    await stub(page, {
      subject: { ...WOON, name: "RM Protocol Labs Treasury", thesisBlurb: "Robot Money's protocol-owned capital, held in three wallets on Base. ".repeat(5).trim() },
      snapshots: days, sessions: [session(0)], collecting: open1,
    });
    await open(page, "woon");
    await page.evaluate(() => window.scrollTo(0, 0));
    const box = await page.locator(".sbj .sbj__clock-n").first().boundingBox();
    expect(box).not.toBeNull();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(height);
  });
}

// David, 5 Dec: the history's stance is the one most analysts filed, a
// count, not an average; a tie reads as Split, never as the first listed.
test("a tied session reads as Split, the swarm stance a word and a count", async ({ page }) => {
  const tied = session(0);
  tied.swarmRecommendation = { ...(tied.swarmRecommendation as Record<string, unknown>), stances: { neutral: 2, cautious: 2 } };
  await stub(page, { subject: WOON, snapshots: [], sessions: [tied] });
  await open(page, "woon");
  const cell = page.locator(".sbj__history tr.mpf__chgrow").first().locator(".sbj__leancell");
  await expect(cell).toHaveText(/^\s*Split\s*2\/4\s*$/);
  // No dot: the judge's and the regime's columns carry the colour (David, 5 Dec).
  await expect(cell.locator("i")).toHaveCount(0);
});

test("a new subject: no session yet, no wallets on record", async ({ page }) => {
  const opens = `${iso(-1)}T12:52:00.000Z`;
  await stub(page, { subject: { ...WOON, wallets: [], linkedMemberId: null }, snapshots: [], sessions: [], nextSessionAt: opens });
  await open(page, "woon");
  await expect(page.locator(".sbj .rr-meta").first()).toContainText("No reading yet");
  await expect(page.locator("#latest .sbj__wait-k")).toHaveText("No recommendation yet");
  await expect(page.locator("#latest .sbj__wait-t")).toContainText("The first session opens on");
  await expect(page.locator("#history")).toContainText("No sessions yet.");
  await expect(page.locator("#holdings .rr-ring--empty")).toContainText("No wallets on record");
  await expect(page.locator("#holdings .rr-prose")).toHaveText("peaq has listed no wallet for Woon Treasury.");
  await expect(page.locator(".sbj .rr-dl")).toContainText("None on record");
});

test("the history pages on with Show earlier", async ({ page }) => {
  const first = Array.from({ length: 12 }, (_, i) => session(i));
  const second = Array.from({ length: 5 }, (_, i) => session(12 + i));
  const calls = await stub(page, { subject: WOON, snapshots: [], pages: [first, second] });
  await open(page, "woon");
  await expect(page.locator(".sbj__history tbody tr.mpf__chgrow")).toHaveCount(12);
  await expect(page.locator(".sbj__pager [role=status]")).toHaveText("1–12");
  await page.locator(".sbj__pager .rr-btn", { hasText: "Show earlier" }).click();
  await expect(page.locator(".sbj__history tbody tr.mpf__chgrow")).toHaveCount(17);
  await expect(page.locator(".sbj__pager [role=status]")).toHaveText("1–17 of 17");
  await expect(page.locator(".sbj__pager .rr-btn")).toHaveCount(0);
  await expect(page.locator("#history .rr-sec__aside")).toContainText("17 sessions since");
  expect(calls.cursors).toContain("1");
});

test("a subject that cannot be loaded offers to try again", async ({ page }) => {
  await stub(page, { failSubject: true });
  await page.route("**/data/swarm/manifests/subjects/nobody.json", (route) => route.fulfill({ status: 404, body: "" }));
  await open(page, "nobody");
  await expect(page.locator(".sbj .sv__error")).toHaveText("Subject not found.");
  await expect(page.locator(".sbj .rr-head button", { hasText: "Try again" })).toBeVisible();
});

test("on a phone the page never scrolls sideways; wide tables scroll in their box", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await stub(page, {
    subject: WOON,
    snapshots: [iso(2), iso(1), iso(0)].map((d) => reading(d, [{ token: "PEAQ", chain: "peaq", balance: 300000, price_usd: 0.05, value_usd: 15000 }], 15000)),
    sessions: [session(0), session(1)],
  });
  await open(page, "woon");
  await expect(page.locator(".sbj__seats-list li")).toHaveCount(4);
  const overflow = await page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

// Issue 1081: a session whose row was created days before its brief went out
// is shown on the day it opened, in the facts, the latest block and the history.
test("a session is shown on the day it opened, not the day its row was created", async ({ page }) => {
  const s = session(0, { date: "2026-09-28", openedAt: "2026-10-01T02:01:00.000Z", publishedAt: "2026-10-01T02:08:00.000Z" });
  await stub(page, { subject: WOON, snapshots: [], sessions: [s] });
  await open(page, "woon");
  await expect(page.locator(".sbj__history tbody th .mpf__rowpick").first()).toHaveText("Oct 1, 2026");
  await expect(page.locator("#latest .sbj__memo-k")).toHaveText("Session of Oct 1, 2026");
  await expect(page.locator(".sbj")).not.toContainText("Sep 28, 2026");
});

test("a long thesis reads two lines on a phone until More", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const thesis = "Woon is peaq's first non-human team member, a tokenized agent working as social media intern for peaq. ".repeat(4).trim();
  await stub(page, { subject: { ...WOON, thesisBlurb: thesis }, snapshots: [], sessions: [session(0)] });
  await open(page, "woon");
  const lede = page.locator(".rr-lede");
  const lines = () => lede.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
  expect(await lines()).toBe(2);
  await expect(lede).toHaveText(thesis);
  const more = page.locator(".rr-lede__more");
  await expect(more).toHaveText("More");
  await more.click();
  expect(await lines()).toBeGreaterThan(2);
  await expect(more).toHaveText("Less");
  await expect(more).toHaveAttribute("aria-expanded", "true");
});
