import { clip, sanitize } from "../context/index.ts";
import { classifyError } from "./state.ts";
import { countInfra } from "./steps.ts";
import type { RunDeps, TaskEnd } from "./types.ts";

export const RECOVERED_EVENT = "run.recovered";
export const RECOVERY_SEEN_EVENT = "run.recovery_seen";

/**
 * Engine-wide recovery of runs that a dead engine left behind (sweep of quarantine, crashed runs, orphan slots). It belongs
 * to the PROCESS, not to a task: call it once when the engine starts, before any `runTask`, and never while tasks run. A
 * run it finds is written as an event of its task, which that task's `runTask` reads once (`run.recovered`).
 * Two functions for a scheduler: `recoverEngine(deps)` once at start, then `runTask(deps)` per task.
 */
export async function recoverEngine(d: Pick<RunDeps, "startup" | "store">): Promise<void> {
  const report = await d.startup();
  for (const o of report.outcomes) {
    if (d.store.getTask(o.taskId) === undefined) continue;
    const failed = o.action === "failed" ? { kind: classifyError(o.error).kind, message: clip(sanitize(classifyError(o.error).message), 300).text } : {};
    d.store.appendEvent({ taskId: o.taskId, type: RECOVERED_EVENT, payload: { runId: o.runId, action: o.action, ...failed } });
  }
}

type Recovered = { runId: number; action: string; kind?: string; message?: string };

/** What recovery found for THIS task and this task has not read yet. Spec 4.2: a crash while RUNNING is infra+1; each run counts once. */
export async function ownRecovery(d: RunDeps): Promise<TaskEnd | undefined> {
  const id = d.cfg.task.task_id;
  const events = d.store.listEvents(id);
  const seen = new Set(events.filter((e) => e.type === RECOVERY_SEEN_EVENT).map((e) => (e.payload as { runId: number }).runId));
  const fresh = events.filter((e) => e.type === RECOVERED_EVENT).map((e) => e.payload as Recovered).filter((r) => !seen.has(r.runId));
  const bad: Recovered[] = [];
  for (const r of fresh) {
    d.store.appendEvent({ taskId: id, type: RECOVERY_SEEN_EVENT, payload: { runId: r.runId } });
    if (r.action === "failed") bad.push(r);
    else if (["checkpointed", "already-checkpointed", "lost"].includes(r.action)) await countInfra(d, `run ${r.runId} was recovered after an engine crash (${r.action})`);
  }
  if (bad.length === 0) return undefined;
  const what = bad.map((r) => `${id} run ${r.runId}: ${r.message ?? ""}`).join("; ");
  const kinds = bad.map((r) => r.kind);
  const reason = kinds.every((k) => k === "policy") ? "policy" : kinds.every((k) => k === "config") ? "config" : "recovery_failed";
  return { status: "blocked", reason, detail: `recovery of crashed runs failed, a person must look: ${what}`.slice(0, 1000) };
}
