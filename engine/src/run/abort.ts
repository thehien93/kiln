import type { RunDeps } from "./types.ts";

/** The scheduler stopped this run (shutdown, stall, lost lease). Not a failure of the task: it propagates, counts nothing, writes nothing. */
export class RunAborted extends Error {
  constructor(reason: unknown) {
    super(`the run was stopped: ${reason instanceof Error ? reason.message : String(reason ?? "aborted")}`.slice(0, 300));
    this.name = "RunAborted";
  }
}

export const KEEPALIVE_MS = 30_000;

export function throwIfAborted(d: Pick<RunDeps, "signal">): void {
  if (d.signal?.aborted === true) throw new RunAborted(d.signal.reason);
}

const realEvery = (ms: number, fn: () => void): (() => void) => {
  const h = setInterval(fn, ms);
  h.unref();
  return () => clearInterval(h);
};

/**
 * Wait for a step the loop cannot see inside (a verify in its container, an evaluation): it ends when the step does, or at once with
 * `RunAborted` when the signal fires, so the loop returns inside the scheduler's grace time and the slot (and its containers) is
 * destroyed by `runTask`'s own cleanup. While the step runs, `onEvent` is called every KEEPALIVE_MS, but only for `limitMs`
 * (REQUIRED, see `step-limits.ts`: the step's own time limits plus a margin). A step that is still silent after that is stuck: the
 * keepalive stops, so the stall watch of the scheduler ends the run and frees the slot and the lease.
 * What the step returns, or throws, after the stop is dropped: nothing reads it and nothing is written for it.
 */
export async function abortable<T>(d: Pick<RunDeps, "signal" | "onEvent" | "now" | "every">, step: Promise<T>, limitMs: number): Promise<T> {
  // First of all: a step that fails after we stopped waiting (or before we started) is nobody's error, and must not be an unhandled rejection.
  step.catch(() => undefined);
  if (!Number.isFinite(limitMs) || limitMs <= 0) throw new RangeError("abortable needs a positive limit in ms");
  throwIfAborted(d);
  d.onEvent?.();
  const started = d.now();
  let stopBeat: (() => void) | undefined;
  stopBeat = d.onEvent === undefined ? undefined : (d.every ?? realEvery)(KEEPALIVE_MS, () => {
    if (d.now() - started >= limitMs) stopBeat?.();
    else d.onEvent?.();
  });
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new RunAborted(d.signal?.reason));
    d.signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([step, stopped]);
  } finally {
    stopBeat?.();
    if (onAbort !== undefined) d.signal?.removeEventListener("abort", onAbort);
  }
}
