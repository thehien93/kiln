export const TASK_TYPES = ["feature", "bugfix", "test-only", "dep-patch", "refactor", "docs", "chore"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/** The Task Contract of spec 3 as `spec/task.schema.json` accepts it. */
export type TaskContract = {
  task_id: string;
  type: TaskType;
  title: string;
  objective: string;
  acceptance_criteria: string[];
  constraints?: string[];
  verification: { required: string[] };
  depends_on?: string[];
  source: { tracker: string; url: string; fetched_at: string };
  readiness: "ready" | "needs-clarification";
};

export type ReasonCode =
  | "untrusted"
  | "ticket-too-large"
  | "missing-title"
  | "missing-ac"
  | "ac-too-large"
  | "instruction-path"
  | "high-risk"
  | "invalid-depends-on"
  | "invalid-type"
  | "unclear";

/** Why a ticket is not ready. `detail` holds only text the engine chose (a path it matched, a keyword of its own list). */
export type Reason = { code: ReasonCode; detail?: string };

export type RiskPolicy = {
  /** Label names (any case) that mark a high-risk area. */
  labels: readonly string[];
  /** Words (any case, whole words) in the ticket text that mark a high-risk area. */
  keywords: readonly string[];
  /** A label a person puts on the ticket to allow a high-risk ticket. */
  allowLabel: string;
};

export const DEFAULT_RISK_POLICY: RiskPolicy = Object.freeze({
  labels: Object.freeze(["risk:high", "security", "auth", "migration", "payment", "billing"]),
  keywords: Object.freeze([
    "auth", "authentication", "authorization", "oauth", "login", "password", "passwords", "credential", "credentials",
    "migration", "migrations", "payment", "payments", "billing", "encryption",
  ]),
  allowLabel: "kiln:allow-high-risk",
}) as RiskPolicy;

/** The state names of the frozen contract (week-3 brief). Only `engine/src/state/` changes a state; this module returns decisions. */
export const TASK_STATES = [
  "INTAKE", "NEEDS_CLARIFICATION", "QUEUED", "PREPARING", "RUNNING", "VERIFYING", "EVALUATING", "PR_OPEN", "AWAIT_HUMAN",
  "MERGE_QUEUED", "MERGED", "LEARNING", "DONE", "BLOCKED", "CANCELLED", "REVERTED",
] as const;
export type TaskStateName = (typeof TASK_STATES)[number];
export const TERMINAL_STATES: readonly TaskStateName[] = ["DONE", "REVERTED", "CANCELLED"];
