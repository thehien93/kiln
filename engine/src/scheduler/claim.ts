import { backoffMs } from "../recovery/index.ts";
import { applyTransition, baseContext, decide, taskView, transitionCommit, type DecideContext, type Transition } from "../state/index.ts";
import { claimLease, listEventsOfTypes, pendingCapReached, listTasks, reapLease, releaseLease, StoreError, storeNow, type Task } from "../store/index.ts";
import { depsSatisfied, MERGED, REVERTED } from "./deps.ts";
import { ACTIVE_STATES, type Claimed, type DispatchDeps, type Skip } from "./types.ts";

export const isActive = (t: Task): boolean => (ACTIVE_STATES as readonly string[]).includes(t.status);
const leaseLive = (t: Task, nowIso: string): boolean => t.leaseOwner !== null && t.leaseUntil !== null && t.leaseUntil >= nowIso;
const RACE_CODES = new Set(["STALE_TRANSITION", "LEASE_HELD", "LEASE_LOST", "NOT_BEFORE", "CLAIM_REFUSED"]);
const isRace = (err: unknown): boolean => err instanceof StoreError && RACE_CODES.has(err.code);

/** Highest priority first, then oldest, then id: a total order, so two schedulers pick the same task. */
export function byPriority(a: Task, b: Task): number {
  return b.priority - a.priority || (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0) || (a.id < b.id ? -1 : 1);
}

function liveCounts(tasks: readonly Task[], nowIso: string): { total: number; byProject: Map<string, number> } {
  const byProject = new Map<string, number>();
  let total = 0;
  for (const t of tasks) {
    if (!leaseLive(t, nowIso)) continue;
    total += 1;
    byProject.set(t.project, (byProject.get(t.project) ?? 0) + 1);
  }
  return { total, byProject };
}

function claimContext(d: DispatchDeps, depsOk: boolean): DecideContext {
  return { ...baseContext(d.decideLimits, d.redact), depsSatisfied: depsOk };
}

/** The merge and revert events are read now, from the database, every time: nothing is carried over from the snapshot. */
function depsOk(d: DispatchDeps, t: Task): boolean {
  return depsWaitReason(d, t, () => listEventsOfTypes(d.store, [MERGED, REVERTED])) === undefined;
}

const CAP_REASON = "the list of reverts overflowed and nobody has looked: no dependency counts as satisfied until a person runs `kiln reverts` and `kiln reverts clear`";

/** Why a task with `depends_on` must wait, if it must. At the cap of the reconciler's pending reverts a task WITH dependencies waits for a person; one without runs. */
function depsWaitReason(d: DispatchDeps, t: Task, events: () => ReturnType<typeof listEventsOfTypes>): string | undefined {
  const deps = d.dependsOn(t);
  if (deps.length > 0 && pendingCapReached(d.store, t.project)) return CAP_REASON;
  return depsSatisfied(deps, events()) ? undefined : "dependencies not satisfied";
}

/**
 * Pick the next task and claim it: the lease, the QUEUED -> PREPARING transition (for a QUEUED task) and the event
 * `task.claimed` are written in one transaction. A task in PREPARING/RUNNING/VERIFYING/EVALUATING without a lease
 * (its worker finished a step or was reaped) is claimed again without a transition. Returns every task it passed over and why.
 */
export function dispatchNext(d: DispatchDeps, worker: string): { claimed: Claimed | null; skipped: Skip[] } {
  const now = storeNow(d.store);
  const nowIso = now.toISOString();
  const tasks = listTasks(d.store);
  const counts = liveCounts(tasks, nowIso);
  // A task whose lease ran out but was not reaped yet has an owner: `reapExpired` (the crash row) comes first.
  const candidates = tasks.filter((t) => t.leaseOwner === null && (t.status === "QUEUED" || isActive(t))).sort(byPriority);
  const skipped: Skip[] = [];
  let events: ReturnType<typeof listEventsOfTypes> | null = null;
  for (const t of candidates) {
    if (d.isPaused(t.project)) { skipped.push({ taskId: t.id, reason: "paused" }); continue; }
    if (t.notBefore !== null && t.notBefore > nowIso) { skipped.push({ taskId: t.id, reason: "backoff", detail: t.notBefore }); continue; }
    if (!d.slotAvailable(t)) { skipped.push({ taskId: t.id, reason: "slots-full" }); continue; }
    if (counts.total >= d.limits.global) { skipped.push({ taskId: t.id, reason: "limit-global" }); continue; }
    if ((counts.byProject.get(t.project) ?? 0) >= d.limits.perProject) { skipped.push({ taskId: t.id, reason: "limit-project" }); continue; }
    if (t.status === "QUEUED") {
      events ??= listEventsOfTypes(d.store, [MERGED, REVERTED]);
      const wait = depsWaitReason(d, t, () => events!);
      if (wait !== undefined) { skipped.push({ taskId: t.id, reason: "deps", ...(wait === CAP_REASON ? { detail: wait } : {}) }); continue; }
    }
    const verdict = d.mayDispatch(t);
    if (!verdict.allow) { skipped.push({ taskId: t.id, reason: "hook", detail: verdict.reason }); continue; }
    try {
      const claimed = claimOne(d, t, worker);
      if (claimed) return { claimed, skipped };
      skipped.push({ taskId: t.id, reason: "refused" });
    } catch (err) {
      if (!isRace(err)) throw err;
      skipped.push({ taskId: t.id, reason: "lost-race" });
    }
  }
  return { claimed: null, skipped };
}

function claimOne(d: DispatchDeps, t: Task, worker: string): Claimed | null {
  let transition;
  if (t.status === "QUEUED") {
    const view = taskView(t);
    const decision = decide(view, { name: "claim" }, claimContext(d, depsOk(d, t)));
    if (decision.kind === "refused") return null;
    // A ceiling can turn the claim into BLOCKED: record that, and do not give the task a lease.
    if (decision.to !== "PREPARING") { applyTransition(d.store, t.id, view, decision); return null; }
    transition = transitionCommit(t.id, view, decision);
  }
  // Everything that can have changed since the snapshot is checked inside the claim's own transaction.
  const task = claimLease(d.store, {
    taskId: t.id, worker, leaseMs: d.leaseMs, expect: { status: t.status, stage: t.stage, version: t.version },
    // Runs inside the claim's transaction, on the same database: pause, dependencies (a revert since the snapshot counts)
    // and the dispatch hook (the circuit breaker, the budget) are asked again, so none of them can change between check and claim.
    guard: () => {
      if (d.isPaused(t.project)) return "project paused";
      if (t.status === "QUEUED" && !depsOk(d, t)) return "dependencies not satisfied";
      const verdict = d.mayDispatch(t);
      return verdict.allow ? null : `refused by the dispatch hook: ${verdict.reason}`;
    },
    ...(transition ? { transition } : {}),
  });
  return { task, fence: task.fence, leaseUntil: task.leaseUntil! };
}

/** The event that says "the worker of this state is gone" (spec 4.2 rows `crash` and `infra-error`). */
function crashEvent(state: string): string | null {
  if (state === "RUNNING") return "crash";
  return state === "PREPARING" || state === "VERIFYING" || state === "EVALUATING" ? "infra-error" : null;
}

interface Crash {
  transition: Transition;
  view: ReturnType<typeof taskView>;
  /** The backoff of the table row, persisted (as not_before) so that a restart keeps it. */
  backoffMs?: number;
}

function crashTransition(d: DispatchDeps, t: Task, detail: string): Crash | null {
  const name = crashEvent(t.status);
  if (name === null) return null;
  const view = taskView(t);
  const decision = decide(view, { name, detail }, baseContext(d.decideLimits, d.redact));
  if (decision.kind !== "transition") return null;
  const wait = decision.actions.includes("backoff") ? backoffMs(decision.infra) : 0;
  return { transition: decision, view, ...(wait > 0 ? { backoffMs: wait } : {}) };
}

/**
 * A lease that ran out means the worker is gone: the task takes the `crash` (RUNNING) or `infra-error` row, which
 * counts one infra retry, and its lease is cleared. The next dispatch then runs it again, or the infra ceiling blocks it.
 * Returns the ids it reaped. Two reapers on one task: one wins, the other sees LEASE_HELD/STALE and moves on.
 */
export function reapExpired(d: DispatchDeps): string[] {
  const nowIso = storeNow(d.store).toISOString();
  const reaped: string[] = [];
  for (const t of listTasks(d.store)) {
    if (t.leaseOwner === null || leaseLive(t, nowIso) || !isActive(t)) continue;
    const c = crashTransition(d, t, `lease of ${t.leaseOwner} ran out at ${t.leaseUntil}`);
    if (!c) continue;
    try {
      reapLease(d.store, { transition: transitionCommit(t.id, c.view, c.transition), expect: { kind: "expired" }, ...(c.backoffMs ? { backoffMs: c.backoffMs } : {}) });
      reaped.push(t.id);
    } catch (err) {
      if (!isRace(err)) throw err;
    }
  }
  return reaped;
}

/**
 * The holder itself gives up (stall, or runTask threw): same transition as an expired lease, at once, guarded by its
 * own token. If the task already left the active states there is no crash to record: only the lease is released.
 */
export function abandonOwn(d: DispatchDeps, taskId: string, fence: number, detail: string): void {
  const t = d.store.getTask(taskId);
  if (!t) throw new StoreError("TASK_NOT_FOUND", `task ${taskId} not found`, { taskId });
  const c = isActive(t) ? crashTransition(d, t, detail) : null;
  try {
    if (c) reapLease(d.store, { transition: transitionCommit(t.id, c.view, c.transition), expect: { kind: "fence", fence }, ...(c.backoffMs ? { backoffMs: c.backoffMs } : {}) });
    else releaseLease(d.store, taskId, fence);
  } catch (err) {
    if (!isRace(err)) throw err; // lease already gone: the reaper or a newer holder owns the task now
  }
}
