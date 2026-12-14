// Unit tests for the label-driven container reaper (scripts/lib/smoke-reap.ts) —
// the sweep that closes the third gap behind e2e run 30406428674: nothing ever
// reaped a PRIOR run's orphans, so any leak was permanent and this host
// accumulated containers up to four days old.
//
// Everything here runs against an INJECTED fake docker runner over synthetic
// `docker ps` / `docker network ls` / `docker volume ls` fixtures. No daemon, no
// network — which matters more than usual for this subject: the host these tests
// run on is simultaneously the self-hosted runner AND the box serving
// stage.robotmoney-labs.dev, so a test that touched a real daemon to prove a
// reaper is safe could take the live site down proving it.
//
// The guard tests are the load-bearing half. A reaper whose age filter works but
// whose guards silently stopped applying is strictly worse than no reaper, so
// each guard has BOTH a "refuses to act" case and a "still acts when the guard
// does not apply" case — otherwise a guard that always fires would look green.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPOSE_PROJECT_LABEL,
  executeReap,
  formatAge,
  listLabeledContainers,
  listManagedNetworks,
  listProjectNetworks,
  parseContainerLine,
  parseDockerTimestamp,
  parseDuration,
  listOwnedImages,
  ownerAlive,
  planReap,
  processOwner,
  readActiveProjects,
  type ReapContainer,
  type ReapImage,
  type ReapNetwork,
} from "../../lib/smoke-reap.ts";
import { ENV_CLASS_LABEL, MANAGED_NETWORK_LABEL, OWNER_LABEL } from "../../stack/naming.ts";
import type { DockerRunner } from "../../lib/smoke-volumes.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const NOW = new Date("2026-07-29T12:00:00Z");
const SIX_HOURS = 6 * 3_600_000;

// ── Fixtures ────────────────────────────────────────────────────────────────

// One line of `docker ps -a --format json`, with Labels as the flat
// comma-joined string docker actually emits.
function psLine(o: {
  id: string;
  name: string;
  project?: string | null;
  envClass?: string | null;
  envHash?: string;
  created?: string;
  state?: string;
  status?: string;
  ports?: string;
  role?: string;
  owner?: string;
}): string {
  const labels: string[] = [];
  if (o.project !== null) labels.push(`robotmoney.smoke.project=${o.project ?? "p"}`);
  if (o.envClass !== null) labels.push(`robotmoney.env=${o.envClass ?? "ci"}`);
  labels.push(`robotmoney.env.hash=${o.envHash ?? "aaaaaaaaaa"}`);
  if (o.role) labels.push(`robotmoney.smoke.role=${o.role}`);
  if (o.owner !== undefined) labels.push(`robotmoney.test.owner=${o.owner}`);
  return JSON.stringify({
    ID: o.id,
    Names: o.name,
    Labels: labels.join(","),
    CreatedAt: o.created ?? "2026-07-25 02:19:17 +0000 UTC",
    State: o.state ?? "exited",
    Status: o.status ?? "Exited (137) 4 days ago",
    Ports: o.ports ?? "",
  });
}

// A container object straight to planReap, bypassing the docker line format.
function container(o: Partial<ReapContainer> & { id: string; name: string }): ReapContainer {
  return {
    project: "rm_ci_stack_1",
    envClass: "ci",
    envHash: "aaaaaaaaaa",
    createdAt: new Date("2026-07-25T02:19:17Z"),
    createdRaw: "2026-07-25 02:19:17 +0000 UTC",
    running: false,
    healthy: false,
    publishesHostPort: false,
    role: null,
    owner: null,
    status: "Exited (137) 4 days ago",
    ...o,
  };
}

function network(o: Partial<ReapNetwork> & { id: string; name?: string }): ReapNetwork {
  const envHash = o.envHash === undefined ? "aaaaaaaaaa" : o.envHash;
  const envClass = o.envClass === undefined ? "ci" : o.envClass;
  const project = o.project === undefined ? `rm_ci_stack_${envHash}` : o.project;
  return {
    id: o.id,
    name: o.name ?? `${project}_default`,
    project,
    composeProject: o.composeProject === undefined ? project : o.composeProject,
    envClass,
    envHash,
    managed: o.managed === undefined ? "1" : o.managed,
    owner: o.owner ?? null,
    createdAt: o.createdAt === undefined ? new Date("2026-07-25T02:19:17Z") : o.createdAt,
    createdRaw: o.createdRaw ?? "2026-07-25T02:19:17.000000000Z",
    attachedContainerIds: o.attachedContainerIds ?? [],
  };
}

function networkInspectJson(value: ReapNetwork): string {
  const labels: Record<string, string> = {};
  if (value.project !== null) labels["robotmoney.smoke.project"] = value.project;
  if (value.composeProject !== null) labels[COMPOSE_PROJECT_LABEL] = value.composeProject;
  if (value.envClass !== null) labels["robotmoney.env"] = value.envClass;
  if (value.envHash !== null) labels["robotmoney.env.hash"] = value.envHash;
  if (value.managed !== null) labels[MANAGED_NETWORK_LABEL] = value.managed;
  if (value.owner !== null) labels[OWNER_LABEL] = value.owner;
  return JSON.stringify([{
    Id: value.id,
    Name: value.name,
    Created: value.createdRaw,
    Labels: labels,
    Containers: Object.fromEntries(value.attachedContainerIds.map((id) => [id, { Name: id }])),
  }]);
}

function fakeRunner(opts: {
  containers?: string[];
  networks?: Record<string, string[]>;
  managedNetworks?: ReapNetwork[];
  volumes?: string[];
  psExit?: number;
  networkLsExit?: number;
  failNetworkInspect?: Set<string>;
  failRm?: Set<string>;
} = {}): { run: DockerRunner; calls: string[][] } {
  const calls: string[][] = [];
  const managedNetworks = (opts.managedNetworks ?? []).map((item) => ({
    ...item,
    attachedContainerIds: [...item.attachedContainerIds],
  }));
  const run: DockerRunner = (args) => {
    calls.push(args);
    if (args[0] === "ps") {
      const exitCode = opts.psExit ?? 0;
      if (exitCode !== 0) return { exitCode, stdout: "", stderr: "Cannot connect to the Docker daemon" };
      return { exitCode: 0, stdout: (opts.containers ?? []).join("\n") + "\n", stderr: "" };
    }
    if (args[0] === "network" && args[1] === "ls") {
      if (opts.networkLsExit) return { exitCode: opts.networkLsExit, stdout: "", stderr: "network listing failed" };
      if (args.includes(`label=${MANAGED_NETWORK_LABEL}=1`)) {
        return { exitCode: 0, stdout: managedNetworks.map((item) => item.id).join("\n") + "\n", stderr: "" };
      }
      const f = args.find((a) => a.startsWith(`label=${COMPOSE_PROJECT_LABEL}=`)) ?? "";
      const project = f.slice(`label=${COMPOSE_PROJECT_LABEL}=`.length);
      return { exitCode: 0, stdout: ((opts.networks ?? {})[project] ?? []).join("\n") + "\n", stderr: "" };
    }
    if (args[0] === "network" && args[1] === "inspect") {
      const id = args[2]!;
      if (opts.failNetworkInspect?.has(id)) return { exitCode: 1, stdout: "", stderr: "inspect failed" };
      const found = managedNetworks.find((item) => item.id === id);
      return found
        ? { exitCode: 0, stdout: networkInspectJson(found), stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "network not found" };
    }
    if (args[0] === "network" && args[1] === "rm") return { exitCode: 0, stdout: "", stderr: "" };
    if (args[0] === "volume" && args[1] === "ls") {
      return { exitCode: 0, stdout: (opts.volumes ?? []).join("\n") + "\n", stderr: "" };
    }
    if (args[0] === "volume" && args[1] === "rm") return { exitCode: 0, stdout: "", stderr: "" };
    if (args[0] === "rm") {
      const id = args[args.length - 1]!;
      if (opts.failRm?.has(id)) return { exitCode: 1, stdout: "", stderr: `Error response from daemon: cannot remove ${id}` };
      for (const item of managedNetworks) {
        item.attachedContainerIds = item.attachedContainerIds.filter((attached) =>
          attached !== id && !attached.startsWith(id) && !id.startsWith(attached));
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

// ── Parsers ─────────────────────────────────────────────────────────────────

describe("parseDockerTimestamp", () => {
  test("accepts the `docker ps --format json` shape", () => {
    expect(parseDockerTimestamp("2026-07-25 02:19:17 +0000 UTC")?.toISOString()).toBe("2026-07-25T02:19:17.000Z");
  });
  test("accepts RFC3339Nano (`docker inspect .Created`)", () => {
    expect(parseDockerTimestamp("2026-07-25T02:19:17.123456789Z")?.toISOString()).toBe("2026-07-25T02:19:17.123Z");
  });
  test("applies a non-UTC offset rather than ignoring it", () => {
    expect(parseDockerTimestamp("2026-07-25 04:19:17 +0200 CEST")?.toISOString()).toBe("2026-07-25T02:19:17.000Z");
  });
  test("a zone-less stamp is UNKNOWN, never assumed UTC — guessing an age is how a reaper deletes the wrong thing", () => {
    expect(parseDockerTimestamp("2026-07-25 02:19:17")).toBeNull();
  });
  test("garbage and empty are null", () => {
    expect(parseDockerTimestamp("recently")).toBeNull();
    expect(parseDockerTimestamp("")).toBeNull();
  });
});

describe("parseDuration", () => {
  test("parses each supported unit", () => {
    expect(parseDuration("30s")).toBe(30_000);
    expect(parseDuration("90m")).toBe(5_400_000);
    expect(parseDuration("6h")).toBe(SIX_HOURS);
    expect(parseDuration("2d")).toBe(172_800_000);
  });
  test("THROWS on anything else — a typo must never silently become 0 (= reap everything)", () => {
    for (const bad of ["", "6", "6 h", "abc", "-1h", "6hh", "1.5h"]) {
      expect(() => parseDuration(bad)).toThrow(/invalid duration/);
    }
  });
  test("formatAge is human and lossy-but-honest", () => {
    expect(formatAge(30_000)).toBe("30s");
    expect(formatAge(SIX_HOURS)).toBe("6.0h");
    expect(formatAge(4 * 86_400_000)).toBe("4.0d");
  });
});

describe("parseContainerLine", () => {
  test("pulls id, name, all three labels, running/healthy/published-port out of one row", () => {
    const c = parseContainerLine(psLine({
      id: "676c43de5091",
      name: "rm_ci_stack_30406428674_1-api-1",
      project: "rm_ci_stack_30406428674_1",
      envClass: "ci",
      envHash: "9f2a1c4b7d",
      state: "running",
      status: "Up 4 days (healthy)",
      ports: "0.0.0.0:48787->8787/tcp",
    }))!;
    expect(c.id).toBe("676c43de5091");
    expect(c.project).toBe("rm_ci_stack_30406428674_1");
    expect(c.envClass).toBe("ci");
    expect(c.envHash).toBe("9f2a1c4b7d");
    expect(c.running).toBe(true);
    expect(c.healthy).toBe(true);
    expect(c.publishesHostPort).toBe(true);
    expect(c.createdAt?.toISOString()).toBe("2026-07-25T02:19:17.000Z");
  });

  test("falls back to Status when docker is too old to emit State — a lost `running` would make the live guard vacuous", () => {
    const line = JSON.stringify({ ID: "x", Names: "n", Labels: "robotmoney.env=local", CreatedAt: "2026-07-25 02:19:17 +0000 UTC", Status: "Up 2 hours" });
    expect(parseContainerLine(line)!.running).toBe(true);
  });

  test("blank and non-JSON lines are ignored", () => {
    expect(parseContainerLine("  ")).toBeNull();
    expect(parseContainerLine("not json")).toBeNull();
  });
});

// ── Label selection ─────────────────────────────────────────────────────────

describe("listLabeledContainers — selection is by LABEL, never by name substring", () => {
  test("a class scope becomes --filter label=robotmoney.env=<class>", () => {
    const { run, calls } = fakeRunner({ containers: [psLine({ id: "a", name: "rm_ci_stack_1-api-1" })] });
    const found = listLabeledContainers(run, "ci");
    expect(found.map((c) => c.name)).toEqual(["rm_ci_stack_1-api-1"]);
    expect(calls[0]).toEqual(["ps", "-a", "--filter", `label=${ENV_CLASS_LABEL}=ci`, "--format", "json"]);
    // The whole safety story: nothing in the argv is a name pattern.
    for (const a of calls[0]!) expect(a).not.toContain("rm_ci");
    for (const a of calls[0]!) expect(a).not.toContain("name=");
  });

  test("`all` filters on label PRESENCE, so an unlabelled container is never even a candidate", () => {
    const { run, calls } = fakeRunner({ containers: [] });
    listLabeledContainers(run, "all");
    expect(calls[0]).toEqual(["ps", "-a", "--filter", `label=${ENV_CLASS_LABEL}`, "--format", "json"]);
  });

  test("a dead daemon THROWS — a silent empty list reads exactly like 'no leaks'", () => {
    const { run } = fakeRunner({ psExit: 1 });
    expect(() => listLabeledContainers(run, "ci")).toThrow(/docker ps failed/);
  });
});

describe("listManagedNetworks — discovery does not depend on containers", () => {
  test("selects by explicit ownership and environment labels, then inspects attachments", () => {
    const candidate = network({ id: "net-old", attachedContainerIds: [] });
    const { run, calls } = fakeRunner({ managedNetworks: [candidate] });
    expect(listManagedNetworks(run, "ci")).toEqual([candidate]);
    expect(calls[0]).toEqual([
      "network", "ls",
      "--filter", `label=${MANAGED_NETWORK_LABEL}=1`,
      "--filter", `label=${ENV_CLASS_LABEL}=ci`,
      "--format", "{{.ID}}",
    ]);
    expect(calls[1]).toEqual(["network", "inspect", "net-old"]);
  });

  test("listing or inspect failure throws instead of silently treating the host as clean", () => {
    expect(() => listManagedNetworks(fakeRunner({ networkLsExit: 1 }).run, "all")).toThrow(/network ls failed/);
    const candidate = network({ id: "net-broken" });
    expect(() => listManagedNetworks(fakeRunner({ managedNetworks: [candidate], failNetworkInspect: new Set([candidate.id]) }).run, "all"))
      .toThrow(/network inspect net-broken failed/);
  });
});

// ── Age filtering ───────────────────────────────────────────────────────────

describe("planReap — age threshold", () => {
  test("only containers OLDER than the threshold are reaped", () => {
    const old = container({ id: "old", name: "rm_ci_stack_old-api-1", project: "rm_ci_stack_old", createdAt: new Date("2026-07-25T02:19:17Z") });
    const young = container({ id: "young", name: "rm_ci_stack_young-api-1", project: "rm_ci_stack_young", createdAt: new Date("2026-07-29T11:00:00Z") });
    const plan = planReap([old, young], { now: NOW, olderThanMs: SIX_HOURS });
    expect(plan.doomed.map((c) => c.id)).toEqual(["old"]);
    expect(plan.verdicts.find((v) => v.container.id === "young")!.reason).toMatch(/younger than the threshold/);
    expect(plan.doomedProjects).toEqual(["rm_ci_stack_old"]);
  });

  test("exactly-at-threshold counts as old; one millisecond under does not", () => {
    const at = container({ id: "at", name: "at", project: "pa", createdAt: new Date(NOW.getTime() - SIX_HOURS) });
    const under = container({ id: "under", name: "under", project: "pu", createdAt: new Date(NOW.getTime() - SIX_HOURS + 1) });
    const plan = planReap([at, under], { now: NOW, olderThanMs: SIX_HOURS });
    expect(plan.doomed.map((c) => c.id)).toEqual(["at"]);
  });

  test("an unparseable creation time is KEPT with a loud reason — never guessed", () => {
    const unknown = container({ id: "u", name: "u", project: "pu", createdAt: null, createdRaw: "recently" });
    const plan = planReap([unknown], { now: NOW, olderThanMs: SIX_HOURS });
    expect(plan.doomed).toEqual([]);
    expect(plan.verdicts[0]!.reason).toMatch(/unknown age/);
  });

  test("every candidate gets a verdict with a reason — kept ones are as loud as removed ones", () => {
    const cs = [
      container({ id: "a", name: "a", project: "pa" }),
      container({ id: "b", name: "b", project: "pb", createdAt: NOW }),
    ];
    const plan = planReap(cs, { now: NOW, olderThanMs: SIX_HOURS });
    expect(plan.verdicts).toHaveLength(2);
    for (const v of plan.verdicts) expect(v.reason.length).toBeGreaterThan(10);
  });
});

// ── Guards ──────────────────────────────────────────────────────────────────

describe("planReap — G1 the active smoke project is never touched", () => {
  const ancient = new Date("2026-07-01T00:00:00Z");

  test("refuses the project named by .agents/smoke-state.json, however old", () => {
    const cs = [
      container({ id: "api", name: "rm_smoke_stack_live-api-1", project: "rm_smoke_stack_live", envClass: "local", createdAt: ancient }),
      container({ id: "pg", name: "rm_smoke_stack_live-postgres-1", project: "rm_smoke_stack_live", envClass: "local", createdAt: ancient }),
    ];
    const plan = planReap(cs, { now: NOW, olderThanMs: SIX_HOURS, activeProjects: ["rm_smoke_stack_live"] });
    expect(plan.doomed).toEqual([]);
    // The guard protects the WHOLE project, not just the container that matched.
    for (const v of plan.verdicts) expect(v.reason).toMatch(/G1 active smoke project/);
  });

  test("but a DIFFERENT old project in the same sweep is still reaped (the guard is not a blanket no-op)", () => {
    const cs = [
      container({ id: "live", name: "live-api-1", project: "rm_smoke_stack_live", envClass: "local", createdAt: ancient, running: true }),
      container({ id: "stale", name: "stale-api-1", project: "rm_smoke_stack_stale", envClass: "local", createdAt: ancient }),
    ];
    const plan = planReap(cs, { now: NOW, olderThanMs: SIX_HOURS, activeProjects: ["rm_smoke_stack_live"] });
    expect(plan.doomed.map((c) => c.id)).toEqual(["stale"]);
  });
});

describe("planReap — G2 a live, serving project is never touched even when the state file disagrees", () => {
  const ancient = new Date("2026-07-01T00:00:00Z");

  test("a healthcheck-healthy local project survives with NO active-project entry at all (the state file was stale on this host)", () => {
    const cs = [
      container({ id: "api", name: "rm_smoke_stack_serving-api-1", project: "rm_smoke_stack_serving", envClass: "local", createdAt: ancient, running: true, healthy: true, status: "Up 4 days (healthy)" }),
      container({ id: "pg", name: "rm_smoke_stack_serving-postgres-1", project: "rm_smoke_stack_serving", envClass: "local", createdAt: ancient }),
    ];
    // activeProjects deliberately names a DEAD project — exactly the stale-state
    // -file situation observed on 2026-07-29.
    const plan = planReap(cs, { now: NOW, olderThanMs: SIX_HOURS, activeProjects: ["rm_smoke_stack_dead"] });
    expect(plan.doomed).toEqual([]);
    for (const v of plan.verdicts) expect(v.reason).toMatch(/G2 project is live and serving/);
  });

  test("publishing a host port counts as serving even without a healthcheck", () => {
    const cs = [container({ id: "api", name: "rm_smoke_stack_p-api-1", project: "rm_smoke_stack_p", envClass: "local", createdAt: ancient, running: true, publishesHostPort: true, status: "Up 4 days" })];
    const plan = planReap(cs, { now: NOW, olderThanMs: SIX_HOURS });
    expect(plan.doomed).toEqual([]);
    expect(plan.verdicts[0]!.reason).toMatch(/publishing a host port/);
  });

  test("a leaked TWIN does not count as proof of life — it publishes a port and serves nobody", () => {
    // The smoke-twin (`--db smoke-twin`) is a raw `docker run` postgres holding a restored
    // copy of production. It publishes a host port because the stack's
    // containers dial it, never because anything is being served. Before the
    // role label existed this read as "project is live and serving", which would
    // have pinned the smoke-twin AND every dead container beside it, on every future
    // reap, forever — the leak protecting itself.
    const cs = [
      container({ id: "smoke-twin", name: "rm-restore-20260821T101500Z-a3f9c1", project: "rm_smoke_stack_gone", envClass: "local", createdAt: ancient, running: true, publishesHostPort: true, role: "smoke-twin", status: "Up 4 days" }),
      container({ id: "api", name: "rm_smoke_stack_gone-api-1", project: "rm_smoke_stack_gone", envClass: "local", createdAt: ancient, running: false }),
    ];
    const plan = planReap(cs, { now: NOW, olderThanMs: SIX_HOURS });
    expect(plan.doomed.map((c) => c.id).sort()).toEqual(["api", "smoke-twin"]);
  });

  test("the smoke-twin exemption is NARROW — a real serving container in the same project still shields it (planted control)", () => {
    // The control for the test above: if the exemption were written as "ignore
    // host ports entirely" rather than "ignore the smoke-twin", this project would be
    // reaped out from under a live smoke. It must not be.
    const cs = [
      container({ id: "smoke-twin", name: "rm-restore-x", project: "rm_smoke_stack_live", envClass: "local", createdAt: ancient, running: true, publishesHostPort: true, role: "smoke-twin", status: "Up 4 days" }),
      container({ id: "api", name: "rm_smoke_stack_live-api-1", project: "rm_smoke_stack_live", envClass: "local", createdAt: ancient, running: true, publishesHostPort: true, status: "Up 4 days" }),
    ];
    const plan = planReap(cs, { now: NOW, olderThanMs: SIX_HOURS });
    expect(plan.doomed).toEqual([]);
    for (const v of plan.verdicts) expect(v.reason).toMatch(/G2 project is live and serving/);
  });

  test("the role label is read off the docker line, not just hand-built objects", () => {
    const parsed = parseContainerLine(psLine({ id: "t", name: "rm-restore-y", role: "smoke-twin", ports: "172.17.0.1:49155->5432/tcp" }));
    expect(parsed?.role).toBe("smoke-twin");
    expect(parsed?.publishesHostPort).toBe(true);
  });

  test("a STOPPED old local project is still reaped — G2 protects the serving, not the merely present", () => {
    const cs = [container({ id: "x", name: "rm_smoke_stack_dead-api-1", project: "rm_smoke_stack_dead", envClass: "local", createdAt: ancient, running: false })];
    const plan = planReap(cs, { now: NOW, olderThanMs: SIX_HOURS });
    expect(plan.doomed.map((c) => c.id)).toEqual(["x"]);
  });

  test("G2 does NOT shield a CI container — a healthy `robotmoney.env=ci` stack past the threshold IS the leak (run 30406428674)", () => {
    // The exact incident shape: the cancelled run's api container, still up,
    // still healthy, still holding :48787, four days later. Refusing to reap it
    // because it looks healthy is what let it hold the port for an hour.
    const cs = [container({
      id: "676c43de5091",
      name: "rm_ci_stack_30406428674_1-api-1",
      project: "rm_ci_stack_30406428674_1",
      envClass: "ci",
      createdAt: ancient,
      running: true,
      healthy: true,
      publishesHostPort: true,
      status: "Up 4 days (healthy)",
    })];
    const plan = planReap(cs, { now: NOW, olderThanMs: SIX_HOURS });
    expect(plan.doomed.map((c) => c.id)).toEqual(["676c43de5091"]);
    expect(plan.verdicts[0]!.reason).toMatch(/STILL RUNNING/);
  });

  test("…but G1 still outranks everything: the active project is safe even if it is CI-labelled", () => {
    const cs = [container({ id: "a", name: "a", project: "rm_ci_stack_self", envClass: "ci", createdAt: ancient })];
    const plan = planReap(cs, { now: NOW, olderThanMs: SIX_HOURS, activeProjects: ["rm_ci_stack_self"] });
    expect(plan.doomed).toEqual([]);
  });
});

describe("planReap — G3 a job never reaps its own environment", () => {
  test("containers carrying this job's env hash are kept regardless of apparent age", () => {
    const cs = [
      container({ id: "mine", name: "rm_ci_stack_mine-api-1", project: "rm_ci_stack_mine", envHash: "9f2a1c4b7d", createdAt: new Date("2026-07-01T00:00:00Z") }),
      container({ id: "theirs", name: "rm_ci_stack_theirs-api-1", project: "rm_ci_stack_theirs", envHash: "0000000000", createdAt: new Date("2026-07-01T00:00:00Z") }),
    ];
    const plan = planReap(cs, { now: NOW, olderThanMs: SIX_HOURS, selfEnvHash: "9f2a1c4b7d" });
    expect(plan.doomed.map((c) => c.id)).toEqual(["theirs"]);
    expect(plan.verdicts[0]!.reason).toMatch(/G3 this job's own environment/);
  });
});

// ── The active-project input ────────────────────────────────────────────────

describe("readActiveProjects", () => {
  test("reads the project out of a real state file", () => {
    const dir = mkdtempSync(join(tmpdir(), "smoke-reap-state-"));
    try {
      const f = join(dir, "smoke-state.json");
      writeFileSync(f, JSON.stringify({ project: "rm_smoke_stack_ab12", apiPort: 48787 }));
      const r = readActiveProjects(f);
      expect(r.projects).toEqual(["rm_smoke_stack_ab12"]);
      expect(r.note).toContain("G1 protects project=rm_smoke_stack_ab12");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing file yields an empty list and SAYS SO — G1 silently protecting nothing is the failure mode", () => {
    const r = readActiveProjects(join(tmpdir(), "definitely-absent-smoke-state.json"));
    expect(r.projects).toEqual([]);
    expect(r.note).toMatch(/has nothing to protect/);
  });

  test("a malformed file warns instead of throwing (G2 still stands)", () => {
    const dir = mkdtempSync(join(tmpdir(), "smoke-reap-state-"));
    try {
      const f = join(dir, "smoke-state.json");
      writeFileSync(f, "{not json");
      const r = readActiveProjects(f);
      expect(r.projects).toEqual([]);
      expect(r.note).toMatch(/^WARNING:/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("planReap — managed network-only orphans", () => {
  test("an old, empty, fully attributed network is reaped even with zero containers", () => {
    const orphan = network({ id: "net-orphan" });
    const plan = planReap([], { now: NOW, olderThanMs: SIX_HOURS }, [orphan]);
    expect(plan.doomed).toEqual([]);
    expect(plan.doomedNetworks).toEqual([orphan]);
    expect(plan.doomedProjects).toEqual([]);
    expect(plan.networkVerdicts[0]!.reason).toContain("zero attached containers verified");
  });

  test("attached and young networks are preserved", () => {
    const attached = network({ id: "net-attached", attachedContainerIds: ["live-container"] });
    const young = network({ id: "net-young", envHash: "bbbbbbbbbb", createdAt: new Date("2026-07-29T11:00:00Z") });
    const plan = planReap([], { now: NOW, olderThanMs: SIX_HOURS }, [attached, young]);
    expect(plan.doomedNetworks).toEqual([]);
    expect(plan.networkVerdicts[0]!.reason).toContain("preserving an in-use network");
    expect(plan.networkVerdicts[1]!.reason).toContain("younger than the threshold");
  });

  test("active-project and self-environment guards protect network-only projects", () => {
    const active = network({ id: "net-active" });
    const self = network({ id: "net-self", envHash: "bbbbbbbbbb" });
    const plan = planReap([], {
      now: NOW,
      olderThanMs: SIX_HOURS,
      activeProjects: [active.project!],
      selfEnvHash: self.envHash!,
    }, [active, self]);
    expect(plan.doomedNetworks).toEqual([]);
    expect(plan.networkVerdicts[0]!.reason).toContain("G1 active smoke project");
    expect(plan.networkVerdicts[1]!.reason).toContain("G3 this job's own environment");
  });

  test("unlabelled and adversarially mismatched networks are never selected", () => {
    const cases = [
      network({ id: "unmanaged", managed: null }),
      network({ id: "no-project", project: null, composeProject: null, name: "attacker_default" }),
      network({ id: "wrong-compose", composeProject: "rm_ci_stack_bbbbbbbbbb" }),
      network({ id: "wrong-class", envClass: "local" }),
      network({ id: "wrong-name", name: "rm_smoke_stack_aaaaaaaaaa_default" }),
      network({ id: "bad-hash", envHash: "../../etc" }),
    ];
    const plan = planReap([], { now: NOW, olderThanMs: SIX_HOURS }, cases);
    expect(plan.doomedNetworks).toEqual([]);
    expect(plan.networkVerdicts.every((verdict) => verdict.reason.length > 0)).toBe(true);
  });
});

// ── Execution ───────────────────────────────────────────────────────────────

describe("executeReap", () => {
  const oldProject = "rm_ci_stack_aaaaaaaaaa";
  // Network inspect returns full ids while `docker ps` may return abbreviations.
  const oldNetwork = () => network({ id: "nid1", name: `${oldProject}_default`, project: oldProject, attachedContainerIds: ["cid1-full-docker-id"] });
  const doomedPlan = () =>
    planReap(
      [container({ id: "cid1", name: `${oldProject}-api-1`, project: oldProject })],
      { now: NOW, olderThanMs: SIX_HOURS },
      [oldNetwork()],
    );

  test("removes containers, then their compose networks, then their now-unreferenced volumes — in that order", () => {
    const { run, calls } = fakeRunner({
      managedNetworks: [oldNetwork()],
      volumes: [JSON.stringify({ Name: `${oldProject}_pgdata`, Labels: `robotmoney.smoke=1,robotmoney.smoke.project=${oldProject}` })],
    });
    const out = executeReap(run, doomedPlan());
    expect(out.removedContainers).toEqual([`${oldProject}-api-1`]);
    expect(out.removedNetworks).toEqual([`${oldProject}_default`]);
    expect(out.removedVolumes).toEqual([`${oldProject}_pgdata`]);

    const kinds = calls.map((c) => c.slice(0, 2).join(" "));
    expect(kinds.indexOf("rm -f")).toBeLessThan(kinds.indexOf("network rm"));
    expect(kinds.indexOf("network rm")).toBeLessThan(kinds.indexOf("volume rm"));
  });

  test("networks are found by compose's OWN project label, not by guessing `<project>_default`", () => {
    const { run, calls } = fakeRunner({ networks: { [oldProject]: ["some-explicitly-named-net"] }, managedNetworks: [oldNetwork()] });
    expect(listProjectNetworks(run, oldProject)).toEqual(["some-explicitly-named-net"]);
    const ls = calls.find((c) => c[0] === "network" && c[1] === "ls")!;
    expect(calls.at(-1)).toContain(`label=${COMPOSE_PROJECT_LABEL}=${oldProject}`);
    // Proof it did not fall back to a name guess.
    expect(ls).not.toContain(`${oldProject}_default`);
  });

  test("volume reclamation stays scoped to the reaped project's label", () => {
    const { run, calls } = fakeRunner({ volumes: [], managedNetworks: [oldNetwork()] });
    executeReap(run, doomedPlan());
    const ls = calls.find((c) => c[0] === "volume" && c[1] === "ls")!;
    expect(ls).toContain(`label=robotmoney.smoke.project=${oldProject}`);
  });

  test("a failed container removal is reported, never swallowed — an attempted-and-failed removal is a surviving leak", () => {
    const { run } = fakeRunner({ failRm: new Set(["cid1"]), managedNetworks: [oldNetwork()] });
    const out = executeReap(run, doomedPlan());
    expect(out.removedContainers).toEqual([]);
    expect(out.failedContainers).toHaveLength(1);
    expect(out.failedContainers[0]!.name).toBe(`${oldProject}-api-1`);
    expect(out.failedNetworks[0]!.reason).toContain("attached container");
  });

  test("--dry-run mutates NOTHING while still reporting exactly what would go", () => {
    const { run, calls } = fakeRunner({
      managedNetworks: [oldNetwork()],
      volumes: [JSON.stringify({ Name: `${oldProject}_pgdata`, Labels: `robotmoney.smoke=1,robotmoney.smoke.project=${oldProject}` })],
    });
    const out = executeReap(run, doomedPlan(), { dryRun: true });
    expect(out.dryRun).toBe(true);
    // Same answer as the real run above — a dry run that reports a different set
    // than it would remove is worse than no dry run.
    expect(out.removedContainers).toEqual([`${oldProject}-api-1`]);
    expect(out.removedNetworks).toEqual([`${oldProject}_default`]);
    expect(out.removedVolumes).toEqual([`${oldProject}_pgdata`]);
    // …and not one mutating call was made.
    const mutations = calls.filter((c) => c[0] === "rm" || (c[1] === "rm" && (c[0] === "network" || c[0] === "volume")));
    expect(mutations).toEqual([]);
    // Discovery/inspection produced the plan before execution; the remaining
    // project-scoped volume read still runs in dry-run mode.
    expect(calls.some((c) => c[0] === "volume" && c[1] === "ls")).toBe(true);
  });

  test("a network-only plan performs inspection and cleanup with no container removals", () => {
    const orphan = network({ id: "network-only" });
    const { run, calls } = fakeRunner({ managedNetworks: [orphan], volumes: [] });
    const out = executeReap(run, planReap([], { now: NOW, olderThanMs: SIX_HOURS }, [orphan]));
    expect(out.removedContainers).toEqual([]);
    expect(out.removedNetworks).toEqual([orphan.name]);
    expect(calls.some((call) => call[0] === "network" && call[1] === "inspect")).toBe(true);
    expect(calls.some((call) => call[0] === "network" && call[1] === "rm")).toBe(true);
    expect(calls.some((call) => call[0] === "volume")).toBe(false);
  });
});

// ── The owner rule (issue 1868) ─────────────────────────────────────────────
// A test run's resources carry robotmoney.test.owner. Its owner alive keeps
// them at any age; its owner dead and past the safe age removes them, G2 or no.

describe("planReap — the owner rule for a test run's resources", () => {
  const DEAD = "host:111:1";
  const ALIVE = "host:222:2";
  const isAlive = (owner: string) => owner === ALIVE;
  const SAFE = 15 * 60_000;
  const pgtest = (o: Partial<ReapContainer> = {}) => container({
    id: "pg1",
    name: "rm_smoke_pgtest_0123456789",
    project: "rm_smoke_pgtest_0123456789",
    envClass: "local",
    running: true,
    publishesHostPort: true,
    status: "Up 20 hours",
    ...o,
  });

  test("an owner-labelled pgtest container with a dead owner past the safe age is removed even though it publishes a host port", () => {
    const plan = planReap([pgtest({ owner: DEAD })], { now: NOW, olderThanMs: SIX_HOURS, ownerAlive: isAlive, ownerSafeAgeMs: SAFE });
    expect(plan.doomed.map((c) => c.id)).toEqual(["pg1"]);
    expect(plan.verdicts[0]!.reason).toContain("G2 does not protect an owned resource");
  });

  test("CONTROL: the same container with no owner label is kept by G2 at any age, as it is today", () => {
    const plan = planReap([pgtest()], { now: NOW, olderThanMs: SIX_HOURS, ownerAlive: isAlive, ownerSafeAgeMs: SAFE });
    expect(plan.doomed).toEqual([]);
    expect(plan.verdicts[0]!.reason).toContain("G2");
  });

  test("an unowned local project that is healthy, or publishes a host port, is kept at any age", () => {
    const healthy = container({ id: "h1", name: "rm_smoke_stack_aaaaaaaaaa-api-1", project: "rm_smoke_stack_aaaaaaaaaa", envClass: "local", running: true, healthy: true, createdAt: new Date("2020-01-01T00:00:00Z") });
    const ported = container({ id: "p1", name: "rm_smoke_stack_bbbbbbbbbb-api-1", project: "rm_smoke_stack_bbbbbbbbbb", envClass: "local", running: true, publishesHostPort: true, createdAt: new Date("2020-01-01T00:00:00Z") });
    const plan = planReap([healthy, ported], { now: NOW, olderThanMs: SIX_HOURS, ownerAlive: () => false, ownerSafeAgeMs: 0 });
    expect(plan.doomed).toEqual([]);
    for (const v of plan.verdicts) expect(v.reason).toContain("G2");
  });

  test("an owner that is alive keeps its resources at any age", () => {
    const plan = planReap([pgtest({ owner: ALIVE, createdAt: new Date("2020-01-01T00:00:00Z") })], { now: NOW, olderThanMs: 0, ownerAlive: isAlive, ownerSafeAgeMs: 0 });
    expect(plan.doomed).toEqual([]);
    expect(plan.verdicts[0]!.reason).toContain("still alive");
  });

  test("a dead owner's resource younger than the safe age is kept", () => {
    const young = pgtest({ owner: DEAD, createdAt: new Date(NOW.getTime() - 60_000) });
    const plan = planReap([young], { now: NOW, olderThanMs: SIX_HOURS, ownerAlive: isAlive, ownerSafeAgeMs: SAFE });
    expect(plan.doomed).toEqual([]);
    expect(plan.verdicts[0]!.reason).toContain("younger than the safe age");
  });

  test("without a liveness check an owned resource is kept: nothing shows its owner is dead", () => {
    const plan = planReap([pgtest({ owner: DEAD })], { now: NOW, olderThanMs: 0 });
    expect(plan.doomed).toEqual([]);
  });

  test("the owner label is read off the docker line; an empty value (a standing stack's compose label) is no owner", () => {
    expect(parseContainerLine(psLine({ id: "a", name: "a", owner: DEAD }))!.owner).toBe(DEAD);
    expect(parseContainerLine(psLine({ id: "b", name: "b", owner: "" }))!.owner).toBeNull();
  });

  test("an owned network follows the owner rule: alive kept, dead and old removed", () => {
    const deadNet = network({ id: "n1", owner: DEAD });
    const aliveNet = network({ id: "n2", envHash: "bbbbbbbbbb", owner: ALIVE });
    const plan = planReap([], { now: NOW, olderThanMs: SIX_HOURS, ownerAlive: isAlive, ownerSafeAgeMs: SAFE }, [deadNet, aliveNet]);
    expect(plan.doomedNetworks.map((n) => n.id)).toEqual(["n1"]);
    expect(plan.networkVerdicts[1]!.reason).toContain("still alive");
  });
});

describe("planReap and executeReap — owned images", () => {
  const DEAD = "host:111:1";
  const ALIVE = "host:222:2";
  const isAlive = (owner: string) => owner === ALIVE;
  const image = (o: Partial<ReapImage> & { id: string }): ReapImage => ({
    tags: [`rm_smoke_stack_cccccccccc-api:latest`],
    project: "rm_smoke_stack_cccccccccc",
    owner: DEAD,
    createdAt: new Date("2026-07-25T02:19:17Z"),
    createdRaw: "2026-07-25T02:19:17Z",
    ...o,
  });
  const opts = { now: NOW, olderThanMs: SIX_HOURS, ownerAlive: isAlive, ownerSafeAgeMs: 15 * 60_000 };

  test("a dead owner's image past the safe age with no container of its project left is removed", () => {
    const plan = planReap([], opts, [], [image({ id: "sha256:i1" })]);
    expect(plan.doomedImages.map((i) => i.id)).toEqual(["sha256:i1"]);
  });

  test("kept: an alive owner, a young image, an unowned image, and a project with a kept container", () => {
    const keptContainer = container({ id: "c1", name: "x", project: "rm_smoke_stack_dddddddddd", envClass: "local", running: true, healthy: true });
    const plan = planReap([keptContainer], opts, [], [
      image({ id: "alive", owner: ALIVE }),
      image({ id: "young", createdAt: new Date(NOW.getTime() - 1000) }),
      image({ id: "unowned", owner: null }),
      image({ id: "inuse", project: "rm_smoke_stack_dddddddddd" }),
    ]);
    expect(plan.doomedImages).toEqual([]);
    expect(plan.imageVerdicts.map((v) => v.reason)).toEqual([
      expect.stringContaining("still alive"),
      expect.stringContaining("younger than the safe age"),
      expect.stringContaining("no owner label"),
      expect.stringContaining("still has a container that is kept"),
    ]);
  });

  test("an owned container's project, removed in the same sweep, no longer holds its image", () => {
    const owned = container({ id: "c2", name: "y", project: "rm_smoke_stack_cccccccccc", envClass: "local", owner: DEAD, running: true, publishesHostPort: true });
    const plan = planReap([owned], opts, [], [image({ id: "sha256:i2" })]);
    expect(plan.doomed.map((c) => c.id)).toEqual(["c2"]);
    expect(plan.doomedImages.map((i) => i.id)).toEqual(["sha256:i2"]);
  });

  test("executeReap removes an owned container with its anonymous volumes, then its image by every tag", () => {
    const owned = container({ id: "c3", name: "z", project: "rm_smoke_stack_cccccccccc", envClass: "local", owner: DEAD });
    const plan = planReap([owned], opts, [], [image({ id: "sha256:i3", tags: ["a:latest", "b:latest"] })]);
    const { run, calls } = fakeRunner();
    const out = executeReap(run, plan);
    expect(calls).toContainEqual(["rm", "-f", "-v", "c3"]);
    expect(calls).toContainEqual(["rmi", "a:latest", "b:latest"]);
    const kinds = calls.map((c) => c[0]);
    expect(kinds.indexOf("rm")).toBeLessThan(kinds.indexOf("rmi"));
    expect(out.removedImages).toEqual(["a:latest"]);
  });

  test("CONTROL: an unowned container is still removed without -v, as before", () => {
    const plan = planReap([container({ id: "c4", name: "w" })], { now: NOW, olderThanMs: SIX_HOURS });
    const { run, calls } = fakeRunner();
    executeReap(run, plan);
    expect(calls).toContainEqual(["rm", "-f", "c4"]);
  });

  test("listOwnedImages inspects the labelled candidates and drops an empty owner", () => {
    const run: DockerRunner = (args) => {
      if (args[0] === "images") return { exitCode: 0, stdout: "sha256:i1\nsha256:i2\nsha256:i1\n", stderr: "" };
      if (args[0] === "image" && args[1] === "inspect") {
        expect(args.slice(2)).toEqual(["sha256:i1", "sha256:i2"]);
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            { Id: "sha256:i1", RepoTags: ["p-api:latest"], Created: "2026-07-25T02:19:17.1Z", Config: { Labels: { [OWNER_LABEL]: DEAD, "robotmoney.smoke.project": "p" } } },
            { Id: "sha256:i2", RepoTags: ["q-api:latest"], Created: "2026-07-25T02:19:17.1Z", Config: { Labels: { [OWNER_LABEL]: "" } } },
          ]),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };
    const images = listOwnedImages(run);
    expect(images.map((i) => [i.id, i.project, i.owner, i.tags])).toEqual([["sha256:i1", "p", DEAD, ["p-api:latest"]]]);
  });

  test("a dead daemon makes listOwnedImages throw — never a silent empty list", () => {
    expect(() => listOwnedImages(() => ({ exitCode: 1, stdout: "", stderr: "Cannot connect" }))).toThrow(/docker images failed/);
  });
});

describe("processOwner and ownerAlive", () => {
  test("this process is alive; a process that has exited is dead; a reused pid with another start time is dead", () => {
    const me = processOwner();
    expect(ownerAlive(me)).toBe(true);
    const child = Bun.spawnSync(["sh", "-c", "echo $$"], { stdout: "pipe" });
    const pid = Number(child.stdout.toString().trim());
    const [host] = me.split(":");
    expect(ownerAlive(`${host}:${pid}:1`)).toBe(false);
    const [, , start] = me.split(":");
    expect(ownerAlive(`${host}:${process.pid}:${Number(start) + 1}`)).toBe(false);
  });

  test("an owner on another host, or one that does not parse, counts as alive", () => {
    expect(ownerAlive(`some-other-host-${Date.now()}:1:1`)).toBe(true);
    expect(ownerAlive("garbage")).toBe(true);
  });
});

// ── Wiring guards ───────────────────────────────────────────────────────────
// The reaper and the fixed teardown only matter if they are actually WIRED into
// the workflows. None of that is reachable from a unit test any other way (each
// needs Docker and a runner), so it is asserted against the real files.
describe("the fix is wired into every workflow that boots a smoke stack", () => {
  // Every e2e-*.yml boots its own smoke stack (issue #373 retired the other
  // workflow that did), and every one ends with the SAME shared teardown action,
  // .github/actions/e2e-teardown, called under `if: always()`. The teardown and
  // reap STEPS therefore live in that action; the per-workflow guard below is
  // that each e2e-*.yml actually calls it, always.
  const teardownAction = readFileSync(join(repoRoot, ".github", "actions", "e2e-teardown", "action.yml"), "utf8");
  const workflows = ["e2e-teardown/action.yml"];
  const workflow = (w: string) => (w === "e2e-teardown/action.yml" ? teardownAction : readFileSync(join(repoRoot, ".github", "workflows", w), "utf8"));
  const e2eWorkflowFiles = readdirSync(join(repoRoot, ".github", "workflows")).filter((f) => /^e2e-.+\.ya?ml$/.test(f));

  test("every e2e-*.yml ends with the shared teardown, under `if: always()`", () => {
    expect(e2eWorkflowFiles.length).toBeGreaterThan(1);
    for (const f of e2eWorkflowFiles) {
      const text = workflow(f);
      const at = text.indexOf("uses: ./.github/actions/e2e-teardown");
      expect({ workflow: f, calls: at >= 0 }).toEqual({ workflow: f, calls: true });
      // The step's own `if:` precedes its `uses:` within the same step block.
      const stepStart = text.lastIndexOf("- name:", at);
      expect({ workflow: f, always: /\bif:.*always\(\)/.test(text.slice(stepStart, at)) }).toEqual({ workflow: f, always: true });
    }
  });

  test("the CLI discovers managed networks before deciding an empty container list means no work", () => {
    const cli = readFileSync(join(repoRoot, "scripts", "smoke-reap.ts"), "utf8");
    const containerDiscovery = cli.indexOf("listLabeledContainers(run, envClass)");
    const networkDiscovery = cli.indexOf("listManagedNetworks(run, envClass)");
    const emptyExit = cli.indexOf("containers.length === 0 && networks.length === 0");
    expect(containerDiscovery).toBeGreaterThan(0);
    expect(networkDiscovery).toBeGreaterThan(containerDiscovery);
    expect(emptyExit).toBeGreaterThan(networkDiscovery);
  });

  test("every always() teardown brings the compose project DOWN before reclaiming volumes", () => {
    for (const w of workflows) {
      const text = workflow(w);
      // Scoped to THIS run's project — never a bare `docker compose down`, which
      // on this shared runner would take the standing stage smoke with it.
      expect({ workflow: w, down: text.includes('docker compose -p "$SMOKE_PROJECT" \\') }).toEqual({ workflow: w, down: true });
      expect({ workflow: w, flags: text.includes("down -v --remove-orphans") }).toEqual({ workflow: w, flags: true });
      // Ordering: compose down must precede the smoke-clean verdict.
      const downAt = text.indexOf("down -v --remove-orphans");
      const cleanAt = text.indexOf("scripts/smoke-clean.ts --project");
      expect({ workflow: w, ordered: downAt >= 0 && cleanAt > downAt }).toEqual({ workflow: w, ordered: true });
    }
  });

  test("every workflow reaps prior runs' CI leftovers, scoped to robotmoney.env=ci", () => {
    for (const w of workflows) {
      const text = workflow(w);
      expect({ workflow: w, reaps: text.includes("scripts/smoke-reap.ts --env-class ci --older-than") }).toEqual({ workflow: w, reaps: true });
      // `--env-class local` in CI would put the standing stage smoke in scope.
      expect({ workflow: w, local: text.includes("smoke-reap.ts --env-class local") }).toEqual({ workflow: w, local: false });
    }
  });

  test("the reaper is a first-class package script (operators get `bun run smoke:reap`)", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["smoke:reap"]).toBe("bun --no-env-file scripts/smoke-reap.ts");
  });

  test("the CI reap threshold is longer than every e2e job's own ceiling — otherwise one run could reap another's live stack", () => {
    const threshold = /smoke-reap\.ts --env-class ci --older-than (\S+)/.exec(teardownAction)![1]!;
    // A composite step cannot carry `timeout-minutes`, so each e2e-*.yml's JOB does.
    const ceilings = e2eWorkflowFiles.flatMap((f) => [...workflow(f).matchAll(/timeout-minutes:\s*(\d+)/g)].map((m) => Number(m[1])));
    expect(ceilings.length, "every e2e-*.yml declares a job timeout").toBeGreaterThanOrEqual(e2eWorkflowFiles.length);
    expect(parseDuration(threshold)).toBeGreaterThan(Math.max(...ceilings) * 60_000);
  });
});
