import { StoreError } from "../store/index.ts";
import type { Store, TaskLock } from "../store/index.ts";

declare const fenced: unique symbol;

/** A store whose every write goes through `write`: the lease (scheduler) or the lock (`kiln run`) is checked in the same transaction. The raw `Store` does not fit this type. */
export type FencedStore = Store & { readonly [fenced]: true };

/** Runs store writes (synchronous, store calls only) after checking that the right to write is still held. A lost right throws LEASE_LOST or LOCK_LOST and writes nothing. */
export type WriteFn = <T>(fn: () => T) => T;

/**
 * The methods that only read, or only close the handle. EVERY other method of the store, and any method added later, is a
 * write: it goes through `write`. The list is explicit on purpose: a new method that nobody classified is fenced, never open.
 */
export const READ_METHODS: ReadonlySet<string> = new Set([
  "close", "getTask", "spendWithin", "openRunsBefore", "reservedUsd", "getRun", "listRuns", "listOpenRuns", "listEvents", "listProjectEvents",
  "listHandoffs", "getPushState", "lockTtlMs",
]);

/**
 * The lock methods: they take a lock on ANOTHER key (the slots of a project, `startupSlots`) with their own proof and their own
 * transaction, so they neither need the task's right to write nor can run inside its transaction (BEGIN does not nest).
 */
export const LOCK_METHODS: ReadonlySet<string> = new Set(["acquireTaskLock", "renewTaskLock", "releaseTaskLock", "withTaskLock"]);

export function fencedStore(store: Store, write: WriteFn): FencedStore {
  return new Proxy(store, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== "function" || typeof prop !== "string" || READ_METHODS.has(prop) || LOCK_METHODS.has(prop)) return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      return (...args: unknown[]) => write(() => (v as (...a: unknown[]) => unknown).apply(target, args));
    },
  }) as FencedStore;
}

/**
 * The write of `kiln run`, which has no scheduler: it holds the task lock, and each write first checks (in the same
 * transaction) that nobody took the lock over. The proof of the lock is a required argument: there is no write without one.
 * Named limit: the lock fences one engine host (see store/lock.ts); the scheduler's lease token is the stronger check.
 */
export function lockedWrite(store: Store, proof: TaskLock): WriteFn {
  return <T>(fn: () => T): T => {
    if (proof.taskId === "") throw new StoreError("INVALID_ARGUMENT", "a lock proof names its task");
    return store.transaction(() => {
      store.renewTaskLock(proof);
      return fn();
    });
  };
}
