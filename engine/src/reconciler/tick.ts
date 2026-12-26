import { StoreError, listEventsOfTypes, listTasks } from "../store/index.ts";
import type { Task, TaskLock } from "../store/index.ts";
import { closePrDuty, versionDuty } from "./cancel-duty.ts";
import { depsPhase } from "./deps-duty.ts";
import { T_MERGED, T_REVERTED, T_PR_OPENED } from "./events.ts";
import { factsOf } from "./facts.ts";
import { phaseDuty } from "./phase-duty.ts";
import { preUpgradeNotice } from "./phase-notice.ts";
import { prPhase } from "./pr-duty.ts";
import { newAskBudget } from "./review-access.ts";
import { reviewPhase } from "./review-duty.ts";
import type { TickShared } from "./pr-duty.ts";
import { matchPendingReverts, revertPhase, revertScan } from "./revert-duty.ts";
import { SLOT_STATES, newSlotMemory, slotDuty } from "./slots-duty.ts";
import type { SlotMemory } from "./slots-duty.ts";
import { emit } from "./step.ts";
import { ticketPhase } from "./ticket-duty.ts";
import type { ReconcilerDeps, TickReport } from "./types.ts";

const NO_PR_CHECK = ["MERGED", "LEARNING", "DONE", "REVERTED"];

function load(d: ReconcilerDeps): TickShared {
  const events = listEventsOfTypes(d.store, [T_MERGED, T_REVERTED, T_PR_OPENED]);
  const tasks = listTasks(d.store).filter((t) => t.project === d.project);
  return {
    tasks,
    mergeEvents: events.filter((e) => e.type !== T_PR_OPENED),
    prEvents: events.filter((e) => e.type === T_PR_OPENED),
    askBudget: newAskBudget(d, tasks.filter((t) => t.status === "PR_OPEN" || t.status === "AWAIT_HUMAN").length),
  };
}

/** One task, under its lock. At most one state change per tick: the rest is derived again next tick from the store. */
async function reconcileTask(d: ReconcilerDeps, id: string, lock: TaskLock, shared: TickShared, running: ReadonlySet<string>, report: TickReport): Promise<void> {
  const task = d.store.getTask(id) as Task | undefined;
  if (task === undefined) return;
  let facts;
  try {
    facts = factsOf(d.store.listEvents(task.id));
  } catch (e) {
    emit(d, report, { taskId: task.id, phase: "facts", code: "unknown-evidence", detail: e instanceof Error ? e.name : "error" });
    return;
  }
  if (!SLOT_STATES.includes(task.status) && running.has(task.id)) await d.control.stop(task.id);
  if (await revertPhase(d, task, facts, shared, report)) return;
  const pr = NO_PR_CHECK.includes(task.status) ? ({ kind: "ok", prMerged: false, changed: false } as const) : await prPhase(d, task, facts, shared, report);
  if (pr.kind === "ok" && pr.changed) {
    await d.control.stop(task.id);
    return;
  }
  if (task.status !== "CANCELLED" && task.status !== "DONE" && task.status !== "REVERTED" && (await ticketPhase(d, task, facts, pr, report))) {
    await d.control.stop(task.id);
    return;
  }
  await phaseDuty(d, task, facts, shared.tasks, report);
  if (pr.kind === "ok" && (await reviewPhase(d, task, facts, lock, shared.askBudget, report))) return;
  if (await depsPhase(d, task, facts, shared, report)) return;
  const after = (await versionDuty(d, task, facts, shared, report)) ? load(d) : shared;
  await closePrDuty(d, task, facts, after, report);
}

/**
 * One reconciler tick (spec 4.1): compares GitHub, the tracker and the slots with the store and changes a task only
 * through `engine/src/state/`. It holds each task's lock while it works on it (a push or a merge holds the same lock, so the
 * two never interleave); a locked task is skipped and seen next tick. A failing read is a finding, never a decision.
 */
export async function reconcileTick(d: ReconcilerDeps, memory: SlotMemory = newSlotMemory()): Promise<TickReport> {
  const report: TickReport = { applied: [], skipped: [], findings: [] };
  try {
    await revertScan(d, load(d), report);
  } catch (e) {
    emit(d, report, { taskId: null, phase: "revert", code: "error", detail: e instanceof Error ? e.name : "error" });
  }
  const shared = load(d);
  try {
    preUpgradeNotice(d, shared.tasks, report);
  } catch (e) {
    emit(d, report, { taskId: null, phase: "phase", code: "error", detail: e instanceof Error ? e.name : "error" });
  }
  const running = new Set(d.store.listOpenRuns().map((r) => r.taskId));
  for (const t of shared.tasks) {
    let lock;
    try {
      lock = d.store.acquireTaskLock(t.id);
    } catch (e) {
      if (!(e instanceof StoreError) || e.code !== "LOCK_HELD") throw e;
      report.skipped.push({ taskId: t.id, reason: "locked" });
      continue;
    }
    try {
      await reconcileTask(d, t.id, lock, shared, running, report);
    } catch (e) {
      // One task's failure must not stop the others, and it is never silent.
      emit(d, report, { taskId: t.id, phase: "task", code: "error", detail: e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 200) : "error" });
    } finally {
      d.store.releaseTaskLock(lock);
    }
  }
  try {
    await matchPendingReverts(d, load(d), report);
  } catch (e) {
    emit(d, report, { taskId: null, phase: "revert", code: "error", detail: e instanceof Error ? e.name : "error" });
  }
  try {
    await slotDuty(d, load(d).tasks, memory, report);
  } catch (e) {
    emit(d, report, { taskId: null, phase: "slots", code: "error", detail: e instanceof Error ? e.name : "error" });
  }
  return report;
}
