import { StoreError } from "../store/index.ts";
import type { Store, TaskLock } from "../store/index.ts";

/**
 * `kiln run` holds two locks for hours (the project and the task). Only a write renews the task lock, and an agent step can
 * go hours without one, so a timer renews both, well under the lock's life. When a renewal says LOCK_LOST another engine owns
 * the project now: `onLost` is called once and the timer stops. Any other error is shown, never swallowed, and the next tick tries again.
 * Returns the function that stops the timer (call it on every path; the timer is unref'ed so it can never keep the process alive).
 */
export function keepLocks(o: { store: Store; locks: readonly TaskLock[]; everyMs?: number; onLost: (e: StoreError) => void; onError?: (e: unknown) => void }): () => void {
  const every = o.everyMs ?? Math.floor(o.store.lockTtlMs / 3);
  if (!(every > 0 && every < o.store.lockTtlMs)) throw new RangeError(`the renewal period (${every} ms) must be positive and shorter than the lock's life (${o.store.lockTtlMs} ms)`);
  let stopped = false;
  const timer = setInterval(() => {
    for (const l of o.locks) {
      try {
        o.store.renewTaskLock(l);
      } catch (e) {
        if (e instanceof StoreError && e.code === "LOCK_LOST") {
          stop();
          o.onLost(e);
          return;
        }
        (o.onError ?? ((x: unknown) => void process.stderr.write(`kiln: could not renew a lock: ${x instanceof Error ? x.message : String(x)}\n`)))(e);
      }
    }
  }, every);
  timer.unref();
  function stop(): void {
    if (!stopped) clearInterval(timer);
    stopped = true;
  }
  return stop;
}
