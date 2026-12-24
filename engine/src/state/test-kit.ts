import { baseContext } from "./context.ts";
import type { Action, DecideContext, FailureClass, ResumeStage, Stage, State, TaskView } from "./types.ts";

// Shared by the state tests. Counters are all different (attempts 2, infra 3, laps 4) so a swapped counter shows.
export const LIMITS = { maxAttempts: 9, maxInfra: 9, maxMergeLaps: 9 };

export function task(state: State, o: Partial<TaskView> = {}): TaskView {
  return { state, stage: null, resumeStage: null, attempts: 2, infra: 3, runs: 1, maxRuns: 10, mergeLaps: 4, ...o };
}

/** A redactor that hides one known token, enough to see that the pipeline calls it. */
export const REDACT = (text: string): string => text.replaceAll("hunter2", "[redacted]");

export function ctxWith(o: Partial<DecideContext> = {}): DecideContext {
  return { ...baseContext(LIMITS, REDACT), ...o };
}

export interface Case {
  /** Hand-written from the spec table: the row that must decide. */
  row: string;
  from: TaskView;
  event: string;
  ctx?: Partial<DecideContext>;
  to: State;
  stage?: Stage | null;
  resume?: ResumeStage | null;
  attempts?: number;
  infra?: number;
  laps?: number;
  maxRuns?: number;
  reason?: string;
  /** failure_class of a transition into BLOCKED, typed from spec 4.4. */
  fc?: FailureClass;
  actions?: readonly Action[];
}
