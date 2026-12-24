import { TASK_ID_PATTERN } from "../contract/text.ts";
import { GitError } from "./errors.ts";
import { assertRefName } from "./validate.ts";

const PARTS_RE = /^([^#]+)#([^@]+)(?:@v([0-9]+))?$/;
// A key that itself ends in -v<number> would collide with the version suffix of another task (`app#142-v2` and `app#142@v2`).
const VERSION_LOOKALIKE_RE = /-v[0-9]+$/i;

function refuse(why: string): GitError {
  return new GitError("INVALID_ARGUMENT", `task branch: ${why}`);
}

/**
 * The one branch name of a task: `kiln/<project>-<key>` and `kiln/<project>-<key>-v<N>` from version 2 (spec 4.3,
 * except that `#` becomes `-` because `assertRefName` does not allow `#`). Used by the run module and by the PR module.
 *
 * Within one project two different task ids never get the same branch, because the only character changed is the
 * `#` and the key alphabet has no other. Refused, with a GitError INVALID_ARGUMENT:
 * - an id that does not match TASK_ID_PATTERN;
 * - a key that ends in `-v<number>` (any case): it would clash with the version suffix of another task;
 * - a key with an upper-case letter: `A-1` and `a-1` are one file on a file system that ignores case (macOS, Windows),
 *   and refs are files. Refusing is the only safe answer here, because lower-casing would make two ids one branch;
 * - a version that is not canonical (`@v0`, `@v1`, `@v02`): version 1 has no suffix, and `@v02` would equal `@v2`;
 * - a result that `assertRefName` refuses (too long, ends in `.` or `.lock`, `..`).
 * Different projects can still clash (`a-1#2` and `a#1-2`): a branch namespace is one project's repository.
 */
export function taskBranch(taskId: string): string {
  if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId)) throw refuse("the task id does not match <project>#<key>[@vN]");
  const m = PARTS_RE.exec(taskId);
  const project = m?.[1];
  const key = m?.[2];
  const version = m?.[3];
  if (project === undefined || key === undefined) throw refuse("the task id does not match <project>#<key>[@vN]");
  if (VERSION_LOOKALIKE_RE.test(key)) throw refuse("the key must not end in -v<number>: it would clash with a version suffix");
  if (/[A-Z]/.test(key)) throw refuse("the key must not hold upper-case letters: a file system that ignores case would make two tasks one branch");
  let suffix = "";
  if (version !== undefined) {
    if (!/^[1-9][0-9]*$/.test(version) || version === "1") throw refuse("a version is @v2 or more, without leading zeros; version 1 has no suffix");
    suffix = `-v${version}`;
  }
  const name = `kiln/${project}-${key}${suffix}`;
  assertRefName(name, "task branch");
  return name;
}
