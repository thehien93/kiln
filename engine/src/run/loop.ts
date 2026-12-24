import { refTip, verifiedBySha } from "./facts.ts";
import { limitEnd } from "./limits.ts";
import { performRun } from "./perform.ts";
import { hasPlan, planStage } from "./plan-stage.ts";
import { classifyError, recordEnd, storedEnd } from "./state.ts";
import { countInfra, isComplete, noteBlocked, progressAt, verifyCommit } from "./steps.ts";
import { evaluateStep } from "./evaluate-step.ts";
import { move } from "./transition.ts";
import { fixOwed, verifyStep } from "./verify-step.ts";
import type { RunDeps, TaskEnd } from "./types.ts";

function begin(d: RunDeps): TaskEnd | undefined {
  const id = d.cfg.task.task_id;
  if (d.store.getTask(id) === undefined) d.store.createTask({ id, project: d.cfg.project.id, maxRuns: d.cfg.limits.max_runs });
  return storedEnd(d.store, id);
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

/** One turn of the loop: the persisted state decides the step (spec 4.2); the dossier and the store tell what is already done. */
async function iterate(d: RunDeps): Promise<TaskEnd | undefined> {
  const id = d.cfg.task.task_id;
  const stored = storedEnd(d.store, id);
  if (stored !== undefined) return stored;
  const sw = d.activeSwitch();
  if (sw !== undefined) return { status: "paused", reason: "kill_switch", detail: `${sw.name} set by ${sw.source} at ${sw.at}` };
  const lim = limitEnd(d.store, d.cfg, id);
  if (lim !== undefined) return recordEnd(d, lim);
  const t = d.store.getTask(id)!;
  switch (t.status) {
    case "INTAKE":
      return noteBlocked(d, move(d, "readiness-ok"));
    case "QUEUED":
      return noteBlocked(d, move(d, "claim", { depsSatisfied: true }));
    case "PREPARING":
      return noteBlocked(d, move(d, "setup-ok", { skipsPlan: false }));
    case "RUNNING":
      return t.stage === "plan" ? await planTurn(d) : t.stage === "implement" ? await implementTurn(d) : { status: "blocked", reason: "policy", detail: `stage ${String(t.stage)} is not run by this loop` };
    case "VERIFYING":
      return await verifyStep(d);
    case "EVALUATING":
      return await evaluateStep(d);
    default:
      return recordEnd(d, { status: "blocked", reason: "policy", detail: `the task is in ${t.status}, which this loop does not run` });
  }
}

async function planTurn(d: RunDeps): Promise<TaskEnd | undefined> {
  if (!hasPlan(d)) return await planStage(d);
  // A contract is frozen (reviewed and agreed, or given by a person with --plan): go on to implement.
  return noteBlocked(d, move(d, "contract-agreed"));
}

async function implementTurn(d: RunDeps): Promise<TaskEnd | undefined> {
  const id = d.cfg.task.task_id;
  // A week 1 row is RUNNING[implement] by migration, also when no contract exists yet: back to plan (the table's `replan`, one attempt).
  if (!hasPlan(d)) return noteBlocked(d, move(d, "replan", {}, "no contract is frozen yet"));
  const head = (await refTip(d.git.engineGit, d.cfg.ref)) ?? d.cfg.baseSha;
  if (head !== d.cfg.baseSha && !verifiedBySha(d.store, id).has(head)) {
    return await guarded(d, async () => verifyCommit(d, head, "r-0000"));
  }
  const prog = await progressAt(d, head);
  if (isComplete(prog, head) && !fixOwed(d, head)) return noteBlocked(d, move(d, "done"));
  return await performRun(d, head, prog);
}

/** A failure outside a run: policy and config block, infrastructure is counted (undefined: go round again), a bug propagates. */
async function failureEnd(d: RunDeps, e: unknown): Promise<TaskEnd | undefined> {
  const f = classifyError(e);
  if (f.kind === "bug") throw e;
  if (f.kind === "policy" || f.kind === "config") return recordEnd(d, { status: "blocked", reason: f.kind, detail: f.message });
  await countInfra(d, f.message);
  return undefined;
}

/** An infrastructure failure outside a run (the verify of a commit) is counted and retried; policy and config block. */
async function guarded(d: RunDeps, fn: () => Promise<TaskEnd | undefined>): Promise<TaskEnd | undefined> {
  try {
    const end = await fn();
    return end === undefined ? undefined : recordEnd(d, end);
  } catch (e) {
    return await failureEnd(d, e);
  }
}

/** `kiln run`: take the task from its current state to done, blocked or paused. */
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
