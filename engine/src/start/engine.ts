import { setTimeout as delay } from "node:timers/promises";
import { lockProjectSlots, runWorkers, unlockProjectSlots } from "../scheduler/index.ts";
import type { ProjectSlotsLock, SlotAlert, WorkerOptions } from "../scheduler/index.ts";
import { cleanText } from "../state/clean.ts";
import { StoreError } from "../store/index.ts";
import type { Store } from "../store/index.ts";
import type { SlotPool } from "../workspace/index.ts";
import { makeReporter } from "./report.ts";
import type { Reporter } from "./report.ts";

/** The engine could not start: nothing was dispatched. `code` tells a person what to do. */
export class EngineStartError extends Error {
  readonly code: "CONFIG" | "LOCKED" | "RECOVERY";
  constructor(code: EngineStartError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EngineStartError";
    this.code = code;
  }
}

export const DEFAULT_TICK_MS = 30_000;
/** Running agents get this long to stop after a shutdown; then the engine goes on to release the slots and exit. */
export const DEFAULT_STOP_MS = 30_000;

export type Stage = "config" | "lock" | "recovery" | "slots" | "first-tick" | "dispatch" | "stopped";

export type EngineOptions = {
  project: string;
  store: Store;
  signal: AbortSignal;
  redact: (text: string) => string;
  /** One line for a person (stderr). */
  line: (s: string) => void;
  /** Step 1: configuration and keys as `kiln doctor` checks them. Problems (one line each) refuse the start. */
  checkConfig: () => Promise<readonly string[]>;
  /** Step 3: engine-wide recovery of runs a dead engine left (`recoverEngine`). Runs under the project lock, before slots are touched. */
  recover: (lock: ProjectSlotsLock) => Promise<void>;
  /** Step 3: leftover slots (`startupSlots`); needs the proof of the lock. */
  leftoverSlots: (lock: ProjectSlotsLock) => Promise<void>;
  /** One pass of intake and reconciler. It may throw: that is an engine event and the next pass comes. */
  tick: () => Promise<void>;
  /** After each tick, before the next dispatch: finish what a dead engine left half done (a task in PR_OPEN whose draft PR is not open yet). It may throw: an engine event, and the next pass tries again. */
  finalizePass: () => Promise<void>;
  tickMs?: number;
  /** How often the project lock is renewed; default a third of its life. */
  lockRenewMs?: number;
  /** The scheduler's own options; `signal`, `workerPrefix` and `onError` are set here. */
  workers: Omit<WorkerOptions, "signal" | "workerPrefix" | "onError" | "slots"> & { slots: { pool: SlotPool; alert: (a: SlotAlert) => void | Promise<void> } };
  stopMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Called at each step of the start, in order (tests read the order). */
  stage?: (name: Stage) => void;
};

const realSleep = (ms: number, signal: AbortSignal): Promise<void> => delay(ms, undefined, { signal }).catch(() => undefined);

/** The passes still running: a tick that hangs on a network call must not hold the shutdown, and must not write after the store is closed. */
type Passes = { running: Set<Promise<void>>; closed: boolean; /** The `retryAt` of the rate limit that was already told. */ limitNoticed: number };

async function guarded(rep: Reporter, kind: string, fn: () => Promise<void>, passes?: Passes): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (passes?.closed === true) return; // the engine is gone: the store is closed, there is nowhere to write it
    // A rate limit is told once per window, not at every pass: the passes that follow fail at once and say nothing new.
    const retryAt = (e as { code?: unknown; retryAt?: unknown } | null)?.code === "RATE_LIMITED" ? (e as { retryAt?: unknown }).retryAt : undefined;
    if (passes !== undefined && typeof retryAt === "number") {
      if (retryAt === passes.limitNoticed) return;
      passes.limitNoticed = retryAt;
    }
    rep.error(kind, e);
  }
}

function takeLock(o: EngineOptions): ProjectSlotsLock {
  try {
    return lockProjectSlots(o.store, o.project);
  } catch (e) {
    if (e instanceof StoreError && e.code === "LOCK_HELD") {
      const d = e.details as { pid?: number; host?: string } | undefined;
      throw new EngineStartError("LOCKED", `project ${o.project} is already run by another engine or \`kiln run\` (pid ${String(d?.pid)} on ${String(d?.host)}): stop it first`, { cause: e });
    }
    throw e;
  }
}

/** Renews the project lock; a lost lock stops the engine, because another one may now own the slots. */
function keepLock(o: EngineOptions, lock: ProjectSlotsLock, rep: Reporter, stop: (reason: unknown) => void): () => void {
  const every = o.lockRenewMs ?? Math.max(10, Math.floor(o.store.lockTtlMs / 3));
  const h = setInterval(() => {
    try {
      o.store.renewTaskLock(lock.lock);
    } catch (e) {
      if (e instanceof StoreError && e.code === "LOCK_LOST") {
        rep.error("lock.lost", e);
        stop(e);
      } else rep.error("lock.renew-failed", e);
    }
  }, every);
  h.unref();
  return () => clearInterval(h);
}

async function tickLoop(o: EngineOptions, rep: Reporter, signal: AbortSignal, passes: Passes): Promise<void> {
  const sleep = o.sleep ?? realSleep;
  while (!signal.aborted) {
    await sleep(o.tickMs ?? DEFAULT_TICK_MS, signal);
    if (signal.aborted) return;
    await raceStop(signal, pass(o, rep, passes));
  }
}

/**
 * Waits for `p`, or for `signal` to abort, whichever is first. The listener is taken off again: the signal lives as long as the
 * engine and a pass comes every tick, so a listener left behind per pass would only grow.
 */
async function raceStop(signal: AbortSignal, p: Promise<void>): Promise<void> {
  const off = new AbortController();
  const stopped = new Promise<void>((r) => { if (signal.aborted) r(); else signal.addEventListener("abort", () => r(), { once: true, signal: off.signal }); });
  try {
    await Promise.race([p, stopped]);
  } finally {
    off.abort();
  }
}

/**
 * One pass: the tick, then the unfinished finalizations. Each failure is its own event; one does not skip the other.
 * The pass is tracked: a stop does not wait for a call that hangs, but the shutdown knows it is still running.
 */
function pass(o: EngineOptions, rep: Reporter, passes: Passes): Promise<void> {
  const p = (async () => {
    await guarded(rep, "tick.failed", o.tick, passes);
    await guarded(rep, "finalize.failed", o.finalizePass, passes);
  })();
  passes.running.add(p);
  void p.finally(() => passes.running.delete(p));
  return p;
}

/** Waits for the running passes, at most `ms`. Returns whether they all ended. */
async function settleWithin(passes: Passes, ms: number, sleep: NonNullable<EngineOptions["sleep"]>): Promise<boolean> {
  if (passes.running.size === 0) return true;
  const end = new AbortController();
  try {
    return await Promise.race([Promise.allSettled([...passes.running]).then(() => true), sleep(ms, end.signal).then(() => false)]);
  } finally {
    end.abort();
  }
}

async function releaseSlots(o: EngineOptions, rep: Reporter): Promise<void> {
  const { pool, alert } = o.workers.slots;
  for (const id of pool.holders()) {
    try {
      if ((await pool.release(id)) === "quarantined") await alert({ kind: "slot-quarantined", taskId: id });
    } catch (e) {
      rep.error("slot.release-failed", e, id);
    }
  }
}

/** Resolves "late" `ms` after `signal` aborted. */
async function lateAfter(signal: AbortSignal, ms: number, sleep: (ms: number, s: AbortSignal) => Promise<void>, end: AbortSignal): Promise<"late"> {
  await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener("abort", () => r(), { once: true })));
  await sleep(ms, end);
  return "late";
}

/** Waits for the workers and the tick loop to end after the stop; "late" when they did not within `stopMs`. */
async function runUntilStopped(o: EngineOptions, signal: AbortSignal, running: Promise<unknown>[]): Promise<"stopped" | "late"> {
  const end = new AbortController();
  const done = Promise.all(running).then(() => "stopped" as const);
  try {
    return await Promise.race([done, lateAfter(signal, o.stopMs ?? DEFAULT_STOP_MS, o.sleep ?? realSleep, end.signal)]);
  } finally {
    end.abort();
  }
}

/** After the stop: the passes still running are told about, and the slots go, unless the lock was lost (lesson AN: they are not ours then). */
async function settleShutdown(o: EngineOptions, rep: Reporter, passes: Passes, winner: "stopped" | "late", lost: boolean): Promise<void> {
  const stopMs = o.stopMs ?? DEFAULT_STOP_MS;
  if (!(await settleWithin(passes, stopMs, o.sleep ?? realSleep))) rep.event("shutdown.late", cleanText(`a tick did not stop within ${stopMs} ms: it is left, and what it still writes is dropped`, o.redact, 200));
  if (winner === "late") rep.event("shutdown.late", cleanText(`running work did not stop within ${stopMs} ms: its slots are removed`, o.redact, 200));
  if (lost) rep.event("slots.left", cleanText("the project lock was lost: the slots of this engine were left alone, the engine that owns the project now cleans them", o.redact, 200));
  else await releaseSlots(o, rep);
}

/**
 * The whole engine of one project. Start order (issue #155): configuration, the project lock, recovery, leftover slots,
 * the first tick, and only then the first dispatch. Returns the exit code after `signal` aborted: workers stopped, slots
 * released, lock released. A failing tick or worker is an engine event and never ends the process.
 */
export async function startEngine(o: EngineOptions): Promise<number> {
  const rep = makeReporter({ store: o.store, project: o.project, redact: o.redact, line: o.line });
  const problems = await o.checkConfig();
  if (problems.length > 0) throw new EngineStartError("CONFIG", problems.join("\n"));
  o.stage?.("config");
  const lock = takeLock(o);
  o.stage?.("lock");
  const stopCtl = new AbortController();
  const signal = AbortSignal.any([o.signal, stopCtl.signal]);
  let lost = false;
  const passes: Passes = { running: new Set(), closed: false, limitNoticed: 0 };
  const unkeep = keepLock(o, lock, rep, (r) => { lost = true; stopCtl.abort(r); });
  try {
    try {
      await o.recover(lock);
      o.stage?.("recovery");
      await o.leftoverSlots(lock);
      o.stage?.("slots");
    } catch (e) {
      throw new EngineStartError("RECOVERY", `recovery failed, nothing was dispatched: ${cleanText(e instanceof Error ? e.message : String(e), o.redact, 300)}`, { cause: e });
    }
    await raceStop(signal, pass(o, rep, passes)); // a stop during a call that hangs is not held back by it
    o.stage?.("first-tick");
    if (signal.aborted) {
      if (!(await settleWithin(passes, o.stopMs ?? DEFAULT_STOP_MS, o.sleep ?? realSleep))) rep.event("shutdown.late", cleanText(`a tick did not stop within ${o.stopMs ?? DEFAULT_STOP_MS} ms: it is left, and what it still writes is dropped`, o.redact, 200));
      return lost ? 1 : 0;
    }
    o.stage?.("dispatch");
    const workers = runWorkers({ ...o.workers, signal, workerPrefix: `${o.project}-w`, onError: (err, info) => { if (!passes.closed) rep.error("worker.failed", err, info.taskId); } })
      .catch((e: unknown) => { stopCtl.abort(e); throw e; }); // a refused option must not leave the tick loop running
    const ticks = tickLoop(o, rep, signal, passes);
    const winner = await runUntilStopped(o, signal, [workers, ticks]);
    await settleShutdown(o, rep, passes, winner, lost);
    o.stage?.("stopped");
    return lost ? 1 : 0;
  } finally {
    passes.closed = true;
    unkeep();
    unlockProjectSlots(o.store, lock);
  }
}
