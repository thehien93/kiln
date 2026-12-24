import type { CleanText } from "./clean.ts";
import { redactorOf } from "./clean.ts";
import { applyTransition, baseContext, decide, taskView } from "../state/index.ts";
import type { DecideContext, Transition } from "../state/index.ts";
import { spentUsd } from "./limits.ts";
import type { RunDeps } from "./types.ts";

/** Facts of the decision that the loop knows and the table's guards read. */
export type Facts = Partial<Pick<DecideContext, "newStepsDone" | "oopsUsed" | "contractObjectedBefore" | "skipsPlan" | "depsSatisfied" | "everClaimed">>;

/** decide() refused the event: a bug of the loop (it asked for a transition the table does not have), never a failure of the task. */
export class TransitionRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TransitionRefused";
    this.code = code;
  }
}

/**
 * The only way run/ changes the state of its task (spec 4.2): decide from the table, then write state, counters and
 * the `task.transition` event in one transaction. The task is read here, after the last run reservation, so the
 * decision is made on the row that is written. Ceilings are applied by the table: the result may be BLOCKED.
 */
export function move(d: RunDeps, event: string, facts: Facts = {}, detail?: CleanText): Transition {
  const id = d.cfg.task.task_id;
  const task = d.store.getTask(id);
  if (task === undefined) throw new TransitionRefused("no-task", `task ${id} is not in the store`);
  const l = d.cfg.limits;
  const ctx: DecideContext = {
    ...baseContext({ maxAttempts: l.max_attempts, maxInfra: l.max_infra_retries, maxMergeLaps: l.max_merge_laps }, redactorOf(d.agentEnv)),
    budgetExhausted: spentUsd(d.store, d.cfg, id) >= l.task_budget_usd, ...facts,
  };
  const seen = taskView(task);
  const r = decide(seen, { name: event, ...(detail === undefined ? {} : { detail }) }, ctx);
  if (r.kind === "refused") throw new TransitionRefused(r.code, `${event} from ${task.status}${task.stage === null ? "" : `[${task.stage}]`}: ${r.message}`);
  applyTransition(d.store, id, seen, r);
  return r;
}

/** Try an event; undefined when the table has no such row for the current position (used where the position may differ, e.g. a week 1 row). */
export function tryMove(d: RunDeps, event: string, facts: Facts = {}, detail?: CleanText): Transition | undefined {
  try {
    return move(d, event, facts, detail);
  } catch (e) {
    if (e instanceof TransitionRefused) return undefined;
    throw e;
  }
}
