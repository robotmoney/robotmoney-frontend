import { expect, test, type Page } from "@playwright/test";

// The shared parts (views/_parts.html, lib/parts.js), each tested once here
// on a harness view, so the pages' own specs need not test them again (David,
// 9 Dec 2026: "if we fix something in one place, it automatically changes
// and gets fixed across all occurrences. It's also easier to test").
// The harness is mounted through the real router, which loads the parts
// file before it mounts a view: it stands in for /disclaimer's view, a real
// route, so the route guard (e2e-route-rename-guard) still sees a shipped page.

const HARNESS = `
<section class="cv cv--detail" x-data="{
  update: { key: 'update', label: 'Update' },
  facts: [
    { k: 'Signed views', v: '6/9' },
    { k: 'Judges', tip: 'Every judge is asked.', v: '1/3' },
    { k: 'Regime', dot: '#ff7a29', v: 'Risk-off' },
    { k: 'Latest session', v: 'Dec 7, 2026', href: '/swarm/sessions/s1' },
    { k: 'Judge advised', advice: { key: 'hold', label: 'Hold' } },
  ],
  live: { phase: { cls: 'rm-sphase rm-sphase--open', label: 'collecting' }, facts: [{ k: '6/9 signed views filed' }, { k: 'Window closes in', v: '2h 50m', title: 'Dec 9, 12:52 UTC' }], href: '/swarm/sessions/s2' },
  long: 'One. '.repeat(400),
  ex: { drawer: true, ring: { svg: '', aria: 'Swarm recommendation', total: '100%', centre: 'Swarm recommendation' },
    cols: [{ label: 'Current weights', tip: 'The weights in force.' }, { label: 'Analyst recommendation', tip: 'Its weights.' }, { label: 'Swarm recommendation', tip: 'The mean.' }],
    rows: [
      { key: 'cdy', label: 'Risk-off assets', hue: '#5eb39a', pctText: '45.0%', cells: [{ v: '50.0%' }, { v: '45.0%', d: '−5.0%', dCls: 'down', strong: true }, { v: '51.8%', d: '+1.8%', dCls: 'up', strong: true }],
        assets: [{ key: 'aave', label: 'Aave', colour: '#5eb39a', sleeve: '40.0%', whole: '20.0%' }] },
      { key: 'gold', label: 'Gold', hue: '#f0dca0', pctText: '14.0%', cells: [{ v: '14.0%' }, { v: '14.0%', d: '–', dCls: 'flat', strong: true }, { v: '15.7%', d: '+1.7%', dCls: 'up', strong: true }], assets: [] },
    ] },
  viewsData: { cols: [{ key: 'cdy', label: 'Risk-off assets', hue: '#5eb39a' }], empty: 'No signed views yet',
      rows: [{ key: 'a', name: 'Athena', href: '/swarm/members/athena', mark: '', operator: 'Not stated', operatorStated: false, stance: 'cautious', confidence: '58%',
        weights: [{ key: 'cdy', text: '54.0%' }], sum: 'Risk-off assets 54.0%',
        seal: { state: 'verified', tip: 'Checks out.', path: 'M4.6 8.2l2.3 2.3 4.6-5', bad: false, arch: false, takeId: 't1', href: '/swarm/takes/t1' }, view: { href: '/swarm/takes/t1', aria: 'Read Athena’s signed view' } }],
      foot: { label: 'Swarm recommendation', weights: [{ key: 'cdy', text: '51.8%' }], sum: 'Risk-off assets 51.8%' } },
}">
  <div class="sv__body sv__body--narrow rr">
    <p id="a-update"><span x-part:advice="{ call: update }"></span></p>
    <p id="a-pending"><span x-part:advice="{ call: { key: 'pending', label: 'Pending' }, end: true }"></span></p>
    <p id="a-none"><span x-part:advice="{ call: null }"></span></p>
    <p id="s-analyst"><span x-part:stance="$parts.analystStance('cautious')"></span></p>
    <div id="facts" class="rr-meta"><span x-part:facts="facts"></span></div>
    <div id="live"><div x-part:live="live"></div></div>
    <div id="said-text"><div x-part:said="{ title: $parts.inWords('Themis'), by: $parts.verbatim('Themis', 'judge'), text: long, lines: 3, more: 'Read the whole rationale' }"></div></div>
    <div id="said-rows"><div x-part:said="{ title: $parts.inWords('Athena'), by: 'Verbatim', rows: [
      { key: 'r', label: 'Rationale', text: 'Short.' },
      { key: 'c', label: 'Concerns', listCls: 'sn__concerns', list: [{ text: 'Thin.' }, { text: 'Late.' }] },
      { key: 's', label: 'Where the analysts split', list: [{ text: 'Equities', named: [{ name: 'Ana', href: '/a' }, { name: 'Bo', href: null }] }] },
      { key: 'h', label: 'Memo', html: '<b>bold</b>' },
    ] }"></div></div>
    <div id="views"><div x-part:views="viewsData"></div></div>
    <div id="ex"><div x-part:explorer="ex"></div></div>
    <div id="call"><div x-part:call="{ judge: { name: 'Themis', href: '/swarm/members/themis' }, call: update, before: [{ text: 'Thinly supported.', cls: 'sn__thin' }], outcome: { k: 'Current weights', word: 'Updated' }, after: [{ text: 'Last weights change: Nov 4, 2026.', cls: 'sn__set' }], href: '/swarm/judgements/1' }"></div></div>
  </div>
</section>`;

async function harness(page: Page, width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await page.route("**/api/**", (route) => route.fulfill({ status: 404, contentType: "application/json", body: "{}" }));
  await page.route("**/views/disclaimer.html", (route) => route.fulfill({ status: 200, contentType: "text/html", body: HARNESS }));
  await page.goto("/disclaimer");
  await expect(page.locator("#a-update .rr-advice-badge")).toBeVisible();
}

test("advice: Update, Pending and No judgement, each a badge that explains itself", async ({ page }) => {
  await harness(page);
  const up = page.locator("#a-update");
  await expect(up.locator(".rr-advice-badge")).toHaveText("Update");
  await expect(up.locator(".rr-advice-badge")).toHaveClass(/rr-advice-badge--update/);
  await expect(up.locator("button")).toHaveAttribute("aria-label", "Update: what it means");
  await expect(up.locator(".rm-tip__bub")).toHaveText("Update: adopt the swarm recommendation as the targets. Hold: keep the targets in force.");
  await expect(page.locator("#a-pending .rr-advice-badge--pending")).toHaveText("Pending");
  await expect(page.locator("#a-pending .rm-tip")).toHaveClass(/rm-tip--end/);
  await expect(page.locator("#a-pending .rm-tip__bub")).toHaveText("The judge reads every signed view once the window closes, then advises Update or Hold.");
  await expect(page.locator("#a-none .sbj__chip-none")).toHaveText("No judgement");
  // The host adds no box of its own.
  await expect(page.locator("#a-update > .rr-part")).toHaveCSS("display", "contents");
});

test("stance: an analyst's stance in its colour, explaining itself", async ({ page }) => {
  await harness(page);
  const s = page.locator("#s-analyst");
  await expect(s.locator(".sv__stance-badge")).toHaveText("cautious");
  await expect(s.locator(".rm-tip__bub")).toHaveText(/^The analyst's own read of the market: /);
  await expect(s.locator(".sv__stance-badge i")).toBeVisible();
});

test("facts: label and value pairs, with a tip, a dot, a link or a badge for the value", async ({ page }) => {
  await harness(page);
  const items = page.locator("#facts .rr-meta__i");
  await expect(items).toHaveText(["Signed views 6/9", /^Judges/, "Regime Risk-off", "Latest session Dec 7, 2026", /^Judge advised\s*Hold/]);
  // The items sit in the strip's own flex row, through the part's wrappers.
  const tops = await items.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
  expect(new Set(tops).size, "one row at 1280px").toBe(1);
  await expect(items.nth(1).locator(".rm-tip__bub")).toHaveText("Every judge is asked.");
  await expect(items.nth(2).locator("i")).toHaveCSS("background-color", "rgb(255, 122, 41)");
  await expect(items.nth(3).locator("a")).toHaveAttribute("href", "/swarm/sessions/s1");
  await expect(items.nth(4).locator(".rr-advice-badge--hold")).toHaveText("Hold");
});

test("live: the phase, each fact a cell with a hairline between, and the way to the session", async ({ page }) => {
  await harness(page);
  const live = page.locator("#live .sv__live");
  await expect(live.locator(".rm-sphase")).toHaveText("collecting");
  const cells = live.locator(".sv__live-meta");
  await expect(cells).toHaveText(["6/9 signed views filed", "Window closes in 2h 50m"]);
  await expect(cells.nth(1)).toHaveCSS("border-left-style", "solid");
  await expect(cells.nth(1).locator("b")).toHaveAttribute("title", "Dec 9, 12:52 UTC");
  await expect(live.locator("a")).toHaveAttribute("href", "/swarm/sessions/s2");
});

test("live: on a phone each fact takes its own line, with no rule", async ({ page }) => {
  await harness(page, 390);
  const cells = page.locator("#live .sv__live-meta");
  await expect(cells.nth(1)).toHaveCSS("border-left-style", "none");
  const [a, b] = await cells.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
  expect(b).toBeGreaterThan(a);
});

test("said: a model's words under its name, clamped with a way to read the rest", async ({ page }) => {
  await harness(page);
  const said = page.locator("#said-text .rr-said");
  await expect(said.locator(".sbj__memo-k")).toHaveText("In Themis' words");
  await expect(said.locator(".sbj__memo-by")).toHaveText("Verbatim from Themis, an AI judge");
  const text = said.locator(".sn__said");
  const shut = await text.evaluate((e) => e.getBoundingClientRect().height);
  await said.getByRole("button", { name: "Read the whole rationale" }).click();
  const open = await text.evaluate((e) => e.getBoundingClientRect().height);
  expect(open).toBeGreaterThan(shut * 2);
  await expect(said.getByRole("button", { name: "Show less" })).toBeVisible();
});

test("said: labelled rows of a passage, a list with the analysts named, and rendered lines", async ({ page }) => {
  await harness(page);
  const rows = page.locator("#said-rows .tk__part-sec");
  await expect(page.locator("#said-rows .sbj__memo-k")).toHaveText("In Athena's words");
  await expect(rows.locator(".tk__h")).toHaveText(["Rationale", "Concerns", "Where the analysts split", "Memo"]);
  await expect(rows.nth(1).locator(".sn__concerns li")).toHaveText(["Thin.", "Late."]);
  await expect(rows.nth(2).locator(".sn__named")).toHaveText("Named: Ana and Bo.");
  await expect(rows.nth(2).locator(".sn__named a")).toHaveAttribute("href", "/a");
  await expect(rows.nth(3).locator("b")).toHaveText("bold");
});

test("call: the judge linked, its advice, its notes, what became of the weights, and a small link to the judgement", async ({ page }) => {
  await harness(page);
  const call = page.locator("#call");
  await expect(call.locator(".sn__judge-k")).toHaveText("Judge · Themis");
  await expect(call.locator(".sn__judge-k a")).toHaveAttribute("href", "/swarm/members/themis");
  await expect(call.locator(".rr-advice-badge--update")).toHaveText("Update");
  await expect(call.locator(".sn__thin")).toHaveText("Thinly supported.");
  await expect(call.locator(".sn__mp .rr-advice__k")).toHaveText("Current weights");
  await expect(call.locator(".sn__mp .sn__lens")).toHaveText("Updated");
  await expect(call.locator(".sn__set")).toHaveText("Last weights change: Nov 4, 2026.");
  const link = call.locator("a.sma__judgement");
  await expect(link).toHaveAttribute("href", "/swarm/judgements/1");
  await expect(link).toHaveClass(/rr-meta__lnk/);
});

test("views: one row an analyst, the operator under the name, the signature in its own column, the swarm recommendation below", async ({ page }) => {
  await harness(page);
  const t = page.locator("#views .sn__views");
  await expect(t.locator("thead th")).toHaveText(["Analyst", /^Stance/, /^Self-rated confidence/, "Risk-off assets", /^Signature/, "View"]);
  const row = t.locator("tbody tr").first();
  await expect(row.locator("th .rr-lnk")).toHaveText("Athena");
  await expect(row.locator("th .sn__op")).toHaveText("Not stated");
  await expect(row.locator("th .sn__op")).toHaveClass(/rr-dim/);
  await expect(row.locator(".sv__stance-badge")).toHaveText("cautious");
  await expect(row.locator("td.sn__w")).toHaveText("54.0%");
  await expect(row.locator("td.sn__sig [data-verified-badge]")).toHaveAttribute("data-verified-state", "verified");
  await expect(row.locator("td.sn__sig .sv__vfy-label")).toBeVisible();
  await expect(row.locator("td.sn__read a")).toHaveAttribute("aria-label", "Read Athena’s signed view");
  await expect(t.locator("tfoot th")).toHaveText("Swarm recommendation");
  await expect(t.locator("tfoot td.sn__w")).toHaveText("51.8%");
});

test("views: on a phone a row is the analyst and its seal, then its stance and the way in, then its weights", async ({ page }) => {
  await harness(page, 390);
  const row = page.locator("#views .sn__views tbody tr").first();
  const r = await row.evaluate((tr) => {
    const box = (sel: string) => tr.querySelector(sel)!.getBoundingClientRect();
    return { name: box("th"), seal: box(".sn__sig"), stance: box(".sn__st"), read: box(".sn__read"), sum: box(".sn__sum") };
  });
  expect(r.seal.left).toBeGreaterThanOrEqual(r.name.right - 1);
  expect(r.stance.top).toBeGreaterThanOrEqual(r.name.bottom - 1);
  expect(r.read.top).toBeGreaterThanOrEqual(r.name.bottom - 1);
  expect(r.sum.top).toBeGreaterThanOrEqual(r.stance.bottom - 1);
  await expect(page.locator("#views .sn__views tbody .sn__sum")).toHaveText("Risk-off assets 54.0%");
});

test("explorer: current weights, then each recommendation with its change beside it; a sleeve in focus names itself and opens what it holds", async ({ page }) => {
  await harness(page);
  const x = page.locator("#ex .rr-x");
  await expect(x.locator("thead th")).toHaveText(["Sleeve", /^Current weights/, /^Analyst recommendation/, /^Swarm recommendation/]);
  const row = x.locator("tbody tr").first();
  await expect(row.locator("td")).toHaveText(["50.0%", "45.0% −5.0%", "51.8% +1.8%"]);
  await expect(row.locator(".rr-x__d").first()).toHaveClass(/\bdown\b/);
  // The weights line up whatever the change's width ("–" or "+1.8%").
  const lefts = await x.locator("tbody tr").evaluateAll((trs) => trs.map((tr) => Math.round(tr.querySelectorAll("td b")[0].getBoundingClientRect().right)));
  expect(lefts[0]).toBe(lefts[1]);
  await expect(x.locator("figcaption")).toHaveText(/^100%\s*Swarm recommendation$/);
  await row.hover();
  await expect(x.locator("figcaption")).toHaveText(/^45\.0%\s*Risk-off assets$/);
  await row.locator(".rr-x__pick").click();
  await expect(x.locator(".rr-x__drawer")).toHaveClass(/is-open/);
  await expect(x.locator(".rr-x__assets tbody th")).toHaveText("Aave");
  await expect(x.locator(".rr-x__assets thead th").last()).toHaveText(/^% of weights/);
});

test("the parts file is never a page: /_parts renders not-found", async ({ page }) => {
  await page.route("**/api/**", (route) => route.fulfill({ status: 404, contentType: "application/json", body: "{}" }));
  await page.goto("/_parts");
  await expect(page.locator("h1")).toHaveText(/not found/i);
});
