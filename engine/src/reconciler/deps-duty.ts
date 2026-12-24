import { markerOf } from "./ids.ts";
import { createHash } from "node:crypto";
import { effectiveMerges, revertedShas } from "../scheduler/index.ts";
import { pendingCapReached } from "../store/index.ts";
import type { Task } from "../store/index.ts";
import { T_DEPS_NOTIFIED } from "./events.ts";
import { baseOf, hasMarker, ticketRefOf } from "./facts.ts";
import type { TaskFacts } from "./facts.ts";
import type { TickShared } from "./pr-duty.ts";
import { emit, step } from "./step.ts";
import type { ReconcilerDeps, TickReport } from "./types.ts";

/** States with no deps-unsatisfied row that changes them: the code is merged (MERGED, LEARNING, DONE) or the task waits. */
const NOTE_ONLY = ["INTAKE", "NEEDS_CLARIFICATION", "QUEUED", "BLOCKED", "MERGED", "LEARNING", "DONE"];
const BLOCKS = ["PREPARING", "RUNNING", "VERIFYING", "EVALUATING", "PR_OPEN", "AWAIT_HUMAN", "MERGE_QUEUED"];
const SHAPE = /^[A-Za-z0-9._-]{1,100}#[0-9]{1,9}$/;

export type DepLoss = { kind: "lost" | "dead"; key: string };

/**
 * Whether a prerequisite lost what satisfied it (spec 3). `lost`: it has merges and none counts any more (its SHA or one
 * in `built_on` was reverted). `dead`: it never merged and every version is terminal. A v1 that is CANCELLED while v2 lives is not dead.
 * The key names the cause, so a new revert gives a new key and a repeated tick gives the same one.
 */
export function depLoss(dep: string, shared: TickShared, capReached = false): DepLoss | undefined {
  const base = baseOf(dep);
  // Safe side: the list of reverts overflowed and a person has not looked, so no merge is known to be in effect.
  if (capReached && shared.mergeEvents.some((e) => e.type === "task.merged" && baseOf(e.taskId) === base)) return { kind: "lost", key: `${base}|cap` };
  const reverted = revertedShas(shared.mergeEvents);
  if (effectiveMerges(dep, shared.mergeEvents, reverted).length > 0) return undefined;
  const mine = shared.mergeEvents.filter((e) => e.type === "task.merged" && baseOf(e.taskId) === base);
  if (mine.length > 0) {
    const involved = mine.flatMap((e) => {
      const p = (e.payload ?? {}) as { mergeSha?: unknown; builtOn?: unknown };
      return [p.mergeSha, ...(Array.isArray(p.builtOn) ? p.builtOn : [])].filter((s): s is string => typeof s === "string" && reverted.has(s));
    });
    return { kind: "lost", key: `${base}|lost|${createHash("sha256").update([...new Set(involved)].sort().join(",")).digest("hex").slice(0, 16)}` };
  }
  const versions = shared.tasks.filter((t) => baseOf(t.id) === base);
  if (versions.length > 0 && versions.every((t) => t.status === "CANCELLED" || t.status === "REVERTED")) return { kind: "dead", key: `${base}|dead` };
  return undefined;
}

async function tell(d: ReconcilerDeps, task: Task, loss: DepLoss, dep: string): Promise<void> {
  await d.signal({ kind: "deps-unsatisfiable", taskId: task.id, dep });
  const what = SHAPE.test(dep) ? ` (${dep})` : "";
  await d.tickets.commentOnce(ticketRefOf(task), markerOf("deps", task.id, loss.key, dep), `A task this one depends on${what} no longer has a merge in effect (${loss.kind === "lost" ? "it was reverted" : "it ended without a merge"}). Change depends_on to the ticket that redoes it.`);
  d.store.appendEvent({ taskId: task.id, type: T_DEPS_NOTIFIED, payload: { key: loss.key, dep, kind: loss.kind } });
}

/**
 * Dependents of a prerequisite that lost its merge (spec 3, 4.2): waiting tasks stay and are told; a task that runs
 * before the merge becomes BLOCKED (spec) and is told; a merged one is only told. One dependency per task per tick.
 * Order: the transition first, then signal, comment and marker, so a crash after the transition still ends in the notice.
 */
export async function depsPhase(d: ReconcilerDeps, task: Task, facts: TaskFacts, shared: TickShared, report: TickReport): Promise<boolean> {
  if (!NOTE_ONLY.includes(task.status) && !BLOCKS.includes(task.status)) return false;
  let deps: readonly string[];
  try {
    deps = d.dependsOn(task);
  } catch (e) {
    emit(d, report, { taskId: task.id, phase: "deps", code: "unknown-evidence", detail: e instanceof Error ? e.name : "error" });
    return false;
  }
  for (const dep of deps) {
    const loss = depLoss(dep, shared, pendingCapReached(d.store, d.project));
    if (loss === undefined || hasMarker(facts.events, T_DEPS_NOTIFIED, "key", loss.key)) continue;
    let changed = false;
    if (BLOCKS.includes(task.status)) {
      const r = step(d.store, task, "deps-unsatisfied", { limits: d.limits, redact: d.redact, facts });
      if (r.kind !== "applied") {
        emit(d, report, { taskId: task.id, phase: "deps", code: r.kind === "stale" ? "stale" : r.code, detail: dep });
        return false;
      }
      report.applied.push({ taskId: task.id, event: "deps-unsatisfied", to: r.task.status });
      await d.control.stop(task.id);
      changed = true;
    }
    await tell(d, task, loss, dep);
    return changed;
  }
  return false;
}
