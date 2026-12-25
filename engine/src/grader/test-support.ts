import type { VerifyReport } from "../verify/index.ts";
import { markGraded } from "./graded.ts";
import type { GradedVerify, GradingRecord } from "./graded.ts";

/**
 * FOR TESTS ONLY (a ratchet lists the files that may import this): a report that looks as if `verifyGraded` made it, for a fake workspace.
 * It is the one way besides `verifyGraded` to make a `GradedVerify`, so production code must never name it.
 */
export function gradedForTest(report: VerifyReport, base: string, over: Partial<GradingRecord> = {}): GradedVerify {
  const note = { verifyId: report.verifyId, passed: report.passed, stage: report.stage, outcome: report.outcome, reason: report.reason };
  return markGraded(report, { base: report }, {
    base, grader: "0".repeat(40), changed: [], changedTotal: 0, touched: false, failed: report.passed ? "none" : "base", baseRun: note, graderRefLeft: false, ...over,
  });
}
