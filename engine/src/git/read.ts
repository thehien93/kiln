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
    [...DIFF_PINS, ATTR_SOURCE, "diff", "--name-only", "-z", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", from, to, "--"],
    { gitDir },
  );
  return r.stdout.toString("utf8").split("\0").filter((p) => p !== "");
}

// The empty tree: attributes are read from it instead of from HEAD, because a
// bare repo reads `.gitattributes` from the HEAD tree, which is PR-controlled
// (`-diff`, `binary` or a diff driver there would change what gets compared).
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const ATTR_SOURCE = `--attr-source=${EMPTY_TREE}`;

// Config that changes diff text or its default format, pinned to git's defaults
// so the output is the same under any config and any git version we support.
export const DIFF_PINS: readonly string[] = [
  "diff.noprefix=false", "diff.mnemonicPrefix=false", "diff.srcPrefix=a/", "diff.dstPrefix=b/",
  "diff.suppressBlankEmpty=false", "diff.renames=true", "diff.context=3", "diff.interHunkContext=0",
  "diff.algorithm=myers", "diff.indentHeuristic=true", "diff.ignoreSubmodules=none",
  "diff.submodule=short", "diff.relative=false", "core.quotePath=true",
  "color.ui=false", "color.diff=false",
].flatMap((kv) => ["-c", kv]);

const PATCH_ID_RE = /^([0-9a-f]{40}) /;

/**
 * Spec 4.6 step 5: `git diff --binary --full-index --no-ext-diff --no-textconv
 * <base> <head> | git patch-id --verbatim`, run in the engine repo, plus only
 * what makes it config- and HEAD-independent: `--no-color`, pinned diff
 * defaults and attributes read from the empty tree. Returns null for an empty
 * diff, where git prints no id.
 */
export async function patchId(
  gitDir: string, base: string, head: string, opts: { maxDiffBytes?: number; timeoutMs?: number } = {},
): Promise<string | null> {
  assertSha(base, "base sha");
  assertSha(head, "head sha");
  const diff = await runGit(
    [
      ...DIFF_PINS, ATTR_SOURCE,
      "diff", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv", base, head, "--",
    ],
    { gitDir, maxOutputBytes: opts.maxDiffBytes ?? 256 * 1024 * 1024, ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) },
  );
  if (diff.stdout.length === 0) return null;
  let id;
  try {
    id = await runGit([ATTR_SOURCE, "patch-id", "--verbatim"], { gitDir, input: diff.stdout, ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) });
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
