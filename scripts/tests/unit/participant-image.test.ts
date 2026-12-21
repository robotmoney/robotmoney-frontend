// The participant image carries OpenCode, the agent harness a house seat runs
// (backend/Dockerfile; house swarm seats spec §2; issue 1913).
//
// Pinned: the same release and checksum as the member-agent image, so the two
// never drift. Checked: the build verifies the downloaded archive's sha256
// before it unpacks it, and a wrong checksum fails that step. The backend image
// build job proves the real download end to end.
//
// Cost class `unit`: file reads and one local `sha256sum`, no Docker, no network.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const backend = readFileSync(join(repoRoot, "backend", "Dockerfile"), "utf8");
const memberAgent = readFileSync(join(repoRoot, "scripts", "lib", "member-agent", "Dockerfile"), "utf8");

function argDefault(dockerfile: string, name: string): string | undefined {
  return new RegExp(`^ARG ${name}=(\\S+)$`, "m").exec(dockerfile)?.[1];
}

describe("the participant image's OpenCode is the member-agent image's pinned release", () => {
  test("the version and the checksum match the member-agent image exactly", () => {
    for (const name of ["OPENCODE_VERSION", "OPENCODE_LINUX_X64_SHA256"]) {
      const pinned = argDefault(memberAgent, name);
      expect(pinned, name).toBeDefined();
      expect(argDefault(backend, name), name).toBe(pinned);
    }
    expect(argDefault(backend, "OPENCODE_VERSION")).toBe("1.18.1");
  });

  test("the archive is checked with sha256sum BEFORE it is unpacked, in one step", () => {
    const run = backend.split("\n").findIndex((l) => l.includes('echo "${OPENCODE_LINUX_X64_SHA256}  /tmp/opencode.tar.gz" | sha256sum -c -'));
    const untar = backend.split("\n").findIndex((l) => l.includes("tar -xzf /tmp/opencode.tar.gz -C /usr/local/bin"));
    expect(run).toBeGreaterThan(0);
    expect(untar).toBeGreaterThan(run);
    // The download names the pinned version, from the same release host.
    expect(backend).toContain("https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-x64.tar.gz");
    // The pinned sum is the ADD's cache key, so a cached rebuild never re-fetches the archive.
    expect(backend).toContain("ADD --checksum=sha256:${OPENCODE_LINUX_X64_SHA256} https://github.com/anomalyco/opencode/releases/download/");
  });

  test("the check fails the build when the downloaded archive's checksum differs", () => {
    const dir = mkdtempSync(join(tmpdir(), "rm-participant-image-"));
    const archive = join(dir, "opencode.tar.gz");
    writeFileSync(archive, "not the pinned release");
    const sha = argDefault(backend, "OPENCODE_LINUX_X64_SHA256")!;
    // The Dockerfile's own check, pointed at a tampered archive.
    const tampered = Bun.spawnSync(["sh", "-c", `echo "${sha}  ${archive}" | sha256sum -c -`]);
    expect(tampered.exitCode).not.toBe(0);
    // And the same check passes for an archive whose sum it names.
    const actual = new Bun.CryptoHasher("sha256").update(readFileSync(archive)).digest("hex");
    const honest = Bun.spawnSync(["sh", "-c", `echo "${actual}  ${archive}" | sha256sum -c -`]);
    expect(honest.exitCode).toBe(0);
  });

  test("the image carries the persona files and the model registry a seat boots against", () => {
    expect(backend).toMatch(/^COPY scripts\/agent\/personas\/ \/app\/scripts\/agent\/personas\/$/m);
    expect(backend).toMatch(/^COPY scripts\/lib\/model-registry\.ts \/app\/scripts\/lib\/model-registry\.ts$/m);
  });

  test("the image has the run user every one-shot drops to, at the uid the participant starts runs as", async () => {
    const { SEAT_RUN_GID, SEAT_RUN_UID } = await import("../../agent/participant/run-as.ts");
    expect(backend).toContain(`groupadd --gid ${SEAT_RUN_GID} seatrun`);
    expect(backend).toContain(`useradd --uid ${SEAT_RUN_UID} --gid ${SEAT_RUN_GID}`);
    // The participant itself stays root: only root can start a run as another uid.
    expect(backend).not.toMatch(/^USER /m);
  });
});
