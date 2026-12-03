import { GitError } from "./errors.ts";
import { runGit } from "./run.ts";
import { assertSha, assertTreePath } from "./validate.ts";

/** Contents of `path` at `sha`. Throws GIT_FAILED when the path or commit is missing. */
export async function readFileAt(
  gitDir: string, sha: string, path: string, opts: { maxBytes?: number } = {},
): Promise<Buffer> {
  assertSha(sha);
  assertTreePath(path);
  const r = await runGit(["cat-file", "blob", `${sha}:${path}`], {
    gitDir,
    ...(opts.maxBytes !== undefined ? { maxOutputBytes: opts.maxBytes } : {}),
  });
  return r.stdout;
}

/**
 * Paths that differ between two commits, renames reported as delete + add so
 * both sides are present. NUL separated, so any file name survives. Names are
 * decoded as UTF-8.
 */
export async function changedPaths(gitDir: string, from: string, to: string): Promise<string[]> {
  assertSha(from, "from sha");
  assertSha(to, "to sha");
  const r = await runGit(
    ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", from, to, "--"],
    { gitDir },
  );
  return r.stdout.toString("utf8").split("\0").filter((p) => p !== "");
}

const PATCH_ID_RE = /^([0-9a-f]{40}) /;

/**
 * Spec 4.6 step 5: `git diff --binary --full-index --no-ext-diff --no-textconv
 * <base> <head> | git patch-id --verbatim`, run in the engine repo. Returns
 * null for an empty diff, where git prints no id.
 */
export async function patchId(gitDir: string, base: string, head: string): Promise<string | null> {
  assertSha(base, "base sha");
  assertSha(head, "head sha");
  const diff = await runGit(
    [
      // Pin diff defaults so no config can change what gets hashed.
      "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "diff.renames=true",
      "-c", "diff.context=3", "-c", "diff.interHunkContext=0", "-c", "diff.algorithm=myers",
      "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", base, head, "--",
    ],
    { gitDir, maxOutputBytes: 256 * 1024 * 1024 },
  );
  if (diff.stdout.length === 0) return null;
  let id;
  try {
    id = await runGit(["patch-id", "--verbatim"], { gitDir, input: diff.stdout });
  } catch (e) {
    if (e instanceof GitError && e.code === "GIT_FAILED" && /verbatim/.test(e.stderr)) {
      throw new GitError("GIT_UNSUPPORTED", "this git does not support patch-id --verbatim", { stderr: e.stderr });
    }
    throw e;
  }
  const m = PATCH_ID_RE.exec(id.stdout.toString("utf8"));
  if (!m) throw new GitError("GIT_FAILED", "git patch-id printed no id for a non-empty diff");
  return m[1]!;
}
