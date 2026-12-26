import { baseContext, decide, applyTransition, taskView } from "../state/index.ts";
import type { DecideContext, Limits } from "../state/index.ts";
import { reserveWithBudget } from "../budget/index.ts";
import { limits } from "../budget/kit.ts";
import type { Run, Store } from "../store/index.ts";

const LIMITS: Limits = { maxAttempts: 9, maxInfra: 9, maxMergeLaps: 9 };

export type Step = { event: string; ctx?: Partial<DecideContext>; detail?: string };

/** Moves a stored task through events of the transition table with decide() and applyTransition(): the only way a test makes state. */
export function drive(store: Store, taskId: string, steps: readonly (string | Step)[]): void {
  for (const raw of steps) {
    const step = typeof raw === "string" ? { event: raw } : raw;
    const task = store.getTask(taskId);
    if (task === undefined) throw new Error(`task ${taskId} does not exist`);
    const ctx = { ...baseContext(LIMITS, (t) => t), depsSatisfied: true, skipsPlan: true, ...step.ctx };
    const d = decide(taskView(task), { name: step.event, ...(step.detail === undefined ? {} : { detail: step.detail }) }, ctx);
    if (d.kind === "refused") throw new Error(`${taskId}: ${step.event} refused in ${task.status}: ${d.message}`);
    applyTransition(store, taskId, taskView(task), d);
    // The scheduler's claim writes this event next to the transition; the state table alone does not.
    if (step.event === "claim") store.appendEvent({ taskId, type: "task.claimed", payload: { worker: "test", leaseUntil: "x" } });
  }
}

export const TO_RUNNING = ["readiness-ok", "claim", "setup-ok"] as const;
export const TO_MERGED = [...TO_RUNNING, "done", "verify-pass", "accept", "auto-merge-allowed", "merge-done"] as const;
export const TO_BLOCKED = [...TO_RUNNING, "blocked"] as const;

/** Reserves a run the way the engine does, through the budget gate (a ratchet keeps the store's own reservation out of other code). A run budget of 1 USD. */
export function reserve(store: Store, taskId: string, role: string, now: Date): Run {
  const project = store.getTask(taskId)?.project;
  if (project === undefined) throw new Error(`task ${taskId} does not exist`);
  const r = reserveWithBudget({ store, limits: limits({ run_budget_usd: 1 }), project, taskId, role, now, activeSwitch: () => undefined });
  if (!r.allowed) throw new Error(`the budget gate refused a run for ${taskId}: ${r.reason}`);
  return r.run;
}
