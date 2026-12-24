import type { Store, Task } from "../store/index.ts";
import { baseContext, decide, applyTransition, taskView } from "../state/index.ts";
import type { Limits } from "../state/index.ts";
import { emit } from "./step.ts";
import type { ReconcilerDeps, TickReport } from "./types.ts";

/** States in which a task holds a slot (spec 4.1). A slot whose task is in another state has no holder. */
export const SLOT_STATES: readonly string[] = ["PREPARING", "RUNNING", "VERIFYING", "EVALUATING", "MERGE_QUEUED", "LEARNING"];
const DEFAULT_GRACE_MS = 60_000;

export interface SlotMemory {
  /** slot id to the time it was first seen without a holder. In memory only: after a restart the clock starts again, which only delays a destroy. */
  firstSeen: Map<string, number>;
}
export const newSlotMemory = (): SlotMemory => ({ firstSeen: new Map() });

async function retries(d: ReconcilerDeps, report: TickReport): Promise<void> {
  const duty = d.slots;
  const now = d.clock().toISOString();
  for (const q of duty.quarantine.list()) {
    if (q.reportedAt === null) {
      // Level-triggered: a crash between the record and the report is repaired here. At least once.
      await duty.notifyHuman(q);
      duty.quarantine.markReported(q.slotId, now);
    }
    if (q.clearedAt === null || (q.retriedAt !== null && q.retriedAt >= q.clearedAt)) continue;
    try {
      if (await duty.pool.retryQuarantined(q.slotId)) duty.quarantine.remove(q.slotId);
      else duty.quarantine.noteRetry(q.slotId, now, "still not removable");
    } catch (e) {
      // A failed retry is recorded and not reported again.
      duty.quarantine.noteRetry(q.slotId, now, e instanceof Error ? e.name : "error");
      emit(d, report, { taskId: q.taskId, phase: "slots", code: "retry-failed", detail: q.slotId });
    }
  }
}

/**
 * Slots against holders (issue #36, L120). The pool of the project owns its slots in this process: it says which slot a task
 * holds, and the duty asks it to remove those whose task left the slot states. The check "nobody holds it and no create is
 * in flight" and the mark "being removed" are ONE synchronous step inside the pool (`removeIfIdle`), so a claim cannot get
 * the slot in between; the duty never destroys anything itself. A failed destroy is quarantined and reported by the pool,
 * which the managed pool stores in SQLite. Leftover slots of an earlier run, unknown to the pool, are removed at start by
 * `startupSlots` with its lock proof. A quarantined slot is retried only after a person cleared it.
 */
export async function slotDuty(d: ReconcilerDeps, _tasks: readonly Task[], memory: SlotMemory, report: TickReport): Promise<void> {
  const duty = d.slots;
  try {
    const live = (taskId: string): boolean => SLOT_STATES.includes(d.store.getTask(taskId)?.status ?? "");
    const now = d.clock().getTime();
    const grace = d.orphanGraceMs ?? DEFAULT_GRACE_MS;
    const seenNow = new Set<string>();
    for (const [slotId, taskId] of duty.pool.held()) {
      if (live(taskId)) continue;
      seenNow.add(slotId);
      const first = memory.firstSeen.get(slotId) ?? now;
      memory.firstSeen.set(slotId, first);
      if (now - first < grace) continue;
      const out = await duty.pool.removeIfIdle(slotId, live);
      if (out === "removed" || out === "unknown" || out === "quarantined") memory.firstSeen.delete(slotId);
      if (out === "quarantined") report.applied.push({ taskId, event: "slot-quarantined", to: slotId });
    }
    for (const id of [...memory.firstSeen.keys()]) if (!seenNow.has(id)) memory.firstSeen.delete(id);
  } catch (e) {
    emit(d, report, { taskId: null, phase: "slots", code: "unknown-evidence", detail: e instanceof Error ? e.name : "error" });
    return;
  }
  await retries(d, report);
}

export type AcquireOutcome<S> = { kind: "acquired"; slot: S } | { kind: "waiting"; size: number; quarantined: number };

/**
 * What the caller of `pool.acquire` does with the answer (spec 4.2, 4.4). A full pool is a wait: nothing is written, no
 * counter moves, `max_infra_retries` is not touched. A create that FAILED is an infrastructure error: `infra` + 1 through
 * the state module (row `infra-error`), and the error is returned for the backoff.
 */
export async function acquireOrWait<S>(
  store: Store, task: Task, limits: Limits, redact: (t: string) => string,
  acquire: () => Promise<{ kind: "acquired"; slot: S } | { kind: "full"; size: number; quarantined: number }>,
): Promise<AcquireOutcome<S>> {
  try {
    const r = await acquire();
    return r.kind === "acquired" ? r : { kind: "waiting", size: r.size, quarantined: r.quarantined };
  } catch (e) {
    const view = taskView(task);
    const d = decide(view, { name: "infra-error" }, baseContext(limits, redact));
    if (d.kind === "transition") applyTransition(store, task.id, view, d);
    throw e;
  }
}
