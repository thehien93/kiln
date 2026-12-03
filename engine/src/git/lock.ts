import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { GitError } from "./errors.ts";

export interface LockOptions {
  timeoutMs?: number;
  pollMs?: number;
}

interface Hold {
  released: boolean;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_MS = 20;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

// Holds owned by the current async call chain, so nested writes do not deadlock.
const holds = new AsyncLocalStorage<ReadonlyMap<string, Hold>>();

function isBusy(e: unknown): boolean {
  const code = (e as { errcode?: unknown }).errcode;
  return typeof code === "number" && ((code & 0xff) === SQLITE_BUSY || (code & 0xff) === SQLITE_LOCKED);
}

async function acquire(path: string, opts: LockOptions): Promise<DatabaseSync> {
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const poll = opts.pollMs ?? DEFAULT_POLL_MS;
  for (;;) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path, { timeout: 0 });
      db.exec("BEGIN EXCLUSIVE");
      return db;
    } catch (e) {
      try { db?.close(); } catch { /* connection already unusable */ }
      if (!isBusy(e)) throw e;
    }
    if (Date.now() >= deadline) {
      throw new GitError("LOCK_TIMEOUT", "timed out waiting for the project git lock");
    }
    await sleep(poll + Math.floor(Math.random() * poll));
  }
}

/**
 * Run `fn` while holding the project's write lock.
 *
 * The lock is an EXCLUSIVE transaction on a dedicated SQLite file, which is an
 * OS file lock: it works across processes and the kernel drops it when the
 * holder dies, so there is no stale-lock detection to get wrong. Nested calls
 * from inside `fn` reuse the hold; once `fn` settles the hold is marked
 * released so a stray promise cannot later run "under" a lock that is gone.
 */
export async function withLock<T>(lockPath: string, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const key = resolve(lockPath);
  const current = holds.getStore();
  const existing = current?.get(key);
  if (existing && !existing.released) return await fn();

  const db = await acquire(key, opts);
  const hold: Hold = { released: false };
  const next = new Map(current ?? []);
  next.set(key, hold);
  try {
    return await holds.run(next, fn);
  } finally {
    hold.released = true;
    try {
      db.exec("ROLLBACK");
    } finally {
      db.close();
    }
  }
}
