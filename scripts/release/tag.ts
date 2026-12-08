#!/usr/bin/env bun
// scripts/release/tag.ts — the rc tag after a passed stage run, and release
// step C06-version-tag, run ON THE CONTROL MACHINE. Standing check SW.3 (C06-version-tag). Policy §3 and
// D70: stage runs a QA commit; once it passes, the QA branch is squashed onto
// the release branch and the rc is cut at the squash commit, whose tree must
// be the tree stage passed; production runs only by that rc tag; the version
// tag goes on the rc's commit as soon as the cutover starts.
//
//   bun scripts/release/tag.ts rc    --release v0.6.2 --commit <squash sha> --stage-journal <passed stage run dir>
//   bun scripts/release/tag.ts final --release v0.6.2 --commit <sha>
//
// rc: after `git fetch --tags origin`, refuses a commit that is not on
// origin/releases-A.B.x, and a stage journal that did not pass or whose tree
// is not the commit's tree. If a `<release>-rc.N` tag already points at the
// commit, it records that tag and changes nothing. Otherwise it tags the next
// free N (0 when none exists) and pushes it. It is no step of the run.
// Before it tags, rc reads the commit's CI with the same check-run read as
// preflight P.ci (./ci-status.ts): it refuses a red run, and refuses while any
// run is pending, naming the runs. A commit with no run yet is judged by the
// stage commit of the same tree, as P.ci does (issue 1568). P.ci stays the
// backstop (docs/plans/ci-reduction-engineering.md, part 10).
// final: if `<release>` exists it must point at the commit (anything else
// refuses); otherwise it tags the commit and pushes it. C06-version-tag is a prod-only step
// (`onlyFor: "prod"`): a stage run records it skipped and tags nothing.
import { spawnSync } from "node:child_process";
import { checkRuns as readCheckRuns, ciProblems } from "./ci-status.ts";
import { originProblems } from "./go.ts";
import { readJournal, runStatus, type RunJournal } from "./journal.ts";

const SHA_RE = /^[0-9a-f]{40}$/;

/** PURE. The next rc tag of a release from the tags that exist. */
export function nextRcTag(release: string, tags: readonly string[]): string {
  const prefix = `${release}-rc.`;
  const ns = tags.filter((t) => t.startsWith(prefix)).map((t) => t.slice(prefix.length)).filter((n) => /^\d+$/.test(n)).map(Number);
  return `${prefix}${ns.length === 0 ? 0 : Math.max(...ns) + 1}`;
}

/** PURE. The rc tags of a release among the tags pointing at a commit. */
export function rcTagsAt(release: string, tagsAtCommit: readonly string[]): string[] {
  return tagsAtCommit.filter((t) => new RegExp(`^${release.replace(/\./g, "\\.")}-rc\\.\\d+$`).test(t));
}

/** PURE. Why a stage journal does not authorize an rc at a commit with this tree; empty when it does (D70). */
export function rcStageProblems(journal: RunJournal | undefined, release: string, tree: string): string[] {
  if (journal === undefined) return ["no stage run journal at --stage-journal"];
  const out: string[] = [];
  if (journal.rmEnv !== "stage") out.push(`the journal is a ${journal.rmEnv} run, not a stage run`);
  if (journal.release !== release) out.push(`the stage run was of ${journal.release}, not ${release}`);
  if (runStatus(journal, journal.stepIds) !== "passed") out.push(`the stage run ${journal.runTs} did not pass`);
  if (journal.tree === undefined) out.push(`the stage run ${journal.runTs} records no tree`);
  else if (journal.tree !== tree) out.push(`the stage run's tree ${journal.tree.slice(0, 12)} is not this commit's tree ${tree.slice(0, 12)}: squash the stage-passed QA branch onto an unmoved release branch, or rerun stage`);
  return out;
}

/** The stage commit an rc may borrow CI from: its tree must be the rc commit's. */
export interface StageCi {
  readonly commit: string;
  readonly sameTree: boolean;
  /** Its check runs as `name\tstatus\tconclusion` lines; undefined when gh failed. */
  readonly runs: readonly string[] | undefined;
}

/**
 * PURE. Why the CI of the rc commit does not allow the tag; empty when it
 * does. The commit's own runs decide when it has any: a red or pending run
 * refuses. A commit with no run yet is judged by the stage commit of the same
 * tree (issue 1568).
 */
export function rcCiProblems(commit: string, own: readonly string[] | undefined, stage: StageCi | undefined): string[] {
  if (own === undefined) return [`gh could not read the check runs of ${commit.slice(0, 12)}`];
  if (own.length > 0) return ciProblems(own).map((p) => `${commit.slice(0, 12)}: ${p}`);
  const none = `${commit.slice(0, 12)} has no check run yet`;
  if (stage === undefined || !SHA_RE.test(stage.commit) || stage.commit === commit) return [`${none}, and no other stage commit to read`];
  if (!stage.sameTree) return [`${none}, and the stage commit ${stage.commit.slice(0, 12)} has another tree`];
  if (stage.runs === undefined) return [`${none}; gh could not read the check runs of the stage commit ${stage.commit.slice(0, 12)}`];
  return ciProblems(stage.runs).map((p) => `${none}; the stage commit ${stage.commit.slice(0, 12)}: ${p}`);
}

const git = (args: string[]) => spawnSync("git", args, { encoding: "utf8" });

/** A commit's check runs, by the same read as preflight P.ci; undefined when gh fails. */
function checkRuns(commit: string): Promise<string[] | undefined> {
  return readCheckRuns((args) => {
    const r = spawnSync("gh", args, { encoding: "utf8" });
    return { code: r.status ?? 1, stdout: r.stdout ?? "" };
  }, commit);
}
const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

function createAndPush(tag: string, commit: string): number {
  const t = git(["tag", "-a", tag, commit, "-m", tag]);
  if (t.status !== 0) { console.error(`[tag] git tag ${tag} failed: ${t.stderr.trim()}`); return 1; }
  const p = git(["push", "origin", tag]);
  if (p.status !== 0) { console.error(`[tag] git push origin ${tag} failed: ${p.stderr.trim()}`); return 1; }
  console.log(`[tag] ${tag} → ${commit}, pushed`);
  return 0;
}

async function main(): Promise<number> {
  const mode = process.argv[2];
  const release = flag("--release");
  const commit = flag("--commit");
  if ((mode !== "rc" && mode !== "final") || !release || !/^v\d+\.\d+\.\d+$/.test(release) || !commit || !SHA_RE.test(commit)) {
    console.error("usage: bun scripts/release/tag.ts rc --release vX.Y.Z --commit <40-hex sha> --stage-journal <dir> | final --release vX.Y.Z --commit <40-hex sha>");
    return 2;
  }
  const f = git(["fetch", "--tags", "origin"]);
  if (f.status !== 0) { console.error(`[tag] git fetch --tags origin failed: ${f.stderr.trim()}`); return 1; }
  if (git(["cat-file", "-e", `${commit}^{commit}`]).status !== 0) { console.error(`[tag] ${commit} is not a commit here`); return 1; }

  if (mode === "rc") {
    const branches = git(["branch", "-r", "--contains", commit]);
    const origin = branches.status === 0 ? originProblems(release, commit, branches.stdout) : [`git branch -r --contains ${commit} failed: ${branches.stderr.trim()}`];
    if (origin.length > 0) { console.error(`[tag] refusing: ${origin.join("; ")}`); return 1; }
    const stageDir = flag("--stage-journal");
    if (!stageDir) { console.error("[tag] refusing: rc needs --stage-journal <the passed stage run's journal dir> (D70)"); return 2; }
    const tree = git(["rev-parse", `${commit}^{tree}`]).stdout.trim();
    const journal = readJournal(stageDir);
    const stage = rcStageProblems(journal, release, tree);
    if (stage.length > 0) { console.error(`[tag] refusing: ${stage.join("; ")}`); return 1; }
    const own = await checkRuns(commit);
    const sc = journal?.commit ?? "";
    const stageCi = own !== undefined && own.length === 0 && SHA_RE.test(sc) && sc !== commit
      ? { commit: sc, sameTree: git(["rev-parse", `${sc}^{tree}`]).stdout.trim() === tree, runs: await checkRuns(sc) }
      : undefined;
    const ci = rcCiProblems(commit, own, stageCi);
    if (ci.length > 0) { console.error(`[tag] refusing: CI is not green: ${ci.join("; ")}`); return 1; }
    const at = rcTagsAt(release, lines(git(["tag", "--points-at", commit]).stdout));
    if (at.length > 0) { console.log(`[tag] ${at.join(", ")} already points at ${commit}; nothing to do`); return 0; }
    return createAndPush(nextRcTag(release, lines(git(["tag", "--list", `${release}-rc.*`]).stdout)), commit);
  }
  const existing = git(["rev-parse", "--verify", "--quiet", `${release}^{commit}`]);
  if (existing.status === 0) {
    const at = existing.stdout.trim();
    if (at !== commit) { console.error(`[tag] ${release} exists at ${at}, not ${commit}: refusing`); return 1; }
    console.log(`[tag] ${release} already points at ${commit}; nothing to do`);
    return 0;
  }
  return createAndPush(release, commit);
}

if (import.meta.main) process.exitCode = await main();
