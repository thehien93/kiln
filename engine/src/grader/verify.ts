import { verifyHead } from "../verify/index.ts";
import type { VerifyOptions, VerifyReport } from "../verify/index.ts";
import { commitGraderTree } from "./build.ts";
import type { GradedCommit, GraderInput } from "./build.ts";

export type VerifyGradedOptions = Omit<VerifyOptions, "sha"> & Omit<GraderInput, "project"> & {
  task: string;
  /** Name of the base branch, for the publish refspec. */
  baseBranch: string;
};

export interface GradedReport {
  /** Every run that was needed passed. */
  passed: boolean;
  /** The grader tree commit that the base-version run graded. */
  grader: GradedCommit;
  /** The run on the grader tree: base guardrail files, base manifest fields. */
  base: VerifyReport;
  /** The run on the head itself; only when the head touches the grader. */
  branch?: VerifyReport;
}

/**
 * Spec 2 (P10): grade the grader tree; when the head touches the grader also grade the head. Both must pass:
 * the grader tree run shows the code does not get past the old grader, the head run shows the base is not red
 * after the merge. Both runs always happen, so the report holds both results. A VerifyInfraError from either run
 * rejects: it says nothing about the head.
 */
export async function verifyGraded(o: VerifyGradedOptions): Promise<GradedReport> {
  const { task, baseBranch, base, head, projectGuardrails, kitDir, ...rest } = o;
  const input = { project: o.project, base, head, task, baseBranch, ...(projectGuardrails ? { projectGuardrails } : {}), ...(kitDir ? { kitDir } : {}) };
  const grader = await commitGraderTree(input);
  const baseRun = await verifyHead({ ...rest, sha: grader.sha });
  if (!grader.touched) return { passed: baseRun.passed, grader, base: baseRun };
  const branch = await verifyHead({ ...rest, sha: head });
  return { passed: baseRun.passed && branch.passed, grader, base: baseRun, branch };
}
