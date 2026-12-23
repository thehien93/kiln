import type { DatabaseSync } from "node:sqlite";
import { StoreError } from "./errors.ts";
import { requireText } from "./types.ts";

/** The states of a task (spec 4.2). The database refuses any other value in `tasks.status` (migration 2 triggers). */
export const TASK_STATES = [
  "INTAKE", "NEEDS_CLARIFICATION", "QUEUED", "PREPARING", "RUNNING", "VERIFYING", "EVALUATING", "PR_OPEN",
  "AWAIT_HUMAN", "MERGE_QUEUED", "MERGED", "LEARNING", "DONE", "BLOCKED", "CANCELLED", "REVERTED",
] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** Spec 4.4: why a task is blocked. */
export const FAILURE_CLASSES = ["infra", "env", "verify", "evaluate", "spec", "conflict", "policy", "security"] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

export const TRANSITION_EVENT_TYPE = "task.transition";

/** What the caller saw when it decided. The write only happens if the row still looks like this. */
export interface TransitionExpected {
  status: string;
  stage: string | null;
  resumeStage: string | null;
  attempts: number;
  infra: number;
  mergeLaps: number;
  maxRuns: number;
  runs: number;
}

export interface TransitionNext {
  status: string;
  stage: string | null;
  resumeStage: string | null;
  attempts: number;
  infra: number;
  mergeLaps: number;
  maxRuns: number;
}

export interface TransitionCommit {
  taskId: string;
  expected: TransitionExpected;
  next: TransitionNext;
  eventType: string;
  payload: unknown;
}

/**
 * The state, the counters and the event of one transition. The caller wraps this in ONE transaction, so no crash
 * can leave a state without its event or an event without its state. The UPDATE is the expected-from check: it
 * matches only when the row is still as decided on, so a concurrent change makes it fail (STALE_TRANSITION) and
 * nothing is overwritten.
 */
function bad(message: string): StoreError {
  return new StoreError("INVALID_ARGUMENT", message);
}

const isState = (v: unknown): v is TaskState => (TASK_STATES as readonly unknown[]).includes(v);

/** Refuses, before any write, a transition that is not well formed: unknown state, or a failure class that does not match BLOCKED. */
export function checkTransition(commit: TransitionCommit): void {
  requireText("taskId", commit.taskId);
  if (commit.eventType !== TRANSITION_EVENT_TYPE) throw bad(`a transition is recorded as ${TRANSITION_EVENT_TYPE}, not ${String(commit.eventType)}`);
  if (!isState(commit.expected.status)) throw bad(`unknown expected state ${JSON.stringify(commit.expected.status)}`);
  if (!isState(commit.next.status)) throw bad(`unknown state ${JSON.stringify(commit.next.status)}`);
  const p = commit.payload as Record<string, unknown> | null;
  if (typeof p !== "object" || p === null) throw bad("the payload of a transition must be an object");
  if (p.from !== commit.expected.status || p.to !== commit.next.status) throw bad("the payload does not match the states of the transition");
  const blocked = commit.next.status === "BLOCKED";
  if (blocked !== (p.failure_class !== undefined)) throw bad(blocked ? "a transition to BLOCKED needs a failure_class" : "only a transition to BLOCKED has a failure_class");
  if (blocked && !(FAILURE_CLASSES as readonly unknown[]).includes(p.failure_class)) throw bad(`unknown failure_class ${JSON.stringify(p.failure_class)}`);
  if (blocked && (typeof p.reason !== "string" || p.reason.length === 0)) throw bad("a transition to BLOCKED needs a reason");
}

export function writeTransition(db: DatabaseSync, commit: TransitionCommit, now: string): number {
  checkTransition(commit);
  const e = commit.expected;
  const n = commit.next;
  const res = db
    .prepare(
      `UPDATE tasks SET status = ?, stage = ?, resume_stage = ?, attempts = ?, infra = ?, merge_laps = ?, max_runs = ?, updated_at = ?
       WHERE id = ? AND status = ? AND stage IS ? AND resume_stage IS ? AND attempts = ? AND infra = ? AND merge_laps = ? AND max_runs = ?
         AND (SELECT count(*) FROM runs r WHERE r.task_id = tasks.id) = ?`,
    )
    .run(n.status, n.stage, n.resumeStage, n.attempts, n.infra, n.mergeLaps, n.maxRuns, now,
      commit.taskId, e.status, e.stage, e.resumeStage, e.attempts, e.infra, e.mergeLaps, e.maxRuns, e.runs);
  if (res.changes === 0) {
    if (!db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(commit.taskId)) {
      throw new StoreError("TASK_NOT_FOUND", `task ${commit.taskId} not found`, { taskId: commit.taskId });
    }
    throw new StoreError("STALE_TRANSITION", `task ${commit.taskId} changed since it was read; nothing was written`, { taskId: commit.taskId });
  }
  const ev = db
    .prepare("INSERT INTO events (task_id, run_id, type, payload, at) VALUES (?, NULL, ?, ?, ?)")
    .run(commit.taskId, commit.eventType, JSON.stringify(commit.payload ?? null), now);
  return Number(ev.lastInsertRowid);
}
