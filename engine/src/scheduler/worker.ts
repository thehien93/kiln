import { setTimeout as delay } from "node:timers/promises";
import { StoreError, type Task, releaseLease, renewLease, withFence } from "../store/index.ts";
import type { Slot, SlotPool } from "../workspace/index.ts";
import { abandonOwn, dispatchNext, isActive, reapExpired } from "./claim.ts";
import { createHeartbeat } from "./heartbeat.ts";
import { releaseLeft, slotAvailability, type SlotAlert } from "./slots.ts";
import type { DispatchDeps } from "./types.ts";

export const MAX_CONCURRENCY = 3;
export const HEARTBEAT_MS = 60_000;
export const STALL_MS = 5 * 60_000;
export const STALL_CHECK_MS = 10_000;
/** A task that finds the pool full waits this long (stored as not_before) instead of being claimed again at once. */
export const SLOT_WAIT_MS = 10_000;
/** After the lease is lost or a stall, a runner that has not returned this long loses its slot (its containers are removed). */
export const ABORT_GRACE_MS = 30_000;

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
  /** The task's slot, when the workers run with a slot pool. */
  slot?: Slot;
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
  abortGraceMs?: number;
  /** The slot pool of the project. Without it the workers hand out no slots. `alert` is told of a slot that could not be removed. */
  slots?: { pool: SlotPool; alert: (a: SlotAlert) => void | Promise<void> };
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
export async function runWorkers(input: WorkerOptions): Promise<void> {
  // With a pool, dispatch asks the pool: a task is not claimed when no slot is free (quarantined slots do not count).
  const own = input.deps.slotAvailable;
  const o: WorkerOptions = input.slots ? { ...input, deps: { ...input.deps, slotAvailable: (t) => own(t) && slotAvailability(input.slots!.pool)(t) } } : input;
  const n = o.concurrency ?? MAX_CONCURRENCY;
  if (!Number.isInteger(n) || n < 1 || n > MAX_CONCURRENCY) throw new RangeError(`concurrency must be 1..${MAX_CONCURRENCY}`);
  const heartbeatMs = o.heartbeatMs ?? HEARTBEAT_MS;
  const stallMs = o.stallMs ?? STALL_MS;
  // The last renewal can be one heartbeat older than the last event, and the stall watch runs every stallCheckMs.
  if (o.deps.leaseMs <= stallMs + heartbeatMs + (o.stallCheckMs ?? STALL_CHECK_MS)) {
    throw new RangeError("leaseMs must exceed stallMs + heartbeatMs + stallCheckMs, or a lease would end before a stall is noticed");
  }
  const running = new Set<string>(); // tasks whose runner is still going: their slots have a live owner
  const loops: Promise<void>[] = [];
  for (let i = 1; i <= n; i++) loops.push(workerLoop(o, `${o.workerPrefix}-${i}`, heartbeatMs, stallMs, running));
  await Promise.all(loops);
}

async function workerLoop(o: WorkerOptions, worker: string, heartbeatMs: number, stallMs: number, running: Set<string>): Promise<void> {
  const sleep = o.sleep ?? realSleep;
  const pollMs = o.pollMs ?? 5_000;
  while (!o.signal.aborted) {
    let ran = false;
    try {
      reapExpired(o.deps);
      if (o.slots) await releaseLeft({ store: o.deps.store, ...o.slots, live: running });
      const { claimed } = dispatchNext(o.deps, worker);
      if (claimed) {
        ran = true;
        await runOne(o, worker, claimed.task, claimed.fence, heartbeatMs, stallMs, running);
      }
    } catch (err) {
      o.onError(err, { worker });
    }
    if (!ran && !o.signal.aborted) await sleep(pollMs, o.signal);
    else await new Promise<void>((r) => setImmediate(r)); // a task that comes back at once must not starve the event loop
  }
}

async function runOne(o: WorkerOptions, worker: string, task: Task, fence: number, heartbeatMs: number, stallMs: number, running: Set<string>): Promise<void> {
  const { deps } = o;
  const ctl = new AbortController();
  const signal = AbortSignal.any([o.signal, ctl.signal]);
  const nowMs = o.nowMs ?? Date.now;
  let stalled = false;
  const hb = createHeartbeat({
    now: nowMs, heartbeatMs, stallMs,
    renew: () => renewLease(deps.store, task.id, fence, deps.leaseMs),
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
  const ctx: RunContext = { task, worker, signal, event: hb.event, write: (fn) => withFence(deps.store, task.id, fence, fn) };
  running.add(task.id);
  try {
    if (o.slots && o.slots.pool.holders().includes(task.id)) {
      ctx.slot = await o.slots.pool.slotOf(task.id); // a task that comes back keeps the slot it was given: it is the same task's
    } else if (o.slots) {
      const got = await o.slots.pool.acquire(task.id);
      // Full is a wait, not a failure: give the lease back and let the task come again when a slot is free.
      if (got.kind === "full") { releaseLease(deps.store, task.id, fence, SLOT_WAIT_MS); return; }
      ctx.slot = got.slot;
    }
    await runUntilKilled(o, ctl, ctx);
    if (stalled) abandonOwn(deps, task.id, fence, `stalled: no event for ${stallMs} ms`);
    else if (!o.signal.aborted && noProgress(deps, task)) abandonOwn(deps, task.id, fence, "runTask returned and the task did not move");
    else releaseLease(deps.store, task.id, fence);
  } catch (err) {
    o.onError(err, { worker, taskId: task.id });
    abandonOwn(deps, task.id, fence, `runTask failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    stopWatch();
    running.delete(task.id);
    if (o.slots) await releaseLeft({ store: deps.store, ...o.slots, live: running }).catch((err: unknown) => o.onError(err, { worker, taskId: task.id }));
  }
}

/**
 * Runs the task. `ctx.signal` aborts on shutdown, on a lost lease and on a stall. A runner that has not returned
 * `abortGraceMs` after that keeps spending money, so with a pool its slot is removed (which stops its containers) and the
 * worker stops waiting for it. Without a pool there is nothing to remove: on shutdown the worker still stops waiting
 * (reported, so that `runWorkers` always ends); after a lost lease or a stall it keeps waiting, because moving on would
 * start a second runner on the same task while the first one is still alive.
 */
async function runUntilKilled(o: WorkerOptions, ctl: AbortController, ctx: RunContext): Promise<void> {
  const run = o.runTask(ctx);
  const slots = o.slots;
  const grace = o.abortGraceMs ?? ABORT_GRACE_MS;
  const info = { worker: ctx.worker, taskId: ctx.task.id };
  let settled = false;
  const timerCtl = new AbortController(); // stops the grace timer once the runner returned
  const guarded = run.finally(() => { settled = true; timerCtl.abort(); });
  const killed = new Promise<void>((resolve) => {
    const onAbort = (): void => {
      void (o.sleep ?? realSleep)(grace, timerCtl.signal).then(async () => {
        if (settled) return;
        if (!slots) {
          if (!o.signal.aborted) return; // lost lease or stall without a pool: keep waiting
          o.onError(new Error(`runTask ignored the shutdown for ${grace} ms: not waiting for it any longer`), info);
          resolve();
          return;
        }
        o.onError(new Error(`runTask ignored the abort for ${grace} ms: its slot is removed`), info);
        try {
          if ((await slots.pool.release(ctx.task.id)) === "quarantined") await slots.alert({ kind: "slot-quarantined", taskId: ctx.task.id });
        } catch (err) {
          o.onError(err, info);
        }
        resolve();
      });
    };
    if (ctx.signal.aborted) onAbort();
    else ctx.signal.addEventListener("abort", onAbort, { once: true });
  });
  await Promise.race([guarded, killed]);
}

/**
 * A runner that returns while the task is still in the state, stage and counters it was claimed with did nothing: running it
 * again at once would spend without end. It is a failure of the runner (the crash row, one infra retry, a backoff).
 */
function noProgress(deps: DispatchDeps, claimed: Task): boolean {
  const t = deps.store.getTask(claimed.id);
  return t !== undefined && isActive(t) && t.status === claimed.status && t.stage === claimed.stage
    && t.attempts === claimed.attempts && t.infra === claimed.infra && t.runs === claimed.runs;
}
