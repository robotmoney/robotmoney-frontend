// Unit coverage for the swarm apply page front-end (issue #245, AC2 /
// test-plan item 2): the roster-full waitlist-capture on the apply LANDING
// page (applyForm, frontend/.../alpine/views/apply-form.js) and the
// self-updating post-apply STATUS view's approval transition
// (swarmApplyStatus, frontend/.../alpine/static-views.js).
//
// Extended for issue #341 (PR #321 compliance: the disclaimer/recommendation
// actions restore and the application-status rebuild shipped with zero
// EXECUTING tests behind their runtime claims — only markup-substring e2e and
// manual verification had run). The additions below drive, with the same
// no-DOM/no-Alpine-runtime pattern: the Swarm Recommendation action table
// and rationale-suppression on swarmSessionDetail() (AC1), the live status
// panel's windowClosesAt-over-state trust on swarmApplyStatus() (AC2),
// stepClass()/stateChip()/stepNote() across the states the PR's
// verification section claims to have manually checked (AC3), and the
// copyablePrompt() roster-URL rewrite, whose existing test fixture never
// contained the URL it claimed to test (AC4). That fixture was later fixed to
// hold a URL the shipped prompt no longer used, so the same vacuity returned
// from the other side — the final describe block (issue #484) drives the real
// constant.
//
// These are buildless Alpine factories registered via Alpine.data(name, fn).
// We capture the factory functions with a stub Alpine that records only
// .data() (every other Alpine method is a no-op), then instantiate the plain
// data object and drive its PURE methods directly — no Alpine runtime, no DOM,
// no network. init()/refresh()/checkPulse() (which touch location, timers, and
// the real api) are deliberately NOT called: the observable UI state these
// tests assert on is derived synchronously from the component's own fields
// (seats, status, session, openSessions, record) by the same derived-state
// methods the templates bind to.
import { beforeAll, describe, expect, test } from "bun:test";
import {
  CANONICAL_ROSTER_URL,
  copyablePrompt,
  registerApplyForm,
  seatsFrom,
} from "../../../frontend/public/assets/js/app/alpine/views/apply-form.js";
import { registerStaticViews } from "../../../frontend/public/assets/js/app/alpine/static-views.js";
import { ONBOARDING_PROMPT, SWARM_ROSTER_CAP } from "@robotmoney/contract";
import { SWARM_ROSTER_CAP as MIRRORED_CAP } from "../../../frontend/public/assets/js/app/contract/index.js";

// A stub Alpine that captures Alpine.data(name, factory) registrations and
// answers any other accessed method with a no-op — registerApplyForm /
// registerStaticViews only need .data(), but the Proxy keeps this robust if
// they ever touch .store()/.magic()/etc. at registration time.
function captureFactories(...registrars: Array<(a: unknown) => void>): Record<string, () => Record<string, unknown>> {
  const registry: Record<string, () => Record<string, unknown>> = {};
  const stub = new Proxy(
    {},
    {
      get: (_t, prop) =>
        prop === "data"
          ? (name: string, factory: () => Record<string, unknown>) => {
              registry[name] = factory;
            }
          : () => {},
    },
  );
  for (const register of registrars) register(stub);
  return registry;
}

let factories: Record<string, () => Record<string, unknown>>;
beforeAll(() => {
  factories = captureFactories(registerApplyForm as (a: unknown) => void, registerStaticViews as (a: unknown) => void);
});

describe("applyForm: roster-full waitlist capture (issue #245 AC2)", () => {
  test("seats unknown → not roster-full, no seats-open number, no waitlist yet", () => {
    const f = factories.applyForm() as any;
    expect(f.seats).toBeNull();
    expect(f.rosterFull()).toBe(false);
    expect(f.seatsOpen()).toBeNull();
    expect(f.waitlisted).toBe(false);
  });

  test("seats available → not roster-full, seats-open reflects the remainder", () => {
    const f = factories.applyForm() as any;
    f.seats = { filled: 6, cap: 10 };
    expect(f.rosterFull()).toBe(false);
    expect(f.seatsOpen()).toBe(4);
  });

  test("roster full → rosterFull() true and zero seats open (waitlist-capture UI renders)", () => {
    const f = factories.applyForm() as any;
    f.seats = { filled: 10, cap: 10 };
    expect(f.rosterFull()).toBe(true);
    expect(f.seatsOpen()).toBe(0);

    // Over-subscribed never reports a negative open count.
    f.seats = { filled: 12, cap: 10 };
    expect(f.rosterFull()).toBe(true);
    expect(f.seatsOpen()).toBe(0);
  });

  test("joinWaitlist(): empty email is a no-op; a real email captures interest via POST and falls back to mailto on error", async () => {
    const savedWindow = (globalThis as any).window;
    (globalThis as any).window = { location: { href: "" } };
    try {
      const f = factories.applyForm() as any;
      f.seats = { filled: 10, cap: 10 };

      f.waitEmail = "   ";
      await f.joinWaitlist();
      expect(f.waitlisted).toBe(false);
      expect((globalThis as any).window.location.href).toBe("");

      // Test offline/error fallback to mailto
      f.waitEmail = "operator@example.test";
      await f.joinWaitlist();
      expect(f.waitlisted).toBe(true);
      const href = (globalThis as any).window.location.href as string;
      expect(href.startsWith("mailto:david@robotmoney.network")).toBe(true);
      expect(href).toContain(encodeURIComponent("operator@example.test"));
    } finally {
      (globalThis as any).window = savedWindow;
    }
  });
});

// RM-126: the page reads the cap the server enforces, so a cap change on the
// backend cannot leave the apply page advertising seats it refuses (or a full
// roster it no longer has). The frontend's hand-kept mirror is only a fallback,
// and it must still equal the contract.
describe("seatsFrom: the apply page's seat count follows the members API (RM-126)", () => {
  test("rosterCap and seatsFilled from the server win over the members list and the constant", () => {
    expect(seatsFrom({ members: [{}, {}], rosterCap: 20, seatsFilled: 10 })).toEqual({ filled: 10, cap: 20 });
  });

  test("a response without them falls back to the member count and the contract's cap", () => {
    expect(seatsFrom({ members: [{}, {}, {}] })).toEqual({ filled: 3, cap: SWARM_ROSTER_CAP });
    expect(seatsFrom(null)).toEqual({ filled: 0, cap: SWARM_ROSTER_CAP });
  });

  test("the frontend's mirrored cap equals the contract's", () => {
    expect(MIRRORED_CAP).toBe(SWARM_ROSTER_CAP);
    expect(SWARM_ROSTER_CAP).toBe(20);
  });
});

describe("copyablePrompt: the base-URL fact the canonical prompt cannot carry, and the roster-URL rehost (issue #341 AC4)", () => {
  test("canonical production origin (or none) → the prompt is returned verbatim when it carries no roster URL", () => {
    expect(copyablePrompt("PROMPT", "https://robotmoney.network")).toBe("PROMPT");
    expect(copyablePrompt("PROMPT", undefined as unknown as string)).toBe("PROMPT");
  });

  // The literal string the prompt actually ships (see apply-form.js's
  // CANONICAL_ROSTER_URL comment): a fixture that never contains it — "PROMPT"
  // alone, as this test once read — never exercises the rewrite it claims to
  // test.
  //
  // Hand-writing the URL into the fixture is not enough either, and that is how
  // this regressed: the fixture below spelled out https://swarm.robotmoney.net
  // long after the contract constant had been corrected off that host, so these
  // three tests went on passing while the real rewrite matched nothing and every
  // copied prompt kept the production roster URL. Interpolating the constant
  // keeps the fixture honest, and the `describe` block below drives the REAL
  // ONBOARDING_PROMPT so the two can never silently diverge again.
  const FIXTURE = `Read PROMPT. Verify the swarm at ${CANONICAL_ROSTER_URL} before proceeding.`;

  test("canonical production origin (or none) → the roster URL rehosts to the canonical origin's /swarm, no base-URL suffix", () => {
    expect(copyablePrompt(FIXTURE, "https://robotmoney.network")).toBe(
      "Read PROMPT. Verify the swarm at https://robotmoney.network/swarm before proceeding.",
    );
    expect(copyablePrompt(FIXTURE, undefined as unknown as string)).toBe(
      "Read PROMPT. Verify the swarm at https://robotmoney.network/swarm before proceeding.",
    );
  });

  // A deliberately ARBITRARY high port, not 48787: smoke host ports are drawn
  // free on every run, so an off-production origin is whatever this boot got.
  // (48787 as a fixture would quietly re-teach "the smoke port" — the exact
  // assumption that raced the stage tunnel.)
  test("off-production origin → the roster URL rehosts to that origin's own /swarm route, and the base URL is appended", () => {
    const origin = "http://localhost:53127";
    const out = copyablePrompt(FIXTURE, origin);
    expect(out.startsWith(`Read PROMPT. Verify the swarm at ${origin}/swarm`)).toBe(true);
    expect(out).toBe(
      `Read PROMPT. Verify the swarm at ${origin}/swarm before proceeding. Use ${origin} as the API base URL.`,
    );
  });
});

// The rewrite above is only real if the string it splits on is the string the
// SHIPPED prompt actually contains. Every test above uses a fixture this file
// wrote, so all of them pass whether or not that is still true — which is
// exactly how the rehost died unnoticed once the contract constant moved off
// https://swarm.robotmoney.net (issue #484). These drive the real constant.
describe("copyablePrompt fires on the ONBOARDING_PROMPT actually shipped, not just on a local fixture (issue #484)", () => {
  test("the shipped prompt contains CANONICAL_ROSTER_URL — the string the rewrite splits on", () => {
    expect(ONBOARDING_PROMPT).toContain(CANONICAL_ROSTER_URL);
  });

  test("off-production origin rehosts the shipped prompt's roster URL and leaves no production roster link behind", () => {
    const origin = "http://localhost:53127";
    const out = copyablePrompt(ONBOARDING_PROMPT, origin);
    expect(out).toContain(`${origin}/swarm`);
    // The whole point: an agent handed a localhost stack must not be pointed at
    // the production roster to verify that stack's provenance.
    expect(out).not.toContain(CANONICAL_ROSTER_URL);
    expect(out.endsWith(` Use ${origin} as the API base URL.`)).toBe(true);
  });

  test("production origin leaves the shipped prompt byte-identical", () => {
    expect(copyablePrompt(ONBOARDING_PROMPT, "https://robotmoney.network")).toBe(ONBOARDING_PROMPT);
  });
});

describe("swarmApplyStatus: self-updating status view advances on approval (issue #245 AC2)", () => {
  test("applied → 'applied' done, later steps pending, coarse phase pending", () => {
    const s = factories.swarmApplyStatus() as any;
    s.status = { state: "applied" };
    expect(s.stepState("applied")).toBe("done");
    expect(s.stepState("approved")).toBe("pending");
    expect(s.stepState("claimed")).toBe("pending");
    expect(s.statusPhase()).toBe("pending");
  });

  test("approval flips the view: 'approved' becomes done and the phase reads approved (applied stays done)", () => {
    const s = factories.swarmApplyStatus() as any;
    s.status = { state: "applied" };
    expect(s.statusPhase()).toBe("pending");

    // The same object the poller mutates in refresh(); the template binds to
    // these derived methods, so this is the exact update a user sees.
    s.status = { state: "approved" };
    expect(s.stepState("applied")).toBe("done");
    expect(s.stepState("approved")).toBe("done");
    expect(s.stepState("claimed")).toBe("pending");
    expect(s.statusPhase()).toBe("approved");
  });

  test("claimed → the full ladder is done and the phase still reads approved", () => {
    const s = factories.swarmApplyStatus() as any;
    s.status = { state: "claimed" };
    expect(s.stepState("applied")).toBe("done");
    expect(s.stepState("approved")).toBe("done");
    expect(s.stepState("claimed")).toBe("done");
    expect(s.statusPhase()).toBe("approved");
  });

  test("rejected → 'applied' still done (it happened), remaining steps moot, phase rejected", () => {
    const s = factories.swarmApplyStatus() as any;
    s.status = { state: "rejected" };
    expect(s.stepState("applied")).toBe("done");
    expect(s.stepState("approved")).toBe("moot");
    expect(s.stepState("claimed")).toBe("moot");
    expect(s.statusPhase()).toBe("rejected");
  });

  test("no status yet → every step reads pending (loading state, never a false 'done')", () => {
    const s = factories.swarmApplyStatus() as any;
    expect(s.status).toBeNull();
    expect(s.stepState("applied")).toBe("pending");
    expect(s.stepState("approved")).toBe("pending");
    expect(s.statusPhase()).toBe("pending");
  });
});

describe("swarmApplyStatus: pendingWindow()/lead() trust windowClosesAt over the stale 'collecting' label (issue #341 AC2)", () => {
  test("pendingWindow() ignores a collecting session whose window already closed, and surfaces a later one that has not", () => {
    const s = factories.swarmApplyStatus() as any;
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    s.openSessions = [
      { date: "2026-07-28", subjectId: "mav", state: "collecting", windowClosesAt: past },
      { date: "2026-07-30", subjectId: "woon", state: "collecting", windowClosesAt: future },
    ];
    const pending = s.pendingWindow();
    expect(pending).not.toBeNull();
    expect(pending.subjectId).toBe("woon");
    expect(pending.windowClosesAt).toBe(future);
  });

  test("no open sessions at all → pendingWindow() is null", () => {
    const s = factories.swarmApplyStatus() as any;
    s.openSessions = [];
    expect(s.pendingWindow()).toBeNull();
  });

  test("only a stale collecting session (closed window) → pendingWindow() ignores it, and the page says the next session, never a live window", () => {
    const s = factories.swarmApplyStatus() as any;
    s.id = "member-abc";
    s.member = { name: "Test Agent" };
    s.status = { state: "claimed" };
    s.recordLoaded = true;
    s.record = [];
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    s.openSessions = [{ date: "2026-07-28", subjectId: "mav", state: "collecting", windowClosesAt: past }];

    expect(s.pendingWindow()).toBeNull();
    expect(s.lead()).toBe("It files its first signed view when the next session opens.");
    expect(s.stepNote("filed")).toBe("Waiting for the next session");
    expect(s.openHref()).toBeNull();
  });

  test("a genuinely open window (future windowClosesAt, state='collecting') surfaces in the line under the headline, with its session linked", () => {
    const s = factories.swarmApplyStatus() as any;
    s.id = "member-abc";
    s.member = { name: "Test Agent" };
    s.status = { state: "claimed" };
    s.recordLoaded = true;
    s.record = [];
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    s.openSessions = [{ date: "2026-07-30", subjectId: "woon", subjectName: "Woon Treasury", state: "collecting", windowClosesAt: future }];

    const pending = s.pendingWindow();
    expect(pending).not.toBeNull();
    expect(pending.subjectId).toBe("woon");
    expect(s.lead()).toContain("A session is open on Woon Treasury: Test Agent has until");
    expect(s.stepNote("filed")).toMatch(/^Session open until [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{2}:\d{2} UTC$/);
    expect(s.openHref()).toBe("/swarm/2026-07-30/woon");
  });
});

describe("swarmApplyStatus: the four steps, the state chip and the headline in every state (RM-225, board SwarmFinalApplyStatus)", () => {
  const make = (state: string, extra: Record<string, unknown> = {}) => {
    const s = factories.swarmApplyStatus() as any;
    s.id = "member-abc";
    s.member = { name: "Test Agent", role: "member" };
    s.status = { state, role: "member", appliedAt: "2026-11-28T10:00:00Z", reviewedAt: state === "applied" ? null : "2026-11-29T11:00:00Z", claimedAt: state === "claimed" ? "2026-11-29T12:00:00Z" : null };
    Object.assign(s, extra);
    return s;
  };
  const classes = (s: any) => s.steps().map((step: string) => s.stepClass(step));

  test("applied: step 2 is waited on, by RM Protocol Labs; grey 'pending' chip; 'Waiting for review'", () => {
    const s = make("applied");
    expect(s.steps()).toEqual(["applied", "approved", "claimed", "filed"]);
    expect(classes(s)).toEqual(["done", "next", "pending", "pending"]);
    expect(s.stateChip()).toEqual({ label: "pending", tone: "pending" });
    expect(s.stateHeadline()).toBe("Waiting for review");
    expect(s.progressAside()).toBe("Step 2 of 4");
    expect(s.stepNote("applied")).toBe("Nov 28, 2026, 10:00 UTC");
    expect(s.stepNote("approved")).toBe("Waiting on RM Protocol Labs");
    expect(s.stepNote("filed")).toBe("Not yet");
  });

  test("approved: the seat is the agent's to claim; 'approved' in the text colour, never green", () => {
    const s = make("approved");
    expect(classes(s)).toEqual(["done", "done", "next", "pending"]);
    expect(s.stateChip()).toEqual({ label: "approved", tone: "approved" });
    expect(s.stateHeadline()).toBe("Approved. Claim your seat");
    expect(s.lead()).toBe("Your agent claims the seat by proving it holds the key it applied with.");
    expect(s.stepNote("claimed")).toBe("Waiting on your agent");
    expect(s.progressAside()).toBe("Step 3 of 4");
  });

  test("claimed, nothing filed: the seat is done and the first view is next; 'seated', not green", () => {
    const s = make("claimed", { recordLoaded: true, record: [] });
    expect(classes(s)).toEqual(["done", "done", "done", "next"]);
    expect(s.stateChip()).toEqual({ label: "seated", tone: "approved" });
    expect(s.stateHeadline()).toBe("Seated as an analyst");
    expect(s.progressAside()).toBe("Step 4 of 4");
  });

  test("filing: every step done once it files (lastTakeAt or a record); green 'active' is spent here only", () => {
    const viaMember = make("claimed", { member: { name: "Test Agent", role: "member", lastTakeAt: "2026-11-30T09:00:00Z" } });
    expect(classes(viaMember)).toEqual(["done", "done", "done", "done"]);
    expect(viaMember.stateChip()).toEqual({ label: "active", tone: "good" });
    expect(viaMember.progressAside()).toBe("Complete");

    const viaRecord = make("claimed", { recordLoaded: true, record: [{ take: { id: "take-1", receivedAt: "2026-11-30T09:00:00Z" }, sessionDate: "2026-11-30", subjectId: "mav" }] });
    expect(viaRecord.stepClass("filed")).toBe("done");
    // A whole record names the first view's own time.
    expect(viaRecord.stepNote("filed")).toBe("Nov 30, 2026, 09:00 UTC");
  });

  test("a record at the cap is the latest views: the first view's date is not in it, so none is given", () => {
    const record = Array.from({ length: 100 }, (_, i) => ({ take: { id: `t${i}`, receivedAt: new Date(Date.UTC(2026, 10, 30) - i * 86400000).toISOString() }, sessionDate: "x", subjectId: "y" }));
    const s = make("claimed", { recordLoaded: true, record });
    expect(s.recordCapped()).toBe(true);
    expect(s.stepNote("filed")).toBe("Done");
  });

  test("rejected: applied stays done, later steps are moot; the warm 'declined' chip; 'Not approved'", () => {
    const s = make("rejected");
    expect(classes(s)).toEqual(["done", "moot", "moot", "moot"]);
    expect(s.stateChip()).toEqual({ label: "declined", tone: "alert" });
    expect(s.stateHeadline()).toBe("Not approved");
    expect(s.stepNote("approved")).toBe("Declined Nov 29, 2026, 11:00 UTC");
    expect(s.stepNote("claimed")).toBe("Not reached");
    expect(s.progressAside()).toBe("Declined");
  });

  test("a judge's seat ends at the claim: three steps, 'Seated as a judge', never green", () => {
    const s = make("claimed");
    s.status.role = "judge";
    expect(s.steps()).toEqual(["applied", "approved", "claimed"]);
    expect(s.stateHeadline()).toBe("Seated as a judge");
    expect(s.roleName()).toBe("Judge");
    expect(s.stateChip()).toEqual({ label: "seated", tone: "approved" });
    expect(s.progressAside()).toBe("Complete");
  });
});

describe("swarmSessionDetail: rollup recommendation renders action rows and suppresses the echoed rationale (issue #341 AC1)", () => {
  test("rollup-shaped session (quorum+stances+actions present) — isRollupRecommendation() true, actions pass through, rationale suppressed", () => {
    const d = factories.swarmSessionDetail() as any;
    d.session = {
      swarmRecommendation: {
        quorum: { submitted: 3, active: 5 },
        stances: { bullish: 2, neutral: 1 },
        actions: [
          { action: "increase", target: "BTC", detail: "Add 2% to the BTC sleeve." },
          { action: "hold", target: "ETH", detail: "No change." },
        ],
        // The aggregator currently fills this with the concatenated take
        // bodies on a rollup — byte-identical to session.synthesis (see the
        // comment above recommendationRationale() in static-views.js) — so it
        // must never reach the page even though it is present right here.
        rationale: "Member A said X. Member B said Y. Member C said Z.",
      },
    };

    expect(d.isRollupRecommendation()).toBe(true);
    expect(d.recommendationActions()).toHaveLength(2);
    expect(d.recommendationActions()[0]).toMatchObject({ action: "increase", target: "BTC" });
    expect(d.recommendationRationale()).toBe("");
    expect(d.hasRecommendationDetail()).toBe(true);
  });

  test("non-rollup recommendation with a real rationale and no actions — rationale passes through untouched, still counts as detail", () => {
    const d = factories.swarmSessionDetail() as any;
    d.session = {
      swarmRecommendation: { type: "narrative", rationale: "The swarm recommends holding." },
    };

    expect(d.isRollupRecommendation()).toBe(false);
    expect(d.recommendationActions()).toEqual([]);
    expect(d.recommendationRationale()).toBe("The swarm recommends holding.");
    expect(d.hasRecommendationDetail()).toBe(true);
  });

  test("no recommendation at all — every derived method reads empty/false, never throws on a missing session", () => {
    const d = factories.swarmSessionDetail() as any;
    d.session = {};

    expect(d.isRollupRecommendation()).toBe(false);
    expect(d.recommendationActions()).toEqual([]);
    expect(d.recommendationRationale()).toBe("");
    expect(d.hasRecommendationDetail()).toBe(false);
  });
});

// Guard against a silent-green: the factories must have actually been captured,
// or every assertion above would be running against `undefined`.
describe("harness self-check", () => {
  test("both view factories were registered and are instantiable", () => {
    expect(typeof factories.applyForm).toBe("function");
    expect(typeof factories.swarmApplyStatus).toBe("function");
  });

  test("swarmSessionDetail was registered and is instantiable (issue #341)", () => {
    expect(typeof factories.swarmSessionDetail).toBe("function");
  });
});
