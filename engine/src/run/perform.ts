import { reserveWithBudget } from "../budget/index.ts";
import { makeRedactor } from "../adapters/agent/index.ts";
import type { RunResult } from "../adapters/agent/index.ts";
import { buildCrashHandoff, diffStat, eventTail, journalTail, recordAssignment, storeCrashHandoff } from "../checkpoint/index.ts";
import type { Assignment, CheckpointRequest, CheckpointResult } from "../checkpoint/index.ts";
import type { Handoff } from "../contract/index.ts";
import { newlyDone, storeEvidence, storeHandoff } from "../dossier/index.ts";
import type { Progress } from "../dossier/index.ts";
import type { PushResult } from "../publish/index.ts";
import type { Run } from "../store/index.ts";
import { StoreError } from "../store/index.ts";
import { runAgent } from "./agent.ts";
import { briefFor } from "./brief.ts";
import { actionFor } from "./classify.ts";
import { COST_EVENT } from "./limits.ts";
import { classifyError, closeRun, recordEnd } from "./state.ts";
import { countInfra, isComplete, noteBlocked, progressAt, pushOptions, verifyCommit } from "./steps.ts";
import { move } from "./transition.ts";
import { noteReplan } from "./replan.ts";
import { classifyPrepareFailure, setupFindingsBrief, setupFindingsFor } from "./setup-classify.ts";
import type { RunDeps, TaskEnd } from "./types.ts";

const RESULT_EVENT = "run.result";
export const label = (seq: number): string => `r-${String(seq).padStart(4, "0")}`;
export const block = (d: RunDeps, reason: string, detail: string): TaskEnd => recordEnd(d, { status: "blocked", reason, detail: detail.slice(0, 1000) });

function previousHandoffInvalid(d: RunDeps): boolean {
  const last = d.store.listEvents(d.cfg.task.task_id).filter((e) => e.type === RESULT_EVENT).at(-1);
  return last !== undefined && (last.payload as { handoffValid: boolean }).handoffValid === false;
}

/** Returned by `prepareRun` when the setup failure was classified and counted: go round the loop again, nothing was spawned. Compared by identity. */
export const PREPARE_RETRY: TaskEnd = Object.freeze({ status: "paused", reason: "setup_retry", detail: "" }) as TaskEnd;

/** Steps a to e of spec 7.4 rule 2 (the workspace port), then the second look at the kill switch just before the spawn. */
export async function prepareRun(d: RunDeps, head: string, role: "implement" | "plan" = "implement"): Promise<TaskEnd | undefined> {
  const { project } = d.cfg;
  const r = await d.workspace.prepare({ sha: head, base: project.repo.base_branch, role, runtime: project.agents.implement.runtime, setup: role === "plan" || setupFindingsFor(d, head) !== undefined ? undefined : project.commands.setup });
  d.store.appendEvent({ taskId: d.cfg.task.task_id, type: "run.prepared", payload: { sha: head, steps: r.steps, ...(r.ok ? { restored: r.restored } : { failed: r.kind }) } });
  if (!r.ok && r.kind === "setup_failed") {
    const end = await classifyPrepareFailure(d, head, r.detail);
    return end === undefined ? PREPARE_RETRY : block(d, end.reason, end.detail);
  }
  if (!r.ok) return block(d, "policy", r.detail);
  const sw = d.activeSwitch();
  return sw === undefined ? undefined : { status: "paused", reason: "kill_switch", detail: `${sw.name} set by ${sw.source} at ${sw.at}` };
}

function keepHandoff(d: RunDeps, run: Run, runLabel: string, result: RunResult): Handoff | null {
  const text = result.handoff !== undefined ? JSON.stringify(result.handoff) : result.rawHandoff;
  if (text === undefined) return null;
  const stored = storeHandoff(d.dossier, text, { runId: runLabel });
  if (!stored.valid) return null;
  d.store.recordHandoff({ taskId: d.cfg.task.task_id, number: stored.number, runId: run.id, path: stored.path, checksum: stored.checksum });
  return stored.handoff;
}

export function pushProblem(push: PushResult): string | undefined {
  return push.status === "foreign" || push.status === "missing" || push.status === "lease_failed"
    ? `the push of the task branch ended as ${push.status}: someone else moved the branch, a person must decide`
    : undefined;
}

type Settled = { cp: CheckpointResult; handoff: Handoff | null };

async function checkpoint(d: RunDeps, run: Run, runLabel: string, head: string, handoff: Handoff | null): Promise<CheckpointResult> {
  const req: CheckpointRequest = {
    project: d.cfg.project.id, taskId: d.cfg.task.task_id, runId: runLabel, storeRunId: run.id, role: "implement", assignedSha: head, ref: d.cfg.ref,
    handoff, push: pushOptions(d),
  };
  return await d.workspace.checkpoint(req);
}

async function crashHandoff(d: RunDeps, run: Run, a: Assignment, result: RunResult, cp: CheckpointResult): Promise<void> {
  const reason = `${result.exitReason}${result.detail === undefined ? "" : `: ${result.detail}`}`;
  const facts = {
    taskId: d.cfg.task.task_id, assignment: a, reason, diffStat: await diffStat(d.git.engineGit, a.assignedSha, cp.head), changed: cp.changed,
    journal: journalTail(d.dossier), verify: null, eventTail: eventTail(d.store, d.cfg.task.task_id, run.id), restores: cp.restores,
    redact: makeRedactor(d.agentEnv),
  };
  storeCrashHandoff(d.store, d.dossier, buildCrashHandoff(facts), run.id);
}

/** After a finished run: blocked stops the task; replan goes back to the Plan stage with a new contract version; done and partial are checked by verify and progress. */
async function afterFinished(d: RunDeps, runLabel: string, prog: Progress, handoff: Handoff, head: string): Promise<TaskEnd | undefined> {
  if (handoff.status === "blocked") return block(d, "handoff_blocked", handoff.blocker ?? handoff.summary);
  if (handoff.status === "replan") {
    noteReplan(d, runLabel, handoff.blocker ?? handoff.summary);
    return noteBlocked(d, move(d, "replan", {}, "the agent asks for a new plan"));
  }
  const end = await verifyCommit(d, head, runLabel);
  if (end !== undefined) return recordEnd(d, end);
  const next = await progressAt(d, head);
  // Spec 4.2: a partial run with no new done step is an attempt. So is a "done" the engine cannot confirm.
  // A complete plan with a verified head needs no more runs: the loop moves to VERIFYING on its next turn (`done`).
  if (isComplete(next, head)) return undefined;
  return noteBlocked(d, move(d, "partial", { newStepsDone: newlyDone(prog, next).length > 0 }));
}

async function settle(d: RunDeps, run: Run, a: Assignment, head: string, prog: Progress, result: RunResult): Promise<TaskEnd | undefined> {
  const id = d.cfg.task.task_id;
  const runLabel = a.runLabel;
  if (result.costUsd !== undefined) d.store.appendEvent({ taskId: id, runId: run.id, type: COST_EVENT, payload: { usd: result.costUsd } });
  const decided = actionFor(result.exitReason);
  if (decided === "env") {
    closeRun(d.store, run.id, result.exitReason);
    return block(d, "env_error", `${result.exitReason}: ${result.detail ?? ""} (not retried: fix the environment)`);
  }
  const handoff = keepHandoff(d, run, runLabel, result);
  // Finished, but no handoff the dossier accepts: output_invalid, one attempt, like the adapter's own reason.
  const action = decided === "finished" && handoff === null ? "attempt" : decided;
  d.store.appendEvent({ taskId: id, runId: run.id, type: RESULT_EVENT, payload: { label: runLabel, exitReason: result.exitReason, handoffValid: handoff !== null } });
  const cp = await checkpoint(d, run, runLabel, head, handoff);
  const stop = pushProblem(cp.push);
  if (stop !== undefined) {
    closeRun(d.store, run.id, "push_" + cp.push.status);
    return block(d, `push_${cp.push.status}`, stop);
  }
  if (cp.restores.length > 0) storeEvidence(d.dossier, runLabel, "h8a-restores.json", `${JSON.stringify(cp.restores, null, 2)}\n`);
  if (handoff === null) await crashHandoff(d, run, a, result, cp);
  closeRun(d.store, run.id, result.exitReason);
  if (action === "infra") return void (await countInfra(d, `agent run ${runLabel}: ${result.exitReason}`));
  if (action === "attempt") return noteBlocked(d, move(d, "partial", { newStepsDone: false }));
  if (action === "policy") return block(d, "budget", `${result.exitReason}: ${result.detail ?? ""}`);
  return await afterFinished(d, runLabel, prog, handoff!, cp.head);
}

function feedbackOf(d: RunDeps, head: string): { feedback?: string } {
  const f = setupFindingsFor(d, head);
  return f === undefined ? {} : { feedback: setupFindingsBrief(f) };
}

async function execute(d: RunDeps, run: Run, head: string, prog: Progress, startedAt: number): Promise<TaskEnd | undefined> {
  const t = d.store.getTask(d.cfg.task.task_id)!;
  const runLabel = label(run.seq);
  const a: Assignment = {
    projectId: d.workspace.slot.projectId, slotId: d.workspace.slot.slotId, runLabel, role: "implement", attempt: t.attempts + 1,
    agent: d.cfg.project.agents.implement, assignedSha: head, ref: d.cfg.ref,
  };
  recordAssignment(d.store, t.id, run.id, a);
  const brief = await briefFor(d, { label: runLabel, attempt: a.attempt, previousHandoffInvalid: previousHandoffInvalid(d), ...feedbackOf(d, head) }, prog);
  const result = await runAgent(d, { runId: run.id, label: runLabel, brief, startedAt });
  return await settle(d, run, a, head, prog, result);
}

/**
 * The one place a run is reserved, for every role. The budget gate (task, project day, kill switch) and the run
 * reservation are one transaction (budget/gate.ts). A refusal is a decision: out of task budget blocks the task
 * (spec 4.2), out of daily budget, too many runs to add up, or a pause flag stops this spawn and leaves the task as it is.
 */
export function reserve(d: RunDeps, role: "implement" | "plan" | "evaluate" = "implement"): Run | TaskEnd {
  try {
    const r = reserveWithBudget({ store: d.store, limits: d.cfg.limits, project: d.cfg.project.id, taskId: d.cfg.task.task_id, role, now: d.clock(), activeSwitch: d.activeSwitch });
    if (r.allowed) return r.run;
    if (r.reason === "task_budget") return block(d, "budget", r.detail);
    return { status: "paused", reason: r.reason, detail: r.detail };
  } catch (e) {
    if (e instanceof StoreError && e.code === "MAX_RUNS_EXCEEDED") return block(d, "max_runs", e.message);
    throw e;
  }
}

/** One run of the loop: prepare the workspace, reserve the run, spawn, checkpoint, verify, count. Undefined: go on. */
export async function performRun(d: RunDeps, head: string, prog: Progress): Promise<TaskEnd | undefined> {
  const startedAt = d.now();
  let run: Run | undefined;
  try {
    const stop = await prepareRun(d, head);
    if (stop === PREPARE_RETRY) return undefined;
    if (stop !== undefined) return stop;
    const reserved = reserve(d);
    if ("status" in reserved) return reserved;
    run = reserved;
    return await execute(d, run, head, prog, startedAt);
  } catch (e) {
    const f = classifyError(e);
    if (run !== undefined) closeRun(d.store, run.id, `error-${f.kind}`);
    if (f.kind === "bug") throw e;
    if (f.kind === "policy" || f.kind === "config") return block(d, f.kind, f.message);
    await countInfra(d, f.message);
    return undefined;
  }
}
