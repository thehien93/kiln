import type { RunAction } from "../run/classify.ts";
import { backoffMs } from "../run/classify.ts";
import type { Failure } from "../run/state.ts";

/** Spec 4.4: the failure classes. */
export type FailureClass = "infra" | "env" | "verify" | "evaluate" | "spec" | "conflict" | "policy" | "security";

/** What the engine does for a class (spec 4.4, third column). `counts` is the counter the failure is charged to. */
export interface ClassAction {
  action: "retry_backoff" | "oops_then_block" | "back_to_implement" | "block_and_ask" | "rebase" | "block";
  counts: "infra" | "attempts" | "none";
}

/** The one table from failure_class to action. Nothing else in the engine decides an action from a class. */
export const FAILURE_ACTIONS: Readonly<Record<FailureClass, ClassAction>> = Object.freeze({
  infra: { action: "retry_backoff", counts: "infra" },
  env: { action: "oops_then_block", counts: "none" },
  verify: { action: "back_to_implement", counts: "attempts" },
  evaluate: { action: "back_to_implement", counts: "attempts" },
  spec: { action: "block_and_ask", counts: "none" },
  conflict: { action: "rebase", counts: "attempts" },
  policy: { action: "block", counts: "none" },
  security: { action: "block", counts: "none" },
});

export const FAILURE_CLASSES = Object.freeze(Object.keys(FAILURE_ACTIONS) as FailureClass[]);

export function isFailureClass(v: unknown): v is FailureClass {
  return typeof v === "string" && Object.hasOwn(FAILURE_ACTIONS, v);
}

/**
 * The class of a run action decided by `run/classify.ts` (actionFor). `attempt` (context exceeded, output invalid) has no
 * class of its own in the spec; it is charged like `verify`. `finished` is not a failure.
 */
export function classOfRunAction(a: RunAction): FailureClass | undefined {
  switch (a) {
    case "finished": return undefined;
    case "infra": return "infra";
    case "attempt": return "verify";
    case "env": return "env";
    case "policy": return "policy";
    default: { const never: never = a; throw new Error(`unhandled run action ${String(never)}`); }
  }
}

/**
 * The class of an error sorted by `classifyError` (run/state.ts), which stays the only place that reads errors.
 * A `config` error is `env` (the same as config_error in actionFor). A `bug` is not a failure of the task: undefined, it propagates.
 */
export function classOfFailure(f: Failure): FailureClass | undefined {
  switch (f.kind) {
    case "policy": return "policy";
    case "config": return "env";
    case "infra": return "infra";
    case "bug": return undefined;
    default: { const never: never = f.kind; throw new Error(`unhandled failure kind ${String(never)}`); }
  }
}

export { backoffMs };
