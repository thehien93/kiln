import { assertRefName, publish, runGit, taskBranch, withLock } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { commitGraderTree } from "./build.ts";
import type { GradedCommit, GraderInput } from "./build.ts";
import { GraderError } from "./errors.ts";

/** The ref-safe name of a task for `refs/heads/kiln-grade/<slug>/`: its task branch without `kiln/` (`app#142@v2` gives `app-142-v2`). */
export function graderSlug(taskId: string): string {
  try {
    return taskBranch(taskId).slice("kiln/".length);
  } catch {
    throw new GraderError("invalid_task", "the task id cannot be turned into a ref name");
  }
}

/**
 * Removes every grader ref of this task (the one just made and any a crash left) from engine.git, and prunes them from the mirror. Under the
 * project lock, like the commit and the publish. Never throws: it returns false when something is left, so that a cleanup failure cannot
 * replace the verdict that was reached.
 */
export async function dropGraderRefs(project: ProjectGit, slug: string, baseBranch: string): Promise<boolean> {
  try {
    const prefix = assertRefName(`refs/heads/kiln-grade/${slug}`);
    await withLock(project.lockPath, async () => {
      const refs = (await runGit(["for-each-ref", "--format=%(refname)", `${prefix}/`], { gitDir: project.engineGit })).stdout.toString().split("\n").filter((l) => l !== "");
      for (const ref of refs) await runGit(["update-ref", "-d", assertRefName(ref)], { gitDir: project.engineGit });
      await publish(project, { base: baseBranch });
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Commits the grader tree of `input` (published to the mirror under the project lock), runs `fn` on it, and removes the ref again
 * whatever `fn` did. `fn` gets whether the removal can be trusted later through the returned flag.
 */
export async function withGraderTree<T>(input: GraderInput & { task: string; baseBranch: string }, fn: (grader: GradedCommit) => Promise<T>): Promise<{ value: T; refLeft: boolean }> {
  const slug = graderSlug(input.task);
  const grader = await commitGraderTree({ ...input, task: slug });
  let value: T;
  try {
    value = await fn(grader);
  } catch (e) {
    await dropGraderRefs(input.project, slug, input.baseBranch);
    throw e;
  }
  return { value, refLeft: !(await dropGraderRefs(input.project, slug, input.baseBranch)) };
}
