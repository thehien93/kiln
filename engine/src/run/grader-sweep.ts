import { graderSlug, sweepGraderRefs } from "../grader/index.ts";
import type { ProjectGit } from "../git/index.ts";
import type { Store } from "../store/index.ts";

/**
 * At engine start: removes the grader refs (`kiln-grade/<task>/<head>`) that a killed engine left in engine.git and in the mirror (spec 2, P10).
 * The tasks that may be grading are read from the store (a live lease, an open run, a status that holds a slot) and their refs stay. The task
 * this process starts is NOT among them: it holds its own lock, so a ref of its slug is a leftover. A failure is told to a person and never passes
 * in silence; it does not stop the start (a leftover ref is only clutter, and the next grading of the task clears its own).
 */
export async function sweepStaleGraderRefs(o: {
  store: Pick<Store, "listBusyTaskIds">; git: ProjectGit; projectId: string; ownTask: string; baseBranch: string; notify: (line: string) => void;
}): Promise<void> {
  let readFailure: unknown;
  const running = (): Set<string> => {
    try {
      return new Set(o.store.listBusyTaskIds(o.projectId).filter((id) => id !== o.ownTask).map(graderSlug));
    } catch (e) {
      readFailure = e;
      throw e;
    }
  };
  const r = await sweepGraderRefs(o.git, o.baseBranch, running);
  if (readFailure !== undefined) {
    o.notify(`kiln: stale grader refs were not swept: ${readFailure instanceof Error ? readFailure.message : String(readFailure)}\n`);
    return;
  }
  if (!r.ok) o.notify(`kiln: the sweep of stale grader refs (kiln-grade/*) failed after removing ${r.removed.length}: remove them by hand with git update-ref -d\n`);
}
