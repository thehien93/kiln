import { readPlan } from "../dossier/index.ts";
import { refTip, verifiedBySha } from "./facts.ts";
import { limitEnd } from "./limits.ts";
import { performRun } from "./perform.ts";
import { classifyError, recordEnd, storedEnd } from "./state.ts";
import { countInfra, isComplete, progressAt, verifyCommit } from "./steps.ts";
import type { RunDeps, TaskEnd } from "./types.ts";

const PLAN_MESSAGE = "the task has no frozen contract: pass `--plan <plan.json>` to `kiln run` (a planner run is not part of week 1)";

function begin(d: RunDeps): TaskEnd | undefined {
  const id = d.cfg.task.task_id;
  if (d.store.getTask(id) === undefined) d.store.createTask({ id, project: d.cfg.project.id, maxRuns: d.cfg.limits.max_runs, status: "RUNNING" });
  const stored = storedEnd(d.store, id);
  if (stored !== undefined) return stored;
  if (readPlan(d.dossier) === undefined) return { status: "plan_unavailable", reason: "plan_unavailable", detail: PLAN_MESSAGE };
  return undefined;
}

async function startup(d: RunDeps): Promise<TaskEnd | undefined> {
  const report = await d.startup();
  // Spec 4.2: a crash while RUNNING is infra+1. Each run that recovery closed as crashed counts once.
  for (const o of report.outcomes) {
    if (o.taskId !== d.cfg.task.task_id || !["checkpointed", "already-checkpointed", "lost"].includes(o.action)) continue;
    if (d.store.getTask(o.taskId) !== undefined) await countInfra(d, `run ${o.runId} was recovered after an engine crash (${o.action})`);
  }
  const bad = report.outcomes.filter((o) => o.action === "failed");
  if (bad.length === 0) return undefined;
  const what = bad.map((o) => `${o.taskId} run ${o.runId}: ${classifyError(o.error).message}`).join("; ");
  const reason = bad.every((o) => classifyError(o.error).kind === "policy") ? "policy" : "recovery_failed";
  return { status: "blocked", reason, detail: `recovery of crashed runs failed, a person must look: ${what}`.slice(0, 1000) };
}

async function iterate(d: RunDeps): Promise<TaskEnd | undefined> {
  const id = d.cfg.task.task_id;
  const sw = d.activeSwitch();
  if (sw !== undefined) return { status: "paused", reason: "kill_switch", detail: `${sw.name} set by ${sw.source} at ${sw.at}` };
  const lim = limitEnd(d.store, d.cfg, id);
  if (lim !== undefined) return recordEnd(d.store, id, lim);
  const head = (await refTip(d.git.engineGit, d.cfg.ref)) ?? d.cfg.baseSha;
  if (head !== d.cfg.baseSha && !verifiedBySha(d.store, id).has(head)) {
    return await guarded(d, async () => verifyCommit(d, head, "r-0000"));
  }
  const prog = await progressAt(d, head);
  if (isComplete(prog, head)) return pushedEnd(d, head);
  return await performRun(d, head, prog);
}

/** Defence in depth (#80): a task is done only when the push of this head succeeded, whatever path led here. */
function pushedEnd(d: RunDeps, head: string): TaskEnd {
  const id = d.cfg.task.task_id;
  const pushed = d.store.getPushState(d.cfg.project.id, d.cfg.ref).lastPushedSha;
  if (head !== d.cfg.baseSha && pushed !== head) {
    return recordEnd(d.store, id, { status: "blocked", reason: "head_not_pushed", detail: `${head.slice(0, 8)} passed verify but is not on the remote (last pushed: ${pushed?.slice(0, 8) ?? "nothing"}): a person must look` });
  }
  return recordEnd(d.store, id, { status: "done", reason: "complete", detail: `every plan step is done and ${head.slice(0, 8)} passed verify` });
}

/** An infrastructure failure outside a run (the verify of a commit) is counted and retried; policy blocks. */
async function guarded(d: RunDeps, fn: () => Promise<TaskEnd | undefined>): Promise<TaskEnd | undefined> {
  try {
    const end = await fn();
    return end === undefined ? undefined : recordEnd(d.store, d.cfg.task.task_id, end);
  } catch (e) {
    const f = classifyError(e);
    if (f.kind === "bug") throw e;
    if (f.kind === "policy") return recordEnd(d.store, d.cfg.task.task_id, { status: "blocked", reason: "policy", detail: f.message });
    await countInfra(d, f.message);
    return undefined;
  }
}

/** `kiln run`: take the task from its current state to done, blocked, paused or a missing plan. */
export async function runTask(d: RunDeps): Promise<TaskEnd> {
  try {
    const failed = await startup(d);
    if (failed !== undefined) return failed;
    const early = begin(d);
    if (early !== undefined) return early;
    for (;;) {
      const end = await iterate(d);
      if (end !== undefined) return end;
    }
  } finally {
    await d.workspace.destroy();
  }
}
