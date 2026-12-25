import type { CleanText } from "./clean.ts";
import { abortable } from "./abort.ts";
import { VERIFY_STEP_LIMIT_MS } from "./step-limits.ts";
import { cleanFor, say, word } from "./clean.ts";
import { createHash } from "node:crypto";
import type { CheckpointRequest } from "../checkpoint/index.ts";
import { storeVerifyResult, writeProgress } from "../dossier/index.ts";
import type { Progress } from "../dossier/index.ts";
import { backoffMs } from "./classify.ts";
import { checkpointFacts, VERIFIED_EVENT } from "./facts.ts";
import type { VerifiedPayload } from "./facts.ts";
import { runNumber, stepFloor } from "./replan.ts";
import { blockSummary } from "./summary.ts";
import { TASK_BLOCKED, writeEvent } from "./state.ts";
import { move } from "./transition.ts";
import type { Transition } from "../state/index.ts";
import type { RunDeps, TaskDeps, TaskEnd } from "./types.ts";

/** The progress of the task at `head`, recomputed from the branch and written to the dossier. */
export async function progressAt(d: RunDeps, head: string): Promise<Progress> {
  const all = await checkpointFacts(d.git.engineGit, d.store, d.cfg.task.task_id, d.cfg.baseSha, head);
  const floor = stepFloor(d);
  return writeProgress(d.dossier, floor === 0 ? all : all.filter((f) => runNumber(f.run_id) > floor));
}

export function isComplete(p: Progress, head: string): boolean {
  return p.steps.every((s) => s.status === "done") && p.head_verify?.passed === true && p.head_verify.sha === head;
}

/** The push settings of this task: the same for the checkpoint after a run and for the push of a head that is already checkpointed. */
export function pushOptions(d: RunDeps): CheckpointRequest["push"] {
  return { remoteUrl: d.cfg.remoteUrl, base: d.cfg.baseSha, scanner: d.scanner, ...(d.tokenProvider === undefined ? {} : { tokenProvider: d.tokenProvider }) };
}

const CEILING_NAME: Record<string, string> = { "max-attempts": "max_attempts", "max-runs": "max_runs", "max-infra": "max_infra_retries", budget: "budget" };

/** After a transition that ended in BLOCKED (a ceiling of the table): the reason, the failure class and a summary for a person go into `task.blocked`. */
export function noteBlocked(d: TaskDeps, t: Transition, as?: string): TaskEnd | undefined {
  if (t.to !== "BLOCKED") return undefined;
  const reason = as ?? CEILING_NAME[t.reason ?? ""] ?? "policy";
  const end: TaskEnd = { status: "blocked", reason, detail: blockSummary(d, reason) };
  writeEvent(d, { taskId: d.cfg.task.task_id, type: TASK_BLOCKED, payload: { reason, failure_class: t.failureClass, detail: end.detail } });
  return end;
}

/**
 * Counts one infrastructure retry through the table (RUNNING: `crash`; PREPARING, VERIFYING, EVALUATING: `infra-error`) and
 * waits the backoff of spec 4.3. Never an attempt. The table blocks at `max_infra_retries`: a BLOCKED task is read by the
 * loop at its next turn.
 */
export async function countInfra(d: RunDeps, why: CleanText): Promise<void> {
  const id = d.cfg.task.task_id;
  const status = d.store.getTask(id)!.status;
  const t = move(d, status === "RUNNING" ? "crash" : "infra-error", {}, why);
  writeEvent(d, { taskId: id, type: "run.infra", payload: { why: why.slice(0, 500), infra: t.infra } });
  noteBlocked(d, t);
  await d.sleep(backoffMs(t.infra)); // also at the ceiling: week 1 slept before it blocked, and the tests pin that
}

/** Engine-wide unique (the claim is per slot, and `cleanupVerify` matches by label): a hash of the task id, the sha and every counter that moves between two tries. */
export function verifyId(taskId: string, sha: string, counters: { runs: number; infra: number; attempts: number }): string {
  const h = createHash("sha256").update(taskId).digest("hex").slice(0, 10);
  return `v${h}-${sha.slice(0, 8)}-${counters.runs}-${counters.infra}-${counters.attempts}`;
}

function verifyIdFor(d: RunDeps, sha: string): string {
  return verifyId(d.cfg.task.task_id, sha, d.store.getTask(d.cfg.task.task_id)!);
}

/**
 * Grades one commit in a disposable container (spec 5.5) and records the outcome, which `computeProgress`
 * reads. Infrastructure failures are thrown by `verifyHead` and reach the caller as errors: never a fail.
 * Returns the end of the task when the install stage failed (spec 4.4 "Setup fail" is not classified in week 1).
 */
export async function verifyCommit(d: RunDeps, sha: string, runLabel: string): Promise<TaskEnd | undefined> {
  const r = await abortable(d, d.workspace.verify(sha, verifyIdFor(d, sha)), VERIFY_STEP_LIMIT_MS);
  const result = r.passed ? (r.evidence.state === "valid" ? r.evidence.result : null) : r.briefResult;
  const payload: VerifiedPayload = { sha, passed: r.passed, stage: r.stage, reason: cleanFor(d, r.reason, 300), result, ...(r.outcome === "timed_out" ? { timedOut: true } : {}) };
  writeEvent(d, { taskId: d.cfg.task.task_id, type: VERIFIED_EVENT, payload });
  if (result !== null && r.passed) {
    try {
      storeVerifyResult(d.dossier, runLabel, JSON.stringify(result));
    } catch (e) {
      if ((e as { code?: string }).code !== "exists") throw e;
    }
  }
  if (!r.passed && r.stage === "install") {
    return { status: "blocked", reason: "setup_failed", detail: say`install failed at ${word(sha.slice(0, 8))}: ${cleanFor(d, r.reason, 500)}` };
  }
  return undefined;
}
