import { InvalidSpecError, SlotCreateError, SlotDestroyError } from "./errors.ts";
import { createSlot, destroySlot } from "./slot.ts";
import type { Slot, SlotOptions } from "./slot.ts";

/** A slot whose resources could not all be removed. It is never handed to a task again until a human cleared it. */
export interface Quarantine {
  projectId: string;
  slotId: string;
  slotIndex: number;
  /** The task that held the slot when it was released or when its creation failed. */
  taskId: string;
  /** Resources still there after the removal, when docker told us (`container <id>`, `network <id>`, ...). */
  leftover: readonly string[];
  error: string;
  at: string;
}

export interface PoolOptions {
  projectId: string;
  /** Number of slots: indexes 0 .. size-1. This is the project's concurrency (spec 4.1). */
  size: number;
  /** What every slot of the project is created with. `slotId` and `slotIndex` are the pool's. */
  slot: Omit<SlotOptions, "projectId" | "slotId" | "slotIndex">;
  /** Tell a human about a quarantined slot (spec 7.4, rule 1). Called once per quarantine, after it is recorded. */
  report: (q: Quarantine) => void | Promise<void>;
  /** createSlot and destroySlot; tests replace them. */
  create?: (opts: SlotOptions) => Promise<Slot>;
  destroy?: (projectId: string, slotId: string, opts: { bin?: string }) => Promise<void>;
  now?: () => Date;
  /** The name of slot number `index` (default `s<index>`). `kiln run`, a pool of one, keeps the name it was given. */
  slotName?: (index: number) => string;
  /** Slots quarantined before this pool existed (read from storage after a restart): their numbers stay out of use. */
  initialQuarantine?: readonly Quarantine[];
}

/**
 * A full pool is not an error: the task only waits (spec 4.2), so it must not be counted against a retry limit.
 * `quarantined` says how many of the `size` numbers are out of use until a human clears them.
 */
export type AcquireResult = { kind: "acquired"; slot: Slot } | { kind: "full"; size: number; quarantined: number };

export interface SlotPool {
  /** Give the task the lowest free slot, created new: new containers, networks and volumes, nothing of an earlier task. A failed create throws. */
  acquire: (taskId: string) => Promise<AcquireResult>;
  /**
   * Remove the task's slot completely. If the removal fails the slot is quarantined and reported. No-op for a task without a slot.
   * A release during the task's own create waits for that create to settle, then removes what it made: the number stays taken until then.
   */
  release: (taskId: string) => Promise<"released" | "quarantined" | "none">;
  /** Try the removal of a quarantined slot again (after a human fixed the cause). Returns whether the slot is free again. */
  retryQuarantined: (slotId: string) => Promise<boolean>;
  quarantined: () => Quarantine[];
  /** Number of slots (the project's concurrency). */
  readonly size: number;
  /** Task ids that hold a slot (or are creating one). */
  holders: () => string[];
  /** The slot a holder was given (a task that comes back to a worker keeps its slot between runs). Undefined: no holder, or the create failed. Waits for a create in flight. */
  slotOf: (taskId: string) => Promise<Slot | undefined>;
  /** slot id to the task that holds it or is creating it. A slot being removed or quarantined is not listed. */
  held: () => ReadonlyMap<string, string>;
  /**
   * Remove a slot whose holder is no longer live (the reconciler's duty). ONE synchronous step decides: the slot must be held
   * by a task for which `isLive` says false (read the store inside it), must not be in the middle of a create, and then it is
   * marked as being removed, so `acquire` cannot hand it out and `release` finds nothing. Only then is it destroyed; a failed
   * destroy quarantines and reports it like any other. Another outcome: `busy` (live holder, create in flight) or `unknown`
   * (not a slot of this pool: leftovers of an earlier run go through `startupSlots`).
   */
  removeIfIdle: (slotId: string, isLive: (taskId: string) => boolean) => Promise<"removed" | "quarantined" | "busy" | "unknown">;
}

const MAX_SIZE = 64;

/**
 * Slots of one project along the lifecycle of tasks. A slot is created when a task asks for one and removed
 * when it lets go; a slot is never reused, only its number (and so its ports and names). One pool owns the
 * project's slots in this process.
 */
export function createSlotPool(opts: PoolOptions): SlotPool {
  if (!Number.isInteger(opts.size) || opts.size < 1 || opts.size > MAX_SIZE) throw new InvalidSpecError(`pool size must be an integer from 1 to ${MAX_SIZE}: ${JSON.stringify(opts.size)}`);
  const create = opts.create ?? createSlot;
  const destroy = opts.destroy ?? destroySlot;
  const now = opts.now ?? (() => new Date());
  /** Numbers held by a task, being created or removed, or quarantined. */
  const taken = new Set<number>();
  const tasks = new Map<string, number>();
  /** Creates in flight by task; each promise settles (never rejects) after the create and, on a failure, its quarantine. */
  const creating = new Map<string, Promise<void>>();
  const bad = new Map<number, Quarantine>();
  for (const q of opts.initialQuarantine ?? []) {
    if (q.slotIndex >= 0 && q.slotIndex < opts.size) { bad.set(q.slotIndex, q); taken.add(q.slotIndex); }
  }
  const slotId = opts.slotName ?? ((index: number): string => `s${index}`);
  const bin = opts.slot.bin;

  async function quarantine(index: number, taskId: string, e: unknown): Promise<unknown> {
    const q: Quarantine = {
      projectId: opts.projectId, slotId: slotId(index), slotIndex: index, taskId,
      leftover: e instanceof SlotDestroyError ? e.leftover : [],
      error: e instanceof Error ? e.message : String(e), at: now().toISOString(),
    };
    bad.set(index, q);
    try {
      await opts.report(q);
      return undefined;
    } catch (reportError) {
      return reportError;
    }
  }

  async function create1(taskId: string, index: number): Promise<Slot> {
    try {
      return await create({ ...opts.slot, projectId: opts.projectId, slotId: slotId(index), ...(opts.slot.ports ? { slotIndex: index } : {}) });
    } catch (e) {
      tasks.delete(taskId);
      if (!(e instanceof SlotCreateError && e.cleanupFailed)) {
        taken.delete(index);
        throw e;
      }
      const reportError = await quarantine(index, taskId, e);
      throw reportError === undefined ? e : new AggregateError([e, reportError], `slot ${slotId(index)} failed to create and to report`);
    }
  }

  const made_ = new Map<string, Slot>();
  async function slotOf(taskId: string): Promise<Slot | undefined> {
    await creating.get(taskId);
    return tasks.has(taskId) ? made_.get(taskId) : undefined;
  }

  async function acquire(taskId: string): Promise<AcquireResult> {
    if (tasks.has(taskId)) throw new InvalidSpecError(`task ${JSON.stringify(taskId)} already holds a slot`);
    let index = 0;
    while (index < opts.size && taken.has(index)) index++;
    if (index >= opts.size) return { kind: "full", size: opts.size, quarantined: bad.size };
    taken.add(index);
    tasks.set(taskId, index);
    const made = create1(taskId, index);
    const settled = made.then(() => undefined, () => undefined);
    creating.set(taskId, settled);
    void settled.then(() => { if (creating.get(taskId) === settled) creating.delete(taskId); });
    const slot = await made;
    made_.set(taskId, slot);
    return { kind: "acquired", slot };
  }

  async function release(taskId: string): Promise<"released" | "quarantined" | "none"> {
    await creating.get(taskId);
    const index = tasks.get(taskId);
    if (index === undefined) return "none";
    tasks.delete(taskId);
    made_.delete(taskId);
    try {
      await destroy(opts.projectId, slotId(index), { bin });
    } catch (e) {
      const reportError = await quarantine(index, taskId, e);
      if (reportError !== undefined) throw reportError;
      return "quarantined";
    }
    taken.delete(index);
    return "released";
  }

  async function retryQuarantined(id: string): Promise<boolean> {
    const q = [...bad.values()].find((b) => b.slotId === id);
    if (!q) throw new InvalidSpecError(`slot ${JSON.stringify(id)} is not quarantined`);
    try {
      await destroy(opts.projectId, q.slotId, { bin });
    } catch (e) {
      bad.set(q.slotIndex, { ...q, error: e instanceof Error ? e.message : String(e), leftover: e instanceof SlotDestroyError ? e.leftover : q.leftover });
      return false;
    }
    bad.delete(q.slotIndex);
    taken.delete(q.slotIndex);
    return true;
  }

  async function removeIfIdle(id: string, isLive: (taskId: string) => boolean): Promise<"removed" | "quarantined" | "busy" | "unknown"> {
    const entry = [...tasks].find(([, index]) => slotId(index) === id);
    if (entry === undefined) return "unknown";
    const [taskId, index] = entry;
    if (creating.has(taskId) || isLive(taskId)) return "busy";
    tasks.delete(taskId);
    made_.delete(taskId);
    try {
      await destroy(opts.projectId, id, { bin });
    } catch (e) {
      const reportError = await quarantine(index, taskId, e);
      if (reportError !== undefined) throw reportError;
      return "quarantined";
    }
    taken.delete(index);
    return "removed";
  }

  const held = (): ReadonlyMap<string, string> => new Map([...tasks].map(([taskId, index]) => [slotId(index), taskId]));

  return { acquire, release, retryQuarantined, held, removeIfIdle, quarantined: () => [...bad.values()], holders: () => [...tasks.keys()], slotOf, size: opts.size };
}
