import type { DatabaseSync } from "node:sqlite";
import { hostname } from "node:os";
import { StoreError } from "./errors.ts";

/*
 * Limits. The lock keeps one engine from running a task twice; it does not
 * fence writes. A holder that stalls past its lease can still write until it
 * notices (see withTaskLock's signal). Fencing every write with `token` is
 * issue #32 (week 3). Liveness by pid assumes one engine host (v1); other
 * hosts rely on lease expiry alone.
 */
export interface TaskLock {
  readonly taskId: string;
  /** Fencing token: strictly increases each time the lock changes hands. */
  readonly token: number;
  readonly expiresAt: string;
}

interface LockRow {
  task_id: string;
  token: number;
  owner: string | null;
  host: string | null;
  pid: number | null;
  expires_at: string | null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A holder is dead when its lease ran out, or it is on this host and its pid is gone. */
function holderDead(row: LockRow, nowIso: string): boolean {
  if (row.owner === null) return true;
  if (row.expires_at !== null && row.expires_at <= nowIso) return true;
  return row.host === hostname() && row.pid !== null && !pidAlive(row.pid);
}

/**
 * Non-blocking, non-reentrant acquire in one IMMEDIATE transaction. The row
 * is kept after release so the fencing token never restarts.
 */
export function acquireLock(db: DatabaseSync, taskId: string, nowIso: string, expiresAt: string): TaskLock {
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare("SELECT * FROM locks WHERE task_id = ?").get(taskId) as LockRow | undefined;
    if (row && !holderDead(row, nowIso)) {
      throw new StoreError("LOCK_HELD", `task ${taskId} is locked by pid ${row.pid} on ${row.host}`, {
        taskId,
        pid: row.pid,
        host: row.host,
        expiresAt: row.expires_at,
      });
    }
    const token = (row?.token ?? 0) + 1;
    db.prepare(
      `INSERT INTO locks (task_id, token, owner, host, pid, expires_at) VALUES (?, ?, 'engine', ?, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET token = excluded.token, owner = excluded.owner,
         host = excluded.host, pid = excluded.pid, expires_at = excluded.expires_at`,
    ).run(taskId, token, hostname(), process.pid, expiresAt);
    db.exec("COMMIT");
    return { taskId, token, expiresAt };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // transaction already ended
    }
    throw err;
  }
}

export function renewLock(db: DatabaseSync, lock: TaskLock, expiresAt: string): TaskLock {
  const res = db
    .prepare("UPDATE locks SET expires_at = ? WHERE task_id = ? AND token = ? AND owner IS NOT NULL")
    .run(expiresAt, lock.taskId, lock.token);
  if (res.changes === 0) {
    throw new StoreError("LOCK_LOST", `lock on task ${lock.taskId} was taken over`, { taskId: lock.taskId });
  }
  return { ...lock, expiresAt };
}

/** Returns false when the lock was already taken over; never touches a newer holder. */
export function releaseLock(db: DatabaseSync, lock: TaskLock): boolean {
  const res = db
    .prepare("UPDATE locks SET owner = NULL, host = NULL, pid = NULL, expires_at = NULL WHERE task_id = ? AND token = ?")
    .run(lock.taskId, lock.token);
  return res.changes > 0;
}

export function assertLockHeld(db: DatabaseSync, lock: TaskLock): void {
  const row = db
    .prepare("SELECT 1 AS ok FROM locks WHERE task_id = ? AND token = ? AND owner IS NOT NULL")
    .get(lock.taskId, lock.token);
  if (!row) throw new StoreError("LOCK_LOST", `lock on task ${lock.taskId} is no longer held`, { taskId: lock.taskId });
}
