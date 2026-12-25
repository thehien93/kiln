import { cleanFor, say, word } from "./clean.ts";
import { recoverCrashedRuns } from "../checkpoint/index.ts";
import type { RecoverContext, RecoveryReport } from "../checkpoint/index.ts";
import type { FencedStore } from "./fenced-store.ts";
import { sweepFileListDirs } from "../evaluate/index.ts";
import type { SweepOptions, SweepResult } from "../evaluate/index.ts";
import { classifyFor, writeEvent } from "./state.ts";
import { countInfra } from "./steps.ts";
import { recoverDossier } from "./dossier-recover.ts";
import { settleOops } from "./oops.ts";
import type { RunDeps, TaskEnd } from "./types.ts";

export const RECOVERED_EVENT = "run.recovered";
export const RECOVERY_SEEN_EVENT = "run.recovery_seen";

/**
 * Engine-wide recovery of runs that a dead engine left behind (sweep of quarantine, crashed runs, orphan slots). It belongs
 * to the PROCESS, not to a task: call it once when the engine starts, before any `runTask`, and never while tasks run. A
 * run it finds is written as an event of its task, which that task's `runTask` reads once (`run.recovered`).
 * Two functions for a scheduler: `recoverEngine(deps)` once at start, then `runTask(deps)` per task.
 */
/** `recoverCrashedRuns` with a fenced store: the recovery writes (crash handoffs, closed runs, destroyed slots) only while the right to write is held. */
export async function recoverCrashed(ctx: Omit<RecoverContext, "store"> & { store: FencedStore }): Promise<RecoveryReport> {
  return await recoverCrashedRuns(ctx);
}

export async function recoverEngine(d: Pick<RunDeps, "startup" | "store" | "agentEnv">, o: SweepOptions = {}): Promise<SweepResult> {
  const fileLists = await sweepFileListDirs(o);
  const report = await d.startup();
  for (const o of report.outcomes) {
    if (o.action === "skipped" || d.store.getTask(o.taskId) === undefined) continue; // somebody works on it: nothing is written, a later pass recovers it
    const failed = o.action === "failed" ? classifyFor(d, o.error) : {};
    writeEvent(d, { taskId: o.taskId, type: RECOVERED_EVENT, payload: { runId: o.runId, action: o.action, ...failed } });
  }
  return fileLists;
}

type Recovered = { runId: number; action: string; kind?: string; message?: string };

/** What recovery found for THIS task and this task has not read yet. Spec 4.2: a crash while RUNNING is infra+1; each run counts once. */
export async function ownRecovery(d: RunDeps): Promise<TaskEnd | undefined> {
  await settleOops(d);
  const dossier = await recoverDossier(d);
  if (dossier !== undefined) return dossier;
  const id = d.cfg.task.task_id;
  const events = d.store.listEvents(id);
  const seen = new Set(events.filter((e) => e.type === RECOVERY_SEEN_EVENT).map((e) => (e.payload as { runId: number }).runId));
  const fresh = events.filter((e) => e.type === RECOVERED_EVENT).map((e) => e.payload as Recovered).filter((r) => !seen.has(r.runId));
  const bad: Recovered[] = [];
  for (const r of fresh) {
    writeEvent(d, { taskId: id, type: RECOVERY_SEEN_EVENT, payload: { runId: r.runId } });
    if (r.action === "failed") bad.push(r);
    else if (["checkpointed", "already-checkpointed", "lost", "unassigned"].includes(r.action)) await countInfra(d, say`run ${r.runId} was recovered after an engine crash (${word(r.action)})`);
  }
  if (bad.length === 0) return undefined;
  const what = bad.map((r) => `${id} run ${r.runId}: ${r.message ?? ""}`).join("; ");
  const kinds = bad.map((r) => r.kind);
  const reason = kinds.every((k) => k === "policy") ? "policy" : kinds.every((k) => k === "config") ? "config" : "recovery_failed";
  return { status: "blocked", reason, detail: say`recovery of crashed runs failed, a person must look: ${cleanFor(d, what, 800)}` };
}
