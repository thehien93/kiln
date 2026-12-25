import type { CleanText } from "./clean.ts";
import { mustContract } from "./contract-current.ts";
import { abortable } from "./abort.ts";
import { VERIFY_STEP_LIMIT_MS } from "./step-limits.ts";
import { cleanFor, say, word } from "./clean.ts";
import { createHash } from "node:crypto";
import type { CheckpointRequest } from "../checkpoint/index.ts";
import { storeVerifyResult, writeProgress } from "../dossier/index.ts";
import type { Progress } from "../dossier/index.ts";
import { backoffMs } from "./classify.ts";
import { assertGraded } from "../grader/index.ts";
import { checkpointFacts, VERIFIED_EVENT } from "./facts.ts";
import type { VerifiedPayload } from "./facts.ts";
import { gradingPayload } from "./grading-payload.ts";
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
  return writeProgress(d.dossier, floor === 0 ? all : all.filter((f) => runNumber(f.run_id) > floor), mustContract(d.store, d.dossier, d.cfg.task.task_id).plan);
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
 * Grades one commit (spec 2 P10, spec 5.5) and records the outcome, which `computeProgress` reads. The result must come from `verifyGraded`
 * (`assertGraded`): the head is graded against the base grader, and against its own grader too when it touches it. Infrastructure, policy and
 * config failures are thrown and reach the caller as errors: never a fail, never a pass. A failed install is `setup_failed` (spec 4.4) only
 * when the BASE version failed it: the branch version installs the head's own lockfile and grader files, and when the base version passed,
 * that failure is the head's (a verify fail). A timeout is a timeout of the stage, whichever step it hit.
 */
export async function verifyCommit(d: RunDeps, sha: string, runLabel: string): Promise<TaskEnd | undefined> {
  const r = assertGraded(await abortable(d, d.workspace.verify(sha, verifyIdFor(d, sha)), VERIFY_STEP_LIMIT_MS));
  const result = r.passed ? (r.evidence.state === "valid" ? r.evidence.result : null) : r.briefResult;
  const payload: VerifiedPayload = { sha, passed: r.passed, stage: r.stage, reason: cleanFor(d, r.reason, 300), result, ...(r.outcome === "timed_out" ? { timedOut: true } : {}), grading: gradingPayload(d, r) };
  writeEvent(d, { taskId: d.cfg.task.task_id, type: VERIFIED_EVENT, payload });
  if (r.passed) storePassed(d, runLabel, r);
  if (!r.passed && r.stage === "install" && r.outcome !== "timed_out" && r.grading.failed !== "branch") {
    return { status: "blocked", reason: "setup_failed", detail: say`install failed at ${word(sha.slice(0, 8))}: ${cleanFor(d, r.reason, 500)}` };
  }
  return undefined;
}

/** The result of each version that passed, under its own label: the base one as `runLabel` (what the handoff and the evaluator read), the branch one beside it. */
function storePassed(d: RunDeps, runLabel: string, r: ReturnType<typeof assertGraded>): void {
  const put = (label: string, report: { evidence: { state: string; result?: unknown } }): void => {
    if (report.evidence.state !== "valid") return;
    try {
      storeVerifyResult(d.dossier, label, JSON.stringify(report.evidence.result));
    } catch (e) {
      if ((e as { code?: string }).code !== "exists") throw e;
    }
  };
  put(runLabel, r.parts.base);
  if (r.parts.branch?.passed === true) put(`${runLabel}-branch`, r.parts.branch);
}
