import type { PoolOptions, Slot, SlotInfo, SlotPool } from "../workspace/index.ts";
import { SlotDestroyError, createSlotPool, destroySlot, listSlots } from "../workspace/index.ts";
import { clearQuarantine, listQuarantine, saveQuarantine, type Store, type StoredQuarantine, type TaskLock } from "../store/index.ts";

// The scheduler's side of the slot pool (spec 4.1, 7.4 rule 1). The pool itself lives in engine/src/workspace/pool.ts.

/** States in which a task holds a slot (spec 4.1). A task that leaves them lets go of it. */
export const SLOT_STATES: readonly string[] = ["PREPARING", "RUNNING", "VERIFYING", "EVALUATING", "MERGE_QUEUED", "LEARNING"];

export interface SlotAlert {
  kind: "slot-quarantined";
  taskId: string;
}

export interface ManagedPoolOptions extends Omit<PoolOptions, "initialQuarantine"> {
  store: Store;
}

/**
 * The project's pool with its quarantine list kept in SQLite: it is loaded when the pool is created, so a restart does not
 * hand a quarantined number to a task again, and it is written before `report` runs, so a failing report hides nothing.
 */
export function createManagedPool(o: ManagedPoolOptions): SlotPool {
  const { store, ...rest } = o;
  const pool = createSlotPool({
    ...rest,
    initialQuarantine: listQuarantine(store, o.projectId),
    report: async (q) => {
      const errors: unknown[] = [];
      try { saveQuarantine(store, q); } catch (e) { errors.push(e); }
      try { await o.report(q); } catch (e) { errors.push(e); }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, `slot ${q.slotId} quarantine could not be stored and reported`);
    },
  });
  return {
    ...pool,
    async retryQuarantined(slotId) {
      const freed = await pool.retryQuarantined(slotId);
      if (freed) clearQuarantine(store, o.projectId, slotId);
      else for (const q of pool.quarantined()) if (q.slotId === slotId) saveQuarantine(store, q);
      return freed;
    },
  };
}

/** `size - holders - quarantined > 0`, or the task already holds one: the `slotAvailable` of the dispatcher. */
export function slotAvailability(pool: SlotPool, size: number): (task: { id: string }) => boolean {
  return (task) => pool.holders().includes(task.id) || size - pool.holders().length - pool.quarantined().length > 0;
}

/** Release the slot of every holder whose task left the slot states. A quarantined release is an alert. */
export async function releaseLeft(o: { store: Store; pool: SlotPool; alert: (a: SlotAlert) => void | Promise<void> }): Promise<void> {
  for (const id of o.pool.holders()) {
    const t = o.store.getTask(id);
    if (t && SLOT_STATES.includes(t.status)) continue;
    if ((await o.pool.release(id)) === "quarantined") await o.alert({ kind: "slot-quarantined", taskId: id });
  }
}

export interface LeftoverResult {
  destroyed: string[];
  quarantined: StoredQuarantine[];
  /** Already in the stored quarantine list: left alone. */
  known: string[];
  /** Slots that are not named `s<N>` (not made by the pool): left alone. */
  foreign: string[];
}

/**
 * At start, after an engine crash the pool's memory is gone: slots found by label with no live holder are destroyed, or
 * quarantined (stored, then reported) when that fails. `live` names the `project/slot` keys of tasks that are running
 * for real; at engine start it is empty, because the engine lock (`lockProjectSlots`) means no other engine runs them.
 */
export async function removeLeftoverSlots(o: {
  store: Store;
  projectId: string;
  list: () => Promise<SlotInfo[]>;
  destroy: (projectId: string, slotId: string) => Promise<void>;
  report: (q: StoredQuarantine) => void | Promise<void>;
  live?: ReadonlySet<string>;
  now?: () => Date;
}): Promise<LeftoverResult> {
  const out: LeftoverResult = { destroyed: [], quarantined: [], known: [], foreign: [] };
  const stored = new Set(listQuarantine(o.store, o.projectId).map((q) => q.slotId));
  const reportErrors: unknown[] = [];
  for (const s of await o.list()) {
    if (s.projectId !== o.projectId || o.live?.has(`${s.projectId}/${s.slotId}`)) continue;
    const index = /^s(\d+)$/.exec(s.slotId)?.[1];
    if (index === undefined) { out.foreign.push(s.slotId); continue; }
    if (stored.has(s.slotId)) { out.known.push(s.slotId); continue; }
    try {
      await o.destroy(s.projectId, s.slotId);
      out.destroyed.push(s.slotId);
    } catch (e) {
      const q: StoredQuarantine = {
        projectId: s.projectId, slotId: s.slotId, slotIndex: Number(index), taskId: "unknown (engine restart)",
        leftover: e instanceof SlotDestroyError ? e.leftover : [], error: e instanceof Error ? e.message : String(e), at: (o.now ?? (() => new Date()))().toISOString(),
      };
      saveQuarantine(o.store, q);
      out.quarantined.push(q);
      try { await o.report(q); } catch (re) { reportErrors.push(re); }
    }
  }
  if (reportErrors.length > 0) throw new AggregateError(reportErrors, "leftover slots were quarantined and stored, but reporting failed");
  return out;
}

/**
 * Two engines must not own one project's slots: the engine takes this lock first (the store's task lock, fenced, with
 * liveness by pid on one host and expiry otherwise). A second engine gets LOCK_HELD until the first releases or dies.
 */
export function lockProjectSlots(store: Store, projectId: string): TaskLock {
  return store.acquireTaskLock(`slots:${projectId}`);
}

export interface StartupSlotsDeps {
  store: Store;
  projectId: string;
  report: (q: StoredQuarantine) => void | Promise<void>;
  /** `project/slot` keys of slots that belong to a task that is really running. Empty at engine start. */
  live?: ReadonlySet<string>;
  /** docker binary, and extra label filters for `listSlots` (tests pass { "kiln.test": id }). */
  bin?: string;
  labels?: Readonly<Record<string, string>>;
  now?: () => Date;
}

/**
 * What the engine runs at start, after taking `lockProjectSlots`: the real `listSlots()` (by the `kiln.slot` label) and
 * `destroySlot()` over the project's leftover slots, see `removeLeftoverSlots`. Slots of other projects are never touched.
 */
export function startupSlots(d: StartupSlotsDeps): Promise<LeftoverResult> {
  const bin = d.bin === undefined ? {} : { bin: d.bin };
  return removeLeftoverSlots({
    store: d.store, projectId: d.projectId, report: d.report, now: d.now, ...(d.live ? { live: d.live } : {}),
    list: () => listSlots({ ...bin, ...(d.labels ? { labels: d.labels } : {}) }),
    destroy: (projectId, slotId) => destroySlot(projectId, slotId, bin),
  });
}

export type { Slot };
