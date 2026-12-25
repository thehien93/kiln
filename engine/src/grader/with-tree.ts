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
 * Removes the grader refs of EVERY task that is not in `running` (slugs of `graderSlug`): what a killed engine left between publish and drop.
 * `running` is called under the project lock and is required, with no default: a sweep that does not know which tasks are being graded could delete the ref a run is using. The
 * caller that knows (the scheduler) passes it; `withGraderTree` itself only ever clears the task it grades.
 */
export async function sweepGraderRefs(project: ProjectGit, baseBranch: string, running: () => ReadonlySet<string>): Promise<{ removed: string[]; ok: boolean }> {
  const removed: string[] = [];
  try {
    await withLock(project.lockPath, async () => {
      const busy = running(); // read under the lock: grading publishes its ref under the same lock, so a task that is claimed later has no ref here yet
      const refs = (await runGit(["for-each-ref", "--format=%(refname)", "refs/heads/kiln-grade/"], { gitDir: project.engineGit })).stdout.toString().split("\n").filter((l) => l !== "");
      for (const ref of refs) {
        const slug = ref.slice("refs/heads/kiln-grade/".length).split("/")[0] ?? "";
        if (busy.has(slug)) continue;
        await runGit(["update-ref", "-d", assertRefName(ref)], { gitDir: project.engineGit });
        removed.push(ref);
      }
      await publish(project, { base: baseBranch });
    });
    return { removed, ok: true };
  } catch {
    return { removed, ok: false };
  }
}

/**
 * Commits the grader tree of `input` (published to the mirror under the project lock), runs `fn` on it, and removes the ref again
 * whatever `fn` did. `fn` gets whether the removal can be trusted later through the returned flag.
 */
export async function withGraderTree<T>(input: GraderInput & { task: string; baseBranch: string }, fn: (grader: GradedCommit) => Promise<T>): Promise<{ value: T; refLeft: boolean }> {
  const slug = graderSlug(input.task);
  // This task is being graded by this process (the caller holds its lock), so a ref of this slug that is already here is one that a killed run left.
  await dropGraderRefs(input.project, slug, input.baseBranch);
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
