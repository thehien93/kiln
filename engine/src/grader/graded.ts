import type { VerifyReport } from "../verify/index.ts";

// What the loop accepts as the result of a verify (spec 2, P10). The brand is a type only; `issued` is the runtime half: a report that
// `markGraded` did not make is refused by `assertGraded`, so a workspace that hands back a raw `verifyHead` report fails at once.
declare const GRADED: unique symbol;

/** Which version of the grader failed. `branch`: the head's own grader (the base one passed). */
export type FailedVersion = "none" | "base" | "branch" | "both";

export interface RunNote {
  verifyId: string;
  passed: boolean;
  stage: VerifyReport["stage"];
  outcome: VerifyReport["outcome"];
  reason: string;
}

/** What was graded, with what, and what each version said. Recorded in the `run.verified` event and shown in the PR body. */
export interface GradingRecord {
  /** The base the grader came from (the task's base: the same one everywhere in the loop). */
  base: string;
  /** The grader tree commit that the base-version run graded. */
  grader: string;
  /** Paths where the grader tree differs from the head, first MAX_CHANGED_SHOWN by name (untrusted text). */
  changed: string[];
  changedTotal: number;
  /** The head touches the grader (spec 4.5: the risk tier needs it). */
  touched: boolean;
  failed: FailedVersion;
  baseRun: RunNote;
  branchRun?: RunNote;
  /** The ref of the grader commit could not be removed from engine.git or the mirror. */
  graderRefLeft: boolean;
}

/** The two reports as the runs gave them, in memory only: the record above is what is stored. */
export interface GradedParts {
  base: VerifyReport;
  branch?: VerifyReport;
}

export type GradedVerify = VerifyReport & { readonly grading: GradingRecord; readonly parts: GradedParts; readonly [GRADED]: true };

const issued = new WeakSet<object>();
export const MAX_CHANGED_SHOWN = 20;

/** The only place a `GradedVerify` is made. */
export function markGraded(report: VerifyReport, parts: GradedParts, grading: GradingRecord): GradedVerify {
  const out = Object.freeze({ ...report, grading, parts }) as unknown as GradedVerify;
  issued.add(out);
  return out;
}

export function isGraded(x: unknown): x is GradedVerify {
  return typeof x === "object" && x !== null && issued.has(x);
}

/** The loop calls this on every verify result it records: a result that did not come from `verifyGraded` is a bug, never a pass. */
export function assertGraded(x: unknown): GradedVerify {
  if (!isGraded(x)) throw new TypeError("the verify result did not come from verifyGraded: a head must be graded against the base grader (spec 2, P10)");
  return x;
}
