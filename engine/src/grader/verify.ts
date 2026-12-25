import { verifyHead } from "../verify/index.ts";
import type { VerifyOptions, VerifyReport } from "../verify/index.ts";
import type { GraderInput } from "./build.ts";
import { MAX_CHANGED_SHOWN, markGraded } from "./graded.ts";
import type { FailedVersion, GradedVerify, RunNote } from "./graded.ts";
import { withGraderTree } from "./with-tree.ts";

/** One grading run of one commit. The default is the real one; a test passes a fake, so that every rule below runs in milliseconds. */
export type SingleRun = (o: VerifyOptions) => Promise<VerifyReport>;

export type VerifyGradedOptions = Omit<VerifyOptions, "sha" | "verifyId" | "installTimeoutMs" | "rebuildTimeoutMs" | "verifyTimeoutMs" | "projectGuardrails" | "kitDir"> & Omit<GraderInput, "project"> & {
  task: string;
  /** Name of the base branch, for the publish refspec. */
  baseBranch: string;
  /** Names the runs: `<verifyId>-b` for the base version and `<verifyId>-h` for the branch version, so that each has its own evidence, containers and labels. */
  verifyId: string;
  /** The time of the stage for BOTH runs together (spec 4.2 stage timeout). What the base run takes is gone from the branch run. */
  budgetMs: number;
  now: () => number;
};

const MIN = 60_000;
/** A run with less time than this is not started: it is a timeout of the stage. */
export const MIN_RUN_MS = 4000;

/**
 * The step limits of one run that has `remainingMs`: install and rebuild a quarter each, verify half, so that the steps of one run add up to
 * what is left. With 60 minutes this is the old 15 + 15 + 30. Never under the 1000 ms that `verifyHead` accepts.
 */
export function stepLimits(remainingMs: number): { installTimeoutMs: number; rebuildTimeoutMs: number; verifyTimeoutMs: number } {
  const part = (share: number, max: number): number => Math.max(1000, Math.min(max, Math.floor(remainingMs * share)));
  return { installTimeoutMs: part(0.25, 15 * MIN), rebuildTimeoutMs: part(0.25, 15 * MIN), verifyTimeoutMs: part(0.5, 30 * MIN) };
}

const idOf = (verifyId: string, which: "b" | "h"): string => `${verifyId}-${which}`;

function note(r: VerifyReport): RunNote {
  return { verifyId: r.verifyId, passed: r.passed, stage: r.stage, outcome: r.outcome, reason: r.reason.slice(0, 300) };
}

/** A run that was not started because the stage had no time left: a failed result, not a configuration error. */
function outOfTime(sha: string, verifyId: string, which: string): VerifyReport {
  const reason = `the stage time ran out before the ${which} version could be graded`;
  return {
    outcome: "timed_out", passed: false, sha, verifyId, stage: "verify", exitCode: null, oomKilled: false, reason, evidence: { state: "not_collected" }, vetoed: false,
    briefResult: { passed: false, tiers: [{ tier: "V1", status: "fail", summary: reason }] }, logTail: "", durationMs: 0, cleanupFailed: false,
  };
}

const prefixed = (r: VerifyReport, label: string): VerifyReport => ({ ...r, reason: `${label}: ${r.reason}` });

/**
 * The result that the loop records for a head. A fail is the failing version's own report with the version named FIRST in the reason (the
 * loop cuts the reason at 300 characters); when both fail, the base version stands (the code must get past the old grader) and the reason names both.
 * A pass is the base version's report: the branch version's evidence is the head's own, so it never stands for the pass.
 */
function combine(head: string, base: VerifyReport, branch: VerifyReport | undefined): { report: VerifyReport; failed: FailedVersion } {
  const baseOk = base.passed;
  const branchOk = branch === undefined || branch.passed;
  if (baseOk && branchOk) return { report: { ...base, sha: head }, failed: "none" };
  if (baseOk) return { report: { ...prefixed(branch!, "branch version (the head's own grader) failed"), sha: head }, failed: "branch" };
  if (branchOk) return { report: { ...prefixed(base, "base version (the grader of the base) failed"), sha: head }, failed: "base" };
  const both = `base version (the grader of the base) and branch version both failed; base: ${base.reason}; branch: ${branch!.reason}`;
  return { report: { ...base, sha: head, reason: both }, failed: "both" };
}

/**
 * Spec 2 (P10): grade the grader tree; when the head touches the grader also grade the head. Both must pass:
 * the grader tree run shows the code does not get past the old grader, the head run shows the base is not red
 * after the merge. Both runs always happen, so the record holds both results. A VerifyInfraError, GraderError or any other throw from
 * either run rejects: it says nothing about the head, and nothing is recorded (a repeat grades again from the start, with the same grader
 * commit, which is deterministic). The grader ref is removed when this returns or throws.
 *
 * The only function that makes a result the loop accepts (`GradedVerify`); the ratchet in engine/test/ratchet/graded-verify.test.ts keeps
 * `verifyHead` out of everything else.
 */
export const verifyGraded = async (o: VerifyGradedOptions): Promise<GradedVerify> => await verifyGradedWith(o, verifyHead);

/**
 * `verifyGraded` with the single run given. NOT exported from index.ts, and a ratchet lets only `verify.ts` and tests name it: a caller that
 * could pass its own run would get a real `GradedVerify` for a fake grade.
 */
export async function verifyGradedWith(o: VerifyGradedOptions, run: SingleRun): Promise<GradedVerify> {
  const { task, baseBranch, base, head, projectGuardrails, kitDir, verifyId, budgetMs, now, ...rest } = o;
  const started = now();
  const input = { project: o.project, base, head, task, baseBranch, ...(projectGuardrails ? { projectGuardrails } : {}), ...(kitDir ? { kitDir } : {}) };
  const guard = { ...(projectGuardrails ? { projectGuardrails } : {}), ...(kitDir ? { kitDir } : {}) };
  const { value, refLeft } = await withGraderTree(input, async (grader) => {
    const baseRun = await run({ ...rest, ...guard, sha: grader.sha, verifyId: idOf(verifyId, "b"), ...stepLimits(budgetMs) });
    if (!grader.touched) return { grader, baseRun, branchRun: undefined };
    const left = budgetMs - (now() - started);
    const branchRun = left < MIN_RUN_MS ? outOfTime(head, idOf(verifyId, "h"), "branch") : await run({ ...rest, ...guard, sha: head, verifyId: idOf(verifyId, "h"), ...stepLimits(left) });
    return { grader, baseRun, branchRun };
  });
  const { grader, baseRun, branchRun } = value;
  const { report, failed } = combine(head, baseRun, branchRun);
  return markGraded({ ...report, cleanupFailed: baseRun.cleanupFailed || (branchRun?.cleanupFailed ?? false) }, { base: baseRun, ...(branchRun === undefined ? {} : { branch: branchRun }) }, {
    base, grader: grader.sha, changed: grader.changed.slice(0, MAX_CHANGED_SHOWN), changedTotal: grader.changed.length, touched: grader.touched, failed,
    baseRun: note(baseRun), ...(branchRun === undefined ? {} : { branchRun: note(branchRun) }), graderRefLeft: refLeft,
  });
}
