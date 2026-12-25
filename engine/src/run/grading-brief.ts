import { linesOf, say, word } from "./clean.ts";
import type { CleanText } from "./clean.ts";
import { lastGraded } from "./facts.ts";
import type { RunDeps } from "./types.ts";

const WHICH = {
  base: say`The base version failed: your code does not get past the checks that the base branch already has. Fix the code.`,
  branch: say`The base version passed, but the version of the grader in YOUR branch failed on your code (a check or configuration you changed is stricter than the code). Fix the code, or undo the change to the grader.`,
  both: say`Both versions failed: your code does not get past the checks of the base branch, and your own version of the grader fails too. Fix the code.`,
};

/**
 * What the next agent run is told about a failed verify, in the engine's own fixed words (spec 2, P10): which version of the grader failed, and
 * that the grader is not to be changed to get green. Only a graded verdict of this task's base counts, and only when it is the newest and failed.
 */
export function gradingSection(d: Pick<RunDeps, "store" | "cfg">): CleanText | undefined {
  const last = lastGraded(d.store, d.cfg.task.task_id, d.cfg.baseSha);
  if (last === undefined || last.passed || last.grading.failed === "none") return undefined;
  return linesOf([
    say`## Which grader failed on your last head`, say``,
    say`The engine graded ${word(last.sha.slice(0, 8))} against the grader of the base branch${last.grading.touched ? say` and, because the head changes the grader, against the head's own version too` : say``}.`,
    WHICH[last.grading.failed],
    say`The grader (scripts/verify, everything under .kiln/, lint, test and type-check configuration, scripts in package.json) is read from the base branch. Do not change it to get green: such a change is thrown away for the base version, and the base version still refuses the code.`,
  ]);
}
