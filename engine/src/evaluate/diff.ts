import { GitError, assertSha, runGit } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { parseDiff } from "../context/diff-lines.ts";
import { keyOf, pathToken } from "../context/diff-paths.ts";
import { EvaluateFailure } from "./errors.ts";

/** The brief refuses a diff over 8 MiB (eval-brief.ts MAX_DIFF_BYTES); this stops git at the same size plus one byte, so a cut diff is never passed on. */
export const MAX_EVAL_DIFF_BYTES = 8 * 1024 * 1024;

/**
 * Format fixed on the command line, so that no config (the global one, the repo's own, `diff.noprefix`,
 * `diff.submodule=log`, an external diff, a textconv driver, colour) can change what the parser sees.
 * No `--binary` (its data lines cannot be checked) and no `-B` (break rewrites).
 */
const FORMAT = [
  "--src-prefix=a/", "--dst-prefix=b/", "--no-ext-diff", "--no-textconv", "--no-color", "--submodule=short", "--find-renames=50%",
  "--diff-algorithm=myers", "--unified=3", "--ignore-submodules=none", "--no-relative", "--no-indent-heuristic",
] as const;
const CONFIG = ["-c", "core.quotePath=true", "-c", "diff.renames=true", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "diff.submodule=short", "-c", "color.diff=false", "-c", "diff.algorithm=myers"] as const;

/** The git runner; tests inject another to hand makeEvalDiff a cut diff, which honest git never produces. */
export type GitRunner = typeof runGit;

async function git(project: ProjectGit, args: readonly string[], limit: number, run: GitRunner): Promise<string> {
  try {
    return (await run([...CONFIG, ...args], { gitDir: project.engineGit, maxOutputBytes: limit, timeoutMs: 120_000 })).stdout.toString("utf8");
  } catch (e) {
    if (e instanceof GitError && e.code === "OUTPUT_LIMIT") throw new EvaluateFailure("diff_refused", `the diff is larger than ${limit - 1} bytes: it is refused, never shortened`);
    if (e instanceof GitError) throw new EvaluateFailure("diff_failed", `git ${String(args[0])} failed: ${e.code}`);
    throw e;
  }
}

/**
 * The diff the evaluator is given: plain `git diff` between two exact commits of engine.git, checked to be whole.
 * Refuses (never shortens) when git fails, a limit is reached, the text is not git diff text, its files are not
 * exactly the files `git diff --name-only` lists for the same commits (a cut after `rename to`, between two hunks
 * or between two sections cannot be seen in the text alone), or it is empty while the two trees differ.
 */
export async function makeEvalDiff(project: ProjectGit, baseSha: string, headSha: string, maxBytes: number = MAX_EVAL_DIFF_BYTES, run: GitRunner = runGit): Promise<string> {
  assertSha(baseSha, "baseSha");
  assertSha(headSha, "headSha");
  const diff = await git(project, ["diff", ...FORMAT, baseSha, headSha, "--"], maxBytes + 1, run);
  if (Buffer.byteLength(diff) > maxBytes) throw new EvaluateFailure("diff_refused", `the diff is larger than ${maxBytes} bytes`);
  const names = (await git(project, ["diff", "--name-only", "-z", "--find-renames=50%", "--ignore-submodules=none", baseSha, headSha, "--"], 64 * 1024 * 1024, run))
    .split("\0").filter((n) => n !== "").map((n) => keyOf(Buffer.from(n, "utf8")));
  const trees = (await git(project, ["rev-parse", `${baseSha}^{tree}`, `${headSha}^{tree}`], 4096, run)).trim().split("\n");
  assertWholeDiff(diff, names, trees);
  return diff;
}

/** The checks on a diff text, apart from git: `names` are the raw names (`keyOf`, one character per byte) git lists for the same commits, `trees` the two tree ids. */
export function assertWholeDiff(diff: string, names: readonly string[], trees: readonly string[]): void {
  const parsed = parseDiff(diff);
  if (parsed.problem !== undefined) throw new EvaluateFailure("diff_refused", `the diff is not whole git diff text: ${parsed.problem}`);
  // A type change (file to symlink or gitlink and back) prints two sections for one name, so names are compared as sets.
  // Until PR #106's wholeDiffProblems (numstat and raw) is on main this cannot tell a dropped second section from a whole diff.
  const got = [...new Set(parsed.sections.map((s) => keyOf(pathToken(s.file.startsWith('"') ? s.file : s.file.replace(/[\u0000-\u001f"\\]/g, "?")) ?? Buffer.from(s.file))))].sort();
  const uniqueNames = [...new Set(names)];
  if (uniqueNames.length !== got.length || uniqueNames.sort().some((n, i) => n !== got[i])) {
    throw new EvaluateFailure("diff_refused", `the diff shows ${got.length} files but git lists ${uniqueNames.length} changed files for the same commits`);
  }
  if (diff === "" && (trees.length !== 2 || trees[0] !== trees[1])) throw new EvaluateFailure("diff_refused", "the diff is empty but the two trees differ");
}
