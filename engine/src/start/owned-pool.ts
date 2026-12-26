import type { ProjectSlotsLock } from "../scheduler/index.ts";
import { StoreError } from "../store/index.ts";
import type { Store } from "../store/index.ts";
import type { SlotPool } from "../workspace/index.ts";

/** What the pool is allowed to do depends on one thing: the project lock is still this engine's. Set once the engine holds it. */
export type PoolOwner = { lock: ProjectSlotsLock | undefined };

/**
 * The pool of an engine, made so that it touches docker only while the project lock is ours (lesson AN). After a lock is
 * lost another engine may own the project, and the slot names (`s0`, `s1`) are the same: removing or making "our" slot
 * would remove or make theirs, and a failed removal would quarantine their slot. The lock is renewed at each call, which
 * is also the check: LOCK_LOST means somebody else holds it. Read-only calls stay free.
 */
export function ownedPool(pool: SlotPool, store: Store, owner: PoolOwner): SlotPool {
  const mine = (): boolean => {
    if (owner.lock === undefined) return false;
    try {
      store.renewTaskLock(owner.lock.lock);
      return true;
    } catch (e) {
      if (e instanceof StoreError && e.code === "LOCK_LOST") return false;
      throw e;
    }
  };
  return {
    ...pool,
    acquire: async (taskId) => {
      if (!mine()) throw new Error("the project lock is not held: no slot is made");
      return await pool.acquire(taskId);
    },
    release: async (taskId) => (mine() ? await pool.release(taskId) : "none"),
    retryQuarantined: async (slotId) => (mine() ? await pool.retryQuarantined(slotId) : false),
    removeIfIdle: async (slotId, isLive) => (mine() ? await pool.removeIfIdle(slotId, isLive) : "busy"),
  };
}
