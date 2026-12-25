import { StoreError, listTasks } from "../store/index.ts";
import type { Store, StoreEvent, Task, TaskLock } from "../store/index.ts";
import { throwIfAborted } from "./abort.ts";
import { backoffMs } from "./classify.ts";
import { cleanPlain, say } from "./clean.ts";
import { fencedStore, lockedWrite } from "./fenced-store.ts";
import { FINALIZE_SCOPE, INFRA_EVENT, NEEDS_PERSON_EVENT, STUCK_EVENT, finalizeStep, rec, str } from "./finalize.ts";
import type { FinalizeDeps, FinalizePort } from "./finalize.ts";
import { limitEnd } from "./limits.ts";
import { TASK_COMPLETED } from "./state.ts";
import type { RunDeps, TaskEnd } from "./types.ts";

/** A project with more tasks waiting for Finalize than this is not walked past it: the rest waits for a later pass, and the list says so. */
export const MAX_UNFINALIZED = 500;

const FINALIZE_WAIT_EVENTS = [INFRA_EVENT, STUCK_EVENT, NEEDS_PERSON_EVENT];
/** After a pass that needed a person, the same task is looked at again no sooner than the longest backoff of spec 4.3 (5 min). */
const PERSON_WAIT_MS = backoffMs(20);

/**
 * The tasks of `project` whose Finalize is not finished: PR_OPEN with no `task.completed` event (an accept whose PR was never
 * recorded as done: a crash, `finalize.stuck`, a pause). Read from the store, never from memory. `truncated` says the list
 * stopped at MAX_UNFINALIZED.
 */
export function unfinalizedTasks(store: Store, project: string): { tasks: Task[]; truncated: boolean } {
  const open = listTasks(store).filter((t) => t.project === project && t.status === "PR_OPEN");
  const waiting = open.filter((t) => !store.listEvents(t.id).some((e) => e.type === TASK_COMPLETED));
  return { tasks: waiting.slice(0, MAX_UNFINALIZED), truncated: waiting.length > MAX_UNFINALIZED };
}

export type FinalizeOnlyInput = Omit<FinalizeDeps, "store" | "finalize"> & {
  finalize: FinalizePort;
  /** The raw store: this function takes the task's locks itself and fences every write with them. */
  store: Store;
  clock: () => Date;
  /** A set switch (spec 7.2) stops the pass before it asks GitHub anything. */
  activeSwitch: RunDeps["activeSwitch"];
  signal?: AbortSignal;
};

export type FinalizeOutcome =
  | { kind: "ran"; end: TaskEnd | undefined }
  | { kind: "skipped"; reason: "not-pr-open" | "finished" | "locked" | "leased" | "backoff"; retryAfter?: string };

/** The wait before the next try, from the events alone (never from a sleep): the newest of the three Finalize markers decides. */
export function finalizeWaitMs(events: readonly StoreEvent[]): { last: StoreEvent; waitMs: number } | undefined {
  const marks = events.filter((e) => FINALIZE_WAIT_EVENTS.includes(e.type) && (e.type !== INFRA_EVENT || str(rec(e.payload), "scope") === FINALIZE_SCOPE));
  const last = marks.at(-1);
  if (last === undefined) return undefined;
  if (last.type !== INFRA_EVENT) return { last, waitMs: PERSON_WAIT_MS };
  const since = events.filter((e) => e.type === STUCK_EVENT).at(-1)?.seq ?? 0;
  const n = marks.filter((e) => e.seq > since && e.type === INFRA_EVENT).length;
  return { last, waitMs: backoffMs(Math.max(n, 1)) };
}

function takeLocks(store: Store, taskId: string): { run: TaskLock; task: TaskLock } | undefined {
  let run: TaskLock | undefined;
  try {
    // `run:<task>` is the lock of `kiln run`, `<task>` the one of the reconciler: holding both keeps out each of them.
    run = store.acquireTaskLock(`run:${taskId}`);
    return { run, task: store.acquireTaskLock(taskId) };
  } catch (e) {
    if (run !== undefined) store.releaseTaskLock(run);
    if (e instanceof StoreError && e.code === "LOCK_HELD") return undefined;
    throw e;
  }
}

/**
 * Runs ONLY Finalize for one task of `unfinalizedTasks`: no slot, no agent, no evaluator, no money. Under the task locks and a
 * fence made from them; it does nothing when the task is not PR_OPEN or is finished, is locked by a reconciler tick or a `kiln run`,
 * is leased to a worker, or is inside its backoff (read from the events: `run.infra`, `finalize.stuck`, `finalize.needs_person`, so
 * a restart keeps it). A pause or a limit ends it `paused`, writing nothing. Everything else is `finalizeStep`, the same code that
 * `kiln run` runs, so a crash between any two of its steps is finished here without a second PR or comment.
 */
export async function finalizeOnly(c: FinalizeOnlyInput): Promise<FinalizeOutcome> {
  throwIfAborted(c);
  const id = c.cfg.task.task_id;
  const locks = takeLocks(c.store, id);
  if (locks === undefined) return { kind: "skipped", reason: "locked" };
  try {
    const task = c.store.getTask(id);
    if (task === undefined || task.status !== "PR_OPEN") return { kind: "skipped", reason: "not-pr-open" };
    const events = c.store.listEvents(id);
    if (events.some((e) => e.type === TASK_COMPLETED)) return { kind: "skipped", reason: "finished" };
    const now = c.clock();
    if (task.leaseOwner !== null && task.leaseUntil !== null && task.leaseUntil >= now.toISOString()) return { kind: "skipped", reason: "leased" };
    const wait = finalizeWaitMs(events);
    if (wait !== undefined) {
      const at = Date.parse(wait.last.at) + wait.waitMs;
      if (now.getTime() < at) return { kind: "skipped", reason: "backoff", retryAfter: new Date(at).toISOString() };
    }
    const store = fencedStore(c.store, lockedWrite(c.store, locks.task));
    const d: FinalizeDeps = { ...c, store };
    const sw = c.activeSwitch();
    if (sw !== undefined) return { kind: "ran", end: { status: "paused", reason: "kill_switch", detail: say`${cleanPlain(sw.name, 100)} set by ${cleanPlain(sw.source, 100)} at ${cleanPlain(sw.at, 100)}` } };
    const lim = limitEnd(store, c.cfg, id);
    if (lim !== undefined) return { kind: "ran", end: { ...lim, status: "paused" } };
    return { kind: "ran", end: await finalizeStep(d) };
  } finally {
    c.store.releaseTaskLock(locks.task);
    c.store.releaseTaskLock(locks.run);
  }
}
