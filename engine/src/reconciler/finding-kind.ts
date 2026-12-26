import type { FindingCode } from "./types.ts";

/**
 * The kind of the engine event of a finding, one per code. The table is closed by its type: a code added to `FindingCode` and not here does not
 * compile. Kinds are the fixed lower-case words `engine_events` accepts (the codes of the PR client are upper case and were refused there).
 */
const KIND: Readonly<Record<FindingCode, string>> = {
  BAD_ARGUMENT: "finding.pr-bad-argument",
  GITHUB_REFUSED: "finding.pr-github-refused",
  GITHUB_UNAVAILABLE: "finding.pr-github-unavailable",
  OUTCOME_UNKNOWN: "finding.pr-outcome-unknown",
  BAD_ANSWER: "finding.pr-bad-answer",
  AMBIGUOUS_PR: "finding.pr-ambiguous-pr",
  SECRET_IN_BODY: "finding.pr-secret-in-body",
  NOT_OWNED: "finding.pr-not-owned",
  "unknown-state": "finding.unknown-state",
  "unknown-event": "finding.unknown-event",
  "invalid-task": "finding.invalid-task",
  "invalid-context": "finding.invalid-context",
  "no-such-transition": "finding.no-such-transition",
  "guard-failed": "finding.guard-failed",
  "no-ceiling-hit": "finding.no-ceiling-hit",
  stale: "finding.stale",
  error: "finding.error",
  "pending-full": "finding.pending-full",
  "retry-failed": "finding.retry-failed",
  "revert-target-not-in-history": "finding.revert-target-not-in-history",
  truncated: "finding.truncated",
  "unknown-evidence": "finding.unknown-evidence",
  "unmatched-revert": "finding.unmatched-revert",
  waiting: "finding.waiting",
  "tracker-down": "finding.tracker-down",
  "tracker-up": "finding.tracker-up",
  "ticket-refused": "finding.ticket-refused",
  "ticket-phase-before-upgrade": "finding.ticket-phase-before-upgrade",
};

export const FINDING_CODES = Object.keys(KIND) as FindingCode[];

export function findingKind(code: FindingCode): string {
  return KIND[code];
}
