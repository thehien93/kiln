import type { Store, StoreEvent } from "../store/index.ts";
import { interventionPayload } from "../store/index.ts";
import { isFailureClass } from "./table.ts";
import type { FailureClass } from "./table.ts";

/** Event types the breaker reads. A task failed = it was blocked; it succeeded = it reached a PR or beyond. */
export const BREAKER_EVENT_TYPES = Object.freeze(["task.blocked", "task.transition", "task.completed", "task.merged", "pr.opened", "human.intervention"]);
export const BREAKER_RESET_KIND = "breaker_reset";
const SUCCESS_STATES = new Set(["PR_OPEN", "AWAIT_HUMAN", "MERGED", "DONE"]);
const NOTICE_TASKS = 10;

/**
 * Only reasons that name one class without doubt. Everything else is unclassified, unless the event carries
 * `failure_class` itself: guessing would let a breaker trip on a mix of causes.
 */
export const REASON_CLASS: Readonly<Record<string, FailureClass>> = Object.freeze({
  max_infra_retries: "infra", env_error: "env", policy: "policy", security: "security", spec: "spec",
});

/** Consecutive failed tasks of one class that stop a project's dispatch (owner decision). */
export const BREAKER_THRESHOLD = 3;
/** Newest events read per decision. A streak is decided within a few events; reaching this limit undecided is reported as such. */
export const BREAKER_EVENT_LIMIT = 200;

/**
 * `closed`: decided, dispatch may go on. `open`: dispatch stopped, tell a person. `undecided`: the limit was reached before
 * the streak was decided; the caller must treat it as NOT closed (stop dispatch and tell a person, or read more).
 */
export type BreakerDecision =
  | { status: "closed"; streak: { failureClass: FailureClass; tasks: number } | null }
  | { status: "open"; failureClass: FailureClass; tasks: string[]; notice: string }
  | { status: "undecided"; read: number; notice: string };

type Outcome = { kind: "fail"; task: string; cls: FailureClass | undefined } | { kind: "ok" } | { kind: "reset" };

function obj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

function failClass(p: Record<string, unknown>): FailureClass | undefined {
  if (isFailureClass(p.failure_class)) return p.failure_class;
  return typeof p.reason === "string" && Object.hasOwn(REASON_CLASS, p.reason) ? REASON_CLASS[p.reason] : undefined;
}

function outcomeOf(e: StoreEvent): Outcome | undefined {
  const p = obj(e.payload);
  switch (e.type) {
    case "task.blocked": return { kind: "fail", task: e.taskId, cls: failClass(p) };
    case "task.transition":
      // Every transition out of BLOCKED is an act of a person or a re-block, not evidence that the engine works again or fails anew: it neither counts nor resets.
      if (p.from === "BLOCKED") return undefined;
      if (p.to === "BLOCKED") return { kind: "fail", task: e.taskId, cls: failClass(p) };
      return typeof p.to === "string" && SUCCESS_STATES.has(p.to) ? { kind: "ok" } : undefined;
    case "task.completed": case "task.merged": case "pr.opened": return { kind: "ok" };
    case "human.intervention": return p.kind === BREAKER_RESET_KIND ? { kind: "reset" } : undefined;
    default: return undefined;
  }
}

type Group = { kind: "ok" | "reset" } | { kind: "fail"; cls: FailureClass | undefined; tasks: string[] };

/** Newest first. Adjacent failure events of one task are one failure; the newest class among them wins. */
function groupOutcomes(newestFirst: readonly StoreEvent[]): Group[] {
  const groups: Group[] = [];
  for (const e of newestFirst) {
    const o = outcomeOf(e);
    if (o === undefined) continue;
    if (o.kind !== "fail") { groups.push({ kind: o.kind }); continue; }
    const last = groups.at(-1);
    if (last?.kind === "fail" && last.tasks[0] === o.task) { if (last.cls === undefined) last.cls = o.cls; continue; }
    groups.push({ kind: "fail", cls: o.cls, tasks: [o.task] });
  }
  return groups;
}

function openDecision(cls: FailureClass, tasksNewestFirst: string[]): BreakerDecision {
  const tasks = [...tasksNewestFirst].reverse();
  const shown = tasks.slice(-NOTICE_TASKS).join(", ");
  const notice = `Dispatch stopped: the last ${tasks.length} tasks of this project failed with class "${cls}" (${shown}). `
    + `It resumes when a task succeeds or a person records ${BREAKER_RESET_KIND}.`;
  return { status: "open", failureClass: cls, tasks, notice };
}

/**
 * Pure: the breaker of one project from its events, NEWEST first. `complete` says that `events` is the whole history; false means
 * older events may exist. Open when the last `threshold` tasks that ended all failed with the same class. What closes it: a task
 * that succeeded after the streak, a failure of another or no class (it starts a streak of its own), or a person's
 * `human.intervention` with kind `breaker_reset`. One task counts once. It stops reading as soon as the streak is decided; when
 * the events run out before that and `complete` is false, the answer is `undecided`, never `closed`.
 */
export function evaluateBreaker(newestFirst: readonly StoreEvent[], threshold: number, complete: boolean): BreakerDecision {
  if (!Number.isInteger(threshold) || threshold < 1) throw new RangeError("threshold must be an integer >= 1");
  const undecided: BreakerDecision = { status: "undecided", read: newestFirst.length, notice: `Dispatch not decided: ${newestFirst.length} events read without ending the failure streak. A person must look at the project.` };
  const groups = groupOutcomes(newestFirst);
  const head = groups[0];
  if (head === undefined) return complete ? { status: "closed", streak: null } : undecided;
  if (head.kind !== "fail") return { status: "closed", streak: null };
  const cls = head.cls;
  if (cls === undefined) return { status: "closed", streak: null }; // no streak can start from an unclassified failure
  const tasks = new Set<string>(head.tasks);
  if (tasks.size >= threshold) return openDecision(cls, [...tasks]);
  for (const g of groups.slice(1)) {
    if (g.kind !== "fail" || g.cls !== cls) return { status: "closed", streak: { failureClass: cls, tasks: tasks.size } };
    for (const t of g.tasks) tasks.add(t);
    if (tasks.size >= threshold) return openDecision(cls, [...tasks]);
  }
  return complete ? { status: "closed", streak: { failureClass: cls, tasks: tasks.size } } : undecided;
}

/** Reads the newest events of the project (so a restart changes nothing) and evaluates them. */
export function projectBreaker(store: Pick<Store, "listProjectEvents">, project: string, threshold = BREAKER_THRESHOLD, limit = BREAKER_EVENT_LIMIT): BreakerDecision {
  const events = store.listProjectEvents(project, BREAKER_EVENT_TYPES, limit);
  return evaluateBreaker(events, threshold, events.length < limit);
}

/** The event a person's reset appends (the caller writes it on any task of the project). */
export function breakerResetEvent(by: string): { type: string; payload: { kind: string; by: string } } {
  if (by.length === 0) throw new RangeError("by must not be empty");
  return { type: "human.intervention", payload: interventionPayload("breaker_reset", by) };
}
