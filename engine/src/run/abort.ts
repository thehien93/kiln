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

/**
 * Wait for a step the loop cannot see inside (a verify in its container, an evaluation): it ends when the step does, or at once with
 * `RunAborted` when the signal fires, so the loop returns inside the scheduler's grace time and the slot (and its containers) is
 * destroyed by `runTask`'s own cleanup. While the step runs, `onEvent` is called every KEEPALIVE_MS: those steps have their own
 * time limits (the verify stage timeout, the evaluator's stall limit), and the scheduler's stall clock must not kill them first.
 */
export async function abortable<T>(d: Pick<RunDeps, "signal" | "onEvent">, step: Promise<T>): Promise<T> {
  throwIfAborted(d);
  d.onEvent?.();
  const timer = d.onEvent === undefined ? undefined : setInterval(() => d.onEvent?.(), KEEPALIVE_MS);
  timer?.unref();
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new RunAborted(d.signal?.reason));
    d.signal?.addEventListener("abort", onAbort, { once: true });
  });
  step.catch(() => undefined);
  try {
    return await Promise.race([step, stopped]);
  } finally {
    clearInterval(timer);
    if (onAbort !== undefined) d.signal?.removeEventListener("abort", onAbort);
  }
}
