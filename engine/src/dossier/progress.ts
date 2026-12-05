import { requiredTiersPassed } from "../contract/index.ts";
import type { Plan, VerifyResult, VerifyTier } from "../contract/index.ts";
import { readPlan, readTask, replaceFile } from "./dossier.ts";
import type { Dossier } from "./dossier.ts";
import { DossierError } from "./errors.ts";

/** Spec 5.5: the quick verify is V1-V3. Slower tiers never gate a step. */
export const QUICK_TIERS: readonly VerifyTier[] = ["V1", "V2", "V3"];

/** One checkpoint commit and the facts the engine measured about it. The module runs no git and no container. */
export type CheckpointFacts = {
  sha: string;
  run_id: string;
  /** `Kiln-Step` trailer: the steps declared done in this checkpoint. */
  declared_steps: readonly string[];
  /** The commit changes at least one file against its parent (measured by the caller). */
  has_diff: boolean;
  /** Quick verify run at exactly this commit. `sha` says which commit it ran on; null when it did not run. */
  verify: { sha: string; result: VerifyResult } | null;
};

export type StepProgress =
  | { id: string; status: "pending" }
  | { id: string; status: "done"; sha: string; run_id: string };

export type Progress = {
  task_id: string;
  steps: StepProgress[];
  /** Declared steps that were not accepted, with the reason. Informational: the step stays pending. */
  rejected: { sha: string; step: string; reason: string }[];
  /**
   * Result of the quick verify at the newest checkpoint that has one, `passed` meaning the required quick
   * tiers passed. false after a regression. It never changes a step already done (see computeProgress).
   */
  head_verify: { sha: string; passed: boolean } | null;
};

export type ProgressInput = {
  taskId: string;
  plan: Plan;
  /** Tiers the task requires (`verification.required`). Only the quick ones among them gate a step. */
  requiredTiers: readonly VerifyTier[];
  /** Checkpoints currently on the task branch, oldest first. Rebased-away commits must not be included. */
  checkpoints: readonly CheckpointFacts[];
};

function quickPassed(result: VerifyResult, required: readonly VerifyTier[]): boolean {
  const quick = required.filter((t) => QUICK_TIERS.includes(t));
  // A task that requires no quick tier still needs the verify run as a whole to have passed.
  return quick.length === 0 ? result.passed : requiredTiersPassed(result, quick);
}

/**
 * Pure and recomputed from scratch every time, so the result depends only on the facts (never on an agent
 * claim or on an earlier progress.json). A step is done when it is in the frozen plan and a checkpoint (1)
 * lists it in its declared steps, (2) has a real diff and (3) has a quick verify run at that same sha that
 * passed the required quick tiers. The earliest checkpoint that qualifies owns the step.
 *
 * Decision, because spec 4.2 and 5.5 are silent on it: done is a fact about a commit, so a LATER checkpoint
 * whose verify fails does not turn an earlier done step back to pending. The failing checkpoint's own steps
 * stay pending (5.5), `head_verify.passed` is false so the loop sees the regression, and a step stops
 * counting only when its commit leaves the branch (the caller then omits it from `checkpoints`). Un-doing
 * steps on a regression would make 4.2's "run added at least one new done step" rule flap.
 */
export function computeProgress(input: ProgressInput): Progress {
  const known = new Set(input.plan.steps.map((s) => s.id));
  const done = new Map<string, { sha: string; run_id: string }>();
  const rejected: Progress["rejected"] = [];
  let headVerify: Progress["head_verify"] = null;
  for (const cp of input.checkpoints) {
    const verified = cp.verify !== null && cp.verify.sha === cp.sha;
    const passed = verified && quickPassed(cp.verify!.result, input.requiredTiers);
    if (cp.verify !== null) headVerify = { sha: cp.verify.sha, passed: verified && passed };
    for (const step of cp.declared_steps) {
      const reason = !known.has(step)
        ? "not a step of the frozen plan"
        : done.has(step)
          ? undefined
          : !cp.has_diff
            ? "checkpoint has no diff"
            : cp.verify === null
              ? "quick verify did not run at this commit"
              : !verified
                ? "verify result belongs to a different commit"
                : !passed
                  ? "required quick tiers did not pass"
                  : undefined;
      if (reason !== undefined) rejected.push({ sha: cp.sha, step, reason });
      else if (!done.has(step)) done.set(step, { sha: cp.sha, run_id: cp.run_id });
    }
  }
  const steps = input.plan.steps.map((s): StepProgress => {
    const hit = done.get(s.id);
    return hit === undefined ? { id: s.id, status: "pending" } : { id: s.id, status: "done", ...hit };
  });
  return { task_id: input.taskId, steps, rejected, head_verify: headVerify };
}

/** Step ids that are done in `next` and were not done in `prev` (null = no earlier progress). */
export function newlyDone(prev: Progress | null, next: Progress): string[] {
  const before = new Set((prev?.steps ?? []).filter((s) => s.status === "done").map((s) => s.id));
  return next.steps.filter((s) => s.status === "done" && !before.has(s.id)).map((s) => s.id);
}

/** Compute progress from the dossier's frozen plan and task, then replace progress.json atomically. */
export function writeProgress(d: Dossier, checkpoints: readonly CheckpointFacts[]): Progress {
  const plan = readPlan(d);
  if (plan === undefined) throw new DossierError("missing", "plan.json: the contract is not frozen yet");
  const progress = computeProgress({ taskId: d.taskId, plan, requiredTiers: readTask(d).verification.required, checkpoints });
  replaceFile(d, ["progress.json"], new TextEncoder().encode(`${JSON.stringify(progress, null, 2)}\n`));
  return progress;
}
