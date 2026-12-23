// Issue 1974: the final gate's one retry on the REAL harness. Every other test
// of the retry used another one-shot, so none saw that the second harness run
// died on the first one's links before it called a model.
import { afterEach, expect, test } from "bun:test";
import { runTake } from "../../agent/participant/take-runner.ts";
import { api, cleanup, events, goodDraft, houseConfig, stubOpenCode, work, writes } from "../support/house-harness.ts";

afterEach(cleanup);

test("a refused first draft: the retry starts in an empty workspace, is told why, passes and is filed", async () => {
  const a = api();
  const { bin, calls } = stubOpenCode([
    // The first run leaves what a run can leave: its own config, a plugin, a locked file and notes.
    `${writes("draft.json", { ...goodDraft(), limitPp: 40 })}\nmkdir -p .opencode/plugin notes; echo x > .opencode/plugin/p.ts; echo '{}' > opencode.json; echo n > notes/n; chmod 400 notes/n\n${events()}`,
    `ls -A | sort | tr '\\n' ' ' >&2; [ -e opencode.json ] || [ -e notes ] || [ -e draft.json ] || [ -e .opencode/plugin ] && exit 9\n${writes("draft.json", goodDraft())}\n${events()}`,
  ]);
  const out = await runTake(houseConfig(bin), work);
  expect(out.reason).toBeUndefined();
  expect(out).toMatchObject({ oneShot: "ok", submission: "submitted", usage: { totalTokens: 2_000, toolCalls: 2, gate: { result: "pass", retry: true } } });
  expect(a.submits).toHaveLength(1);
  expect(calls()).toHaveLength(2);
  expect(calls()[0]!.at(-1)).not.toContain("REFUSED");
  expect(calls()[1]!.at(-1)).toContain("check 5 (limit_pp)");
}, 30_000);

test("the retry cannot pass on the refused draft: a second run that writes none files nothing", async () => {
  const a = api();
  const { bin, calls } = stubOpenCode([`${writes("draft.json", { ...goodDraft(), limitPp: 40 })}\n${events()}`, events()]);
  const out = await runTake(houseConfig(bin), work);
  expect(out.submission).toBeNull();
  expect(out.reason).toContain("printed no draft");
  expect(out.usage?.totalTokens).toBe(2_000);
  expect(a.submits).toHaveLength(0);
  expect(calls()).toHaveLength(2);
}, 30_000);
