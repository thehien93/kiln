import { createHash } from "node:crypto";
import type { CheckpointRequest } from "../checkpoint/index.ts";
import { storeVerifyResult, writeProgress } from "../dossier/index.ts";
import type { Progress } from "../dossier/index.ts";
import { backoffMs } from "./classify.ts";
import { checkpointFacts, VERIFIED_EVENT } from "./facts.ts";
import type { VerifiedPayload } from "./facts.ts";
import type { RunDeps, TaskEnd } from "./types.ts";

/** The progress of the task at `head`, recomputed from the branch and written to the dossier. */
export async function progressAt(d: RunDeps, head: string): Promise<Progress> {
  const facts = await checkpointFacts(d.git.engineGit, d.store, d.cfg.task.task_id, d.cfg.baseSha, head);
  return writeProgress(d.dossier, facts);
}

export function isComplete(p: Progress, head: string): boolean {
  return p.steps.every((s) => s.status === "done") && p.head_verify?.passed === true && p.head_verify.sha === head;
}

/** The push settings of this task: the same for the checkpoint after a run and for the push of a head that is already checkpointed. */
export function pushOptions(d: RunDeps): CheckpointRequest["push"] {
  return { remoteUrl: d.cfg.remoteUrl, base: d.cfg.baseSha, scanner: d.scanner, ...(d.tokenProvider === undefined ? {} : { tokenProvider: d.tokenProvider }) };
}

/** Counts one infrastructure retry and waits the backoff of spec 4.3. */
export async function countInfra(d: RunDeps, why: string): Promise<void> {
  const t = d.store.incrementCounter(d.cfg.task.task_id, "infra");
  d.store.appendEvent({ taskId: t.id, type: "run.infra", payload: { why: why.slice(0, 500), infra: t.infra } });
  await d.sleep(backoffMs(t.infra));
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
  const r = await d.workspace.verify(sha, verifyIdFor(d, sha));
  const result = r.passed ? (r.evidence.state === "valid" ? r.evidence.result : null) : r.briefResult;
  const payload: VerifiedPayload = { sha, passed: r.passed, stage: r.stage, reason: r.reason.slice(0, 300), result };
  d.store.appendEvent({ taskId: d.cfg.task.task_id, type: VERIFIED_EVENT, payload });
  if (result !== null && r.passed) {
    try {
      storeVerifyResult(d.dossier, runLabel, JSON.stringify(result));
    } catch (e) {
      if ((e as { code?: string }).code !== "exists") throw e;
    }
  }
  if (!r.passed && r.stage === "install") {
    return { status: "blocked", reason: "setup_failed", detail: `install failed at ${sha.slice(0, 8)}: ${r.reason}` };
  }
  return undefined;
}
