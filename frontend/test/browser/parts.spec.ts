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
  live: { phase: { cls: 'rm-sphase rm-sphase--open', label: 'collecting' }, facts: [{ n: '6/9', k: 'signed views filed' }, { k: 'Window closes in', v: '2h 50m', title: 'Dec 9, 12:52 UTC' }], href: '/swarm/sessions/s2' },
  long: 'One. '.repeat(400),
  ex: { drawer: true, ring: { svg: '', aria: 'Swarm recommendation', total: '100%', centre: 'Swarm recommendation' },
    cols: [{ label: 'Current weights', tip: 'The weights in force.' }, { label: 'Analyst recommendation', tip: 'Its weights.' }, { label: 'Swarm recommendation', tip: 'The mean.' }],
    rows: [
      { key: 'cdy', label: 'Risk-off assets', hue: '#5eb39a', pctText: '45.0%', cells: [{ v: '50.0%' }, { v: '45.0%', d: '−5.0%', dCls: 'down', strong: true }, { v: '51.8%', d: '+1.8%', dCls: 'up', strong: true }],
        assets: [{ key: 'aave', label: 'Aave', colour: '#5eb39a', sleeve: '40.0%', whole: '20.0%' }] },
      { key: 'gold', label: 'Gold', hue: '#f0dca0', pctText: '14.0%', cells: [{ v: '14.0%' }, { v: '14.0%', d: '–', dCls: 'flat', strong: true }, { v: '15.7%', d: '+1.7%', dCls: 'up', strong: true }], assets: [] },
    ] },
  viewsData: { cols: [{ key: 'cdy', label: 'Risk-off assets', hue: '#5eb39a' }], empty: 'No signed views yet',
      rows: [{ key: 'a', name: 'Athena', href: '/swarm/members/athena', mark: '', stance: 'cautious', confidence: '58%',
        weights: [{ key: 'cdy', v: 54, text: '54.0%' }],
        seal: { state: 'verified', tip: 'Checks out.', path: 'M4.6 8.2l2.3 2.3 4.6-5', bad: false, arch: false, takeId: 't1', href: '/swarm/takes/t1' }, view: { href: '/swarm/takes/t1', aria: 'Read Athena’s signed view' } },
        { key: 'b', name: 'Draco', href: '/swarm/members/draco', mark: '', stance: 'neutral', confidence: '40%',
        weights: [{ key: 'cdy', v: 49, text: '49.0%' }],
        seal: { state: 'unverified', tip: 'Did not check out.', path: 'M5 5l6 6M11 5l-6 6', bad: true, arch: false, takeId: 't2', href: '/swarm/takes/t2' }, view: { href: '/swarm/takes/t2' } }],
      foot: { label: 'Swarm recommendation', weights: [{ key: 'cdy', v: 51.8, text: '51.8%' }] } },
}">
  <div class="sv__body sv__body--narrow rr">
    <p id="a-update"><span x-part:advice="{ call: update, tip: true }"></span></p>
    <p id="a-plain"><span x-part:advice="{ call: update }"></span></p>
    <p id="a-pending"><span x-part:advice="{ call: { key: 'pending', label: 'Pending' }, end: true, tip: true }"></span></p>
    <p id="a-none"><span x-part:advice="{ call: null }"></span></p>
    <p id="s-analyst"><span x-part:stance="$parts.analystStance('cautious', true)"></span></p>
    <p id="s-plain"><span x-part:stance="$parts.analystStance('cautious')"></span></p>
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
    <div id="dec"><div x-part:decision="$parts.decision({ session: { date: 'Dec 8, 2026', href: '/swarm/sessions/s1' }, state: 'published', judge: { name: 'Themis', href: '/swarm/members/themis' }, call: update, stance: $parts.analystStance('cautious'), views: '6/9', weights: 'Updated', lastChange: { date: 'Nov 4, 2026', href: '/model-portfolio#history' }, notes: [{ text: 'Thinly supported.', cls: 'sn__thin' }], judgementHref: '/swarm/judgements/1' })"></div></div>
    <div id="dec-live"><div x-part:decision="$parts.decision({ session: { date: 'Dec 9, 2026', href: '/swarm/sessions/s2', live: true }, state: 'collecting', views: '5/9', weights: 'Unchanged' })"></div></div>
    <div id="dec-none"><div x-part:decision="$parts.decision({ state: 'published', call: null })"></div></div>
    <div id="dec-held"><div x-part:decision="$parts.decision({ state: 'held', notes: [{ text: 'Too few views.' }] })"></div></div>
    <div id="dec-closed"><div x-part:decision="$parts.decision({ state: 'closed', weights: 'Unchanged' })"></div></div>
  </div>
</section>`;

async function harness(page: Page, width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await page.route("**/api/**", (route) => route.fulfill({ status: 404, contentType: "application/json", body: "{}" }));
  await page.route("**/views/disclaimer.html", (route) => route.fulfill({ status: 200, contentType: "text/html", body: HARNESS }));
  await page.goto("/disclaimer");
  await expect(page.locator("#a-update .rr-advice-badge")).toBeVisible();
}

test("advice: Update, Pending and No judgement; plain under a label, explaining itself only when asked", async ({ page }) => {
  await harness(page);
  const up = page.locator("#a-update");
  await expect(up.locator(".rr-advice-badge")).toHaveText("Update");
  await expect(up.locator(".rr-advice-badge")).toHaveClass(/rr-advice-badge--update/);
  // A decided advice is a tinted field (C1, David, 9 Dec 2026): Update a dark
  // cyan field, light cyan words and a cyan dot, never the orange of loss;
  // Hold a dim white field. (A lost rule once left both colourless.)
  await expect(up.locator(".rr-advice-badge")).toHaveCSS("background-color", "rgb(5, 37, 44)");
  await expect(up.locator(".rr-advice-badge")).toHaveCSS("color", "rgb(125, 240, 255)");
  await expect(up.locator(".rr-advice-badge i")).toHaveCSS("background-color", "rgb(0, 229, 255)");
  await expect(up.locator("button")).toHaveAttribute("aria-label", "Update: what it means");
  // A badge that stands alone explains its own value, never both (9 Dec).
  await expect(up.locator(".rm-tip__bub")).toHaveText("The judge advised adopting this session's swarm recommendation as the weights.");
  // Plain by default: the label over it carries the tip (David, 9 Dec 2026).
  await expect(page.locator("#a-plain .rr-advice-badge")).toHaveText("Update");
  await expect(page.locator("#a-plain button, #a-plain .rm-tip__bub")).toHaveCount(0);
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
  await expect(page.locator("#s-plain .sv__stance-badge")).toHaveText("cautious");
  await expect(page.locator("#s-plain button, #s-plain .rm-tip__bub")).toHaveCount(0);
});

test("facts: label and value pairs, with a tip, a dot, a link or a badge for the value", async ({ page }) => {
  await harness(page);
  const items = page.locator("#facts .rr-meta__i");
  // One order on every page (FACT_ORDER, David 11 Dec): the regime leads.
  await expect(items).toHaveText(["Regime Risk-off", "Signed views 6/9", /^Judges/, "Latest session Dec 7, 2026", /^Judge advised\s*Hold/]);
  // The items sit in the strip's own flex row, through the part's wrappers.
  // The strip centres its items, so one row is one centre line.
  const mids = await items.evaluateAll((els) => els.map((e) => { const b = e.getBoundingClientRect(); return b.top + b.height / 2; }));
  expect(Math.max(...mids) - Math.min(...mids), "one row at 1280px").toBeLessThan(1.5);
  await expect(items.nth(2).locator(".rm-tip__bub")).toHaveText("Every judge is asked.");
  await expect(items.nth(0).locator("i")).toHaveCSS("background-color", "rgb(255, 122, 41)");
  await expect(items.nth(3).locator("a")).toHaveAttribute("href", "/swarm/sessions/s1");
  await expect(items.nth(4).locator(".rr-advice-badge--hold")).toHaveText("Hold");
  await expect(items.nth(4).locator(".rr-advice-badge--hold i")).toHaveCSS("background-color", "rgb(242, 244, 249)");
  await expect(items.nth(4).locator(".rr-advice-badge--hold")).toHaveCSS("background-color", "rgb(30, 32, 36)");
});

test("live: the phase, each fact a cell with a hairline between, and the way to the session", async ({ page }) => {
  await harness(page);
  const live = page.locator("#live .sv__live");
  await expect(live.locator(".rm-sphase")).toHaveText("collecting");
  const cells = live.locator(".sv__live-meta");
  await expect(cells).toHaveText(["6/9 signed views filed", "Window closes in 2h 50m"]);
  await expect(cells.nth(1)).toHaveCSS("border-left-style", "solid");
  await expect(cells.nth(1).locator("b")).toHaveAttribute("title", "Dec 9, 12:52 UTC");
  // The count is bold, as the time is (David, 9 Dec 2026).
  await expect(cells.nth(0).locator("b")).toHaveText("6/9");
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

test("decision: one labelled row each, every label with its tip, the badges plain, notes and the way to the judgement", async ({ page }) => {
  await harness(page);
  const d = page.locator("#dec");
  const rows = d.locator(".rr-decide__dl > div");
  await expect(rows.locator("dt button")).toHaveText(["Latest published session", "Judge", "Judge advised", "Swarm stance", "Signed views", "Current weights", "Last weights change"]);
  await expect(rows.locator("dt .rm-tip__bub")).toHaveCount(7);
  await expect(rows.nth(0).locator("dd a")).toHaveAttribute("href", "/swarm/sessions/s1");
  await expect(rows.nth(1).locator("dd a")).toHaveAttribute("href", "/swarm/members/themis");
  await expect(rows.nth(2).locator(".rr-advice-badge--update")).toHaveText("Update");
  await expect(rows.nth(2).locator("dt .rm-tip__bub")).toHaveText(/^Update: adopt the swarm recommendation as the weights/);
  await expect(rows.locator("dd .rm-tip__bub")).toHaveCount(0);
  await expect(rows.nth(4).locator("dd")).toHaveText("6/9");
  await expect(rows.nth(5).locator("dd")).toHaveText("Updated");
  await expect(rows.nth(6).locator("dd a")).toHaveAttribute("href", "/model-portfolio#history");
  await expect(d.locator(".sn__thin")).toHaveText("Thinly supported.");
  await expect(d.locator("a.rr-decide__more")).toHaveAttribute("href", "/swarm/judgements/1");
  // Every label on one line.
  const tall = await rows.locator("dt button").evaluateAll((els) => els.filter((e) => e.getBoundingClientRect().height > 30).length);
  expect(tall).toBe(0);
});

test("decision: the states, collecting, no judgement, held and closed", async ({ page }) => {
  await harness(page);
  const live = page.locator("#dec-live .rr-decide__dl > div");
  // The rows still to come keep their place, empty (David, 11 Dec 2026).
  await expect(live.locator("dt button")).toHaveText(["Session in progress", "Judge", "Judge advised", "Signed views", "Current weights"]);
  await expect(live.nth(1).locator("dd")).toHaveText("–");
  await expect(live.nth(4).locator("dd")).toHaveText("–");
  await expect(live.nth(2).locator(".rr-advice-badge--pending")).toHaveText("Pending");
  await expect(live.nth(2).locator("dt .rm-tip__bub")).toHaveText(/^The judge reads every signed view/);
  await expect(page.locator("#dec-none .sbj__chip-none")).toHaveText("No judgement");
  await expect(page.locator("#dec-held dd")).toHaveText("–");
  await expect(page.locator("#dec-held .rr-note")).toHaveText("Too few views.");
  const closed = page.locator("#dec-closed .rr-decide__dl > div");
  await expect(closed.locator("dt button")).toHaveText(["Judge advised", "Current weights"]);
  await expect(closed.nth(0).locator("dd")).toHaveText("Not published");
});

test("views: one row an analyst, its recommendation one bar, a seal only where it is not verified, the swarm recommendation below", async ({ page }) => {
  await harness(page);
  const t = page.locator("#views .sn__views");
  // No current-weights row, operator line or Signature column (David, 11 Dec).
  await expect(t.locator("thead tr").first().locator("th")).toHaveText(["Analyst", /^Analyst recommendation/, /^Stance/, /^Self-rated confidence/, "View"]);
  await expect(t.locator("thead tr")).toHaveCount(1);
  const row = t.locator("tbody tr").first();
  await expect(row.locator("th .rr-lnk")).toHaveText("Athena");
  await expect(row.locator("th small")).toHaveCount(0);
  await expect(row.locator(".sv__stance-badge")).toHaveText("cautious");
  await expect(row.locator(".rr-wbar__s b")).toHaveText("54.0%");
  await expect(row.locator(".rr-wbar")).toHaveAttribute("aria-label", "Risk-off assets 54.0%");
  await expect(row.locator(".rr-wbar__s")).toHaveAttribute("data-mark", "series");
  // A segment fills the bar's height in its sleeve's hue.
  const seg = await row.locator(".rr-wbar__s").evaluate((e) => ({ h: e.getBoundingClientRect().height, bar: e.parentElement!.getBoundingClientRect().height, bg: getComputedStyle(e).backgroundColor }));
  expect(seg.h).toBe(seg.bar);
  expect(seg.bg).toBe("rgb(94, 179, 154)");
  // A verified view carries no seal in the table; one that is not reads its
  // word under the name.
  await expect(row.locator("[data-verified-badge]")).toHaveCount(0);
  const bad = t.locator("tbody tr").nth(1).locator("th [data-verified-badge]");
  await expect(bad).toHaveAttribute("data-verified-state", "unverified");
  await expect(bad.locator(".sv__vfy-label")).toBeVisible();
  await expect(row.locator("td.sn__read a")).toHaveAttribute("aria-label", "Read Athena’s signed view");
  await expect(t.locator("tfoot th")).toHaveText("Swarm recommendation");
  await expect(t.locator("tfoot .rr-wbar__s b")).toHaveText("51.8%");
  await expect(page.locator("#views .rr-wbar__key")).toHaveText("Risk-off assets");
});

test("views: on a phone a row is the analyst, then its stance and the way in, then its bar", async ({ page }) => {
  await harness(page, 390);
  const row = page.locator("#views .sn__views tbody tr").first();
  const r = await row.evaluate((tr) => {
    const box = (sel: string) => tr.querySelector(sel)!.getBoundingClientRect();
    return { name: box("th"), stance: box(".sn__st"), read: box(".sn__read"), sum: box(".rr-wbar") };
  });
  expect(r.stance.top).toBeGreaterThanOrEqual(r.name.bottom - 1);
  expect(r.read.top).toBeGreaterThanOrEqual(r.name.bottom - 1);
  expect(r.sum.top).toBeGreaterThanOrEqual(r.stance.bottom - 1);
  expect(r.sum.width).toBeGreaterThan(300);
  expect(r.read.right).toBeLessThanOrEqual(390);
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
  // A click opens what the sleeve holds as rows under it, inside the table,
  // in the sleeve's colour (David, 9 Dec 2026): its name and its weight in
  // the whole portfolio, nothing else. Shut, a sleeve draws no rows.
  await expect(x.locator(".rr-x__group.is-open")).toHaveCount(0);
  await expect(x.locator(".rr-x__sub")).toHaveCount(0);
  await row.locator(".rr-x__pick").click();
  await expect(row.locator(".rr-x__pick")).toHaveAttribute("aria-expanded", "true");
  const sub = x.locator(".rr-x__group.is-open .rr-x__sub");
  await expect(sub).toHaveCount(1);
  await expect(sub.locator("th")).toHaveText(/^\s*Aave\s*$/);
  await expect(sub.locator("td")).toHaveText(["20.0%", "", ""]);
  await expect(sub.locator("th i")).toHaveCSS("background-color", "rgb(94, 179, 154)");
  await expect(x.locator(".rr-x__drawer, .rr-x__assets")).toHaveCount(0);
  // A sleeve with no holdings named says so, in a row of its own.
  await x.locator(".rr-x__pick", { hasText: "Gold" }).click();
  await expect(x.locator(".rr-x__group.is-open .rr-x__subnote")).toHaveText("The weights name no holdings for this sleeve.");
});

test("the parts file is never a page: /_parts renders not-found", async ({ page }) => {
  await page.route("**/api/**", (route) => route.fulfill({ status: 404, contentType: "application/json", body: "{}" }));
  await page.goto("/_parts");
  await expect(page.locator("h1")).toHaveText(/not found/i);
});
