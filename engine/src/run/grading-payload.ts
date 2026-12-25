import type { FailedVersion, GradedVerify, RunNote } from "../grader/index.ts";
import { cleanFor } from "./clean.ts";
import type { RunDeps } from "./types.ts";

/** One version's run as stored in `run.verified`: the version name and what it said, never the log. */
export type RunPayload = { verifyId: string; passed: boolean; stage: string; outcome: string; reason: string };

/**
 * What `run.verified` says about how the head was graded (spec 2, P10): the base it was graded against, the grader commit, whether the head
 * touches the grader (spec 4.5 reads this for the risk tier), which version failed, and each run with its own id. A recorded verdict without
 * it, or for another base, is not a verdict of this engine (`verifiedBySha`).
 */
export type GradingPayload = {
  base: string;
  grader: string;
  touched: boolean;
  failed: FailedVersion;
  /** The first paths where the grader tree differs from the head (names come from the head: cleaned). */
  changed: string[];
  changedTotal: number;
  baseRun: RunPayload;
  branchRun?: RunPayload;
  graderRefLeft: boolean;
};

const runPayload = (d: Pick<RunDeps, "agentEnv">, n: RunNote): RunPayload => ({ verifyId: n.verifyId, passed: n.passed, stage: n.stage, outcome: n.outcome, reason: cleanFor(d, n.reason, 300) });

export function gradingPayload(d: Pick<RunDeps, "agentEnv">, r: GradedVerify): GradingPayload {
  const g = r.grading;
  return {
    base: g.base, grader: g.grader, touched: g.touched, failed: g.failed, changed: g.changed.map((p) => cleanFor(d, p, 200, true)), changedTotal: g.changedTotal,
    baseRun: runPayload(d, g.baseRun), ...(g.branchRun === undefined ? {} : { branchRun: runPayload(d, g.branchRun) }), graderRefLeft: g.graderRefLeft,
  };
}
