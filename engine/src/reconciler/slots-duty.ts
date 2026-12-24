import type { Store, Task } from "../store/index.ts";
import { baseContext, decide, applyTransition, taskView } from "../state/index.ts";
import type { Limits } from "../state/index.ts";
import { emit } from "./step.ts";
import type { ReconcilerDeps, SlotDuty, SlotsPort, TickReport } from "./types.ts";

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
      if (await duty.port.retryQuarantined(q.slotId)) duty.quarantine.remove(q.slotId);
      else duty.quarantine.noteRetry(q.slotId, now, "still not removable");
    } catch (e) {
      // A failed retry is recorded and not reported again.
      duty.quarantine.noteRetry(q.slotId, now, e instanceof Error ? e.name : "error");
      emit(d, report, { taskId: q.taskId, phase: "slots", code: "retry-failed", detail: q.slotId });
    }
  }
}

type Destroyed = Awaited<ReturnType<SlotsPort["destroy"]>>;

/**
 * The decision above was made on a snapshot; a task may have claimed the slot since. Under the project's slot lock the holders
 * are read again, from the store too, and the slot is destroyed only if it still has none. `undefined`: not destroyed.
 */
async function destroyIfStillFree(d: ReconcilerDeps, duty: SlotDuty, slotId: string, report: TickReport): Promise<Destroyed | undefined> {
  try {
    return await duty.guard(async () => {
      const fresh = await duty.port.holders();
      const holder = fresh.bySlot.get(slotId);
      const held = holder !== undefined && SLOT_STATES.includes(d.store.getTask(holder)?.status ?? "");
      if (held || fresh.unattributed > 0) return undefined;
      return duty.port.destroy(slotId);
    });
  } catch (e) {
    emit(d, report, { taskId: null, phase: "slots", code: "unknown-evidence", detail: `slot lock: ${e instanceof Error ? e.name : "error"}` });
    return undefined;
  }
}

/**
 * Slots against holders (issue #36, L120). Each tick: slots found by label with no holder are destroyed (after a grace
 * time, and never while a holder has no slot id yet), a failed destroy is quarantined in storage and a person is told once,
 * and a quarantined slot is retried only after a person cleared it. Window: a slot a task is creating, between the start of
 * the create and the holder record, is protected by `unattributed`, not by the grace time alone.
 */
export async function slotDuty(d: ReconcilerDeps, tasks: readonly Task[], memory: SlotMemory, report: TickReport): Promise<void> {
  const duty = d.slots;
  try {
    const [listed, holders] = await Promise.all([duty.port.list(), duty.port.holders()]);
    const state = new Map(tasks.map((t) => [t.id, t.status]));
    const quarantined = new Set(duty.quarantine.list().map((q) => q.slotId));
    const now = d.clock().getTime();
    const grace = d.orphanGraceMs ?? DEFAULT_GRACE_MS;
    const seenNow = new Set<string>();
    for (const slotId of listed) {
      const holder = holders.bySlot.get(slotId);
      if ((holder !== undefined && SLOT_STATES.includes(state.get(holder) ?? "")) || quarantined.has(slotId)) continue;
      seenNow.add(slotId);
      const first = memory.firstSeen.get(slotId) ?? now;
      memory.firstSeen.set(slotId, first);
      if (holders.unattributed > 0 || now - first < grace) continue;
      const out = await destroyIfStillFree(d, duty, slotId, report);
      if (out === undefined) continue;
      if (out.ok) { memory.firstSeen.delete(slotId); continue; }
      duty.quarantine.add({ slotId, taskId: holder ?? null, leftover: out.leftover, error: out.error, at: d.clock().toISOString(), reportedAt: null, clearedAt: null, retriedAt: null });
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
