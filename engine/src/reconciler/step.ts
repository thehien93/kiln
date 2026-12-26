import { StoreError } from "../store/index.ts";
import type { Store, Task } from "../store/index.ts";
import type { Finding, TickReport } from "./types.ts";
import { applyTransition, baseContext, decide, lastBlock, taskView } from "../state/index.ts";
import type { DecideContext, Limits, RefusalCode, Transition } from "../state/index.ts";
import { tableEvent } from "./events.ts";
import type { TaskFacts } from "./facts.ts";

export type StepResult =
  | { kind: "applied"; task: Task; transition: Transition }
  | { kind: "refused"; code: RefusalCode; message: string }
  /** The task changed since it was read (another writer): nothing was written, the next tick decides again. */
  | { kind: "stale" };

export interface StepFacts {
  limits: Limits;
  redact: (text: string) => string;
  facts: TaskFacts;
  /** The PR was found on GitHub or recorded by the store. */
  hasOpenPr?: boolean;
  closedByEngine?: boolean;
  /** Who did the act when the event is a person's (a login). Absent: the intervention says `unknown`. */
  actor?: string;
}

/**
 * The one way the reconciler changes a task: decide with the state module, apply with the state module. `proposed`
 * may be a name that `pr/` or `intake/` proposed. A refusal is returned, never thrown and never ignored by the caller.
 */
export function step(store: Store, task: Task, proposed: string, f: StepFacts, detail?: string): StepResult {
  const ctx: DecideContext = {
    ...baseContext(f.limits, f.redact), everClaimed: f.facts.everClaimed, hasOpenPr: f.hasOpenPr ?? f.facts.prNumbers.length > 0,
    closedByEngine: f.closedByEngine ?? f.facts.engineClosedPr, hasMergedEvent: f.facts.merged.length > 0,
    ...lastBlock(f.facts.events),
  };
  const view = taskView(task);
  const d = decide(view, { name: tableEvent(proposed), ...(detail === undefined ? {} : { detail }) }, ctx);
  if (d.kind === "refused") return { kind: "refused", code: d.code, message: d.message };
  try {
    return { kind: "applied", task: applyTransition(store, task.id, view, d, f.actor), transition: d };
  } catch (e) {
    if (e instanceof StoreError && e.code === "STALE_TRANSITION") return { kind: "stale" };
    throw e;
  }
}

/** A finding goes to the tick's report and to the caller's sink. */
export function emit(d: { report: (f: Finding) => void }, report: TickReport, f: Finding): void {
  report.findings.push(f);
  d.report(f);
}
