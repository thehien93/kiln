import { baseContext, decide, applyTransition, taskView } from "../state/index.ts";
import type { DecideContext, Limits } from "../state/index.ts";
import type { Store } from "../store/index.ts";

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
  }
}

export const TO_RUNNING = ["readiness-ok", "claim", "setup-ok"] as const;
export const TO_MERGED = [...TO_RUNNING, "done", "verify-pass", "accept", "auto-merge-allowed", "merge-done"] as const;
export const TO_BLOCKED = [...TO_RUNNING, "blocked"] as const;
