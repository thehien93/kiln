import { assertFence, claimLease as claim, reapLease as reap, releaseLease as release, renewLease as renew, type ClaimInput, type ReapExpect } from "./lease.ts";
import { requireText, taskSelect, toTask, type Row } from "./types.ts";
import type { Store } from "./store.ts";
import type { StoreEvent, Task } from "./types.ts";
import type { TransitionCommit } from "./transition.ts";

// What the scheduler needs from the database: reads for picking, the lease and its fencing token (spec 4.3), and the
// slot quarantine list (spec 7.4). Each call is one transaction on the store's connection and clock.

/** Every task, oldest first. */
export function listTasks(store: Store): Task[] {
  return store.transaction((db) => (db.prepare(`${taskSelect} ORDER BY t.created_at, t.id`).all() as Row[]).map(toTask));
}

/** Events of the given types across all tasks (the scheduler reads `task.merged` and `task.reverted` of every task). */
export function listEventsOfTypes(store: Store, types: readonly string[]): StoreEvent[] {
  if (types.length === 0) return [];
  return store.transaction((db) =>
    (db.prepare(`SELECT * FROM events WHERE type IN (${types.map(() => "?").join(",")}) ORDER BY seq`).all(...types) as Row[]).map((r) => ({
      seq: r.seq as number, taskId: r.task_id as string, runId: (r.run_id as number | null) ?? null, type: r.type as string,
      payload: JSON.parse(r.payload as string), at: r.at as string,
    })),
  );
}

/** Grant the lease (and, for a QUEUED task, the claim transition) in one transaction. LEASE_HELD while a live lease exists, NOT_BEFORE during a backoff. */
export function claimLease(store: Store, input: ClaimInput): Task {
  return store.transaction((db, now) => {
    claim(db, input, now);
    return store.getTask(input.taskId)!;
  });
}

/** The store's clock now, the one the lease checks use. */
export function storeNow(store: Store): Date {
  return store.transaction((_db, now) => new Date(now));
}

/** Take the lease away with the transition that records the crash, and the backoff. `expired`: only if the lease ran out; `fence`: the holder gives up. */
export function reapLease(store: Store, input: { transition: TransitionCommit; expect: ReapExpect; backoffMs?: number }): Task {
  return store.transaction((db, now) => {
    reap(db, input, now);
    return store.getTask(input.transition.taskId)!;
  });
}

/** Extend the lease. LEASE_LOST when the token is stale or the lease already ran out. */
export function renewLease(store: Store, taskId: string, fence: number, leaseMs: number): void {
  store.transaction((db, now) => renew(db, taskId, fence, leaseMs, now));
}

export function releaseLease(store: Store, taskId: string, fence: number, waitMs?: number): boolean {
  return store.transaction((db, now) => release(db, taskId, fence, now, waitMs));
}

/**
 * Run `fn` (store writes for this task) in one transaction that first checks the fencing token. A worker whose lease
 * ran out or was taken over gets LEASE_LOST and nothing is written: the check and the writes cannot be separated by
 * another process. `fn` must be synchronous and only touch the store.
 */
export function withFence<T>(store: Store, taskId: string, fence: number, fn: () => T): T {
  return store.transaction((db, now) => {
    assertFence(db, taskId, fence, now);
    return fn();
  });
}

export interface StoredQuarantine {
  projectId: string;
  slotId: string;
  slotIndex: number;
  taskId: string;
  leftover: readonly string[];
  error: string;
  at: string;
}

/** Record (or update) a quarantined slot. A restart reads it back, so the number is not handed out again. */
export function saveQuarantine(store: Store, q: StoredQuarantine): void {
  requireText("projectId", q.projectId);
  requireText("slotId", q.slotId);
  store.transaction((db) => {
    db.prepare(
      `INSERT INTO slot_quarantine (project_id, slot_id, slot_index, task_id, leftover, error, at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, slot_id) DO UPDATE SET slot_index = excluded.slot_index, task_id = excluded.task_id,
         leftover = excluded.leftover, error = excluded.error, at = excluded.at`,
    ).run(q.projectId, q.slotId, q.slotIndex, q.taskId, JSON.stringify(q.leftover), q.error, q.at);
  });
}

/** The slot is clean again (a person fixed it and the removal worked). False when it was not listed. */
export function clearQuarantine(store: Store, projectId: string, slotId: string): boolean {
  return store.transaction((db) => db.prepare("DELETE FROM slot_quarantine WHERE project_id = ? AND slot_id = ?").run(projectId, slotId).changes > 0);
}

/** The stored quarantine list, of one project or of all. Read by the scheduler at start and by the reconciler (#36). */
export function listQuarantine(store: Store, projectId?: string): StoredQuarantine[] {
  return store.transaction((db) => {
    const rows = (projectId === undefined
      ? db.prepare("SELECT * FROM slot_quarantine ORDER BY project_id, slot_index").all()
      : db.prepare("SELECT * FROM slot_quarantine WHERE project_id = ? ORDER BY slot_index").all(projectId)) as Row[];
    return rows.map((r) => ({
      projectId: r.project_id as string, slotId: r.slot_id as string, slotIndex: r.slot_index as number, taskId: r.task_id as string,
      leftover: JSON.parse(r.leftover as string) as string[], error: r.error as string, at: r.at as string,
    }));
  });
}
