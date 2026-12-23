import { safePath } from "../publish/errors.ts";
import type { Finding } from "./types.ts";
import { jobsOf, PR_EVENTS, triggersOf } from "./workflows.ts";
import type { JobInfo, Workflow } from "./workflows.ts";

const err = (code: Finding["code"], message: string): Finding => ({ level: "error", code, message });

function staticPrefix(job: JobInfo): string {
  const i = job.display.indexOf("${{");
  return i < 0 ? job.display : job.display.slice(0, i);
}

/**
 * Spec 2: a required check whose workflow filters by `paths`, `paths-ignore` or `branches` (`branches-ignore` too) is
 * refused, because the check is never created and the merge queue waits on it for ever. A job-level `if:` is the
 * right tool: the check is created and reports "skipped".
 *
 * How a name in `required_checks` maps to a job is not in the spec; this is the rule (named in the PR): the name
 * equals the job's `name:`, or its id when it has no name, exactly (no case folding: a name that differs by case
 * matches nothing, which refuses). A name that only a dynamic job could produce (`${{ }}` in the name, a matrix, a
 * reusable workflow) cannot be proved, and is refused. A name that no job produces is refused: the check would
 * be pending for ever.
 */
export function checkRequiredChecks(required: readonly string[], workflows: readonly Workflow[]): Finding[] {
  const out: Finding[] = [];
  for (const name of required) {
    const label = safePath(name);
    const producers = workflows.filter((w) => jobsOf(w.doc).some((j) => !j.dynamic && j.display === name));
    if (producers.length === 0) {
      const maybe = workflows.some((w) => jobsOf(w.doc).some((j) => j.dynamic && name.startsWith(staticPrefix(j))));
      out.push(
        maybe
          ? err("check_not_provable", `required check ${label}: only a job with a dynamic name (expression, matrix or reusable workflow) could produce it, which cannot be proved`)
          : err("check_no_workflow", `required check ${label}: no workflow job has this name (its \`name:\`, else its id), so it would stay pending`),
      );
      continue;
    }
    for (const w of producers) {
      const pr = triggersOf(w.doc).filter((t) => (PR_EVENTS as readonly string[]).includes(t.event));
      const file = safePath(w.file);
      if (pr.length === 0) {
        out.push(err("check_no_trigger", `required check ${label}: workflow ${file} has no push, pull_request or pull_request_target trigger`));
        continue;
      }
      for (const t of pr.filter((x) => x.filters.length > 0)) {
        out.push(err("check_filtered", `required check ${label}: workflow ${file} filters ${t.event} by ${t.filters.join(", ")}; use an \`if:\` on the job instead`));
      }
    }
  }
  return out;
}
