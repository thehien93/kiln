import { compileGlobSet, loadGuardrailPaths, loadManifestFields, matchGuardrail, KIT_DIR } from "../guardrails/index.ts";
import { assertRefName, assertSha, publish, runGit, withLock } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { GraderError } from "./errors.ts";
import { MANIFEST_KINDS, mergeManifest } from "./manifest.ts";
import { listTree, readBlob, writeBlob, writeListing } from "./tree.ts";
import type { Entry, Listing } from "./tree.ts";

export interface GraderInput {
  project: ProjectGit;
  /** Full SHA of the base branch tip: the grader's guardrail files and manifest fields come from here. */
  base: string;
  /** Full SHA of the head to grade. */
  head: string;
  /** Extra globs from the caller. Added to the lists below, never instead of them. */
  projectGuardrails?: readonly string[];
  kitDir?: string;
}

export interface GraderTree {
  /** Root tree of the grader tree, written in engine.git. */
  tree: string;
  /** Paths where the grader tree differs from the head tree (changed, removed or added). Sorted. */
  changed: string[];
  /** Whether the head touches the grader: the grader tree is not the head tree. */
  touched: boolean;
}

const MAX_MANIFEST_BYTES = 1024 * 1024;
const REGULAR = new Set(["100644", "100755"]);
const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const same = (a: Entry | undefined, b: Entry | undefined): boolean => a?.mode === b?.mode && a?.oid === b?.oid;

async function readRegular(gitDir: string, e: Entry | undefined): Promise<Buffer | undefined> {
  return e !== undefined && REGULAR.has(e.mode) ? await readBlob(gitDir, e.oid, MAX_MANIFEST_BYTES) : undefined;
}

const PROJECT_GUARDRAILS = ".kiln/guardrail-paths";
const MAX_GUARDRAIL_LIST_BYTES = 64 * 1024;

/**
 * The project's own list: `.kiln/guardrail-paths` read from BASE (a head cannot widen or drop it), same format as
 * `kit/guardrail-paths`. It only adds to the kit list. A missing file is an empty list; anything that is not a
 * regular file there is an error, not an empty list.
 */
async function baseProjectGuardrails(gitDir: string, base: Listing): Promise<string[]> {
  const e = base.get(PROJECT_GUARDRAILS);
  if (e === undefined) return [];
  if (!REGULAR.has(e.mode)) throw new GraderError("invalid_path", `${PROJECT_GUARDRAILS} at base is not a regular file`);
  const text = (await readBlob(gitDir, e.oid, MAX_GUARDRAIL_LIST_BYTES)).toString("utf8");
  return text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
}

async function assemble(i: GraderInput): Promise<{ listing: Listing; changed: string[] }> {
  assertSha(i.base, "base sha");
  assertSha(i.head, "head sha");
  const gitDir = i.project.engineGit;
  const kit = i.kitDir ?? KIT_DIR;
  const fields = await loadManifestFields(kit);
  const [base, head] = [await listTree(gitDir, i.base), await listTree(gitDir, i.head)];
  const set = compileGlobSet([...(await loadGuardrailPaths(kit)), ...(await baseProjectGuardrails(gitDir, base)), ...(i.projectGuardrails ?? [])]);
  const out: Listing = new Map(head);

  for (const path of new Set([...head.keys(), ...base.keys()])) {
    const kind = MANIFEST_KINDS[baseName(path)];
    if (kind !== undefined) {
      const m = mergeManifest(kind, fields[baseName(path)] ?? [], await readRegular(gitDir, base.get(path)), await readRegular(gitDir, head.get(path)));
      if (m.use === "base") out.set(path, base.get(path)!);
      else if (m.use === "none") out.delete(path);
      else if (m.use === "bytes") out.set(path, { mode: head.get(path)?.mode ?? base.get(path)?.mode ?? "100644", oid: await writeBlob(gitDir, m.bytes) });
    } else if (matchGuardrail(set, path) !== undefined) {
      const b = base.get(path);
      if (b === undefined) out.delete(path);
      else out.set(path, b);
    }
  }
  const changed = [...new Set([...head.keys(), ...out.keys()])].filter((p) => !same(head.get(p), out.get(p))).sort();
  return { listing: out, changed };
}

/**
 * The grader tree of spec 2 (P10) and 7.3, built in `engine.git` with git plumbing only: nothing is checked out and
 * no code of the head runs. Start from the head tree; every path that matches a guardrail glob gets the base file,
 * or is deleted when base has none (a config file the branch added); manifests are merged per field (see mergeManifest).
 * Throws GraderError when the result cannot be a tree (a path that is a file in one place and a directory in another)
 * or a name is not valid UTF-8: never a pass.
 */
export async function buildGraderTree(i: GraderInput): Promise<GraderTree> {
  const { listing, changed } = await assemble(i);
  return { tree: await writeListing(i.project.engineGit, listing), changed, touched: changed.length > 0 };
}

/** Does the head change anything the grader owns, so that base and head must both be graded? Writes nothing. */
export async function touchesGuardrail(i: GraderInput): Promise<boolean> {
  return (await assemble(i)).changed.length > 0;
}

export interface GradedCommit {
  sha: string;
  ref: string;
  tree: string;
  changed: string[];
  touched: boolean;
}

const TASK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Build the grader tree, commit it as `refs/heads/kiln-grade/<task>/<head sha>` (child of head, fixed identity
 * and date, so the same inputs give the same commit) under the project lock, and publish it to `mirror.git`.
 */
export async function commitGraderTree(i: GraderInput & { task: string; baseBranch: string }): Promise<GradedCommit> {
  if (!TASK_RE.test(i.task) || i.task.endsWith(".lock") || i.task.includes("..")) throw new GraderError("invalid_task", "task id is not usable in a ref name");
  const ref = assertRefName(`refs/heads/kiln-grade/${i.task}/${i.head}`);
  const built = await buildGraderTree(i);
  const gitDir = i.project.engineGit;
  const date = "2000-01-01T00:00:00Z";
  const c = await runGit(
    ["-c", "user.name=kiln", "-c", "user.email=kiln@localhost", "commit-tree", built.tree, "-p", i.head, "-m", `grader tree for ${i.head}`],
    { gitDir, env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } },
  );
  const sha = assertSha(c.stdout.toString().trim());
  await withLock(i.project.lockPath, async () => {
    await runGit(["update-ref", ref, sha], { gitDir });
    await publish(i.project, { base: i.baseBranch });
  });
  return { sha, ref, ...built };
}
