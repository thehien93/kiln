import type { Limits } from "../state/index.ts";
import type { Store, Task } from "../store/index.ts";

export type MayDispatch = { allow: true } | { allow: false; reason: string };

/** Everything the scheduler needs from outside. Time and the hooks of other modules are injected. */
export interface DispatchDeps {
  store: Store;
  /** The `depends_on` of a task (from its task.yaml, owned by intake). */
  dependsOn: (task: Task) => readonly string[];
  isPaused: (project: string) => boolean;
  /** Budget (#37) and circuit breaker (#35) plug in here. Asked last, only for a task that would otherwise run. */
  mayDispatch: (task: Task) => MayDispatch;
  limits: { global: number; perProject: number };
  /** The state machine's ceilings. */
  decideLimits: Limits;
  /** False when the task needs a slot and none is free: it waits, at no cost to its counters. Required: `() => true` says "no slot limit" in plain sight; `runWorkers` with a pool adds the pool's own answer. */
  slotAvailable: (task: Task) => boolean;
  /** Removes secrets from the free text a crash carries (a thrown error message is untrusted). */
  redact: (text: string) => string;
  /** Lease length. Must be longer than the stall timeout plus the heartbeat period plus the stall check period, so a stall is noticed before the lease ends. */
  leaseMs: number;
}

export type SkipReason = "paused" | "deps" | "limit-project" | "limit-global" | "hook" | "lost-race" | "refused" | "backoff" | "slots-full";

export interface Skip {
  taskId: string;
  reason: SkipReason;
  detail?: string;
}

export interface Claimed {
  task: Task;
  fence: number;
  leaseUntil: string;
}

export const ACTIVE_STATES = ["PREPARING", "RUNNING", "VERIFYING", "EVALUATING"] as const;
