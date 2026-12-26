import { StoreError, assertCleanText, type Store, type Task, type TransitionCommit } from "../store/index.ts";
import { EVENTS, FAILURE_CLASSES, RESUME_STAGES, STAGES, STATES, TRANSITION_EVENT, type TaskView, type Transition, type TransitionPayload } from "./types.ts";

const bad = (message: string): StoreError => new StoreError("INVALID_ARGUMENT", message);
const oneOf = (list: readonly string[], v: unknown): boolean => typeof v === "string" && list.includes(v);
const count = (v: unknown): boolean => Number.isInteger(v) && (v as number) >= 0;

/**
 * Run-time check of a transition that a caller may have built by hand (the types cannot see a cast): known states, a known
 * event, counters, and a reason plus a failure class exactly when the target is BLOCKED. Throws before anything is written.
 */
export function assertTransition(t: Transition): void {
  if (t.kind !== "transition") throw bad("not a transition");
  if (!oneOf(STATES, t.from) || !oneOf(STATES, t.to)) throw bad(`unknown state in ${String(t.from)} -> ${String(t.to)}`);
  if (!oneOf(EVENTS, t.event)) throw bad(`unknown event ${JSON.stringify(t.event)}`);
  if (t.stage !== null && !oneOf(STAGES, t.stage)) throw bad(`unknown stage ${JSON.stringify(t.stage)}`);
  if (t.resumeStage !== null && !oneOf(RESUME_STAGES, t.resumeStage)) throw bad(`unknown resume stage ${JSON.stringify(t.resumeStage)}`);
  if ((t.to === "RUNNING") !== (t.stage !== null)) throw bad(`stage ${String(t.stage)} does not fit state ${t.to}`);
  for (const k of ["attempts", "infra", "mergeLaps", "maxRuns"] as const) if (!count(t[k])) throw bad(`${k} must be a non-negative integer`);
  const blocked = t.to === "BLOCKED";
  if (blocked !== (t.failureClass !== undefined)) throw bad(blocked ? "a transition to BLOCKED needs a failure class" : "only a transition to BLOCKED has a failure class");
  if (blocked && !oneOf(FAILURE_CLASSES, t.failureClass)) throw bad(`unknown failure class ${JSON.stringify(t.failureClass)}`);
  assertCleanText("reason", t.reason);
  assertCleanText("detail", t.detail);
  if (blocked !== (t.reason !== undefined)) throw bad(blocked ? "a transition to BLOCKED needs a reason" : "only a transition to BLOCKED has a reason");
}

/** The `task.transition` payload of the frozen contract: absent values are left out. */
export function transitionPayload(t: Transition): TransitionPayload {
  const p = { from: t.from, event: t.event, attempts: t.attempts, infra: t.infra } as Record<string, unknown>;
  p.to = t.to;
  if (t.stage !== null) p.stage = t.stage;
  if (t.resumeStage !== null) p.resumeStage = t.resumeStage;
  if (t.reason !== undefined) p.reason = t.reason;
  if (t.failureClass !== undefined) p.failure_class = t.failureClass;
  if (t.detail !== undefined) p.detail = t.detail;
  return p as unknown as TransitionPayload;
}

/**
 * The store commit of a decided transition, checked but not written. For a caller that must write more in the same
 * transaction (the scheduler's lease change): `applyTransition` is this followed by `store.commitTransition`.
 */
export function transitionCommit(taskId: string, seen: TaskView, t: Transition, actor?: string): TransitionCommit {
  assertTransition(t);
  if (seen.state !== t.from) throw new TypeError(`transition from ${t.from} does not fit the task seen in ${seen.state}`);
  return {
    taskId,
    expected: {
      status: seen.state, stage: seen.stage, resumeStage: seen.resumeStage, attempts: seen.attempts, infra: seen.infra,
      mergeLaps: seen.mergeLaps, maxRuns: seen.maxRuns, runs: seen.runs,
    },
    next: { status: t.to, stage: t.stage, resumeStage: t.resumeStage, attempts: t.attempts, infra: t.infra, mergeLaps: t.mergeLaps, maxRuns: t.maxRuns },
    eventType: TRANSITION_EVENT,
    payload: transitionPayload(t),
    ...(actor === undefined ? {} : { actor }),
  };
}

/**
 * Apply a decided transition: state, stage, counters and the event `task.transition` in one sqlite transaction.
 * `seen` is the TaskView the decision was made on; if the task changed since (another writer, another tick), this
 * throws StoreError STALE_TRANSITION and writes nothing. The caller decides again from the fresh row.
 */
export function applyTransition(store: Store, taskId: string, seen: TaskView, t: Transition, actor?: string): Task {
  return store.commitTransition(transitionCommit(taskId, seen, t, actor));
}
