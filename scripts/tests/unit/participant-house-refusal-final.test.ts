// Issue 1974: a refusal by the final gate, or of the sections, ends the session
// for a house seat. The loop used to start the whole take again, up to five
// times: ten full runs and five rewrites. The real loop, the real take runner and
// the real harness run here; only OpenCode and the API are stubs.
import { afterEach, expect, test } from "bun:test";
import { runParticipantLoop, TAKE_MAX_ATTEMPTS } from "../../agent/participant/main.ts";
import { runTake, type TakeOutcome } from "../../agent/participant/take-runner.ts";
import { api, authors, cleanup, goodDraft, houseConfig, sectionFiles, stubOpenCode, work } from "../support/house-harness.ts";

afterEach(cleanup);

/** The loop over a session that stays open, until it has polled `polls` times. */
async function loop(runs: string[], polls = 4) {
  const a = api();
  const { bin, calls } = stubOpenCode(runs);
  const config = houseConfig(bin, { takeTimeoutMs: 120_000 });
  const abort = new AbortController();
  const outcomes: TakeOutcome[] = [];
  let polled = 0;
  await runParticipantLoop(config, abort.signal, {
    diagnose: async () => ({ apiReachable: true, tokenValid: true, identityMatchesRoster: true, serverMemberId: config.memberId }) as never,
    poll: async () => { if (++polled >= polls) abort.abort(); return work; },
    runTake: async (c, w) => { const o = await runTake(c, w); outcomes.push(o); return o; },
    resend: async () => [],
    sleep: async () => {},
    spendCap: null,
  });
  return { outcomes, submits: a.submits.length, memos: a.memos.length, runs: calls().length };
}

test("the final gate: one take with its one retry, then the seat is absent for the session", async () => {
  const bad = authors({ ...goodDraft(), limitPp: 40 });
  const r = await loop(Array.from({ length: 8 }, () => bad));
  expect(r.outcomes[0]!.reason).toContain("check 5 (limit_pp)");
  expect({ takes: r.outcomes.length, submits: r.submits, memos: r.memos, runs: r.runs }).toEqual({ takes: 1, submits: 0, memos: 0, runs: 2 });
}, 30_000);

test("the sections: one take with its one rewrite, then the seat is absent for the session", async () => {
  const files = sectionFiles();
  const bad = authors(goodDraft(), { ...files, [Object.keys(files)[2]!]: "x".repeat(5_000) });
  const r = await loop(Array.from({ length: 8 }, () => bad));
  expect(r.outcomes[0]!.reason).toContain("sections get no second run");
  expect({ takes: r.outcomes.length, submits: r.submits, memos: r.memos, runs: r.runs }).toEqual({ takes: 1, submits: 0, memos: 0, runs: 2 });
}, 30_000);

test("a run that crashed is no refusal: the seat tries again, up to its five attempts", async () => {
  const r = await loop(Array.from({ length: 8 }, () => "exit 7"), 8);
  expect({ takes: r.outcomes.length, submits: r.submits }).toEqual({ takes: TAKE_MAX_ATTEMPTS, submits: 0 });
}, 30_000);
