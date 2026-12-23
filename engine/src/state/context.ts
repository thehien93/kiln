import type { StoreEvent, Task } from "../store/index.ts";
import { STATES, TRANSITION_EVENT, type DecideContext, type Limits, type State, type TaskView, type TransitionPayload } from "./types.ts";

/** The position and counters of a stored task, as decide() takes them. */
export function taskView(t: Task): TaskView {
  return { state: t.status, stage: t.stage, resumeStage: t.resumeStage, attempts: t.attempts, infra: t.infra, runs: t.runs, maxRuns: t.maxRuns, mergeLaps: t.mergeLaps };
}

/** A context with every fact at its safe value (nothing known, nothing allowed). Set the facts the event needs. */
export function baseContext(limits: Limits): DecideContext {
  return {
    limits, budgetExhausted: false, everClaimed: false, depsSatisfied: false, skipsPlan: false, newStepsDone: false,
    oopsUsed: false, contractObjectedBefore: false, hasOpenPr: false, closedByEngine: false, hasMergedEvent: false,
    blockedFrom: null, blockedReason: null,
  };
}

/**
 * Why and from where a task is blocked, read from its transition events (the last entry into BLOCKED; a later
 * BLOCKED -> BLOCKED row that carries a reason, such as head-diverged, replaces only the reason). A task blocked
 * before this machine existed (no transition event) gives nulls.
 */
export function lastBlock(events: readonly Pick<StoreEvent, "type" | "payload">[]): { blockedFrom: State | null; blockedReason: string | null } {
  let blockedFrom: State | null = null;
  let blockedReason: string | null = null;
  for (const e of events) {
    if (e.type !== TRANSITION_EVENT) continue;
    const p = e.payload as Partial<TransitionPayload> | null;
    if (!p || p.to !== "BLOCKED" || typeof p.from !== "string" || !(STATES as readonly string[]).includes(p.from)) continue;
    if (p.from !== "BLOCKED") {
      blockedFrom = p.from;
      blockedReason = typeof p.reason === "string" ? p.reason : null;
    } else if (typeof p.reason === "string") {
      blockedReason = p.reason;
    }
  }
  return { blockedFrom, blockedReason };
}
