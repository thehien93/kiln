import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { GitError } from "./errors.ts";
import { withLock } from "./lock.ts";
import { runGit } from "./run.ts";
import {
  assertAbsoluteDir, assertBaseBranch, assertRefName, assertRemoteUrl, assertSha,
} from "./validate.ts";

export interface ProjectGit {
  dir: string;
  engineGit: string;
  mirrorGit: string;
  lockPath: string;
}

// What `git init --bare` writes. Anything else in a repo's own config (url
// rewrites, filters, includes, ssh commands...) means the repo was tampered with.
const ALLOWED_CONFIG = new Set([
  "core.repositoryformatversion", "core.filemode", "core.bare", "core.logallrefupdates",
  "core.ignorecase", "core.precomposeunicode", "core.symlinks",
]);

function layout(dir: string): ProjectGit {
  assertAbsoluteDir(dir, "project dir");
  return {
    dir,
    engineGit: join(dir, "engine.git"),
    mirrorGit: join(dir, "mirror.git"),
    lockPath: join(dir, "git-lock.sqlite"),
  };
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Refuse a bare repo whose own config could redirect or run anything. */
export async function verifyRepo(gitDir: string): Promise<void> {
  const bare = (await runGit(["rev-parse", "--is-bare-repository"], { gitDir })).stdout.toString().trim();
  if (bare !== "true") throw new GitError("REPO_UNSAFE", "not a bare repository");
  const list = await runGit(["config", "--local", "--list", "-z"], { gitDir });
  for (const entry of list.stdout.toString("utf8").split("\0")) {
    if (entry === "") continue;
    const key = entry.split("\n")[0]!.toLowerCase();
    if (!ALLOWED_CONFIG.has(key)) {
      throw new GitError("REPO_UNSAFE", `unexpected config key in repo: ${key.slice(0, 80)}`);
    }
  }
}

async function initBare(gitDir: string): Promise<void> {
  if (await isDir(gitDir)) {
    await verifyRepo(gitDir);
    return;
  }
  // Empty --template: no hooks or info/ files copied in from any template dir.
  await runGit(["init", "--bare", "--quiet", "--template=", "--initial-branch=main", gitDir], { cwd: join(gitDir, "..") });
  await verifyRepo(gitDir);
}

/** Create `engine.git` and `mirror.git` under `dir` (idempotent). */
export async function createProjectRepos(dir: string): Promise<ProjectGit> {
  const project = layout(dir);
  await mkdir(dir, { recursive: true });
  await withLock(project.lockPath, async () => {
    await initBare(project.engineGit);
    await initBare(project.mirrorGit);
  });
  return project;
}

/** Open existing repos, refusing any whose config is not what we wrote. */
export async function openProjectRepos(dir: string): Promise<ProjectGit> {
  const project = layout(dir);
  for (const gitDir of [project.engineGit, project.mirrorGit]) {
    if (!(await isDir(gitDir))) throw new GitError("REPO_UNSAFE", "project repo is missing");
    await verifyRepo(gitDir);
  }
  return project;
}

export interface FetchBaseOptions {
  url: string;
  base: string;
  /** Per-call env, e.g. the token a private remote needs. Never shown in errors. */
  env?: Readonly<Record<string, string>>;
}

/** Fetch the base branch from a remote into `engine.git` and return its SHA. */
export async function fetchBase(project: ProjectGit, opts: FetchBaseOptions): Promise<string> {
  const url = assertRemoteUrl(opts.url);
  const base = assertBaseBranch(opts.base);
  return await withLock(project.lockPath, async () => {
    const ref = `refs/heads/${base}`;
    await runGit(
      ["fetch", "--quiet", "--force", "--no-tags", "--no-recurse-submodules", "--", url, `+${ref}:${ref}`],
      { gitDir: project.engineGit, ...(opts.env ? { env: opts.env } : {}) },
    );
    return await resolveCommit(project.engineGit, ref);
  });
}

/**
 * Publish to `mirror.git` with the refspecs of spec 7.4 rule 5, as a fetch
 * run from the mirror side so nothing in the engine repo needs to push.
 */
export async function publish(project: ProjectGit, opts: { base: string }): Promise<void> {
  const base = assertBaseBranch(opts.base);
  await withLock(project.lockPath, async () => {
    await runGit(
      [
        // --prune drops kiln/* and kiln-grade/* refs deleted in engine.git; the base
        // refspec is exact, so nothing else in the mirror can be pruned.
        "fetch", "--quiet", "--force", "--prune", "--no-tags", "--no-recurse-submodules", "--",
        project.engineGit,
        "+refs/heads/kiln/*:refs/heads/kiln/*",
        "+refs/heads/kiln-grade/*:refs/heads/kiln-grade/*",
        `+refs/heads/${base}:refs/heads/${base}`,
      ],
      { gitDir: project.mirrorGit },
    );
  });
}

/** True when `sha` names a commit in the repo. */
export async function hasCommit(gitDir: string, sha: string): Promise<boolean> {
  assertSha(sha);
  // `--verify --quiet` exits 1 with no output when the object is absent.
  const r = await runGit(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], { gitDir, okExitCodes: [1] });
  return r.exitCode === 0;
}

/** True when some branch in the repo contains `sha`. */
export async function isReachable(gitDir: string, sha: string): Promise<boolean> {
  assertSha(sha);
  if (!(await hasCommit(gitDir, sha))) return false;
  const r = await runGit(["for-each-ref", "--contains", sha, "--count=1", "--format=%(refname)", "refs/heads/"], { gitDir });
  return r.stdout.length > 0;
}

/**
 * Before a workspace or evaluator checkout uses `sha`, make sure the mirror
 * can serve it: the commit exists and a branch there reaches it (an
 * unreachable object is not fetchable). Publish again if not; fail if still not.
 */
export async function ensureInMirror(project: ProjectGit, sha: string, opts: { base: string }): Promise<void> {
  assertSha(sha);
  if (await isReachable(project.mirrorGit, sha)) return;
  await publish(project, opts);
  if (!(await isReachable(project.mirrorGit, sha))) {
    throw new GitError("SHA_MISSING", `commit ${sha} is not reachable from a branch in the mirror after publishing`);
  }
}

/** Resolve a full SHA or a full ref name (`refs/...`) to a commit SHA. */
export async function resolveCommit(gitDir: string, ref: string): Promise<string> {
  if (!/^[0-9a-f]{40}$/.test(ref)) {
    assertRefName(ref);
    if (!ref.startsWith("refs/")) throw new GitError("INVALID_ARGUMENT", "invalid ref: expected a full ref name");
  }
  const out = await runGit(["rev-parse", "--verify", `${ref}^{commit}`], { gitDir });
  return assertSha(out.stdout.toString().trim());
}
