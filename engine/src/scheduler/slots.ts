import type { PoolOptions, Slot, SlotInfo, SlotPool } from "../workspace/index.ts";
import { SlotDestroyError, createSlotPool, destroySlot, listSlots } from "../workspace/index.ts";
import { clearQuarantine, listQuarantine, removeQuarantineRow, saveQuarantine, type Store, type StoredQuarantine, type TaskLock } from "../store/index.ts";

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
export function slotAvailability(pool: SlotPool): (task: { id: string }) => boolean {
  return (task) => pool.holders().includes(task.id) || pool.size - pool.holders().length - pool.quarantined().length > 0;
}

/**
 * Release the slot of every holder whose task left the slot states. A quarantined release is an alert.
 * `live` names the tasks whose runner is still going: their slots are left alone whatever the status says (a runner may
 * be finishing after its task was blocked or closed by someone else), and are released once the runner has ended.
 */
export async function releaseLeft(o: { store: Store; pool: SlotPool; alert: (a: SlotAlert) => void | Promise<void>; live: ReadonlySet<string> }): Promise<void> {
  for (const id of o.pool.holders()) {
    if (o.live.has(id)) continue;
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
  /** Proof of the project's slot lock (`lockProjectSlots`). It is renewed before each destroy. */
  lock: ProjectSlotsLock;
  /** One destroy may take this long; after that the slot counts as failed (quarantined). Must be shorter than the lock's life. */
  destroyTimeoutMs?: number;
  list: () => Promise<SlotInfo[]>;
  destroy: (projectId: string, slotId: string) => Promise<void>;
  report: (q: StoredQuarantine) => void | Promise<void>;
  live: ReadonlySet<string>;
  now?: () => Date;
}): Promise<LeftoverResult> {
  assertProof(o.lock, o.projectId);
  const limit = o.destroyTimeoutMs ?? DESTROY_TIMEOUT_MS;
  if (!(limit > 0 && limit < o.store.lockTtlMs)) throw new RangeError(`destroyTimeoutMs (${limit}) must be shorter than the lock's life (${o.store.lockTtlMs} ms), or the lock could expire during one destroy`);
  const out: LeftoverResult = { destroyed: [], quarantined: [], known: [], foreign: [] };
  const stored = new Set(listQuarantine(o.store, o.projectId).map((q) => q.slotId));
  const reportErrors: unknown[] = [];
  const todo = (await o.list()).filter((s) => s.projectId === o.projectId && !o.live.has(`${s.projectId}/${s.slotId}`));
  for (const [i, s] of todo.entries()) {
    const index = /^s(\d+)$/.exec(s.slotId)?.[1];
    if (index === undefined) { out.foreign.push(s.slotId); continue; }
    if (stored.has(s.slotId)) { out.known.push(s.slotId); continue; }
    try {
      o.store.renewTaskLock(o.lock.lock); // before EACH destroy: LOCK_LOST means another engine owns these slots now
    } catch (lost) {
      const left = todo.slice(i).filter((t) => /^s\d+$/.test(t.slotId) && !stored.has(t.slotId)).length;
      throw new SlotCleanupAborted(left, out.destroyed, lost);
    }
    try {
      await withTimeout(o.destroy(s.projectId, s.slotId), limit, `destroying slot ${s.slotId}`);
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

/** `kiln slots clear` named a slot that is not in the stored quarantine list (or not a slot name). */
export class SlotNotQuarantined extends Error {
  constructor(projectId: string, slotId: string) {
    super(`slot ${slotId} of project ${projectId} is not in quarantine`);
    this.name = "SlotNotQuarantined";
  }
}

/**
 * A person says the cause of a quarantined slot is fixed: remove the slot by its labels, and only when that finished
 * take it off the stored list. The lock is renewed right before the removal and again right before the row is deleted,
 * so an engine that lost the project lock (LOCK_LOST) deletes nothing. A removal that does not answer in `destroyTimeoutMs`
 * counts as failed and the row stays. `destroy` is a test seam; the default removes by label.
 */
export async function clearQuarantinedSlot(o: {
  store: Store;
  projectId: string;
  lock: ProjectSlotsLock;
  slotId: string;
  destroyTimeoutMs?: number;
  destroy?: (projectId: string, slotId: string) => Promise<void>;
}): Promise<void> {
  assertProof(o.lock, o.projectId);
  const limit = o.destroyTimeoutMs ?? DESTROY_TIMEOUT_MS;
  if (!(limit > 0 && limit < o.store.lockTtlMs)) throw new RangeError(`destroyTimeoutMs (${limit}) must be shorter than the lock's life (${o.store.lockTtlMs} ms)`);
  if (!/^s\d+$/.test(o.slotId) || !listQuarantine(o.store, o.projectId).some((q) => q.slotId === o.slotId)) throw new SlotNotQuarantined(o.projectId, o.slotId);
  o.store.renewTaskLock(o.lock.lock);
  await withTimeout((o.destroy ?? ((p, sl) => destroySlot(p, sl)))(o.projectId, o.slotId), limit, `destroying slot ${o.slotId}`);
  o.store.renewTaskLock(o.lock.lock);
  removeQuarantineRow(o.store, o.projectId, o.slotId);
}

/** The slot lock was lost during the cleanup: it stopped at once. `left` slots were not looked at. */
export class SlotCleanupAborted extends Error {
  readonly left: number;
  readonly destroyed: readonly string[];
  constructor(left: number, destroyed: readonly string[], cause: unknown) {
    super(`slot lock lost: cleanup stopped with ${left} slot(s) left`, { cause });
    this.name = "SlotCleanupAborted";
    this.left = left;
    this.destroyed = destroyed;
  }
}

/** One destroy of a slot (a few docker calls) is limited to this; the store's lock lives 10 minutes by default. */
export const DESTROY_TIMEOUT_MS = 120_000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms); timer.unref(); }); // a pending limit never keeps the process alive
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function assertProof(lock: ProjectSlotsLock, projectId: string): void {
  if (!ISSUED.has(lock) || lock.projectId !== projectId) throw new TypeError(`removing slots needs the slot lock of project ${projectId} from lockProjectSlots`);
}

/** Proof that this engine holds the slot lock of a project. Only `lockProjectSlots` makes one. */
export interface ProjectSlotsLock {
  readonly projectId: string;
  readonly lock: TaskLock;
}

const ISSUED = new WeakSet<object>();

/**
 * Two engines must not own one project's slots: the engine takes this lock first (the store's task lock, fenced, with
 * liveness by pid on one host and expiry otherwise). A second engine gets LOCK_HELD until the first releases or dies.
 * The engine keeps the proof for its whole life and renews it (`store.renewTaskLock(proof.lock)`).
 */
export function lockProjectSlots(store: Store, projectId: string): ProjectSlotsLock {
  const proof: ProjectSlotsLock = Object.freeze({ projectId, lock: store.acquireTaskLock(`slots:${projectId}`) });
  ISSUED.add(proof);
  return proof;
}

export function unlockProjectSlots(store: Store, proof: ProjectSlotsLock): boolean {
  return store.releaseTaskLock(proof.lock);
}

export interface StartupSlotsDeps {
  store: Store;
  projectId: string;
  /** The project's slot lock, from `lockProjectSlots`: without it another engine could be running these slots. */
  lock: ProjectSlotsLock;
  report: (q: StoredQuarantine) => void | Promise<void>;
  /** `project/slot` keys of slots that belong to a task that is really running. Empty at engine start; no default. */
  live: ReadonlySet<string>;
  /** docker binary, and extra label filters for `listSlots` (tests pass { "kiln.test": id }). */
  bin?: string;
  labels?: Readonly<Record<string, string>>;
  now?: () => Date;
}

/**
 * What the engine runs at start, after taking `lockProjectSlots`: the real `listSlots()` (by the `kiln.slot` label) and
 * `destroySlot()` over the project's leftover slots, see `removeLeftoverSlots`. Slots of other projects are never touched.
 */
export async function startupSlots(d: StartupSlotsDeps): Promise<LeftoverResult> {
  assertProof(d.lock, d.projectId);
  d.store.renewTaskLock(d.lock.lock); // LOCK_LOST when another engine has taken over
  const bin = d.bin === undefined ? {} : { bin: d.bin };
  return removeLeftoverSlots({
    store: d.store, projectId: d.projectId, lock: d.lock, report: d.report, now: d.now, live: d.live,
    list: () => listSlots({ ...bin, ...(d.labels ? { labels: d.labels } : {}) }),
    destroy: (projectId, slotId) => destroySlot(projectId, slotId, bin),
  });
}

export type { Slot };
