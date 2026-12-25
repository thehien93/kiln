import { compileGlobSet, loadGuardrailPaths, loadManifestFields, matchGuardrail, KIT_DIR } from "../guardrails/index.ts";
import type { GlobSet } from "../guardrails/index.ts";
import { assertRefName, assertSha, publish, runGit, withLock } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { GraderError, toGraderError } from "./errors.ts";
import { MANIFEST_KINDS, manifestRule, mergeManifest } from "./manifest.ts";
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
  /**
   * Whether the head touches the grader: the grader tree is not the head tree. This is also true when only the BASE moved (a guardrail file
   * changed on base after the branch left it): the head's old copy differs from base's. That is the safe side: the head is graded with both
   * versions, and the risk tier of spec 4.5 reads it as a touch.
   */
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
export async function baseProjectGuardrails(gitDir: string, base: Listing): Promise<string[]> {
  const e = base.get(PROJECT_GUARDRAILS);
  if (e === undefined) return [];
  if (!REGULAR.has(e.mode)) throw new GraderError("invalid_guardrail_list", `${PROJECT_GUARDRAILS} at base is not a regular file`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(await readBlob(gitDir, e.oid, MAX_GUARDRAIL_LIST_BYTES));
  } catch (err) {
    if (err instanceof TypeError) throw new GraderError("invalid_guardrail_list", `${PROJECT_GUARDRAILS} at base is not valid UTF-8`);
    throw err;
  }
  return text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
}

function compileList(globs: readonly string[], code: "invalid_guardrail_list" | "invalid_input"): GlobSet {
  try {
    return compileGlobSet(globs);
  } catch (err) {
    throw toGraderError(err, code);
  }
}

/**
 * The one glob entry that does not stop a manifest's per-field merge: the kit's `pnpm-workspace.yaml` (spec 7.3).
 * It is keyed by this exact string (L40). Any other glob that names a manifest (`package.json`, `composer.json`,
 * `**\/package.json`, a case variant) guards the file whole from base.
 */
const MERGE_EXCEPTION_GLOB = "pnpm-workspace.yaml";

/**
 * Unicode form (L41): a name in NFC and the same name in NFD are one file on some filesystems (macOS), so a path is
 * guarded when it matches in its raw form, its NFC form or its NFD form.
 * Both sides need all forms, not only one: the glob matcher counts code points, so `?` and `[..]` see `\u00e9`
 * as one character in NFC and `e` + `\u0301` as two in NFD. `caf?` matches only the NFC path, `cafe?` only the
 * NFD path, `caf[e\u0301]` only an NFC path through the glob's NFC form, and `caf[\u00e9]?` only an NFD path
 * through the glob's NFD form. Each form is pinned by a test in grader.test.ts.
 */
const pathForms = (p: string): string[] => [p, p.normalize("NFC"), p.normalize("NFD")];
const globForms = (g: string): string[] => [g, g.normalize("NFC"), g.normalize("NFD")];

function compileUnicodeForms(globs: readonly string[]): GlobSet {
  return compileGlobSet([...new Set(globs.flatMap(globForms))]);
}

/** A path the glob matcher refuses (a backslash, `~`, `..`) is never read as unguarded. */
function guardedBy(set: GlobSet, path: string): string | undefined {
  try {
    for (const form of pathForms(path)) {
      const hit = matchGuardrail(set, form);
      if (hit !== undefined) return hit;
    }
    return undefined;
  } catch (err) {
    throw toGraderError(err, "invalid_path");
  }
}

async function loadKit(kit: string): Promise<{ globs: readonly string[]; fields: Awaited<ReturnType<typeof loadManifestFields>> }> {
  try {
    return { globs: await loadGuardrailPaths(kit), fields: await loadManifestFields(kit) };
  } catch (err) {
    const mapped = toGraderError(err, "kit_config");
    if (mapped instanceof GraderError) throw mapped;
    throw new GraderError("kit_config", "the kit's guardrail files cannot be read");
  }
}

async function assemble(i: GraderInput): Promise<{ listing: Listing; changed: string[] }> {
  assertSha(i.base, "base sha");
  assertSha(i.head, "head sha");
  const gitDir = i.project.engineGit;
  const { globs: kitGlobs, fields } = await loadKit(i.kitDir ?? KIT_DIR);
  const [base, head] = [await listTree(gitDir, i.base), await listTree(gitDir, i.head)];
  const projectGlobs = await baseProjectGuardrails(gitDir, base);
  compileList(projectGlobs, "invalid_guardrail_list");
  compileList(i.projectGuardrails ?? [], "invalid_input");
  const all = [...kitGlobs, ...projectGlobs, ...(i.projectGuardrails ?? [])];
  const set = compileUnicodeForms(all);
  const withoutOwn = compileUnicodeForms(all.filter((g) => g !== MERGE_EXCEPTION_GLOB));
  const out: Listing = new Map(head);

  const takeBase = (path: string): void => {
    const b = base.get(path);
    if (b === undefined) out.delete(path);
    else out.set(path, b);
  };
  for (const path of new Set([...head.keys(), ...base.keys()])) {
    const name = baseName(path);
    const rule = manifestRule(name);
    const baseEntry = base.get(path);
    if (rule === "merge" && baseEntry !== undefined && !REGULAR.has(baseEntry.mode)) {
      // Base has a symlink here: it cannot be split, so base's entry is kept whole with its mode (L35).
      takeBase(path);
    } else if (rule === "merge" && guardedBy(withoutOwn, path) === undefined) {
      const m = mergeManifest(MANIFEST_KINDS[name]!, fields[name] ?? [], await readRegular(gitDir, base.get(path)), await readRegular(gitDir, head.get(path)));
      if (m.use === "base") out.set(path, base.get(path)!);
      else if (m.use === "none") out.delete(path);
      else if (m.use === "bytes") out.set(path, { mode: head.get(path)?.mode ?? base.get(path)?.mode ?? "100644", oid: await writeBlob(gitDir, m.bytes) });
    } else if (rule === "base-whole" || rule === "merge" || guardedBy(set, path) !== undefined) {
      takeBase(path);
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
  try {
    const { listing, changed } = await assemble(i);
    return { tree: await writeListing(i.project.engineGit, listing), changed, touched: changed.length > 0 };
  } catch (e) {
    throw toGraderError(e);
  }
}

/** Does the head change anything the grader owns, so that base and head must both be graded? Writes nothing. */
export async function touchesGuardrail(i: GraderInput): Promise<boolean> {
  try {
    return (await assemble(i)).changed.length > 0;
  } catch (e) {
    throw toGraderError(e);
  }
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
  try {
    return await commitInner(i);
  } catch (e) {
    throw toGraderError(e);
  }
}

async function commitInner(i: GraderInput & { task: string; baseBranch: string }): Promise<GradedCommit> {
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
