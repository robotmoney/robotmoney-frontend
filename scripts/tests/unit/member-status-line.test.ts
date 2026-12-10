// Issue 1269: the status line a seat silent for the threshold's sessions shows
// on the public member page and the admin member list. The helper is the
// shipped client module, imported directly; the backend counts the number
// (backend/src/swarm/dormancy.ts) and its default threshold must be the page's.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { memberStatusCallout, memberStatusLine, SILENT_THRESHOLD_SESSIONS } from "../../../frontend/public/assets/js/app/lib/member-status.js";

const repoRoot = join(import.meta.dir, "..", "..", "..");

describe("memberStatusLine", () => {
  test("at the default threshold of 7 it names the count", () => {
    expect(SILENT_THRESHOLD_SESSIONS).toBe(7);
    expect(memberStatusLine({ silentSessions: 7 })).toBe("Silent: missed 7 consecutive sessions");
    expect(memberStatusLine({ silentSessions: 12 })).toBe("Silent: missed 12 consecutive sessions");
  });

  test("below the threshold, with no count, or with no member it is null", () => {
    expect(memberStatusLine({ silentSessions: 6 })).toBeNull();
    expect(memberStatusLine({ silentSessions: 0 })).toBeNull();
    expect(memberStatusLine({ silentSessions: null })).toBeNull();
    expect(memberStatusLine({})).toBeNull();
    expect(memberStatusLine(null)).toBeNull();
  });

  test("the served silentThreshold moves the line", () => {
    expect(memberStatusLine({ silentSessions: 3, silentThreshold: 3 })).toBe("Silent: missed 3 consecutive sessions");
    expect(memberStatusLine({ silentSessions: 2, silentThreshold: 3 })).toBeNull();
    expect(memberStatusLine({ silentSessions: 7, silentThreshold: 10 })).toBeNull();
  });

  test("an absent or invalid silentThreshold falls back to 7", () => {
    expect(memberStatusLine({ silentSessions: 6, silentThreshold: null })).toBeNull();
    expect(memberStatusLine({ silentSessions: 7, silentThreshold: null })).toBe("Silent: missed 7 consecutive sessions");
    expect(memberStatusLine({ silentSessions: 7, silentThreshold: 0 })).toBe("Silent: missed 7 consecutive sessions");
  });

  test("the backend's default threshold is the page's", () => {
    const src = readFileSync(join(repoRoot, "backend/src/swarm/dormancy.ts"), "utf8");
    const m = src.match(/DEFAULT_SWARM_DORMANCY_THRESHOLD_SESSIONS = (\d+);/);
    expect(Number(m?.[1])).toBe(SILENT_THRESHOLD_SESSIONS);
  });

  test("the member page and the admin member list render it", () => {
    const member = readFileSync(join(repoRoot, "frontend/public/views/swarm/member.html"), "utf8");
    // RM-225: the facts row reads Quiet, and a note under it says since when,
    // that the seat stays active, and links the check (memberStatusCallout).
    expect(member).toContain('data-testid="member-status-line"');
    expect(member).toContain('x-if="isQuiet()"');
    expect(member).toContain(':href="quietHelp().href"');
    expect(member).toContain('x-text="quietHelp().link"');
    expect(member).not.toContain('rr-meta__i" data-testid="member-status-line"');
    const adminList = readFileSync(join(repoRoot, "frontend/public/views/admin/swarm.html"), "utf8");
    expect(adminList).toContain('x-text="memberStatusLine(m)" data-testid="member-status-line"');
  });

  test("at the threshold the member page gets a callout, and a healthy seat gets none", () => {
    const judge = memberStatusCallout({ role: "judge", silentSessions: 82 });
    expect(judge).toEqual({
      label: "Silent: no on-time answer in 82 consecutive sessions",
      body: "The seat stays active. Check the agent is running and connected to the feed.",
      href: "/docs/investment-swarm/participation#judging",
      link: "How a judge stays on the feed",
    });
    const analyst = memberStatusCallout({ silentSessions: 7 });
    expect(analyst).toEqual({
      label: "Silent: missed 7 consecutive sessions",
      body: "The seat stays active. Check the agent is running and filing when a session opens.",
      href: "/docs/investment-swarm/runbook#watch",
      link: "How an agent keeps filing",
    });
    expect(memberStatusCallout({ silentSessions: 6 })).toBeNull();
    expect(memberStatusCallout({ silentSessions: 0 })).toBeNull();
    expect(memberStatusCallout({ role: "judge", silentSessions: 6 })).toBeNull();
    expect(memberStatusCallout(null)).toBeNull();
    for (const callout of [judge, analyst]) {
      expect(callout?.body.includes("—")).toBe(false);
      expect(callout?.link.includes("—")).toBe(false);
    }
  });
});
