import { setTimeout as delay } from "node:timers/promises";
import { StoreError, type Task } from "../store/index.ts";
import { abandonOwn, dispatchNext, reapExpired } from "./claim.ts";
import { createHeartbeat } from "./heartbeat.ts";
import type { DispatchDeps } from "./types.ts";

export const MAX_CONCURRENCY = 3;
export const HEARTBEAT_MS = 60_000;
export const STALL_MS = 5 * 60_000;
export const STALL_CHECK_MS = 10_000;

/** What the injected `runTask` gets for one claimed task. */
export interface RunContext {
  task: Task;
  worker: string;
  /** Aborts on shutdown, on a stall and when the lease is lost. `signal.reason` says which. */
  signal: AbortSignal;
  /** Call for every event the agent produces: it renews the lease and resets the stall clock. */
  event(): void;
  /** Run synchronous store writes for this task under the fencing token. Throws LEASE_LOST, writing nothing, when the lease is gone. */
  write<T>(fn: () => T): T;
}

export interface WorkerOptions {
  deps: DispatchDeps;
  runTask: (ctx: RunContext) => Promise<void>;
  /** Stops the loop. Running tasks get it through `ctx.signal` and are awaited. */
  signal: AbortSignal;
  /** Names the workers `${workerPrefix}-1` .. `-n`. */
  workerPrefix: string;
  concurrency?: number;
  /** Wait between polls when nothing can be dispatched. Resolves early (never rejects) when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Calls `fn` every `ms` until the returned function is called: the stall watch. */
  every?: (ms: number, fn: () => void) => () => void;
  /** Time in ms for the heartbeat and the stall clock. */
  nowMs?: () => number;
  pollMs?: number;
  heartbeatMs?: number;
  stallMs?: number;
  stallCheckMs?: number;
  /** Every failure of a worker or of a task. Required: nothing is swallowed. */
  onError: (err: unknown, info: { worker: string; taskId?: string }) => void;
}

const realSleep = (ms: number, signal: AbortSignal): Promise<void> => delay(ms, undefined, { signal }).catch(() => undefined);
const realEvery = (ms: number, fn: () => void): (() => void) => {
  const h = setInterval(fn, ms);
  return () => clearInterval(h);
};

/**
 * `concurrency` (at most 3) workers over one database. A worker's failure is reported and does not stop the others.
 * Resolves when `signal` aborted and every worker finished its current task.
 */
export async function runWorkers(o: WorkerOptions): Promise<void> {
  const n = o.concurrency ?? MAX_CONCURRENCY;
  if (!Number.isInteger(n) || n < 1 || n > MAX_CONCURRENCY) throw new RangeError(`concurrency must be 1..${MAX_CONCURRENCY}`);
  const heartbeatMs = o.heartbeatMs ?? HEARTBEAT_MS;
  const stallMs = o.stallMs ?? STALL_MS;
  // The last renewal can be one heartbeat older than the last event, and the stall watch runs every stallCheckMs.
  if (o.deps.leaseMs <= stallMs + heartbeatMs + (o.stallCheckMs ?? STALL_CHECK_MS)) {
    throw new RangeError("leaseMs must exceed stallMs + heartbeatMs + stallCheckMs, or a lease would end before a stall is noticed");
  }
  const loops: Promise<void>[] = [];
  for (let i = 1; i <= n; i++) loops.push(workerLoop(o, `${o.workerPrefix}-${i}`, heartbeatMs, stallMs));
  await Promise.all(loops);
}

async function workerLoop(o: WorkerOptions, worker: string, heartbeatMs: number, stallMs: number): Promise<void> {
  const sleep = o.sleep ?? realSleep;
  const pollMs = o.pollMs ?? 5_000;
  while (!o.signal.aborted) {
    let ran = false;
    try {
      reapExpired(o.deps);
      const { claimed } = dispatchNext(o.deps, worker);
      if (claimed) {
        ran = true;
        await runOne(o, worker, claimed.task, claimed.fence, heartbeatMs, stallMs);
      }
    } catch (err) {
      o.onError(err, { worker });
    }
    if (!ran && !o.signal.aborted) await sleep(pollMs, o.signal);
    else await new Promise<void>((r) => setImmediate(r)); // a task that comes back at once must not starve the event loop
  }
}

async function runOne(o: WorkerOptions, worker: string, task: Task, fence: number, heartbeatMs: number, stallMs: number): Promise<void> {
  const { deps } = o;
  const ctl = new AbortController();
  const signal = AbortSignal.any([o.signal, ctl.signal]);
  const nowMs = o.nowMs ?? Date.now;
  let stalled = false;
  const hb = createHeartbeat({
    now: nowMs, heartbeatMs, stallMs,
    renew: () => deps.store.renewLease(task.id, fence, new Date(deps.now().getTime() + deps.leaseMs).toISOString()),
    onRenewError: (err) => {
      o.onError(err, { worker, taskId: task.id });
      if (err instanceof StoreError && err.code === "LEASE_LOST") ctl.abort(err);
    },
  });
  const stopWatch = (o.every ?? realEvery)(o.stallCheckMs ?? STALL_CHECK_MS, () => {
    if (!stalled && hb.stalled()) {
      stalled = true;
      ctl.abort(new Error(`task ${task.id} produced no event for ${stallMs} ms`));
    }
  });
  const ctx: RunContext = { task, worker, signal, event: hb.event, write: (fn) => deps.store.withFence(task.id, fence, fn) };
  try {
    await o.runTask(ctx);
    if (stalled) abandonOwn(deps, task.id, fence, `stalled: no event for ${stallMs} ms`);
    else deps.store.releaseLease(task.id, fence);
  } catch (err) {
    o.onError(err, { worker, taskId: task.id });
    abandonOwn(deps, task.id, fence, `runTask failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    stopWatch();
  }
}
