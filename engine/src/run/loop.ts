import { refTip, verifiedBySha } from "./facts.ts";
import { throwIfAborted } from "./abort.ts";
import { finalizeStep } from "./finalize.ts";
import { cleanPlain, say, word } from "./clean.ts";
import { limitEnd } from "./limits.ts";
import { ownRecovery } from "./recovery.ts";
import { performRun } from "./perform.ts";
import { replanPending } from "./replan.ts";
import { hasPlan, planStage } from "./plan-stage.ts";
import { classifyFor, recordEnd, storedEnd } from "./state.ts";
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

/** One turn of the loop: the persisted state decides the step (spec 4.2); the dossier and the store tell what is already done. */
async function iterate(d: RunDeps): Promise<TaskEnd | undefined> {
  throwIfAborted(d);
  const id = d.cfg.task.task_id;
  const stored = storedEnd(d.store, id);
  if (stored !== undefined) return stored;
  const sw = d.activeSwitch();
  if (sw !== undefined) return { status: "paused", reason: "kill_switch", detail: say`${cleanPlain(sw.name, 100)} set by ${cleanPlain(sw.source, 100)} at ${cleanPlain(sw.at, 100)}` };
  const lim = limitEnd(d.store, d.cfg, id);
  const t = d.store.getTask(id)!;
  // PR_OPEN has no table row to BLOCKED for a ceiling: the accepted work waits (paused, nothing written) until a person raises the limit.
  if (lim !== undefined) return t.status === "PR_OPEN" ? { ...lim, status: "paused" } : recordEnd(d, lim);
  switch (t.status) {
    case "INTAKE":
      return noteBlocked(d, move(d, "readiness-ok"));
    case "QUEUED":
      return noteBlocked(d, move(d, "claim", { depsSatisfied: true }));
    case "PREPARING":
      return noteBlocked(d, move(d, "setup-ok", { skipsPlan: false }));
    case "RUNNING":
      return t.stage === "plan" ? await planTurn(d) : t.stage === "implement" ? await implementTurn(d) : { status: "blocked", reason: "policy", detail: say`stage ${word(String(t.stage))} is not run by this loop` };
    case "VERIFYING":
      return await verifyStep(d);
    case "EVALUATING":
      return await evaluateStep(d);
    case "PR_OPEN":
      return await finalizeStep(d);
    default:
      return recordEnd(d, { status: "blocked", reason: "policy", detail: say`the task is in ${word(t.status)}, which this loop does not run` });
  }
}

async function planTurn(d: RunDeps): Promise<TaskEnd | undefined> {
  if (!hasPlan(d) || replanPending(d)) return await planStage(d);
  // A contract is frozen (reviewed and agreed, or given by a person with --plan): go on to implement.
  return noteBlocked(d, move(d, "contract-agreed"));
}

async function implementTurn(d: RunDeps): Promise<TaskEnd | undefined> {
  const id = d.cfg.task.task_id;
  // A week 1 row is RUNNING[implement] by migration, also when no contract exists yet: back to plan (the table's `replan`, one attempt).
  if (!hasPlan(d)) return noteBlocked(d, move(d, "replan", {}, say`no contract is frozen yet`));
  // The agent asked for a re-plan and the engine stopped before the move: finish it (the request is the event, the move is the second write).
  if (replanPending(d)) return noteBlocked(d, move(d, "replan", {}, say`the agent asks for a new plan`));
  const head = (await refTip(d.git.engineGit, d.cfg.ref)) ?? d.cfg.baseSha;
  if (head !== d.cfg.baseSha && !verifiedBySha(d.store, id, d.cfg.baseSha).has(head)) {
    return await guarded(d, async () => verifyCommit(d, head, "r-0000"));
  }
  const prog = await progressAt(d, head);
  if (isComplete(prog, head) && !fixOwed(d, head)) return noteBlocked(d, move(d, "done"));
  return await performRun(d, head, prog);
}

/** A failure outside a run: policy and config block, infrastructure is counted (undefined: go round again), a bug propagates. */
async function failureEnd(d: RunDeps, e: unknown): Promise<TaskEnd | undefined> {
  const f = classifyFor(d, e);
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

/** One task to done, blocked or paused. No module state; engine-wide recovery is `recoverEngine`, called once by the process before this. */
/** `kiln run`: take the task from its current state to done, blocked or paused. */
export async function runTask(d: RunDeps): Promise<TaskEnd> {
  try {
    const early = begin(d);
    if (early !== undefined) return early;
    const failed = await ownRecovery(d);
    if (failed !== undefined) return recordEnd(d, failed);
    for (;;) {
      const end = await iterate(d);
      if (end !== undefined) return end;
    }
  } finally {
    await d.workspace.destroy();
  }
}
