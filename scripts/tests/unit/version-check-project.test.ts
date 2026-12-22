// makeContext().project() on a host that runs more than one smoke stack
// (issue 1969): the stage host also runs the preview, so the instance's compose
// project is found by its own name, never as "the only rm_smoke_stack_*".
// Docker is a fake on PATH; the check runs in a child so the PATH is its own.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instanceStackProject } from "../../lib/smoke-state.ts";

const root = join(import.meta.dir, "..", "..", "..");
const STAGE = instanceStackProject("stage_target", {});
const PREVIEW = instanceStackProject("preview", {});

/** project() for `instance` on a host whose running containers carry these compose projects. */
function projectOn(running: readonly string[], instance: string): string {
  const bin = mkdtempSync(join(tmpdir(), "rm-version-check-docker-"));
  try {
    writeFileSync(join(bin, "docker"), `#!/bin/sh\nprintf '%s\\n' ${running.map((p) => `'${p}'`).join(" ")}\n`);
    chmodSync(join(bin, "docker"), 0o755);
    const src = `import { makeContext } from "./scripts/release/version-check.ts";
      const ctx = makeContext({ release: "v0.14.0", instance: ${JSON.stringify(instance)}, origin: "http://127.0.0.1:1", runTs: "t" });
      try { console.log(ctx.project()); } catch (e) { console.log("REFUSED " + e.message); }`;
    const r = Bun.spawnSync([process.execPath, "-e", src], { cwd: root, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
    expect(r.stderr.toString()).toBe("");
    return r.stdout.toString().trim();
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

describe("a version check's compose project", () => {
  test("two smoke stacks on the host: each instance resolves its own", () => {
    expect(PREVIEW).not.toBe(STAGE);
    const running = [PREVIEW, PREVIEW, STAGE, "something_else", STAGE];
    expect(projectOn(running, "stage_target")).toBe(STAGE);
    expect(projectOn(running, "preview")).toBe(PREVIEW);
  });

  test("red control: the instance's stack is down and another runs; it refuses instead of reading the other", () => {
    expect(projectOn([PREVIEW], "stage_target")).toBe(`REFUSED instance stage_target's compose project ${STAGE} runs no container (running: ${PREVIEW})`);
  });
});
