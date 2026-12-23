// The credential file IS the roster — path resolution, parsing, loading and
// the refusal taxonomy (scripts/lib/swarm/credential-file.ts,
// smoke-production-spec.md §6.1, issue #1026 W3.1).
//
// THE GATE THESE EXIST FOR (spec §10 W3): "Configured credential file
// disappears while participants run: refuse, participants untouched." The
// tempting implementation — treat a missing file as an empty roster — stops
// every participant on the host the moment an NFS mount blips or a path typo
// lands. So the rules pinned here are:
//
//   1. `missing`, `unreadable`, `malformed` and `duplicate-name` are DISTINCT
//      reasons, because the operator action differs for each.
//   2. A missing file is never an instruction: the refusal happens BEFORE any
//      participant is stopped, and the only way to remove everyone is the
//      explicit empty roster `{ "agents": {}, "judges": {} }`.
//   3. Agents and judges are two namespaces: an agent named X and a judge
//      named X are different participants holding different keys, and neither
//      is a duplicate of the other.
//   4. `--credentials` beats `RM_CREDENTIALS`, and every refusal names which
//      setting pointed at the failing path.
//   5. Each entry carries member id, signing key, bearer and model key (D52),
//      each refused by name when missing, and no two entries share a member
//      id, key or bearer — one member holds one role.
//
// Cost class `unit` (docs/architecture.md §3 L1): bun plus a temp directory,
// no Docker and no network. Reconciliation — the pure desired-state half of
// §6.1 — is pinned by its cost-class sibling credential-file-reconcile.test.ts.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CredentialFileRefusal,
  loadCredentialFile,
  parseCredentialFile,
  planParticipants,
  reconcileRoster,
  resolveCredentialPath,
  rosterEntries,
  rosterPlanLines,
  type CredentialEntry,
  type CredentialFile,
  type RosterEntry,
  type RunningParticipant,
} from "../../lib/swarm/credential-file.ts";

/**
 * A complete D52 entry: member id, signing key, bearer and model key. Each
 * seed yields its own member id, key and bearer, so two seeds never share an
 * identity by accident.
 */
const identity = (seed: string): CredentialEntry => ({
  memberId: `m-${seed}`,
  publicKeyB64: `pub-${seed}`,
  privateJwk: { kty: "OKP", crv: "Ed25519", x: `pub-${seed}`, d: `priv-${seed}` },
  bearer: `tok-${seed}`,
  modelKey: `zen-${seed}`,
});

const PROD_ROSTER: CredentialFile = {
  agents: {
    athena: identity("athena"),
    "noop-analyst": identity("noop-analyst"),
    "robot-money": identity("robot-money"),
  },
  judges: { themis: identity("themis") },
};

/** The refusal this module threw, or a failure naming what happened instead. */
function refusal(fn: () => unknown): CredentialFileRefusal {
  try {
    fn();
  } catch (err) {
    if (err instanceof CredentialFileRefusal) return err;
    throw err;
  }
  throw new Error("expected a CredentialFileRefusal; the call returned normally");
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "rm-credential-file-"));
}

const running = (over: Partial<RunningParticipant> & { name: string }): RunningParticipant => ({
  name: over.name,
  kind: over.kind ?? "agent",
  containerName: over.containerName ?? `rm_participant_${over.name}`,
  ...(over.generation === undefined ? {} : { generation: over.generation }),
});

// ── PATH RESOLUTION: the arg overrides the environment (spec §6.1) ──────────
describe("resolveCredentialPath — --credentials beats RM_CREDENTIALS, and unconfigured is its own answer", () => {
  test("the flag wins over the environment, and the origin says so", () => {
    expect(resolveCredentialPath({ RM_CREDENTIALS: "/etc/rm/env.json" }, "/opt/rm/flag.json")).toEqual({
      configured: true,
      path: "/opt/rm/flag.json",
      origin: "flag",
    });
  });

  test("with no flag the environment is used, and the origin says env", () => {
    expect(resolveCredentialPath({ RM_CREDENTIALS: "/etc/rm/credential.json" })).toEqual({
      configured: true,
      path: "/etc/rm/credential.json",
      origin: "env",
    });
  });

  test("neither present is `configured: false` — a legitimate state, not a refusal", () => {
    expect(resolveCredentialPath({})).toEqual({ configured: false });
  });

  test("an EMPTY RM_CREDENTIALS is unconfigured, not a path", () => {
    expect(resolveCredentialPath({ RM_CREDENTIALS: "" })).toEqual({ configured: false });
    expect(resolveCredentialPath({ RM_CREDENTIALS: "   " })).toEqual({ configured: false });
  });

  test("an empty --credentials value REFUSES rather than falling back — the operator meant to point somewhere", () => {
    expect(refusal(() => resolveCredentialPath({ RM_CREDENTIALS: "/etc/rm/env.json" }, "")).reason).toBe("malformed");
    expect(refusal(() => resolveCredentialPath({}, "   ")).reason).toBe("malformed");
  });

  test("a nonexistent path still RESOLVES — existence is not this function's business (the plan prints it first)", () => {
    expect(resolveCredentialPath({}, "/nowhere/at/all.json")).toEqual({
      configured: true,
      path: "/nowhere/at/all.json",
      origin: "flag",
    });
  });
});

// ── PARSING: total, strict, and the two namespaces stay apart ───────────────
describe("parseCredentialFile — the spec §6.1 shape, validated in full", () => {
  test("the production roster parses into both namespaces with the keys intact", () => {
    const parsed = parseCredentialFile(JSON.stringify(PROD_ROSTER), "/etc/rm/credential.json");
    expect(Object.keys(parsed.agents).sort()).toEqual(["athena", "noop-analyst", "robot-money"]);
    expect(Object.keys(parsed.judges)).toEqual(["themis"]);
    expect(parsed.judges.themis).toEqual(identity("themis"));
  });

  test("the EXPLICIT empty roster parses — it is the only way to remove every participant", () => {
    expect(parseCredentialFile('{"agents":{},"judges":{}}', "/etc/rm/credential.json")).toEqual({
      agents: {},
      judges: {},
    });
  });

  test("zero agents with several judges is valid", () => {
    const text = JSON.stringify({ agents: {}, judges: { themis: identity("themis"), dike: identity("dike") } });
    const parsed = parseCredentialFile(text, "/etc/rm/credential.json");
    expect(Object.keys(parsed.agents)).toEqual([]);
    expect(Object.keys(parsed.judges).sort()).toEqual(["dike", "themis"]);
  });

  test("an agent named X and a judge named X are DIFFERENT participants, not a duplicate", () => {
    const text = JSON.stringify({
      agents: { themis: identity("themis-agent") },
      judges: { themis: identity("themis-judge") },
    });
    const parsed = parseCredentialFile(text, "/etc/rm/credential.json");
    expect(parsed.agents.themis?.publicKeyB64).toBe("pub-themis-agent");
    expect(parsed.judges.themis?.publicKeyB64).toBe("pub-themis-judge");
    // Distinct keys is the whole point: a judge's key is never handed to an agent.
    expect(parsed.agents.themis?.publicKeyB64).not.toBe(parsed.judges.themis?.publicKeyB64);
  });

  test("text that is not JSON is `malformed`", () => {
    expect(refusal(() => parseCredentialFile("not json at all", "/etc/rm/credential.json")).reason).toBe("malformed");
  });

  test("red: text that is not JSON never puts an unquoted model key in the refusal (issue 1974)", () => {
    // Assembled at run time, so no secret scanner reads it as a key. JSON.parse quotes such a bare word in its message.
    const fakeKey = ["fake", "Model", "Key", "1974"].join("");
    const text = `{"agents":{"athena":{"modelKey":${fakeKey}}},"judges":{}}`;
    const r = refusal(() => parseCredentialFile(text, "/rm/credential.json"));
    expect(r.reason).toBe("malformed");
    // The stack, and everything Bun prints for an uncaught error.
    expect(`${r.stack}\n${Bun.inspect(r)}`).not.toContain(fakeKey);
    expect(r.message).toBe("/rm/credential.json is not JSON");
    expect(r.cause).toBeUndefined();
  });

  test("red: a key pasted as an entry name never reaches a refusal; the namespace and position do (issue 1974)", () => {
    const fakeKey = ["sk", "fake", "pasted", "1974"].join("-");
    const good = identity("x");
    const at = "/rm/credential.json";
    const agents = (extra: Record<string, unknown>) => JSON.stringify({ agents: { athena: identity("athena"), ...extra }, judges: {} });
    const { privateJwk: _jwk, ...noJwk } = good;
    for (const [text, why] of [
      [agents({ [fakeKey]: "x" }), "agents entry 2 (name not shown) is not an object"],
      [agents({ [fakeKey]: { ...good, bearer: "" } }), "agents entry 2 (name not shown) has no usable bearer"],
      [agents({ [fakeKey]: noJwk }), "agents entry 2 (name not shown) has no privateJwk"],
      [agents({ [fakeKey]: { ...good, persona: "A B" } }), "agents entry 2 (name not shown) has a malformed persona"],
      [agents({ [fakeKey]: { ...good, dailyTokenCap: 0 } }), "agents entry 2 (name not shown) has a malformed dailyTokenCap"],
      [agents({ [fakeKey]: { ...good, bearer: "tok-athena" } }), 'agents entry "athena" and agents entry 2 (name not shown) carry the same bearer'],
      [agents({ [fakeKey]: good, [fakeKey.toUpperCase()]: identity("y") }), "the name of entry 3 (not shown) appears twice in the agents namespace"],
    ] as const) {
      const r = refusal(() => parseCredentialFile(text, at));
      expect(r.message.toLowerCase()).not.toContain(fakeKey);
      expect(r.message).toContain(why);
    }
    // Control: a handle the database holds is still named.
    expect(refusal(() => parseCredentialFile(agents({ zyfai: "x" }), at, ["zyfai"])).message).toContain('agents entry "zyfai" is not an object');
  });

  test("a missing `judges` namespace is `malformed` — both keys are required", () => {
    const r = refusal(() => parseCredentialFile('{"agents":{}}', "/etc/rm/credential.json"));
    expect(r.reason).toBe("malformed");
    expect(r.message).toContain("judges");
  });

  test("a missing `agents` namespace is `malformed`", () => {
    expect(refusal(() => parseCredentialFile('{"judges":{}}', "/etc/rm/credential.json")).reason).toBe("malformed");
  });

  test("an INVENTED top-level namespace refuses instead of being ignored", () => {
    // Silently dropping `observers` would run the host with fewer
    // participants than its own file says it has.
    const text = JSON.stringify({ agents: {}, judges: {}, observers: { argus: identity("argus") } });
    const r = refusal(() => parseCredentialFile(text, "/etc/rm/credential.json"));
    expect(r.reason).toBe("malformed");
    // The name can be a key pasted in the wrong place: its position is shown (issue 1974).
    expect(r.message).toContain("unknown top-level key (key 3, name not shown)");
    expect(r.message).not.toContain("observers");
  });

  test("a namespace that is not an object is `malformed`", () => {
    expect(refusal(() => parseCredentialFile('{"agents":[],"judges":{}}', "/etc/rm/credential.json")).reason).toBe("malformed");
    expect(refusal(() => parseCredentialFile('{"agents":{},"judges":null}', "/etc/rm/credential.json")).reason).toBe("malformed");
  });

  test("a JSON top level that is not an object is `malformed`", () => {
    expect(refusal(() => parseCredentialFile("[]", "/etc/rm/credential.json")).reason).toBe("malformed");
    expect(refusal(() => parseCredentialFile('"athena"', "/etc/rm/credential.json")).reason).toBe("malformed");
  });

  test("an entry missing `publicKeyB64` is `malformed` and the message names the entry", () => {
    const { publicKeyB64: _dropped, ...rest } = identity("athena");
    const text = JSON.stringify({ agents: { athena: rest }, judges: {} });
    const r = refusal(() => parseCredentialFile(text, "/etc/rm/credential.json"));
    expect(r.reason).toBe("malformed");
    expect(r.message).toContain("athena");
    expect(r.message).toContain("publicKeyB64");
  });

  test("an entry with an EMPTY `publicKeyB64` is `malformed` — present is not the same as usable", () => {
    const text = JSON.stringify({ agents: { athena: { ...identity("athena"), publicKeyB64: "" } }, judges: {} });
    expect(refusal(() => parseCredentialFile(text, "/etc/rm/credential.json")).reason).toBe("malformed");
  });

  test("an entry missing `privateJwk` is `malformed` — a container cannot sign with a public key", () => {
    const { privateJwk: _dropped, ...rest } = identity("themis");
    const text = JSON.stringify({ agents: {}, judges: { themis: rest } });
    const r = refusal(() => parseCredentialFile(text, "/etc/rm/credential.json"));
    expect(r.reason).toBe("malformed");
    expect(r.message).toContain("themis");
  });

  test("an entry whose `privateJwk` is not an object is `malformed`", () => {
    const text = JSON.stringify({ agents: { athena: { ...identity("athena"), privateJwk: "priv" } }, judges: {} });
    expect(refusal(() => parseCredentialFile(text, "/etc/rm/credential.json")).reason).toBe("malformed");
  });

  // D52: each entry carries its member id, signing key, bearer and model key.
  // A missing one refuses by NAME, in either namespace, and never falls back to
  // `~/.env` — that is where the bearer and model key used to live.
  test.each(["memberId", "bearer", "modelKey"] as const)(
    "an entry missing `%s` is `malformed`, and the refusal names the entry and the field",
    (field) => {
      for (const namespace of ["agents", "judges"] as const) {
        const { [field]: _dropped, ...rest } = identity("athena");
        const text = JSON.stringify({ agents: {}, judges: {}, [namespace]: { athena: rest } });
        const r = refusal(() => parseCredentialFile(text, "/etc/rm/credential.json"));
        expect(r.reason).toBe("malformed");
        expect(r.message).toContain(`${namespace} entry "athena"`);
        expect(r.message).toContain(field);
      }
    },
  );

  test.each(["memberId", "bearer", "modelKey"] as const)(
    "an entry whose `%s` is empty or not a string is `malformed` — present is not usable",
    (field) => {
      for (const bad of ["", "   ", 42, null, { nested: true }]) {
        const text = JSON.stringify({ agents: { athena: { ...identity("athena"), [field]: bad } }, judges: {} });
        expect(refusal(() => parseCredentialFile(text, "/etc/rm/credential.json")).reason).toBe("malformed");
      }
    },
  );

  test("all five fields are carried through, per entry, into the parsed file", () => {
    const parsed = parseCredentialFile(JSON.stringify(PROD_ROSTER), "/etc/rm/credential.json");
    expect(parsed.agents.athena).toEqual({
      memberId: "m-athena",
      publicKeyB64: "pub-athena",
      privateJwk: { kty: "OKP", crv: "Ed25519", x: "pub-athena", d: "priv-athena" },
      bearer: "tok-athena",
      modelKey: "zen-athena",
    });
    expect(parsed.judges.themis?.bearer).toBe("tok-themis");
    expect(parsed.judges.themis?.modelKey).toBe("zen-themis");
  });

  test("an entry that is an array, not an object, is `malformed`", () => {
    const text = JSON.stringify({ agents: { athena: [identity("athena")] }, judges: {} });
    expect(refusal(() => parseCredentialFile(text, "/etc/rm/credential.json")).reason).toBe("malformed");
  });

  test("the same name twice in ONE namespace is `duplicate-name`, not last-wins", () => {
    // JSON.parse collapses a repeated key to the last value, which would hand
    // the container a key its operator did not intend. The file's TEXT is the
    // authority here.
    const text = `{"agents":{"athena":${JSON.stringify(identity("a"))},`
      + `"athena":${JSON.stringify(identity("b"))}},"judges":{}}`;
    const r = refusal(() => parseCredentialFile(text, "/etc/rm/credential.json"));
    expect(r.reason).toBe("duplicate-name");
    expect(r.message).toContain("athena");
  });

  test("two spellings of one name in ONE namespace are `duplicate-name` after normalization", () => {
    const text = JSON.stringify({
      agents: { Athena: identity("upper"), athena: identity("lower") },
      judges: {},
    });
    const r = refusal(() => parseCredentialFile(text, "/etc/rm/credential.json"));
    expect(r.reason).toBe("duplicate-name");
    expect(r.message).toContain("athena");
  });

  test("the refusal carries the path it was given, so an operator knows which file to fix", () => {
    expect(refusal(() => parseCredentialFile("{", "/etc/rm/credential.json")).path).toBe("/etc/rm/credential.json");
  });
});

// ── NAMESPACE SEPARATION: one member, one role, one entry ──────────────────
// Spec §6.1: "Agents and judges are distinct namespaces with distinct keys",
// and an `agents` entry must be a role-`member` member while a `judges` entry
// must be a role-`judge` member. One member id cannot satisfy both, so an entry
// that shares a member id, key or bearer with another is refused here, before
// any database is asked — the role check against `swarm_members` is the boot's.
describe("parseCredentialFile — agents and judges never share an identity", () => {
  test("the SAME member id as an agent and as a judge is `shared-identity`, naming both entries", () => {
    const text = JSON.stringify({
      agents: { themis: identity("themis-agent") },
      judges: { themis: { ...identity("themis-judge"), memberId: "m-themis-agent" } },
    });
    const r = refusal(() => parseCredentialFile(text, "/etc/rm/credential.json"));
    expect(r.reason).toBe("shared-identity");
    expect(r.message).toContain('agents entry "themis"');
    expect(r.message).toContain('judges entry "themis"');
    expect(r.message).toContain("memberId");
  });

  test("a judge's signing key reused by an agent is `shared-identity` — a judge's key is never an agent's", () => {
    const text = JSON.stringify({
      agents: { athena: { ...identity("athena"), publicKeyB64: "pub-themis" } },
      judges: { themis: identity("themis") },
    });
    const r = refusal(() => parseCredentialFile(text, "/etc/rm/credential.json"));
    expect(r.reason).toBe("shared-identity");
    expect(r.message).toContain("publicKeyB64");
  });

  test("a bearer shared by two agents is `shared-identity`, and the refusal never prints the bearer", () => {
    const text = JSON.stringify({
      agents: { athena: identity("athena"), "robot-money": { ...identity("robot-money"), bearer: "tok-athena" } },
      judges: {},
    });
    const r = refusal(() => parseCredentialFile(text, "/etc/rm/credential.json"));
    expect(r.reason).toBe("shared-identity");
    expect(r.message).toContain("bearer");
    expect(r.message).not.toContain("tok-athena");
  });

  test("a shared MODEL key is allowed — one operator account may fund several participants", () => {
    const text = JSON.stringify({
      agents: { athena: { ...identity("athena"), modelKey: "zen-shared" } },
      judges: { themis: { ...identity("themis"), modelKey: "zen-shared" } },
    });
    const parsed = parseCredentialFile(text, "/etc/rm/credential.json");
    expect(parsed.agents.athena?.modelKey).toBe("zen-shared");
    expect(parsed.judges.themis?.modelKey).toBe("zen-shared");
  });

  test("an agent entry flattens to kind `agent` and a judge entry to kind `judge`, each with only its own credential", () => {
    const file = parseCredentialFile(
      JSON.stringify({ agents: { themis: identity("themis-agent") }, judges: { themis: identity("themis-judge") } }),
      "/etc/rm/credential.json",
    );
    const [agent, judge] = rosterEntries(file);
    expect(agent?.kind).toBe("agent");
    expect(agent?.credential.memberId).toBe("m-themis-agent");
    expect(agent?.credential.bearer).toBe("tok-themis-agent");
    expect(judge?.kind).toBe("judge");
    expect(judge?.credential.memberId).toBe("m-themis-judge");
    expect(judge?.credential.modelKey).toBe("zen-themis-judge");
  });
});

// ── LOADING FROM DISK: missing is not empty ────────────────────────────────
describe("loadCredentialFile — a missing file is NEVER an empty roster", () => {
  test("a real file on disk loads and validates", () => {
    const dir = tempDir();
    const path = join(dir, "credential.json");
    writeFileSync(path, JSON.stringify(PROD_ROSTER));
    try {
      expect(loadCredentialFile(path)).toEqual(PROD_ROSTER);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a configured path that does not exist refuses with `missing` and names the path", () => {
    const dir = tempDir();
    const path = join(dir, "gone.json");
    try {
      const r = refusal(() => loadCredentialFile(path));
      expect(r.reason).toBe("missing");
      expect(r.path).toBe(path);
      expect(r.message).toContain(path);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("`missing` is not `malformed` — the operator action differs and the gate asserts the reason", () => {
    const dir = tempDir();
    try {
      expect(refusal(() => loadCredentialFile(join(dir, "gone.json"))).reason).toBe("missing");
      const bad = join(dir, "bad.json");
      writeFileSync(bad, "{ not json");
      expect(refusal(() => loadCredentialFile(bad)).reason).toBe("malformed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a path that exists but cannot be read is `unreadable`, never `missing`", () => {
    // A directory where a file was configured: it exists, so it is not
    // missing, and reading it is an I/O error.
    const dir = tempDir();
    const path = join(dir, "credential.json");
    mkdirSync(path);
    try {
      const r = refusal(() => loadCredentialFile(path));
      expect(r.reason).toBe("unreadable");
      expect(r.path).toBe(path);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an on-disk EMPTY roster loads as an empty roster — the explicit removal instruction", () => {
    const dir = tempDir();
    const path = join(dir, "credential.json");
    writeFileSync(path, '{"agents":{},"judges":{}}');
    try {
      expect(rosterEntries(loadCredentialFile(path))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GATE: a disappeared file refuses BEFORE anything is stopped — participants untouched", () => {
    // Models the caller's order (spec §10 W3): load, reconcile, then stop.
    // The load refusal must happen first, so `stopped` stays empty.
    const stopped: string[] = [];
    const bootParticipants = (path: string, live: readonly RunningParticipant[]) => {
      const file = loadCredentialFile(path);
      const plan = reconcileRoster(rosterEntries(file), live);
      for (const p of plan.stop) stopped.push(p.containerName);
      return plan;
    };
    const live = [running({ name: "athena" }), running({ name: "themis", kind: "judge" })];
    const dir = tempDir();
    try {
      const r = refusal(() => bootParticipants(join(dir, "gone.json"), live));
      expect(r.reason).toBe("missing");
      expect(stopped).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GATE: an EXPLICIT empty roster is the one thing that does stop everyone", () => {
    const dir = tempDir();
    const path = join(dir, "credential.json");
    writeFileSync(path, '{"agents":{},"judges":{}}');
    try {
      const plan = reconcileRoster(rosterEntries(loadCredentialFile(path)), [
        running({ name: "athena" }),
        running({ name: "themis", kind: "judge" }),
      ]);
      expect(plan.stop.map((p) => p.name).sort()).toEqual(["athena", "themis"]);
      expect(plan.start).toEqual([]);
      expect(plan.keep).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── NO PATH CONFIGURED: proceed only when nothing runs ─────────────────────
describe("no credential path configured — proceed with none, or refuse naming what runs", () => {
  test("nothing configured and nothing running is an EMPTY PLAN, not a refusal", () => {
    expect(reconcileRoster(null, [])).toEqual({ start: [], keep: [], stop: [] });
  });

  test("nothing configured WITH participants running refuses `unconfigured-with-running`", () => {
    const live = [running({ name: "athena" }), running({ name: "themis", kind: "judge" })];
    const r = refusal(() => reconcileRoster(null, live));
    expect(r.reason).toBe("unconfigured-with-running");
  });

  test("the refusal NAMES what is running — an operator must be told who was left alone", () => {
    const live = [
      running({ name: "athena", containerName: "rm_prod_participant_athena" }),
      running({ name: "themis", kind: "judge", containerName: "rm_prod_participant_themis" }),
    ];
    const r = refusal(() => reconcileRoster(null, live));
    expect(r.message).toContain("athena");
    expect(r.message).toContain("themis");
    expect(r.running.map((p) => p.name).sort()).toEqual(["athena", "themis"]);
  });

  test("absent configuration is never read as 'stop everyone' — no plan is produced at all", () => {
    const live = [running({ name: "athena" })];
    const r = refusal(() => reconcileRoster(null, live));
    expect(r.reason).not.toBe("missing");
    expect(r.running).toHaveLength(1);
  });
});

// ── FLATTENING: judges are roster entries exactly like agents ──────────────
describe("rosterEntries — one list, judges included, in a stable order", () => {
  test("every entry across both namespaces appears, carrying its own key", () => {
    const entries = rosterEntries(PROD_ROSTER);
    expect(entries).toHaveLength(4);
    const themis = entries.find((e) => e.name === "themis");
    expect(themis?.kind).toBe("judge");
    expect(themis?.credential).toEqual(identity("themis"));
  });

  test("GATE 'judge runs as a participant': the judge is on the list like any agent", () => {
    expect(rosterEntries(PROD_ROSTER).filter((e) => e.kind === "judge").map((e) => e.name)).toEqual(["themis"]);
  });

  test("the order is kind then name, so JSON key order cannot change the plan id", () => {
    const shuffled: CredentialFile = {
      judges: { themis: identity("themis") },
      agents: {
        "robot-money": identity("robot-money"),
        athena: identity("athena"),
        "noop-analyst": identity("noop-analyst"),
      },
    };
    expect(rosterEntries(shuffled).map((e) => `${e.kind}:${e.name}`)).toEqual([
      "agent:athena",
      "agent:noop-analyst",
      "agent:robot-money",
      "judge:themis",
    ]);
    // The same content in another key order flattens identically — this is
    // what keeps the plan id (spec §1.2) stable across file rewrites.
    expect(rosterEntries(shuffled)).toEqual(rosterEntries(PROD_ROSTER));
  });

  test("an agent and a judge sharing a name flatten to TWO entries", () => {
    const file: CredentialFile = {
      agents: { themis: identity("themis-agent") },
      judges: { themis: identity("themis-judge") },
    };
    expect(rosterEntries(file).map((e) => `${e.kind}:${e.name}`)).toEqual(["agent:themis", "judge:themis"]);
  });

  test("an empty roster flattens to an empty list, which is a legitimate desired state", () => {
    expect(rosterEntries({ agents: {}, judges: {} })).toEqual([]);
  });
});

// ── THE PLAN PRINTOUT: no key material, ever ───────────────────────────────
describe("rosterPlanLines — redacted; a plan is pasted into issues and chat logs", () => {
  // Built inside each test: a describe body runs at collection time, and a
  // throw there is an unhandled error rather than a failing test.
  const entries = (): RosterEntry[] => rosterEntries(PROD_ROSTER);

  test("one line per entry, naming the participant and its kind", () => {
    const lines = rosterPlanLines(entries());
    expect(lines).toHaveLength(4);
    expect(lines.join("\n")).toContain("athena");
    expect(lines.join("\n")).toContain("themis");
    expect(lines.some((l) => l.includes("judge") && l.includes("themis"))).toBe(true);
    expect(lines.some((l) => l.includes("agent") && l.includes("athena"))).toBe(true);
  });

  test("NO private key material appears, nor any bearer or model key", () => {
    const text = rosterPlanLines(entries()).join("\n");
    expect(text).not.toContain("priv-athena");
    expect(text).not.toContain("privateJwk");
    expect(text).not.toContain("Ed25519");
    expect(text).not.toContain("tok-athena");
    expect(text).not.toContain("zen-athena");
  });

  test("NOT even the public key — it is still an identity an onlooker can correlate", () => {
    const text = rosterPlanLines(entries()).join("\n");
    expect(text).not.toContain("pub-athena");
    expect(text).not.toContain("pub-themis");
    expect(text).not.toContain("publicKeyB64");
  });

  test("an empty roster prints no lines", () => {
    expect(rosterPlanLines([])).toEqual([]);
  });
});

// ── THE ROLE CHECK (spec §6.1, D52; criterion 132) ─────────────────────────
// "An `agents` entry must be a member with role `member` and a `judges` entry a
// member with role `judge`; a mismatch with the database refuses the boot and
// names the entry." The database's answer arrives as a lookup (the boot reads
// it off the admin members route); these drive the one composition a boot
// calls, so a boot cannot skip the check by calling something else.
describe("planParticipants — a roster role that disagrees with the database refuses the boot, naming the entry", () => {
  const configured = { configured: true as const, path: "/etc/rm/credential.json", origin: "env" as const };
  /** The production database's answers for PROD_ROSTER's members. */
  const DB_ROLES: Record<string, string> = {
    "m-athena": "member",
    "m-noop-analyst": "member",
    "m-robot-money": "member",
    "m-themis": "judge",
  };
  const lookup = (roles: Record<string, string>) => (memberId: string) =>
    roles[memberId] === undefined ? undefined : { role: roles[memberId]! };

  test("every agents entry a member and every judges entry a judge passes, and the plan starts all four", () => {
    const plan = planParticipants(configured, [], () => PROD_ROSTER, { memberRole: lookup(DB_ROLES) });
    expect(plan.start.map((e) => `${e.kind}:${e.name}`)).toEqual(["agent:athena", "agent:noop-analyst", "agent:robot-money", "judge:themis"]);
  });

  test("an AGENTS entry whose member is role judge refuses, naming the entry and both roles", () => {
    const r = refusal(() => planParticipants(configured, [], () => PROD_ROSTER, { memberRole: lookup({ ...DB_ROLES, "m-athena": "judge" }) }));
    expect(r.reason).toBe("role-mismatch");
    expect(r.message).toContain('agents entry "athena"');
    expect(r.message).toContain("role judge");
    expect(r.message).toContain("must be role member");
  });

  test("a JUDGES entry whose member is role member refuses, naming the entry", () => {
    const r = refusal(() => planParticipants(configured, [], () => PROD_ROSTER, { memberRole: lookup({ ...DB_ROLES, "m-themis": "member" }) }));
    expect(r.reason).toBe("role-mismatch");
    expect(r.message).toContain('judges entry "themis"');
    expect(r.message).toContain("must be role judge");
  });

  test("an entry naming a member the database does not hold refuses too — no role is not the right role", () => {
    const { ["m-robot-money"]: _gone, ...withoutRobot } = DB_ROLES;
    const r = refusal(() => planParticipants(configured, [], () => PROD_ROSTER, { memberRole: lookup(withoutRobot) }));
    expect(r.reason).toBe("role-mismatch");
    expect(r.message).toContain('agents entry "robot-money"');
    expect(r.message).toContain("does not hold");
  });

  test("red: a key pasted as a memberId or an entry name is not in the refusal, for an unknown member or a wrong role (issue 1974)", () => {
    const fakeKey = ["sk", "fake", "pasted", "1974"].join("-");
    const file = { agents: { athena: identity("athena"), [fakeKey]: { ...identity("x"), memberId: fakeKey } }, judges: {} };
    for (const roles of [DB_ROLES, { ...DB_ROLES, [fakeKey]: "judge" }]) {
      const r = refusal(() => planParticipants(configured, [], () => file, { memberRole: lookup(roles) }));
      expect(r.reason).toBe("role-mismatch");
      expect(r.message).not.toContain(fakeKey);
      expect(r.message).toContain("agents entry 2 (name not shown)");
    }
  });

  test("the refusal comes BEFORE any plan: running participants are named in no stop list", () => {
    const live = [running({ name: "athena" }), running({ name: "boreas" })];
    const r = refusal(() => planParticipants(configured, live, () => PROD_ROSTER, { memberRole: lookup({ ...DB_ROLES, "m-themis": "member" }) }));
    expect(r.reason).toBe("role-mismatch");
    expect(r.running).toEqual([]);
  });

  test("the refusal names no key material — not the bearer, the private key or the model key", () => {
    const r = refusal(() => planParticipants(configured, [], () => PROD_ROSTER, { memberRole: lookup({ ...DB_ROLES, "m-athena": "judge" }) }));
    for (const secret of ["tok-athena", "priv-athena", "zen-athena", "pub-athena"]) expect(r.message).not.toContain(secret);
  });
});

describe("issue 1913: an entry's optional seat settings — model, persona, dailyTokenCap, takeTimeoutMs", () => {
  const seat = { model: "kimi/k3", persona: "athena", dailyTokenCap: 2_000_000, takeTimeoutMs: 900_000 };

  test("an entry carrying all four parses, each value intact", () => {
    const text = JSON.stringify({ agents: { athena: { ...identity("athena"), ...seat } }, judges: { themis: { ...identity("themis"), model: "claude" } } });
    const file = parseCredentialFile(text, "/etc/rm/credential.json");
    expect(file.agents.athena).toMatchObject(seat);
    expect(file.judges.themis!.model).toBe("claude");
  });

  test("an entry with none of them parses exactly as before", () => {
    const text = JSON.stringify({ agents: { athena: identity("athena") }, judges: {} });
    const entry = parseCredentialFile(text, "/etc/rm/credential.json").agents.athena!;
    for (const field of ["model", "persona", "dailyTokenCap", "takeTimeoutMs"]) expect(field in entry).toBe(false);
  });

  const malformed: Array<[string, unknown]> = [
    ["model", ""],
    ["model", 7],
    ["model", "kimi/k3/extra"],
    ["persona", ""],
    ["persona", "Athena Prime"],
    ["persona", ["athena"]],
    ["dailyTokenCap", 0],
    ["dailyTokenCap", -5],
    ["dailyTokenCap", 1.5],
    ["dailyTokenCap", "1000"],
    ["takeTimeoutMs", 0],
    ["takeTimeoutMs", "600000"],
    ["takeTimeoutMs", Number.MAX_SAFE_INTEGER + 2],
  ];
  for (const [field, value] of malformed) {
    test(`a malformed ${field} (${JSON.stringify(value)}) is refused naming the entry and the field`, () => {
      const text = JSON.stringify({ agents: {}, judges: { themis: { ...identity("themis"), ...seat, [field]: value } } });
      const r = refusal(() => parseCredentialFile(text, "/etc/rm/credential.json"));
      expect(r.reason).toBe("malformed");
      expect(r.message).toContain(`judges entry "themis"`);
      expect(r.message).toContain(field);
    });
  }
});

// Issue 1971: every other parser of a credential file or setting has the same one message.
describe("issue 1971: a credential value that is not JSON is named, and nothing it holds is shown", () => {
  const ROOT = join(import.meta.dir, "..", "..", "..");
  // Assembled at run time, so no secret scanner reads it as a key.
  const bare = ["constructed", "Bare", "Key", "1971"].join("");
  const BROKEN = `{"modelKey":${bare}"}`;
  const said = async (run: () => unknown): Promise<string> => {
    try {
      await run();
    } catch (err) {
      expect(`${(err as Error).stack}\n${Bun.inspect(err)}`).not.toContain(bare);
      expect((err as Error).cause).toBeUndefined();
      return (err as Error).message;
    }
    throw new Error("expected a refusal");
  };
  const inDir = async (run: (dir: string) => Promise<void>): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), "rm-not-json-"));
    try {
      await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("a missing quote in the credential file", async () => {
    expect(await said(() => parseCredentialFile(BROKEN, "/rm/credential.json"))).toBe("/rm/credential.json is not JSON");
  });

  test("the spoof-key generation", () => inDir(async (dir) => {
    const { readSpoofGeneration } = await import("../../lib/swarm/spoof-keys.ts");
    const { instancePaths } = await import("../../lib/smoke-state.ts");
    const file = instancePaths(dir, "stage").spoofGenerationFile;
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, BROKEN);
    expect(await said(() => readSpoofGeneration(dir, "stage"))).toBe(`${file} is not JSON`);
  }));

  test("the credential vault", () => inDir(async (dir) => {
    const { loadVault } = await import("../../lib/credential-vault.ts");
    const path = join(dir, "vault.json");
    writeFileSync(path, BROKEN);
    expect(await said(() => loadVault(path, "p"))).toBe(`${path} is not JSON`);
  }));

  for (const [script, args, setting] of [
    ["scripts/agent/member-session-client.ts", ["enroll"], "RM_MEMBER_IDENTITY"],
    ["backend/scripts/spoof-rebind.ts", [], "RM_SPOOF_REQUEST"],
    ["backend/scripts/provision-tokens.ts", [], "RM_PROVISION_REQUEST"],
    ["backend/scripts/smoke-prepare.ts", [], "RM_PREPARE_REQUEST"],
  ] as const) {
    test(`${script} on ${setting}`, () => inDir(async (dir) => {
      const r = Bun.spawnSync([process.execPath, "--no-env-file", join(ROOT, script), ...args], { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir, RM_API_URL: "http://127.0.0.1:1", [setting]: BROKEN } });
      const printed = `${r.stdout}${r.stderr}`;
      expect(r.exitCode).not.toBe(0);
      expect(printed).toContain(`${setting} is not JSON`);
      expect(printed).not.toContain(bare);
    }), 30_000);
  }

  test("the member client's stored identity", () => inDir(async (dir) => {
    const file = join(dir, ".rm-member", "identity.jwk.json");
    mkdirSync(join(file, ".."));
    writeFileSync(file, BROKEN);
    const r = Bun.spawnSync([process.execPath, "--no-env-file", join(ROOT, "scripts/agent/member-session-client.ts"), "enroll"], { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir, RM_API_URL: "http://127.0.0.1:1" } });
    expect(r.exitCode).not.toBe(0);
    expect(`${r.stderr}`).toContain(`${file} is not JSON`);
    expect(`${r.stdout}${r.stderr}`).not.toContain(bare);
  }), 30_000);
});
