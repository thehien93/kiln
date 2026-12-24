import { FAILURE_CLASSES, TASK_STATES, TRANSITION_EVENT_TYPE, TRANSITION_TEXT_MAX_BYTES, type FailureClass, type TaskState } from "../store/index.ts";

// Types of the task state machine (spec 4.2). Only engine/src/state/ changes a task's state.

export const STATES = TASK_STATES;
export type State = TaskState;

/** The stage a RUNNING task carries. */
export const STAGES = ["plan", "implement", "rebase"] as const;
export type Stage = (typeof STAGES)[number];

/** Where a task re-enters after QUEUED: a stage, or `verify` (spec 4.2, PREPARING setup ok). */
export const RESUME_STAGES = ["plan", "implement", "rebase", "verify"] as const;
export type ResumeStage = (typeof RESUME_STAGES)[number];

export { FAILURE_CLASSES };
export type { FailureClass };

export const TERMINAL_STATES: readonly State[] = ["DONE", "REVERTED", "CANCELLED"];

/** Kebab-case names of the events of the table in spec 4.2. */
export const EVENTS = [
  "readiness-ok", "readiness-fail", "ticket-edited", "claim", "setup-ok", "setup-fail-agent", "setup-fail-infra",
  "setup-fail-env", "contract-agreed", "contract-objected", "replan", "partial", "done", "blocked", "crash",
  "rebase-done", "rebase-next-conflict", "rebase-redo", "infra-error", "verify-timeout", "verify-pass", "verify-fail", "accept", "reject", "evaluator-tampered", "limit-check", "policy-violation",
  "auto-merge-allowed", "needs-human", "review-allows", "merged-externally", "changes-requested", "pr-closed",
  "merge-done", "merge-reevaluate", "review-not-allowed", "review-required", "merge-lap", "head-diverged",
  "rebase-conflict", "learning-start", "reflect-finished", "revert-detected", "resume", "abandon",
  "ticket-cancelled", "deps-unsatisfied",
] as const;
export type EventName = (typeof EVENTS)[number];

/** What the engine tells decide(): a name from the table plus untrusted free text (cut to MAX_DETAIL). The reason of a block comes from the table row, never from the text. */
export interface EngineEvent {
  name: string;
  detail?: string;
}

/** Longest `detail` stored, in UTF-8 bytes. */
export const MAX_DETAIL = TRANSITION_TEXT_MAX_BYTES;

/** Counters and position of a task, as decide() needs them. Built from the store with `taskView`. */
export interface TaskView {
  state: string;
  stage: string | null;
  resumeStage: string | null;
  attempts: number;
  infra: number;
  /** Reserved runs (derived from the runs table). */
  runs: number;
  maxRuns: number;
  mergeLaps: number;
}

export interface Limits {
  maxAttempts: number;
  maxInfra: number;
  maxMergeLaps: number;
}

/**
 * Facts the engine knows and the table's guards read. All fields are required (no silent default); start from
 * `baseContext(limits)` and set what applies.
 */
export interface DecideContext {
  limits: Limits;
  /** Removes secrets from the free text of an event before it is stored (sanitize runs first, the byte cut last). */
  redact: (text: string) => string;
  budgetExhausted: boolean;
  /** An event `task.claimed` exists for the task. */
  everClaimed: boolean;
  /** `depends_on` is satisfied (spec 3). */
  depsSatisfied: boolean;
  /** The task type skips the Plan stage. */
  skipsPlan: boolean;
  /** A `partial` handoff finished at least one more step in progress.json. */
  newStepsDone: boolean;
  /** The one `oops` run for an env setup failure was already used. */
  oopsUsed: boolean;
  /** The evaluator already objected once to the contract. */
  contractObjectedBefore: boolean;
  hasOpenPr: boolean;
  /** The PR was closed by the engine itself (cancel): the closure is ignored. */
  closedByEngine: boolean;
  /** The task has an event `merged` (a superseded v1 merged by hand). */
  hasMergedEvent: boolean;
  /** For a BLOCKED task: the state it was blocked from, and why (see `lastBlock`). */
  blockedFrom: State | null;
  blockedReason: string | null;
}

export type CeilingReason = "max-attempts" | "max-runs" | "max-infra" | "max-merge-laps" | "budget";

/** Things a caller must do next that are not state (spec 4.2 text of the row). */
export type Action =
  | "comment-tracker" | "signal" | "mark-pr-ready" | "withdraw-from-merge-queue" | "close-open-pr"
  | "reintake-new-version" | "stop-run" | "release-slot" | "record-merged-event" | "record-reverted-event"
  | "ack-review-comments" | "set-merge-abort-flag" | "adopt-foreign-head" | "invalidate-accepted-verdicts"
  | "refill-budget" | "update-pr-head" | "run-oops" | "backoff" | "comment-pr" | "downgrade-trust";

interface TransitionBase {
  kind: "transition";
  /** Id of the table row that decided, or `ceiling:<row>` when a ceiling replaced it. */
  rowId: string;
  from: State;
  event: string;
  stage: Stage | null;
  resumeStage: ResumeStage | null;
  attempts: number;
  infra: number;
  mergeLaps: number;
  maxRuns: number;
  detail?: string;
  actions: readonly Action[];
}

/** Into BLOCKED: the reason and the failure class (spec 4.4) are required. */
export interface BlockedTransition extends TransitionBase {
  to: "BLOCKED";
  reason: string;
  failureClass: FailureClass;
}

export interface OpenTransition extends TransitionBase {
  to: Exclude<State, "BLOCKED">;
  reason?: undefined;
  failureClass?: undefined;
}

export type Transition = BlockedTransition | OpenTransition;

export type RefusalCode =
  | "unknown-state" | "unknown-event" | "invalid-task" | "invalid-context" | "no-such-transition"
  | "guard-failed" | "no-ceiling-hit";

export interface Refusal {
  kind: "refused";
  code: RefusalCode;
  message: string;
}

export type Decision = Transition | Refusal;

interface PayloadBase {
  from: State;
  event: string;
  stage?: Stage;
  resumeStage?: ResumeStage;
  attempts: number;
  infra: number;
  detail?: string;
}

/** The payload of an event `task.transition` (frozen contract). */
export type TransitionPayload =
  | (PayloadBase & { to: "BLOCKED"; reason: string; failure_class: FailureClass })
  | (PayloadBase & { to: Exclude<State, "BLOCKED">; reason?: undefined; failure_class?: undefined });

export const TRANSITION_EVENT = TRANSITION_EVENT_TYPE;
