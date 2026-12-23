// projectBriefResearchSignals (issue #869a): a READ-time projection over
// SwarmBrief.body.researchSignals, applied by the /api/swarm/brief route.
// Pure function, no DB needed — the write path (publishBrief) and the DB
// round-trip are covered separately in swarm.test.ts.
import { expect, test } from "bun:test";
import { ROUTES } from "@robotmoney/contract";
import { projectBriefResearchSignals, toBrief } from "../src/swarm/projections.ts";
import type { SwarmBrief } from "@robotmoney/contract";

function brief(researchSignals: unknown[]): SwarmBrief {
  return {
    id: "b1",
    date: "2026-09-03",
    subjectId: "subj-1",
    sessionId: "sess-1",
    reportSnapshotId: null,
    createdAt: "2026-09-03T00:00:00.000Z",
    body: {
      regime: null,
      subject: null,
      recentSessions: [],
      researchSignals,
      prompt: { system: "s", user: "u" },
      takeSchema: {
        stance: { type: "string", enum: [] },
        confidence: { type: "number", minimum: 0, maximum: 1 },
        body: { type: "string" },
        weights: { type: "array", optional: true, items: { bucket: { type: "string" }, weight: { type: "number", minimum: 0 } } },
      },
      windowClosesAt: "2026-09-03T01:00:00.000Z",
      // biome-ignore lint: test fixture matches the persisted body shape, not SwarmBriefBody exactly
    } as any,
  };
}

test("default (no include): embedded payloads become {signalKey, date, href} references", () => {
  const b = brief([
    { signal_key: "channel-divergence", date: "2026-09-03", payload: { title: "x", btc_price: [1, 2, 3] } },
    { signal_key: "late-cycle-signals", date: "2026-09-03", payload: { title: "y" } },
  ]);
  const projected = projectBriefResearchSignals(b, false);
  expect(projected.body!.researchSignals).toEqual([
    { signalKey: "channel-divergence", date: "2026-09-03", href: "/api/dashboards/research-signals/channel-divergence" },
    { signalKey: "late-cycle-signals", date: "2026-09-03", href: "/api/dashboards/research-signals/late-cycle-signals" },
  ]);
  // The href is fetchable at the real route template.
  expect(ROUTES.dashboards.researchSignal.replace(":key", "channel-divergence")).toBe(
    "/api/dashboards/research-signals/channel-divergence",
  );
});

test("includeFull=true: body passes through unchanged, payload intact", () => {
  const b = brief([{ signal_key: "channel-divergence", date: "2026-09-03", payload: { title: "x", btc_price: [1, 2, 3] } }]);
  const projected = projectBriefResearchSignals(b, true);
  expect(projected).toBe(b); // identity — genuinely untouched, not just deep-equal
  expect((projected.body!.researchSignals[0] as any).payload).toEqual({ title: "x", btc_price: [1, 2, 3] });
});

test("empty researchSignals array projects to an empty array either way", () => {
  const b = brief([]);
  expect(projectBriefResearchSignals(b, false).body!.researchSignals).toEqual([]);
  expect(projectBriefResearchSignals(b, true).body!.researchSignals).toEqual([]);
});

test("null body is passed through untouched (no brief for that day/session)", () => {
  const b: SwarmBrief = { id: "b1", date: "2026-09-03", subjectId: "s", sessionId: null, reportSnapshotId: null, createdAt: "", body: null };
  expect(projectBriefResearchSignals(b, false)).toBe(b);
});

test("brief projection exposes its immutable report snapshot binding", () => {
  expect(toBrief({
    id: "b1", date: "2026-09-03", subject_id: "s", session_id: "session-1",
    report_snapshot_id: 42, body: null, created_at: "2026-09-03T00:00:00.000Z",
  } as any).reportSnapshotId).toBe("42");
});

test("a malformed entry (missing signal_key) still projects without throwing", () => {
  const b = brief([{ date: "2026-09-03", payload: {} }]);
  const projected = projectBriefResearchSignals(b, false);
  expect(projected.body!.researchSignals).toEqual([{ signalKey: "", date: "2026-09-03", href: "/api/dashboards/research-signals/" }]);
});

test("issue 1695: the brief task text without targets in force says so, and never invents one", async () => {
  const { briefTaskText } = await import("../src/swarm/domain.ts");
  const text = briefTaskText({ subjectName: "Woon", thesis: null, date: "2026-11-20", sleeves: ["a", "b"], targets: [] });
  expect(text).toContain("The subject under review is Woon.");
  expect(text).toContain("The weights cover these sleeves: a, b.");
  expect(text).toContain("This brief states no targets in force.");
  const withTargets = briefTaskText({ subjectName: "Woon", thesis: "A treasury", date: "2026-11-20", sleeves: ["a"], targets: [{ id: "a", target_weight: 0.95 }] });
  expect(withTargets).toContain("The subject under review is Woon: A treasury.");
  expect(withTargets).toContain("The targets in force are a 95%. They are the starting point, not the answer");
});

test("issue 1896: the task text does not call a null reading the normal case", async () => {
  const { briefTaskText } = await import("../src/swarm/domain.ts");
  const text = briefTaskText({ subjectName: "Woon", thesis: null, date: "2026-11-20", sleeves: ["a"], targets: [] });
  expect(text).toContain("A reading is null only when that day has none: do not estimate it.");
  expect(text).not.toContain("A null reading is missing");
});

test("issue 1897: the task text keeps its earlier sentences in order and adds the optimizer, SDK and sourcing sentences", async () => {
  const { briefTaskText } = await import("../src/swarm/domain.ts");
  const text = briefTaskText({ subjectName: "Woon", thesis: null, date: "2026-11-20", sleeves: ["a", "b"], targets: [] });
  const before = [
    "Review the supplied swarm context for Woon on 2026-11-20 and return one take matching takeSchema.",
    "The subject under review is Woon.",
    "The weights cover these sleeves: a, b.",
    "This brief states no targets in force.",
    "The regime block holds the readings for the brief's own snapshot. A reading is null only when that day has none: do not estimate it.",
  ];
  let at = -1;
  for (const sentence of before) {
    const i = text.indexOf(sentence);
    expect(i).toBeGreaterThan(at);
    at = i;
  }
  expect(text).toContain("https://robotmoney.network/optimizers");
  expect(text).toContain("six optimizers");
  expect(text).toContain("analyst SDK");
  expect(text).toContain("newest analyst-sdk-v* release");
  expect(text).toContain("State the optimizer, the limit, the reasons and sourced findings with the weights.");
  expect(text).toContain("Put the source and date beside every figure the brief does not carry.");
  expect(text.indexOf("six optimizers")).toBeGreaterThan(at);
});

test("issue 1958: the brief task text ends by saying the view fields will become required, or are, with no date", async () => {
  const d = await import("../src/swarm/domain.ts");
  const calendarDate = /\d{4}-\d{2}-\d{2}|\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d/;
  const fields = "optimizer, limitPp, reasoningWeights, feelings, findings";
  for (const [required, says] of [[false, `${fields} will become required.`], [true, `${fields} are required.`]] as const) {
    d.setViewFieldsRequired(required);
    try {
      const text = d.briefTaskText({ subjectName: "Woon", thesis: null, date: "2026-12-20", sleeves: ["a"], targets: [] });
      // The view-fields sentences come last, after the issue 1897 sentences.
      const tail = text.slice(text.indexOf("Put the source and date beside every figure the brief does not carry.") + "Put the source and date beside every figure the brief does not carry.".length).trim();
      expect(tail).toBe(d.viewFieldsSentence());
      expect(tail).toContain(says);
      expect(tail).not.toMatch(calendarDate);
    } finally {
      d.setViewFieldsRequired(false);
    }
  }
});
