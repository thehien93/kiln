import { GitError, assertAbsoluteDir, assertBranchName, assertSha, ensureInMirror } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { checkTimeoutMs } from "../workspace/docker-cli.ts";
import { TransferError } from "./errors.ts";
import { brief, execOn, gitCmd, gitCmdBare } from "./runner.ts";
import type { Runner } from "./runner.ts";

export interface CloneOptions {
  /** The commit to check out, exactly. */
  sha: string;
  /** Base branch of the project: the mirror is published again from it when it lacks `sha`. */
  base: string;
  /** Check out this branch at `sha` instead of a detached HEAD. */
  branch?: string;
  /** The workspace root, which is the root of the slot's volume. Default /work. */
  workDir?: string;
  /** The read-only mirror inside the container. Default /mirror.git. */
  mirrorDir?: string;
  /**
   * What to do when the workspace already holds something (a retry after a crash). "refuse" (default) throws
   * WORKSPACE_NOT_EMPTY and touches nothing. "wipe" removes every entry first (without following symlinks)
   * and then clones: the result is never a mix of two states.
   */
  onNonEmpty?: "refuse" | "wipe";
  timeoutMs?: number;
}

export interface WorkspaceHead {
  sha: string;
  /** Short branch name, or null for a detached checkout. */
  branch: string | null;
}

const TIMEOUT_MS = 10 * 60_000;
// What `git clone` writes into a fresh repo's config. Anything else (filter, include, core.worktree, url
// rewrites, hooks, fsmonitor...) is refused.
const ALLOWED_CONFIG = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)$/,
  /^remote\.origin\.(url|fetch|tagopt)$/,
  /^branch\.[A-Za-z0-9._/-]+\.(remote|merge)$/,
];

const fail = (why: string): TransferError => new TransferError("CLONE_VERIFY_FAILED", `workspace check failed: ${why}`);

async function isEmpty(runner: Runner, dir: string, timeoutMs: number): Promise<boolean> {
  // The script is a constant; the directory is a positional parameter, never part of the script text.
  const r = await execOn(runner, { args: ["sh", "-c", '[ -z "$(ls -A -- "$1" | head -c 1)" ]', "sh", dir] }, timeoutMs);
  return r.exitCode === 0;
}

/**
 * Clone the workspace from the read-only mirror and check out exactly `sha` (spec 7.4 rules 1 and 3).
 *
 * Runs inside the runner: `git clone --no-local --no-checkout --template=` into the (empty) workspace root,
 * then a checkout with an explicit git dir and work tree. No hook runs (core.hooksPath), no fsmonitor, no
 * submodule is fetched, and the only config in the new repo is what clone wrote. Then {@link verifyWorkspace}
 * re-reads the result with every override on the command line, so nothing in the new repo's own config or
 * attributes can change the answer.
 */
export async function cloneWorkspace(project: ProjectGit, runner: Runner, opts: CloneOptions): Promise<WorkspaceHead> {
  const sha = assertSha(opts.sha, "sha");
  const workDir = assertAbsoluteDir(opts.workDir ?? "/work", "workDir");
  const mirrorDir = assertAbsoluteDir(opts.mirrorDir ?? "/mirror.git", "mirrorDir");
  const branch = opts.branch === undefined ? null : assertBranchName(opts.branch);
  const timeoutMs = checkTimeoutMs(opts.timeoutMs ?? TIMEOUT_MS, "clone timeoutMs");

  try {
    await ensureInMirror(project, sha, { base: opts.base });
  } catch (e) {
    if (e instanceof GitError && e.code === "SHA_MISSING") throw new TransferError("SHA_NOT_IN_MIRROR", e.message);
    if (e instanceof GitError && e.code !== "INVALID_ARGUMENT") throw new TransferError("ENGINE_GIT_FAILED", `${e.code}: ${e.message.slice(0, 300)}`);
    throw e;
  }

  if (!(await isEmpty(runner, workDir, timeoutMs))) {
    if (opts.onNonEmpty !== "wipe") throw new TransferError("WORKSPACE_NOT_EMPTY", `${workDir} is not empty; destroy the slot or clone with onNonEmpty "wipe"`);
    await execOn(runner, { args: ["find", workDir, "-mindepth", "1", "-maxdepth", "1", "-exec", "rm", "-rf", "--", "{}", "+"] }, timeoutMs);
    if (!(await isEmpty(runner, workDir, timeoutMs))) throw new TransferError("CLONE_FAILED", `${workDir} could not be emptied`);
  }

  const clone = await execOn(runner, {
    args: gitCmdBare(["clone", "--quiet", "--no-local", "--no-checkout", "--no-tags", "--template=", "--", mirrorDir, workDir]),
  }, timeoutMs);
  if (clone.exitCode !== 0) throw new TransferError("CLONE_FAILED", `git clone failed: ${brief(clone.stderr)}`);
  await checkConfig(runner, workDir, timeoutMs);

  const have = await execOn(runner, { args: gitCmd(workDir, ["cat-file", "-e", `${sha}^{commit}`]) }, timeoutMs);
  if (have.exitCode !== 0) throw new TransferError("SHA_NOT_IN_MIRROR", `commit ${sha} is not in the cloned mirror`);
  const co = await execOn(runner, {
    args: gitCmd(workDir, branch === null ? ["checkout", "--quiet", "--detach", sha] : ["checkout", "--quiet", "-B", branch, sha]),
  }, timeoutMs);
  if (co.exitCode !== 0) throw new TransferError("CLONE_FAILED", `git checkout failed: ${brief(co.stderr)}`);

  await verifyWorkspace(runner, { sha, branch, workDir, timeoutMs });
  return { sha, branch };
}

async function checkConfig(runner: Runner, workDir: string, timeoutMs: number): Promise<void> {
  const r = await execOn(runner, { args: gitCmd(workDir, ["config", "--local", "--list", "-z"]), maxOutputBytes: 256 * 1024 }, timeoutMs);
  if (r.truncated || r.exitCode !== 0) throw fail("the repo config cannot be read");
  for (const entry of r.stdout.toString("utf8").split("\0")) {
    if (entry === "") continue;
    const key = (entry.split("\n")[0] ?? "").toLowerCase();
    if (!ALLOWED_CONFIG.some((re) => re.test(key))) throw fail(`unexpected config key ${key.slice(0, 60)}`);
  }
}

/**
 * Check that the workspace is a real `.git` directory at exactly `sha` with a tree that matches it, using
 * only command-line overrides (never the repo's config). It proves the CHECKOUT after a clone. It does not
 * prove that a workspace an agent has used is safe: ignored files, `info/exclude`, `skip-worktree` and
 * `assume-unchanged` bits, an edited index and files outside the tree all hide from `git status`. For a
 * reused workspace the engine rebuilds it (`cloneWorkspace` with `onNonEmpty: "wipe"`) or runs the scan
 * that does not use git (spec 7.4 rule 2e). Do not take a clean `git status` as that proof.
 */
export async function verifyWorkspace(
  runner: Runner, opts: { sha: string; branch: string | null; workDir?: string; timeoutMs?: number },
): Promise<void> {
  const workDir = assertAbsoluteDir(opts.workDir ?? "/work", "workDir");
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const gitDir = `${workDir}/.git`;
  const dir = await execOn(runner, { args: ["test", "-d", gitDir] }, timeoutMs);
  const link = await execOn(runner, { args: ["test", "-L", gitDir] }, timeoutMs);
  if (dir.exitCode !== 0 || link.exitCode === 0) throw fail(".git is not a real directory");
  await checkConfig(runner, workDir, timeoutMs);

  const head = await execOn(runner, { args: gitCmd(workDir, ["rev-parse", "--verify", "HEAD^{commit}"]) }, timeoutMs);
  if (head.exitCode !== 0 || head.stdout.toString("utf8").trim() !== opts.sha) throw fail("HEAD is not the assigned commit");
  const sym = await execOn(runner, { args: gitCmd(workDir, ["symbolic-ref", "-q", "HEAD"]) }, timeoutMs);
  const want = opts.branch === null ? "" : `refs/heads/${opts.branch}`;
  const got = sym.exitCode === 0 ? sym.stdout.toString("utf8").trim() : "";
  if (got !== want) throw fail("HEAD is not on the expected branch");

  const st = await execOn(runner, {
    args: gitCmd(workDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]),
    maxOutputBytes: 1024 * 1024,
  }, timeoutMs);
  if (st.exitCode !== 0 || st.truncated || st.stdout.length > 0) throw fail("the working tree does not match the commit");
}
