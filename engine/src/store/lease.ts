import type { DatabaseSync } from "node:sqlite";
import { StoreError } from "./errors.ts";
import { requireText } from "./types.ts";
import { writeTransition, type TransitionCommit } from "./transition.ts";

/*
 * Lease and fencing token of a task (spec 4.3). A lease is (lease_owner, lease_until). `fence` rises each time the
 * lease is granted or reaped, so a worker that kept its old token is recognised by the database, not by its own clock.
 * Every function here runs inside the caller's transaction (Store opens it with BEGIN IMMEDIATE).
 */

interface LeaseRow {
  status: string;
  stage: string | null;
  version: number;
  not_before: string | null;
  lease_owner: string | null;
  lease_until: string | null;
  fence: number;
}

function leaseRow(db: DatabaseSync, taskId: string): LeaseRow {
  const r = db.prepare("SELECT status, stage, version, not_before, lease_owner, lease_until, fence FROM tasks WHERE id = ?").get(taskId) as LeaseRow | undefined;
  if (!r) throw new StoreError("TASK_NOT_FOUND", `task ${taskId} not found`, { taskId });
  return r;
}

const live = (r: LeaseRow, now: string): boolean => r.lease_owner !== null && r.lease_until !== null && r.lease_until >= now;

/** What the caller saw when it chose the task. The claim is refused if the row is no longer like this. */
export interface ClaimExpect {
  status: string;
  stage: string | null;
  version: number;
}

const LEASED_STATES = ["PREPARING", "RUNNING", "VERIFYING", "EVALUATING"];

export interface ClaimInput {
  taskId: string;
  worker: string;
  /** Lease length. The end is computed here, from the store's own clock, so the lease and every later check use one time. */
  leaseMs: number;
  expect: ClaimExpect;
  /**
   * Asked inside the claim's transaction, last before the writes: a reason to refuse (a paused project), or null.
   * It must be synchronous and read-only.
   */
  guard: () => string | null;
  /** Required for a QUEUED task (QUEUED -> PREPARING); absent when a task already in an active state gets a new holder. */
  transition?: TransitionCommit;
}

/** Grant the lease, with the transition when there is one and the event `task.claimed`, if the task is still as the caller saw it. */
export function claimLease(db: DatabaseSync, input: ClaimInput, now: string): { fence: number; leaseUntil: string } {
  requireText("worker", input.worker);
  if (!(input.leaseMs > 0)) throw new StoreError("INVALID_ARGUMENT", "leaseMs must be positive");
  const r = leaseRow(db, input.taskId);
  const e = input.expect;
  if (r.status !== e.status || r.stage !== e.stage || r.version !== e.version) {
    throw new StoreError("STALE_TRANSITION", `task ${input.taskId} is ${r.status}/${r.stage}/v${r.version}, not ${e.status}/${e.stage}/v${e.version}: not claimed`, { taskId: input.taskId });
  }
  if (!input.transition && !LEASED_STATES.includes(r.status)) throw new StoreError("INVALID_ARGUMENT", `a task in ${r.status} is not leased without its claim transition`);
  if (live(r, now)) {
    throw new StoreError("LEASE_HELD", `task ${input.taskId} is leased to ${r.lease_owner} until ${r.lease_until}`, { taskId: input.taskId, owner: r.lease_owner, leaseUntil: r.lease_until });
  }
  if (r.not_before !== null && r.not_before > now) {
    throw new StoreError("NOT_BEFORE", `task ${input.taskId} is not to run before ${r.not_before}`, { taskId: input.taskId, notBefore: r.not_before });
  }
  const refused = input.guard();
  if (refused !== null) throw new StoreError("CLAIM_REFUSED", `task ${input.taskId} is not claimed: ${refused}`, { taskId: input.taskId, reason: refused });
  if (input.transition) writeTransition(db, input.transition, now);
  const fence = r.fence + 1;
  const leaseUntil = new Date(Date.parse(now) + input.leaseMs).toISOString();
  db.prepare("UPDATE tasks SET lease_owner = ?, lease_until = ?, fence = ?, updated_at = ? WHERE id = ?").run(input.worker, leaseUntil, fence, now, input.taskId);
  db.prepare("INSERT INTO events (task_id, run_id, type, payload, at) VALUES (?, NULL, 'task.claimed', ?, ?)").run(
    input.taskId, JSON.stringify({ worker: input.worker, leaseUntil }), now,
  );
  return { fence, leaseUntil };
}

export type ReapExpect = { kind: "expired" } | { kind: "fence"; fence: number };

/** Take the lease away and write the transition that says what the loss means (a crash), in one transaction. `backoffMs` is the wait before the next run, stored as not_before. */
export function reapLease(db: DatabaseSync, input: { transition: TransitionCommit; expect: ReapExpect; backoffMs?: number }, now: string): void {
  const taskId = input.transition.taskId;
  const r = leaseRow(db, taskId);
  if (input.expect.kind === "expired") {
    if (r.lease_owner === null || live(r, now)) throw new StoreError("LEASE_HELD", `task ${taskId} has no expired lease`, { taskId });
  } else if (r.lease_owner === null || r.fence !== input.expect.fence) {
    throw new StoreError("LEASE_LOST", `task ${taskId} is no longer leased with token ${input.expect.fence}`, { taskId });
  }
  writeTransition(db, input.transition, now);
  db.prepare("UPDATE tasks SET lease_owner = NULL, lease_until = NULL, fence = ?, not_before = ?, updated_at = ? WHERE id = ?").run(r.fence + 1, input.backoffMs ? new Date(Date.parse(now) + input.backoffMs).toISOString() : null, now, taskId);
}

/** The write check: the token is the current one and the lease has not run out. */
export function assertFence(db: DatabaseSync, taskId: string, fence: number, now: string): void {
  const r = leaseRow(db, taskId);
  if (r.fence !== fence || !live(r, now)) {
    throw new StoreError("LEASE_LOST", `the lease of task ${taskId} with token ${fence} is gone; nothing was written`, { taskId, fence, currentFence: r.fence });
  }
}

export function renewLease(db: DatabaseSync, taskId: string, fence: number, leaseMs: number, now: string): void {
  assertFence(db, taskId, fence, now);
  db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(new Date(Date.parse(now) + leaseMs).toISOString(), taskId);
}

/** Free the lease of a worker that is done; `waitMs` also sets not_before (a task that must wait). False when it was already gone (nothing of a newer holder is touched). */
export function releaseLease(db: DatabaseSync, taskId: string, fence: number, now: string, waitMs?: number): boolean {
  const res = db.prepare("UPDATE tasks SET lease_owner = NULL, lease_until = NULL, not_before = CASE WHEN ? IS NULL THEN not_before ELSE ? END WHERE id = ? AND fence = ? AND lease_owner IS NOT NULL")
    .run(waitMs ? new Date(Date.parse(now) + waitMs).toISOString() : null, waitMs ? new Date(Date.parse(now) + waitMs).toISOString() : null, taskId, fence);
  return res.changes > 0;
}
