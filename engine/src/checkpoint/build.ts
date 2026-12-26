import { assertAbsoluteDir, assertSha } from "../git/index.ts";
import { TransferError, brief, execOn } from "../transfer/index.ts";
import type { ExecFn, Runner } from "../transfer/index.ts";
import { CheckpointError } from "./errors.ts";
import { dropNewOutput, isOutputPath, outputPrefixes, summariseOmitted } from "./output-paths.ts";
import type { Omitted } from "./output-paths.ts";
import { assertRestored, parseLsFiles, parseLsTree, parseRawDiff, planRestore } from "./restore.ts";
import type { RestoreAction } from "./restore.ts";

export interface BuildPaths {
  /** The workspace root (the slot volume). */
  workDir: string;
  /** Fresh git directory root; its repository is `<scratchDir>/.git`. Must be on the runner's tmpfs, never inside workDir. */
  scratchDir: string;
  /** Read-only mirror; its objects are borrowed through `objects/info/alternates`, never copied. */
  mirrorDir: string;
}

export const DEFAULT_PATHS: Readonly<BuildPaths> = { workDir: "/work", scratchDir: "/tmp/kiln-checkpoint", mirrorDir: "/mirror.git" };

export interface Identity {
  name: string;
  email: string;
}

export interface BuildLimits {
  timeoutMs: number;
  /** Largest single file in the workspace. Checked before `git add`, so a huge file is a policy error and not a full tmpfs. */
  maxFileBytes: number;
  /** Largest listing of the index or the parent tree. */
  maxListingBytes: number;
}

export const DEFAULT_BUILD_LIMITS: Readonly<BuildLimits> = { timeoutMs: 10 * 60_000, maxFileBytes: 48 * 1024 * 1024, maxListingBytes: 64 * 1024 * 1024 };

export interface BuildRequest {
  assignedSha: string;
  /** Ref in the fresh repo that the bundle will carry, e.g. `refs/heads/kiln/T-1`. */
  ref: string;
  message: string;
  identity: Identity;
  /** Unix seconds, from the injected clock. */
  when: number;
  /**
   * `workspace.writable_paths` of the project file AT THE BASE (never read from the agent's work tree). New files under them are not
   * committed, whatever the repository's ignore files say; files the parent tracks there are committed as any other. Required: a
   * caller that forgets it would commit test output.
   */
  outputPaths: readonly string[];
  paths?: Partial<BuildPaths>;
  limits?: Partial<BuildLimits>;
}

export interface BuiltCommit {
  commit: string;
  tree: string;
  parentTree: string;
  restores: RestoreAction[];
  /** Paths that differ from the parent after the restore (latin1 decoded). */
  changed: string[];
  /** New files under the output paths that were left out, with a bounded, cleaned list. */
  omitted: Omitted;
}

// Applied with -c: they outrank anything in a config file. The fresh repo has no config of its own beyond what init wrote.
const CONFIG: readonly string[] = [
  "core.hooksPath=/dev/null", "core.fsmonitor=false", "core.attributesFile=/dev/null", "core.excludesFile=/dev/null",
  "core.autocrlf=false", "core.safecrlf=false", "core.filemode=true", "core.symlinks=true", "core.useReplaceRefs=false",
  "core.untrackedCache=false", "core.sparseCheckout=false", "core.splitIndex=false", "index.sparse=false",
  "submodule.recurse=false", "protocol.ext.allow=never", "credential.helper=", "gc.auto=0", "maintenance.auto=false",
  "commit.gpgsign=false", "advice.addEmbeddedRepo=false",
];

// `info/attributes` outranks every .gitattributes in the tree. Line-ending attributes stay (they decide what a
// checked-out file looked like); everything that can run a program or recode content is switched off.
const ATTRIBUTES = "* -filter -ident -working-tree-encoding\n";

function gitArgs(p: BuildPaths, args: readonly string[]): string[] {
  const out = ["git", `--git-dir=${p.scratchDir}/.git`, `--work-tree=${p.workDir}`];
  for (const c of CONFIG) out.push("-c", c);
  return [...out, ...args];
}

export function resolvePaths(over?: Partial<BuildPaths>): BuildPaths {
  const p = { ...DEFAULT_PATHS, ...over };
  for (const [k, v] of Object.entries(p)) assertAbsoluteDir(v, k);
  return p;
}

type Run = (args: readonly string[], more?: { stdin?: Buffer | string; env?: Record<string, string>; max?: number }) => ReturnType<typeof execOn>;

function runner(r: Runner, p: BuildPaths, timeoutMs: number): Run {
  return (args, more = {}) => execOn(r, {
    args, cwd: p.workDir, timeoutMs, ...(more.stdin === undefined ? {} : { stdin: more.stdin }),
    ...(more.env === undefined ? {} : { env: more.env }), ...(more.max === undefined ? {} : { maxOutputBytes: more.max }),
  }, timeoutMs);
}

async function ok(run: Run, what: string, args: readonly string[], more?: Parameters<Run>[1]): Promise<Buffer> {
  const r = await run(args, more);
  if (r.truncated) throw new CheckpointError("TREE_LISTING_TOO_LARGE", `${what}: output over the limit`);
  if (r.exitCode !== 0) throw new CheckpointError("SCRATCH_FAILED", `${what} failed: ${brief(r.stderr)}`);
  return r.stdout;
}

/** Remove `*.lock` files (also symlinks named so) under a git dir; never follows a link and never leaves the dir. */
export async function removeStaleLocks(r: Runner, dir: string, timeoutMs: number): Promise<void> {
  const res = await execOn(r, { args: ["find", dir, "-name", "*.lock", "-not", "-type", "d", "-delete"] }, timeoutMs);
  // find exits non-zero when the directory is absent (a fresh scratch dir that was not made yet): nothing to remove.
  if (res.exitCode !== 0 && res.exitCode !== 1) throw new CheckpointError("SCRATCH_FAILED", `removing lock files failed: ${brief(res.stderr)}`);
}

type GitFn = (what: string, args: readonly string[], more?: Parameters<Run>[1]) => Promise<Buffer>;

/**
 * Size guard on exactly the files `git add -A` would read: untracked files that are not ignored, and tracked
 * files that differ from the parent. Ignored trees (node_modules, caches) do not count. Every exit code is
 * checked: a failed listing or measurement throws.
 */
async function assertSizes(run: Run, max: number, listing: { max: number }, git: GitFn, prefixes: readonly string[]): Promise<void> {
  const untracked = await git("ls-files others", ["ls-files", "-z", "--others", "--exclude-standard"], listing);
  const changed = await git("diff-files", ["diff-files", "--name-only", "-z", "--diff-filter=MT"], listing);
  // Untracked files under an output path are left out of the commit, so their size is not a reason to stop.
  const names = [...untracked.toString("latin1").split("\0").filter((n) => !isOutputPath(prefixes, n)), ...changed.toString("latin1").split("\0")].filter((n) => n !== "");
  if (names.length === 0) return;
  const stdin = Buffer.from(names.map((n) => `./${n}\0`).join(""), "latin1");
  if (!Number.isSafeInteger(max) || max < 0) throw new CheckpointError("BAD_REQUEST", "maxFileBytes must be a non-negative integer");
  // xargs appends the paths; the script puts them in front of find's expression.
  const r = await run(["xargs", "-0", "-r", "sh", "-c", `find "$@" -type f -size +${max}c -print -quit`, "sh"], { stdin });
  if (r.exitCode !== 0) throw new CheckpointError("SCRATCH_FAILED", `measuring file sizes failed: ${brief(r.stderr)}`);
  if (r.stdout.length > 0) throw new CheckpointError("WORKSPACE_TOO_LARGE", `the workspace holds a file to be committed over ${max} bytes`);
}

/**
 * Build the checkpoint commit in a fresh git directory inside the runner, never with the workspace's own `.git`
 * (the agent can change its config, index, refs and objects). The index starts from the assigned parent, `git add -A`
 * takes the work tree (the tree's `.gitignore` files apply, every attribute that could run a filter is off), the
 * instruction files are put back to the parent's version at the index level (H8a), and the commit is made with
 * `commit-tree`, which runs no hook. Every call starts by removing the scratch directory, so a repeat after a crash
 * (the tmpfs is gone with the container restart anyway) gives the same result.
 */
export async function buildCheckpoint(r: Runner, req: BuildRequest): Promise<BuiltCommit> {
  const p = resolvePaths(req.paths);
  const limits = { ...DEFAULT_BUILD_LIMITS, ...req.limits };
  const parent = assertSha(req.assignedSha, "assignedSha");
  const run = runner(r, p, limits.timeoutMs);
  const git = (what: string, args: readonly string[], more?: Parameters<Run>[1]): Promise<Buffer> => ok(run, what, gitArgs(p, args), more);
  const listing = { max: limits.maxListingBytes };

  await ok(run, "clean scratch", ["rm", "-rf", "--", p.scratchDir]);
  await ok(run, "init", ["git", "init", "--quiet", "--template=", "--", p.scratchDir]);
  await ok(run, "alternates", ["sh", "-c", 'mkdir -p "$1/.git/objects/info" "$1/.git/info" && printf "%s\\n" "$2/objects" > "$1/.git/objects/info/alternates" && printf "%s" "$3" > "$1/.git/info/attributes" && : > "$1/.git/info/exclude"', "sh", p.scratchDir, p.mirrorDir, ATTRIBUTES]);
  await removeStaleLocks(r, `${p.scratchDir}/.git`, limits.timeoutMs);
  const have = await run(gitArgs(p, ["cat-file", "-e", `${parent}^{commit}`]));
  if (have.exitCode !== 0) throw new TransferError("SHA_NOT_IN_MIRROR", `commit ${parent} is not in the mirror`);

  await git("read-tree", ["read-tree", parent]);
  const prefixes = outputPrefixes(req.outputPaths);
  await assertSizes(run, limits.maxFileBytes, listing, git, prefixes);
  const add = await run(gitArgs(p, ["add", "-A", "--", "."]));
  if (add.exitCode !== 0) throw new CheckpointError("WORKSPACE_ADD_FAILED", `git add failed: ${brief(add.stderr)}`);

  const index = parseLsFiles(await git("ls-files", ["ls-files", "-s", "-z", "--full-name"], listing));
  const parentEntries = parseLsTree(await git("ls-tree", ["ls-tree", "-r", "-z", "--full-tree", parent], listing));
  const { kept, dropped } = dropNewOutput(index, parentEntries, prefixes);
  if (dropped.length > 0) await git("update-index remove", ["update-index", "--force-remove", "-z", "--stdin"], { stdin: Buffer.from(dropped.map((d) => `${d}\0`).join(""), "latin1") });
  const plan = planRestore(kept, parentEntries);
  if (plan.actions.length > 0) await git("update-index", ["update-index", "--replace", "-z", "--index-info"], { stdin: plan.indexInfo });
  const changes = parseRawDiff(await git("diff-index", ["diff-index", "--cached", "--raw", "-z", "--no-renames", parent], listing));
  assertRestored(changes);

  const tree = (await git("write-tree", ["write-tree"])).toString("utf8").trim();
  const parentTree = (await git("parent tree", ["rev-parse", `${parent}^{tree}`])).toString("utf8").trim();
  const date = `${req.when} +0000`;
  const env = {
    GIT_AUTHOR_NAME: req.identity.name, GIT_AUTHOR_EMAIL: req.identity.email, GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: req.identity.name, GIT_COMMITTER_EMAIL: req.identity.email, GIT_COMMITTER_DATE: date,
  };
  const commit = (await git("commit-tree", ["commit-tree", tree, "-p", parent, "-F", "-"], { stdin: req.message, env })).toString("utf8").trim();
  await git("update-ref", ["update-ref", req.ref, commit]);
  return { commit, tree, parentTree, restores: plan.actions, changed: changes.map((c) => c.path), omitted: summariseOmitted(dropped) };
}

export type { ExecFn };
