import type { Task } from "../contract/index.ts";
import type { ProjectGit } from "../git/index.ts";
import type { Slot } from "../workspace/index.ts";
import type { EvaluatorKit } from "./config.ts";
import type { EvalBox } from "./container.ts";
import type { EvaluatorRunInput } from "./evaluator.ts";
import type { AgentIdentity } from "./models.ts";

/** Plan gate (spec 6.1, 6.3): the evaluator reads the rendered contract once, before it is frozen, and agrees or objects. */
export type ContractReviewInput = {
  project: ProjectGit;
  /** The slot of the task. No app is started: the review needs a box and the model API only. */
  slot: Slot;
  /** The eval image, from `ensureEvalImage`. */
  image: string;
  /** The checkout the reviewer may read is `baseSha` (there is no head yet). The mirror is published from `baseBranch` when it lacks it. */
  baseBranch: string;
  baseSha: string;
  task: Task;
  /** The rendered contract (contract.md of the plan). Untrusted: written by the planner. */
  contractMd: string;
  /** The ticket text, when the caller has it. Untrusted. */
  ticket?: string;
  /** The reviewer's own (runtime, model), and the planner's: they must differ, closed by default. */
  evaluator: AgentIdentity;
  planner: AgentIdentity;
  kit: EvaluatorKit;
  systemPrompt: string;
  apiKey: string;
  budgetUsd: number;
  timeoutMs: number;
  stallMs: number;
  /** Tests only. */
  forTests?: Pick<EvaluatorRunInput, "prepareArgv" | "execFor" | "walkLimits"> & {
    runIsolated?: unknown;
    removeBoxFiles?: (box: EvalBox) => Promise<void>;
    dockerCallMs?: number;
  };
};

/**
 * `objections` is empty exactly when `decision` is `agree`, has 1 to 10 entries otherwise, each one line of at most 400 characters
 * (sanitized). `cleanupFailed` is true when something this review created could not be removed: the caller quarantines the slot.
 * A failure is an `EvaluateFailure` (an answer that is not this shape is `verdict_invalid`, infra: never an agreement).
 */
export type ContractReviewResult = { decision: "agree" | "object"; objections: string[]; costUsd?: number; cleanupFailed: boolean };

/** Not implemented in the commit that adds the types. */
export async function reviewContract(_i: ContractReviewInput): Promise<ContractReviewResult> {
  throw new Error("reviewContract is not implemented yet (types only in this commit)");
}
