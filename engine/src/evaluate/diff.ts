import { GitError, assertSha, runGit } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { parseDiff } from "../context/diff-lines.ts";
import { wholeDiffProblems } from "../context/diff-whole.ts";
import type { GitSummaries } from "../context/diff-whole.ts";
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
/** `--unified` turns a summary into a patch, so the two summaries get every option of the diff except that one (the hunk size changes no file, count or mode). */
const SUMMARY_FORMAT = FORMAT.filter((o) => !o.startsWith("--unified"));

export type GitRunner = typeof runGit;

async function git(project: ProjectGit, args: readonly string[], limit: number, run: GitRunner): Promise<Buffer> {
  try {
    return (await run([...CONFIG, ...args], { gitDir: project.engineGit, maxOutputBytes: limit, timeoutMs: 120_000 })).stdout;
  } catch (e) {
    if (e instanceof GitError && e.code === "OUTPUT_LIMIT") throw new EvaluateFailure("diff_refused", `the diff is larger than ${limit - 1} bytes: it is refused, never shortened`);
    if (e instanceof GitError) throw new EvaluateFailure("diff_failed", `git ${String(args[0])} failed: ${e.code}`);
    throw e;
  }
}

/**
 * The diff the evaluator is given: plain `git diff` between two exact commits of engine.git, proven whole. Three commands
 * with identical options (the head comment of context/diff-whole.ts lists them) must each exit 0 and not be cut: the diff,
 * `--numstat -z` and `--raw -z --no-abbrev`. Then `wholeDiffProblems` compares them. Any problem refuses the diff, it is
 * never shortened and never only logged. An empty diff while the two trees differ is refused too.
 *
 * One exception to "identical options" (context/diff-whole.ts says identical): the two summaries leave out `--unified=3`,
 * because `-U<n>` turns `--numstat` and `--raw` into patches. `--unified` only sets the size of hunks: it changes no file,
 * count or mode. Every other option is the same in all three commands. diff.test.ts pins that the summaries are not patches.
 */
export async function makeEvalDiff(project: ProjectGit, baseSha: string, headSha: string, maxBytes: number = MAX_EVAL_DIFF_BYTES, run: GitRunner = runGit): Promise<string> {
  assertSha(baseSha, "baseSha");
  assertSha(headSha, "headSha");
  const tail = [baseSha, headSha, "--"];
  const diffBytes = await git(project, ["diff", ...FORMAT, ...tail], maxBytes + 1, run);
  if (diffBytes.length > maxBytes) throw new EvaluateFailure("diff_refused", `the diff is larger than ${maxBytes} bytes`);
  const summaryLimit = 64 * 1024 * 1024;
  const numstat = await git(project, ["diff", "--numstat", "-z", ...SUMMARY_FORMAT, ...tail], summaryLimit, run);
  const raw = await git(project, ["diff", "--raw", "-z", "--no-abbrev", ...SUMMARY_FORMAT, ...tail], summaryLimit, run);
  const trees = (await git(project, ["rev-parse", `${baseSha}^{tree}`, `${headSha}^{tree}`], 4096, run)).toString("utf8").trim().split("\n");
  const diff = diffBytes.toString("utf8");
  assertWholeDiff(diff, { numstat, raw }, trees);
  return diff;
}

/** The checks on a diff text, apart from git: `summaries` are the bytes of `--numstat -z` and `--raw -z` for the same commits, `trees` the two tree ids. */
export function assertWholeDiff(diff: string, summaries: GitSummaries, trees: readonly string[]): void {
  const parsed = parseDiff(diff);
  if (parsed.problem !== undefined) throw new EvaluateFailure("diff_refused", `the diff is not whole git diff text: ${parsed.problem}`);
  const problems = wholeDiffProblems(diff, summaries);
  if (problems.length > 0) throw new EvaluateFailure("diff_refused", `the diff is not whole: ${problems.slice(0, 3).join("; ")}`);
  if (diff === "" && (trees.length !== 2 || trees[0] !== trees[1])) throw new EvaluateFailure("diff_refused", "the diff is empty but the two trees differ");
}
