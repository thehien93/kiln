import type { TransitionCommit } from "../store/index.ts";
import { transitionPayload, TRANSITION_EVENT, type TaskView, type Transition } from "../state/index.ts";

/** The store commit of a decided transition, without applying it: the lease calls write it with the lease change. */
export function transitionCommit(taskId: string, seen: TaskView, t: Transition): TransitionCommit {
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
  };
}
