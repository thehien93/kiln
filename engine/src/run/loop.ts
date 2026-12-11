import { readPlan } from "../dossier/index.ts";
import { refTip, verifiedBySha } from "./facts.ts";
import { limitEnd } from "./limits.ts";
import { performRun, pushProblem } from "./perform.ts";
import { classifyError, recordEnd, storedEnd } from "./state.ts";
import { countInfra, isComplete, progressAt, pushOptions, verifyCommit } from "./steps.ts";
import type { CheckpointRequest } from "../checkpoint/index.ts";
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
  const kinds = bad.map((o) => classifyError(o.error).kind);
  const reason = kinds.every((k) => k === "policy") ? "policy" : kinds.every((k) => k === "config") ? "config" : "recovery_failed";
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
  if (isComplete(prog, head)) return await pushedEnd(d, head);
  return await performRun(d, head, prog);
}

const headPushed = (d: RunDeps, head: string): boolean => d.store.getPushState(d.cfg.project.id, d.cfg.ref).lastPushedSha === head;

/** Push a head that engine.git holds but the remote does not: the checkpoint's own push failed, or the engine died before it ran. */
async function pushPending(d: RunDeps, head: string): Promise<TaskEnd | undefined> {
  const req: CheckpointRequest = {
    project: d.cfg.project.id, taskId: d.cfg.task.task_id, runId: "r-push", role: "implement", assignedSha: head, ref: d.cfg.ref, handoff: null, push: pushOptions(d),
  };
  const push = await d.workspace.push(req, head);
  const stop = pushProblem(push);
  if (stop !== undefined) return { status: "blocked", reason: `push_${push.status}`, detail: stop };
  return undefined;
}

/**
 * A task is done only when the push of this head succeeded, whatever path led here (#80). A head that is
 * checkpointed but not pushed is pushed again (#82): a transient failure goes through the infra count, so it
 * is bounded by `max_infra_retries`; policy and config errors block at once. (head == base cannot get here: a
 * complete plan needs a checkpoint commit above the base.)
 */
async function pushedEnd(d: RunDeps, head: string): Promise<TaskEnd | undefined> {
  const id = d.cfg.task.task_id;
  if (!headPushed(d, head)) {
    try {
      const stop = await pushPending(d, head);
      if (stop !== undefined) return recordEnd(d.store, id, stop);
    } catch (e) {
      return await failureEnd(d, e);
    }
  }
  if (!headPushed(d, head)) {
    const pushed = d.store.getPushState(d.cfg.project.id, d.cfg.ref).lastPushedSha;
    return recordEnd(d.store, id, { status: "blocked", reason: "head_not_pushed", detail: `${head.slice(0, 8)} passed verify but is not on the remote (last pushed: ${pushed?.slice(0, 8) ?? "nothing"}): a person must look` });
  }
  return recordEnd(d.store, id, { status: "done", reason: "complete", detail: `every plan step is done and ${head.slice(0, 8)} passed verify` });
}

/** A failure outside a run: policy and config block, infrastructure is counted (undefined: go round again), a bug propagates. */
async function failureEnd(d: RunDeps, e: unknown): Promise<TaskEnd | undefined> {
  const f = classifyError(e);
  if (f.kind === "bug") throw e;
  if (f.kind === "policy" || f.kind === "config") return recordEnd(d.store, d.cfg.task.task_id, { status: "blocked", reason: f.kind, detail: f.message });
  await countInfra(d, f.message);
  return undefined;
}

/** An infrastructure failure outside a run (the verify of a commit) is counted and retried; policy and config block. */
async function guarded(d: RunDeps, fn: () => Promise<TaskEnd | undefined>): Promise<TaskEnd | undefined> {
  try {
    const end = await fn();
    return end === undefined ? undefined : recordEnd(d.store, d.cfg.task.task_id, end);
  } catch (e) {
    return await failureEnd(d, e);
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
