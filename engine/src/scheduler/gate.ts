import { projectBreaker, type BreakerDecision } from "../recovery/index.ts";
import type { Store, Task } from "../store/index.ts";
import type { MayDispatch } from "./types.ts";

/**
 * A task goes only when the breaker is "closed". "open" and "undecided" (the limit was reached before the streak was
 * decided) both stop the dispatch of the project; the reason carries the breaker's own notice, so the caller can tell a person.
 */
export function breakerGate(decision: BreakerDecision): MayDispatch {
  if (decision.status === "closed") return { allow: true };
  const status: string = decision.status;
  if (status === "open" || status === "undecided") return { allow: false, reason: `breaker-${status}: ${(decision as { notice: string }).notice}` };
  return { allow: false, reason: `breaker-unknown: ${status}` };
}

/** The `mayDispatch` hook for the circuit breaker: reads the project's recent events each time, so a restart changes nothing. */
export function breakerHook(store: Store): (task: Task) => MayDispatch {
  return (task) => breakerGate(projectBreaker(store, task.project));
}
