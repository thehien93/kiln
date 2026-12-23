import type { Store, StoreEvent } from "../store/index.ts";
import { isFailureClass } from "./table.ts";
import type { FailureClass } from "./table.ts";

/** Event types the breaker reads. A task failed = it was blocked; it succeeded = it reached a PR or beyond. */
export const BREAKER_EVENT_TYPES = Object.freeze(["task.blocked", "task.transition", "task.completed", "task.merged", "pr.opened", "human.intervention"]);
export const BREAKER_RESET_KIND = "breaker_reset";
const SUCCESS_STATES = new Set(["PR_OPEN", "AWAIT_HUMAN", "MERGED", "DONE"]);
const NOTICE_TASKS = 10;

/**
 * Only reasons that name one class without doubt. Everything else is unclassified, unless the event carries
 * `failure_class` itself: guessing would let a breaker trip on a mix of causes.
 */
export const REASON_CLASS: Readonly<Record<string, FailureClass>> = Object.freeze({
  max_infra_retries: "infra", env_error: "env", policy: "policy", security: "security", spec: "spec",
});

export type BreakerDecision =
  | { open: false; streak: { failureClass: FailureClass; tasks: number } | null }
  | { open: true; failureClass: FailureClass; tasks: string[]; notice: string };

type Outcome = { kind: "fail"; task: string; cls: FailureClass | undefined } | { kind: "ok" } | { kind: "reset" };

function obj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

function failClass(p: Record<string, unknown>): FailureClass | undefined {
  if (isFailureClass(p.failure_class)) return p.failure_class;
  return typeof p.reason === "string" && Object.hasOwn(REASON_CLASS, p.reason) ? REASON_CLASS[p.reason] : undefined;
}

function outcomeOf(e: StoreEvent): Outcome | undefined {
  const p = obj(e.payload);
  switch (e.type) {
    case "task.blocked": return { kind: "fail", task: e.taskId, cls: failClass(p) };
    case "task.transition":
      if (p.to === "BLOCKED") return { kind: "fail", task: e.taskId, cls: failClass(p) };
      return typeof p.to === "string" && SUCCESS_STATES.has(p.to) ? { kind: "ok" } : undefined;
    case "task.completed": case "task.merged": case "pr.opened": return { kind: "ok" };
    case "human.intervention": return p.kind === BREAKER_RESET_KIND ? { kind: "reset" } : undefined;
    default: return undefined;
  }
}

/**
 * Pure: the breaker of one project from its events, oldest first. Open when the last `threshold` tasks that ended all failed
 * with the same class. Resets (what closes it again): a task that succeeded after the streak, a failure of another class or
 * without a class (it starts a streak of its own), or a person's `human.intervention` with kind `breaker_reset`.
 * One task counts once: its `task.blocked` and its transition to BLOCKED are one failure.
 */
export function evaluateBreaker(events: readonly StoreEvent[], threshold: number): BreakerDecision {
  if (!Number.isInteger(threshold) || threshold < 1) throw new RangeError("threshold must be an integer >= 1");
  let cls: FailureClass | undefined;
  let tasks: string[] = [];
  let lastFail: string | undefined;
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    const o = outcomeOf(e);
    if (o === undefined) continue;
    if (o.kind !== "fail") { cls = undefined; tasks = []; lastFail = undefined; continue; }
    // The second event of one failure (blocked, then the transition) may carry less than the first: it is the same failure.
    if (o.cls === undefined && o.task === lastFail && cls !== undefined) continue;
    lastFail = o.task;
    if (o.cls === undefined) { cls = undefined; tasks = [o.task]; continue; }
    if (o.cls !== cls) { cls = o.cls; tasks = [o.task]; continue; }
    if (!tasks.includes(o.task)) tasks = [...tasks, o.task];
  }
  if (cls === undefined) return { open: false, streak: null };
  if (tasks.length < threshold) return { open: false, streak: { failureClass: cls, tasks: tasks.length } };
  const shown = tasks.slice(-NOTICE_TASKS).join(", ");
  const notice = `Dispatch stopped: the last ${tasks.length} tasks of this project failed with class "${cls}" (${shown}). `
    + `It resumes when a task succeeds or a person records ${BREAKER_RESET_KIND}.`;
  return { open: true, failureClass: cls, tasks, notice };
}

/** Reads the project's events from the store (so a restart changes nothing) and evaluates them. */
export function projectBreaker(store: Pick<Store, "listProjectEvents">, project: string, threshold: number): BreakerDecision {
  return evaluateBreaker(store.listProjectEvents(project, BREAKER_EVENT_TYPES), threshold);
}

/** The event a person's reset appends (the caller writes it on any task of the project). */
export function breakerResetEvent(by: string): { type: string; payload: { kind: string; by: string } } {
  if (by.length === 0) throw new RangeError("by must not be empty");
  return { type: "human.intervention", payload: { kind: BREAKER_RESET_KIND, by } };
}
