import type { DatabaseSync } from "node:sqlite";
import { StoreError } from "./errors.ts";
import { requireText } from "./types.ts";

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
export function writeTransition(db: DatabaseSync, commit: TransitionCommit, now: string): number {
  requireText("taskId", commit.taskId);
  requireText("eventType", commit.eventType);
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
