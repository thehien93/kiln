import { applyTransition, baseContext, decide, taskView, type DecideContext, type Transition } from "../state/index.ts";
import { StoreError, type Task } from "../store/index.ts";
import { transitionCommit } from "./commit.ts";
import { depsSatisfied, MERGED, REVERTED } from "./deps.ts";
import { ACTIVE_STATES, type Claimed, type DispatchDeps, type Skip } from "./types.ts";

const isActive = (t: Task): boolean => (ACTIVE_STATES as readonly string[]).includes(t.status);
const leaseLive = (t: Task, nowIso: string): boolean => t.leaseOwner !== null && t.leaseUntil !== null && t.leaseUntil >= nowIso;
const RACE_CODES = new Set(["STALE_TRANSITION", "LEASE_HELD", "LEASE_LOST"]);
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

function claimContext(d: DispatchDeps): DecideContext {
  return { ...baseContext(d.decideLimits, d.redact), depsSatisfied: true };
}

/**
 * Pick the next task and claim it: the lease, the QUEUED -> PREPARING transition (for a QUEUED task) and the event
 * `task.claimed` are written in one transaction. A task in PREPARING/RUNNING/VERIFYING/EVALUATING without a lease
 * (its worker finished a step or was reaped) is claimed again without a transition. Returns every task it passed over and why.
 */
export function dispatchNext(d: DispatchDeps, worker: string): { claimed: Claimed | null; skipped: Skip[] } {
  const now = d.now();
  const nowIso = now.toISOString();
  const tasks = d.store.listTasks();
  const counts = liveCounts(tasks, nowIso);
  const candidates = tasks.filter((t) => !leaseLive(t, nowIso) && (t.status === "QUEUED" || isActive(t))).sort(byPriority);
  const skipped: Skip[] = [];
  let events: ReturnType<typeof d.store.listEventsOfTypes> | null = null;
  for (const t of candidates) {
    if (d.isPaused(t.project)) { skipped.push({ taskId: t.id, reason: "paused" }); continue; }
    if (counts.total >= d.limits.global) { skipped.push({ taskId: t.id, reason: "limit-global" }); continue; }
    if ((counts.byProject.get(t.project) ?? 0) >= d.limits.perProject) { skipped.push({ taskId: t.id, reason: "limit-project" }); continue; }
    if (t.status === "QUEUED") {
      events ??= d.store.listEventsOfTypes([MERGED, REVERTED]);
      if (!depsSatisfied(d.dependsOn(t), events)) { skipped.push({ taskId: t.id, reason: "deps" }); continue; }
    }
    const verdict = d.mayDispatch(t);
    if (!verdict.allow) { skipped.push({ taskId: t.id, reason: "hook", detail: verdict.reason }); continue; }
    try {
      const claimed = claimOne(d, t, worker, now);
      if (claimed) return { claimed, skipped };
      skipped.push({ taskId: t.id, reason: "refused" });
    } catch (err) {
      if (!isRace(err)) throw err;
      skipped.push({ taskId: t.id, reason: "lost-race" });
    }
  }
  return { claimed: null, skipped };
}

function claimOne(d: DispatchDeps, t: Task, worker: string, now: Date): Claimed | null {
  const leaseUntil = new Date(now.getTime() + d.leaseMs).toISOString();
  let transition;
  if (t.status === "QUEUED") {
    const view = taskView(t);
    const decision = decide(view, { name: "claim" }, claimContext(d));
    if (decision.kind === "refused") return null;
    // A ceiling can turn the claim into BLOCKED: record that, and do not give the task a lease.
    if (decision.to !== "PREPARING") { applyTransition(d.store, t.id, view, decision); return null; }
    transition = transitionCommit(t.id, view, decision);
  }
  const task = d.store.claimLease({ taskId: t.id, worker, leaseUntil, ...(transition ? { transition } : {}) });
  return { task, fence: task.fence, leaseUntil };
}

/** The event that says "the worker of this state is gone" (spec 4.2 rows `crash` and `infra-error`). */
function crashEvent(state: string): string | null {
  if (state === "RUNNING") return "crash";
  return state === "PREPARING" || state === "VERIFYING" || state === "EVALUATING" ? "infra-error" : null;
}

function crashTransition(d: DispatchDeps, t: Task, detail: string): { transition: Transition; view: ReturnType<typeof taskView> } | null {
  const name = crashEvent(t.status);
  if (name === null) return null;
  const view = taskView(t);
  const decision = decide(view, { name, detail }, baseContext(d.decideLimits, d.redact));
  return decision.kind === "transition" ? { transition: decision, view } : null;
}

/**
 * A lease that ran out means the worker is gone: the task takes the `crash` (RUNNING) or `infra-error` row, which
 * counts one infra retry, and its lease is cleared. The next dispatch then runs it again, or the infra ceiling blocks it.
 * Returns the ids it reaped. Two reapers on one task: one wins, the other sees LEASE_HELD/STALE and moves on.
 */
export function reapExpired(d: DispatchDeps): string[] {
  const nowIso = d.now().toISOString();
  const reaped: string[] = [];
  for (const t of d.store.listTasks()) {
    if (t.leaseOwner === null || leaseLive(t, nowIso) || !isActive(t)) continue;
    const c = crashTransition(d, t, `lease of ${t.leaseOwner} ran out at ${t.leaseUntil}`);
    if (!c) continue;
    try {
      d.store.reapLease({ transition: transitionCommit(t.id, c.view, c.transition), expect: { kind: "expired" } });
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
    if (c) d.store.reapLease({ transition: transitionCommit(t.id, c.view, c.transition), expect: { kind: "fence", fence } });
    else d.store.releaseLease(taskId, fence);
  } catch (err) {
    if (!isRace(err)) throw err; // lease already gone: the reaper or a newer holder owns the task now
  }
}
