// scripts/web-client/static-specs.ts decides which browser specs the web-client
// gate runs against the assembled static site (`bun run --cwd frontend
// check:static`), with no api and no Docker. Its NOT_STATIC table is
// hand-maintained, so it can rot two ways: an entry names a spec that was
// renamed or deleted (the exclusion then silently covers nothing), or the
// table swallows every spec and the gate runs none. This file makes both red.
//
// Runs in the required `unit.yml` job — `bun run test:unit`. Pure file reads.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIXTURE_SPECS, NOT_STATIC, allSpecs, liveSpecFiles, liveSpecs, specPartitionProblems, staticSpecFiles, staticSpecs } from "../../web-client/static-specs.ts";

describe("web-client static spec selection", () => {
  test("every NOT_STATIC entry names a spec that exists", () => {
    const all = new Set(allSpecs());
    const stale = Object.keys(NOT_STATIC).filter((s) => !all.has(s));
    expect(stale, `NOT_STATIC names specs that no longer exist: ${stale.join(", ")}`).toEqual([]);
  });

  test("every NOT_STATIC entry carries a reason", () => {
    for (const [spec, why] of Object.entries(NOT_STATIC)) {
      expect(why.trim().length, `${spec} needs a reason`).toBeGreaterThan(10);
    }
  });

  test("the gate runs a real set of specs, not none", () => {
    expect(staticSpecs().length).toBeGreaterThan(20);
  });

  test("a spec absent from NOT_STATIC is selected by default", () => {
    const dir = mkdtempSync(join(tmpdir(), "static-specs-"));
    try {
      writeFileSync(join(dir, "brand-new-view.spec.ts"), "");
      writeFileSync(join(dir, "spa.spec.ts"), "");
      writeFileSync(join(dir, "helper.ts"), "");
      expect(staticSpecs(dir)).toEqual(["brand-new-view"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the gate names each spec by its path, so a name cannot match a CI directory", () => {
    const files = staticSpecFiles();
    expect(files).toContain("frontend/test/browser/home.spec.ts");
    expect(files.every((f) => f.startsWith("frontend/test/browser/") && f.endsWith(".spec.ts"))).toBe(true);
  });

  // docs/plans/ci-reduction-engineering.md, part 2: web-client runs the static
  // specs and the fixture specs; e2e-web runs the live specs and nothing else.
  test("every spec runs in exactly one of web-client and e2e-web", () => {
    const webClient = [...staticSpecs(), ...FIXTURE_SPECS];
    expect(specPartitionProblems(allSpecs(), webClient, liveSpecs())).toEqual([]);
  });

  test("every fixture spec exists and is in NOT_STATIC, so the static step never runs it too", () => {
    const all = new Set(allSpecs());
    for (const s of FIXTURE_SPECS) {
      expect(all.has(s), `${s} exists`).toBe(true);
      expect(s in NOT_STATIC, `${s} is in NOT_STATIC`).toBe(true);
    }
  });

  test("e2e-web's live list is the five live-api specs and the live route sweep", () => {
    expect(liveSpecs()).toEqual(["admin-live", "analytics-views", "hero-width", "live-routes", "spa", "swarm-receipts"]);
    expect(liveSpecFiles()).toContain("frontend/test/browser/spa.spec.ts");
  });

  test("red control: a planted spec in neither gate, and one in both, are named", () => {
    expect(specPartitionProblems(["home", "orphan"], ["home"], [])).toEqual(["orphan: runs in neither web-client nor e2e-web"]);
    expect(specPartitionProblems(["spa"], ["spa"], ["spa"])).toEqual(["spa: runs in both web-client and e2e-web"]);
  });
});
