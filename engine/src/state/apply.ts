import type { Store, Task } from "../store/index.ts";
import { TRANSITION_EVENT, type Transition, type TaskView, type TransitionPayload } from "./types.ts";

/** The `task.transition` payload of the frozen contract: absent values are left out. */
export function transitionPayload(t: Transition): TransitionPayload {
  const p: TransitionPayload = { from: t.from, to: t.to, event: t.event, attempts: t.attempts, infra: t.infra };
  if (t.stage !== null) p.stage = t.stage;
  if (t.resumeStage !== null) p.resumeStage = t.resumeStage;
  if (t.reason !== undefined) p.reason = t.reason;
  if (t.failureClass !== undefined) p.failure_class = t.failureClass;
  if (t.detail !== undefined) p.detail = t.detail;
  return p;
}

/**
 * Apply a decided transition: state, stage, counters and the event `task.transition` in one sqlite transaction.
 * `seen` is the TaskView the decision was made on; if the task changed since (another writer, another tick), this
 * throws StoreError STALE_TRANSITION and writes nothing. The caller decides again from the fresh row.
 */
export function applyTransition(store: Store, taskId: string, seen: TaskView, t: Transition): Task {
  if (seen.state !== t.from) throw new TypeError(`transition from ${t.from} does not fit the task seen in ${seen.state}`);
  return store.commitTransition({
    taskId,
    expected: {
      status: seen.state, stage: seen.stage, resumeStage: seen.resumeStage, attempts: seen.attempts, infra: seen.infra,
      mergeLaps: seen.mergeLaps, maxRuns: seen.maxRuns, runs: seen.runs,
    },
    next: { status: t.to, stage: t.stage, resumeStage: t.resumeStage, attempts: t.attempts, infra: t.infra, mergeLaps: t.mergeLaps, maxRuns: t.maxRuns },
    eventType: TRANSITION_EVENT,
    payload: transitionPayload(t),
  });
}
