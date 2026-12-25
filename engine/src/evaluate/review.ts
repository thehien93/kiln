import type { Task } from "../contract/index.ts";
import type { ProjectGit } from "../git/index.ts";
import type { Slot } from "../workspace/index.ts";
import { sweepEarlierBox, teardownBox } from "./box-life.ts";
import type { BoxLifeHooks } from "./box-life.ts";
import { buildEvaluatorArgv, renderNoBrowserFiles } from "./config.ts";
import type { EvaluatorKit } from "./config.ts";
import { EvaluateFailure, withCleanup } from "./errors.ts";
import { runIsolated } from "./isolated.ts";
import type { IsolatedHow, IsolatedInput, IsolatedOutput } from "./isolated.ts";
import { assertEvaluatorDiffers } from "./models.ts";
import { buildReviewBrief } from "./review-brief.ts";
import { REVIEW_SCHEMA, parseReview } from "./review-answer.ts";
import type { ReviewAnswer } from "./review-answer.ts";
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
  /** The `Allow:` lines the engine found in the steps of the plan (one per line, made by the engine from the plan JSON). The reviewer sees them as a list. */
  allows?: readonly string[];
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
    runIsolated?: (i: IsolatedInput, how: IsolatedHow<ReviewAnswer>) => Promise<IsolatedOutput<ReviewAnswer>>;
  } & BoxLifeHooks;
};

/**
 * `objections` is empty exactly when `decision` is `agree`, has 1 to 10 entries otherwise, each one line of at most 400 characters
 * (sanitized). `cleanupFailed` is true when something this review created could not be removed: the caller quarantines the slot.
 * A failure is an `EvaluateFailure` (an answer that is not this shape is `verdict_invalid`, infra: never an agreement).
 */
export type ContractReviewResult = { decision: "agree" | "object"; objections: string[]; costUsd?: number; cleanupFailed: boolean };

/**
 * The contract review (spec 6.1 Plan gate): the same isolation as the evaluation (`runIsolated`: its own box, key helper, read-only
 * checkout of `baseSha`, the checkout checked after the run), no app and no browser. Order: models compared, brief built (both
 * before any container), earlier box swept, the run, then the box is removed on every path. Not covered: whether the objections are right.
 */
export async function reviewContract(i: ContractReviewInput): Promise<ContractReviewResult> {
  assertEvaluatorDiffers(i.evaluator, [i.planner]);
  const brief = buildReviewBrief({ task: i.task, contractMd: i.contractMd, ...(i.allows === undefined ? {} : { allows: i.allows }), ...(i.ticket === undefined ? {} : { ticket: i.ticket }) });
  await sweepEarlierBox(i.slot, i.forTests);
  const { runIsolated: run = runIsolated, ...hooks } = i.forTests ?? {};
  let out: IsolatedOutput<ReviewAnswer> | undefined;
  let error: unknown;
  try {
    out = await run({
      project: i.project, slot: i.slot, image: i.image, baseBranch: i.baseBranch, sha: i.baseSha, brief, apiKey: i.apiKey, timeoutMs: i.timeoutMs, stallMs: i.stallMs,
      ...(hooks.prepareArgv ? { prepareArgv: hooks.prepareArgv } : {}), ...(hooks.execFor ? { execFor: hooks.execFor } : {}), ...(hooks.walkLimits ? { walkLimits: hooks.walkLimits } : {}),
    }, {
      argv: buildEvaluatorArgv({ kit: i.kit, model: i.evaluator.model, budgetUsd: i.budgetUsd, systemPrompt: i.systemPrompt, schema: REVIEW_SCHEMA, noBrowser: true }),
      files: renderNoBrowserFiles(i.kit),
      parse: (text, redact) => parseReview(text, redact),
    });
  } catch (e) {
    error = e;
  }
  const cleanupFailed = await teardownBox(i.slot, out?.box, hooks);
  if (error !== undefined) throw withCleanup(cleanupFailed && !(error instanceof EvaluateFailure) ? new EvaluateFailure("docker_failed", `unexpected error: ${error instanceof Error ? error.message : String(error)}`) : error, cleanupFailed);
  const done = out!;
  return { ...done.value, ...(done.costUsd === undefined ? {} : { costUsd: done.costUsd }), cleanupFailed };
}
